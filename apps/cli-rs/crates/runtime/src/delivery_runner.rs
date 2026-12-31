#![forbid(unsafe_code)]

//! Runtime coordinator for Auto Delivery on the Rust daemon.
//!
//! # Invariants
//! - **Lock hierarchy (AB-BA):** `delivery_status_lock` serializes `SessionMeta.autoDelivery`
//!   and `DeliveryProgress` writes between `advance_workspace_delivery` and
//!   `AutomationConfigureSettings`, and MUST be released before cancelling receipts or
//!   acquiring `automation_dispatch_lock`.
//! - **Crash-safe publication order:** `publish_delivery_step_receipt` runs before
//!   `write_delivery_progress`; deterministic `event_id` deduplication makes a crash between
//!   them idempotent on restart.

use crate::DaemonRuntime;
use crate::automation_runner::unwrap_source_checkpoint;
use lody_app::{
    PortError, PortErrorKind, PortResult, SessionId, StorageLeaseMode, UserId, VerifiedPrincipal,
    WorkspaceId,
};
use lody_kernel::{
    AutoDeliverOptions, DELIVERY_EVENT_SOURCE, DELIVERY_EVENT_TYPE, DecideDeliveryInput,
    DeliveryGuardNoReason, DeliveryGuardOutcome, DeliveryLastStep, DeliveryProgress,
    DeliveryStatus, DeliveryStepDecision, PrCheckStatus, PrMergeability, PrProvider, PrStatus,
    PullRequestMergeQueueFailure, PullRequestSnapshot, StepOutcome, automation_identity,
    build_delivery_request_prompt, build_delivery_step_event_id, decide_delivery,
    delivery_checkpoint_id, delivery_step_current, is_delivery_step_allowed_by_options,
    is_session_busy_block_reason, is_transient_delivery_block_reason, pull_request_checkpoint_id,
    reconcile_selected_pr_urls, rollback_delivery_step_attempts,
};
use lody_ports::{
    AutomationReceiptPatch, AutomationReceiptRecord, AutomationReceiptState, AutomationStorePort,
    AutomationWorkspaceScope, MachineId, SessionRunStatus,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};

const DELIVERY_RECONCILE_INTERVAL_MS: i64 = 15_000;

fn delivery_status_lock_for(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    runtime
        .workspaces
        .read()
        .get(workspace_id)
        .and_then(|m| m.delivery_status_lock().cloned())
        .unwrap_or_else(|| std::sync::Arc::new(tokio::sync::Mutex::new(())))
}

fn read_pull_request_snapshot(
    store: &dyn AutomationStorePort,
    scope: &AutomationWorkspaceScope,
    session_id: &str,
    url: &str,
) -> Option<PullRequestSnapshot> {
    let cp_id = pull_request_checkpoint_id(session_id, url);
    let raw = store.read_source_checkpoint(scope, &cp_id).ok()??;
    let unwrapped = unwrap_source_checkpoint(&raw)?;
    let data = unwrapped.data;
    let status = data
        .get("status")
        .and_then(Value::as_str)
        .and_then(PrStatus::parse)?;
    let provider = data
        .get("provider")
        .and_then(Value::as_str)
        .and_then(PrProvider::parse)
        .unwrap_or_else(|| PrProvider::infer_from_url(url));
    let merge_queue_failure = data
        .get("mergeQueueFailure")
        .filter(|v| v.is_object())
        .and_then(|v| serde_json::from_value::<PullRequestMergeQueueFailure>(v.clone()).ok());
    let checks = if merge_queue_failure.is_some() {
        PrCheckStatus::Failed
    } else {
        data.get("checks")
            .and_then(Value::as_str)
            .and_then(PrCheckStatus::parse)
            .unwrap_or_else(|| {
                PrCheckStatus::from_compact_ci_state(data.get("ciState").and_then(Value::as_str))
            })
    };
    let head_checks = if merge_queue_failure.is_some() {
        data.get("headChecks")
            .and_then(Value::as_str)
            .and_then(PrCheckStatus::parse)
    } else {
        None
    };
    let queued_for_merge = data
        .get("queuedForMerge")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mergeability = data
        .get("mergeability")
        .and_then(Value::as_str)
        .and_then(PrMergeability::parse)
        .unwrap_or_else(|| {
            PrMergeability::from_compact_merge_state(
                queued_for_merge,
                data.get("mergeState").and_then(Value::as_str),
            )
        });
    let repo_full_name = data
        .get("repoFullName")
        .or_else(|| data.get("repository"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let number = data.get("prNumber").and_then(Value::as_u64);
    let head_sha = data
        .get("headSha")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    Some(PullRequestSnapshot {
        provider,
        url: url.to_string(),
        repo_full_name,
        number,
        status,
        head_sha,
        checks,
        head_checks,
        mergeability,
        merge_queue_failure,
        observed_at: unwrapped.observed_at.unwrap_or(0),
    })
}

fn read_delivery_progress(
    store: &dyn AutomationStorePort,
    scope: &AutomationWorkspaceScope,
    session_id: &str,
) -> Option<DeliveryProgress> {
    let cp_id = delivery_checkpoint_id(session_id);
    let raw = store.read_source_checkpoint(scope, &cp_id).ok()??;
    let unwrapped = unwrap_source_checkpoint(&raw)?;
    serde_json::from_value::<DeliveryProgress>(Value::Object(unwrapped.data.clone())).ok()
}

fn write_delivery_progress(
    store: &dyn AutomationStorePort,
    scope: &AutomationWorkspaceScope,
    session_id: &str,
    progress: &DeliveryProgress,
    now_ms: i64,
) -> PortResult<()> {
    let cp_id = delivery_checkpoint_id(session_id);
    let data = serde_json::to_value(progress)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let serialized = data.to_string();
    let cp = json!({
        "revision": automation_identity(&[&serialized]),
        "observedAt": now_ms,
        "data": data,
    });
    store.write_source_checkpoint(scope, &cp_id, &cp)
}

fn receipt_outcome(receipt: &AutomationReceiptRecord) -> StepOutcome {
    match receipt.state {
        AutomationReceiptState::Settled => StepOutcome::Settled {
            at: receipt.updated_at,
        },
        AutomationReceiptState::Superseded => StepOutcome::Superseded,
        AutomationReceiptState::Failed => StepOutcome::Failed,
        AutomationReceiptState::Cancelled => StepOutcome::Stopped,
        AutomationReceiptState::Blocked => {
            let reason = receipt.reason.as_deref();
            if reason == Some("target_stopped") {
                return StepOutcome::Stopped;
            }
            if reason.is_some_and(is_session_busy_block_reason) {
                return StepOutcome::Outstanding;
            }
            StepOutcome::Blocked {
                reason: receipt.reason.clone(),
                transient: reason.is_some_and(is_transient_delivery_block_reason),
            }
        }
        _ => StepOutcome::Outstanding,
    }
}

fn legacy_workspace_blocked_at(
    store: &dyn AutomationStorePort,
    scope: &AutomationWorkspaceScope,
    event_id: &str,
    receipt: &AutomationReceiptRecord,
    progress: Option<&DeliveryProgress>,
) -> Option<i64> {
    let mut latest = progress
        .and_then(|p| p.last_step.as_ref())
        .and_then(|step| step.workspace_pending_at);
    let mut consider = |candidate: &AutomationReceiptRecord| {
        if matches!(
            candidate.state,
            AutomationReceiptState::Blocked | AutomationReceiptState::Waiting
        ) && candidate.reason.as_deref()
            == Some(lody_kernel::DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON)
        {
            latest = Some(latest.map_or(candidate.updated_at, |at| at.max(candidate.updated_at)));
        }
    };
    for candidate in store
        .find_event_receipts(scope, DELIVERY_EVENT_SOURCE, event_id)
        .unwrap_or_default()
    {
        consider(&candidate);
    }
    consider(receipt);
    latest
}

/// Checks whether a `lody/auto-delivery` receipt is still valid at dispatch time.
pub(crate) fn check_delivery_step_guard(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
) -> PortResult<Option<DeliveryGuardOutcome>> {
    if receipt.event.get("source").and_then(Value::as_str) != Some(DELIVERY_EVENT_SOURCE) {
        return Ok(None);
    }
    let Some(event_id) = receipt.event.get("id").and_then(Value::as_str) else {
        return Ok(Some(DeliveryGuardOutcome::Superseded(
            DeliveryGuardNoReason::StepReplaced,
        )));
    };
    let Some(sid) = receipt.session_id.as_ref() else {
        return Ok(Some(DeliveryGuardOutcome::Superseded(
            DeliveryGuardNoReason::StepReplaced,
        )));
    };
    let store = runtime.deps.automation_store.as_ref();
    let mut progress = read_delivery_progress(store, scope, &sid.0);
    let settings = store
        .read_session_settings(scope, sid)
        .unwrap_or(Value::Null);
    let options = settings
        .get("autoDeliver")
        .filter(|v| v.is_object())
        .and_then(|v| serde_json::from_value::<AutoDeliverOptions>(v.clone()).ok());
    let legacy_blocked_at =
        legacy_workspace_blocked_at(store, scope, event_id, receipt, progress.as_ref());
    if let Some(blocked_at) = legacy_blocked_at
        && let Some(ref mut current) = progress
        && let Some(step) = current
            .last_step
            .as_mut()
            .filter(|step| step.event_id == event_id)
        && step.workspace_pending_at != Some(blocked_at)
    {
        step.workspace_pending_at = Some(blocked_at);
        write_delivery_progress(
            store,
            scope,
            &sid.0,
            current,
            runtime.deps.clock.now_epoch_ms().as_i64(),
        )?;
    }
    let pr = progress
        .as_ref()
        .and_then(|p| p.last_step.as_ref())
        .and_then(|s| s.pr_url.as_deref())
        .and_then(|url| read_pull_request_snapshot(store, scope, &sid.0, url));
    Ok(Some(delivery_step_current(
        progress.as_ref(),
        options.as_ref(),
        event_id,
        pr.as_ref(),
        legacy_blocked_at,
    )))
}

struct StepEventBuildInput<'a> {
    workspace_id: &'a WorkspaceId,
    session_id: &'a str,
    epoch: i64,
    retune_seq: Option<u64>,
    step: &'a DeliveryStepDecision,
    provider_hint: PrProvider,
    options: &'a AutoDeliverOptions,
    project_group: bool,
    now_ms: i64,
}

fn build_step_event_and_last_step(input: StepEventBuildInput<'_>) -> (DeliveryLastStep, Value) {
    let StepEventBuildInput {
        workspace_id,
        session_id,
        epoch,
        retune_seq,
        step,
        provider_hint,
        options,
        project_group,
        now_ms,
    } = input;
    let event_id = build_delivery_step_event_id(session_id, epoch, retune_seq, step);
    let last_step = step.to_last_step(event_id.clone(), options);

    let mut data = serde_json::Map::new();
    data.insert("step".to_string(), json!(step.kind().as_str()));
    if let Some(a) = step.attempt() {
        data.insert("attempt".to_string(), json!(a));
    }
    let resolved_provider = step.pr().map_or(provider_hint, |p| p.provider);
    data.insert("provider".to_string(), json!(resolved_provider.as_str()));
    if let Some(pr) = step.pr() {
        data.insert("prUrl".to_string(), json!(pr.url));
        if let Some(ref repo) = pr.repo_full_name {
            data.insert("repoFullName".to_string(), json!(repo));
        }
        if let Some(num) = pr.number {
            data.insert("prNumber".to_string(), json!(num));
        }
        if let Some(ref sha) = pr.head_sha {
            data.insert("headSha".to_string(), json!(sha));
        }
        if matches!(step, DeliveryStepDecision::FixCi { .. })
            && let Some(ref mq) = pr.merge_queue_failure
            && let Ok(val) = serde_json::to_value(mq)
        {
            data.insert("mergeQueueFailure".to_string(), val);
        }
    }
    if let DeliveryStepDecision::Merge { pr } = step {
        let checks_label = if pr.checks == PrCheckStatus::None {
            "none"
        } else {
            "passed"
        };
        data.insert("checks".to_string(), json!(checks_label));
        if let Some(ref method) = options.merge_method {
            data.insert("mergeMethod".to_string(), json!(method));
        }
    }
    if project_group {
        data.insert("projectGroup".to_string(), json!(true));
    }

    let event = json!({
        "id": event_id,
        "source": DELIVERY_EVENT_SOURCE,
        "type": DELIVERY_EVENT_TYPE,
        "version": 1,
        "subject": format!("session/{session_id}"),
        "observedAt": now_ms,
        "scope": {
            "workspaceId": workspace_id.0,
            "sessionId": session_id,
        },
        "data": Value::Object(data),
        "provenance": "command",
        "completeness": "observed",
        "correlationId": format!("auto-delivery/{session_id}/{epoch}"),
        "depth": 0,
    });
    (last_step, event)
}

/// Advances all enabled `auto-deliver` session policies for this workspace/machine.
pub(crate) async fn advance_workspace_delivery(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    now_ms: i64,
) -> PortResult<Option<i64>> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost {
        return Ok(None);
    }
    let delivery_lock = delivery_status_lock_for(runtime, workspace_id);
    let _status_guard = delivery_lock.lock().await;

    let scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: workspace_id.clone(),
    };
    let rt_clone = runtime.clone();
    let ws_clone = workspace_id.clone();
    let (has_rules, published_any) =
        tokio::task::spawn_blocking(move || -> PortResult<(bool, bool)> {
            let store = rt_clone.deps.automation_store.as_ref();
            let rules = store.list_enabled_policy_rules(&scope, "auto-deliver")?;
            if rules.is_empty() {
                return Ok((false, false));
            }
            let mut published_any = false;
            for rule in rules {
                let Some(sid_str) = rule.pointer("/scope/sessionId").and_then(Value::as_str) else {
                    continue;
                };
                let Some(owner_uid_str) = rule.get("ownerUserId").and_then(Value::as_str) else {
                    continue;
                };
                let options = rule
                    .pointer("/handler/options")
                    .cloned()
                    .and_then(|v| serde_json::from_value::<AutoDeliverOptions>(v).ok())
                    .unwrap_or_default();
                let sid = SessionId(sid_str.to_string());
                let Ok(Some(meta)) = rt_clone.deps.engine.read_session_meta(&ws_clone, &sid) else {
                    continue;
                };
                if meta.deleted || meta.status == SessionRunStatus::Archived {
                    continue;
                }

                let raw_meta = rt_clone.loro_runner.as_ref().and_then(|r| {
                    r.data_plane
                        .read_session_meta_fields_map(&ws_clone, sid_str)
                        .ok()
                        .flatten()
                });
                let project_group = raw_meta
                    .as_ref()
                    .and_then(|m| m.get("projectRun"))
                    .is_some_and(|v| !v.is_null());

                // Cache PR snapshots as we scan candidates so each checkpoint is read at most once.
                let mut prs = HashMap::new();
                let mut seen = HashSet::new();
                let mut all_unfinished = Vec::new();
                let linked_pull_requests = match rt_clone
                    .deps
                    .engine
                    .read_effective_linked_pull_requests(&ws_clone, &sid)
                {
                    Ok(Some(links)) => links,
                    Ok(None) | Err(_) => continue,
                };
                for linked in &linked_pull_requests {
                    let key = linked.url.trim().to_ascii_lowercase();
                    if key.is_empty() || !seen.insert(key) {
                        continue;
                    }
                    let linked_unfinished =
                        PrStatus::parse(&linked.status).is_none_or(PrStatus::is_unfinished);
                    let snap = read_pull_request_snapshot(store, &scope, sid_str, &linked.url);
                    let snap_unfinished = snap.as_ref().is_none_or(|s| s.status.is_unfinished());
                    if let Some(s) = snap {
                        prs.insert(linked.url.clone(), s);
                    }
                    if linked_unfinished && snap_unfinished {
                        all_unfinished.push(linked.url.clone());
                    }
                }
                let candidates = match options.pr_urls.as_deref().filter(|v| !v.is_empty()) {
                    Some(selected) => reconcile_selected_pr_urls(&[], &all_unfinished, selected),
                    None => all_unfinished,
                };

                let existing_progress = read_delivery_progress(store, &scope, sid_str);
                let mut progress = existing_progress
                    .clone()
                    .unwrap_or_else(|| DeliveryProgress::new(now_ms));

                let extra_urls = progress
                    .pr_urls
                    .iter()
                    .flatten()
                    .chain(progress.pr_url.iter());
                for url in extra_urls {
                    if !prs.contains_key(url)
                        && let Some(snap) = read_pull_request_snapshot(store, &scope, sid_str, url)
                    {
                        prs.insert(url.clone(), snap);
                    }
                }

                let last_step_outcome = if let Some(last) = progress.last_step.clone() {
                    let receipts = store
                        .find_event_receipts(&scope, DELIVERY_EVENT_SOURCE, &last.event_id)
                        .unwrap_or_default();
                    let confirmed_retune_withdrawn = !receipts.is_empty()
                        && receipts.iter().all(|r| {
                            r.state == AutomationReceiptState::Cancelled
                                && r.reason.as_deref() == Some(DELIVERY_RETUNE_WITHDRAWN_REASON)
                        });
                    if confirmed_retune_withdrawn {
                        rollback_delivery_step_attempts(&mut progress, &last);
                        progress.last_step = None;
                        progress.retune_seq = Some(progress.retune_seq.unwrap_or(0) + 1);
                        None
                    } else {
                        receipts
                            .into_iter()
                            .max_by_key(|r| r.updated_at)
                            .map(|r| receipt_outcome(&r))
                            .or(Some(StepOutcome::Failed))
                    }
                } else {
                    None
                };

                let mut decision = decide_delivery(DecideDeliveryInput {
                    options: &options,
                    progress: progress.clone(),
                    candidates: &candidates,
                    prs: &prs,
                    last_step: last_step_outcome,
                    now_ms,
                });

                if let Some(ref step) = decision.step {
                    let provider_hint = step.pr().map(|p| p.provider).unwrap_or_else(|| {
                        resolve_session_project_provider(&rt_clone, &ws_clone, raw_meta.as_ref())
                    });
                    let (last_step, event) = build_step_event_and_last_step(StepEventBuildInput {
                        workspace_id: &ws_clone,
                        session_id: sid_str,
                        epoch: decision.progress.epoch,
                        retune_seq: decision.progress.retune_seq,
                        step,
                        provider_hint,
                        options: &options,
                        project_group,
                        now_ms,
                    });
                    let prompt =
                        build_delivery_request_prompt(step, &options, provider_hint, project_group);
                    decision.progress.last_step = Some(last_step);
                    if store
                        .publish_delivery_step_receipt(&scope, &rule, &event, &prompt, now_ms)?
                        .is_some()
                    {
                        published_any = true;
                    }
                }

                if existing_progress.as_ref() != Some(&decision.progress) {
                    write_delivery_progress(store, &scope, sid_str, &decision.progress, now_ms)?;
                }

                if decision.finished {
                    store
                        .configure_session_settings(
                            &scope,
                            &sid,
                            &UserId(owner_uid_str.to_string()),
                            &json!({ "autoDeliver": false }),
                            now_ms,
                        )
                        .log_warn_if_err("delivery.disable_after_finish");
                }

                let current_status = raw_meta
                    .as_ref()
                    .and_then(|m| m.get("autoDelivery"))
                    .and_then(|v| serde_json::from_value::<DeliveryStatus>(v.clone()).ok());
                if current_status.as_ref() != Some(&decision.status)
                    && let Some(ref runner) = rt_clone.loro_runner
                    && let Ok(mut status_val) = serde_json::to_value(&decision.status)
                {
                    if let Some(obj) = status_val.as_object_mut() {
                        obj.insert("updatedAt".to_string(), json!(now_ms));
                    }
                    let mut patch = BTreeMap::new();
                    patch.insert("autoDelivery".to_string(), status_val);
                    runner
                        .data_plane
                        .update_loro_session_meta_fields(&ws_clone, sid_str, &patch)
                        .log_warn_if_err("delivery.update_auto_delivery_meta");
                }
            }
            Ok((true, published_any))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    if !has_rules {
        return Ok(None);
    }
    if published_any {
        runtime.wake_workspace_supervisor(workspace_id);
    }
    Ok(Some(now_ms.saturating_add(DELIVERY_RECONCILE_INTERVAL_MS)))
}

struct LocalFlagEdit {
    caller: VerifiedPrincipal,
    expected: Value,
    expected_revision: u64,
}

fn verify_local_automation_session(
    runtime: &DaemonRuntime,
    caller: &VerifiedPrincipal,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    principal: &UserId,
    write: bool,
) -> PortResult<()> {
    // Recheck the live owner, storage mode and full visibility policy after waiting
    // for delivery. The typed session summary omits privacy and import fences.
    let (owner, dp) =
        runtime.authorize_local_roost(caller, &scope.machine_id, &scope.workspace_id)?;
    let missing = || PortError::new(PortErrorKind::NotFound, "AUTOMATION_SESSION_UNAVAILABLE");
    let meta = runtime
        .deps
        .engine
        .read_session_meta(&scope.workspace_id, session_id)?
        .filter(|meta| !meta.deleted)
        .ok_or_else(missing)?;
    let fields = dp
        .read_session_meta_fields_map(&scope.workspace_id, &session_id.0)?
        .ok_or_else(missing)?;
    let visible = if write {
        lody_app::local_roost::visible
    } else {
        lody_app::local_roost::visible_history
    };
    if meta.workspace_id != scope.workspace_id
        || meta.session_id != *session_id
        || meta.owner_machine_id != scope.machine_id
        || meta.owner_user_id != *principal
        || principal.0 != owner
        || !visible(&session_id.0, &fields, owner, &scope.machine_id.0)
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "AUTOMATION_PERMISSION_DENIED",
        ));
    }
    if meta.status == SessionRunStatus::Archived || lody_app::local_roost::archived(&fields) {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "AUTOMATION_SESSION_ARCHIVED",
        ));
    }
    Ok(())
}

impl DaemonRuntime {
    async fn local_automation_scope(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<(UserId, AutomationWorkspaceScope)> {
        let (owner, _) = self.authorize_local_roost(caller, machine, workspace_id)?;
        let (principal, target) = self
            .authorize_automation_context(caller, workspace_id, None, Some(session_id), true)
            .await?;
        if principal.0 != owner || target.as_ref() != Some(session_id) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "AUTOMATION_PERMISSION_DENIED",
            ));
        }
        Ok((
            principal,
            AutomationWorkspaceScope {
                machine_id: machine.clone(),
                workspace_id: workspace_id.clone(),
            },
        ))
    }

    /// Reads one consistent snapshot, preserving the unversioned API for legacy callers.
    pub async fn local_automation_settings(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
    ) -> PortResult<Value> {
        let (principal, scope) = self
            .local_automation_scope(caller, machine, workspace_id, session_id)
            .await?;
        let runtime = self.clone();
        let caller = caller.clone();
        let sid = session_id.clone();
        tokio::task::spawn_blocking(move || {
            verify_local_automation_session(&runtime, &caller, &scope, &sid, &principal, false)?;
            runtime
                .deps
                .automation_store
                .read_session_settings_with_revisions(&scope, &sid)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
    }

    /// Changes one verified local Roost policy only if its value and revision still match.
    #[allow(clippy::too_many_arguments)]
    pub async fn configure_local_automation_flag(
        &self,
        caller: &VerifiedPrincipal,
        machine: &MachineId,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        key: &str,
        expected: bool,
        expected_revision: u64,
    ) -> PortResult<Value> {
        if !matches!(key, "recoverCapacity" | "archiveAfterMerge") {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "unsupported automation setting",
            ));
        }
        let (principal, scope) = self
            .local_automation_scope(caller, machine, workspace_id, session_id)
            .await?;
        let payload = configure_session_settings_with_delivery_inner(
            self,
            scope,
            session_id.clone(),
            principal.clone(),
            json!({ key: !expected }),
            Some(LocalFlagEdit {
                caller: caller.clone(),
                expected: json!({ key: expected }),
                expected_revision,
            }),
            self.deps.clock.now_epoch_ms().as_i64(),
        )
        .await?;
        self.wake_automation(workspace_id, &principal).await;
        Ok(payload)
    }
}

/// Applies `configure_session_settings` serialized with `delivery_status_lock`, then releases
/// the lock before cancelling any unsent delivery receipts (AB-BA lock order).
pub(crate) async fn configure_session_settings_with_delivery(
    runtime: &DaemonRuntime,
    scope: AutomationWorkspaceScope,
    session_id: SessionId,
    principal_uid: UserId,
    settings: Value,
    now_ms: i64,
) -> PortResult<Value> {
    configure_session_settings_with_delivery_inner(
        runtime,
        scope,
        session_id,
        principal_uid,
        settings,
        None,
        now_ms,
    )
    .await
}

async fn configure_session_settings_with_delivery_inner(
    runtime: &DaemonRuntime,
    scope: AutomationWorkspaceScope,
    session_id: SessionId,
    principal_uid: UserId,
    settings: Value,
    local: Option<LocalFlagEdit>,
    now_ms: i64,
) -> PortResult<Value> {
    let delivery_lock = delivery_status_lock_for(runtime, &scope.workspace_id);
    let settings_for_archive = settings.clone();
    let ws_for_wake = scope.workspace_id.clone();
    let activate_recovery = settings.get("recoverCapacity") == Some(&Value::Bool(true));
    let (payload, cancel_req, activated_recovery) = {
        let status_guard = delivery_lock.clone().lock_owned().await;
        let rt_clone = runtime.clone();
        let scope_c = scope.clone();
        let sid_c = session_id.clone();
        tokio::task::spawn_blocking(
            move || -> PortResult<(Value, Option<CancelDeliveryRequest>, bool)> {
                // A cancelled caller cannot release the lock while the store is still writing.
                let _status_guard = status_guard;
                let store = rt_clone.deps.automation_store.as_ref();
                let (updated, cancel_ev) = if let Some(edit) = local {
                    verify_local_automation_session(
                        &rt_clone,
                        &edit.caller,
                        &scope_c,
                        &sid_c,
                        &principal_uid,
                        true,
                    )?;
                    let updated = store.configure_session_settings_if(
                        &scope_c,
                        &sid_c,
                        &principal_uid,
                        &settings,
                        &edit.expected,
                        edit.expected_revision,
                        now_ms,
                    )?;
                    (updated, None)
                } else {
                    let previous = store
                        .read_session_settings(&scope_c, &sid_c)
                        .unwrap_or(Value::Null);
                    let updated = store.configure_session_settings(
                        &scope_c,
                        &sid_c,
                        &principal_uid,
                        &settings,
                        now_ms,
                    )?;
                    let cancel_ev = apply_auto_deliver_configure_locked(
                        &rt_clone, &scope_c, &sid_c, &previous, &settings, now_ms,
                    );
                    (updated, cancel_ev)
                };
                let activated = activate_recovery
                    && crate::automation_capacity::activate_current_capacity_failure_if_enabled(
                        &rt_clone.deps,
                        &scope_c,
                        &sid_c,
                        now_ms,
                    );
                Ok((updated, cancel_ev, activated))
            },
        )
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??
    };
    let rt_arch = runtime.clone();
    let scope_arch = scope.clone();
    let sid_arch = session_id.clone();
    let ws_arch = scope.workspace_id.clone();
    let admitted_archive = tokio::task::spawn_blocking(move || {
        crate::automation_pr_events::maybe_admit_merged_prs_on_configure(
            &rt_arch,
            &scope_arch,
            &sid_arch,
            &settings_for_archive,
            now_ms,
        )
    })
    .await
    .unwrap_or(false);
    if admitted_archive {
        runtime.wake_workspace_supervisor(&ws_arch);
    }
    if let Some(req) = cancel_req {
        let store = std::sync::Arc::clone(&runtime.deps.automation_store);
        let scope_cancel = scope.clone();
        let ws_id = scope.workspace_id.clone();
        let event_id = req.event_id.clone();
        let reason = req.reason;
        let rollback_on_confirm = req.rollback_on_confirm;
        let (needs_wake, all_confirmed_withdrawn) = tokio::task::spawn_blocking(move || {
            cancel_unsent_delivery_receipts(
                store.as_ref(),
                &scope_cancel,
                &event_id,
                reason,
                rollback_on_confirm,
                now_ms,
            )
        })
        .await
        .warn_on_err("delivery.cancel_receipts_join")
        .unwrap_or((false, false));
        let mut rolled_back = false;
        if req.rollback_on_confirm && all_confirmed_withdrawn {
            let _status_guard = delivery_lock.lock().await;
            let store = std::sync::Arc::clone(&runtime.deps.automation_store);
            let scope_rb = scope.clone();
            let sid_rb = session_id.clone();
            let event_id_rb = req.event_id;
            rolled_back = tokio::task::spawn_blocking(move || {
                let Some(mut progress) =
                    read_delivery_progress(store.as_ref(), &scope_rb, &sid_rb.0)
                else {
                    return false;
                };
                let Some(last) = progress
                    .last_step
                    .clone()
                    .filter(|s| s.event_id == event_id_rb)
                else {
                    return false;
                };
                rollback_delivery_step_attempts(&mut progress, &last);
                progress.last_step = None;
                progress.retune_seq = Some(progress.retune_seq.unwrap_or(0) + 1);
                write_delivery_progress(store.as_ref(), &scope_rb, &sid_rb.0, &progress, now_ms)
                    .log_warn_if_err("delivery.rollback_on_confirmed_cancel");
                true
            })
            .await
            .warn_on_err("delivery.rollback_join")
            .unwrap_or(false);
        }
        if needs_wake || rolled_back {
            runtime.wake_workspace_supervisor(&ws_id);
        }
    }
    if activated_recovery {
        runtime.wake_workspace_supervisor(&ws_for_wake);
    }
    Ok(payload)
}

pub(crate) const DELIVERY_RETUNE_PENDING_CANCEL_REASON: &str = "delivery_option_disabled";
pub(crate) const DELIVERY_RETUNE_WITHDRAWN_REASON: &str = "delivery_option_disabled_withdrawn";

struct CancelDeliveryRequest {
    event_id: String,
    reason: &'static str,
    rollback_on_confirm: bool,
}

/// Resolves the hosting provider for a session's `CreatePr` prompt/event from its project metadata.
fn resolve_session_project_provider(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    raw_meta: Option<&serde_json::Map<String, Value>>,
) -> PrProvider {
    let Some(meta) = raw_meta else {
        return PrProvider::Github;
    };
    let mut cached_remotes: Option<HashMap<String, (String, String, String)>> = None;
    if let Some(members) = meta
        .get("projectRun")
        .and_then(|r| r.get("members"))
        .and_then(Value::as_object)
    {
        let mut found = None;
        for member in members.values() {
            if matches!(
                member.get("access").and_then(Value::as_str),
                Some("additional" | "link")
            ) {
                continue;
            }
            let prov = member
                .pointer("/remoteRepo/provider")
                .and_then(Value::as_str)
                .and_then(PrProvider::parse)
                .or_else(
                    || match member.pointer("/src/kind").and_then(Value::as_str) {
                        Some("gitlab") => Some(PrProvider::Gitlab),
                        Some("github") => Some(PrProvider::Github),
                        Some("local") => {
                            if member
                                .get("repoFullName")
                                .and_then(Value::as_str)
                                .is_some_and(|s| !s.trim().is_empty())
                            {
                                return Some(PrProvider::Github);
                            }
                            let pid = member
                                .pointer("/src/localProjectId")
                                .and_then(Value::as_str)?;
                            let remotes = cached_remotes.get_or_insert_with(|| {
                                crate::pr_poller_runner::pr_branch_discovery::local_project_remote_map(
                                    runtime,
                                    workspace_id,
                                )
                            });
                            remotes
                                .get(pid)
                                .and_then(|(prov, _, _)| PrProvider::parse(prov))
                        }
                        _ => None,
                    },
                );
            let Some(p) = prov else {
                continue;
            };
            if let Some(prev) = found {
                if prev != p {
                    return PrProvider::Other;
                }
            } else {
                found = Some(p);
            }
        }
        if let Some(p) = found {
            return p;
        }
    }
    let project = meta.get("project").and_then(Value::as_object);
    match project.and_then(|p| p.get("kind")).and_then(Value::as_str) {
        Some("gitlab") => PrProvider::Gitlab,
        Some("github") => PrProvider::Github,
        Some("local") => {
            if let Some(provider) = project
                .and_then(|p| p.get("remoteRepo"))
                .and_then(|r| r.get("provider"))
                .and_then(Value::as_str)
                .and_then(PrProvider::parse)
            {
                return provider;
            }
            if let Some(pid) = project
                .and_then(|p| p.get("localProjectId"))
                .and_then(Value::as_str)
            {
                let remotes = cached_remotes.get_or_insert_with(|| {
                    crate::pr_poller_runner::pr_branch_discovery::local_project_remote_map(
                        runtime,
                        workspace_id,
                    )
                });
                if let Some((prov, _, _)) = remotes.get(pid)
                    && let Some(parsed) = PrProvider::parse(prov)
                {
                    return parsed;
                }
            }
            PrProvider::Github
        }
        _ => PrProvider::Github,
    }
}

fn is_unsent_delivery_step(
    store: &dyn AutomationStorePort,
    scope: &AutomationWorkspaceScope,
    event_id: &str,
) -> bool {
    let receipts = store
        .find_event_receipts(scope, DELIVERY_EVENT_SOURCE, event_id)
        .unwrap_or_default();
    if receipts.is_empty() {
        return false;
    }
    let outcome = receipts
        .iter()
        .max_by_key(|r| r.updated_at)
        .map(receipt_outcome);
    let resumable_block = matches!(
        outcome,
        Some(StepOutcome::Blocked { ref reason, transient })
            if transient
                || reason.as_deref()
                    == Some(lody_kernel::DELIVERY_LEGACY_WORKSPACE_UNPUSHED_GUARD_REASON)
                || reason.as_deref() == Some("guard:delivery_ci_pending")
    );
    if !matches!(outcome, Some(StepOutcome::Outstanding)) && !resumable_block {
        return false;
    }
    receipts.iter().all(|r| {
        matches!(
            r.state,
            AutomationReceiptState::Accepted
                | AutomationReceiptState::Waiting
                | AutomationReceiptState::Resolved
                | AutomationReceiptState::Blocked
                | AutomationReceiptState::Submitting
                | AutomationReceiptState::Queued
        )
    })
}

fn reconcile_delivery_progress_on_configure(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    options: &AutoDeliverOptions,
    now_ms: i64,
) -> Option<CancelDeliveryRequest> {
    let store = runtime.deps.automation_store.as_ref();
    let existing = read_delivery_progress(store, scope, &session_id.0)?;
    let mut progress = existing.clone();

    let mut all_unfinished = Vec::new();
    let mut seen = HashSet::new();
    if let Ok(Some(links)) = runtime
        .deps
        .engine
        .read_effective_linked_pull_requests(&scope.workspace_id, session_id)
    {
        for linked in links {
            let key = linked.url.trim().to_ascii_lowercase();
            if key.is_empty() || !seen.insert(key) {
                continue;
            }
            let linked_unfinished =
                PrStatus::parse(&linked.status).is_none_or(PrStatus::is_unfinished);
            let snap_unfinished =
                read_pull_request_snapshot(store, scope, &session_id.0, &linked.url)
                    .is_none_or(|s| s.status.is_unfinished());
            if linked_unfinished && snap_unfinished {
                all_unfinished.push(linked.url);
            }
        }
    }
    let candidates = match options.pr_urls.as_deref().filter(|v| !v.is_empty()) {
        Some(selected) => reconcile_selected_pr_urls(&[], &all_unfinished, selected),
        None => all_unfinished,
    };

    let tracked = progress
        .pr_urls
        .clone()
        .filter(|v| !v.is_empty())
        .or_else(|| progress.pr_url.clone().map(|u| vec![u]))
        .unwrap_or_default();
    if !tracked.is_empty() {
        if let Some(selected) = options.pr_urls.as_deref().filter(|v| !v.is_empty()) {
            let reconciled = reconcile_selected_pr_urls(&tracked, &candidates, selected);
            if !reconciled.is_empty() {
                if progress
                    .pr_url
                    .as_deref()
                    .is_none_or(|u| !reconciled.iter().any(|item| item == u))
                {
                    progress.pr_url = Some(reconciled[0].clone());
                }
                progress.pr_urls = Some(reconciled);
            }
        } else {
            let mut merged = tracked.clone();
            let mut seen_keys: HashSet<String> = tracked
                .iter()
                .map(|u| u.trim().to_ascii_lowercase())
                .collect();
            for candidate in &candidates {
                let key = candidate.trim().to_ascii_lowercase();
                if seen_keys.insert(key) {
                    merged.push(candidate.clone());
                }
            }
            if progress
                .pr_url
                .as_deref()
                .is_none_or(|u| !merged.iter().any(|item| item == u))
            {
                progress.pr_url = merged.first().cloned();
            }
            progress.pr_urls = Some(merged);
        }
    }

    let mut cancel_req = None;
    if let Some(last) = progress.last_step.clone()
        && is_delivery_step_allowed_by_options(&last, options).is_err()
        && is_unsent_delivery_step(store, scope, &last.event_id)
    {
        cancel_req = Some(CancelDeliveryRequest {
            event_id: last.event_id,
            reason: DELIVERY_RETUNE_PENDING_CANCEL_REASON,
            rollback_on_confirm: true,
        });
    }

    if progress != existing {
        write_delivery_progress(store, scope, &session_id.0, &progress, now_ms)
            .log_warn_if_err("delivery.reconcile_on_configure");
    }
    cancel_req
}

/// Updates delivery epoch / meta under `delivery_status_lock`. Returns an optional cancel request
/// whose unsent receipts must be cancelled by the caller *after* releasing `delivery_status_lock`.
fn apply_auto_deliver_configure_locked(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    previous_settings: &Value,
    new_settings: &Value,
    now_ms: i64,
) -> Option<CancelDeliveryRequest> {
    let was_enabled = previous_settings
        .get("autoDeliver")
        .is_some_and(Value::is_object);
    let requested = new_settings.get("autoDeliver");
    let store = runtime.deps.automation_store.as_ref();

    if requested.is_some_and(Value::is_object) && !was_enabled {
        write_delivery_progress(
            store,
            scope,
            &session_id.0,
            &DeliveryProgress::new(now_ms),
            now_ms,
        )
        .log_warn_if_err("delivery.start_epoch");
        return None;
    }
    if was_enabled
        && let Some(opts_val) = requested.filter(|v| v.is_object())
        && let Ok(options) = serde_json::from_value::<AutoDeliverOptions>(opts_val.clone())
    {
        return reconcile_delivery_progress_on_configure(
            runtime, scope, session_id, &options, now_ms,
        );
    }
    if requested == Some(&Value::Bool(false)) {
        let cancel_req = read_delivery_progress(store, scope, &session_id.0)
            .and_then(|p| p.last_step)
            .map(|s| CancelDeliveryRequest {
                event_id: s.event_id,
                reason: "delivery_disabled",
                rollback_on_confirm: false,
            });
        if let Some(ref runner) = runtime.loro_runner {
            let mut patch = BTreeMap::new();
            patch.insert("autoDelivery".to_string(), Value::Null);
            runner
                .data_plane
                .update_loro_session_meta_fields(&scope.workspace_id, &session_id.0, &patch)
                .log_warn_if_err("delivery.clear_auto_delivery_meta");
        }
        return cancel_req;
    }
    None
}

/// Cancels unsent delivery receipts via CAS (`update_receipt_if_state`). Must run outside `delivery_status_lock`.
/// Receipts that may already be in the session queue (`Submitting`/`Queued`) transition to
/// `Cancelling` so `drive_cancelling_receipt` withdraws them.
/// Returns `(needs_wake, all_confirmed_cancelled)`.
fn cancel_unsent_delivery_receipts(
    store: &dyn AutomationStorePort,
    scope: &AutomationWorkspaceScope,
    event_id: &str,
    reason: &str,
    rollback_on_confirm: bool,
    now_ms: i64,
) -> (bool, bool) {
    let mut needs_wake = false;
    for receipt in store
        .find_event_receipts(scope, DELIVERY_EVENT_SOURCE, event_id)
        .unwrap_or_default()
    {
        let (target_state, target_reason, retry_at) = match receipt.state {
            AutomationReceiptState::Accepted
            | AutomationReceiptState::Waiting
            | AutomationReceiptState::Resolved
            | AutomationReceiptState::Blocked => (
                AutomationReceiptState::Cancelled,
                if rollback_on_confirm {
                    DELIVERY_RETUNE_WITHDRAWN_REASON
                } else {
                    reason
                },
                None,
            ),
            AutomationReceiptState::Submitting | AutomationReceiptState::Queued => {
                (AutomationReceiptState::Cancelling, reason, Some(now_ms))
            }
            _ => continue,
        };
        let updated = store
            .update_receipt_if_state(
                scope,
                &receipt.id,
                receipt.state,
                &AutomationReceiptPatch {
                    state: target_state,
                    reason: Some(target_reason.to_string()),
                    turn_id: receipt.turn_id,
                    attempts: receipt.attempts,
                    retry_at,
                    now_ms,
                },
            )
            .warn_on_err("delivery.cancel_receipt_on_disable");
        if target_state == AutomationReceiptState::Cancelling && updated == Some(true) {
            needs_wake = true;
        }
    }
    let after = store
        .find_event_receipts(scope, DELIVERY_EVENT_SOURCE, event_id)
        .unwrap_or_default();
    let all_confirmed_withdrawn = !after.is_empty()
        && after.iter().all(|r| {
            r.state == AutomationReceiptState::Cancelled
                && r.reason.as_deref() == Some(DELIVERY_RETUNE_WITHDRAWN_REASON)
        });
    (needs_wake, all_confirmed_withdrawn)
}

#[cfg(test)]
mod local_flag_tests {
    use super::*;
    use crate::DaemonDependencies;
    use lody_engine::{LoroEngineHub, RepoEngineClient};
    use lody_ports::DataPlaneSyncPort;
    use lody_sqlite::{SqliteAutomationStore, SqliteDataLayout};
    use std::sync::Arc;
    use std::time::Duration;

    #[tokio::test]
    async fn local_flags_require_visible_owned_roost_and_only_admit_after_a_matching_edit()
    -> PortResult<()> {
        let temp = tempfile::tempdir().unwrap();
        let mid = MachineId("m_flags".into());
        let ws = WorkspaceId("lw_flags".into());
        let owner = UserId("local:owner".into());
        let caller = VerifiedPrincipal::LocalHost {
            account_id: Some(owner.clone()),
            caller_pid: None,
        };
        let hub = LoroEngineHub::in_memory(mid.clone());
        let seed = |id: &str, key: &str, value: Value| -> PortResult<SessionId> {
            let mut fields = BTreeMap::from([
                ("id".into(), json!(id)),
                ("machineId".into(), json!(mid.0)),
                ("userId".into(), json!(owner.0)),
                ("historyBackend".into(), json!("roost")),
                ("status".into(), json!({"type": "idle"})),
            ]);
            fields.insert(key.to_owned(), value);
            hub.create_loro_session_meta(&ws, id, &fields)?;
            Ok(SessionId(id.into()))
        };
        let store = Arc::new(SqliteAutomationStore::new(
            SqliteDataLayout::with_machine_id(temp.path(), mid.0.clone()),
        ));
        let scope = AutomationWorkspaceScope {
            machine_id: mid.clone(),
            workspace_id: ws.clone(),
        };
        let runtime = DaemonRuntime::with_settling_timeout(
            DaemonDependencies {
                default_cwd: temp.path().to_path_buf(),
                engine: Arc::new(RepoEngineClient::new(Arc::clone(&hub))),
                automation_store: store.clone(),
                ..crate::test_support::noop_deps(mid.clone())
            },
            Duration::from_millis(50),
        )
        .with_data_plane(hub.clone());
        let pr = "https://github.com/org/repo/pull/99";
        let sid = seed(
            "ok",
            "pullRequests",
            json!([{"url": pr, "status": "merged"}]),
        )?;
        let recover = "recoverCapacity";
        let archive = "archiveAfterMerge";
        let denied = PortErrorKind::Forbidden;
        for (machine, workspace, key, kind) in [
            (&mid, &ws, "autoDeliver", PortErrorKind::InvalidInput),
            (&MachineId("other".into()), &ws, recover, denied),
            (&mid, &WorkspaceId("cloud".into()), recover, denied),
        ] {
            let err = runtime
                .configure_local_automation_flag(&caller, machine, workspace, &sid, key, false, 0)
                .await
                .unwrap_err();
            assert_eq!(err.kind, kind);
        }
        for (field, value, kind) in [
            ("historyBackend", json!("loro"), denied),
            ("isArchived", json!(true), PortErrorKind::Conflict),
            ("userId", json!("local:other"), PortErrorKind::Unavailable),
            ("importFence", json!({"token": "import"}), denied),
            ("isPrivate", json!(true), denied),
        ] {
            let target = seed(field, field, value)?;
            let err = runtime
                .configure_local_automation_flag(&caller, &mid, &ws, &target, recover, false, 0)
                .await
                .unwrap_err();
            assert_eq!(err.kind, kind, "{field}");
            assert_eq!(
                store.read_session_settings(&scope, &target)?[recover],
                false
            );
        }
        let read = || runtime.local_automation_settings(&caller, &mid, &ws, &sid);
        let set = |key: &'static str, expected, revision| {
            runtime
                .configure_local_automation_flag(&caller, &mid, &ws, &sid, key, expected, revision)
        };
        assert_eq!(
            read().await?["revisions"],
            json!({"recoverCapacity":0, "archiveAfterMerge":0})
        );
        assert_eq!(set(recover, false, 0).await?[recover], true);
        assert_eq!(
            set(recover, false, 0).await.unwrap_err().kind,
            PortErrorKind::Conflict
        );

        // A matching merged PR and checkpoint make enabling the flag actionable.
        // A stale window must neither change the rule nor create an archive receipt.
        store.write_source_checkpoint(
            &scope,
            &pull_request_checkpoint_id(&sid.0, pr),
            &json!({"revision":"merged:true","observedAt":1000,
                "data":{"provider":"github","prUrl":pr,"status":"merged"}}),
        )?;
        store.configure_session_settings(
            &scope,
            &sid,
            &owner,
            &json!({"archiveAfterMerge":true}),
            1000,
        )?;
        assert_eq!(
            set(archive, false, 0).await.unwrap_err().kind,
            PortErrorKind::Conflict
        );
        assert_eq!(set(archive, true, 1).await?[archive], false);
        assert_eq!(
            set(archive, false, 0).await.unwrap_err().kind,
            PortErrorKind::Conflict
        );
        assert!(store.actionable_receipts(&scope, i64::MAX, 8)?.is_empty());
        let settings = set(archive, false, 2).await?;
        assert_eq!(
            settings["revisions"],
            json!({"recoverCapacity":1, "archiveAfterMerge":3})
        );
        assert_eq!(read().await?, settings);
        assert_eq!(settings[archive], true);
        assert_eq!(settings[recover], true);
        let receipts = store.actionable_receipts(&scope, i64::MAX, 8)?;
        assert_eq!(receipts.len(), 1);
        assert_eq!(
            receipts[0].event["type"],
            "session.archive.enabled_with_merged_pr"
        );
        runtime.shutdown().await;
        Ok(())
    }
}
