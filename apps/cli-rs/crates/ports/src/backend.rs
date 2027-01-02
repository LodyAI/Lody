#![forbid(unsafe_code)]

use crate::error::{PortError, PortErrorKind, PortResult};
use crate::identity::{
    CapabilitySet, LocalProjectId, MachineId, ProfileId, SessionId, UserId, WorkspaceId,
};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const CANONICAL_LODY_CLOUD_ORIGIN: &str = "https://lody.ai";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AuthMethodDescriptor {
    OidcDevicePkce {
        client_id: String,
        scopes: Vec<String>,
    },
    BrowserTokenExchange,
    PersonalAccessToken,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IrohRelaySet {
    pub urls: Vec<String>,
    pub bearer_token: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WellKnownDiscoveryDocument {
    pub schema_version: u32,
    pub instance_id: String,
    pub control_api_url: String,
    pub auth_issuer_url: String,
    #[serde(default)]
    pub site_origin: Option<String>,
    pub auth_methods: Vec<AuthMethodDescriptor>,
    pub streams_sync_url: Option<String>,
    pub blob_service_url: Option<String>,
    pub artifact_mirror_url: Option<String>,
    pub preview_tunnel_url: Option<String>,
    pub iroh_relays: Option<IrohRelaySet>,
    pub capabilities: CapabilitySet,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackendNetworkPolicy {
    pub custom_ca_bundle_path: Option<PathBuf>,
    pub https_proxy: Option<String>,
    pub no_proxy: Vec<String>,
    pub connect_timeout_ms: Option<u64>,
}

fn normalize_url_origin(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    let Some(scheme_sep) = trimmed.find("://") else {
        return trimmed.to_ascii_lowercase();
    };
    let scheme = &trimmed[..scheme_sep].to_ascii_lowercase();
    let after_scheme = &trimmed[scheme_sep + 3..];
    let host_port = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or(after_scheme)
        .to_ascii_lowercase();
    format!("{scheme}://{host_port}")
}

pub fn derive_recovery_service_locator(server_origin: &str, site_origin: Option<&str>) -> String {
    let candidate = site_origin
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(server_origin);
    let normalized = normalize_url_origin(candidate);
    let host = normalized
        .split("://")
        .nth(1)
        .unwrap_or(&normalized)
        .split(':')
        .next()
        .unwrap_or("");
    if host == "lody.ai" || host.ends_with(".lody.ai") {
        CANONICAL_LODY_CLOUD_ORIGIN.to_string()
    } else {
        normalized
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackendProfile {
    pub profile_id: ProfileId,
    pub server_origin: String,
    pub discovery: WellKnownDiscoveryDocument,
    pub network: BackendNetworkPolicy,
}

impl BackendProfile {
    pub fn isolated_data_dir(&self, base_data_dir: &Path) -> PathBuf {
        base_data_dir.join("profiles").join(&self.profile_id.0)
    }

    pub fn recovery_service_locator(&self) -> String {
        derive_recovery_service_locator(&self.server_origin, self.discovery.site_origin.as_deref())
    }

    pub fn verify_recovery_vault_locator(&self, vault_locator: &str) -> PortResult<()> {
        let expected = self.recovery_service_locator();
        let actual = normalize_url_origin(vault_locator);
        if actual != expected {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "e2ee_recovery_authentication: locator-mismatch (expected {expected}, got {actual})"
                ),
            ));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MachineAccessCheck {
    pub workspace_id: WorkspaceId,
    pub requester_user_id: UserId,
    pub machine_id: Option<MachineId>,
    pub local_project_id: Option<LocalProjectId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum MachineAccessDecision {
    Allowed,
    Denied { reason: String },
}

/// Request payload for ensuring a target Lody Cloud Machine is awake before
/// remote dispatch or delegated turn completion delivery.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloudMachineWakeRequest {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub requester_user_id: Option<UserId>,
    pub local_project_id: Option<LocalProjectId>,
    pub caller_observed_offline: bool,
}

/// Outcome of a control-plane Cloud Machine wake request (`cloudMachines:ensureAwakeForCli`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CloudMachineWakeDecision {
    NotCloudMachine,
    CloudMachine {
        wakeable: bool,
        wake_scheduled: bool,
        lifecycle_state: String,
        power_state: String,
    },
}

const MAX_STREAMS_SHARD_HOST_SUFFIX_LEN: usize = 253;
const MAX_STREAMS_ROUTE_CANDIDATES: usize = 8;
const MAX_STREAMS_ROUTE_CANDIDATE_LEN: usize = 32;

/// Validates a bare DNS shard host suffix (dot-separated ASCII labels, no scheme/port/path),
/// matching TS `normalizeLoroStreamsShardHostSuffix`.
#[must_use]
pub fn normalize_streams_shard_host_suffix(value: &str) -> Option<String> {
    let trimmed = value.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.len() > MAX_STREAMS_SHARD_HOST_SUFFIX_LEN {
        return None;
    }
    let mut labels = trimmed.split('.');
    let mut count = 0usize;
    for label in &mut labels {
        count += 1;
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        let bytes = label.as_bytes();
        if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
            return None;
        }
        if !bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        {
            return None;
        }
    }
    (count >= 2).then_some(trimmed)
}

/// Normalizes server-supplied Streams `routeCandidates` (bounded count & length, matching TS
/// `LoroStreamsTokenResponseSchema.routeCandidates`). Unknown route names are preserved as
/// sanitized strings so callers can ignore unsupported ones cleanly.
#[must_use]
pub fn sanitize_streams_route_candidates(raw: Option<Vec<String>>) -> Vec<String> {
    let Some(items) = raw else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items.into_iter().take(MAX_STREAMS_ROUTE_CANDIDATES) {
        let trimmed = item.trim();
        if trimmed.is_empty() || trimmed.len() > MAX_STREAMS_ROUTE_CANDIDATE_LEN {
            continue;
        }
        if !out.iter().any(|existing: &String| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StreamsSyncToken {
    pub token: String,
    pub sync_url: String,
    pub expires_at_epoch_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shard_host_suffix: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub route_candidates: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudScheduleRequesterCheck {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub requester_user_id: Option<UserId>,
    pub local_project_id: Option<LocalProjectId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudScheduleAlarmUpsertRequest {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub schedule_id: String,
    pub enabled: bool,
    pub trigger: serde_json::Value,
    pub active_from: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudScheduleAlarmUpsertResult {
    pub synced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_wake_at: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudScheduleAlarmDeleteRequest {
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub schedule_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceUserProfile {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_login: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_account_id: Option<String>,
}

/// Result of a per-command managed GitHub credential candidate lookup.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GithubCredentialCandidate {
    Available {
        token: String,
        token_source: String,
        expires_at_ms: Option<u64>,
    },
    Unavailable {
        reason: String,
    },
    RepoNotLinked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudScheduleAlarmDeleteResult {
    pub deleted: bool,
}

pub trait ControlPlanePort: Send + Sync {
    fn verify_machine_access(
        &self,
        check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision>;
    /// Verifies delegated machine access for both the host's authenticated token user and
    /// `check.requester_user_id` (fail-closed when unimplemented).
    fn verify_delegated_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Err(PortError::capability_unavailable("delegatedMachineAccess"))
    }
    /// Verifies that the active human CLI token can request execution on a managed cloud machine.
    fn verify_cloud_schedule_requester(
        &self,
        _check: &CloudScheduleRequesterCheck,
    ) -> PortResult<MachineAccessDecision> {
        Err(PortError::capability_unavailable("managedCloudSchedules"))
    }
    /// Upserts or pauses the managed cloud wake alarm before writing local schedule state.
    fn upsert_cloud_schedule_alarm(
        &self,
        _request: &CloudScheduleAlarmUpsertRequest,
    ) -> PortResult<CloudScheduleAlarmUpsertResult> {
        Err(PortError::capability_unavailable("managedCloudSchedules"))
    }
    /// Deletes the managed cloud wake alarm when deleting or reassigning away from a cloud machine.
    fn delete_cloud_schedule_alarm(
        &self,
        _request: &CloudScheduleAlarmDeleteRequest,
    ) -> PortResult<CloudScheduleAlarmDeleteResult> {
        Err(PortError::capability_unavailable("managedCloudSchedules"))
    }
    fn register_machine(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
    ) -> PortResult<()>;
    fn mint_streams_sync_token(&self, workspace_id: &WorkspaceId) -> PortResult<StreamsSyncToken>;
    /// Requests a per-command managed GitHub credential candidate (`personal` or `app`).
    #[allow(clippy::too_many_arguments)]
    fn issue_github_credential_candidate(
        &self,
        _workspace_id: &WorkspaceId,
        _repo_full_name: &str,
        _requester_user_id: &UserId,
        _machine_id: &MachineId,
        _credential_source: &str,
        _invalidated_personal_token: Option<&str>,
    ) -> PortResult<GithubCredentialCandidate> {
        Err(PortError::capability_unavailable("scm_integration"))
    }
    /// Resolves a workspace member's profile (name, email, GitHub login/account ID) for commit identity.
    fn resolve_workspace_user_profile(
        &self,
        _workspace_id: &WorkspaceId,
        _user_id: &UserId,
    ) -> PortResult<Option<WorkspaceUserProfile>> {
        Ok(None)
    }
    fn verify_session_history_read(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        session_id: &SessionId,
        request_token: &str,
    ) -> PortResult<bool>;
    /// Verifies a signed preview-control intent via `{auth_base_url}/api/session-preview/verify`.
    fn verify_session_preview_control(
        &self,
        _input: &serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        Err(PortError::capability_unavailable("remotePreview"))
    }
    /// Reports whether a locally verifiable login credential is active without forcing
    /// network discovery I/O (`None` when unspecified by the backend adapter).
    fn has_authenticated_session(&self) -> Option<bool> {
        None
    }
    /// Returns the locally cached authenticated login account user ID without network I/O,
    /// or `None` when unknown / unauthenticated.
    fn cached_authenticated_user_id(&self) -> Option<UserId> {
        None
    }
    /// Returns the currently authenticated login account user ID from the control-plane
    /// backend, or `Ok(None)` when logged out / unauthenticated.
    fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
        Ok(None)
    }
    /// Ensures a target Lody Cloud Machine is awake before remote dispatch or
    /// delegated completion delivery. Defaults to [`CloudMachineWakeDecision::NotCloudMachine`]
    /// for backends that do not manage Cloud Machines.
    fn ensure_cloud_machine_awake(
        &self,
        _request: &CloudMachineWakeRequest,
    ) -> PortResult<CloudMachineWakeDecision> {
        Ok(CloudMachineWakeDecision::NotCloudMachine)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "vendor", rename_all = "snake_case")]
pub enum ScmProviderKind {
    GitHubCloud,
    GitHubEnterprise { base_url: String },
    GitLab { base_url: String },
    Gitea { base_url: String },
    GenericGit,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScmRepoCredential {
    pub provider: ScmProviderKind,
    pub token: String,
    pub source: String,
}

/// Typed rejection code from `github:getOperationAccessTokenByRepoNameForCli`,
/// matching TS `GitHubTokenErrorCode` without message-string parsing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ManagedGithubTokenErrorCode {
    Unauthorized,
    NotAMember,
    RepoNotLinked,
    RepoNotAuthorized,
    InstallationNotFound,
    PersonalUnavailable,
    TokenGenerationFailed,
    Transient,
}

/// Memory-only managed GitHub poll token with zeroized drop and redacted `Debug`.
#[derive(Clone, PartialEq, Eq)]
pub struct ManagedGithubToken {
    token: zeroize::Zeroizing<String>,
    pub expires_at_ms: Option<u64>,
    pub token_source: String,
    pub rate_limit_scope: Option<String>,
}

impl ManagedGithubToken {
    pub fn new(
        token: String,
        expires_at_ms: Option<u64>,
        token_source: String,
        rate_limit_scope: Option<String>,
    ) -> Self {
        Self {
            token: zeroize::Zeroizing::new(token),
            expires_at_ms,
            token_source,
            rate_limit_scope,
        }
    }

    pub fn token(&self) -> &str {
        &self.token
    }
}

impl std::fmt::Debug for ManagedGithubToken {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ManagedGithubToken")
            .field("token", &"[REDACTED]")
            .field("expires_at_ms", &self.expires_at_ms)
            .field("token_source", &self.token_source)
            .field("rate_limit_scope", &self.rate_limit_scope)
            .finish()
    }
}

/// Outcome of a cloud-managed GitHub poll token request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagedGithubTokenOutcome {
    Issued(ManagedGithubToken),
    Rejected {
        code: ManagedGithubTokenErrorCode,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullRequestAssociation {
    pub workspace_id: WorkspaceId,
    pub session_id: SessionId,
    pub repo_full_name: String,
    pub pr_number: u64,
    pub pr_url: String,
    pub branch: String,
    pub status: String,
}

pub trait ScmProviderPort: Send + Sync {
    fn provider_kind(&self) -> &ScmProviderKind;
    fn issue_repo_write_token(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester: &UserId,
        machine_id: &MachineId,
    ) -> PortResult<ScmRepoCredential>;
    fn issue_managed_github_poll_token(
        &self,
        workspace_id: &WorkspaceId,
        repo_full_name: &str,
        requester: &UserId,
        machine_id: &MachineId,
        _invalidated_personal_token: Option<&str>,
    ) -> PortResult<ManagedGithubTokenOutcome> {
        match self.issue_repo_write_token(workspace_id, repo_full_name, requester, machine_id) {
            Ok(cred) => Ok(ManagedGithubTokenOutcome::Issued(ManagedGithubToken::new(
                cred.token,
                None,
                cred.source,
                None,
            ))),
            Err(err)
                if err.kind == PortErrorKind::Unauthorized || err.disposition.is_auth_revoked() =>
            {
                Ok(ManagedGithubTokenOutcome::Rejected {
                    code: ManagedGithubTokenErrorCode::Unauthorized,
                    message: err.message,
                })
            }
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                Ok(ManagedGithubTokenOutcome::Rejected {
                    code: ManagedGithubTokenErrorCode::RepoNotAuthorized,
                    message: err.message,
                })
            }
            Err(err) if err.kind == PortErrorKind::NotFound => {
                Ok(ManagedGithubTokenOutcome::Rejected {
                    code: ManagedGithubTokenErrorCode::RepoNotLinked,
                    message: err.message,
                })
            }
            Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => {
                Ok(ManagedGithubTokenOutcome::Rejected {
                    code: ManagedGithubTokenErrorCode::PersonalUnavailable,
                    message: err.message,
                })
            }
            Err(err) => Err(err),
        }
    }
    fn associate_pull_request(&self, association: &PullRequestAssociation) -> PortResult<bool>;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IceServerConfig {
    pub urls: Vec<String>,
    pub username: Option<String>,
    pub credential: Option<String>,
}

pub trait TunnelProviderPort: Send + Sync {
    fn verify_preview_control(
        &self,
        workspace_id: &WorkspaceId,
        machine_id: &MachineId,
        request_token: &str,
    ) -> PortResult<UserId>;
    fn issue_ice_servers(&self, check: &MachineAccessCheck) -> PortResult<Vec<IceServerConfig>>;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum EntitlementStatus {
    Active,
    GracePeriod { remaining_secs: u64, notice: String },
    ExpiredReadOnly { reason: String },
}

impl EntitlementStatus {
    pub fn allows_remote_collaboration_dispatch(&self) -> bool {
        matches!(self, Self::Active | Self::GracePeriod { .. })
    }

    pub fn allows_local_read_and_export(&self) -> bool {
        true
    }
}

pub trait EntitlementPort: Send + Sync {
    fn workspace_entitlement(&self, workspace_id: &WorkspaceId) -> PortResult<EntitlementStatus>;

    /// Returns true only when the workspace has an active, non-pending paid plan.
    fn allows_large_file_download(&self, _workspace_id: &WorkspaceId) -> PortResult<bool> {
        Ok(false)
    }
}

pub trait E2eeControlPort: Send + Sync {
    fn mint_encrypted_content_token(
        &self,
        workspace_id: &WorkspaceId,
        credential: &str,
    ) -> PortResult<StreamsSyncToken>;
    fn iroh_relays(&self) -> Option<&IrohRelaySet>;
}

/// Workspace-enabled repository visible to the delegated requester.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubRepository {
    pub full_name: String,
    /// The current cloud contract can omit this. Resolve HEAD on the execution host.
    pub default_branch: Option<String>,
}

impl GithubRepository {
    /// Accept only the owner/name form used in project metadata and cache keys.
    pub fn valid_full_name(name: &str) -> bool {
        let Some((owner, repo)) = name.split_once('/') else {
            return false;
        };
        let valid = |part: &str, max| {
            part.len() <= max
                && part
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphanumeric)
                && !part.contains("..")
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
        };
        valid(owner, 39) && !owner.contains("---") && !owner.ends_with('-') && valid(repo, 100)
    }
}

/// Ephemeral checkout credential. Never serialize it or include it in diagnostics.
pub struct GithubReadCredential {
    pub repository: String,
    pub token: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsageReport {
    pub workspace_id: String,
    pub session_id: String,
    pub acp_session_id: String,
    pub user_id: String,
    pub machine_id: String,
    pub cli_type: String,
    pub usage: serde_json::Value,
    pub model_usage: serde_json::Map<String, serde_json::Value>,
}

pub trait UsageReportingPort: Send + Sync {
    fn upsert_session_usage(&self, report: &SessionUsageReport) -> PortResult<bool>;
}

pub trait BackendPort: Send + Sync {
    /// Check membership and the exact enabled repository before preparing a new checkout.
    /// Catalog-only backends retain their existing host Git transport.
    fn authorize_github_checkout(
        &self,
        workspace: &WorkspaceId,
        requester: &UserId,
        repo: &str,
    ) -> PortResult<Option<GithubReadCredential>> {
        if self
            .list_github_repositories(workspace, requester, Some(repo), None)?
            .iter()
            .any(|row| row.full_name.eq_ignore_ascii_case(repo))
        {
            Ok(None)
        } else {
            Err(PortError::new(
                PortErrorKind::Forbidden,
                "GitHub access denied. Enable this repository in the workspace.",
            ))
        }
    }

    /// List enabled repositories in server order. Apply case-insensitive substring
    /// matching before the optional limit. Mixed-project cursors belong to the caller.
    fn list_github_repositories(
        &self,
        _workspace_id: &WorkspaceId,
        _requester: &UserId,
        _query: Option<&str>,
        _limit: Option<usize>,
    ) -> PortResult<Vec<GithubRepository>> {
        Err(PortError::capability_unavailable("githubRepositoryCatalog"))
    }

    /// Lightweight preflight probe for whether GitHub branches exist on origin.
    /// Each entry returns `Some(true)` on 200, `Some(false)` on 404, or `None` when
    /// the backend cannot authoritatively probe GitHub (e.g. offline stub or transient error).
    fn probe_github_branches(
        &self,
        _workspace: &WorkspaceId,
        _requester: &UserId,
        _repo: &str,
        branches: &[&str],
    ) -> PortResult<Vec<Option<bool>>> {
        Ok(vec![None; branches.len()])
    }

    /// The shared `setup` or `cleanup` script configuration of an enabled repository. Only the
    /// worktree script runner may ask; discovery never exposes scripts.
    fn github_worktree_script(
        &self,
        _workspace: &WorkspaceId,
        _requester: &UserId,
        _repo: &str,
        _phase: &str,
    ) -> PortResult<Option<serde_json::Value>> {
        Err(PortError::capability_unavailable("githubRepositoryCatalog"))
    }

    fn profile(&self) -> &BackendProfile;
    fn capabilities(&self) -> &CapabilitySet {
        &self.profile().discovery.capabilities
    }
    fn control_plane(&self) -> &dyn ControlPlanePort;
    fn scm_provider(&self) -> Option<&dyn ScmProviderPort> {
        None
    }
    fn tunnel_provider(&self) -> Option<&dyn TunnelProviderPort> {
        None
    }
    fn entitlement(&self) -> Option<&dyn EntitlementPort> {
        None
    }
    fn e2ee_control(&self) -> Option<&dyn E2eeControlPort> {
        None
    }
    fn cloud_attachment_upload(
        &self,
    ) -> Option<&dyn crate::attachments::CloudAttachmentUploadPort> {
        None
    }
    fn notifications(&self) -> Option<&dyn crate::notifications::CloudNotificationPort> {
        None
    }
    fn usage_reporting(&self) -> Option<&dyn UsageReportingPort> {
        None
    }
}

#[cfg(test)]
mod streams_grant_tests {
    use super::*;

    #[test]
    fn normalizes_streams_shard_host_suffix_matching_ts_contract() {
        assert_eq!(
            normalize_streams_shard_host_suffix("  Streams-Example.Loro.Dev "),
            Some("streams-example.loro.dev".to_string())
        );
        for invalid in [
            "",
            "   ",
            "localhost",
            "https://streams.example.test",
            "streams.example.test/path",
            "streams.example.test:443",
            "-bad.example.test",
            "bad-.example.test",
            "bad..example.test",
            "bad_label.example.test",
        ] {
            assert_eq!(
                normalize_streams_shard_host_suffix(invalid),
                None,
                "expected invalid suffix to be rejected: {invalid:?}"
            );
        }
    }

    #[test]
    fn sanitizes_streams_route_candidates_preserving_order_and_bounds() {
        assert_eq!(
            sanitize_streams_route_candidates(None),
            Vec::<String>::new()
        );
        assert_eq!(
            sanitize_streams_route_candidates(Some(vec![
                " tokyo ".to_string(),
                "".to_string(),
                "gcp".to_string(),
                "tokyo".to_string(),
                "future-route".to_string(),
                "x".repeat(33),
            ])),
            vec![
                "tokyo".to_string(),
                "gcp".to_string(),
                "future-route".to_string()
            ]
        );
        let many: Vec<String> = (0..12).map(|i| format!("r{i}")).collect();
        assert_eq!(sanitize_streams_route_candidates(Some(many)).len(), 8);
    }
}
