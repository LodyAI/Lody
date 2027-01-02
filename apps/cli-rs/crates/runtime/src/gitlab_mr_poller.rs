#![forbid(unsafe_code)]

//! GitLab Merge Request status polling (GraphQL batches with REST v4 fallback).
//!
//! Runs independently of GitHub polling and per GitLab host so a slow or
//! unreachable host never delays GitHub or another GitLab instance.

use crate::DaemonRuntime;
use crate::app_service::git_hosts::store::GitHostStore;
use crate::app_service::git_hosts::types::{
    DEFAULT_GITLAB_BASE_URL, GitHostAuthMode, GitHostKind, GitHostTlsConfig, GitLabInstanceConfig,
    derive_git_host_instance_id, normalize_git_host_base_url,
};
use crate::pr_poller_runner::{
    PrPollPassSummary, PullRequestLiveSignals, inherit_parent_pull_requests,
    reconcile_session_pr_meta_with_key, record_poll_failure_cooldown, target_storage_key,
};
use chrono::DateTime;
use futures_util::stream::{self, StreamExt};
use lody_app::{PortError, PortErrorKind, PortResult, SessionId, StorageLeaseMode, WorkspaceId};
use lody_kernel::{
    PollTargetCandidate, PrCheckStatus, PrMergeability, TokenBucketConfig, TokenBucketState,
    TokenConsumeOutcome, pull_request_checkpoint_id, select_due_targets_fairly, target_due_at_ms,
    try_consume_scope_token,
};
use lody_ports::{
    AutomationReceiptState, AutomationWorkspaceScope, GithubMergeQueueFailure, GithubPollError,
    MachinePrPollSessionMeta, PrPollerScopeBucket, SessionRunStatus,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use reqwest::{Certificate, Client, redirect};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use url::Url;

const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS: i64 = 10_000;
pub(crate) const CREDENTIAL_RETRY_MS: i64 = 60_000;
const MAX_SAME_ORIGIN_REDIRECTS: usize = 5;
const MAX_STATUS_IIDS_PER_BATCH: usize = 30;
pub(crate) const MAX_HOST_CONCURRENCY: usize = 8;
const MAX_PROJECT_ID_CACHE_ENTRIES: usize = 500;
const PROJECT_ID_CACHE_TTL_MS: i64 = 10 * 60_000;
const MAX_RECHECK_STATE_ENTRIES: usize = 500;
const MAX_RECHECK_NUDGES_PER_BATCH: usize = 2;
const RECHECK_COOLDOWN_MS: i64 = 2 * 60_000;
const MAX_RECHECK_ATTEMPTS_PER_SHA: u32 = 3;
const MAX_GRAPHQL_COMPLEXITY_SPLIT_DEPTH: u8 = 3;

const OPTIONAL_GRAPHQL_MR_FIELDS: &[&str] = &[
    "detailedMergeStatus",
    "autoMergeEnabled",
    "autoMergeStrategy",
    "mergeOngoing",
    "mergeError",
    "sourceProject",
    "mergeRequestEventType",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedGitLabMr {
    pub base_url: String,
    pub repo_path: String,
    pub iid: u64,
    pub canonical_url: String,
    pub key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitLabMrTargetSpec {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub checkpoint_session_ids: Vec<SessionId>,
    pub mr_url: String,
    pub scope_key: String,
    pub instance_id: String,
    pub base_url: String,
    pub repo_path: String,
    pub iid: u64,
    pub interval_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitLabMrObservation {
    pub iid: u64,
    pub url: String,
    pub status: String,
    pub state: String,
    pub draft: bool,
    pub merged: bool,
    pub head_ref_name: String,
    pub head_sha: String,
    pub head_repository: Option<String>,
    pub updated_at_ms: i64,
    pub ci_state: Option<String>,
    pub head_ci_state: Option<String>,
    pub merge_state: Option<String>,
    pub queued_for_merge: bool,
    pub merge_queue_failure: Option<GithubMergeQueueFailure>,
}

#[derive(Debug, Clone)]
pub enum GitLabBatchOutcome {
    Success(HashMap<u64, Option<GitLabMrObservation>>),
    RateLimited {
        retry_after_ms: Option<i64>,
        message: String,
    },
    RepoNotFoundOrForbidden(String),
    TokenInvalid(String),
    NetworkError(String),
}

#[derive(Debug, Clone)]
pub enum GitLabDiscoveryOutcome {
    Success(HashMap<String, Vec<GitLabMrObservation>>),
    RateLimited {
        retry_after_ms: Option<i64>,
        message: String,
    },
    RepoNotFoundOrForbidden(String),
    TokenInvalid(String),
    NetworkError(String),
}

enum GraphQlOutcome {
    Done(GitLabBatchOutcome),
    FallbackToRest,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AllowedOrigin {
    scheme: String,
    host: String,
    port: Option<u16>,
}

impl AllowedOrigin {
    fn from_base_url(base_url: &str) -> Result<Self, String> {
        let parsed = Url::parse(base_url).map_err(|err| format!("Invalid GitLab URL: {err}"))?;
        let host = parsed
            .host_str()
            .ok_or_else(|| "GitLab URL missing host".to_owned())?
            .to_ascii_lowercase();
        Ok(Self {
            scheme: parsed.scheme().to_ascii_lowercase(),
            host,
            port: parsed.port_or_known_default(),
        })
    }

    fn matches(&self, url: &Url) -> bool {
        let Some(host) = url.host_str() else {
            return false;
        };
        url.scheme().eq_ignore_ascii_case(&self.scheme)
            && host.eq_ignore_ascii_case(&self.host)
            && url.port_or_known_default() == self.port
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ClientCacheKey {
    origin: AllowedOrigin,
    ca_file: Option<String>,
    ca_mtime: Option<SystemTime>,
    insecure_skip_verify: bool,
}

#[derive(Debug, Clone)]
struct RecheckState {
    head_sha: String,
    last_nudged_at_ms: i64,
    attempts: u32,
}

#[derive(Default)]
struct PollerState {
    clients: HashMap<String, (ClientCacheKey, Client)>,
    rest_fallback_instances: HashSet<String>,
    omitted_graphql_fields: HashMap<String, HashSet<String>>,
    project_id_cache: HashMap<String, (u64, i64)>,
    recheck_state: HashMap<String, RecheckState>,
}

pub struct GitLabMrPollerClient {
    timeout: Duration,
    state: Mutex<PollerState>,
}

impl Default for GitLabMrPollerClient {
    fn default() -> Self {
        Self::new(DEFAULT_TIMEOUT)
    }
}

impl GitLabMrPollerClient {
    pub fn new(timeout: Duration) -> Self {
        Self {
            timeout,
            state: Mutex::new(PollerState::default()),
        }
    }

    fn client_for_instance(&self, instance: &GitLabInstanceConfig) -> Result<Client, String> {
        let origin = AllowedOrigin::from_base_url(&instance.base_url)?;
        let ca_file = instance
            .tls
            .as_ref()
            .and_then(|t| t.ca_file.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned);
        let insecure_skip_verify =
            instance.tls.as_ref().and_then(|t| t.insecure_skip_verify) == Some(true);
        let ca_mtime = match ca_file.as_deref() {
            Some(path) => {
                let meta = fs::metadata(path).map_err(|err| {
                    format!("Custom GitLab CA file is not readable ({path}): {err}")
                })?;
                meta.modified().ok()
            }
            None => None,
        };
        let desired_key = ClientCacheKey {
            origin: origin.clone(),
            ca_file: ca_file.clone(),
            ca_mtime,
            insecure_skip_verify,
        };

        {
            let guard = self.state.lock();
            if let Some((cached_key, client)) = guard.clients.get(&instance.id)
                && *cached_key == desired_key
            {
                return Ok(client.clone());
            }
        }

        let client = build_client(origin, instance.tls.as_ref(), self.timeout)?;
        self.state
            .lock()
            .clients
            .insert(instance.id.clone(), (desired_key, client.clone()));
        Ok(client)
    }

    fn resolve_project_api_base(
        &self,
        instance: &GitLabInstanceConfig,
        repo_path: &str,
        now_ms: i64,
    ) -> String {
        let key = format!("{}|{}", instance.id, repo_path.to_ascii_lowercase());
        {
            let mut guard = self.state.lock();
            if let Some(&(id, cached_at_ms)) = guard.project_id_cache.get(&key) {
                if now_ms.saturating_sub(cached_at_ms) < PROJECT_ID_CACHE_TTL_MS {
                    return format!(
                        "{}/api/v4/projects/{id}",
                        instance.base_url.trim_end_matches('/')
                    );
                }
                guard.project_id_cache.remove(&key);
            }
        }
        format!(
            "{}/api/v4/projects/{}",
            instance.base_url.trim_end_matches('/'),
            encode_uri_component(repo_path)
        )
    }

    fn remember_project_id(&self, instance_id: &str, repo_path: &str, raw_id: &Value, now_ms: i64) {
        let Some(project_id) = parse_gitlab_project_gid(raw_id) else {
            return;
        };
        let key = format!("{instance_id}|{}", repo_path.to_ascii_lowercase());
        let mut guard = self.state.lock();
        if !guard.project_id_cache.contains_key(&key)
            && guard.project_id_cache.len() >= MAX_PROJECT_ID_CACHE_ENTRIES
            && let Some(oldest) = guard.project_id_cache.keys().next().cloned()
        {
            guard.project_id_cache.remove(&oldest);
        }
        guard.project_id_cache.insert(key, (project_id, now_ms));
    }

    pub async fn execute_batch(
        &self,
        instance: &GitLabInstanceConfig,
        repo_path: &str,
        token: &str,
        status_iids: &[u64],
        now_ms: i64,
    ) -> GitLabBatchOutcome {
        if status_iids.is_empty() {
            return GitLabBatchOutcome::Success(HashMap::new());
        }
        let use_rest = self
            .state
            .lock()
            .rest_fallback_instances
            .contains(&instance.id);
        if !use_rest {
            match self
                .execute_batch_graphql(instance, repo_path, token, status_iids, now_ms, false, 0)
                .await
            {
                GraphQlOutcome::Done(outcome) => return outcome,
                GraphQlOutcome::FallbackToRest => {
                    self.state
                        .lock()
                        .rest_fallback_instances
                        .insert(instance.id.clone());
                }
            }
        }
        self.execute_batch_rest(instance, repo_path, token, status_iids, now_ms)
            .await
    }

    pub async fn execute_discovery_batch(
        &self,
        instance: &GitLabInstanceConfig,
        repo_path: &str,
        token: &str,
        branches: &[String],
        now_ms: i64,
    ) -> GitLabDiscoveryOutcome {
        if branches.is_empty() {
            return GitLabDiscoveryOutcome::Success(HashMap::new());
        }
        let use_rest = self
            .state
            .lock()
            .rest_fallback_instances
            .contains(&instance.id);
        if !use_rest {
            match self
                .execute_discovery_graphql(instance, repo_path, token, branches, now_ms, false)
                .await
            {
                Ok(outcome) => return outcome,
                Err(()) => {
                    self.state
                        .lock()
                        .rest_fallback_instances
                        .insert(instance.id.clone());
                }
            }
        }
        self.execute_discovery_rest(instance, repo_path, token, branches, now_ms)
            .await
    }

    fn execute_discovery_graphql<'a>(
        &'a self,
        instance: &'a GitLabInstanceConfig,
        repo_path: &'a str,
        token: &'a str,
        branches: &'a [String],
        now_ms: i64,
        retried_omit: bool,
    ) -> std::pin::Pin<
        Box<dyn std::future::Future<Output = Result<GitLabDiscoveryOutcome, ()>> + Send + 'a>,
    > {
        Box::pin(async move {
            let client = match self.client_for_instance(instance) {
                Ok(c) => c,
                Err(msg) => return Ok(GitLabDiscoveryOutcome::NetworkError(msg)),
            };
            let omit = self
                .state
                .lock()
                .omitted_graphql_fields
                .get(&instance.id)
                .cloned()
                .unwrap_or_default();
            let mr_fields = build_mr_graphql_fields(&omit);
            let open_limit = (branches.len() * 3).min(40);
            let terminal_limit = (branches.len() * 2).min(20);
            let query = format!(
                "query LodyGitLabDiscover($fullPath: ID!, $discoveryBranches: [String!]) {{\n\
                   project(fullPath: $fullPath) {{\n\
                     id\n\
                     fullPath\n\
                     dOpen: mergeRequests(sourceBranches: $discoveryBranches, state: opened, first: {open_limit}, sort: UPDATED_DESC) {{ nodes {{ {mr_fields} }} }}\n\
                     dMerged: mergeRequests(sourceBranches: $discoveryBranches, state: merged, first: {terminal_limit}, sort: UPDATED_DESC) {{ nodes {{ {mr_fields} }} }}\n\
                     dClosed: mergeRequests(sourceBranches: $discoveryBranches, state: closed, first: {terminal_limit}, sort: UPDATED_DESC) {{ nodes {{ {mr_fields} }} }}\n\
                   }}\n\
                 }}"
            );
            let headers = match build_headers(token, true) {
                Ok(h) => h,
                Err(msg) => return Ok(GitLabDiscoveryOutcome::NetworkError(msg)),
            };
            let url = format!("{}/api/graphql", instance.base_url.trim_end_matches('/'));
            let resp = match client
                .post(&url)
                .headers(headers)
                .json(&json!({
                    "query": query,
                    "variables": {
                        "fullPath": repo_path,
                        "discoveryBranches": branches,
                    }
                }))
                .timeout(self.timeout)
                .send()
                .await
            {
                Ok(r) => r,
                Err(err) => return Ok(GitLabDiscoveryOutcome::NetworkError(err.to_string())),
            };
            let status = resp.status().as_u16();
            let resp_headers = resp.headers().clone();
            if !(200..300).contains(&status) {
                return match classify_http_error(
                    status,
                    &resp_headers,
                    "GraphQL",
                    repo_path,
                    now_ms,
                ) {
                    GraphQlOutcome::FallbackToRest => Err(()),
                    GraphQlOutcome::Done(o) => Ok(batch_to_discovery_error(o)),
                };
            }
            let body: Value = match resp.json().await {
                Ok(val) => val,
                Err(err) => {
                    return Ok(GitLabDiscoveryOutcome::NetworkError(format!(
                        "Invalid GitLab GraphQL JSON: {err}"
                    )));
                }
            };
            if let Some(errors) = body.get("errors").and_then(Value::as_array)
                && !errors.is_empty()
            {
                let missing_optional = extract_missing_optional_fields(errors);
                if !missing_optional.is_empty() && !retried_omit {
                    {
                        let mut guard = self.state.lock();
                        let entry = guard
                            .omitted_graphql_fields
                            .entry(instance.id.clone())
                            .or_default();
                        for field in missing_optional {
                            entry.insert(field);
                        }
                    }
                    return self
                        .execute_discovery_graphql(
                            instance, repo_path, token, branches, now_ms, true,
                        )
                        .await;
                }
                if is_graphql_complexity_error(errors) || is_graphql_schema_incompatibility(errors)
                {
                    return Err(());
                }
                let first_msg = errors
                    .first()
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("GitLab GraphQL error");
                let lower = first_msg.to_ascii_lowercase();
                if lower.contains("unauthorized")
                    || lower.contains("invalid token")
                    || lower.contains("not logged in")
                {
                    return Ok(GitLabDiscoveryOutcome::TokenInvalid(first_msg.to_owned()));
                }
                if body.pointer("/data/project").is_none_or(Value::is_null) {
                    return Ok(GitLabDiscoveryOutcome::NetworkError(first_msg.to_owned()));
                }
            }
            let Some(project) = body.pointer("/data/project").filter(|v| !v.is_null()) else {
                return Ok(GitLabDiscoveryOutcome::RepoNotFoundOrForbidden(format!(
                    "GitLab project not found or inaccessible: {repo_path}"
                )));
            };
            if let Some(pid) = project.get("id") {
                self.remember_project_id(&instance.id, repo_path, pid, now_ms);
            }
            let (Some(open_nodes), Some(merged_nodes), Some(closed_nodes)) = (
                project.pointer("/dOpen/nodes").and_then(Value::as_array),
                project.pointer("/dMerged/nodes").and_then(Value::as_array),
                project.pointer("/dClosed/nodes").and_then(Value::as_array),
            ) else {
                return Ok(GitLabDiscoveryOutcome::NetworkError(
                    "GitLab GraphQL discovery nodes missing".to_owned(),
                ));
            };
            let expected_repo = repo_path.trim().trim_matches('/').to_ascii_lowercase();
            let same_repo = |obs: &GitLabMrObservation| -> bool {
                obs.head_repository
                    .as_deref()
                    .is_none_or(|hr| hr.eq_ignore_ascii_case(&expected_repo))
            };
            let mut open_by_branch: HashMap<String, Vec<GitLabMrObservation>> = HashMap::new();
            for node in open_nodes {
                if let Some(obs) = parse_graphql_mr_node(node)
                    && same_repo(&obs)
                {
                    open_by_branch
                        .entry(obs.head_ref_name.clone())
                        .or_default()
                        .push(obs);
                }
            }
            let mut term_by_branch: HashMap<String, Vec<GitLabMrObservation>> = HashMap::new();
            for node in merged_nodes.iter().chain(closed_nodes.iter()) {
                if let Some(obs) = parse_graphql_mr_node(node)
                    && same_repo(&obs)
                {
                    term_by_branch
                        .entry(obs.head_ref_name.clone())
                        .or_default()
                        .push(obs);
                }
            }
            let mut by_branch = HashMap::new();
            for branch in branches {
                let mut prs = Vec::new();
                if let Some(mut open_list) = open_by_branch.remove(branch) {
                    open_list.sort_by_key(|o| std::cmp::Reverse((o.updated_at_ms, o.iid)));
                    if let Some(first) = open_list.into_iter().next() {
                        prs.push(first);
                    }
                }
                if let Some(mut term_list) = term_by_branch.remove(branch) {
                    term_list.sort_by_key(|o| std::cmp::Reverse((o.updated_at_ms, o.iid)));
                    if let Some(first) = term_list.into_iter().next()
                        && prs.iter().all(|o| o.url != first.url)
                    {
                        prs.push(first);
                    }
                }
                by_branch.insert(branch.clone(), prs);
            }
            Ok(GitLabDiscoveryOutcome::Success(by_branch))
        })
    }

    async fn execute_discovery_rest(
        &self,
        instance: &GitLabInstanceConfig,
        repo_path: &str,
        token: &str,
        branches: &[String],
        now_ms: i64,
    ) -> GitLabDiscoveryOutcome {
        let client = match self.client_for_instance(instance) {
            Ok(c) => c,
            Err(msg) => return GitLabDiscoveryOutcome::NetworkError(msg),
        };
        let headers = match build_headers(token, false) {
            Ok(h) => h,
            Err(msg) => return GitLabDiscoveryOutcome::NetworkError(msg),
        };
        let base_api = format!(
            "{}/merge_requests",
            self.resolve_project_api_base(instance, repo_path, now_ms)
        );
        let mut by_branch = HashMap::new();
        for branch in branches {
            let encoded = encode_uri_component(branch);
            let mut prs = Vec::new();
            let mut seen = HashSet::new();
            for (state, per_page) in [("opened", 1), ("all", 2)] {
                let url = format!(
                    "{base_api}?scope=all&state={state}&source_branch={encoded}&order_by=updated_at&sort=desc&per_page={per_page}"
                );
                let resp = match client
                    .get(&url)
                    .headers(headers.clone())
                    .timeout(self.timeout)
                    .send()
                    .await
                {
                    Ok(r) => r,
                    Err(err) => return GitLabDiscoveryOutcome::NetworkError(err.to_string()),
                };
                let status = resp.status().as_u16();
                let resp_headers = resp.headers().clone();
                if !(200..300).contains(&status) {
                    return match classify_http_error(
                        status,
                        &resp_headers,
                        "REST",
                        repo_path,
                        now_ms,
                    ) {
                        GraphQlOutcome::Done(o) => batch_to_discovery_error(o),
                        GraphQlOutcome::FallbackToRest => GitLabDiscoveryOutcome::NetworkError(
                            format!("GitLab REST HTTP {status}"),
                        ),
                    };
                }
                let items: Vec<Value> = match resp.json().await {
                    Ok(Value::Array(arr)) => arr,
                    Ok(_) => {
                        return GitLabDiscoveryOutcome::NetworkError(
                            "GitLab REST MR discovery response was not an array".to_owned(),
                        );
                    }
                    Err(err) => {
                        return GitLabDiscoveryOutcome::NetworkError(format!(
                            "Invalid GitLab REST JSON: {err}"
                        ));
                    }
                };
                for item in &items {
                    if let Some(pid) = item.get("project_id") {
                        self.remember_project_id(&instance.id, repo_path, pid, now_ms);
                    }
                    if let Some(obs) = parse_rest_mr_item(item)
                        && obs.head_ref_name == *branch
                        && seen.insert(obs.url.clone())
                    {
                        prs.push(obs);
                    }
                }
            }
            by_branch.insert(branch.clone(), prs);
        }
        GitLabDiscoveryOutcome::Success(by_branch)
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_batch_graphql<'a>(
        &'a self,
        instance: &'a GitLabInstanceConfig,
        repo_path: &'a str,
        token: &'a str,
        status_iids: &'a [u64],
        now_ms: i64,
        retried_omit: bool,
        split_depth: u8,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = GraphQlOutcome> + Send + 'a>> {
        Box::pin(async move {
            let client = match self.client_for_instance(instance) {
                Ok(c) => c,
                Err(msg) => return GraphQlOutcome::Done(GitLabBatchOutcome::NetworkError(msg)),
            };
            let omit = self
                .state
                .lock()
                .omitted_graphql_fields
                .get(&instance.id)
                .cloned()
                .unwrap_or_default();
            let (query, mut variables) = build_gitlab_batch_graphql_query(status_iids, &omit);
            variables["fullPath"] = json!(repo_path);
            let headers = match build_headers(token, true) {
                Ok(h) => h,
                Err(msg) => return GraphQlOutcome::Done(GitLabBatchOutcome::NetworkError(msg)),
            };
            let url = format!("{}/api/graphql", instance.base_url.trim_end_matches('/'));
            let resp = match client
                .post(&url)
                .headers(headers)
                .json(&json!({ "query": query, "variables": variables }))
                .timeout(self.timeout)
                .send()
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    return GraphQlOutcome::Done(GitLabBatchOutcome::NetworkError(err.to_string()));
                }
            };
            let status = resp.status().as_u16();
            let resp_headers = resp.headers().clone();
            if !(200..300).contains(&status) {
                return classify_http_error(status, &resp_headers, "GraphQL", repo_path, now_ms);
            }
            let body: Value = match resp.json().await {
                Ok(val) => val,
                Err(err) => {
                    return GraphQlOutcome::Done(GitLabBatchOutcome::NetworkError(format!(
                        "Invalid GitLab GraphQL JSON: {err}"
                    )));
                }
            };

            if let Some(errors) = body.get("errors").and_then(Value::as_array)
                && !errors.is_empty()
            {
                let missing_optional = extract_missing_optional_fields(errors);
                if !missing_optional.is_empty() && !retried_omit {
                    {
                        let mut guard = self.state.lock();
                        let entry = guard
                            .omitted_graphql_fields
                            .entry(instance.id.clone())
                            .or_default();
                        for field in missing_optional {
                            entry.insert(field);
                        }
                    }
                    return self
                        .execute_batch_graphql(
                            instance,
                            repo_path,
                            token,
                            status_iids,
                            now_ms,
                            true,
                            split_depth,
                        )
                        .await;
                }
                if is_graphql_complexity_error(errors) {
                    if split_depth < MAX_GRAPHQL_COMPLEXITY_SPLIT_DEPTH && status_iids.len() > 1 {
                        let mid = status_iids.len().div_ceil(2);
                        let left = self
                            .execute_batch_graphql(
                                instance,
                                repo_path,
                                token,
                                &status_iids[..mid],
                                now_ms,
                                retried_omit,
                                split_depth + 1,
                            )
                            .await;
                        let mut merged = match left {
                            GraphQlOutcome::Done(GitLabBatchOutcome::Success(m)) => m,
                            other => return other,
                        };
                        let right = self
                            .execute_batch_graphql(
                                instance,
                                repo_path,
                                token,
                                &status_iids[mid..],
                                now_ms,
                                retried_omit,
                                split_depth + 1,
                            )
                            .await;
                        match right {
                            GraphQlOutcome::Done(GitLabBatchOutcome::Success(m)) => {
                                merged.extend(m);
                                return GraphQlOutcome::Done(GitLabBatchOutcome::Success(merged));
                            }
                            other => return other,
                        }
                    }
                    return GraphQlOutcome::FallbackToRest;
                }
                if is_graphql_schema_incompatibility(errors) {
                    return GraphQlOutcome::FallbackToRest;
                }
                let first_msg = errors
                    .first()
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("GitLab GraphQL error");
                let lower = first_msg.to_ascii_lowercase();
                if lower.contains("unauthorized")
                    || lower.contains("invalid token")
                    || lower.contains("not logged in")
                {
                    return GraphQlOutcome::Done(GitLabBatchOutcome::TokenInvalid(
                        first_msg.to_owned(),
                    ));
                }
                if body.pointer("/data/project").is_none_or(Value::is_null) {
                    return GraphQlOutcome::Done(GitLabBatchOutcome::NetworkError(
                        first_msg.to_owned(),
                    ));
                }
            }

            let Some(project) = body.pointer("/data/project").filter(|v| !v.is_null()) else {
                return GraphQlOutcome::Done(GitLabBatchOutcome::RepoNotFoundOrForbidden(format!(
                    "GitLab project not found or inaccessible: {repo_path}"
                )));
            };
            if let Some(pid) = project.get("id") {
                self.remember_project_id(&instance.id, repo_path, pid, now_ms);
            }
            let Some(nodes) = project
                .pointer("/statusMrs/nodes")
                .and_then(Value::as_array)
            else {
                return GraphQlOutcome::Done(GitLabBatchOutcome::NetworkError(
                    "GitLab GraphQL statusMrs.nodes missing".to_owned(),
                ));
            };

            let mut by_iid: HashMap<u64, GitLabMrObservation> = HashMap::new();
            let mut unchecked = Vec::new();
            for node in nodes {
                if let Some(obs) = parse_graphql_mr_node(node) {
                    if obs.status == "open" && is_unchecked_merge_status(node) {
                        let sha_key = if obs.head_sha.is_empty() {
                            obs.updated_at_ms.to_string()
                        } else {
                            obs.head_sha.clone()
                        };
                        unchecked.push((obs.iid, sha_key));
                    }
                    by_iid.insert(obs.iid, obs);
                }
            }
            self.nudge_unchecked_mrs(instance, repo_path, token, &unchecked, &mut by_iid, now_ms)
                .await;

            let results = status_iids
                .iter()
                .map(|iid| (*iid, by_iid.remove(iid)))
                .collect();
            GraphQlOutcome::Done(GitLabBatchOutcome::Success(results))
        })
    }

    async fn execute_batch_rest(
        &self,
        instance: &GitLabInstanceConfig,
        repo_path: &str,
        token: &str,
        status_iids: &[u64],
        now_ms: i64,
    ) -> GitLabBatchOutcome {
        let client = match self.client_for_instance(instance) {
            Ok(c) => c,
            Err(msg) => return GitLabBatchOutcome::NetworkError(msg),
        };
        let headers = match build_headers(token, false) {
            Ok(h) => h,
            Err(msg) => return GitLabBatchOutcome::NetworkError(msg),
        };
        let base_api = format!(
            "{}/merge_requests",
            self.resolve_project_api_base(instance, repo_path, now_ms)
        );
        let mut query = vec!["scope=all".to_owned(), "per_page=100".to_owned()];
        for iid in status_iids {
            query.push(format!("iids[]={iid}"));
        }
        let url = format!("{base_api}?{}", query.join("&"));
        let resp = match client
            .get(&url)
            .headers(headers.clone())
            .timeout(self.timeout)
            .send()
            .await
        {
            Ok(r) => r,
            Err(err) => return GitLabBatchOutcome::NetworkError(err.to_string()),
        };
        let status = resp.status().as_u16();
        let resp_headers = resp.headers().clone();
        if !(200..300).contains(&status) {
            return match classify_http_error(status, &resp_headers, "REST", repo_path, now_ms) {
                GraphQlOutcome::Done(outcome) => outcome,
                GraphQlOutcome::FallbackToRest => {
                    GitLabBatchOutcome::NetworkError(format!("GitLab REST HTTP {status}"))
                }
            };
        }
        let items: Vec<Value> = match resp.json().await {
            Ok(Value::Array(arr)) => arr,
            Ok(_) => {
                return GitLabBatchOutcome::NetworkError(
                    "GitLab REST MR list was not an array".to_owned(),
                );
            }
            Err(err) => {
                return GitLabBatchOutcome::NetworkError(format!(
                    "Invalid GitLab REST JSON: {err}"
                ));
            }
        };

        let mut by_iid: HashMap<u64, GitLabMrObservation> = HashMap::new();
        let mut need_detail = Vec::new();
        let mut unchecked = Vec::new();
        for item in &items {
            if let Some(pid) = item.get("project_id") {
                self.remember_project_id(&instance.id, repo_path, pid, now_ms);
            }
            if let Some(obs) = parse_rest_mr_item(item) {
                let lacks_pipeline = item
                    .as_object()
                    .is_some_and(|obj| !obj.contains_key("head_pipeline"));
                if matches!(obs.status.as_str(), "open" | "draft") && lacks_pipeline {
                    need_detail.push(obs.iid);
                } else if obs.status == "open" && is_unchecked_merge_status(item) {
                    let sha_key = if obs.head_sha.is_empty() {
                        obs.updated_at_ms.to_string()
                    } else {
                        obs.head_sha.clone()
                    };
                    unchecked.push((obs.iid, sha_key));
                }
                by_iid.insert(obs.iid, obs);
            }
        }

        for iid in need_detail {
            let detail_url = format!("{base_api}/{iid}");
            let Ok(d_resp) = client
                .get(&detail_url)
                .headers(headers.clone())
                .timeout(self.timeout)
                .send()
                .await
            else {
                continue;
            };
            let d_status = d_resp.status().as_u16();
            if d_status == 401 || d_status == 429 {
                let d_headers = d_resp.headers().clone();
                if let GraphQlOutcome::Done(outcome) =
                    classify_http_error(d_status, &d_headers, "REST", repo_path, now_ms)
                {
                    return outcome;
                }
            }
            if !(200..300).contains(&d_status) {
                continue;
            }
            if let Ok(detail) = d_resp.json::<Value>().await
                && let Some(obs) = parse_rest_mr_item(&detail)
            {
                if obs.status == "open" && is_unchecked_merge_status(&detail) {
                    let sha_key = if obs.head_sha.is_empty() {
                        obs.updated_at_ms.to_string()
                    } else {
                        obs.head_sha.clone()
                    };
                    unchecked.push((obs.iid, sha_key));
                }
                by_iid.insert(obs.iid, obs);
            }
        }

        self.nudge_unchecked_mrs(instance, repo_path, token, &unchecked, &mut by_iid, now_ms)
            .await;

        let results = status_iids
            .iter()
            .map(|iid| (*iid, by_iid.remove(iid)))
            .collect();
        GitLabBatchOutcome::Success(results)
    }

    async fn nudge_unchecked_mrs(
        &self,
        instance: &GitLabInstanceConfig,
        repo_path: &str,
        token: &str,
        candidates: &[(u64, String)],
        by_iid: &mut HashMap<u64, GitLabMrObservation>,
        now_ms: i64,
    ) {
        if candidates.is_empty() {
            return;
        }
        let norm_repo = repo_path.to_ascii_lowercase();
        let mut to_nudge = Vec::new();
        {
            let mut guard = self.state.lock();
            for (iid, head_sha) in candidates {
                if to_nudge.len() >= MAX_RECHECK_NUDGES_PER_BATCH {
                    break;
                }
                let key = format!("{}|{norm_repo}#{iid}", instance.id);
                let next_attempts = match guard.recheck_state.get(&key) {
                    Some(prev) if prev.head_sha == *head_sha => {
                        if prev.attempts >= MAX_RECHECK_ATTEMPTS_PER_SHA
                            || now_ms.saturating_sub(prev.last_nudged_at_ms) < RECHECK_COOLDOWN_MS
                        {
                            continue;
                        }
                        prev.attempts + 1
                    }
                    _ => 1,
                };
                if !guard.recheck_state.contains_key(&key)
                    && guard.recheck_state.len() >= MAX_RECHECK_STATE_ENTRIES
                    && let Some(oldest) = guard.recheck_state.keys().next().cloned()
                {
                    guard.recheck_state.remove(&oldest);
                }
                guard.recheck_state.insert(
                    key,
                    RecheckState {
                        head_sha: head_sha.clone(),
                        last_nudged_at_ms: now_ms,
                        attempts: next_attempts,
                    },
                );
                to_nudge.push(*iid);
            }
        }
        if to_nudge.is_empty() {
            return;
        }
        let Ok(client) = self.client_for_instance(instance) else {
            return;
        };
        let Ok(headers) = build_headers(token, false) else {
            return;
        };
        let base_api = format!(
            "{}/merge_requests",
            self.resolve_project_api_base(instance, repo_path, now_ms)
        );
        for iid in to_nudge {
            let url = format!("{base_api}/{iid}?with_merge_status_recheck=true");
            let Ok(resp) = client
                .get(&url)
                .headers(headers.clone())
                .timeout(self.timeout)
                .send()
                .await
            else {
                continue;
            };
            let code = resp.status().as_u16();
            if code == 401 || code == 429 {
                break;
            }
            if !(200..300).contains(&code) {
                continue;
            }
            if let Ok(item) = resp.json::<Value>().await
                && let Some(mut obs) = parse_rest_mr_item(&item)
            {
                if obs.head_repository.is_none()
                    && let Some(prev) = by_iid.get(&obs.iid)
                {
                    obs.head_repository.clone_from(&prev.head_repository);
                }
                by_iid.insert(obs.iid, obs);
            }
        }
    }
}

fn build_client(
    origin: AllowedOrigin,
    tls: Option<&GitHostTlsConfig>,
    timeout: Duration,
) -> Result<Client, String> {
    let policy = redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_SAME_ORIGIN_REDIRECTS || !origin.matches(attempt.url()) {
            return attempt.stop();
        }
        attempt.follow()
    });
    let mut builder = Client::builder().redirect(policy).timeout(timeout);
    if let Some(path) = tls
        .and_then(|t| t.ca_file.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let pem = fs::read(path)
            .map_err(|err| format!("Custom GitLab CA file is not readable ({path}): {err}"))?;
        let certs = Certificate::from_pem_bundle(&pem)
            .map_err(|err| format!("Invalid custom GitLab CA PEM bundle ({path}): {err}"))?;
        for cert in certs {
            builder = builder.add_root_certificate(cert);
        }
    }
    if tls.and_then(|t| t.insecure_skip_verify) == Some(true) {
        builder = builder.danger_accept_invalid_certs(true);
    }
    builder
        .build()
        .map_err(|err| format!("Failed to construct GitLab poll HTTP client: {err}"))
}

fn build_headers(token: &str, is_json_body: bool) -> Result<HeaderMap, String> {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
    if is_json_body {
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    }
    let val = HeaderValue::from_str(&format!("Bearer {token}"))
        .map_err(|_| "GitLab token contains invalid header characters".to_owned())?;
    headers.insert(AUTHORIZATION, val);
    Ok(headers)
}

fn encode_uri_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 2);
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn parse_gitlab_project_gid(raw: &Value) -> Option<u64> {
    if let Some(n) = raw.as_u64() {
        return (n > 0).then_some(n);
    }
    let text = raw.as_str()?.trim();
    let num = text.strip_prefix("gid://gitlab/Project/").unwrap_or(text);
    num.parse::<u64>().ok().filter(|n| *n > 0)
}

fn is_valid_repo_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('/');
    let trimmed = trimmed.strip_suffix(".git").unwrap_or(trimmed);
    if trimmed.is_empty() || trimmed.contains('\\') || trimmed.contains('\0') {
        return None;
    }
    let segs: Vec<&str> = trimmed.split('/').collect();
    if segs.len() < 2
        || segs
            .iter()
            .any(|s| s.is_empty() || *s == "." || *s == ".." || s.contains('%'))
    {
        return None;
    }
    Some(segs.join("/"))
}

/// Parses a GitLab MR URL matching `packages/shared/src/pull-request-url.ts`.
pub fn parse_gitlab_mr_url(
    raw: &str,
    known_instances: &[GitLabInstanceConfig],
) -> Option<ParsedGitLabMr> {
    let parsed = Url::parse(raw.trim()).ok()?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return None;
    }
    let host = parsed.host_str()?.to_ascii_lowercase();
    if host == "github.com" || host == "www.github.com" {
        return None;
    }
    let path = parsed.path();
    let marker = "/-/merge_requests/";
    let idx = path.find(marker)?;
    let prefix = path[..idx].trim_start_matches('/');
    let rest = &path[idx + marker.len()..];
    let iid_str = rest.split('/').next()?;
    if iid_str.is_empty() || !iid_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let iid = iid_str.parse::<u64>().ok().filter(|n| *n > 0)?;

    let origin = match parsed.port() {
        Some(port) => format!("{scheme}://{host}:{port}"),
        None => format!("{scheme}://{host}"),
    };
    let full_url_prefix = format!("{origin}/{prefix}");
    let lower_full = full_url_prefix.to_ascii_lowercase();

    let mut base_url = origin.clone();
    let mut raw_repo_path = prefix;
    let mut bases: Vec<String> = known_instances
        .iter()
        .filter_map(|inst| normalize_git_host_base_url(&inst.base_url))
        .collect();
    bases.sort_by_key(|b| std::cmp::Reverse(b.len()));
    for inst_base in bases {
        let lower_base = inst_base.to_ascii_lowercase();
        if lower_full.starts_with(&format!("{lower_base}/")) {
            base_url = inst_base;
            raw_repo_path = &full_url_prefix[lower_base.len() + 1..];
            break;
        }
    }
    let repo_path = is_valid_repo_path(raw_repo_path)?;
    let canonical_url = format!("{base_url}/{repo_path}/-/merge_requests/{iid}");
    let key = canonical_url.to_ascii_lowercase();
    Some(ParsedGitLabMr {
        base_url,
        repo_path,
        iid,
        canonical_url,
        key,
    })
}

pub(crate) fn resolve_gitlab_instance(
    base_url: &str,
    entries: &[GitLabInstanceConfig],
) -> Option<GitLabInstanceConfig> {
    let normalized = normalize_git_host_base_url(base_url)?;
    if let Some(inst) = entries
        .iter()
        .find(|inst| inst.base_url.eq_ignore_ascii_case(&normalized))
    {
        return Some(inst.clone());
    }
    let id = derive_git_host_instance_id(GitHostKind::Gitlab, &normalized)?;
    Some(GitLabInstanceConfig {
        id,
        kind: GitHostKind::Gitlab,
        display_name: (normalized == DEFAULT_GITLAB_BASE_URL).then(|| "GitLab".to_owned()),
        base_url: normalized,
        ssh_hosts: None,
        auth_mode: GitHostAuthMode::Auto,
        env_var: None,
        tls: None,
    })
}

fn build_mr_graphql_fields(omit: &HashSet<String>) -> String {
    let mut pipeline_fields = vec!["id", "sha", "ref", "status"];
    if !omit.contains("mergeRequestEventType") {
        pipeline_fields.push("mergeRequestEventType");
    }
    pipeline_fields.push("createdAt");
    let mut lines = vec![
        "iid".to_owned(),
        "webUrl".to_owned(),
        "state".to_owned(),
        "draft".to_owned(),
        "sourceBranch".to_owned(),
        "updatedAt".to_owned(),
        "diffHeadSha".to_owned(),
        "conflicts".to_owned(),
    ];
    for (field, selection) in [
        ("autoMergeEnabled", "autoMergeEnabled"),
        ("autoMergeStrategy", "autoMergeStrategy"),
        ("mergeOngoing", "mergeOngoing"),
        ("mergeError", "mergeError"),
        ("sourceProject", "sourceProject { fullPath }"),
        ("detailedMergeStatus", "detailedMergeStatus"),
    ] {
        if !omit.contains(field) {
            lines.push(selection.to_owned());
        }
    }
    lines.push("mergeStatus".to_owned());
    lines.push(format!("headPipeline {{ {} }}", pipeline_fields.join(" ")));
    lines.join("\n  ")
}

fn build_gitlab_batch_graphql_query(
    status_iids: &[u64],
    omit: &HashSet<String>,
) -> (String, Value) {
    let mr_fields = build_mr_graphql_fields(omit);
    let status_limit = status_iids.len().min(100);
    let iids_str: Vec<String> = status_iids.iter().map(u64::to_string).collect();
    let query = format!(
        "query LodyGitLabPoll($fullPath: ID!, $statusIids: [String!]) {{\n\
         project(fullPath: $fullPath) {{\n\
           id\n\
           fullPath\n\
           statusMrs: mergeRequests(iids: $statusIids, first: {status_limit}) {{ nodes {{ {mr_fields} }} }}\n\
         }}\n\
        }}"
    );
    (query, json!({ "statusIids": iids_str }))
}

fn extract_missing_optional_fields(errors: &[Value]) -> Vec<String> {
    let mut missing = Vec::new();
    for err in errors {
        let Some(msg) = err.get("message").and_then(Value::as_str) else {
            continue;
        };
        if let Some(rest) = msg.split("Field '").nth(1)
            && let Some(field) = rest.split("' doesn't exist on type").next()
            && OPTIONAL_GRAPHQL_MR_FIELDS.contains(&field)
            && !missing.iter().any(|f| f == field)
        {
            missing.push(field.to_owned());
        }
    }
    missing
}

fn is_graphql_complexity_error(errors: &[Value]) -> bool {
    errors.iter().any(|err| {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        msg.contains("exceeds max complexity") || msg.contains("query has complexity")
    })
}

fn is_graphql_schema_incompatibility(errors: &[Value]) -> bool {
    errors.iter().any(|err| {
        let msg = err
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        msg.contains("doesn't exist on type")
            || msg.contains("unknown argument")
            || msg.contains("graphql is disabled")
            || msg.contains("introspection")
    })
}

fn parse_reset_or_retry_after_ms(headers: &HeaderMap, now_ms: i64) -> Option<i64> {
    if let Some(raw) = headers.get("retry-after").and_then(|v| v.to_str().ok()) {
        let trimmed = raw.trim();
        if let Ok(secs) = trimmed.parse::<f64>()
            && secs.is_finite()
            && secs >= 0.0
        {
            return Some(now_ms.saturating_add((secs * 1000.0) as i64));
        }
        if let Ok(dt) = DateTime::parse_from_rfc2822(trimmed) {
            return Some(dt.timestamp_millis());
        }
    }
    let clock_skew_ms = headers
        .get("date")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| DateTime::parse_from_rfc2822(s.trim()).ok())
        .map_or(0, |dt| now_ms - dt.timestamp_millis());
    if let Some(raw) = headers.get("ratelimit-reset").and_then(|v| v.to_str().ok())
        && let Ok(n) = raw.trim().parse::<f64>()
        && n.is_finite()
        && n > 0.0
    {
        let reset_ms = if n > 1e12 {
            n as i64
        } else {
            (n * 1000.0) as i64
        };
        return Some(reset_ms.saturating_add(clock_skew_ms));
    }
    if let Some(raw) = headers
        .get("ratelimit-resettime")
        .and_then(|v| v.to_str().ok())
        && let Ok(dt) = DateTime::parse_from_rfc3339(raw.trim())
    {
        return Some(dt.timestamp_millis().saturating_add(clock_skew_ms));
    }
    None
}

fn classify_http_error(
    status: u16,
    headers: &HeaderMap,
    mode: &str,
    repo_path: &str,
    now_ms: i64,
) -> GraphQlOutcome {
    match status {
        401 => GraphQlOutcome::Done(GitLabBatchOutcome::TokenInvalid(format!(
            "GitLab {mode} returned 401 Unauthorized"
        ))),
        429 => GraphQlOutcome::Done(GitLabBatchOutcome::RateLimited {
            retry_after_ms: parse_reset_or_retry_after_ms(headers, now_ms),
            message: format!("GitLab {mode} rate limited (429)"),
        }),
        404 | 405 if mode == "GraphQL" => GraphQlOutcome::FallbackToRest,
        403 | 404 => GraphQlOutcome::Done(GitLabBatchOutcome::RepoNotFoundOrForbidden(format!(
            "GitLab {mode} returned {status} for {repo_path}"
        ))),
        _ => GraphQlOutcome::Done(GitLabBatchOutcome::NetworkError(format!(
            "GitLab {mode} HTTP {status}"
        ))),
    }
}

fn is_unchecked_merge_status(raw: &Value) -> bool {
    let detailed = raw
        .get("detailedMergeStatus")
        .or_else(|| raw.get("detailed_merge_status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let candidate = if detailed.is_empty() {
        raw.get("mergeStatus")
            .or_else(|| raw.get("merge_status"))
            .and_then(Value::as_str)
            .unwrap_or("")
    } else {
        detailed
    };
    matches!(
        candidate.trim().to_ascii_lowercase().as_str(),
        "unchecked" | "cannot_be_merged_recheck"
    )
}

fn map_mr_status(state: &str, draft: bool, wip: bool) -> Option<&'static str> {
    match state.to_ascii_lowercase().as_str() {
        "merged" => Some("merged"),
        "closed" => Some("closed"),
        "locked" => Some("open"),
        "opened" => Some(if draft || wip { "draft" } else { "open" }),
        _ => None,
    }
}

fn classify_ci_compact(raw_status: Option<&str>) -> Option<&'static str> {
    match raw_status?.trim().to_ascii_lowercase().as_str() {
        "success" => Some("s"),
        "failed" => Some("f"),
        "running"
        | "canceling"
        | "pending"
        | "created"
        | "preparing"
        | "waiting_for_resource"
        | "waiting_for_callback"
        | "scheduled" => Some("p"),
        _ => None,
    }
}

fn classify_mergeability_compact(
    detailed_raw: Option<&str>,
    merge_status: Option<&str>,
    has_conflicts: Option<bool>,
    draft: bool,
) -> Option<&'static str> {
    if draft {
        return None;
    }
    let detailed = detailed_raw
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    if !detailed.is_empty() {
        return match detailed.as_str() {
            "mergeable" => Some("c"),
            "conflict" | "broken_status" => Some("d"),
            "need_rebase" => Some("h"),
            "not_approved"
            | "discussions_not_resolved"
            | "ci_must_pass"
            | "requested_changes"
            | "blocked_status"
            | "external_status_checks"
            | "status_checks_must_pass"
            | "security_policy_violations"
            | "security_policies_violations"
            | "security_policy_pipeline_check"
            | "jira_association_missing"
            | "jira_association"
            | "commits_status"
            | "merge_time"
            | "locked_paths"
            | "locked_lfs_files"
            | "title_regex"
            | "title_not_matching"
            | "missing_linked_work_item"
            | "merge_request_blocked"
            | "merge_request_blocked_by_other_mrs"
            | "need_rebase_after_conflict" => Some("b"),
            _ => None,
        };
    }
    if has_conflicts == Some(true) {
        return Some("d");
    }
    match merge_status.map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("can_be_merged") => Some("c"),
        Some("cannot_be_merged") => Some("d"),
        _ => None,
    }
}

fn is_merged_results_or_train_pipeline(event_type: Option<&str>, ref_name: Option<&str>) -> bool {
    if let Some(ev) = event_type {
        let lower = ev.trim().to_ascii_lowercase();
        if lower == "merged_result" || lower == "merge_train" {
            return true;
        }
    }
    if let Some(r) = ref_name {
        let trimmed = r.trim().to_ascii_lowercase();
        if let Some(rest) = trimmed.strip_prefix("refs/merge-requests/")
            && let Some((num, suffix)) = rest.split_once('/')
            && !num.is_empty()
            && num.bytes().all(|b| b.is_ascii_digit())
            && (suffix == "merge" || suffix == "train")
        {
            return true;
        }
    }
    false
}

fn is_merge_train_pipeline(event_type: Option<&str>, ref_name: Option<&str>) -> bool {
    if let Some(ev) = event_type
        && ev.trim().eq_ignore_ascii_case("merge_train")
    {
        return true;
    }
    if let Some(r) = ref_name {
        let trimmed = r.trim().to_ascii_lowercase();
        if let Some(rest) = trimmed.strip_prefix("refs/merge-requests/")
            && let Some((num, suffix)) = rest.split_once('/')
            && !num.is_empty()
            && num.bytes().all(|b| b.is_ascii_digit())
            && suffix == "train"
        {
            return true;
        }
    }
    false
}

fn normalize_merge_error(raw: Option<&str>) -> Option<String> {
    let collapsed = raw?.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    Some(collapsed.chars().take(200).collect())
}

#[allow(clippy::too_many_arguments)]
fn build_mr_observation(
    iid: u64,
    url: &str,
    state: &str,
    draft: bool,
    wip: bool,
    source_branch: &str,
    source_project_full_path: Option<&str>,
    updated_at: &str,
    head_sha: Option<&str>,
    has_conflicts: Option<bool>,
    auto_merge_enabled: Option<bool>,
    auto_merge_strategy: Option<&str>,
    merge_ongoing: bool,
    merge_error: Option<&str>,
    merge_status: Option<&str>,
    detailed_merge_status: Option<&str>,
    pipeline_status: Option<&str>,
    pipeline_sha: Option<&str>,
    pipeline_ref: Option<&str>,
    pipeline_event_type: Option<&str>,
) -> Option<GitLabMrObservation> {
    let url = url.trim();
    let state = state.trim();
    if iid == 0 || url.is_empty() || source_branch.is_empty() || updated_at.is_empty() {
        return None;
    }
    let status = map_mr_status(state, draft, wip)?;
    let updated_at_ms = DateTime::parse_from_rfc3339(updated_at)
        .ok()
        .map_or(0, |dt| dt.timestamp_millis());
    let is_locked = state.eq_ignore_ascii_case("locked");
    let is_terminal = matches!(status, "merged" | "closed");
    let head_sha_str = head_sha.map(str::trim).unwrap_or("");
    let head_repository = source_project_full_path
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let detailed_norm = detailed_merge_status
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    let pipeline_sha_trimmed = pipeline_sha.map(str::trim).filter(|s| !s.is_empty());
    let merged_results = is_merged_results_or_train_pipeline(pipeline_event_type, pipeline_ref);
    let pipeline_stale = !merged_results
        && !head_sha_str.is_empty()
        && pipeline_sha_trimmed.is_some_and(|ps| !ps.eq_ignore_ascii_case(head_sha_str));
    let mut ci_state = if pipeline_stale {
        None
    } else {
        classify_ci_compact(pipeline_status)
    };
    if !is_terminal && detailed_norm == "ci_still_running" && ci_state.is_none() {
        ci_state = Some("p");
    }
    let mut merge_state = if is_terminal {
        None
    } else {
        classify_mergeability_compact(
            detailed_merge_status,
            merge_status,
            has_conflicts,
            draft || wip,
        )
    };
    let norm_pipe = pipeline_status
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    if !is_terminal
        && !pipeline_stale
        && matches!(norm_pipe.as_str(), "manual" | "canceled" | "cancelled")
        && matches!(merge_state, Some("c") | None)
    {
        merge_state = Some("b");
    }
    let base_ci_state = ci_state;
    let train_pipeline = is_merge_train_pipeline(pipeline_event_type, pipeline_ref);
    let normalized_merge_error = normalize_merge_error(merge_error);
    let mut merge_queue_failure = None;
    if !is_terminal {
        if normalized_merge_error
            .as_deref()
            .is_some_and(|msg| msg.to_ascii_lowercase().contains("conflict"))
        {
            merge_state = Some("d");
        } else if (!pipeline_stale && ci_state == Some("f") && train_pipeline)
            || (normalized_merge_error.is_some() && !matches!(merge_state, Some("d" | "b")))
        {
            ci_state = Some("f");
            let commit_sha = (train_pipeline)
                .then_some(pipeline_sha_trimmed)
                .flatten()
                .map(ToOwned::to_owned);
            merge_queue_failure = Some(GithubMergeQueueFailure {
                commit_sha,
                reason: normalized_merge_error.clone(),
            });
        }
    }
    let strategy_norm = auto_merge_strategy
        .map(str::trim)
        .unwrap_or("")
        .to_ascii_lowercase();
    let is_merge_train_strategy =
        strategy_norm == "merge_train" || strategy_norm.contains("merge_train");
    let queued_for_merge = status == "open"
        && (is_locked
            || merge_ongoing
            || ((auto_merge_enabled == Some(true)
                || (is_merge_train_strategy && auto_merge_enabled != Some(false)))
                && ci_state != Some("f")
                && !matches!(merge_state, Some("d" | "b" | "h"))
                && normalized_merge_error.is_none()));
    let canonical_state = match status {
        "merged" => "merged",
        "closed" => "closed",
        _ => "open",
    };
    let head_ci_state = merge_queue_failure
        .is_some()
        .then(|| {
            if train_pipeline {
                Some("p".to_owned())
            } else {
                base_ci_state.map(str::to_owned)
            }
        })
        .flatten();
    Some(GitLabMrObservation {
        iid,
        url: url.to_owned(),
        status: status.to_owned(),
        state: canonical_state.to_owned(),
        draft: draft || wip,
        merged: status == "merged",
        head_ref_name: source_branch.to_owned(),
        head_sha: head_sha_str.to_owned(),
        head_repository,
        updated_at_ms,
        ci_state: ci_state.map(str::to_owned),
        head_ci_state,
        merge_state: merge_state.map(str::to_owned),
        queued_for_merge,
        merge_queue_failure,
    })
}

fn value_to_iid(val: Option<&Value>) -> Option<u64> {
    let v = val?;
    if let Some(n) = v.as_u64() {
        return (n > 0).then_some(n);
    }
    v.as_str()?.trim().parse::<u64>().ok().filter(|n| *n > 0)
}

pub fn parse_graphql_mr_node(node: &Value) -> Option<GitLabMrObservation> {
    let pipeline = node.get("headPipeline");
    build_mr_observation(
        value_to_iid(node.get("iid"))?,
        node.get("webUrl").and_then(Value::as_str)?,
        node.get("state").and_then(Value::as_str)?,
        node.get("draft").and_then(Value::as_bool).unwrap_or(false),
        false,
        node.get("sourceBranch").and_then(Value::as_str)?,
        node.pointer("/sourceProject/fullPath")
            .and_then(Value::as_str),
        node.get("updatedAt").and_then(Value::as_str)?,
        node.get("diffHeadSha").and_then(Value::as_str),
        node.get("conflicts").and_then(Value::as_bool),
        node.get("autoMergeEnabled").and_then(Value::as_bool),
        node.get("autoMergeStrategy").and_then(Value::as_str),
        node.get("mergeOngoing")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        node.get("mergeError").and_then(Value::as_str),
        node.get("mergeStatus").and_then(Value::as_str),
        node.get("detailedMergeStatus").and_then(Value::as_str),
        pipeline
            .and_then(|p| p.get("status"))
            .and_then(Value::as_str),
        pipeline.and_then(|p| p.get("sha")).and_then(Value::as_str),
        pipeline.and_then(|p| p.get("ref")).and_then(Value::as_str),
        pipeline
            .and_then(|p| p.get("mergeRequestEventType"))
            .and_then(Value::as_str),
    )
}

pub fn parse_rest_mr_item(item: &Value) -> Option<GitLabMrObservation> {
    let pipeline = item.get("head_pipeline");
    let auto_merge = match (
        item.get("auto_merge_enabled").and_then(Value::as_bool),
        item.get("merge_when_pipeline_succeeds")
            .and_then(Value::as_bool),
    ) {
        (Some(true), _) | (_, Some(true)) => Some(true),
        (Some(false), _) | (_, Some(false)) => Some(false),
        (None, None) => None,
    };
    build_mr_observation(
        value_to_iid(item.get("iid"))?,
        item.get("web_url").and_then(Value::as_str)?,
        item.get("state").and_then(Value::as_str)?,
        item.get("draft").and_then(Value::as_bool).unwrap_or(false),
        item.get("work_in_progress")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        item.get("source_branch").and_then(Value::as_str)?,
        None,
        item.get("updated_at").and_then(Value::as_str)?,
        item.get("sha").and_then(Value::as_str),
        item.get("has_conflicts").and_then(Value::as_bool),
        auto_merge,
        None,
        false,
        item.get("merge_error").and_then(Value::as_str),
        item.get("merge_status").and_then(Value::as_str),
        item.get("detailed_merge_status").and_then(Value::as_str),
        pipeline
            .and_then(|p| p.get("status"))
            .and_then(Value::as_str),
        pipeline.and_then(|p| p.get("sha")).and_then(Value::as_str),
        pipeline.and_then(|p| p.get("ref")).and_then(Value::as_str),
        None,
    )
}

pub(crate) fn known_gitlab_instances(runtime: &DaemonRuntime) -> Vec<GitLabInstanceConfig> {
    let Some(data_dir) = runtime.project_catalog_data_dir.clone() else {
        return Vec::new();
    };
    let store = GitHostStore::new(data_dir, Arc::clone(&runtime.deps.clock));
    store
        .list_entries(false)
        .into_iter()
        .map(|entry| entry.config)
        .collect()
}

pub(crate) fn gitlab_scope_key(
    instance_id: &str,
    workspace_id: &WorkspaceId,
    owner_user_id: &str,
) -> String {
    format!("gitlab:{instance_id}:{}:{owner_user_id}", workspace_id.0)
}

pub(crate) fn gitlab_lane_key(scope_key: &str, repo_path: &str) -> String {
    format!("{scope_key}:{}", repo_path.to_ascii_lowercase())
}

fn append_gitlab_session_targets(
    workspace_id: &WorkspaceId,
    sess: MachinePrPollSessionMeta,
    checkpoint_session_ids: Vec<SessionId>,
    is_active_demand: bool,
    instances: &[GitLabInstanceConfig],
    targets: &mut Vec<GitLabMrTargetSpec>,
) {
    let interval_ms = if is_active_demand { 15_000 } else { 60_000 };
    let mut seen_keys = HashSet::new();
    let mut links = Vec::new();
    for pr in sess.linked_pull_requests {
        let trimmed = pr.url.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some(parsed) = parse_gitlab_mr_url(trimmed, instances) else {
            continue;
        };
        if sess.unlinked_pr_keys.contains(&parsed.key) {
            continue;
        }
        let is_terminal = matches!(pr.status.as_str(), "merged" | "closed");
        if is_terminal && !is_active_demand {
            continue;
        }
        if seen_keys.insert(parsed.key.clone()) {
            links.push((pr.url, parsed));
        }
    }
    for raw_key in sess.pr_link_raw_keys {
        let Some(parsed) = parse_gitlab_mr_url(&raw_key, instances) else {
            continue;
        };
        if seen_keys.insert(parsed.key.clone()) {
            links.push((parsed.canonical_url.clone(), parsed));
        }
    }
    for (mr_url, parsed) in links {
        let Some(inst) = resolve_gitlab_instance(&parsed.base_url, instances) else {
            continue;
        };
        let scope_key = gitlab_scope_key(&inst.id, workspace_id, &sess.owner_user_id.0);
        targets.push(GitLabMrTargetSpec {
            workspace_id: workspace_id.clone(),
            session_id: sess.session_id.clone(),
            checkpoint_session_ids: checkpoint_session_ids.clone(),
            mr_url,
            scope_key,
            instance_id: inst.id,
            base_url: inst.base_url,
            repo_path: parsed.repo_path,
            iid: parsed.iid,
            interval_ms,
        });
    }
}

pub async fn collect_workspace_gitlab_mr_poll_targets(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> Vec<GitLabMrTargetSpec> {
    let instances = known_gitlab_instances(runtime);
    let auto_scope = AutomationWorkspaceScope {
        machine_id: runtime.deps.machine_id.clone(),
        workspace_id: workspace_id.clone(),
    };
    let mut active_sessions = runtime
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
                active_sessions.insert(SessionId(sid.to_owned()));
            }
        }
    }

    let dp = runtime
        .loro_runner
        .as_ref()
        .map(|r| Arc::clone(&r.data_plane));
    let mut sessions = if let Some(ref plane) = dp {
        match tokio::task::spawn_blocking({
            let plane = Arc::clone(plane);
            let ws = workspace_id.clone();
            let mid = runtime.deps.machine_id.0.clone();
            move || plane.list_machine_pr_poll_sessions(&ws, &mid)
        })
        .await
        {
            Ok(Ok(Some(list))) => list,
            Ok(Ok(None)) => Vec::new(),
            Ok(Err(err)) => {
                Err::<(), _>(err).log_warn_if_err("gitlab_mr_poller.list_machine_pr_poll_sessions");
                return Vec::new();
            }
            Err(err) => {
                Err::<(), _>(PortError::new(PortErrorKind::Internal, err.to_string()))
                    .log_warn_if_err("gitlab_mr_poller.list_machine_pr_poll_sessions_join");
                return Vec::new();
            }
        }
    } else {
        Vec::new()
    };

    if sessions.is_empty() && dp.is_none() {
        let metas = runtime
            .deps
            .engine
            .list_session_metas(workspace_id)
            .unwrap_or_default();
        for m in metas {
            if m.deleted
                || m.status == SessionRunStatus::Archived
                || m.owner_machine_id != runtime.deps.machine_id
            {
                continue;
            }
            sessions.push(MachinePrPollSessionMeta {
                session_id: m.session_id,
                owner_user_id: m.owner_user_id,
                parent_session_id: None,
                linked_pull_requests: m.linked_pull_requests,
                unlinked_pr_keys: Default::default(),
                pr_link_raw_keys: Vec::new(),
                discovery_branch: None,
                local_project_id: None,
                discovery_repos: Vec::new(),
                native_github_repos: std::collections::BTreeSet::new(),
                last_message_at_ms: None,
            });
        }
    }

    let mut inherited = inherit_parent_pull_requests(&mut sessions);
    let inherited_ids: HashSet<String> = inherited
        .values()
        .flatten()
        .map(|sid| sid.0.clone())
        .collect();
    let mut targets = Vec::new();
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
        let is_active = checkpoint_session_ids
            .iter()
            .any(|sid| active_sessions.contains(sid));
        append_gitlab_session_targets(
            workspace_id,
            sess,
            checkpoint_session_ids,
            is_active,
            &instances,
            &mut targets,
        );
    }
    targets
}

fn batch_to_discovery_error(outcome: GitLabBatchOutcome) -> GitLabDiscoveryOutcome {
    match outcome {
        GitLabBatchOutcome::RateLimited {
            retry_after_ms,
            message,
        } => GitLabDiscoveryOutcome::RateLimited {
            retry_after_ms,
            message,
        },
        GitLabBatchOutcome::RepoNotFoundOrForbidden(msg) => {
            GitLabDiscoveryOutcome::RepoNotFoundOrForbidden(msg)
        }
        GitLabBatchOutcome::TokenInvalid(msg) => GitLabDiscoveryOutcome::TokenInvalid(msg),
        GitLabBatchOutcome::NetworkError(msg) => GitLabDiscoveryOutcome::NetworkError(msg),
        GitLabBatchOutcome::Success(_) => {
            GitLabDiscoveryOutcome::NetworkError("unexpected success".to_owned())
        }
    }
}

pub(crate) fn batch_error_to_poll_error(outcome: &GitLabBatchOutcome) -> GithubPollError {
    match outcome {
        GitLabBatchOutcome::RateLimited {
            retry_after_ms,
            message,
        } => GithubPollError {
            kind: "rate_limited".to_owned(),
            message: message.clone(),
            retry_after_ms: *retry_after_ms,
        },
        GitLabBatchOutcome::RepoNotFoundOrForbidden(msg) => GithubPollError {
            kind: "not_found".to_owned(),
            message: msg.clone(),
            retry_after_ms: None,
        },
        GitLabBatchOutcome::TokenInvalid(msg) => GithubPollError {
            kind: "auth".to_owned(),
            message: msg.clone(),
            retry_after_ms: None,
        },
        GitLabBatchOutcome::NetworkError(msg) => GithubPollError {
            kind: "network".to_owned(),
            message: msg.clone(),
            retry_after_ms: None,
        },
        GitLabBatchOutcome::Success(_) => GithubPollError {
            kind: "network".to_owned(),
            message: "unexpected success".to_owned(),
            retry_after_ms: None,
        },
    }
}

pub async fn poll_gitlab_targets(
    runtime: &DaemonRuntime,
    targets: &[GitLabMrTargetSpec],
    now_ms: i64,
) -> PortResult<PrPollPassSummary> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost || targets.is_empty() {
        return Ok(PrPollPassSummary::default());
    }
    let Some(data_dir) = runtime.project_catalog_data_dir.clone() else {
        return Ok(PrPollPassSummary::default());
    };
    let store = Arc::new(GitHostStore::new(data_dir, Arc::clone(&runtime.deps.clock)));
    poll_gitlab_targets_with_store(runtime, store, targets, now_ms).await
}

async fn poll_gitlab_targets_with_store(
    runtime: &DaemonRuntime,
    store: Arc<GitHostStore>,
    targets: &[GitLabMrTargetSpec],
    now_ms: i64,
) -> PortResult<PrPollPassSummary> {
    let stored_instances: Vec<GitLabInstanceConfig> = store
        .list_entries(false)
        .into_iter()
        .map(|e| e.config)
        .collect();
    let instances: HashMap<String, GitLabInstanceConfig> = stored_instances
        .iter()
        .map(|c| (c.id.clone(), c.clone()))
        .collect();

    let mut by_host: BTreeMap<String, Vec<GitLabMrTargetSpec>> = BTreeMap::new();
    for spec in targets {
        by_host
            .entry(spec.instance_id.clone())
            .or_default()
            .push(spec.clone());
    }

    let host_summaries: Vec<PrPollPassSummary> = stream::iter(by_host)
        .map(|(instance_id, host_targets)| {
            let rt = runtime.clone();
            let store = Arc::clone(&store);
            let instance = instances.get(&instance_id).cloned().or_else(|| {
                host_targets
                    .first()
                    .and_then(|spec| resolve_gitlab_instance(&spec.base_url, &stored_instances))
                    .filter(|inst| inst.id == instance_id)
            });
            async move {
                let Some(instance) = instance else {
                    return PrPollPassSummary::default();
                };
                match poll_gitlab_host(&rt, &store, &instance, host_targets, now_ms).await {
                    Ok(summary) => summary,
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            instance_id = %instance.id,
                            error = %err.message,
                            "gitlab host mr poll failed"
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

async fn poll_gitlab_host(
    runtime: &DaemonRuntime,
    store: &GitHostStore,
    instance: &GitLabInstanceConfig,
    targets: Vec<GitLabMrTargetSpec>,
    now_ms: i64,
) -> PortResult<PrPollPassSummary> {
    let mut summary = PrPollPassSummary::default();
    let mut record_next = |candidate: i64| {
        summary.next_due_at_ms = Some(match summary.next_due_at_ms {
            Some(cur) => cur.min(candidate),
            None => candidate,
        });
    };

    let deps = Arc::clone(&runtime.deps);
    let (early_stop, mut parsed_map, candidates, pre_next) =
        tokio::task::spawn_blocking(move || -> PortResult<_> {
            let mut parsed_map = HashMap::new();
            let mut candidates = Vec::new();
            let mut pre_next: Option<i64> = None;
            for spec in targets {
                let t_key = target_storage_key(&spec.workspace_id, &spec.session_id, &spec.mr_url);
                let lane = gitlab_lane_key(&spec.scope_key, &spec.repo_path);
                let last_success = match deps.pr_poller_store.read_target_last_success(&t_key) {
                    Ok(v) => v,
                    Err(err) if err.kind == PortErrorKind::Unavailable => {
                        return Ok((true, parsed_map, candidates, pre_next));
                    }
                    Err(err) => return Err(err),
                };
                let cooldown = match deps.pr_poller_store.read_repo_cooldown(&lane) {
                    Ok(v) => v,
                    Err(err) if err.kind == PortErrorKind::Unavailable => {
                        return Ok((true, parsed_map, candidates, pre_next));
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
                parsed_map.insert(t_key, (spec, lane));
            }
            Ok((false, parsed_map, candidates, pre_next))
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

    if let Some(due) = pre_next {
        record_next(due);
    }
    if early_stop {
        return Ok(summary);
    }

    let selected = select_due_targets_fairly(&candidates, now_ms, MAX_STATUS_IIDS_PER_BATCH);
    if selected.is_empty() {
        return Ok(summary);
    }

    // Never call GitLab APIs without a resolved credential (matches TS pr-poll-scheduler).
    let Some(mut token) = store.resolve_raw_token(instance).await else {
        lody_telemetry::tracing::debug!(
            instance_id = %instance.id,
            "no gitlab credential; skipping mr poll batch"
        );
        record_next(now_ms.saturating_add(CREDENTIAL_RETRY_MS));
        return Ok(summary);
    };

    type RepoTargetBatch = Vec<(String, GitLabMrTargetSpec, String)>;
    let mut groups: BTreeMap<(String, String), RepoTargetBatch> = BTreeMap::new();
    for t_key in selected {
        if let Some((spec, lane)) = parsed_map.remove(&t_key) {
            groups
                .entry((spec.scope_key.clone(), spec.repo_path.clone()))
                .or_default()
                .push((t_key, spec, lane));
        }
    }

    let bucket_cfg = TokenBucketConfig::default();
    let mut group_iter = groups.into_iter();
    while let Some(((scope_key, repo_path), items)) = group_iter.next() {
        let deps_sc = Arc::clone(&runtime.deps);
        let sc = scope_key.clone();
        let throttled_retry = tokio::task::spawn_blocking(move || -> PortResult<Option<i64>> {
            let prior = deps_sc
                .pr_poller_store
                .read_scope(&sc)?
                .map(|b| TokenBucketState {
                    tokens: b.tokens,
                    updated_at_ms: b.updated_at_ms,
                    frozen_until_ms: b.frozen_until_ms,
                });
            match try_consume_scope_token(prior.as_ref(), bucket_cfg, 1.0, now_ms) {
                TokenConsumeOutcome::Throttled {
                    next_state,
                    retry_at_ms,
                } => {
                    deps_sc.pr_poller_store.write_scope(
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
                    deps_sc.pr_poller_store.write_scope(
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
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
        if let Some(retry_at) = throttled_retry {
            summary.throttled += items.len();
            record_next(retry_at);
            continue;
        }

        let mut iids: Vec<u64> = items.iter().map(|(_, s, _)| s.iid).collect();
        iids.sort_unstable();
        iids.dedup();
        let mut outcome = runtime
            .gitlab_mr_poller
            .execute_batch(instance, &repo_path, &token, &iids, now_ms)
            .await;
        if matches!(outcome, GitLabBatchOutcome::TokenInvalid(_)) {
            store.invalidate_credential(&instance.id);
            if let Some(retried) = store.resolve_raw_token(instance).await
                && retried != token
            {
                token = retried;
                outcome = runtime
                    .gitlab_mr_poller
                    .execute_batch(instance, &repo_path, &token, &iids, now_ms)
                    .await;
            }
        }

        let obs_map = match outcome {
            GitLabBatchOutcome::Success(map) => map,
            ref err_outcome => {
                let err = batch_error_to_poll_error(err_outcome);
                lody_telemetry::tracing::warn!(
                    instance_id = %instance.id,
                    repo_path = %repo_path,
                    error_kind = %err.kind,
                    retry_after_ms = ?err.retry_after_ms,
                    "gitlab mr poll batch failed"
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
                if matches!(err_outcome, GitLabBatchOutcome::NetworkError(_)) {
                    // One dead or unreachable host should cost at most one timeout per pass.
                    // Keep remaining groups due without writing cooldowns or spinning immediately.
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

        for (t_key, spec, _lane) in items {
            let Some(Some(obs)) = obs_map.get(&spec.iid).cloned() else {
                // Confirmed null (deleted/moved MR): advance last_success to avoid tight loop.
                let deps_ok = Arc::clone(&runtime.deps);
                let tk = t_key.clone();
                tokio::task::spawn_blocking(move || {
                    deps_ok
                        .pr_poller_store
                        .write_target_last_success(&tk, now_ms)
                })
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
                summary.polled += 1;
                record_next(
                    now_ms.saturating_add(spec.interval_ms.max(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS)),
                );
                continue;
            };
            let canonical_url = format!(
                "{}/{}/-/merge_requests/{}",
                spec.base_url, spec.repo_path, obs.iid
            );
            let mr_key = canonical_url.to_ascii_lowercase();
            let cp = build_gitlab_pr_checkpoint(&spec.repo_path, &obs, now_ms);
            let checks_none = cp.pointer("/data/checks").and_then(Value::as_str) == Some("none");
            let auto_scope = AutomationWorkspaceScope {
                machine_id: runtime.deps.machine_id.clone(),
                workspace_id: spec.workspace_id.clone(),
            };
            let rt_c = runtime.clone();
            let deps_w = Arc::clone(&runtime.deps);
            let spec_c = spec.clone();
            let tk = t_key.clone();
            let rev = cp
                .get("revision")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let should_wake = tokio::task::spawn_blocking(move || -> PortResult<bool> {
                let mut changed_any = false;
                let mut invalidated_any = false;
                for cp_sid in &spec_c.checkpoint_session_ids {
                    let cp_id = pull_request_checkpoint_id(&cp_sid.0, &spec_c.mr_url);
                    let prior = deps_w
                        .automation_store
                        .read_source_checkpoint(&auto_scope, &cp_id)?;
                    let prior_rev = prior
                        .as_ref()
                        .and_then(|v| v.get("revision"))
                        .and_then(Value::as_str);
                    let changed = prior_rev != rev.as_deref();
                    changed_any |= changed;
                    deps_w
                        .automation_store
                        .write_source_checkpoint(&auto_scope, &cp_id, &cp)
                        .log_warn_if_err("gitlab_mr_poller.write_mr_checkpoint");
                    changed_any |= crate::automation_pr_events::maybe_emit_pr_status_event(
                        &deps_w,
                        &auto_scope,
                        cp_sid,
                        &spec_c.mr_url,
                        prior.as_ref(),
                        &cp,
                        now_ms,
                    );
                    if changed {
                        match deps_w.automation_store.invalidate_reads(
                            &auto_scope,
                            "github.pullRequests",
                            cp_sid,
                            now_ms,
                        ) {
                            Ok(n) if n > 0 => invalidated_any = true,
                            Ok(_) => {}
                            Err(err) => Err::<(), _>(err)
                                .log_warn_if_err("gitlab_mr_poller.invalidate_reads"),
                        }
                    }
                }
                let meta_updated = reconcile_session_pr_meta_with_key(
                    &rt_c,
                    &spec_c.workspace_id,
                    &spec_c.session_id,
                    &mr_key,
                    &canonical_url,
                    &obs.status,
                    obs.updated_at_ms,
                    PullRequestLiveSignals {
                        ci_state: obs.ci_state.as_deref(),
                        merge_state: obs.merge_state.as_deref(),
                        queued_for_merge: obs.queued_for_merge,
                    },
                    |url| {
                        url.to_ascii_lowercase() == mr_key
                            || parse_gitlab_mr_url(
                                url,
                                &[GitLabInstanceConfig {
                                    id: spec_c.instance_id.clone(),
                                    kind: GitHostKind::Gitlab,
                                    display_name: None,
                                    base_url: spec_c.base_url.clone(),
                                    ssh_hosts: None,
                                    auth_mode: GitHostAuthMode::Auto,
                                    env_var: None,
                                    tls: None,
                                }],
                            )
                            .is_some_and(|p| p.key == mr_key)
                    },
                );
                let has_waiting_receipt = !changed_any
                    && deps_w
                        .automation_store
                        .actionable_receipts(&auto_scope, i64::MAX, 64)
                        .unwrap_or_default()
                        .into_iter()
                        .any(|r| {
                            r.session_id
                                .as_ref()
                                .is_some_and(|sid| spec_c.checkpoint_session_ids.contains(sid))
                                && r.state == AutomationReceiptState::Waiting
                                && r.evidence.as_ref().is_some_and(|ev| !ev.is_empty())
                        });
                let delivery_wake = checks_none
                    && deps_w
                        .automation_store
                        .list_enabled_policy_rules(&auto_scope, "auto-deliver")
                        .unwrap_or_default()
                        .into_iter()
                        .any(|rule| {
                            rule.pointer("/scope/sessionId")
                                .and_then(Value::as_str)
                                .is_some_and(|sid| {
                                    spec_c
                                        .checkpoint_session_ids
                                        .iter()
                                        .any(|target| target.0 == sid)
                                })
                        });
                deps_w
                    .pr_poller_store
                    .write_target_last_success(&tk, now_ms)?;
                Ok(changed_any
                    || invalidated_any
                    || meta_updated
                    || has_waiting_receipt
                    || delivery_wake)
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;
            summary.polled += 1;
            record_next(
                now_ms.saturating_add(spec.interval_ms.max(DEFAULT_PR_POLL_ATTEMPT_FLOOR_MS)),
            );
            if should_wake {
                runtime.wake_workspace_supervisor(&spec.workspace_id);
            }
        }
    }
    Ok(summary)
}

pub(crate) fn build_gitlab_pr_checkpoint(
    repo_path: &str,
    obs: &GitLabMrObservation,
    now_ms: i64,
) -> Value {
    let checks = if obs.merge_queue_failure.is_some() {
        PrCheckStatus::Failed
    } else {
        PrCheckStatus::from_compact_ci_state(obs.ci_state.as_deref())
    }
    .as_str();
    let mergeability =
        PrMergeability::from_compact_merge_state(obs.queued_for_merge, obs.merge_state.as_deref())
            .as_str();
    let mq_rev = match obs.merge_queue_failure.as_ref() {
        Some(mq) => match mq.reason.as_deref().filter(|s| !s.is_empty()) {
            Some(reason) => format!(
                ":mqfail:{}:{reason}",
                mq.commit_sha.as_deref().unwrap_or("")
            ),
            None => format!(":mqfail:{}", mq.commit_sha.as_deref().unwrap_or("")),
        },
        None => String::new(),
    };
    let mut data = serde_json::Map::new();
    data.insert("provider".to_owned(), json!("gitlab"));
    data.insert("url".to_owned(), json!(obs.url));
    data.insert("prUrl".to_owned(), json!(obs.url));
    data.insert("repository".to_owned(), json!(repo_path));
    data.insert("repoFullName".to_owned(), json!(repo_path));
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
    if let Some(ref ci) = obs.ci_state {
        data.insert("ciState".to_owned(), json!(ci));
    }
    if let Some(ref ms) = obs.merge_state {
        data.insert("mergeState".to_owned(), json!(ms));
    }
    if obs.queued_for_merge {
        data.insert("queuedForMerge".to_owned(), json!(true));
    }
    if let Some(ref mq) = obs.merge_queue_failure
        && let Ok(val) = serde_json::to_value(mq)
    {
        data.insert("mergeQueueFailure".to_owned(), val);
        data.insert(
            "headChecks".to_owned(),
            json!(PrCheckStatus::from_compact_ci_state(obs.head_ci_state.as_deref()).as_str()),
        );
    }
    json!({
        "revision": format!("{}:{}:{}:{}:{}:{}{}", obs.status, obs.merged, obs.head_sha, obs.updated_at_ms, checks, mergeability, mq_rev),
        "observedAt": now_ms,
        "data": Value::Object(data),
    })
}

#[cfg(test)]
#[path = "gitlab_mr_poller_tests.rs"]
mod tests;
