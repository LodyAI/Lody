#![forbid(unsafe_code)]

//! Branch-based PR/MR discovery for GitHub and GitLab sessions.
//!
//! Queries only by each session's runtime `branchName` (or `projectRun.members.*.branch`
//! for Project groups), never `baseBranch`, and revalidates fresh owner metadata before
//! writing so in-flight branch/repo switches, archives, deletes, and unlinks are respected.

use crate::DaemonRuntime;
use crate::app_service::git_hosts::store::GitHostStore;
use crate::app_service::git_hosts::types::{
    GitHostAuthMode, GitHostKind, GitLabInstanceConfig, normalize_git_host_base_url,
};
use crate::gitlab_mr_poller::{
    CREDENTIAL_RETRY_MS, GitLabDiscoveryOutcome, GitLabMrObservation, MAX_HOST_CONCURRENCY,
    gitlab_lane_key, gitlab_scope_key, known_gitlab_instances, parse_gitlab_mr_url,
    resolve_gitlab_instance,
};
use crate::pr_poller_runner::{
    DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS_SHARED, PrPollPassSummary, canonical_github_pr_key,
    canonical_github_pr_url, effective_pr_status, is_pr_unlinked_in_raw_meta,
    lifecycle_status_rank, record_poll_failure_cooldown, resolve_ambient_github_token,
};
use crate::project_ops;
use futures_util::stream::{self, StreamExt};
use lody_app::{PortError, PortErrorKind, PortResult, SessionId, StorageLeaseMode, WorkspaceId};
use lody_kernel::{
    PollTargetCandidate, PrCheckStatus, PrMergeability, TokenBucketConfig, TokenBucketState,
    TokenConsumeOutcome, parse_github_pr_url, pull_request_checkpoint_id,
    select_due_targets_fairly, target_due_at_ms, try_consume_scope_token,
};
use lody_ports::{
    AutomationWorkspaceScope, GithubPollError, GithubPullRequestSnapshot, MachinePrDiscoveryRepo,
    MachinePrPollSessionMeta, PrPollerScopeBucket, UserId,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

const HIGH_INTERVAL_MS: i64 = 20_000;
const LOW_DISCOVERY_INTERVAL_MS: i64 = 20 * 60_000;
const IDLE_DISCOVERY_BACKOFF_AFTER_MS: i64 = 24 * 60 * 60_000;
const IDLE_DISCOVERY_INTERVAL_MS: i64 = 4 * 60 * 60_000;
const IDLE_DISCOVERY_STOP_AFTER_MS: i64 = 7 * 24 * 60 * 60_000;
const ACTIVITY_WINDOW_MS: i64 = 10 * 60_000;
const MAX_BRANCHES_PER_GITHUB_BATCH: usize = 20;
const MAX_GITHUB_DISCOVERY_PER_PASS: usize = 64;
const MAX_GITLAB_DISCOVERY_PER_PASS: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiscoveryTarget {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub owner_user_id: UserId,
    pub member_id: Option<String>,
    pub provider: String,
    pub base_url: String,
    pub repo_path: String,
    pub branch: String,
    pub local_project_id: Option<String>,
    pub last_message_at_ms: Option<i64>,
    pub is_high_lane: bool,
    pub has_terminal_current_pr: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiscoveredPr {
    pub key: String,
    pub canonical_url: String,
    pub pr_number: u64,
    pub status: String,
    pub head_ref_name: String,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ApplyDiscoveryOutcome {
    Applied { changed: bool },
    NoChange,
    DroppedStale,
    WriteFailed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct RepoContext {
    provider: String,
    base_url: String,
    repo_path: String,
    branch: String,
}

fn non_empty_trimmed(val: Option<&Value>) -> Option<String> {
    val.and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn norm_base(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_ascii_lowercase()
}

/// Stable per-target key (no `lastMessageAt` so rows never grow unboundedly).
/// Prefixed with `{workspace_id}:` so `clear_workspace_state` prunes it cleanly.
fn discovery_target_key(t: &DiscoveryTarget) -> String {
    format!(
        "{}:discover:{}:{}:{}:{}:{}:{}",
        t.workspace_id.0,
        t.session_id.0,
        t.member_id.as_deref().unwrap_or(""),
        t.provider.to_ascii_lowercase(),
        norm_base(&t.base_url),
        t.repo_path.to_ascii_lowercase(),
        t.branch,
    )
}

fn discovery_fingerprint(t: &DiscoveryTarget) -> String {
    t.last_message_at_ms.unwrap_or(-1).to_string()
}

/// Desired discovery refresh interval matching TS `pr-poller-config.ts`,
/// `pr-poll-priority.ts`, and `pr-poll-targets.ts`. Returns `None` when
/// discovery should pause until `lastMessageAt`, branch, or repo changes.
fn discovery_refresh_interval(
    target: &DiscoveryTarget,
    fingerprint_confirmed: bool,
    now_ms: i64,
) -> Option<i64> {
    if target.has_terminal_current_pr && fingerprint_confirmed {
        return None;
    }
    if target.is_high_lane {
        return Some(HIGH_INTERVAL_MS);
    }
    if fingerprint_confirmed && let Some(last_msg) = target.last_message_at_ms {
        let idle_age_ms = now_ms.saturating_sub(last_msg).max(0);
        if idle_age_ms >= IDLE_DISCOVERY_STOP_AFTER_MS {
            return None;
        }
        if idle_age_ms >= IDLE_DISCOVERY_BACKOFF_AFTER_MS {
            return Some(IDLE_DISCOVERY_INTERVAL_MS.max(LOW_DISCOVERY_INTERVAL_MS));
        }
    }
    Some(LOW_DISCOVERY_INTERVAL_MS)
}

fn extract_remote_from_obj(
    obj: &serde_json::Map<String, Value>,
    kind_hint: Option<&str>,
) -> Option<(String, String, String)> {
    if let Some(rr) = obj.get("remoteRepo").and_then(Value::as_object)
        && let (Some(provider), Some(base_url), Some(repo_path)) = (
            non_empty_trimmed(rr.get("provider")),
            non_empty_trimmed(rr.get("baseUrl")),
            non_empty_trimmed(rr.get("repoPath")),
        )
    {
        return Some((
            provider.to_ascii_lowercase(),
            base_url.trim_end_matches('/').to_owned(),
            repo_path,
        ));
    }
    if kind_hint == Some("gitlab") {
        return None;
    }
    non_empty_trimmed(obj.get("repoFullName"))
        .or_else(|| non_empty_trimmed(obj.get("githubRepoFullName")))
        .map(|repo| ("github".to_owned(), "https://github.com".to_owned(), repo))
}

fn extract_local_project_id(fields: &serde_json::Map<String, Value>) -> Option<String> {
    fields
        .get("project")
        .and_then(Value::as_object)
        .and_then(|p| non_empty_trimmed(p.get("localProjectId")))
        .or_else(|| non_empty_trimmed(fields.get("localProjectId")))
}

/// Extracts the fresh `(provider, base_url, repo_path, branch)` for a session or
/// Project group member. Always reads `branchName` (or member `branch`), never `baseBranch`.
fn extract_fresh_repo_context(
    fields: &serde_json::Map<String, Value>,
    member_id: Option<&str>,
    local_project_remote: Option<&(String, String, String)>,
) -> Option<RepoContext> {
    if let Some(mid) = member_id {
        let member = fields
            .get("projectRun")
            .and_then(|pr| pr.get("members"))
            .and_then(Value::as_object)
            .and_then(|m| m.get(mid))
            .and_then(Value::as_object)?;
        let branch = non_empty_trimmed(member.get("branch"))?;
        let src_obj = member.get("src").and_then(Value::as_object);
        let src_kind = src_obj.and_then(|s| non_empty_trimmed(s.get("kind")));
        let (provider, base_url, repo_path) = if src_kind.as_deref() == Some("github") {
            let repo = src_obj.and_then(|s| non_empty_trimmed(s.get("repoFullName")))?;
            ("github".to_owned(), "https://github.com".to_owned(), repo)
        } else {
            extract_remote_from_obj(member, src_kind.as_deref())?
        };
        return Some(RepoContext {
            provider,
            base_url,
            repo_path,
            branch,
        });
    }
    let branch = non_empty_trimmed(fields.get("branchName"))?;
    let project_obj = fields.get("project").and_then(Value::as_object);
    let project_kind = project_obj
        .and_then(|p| non_empty_trimmed(p.get("kind")))
        .or_else(|| non_empty_trimmed(fields.get("projectKind")));
    let remote = project_obj
        .and_then(|p| extract_remote_from_obj(p, project_kind.as_deref()))
        .or_else(|| extract_remote_from_obj(fields, project_kind.as_deref()))
        .or_else(|| local_project_remote.cloned())?;
    Some(RepoContext {
        provider: remote.0,
        base_url: remote.1,
        repo_path: remote.2,
        branch,
    })
}

fn same_repo_context(expected: &DiscoveryTarget, actual: &RepoContext) -> bool {
    expected.provider.eq_ignore_ascii_case(&actual.provider)
        && norm_base(&expected.base_url) == norm_base(&actual.base_url)
        && expected.repo_path.eq_ignore_ascii_case(&actual.repo_path)
        && expected.branch == actual.branch
}

fn is_terminal_status(status: &str) -> bool {
    matches!(status, "merged" | "closed")
}

fn canonical_key_for_url(
    url: &str,
    provider: &str,
    base_url: &str,
    known_instances: &[GitLabInstanceConfig],
) -> Option<(String, String, u64)> {
    if provider.eq_ignore_ascii_case("github") {
        let (repo, num) = parse_github_pr_url(url)?;
        return Some((
            canonical_github_pr_key(&repo, num),
            format!("https://github.com/{repo}"),
            num,
        ));
    }
    let parsed = parse_gitlab_mr_url(url, known_instances)?;
    if norm_base(&parsed.base_url) != norm_base(base_url) {
        return None;
    }
    Some((
        parsed.key,
        format!("{}/{}", parsed.base_url, parsed.repo_path),
        parsed.iid,
    ))
}

fn url_in_repo_scope(
    url: &str,
    target: &DiscoveryTarget,
    known_instances: &[GitLabInstanceConfig],
) -> Option<(String, u64)> {
    let (key, _, num) =
        canonical_key_for_url(url, &target.provider, &target.base_url, known_instances)?;
    let expected_prefix = if target.provider.eq_ignore_ascii_case("github") {
        format!(
            "https://github.com/{}/pull/",
            target.repo_path.to_ascii_lowercase()
        )
    } else {
        format!(
            "{}/{}/-/merge_requests/",
            norm_base(&target.base_url),
            target.repo_path.to_ascii_lowercase()
        )
    };
    key.starts_with(&expected_prefix).then_some((key, num))
}

/// Deterministic current-PR selection matching TS `selectCurrentPullRequestUrl`.
/// 5-tuple rank: `(branch_match, is_open, updated_at_ms, pr_number, array_pos)`.
pub(crate) fn select_current_pr_url(
    associated: &[(String, String, Option<u64>)], // (key, status, parsed_number)
    observations: &HashMap<String, &DiscoveredPr>,
    runtime_branch: &str,
) -> Option<String> {
    type CurrentPrRank = (u8, u8, i64, i64, usize);
    let mut best: Option<(String, CurrentPrRank)> = None;
    for (idx, (key, stored_status, parsed_num)) in associated.iter().enumerate() {
        let obs = observations.get(key).copied();
        let status = obs.map_or(stored_status.as_str(), |o| o.status.as_str());
        let branch_match = u8::from(obs.is_some_and(|o| o.head_ref_name == runtime_branch));
        let is_open = u8::from(!is_terminal_status(status));
        let updated_at_ms = obs.map_or(-1, |o| o.updated_at_ms);
        let pr_number = obs
            .map(|o| o.pr_number as i64)
            .or_else(|| parsed_num.map(|n| n as i64))
            .unwrap_or(-1);
        let rank = (branch_match, is_open, updated_at_ms, pr_number, idx);
        if best.as_ref().is_none_or(|(_, b_rank)| rank > *b_rank) {
            best = Some((key.clone(), rank));
        }
    }
    best.map(|(k, _)| k)
}

fn is_explicitly_linked(raw_fields: &serde_json::Map<String, Value>, key: &str) -> bool {
    raw_fields
        .get(&format!("prLink:{key}"))
        .and_then(|v| v.get("k"))
        .and_then(Value::as_str)
        == Some("l")
}

fn local_project_remote_map(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> HashMap<String, (String, String, String)> {
    let Ok(projects) =
        project_ops::with_project_store(&runtime.deps, workspace_id, |store| store.list_projects())
    else {
        return HashMap::new();
    };
    let mut out = HashMap::new();
    for p in projects {
        let Some(ref gs) = p.git_summary else {
            continue;
        };
        if let Some(ref rr) = gs.remote_repo {
            out.insert(
                p.project_id.0,
                (
                    rr.provider.to_ascii_lowercase(),
                    rr.base_url.trim_end_matches('/').to_owned(),
                    rr.repo_path.clone(),
                ),
            );
        } else if let Some(ref gh) = gs.github_repo_full_name {
            out.insert(
                p.project_id.0,
                (
                    "github".to_owned(),
                    "https://github.com".to_owned(),
                    gh.clone(),
                ),
            );
        }
    }
    out
}

fn resolve_session_discovery_repos(
    sess: &MachinePrPollSessionMeta,
    local_remotes: &HashMap<String, (String, String, String)>,
) -> Vec<MachinePrDiscoveryRepo> {
    if !sess.discovery_repos.is_empty() {
        return sess.discovery_repos.clone();
    }
    if let (Some(branch), Some(local_pid)) = (
        sess.discovery_branch.as_ref(),
        sess.local_project_id.as_ref(),
    ) && let Some((provider, base_url, repo_path)) = local_remotes.get(local_pid)
    {
        return vec![MachinePrDiscoveryRepo {
            member_id: None,
            provider: provider.clone(),
            base_url: base_url.clone(),
            repo_path: repo_path.clone(),
            branch: branch.clone(),
        }];
    }
    Vec::new()
}

fn active_demand_sessions(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> HashSet<SessionId> {
    let auto_scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: workspace_id.clone(),
    };
    let mut active = runtime
        .deps
        .automation_store
        .wants_read_sessions(&auto_scope, "github.pullRequests")
        .unwrap_or_default();
    if let Ok(rules) = runtime
        .deps
        .automation_store
        .list_enabled_policy_rules(&auto_scope, "auto-deliver")
    {
        for rule in rules {
            if let Some(sid) = rule.pointer("/scope/sessionId").and_then(Value::as_str) {
                active.insert(SessionId(sid.to_owned()));
            }
        }
    }
    active
}

pub(crate) async fn collect_discovery_targets(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    provider_filter: &str,
    now_ms: i64,
) -> Vec<DiscoveryTarget> {
    let Some(runner) = runtime.loro_runner.as_ref() else {
        return Vec::new();
    };
    let plane = Arc::clone(&runner.data_plane);
    let ws = workspace_id.clone();
    let mid = runtime.deps.machine_id.0.clone();
    let sessions =
        match tokio::task::spawn_blocking(move || plane.list_machine_pr_poll_sessions(&ws, &mid))
            .await
        {
            Ok(Ok(Some(list))) => list,
            Ok(Ok(None)) => return Vec::new(),
            Ok(Err(err)) => {
                Err::<(), _>(err)
                    .log_warn_if_err("pr_branch_discovery.list_machine_pr_poll_sessions");
                return Vec::new();
            }
            Err(err) => {
                Err::<(), _>(PortError::new(PortErrorKind::Internal, err.to_string()))
                    .log_warn_if_err("pr_branch_discovery.list_machine_pr_poll_sessions_join");
                return Vec::new();
            }
        };
    if sessions.is_empty() {
        return Vec::new();
    }
    let active = active_demand_sessions(runtime, workspace_id);
    let local_remotes = local_project_remote_map(runtime, workspace_id);
    let known_instances = if provider_filter.eq_ignore_ascii_case("gitlab") {
        known_gitlab_instances(runtime)
    } else {
        Vec::new()
    };
    // Fold child tabs' `lastMessageAt` into their owner session.
    let mut owner_last_msg: HashMap<String, i64> = HashMap::new();
    for sess in &sessions {
        if let Some(ts) = sess.last_message_at_ms {
            let key = sess
                .parent_session_id
                .as_deref()
                .unwrap_or(sess.session_id.0.as_str());
            owner_last_msg
                .entry(key.to_owned())
                .and_modify(|cur| *cur = (*cur).max(ts))
                .or_insert(ts);
        }
    }
    let mut targets = Vec::new();
    for sess in sessions {
        let last_message_at_ms = owner_last_msg
            .get(&sess.session_id.0)
            .copied()
            .or(sess.last_message_at_ms);
        let is_high_lane = active.contains(&sess.session_id)
            || last_message_at_ms
                .is_some_and(|ts| now_ms.saturating_sub(ts).max(0) <= ACTIVITY_WINDOW_MS);
        for repo in resolve_session_discovery_repos(&sess, &local_remotes) {
            if !repo.provider.eq_ignore_ascii_case(provider_filter) {
                continue;
            }
            let branch = repo.branch.trim();
            if branch.is_empty() || repo.repo_path.trim().is_empty() {
                continue;
            }
            let probe = DiscoveryTarget {
                workspace_id: workspace_id.clone(),
                session_id: sess.session_id.clone(),
                owner_user_id: sess.owner_user_id.clone(),
                member_id: repo.member_id,
                provider: repo.provider.to_ascii_lowercase(),
                base_url: repo.base_url.trim_end_matches('/').to_owned(),
                repo_path: repo.repo_path.trim().to_owned(),
                branch: branch.to_owned(),
                local_project_id: sess.local_project_id.clone(),
                last_message_at_ms,
                is_high_lane,
                has_terminal_current_pr: false,
            };
            let current_status = sess
                .linked_pull_requests
                .iter()
                .rev()
                .find(|pr| url_in_repo_scope(&pr.url, &probe, &known_instances).is_some())
                .map(|pr| pr.status.as_str());
            let has_terminal_current_pr = current_status.is_some_and(is_terminal_status);
            targets.push(DiscoveryTarget {
                has_terminal_current_pr,
                ..probe
            });
        }
    }
    targets
}

/// Re-reads fresh owner session metadata, validates ownership/liveness and unchanged
/// `(provider, base_url, repo_path, branch)`, respects unlinked URLs and explicit link
/// priority, and writes `pullRequests` + `prLifecycle:machine:{key}` only when changed.
pub(crate) fn apply_discovery_results(
    runtime: &DaemonRuntime,
    target: &DiscoveryTarget,
    discovered: &[DiscoveredPr],
    local_project_remote: Option<&(String, String, String)>,
    known_instances: &[GitLabInstanceConfig],
) -> ApplyDiscoveryOutcome {
    let Some(runner) = runtime.loro_runner.as_ref() else {
        return ApplyDiscoveryOutcome::DroppedStale;
    };
    let dp = &runner.data_plane;
    let Ok(Some(meta_entry)) =
        dp.read_session_meta_entry(&target.workspace_id, &target.session_id.0)
    else {
        return ApplyDiscoveryOutcome::DroppedStale;
    };
    if meta_entry.machine_id != runtime.deps.machine_id.0
        || meta_entry.is_archived
        || meta_entry.is_deleted
    {
        return ApplyDiscoveryOutcome::DroppedStale;
    }
    let Ok(Some(raw_fields)) =
        dp.read_session_meta_fields_map(&target.workspace_id, &target.session_id.0)
    else {
        return ApplyDiscoveryOutcome::DroppedStale;
    };
    let fresh_local_pid = extract_local_project_id(&raw_fields);
    let usable_local_remote = match (&target.local_project_id, &fresh_local_pid) {
        (Some(expected_pid), Some(actual_pid)) if expected_pid == actual_pid => {
            local_project_remote
        }
        _ => None,
    };
    let Some(fresh_ctx) = extract_fresh_repo_context(
        &raw_fields,
        target.member_id.as_deref(),
        usable_local_remote,
    ) else {
        return ApplyDiscoveryOutcome::DroppedStale;
    };
    if !same_repo_context(target, &fresh_ctx) {
        return ApplyDiscoveryOutcome::DroppedStale;
    }

    if discovered.is_empty() {
        return ApplyDiscoveryOutcome::NoChange;
    }

    let mut obs_by_key: HashMap<String, &DiscoveredPr> = HashMap::new();
    for pr in discovered {
        if pr.head_ref_name != target.branch {
            continue;
        }
        if is_pr_unlinked_in_raw_meta(&raw_fields, &pr.key) {
            continue;
        }
        // Respect newer webhook lifecycle observations received while discovery ran.
        let webhook_u = raw_fields
            .get(&format!("prLifecycle:webhook:{}", pr.key))
            .and_then(|v| v.get("u"))
            .and_then(Value::as_i64)
            .unwrap_or(0);
        if webhook_u > pr.updated_at_ms {
            continue;
        }
        if let Some(existing) = obs_by_key.get(&pr.key)
            && existing.updated_at_ms > pr.updated_at_ms
        {
            continue;
        }
        obs_by_key.insert(pr.key.clone(), pr);
    }
    if obs_by_key.is_empty() {
        return ApplyDiscoveryOutcome::NoChange;
    }

    let original_prs = raw_fields
        .get("pullRequests")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut next_entries: Vec<(String, String, Option<u64>)> = Vec::new(); // (url, status, num)
    let mut next_keys: Vec<String> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    let mut list_changed = false;

    for item in &original_prs {
        let Some(url) = item.get("url").and_then(Value::as_str).map(str::trim) else {
            continue;
        };
        if url.is_empty() {
            continue;
        }
        let stored_status = item
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("open")
            .to_owned();
        let scoped = url_in_repo_scope(url, target, known_instances);
        let dedup_key = scoped
            .as_ref()
            .map(|(k, _)| k.clone())
            .unwrap_or_else(|| url.to_ascii_lowercase());
        if !seen_keys.insert(dedup_key.clone()) {
            list_changed = true;
            continue;
        }
        let (final_status, num) = if let Some((_, n)) = scoped {
            if let Some(obs) = obs_by_key.get(&dedup_key) {
                if obs.status != stored_status {
                    list_changed = true;
                }
                (obs.status.clone(), Some(n))
            } else {
                (stored_status, Some(n))
            }
        } else {
            (stored_status, None)
        };
        next_keys.push(dedup_key);
        next_entries.push((url.to_owned(), final_status, num));
    }

    // Track previous current inside this repo scope before appending new discoveries.
    let previous_current_in_scope: Option<(String, String)> = next_keys
        .iter()
        .zip(next_entries.iter())
        .rev()
        .find(|(_, (url, _, _))| url_in_repo_scope(url, target, known_instances).is_some())
        .map(|(k, (_, s, _))| (k.clone(), s.clone()));

    let mut appended_keys: Vec<String> = Vec::new();
    let mut sorted_new: Vec<&DiscoveredPr> = obs_by_key.values().copied().collect();
    sorted_new.sort_by_key(|p| (p.updated_at_ms, p.pr_number));
    for pr in sorted_new {
        if seen_keys.insert(pr.key.clone()) {
            appended_keys.push(pr.key.clone());
            next_keys.push(pr.key.clone());
            next_entries.push((
                pr.canonical_url.clone(),
                pr.status.clone(),
                Some(pr.pr_number),
            ));
            list_changed = true;
        }
    }

    // Reorder within repo scope so the selected current PR/MR is last in scope.
    let scoped_indices: Vec<usize> = next_entries
        .iter()
        .enumerate()
        .filter(|(_, (url, _, _))| url_in_repo_scope(url, target, known_instances).is_some())
        .map(|(idx, _)| idx)
        .collect();
    if scoped_indices.len() > 1 {
        let scoped_items: Vec<(String, String, Option<u64>)> = scoped_indices
            .iter()
            .map(|&i| {
                (
                    next_keys[i].clone(),
                    next_entries[i].1.clone(),
                    next_entries[i].2,
                )
            })
            .collect();
        let newly_linked_last = appended_keys
            .iter()
            .rev()
            .find(|k| is_explicitly_linked(&raw_fields, k))
            .cloned();
        let current_key = if let Some(k) = newly_linked_last {
            Some(k)
        } else if appended_keys.is_empty()
            && let Some((prev_k, prev_s)) = previous_current_in_scope
            && !is_terminal_status(&prev_s)
            && is_explicitly_linked(&raw_fields, &prev_k)
        {
            Some(prev_k)
        } else {
            select_current_pr_url(&scoped_items, &obs_by_key, &target.branch)
        };
        if let Some(winner) = current_key
            && let Some(&last_pos) = scoped_indices.last()
            && let Some(winner_pos) = next_keys.iter().position(|k| *k == winner)
            && winner_pos != last_pos
        {
            let k = next_keys.remove(winner_pos);
            let e = next_entries.remove(winner_pos);
            next_keys.insert(last_pos, k);
            next_entries.insert(last_pos, e);
            list_changed = true;
        }
    }

    let mut patch = BTreeMap::new();
    if list_changed {
        let arr: Vec<Value> = next_entries
            .iter()
            .map(|(url, status, _)| json!({ "url": url, "status": status }))
            .collect();
        patch.insert("pullRequests".to_owned(), Value::Array(arr));
    }

    for obs in obs_by_key.values() {
        if obs.updated_at_ms <= 0 {
            continue;
        }
        let machine_field = format!("prLifecycle:machine:{}", obs.key);
        let webhook_field = format!("prLifecycle:webhook:{}", obs.key);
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
        let should_write = if newest_u > obs.updated_at_ms || existing_u > obs.updated_at_ms {
            false
        } else if existing_u == obs.updated_at_ms {
            existing_s != obs.status
                && lifecycle_status_rank(&obs.status) >= lifecycle_status_rank(existing_s)
        } else {
            true
        };
        if should_write {
            patch.insert(
                machine_field,
                json!({ "s": obs.status, "u": obs.updated_at_ms }),
            );
        }
    }

    if patch.is_empty() {
        return ApplyDiscoveryOutcome::NoChange;
    }
    match dp.update_loro_session_meta_fields(&target.workspace_id, &target.session_id.0, &patch) {
        Ok(()) => ApplyDiscoveryOutcome::Applied {
            changed: list_changed,
        },
        Err(err) => {
            Err::<(), _>(err).log_warn_if_err("pr_branch_discovery.update_session_meta");
            ApplyDiscoveryOutcome::WriteFailed
        }
    }
}

fn github_snap_to_discovered(snap: &GithubPullRequestSnapshot) -> DiscoveredPr {
    DiscoveredPr {
        key: canonical_github_pr_key(&snap.repository, snap.pr_number),
        canonical_url: canonical_github_pr_url(&snap.repository, snap.pr_number),
        pr_number: snap.pr_number,
        status: effective_pr_status(snap).to_owned(),
        head_ref_name: snap.branch.clone().unwrap_or_default(),
        updated_at_ms: snap.updated_at_ms,
    }
}

fn gitlab_obs_to_discovered(
    base_url: &str,
    repo_path: &str,
    obs: &GitLabMrObservation,
) -> DiscoveredPr {
    let canonical_url = format!("{base_url}/{repo_path}/-/merge_requests/{}", obs.iid);
    DiscoveredPr {
        key: canonical_url.to_ascii_lowercase(),
        canonical_url,
        pr_number: obs.iid,
        status: obs.status.clone(),
        head_ref_name: obs.head_ref_name.clone(),
        updated_at_ms: obs.updated_at_ms,
    }
}

fn write_github_discovery_checkpoint(
    runtime: &DaemonRuntime,
    target: &DiscoveryTarget,
    snap: &GithubPullRequestSnapshot,
    now_ms: i64,
) {
    let auto_scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: target.workspace_id.clone(),
    };
    let effective_status = effective_pr_status(snap);
    let checks = if snap.merge_queue_failure.is_some() {
        PrCheckStatus::Failed
    } else {
        PrCheckStatus::from_compact_ci_state(snap.ci_state.as_deref())
    }
    .as_str();
    let mergeability = PrMergeability::from_compact_merge_state(
        snap.queued_for_merge,
        snap.merge_state.as_deref(),
    )
    .as_str();
    let mut data = serde_json::Map::new();
    data.insert("provider".to_owned(), json!("github"));
    data.insert("url".to_owned(), json!(snap.url));
    data.insert("prUrl".to_owned(), json!(snap.url));
    data.insert("repository".to_owned(), json!(snap.repository));
    data.insert("repoFullName".to_owned(), json!(snap.repository));
    data.insert("prNumber".to_owned(), json!(snap.pr_number));
    data.insert("state".to_owned(), json!(snap.state));
    data.insert("status".to_owned(), json!(effective_status));
    data.insert("draft".to_owned(), json!(snap.draft));
    data.insert("merged".to_owned(), json!(snap.merged));
    data.insert("headSha".to_owned(), json!(snap.head_sha));
    data.insert("branch".to_owned(), json!(snap.branch));
    data.insert("headRepository".to_owned(), json!(snap.head_repository));
    data.insert("updatedAt".to_owned(), json!(snap.updated_at_ms));
    data.insert("providerUpdatedAt".to_owned(), json!(snap.updated_at_ms));
    data.insert("checks".to_owned(), json!(checks));
    data.insert("mergeability".to_owned(), json!(mergeability));
    let cp_id = pull_request_checkpoint_id(&target.session_id.0, &snap.url);
    let cp = json!({
        "revision": format!("{effective_status}:{}:{}:{}:{checks}:{mergeability}", snap.merged, snap.head_sha, snap.updated_at_ms),
        "observedAt": now_ms,
        "data": Value::Object(data),
    });
    runtime
        .deps
        .automation_store
        .write_source_checkpoint(&auto_scope, &cp_id, &cp)
        .log_warn_if_err("pr_branch_discovery.write_github_checkpoint");
}

fn write_gitlab_discovery_checkpoint(
    runtime: &DaemonRuntime,
    target: &DiscoveryTarget,
    obs: &GitLabMrObservation,
    now_ms: i64,
) {
    let auto_scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: target.workspace_id.clone(),
    };
    let checks = PrCheckStatus::from_compact_ci_state(obs.ci_state.as_deref()).as_str();
    let mergeability =
        PrMergeability::from_compact_merge_state(obs.queued_for_merge, obs.merge_state.as_deref())
            .as_str();
    let mut data = serde_json::Map::new();
    data.insert("provider".to_owned(), json!("gitlab"));
    data.insert("url".to_owned(), json!(obs.url));
    data.insert("prUrl".to_owned(), json!(obs.url));
    data.insert("repository".to_owned(), json!(target.repo_path));
    data.insert("repoFullName".to_owned(), json!(target.repo_path));
    data.insert("prNumber".to_owned(), json!(obs.iid));
    data.insert("state".to_owned(), json!(obs.state));
    data.insert("status".to_owned(), json!(obs.status));
    data.insert("draft".to_owned(), json!(obs.draft));
    data.insert("merged".to_owned(), json!(obs.merged));
    data.insert("headSha".to_owned(), json!(obs.head_sha));
    data.insert("branch".to_owned(), json!(obs.head_ref_name));
    data.insert("headRepository".to_owned(), json!(obs.head_repository));
    data.insert("updatedAt".to_owned(), json!(obs.updated_at_ms));
    data.insert("providerUpdatedAt".to_owned(), json!(obs.updated_at_ms));
    data.insert("checks".to_owned(), json!(checks));
    data.insert("mergeability".to_owned(), json!(mergeability));
    let cp_id = pull_request_checkpoint_id(&target.session_id.0, &obs.url);
    let cp = json!({
        "revision": format!("{}:{}:{}:{}:{checks}:{mergeability}", obs.status, obs.merged, obs.head_sha, obs.updated_at_ms),
        "observedAt": now_ms,
        "data": Value::Object(data),
    });
    runtime
        .deps
        .automation_store
        .write_source_checkpoint(&auto_scope, &cp_id, &cp)
        .log_warn_if_err("pr_branch_discovery.write_gitlab_checkpoint");
}

async fn consume_scope_token(
    runtime: &DaemonRuntime,
    scope_key: &str,
    now_ms: i64,
) -> PortResult<Option<i64>> {
    let deps = Arc::clone(&runtime.deps);
    let sc = scope_key.to_owned();
    let cfg = TokenBucketConfig::default();
    tokio::task::spawn_blocking(move || -> PortResult<Option<i64>> {
        let prior = deps
            .pr_poller_store
            .read_scope(&sc)?
            .map(|b| TokenBucketState {
                tokens: b.tokens,
                updated_at_ms: b.updated_at_ms,
                frozen_until_ms: b.frozen_until_ms,
            });
        match try_consume_scope_token(prior.as_ref(), cfg, 1.0, now_ms) {
            TokenConsumeOutcome::Throttled {
                next_state,
                retry_at_ms,
            } => {
                deps.pr_poller_store.write_scope(
                    &sc,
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
                    &sc,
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
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
}

/// Discovers GitHub PRs opened on sessions' runtime `branchName` (never `baseBranch`).
#[cfg(test)]
pub async fn discover_github_branches(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    now_ms: i64,
) -> PortResult<PrPollPassSummary> {
    discover_github_branches_with_association(runtime, workspace_id, now_ms, None).await
}

pub(crate) async fn discover_github_branches_with_association(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    now_ms: i64,
    pr_association: Option<&crate::pr_poller_runner::pr_association::PrAssociationGate>,
) -> PortResult<PrPollPassSummary> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost {
        return Ok(PrPollPassSummary::default());
    }
    let targets = collect_discovery_targets(runtime, workspace_id, "github", now_ms).await;
    if targets.is_empty() {
        return Ok(PrPollPassSummary::default());
    }

    let mut summary = PrPollPassSummary::default();
    let mut record_next = |candidate: i64| {
        summary.next_due_at_ms = Some(
            summary
                .next_due_at_ms
                .map_or(candidate, |c| c.min(candidate)),
        );
    };
    let deps = Arc::clone(&runtime.deps);
    let unconfirmed_map: HashMap<String, i64> = pr_association
        .map(|gate| {
            targets
                .iter()
                .filter_map(|t| {
                    let k = discovery_target_key(t);
                    gate.last_unconfirmed_attempt(&k).map(|at| (k, at))
                })
                .collect()
        })
        .unwrap_or_default();
    let (early_stop, mut map, candidates, pre_next) =
        tokio::task::spawn_blocking(move || -> PortResult<_> {
            let mut map = HashMap::new();
            let mut candidates = Vec::new();
            let mut pre_next: Option<i64> = None;
            for t in targets {
                let t_key = discovery_target_key(&t);
                let scope = format!("{}:{}", t.workspace_id.0, t.owner_user_id.0);
                let lane = format!("discover:{scope}:{}", t.repo_path.to_ascii_lowercase());
                let fp = discovery_fingerprint(&t);
                let stored_fp = match deps.pr_poller_store.read_discovery_fingerprint(&t_key) {
                    Ok(v) => v,
                    Err(err) if err.kind == PortErrorKind::Unavailable => {
                        return Ok((true, map, candidates, pre_next));
                    }
                    Err(err) => return Err(err),
                };
                let last_success = if stored_fp.as_deref() == Some(fp.as_str()) {
                    match deps.pr_poller_store.read_target_last_success(&t_key) {
                        Ok(v) => v,
                        Err(err) if err.kind == PortErrorKind::Unavailable => {
                            return Ok((true, map, candidates, pre_next));
                        }
                        Err(err) => return Err(err),
                    }
                } else {
                    None
                };
                let unconfirmed_at = unconfirmed_map.get(&t_key).copied();
                let confirmed_or_attempted = last_success.is_some() || unconfirmed_at.is_some();
                let Some(interval_ms) =
                    discovery_refresh_interval(&t, confirmed_or_attempted, now_ms)
                else {
                    continue;
                };
                let cd = match deps.pr_poller_store.read_repo_cooldown(&lane) {
                    Ok(v) => v,
                    Err(err) if err.kind == PortErrorKind::Unavailable => {
                        return Ok((true, map, candidates, pre_next));
                    }
                    Err(err) => return Err(err),
                };
                let paced_interval = interval_ms.max(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS_SHARED);
                let (last_attempt_at_ms, attempt_floor_ms) =
                    if last_success.is_none() && unconfirmed_at.is_some() {
                        // Keep last_success unset so restarts retry hosted linkage, while
                        // pacing subsequent queries identically to TS (including idle backoff).
                        (unconfirmed_at, paced_interval)
                    } else {
                        (None, DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS_SHARED)
                    };
                let candidate = PollTargetCandidate {
                    target_key: t_key.clone(),
                    repo_lane: lane.clone(),
                    last_success_at_ms: last_success,
                    last_attempt_at_ms,
                    interval_ms: paced_interval,
                    attempt_floor_ms,
                    repo_cooldown_until_ms: cd.as_ref().map(|c| c.next_retry_at_ms),
                };
                let due = target_due_at_ms(&candidate);
                if due > now_ms {
                    pre_next = Some(pre_next.map_or(due, |cur| cur.min(due)));
                }
                candidates.push(candidate);
                map.insert(t_key, (t, scope, lane, interval_ms));
            }
            Ok((false, map, candidates, pre_next))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    if let Some(due) = pre_next {
        record_next(due);
    }
    if early_stop {
        return Ok(summary);
    }
    let selected = select_due_targets_fairly(&candidates, now_ms, MAX_GITHUB_DISCOVERY_PER_PASS);
    if selected.is_empty() {
        return Ok(summary);
    }
    let token = resolve_ambient_github_token(runtime).await;
    let local_remotes = local_project_remote_map(runtime, workspace_id);

    // Group due targets by repo so one GraphQL query covers up to 20 deduplicated branches.
    type GithubGroupItem = (String, DiscoveryTarget, String, i64);
    let mut by_repo: BTreeMap<(String, String), Vec<GithubGroupItem>> = BTreeMap::new();
    for t_key in selected {
        if let Some((t, scope, lane, interval_ms)) = map.remove(&t_key) {
            by_repo
                .entry((scope, t.repo_path.to_ascii_lowercase()))
                .or_default()
                .push((t_key, t, lane, interval_ms));
        }
    }

    for ((scope_key, _), all_items) in by_repo {
        let mut branches: Vec<String> = Vec::new();
        let mut seen_branches: HashSet<String> = HashSet::new();
        let mut batch: Vec<GithubGroupItem> = Vec::new();
        let mut deferred = 0usize;
        for item in all_items {
            let b = item.1.branch.clone();
            if seen_branches.contains(&b) {
                batch.push(item);
            } else if seen_branches.len() < MAX_BRANCHES_PER_GITHUB_BATCH {
                seen_branches.insert(b.clone());
                branches.push(b);
                batch.push(item);
            } else {
                deferred += 1;
            }
        }
        if deferred > 0 {
            record_next(now_ms.saturating_add(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS_SHARED));
        }
        if let Some(retry_at) = consume_scope_token(runtime, &scope_key, now_ms).await? {
            summary.throttled += batch.len();
            record_next(retry_at);
            continue;
        }
        let repo_name = batch[0].1.repo_path.clone();
        let lane = batch[0].2.clone();
        let client = Arc::clone(&runtime.deps.github_poller);
        let repo_c = repo_name.clone();
        let branches_c = branches.clone();
        let tok_c = token.clone();
        let res = tokio::task::spawn_blocking(move || {
            client.discover_pull_requests_by_branches(&repo_c, &branches_c, tok_c.as_deref())
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

        let by_branch = match res {
            Ok(m) => m,
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    repository = %repo_name,
                    branch_count = branches.len(),
                    error_kind = %err.kind,
                    "github batched branch discovery failed"
                );
                let deps_err = Arc::clone(&runtime.deps);
                let lane_c = lane.clone();
                let sc_c = scope_key.clone();
                let retry_at = tokio::task::spawn_blocking(move || {
                    record_poll_failure_cooldown(&deps_err, &lane_c, &sc_c, &err, now_ms, true)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                summary.failed += batch.len();
                record_next(retry_at);
                continue;
            }
        };

        let deps_clear = Arc::clone(&runtime.deps);
        let lane_clear = lane.clone();
        tokio::task::spawn_blocking(move || {
            deps_clear.pr_poller_store.clear_repo_cooldown(&lane_clear)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

        let want_assoc = pr_association.is_some();
        for (t_key, target, _lane, interval_ms) in batch {
            let snaps = by_branch.get(&target.branch).cloned().unwrap_or_default();
            let discovered: Vec<DiscoveredPr> =
                snaps.iter().map(github_snap_to_discovered).collect();
            let local_remote = target
                .local_project_id
                .as_deref()
                .and_then(|pid| local_remotes.get(pid).cloned());
            let rt_c = runtime.clone();
            let deps_w = Arc::clone(&runtime.deps);
            let t_c = target.clone();
            let tk_c = t_key.clone();
            let (outcome, assoc_snap) = tokio::task::spawn_blocking(
                move || -> PortResult<(ApplyDiscoveryOutcome, Option<GithubPullRequestSnapshot>)> {
                    let outcome = apply_discovery_results(
                        &rt_c,
                        &t_c,
                        &discovered,
                        local_remote.as_ref(),
                        &[],
                    );
                    let mut assoc_snap = None;
                    match outcome {
                        ApplyDiscoveryOutcome::Applied { .. } | ApplyDiscoveryOutcome::NoChange => {
                            let fresh_raw = rt_c
                                .loro_runner
                                .as_ref()
                                .and_then(|r| {
                                    r.data_plane
                                        .read_session_meta_fields_map(
                                            &t_c.workspace_id,
                                            &t_c.session_id.0,
                                        )
                                        .ok()
                                        .flatten()
                                })
                                .unwrap_or_default();
                            for snap in &snaps {
                                if snap.branch.as_deref() != Some(t_c.branch.as_str()) {
                                    continue;
                                }
                                if !is_pr_unlinked_in_raw_meta(
                                    &fresh_raw,
                                    &canonical_github_pr_key(&snap.repository, snap.pr_number),
                                ) {
                                    write_github_discovery_checkpoint(&rt_c, &t_c, snap, now_ms);
                                }
                            }
                            if want_assoc {
                                assoc_snap = snaps
                                    .iter()
                                    .filter(|s| {
                                        s.branch.as_deref() == Some(t_c.branch.as_str())
                                            && !is_pr_unlinked_in_raw_meta(
                                                &fresh_raw,
                                                &canonical_github_pr_key(
                                                    &s.repository,
                                                    s.pr_number,
                                                ),
                                            )
                                    })
                                    .max_by_key(|s| {
                                        (
                                            !matches!(effective_pr_status(s), "merged" | "closed"),
                                            s.updated_at_ms,
                                            s.pr_number,
                                        )
                                    })
                                    .cloned();
                            }
                            if assoc_snap.is_none() {
                                deps_w
                                    .pr_poller_store
                                    .write_target_last_success(&tk_c, now_ms)?;
                                deps_w.pr_poller_store.write_discovery_fingerprint(
                                    &tk_c,
                                    &discovery_fingerprint(&t_c),
                                )?;
                            }
                        }
                        ApplyDiscoveryOutcome::DroppedStale
                        | ApplyDiscoveryOutcome::WriteFailed => {}
                    }
                    Ok((outcome, assoc_snap))
                },
            )
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            if let (Some(gate), Some(snap)) = (pr_association, assoc_snap) {
                let key = canonical_github_pr_key(&snap.repository, snap.pr_number);
                let assoc_outcome = gate
                    .associate_github_pr(
                        runtime,
                        lody_ports::PullRequestAssociation {
                            workspace_id: target.workspace_id.clone(),
                            session_id: target.session_id.clone(),
                            repo_full_name: snap.repository.clone(),
                            pr_number: snap.pr_number,
                            pr_url: canonical_github_pr_url(&snap.repository, snap.pr_number),
                            branch: target.branch.clone(),
                            status: effective_pr_status(&snap).to_owned(),
                        },
                        &key,
                        now_ms,
                    )
                    .await;
                if assoc_outcome
                    == crate::pr_poller_runner::pr_association::AssociationOutcome::Unconfirmed
                {
                    gate.record_unconfirmed_attempt(&t_key, now_ms);
                } else {
                    gate.clear_unconfirmed_attempt(&t_key);
                    let deps_ok = Arc::clone(&runtime.deps);
                    let tk_ok = t_key.clone();
                    let fp_ok = discovery_fingerprint(&target);
                    tokio::task::spawn_blocking(move || -> PortResult<()> {
                        deps_ok
                            .pr_poller_store
                            .write_target_last_success(&tk_ok, now_ms)?;
                        deps_ok
                            .pr_poller_store
                            .write_discovery_fingerprint(&tk_ok, &fp_ok)
                    })
                    .await
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                }
            }
            summary.polled += 1;
            record_next(
                now_ms.saturating_add(interval_ms.max(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS_SHARED)),
            );
            if matches!(outcome, ApplyDiscoveryOutcome::Applied { changed: true }) {
                runtime.wake_workspace_supervisor(&target.workspace_id);
            }
        }
    }
    Ok(summary)
}

/// Discovers GitLab MRs opened on sessions' runtime `branchName` (never `baseBranch`).
/// Runs inside `GitLabBgPoller` so slow or unreachable hosts never stall the supervisor.
pub async fn discover_gitlab_branches(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    now_ms: i64,
) -> PortResult<PrPollPassSummary> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost {
        return Ok(PrPollPassSummary::default());
    }
    let Some(data_dir) = runtime.project_catalog_data_dir.clone() else {
        return Ok(PrPollPassSummary::default());
    };
    let instances = known_gitlab_instances(runtime);
    if instances.is_empty() {
        return Ok(PrPollPassSummary::default());
    }
    let targets = collect_discovery_targets(runtime, workspace_id, "gitlab", now_ms).await;
    if targets.is_empty() {
        return Ok(PrPollPassSummary::default());
    }

    let mut by_host: BTreeMap<String, Vec<(GitLabInstanceConfig, DiscoveryTarget)>> =
        BTreeMap::new();
    for t in targets {
        let Some(inst) = resolve_gitlab_instance(&t.base_url, &instances) else {
            continue;
        };
        by_host.entry(inst.id.clone()).or_default().push((inst, t));
    }
    if by_host.is_empty() {
        return Ok(PrPollPassSummary::default());
    }

    let store = Arc::new(GitHostStore::new(data_dir, Arc::clone(&runtime.deps.clock)));
    let local_remotes = Arc::new(local_project_remote_map(runtime, workspace_id));
    let host_summaries: Vec<PrPollPassSummary> = stream::iter(by_host)
        .map(|(_, host_targets)| {
            let rt = runtime.clone();
            let store = Arc::clone(&store);
            let local_remotes = Arc::clone(&local_remotes);
            async move {
                let instance = host_targets[0].0.clone();
                let list: Vec<DiscoveryTarget> = host_targets.into_iter().map(|(_, t)| t).collect();
                match discover_gitlab_host(&rt, &store, &instance, list, &local_remotes, now_ms)
                    .await
                {
                    Ok(s) => s,
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            instance_id = %instance.id,
                            error = %err.message,
                            "gitlab host branch discovery failed"
                        );
                        PrPollPassSummary::default()
                    }
                }
            }
        })
        .buffer_unordered(MAX_HOST_CONCURRENCY)
        .collect()
        .await;

    let mut combined = PrPollPassSummary::default();
    for part in host_summaries {
        combined.polled += part.polled;
        combined.throttled += part.throttled;
        combined.failed += part.failed;
        if let Some(due) = part.next_due_at_ms {
            combined.next_due_at_ms = Some(combined.next_due_at_ms.map_or(due, |cur| cur.min(due)));
        }
    }
    Ok(combined)
}

async fn discover_gitlab_host(
    runtime: &DaemonRuntime,
    store: &GitHostStore,
    instance: &GitLabInstanceConfig,
    targets: Vec<DiscoveryTarget>,
    local_remotes: &HashMap<String, (String, String, String)>,
    now_ms: i64,
) -> PortResult<PrPollPassSummary> {
    let mut summary = PrPollPassSummary::default();
    let mut record_next = |candidate: i64| {
        summary.next_due_at_ms = Some(
            summary
                .next_due_at_ms
                .map_or(candidate, |c| c.min(candidate)),
        );
    };
    let deps = Arc::clone(&runtime.deps);
    let inst_id = instance.id.clone();
    let (early_stop, mut map, candidates, pre_next) =
        tokio::task::spawn_blocking(move || -> PortResult<_> {
            let mut map = HashMap::new();
            let mut candidates = Vec::new();
            let mut pre_next: Option<i64> = None;
            for t in targets {
                let t_key = discovery_target_key(&t);
                let scope = gitlab_scope_key(&inst_id, &t.workspace_id, &t.owner_user_id.0);
                let lane = format!("discover:{}", gitlab_lane_key(&scope, &t.repo_path));
                let fp = discovery_fingerprint(&t);
                let stored_fp = match deps.pr_poller_store.read_discovery_fingerprint(&t_key) {
                    Ok(v) => v,
                    Err(err) if err.kind == PortErrorKind::Unavailable => {
                        return Ok((true, map, candidates, pre_next));
                    }
                    Err(err) => return Err(err),
                };
                let last_success = if stored_fp.as_deref() == Some(fp.as_str()) {
                    match deps.pr_poller_store.read_target_last_success(&t_key) {
                        Ok(v) => v,
                        Err(err) if err.kind == PortErrorKind::Unavailable => {
                            return Ok((true, map, candidates, pre_next));
                        }
                        Err(err) => return Err(err),
                    }
                } else {
                    None
                };
                let Some(interval_ms) =
                    discovery_refresh_interval(&t, last_success.is_some(), now_ms)
                else {
                    continue;
                };
                let cd = match deps.pr_poller_store.read_repo_cooldown(&lane) {
                    Ok(v) => v,
                    Err(err) if err.kind == PortErrorKind::Unavailable => {
                        return Ok((true, map, candidates, pre_next));
                    }
                    Err(err) => return Err(err),
                };
                let candidate = PollTargetCandidate {
                    target_key: t_key.clone(),
                    repo_lane: lane.clone(),
                    last_success_at_ms: last_success,
                    last_attempt_at_ms: None,
                    interval_ms: interval_ms.max(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS_SHARED),
                    attempt_floor_ms: DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS_SHARED,
                    repo_cooldown_until_ms: cd.as_ref().map(|c| c.next_retry_at_ms),
                };
                let due = target_due_at_ms(&candidate);
                if due > now_ms {
                    pre_next = Some(pre_next.map_or(due, |cur| cur.min(due)));
                }
                candidates.push(candidate);
                map.insert(t_key, (t, scope, lane, interval_ms));
            }
            Ok((false, map, candidates, pre_next))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
    if let Some(due) = pre_next {
        record_next(due);
    }
    if early_stop {
        return Ok(summary);
    }
    let selected = select_due_targets_fairly(&candidates, now_ms, MAX_GITLAB_DISCOVERY_PER_PASS);
    if selected.is_empty() {
        return Ok(summary);
    }

    // Never call GitLab APIs without a resolved credential.
    let Some(mut token) = store.resolve_raw_token(instance).await else {
        lody_telemetry::tracing::debug!(
            instance_id = %instance.id,
            "no gitlab credential; skipping mr branch discovery"
        );
        record_next(now_ms.saturating_add(CREDENTIAL_RETRY_MS));
        return Ok(summary);
    };

    type RepoGroup = Vec<(String, DiscoveryTarget, String, i64)>;
    let mut groups: BTreeMap<(String, String), RepoGroup> = BTreeMap::new();
    for t_key in selected {
        if let Some((t, scope, lane, interval_ms)) = map.remove(&t_key) {
            groups
                .entry((scope, t.repo_path.clone()))
                .or_default()
                .push((t_key, t, lane, interval_ms));
        }
    }

    let inst_list = vec![GitLabInstanceConfig {
        id: instance.id.clone(),
        kind: GitHostKind::Gitlab,
        display_name: None,
        base_url: normalize_git_host_base_url(&instance.base_url)
            .unwrap_or_else(|| instance.base_url.clone()),
        ssh_hosts: None,
        auth_mode: GitHostAuthMode::Auto,
        env_var: None,
        tls: None,
    }];
    let mut group_iter = groups.into_iter();
    while let Some(((scope_key, repo_path), items)) = group_iter.next() {
        if let Some(retry_at) = consume_scope_token(runtime, &scope_key, now_ms).await? {
            summary.throttled += items.len();
            record_next(retry_at);
            continue;
        }
        let mut branches: Vec<String> = items.iter().map(|(_, t, _, _)| t.branch.clone()).collect();
        branches.sort();
        branches.dedup();
        let mut outcome = runtime
            .gitlab_mr_poller
            .execute_discovery_batch(instance, &repo_path, &token, &branches, now_ms)
            .await;
        if matches!(outcome, GitLabDiscoveryOutcome::TokenInvalid(_)) {
            store.invalidate_credential(&instance.id);
            if let Some(retried) = store.resolve_raw_token(instance).await
                && retried != token
            {
                token = retried;
                outcome = runtime
                    .gitlab_mr_poller
                    .execute_discovery_batch(instance, &repo_path, &token, &branches, now_ms)
                    .await;
            }
        }

        let by_branch = match outcome {
            GitLabDiscoveryOutcome::Success(m) => m,
            ref err_outcome => {
                let is_network = matches!(err_outcome, GitLabDiscoveryOutcome::NetworkError(_));
                let err = discovery_outcome_to_poll_error(err_outcome);
                lody_telemetry::tracing::warn!(
                    instance_id = %instance.id,
                    repo_path = %repo_path,
                    error_kind = %err.kind,
                    "gitlab mr branch discovery batch failed"
                );
                let deps_err = Arc::clone(&runtime.deps);
                let lane = items[0].2.clone();
                let sc = scope_key.clone();
                let retry_at = tokio::task::spawn_blocking(move || {
                    record_poll_failure_cooldown(&deps_err, &lane, &sc, &err, now_ms, true)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                summary.failed += items.len();
                record_next(retry_at);
                if is_network {
                    for (_, remaining) in group_iter {
                        summary.failed += remaining.len();
                    }
                    break;
                }
                continue;
            }
        };

        let lane_clear = items[0].2.clone();
        let deps_clear = Arc::clone(&runtime.deps);
        tokio::task::spawn_blocking(move || {
            deps_clear.pr_poller_store.clear_repo_cooldown(&lane_clear)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

        for (t_key, target, _lane, interval_ms) in items {
            let obs_list = by_branch.get(&target.branch).cloned().unwrap_or_default();
            let discovered: Vec<DiscoveredPr> = obs_list
                .iter()
                .map(|o| gitlab_obs_to_discovered(&target.base_url, &target.repo_path, o))
                .collect();
            let local_remote = target
                .local_project_id
                .as_deref()
                .and_then(|pid| local_remotes.get(pid).cloned());
            let rt_c = runtime.clone();
            let deps_w = Arc::clone(&runtime.deps);
            let t_c = target.clone();
            let inst_c = inst_list.clone();
            let tk_c = t_key.clone();
            let outcome =
                tokio::task::spawn_blocking(move || -> PortResult<ApplyDiscoveryOutcome> {
                    let outcome = apply_discovery_results(
                        &rt_c,
                        &t_c,
                        &discovered,
                        local_remote.as_ref(),
                        &inst_c,
                    );
                    match outcome {
                        ApplyDiscoveryOutcome::Applied { .. } | ApplyDiscoveryOutcome::NoChange => {
                            let fresh_raw = rt_c
                                .loro_runner
                                .as_ref()
                                .and_then(|r| {
                                    r.data_plane
                                        .read_session_meta_fields_map(
                                            &t_c.workspace_id,
                                            &t_c.session_id.0,
                                        )
                                        .ok()
                                        .flatten()
                                })
                                .unwrap_or_default();
                            for obs in &obs_list {
                                if obs.head_ref_name != t_c.branch {
                                    continue;
                                }
                                let key = format!(
                                    "{}/{}/-/merge_requests/{}",
                                    t_c.base_url, t_c.repo_path, obs.iid
                                )
                                .to_ascii_lowercase();
                                if !is_pr_unlinked_in_raw_meta(&fresh_raw, &key) {
                                    write_gitlab_discovery_checkpoint(&rt_c, &t_c, obs, now_ms);
                                }
                            }
                            deps_w
                                .pr_poller_store
                                .write_target_last_success(&tk_c, now_ms)?;
                            deps_w
                                .pr_poller_store
                                .write_discovery_fingerprint(&tk_c, &discovery_fingerprint(&t_c))?;
                        }
                        ApplyDiscoveryOutcome::DroppedStale
                        | ApplyDiscoveryOutcome::WriteFailed => {}
                    }
                    Ok(outcome)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            summary.polled += 1;
            record_next(
                now_ms.saturating_add(interval_ms.max(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS_SHARED)),
            );
            if matches!(outcome, ApplyDiscoveryOutcome::Applied { changed: true }) {
                runtime.wake_workspace_supervisor(&target.workspace_id);
            }
        }
    }
    Ok(summary)
}

fn discovery_outcome_to_poll_error(outcome: &GitLabDiscoveryOutcome) -> GithubPollError {
    match outcome {
        GitLabDiscoveryOutcome::RateLimited {
            retry_after_ms,
            message,
        } => GithubPollError {
            kind: "rate_limited".to_owned(),
            message: message.clone(),
            retry_after_ms: *retry_after_ms,
        },
        GitLabDiscoveryOutcome::RepoNotFoundOrForbidden(msg) => GithubPollError {
            kind: "not_found".to_owned(),
            message: msg.clone(),
            retry_after_ms: None,
        },
        GitLabDiscoveryOutcome::TokenInvalid(msg) => GithubPollError {
            kind: "auth".to_owned(),
            message: msg.clone(),
            retry_after_ms: None,
        },
        GitLabDiscoveryOutcome::NetworkError(msg) => GithubPollError {
            kind: "network".to_owned(),
            message: msg.clone(),
            retry_after_ms: None,
        },
        GitLabDiscoveryOutcome::Success(_) => GithubPollError {
            kind: "network".to_owned(),
            message: "unexpected success".to_owned(),
            retry_after_ms: None,
        },
    }
}

#[cfg(test)]
#[path = "pr_branch_discovery_tests.rs"]
mod tests;
