pub mod discovery;
pub mod git_transport;
pub mod github_prs;
pub mod mr_api;
pub mod protocol;
pub mod store;
pub mod transport;
pub mod types;

#[cfg(test)]
mod tests;

use discovery::discover_gitlab_host_candidates;
use futures_util::stream::{self, StreamExt};
use github_prs::{
    GhTokenHarvest, GitHubPrChangesRequest, GitHubPrFetchError, GitHubPrFileContentRequest,
    fetch_github_pr_changes, fetch_github_pr_details, fetch_github_pr_file_content,
    fetch_github_repo_pull_requests, harvest_local_gh_token,
};
use lody_ports::ClockPort;
use mr_api::{
    GitHostMrActionInput, GitHostMrCommitSelection, fetch_gitlab_file_pair,
    fetch_gitlab_mr_changes, fetch_gitlab_mr_details, gitlab_branch_exists, list_gitlab_branches,
    list_gitlab_merge_requests, list_gitlab_projects, perform_gitlab_mr_action,
};
use parking_lot::Mutex;
use protocol::{GitLabConnectionTestResult, normalize_repo_path_segments, sanitize_secret_error};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use store::{GitHostStore, StoredGitHostEntry};
use transport::{GitLabHttpError, GitLabTransport, ViewerFetchOutcome};
use types::{
    DEFAULT_GITLAB_BASE_URL, DiscoveredGitHostCandidate, GitHostAuthMode, GitHostConnectionStatus,
    GitHostConnectionTestResult, GitHostInstanceSource, GitHostKind, GitHostUpsertInput,
    GitLabInstanceConfig, LocalProjectDiscoveryHint, MachineGitHostSummary,
    derive_git_host_instance_id, normalize_git_host_base_url, normalize_user_git_host_url,
};

const VIEWER_CACHE_TTL_MS: u64 = 5 * 60_000;
const GH_TOKEN_CACHE_TTL_MS: u64 = 60_000;
const GH_UNAVAILABLE_CACHE_TTL_MS: u64 = 5_000;

#[derive(Debug, Clone)]
struct CachedProbe {
    result: GitLabConnectionTestResult,
    checked_at_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GitLabRepoRefInput {
    provider: String,
    base_url: String,
    repo_path: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
enum ControlOp {
    #[serde(rename_all = "camelCase")]
    List {
        #[serde(default)]
        probe: Option<bool>,
        #[serde(default)]
        force_refresh: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Discover {
        #[serde(default)]
        probe: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    Upsert { input: GitHostUpsertInput },
    #[serde(rename_all = "camelCase")]
    Remove { instance_id: String },
    #[serde(rename_all = "camelCase")]
    Test {
        #[serde(default)]
        instance_id: Option<String>,
        #[serde(default)]
        input: Option<GitHostUpsertInput>,
    },
    #[serde(rename_all = "camelCase")]
    ListRepos {
        #[serde(default)]
        instance_id: Option<String>,
        #[serde(default)]
        query: Option<String>,
        #[serde(default)]
        page: Option<u32>,
        #[serde(default)]
        per_page: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    ListBranches {
        remote_repo: GitLabRepoRefInput,
        #[serde(default)]
        query: Option<String>,
        #[serde(default)]
        page: Option<u32>,
        #[serde(default)]
        per_page: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    MrGetDetails {
        remote_repo: GitLabRepoRefInput,
        mr_number: u64,
    },
    #[serde(rename_all = "camelCase")]
    MrGetChanges {
        remote_repo: GitLabRepoRefInput,
        mr_number: u64,
        #[serde(default)]
        selection: Option<GitHostMrCommitSelection>,
    },
    #[serde(rename_all = "camelCase")]
    MrGetFileContent {
        remote_repo: GitLabRepoRefInput,
        path: String,
        #[serde(default)]
        previous_path: Option<String>,
        base_sha: String,
        head_sha: String,
        status: String,
    },
    #[serde(rename_all = "camelCase")]
    MrAction {
        remote_repo: GitLabRepoRefInput,
        mr_number: u64,
        mr_action: GitHostMrActionInput,
    },
    #[serde(rename_all = "camelCase")]
    ListGithubPrs {
        repo_full_name: String,
        #[serde(default)]
        states: Option<String>,
        #[serde(default)]
        limit: Option<u32>,
    },
    #[serde(rename_all = "camelCase")]
    GithubPrGetDetails {
        repo_full_name: String,
        pr_number: u64,
    },
    #[serde(rename_all = "camelCase")]
    GithubPrGetChanges {
        repo_full_name: String,
        pr_number: u64,
        base_ref: String,
        #[serde(default)]
        base_sha: Option<String>,
        head_sha: String,
        #[serde(default)]
        selection: Option<GitHostMrCommitSelection>,
    },
    #[serde(rename_all = "camelCase")]
    GithubPrGetFileContent {
        repo_full_name: String,
        path: String,
        #[serde(default)]
        previous_path: Option<String>,
        base_sha: String,
        head_sha: String,
        status: String,
    },
    #[serde(rename_all = "camelCase")]
    ListGitlabMrs {
        remote_repo: GitLabRepoRefInput,
        #[serde(default)]
        states: Option<String>,
        #[serde(default)]
        limit: Option<u32>,
    },
}

#[derive(Debug, Clone)]
struct CachedViewer {
    token: String,
    user_id: Option<String>,
    at_ms: u64,
}

#[derive(Debug, Clone)]
struct CachedGhHarvest {
    result: GhTokenHarvest,
    expires_at_ms: u64,
}

pub struct GitHostService {
    store: GitHostStore,
    transport: GitLabTransport,
    clock: Arc<dyn ClockPort>,
    probes: Mutex<HashMap<String, CachedProbe>>,
    viewer_cache: Mutex<HashMap<String, CachedViewer>>,
    gh_harvest_cache: Mutex<Option<CachedGhHarvest>>,
    #[cfg(test)]
    gh_graphql_override: Option<String>,
    #[cfg(test)]
    gh_rest_base_override: Option<String>,
    #[cfg(test)]
    gh_token_override: Option<GhTokenHarvest>,
}

impl GitHostService {
    pub fn new(data_dir: PathBuf, clock: Arc<dyn ClockPort>) -> Self {
        Self {
            store: GitHostStore::new(data_dir, Arc::clone(&clock)),
            transport: GitLabTransport::new(),
            clock,
            probes: Mutex::new(HashMap::new()),
            viewer_cache: Mutex::new(HashMap::new()),
            gh_harvest_cache: Mutex::new(None),
            #[cfg(test)]
            gh_graphql_override: None,
            #[cfg(test)]
            gh_rest_base_override: None,
            #[cfg(test)]
            gh_token_override: None,
        }
    }

    #[cfg(test)]
    pub fn with_store(store: GitHostStore, clock: Arc<dyn ClockPort>) -> Self {
        Self {
            store,
            transport: GitLabTransport::new(),
            clock,
            probes: Mutex::new(HashMap::new()),
            viewer_cache: Mutex::new(HashMap::new()),
            gh_harvest_cache: Mutex::new(None),
            gh_graphql_override: None,
            gh_rest_base_override: None,
            gh_token_override: None,
        }
    }

    #[cfg(test)]
    pub fn with_gh_override(
        mut self,
        graphql_endpoint: String,
        token_harvest: GhTokenHarvest,
    ) -> Self {
        self.gh_graphql_override = Some(graphql_endpoint);
        self.gh_token_override = Some(token_harvest);
        self
    }

    #[cfg(test)]
    pub fn with_gh_rest_override(
        mut self,
        rest_base: String,
        token_harvest: GhTokenHarvest,
    ) -> Self {
        self.gh_rest_base_override = Some(rest_base);
        self.gh_token_override = Some(token_harvest);
        self
    }

    pub async fn check_gitlab_branch_exists(
        &self,
        base_url: &str,
        repo_path: &str,
        branch: &str,
    ) -> Option<bool> {
        let remote_repo = GitLabRepoRefInput {
            provider: "gitlab".to_string(),
            base_url: base_url.to_string(),
            repo_path: repo_path.to_string(),
        };
        let (instance, normalized_repo_path) = self.validate_gitlab_ref(&remote_repo)?;
        let (token, _) = self.resolve_gitlab_cred(&instance).await?;
        gitlab_branch_exists(
            &self.transport,
            &instance,
            &token,
            &normalized_repo_path,
            branch,
        )
        .await
    }

    fn to_summary(&self, entry: StoredGitHostEntry) -> MachineGitHostSummary {
        let probe = self.probes.lock().get(&entry.config.id).cloned();
        let (status, account, server_version, graphql_supported, last_error, checked_at_ms) =
            match probe {
                None => (
                    GitHostConnectionStatus::Unconfigured,
                    None,
                    None,
                    None,
                    None,
                    None,
                ),
                Some(CachedProbe {
                    result:
                        GitLabConnectionTestResult::Connected {
                            account,
                            server_version,
                            graphql_supported,
                            ..
                        },
                    checked_at_ms,
                }) => (
                    GitHostConnectionStatus::Connected,
                    Some(account),
                    server_version,
                    Some(graphql_supported),
                    None,
                    Some(checked_at_ms),
                ),
                Some(CachedProbe {
                    result:
                        GitLabConnectionTestResult::Unauthenticated {
                            server_version,
                            error,
                            ..
                        },
                    checked_at_ms,
                }) => (
                    GitHostConnectionStatus::Unauthenticated,
                    None,
                    server_version,
                    None,
                    Some(error),
                    Some(checked_at_ms),
                ),
                Some(CachedProbe {
                    result:
                        GitLabConnectionTestResult::Unreachable {
                            server_version,
                            error,
                            ..
                        },
                    checked_at_ms,
                }) => (
                    GitHostConnectionStatus::Unreachable,
                    None,
                    server_version,
                    None,
                    Some(error),
                    Some(checked_at_ms),
                ),
            };
        MachineGitHostSummary {
            id: entry.config.id,
            kind: entry.config.kind,
            display_name: entry.config.display_name,
            base_url: entry.config.base_url,
            ssh_hosts: entry.config.ssh_hosts,
            auth_mode: entry.config.auth_mode,
            env_var: entry.config.env_var,
            tls: entry.config.tls,
            source: entry.source,
            has_token: entry.has_token,
            status,
            account,
            server_version,
            graphql_supported,
            last_error,
            checked_at_ms,
        }
    }

    pub async fn list_summaries(
        &self,
        probe: bool,
        force_refresh_discovery: bool,
    ) -> Vec<MachineGitHostSummary> {
        let entries = self.store.list_entries(force_refresh_discovery);
        if probe {
            let configs: Vec<GitLabInstanceConfig> =
                entries.iter().map(|e| e.config.clone()).collect();
            stream::iter(configs)
                .map(|cfg| async move {
                    drop(self.probe_instance(&cfg, None).await);
                })
                .buffer_unordered(4)
                .collect::<Vec<()>>()
                .await;
        }
        entries.into_iter().map(|e| self.to_summary(e)).collect()
    }

    pub async fn probe_instance(
        &self,
        instance: &GitLabInstanceConfig,
        override_token: Option<&str>,
    ) -> GitLabConnectionTestResult {
        let resolved_token = match override_token
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
        {
            Some(tok) => Some(tok),
            None => self.store.resolve_raw_token(instance).await,
        };
        let result = self
            .transport
            .test_connection(instance, resolved_token.as_deref(), None)
            .await;
        let checked_at_ms = self.clock.now_epoch_ms().as_u64();
        self.probes.lock().insert(
            instance.id.clone(),
            CachedProbe {
                result: result.clone(),
                checked_at_ms,
            },
        );
        result
    }

    pub async fn probe_stored_instance(
        &self,
        id_or_url: &str,
    ) -> Option<GitLabConnectionTestResult> {
        let entry = self.store.find_by_id(id_or_url).or_else(|| {
            let url = normalize_user_git_host_url(id_or_url)?;
            self.store.find_by_base_url(GitHostKind::Gitlab, &url)
        })?;
        Some(self.probe_instance(&entry.config, None).await)
    }

    pub async fn test_connection_input(
        &self,
        input: &GitHostUpsertInput,
    ) -> GitLabConnectionTestResult {
        let Some(base_url) = normalize_git_host_base_url(&input.base_url) else {
            return GitLabConnectionTestResult::Unreachable {
                reason: protocol::GitLabUnreachableReason::NetworkOrHttp,
                server_version: None,
                error: format!("Invalid Git host URL: {}", input.base_url),
            };
        };
        let kind = input.kind.unwrap_or(GitHostKind::Gitlab);
        let Some(id) = derive_git_host_instance_id(kind, &base_url) else {
            return GitLabConnectionTestResult::Unreachable {
                reason: protocol::GitLabUnreachableReason::NetworkOrHttp,
                server_version: None,
                error: format!("Invalid Git host URL: {}", input.base_url),
            };
        };
        let previous = self.store.find_by_id(&id).map(|e| e.config);
        let candidate = match self.store.build_candidate_config(input, previous.as_ref()) {
            Ok(cfg) => cfg,
            Err(err) => {
                return GitLabConnectionTestResult::Unreachable {
                    reason: protocol::GitLabUnreachableReason::NetworkOrHttp,
                    server_version: None,
                    error: err,
                };
            }
        };
        let token: Option<String> = match &input.token {
            Some(explicit) => explicit
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToOwned::to_owned),
            None => match self.store.get_stored_token(&id) {
                Some(stored) => Some(stored),
                None => self.store.resolve_raw_token(&candidate).await,
            },
        };
        self.transport
            .test_connection(&candidate, token.as_deref(), None)
            .await
    }

    pub async fn upsert_instance(
        &self,
        input: &GitHostUpsertInput,
    ) -> Result<MachineGitHostSummary, String> {
        let entry = self.store.upsert_instance(input)?;
        self.transport.clear_instance_state(&entry.config.id);
        self.probes.lock().remove(&entry.config.id);
        drop(self.probe_instance(&entry.config, None).await);
        Ok(self.to_summary(entry))
    }

    pub fn remove_instance(&self, instance_id: &str) -> Result<bool, String> {
        let removed = self.store.remove_instance(instance_id)?;
        self.transport.clear_instance_state(instance_id);
        self.probes.lock().remove(instance_id);
        Ok(removed)
    }

    pub async fn discover_hosts(
        &self,
        local_projects: &[LocalProjectDiscoveryHint],
        probe: bool,
    ) -> Vec<DiscoveredGitHostCandidate> {
        discover_gitlab_host_candidates(&self.store, &self.transport, local_projects, probe).await
    }

    pub async fn execute_control_operation(
        &self,
        params: Value,
        local_projects: &[LocalProjectDiscoveryHint],
        allow_machine_owner_github_credentials: bool,
    ) -> Value {
        let op: ControlOp = match serde_json::from_value(params) {
            Ok(parsed) => parsed,
            Err(err) => {
                return error_result(format!("Invalid machine/git-host-control params: {err}"));
            }
        };
        match op {
            ControlOp::List {
                probe,
                force_refresh,
            } => {
                let hosts = self
                    .list_summaries(probe == Some(true), force_refresh == Some(true))
                    .await;
                json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "hosts": hosts,
                })
            }
            ControlOp::Discover { probe } => {
                let (discovered, hosts) = tokio::join!(
                    self.discover_hosts(local_projects, probe != Some(false)),
                    self.list_summaries(false, false),
                );
                json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "discovered": discovered,
                    "hosts": hosts,
                })
            }
            ControlOp::Upsert { mut input } => {
                let Some(normalized) = normalize_user_git_host_url(&input.base_url) else {
                    return error_result(format!("Invalid Git host URL: {}", input.base_url));
                };
                input.base_url = normalized;
                match self.upsert_instance(&input).await {
                    Ok(host) => {
                        let hosts = self.list_summaries(false, false).await;
                        json!({
                            "type": "machine/git-host-control",
                            "ok": true,
                            "host": host,
                            "hosts": hosts,
                        })
                    }
                    Err(err) => error_result(err),
                }
            }
            ControlOp::Remove { instance_id } => {
                let trimmed = instance_id.trim();
                if trimmed.is_empty() {
                    return error_result("Missing instanceId".to_owned());
                }
                match self.remove_instance(trimmed) {
                    Ok(removed) => {
                        let hosts = self.list_summaries(false, false).await;
                        json!({
                            "type": "machine/git-host-control",
                            "ok": true,
                            "removed": removed,
                            "hosts": hosts,
                        })
                    }
                    Err(err) => error_result(err),
                }
            }
            ControlOp::Test { instance_id, input } => match (instance_id, input) {
                (None, Some(mut raw_input)) => {
                    let Some(normalized) = normalize_user_git_host_url(&raw_input.base_url) else {
                        return error_result(format!(
                            "Invalid Git host URL: {}",
                            raw_input.base_url
                        ));
                    };
                    raw_input.base_url = normalized;
                    let result = self.test_connection_input(&raw_input).await;
                    json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "testResult": to_rpc_test_result(&result),
                    })
                }
                (Some(id), None) => {
                    let trimmed = id.trim();
                    if trimmed.is_empty() {
                        return error_result("Missing instanceId".to_owned());
                    }
                    let Some(result) = self.probe_stored_instance(trimmed).await else {
                        return error_result(format!("Git host instance not found: {trimmed}"));
                    };
                    let hosts = self.list_summaries(false, false).await;
                    json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "testResult": to_rpc_test_result(&result),
                        "hosts": hosts,
                    })
                }
                _ => error_result(
                    "Invalid test operation: provide either instanceId or input".to_owned(),
                ),
            },
            ControlOp::ListRepos {
                instance_id,
                query,
                page,
                per_page,
            } => {
                self.handle_list_repos(instance_id.as_deref(), query.as_deref(), page, per_page)
                    .await
            }
            ControlOp::ListBranches {
                remote_repo,
                query,
                page,
                per_page,
            } => {
                let Some((instance, repo_path)) = self.validate_gitlab_ref(&remote_repo) else {
                    return error_result(format!(
                        "Invalid GitLab repository reference: {}/{}",
                        remote_repo.base_url, remote_repo.repo_path
                    ));
                };
                let Some((token, _)) = self.resolve_gitlab_cred(&instance).await else {
                    return error_result(missing_cred_msg(&instance.base_url));
                };
                match list_gitlab_branches(
                    &self.transport,
                    &instance,
                    &token,
                    &repo_path,
                    query.as_deref(),
                    page,
                    per_page,
                )
                .await
                {
                    Ok(branches) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "branches": branches,
                    }),
                    Err(err) => self.handle_gitlab_http_err(&instance.id, &token, err),
                }
            }
            ControlOp::MrGetDetails {
                remote_repo,
                mr_number,
            } => {
                if mr_number == 0 {
                    return error_result("Invalid mrNumber".to_owned());
                }
                let Some((instance, repo_path)) = self.validate_gitlab_ref(&remote_repo) else {
                    return error_result(format!(
                        "Invalid GitLab repository reference: {}",
                        remote_repo.base_url
                    ));
                };
                let Some((token, viewer_id)) = self.resolve_gitlab_cred(&instance).await else {
                    return error_result(missing_cred_msg(&instance.base_url));
                };
                match fetch_gitlab_mr_details(
                    &self.transport,
                    &instance,
                    &token,
                    viewer_id.as_deref(),
                    &repo_path,
                    mr_number,
                )
                .await
                {
                    Ok(mr_details) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "mrDetails": mr_details,
                    }),
                    Err(err) => self.handle_gitlab_http_err(&instance.id, &token, err),
                }
            }
            ControlOp::MrGetChanges {
                remote_repo,
                mr_number,
                selection,
            } => {
                if mr_number == 0 {
                    return error_result("Invalid mrNumber".to_owned());
                }
                let Some((instance, repo_path)) = self.validate_gitlab_ref(&remote_repo) else {
                    return error_result(format!(
                        "Invalid GitLab repository reference: {}",
                        remote_repo.base_url
                    ));
                };
                let Some((token, _)) = self.resolve_gitlab_cred(&instance).await else {
                    return error_result(missing_cred_msg(&instance.base_url));
                };
                match fetch_gitlab_mr_changes(
                    &self.transport,
                    &instance,
                    &token,
                    &repo_path,
                    mr_number,
                    selection,
                )
                .await
                {
                    Ok(mr_changes) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "mrChanges": mr_changes,
                    }),
                    Err(err) => self.handle_gitlab_http_err(&instance.id, &token, err),
                }
            }
            ControlOp::MrGetFileContent {
                remote_repo,
                path,
                previous_path,
                base_sha,
                head_sha,
                status,
            } => {
                let Some((instance, repo_path)) = self.validate_gitlab_ref(&remote_repo) else {
                    return error_result(format!(
                        "Invalid GitLab repository reference: {}",
                        remote_repo.base_url
                    ));
                };
                let Some((token, _)) = self.resolve_gitlab_cred(&instance).await else {
                    return error_result(missing_cred_msg(&instance.base_url));
                };
                let mr_file_content = fetch_gitlab_file_pair(
                    &self.transport,
                    &instance,
                    &token,
                    &repo_path,
                    &path,
                    previous_path.as_deref(),
                    &base_sha,
                    &head_sha,
                    &status,
                )
                .await;
                json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "mrFileContent": mr_file_content,
                })
            }
            ControlOp::MrAction {
                remote_repo,
                mr_number,
                mr_action,
            } => {
                if mr_number == 0 {
                    return error_result("Invalid mrNumber".to_owned());
                }
                let Some((instance, repo_path)) = self.validate_gitlab_ref(&remote_repo) else {
                    return error_result(format!(
                        "Invalid GitLab repository reference: {}",
                        remote_repo.base_url
                    ));
                };
                let Some((token, _)) = self.resolve_gitlab_cred(&instance).await else {
                    return error_result(missing_cred_msg(&instance.base_url));
                };
                match perform_gitlab_mr_action(
                    &self.transport,
                    &instance,
                    &token,
                    &repo_path,
                    mr_number,
                    mr_action,
                )
                .await
                {
                    Ok(res) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "mrAction": res,
                    }),
                    Err(err) => self.handle_gitlab_http_err(&instance.id, &token, err),
                }
            }
            ControlOp::ListGithubPrs {
                repo_full_name,
                states,
                limit,
            } => {
                self.handle_list_github_prs(
                    &repo_full_name,
                    states.as_deref(),
                    limit,
                    allow_machine_owner_github_credentials,
                )
                .await
            }
            ControlOp::GithubPrGetDetails {
                repo_full_name,
                pr_number,
            } => {
                self.handle_github_pr_get_details(
                    &repo_full_name,
                    pr_number,
                    allow_machine_owner_github_credentials,
                )
                .await
            }
            ControlOp::GithubPrGetChanges {
                repo_full_name,
                pr_number,
                base_ref,
                base_sha,
                head_sha,
                selection,
            } => {
                self.handle_github_pr_get_changes(
                    &repo_full_name,
                    pr_number,
                    &base_ref,
                    base_sha.as_deref(),
                    &head_sha,
                    selection.as_ref(),
                    allow_machine_owner_github_credentials,
                )
                .await
            }
            ControlOp::GithubPrGetFileContent {
                repo_full_name,
                path,
                previous_path,
                base_sha,
                head_sha,
                status,
            } => {
                self.handle_github_pr_get_file_content(
                    &repo_full_name,
                    &path,
                    previous_path.as_deref(),
                    &base_sha,
                    &head_sha,
                    &status,
                    allow_machine_owner_github_credentials,
                )
                .await
            }
            ControlOp::ListGitlabMrs {
                remote_repo,
                states,
                limit,
            } => {
                self.handle_list_gitlab_mrs(&remote_repo, states.as_deref(), limit)
                    .await
            }
        }
    }

    fn resolve_gitlab_instance(&self, base_url: &str) -> Option<GitLabInstanceConfig> {
        let normalized = normalize_git_host_base_url(base_url)?;
        if let Some(stored) = self
            .store
            .find_by_base_url(GitHostKind::Gitlab, &normalized)
        {
            return Some(stored.config);
        }
        let id = derive_git_host_instance_id(GitHostKind::Gitlab, &normalized)?;
        Some(GitLabInstanceConfig {
            id,
            kind: GitHostKind::Gitlab,
            display_name: if normalized == DEFAULT_GITLAB_BASE_URL {
                Some("GitLab".to_owned())
            } else {
                None
            },
            base_url: normalized,
            ssh_hosts: None,
            auth_mode: GitHostAuthMode::Auto,
            env_var: None,
            tls: None,
        })
    }

    fn validate_gitlab_ref(
        &self,
        remote: &GitLabRepoRefInput,
    ) -> Option<(GitLabInstanceConfig, String)> {
        if remote.provider != "gitlab" {
            return None;
        }
        let instance = self.resolve_gitlab_instance(&remote.base_url)?;
        let segs = normalize_repo_path_segments(&remote.repo_path)?;
        Some((instance, segs.join("/")))
    }

    async fn resolve_gitlab_cred(
        &self,
        instance: &GitLabInstanceConfig,
    ) -> Option<(String, Option<String>)> {
        let token = self.store.resolve_raw_token(instance).await?;
        let now = self.clock.now_epoch_ms().as_u64();
        {
            let guard = self.viewer_cache.lock();
            if let Some(cached) = guard.get(&instance.id)
                && cached.token == token
                && now.saturating_sub(cached.at_ms) < VIEWER_CACHE_TTL_MS
            {
                return Some((token, cached.user_id.clone()));
            }
        }
        let user_id = match self.transport.fetch_viewer(instance, &token, None).await {
            ViewerFetchOutcome::Ok(info) => Some(info.id),
            ViewerFetchOutcome::Err { .. } => None,
        };
        self.viewer_cache.lock().insert(
            instance.id.clone(),
            CachedViewer {
                token: token.clone(),
                user_id: user_id.clone(),
                at_ms: now,
            },
        );
        Some((token, user_id))
    }

    fn invalidate_gitlab_cred(&self, instance_id: &str) {
        self.store.invalidate_credential(instance_id);
        self.viewer_cache.lock().remove(instance_id);
    }

    fn handle_gitlab_http_err(
        &self,
        instance_id: &str,
        token: &str,
        err: GitLabHttpError,
    ) -> Value {
        if err.status == 401 {
            self.invalidate_gitlab_cred(instance_id);
        }
        error_result(sanitize_secret_error(&err.message, Some(token)))
    }

    async fn handle_list_repos(
        &self,
        instance_id: Option<&str>,
        query: Option<&str>,
        page: Option<u32>,
        per_page: Option<u32>,
    ) -> Value {
        let entries = self.store.list_entries(false);
        let candidates: Vec<StoredGitHostEntry> = match instance_id {
            Some(id) => entries
                .iter()
                .filter(|e| e.config.id == id)
                .cloned()
                .collect(),
            None => entries
                .iter()
                .filter(|e| {
                    matches!(
                        e.source,
                        GitHostInstanceSource::Manual | GitHostInstanceSource::Cli
                    ) || e.has_token
                })
                .cloned()
                .collect(),
        };
        let targets = if candidates.is_empty() && instance_id.is_none() {
            entries
        } else {
            candidates
        };
        if let Some(id) = instance_id
            && targets.is_empty()
        {
            return error_result(format!("GitLab host instance not found: {id}"));
        }
        let mut all_repos = Vec::new();
        let mut next_page = None;
        for entry in targets {
            let Some((token, _)) = self.resolve_gitlab_cred(&entry.config).await else {
                continue;
            };
            match list_gitlab_projects(
                &self.transport,
                &entry.config,
                &token,
                query,
                page,
                per_page,
            )
            .await
            {
                Ok((repos, np)) => {
                    all_repos.extend(repos);
                    if instance_id.is_some() && np.is_some() {
                        next_page = np;
                    }
                }
                Err(err) => {
                    if err.status == 401 {
                        self.invalidate_gitlab_cred(&entry.config.id);
                    }
                    if instance_id.is_some() {
                        return error_result(sanitize_secret_error(&err.message, Some(&token)));
                    }
                }
            }
        }
        all_repos.sort_by(|a, b| {
            let b_act = b
                .get("lastActivityAt")
                .and_then(Value::as_str)
                .unwrap_or("");
            let a_act = a
                .get("lastActivityAt")
                .and_then(Value::as_str)
                .unwrap_or("");
            b_act.cmp(a_act)
        });
        let mut out = serde_json::Map::new();
        out.insert("type".into(), json!("machine/git-host-control"));
        out.insert("ok".into(), json!(true));
        out.insert("repos".into(), Value::Array(all_repos));
        if let Some(np) = next_page {
            out.insert("nextPage".into(), json!(np));
        }
        Value::Object(out)
    }

    async fn resolve_gh_token(&self, force_refresh: bool) -> GhTokenHarvest {
        #[cfg(test)]
        if let Some(ref over) = self.gh_token_override {
            return over.clone();
        }
        let now = self.clock.now_epoch_ms().as_u64();
        if !force_refresh
            && let Some(cached) = self.gh_harvest_cache.lock().clone()
            && cached.expires_at_ms > now
        {
            return cached.result;
        }
        let result = harvest_local_gh_token().await;
        let ttl = match result {
            GhTokenHarvest::Token(_) => GH_TOKEN_CACHE_TTL_MS,
            _ => GH_UNAVAILABLE_CACHE_TTL_MS,
        };
        *self.gh_harvest_cache.lock() = Some(CachedGhHarvest {
            result: result.clone(),
            expires_at_ms: self.clock.now_epoch_ms().as_u64().saturating_add(ttl),
        });
        result
    }

    async fn handle_list_github_prs(
        &self,
        repo_full_name: &str,
        states: Option<&str>,
        limit: Option<u32>,
        allow_machine_owner_github_credentials: bool,
    ) -> Value {
        if !allow_machine_owner_github_credentials {
            return error_result("Verified machine owner required".to_owned());
        }
        if !is_valid_github_repo_full_name(repo_full_name) {
            return error_result(format!("Invalid GitHub repository path: {repo_full_name}"));
        }
        let token = match self.resolve_gh_token(false).await {
            GhTokenHarvest::Token(t) => t,
            GhTokenHarvest::GhMissing => {
                return json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "pullRequests": [],
                    "pullRequestsUnavailableReason": "gh_missing",
                });
            }
            GhTokenHarvest::GhNotAuthenticated => {
                return json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "pullRequests": [],
                    "pullRequestsUnavailableReason": "gh_not_authenticated",
                });
            }
        };
        #[cfg(test)]
        let endpoint = self.gh_graphql_override.as_deref();
        #[cfg(not(test))]
        let endpoint: Option<&str> = None;

        match fetch_github_repo_pull_requests(&token, repo_full_name, states, limit, endpoint).await
        {
            Ok(prs) => json!({
                "type": "machine/git-host-control",
                "ok": true,
                "pullRequests": prs,
            }),
            Err(GitHubPrFetchError::Auth) => {
                *self.gh_harvest_cache.lock() = None;
                let refreshed = match self.resolve_gh_token(true).await {
                    GhTokenHarvest::Token(t) => t,
                    GhTokenHarvest::GhMissing => {
                        return json!({
                            "type": "machine/git-host-control",
                            "ok": true,
                            "pullRequests": [],
                            "pullRequestsUnavailableReason": "gh_missing",
                        });
                    }
                    GhTokenHarvest::GhNotAuthenticated => {
                        return json!({
                            "type": "machine/git-host-control",
                            "ok": true,
                            "pullRequests": [],
                            "pullRequestsUnavailableReason": "gh_not_authenticated",
                        });
                    }
                };
                match fetch_github_repo_pull_requests(
                    &refreshed,
                    repo_full_name,
                    states,
                    limit,
                    endpoint,
                )
                .await
                {
                    Ok(prs) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "pullRequests": prs,
                    }),
                    Err(GitHubPrFetchError::Auth) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "pullRequests": [],
                        "pullRequestsUnavailableReason": "gh_not_authenticated",
                    }),
                    Err(GitHubPrFetchError::PermissionDenied) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "pullRequests": [],
                        "pullRequestsUnavailableReason": "permission_denied",
                    }),
                    Err(GitHubPrFetchError::Other(msg)) => error_result(msg),
                }
            }
            Err(GitHubPrFetchError::PermissionDenied) => json!({
                "type": "machine/git-host-control",
                "ok": true,
                "pullRequests": [],
                "pullRequestsUnavailableReason": "permission_denied",
            }),
            Err(GitHubPrFetchError::Other(msg)) => error_result(msg),
        }
    }

    async fn handle_github_pr_get_details(
        &self,
        repo_full_name: &str,
        pr_number: u64,
        allow_machine_owner_github_credentials: bool,
    ) -> Value {
        if !allow_machine_owner_github_credentials {
            return error_result("Verified machine owner required".to_owned());
        }
        if pr_number == 0 || !is_valid_github_repo_full_name(repo_full_name) {
            return error_result(format!(
                "Invalid GitHub pull request target: {repo_full_name}#{pr_number}"
            ));
        }
        #[cfg(test)]
        let rest_base = self.gh_rest_base_override.as_deref();
        #[cfg(not(test))]
        let rest_base: Option<&str> = None;

        self.run_owner_github_read(
            |token| async move {
                fetch_github_pr_details(&token, repo_full_name, pr_number, rest_base).await
            },
            "mrDetails",
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_github_pr_get_changes(
        &self,
        repo_full_name: &str,
        pr_number: u64,
        base_ref: &str,
        base_sha: Option<&str>,
        head_sha: &str,
        selection: Option<&GitHostMrCommitSelection>,
        allow_machine_owner_github_credentials: bool,
    ) -> Value {
        if !allow_machine_owner_github_credentials {
            return error_result("Verified machine owner required".to_owned());
        }
        if pr_number == 0 || !is_valid_github_repo_full_name(repo_full_name) {
            return error_result(format!(
                "Invalid GitHub pull request target: {repo_full_name}#{pr_number}"
            ));
        }
        #[cfg(test)]
        let rest_base = self.gh_rest_base_override.as_deref();
        #[cfg(not(test))]
        let rest_base: Option<&str> = None;

        self.run_owner_github_read(
            |token| async move {
                fetch_github_pr_changes(
                    &token,
                    GitHubPrChangesRequest {
                        repo_full_name,
                        pr_number,
                        base_ref,
                        base_sha,
                        head_sha,
                        selection,
                        rest_base_override: rest_base,
                    },
                )
                .await
            },
            "mrChanges",
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_github_pr_get_file_content(
        &self,
        repo_full_name: &str,
        path: &str,
        previous_path: Option<&str>,
        base_sha: &str,
        head_sha: &str,
        status: &str,
        allow_machine_owner_github_credentials: bool,
    ) -> Value {
        if !allow_machine_owner_github_credentials {
            return error_result("Verified machine owner required".to_owned());
        }
        if !is_valid_github_repo_full_name(repo_full_name) {
            return error_result(format!("Invalid GitHub repository path: {repo_full_name}"));
        }
        #[cfg(test)]
        let rest_base = self.gh_rest_base_override.as_deref();
        #[cfg(not(test))]
        let rest_base: Option<&str> = None;

        self.run_owner_github_read(
            |token| async move {
                fetch_github_pr_file_content(
                    &token,
                    GitHubPrFileContentRequest {
                        repo_full_name,
                        path,
                        previous_path,
                        base_sha,
                        head_sha,
                        status,
                        rest_base_override: rest_base,
                    },
                )
                .await
            },
            "mrFileContent",
        )
        .await
    }

    async fn run_owner_github_read<F, Fut>(&self, fetch: F, result_field: &str) -> Value
    where
        F: Fn(String) -> Fut,
        Fut: std::future::Future<Output = Result<Value, GitHubPrFetchError>>,
    {
        let token = match self.resolve_gh_token(false).await {
            GhTokenHarvest::Token(t) => t,
            GhTokenHarvest::GhMissing => {
                return json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "pullRequestsUnavailableReason": "gh_missing",
                });
            }
            GhTokenHarvest::GhNotAuthenticated => {
                return json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "pullRequestsUnavailableReason": "gh_not_authenticated",
                });
            }
        };
        match fetch(token).await {
            Ok(payload) => json!({
                "type": "machine/git-host-control",
                "ok": true,
                result_field: payload,
            }),
            Err(GitHubPrFetchError::Auth) => {
                *self.gh_harvest_cache.lock() = None;
                let refreshed = match self.resolve_gh_token(true).await {
                    GhTokenHarvest::Token(t) => t,
                    GhTokenHarvest::GhMissing => {
                        return json!({
                            "type": "machine/git-host-control",
                            "ok": true,
                            "pullRequestsUnavailableReason": "gh_missing",
                        });
                    }
                    GhTokenHarvest::GhNotAuthenticated => {
                        return json!({
                            "type": "machine/git-host-control",
                            "ok": true,
                            "pullRequestsUnavailableReason": "gh_not_authenticated",
                        });
                    }
                };
                match fetch(refreshed).await {
                    Ok(payload) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        result_field: payload,
                    }),
                    Err(GitHubPrFetchError::Auth) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "pullRequestsUnavailableReason": "gh_not_authenticated",
                    }),
                    Err(GitHubPrFetchError::PermissionDenied) => json!({
                        "type": "machine/git-host-control",
                        "ok": true,
                        "pullRequestsUnavailableReason": "permission_denied",
                    }),
                    Err(GitHubPrFetchError::Other(msg)) => error_result(msg),
                }
            }
            Err(GitHubPrFetchError::PermissionDenied) => json!({
                "type": "machine/git-host-control",
                "ok": true,
                "pullRequestsUnavailableReason": "permission_denied",
            }),
            Err(GitHubPrFetchError::Other(msg)) => error_result(msg),
        }
    }

    async fn handle_list_gitlab_mrs(
        &self,
        remote_repo: &GitLabRepoRefInput,
        states: Option<&str>,
        limit: Option<u32>,
    ) -> Value {
        let Some((instance, repo_path)) = self.validate_gitlab_ref(remote_repo) else {
            return error_result(format!("Invalid GitLab host URL: {}", remote_repo.base_url));
        };
        let Some((token, _)) = self.resolve_gitlab_cred(&instance).await else {
            let configured = self
                .store
                .find_by_base_url(GitHostKind::Gitlab, &instance.base_url)
                .is_some();
            return json!({
                "type": "machine/git-host-control",
                "ok": true,
                "pullRequests": [],
                "pullRequestsUnavailableReason": if configured {
                    "gitlab_unauthenticated"
                } else {
                    "gitlab_unconfigured"
                },
            });
        };
        match list_gitlab_merge_requests(
            &self.transport,
            &instance,
            &token,
            &repo_path,
            states,
            limit,
        )
        .await
        {
            Ok(prs) => json!({
                "type": "machine/git-host-control",
                "ok": true,
                "pullRequests": prs,
            }),
            Err(err) if err.status == 401 => {
                self.invalidate_gitlab_cred(&instance.id);
                json!({
                    "type": "machine/git-host-control",
                    "ok": true,
                    "pullRequests": [],
                    "pullRequestsUnavailableReason": "gitlab_unauthenticated",
                })
            }
            Err(err) if err.status == 403 || err.status == 404 => json!({
                "type": "machine/git-host-control",
                "ok": true,
                "pullRequests": [],
                "pullRequestsUnavailableReason": "permission_denied",
            }),
            Err(err) => error_result(sanitize_secret_error(&err.message, Some(&token))),
        }
    }
}

fn missing_cred_msg(base_url: &str) -> String {
    format!(
        "No GitLab credentials configured on this machine for {base_url}. Add a Personal Access Token in Settings → Git integrations."
    )
}

fn is_valid_github_repo_full_name(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 3 || trimmed.len() > 256 {
        return false;
    }
    let Some((owner, repo)) = trimmed.split_once('/') else {
        return false;
    };
    if repo.contains('/') || owner.is_empty() || repo.is_empty() {
        return false;
    }
    if matches!(owner, "." | "..") || matches!(repo, "." | "..") {
        return false;
    }
    let ok = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    ok(owner) && ok(repo)
}

fn error_result(error: String) -> Value {
    json!({
        "type": "machine/git-host-control",
        "ok": false,
        "error": error,
    })
}

fn to_rpc_test_result(result: &GitLabConnectionTestResult) -> GitHostConnectionTestResult {
    match result {
        GitLabConnectionTestResult::Connected {
            account,
            server_version,
            graphql_supported,
            ..
        } => GitHostConnectionTestResult {
            ok: true,
            status: GitHostConnectionStatus::Connected,
            account: Some(account.clone()),
            server_version: server_version.clone(),
            graphql_supported: Some(*graphql_supported),
            error: None,
        },
        GitLabConnectionTestResult::Unauthenticated {
            server_version,
            error,
            ..
        } => GitHostConnectionTestResult {
            ok: false,
            status: GitHostConnectionStatus::Unauthenticated,
            account: None,
            server_version: server_version.clone(),
            graphql_supported: None,
            error: Some(error.clone()),
        },
        GitLabConnectionTestResult::Unreachable {
            server_version,
            error,
            ..
        } => GitHostConnectionTestResult {
            ok: false,
            status: GitHostConnectionStatus::Unreachable,
            account: None,
            server_version: server_version.clone(),
            graphql_supported: None,
            error: Some(error.clone()),
        },
    }
}
