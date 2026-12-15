#![forbid(unsafe_code)]

use crate::DaemonRuntime;
use lody_app::{PortErrorKind, PortResult, SessionId, StorageLeaseMode, WorkspaceId};
use lody_kernel::{
    PollTargetCandidate, RepoCooldownState, TokenBucketConfig, TokenBucketState,
    TokenConsumeOutcome, parse_github_pr_url, pull_request_checkpoint_id, record_repo_failure,
    select_due_targets_fairly, target_due_at_ms, try_consume_scope_token, workflow_checkpoint_id,
};
use lody_ports::{AutomationWorkspaceScope, PrPollerRepoCooldown, PrPollerScopeBucket};
use serde_json::{Value, json};
use std::collections::HashMap;

const DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS: i64 = 10_000;
const MAX_PR_POLL_BATCH_SIZE: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrPollTargetSpec {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub pr_url: String,
    pub scope_key: String,
    pub interval_ms: i64,
    pub token: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PrPollPassSummary {
    pub polled: usize,
    pub throttled: usize,
    pub failed: usize,
    pub next_due_at_ms: Option<i64>,
}

fn target_storage_key(workspace_id: &WorkspaceId, session_id: &SessionId, pr_url: &str) -> String {
    format!("{}:{}:{}", workspace_id.0, session_id.0, pr_url)
}

fn repo_lane_key(scope_key: &str, repository: &str) -> String {
    format!("{}:{}", scope_key, repository.to_ascii_lowercase())
}

pub async fn poll_github_targets(
    runtime: &DaemonRuntime,
    targets: &[PrPollTargetSpec],
    now_ms: i64,
) -> PortResult<PrPollPassSummary> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost || targets.is_empty() {
        return Ok(PrPollPassSummary::default());
    }

    let mut summary = PrPollPassSummary::default();
    let mut record_next = |candidate: i64| {
        summary.next_due_at_ms = Some(match summary.next_due_at_ms {
            Some(cur) => cur.min(candidate),
            None => candidate,
        });
    };

    let deps = std::sync::Arc::clone(&runtime.deps);
    let targets_owned = targets.to_vec();
    let (pre_scan_early_stop, mut parsed_targets, candidates, pre_scan_next) =
        tokio::task::spawn_blocking(move || -> PortResult<_> {
            let mut parsed_targets: HashMap<String, (PrPollTargetSpec, String, u64, String)> =
                HashMap::new();
            let mut candidates = Vec::new();
            let mut pre_next: Option<i64> = None;

            for spec in targets_owned {
                let Some((repo, pr_number)) = parse_github_pr_url(&spec.pr_url) else {
                    continue;
                };
                let t_key = target_storage_key(&spec.workspace_id, &spec.session_id, &spec.pr_url);
                let lane = repo_lane_key(&spec.scope_key, &repo);
                let last_success = match deps.pr_poller_store.read_target_last_success(&t_key) {
                    Ok(v) => v,
                    Err(err) if err.kind == PortErrorKind::Unavailable => {
                        return Ok((true, parsed_targets, candidates, pre_next));
                    }
                    Err(err) => return Err(err),
                };
                let cooldown = match deps.pr_poller_store.read_repo_cooldown(&lane) {
                    Ok(v) => v,
                    Err(err) if err.kind == PortErrorKind::Unavailable => {
                        return Ok((true, parsed_targets, candidates, pre_next));
                    }
                    Err(err) => return Err(err),
                };
                let candidate = PollTargetCandidate {
                    target_key: t_key.clone(),
                    repo_lane: lane.clone(),
                    last_success_at_ms: last_success,
                    last_attempt_at_ms: None,
                    interval_ms: spec.interval_ms.max(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS),
                    attempt_floor_ms: DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS,
                    repo_cooldown_until_ms: cooldown.as_ref().map(|c| c.next_retry_at_ms),
                };
                let due = target_due_at_ms(&candidate);
                if due > now_ms {
                    pre_next = Some(pre_next.map_or(due, |cur| cur.min(due)));
                }
                candidates.push(candidate);
                parsed_targets.insert(t_key, (spec, repo, pr_number, lane));
            }
            Ok((false, parsed_targets, candidates, pre_next))
        })
        .await
        .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))??;

    if let Some(due) = pre_scan_next {
        record_next(due);
    }
    if pre_scan_early_stop {
        return Ok(summary);
    }

    let selected = select_due_targets_fairly(&candidates, now_ms, MAX_PR_POLL_BATCH_SIZE);
    let bucket_cfg = TokenBucketConfig::default();

    for target_key in selected {
        let Some((spec, repo, pr_number, lane)) = parsed_targets.remove(&target_key) else {
            continue;
        };
        let deps = std::sync::Arc::clone(&runtime.deps);
        let scope_key = spec.scope_key.clone();
        let throttled_retry = tokio::task::spawn_blocking(move || -> PortResult<Option<i64>> {
            let prior_scope =
                deps.pr_poller_store
                    .read_scope(&scope_key)?
                    .map(|b| TokenBucketState {
                        tokens: b.tokens,
                        updated_at_ms: b.updated_at_ms,
                        frozen_until_ms: b.frozen_until_ms,
                    });
            match try_consume_scope_token(prior_scope.as_ref(), bucket_cfg, 1.0, now_ms) {
                TokenConsumeOutcome::Throttled {
                    next_state,
                    retry_at_ms,
                } => {
                    deps.pr_poller_store.write_scope(
                        &scope_key,
                        &PrPollerScopeBucket {
                            tokens: next_state.tokens,
                            updated_at_ms: next_state.updated_at_ms,
                            frozen_until_ms: next_state.frozen_until_ms,
                        },
                    )?;
                    Ok(Some(retry_at_ms))
                }
                TokenConsumeOutcome::Granted { next_state } => {
                    deps.pr_poller_store.write_scope(
                        &scope_key,
                        &PrPollerScopeBucket {
                            tokens: next_state.tokens,
                            updated_at_ms: next_state.updated_at_ms,
                            frozen_until_ms: next_state.frozen_until_ms,
                        },
                    )?;
                    Ok(None)
                }
            }
        })
        .await
        .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))??;

        if let Some(retry_at_ms) = throttled_retry {
            summary.throttled += 1;
            record_next(retry_at_ms);
            continue;
        }

        let client = std::sync::Arc::clone(&runtime.deps.github_poller);
        let repo_clone = repo.clone();
        let num = pr_number;
        let token_clone = spec.token.clone();
        let pr_res = tokio::task::spawn_blocking(move || {
            client.fetch_pull_request(&repo_clone, num, token_clone.as_deref())
        })
        .await
        .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))?;

        let pr_snap = match pr_res {
            Ok(snap) => snap,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %spec.workspace_id.0,
                    session_id = %spec.session_id.0,
                    repository = %repo,
                    pr_number = pr_number,
                    error_kind = %err.kind,
                    retry_after_ms = ?err.retry_after_ms,
                    "github pr poll failed"
                );
                let deps = std::sync::Arc::clone(&runtime.deps);
                let lane_c = lane.clone();
                let scope_key = spec.scope_key.clone();
                let next_retry_at_ms = tokio::task::spawn_blocking(move || -> PortResult<i64> {
                    let prior_cd = deps.pr_poller_store.read_repo_cooldown(&lane_c)?.map(|c| {
                        RepoCooldownState {
                            consecutive_failures: c.consecutive_failures,
                            next_retry_at_ms: c.next_retry_at_ms,
                            last_error_kind: c.last_error_kind,
                        }
                    });
                    let next_cd = record_repo_failure(
                        prior_cd.as_ref(),
                        &err.kind,
                        now_ms,
                        err.retry_after_ms,
                    );
                    deps.pr_poller_store.write_repo_cooldown(
                        &lane_c,
                        &PrPollerRepoCooldown {
                            consecutive_failures: next_cd.consecutive_failures,
                            next_retry_at_ms: next_cd.next_retry_at_ms,
                            last_error_kind: next_cd.last_error_kind,
                        },
                    )?;
                    if err.kind == "rate_limited"
                        && let Some(until) = err.retry_after_ms.filter(|t| *t > now_ms)
                    {
                        let cur = deps.pr_poller_store.read_scope(&scope_key)?;
                        deps.pr_poller_store.write_scope(
                            &scope_key,
                            &PrPollerScopeBucket {
                                tokens: cur.as_ref().map_or(0.0, |c| c.tokens),
                                updated_at_ms: now_ms,
                                frozen_until_ms: Some(until),
                            },
                        )?;
                    }
                    Ok(next_cd.next_retry_at_ms)
                })
                .await
                .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))??;
                summary.failed += 1;
                record_next(next_retry_at_ms);
                continue;
            }
        };

        let auto_scope = AutomationWorkspaceScope {
            machine_id: runtime.deps.machine_id.clone(),
            workspace_id: spec.workspace_id.clone(),
        };
        let pr_cp_id = pull_request_checkpoint_id(&spec.session_id.0, &spec.pr_url);
        let pr_cp = json!({
            "revision": format!("{}:{}:{}", pr_snap.state, pr_snap.head_sha, pr_snap.updated_at_ms),
            "observedAt": now_ms,
            "data": {
                "url": pr_snap.url,
                "repository": pr_snap.repository,
                "prNumber": pr_snap.pr_number,
                "state": pr_snap.state,
                "merged": pr_snap.merged,
                "headSha": pr_snap.head_sha,
                "updatedAt": pr_snap.updated_at_ms,
            }
        });

        let wf_res = if pr_snap.state == "open" && !pr_snap.merged && !pr_snap.head_sha.is_empty() {
            let client = std::sync::Arc::clone(&runtime.deps.github_poller);
            let repo_clone = pr_snap.repository.clone();
            let sha_clone = pr_snap.head_sha.clone();
            let token_clone = spec.token.clone();
            Some(
                tokio::task::spawn_blocking(move || {
                    client.fetch_workflow_runs(&repo_clone, &sha_clone, token_clone.as_deref())
                })
                .await
                .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))?,
            )
        } else {
            None
        };

        let deps = std::sync::Arc::clone(&runtime.deps);
        let spec_session_id = spec.session_id.clone();
        let lane_c = lane;
        let t_key = target_key;
        let pr_rev = pr_cp
            .get("revision")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let pr_head_sha = pr_snap.head_sha.clone();
        tokio::task::spawn_blocking(move || -> PortResult<()> {
            let prior_pr = deps
                .automation_store
                .read_source_checkpoint(&auto_scope, &pr_cp_id)?;
            let prior_pr_rev = prior_pr
                .as_ref()
                .and_then(|v| v.get("revision"))
                .and_then(Value::as_str);
            let prior_pr_head = prior_pr
                .as_ref()
                .and_then(|v| v.pointer("/data/headSha"))
                .and_then(Value::as_str);
            let pr_changed = prior_pr_rev != pr_rev.as_deref();
            let pr_head_changed = prior_pr_head != Some(pr_head_sha.as_str());
            lody_telemetry::ResultObserveExt::log_warn_if_err(
                deps.automation_store
                    .write_source_checkpoint(&auto_scope, &pr_cp_id, &pr_cp),
                "pr_poller.write_pr_checkpoint",
            );
            if pr_changed {
                lody_telemetry::ResultObserveExt::log_warn_if_err(
                    deps.automation_store.invalidate_reads(
                        &auto_scope,
                        "github.pullRequests",
                        &spec_session_id,
                        now_ms,
                    ),
                    "pr_poller.invalidate_pr_reads",
                );
            }
            let mut wf_changed = pr_head_changed;
            if let Some(Ok(wf_snap)) = wf_res {
                let wf_cp_id = workflow_checkpoint_id(
                    &spec_session_id.0,
                    &wf_snap.repository,
                    &wf_snap.head_sha,
                );
                let prior_wf = deps
                    .automation_store
                    .read_source_checkpoint(&auto_scope, &wf_cp_id)?;
                let prior_wf_rev = prior_wf
                    .as_ref()
                    .and_then(|v| v.get("revision"))
                    .and_then(Value::as_str);
                if prior_wf_rev != Some(wf_snap.revision.as_str()) {
                    wf_changed = true;
                }
                let wf_cp = json!({
                    "revision": wf_snap.revision,
                    "observedAt": wf_snap.observed_at_ms,
                    "data": {
                        "repository": wf_snap.repository,
                        "headSha": wf_snap.head_sha,
                        "gap": wf_snap.gap,
                        "runs": wf_snap.runs,
                    }
                });
                lody_telemetry::ResultObserveExt::log_warn_if_err(
                    deps.automation_store
                        .write_source_checkpoint(&auto_scope, &wf_cp_id, &wf_cp),
                    "pr_poller.write_workflow_checkpoint",
                );
            }
            if wf_changed {
                lody_telemetry::ResultObserveExt::log_warn_if_err(
                    deps.automation_store.invalidate_reads(
                        &auto_scope,
                        "github.workflowRuns",
                        &spec_session_id,
                        now_ms,
                    ),
                    "pr_poller.invalidate_wf_reads",
                );
            }
            deps.pr_poller_store.clear_repo_cooldown(&lane_c)?;
            deps.pr_poller_store
                .write_target_last_success(&t_key, now_ms)?;
            Ok(())
        })
        .await
        .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))??;

        summary.polled += 1;
        record_next(now_ms.saturating_add(spec.interval_ms.max(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS)));
        runtime.wake_workspace_supervisor(&spec.workspace_id);
    }

    Ok(summary)
}
