#![forbid(unsafe_code)]

//! PR/MR lifecycle event emission and `session.archive` automation execution.

use crate::automation_runner::{DISPATCH_RECONCILE_DELAY_MS, unwrap_source_checkpoint};
use crate::mcp_session_read_helpers::{
    NormalizedSessionMeta, normalize_meta_from_fields, parse_timestamp_ms,
};
use crate::session_cleanup::resolve_tree_parent_id;
use crate::{DaemonDependencies, DaemonRuntime};
use lody_app::{PortError, PortErrorKind, PortResult, SessionId, UserId, WorkspaceId};
use lody_kernel::session::policy::{ArchiveDescendant, ArchiveStep};
use lody_kernel::{automation_identity, parse_github_pr_url, pull_request_checkpoint_id};
use lody_ports::{
    AutomationReceiptPatch, AutomationReceiptRecord, AutomationReceiptState,
    AutomationWorkspaceScope, SessionPullRequestLink, SessionRunStatus, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::Arc;

const ARCHIVE_ENABLED_WITH_MERGED_PR: &str = "session.archive.enabled_with_merged_pr";
const PR_EVENT_GAP_THRESHOLD_MS: i64 = 10 * 60_000;
const ARCHIVE_RETRY_DELAY_MS: i64 = 15_000;

/// Normalizes a PR/MR URL to a repository identity key matching TS `prRepoIdentity`.
fn pr_repo_identity(url: &str) -> Option<String> {
    if let Some((repo, _)) = parse_github_pr_url(url) {
        return Some(format!(
            "github|https://github.com|{}",
            repo.to_ascii_lowercase()
        ));
    }
    let trimmed = url.trim().split(['?', '#']).next()?;
    if let Some((prefix, rest)) = trimmed.split_once("/-/merge_requests/") {
        let mr_ok = rest
            .split('/')
            .next()
            .and_then(|s| s.parse::<u64>().ok())
            .is_some();
        if mr_ok {
            return Some(format!("gitlab|{}", prefix.to_ascii_lowercase()));
        }
    }
    None
}

fn correlation_id_for_pr(
    provider: &str,
    url: &str,
    repo_full_name: &str,
    pr_number: u64,
) -> String {
    if provider == "gitlab"
        && let Ok(parsed) = url::Url::parse(url)
        && let Some(host) = parsed.host_str()
    {
        let host_with_port = match parsed.port() {
            Some(port) => format!("{host}:{port}"),
            None => host.to_string(),
        }
        .to_ascii_lowercase();
        return format!("{provider}/{host_with_port}/repo/{repo_full_name}/pr/{pr_number}");
    }
    format!("{provider}/repo/{repo_full_name}/pr/{pr_number}")
}

fn build_archive_intent(session_id: &str, event_id: &str, pr_url: &str) -> Value {
    json!({
        "key": event_id,
        "condition": {
            "kind": "session.group.settled",
            "parameters": { "rootId": session_id }
        },
        "guard": {
            "kind": "github.pr.is_merged",
            "parameters": { "prUrl": pr_url }
        },
        "action": {
            "kind": "session.archive",
            "parameters": { "sessionId": session_id }
        }
    })
}

fn archive_rules_for_session(
    deps: &DaemonDependencies,
    scope: &AutomationWorkspaceScope,
    session_id: &str,
) -> Vec<Value> {
    deps.automation_store
        .list_enabled_policy_rules(scope, "archive-after-merge")
        .unwrap_or_default()
        .into_iter()
        .filter(|rule| rule.pointer("/scope/sessionId").and_then(Value::as_str) == Some(session_id))
        .collect()
}

/// Emits `github.pr.<status>` when a PR/MR checkpoint transitions status, and publishes
/// `session.archive` receipts for enabled `archive-after-merge` rules on `merged`.
///
/// Returns `true` when at least one receipt was created and the supervisor should wake.
pub(crate) fn maybe_emit_pr_status_event(
    deps: &DaemonDependencies,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    pr_url: &str,
    prior_cp: Option<&Value>,
    new_cp: &Value,
    now_ms: i64,
) -> bool {
    let Some(prior) = prior_cp.and_then(unwrap_source_checkpoint) else {
        return false;
    };
    let Some(current) = unwrap_source_checkpoint(new_cp) else {
        return false;
    };
    let Some(prior_status) = prior.data.get("status").and_then(Value::as_str) else {
        return false;
    };
    let Some(new_status) = current.data.get("status").and_then(Value::as_str) else {
        return false;
    };
    if prior_status == new_status {
        return false;
    }

    let provider = current
        .data
        .get("provider")
        .and_then(Value::as_str)
        .unwrap_or("github");
    let repo_full_name = current
        .data
        .get("repoFullName")
        .or_else(|| current.data.get("repository"))
        .and_then(Value::as_str)
        .unwrap_or(pr_url);
    let pr_number = current
        .data
        .get("prNumber")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let provider_updated_at = current
        .data
        .get("providerUpdatedAt")
        .and_then(Value::as_i64)
        .unwrap_or(now_ms);
    let event_id = format!(
        "{}:{pr_number}:{provider_updated_at}:{new_status}",
        session_id.0
    );
    let completeness = if prior
        .observed_at
        .is_some_and(|at| now_ms.saturating_sub(at) > PR_EVENT_GAP_THRESHOLD_MS)
    {
        "gap"
    } else {
        "observed"
    };
    let event = json!({
        "id": event_id,
        "source": format!("{provider}/repo/{repo_full_name}"),
        "type": format!("github.pr.{new_status}"),
        "version": 1,
        "subject": format!("pr/{pr_number}"),
        "occurredAt": provider_updated_at,
        "observedAt": now_ms,
        "scope": {
            "workspaceId": scope.workspace_id.0,
            "sessionId": session_id.0,
        },
        "data": {
            "provider": provider,
            "repoFullName": repo_full_name,
            "prUrl": pr_url,
            "prNumber": pr_number,
            "status": new_status,
            "branch": current.data.get("branch").cloned().unwrap_or(Value::Null),
            "headSha": current.data.get("headSha").cloned().unwrap_or(Value::Null),
            "headRepository": current.data.get("headRepository").cloned().unwrap_or(Value::Null),
        },
        "provenance": "poll",
        "completeness": completeness,
        "correlationId": correlation_id_for_pr(provider, pr_url, repo_full_name, pr_number),
        "depth": 0,
    });

    if new_status != "merged" {
        deps.automation_store
            .publish_event_and_policy_receipt(scope, &event, None, None, "", now_ms)
            .log_warn_if_err("automation.publish_pr_status_event");
        return false;
    }

    let rules = archive_rules_for_session(deps, scope, &session_id.0);
    if rules.is_empty() {
        deps.automation_store
            .publish_event_and_policy_receipt(scope, &event, None, None, "", now_ms)
            .log_warn_if_err("automation.publish_pr_merged_event");
        return false;
    }

    let intent = build_archive_intent(&session_id.0, &event_id, pr_url);
    let mut created_any = false;
    for rule in rules {
        match deps.automation_store.publish_event_and_policy_receipt(
            scope,
            &event,
            Some(&rule),
            Some(&intent),
            &event_id,
            now_ms,
        ) {
            Ok(Some(_)) => created_any = true,
            Ok(None) => {}
            Err(err) => {
                Err::<(), _>(err).log_warn_if_err("automation.publish_archive_after_merge_receipt");
            }
        }
    }
    created_any
}

fn current_pull_requests_by_repo(links: &[SessionPullRequestLink]) -> Vec<&SessionPullRequestLink> {
    let mut last_by_repo: HashMap<String, usize> = HashMap::new();
    for (idx, link) in links.iter().enumerate() {
        if let Some(id) = pr_repo_identity(&link.url) {
            last_by_repo.insert(id, idx);
        }
    }
    links
        .iter()
        .enumerate()
        .filter(|(idx, link)| {
            pr_repo_identity(&link.url)
                .and_then(|id| last_by_repo.get(&id).copied())
                .is_none_or(|last| last == *idx)
        })
        .map(|(_, link)| link)
        .collect()
}

/// Admits already-merged PRs when `archiveAfterMerge` is enabled (TS `admitCurrentMergedPrs`).
pub(crate) fn maybe_admit_merged_prs_on_configure(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    session_id: &SessionId,
    settings: &Value,
    now_ms: i64,
) -> bool {
    let Some(val) = settings.get("archiveAfterMerge") else {
        return false;
    };
    if val == &Value::Bool(false) {
        return false;
    }
    let rules = archive_rules_for_session(&runtime.deps, scope, &session_id.0);
    let Some(rule) = rules.first() else {
        return false;
    };
    let revision = rule.get("revision").and_then(Value::as_u64).unwrap_or(1);
    let Ok(Some(links)) = read_pr_owner_links(runtime, &scope.workspace_id, session_id) else {
        return false;
    };

    let mut created_any = false;
    for pr in current_pull_requests_by_repo(&links) {
        if pr.status != "merged" {
            continue;
        }
        let cp_id = pull_request_checkpoint_id(&session_id.0, &pr.url);
        let cp_merged = runtime
            .deps
            .automation_store
            .read_source_checkpoint(scope, &cp_id)
            .ok()
            .flatten()
            .and_then(|raw| {
                unwrap_source_checkpoint(&raw)
                    .map(|u| u.data.get("status").and_then(Value::as_str) == Some("merged"))
            })
            .unwrap_or(false);
        if !cp_merged {
            continue;
        }
        let rev_str = revision.to_string();
        let event_id = automation_identity(&[
            ARCHIVE_ENABLED_WITH_MERGED_PR,
            &session_id.0,
            &rev_str,
            &pr.url,
        ]);
        let event = json!({
            "id": event_id,
            "source": "lody/archive-after-merge",
            "type": ARCHIVE_ENABLED_WITH_MERGED_PR,
            "version": 1,
            "subject": pr.url,
            "observedAt": now_ms,
            "scope": {
                "workspaceId": scope.workspace_id.0,
                "sessionId": session_id.0,
            },
            "data": { "prUrl": pr.url },
            "provenance": "command",
            "completeness": "observed",
            "depth": 0,
        });
        let intent = build_archive_intent(&session_id.0, &event_id, &pr.url);
        match runtime
            .deps
            .automation_store
            .publish_event_and_policy_receipt(
                scope,
                &event,
                Some(rule),
                Some(&intent),
                &event_id,
                now_ms,
            ) {
            Ok(Some(_)) => created_any = true,
            Ok(None) => {}
            Err(err) => Err::<(), _>(err).log_warn_if_err("automation.admit_current_merged_pr"),
        }
    }
    created_any
}

fn read_pr_owner_links(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) -> PortResult<Option<Vec<SessionPullRequestLink>>> {
    if let Some(links) = runtime
        .deps
        .engine
        .read_effective_linked_pull_requests(workspace_id, session_id)?
        && !links.is_empty()
    {
        return Ok(Some(links));
    }
    let parent_sid = runtime.loro_runner.as_ref().and_then(|runner| {
        runner
            .data_plane
            .read_session_meta_fields_map(workspace_id, &session_id.0)
            .ok()
            .flatten()
            .and_then(|fields| {
                fields
                    .get("parentSessionId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(|s| SessionId(s.to_string()))
            })
    });
    if let Some(parent) = parent_sid {
        return runtime
            .deps
            .engine
            .read_effective_linked_pull_requests(workspace_id, &parent);
    }
    Ok(Some(Vec::new()))
}

fn retains_session_archive_grant(
    receipt: &AutomationReceiptRecord,
    current_rule: &Value,
    target_session_id: &str,
    machine_id: &str,
    workspace_id: &str,
) -> bool {
    if current_rule.get("enabled").and_then(Value::as_bool) != Some(true)
        || current_rule.get("ownerUserId") != receipt.rule.get("ownerUserId")
        || current_rule.get("ownerMachineId").and_then(Value::as_str) != Some(machine_id)
        || current_rule
            .pointer("/scope/workspaceId")
            .and_then(Value::as_str)
            != Some(workspace_id)
    {
        return false;
    }
    let event_session_id = receipt
        .event
        .pointer("/scope/sessionId")
        .and_then(Value::as_str);
    let grants = [&receipt.rule["grants"], &current_rule["grants"]];
    grants.iter().all(|grant| {
        let has_action = grant
            .get("actions")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("session.archive")));
        if !has_action {
            return false;
        }
        let has_session = grant
            .get("sessionIds")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(target_session_id)));
        let allow_linked = grant
            .get("allowLinkedSession")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && event_session_id == Some(target_session_id);
        has_session || allow_linked
    })
}

pub(crate) fn collect_contained_session_ids(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    root_id: &str,
) -> Vec<String> {
    let mut parent_to_children: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let dp = runtime
        .loro_runner
        .as_ref()
        .map(|runner| Arc::clone(&runner.data_plane))
        .or_else(|| runtime.data_plane_slot.read().clone());
    if let Some(dp) = dp
        && let Ok(entries) = dp.list_workspace_session_meta_fields(workspace_id)
    {
        for (session_id, fields) in entries {
            let deleted_in_fields = fields
                .get("isDeleted")
                .and_then(Value::as_bool)
                .unwrap_or(false)
                || fields.get("deletedAt").is_some_and(|v| !v.is_null());
            let deleted_in_engine = runtime
                .deps
                .engine
                .read_session_meta(workspace_id, &SessionId(session_id.clone()))
                .ok()
                .flatten()
                .is_some_and(|m| m.deleted);
            if deleted_in_fields || deleted_in_engine {
                continue;
            }
            if let Some(parent) = fields
                .get("parentSessionId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                parent_to_children
                    .entry(parent.to_string())
                    .or_default()
                    .push(session_id);
            }
        }
    }

    let mut descendants = Vec::new();
    let mut queue = vec![root_id.to_string()];
    let mut seen = BTreeSet::from([root_id.to_string()]);
    while let Some(parent) = queue.pop() {
        if let Some(mut children) = parent_to_children.remove(&parent) {
            children.sort();
            for child in children {
                if seen.insert(child.clone()) {
                    descendants.push(child.clone());
                    queue.push(child);
                }
            }
        }
    }
    descendants
}

enum GuardCheck {
    Pass,
    Retry(&'static str),
    Superseded(&'static str),
}

fn check_pr_merged_guard(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    pr_url: &str,
) -> GuardCheck {
    let Some(event_sid_str) = receipt
        .event
        .pointer("/scope/sessionId")
        .and_then(Value::as_str)
    else {
        return GuardCheck::Retry("source_session_unlinked");
    };
    let event_sid = SessionId(event_sid_str.to_string());
    let Ok(Some(links)) = read_pr_owner_links(runtime, &scope.workspace_id, &event_sid) else {
        return GuardCheck::Retry("source_session_unavailable");
    };
    let Some(repo_id) = pr_repo_identity(pr_url) else {
        return GuardCheck::Retry("pr_link_unconfirmed");
    };
    let Some(current_pr) = links
        .iter()
        .rfind(|item| pr_repo_identity(&item.url).as_deref() == Some(repo_id.as_str()))
    else {
        return GuardCheck::Retry("pr_link_unconfirmed");
    };
    if current_pr.url != pr_url {
        return GuardCheck::Superseded("pr_superseded");
    }
    let cp_id = pull_request_checkpoint_id(event_sid_str, pr_url);
    let Ok(Some(raw_cp)) = runtime
        .deps
        .automation_store
        .read_source_checkpoint(scope, &cp_id)
    else {
        return GuardCheck::Retry("pr_observation_missing");
    };
    let Some(unwrapped) = unwrap_source_checkpoint(&raw_cp) else {
        return GuardCheck::Retry("pr_observation_missing");
    };
    if unwrapped.data.get("status").and_then(Value::as_str) == Some("merged")
        && current_pr.status == "merged"
    {
        return GuardCheck::Pass;
    }
    GuardCheck::Retry("pr_not_merged")
}

fn check_target_settled(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    target_id: &str,
    excluding_receipt_id: &str,
    unfinished_receipts: &[AutomationReceiptRecord],
) -> Option<&'static str> {
    let sid = SessionId(target_id.to_string());
    let meta = match runtime
        .deps
        .engine
        .read_session_meta(&scope.workspace_id, &sid)
    {
        Ok(Some(m)) => m,
        Ok(None) => return Some("session_unavailable"),
        Err(_) => return Some("session_unavailable"),
    };
    if meta.deleted {
        return None;
    }
    if meta.owner_machine_id != runtime.deps.machine_id {
        return Some("owner_unavailable");
    }
    if runtime
        .loro_runner
        .as_ref()
        .is_some_and(|r| r.is_session_busy_or_active(&scope.workspace_id, target_id))
        || meta.status == SessionRunStatus::Running
        || crate::notifications::has_pending_delegated_work(
            runtime.deps.inbox.as_ref(),
            &runtime.deps.machine_id,
            &scope.workspace_id,
            target_id,
        )
    {
        return Some("session_work_active");
    }
    if meta.latest_user_msg_id.is_some() && meta.latest_user_msg_id != meta.last_handled_user_msg_id
    {
        return Some("input_pending");
    }
    if meta.queued_count > 0 {
        return Some("queue_pending");
    }
    let dp = runtime
        .loro_runner
        .as_ref()
        .map(|runner| Arc::clone(&runner.data_plane))
        .or_else(|| runtime.data_plane_slot.read().clone());
    if let Some(dp) = dp
        && crate::session_goal::has_active_goal(dp.as_ref(), &scope.workspace_id, target_id)
    {
        return Some("goal_active");
    }
    let has_other_receipt = unfinished_receipts.iter().any(|r| {
        r.id != excluding_receipt_id
            && !r.state.is_terminal()
            && r.session_id.as_ref().is_some_and(|s| s.0 == target_id)
            && r.intent.pointer("/action/kind").and_then(Value::as_str) != Some("session.archive")
    });
    if has_other_receipt {
        return Some("automation_work_pending");
    }
    None
}

async fn patch_receipt(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    state: AutomationReceiptState,
    reason: &str,
    retry_at: Option<i64>,
    now_ms: i64,
) -> PortResult<()> {
    let deps = Arc::clone(&runtime.deps);
    let scope_c = scope.clone();
    let rid = receipt.id.clone();
    let expected = receipt.state;
    let patch = AutomationReceiptPatch {
        state,
        reason: Some(reason.to_string()),
        turn_id: receipt.turn_id.clone(),
        attempts: receipt.attempts,
        retry_at,
        now_ms,
    };
    tokio::task::spawn_blocking(move || {
        deps.automation_store
            .update_receipt_if_state(&scope_c, &rid, expected, &patch)
    })
    .await
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    Ok(())
}

/// Executes a `session.archive` automation receipt through `DaemonRuntime::archive_single_session`.
pub(crate) async fn execute_archive_receipt(
    runtime: &DaemonRuntime,
    scope: &AutomationWorkspaceScope,
    receipt: &AutomationReceiptRecord,
    now_ms: i64,
) -> PortResult<()> {
    if !matches!(
        runtime.resolve_workspace_mode(&scope.workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return patch_receipt(
            runtime,
            scope,
            receipt,
            AutomationReceiptState::Blocked,
            "workspace_mode_unsupported",
            None,
            now_ms,
        )
        .await;
    }

    let Some(target_sid) = receipt
        .intent
        .pointer("/action/parameters/sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| receipt.session_id.as_ref().map(|s| s.0.as_str()))
        .map(ToOwned::to_owned)
    else {
        return patch_receipt(
            runtime,
            scope,
            receipt,
            AutomationReceiptState::Failed,
            "missing_target_session",
            None,
            now_ms,
        )
        .await;
    };

    let deps_chk = Arc::clone(&runtime.deps);
    let scope_chk = scope.clone();
    let rt_chk = runtime.clone();
    let receipt_chk = receipt.clone();
    let target_chk = target_sid.clone();
    enum ArchivePreflight {
        Archive(Vec<String>),
        Patch {
            state: AutomationReceiptState,
            reason: &'static str,
            retry_at: Option<i64>,
        },
    }

    let preflight =
        tokio::task::spawn_blocking(move || -> PortResult<ArchivePreflight> {
            let rules = deps_chk
                .automation_store
                .list_enabled_policy_rules(&scope_chk, "archive-after-merge")?;
            let rule_id = receipt_chk.rule.get("id").and_then(Value::as_str);
            let current_rule = rules
                .iter()
                .find(|r| r.get("id").and_then(Value::as_str) == rule_id);
            let Some(rule) = current_rule else {
                return Ok(ArchivePreflight::Patch {
                    state: AutomationReceiptState::Blocked,
                    reason: "authorization_revoked",
                    retry_at: None,
                });
            };
            if !retains_session_archive_grant(
                &receipt_chk,
                rule,
                &target_chk,
                &deps_chk.machine_id.0,
                &scope_chk.workspace_id.0,
            ) {
                return Ok(ArchivePreflight::Patch {
                    state: AutomationReceiptState::Blocked,
                    reason: "authorization_revoked",
                    retry_at: None,
                });
            }

            let descendants =
                collect_contained_session_ids(&rt_chk, &scope_chk.workspace_id, &target_chk);
            let mut all_targets = descendants.clone();
            all_targets.push(target_chk.clone());

            let all_archived = all_targets.iter().all(|sid| {
                rt_chk.is_session_archived(&scope_chk.workspace_id, &SessionId(sid.clone()))
                    || deps_chk
                        .engine
                        .read_session_meta(&scope_chk.workspace_id, &SessionId(sid.clone()))
                        .ok()
                        .flatten()
                        .is_some_and(|m| m.status == SessionRunStatus::Archived || m.deleted)
            });
            if all_archived {
                return Ok(ArchivePreflight::Patch {
                    state: AutomationReceiptState::Settled,
                    reason: "archive_already_committed",
                    retry_at: None,
                });
            }

            if let Some(pr_url) = receipt_chk
                .intent
                .pointer("/guard/parameters/prUrl")
                .and_then(Value::as_str)
                .or_else(|| {
                    receipt_chk
                        .event
                        .pointer("/data/prUrl")
                        .and_then(Value::as_str)
                })
            {
                match check_pr_merged_guard(&rt_chk, &scope_chk, &receipt_chk, pr_url) {
                    GuardCheck::Pass => {}
                    GuardCheck::Superseded(reason) => {
                        return Ok(ArchivePreflight::Patch {
                            state: AutomationReceiptState::Superseded,
                            reason,
                            retry_at: None,
                        });
                    }
                    GuardCheck::Retry(reason) => {
                        return Ok(ArchivePreflight::Patch {
                            state: AutomationReceiptState::Blocked,
                            reason,
                            retry_at: Some(now_ms.saturating_add(ARCHIVE_RETRY_DELAY_MS)),
                        });
                    }
                }
            }

            let unfinished = deps_chk
                .automation_store
                .actionable_receipts(&scope_chk, i64::MAX, 256)
                .unwrap_or_default();
            for sid in &all_targets {
                if let Some(reason) =
                    check_target_settled(&rt_chk, &scope_chk, sid, &receipt_chk.id, &unfinished)
                {
                    return Ok(ArchivePreflight::Patch {
                        state: AutomationReceiptState::Blocked,
                        reason,
                        retry_at: Some(now_ms.saturating_add(
                            DISPATCH_RECONCILE_DELAY_MS.max(ARCHIVE_RETRY_DELAY_MS),
                        )),
                    });
                }
            }

            // Descendants first, root last (matching TS `authority.archive`).
            Ok(ArchivePreflight::Archive(all_targets))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    let archive_order = match preflight {
        ArchivePreflight::Archive(order) => order,
        ArchivePreflight::Patch {
            state,
            reason,
            retry_at,
        } => {
            return patch_receipt(runtime, scope, receipt, state, reason, retry_at, now_ms).await;
        }
    };

    if let Some(owner_uid_str) = receipt
        .rule
        .get("ownerUserId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        let owner_uid = UserId(owner_uid_str.to_string());
        for sid in &archive_order {
            match runtime
                .verify_owned_automation_session(
                    &scope.workspace_id,
                    &SessionId(sid.clone()),
                    &owner_uid,
                )
                .await
            {
                Ok(()) => {}
                Err(err) if err.kind == PortErrorKind::Conflict => {}
                Err(err) if err.kind == PortErrorKind::Forbidden => {
                    return patch_receipt(
                        runtime,
                        scope,
                        receipt,
                        AutomationReceiptState::Blocked,
                        "permission_denied",
                        None,
                        now_ms,
                    )
                    .await;
                }
                Err(err) if err.kind == PortErrorKind::Unavailable => {
                    return patch_receipt(
                        runtime,
                        scope,
                        receipt,
                        AutomationReceiptState::Blocked,
                        "permission_unconfirmed",
                        Some(now_ms.saturating_add(ARCHIVE_RETRY_DELAY_MS)),
                        now_ms,
                    )
                    .await;
                }
                Err(_) => {
                    return patch_receipt(
                        runtime,
                        scope,
                        receipt,
                        AutomationReceiptState::Blocked,
                        "session_unavailable",
                        Some(now_ms.saturating_add(ARCHIVE_RETRY_DELAY_MS)),
                        now_ms,
                    )
                    .await;
                }
            }
        }
    }

    for sid in &archive_order {
        runtime
            .archive_single_session(&scope.workspace_id, &SessionId(sid.clone()))
            .await?;
    }

    patch_receipt(
        runtime,
        scope,
        receipt,
        AutomationReceiptState::Settled,
        "session_archived",
        None,
        now_ms,
    )
    .await?;
    runtime
        .settle_after_archive(&scope.workspace_id, &target_sid, &archive_order)
        .await;
    Ok(())
}

impl DaemonRuntime {
    /// The archive (including its receipt) has committed. Never wait for independent
    /// work to finish, and only descend through a successful write or a hidden row.
    pub(crate) async fn settle_after_archive(
        &self,
        ws: &WorkspaceId,
        root: &str,
        archived: &[String],
    ) {
        let Some(dp) = self.data_plane_slot.read().clone() else {
            return;
        };
        let Some(rows) = dp
            .list_workspace_session_meta_fields(ws)
            .warn_on_err("archive.list_descendants")
        else {
            return;
        };
        let Some((_, fields)) = rows.iter().find(|(id, _)| id == root) else {
            return;
        };
        let owner = normalize_meta_from_fields(root, fields, 0);
        let scope = AutomationWorkspaceScope {
            workspace_id: ws.clone(),
            machine_id: self.deps.machine_id.clone(),
        };
        if owner.machine_id != self.deps.machine_id.0
            || fields.get("isDeleted") == Some(&Value::Bool(true))
            || fields.get("deletedAt").is_some_and(|v| !v.is_null())
        {
            return;
        }
        let Some(receipts) = self
            .deps
            .automation_store
            .actionable_receipts(&scope, i64::MAX, 256)
            .warn_on_err("archive.read_receipts")
        else {
            return;
        };
        // SQLite caps this query. A full page cannot establish absence of work.
        if receipts.len() == 256 {
            return;
        }
        let now = self.deps.clock.now_server_epoch_ms().as_i64();
        let mut tabs = BTreeMap::<String, Vec<String>>::new();
        let mut children = BTreeMap::<String, Vec<String>>::new();
        let mut seen: BTreeSet<_> = archived.iter().cloned().collect();
        seen.insert(root.to_owned());
        let mut hidden = BTreeSet::new();
        for (id, fields) in rows {
            if fields.get("isArchived") == Some(&Value::Bool(true)) {
                hidden.insert(id.clone());
            }
            if seen.contains(&id) {
                continue;
            }
            if let Some(parent) = crate::text::non_empty_str(fields.get("parentSessionId")) {
                tabs.entry(parent.to_owned()).or_default().push(id);
            } else if let Some(parent) = resolve_tree_parent_id(&fields) {
                children.entry(parent).or_default().push(id);
            }
        }
        // Archive tombstones can be in-memory only after a failed metadata write.
        if !seen.is_subset(&hidden) {
            return;
        }
        let mut stack: Vec<_> = seen.iter().cloned().collect();
        while let Some(parent) = stack.pop() {
            'branch: for id in children.remove(&parent).unwrap_or_default() {
                let archived_root = hidden.contains(&id);
                let mut group = vec![(SessionId(id), parent.clone())];
                let mut index = 0;
                while index < group.len() {
                    let sid = &group[index].0;
                    if !seen.insert(sid.0.clone()) {
                        continue 'branch;
                    }
                    if !hidden.contains(&sid.0)
                        && let Some(handle) = self.session_handle(ws, sid)
                        && !matches!(
                            tokio::time::timeout(
                                std::time::Duration::from_millis(100),
                                handle.inspect_status(self.deps.clock.now_epoch_ms().as_u64())
                            )
                            .await,
                            Ok(Ok((lody_kernel::SessionPhase::Idle { .. }, false)))
                        )
                    {
                        continue 'branch;
                    }
                    let member = sid.0.clone();
                    for tab in tabs.remove(&member).unwrap_or_default() {
                        if !archived_root || hidden.contains(&tab) {
                            group.push((SessionId(tab), member.clone()));
                        }
                    }
                    index += 1;
                }
                let descend =
                    self.settle_archive_child(dp.as_ref(), &scope, &owner, &group, &receipts, now);
                if descend.warn_on_err("archive.settle_child") == Some(true) {
                    stack.extend(group.into_iter().map(|(sid, _)| sid.0));
                }
            }
        }
    }

    fn settle_archive_child(
        &self,
        dp: &dyn lody_ports::DataPlaneSyncPort,
        scope: &AutomationWorkspaceScope,
        owner: &NormalizedSessionMeta,
        group: &[(SessionId, String)],
        receipts: &[AutomationReceiptRecord],
        now: i64,
    ) -> PortResult<bool> {
        let ws = &scope.workspace_id;
        let mut aggregate: Option<ArchiveDescendant> = None;
        for (sid, parent) in group {
            let id = &sid.0;
            let Some(raw) = dp.read_session_meta_fields_map(ws, id)? else {
                return Ok(false);
            };
            let Some(state) = self.deps.engine.read_session_meta(ws, sid)? else {
                return Ok(false);
            };
            let meta = normalize_meta_from_fields(id, &raw, 0);
            if state.deleted
                || raw.get("isDeleted") == Some(&Value::Bool(true))
                || raw.get("deletedAt").is_some_and(|v| !v.is_null())
                || resolve_tree_parent_id(&raw).as_deref() != Some(parent.as_str())
                || meta.parent_session_id.is_some() != aggregate.is_some()
            {
                return Ok(false);
            }
            // The engine honors explicit isArchived=false over a stale archived status.
            let hidden = state.status == SessionRunStatus::Archived;
            if !hidden
                && (meta.machine_id != owner.machine_id
                    || meta.execution_context != owner.execution_context
                    || (meta.has_explicit_owner, &meta.owner_user_id)
                        != (owner.has_explicit_owner, &owner.owner_user_id)
                    || aggregate.is_some_and(|root| root.hidden))
            {
                return Ok(false);
            }
            let waiting = || match self
                .deps
                .automation_store
                .list_waits(scope, None, Some(sid))
            {
                Ok(waits) => Ok(waits.iter().any(|w| !w.state.is_terminal())),
                Err(err) => crate::ignore_unwired(Err(err)).map(|()| false),
            };
            let status = raw
                .get("status")
                .and_then(|s| s.get("type").unwrap_or(s).as_str());
            let row = ArchiveDescendant {
                hidden,
                busy: !hidden
                    && (status.is_some_and(|s| s != "idle")
                        || state.status != SessionRunStatus::Idle
                        || meta
                            .processing_user_msg_id
                            .as_ref()
                            .is_some_and(|id| !meta.retired_user_turns.contains(id))
                        || meta.steer_turn_statuses.iter().any(|(id, status)| {
                            status == "pending" && !meta.retired_user_turns.contains(id)
                        })
                        || receipts
                            .iter()
                            .any(|r| r.session_id.as_ref() == Some(sid) && !r.state.is_terminal())
                        || check_target_settled(self, scope, id, "", receipts).is_some()
                        || dp.has_session_mq_rows(ws, id)?
                        || waiting()?),
                open_pr: state
                    .linked_pull_requests
                    .iter()
                    .any(|pr| matches!(pr.status.as_str(), "open" | "draft")),
                snoozed_until: parse_timestamp_ms(raw.get("snoozedUntil")),
                settled_at: meta.settled_at_ms,
                activity_at: meta
                    .created_at_ms
                    .max(parse_timestamp_ms(raw.get("lastMessageAt")).unwrap_or(0))
                    .max(parse_timestamp_ms(raw.get("activityAt")).unwrap_or(0)),
            };
            aggregate = Some(aggregate.map_or(row, |root| root.with_tab(row)));
        }
        let (Some(row), Some((root, _))) = (aggregate, group.first()) else {
            return Ok(false);
        };
        match row.step(now) {
            ArchiveStep::Prune => Ok(false),
            ArchiveStep::Descend => Ok(true),
            ArchiveStep::Settle(at) => {
                dp.update_loro_session_meta_fields(
                    ws,
                    &root.0,
                    &BTreeMap::from([
                        ("settledAt".into(), json!(at)),
                        ("snoozedUntil".into(), Value::Null),
                    ]),
                )?;
                Ok(true)
            }
        }
    }
}
