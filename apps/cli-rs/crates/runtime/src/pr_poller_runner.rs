#![forbid(unsafe_code)]

use crate::DaemonRuntime;
use crate::pr_github_credentials::{
    ResolvedGithubPollCredential, invalidate_github_poll_credential, resolve_github_poll_credential,
};
use lody_app::{PortErrorKind, PortResult, SessionId, StorageLeaseMode, WorkspaceId};
use lody_kernel::{
    PollTargetCandidate, PrCheckStatus, PrMergeability, PrStatus, RepoCooldownState,
    TokenBucketConfig, TokenBucketState, TokenConsumeOutcome, parse_github_pr_url,
    pull_request_checkpoint_id, record_repo_failure, select_due_targets_fairly, target_due_at_ms,
    try_consume_scope_token, workflow_checkpoint_id,
};
use lody_ports::{
    AutomationReceiptState, AutomationWorkspaceScope, GithubPollError, GithubPullRequestSnapshot,
    MachinePrPollSessionMeta, PrPollerRepoCooldown, PrPollerScopeBucket, SessionRunStatus,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::process::Stdio;
use std::time::Duration;

#[path = "pr_association.rs"]
pub(crate) mod pr_association;
#[path = "pr_branch_discovery.rs"]
pub(crate) mod pr_branch_discovery;

const DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS: i64 = 10_000;
const MAX_PR_POLL_BATCH_SIZE: usize = 16;
const AMBIENT_GH_TOKEN_CACHE_TTL_MS: u64 = 60_000;
const GH_CLI_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrPollTargetSpec {
    pub workspace_id: WorkspaceId,
    /// Owner session that receives linkage/lifecycle writeback.
    pub session_id: SessionId,
    /// Sessions whose checkpoints receive the polled PR and workflow observations.
    pub checkpoint_session_ids: Vec<SessionId>,
    pub pr_url: String,
    pub scope_key: String,
    pub interval_ms: i64,
    pub token: Option<String>,
    /// True for local-checkout Project Group members that must skip cloud-managed tokens
    /// and use ambient host credentials only (parity with TS `nativeCredentials`).
    pub native_credentials: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PrPollPassSummary {
    pub polled: usize,
    pub throttled: usize,
    pub failed: usize,
    pub next_due_at_ms: Option<i64>,
}

pub(crate) fn target_storage_key(
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    pr_url: &str,
) -> String {
    format!("{}:{}:{}", workspace_id.0, session_id.0, pr_url)
}

fn repo_lane_key(scope_key: &str, repository: &str) -> String {
    format!("{}:{}", scope_key, repository.to_ascii_lowercase())
}

fn actions_lane_key(scope_key: &str, repository: &str) -> String {
    format!("actions:{}:{}", scope_key, repository.to_ascii_lowercase())
}

pub(crate) fn effective_pr_status(snap: &GithubPullRequestSnapshot) -> &str {
    if snap.merged {
        "merged"
    } else if snap.state == "open" && snap.draft {
        "draft"
    } else {
        snap.state.as_str()
    }
}

pub(crate) fn canonical_github_pr_key(repo: &str, pr_number: u64) -> String {
    format!(
        "https://github.com/{}/pull/{pr_number}",
        repo.to_ascii_lowercase()
    )
}

pub(crate) fn canonical_github_pr_url(repo: &str, pr_number: u64) -> String {
    format!("https://github.com/{repo}/pull/{pr_number}")
}

async fn harvest_gh_cli_token() -> Option<String> {
    let mut cmd = tokio::process::Command::new("gh");
    cmd.args(["auth", "token", "--hostname", "github.com"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let output = tokio::time::timeout(GH_CLI_TIMEOUT, cmd.output())
        .await
        .ok()?
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let trimmed = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Resolves an optional host GitHub token without exposing or logging credentials.
pub async fn resolve_ambient_github_token(runtime: &DaemonRuntime) -> Option<String> {
    if let Some(resolver) = runtime.ambient_github_token_override.read().clone() {
        return resolver();
    }
    if let Some(tok) = lody_env::github_env_token() {
        return Some(tok);
    }
    let now_mono = runtime.deps.clock.now_monotonic_ms().as_u64();
    {
        let guard = runtime.gh_token_cache.lock();
        if let Some((at, ref cached)) = *guard
            && now_mono.saturating_sub(at) < AMBIENT_GH_TOKEN_CACHE_TTL_MS
        {
            return cached.clone();
        }
    }
    let token = harvest_gh_cli_token().await;
    let mut guard = runtime.gh_token_cache.lock();
    *guard = Some((
        runtime.deps.clock.now_monotonic_ms().as_u64(),
        token.clone(),
    ));
    token
}

pub(crate) fn inherit_parent_pull_requests(
    sessions: &mut [MachinePrPollSessionMeta],
) -> HashMap<String, Vec<SessionId>> {
    let parent_prs: HashMap<String, (Vec<lody_ports::SessionPullRequestLink>, Vec<String>)> =
        sessions
            .iter()
            .map(|session| {
                (
                    session.session_id.0.clone(),
                    (
                        session.linked_pull_requests.clone(),
                        session.pr_link_raw_keys.clone(),
                    ),
                )
            })
            .collect();
    let mut inherited_children: HashMap<String, Vec<SessionId>> = HashMap::new();
    for session in sessions {
        if !session.linked_pull_requests.is_empty()
            || !session.pr_link_raw_keys.is_empty()
            || !session.unlinked_pr_keys.is_empty()
        {
            continue;
        }
        let Some(parent) = session.parent_session_id.as_deref() else {
            continue;
        };
        let Some((links, raw_keys)) = parent_prs.get(parent) else {
            continue;
        };
        if links.is_empty() && raw_keys.is_empty() {
            continue;
        }
        session.linked_pull_requests = links.clone();
        session.pr_link_raw_keys = raw_keys.clone();
        inherited_children
            .entry(parent.to_string())
            .or_default()
            .push(session.session_id.clone());
    }
    inherited_children
}

pub(crate) const DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS_SHARED: i64 = DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS;

pub(crate) fn is_pr_unlinked_in_raw_meta(raw: &serde_json::Map<String, Value>, key: &str) -> bool {
    raw.get(&format!("prLink:{key}"))
        .and_then(|v| v.get("k"))
        .and_then(Value::as_str)
        == Some("u")
}

fn append_session_pr_targets(
    workspace_id: &WorkspaceId,
    sess: MachinePrPollSessionMeta,
    checkpoint_session_ids: Vec<SessionId>,
    is_active_demand: bool,
    targets: &mut Vec<PrPollTargetSpec>,
) {
    let scope_key = format!("{}:{}", workspace_id.0, sess.owner_user_id.0);
    let interval_ms = if is_active_demand { 15_000 } else { 60_000 };
    let mut seen_keys = HashSet::new();
    let mut session_urls: Vec<(String, bool)> = Vec::new();

    for pr in sess.linked_pull_requests {
        let trimmed = pr.url.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((repo, num)) = parse_github_pr_url(trimmed) else {
            continue;
        };
        let key = canonical_github_pr_key(&repo, num);
        if sess.unlinked_pr_keys.contains(&key) {
            continue;
        }
        let is_terminal = matches!(pr.status.as_str(), "merged" | "closed");
        if is_terminal && !is_active_demand {
            continue;
        }
        if seen_keys.insert(key) {
            let native = sess
                .native_github_repos
                .contains(&repo.to_ascii_lowercase());
            session_urls.push((pr.url, native));
        }
    }

    for raw_key in sess.pr_link_raw_keys {
        let Some((repo, num)) = parse_github_pr_url(&raw_key) else {
            continue;
        };
        let key = canonical_github_pr_key(&repo, num);
        if seen_keys.insert(key) {
            let native = sess
                .native_github_repos
                .contains(&repo.to_ascii_lowercase());
            session_urls.push((canonical_github_pr_url(&repo, num), native));
        }
    }

    for (pr_url, native_credentials) in session_urls {
        targets.push(PrPollTargetSpec {
            workspace_id: workspace_id.clone(),
            session_id: sess.session_id.clone(),
            checkpoint_session_ids: checkpoint_session_ids.clone(),
            pr_url,
            scope_key: scope_key.clone(),
            interval_ms,
            // Credentials resolve lazily per due target (managed first, then ambient fallback).
            token: None,
            native_credentials,
        });
    }
}

fn append_machine_session_targets(
    workspace_id: &WorkspaceId,
    mut sessions: Vec<MachinePrPollSessionMeta>,
    active_pr_sessions: &HashSet<SessionId>,
    targets: &mut Vec<PrPollTargetSpec>,
) {
    let mut inherited = inherit_parent_pull_requests(&mut sessions);
    let inherited_ids: HashSet<String> = inherited
        .values()
        .flatten()
        .map(|session_id| session_id.0.clone())
        .collect();
    for sess in sessions {
        if inherited_ids.contains(&sess.session_id.0) {
            continue;
        }
        let mut checkpoint_session_ids = vec![sess.session_id.clone()];
        if let Some(children) = inherited.remove(&sess.session_id.0) {
            checkpoint_session_ids.extend(
                children
                    .into_iter()
                    .filter(|child| child != &sess.session_id),
            );
        }
        let is_active_demand = checkpoint_session_ids
            .iter()
            .any(|session_id| active_pr_sessions.contains(session_id));
        append_session_pr_targets(
            workspace_id,
            sess,
            checkpoint_session_ids,
            is_active_demand,
            targets,
        );
    }
}

/// Collects machine-owned PR polling targets from confirmed `pullRequests` and unconfirmed `prLink:*` records.
pub async fn collect_workspace_pr_poll_targets(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> Vec<PrPollTargetSpec> {
    let auto_scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: workspace_id.clone(),
    };
    let mut active_pr_sessions = runtime
        .deps
        .automation_store
        .wants_read_sessions(&auto_scope, "github.pullRequests")
        .unwrap_or_default();
    if let Ok(wf_sessions) = runtime
        .deps
        .automation_store
        .wants_read_sessions(&auto_scope, "github.workflowRuns")
    {
        active_pr_sessions.extend(wf_sessions);
    }
    if let Ok(delivery_rules) = runtime
        .deps
        .automation_store
        .list_enabled_policy_rules(&auto_scope, "auto-deliver")
    {
        for rule in delivery_rules {
            if let Some(sid) = rule.pointer("/scope/sessionId").and_then(Value::as_str) {
                active_pr_sessions.insert(SessionId(sid.to_string()));
            }
        }
    }

    let dp = runtime
        .loro_runner
        .as_ref()
        .map(|r| std::sync::Arc::clone(&r.data_plane));
    let mut targets = Vec::new();

    if let Some(ref plane) = dp {
        match tokio::task::spawn_blocking({
            let plane = std::sync::Arc::clone(plane);
            let ws = workspace_id.clone();
            let mid = runtime.deps.machine_id.0.clone();
            move || plane.list_machine_pr_poll_sessions(&ws, &mid)
        })
        .await
        {
            Ok(Ok(Some(pr_sessions))) => {
                append_machine_session_targets(
                    workspace_id,
                    pr_sessions,
                    &active_pr_sessions,
                    &mut targets,
                );
                return targets;
            }
            Ok(Ok(None)) => {}
            Ok(Err(err)) => {
                Err::<(), _>(err).log_warn_if_err("pr_poller.list_machine_pr_poll_sessions");
                return targets;
            }
            Err(err) => {
                Err::<(), _>(lody_app::PortError::new(
                    PortErrorKind::Internal,
                    err.to_string(),
                ))
                .log_warn_if_err("pr_poller.list_machine_pr_poll_sessions_join");
                return targets;
            }
        }
    }

    let metas = runtime
        .deps
        .engine
        .list_session_metas(workspace_id)
        .unwrap_or_default();
    if metas.is_empty() {
        return Vec::new();
    }

    let mut sessions = Vec::new();
    for m in metas {
        if m.deleted
            || m.status == SessionRunStatus::Archived
            || m.owner_machine_id != runtime.deps.machine_id
        {
            continue;
        }
        let sid = m.session_id.clone();
        let raw_meta = dp.as_ref().and_then(|plane| {
            plane
                .read_session_meta_fields_map(workspace_id, &sid.0)
                .ok()
                .flatten()
        });
        let mut unlinked_pr_keys = std::collections::BTreeSet::new();
        let mut pr_link_raw_keys = Vec::new();
        let mut parent_session_id = None;
        if let Some(ref raw) = raw_meta {
            parent_session_id = raw
                .get("parentSessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|parent| !parent.is_empty())
                .map(ToOwned::to_owned);
            for (field, val) in raw {
                let Some(raw_key) = field.strip_prefix("prLink:") else {
                    continue;
                };
                match val.get("k").and_then(Value::as_str) {
                    Some("u") => {
                        unlinked_pr_keys.insert(raw_key.to_string());
                    }
                    Some("l") => {
                        pr_link_raw_keys.push(raw_key.to_string());
                    }
                    _ => {}
                }
            }
        }
        sessions.push(MachinePrPollSessionMeta {
            session_id: sid,
            owner_user_id: m.owner_user_id,
            parent_session_id,
            linked_pull_requests: m.linked_pull_requests,
            unlinked_pr_keys,
            pr_link_raw_keys,
            discovery_branch: None,
            local_project_id: None,
            discovery_repos: Vec::new(),
            native_github_repos: std::collections::BTreeSet::new(),
            last_message_at_ms: None,
        });
    }
    append_machine_session_targets(workspace_id, sessions, &active_pr_sessions, &mut targets);

    targets
}

pub(crate) fn record_poll_failure_cooldown(
    deps: &crate::DaemonDependencies,
    lane_key: &str,
    scope_key: &str,
    err: &GithubPollError,
    now_ms: i64,
    freeze_scope_on_rate_limit: bool,
) -> PortResult<i64> {
    let prior_cd = deps
        .pr_poller_store
        .read_repo_cooldown(lane_key)?
        .map(|c| RepoCooldownState {
            consecutive_failures: c.consecutive_failures,
            next_retry_at_ms: c.next_retry_at_ms,
            last_error_kind: c.last_error_kind,
        });
    let next_cd = record_repo_failure(prior_cd.as_ref(), &err.kind, now_ms, err.retry_after_ms);
    deps.pr_poller_store.write_repo_cooldown(
        lane_key,
        &PrPollerRepoCooldown {
            consecutive_failures: next_cd.consecutive_failures,
            next_retry_at_ms: next_cd.next_retry_at_ms,
            last_error_kind: next_cd.last_error_kind,
        },
    )?;
    if freeze_scope_on_rate_limit
        && err.kind == "rate_limited"
        && let Some(until) = err.retry_after_ms.filter(|t| *t > now_ms)
    {
        let cur = deps.pr_poller_store.read_scope(scope_key)?;
        deps.pr_poller_store.write_scope(
            scope_key,
            &PrPollerScopeBucket {
                tokens: cur.as_ref().map_or(0.0, |c| c.tokens),
                updated_at_ms: now_ms,
                frozen_until_ms: Some(until),
            },
        )?;
    }
    Ok(next_cd.next_retry_at_ms)
}

pub(crate) fn lifecycle_status_rank(status: &str) -> u8 {
    PrStatus::parse(status).map_or(0, PrStatus::lifecycle_rank)
}

/// Live CI / mergeability signals written into compact `SessionMeta.pullRequestState`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct PullRequestLiveSignals<'a> {
    pub ci_state: Option<&'a str>,
    pub merge_state: Option<&'a str>,
    pub queued_for_merge: bool,
}

/// Computes the next `pullRequestState` map matching TS `pr-poll-writeback.ts`,
/// returning `None` when nothing changed so meta writes stay strictly minimal.
pub(crate) fn plan_pull_request_state_update(
    raw_fields: &serde_json::Map<String, Value>,
    associated_urls: &std::collections::HashSet<&str>,
    target_url: Option<&str>,
    effective_status: &str,
    signals: PullRequestLiveSignals<'_>,
    now_sec: i64,
) -> Option<Value> {
    let mut next_state = raw_fields
        .get("pullRequestState")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut changed_any = false;

    if let Some(url) = target_url
        && associated_urls.contains(url)
    {
        let existing = next_state.get(url).and_then(Value::as_object);
        let is_terminal = matches!(effective_status, "merged" | "closed");
        let ci_state = signals.ci_state.filter(|s| !s.is_empty());
        let merge_state = if signals.queued_for_merge {
            Some("q")
        } else {
            signals.merge_state.filter(|s| !s.is_empty())
        };

        if is_terminal || (ci_state.is_none() && merge_state.is_none()) {
            if next_state.remove(url).is_some() {
                changed_any = true;
            }
        } else {
            let existing_s = existing.and_then(|e| e.get("s")).and_then(Value::as_str);
            let existing_m = existing.and_then(|e| e.get("m")).and_then(Value::as_str);
            let existing_t = existing.and_then(|e| e.get("t")).and_then(Value::as_i64);
            let has_legacy_r = existing.is_some_and(|e| e.contains_key("r"));
            let signal_changed = existing_s != ci_state || existing_m != merge_state;
            if signal_changed || has_legacy_r {
                let mut entry = serde_json::Map::new();
                entry.insert(
                    "t".to_owned(),
                    json!(if signal_changed {
                        now_sec
                    } else {
                        existing_t.unwrap_or(now_sec)
                    }),
                );
                if let Some(s) = ci_state {
                    entry.insert("s".to_owned(), json!(s));
                }
                if let Some(m) = merge_state {
                    entry.insert("m".to_owned(), json!(m));
                }
                next_state.insert(url.to_owned(), Value::Object(entry));
                changed_any = true;
            }
        }
    }

    let before_len = next_state.len();
    next_state.retain(|url, _| associated_urls.contains(url.as_str()));
    if next_state.len() != before_len {
        changed_any = true;
    }

    changed_any.then_some(Value::Object(next_state))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn reconcile_session_pr_meta_with_key(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    key: &str,
    canonical_url: &str,
    effective_status: &str,
    updated_at_ms: i64,
    signals: PullRequestLiveSignals<'_>,
    matches_url: impl Fn(&str) -> bool,
) -> bool {
    let Some(runner) = runtime.loro_runner.as_ref() else {
        return false;
    };
    let dp = &runner.data_plane;
    let Ok(Some(meta_entry)) = dp.read_session_meta_entry(workspace_id, &session_id.0) else {
        return false;
    };
    if meta_entry.machine_id != runtime.deps.machine_id.0
        || meta_entry.is_archived
        || meta_entry.is_deleted
    {
        return false;
    }
    let Ok(Some(raw_fields)) = dp.read_session_meta_fields_map(workspace_id, &session_id.0) else {
        return false;
    };

    if is_pr_unlinked_in_raw_meta(&raw_fields, key) {
        return false;
    }
    let is_explicitly_linked = raw_fields
        .get(&format!("prLink:{key}"))
        .and_then(|v| v.get("k"))
        .and_then(Value::as_str)
        == Some("l");

    let mut patch = BTreeMap::new();
    let mut existing_prs = raw_fields
        .get("pullRequests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut matched_idx = None;
    for (idx, item) in existing_prs.iter().enumerate() {
        if let Some(url) = item.get("url").and_then(Value::as_str)
            && matches_url(url)
        {
            matched_idx = Some(idx);
            break;
        }
    }

    let mut target_state_url = None;
    if let Some(idx) = matched_idx {
        target_state_url = existing_prs[idx]
            .get("url")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        if existing_prs[idx].get("status").and_then(Value::as_str) != Some(effective_status)
            && let Some(obj) = existing_prs[idx].as_object_mut()
        {
            obj.insert("status".to_string(), json!(effective_status));
            patch.insert(
                "pullRequests".to_string(),
                Value::Array(existing_prs.clone()),
            );
        }
    } else if is_explicitly_linked {
        target_state_url = Some(canonical_url.to_owned());
        existing_prs.push(json!({
            "url": canonical_url,
            "status": effective_status,
        }));
        patch.insert(
            "pullRequests".to_string(),
            Value::Array(existing_prs.clone()),
        );
    }

    let associated_urls: std::collections::HashSet<&str> = existing_prs
        .iter()
        .filter_map(|item| item.get("url").and_then(Value::as_str))
        .collect();
    let now_sec = (runtime.deps.clock.now_epoch_ms().as_i64() / 1000).max(0);
    if let Some(next_pr_state) = plan_pull_request_state_update(
        &raw_fields,
        &associated_urls,
        target_state_url.as_deref(),
        effective_status,
        signals,
        now_sec,
    ) {
        patch.insert("pullRequestState".to_string(), next_pr_state);
    }

    if updated_at_ms > 0 {
        let machine_field = format!("prLifecycle:machine:{key}");
        let webhook_field = format!("prLifecycle:webhook:{key}");
        let webhook_u = raw_fields
            .get(&webhook_field)
            .and_then(|v| v.get("u"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let existing_machine = raw_fields.get(&machine_field).and_then(Value::as_object);
        let existing_u = existing_machine
            .and_then(|m| m.get("u"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        let existing_s = existing_machine
            .and_then(|m| m.get("s"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let newest_u = webhook_u.max(existing_u);
        let should_write = if newest_u > updated_at_ms || existing_u > updated_at_ms {
            false
        } else if existing_u == updated_at_ms {
            existing_s != effective_status
                && lifecycle_status_rank(effective_status) >= lifecycle_status_rank(existing_s)
        } else {
            true
        };
        if should_write {
            patch.insert(
                machine_field,
                json!({ "s": effective_status, "u": updated_at_ms }),
            );
        }
    }

    if patch.is_empty() {
        return false;
    }
    dp.update_loro_session_meta_fields(workspace_id, &session_id.0, &patch)
        .is_ok()
}

fn reconcile_session_pr_meta(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    pr_snap: &GithubPullRequestSnapshot,
    effective_status: &str,
) -> bool {
    let key = canonical_github_pr_key(&pr_snap.repository, pr_snap.pr_number);
    let canonical_url = canonical_github_pr_url(&pr_snap.repository, pr_snap.pr_number);
    reconcile_session_pr_meta_with_key(
        runtime,
        workspace_id,
        session_id,
        &key,
        &canonical_url,
        effective_status,
        pr_snap.updated_at_ms,
        PullRequestLiveSignals {
            ci_state: pr_snap.ci_state.as_deref(),
            merge_state: pr_snap.merge_state.as_deref(),
            queued_for_merge: pr_snap.queued_for_merge,
        },
        |url| {
            parse_github_pr_url(url)
                .is_some_and(|(repo, num)| canonical_github_pr_key(&repo, num) == key)
        },
    )
}

async fn consume_pr_scope_token(
    runtime: &DaemonRuntime,
    scope_key: &str,
    bucket_cfg: TokenBucketConfig,
    now_ms: i64,
) -> PortResult<Option<i64>> {
    let deps = std::sync::Arc::clone(&runtime.deps);
    let scope = scope_key.to_string();
    tokio::task::spawn_blocking(move || -> PortResult<Option<i64>> {
        let prior_scope = deps
            .pr_poller_store
            .read_scope(&scope)?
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
                    &scope,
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
                    &scope,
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
    .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))?
}

pub async fn poll_github_targets(
    runtime: &DaemonRuntime,
    targets: &[PrPollTargetSpec],
    now_ms: i64,
) -> PortResult<PrPollPassSummary> {
    poll_github_targets_with_association(runtime, targets, now_ms, None).await
}

pub(crate) async fn poll_github_targets_with_association(
    runtime: &DaemonRuntime,
    targets: &[PrPollTargetSpec],
    now_ms: i64,
    pr_association: Option<&pr_association::PrAssociationGate>,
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
        let mut active_cred: Option<ResolvedGithubPollCredential> = if spec.token.is_some() {
            None
        } else {
            resolve_github_poll_credential(
                runtime,
                &spec.workspace_id,
                &repo,
                spec.native_credentials,
            )
            .await
        };
        let mut effective_scope = active_cred
            .as_ref()
            .map(|c| c.credential_scope.clone())
            .unwrap_or_else(|| spec.scope_key.clone());

        if let Some(retry_at_ms) =
            consume_pr_scope_token(runtime, &effective_scope, bucket_cfg, now_ms).await?
        {
            summary.throttled += 1;
            record_next(retry_at_ms);
            continue;
        }

        let client = std::sync::Arc::clone(&runtime.deps.github_poller);
        let repo_clone = repo.clone();
        let num = pr_number;
        let token_clone = active_cred
            .as_ref()
            .map(|c| c.token_str().to_string())
            .or_else(|| spec.token.clone());
        let mut pr_res = tokio::task::spawn_blocking(move || {
            client.fetch_pull_request(&repo_clone, num, token_clone.as_deref())
        })
        .await
        .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))?;

        // Parity with TS pr-poll-scheduler: on 401/BAD_CREDENTIALS, invalidate the rejected
        // credential, re-resolve once, check the replacement scope bucket, and retry once.
        if let Err(ref err) = pr_res
            && err.kind == "token_invalid"
            && let Some(failed_cred) = active_cred.take()
        {
            invalidate_github_poll_credential(runtime, &spec.workspace_id, &repo, &failed_cred);
            if let Some(replacement) = resolve_github_poll_credential(
                runtime,
                &spec.workspace_id,
                &repo,
                spec.native_credentials,
            )
            .await
                && replacement.token_str() != failed_cred.token_str()
            {
                let next_scope = replacement.credential_scope.clone();
                if let Some(retry_at_ms) =
                    consume_pr_scope_token(runtime, &next_scope, bucket_cfg, now_ms).await?
                {
                    summary.throttled += 1;
                    record_next(retry_at_ms);
                    continue;
                }
                let retry_tok = replacement.token_str().to_string();
                let client = std::sync::Arc::clone(&runtime.deps.github_poller);
                let repo_clone = repo.clone();
                pr_res = tokio::task::spawn_blocking(move || {
                    client.fetch_pull_request(&repo_clone, num, Some(&retry_tok))
                })
                .await
                .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))?;
                effective_scope = next_scope;
                active_cred = Some(replacement);
            }
        }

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
                let scope_key = effective_scope.clone();
                let next_retry_at_ms = tokio::task::spawn_blocking(move || {
                    record_poll_failure_cooldown(&deps, &lane_c, &scope_key, &err, now_ms, true)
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
        let effective_status = effective_pr_status(&pr_snap).to_string();
        let pr_cp = build_github_pr_checkpoint(&pr_snap, now_ms);
        let checks_none = pr_cp.pointer("/data/checks").and_then(Value::as_str) == Some("none");

        let same_repo_head = pr_snap
            .head_repository
            .as_deref()
            .is_none_or(|hr| hr.eq_ignore_ascii_case(&pr_snap.repository));
        let actions_lane = actions_lane_key(&spec.scope_key, &pr_snap.repository);
        let should_fetch_wf = matches!(effective_status.as_str(), "open" | "draft")
            && !pr_snap.head_sha.is_empty()
            && same_repo_head;
        let actions_in_cooldown = if should_fetch_wf {
            let deps_cd = std::sync::Arc::clone(&runtime.deps);
            let a_lane = actions_lane.clone();
            tokio::task::spawn_blocking(move || deps_cd.pr_poller_store.read_repo_cooldown(&a_lane))
                .await
                .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))??
                .is_some_and(|cd| cd.next_retry_at_ms > now_ms)
        } else {
            false
        };

        let wf_res = if should_fetch_wf && !actions_in_cooldown {
            let client = std::sync::Arc::clone(&runtime.deps.github_poller);
            let repo_clone = pr_snap.repository.clone();
            let sha_clone = pr_snap.head_sha.clone();
            let token_clone = active_cred
                .as_ref()
                .map(|c| c.token_str().to_string())
                .or_else(|| spec.token.clone());
            let res = tokio::task::spawn_blocking(move || {
                client.fetch_workflow_runs(&repo_clone, &sha_clone, token_clone.as_deref())
            })
            .await
            .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))?;
            if let Err(ref err) = res
                && err.kind == "token_invalid"
                && let Some(ref used_cred) = active_cred
            {
                invalidate_github_poll_credential(
                    runtime,
                    &spec.workspace_id,
                    &pr_snap.repository,
                    used_cred,
                );
            }
            Some(res)
        } else {
            None
        };

        let rt_clone = runtime.clone();
        let deps = std::sync::Arc::clone(&runtime.deps);
        let spec_ws_id = spec.workspace_id.clone();
        let spec_session_id = spec.session_id.clone();
        let spec_pr_url = spec.pr_url.clone();
        let spec_checkpoint_session_ids = spec.checkpoint_session_ids.clone();
        let spec_scope_key = effective_scope;
        let lane_c = lane;
        let actions_lane_c = actions_lane;
        let t_key = target_key;
        let pr_rev = pr_cp
            .get("revision")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let pr_head_sha = pr_snap.head_sha.clone();
        let pr_assoc_input = pr_association.map(|_| lody_ports::PullRequestAssociation {
            workspace_id: spec.workspace_id.clone(),
            session_id: spec.session_id.clone(),
            repo_full_name: pr_snap.repository.clone(),
            pr_number: pr_snap.pr_number,
            pr_url: canonical_github_pr_url(&pr_snap.repository, pr_snap.pr_number),
            branch: pr_snap.branch.clone().unwrap_or_default(),
            status: effective_status.clone(),
        });
        let pr_assoc_key = canonical_github_pr_key(&pr_snap.repository, pr_snap.pr_number);
        let (should_wake, wf_retry_after, needs_assoc) =
            tokio::task::spawn_blocking(move || -> PortResult<(bool, Option<i64>, bool)> {
                let mut pr_changed_any = false;
                let mut pr_head_changed_any = false;
                let mut invalidated_any = false;
                for checkpoint_session_id in &spec_checkpoint_session_ids {
                    let pr_cp_id =
                        pull_request_checkpoint_id(&checkpoint_session_id.0, &spec_pr_url);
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
                    pr_changed_any |= pr_changed;
                    pr_head_changed_any |= pr_head_changed;
                    deps.automation_store
                        .write_source_checkpoint(&auto_scope, &pr_cp_id, &pr_cp)
                        .log_warn_if_err("pr_poller.write_pr_checkpoint");
                    pr_changed_any |= crate::automation_pr_events::maybe_emit_pr_status_event(
                        &deps,
                        &auto_scope,
                        checkpoint_session_id,
                        &spec_pr_url,
                        prior_pr.as_ref(),
                        &pr_cp,
                        now_ms,
                    );
                    if pr_changed {
                        match deps.automation_store.invalidate_reads(
                            &auto_scope,
                            "github.pullRequests",
                            checkpoint_session_id,
                            now_ms,
                        ) {
                            Ok(n) if n > 0 => invalidated_any = true,
                            Ok(_) => {}
                            Err(err) => {
                                Err::<(), _>(err).log_warn_if_err("pr_poller.invalidate_pr_reads")
                            }
                        }
                    }
                }

                let meta_updated = reconcile_session_pr_meta(
                    &rt_clone,
                    &spec_ws_id,
                    &spec_session_id,
                    &pr_snap,
                    &effective_status,
                );

                let is_open_explicit_link = matches!(effective_status.as_str(), "open" | "draft")
                    && rt_clone
                        .loro_runner
                        .as_ref()
                        .and_then(|r| {
                            r.data_plane
                                .read_session_meta_fields_map(&spec_ws_id, &spec_session_id.0)
                                .ok()
                                .flatten()
                        })
                        .is_some_and(|raw| {
                            raw.get(&format!(
                                "prLink:{}",
                                canonical_github_pr_key(&pr_snap.repository, pr_snap.pr_number)
                            ))
                            .and_then(|v| v.get("k"))
                            .and_then(Value::as_str)
                                == Some("l")
                        });

                let mut wf_changed = pr_changed_any || pr_head_changed_any;
                let mut wf_transient_retry = None;
                match wf_res {
                    Some(Ok(wf_snap)) => {
                        deps.pr_poller_store.clear_repo_cooldown(&actions_lane_c)?;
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
                        for checkpoint_session_id in &spec_checkpoint_session_ids {
                            let wf_cp_id = workflow_checkpoint_id(
                                &checkpoint_session_id.0,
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
                            deps.automation_store
                                .write_source_checkpoint(&auto_scope, &wf_cp_id, &wf_cp)
                                .log_warn_if_err("pr_poller.write_workflow_checkpoint");
                        }
                    }
                    Some(Err(err)) => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %spec_ws_id.0,
                            session_id = %spec_session_id.0,
                            repository = %pr_snap.repository,
                            head_sha = %pr_snap.head_sha,
                            error_kind = %err.kind,
                            retry_after_ms = ?err.retry_after_ms,
                            "github workflow runs poll failed"
                        );
                        if err.kind == "auth"
                            || err.kind == "token_invalid"
                            || err.kind == "not_found"
                        {
                            // Actions denial cools only Actions reads so PR lifecycle updates continue.
                            let _actions_retry_at = record_poll_failure_cooldown(
                                &deps,
                                &actions_lane_c,
                                &spec_scope_key,
                                &err,
                                now_ms,
                                false,
                            )?;
                        } else {
                            let retry_at = record_poll_failure_cooldown(
                                &deps,
                                &lane_c,
                                &spec_scope_key,
                                &err,
                                now_ms,
                                true,
                            )?;
                            wf_transient_retry = Some(retry_at);
                        }
                    }
                    None => {}
                }

                if wf_changed {
                    for checkpoint_session_id in &spec_checkpoint_session_ids {
                        match deps.automation_store.invalidate_reads(
                            &auto_scope,
                            "github.workflowRuns",
                            checkpoint_session_id,
                            now_ms,
                        ) {
                            Ok(n) if n > 0 => invalidated_any = true,
                            Ok(_) => {}
                            Err(err) => {
                                Err::<(), _>(err).log_warn_if_err("pr_poller.invalidate_wf_reads")
                            }
                        }
                    }
                }

                let has_waiting_receipt = !pr_changed_any
                    && !wf_changed
                    && deps
                        .automation_store
                        .actionable_receipts(&auto_scope, i64::MAX, 64)
                        .unwrap_or_default()
                        .into_iter()
                        .any(|r| {
                            r.session_id
                                .as_ref()
                                .is_some_and(|sid| spec_checkpoint_session_ids.contains(sid))
                                && r.state == AutomationReceiptState::Waiting
                                && r.evidence.as_ref().is_some_and(|ev| !ev.is_empty())
                        });

                let delivery_wake = checks_none
                    && deps
                        .automation_store
                        .list_enabled_policy_rules(&auto_scope, "auto-deliver")
                        .unwrap_or_default()
                        .into_iter()
                        .any(|rule| {
                            rule.pointer("/scope/sessionId")
                                .and_then(Value::as_str)
                                .is_some_and(|sid| {
                                    spec_checkpoint_session_ids
                                        .iter()
                                        .any(|target| target.0 == sid)
                                })
                        });
                if wf_transient_retry.is_none() {
                    deps.pr_poller_store.clear_repo_cooldown(&lane_c)?;
                    deps.pr_poller_store
                        .write_target_last_success(&t_key, now_ms)?;
                }
                Ok((
                    pr_changed_any
                        || wf_changed
                        || invalidated_any
                        || meta_updated
                        || has_waiting_receipt
                        || delivery_wake,
                    wf_transient_retry,
                    is_open_explicit_link,
                ))
            })
            .await
            .map_err(|e| lody_app::PortError::new(PortErrorKind::Internal, e.to_string()))??;

        if needs_assoc && let (Some(gate), Some(assoc)) = (pr_association, pr_assoc_input) {
            let _outcome = gate
                .associate_github_pr(runtime, assoc, &pr_assoc_key, now_ms)
                .await;
        }

        if let Some(retry_at) = wf_retry_after {
            summary.failed += 1;
            record_next(retry_at);
        } else {
            summary.polled += 1;
            record_next(
                now_ms.saturating_add(spec.interval_ms.max(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS)),
            );
        }
        if should_wake {
            runtime.wake_workspace_supervisor(&spec.workspace_id);
        }
    }

    Ok(summary)
}

/// Shared per-workspace background PR/MR poller for both GitHub and GitLab so
/// slow or unreachable hosts never stall the supervisor loop (remote sync,
/// turn receipts, schedules, automations, delivery).
#[derive(Default, Clone, Copy, PartialEq, Eq)]
enum PrPollSchedule {
    #[default]
    DueNow,
    At(i64),
    Idle,
}

#[derive(Default)]
struct PrPollBgInner {
    in_flight: bool,
    schedule: PrPollSchedule,
    last_targets: std::collections::BTreeSet<String>,
}

#[derive(Clone, Default)]
pub(crate) struct PrPollBgRunner {
    inner: std::sync::Arc<parking_lot::Mutex<PrPollBgInner>>,
    pr_association: pr_association::PrAssociationGate,
}

struct PrPollResetGuard {
    inner: std::sync::Arc<parking_lot::Mutex<PrPollBgInner>>,
    schedule: PrPollSchedule,
    wake_on_finish: Option<std::sync::Arc<tokio::sync::Notify>>,
}

impl Drop for PrPollResetGuard {
    fn drop(&mut self) {
        {
            let mut guard = self.inner.lock();
            guard.in_flight = false;
            guard.schedule = self.schedule;
        }
        if let Some(ref notify) = self.wake_on_finish {
            notify.notify_one();
        }
    }
}

impl PrPollBgRunner {
    /// Starts at most one background pass inside `spawner` when due or when a
    /// new PR/MR link or discovery branch appeared (matching TS scheduler
    /// semantics where dueness is recomputed on metadata changes). Runs GitHub
    /// and GitLab concurrently so neither host blocks the other or the supervisor.
    pub(crate) async fn maybe_start(
        &self,
        runtime: &DaemonRuntime,
        workspace_id: &WorkspaceId,
        spawner: &crate::TaskSpawner,
        wake_notify: &std::sync::Arc<tokio::sync::Notify>,
        now_ms: i64,
    ) -> Option<i64> {
        {
            let guard = self.inner.lock();
            if guard.in_flight {
                return None;
            }
        }
        let gh_targets = collect_workspace_pr_poll_targets(runtime, workspace_id).await;
        let gl_targets = crate::gitlab_mr_poller::collect_workspace_gitlab_mr_poll_targets(
            runtime,
            workspace_id,
        )
        .await;
        let gh_disc =
            pr_branch_discovery::collect_discovery_targets(runtime, workspace_id, "github", now_ms)
                .await;
        let gl_disc =
            pr_branch_discovery::collect_discovery_targets(runtime, workspace_id, "gitlab", now_ms)
                .await;
        let mut current_targets = std::collections::BTreeSet::new();
        for t in &gh_targets {
            current_targets.insert(format!("gh:{}:{}", t.session_id.0, t.pr_url));
        }
        for t in &gl_targets {
            current_targets.insert(format!("gl:{}:{}", t.session_id.0, t.mr_url));
        }
        for t in gh_disc.iter().chain(gl_disc.iter()) {
            current_targets.insert(format!(
                "disc:{}:{}:{}:{}:{}:{}:{}",
                t.provider,
                t.session_id.0,
                t.member_id.as_deref().unwrap_or(""),
                t.base_url.to_ascii_lowercase(),
                t.repo_path.to_ascii_lowercase(),
                t.branch,
                t.last_message_at_ms.unwrap_or(-1),
            ));
        }
        {
            let mut guard = self.inner.lock();
            if guard.in_flight {
                return None;
            }
            let has_new_target = !current_targets.is_subset(&guard.last_targets);
            if !has_new_target {
                match guard.schedule {
                    PrPollSchedule::Idle => return None,
                    PrPollSchedule::At(due) if due > now_ms => return Some(due),
                    PrPollSchedule::DueNow | PrPollSchedule::At(_) => {}
                }
            }
            guard.in_flight = true;
            guard.schedule = PrPollSchedule::DueNow;
            guard.last_targets = current_targets;
        }
        let inner = std::sync::Arc::clone(&self.inner);
        let pr_association = self.pr_association.clone();
        let rt = runtime.clone();
        let ws = workspace_id.clone();
        let wake = std::sync::Arc::clone(wake_notify);
        let _handle = spawner.spawn_cooperative(move |cancel| async move {
            let mut guard = PrPollResetGuard {
                inner,
                schedule: PrPollSchedule::Idle,
                wake_on_finish: None,
            };
            if cancel.is_cancelled() {
                guard.schedule =
                    PrPollSchedule::At(now_ms.saturating_add(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS));
                return;
            }
            let poll_now = rt.deps.clock.now_epoch_ms().as_i64();
            let gh_fut = async {
                let mut due: Option<i64> = None;
                let mut had_err = false;
                if !gh_targets.is_empty() {
                    match poll_github_targets_with_association(
                        &rt,
                        &gh_targets,
                        poll_now,
                        Some(&pr_association),
                    )
                    .await
                    {
                        Ok(s) => due = s.next_due_at_ms,
                        Err(err) => {
                            had_err = true;
                            Err::<(), _>(err).log_warn_if_err("pr_poller.github_status");
                        }
                    }
                }
                if !cancel.is_cancelled() && !gh_disc.is_empty() {
                    match pr_branch_discovery::discover_github_branches_with_association(
                        &rt,
                        &ws,
                        poll_now,
                        Some(&pr_association),
                    )
                    .await
                    {
                        Ok(s) => {
                            if let Some(d) = s.next_due_at_ms {
                                due = Some(due.map_or(d, |cur| cur.min(d)));
                            }
                        }
                        Err(err) => {
                            had_err = true;
                            Err::<(), _>(err).log_warn_if_err("pr_poller.github_discovery");
                        }
                    }
                }
                (due, had_err)
            };
            let gl_fut = async {
                let mut due: Option<i64> = None;
                let mut had_err = false;
                if !gl_targets.is_empty() {
                    match crate::gitlab_mr_poller::poll_gitlab_targets(&rt, &gl_targets, poll_now)
                        .await
                    {
                        Ok(s) => due = s.next_due_at_ms,
                        Err(err) => {
                            had_err = true;
                            Err::<(), _>(err).log_warn_if_err("pr_poller.gitlab_status");
                        }
                    }
                }
                if !cancel.is_cancelled() && !gl_disc.is_empty() {
                    match pr_branch_discovery::discover_gitlab_branches(&rt, &ws, poll_now).await {
                        Ok(s) => {
                            if let Some(d) = s.next_due_at_ms {
                                due = Some(due.map_or(d, |cur| cur.min(d)));
                            }
                        }
                        Err(err) => {
                            had_err = true;
                            Err::<(), _>(err).log_warn_if_err("pr_poller.gitlab_discovery");
                        }
                    }
                }
                (due, had_err)
            };
            let ((gh_due, gh_err), (gl_due, gl_err)) = tokio::join!(gh_fut, gl_fut);
            let combined = [gh_due, gl_due].into_iter().flatten().min();
            if cancel.is_cancelled() || gh_err || gl_err {
                let next = combined
                    .unwrap_or_else(|| poll_now.saturating_add(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS))
                    .max(poll_now.saturating_add(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS));
                guard.schedule = PrPollSchedule::At(next);
                if !cancel.is_cancelled() {
                    guard.wake_on_finish = Some(wake);
                }
            } else if let Some(due) = combined {
                guard.schedule = PrPollSchedule::At(
                    due.max(poll_now.saturating_add(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS)),
                );
                guard.wake_on_finish = Some(wake);
            } else {
                // Nothing due and no errors: stay quiet until a new link, branch, or message arrives.
                guard.schedule = PrPollSchedule::Idle;
            }
        });
        None
    }
}

pub(crate) fn build_github_pr_checkpoint(snap: &GithubPullRequestSnapshot, now_ms: i64) -> Value {
    let effective_status = effective_pr_status(snap);
    let checks = if snap.merge_queue_failure.is_some() {
        PrCheckStatus::Failed
    } else if snap.ci_state_unknown && snap.ci_state.is_none() {
        PrCheckStatus::Pending
    } else {
        PrCheckStatus::from_compact_ci_state(snap.ci_state.as_deref())
    }
    .as_str();
    let mergeability = if snap.merge_state.as_deref() == Some("d") {
        PrMergeability::Conflicts
    } else if snap.queued_for_merge {
        PrMergeability::Queued
    } else if snap.merge_queue_enabled && snap.merge_state.as_deref() == Some("h") {
        PrMergeability::Clean
    } else {
        PrMergeability::from_compact_merge_state(false, snap.merge_state.as_deref())
    }
    .as_str();
    let mq_rev = match snap.merge_queue_failure.as_ref() {
        Some(mq) => match mq.reason.as_deref().filter(|s| !s.is_empty()) {
            Some(reason) => format!(
                ":mqfail:{}:{reason}",
                mq.commit_sha.as_deref().unwrap_or("")
            ),
            None => format!(":mqfail:{}", mq.commit_sha.as_deref().unwrap_or("")),
        },
        None => String::new(),
    };
    let mut pr_data = serde_json::Map::new();
    pr_data.insert("provider".to_string(), json!("github"));
    pr_data.insert("url".to_string(), json!(snap.url));
    pr_data.insert("prUrl".to_string(), json!(snap.url));
    pr_data.insert("repository".to_string(), json!(snap.repository));
    pr_data.insert("repoFullName".to_string(), json!(snap.repository));
    pr_data.insert("prNumber".to_string(), json!(snap.pr_number));
    pr_data.insert("state".to_string(), json!(snap.state));
    pr_data.insert("status".to_string(), json!(effective_status));
    pr_data.insert("draft".to_string(), json!(snap.draft));
    pr_data.insert("merged".to_string(), json!(snap.merged));
    pr_data.insert("headSha".to_string(), json!(snap.head_sha));
    pr_data.insert("branch".to_string(), json!(snap.branch));
    pr_data.insert("headRepository".to_string(), json!(snap.head_repository));
    pr_data.insert("updatedAt".to_string(), json!(snap.updated_at_ms));
    pr_data.insert("providerUpdatedAt".to_string(), json!(snap.updated_at_ms));
    pr_data.insert("checks".to_string(), json!(checks));
    pr_data.insert("mergeability".to_string(), json!(mergeability));
    if let Some(ref ci) = snap.ci_state {
        pr_data.insert("ciState".to_string(), json!(ci));
    }
    if let Some(ref ms) = snap.merge_state {
        pr_data.insert("mergeState".to_string(), json!(ms));
    }
    if snap.queued_for_merge {
        pr_data.insert("queuedForMerge".to_string(), json!(true));
    }
    if let Some(ref mq) = snap.merge_queue_failure
        && let Ok(val) = serde_json::to_value(mq)
    {
        pr_data.insert("mergeQueueFailure".to_string(), val);
        pr_data.insert(
            "headChecks".to_string(),
            json!(PrCheckStatus::from_compact_ci_state(snap.head_ci_state.as_deref()).as_str()),
        );
    }
    json!({
        "revision": format!("{}:{}:{}:{}:{}:{}{}", effective_status, snap.merged, snap.head_sha, snap.updated_at_ms, checks, mergeability, mq_rev),
        "observedAt": now_ms,
        "data": Value::Object(pr_data),
    })
}

#[cfg(test)]
mod pr_state_tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn pull_request_state_writes_on_change_drops_legacy_r_deletes_terminal_and_prunes() {
        let url = "https://github.com/org/repo/pull/7";
        let stale_url = "https://github.com/org/repo/pull/99";
        let assoc: HashSet<&str> = [url].into_iter().collect();

        // Writes compact {s, m, t} when signals appear; queued overrides merge_state to 'q'.
        let empty = serde_json::Map::new();
        let next = plan_pull_request_state_update(
            &empty,
            &assoc,
            Some(url),
            "open",
            PullRequestLiveSignals {
                ci_state: Some("s"),
                merge_state: Some("c"),
                queued_for_merge: true,
            },
            100,
        )
        .expect("initial write");
        assert_eq!(next, json!({ url: { "s": "s", "m": "q", "t": 100 } }));

        // Identical poll produces no write.
        let mut raw = serde_json::Map::new();
        raw.insert("pullRequestState".to_owned(), next.clone());
        assert!(
            plan_pull_request_state_update(
                &raw,
                &assoc,
                Some(url),
                "open",
                PullRequestLiveSignals {
                    ci_state: Some("s"),
                    merge_state: Some("c"),
                    queued_for_merge: true,
                },
                200,
            )
            .is_none()
        );

        // Legacy `r` is dropped while preserving `t` when `s`/`m` are unchanged.
        raw.insert(
            "pullRequestState".to_owned(),
            json!({ url: { "s": "s", "m": "q", "r": 1, "t": 100 }, stale_url: { "s": "f", "t": 50 } }),
        );
        let cleaned = plan_pull_request_state_update(
            &raw,
            &assoc,
            Some(url),
            "open",
            PullRequestLiveSignals {
                ci_state: Some("s"),
                merge_state: Some("c"),
                queued_for_merge: true,
            },
            200,
        )
        .expect("drops legacy r and prunes unassociated url");
        assert_eq!(cleaned, json!({ url: { "s": "s", "m": "q", "t": 100 } }));

        // Terminal PR deletes its record.
        raw.insert("pullRequestState".to_owned(), cleaned);
        let removed = plan_pull_request_state_update(
            &raw,
            &assoc,
            Some(url),
            "merged",
            PullRequestLiveSignals {
                ci_state: Some("s"),
                merge_state: Some("c"),
                queued_for_merge: false,
            },
            300,
        )
        .expect("terminal removes record");
        assert_eq!(removed, json!({}));
    }

    #[test]
    fn no_signal_open_pr_deletes_existing_state_and_skips_when_absent() {
        let url = "https://gitlab.example/team/app/-/merge_requests/12";
        let assoc: HashSet<&str> = [url].into_iter().collect();
        let empty = serde_json::Map::new();
        assert!(
            plan_pull_request_state_update(
                &empty,
                &assoc,
                Some(url),
                "open",
                PullRequestLiveSignals::default(),
                10,
            )
            .is_none()
        );
        let mut raw = serde_json::Map::new();
        raw.insert(
            "pullRequestState".to_owned(),
            json!({ url: { "s": "p", "t": 5 } }),
        );
        assert_eq!(
            plan_pull_request_state_update(
                &raw,
                &assoc,
                Some(url),
                "open",
                PullRequestLiveSignals::default(),
                20,
            ),
            Some(json!({}))
        );
    }
}
