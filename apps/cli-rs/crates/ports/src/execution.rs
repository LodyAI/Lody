#![forbid(unsafe_code)]

use crate::agent_history::{AgentHistoryListQuery, AgentHistoryReplay, AgentHistorySession};
use crate::code_collab::{
    CodeCollabErrorCode, CodeCollabFileIndexSnapshot, CodeCollabFilesPort, CodeCollabListDirOk,
    CodeCollabOpenTextOk, CodeCollabRpcError, CodeCollabRpcResult, CodeCollabSearchFilesOk,
};
use crate::effects::ClockPort;
use crate::error::{PortError, PortErrorKind, PortResult};
use crate::identity::{LocalProjectId, SessionId, WorkspaceId};
use crate::project_group::{
    ProjectGroupCheckout, ProjectGroupLocalRoot, ProjectGroupMemberState, ProjectGroupWorktree,
};
use crate::session_title_goal::{AcpGoalCapability, AcpGoalControlResult, AcpGoalUpdate};
use crate::storage::{
    AutomationEvidenceEntry, AutomationMatchResult, AutomationReadObservation, DiffStorePort,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::AtomicBool;

pub const TERMINAL_MAX_PER_SESSION: usize = 8;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ManagedArtifactSource {
    PublicDefault { base_url: String },
    Mirror { base_url: String },
    OfflineBundle { bundle_dir: PathBuf },
    Disabled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstalledArtifact {
    pub artifact_id: String,
    pub version: String,
    pub executable_path: PathBuf,
    pub sha256_hex: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpRuntimeUpdate {
    pub target_version: String,
    pub phase: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpBinaryStatus {
    pub agent_type: String,
    pub status: String,
    pub command: Option<String>,
    pub install_path: Option<String>,
    pub platform_arch: Option<String>,
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runtime_update: Option<AcpRuntimeUpdate>,
    pub current: Option<String>,
    pub required: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpBinaryProgress {
    pub agent_type: String,
    pub status: String,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
    pub platform_arch: Option<String>,
    pub version: Option<String>,
    pub current: Option<String>,
    pub required: Option<String>,
    pub command: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpBinaryInstallOutcome {
    pub agent_type: String,
    pub success: bool,
    pub command: Option<String>,
    pub install_path: Option<String>,
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AcpProtocolVersion {
    V1 = 1,
    V2 = 2,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAuthMethodSummary {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub method_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
}

impl AcpAuthMethodSummary {
    /// Normalizes `method_type` (`env_var` / `terminal` / `agent`) and drops blank descriptions.
    pub fn normalized(&self) -> Self {
        let method_type = match self.method_type.as_deref() {
            Some("env_var") => "env_var",
            Some("terminal") => "terminal",
            _ => "agent",
        };
        Self {
            id: self.id.clone(),
            name: self.name.clone(),
            description: self
                .description
                .as_ref()
                .filter(|v| !v.trim().is_empty())
                .cloned(),
            method_type: Some(method_type.to_string()),
            args: self.args.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpModeSummary {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpModelSummary {
    pub model_id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConfigOptionChoice {
    pub value: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpConfigOptionSummary {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    #[serde(rename = "type")]
    pub option_type: String,
    pub current_value: Value,
    #[serde(default)]
    pub options: Vec<AcpConfigOptionChoice>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCommandSummary {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigRecord {
    pub id: String,
    pub cli_type: String,
    pub agent_type: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub custom_acp: Option<CustomCommandSpec>,
    #[serde(default)]
    pub runtime_overrides: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCapabilityRefreshRequest {
    pub workspace_id: WorkspaceId,
    pub config_id: String,
    pub force: bool,
    pub read_model_options: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpCapabilityRefreshOutcome {
    pub config_id: String,
    pub cli_type: String,
    pub agent_type: String,
    pub success: bool,
    pub modes: Vec<AcpModeSummary>,
    pub models: Vec<AcpModelSummary>,
    pub config_options: Vec<AcpConfigOptionSummary>,
    #[serde(default)]
    pub observed_model_config_options: BTreeMap<String, Vec<AcpConfigOptionSummary>>,
    pub available_commands: Vec<AcpCommandSummary>,
    pub session_fork: bool,
    #[serde(default)]
    pub system_prompt: bool,
    pub acknowledged_steer: bool,
    pub session_title: bool,
    pub goal_actions: Vec<String>,
    #[serde(default)]
    pub rate_limits_query: bool,
    pub source_version: String,
    pub auth_required: bool,
    pub auth_methods: Vec<AcpAuthMethodSummary>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpObservedSessionCapabilities {
    pub modes: Vec<AcpModeSummary>,
    pub models: Vec<AcpModelSummary>,
    pub config_options: Vec<AcpConfigOptionSummary>,
    #[serde(default)]
    pub observed_model_config_options: BTreeMap<String, Vec<AcpConfigOptionSummary>>,
    pub available_commands: Vec<AcpCommandSummary>,
    pub session_fork: bool,
    #[serde(default)]
    pub system_prompt: bool,
    pub acknowledged_steer: bool,
    pub session_title: bool,
    pub goal_actions: Vec<String>,
    #[serde(default)]
    pub rate_limits_query: bool,
    pub source_version: String,
    pub auth_methods: Vec<AcpAuthMethodSummary>,
}

impl AcpObservedSessionCapabilities {
    pub fn catalog_summary(&self) -> crate::data_plane::AcpCatalogSummary {
        crate::data_plane::AcpCatalogSummary::from_parts(
            !self.modes.is_empty(),
            !self.models.is_empty(),
            &self.config_options,
        )
    }

    pub fn into_refresh_outcome(self, cfg: &AgentConfigRecord) -> AcpCapabilityRefreshOutcome {
        AcpCapabilityRefreshOutcome {
            config_id: cfg.id.clone(),
            cli_type: cfg.cli_type.clone(),
            agent_type: cfg.agent_type.clone(),
            success: true,
            modes: self.modes,
            models: self.models,
            config_options: self.config_options,
            observed_model_config_options: self.observed_model_config_options,
            available_commands: self.available_commands,
            session_fork: self.session_fork,
            system_prompt: self.system_prompt,
            acknowledged_steer: self.acknowledged_steer,
            session_title: self.session_title,
            goal_actions: self.goal_actions,
            rate_limits_query: self.rate_limits_query,
            source_version: self.source_version,
            auth_required: false,
            auth_methods: self.auth_methods,
            error: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case")]
pub enum AcpAuthenticateAction {
    Start {
        config_id: String,
        method_id: Option<String>,
    },
    Cancel {
        authentication_request_id: String,
    },
    SubmitCode {
        authentication_request_id: String,
        authorization_code: String,
    },
    SubmitInput {
        authentication_request_id: String,
        interaction_id: String,
        authentication_input: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpAuthenticateRequest {
    pub workspace_id: WorkspaceId,
    pub request_id: String,
    pub action: AcpAuthenticateAction,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAuthenticationProgress {
    pub request_id: String,
    pub agent_type: String,
    pub status: String,
    pub stream: Option<String>,
    pub authorization_url: Option<String>,
    pub user_code: Option<String>,
    pub accepts_authorization_code: Option<bool>,
    pub auth_methods: Option<Vec<AcpAuthMethodSummary>>,
    pub interaction_id: Option<String>,
    pub message: Option<String>,
    pub form: Option<Value>,
    pub expires_in_seconds: Option<u64>,
    pub runtime_name: Option<String>,
    pub runtime_phase: Option<String>,
    pub runtime_percent: Option<u8>,
    pub output: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpAuthenticateOutcome {
    pub request_id: String,
    pub agent_type: String,
    pub success: bool,
    pub disposition: String,
    pub capabilities_refreshed: Option<bool>,
    pub auth_required: Option<bool>,
    pub auth_methods: Option<Vec<AcpAuthMethodSummary>>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiExtensionEntry {
    pub path: String,
    pub name: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PiExtensionDiscovery {
    pub version: u32,
    pub agent_dir: String,
    pub extensions: Vec<PiExtensionEntry>,
    pub warnings: Vec<String>,
}

pub trait ArtifactRegistryPort: Send + Sync {
    /// Only accept remote launches present in the bundled launch catalog.
    fn is_builtin(&self, _agent: &str) -> bool {
        false
    }
    fn source(&self) -> &ManagedArtifactSource;
    fn ensure_installed(&self, artifact_id: &str, version: &str) -> PortResult<InstalledArtifact>;

    fn acp_binary_status(&self, agent_type: &str) -> PortResult<AcpBinaryStatus> {
        Ok(AcpBinaryStatus {
            agent_type: agent_type.to_string(),
            status: "not-installed".to_string(),
            command: None,
            install_path: None,
            platform_arch: None,
            version: None,
            runtime_update: None,
            current: None,
            required: None,
            error: Some("managed runtime artifacts unavailable".to_string()),
        })
    }

    fn acp_binary_install(
        &self,
        agent_type: &str,
        _on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpBinaryInstallOutcome> {
        Ok(AcpBinaryInstallOutcome {
            agent_type: agent_type.to_string(),
            success: false,
            command: None,
            install_path: None,
            version: None,
            error: Some("managed runtime artifacts unavailable".to_string()),
        })
    }

    fn acp_binary_install_cancellable(
        &self,
        agent_type: &str,
        _cancel: &std::sync::atomic::AtomicBool,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpBinaryInstallOutcome> {
        self.acp_binary_install(agent_type, on_progress)
    }

    /// Returns `(runtime_name, target_version)` for each already-installed
    /// managed runtime whose pinned manifest version is newer and host-compatible.
    fn list_available_managed_runtime_updates(&self) -> Vec<(String, String)> {
        Vec::new()
    }

    /// Removes superseded cached versions for a managed runtime while keeping
    /// the pinned target, current installation, most-recent reusable fallback,
    /// repair trees (`.gen-*`), and unreadable directories intact.
    fn prune_superseded_managed_runtime_versions(&self, _agent_type: &str) -> PortResult<()> {
        Ok(())
    }

    /// Best-effort startup cache cleanup across all managed runtimes.
    fn prepare_managed_runtime_cache(&self) -> PortResult<()> {
        Ok(())
    }

    fn probe_acp_capabilities(
        &self,
        _config: &AgentConfigRecord,
        _read_model_options: bool,
        _on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        Err(PortError::capability_unavailable("acpCapabilityProbe"))
    }

    fn authenticate_acp(
        &self,
        _config: Option<&AgentConfigRecord>,
        _request: &AcpAuthenticateRequest,
        _on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome> {
        Err(PortError::capability_unavailable("acpAuthentication"))
    }

    fn resolve_acp_launch_spec(
        &self,
        _config: &AgentConfigRecord,
        _cwd: &Path,
        _mcp_mounts: Vec<McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        Err(PortError::capability_unavailable("acpLaunchResolver"))
    }

    fn discover_pi_extensions(
        &self,
        _provider_env: Option<&BTreeMap<String, String>>,
    ) -> PortResult<PiExtensionDiscovery> {
        Err(PortError::capability_unavailable("piExtensions"))
    }

    fn query_acp_rate_limits(
        &self,
        _config: &AgentConfigRecord,
    ) -> PortResult<Vec<serde_json::Value>> {
        Err(PortError::capability_unavailable("acpRateLimits"))
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpHttpHeader {
    pub name: String,
    pub value: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpEnvVar {
    pub name: String,
    pub value: String,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum McpServerTransport {
    Http {
        url: String,
        bearer_token: Option<String>,
        headers: Vec<McpHttpHeader>,
    },
    Sse {
        url: String,
        headers: Vec<McpHttpHeader>,
    },
    Stdio {
        command: PathBuf,
        args: Vec<String>,
        env: Vec<McpEnvVar>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerMount {
    pub name: String,
    pub transport: McpServerTransport,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomCommandSpec {
    pub command: PathBuf,
    pub args: Vec<String>,
}

/// Callback invoked after ACP `initialize` once `sessionCapabilities.additionalDirectories`
/// is known, reconciling project-group directory members and returning extra directory paths
/// to pass on `session/new`, `session/resume`, and `session/load`.
#[derive(Clone)]
pub struct AcpAdditionalDirectoriesResolver(
    Arc<dyn Fn(bool) -> PortResult<Vec<String>> + Send + Sync>,
);

impl AcpAdditionalDirectoriesResolver {
    pub fn new(resolver: impl Fn(bool) -> PortResult<Vec<String>> + Send + Sync + 'static) -> Self {
        Self(Arc::new(resolver))
    }

    pub fn resolve(&self, supported: bool) -> PortResult<Vec<String>> {
        (self.0)(supported)
    }
}

impl std::fmt::Debug for AcpAdditionalDirectoriesResolver {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("AcpAdditionalDirectoriesResolver(..)")
    }
}

impl PartialEq for AcpAdditionalDirectoriesResolver {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

impl Eq for AcpAdditionalDirectoriesResolver {}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpSessionStartupConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_id: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_option_values: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_prompt: Option<String>,
    #[serde(skip)]
    pub resolve_additional_directories: Option<AcpAdditionalDirectoriesResolver>,
}

impl AcpSessionStartupConfig {
    pub fn requested_model_id(&self) -> Option<&str> {
        self.model_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                self.config_option_values
                    .get("model")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            })
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpSpawnSpec {
    pub adapter_id: String,
    pub command: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub mcp_mounts: Vec<McpServerMount>,
    #[serde(default)]
    pub resume_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_config: Option<AcpSessionStartupConfig>,
}

impl std::fmt::Debug for McpHttpHeader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpHttpHeader")
            .field("name", &self.name)
            .field("value", &"[REDACTED]")
            .finish()
    }
}

impl std::fmt::Debug for McpEnvVar {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("McpEnvVar")
            .field("name", &self.name)
            .field("value", &"[REDACTED]")
            .finish()
    }
}

impl std::fmt::Debug for McpServerTransport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Catalog interpolation can place credential values in destinations and arguments too.
        match self {
            Self::Http { bearer_token, .. } => f
                .debug_struct("Http")
                .field("url", &"[REDACTED]")
                .field("bearer_token", &bearer_token.as_ref().map(|_| "[REDACTED]"))
                .field("headers", &"[REDACTED]")
                .finish(),
            Self::Sse { .. } => f
                .debug_struct("Sse")
                .field("url", &"[REDACTED]")
                .field("headers", &"[REDACTED]")
                .finish(),
            Self::Stdio { .. } => f
                .debug_struct("Stdio")
                .field("command", &"[REDACTED]")
                .field("args", &"[REDACTED]")
                .field("env", &"[REDACTED]")
                .finish(),
        }
    }
}

impl std::fmt::Debug for AcpSpawnSpec {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AcpSpawnSpec")
            .field("adapter_id", &self.adapter_id)
            .field("command", &self.command)
            .field("args", &"[REDACTED]")
            .field("cwd", &self.cwd)
            .field("env", &"[REDACTED]")
            .field("mcp_mounts", &self.mcp_mounts)
            .field("resume_session_id", &self.resume_session_id)
            .field("session_config", &self.session_config)
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SteerVerdict {
    Applied,
    NotApplied,
    Unknown,
}

/// Policy governing how mid-turn steer requests interact with session configuration
/// (model, mode, and ACP config options).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SteerConfigPolicy {
    /// Active turn runs on its locked config; steer must fail closed (promote to a new turn)
    /// whenever the requested config differs from the active turn's live config.
    Active,
    /// Adapter supports mutating config before steering into the active turn, provided the
    /// live config matches the requested values after applying.
    Apply,
}

impl SteerConfigPolicy {
    /// Parses a wire `configPolicy` value (`"active"` or `"apply"`).
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "active" => Some(Self::Active),
            "apply" => Some(Self::Apply),
            _ => None,
        }
    }
}

/// Normalized snapshot of a live ACP configuration option tracked by an active session.
///
/// Wire differences (V1 `id` vs V2 `configId`) are resolved inside `lody-agent` before crossing
/// the port boundary.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AcpLiveConfigOption {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub current_value: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AcpNativeActivity {
    Idle,
    Running,
    RequiresAction,
    Background,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AcpSessionArchiveMode {
    Native,
    TitleMarker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AcpSessionArchiveOutcome {
    Native,
    TitleMarker,
    Unsupported,
    Superseded,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionDecision {
    pub request_id: String,
    pub selected_option_id: Option<String>,
    pub cancelled: bool,
    pub notes: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpInlineImage {
    pub data: String,
    #[serde(rename = "mimeType")]
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum AcpInboundEvent {
    MessageChunk {
        text: String,
    },
    PhasedMessageChunk {
        text: String,
        phase: String,
    },
    InlineImageChunk {
        image: AcpInlineImage,
    },
    ImageGenerationBegin {
        call_id: String,
    },
    ImageGenerationEnd {
        call_id: String,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        revised_prompt: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        saved_path: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        image: Option<AcpInlineImage>,
    },
    ThoughtChunk {
        text: String,
    },
    ToolStatus {
        tool_call_id: String,
        title: String,
        status: String,
    },
    ToolCallDetail {
        tool_call_id: String,
        title: Option<String>,
        status: String,
        kind: Option<String>,
        raw_input: Option<Value>,
        raw_output: Option<Value>,
        content: Option<Value>,
        #[serde(default)]
        meta: Option<Value>,
        #[serde(default)]
        locations: Vec<Value>,
        #[serde(default)]
        tool_name: Option<String>,
    },
    PlanUpdated {
        entries: Vec<Value>,
    },
    /// A prompt is immediately actionable. Its options travel in the same event.
    #[serde(alias = "PermissionOptions")]
    PermissionRequest {
        request_id: String,
        tool_call_id: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kind: Option<String>,
        #[serde(default)]
        options: Vec<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        meta: Option<Value>,
    },
    SessionActivity {
        activity: AcpNativeActivity,
    },
    AvailableCommandsUpdated {
        commands: Vec<Value>,
    },
    ConfigOptionsUpdated {
        config_options: Vec<Value>,
    },
    GoalUpdated {
        update: AcpGoalUpdate,
    },
    SessionTitleUpdated {
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<String>,
    },
    RateLimitsUpdated {
        rate_limits: Vec<Value>,
    },
    SubagentEvent {
        event: Value,
    },
    ContextWindowUsageUpdated {
        size: f64,
        used: f64,
    },
    SessionUsageUpdated {
        payload: Value,
    },
    /// ACP v2 accepted `session/prompt` (returned a messageId without `stopReason`).
    /// Marks the turn as having entered remote execution so pre-event retry will not resubmit.
    PromptAccepted,
    PromptFinished {
        stop_reason: String,
    },
    PromptFailed {
        message: String,
        #[serde(default)]
        failure: Option<crate::acp_failure::AcpFailure>,
    },
    ProcessExited {
        exit_code: Option<i32>,
        prompt_was_in_flight: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AcpPromptBlock {
    Text {
        text: String,
    },
    Image {
        data: String,
        #[serde(rename = "mimeType")]
        mime_type: String,
    },
    ResourceLink {
        uri: String,
        name: String,
        #[serde(rename = "mimeType", skip_serializing_if = "Option::is_none")]
        mime_type: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        size: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
    },
}

impl AcpPromptBlock {
    /// Builds an `Image` block after healing `mime_type` from the Base64 magic prefix.
    pub fn image_from_base64(data: impl Into<String>, declared_mime: Option<&str>) -> Self {
        let data = data.into();
        let mime_type = crate::SessionImageMime::heal_from_base64(&data, declared_mime);
        Self::Image { data, mime_type }
    }
}

pub trait AcpEventSink: Send + Sync {
    fn on_acp_event(&self, event: AcpInboundEvent);
}

pub trait AcpSessionPort: Send + Sync {
    fn acp_session_id(&self) -> &str;
    fn advertises_session_activity(&self) -> bool {
        false
    }
    fn goal_capability(&self) -> Option<AcpGoalCapability> {
        None
    }
    fn latest_usage(&self) -> Option<Value> {
        None
    }
    fn control_goal(&self, _action: &str) -> PortResult<AcpGoalControlResult> {
        Err(PortError::capability_unavailable("goalControl"))
    }
    fn set_config_option(&self, _config_id: &str, _value: &Value) -> PortResult<()> {
        Ok(())
    }
    fn send_prompt(&self, prompt_text: &str) -> PortResult<()>;
    fn send_prompt_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<()> {
        let combined = blocks
            .iter()
            .filter_map(|b| match b {
                AcpPromptBlock::Text { text } => Some(text.as_str()),
                AcpPromptBlock::Image { .. } | AcpPromptBlock::ResourceLink { .. } => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        self.send_prompt(&combined)
    }
    fn send_prompt_blocks_with_meta(
        &self,
        blocks: &[AcpPromptBlock],
        _meta: Option<&Value>,
    ) -> PortResult<()> {
        self.send_prompt_blocks(blocks)
    }
    fn steer(&self, prompt_text: &str) -> PortResult<SteerVerdict>;
    fn steer_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<SteerVerdict> {
        if blocks.is_empty() {
            return self.steer("");
        }
        if blocks
            .iter()
            .all(|b| matches!(b, AcpPromptBlock::Text { .. }))
        {
            let joined = blocks
                .iter()
                .filter_map(|b| match b {
                    AcpPromptBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            return self.steer(&joined);
        }
        // Fail closed so non-block-capable stubs promote the turn (with attachments intact)
        // instead of silently dropping image/resource_link blocks.
        Ok(SteerVerdict::NotApplied)
    }
    /// Steering configuration policy for this session, or `None` when acknowledged steer is
    /// unsupported.
    ///
    /// Production `StdioAcpSession` fails closed to `Some(SteerConfigPolicy::Active)` on ACP v2
    /// when `ai.lody/steering` is not advertised and returns `None` on unadvertised ACP v1.
    /// The trait default returns `Some(SteerConfigPolicy::Apply)` for lightweight test stubs
    /// that implement `steer` without handshaking.
    fn steer_config_policy(&self) -> Option<SteerConfigPolicy> {
        Some(SteerConfigPolicy::Apply)
    }
    /// Live ACP configuration options currently tracked by this session.
    fn current_config_options(&self) -> Vec<AcpLiveConfigOption> {
        Vec::new()
    }
    fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()>;
    fn cancel_turn(&self) -> PortResult<()>;
    fn cancel_subagent(&self, _task_id: &str) -> PortResult<()> {
        Err(PortError::capability_unavailable("subagentCancel"))
    }
    /// Deletes an ephemeral session (such as title generation) when the agent advertises
    /// `sessionCapabilities.delete`. Returns `Ok(false)` without sending a request otherwise.
    fn delete_session(&self) -> PortResult<bool> {
        Ok(false)
    }
    fn terminate(&self) -> PortResult<()>;
    /// Returns the OS PID of the underlying ACP child process when still managed by this port.
    fn process_id(&self) -> Option<u32> {
        None
    }
    /// Most recent adapter turn id (`_meta.lody.turnId`) observed on a `session/update`,
    /// used as the exact `forkAtTurn` boundary when the turn was not persisted as `acpTurnId`.
    fn last_adapter_turn_id(&self) -> Option<String> {
        None
    }
    /// Capabilities observed directly during this session's `initialize` and open/resume/fork
    /// handshake, allowing Machine Flock writeback without spawning a duplicate probe process.
    fn observed_capabilities(&self) -> Option<AcpObservedSessionCapabilities> {
        None
    }
}

/// Native ACP `session/fork` source: the parent ACP session and optional exact turn boundary.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpForkRequest {
    pub source_session_id: String,
    #[serde(default)]
    pub fork_at_turn_id: Option<String>,
}

pub trait AcpLauncherPort: Send + Sync {
    fn max_concurrent_starts(&self) -> usize;
    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>>;
    /// Launches an ACP session without silently falling back to `session/new` when
    /// `spec.resume_session_id` cannot be resumed (`SessionNotFound`, `Unsupported`,
    /// `-32001`, `-32601`, or definitive `"Session not found"` `-32002` / `-32603`),
    /// letting callers sync prior history before opening a new session.
    fn launch_session_strict_resume(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        self.launch_session(spec, sink)
    }
    /// Launches an ACP process and opens its session with native `session/fork` from
    /// `fork.source_session_id` instead of `session/new`/resume; never falls back to a fresh session.
    fn launch_session_fork(
        &self,
        _spec: &AcpSpawnSpec,
        _fork: &AcpForkRequest,
        _sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        Err(PortError::capability_unavailable("sessionFork"))
    }
    fn set_session_archived(
        &self,
        _spec: &AcpSpawnSpec,
        _native_session_id: &str,
        _archived: bool,
    ) -> PortResult<AcpSessionArchiveOutcome> {
        Ok(AcpSessionArchiveOutcome::Unsupported)
    }
    /// Lists the conversations the agent stored for `spec.cwd`.
    fn list_history_sessions(
        &self,
        _spec: &AcpSpawnSpec,
        _query: &AgentHistoryListQuery,
    ) -> PortResult<Vec<AgentHistorySession>> {
        Err(PortError::capability_unavailable("agentHistory"))
    }
    /// Replays one stored conversation without continuing it.
    fn read_history_session(
        &self,
        _spec: &AcpSpawnSpec,
        _session_id: &str,
    ) -> PortResult<AgentHistoryReplay> {
        Err(PortError::capability_unavailable("agentHistory"))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeLease {
    pub session_id: SessionId,
    pub project_id: LocalProjectId,
    pub branch_name: String,
    pub base_branch: Option<String>,
    pub worktree_path: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ArchiveBackupOutcome {
    Missing,
    Retained {
        reason: &'static str,
        branch_name: Option<String>,
        backup_commit_created: bool,
    },
    ReadyToRemove {
        branch_name: String,
        backup_commit_created: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHostInstanceDescriptor {
    pub id: String,
    pub kind: String,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ssh_hosts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRepoRef {
    pub provider: String,
    pub base_url: String,
    pub repo_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectGitSummary {
    pub git: bool,
    pub current_branch: Option<String>,
    pub default_branch: Option<String>,
    pub github_repo_full_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_repo: Option<RemoteRepoRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unmatched_remote_host: Option<String>,
}

impl LocalProjectGitSummary {
    pub fn non_git() -> Self {
        Self {
            git: false,
            current_branch: None,
            default_branch: None,
            github_repo_full_name: None,
            remote_repo: None,
            unmatched_remote_host: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchListQuery {
    pub query: Option<String>,
    pub limit: usize,
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchListPage {
    pub git: bool,
    pub current_branch: Option<String>,
    pub default_branch: Option<String>,
    pub pinned_branches: Vec<String>,
    pub branches: Vec<String>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    pub total_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileSearchResult {
    pub paths: Vec<String>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScannedFileEntry {
    pub relative_path: String,
    pub is_directory: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScannedFileIndex {
    pub entries: Vec<ScannedFileEntry>,
    pub truncated: bool,
    pub estimated_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSubmoduleProbe {
    pub path: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_full_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLocalMemberProbe {
    pub is_git: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_full_name: Option<String>,
    pub submodules: Vec<ProjectSubmoduleProbe>,
}

impl ProjectLocalMemberProbe {
    pub fn non_git() -> Self {
        Self {
            is_git: false,
            repo_full_name: None,
            submodules: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectWorktreeCleanupItem {
    pub session_id: String,
    pub title: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProjectRemovalPreflight {
    pub clean: Vec<LocalProjectWorktreeCleanupItem>,
    pub dirty: Vec<LocalProjectWorktreeCleanupItem>,
    pub failed: Vec<LocalProjectWorktreeCleanupItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedProjectAdd {
    pub local_project_id: LocalProjectId,
    pub name: String,
    pub root_path: String,
    pub already_registered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inspection: Option<ProjectLocalMemberProbe>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseRootsInfo {
    pub platform: String,
    pub path_separator: String,
    pub home_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drives: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseDirectoryQuery {
    pub absolute_path: Option<PathBuf>,
    pub show_hidden: bool,
    pub limit: usize,
    pub cursor: Option<String>,
    pub registered_projects: BTreeMap<String, PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowseEntryHints {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseDirectoryEntry {
    pub name: String,
    pub absolute_path: String,
    pub is_symlink: bool,
    pub hidden: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hints: Option<BrowseEntryHints>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub registered_project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseDirectoryPage {
    pub path: String,
    pub parent_path: Option<String>,
    pub entries: Vec<BrowseDirectoryEntry>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirectoryChildEntry {
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirectoryListPage {
    pub entries: Vec<DirectoryChildEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectFileReadResult {
    pub path: String,
    pub content: String,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckoutBranchOutcome {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSkillEntry {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub relative_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub absolute_path: Option<String>,
    pub is_symlink: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symlink_target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSkillGroupEntry {
    pub scope: String,
    pub dir: String,
    pub skills: Vec<ProjectSkillEntry>,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_external_symlinks: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSkillsListing {
    pub groups: Vec<ProjectSkillGroupEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unchanged: Option<bool>,
}

/// Pure validator matching `git check-ref-format --branch` rules for user-supplied
/// branch names. Rejects leading `-`, `HEAD`, `@`, `..`, `@{`, control/whitespace
/// chars, git ref metacharacters, and invalid path segments.
#[must_use]
pub fn is_valid_git_branch_name(raw: &str) -> bool {
    let name = raw.trim();
    if name.is_empty() || name != raw {
        return false;
    }
    if name.starts_with('-') || name == "HEAD" || name == "@" {
        return false;
    }
    if name.starts_with('/') || name.ends_with('/') || name.ends_with('.') {
        return false;
    }
    if name.contains("..") || name.contains("@{") || name.contains("//") {
        return false;
    }
    if name.bytes().any(|b| {
        b <= 0x20 || b == 0x7f || matches!(b, b'~' | b'^' | b':' | b'?' | b'*' | b'[' | b'\\')
    }) {
        return false;
    }
    for segment in name.split('/') {
        if segment.is_empty() || segment.starts_with('.') || segment.ends_with(".lock") {
            return false;
        }
    }
    true
}

/// Whether `candidate` collides with any existing local branch name (exact match or ref-namespace prefix).
#[must_use]
pub fn has_git_branch_ref_conflict<'a>(
    candidate: &str,
    existing_branches: impl IntoIterator<Item = &'a str>,
) -> bool {
    existing_branches.into_iter().any(|existing| {
        existing == candidate
            || existing
                .strip_prefix(candidate)
                .is_some_and(|rest| rest.starts_with('/'))
            || candidate
                .strip_prefix(existing)
                .is_some_and(|rest| rest.starts_with('/'))
    })
}

/// Validated non-empty git branch name matching `git check-ref-format --branch` rules.
///
/// Construct via [`GitBranchName::parse`] at ingress so downstream worktree and
/// checkout code can rely on the ref-name invariant without re-checking raw strings.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct GitBranchName(String);

impl GitBranchName {
    /// Validate and trim a user-supplied git branch name.
    pub fn parse(raw: &str) -> PortResult<Self> {
        let trimmed = raw.trim();
        if !is_valid_git_branch_name(trimmed) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "Invalid --new-branch name \"{trimmed}\": must be a valid git branch name."
                ),
            ));
        }
        Ok(Self(trimmed.to_owned()))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }

    #[must_use]
    pub fn into_inner(self) -> String {
        self.0
    }
}

impl std::fmt::Display for GitBranchName {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl AsRef<str> for GitBranchName {
    fn as_ref(&self) -> &str {
        &self.0
    }
}

/// Origin/storage scope for session branch preflight and worktree errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BranchProvider {
    Local,
    GitHub,
    GitLab,
}

/// Mutually exclusive branch lifecycle target for worktree acquisition.
///
/// Encoding `Restore` and `NewBranch` as separate variants makes it impossible
/// to request a new branch while restoring an existing session branch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorktreeBranchMode<'a> {
    /// Cut a fresh auto-allocated `session/<id>` (or `lody/<id>`) branch from `base`.
    Auto { base: Option<&'a str> },
    /// Cut a fresh explicitly named branch from `base`; fails closed with `BRANCH_ALREADY_EXISTS`.
    NewBranch {
        name: &'a GitBranchName,
        base: Option<&'a str>,
    },
    /// Reattach a previously recorded session branch; never replaces existing session work.
    Restore {
        branch: &'a str,
        base: Option<&'a str>,
    },
}

impl<'a> WorktreeBranchMode<'a> {
    /// Build a mode from optional metadata fields, preserving restore precedence:
    /// a persisted `restore` branch always wins over `new_branch`.
    pub fn from_parts(
        base: Option<&'a str>,
        restore: Option<&'a str>,
        new_branch: Option<&'a GitBranchName>,
    ) -> Self {
        if let Some(branch) = restore.map(str::trim).filter(|s| !s.is_empty()) {
            Self::Restore { branch, base }
        } else if let Some(name) = new_branch {
            Self::NewBranch { name, base }
        } else {
            Self::Auto { base }
        }
    }

    #[must_use]
    pub fn base(&self) -> Option<&'a str> {
        match self {
            Self::Auto { base } | Self::NewBranch { base, .. } | Self::Restore { base, .. } => {
                *base
            }
        }
    }

    #[must_use]
    pub fn restore_branch(&self) -> Option<&'a str> {
        match self {
            Self::Restore { branch, .. } => Some(*branch),
            Self::Auto { .. } | Self::NewBranch { .. } => None,
        }
    }

    #[must_use]
    pub fn new_branch(&self) -> Option<&'a GitBranchName> {
        match self {
            Self::NewBranch { name, .. } => Some(*name),
            Self::Auto { .. } | Self::Restore { .. } => None,
        }
    }
}

/// Target for a direct (non-worktree) local project checkout.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DirectCheckoutTarget<'a> {
    Existing(&'a str),
    NewBranch {
        name: &'a GitBranchName,
        base: Option<&'a str>,
    },
}

/// Validate CLI / IPC local-session branch flag combinations in one place.
/// Returns normalized `(base_branch, validated_new_branch)`.
pub fn validate_local_session_branch_flags<'a>(
    has_project: bool,
    use_worktree: bool,
    branch: Option<&'a str>,
    new_branch: Option<&'a str>,
) -> PortResult<(Option<&'a str>, Option<GitBranchName>)> {
    let base = branch.map(str::trim).filter(|s| !s.is_empty());
    let raw_new = new_branch.map(str::trim).filter(|s| !s.is_empty());
    if use_worktree && !has_project {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Pass --worktree together with --local-project (--repo and --gitlab-repo always use an isolated worktree).",
        ));
    }
    if base.is_some() && !has_project {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Pass --branch together with --repo, --gitlab-repo, or --local-project.",
        ));
    }
    if raw_new.is_some() && !has_project {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Pass --new-branch together with --repo, --gitlab-repo, or --local-project.",
        ));
    }
    if let Some(b) = base
        && (b.starts_with('-') || b.bytes().any(|c| c < 0x20 || c == 0x7f))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            format!("Invalid --branch name \"{b}\": must be a valid git branch name or selector."),
        ));
    }
    let validated_new = raw_new.map(GitBranchName::parse).transpose()?;
    Ok((base, validated_new))
}

/// Unified `BRANCH_NOT_FOUND` message matching the TS CLI/daemon contract.
#[must_use]
pub fn format_branch_not_found_error(provider: BranchProvider, branch: &str) -> String {
    match provider {
        BranchProvider::Local => format!(
            "BRANCH_NOT_FOUND: Local project branch not found: {branch}. --branch selects an existing branch; omit --branch to use the current/default branch, or pass --new-branch <name> to create a new branch."
        ),
        BranchProvider::GitHub => format!(
            "BRANCH_NOT_FOUND: GitHub branch \"{branch}\" was not found on origin. --branch selects an existing base branch; push it first, omit --branch to use the repository default branch (auto-creating a session/<id> branch), or pass --new-branch <name> to create a new branch."
        ),
        BranchProvider::GitLab => format!(
            "BRANCH_NOT_FOUND: GitLab branch \"{branch}\" was not found on origin. --branch selects an existing base branch; push it first, omit --branch to use the repository default branch (auto-creating a session/<id> branch), or pass --new-branch <name> to create a new branch."
        ),
    }
}

/// Unified `BRANCH_ALREADY_EXISTS` message matching the TS CLI/daemon contract.
#[must_use]
pub fn format_branch_already_exists_error(provider: BranchProvider, branch: &str) -> String {
    match provider {
        BranchProvider::Local => format!(
            "BRANCH_ALREADY_EXISTS: Local project branch \"{branch}\" already exists. Pass --branch \"{branch}\" to use it, or choose a different --new-branch name."
        ),
        BranchProvider::GitHub => format!(
            "BRANCH_ALREADY_EXISTS: GitHub branch \"{branch}\" already exists on origin. Pass --branch \"{branch}\" to start from it, or choose a different --new-branch name."
        ),
        BranchProvider::GitLab => format!(
            "BRANCH_ALREADY_EXISTS: GitLab branch \"{branch}\" already exists on origin. Pass --branch \"{branch}\" to start from it, or choose a different --new-branch name."
        ),
    }
}

/// Isolated environment for Git network commands only. Contains a transient auth header.
pub struct GithubCheckout {
    pub repository: String,
    pub environment: std::collections::BTreeMap<String, String>,
    /// Explicit local branch or commit ref to branch from without fetching origin (fork only).
    pub local_fork_source: Option<String>,
}

/// Secret-free origin URL plus an isolated git environment scoped to one GitLab instance.
pub struct GitLabCheckout {
    pub repo_id: String,
    pub clone_url: String,
    pub environment: std::collections::BTreeMap<String, String>,
    /// Explicit local branch or commit ref to branch from without fetching origin (fork only).
    pub local_fork_source: Option<String>,
}

pub trait WorktreePort: Send + Sync {
    fn supports_git_worktree(&self) -> bool;
    fn acquire_worktree(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
    ) -> PortResult<WorktreeLease>;
    fn acquire_or_restore_worktree(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        base_branch: Option<&str>,
        _restore_branch_name: Option<&str>,
    ) -> PortResult<WorktreeLease> {
        self.acquire_worktree(project_id, project_root, session_id, base_branch)
    }
    /// Acquire or restore a worktree using a mutually exclusive [`WorktreeBranchMode`].
    fn acquire_worktree_with_mode(
        &self,
        project_id: &LocalProjectId,
        project_root: &Path,
        session_id: &SessionId,
        mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        match mode {
            WorktreeBranchMode::Auto { base } => {
                self.acquire_or_restore_worktree(project_id, project_root, session_id, base, None)
            }
            WorktreeBranchMode::Restore { branch, base } => self.acquire_or_restore_worktree(
                project_id,
                project_root,
                session_id,
                base,
                Some(branch),
            ),
            WorktreeBranchMode::NewBranch { .. } => {
                Err(PortError::capability_unavailable("customNewBranch"))
            }
        }
    }
    /// Switch to an existing branch or create and switch to a new branch in a local git directory.
    fn checkout_local_branch(
        &self,
        root: &Path,
        target: DirectCheckoutTarget<'_>,
    ) -> CheckoutBranchOutcome {
        match target {
            DirectCheckoutTarget::Existing(branch) => self.checkout_branch(root, branch),
            DirectCheckoutTarget::NewBranch { .. } => CheckoutBranchOutcome {
                success: false,
                current_branch: None,
                error: Some("Custom --new-branch checkout is not supported".to_string()),
            },
        }
    }
    /// Preflight-validate `--branch` / `--new-branch` / `--worktree` against a local project root
    /// before creating session metadata or admitting turns.
    fn validate_local_branch_request(
        &self,
        _root: &Path,
        _base_branch: Option<&str>,
        _new_branch: Option<&GitBranchName>,
        _use_worktree: bool,
    ) -> PortResult<()> {
        Ok(())
    }
    /// Never fall back to a different identity for an authorized private checkout.
    fn checkout_private_github(
        &self,
        _checkout: GithubCheckout,
        _session: &SessionId,
        _mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        Err(PortError::capability_unavailable("githubPrivateCheckout"))
    }
    /// Managed GitLab checkout with host-scoped env config entries and a secret-free origin URL.
    fn checkout_gitlab(
        &self,
        _checkout: GitLabCheckout,
        _session: &SessionId,
        _mode: WorktreeBranchMode<'_>,
    ) -> PortResult<WorktreeLease> {
        Err(PortError::capability_unavailable("gitlabCheckout"))
    }
    /// The real path of a group session's directory, or `None` when it does not exist and
    /// `create` is false. A path that resolves outside its storage root is refused.
    fn project_group_dir(
        &self,
        _group_root: &str,
        _session: &SessionId,
        _create: bool,
    ) -> PortResult<Option<PathBuf>> {
        Err(PortError::capability_unavailable("multiRepoProject"))
    }
    fn resolve_project_group_local_root(&self, _root: &Path) -> PortResult<ProjectGroupLocalRoot> {
        Err(PortError::capability_unavailable("multiRepoProject"))
    }
    fn inspect_project_group_member(
        &self,
        _group_dir: &Path,
        _dir: &str,
    ) -> PortResult<ProjectGroupMemberState> {
        Err(PortError::capability_unavailable("multiRepoProject"))
    }
    /// Reuses an existing checkout as it is. Never deletes a branch or a user's file.
    fn checkout_project_group_member(
        &self,
        _group_dir: &Path,
        _session: &SessionId,
        _checkout: ProjectGroupCheckout,
    ) -> PortResult<ProjectGroupWorktree> {
        Err(PortError::capability_unavailable("multiRepoProject"))
    }
    /// Links a member that is not a repository; a real entry of that name is kept and refused.
    fn link_project_group_member(
        &self,
        _group_dir: &Path,
        _dir: &str,
        _target: &Path,
    ) -> PortResult<()> {
        Err(PortError::capability_unavailable("multiRepoProject"))
    }
    /// Reconciles a non-Git project-group member directory link. Returns `true` when the
    /// member is reachable through a symlink in `group_dir`, or `false` when it should be
    /// passed as an additional directory instead.
    fn reconcile_project_group_member_link(
        &self,
        group_dir: &Path,
        dir: &str,
        target: &Path,
        additional: bool,
    ) -> PortResult<bool> {
        if additional {
            Ok(false)
        } else {
            self.link_project_group_member(group_dir, dir, target)?;
            Ok(true)
        }
    }
    fn release_worktree(&self, lease: &WorktreeLease) -> PortResult<()>;
    /// Whether `worktree` has an `artifact-cleaned` marker or set-aside local files waiting.
    fn needs_setup_rerun(&self, _worktree: &Path) -> bool {
        false
    }
    /// Sets aside ignored local files and removes symlinks before a setup rerun.
    /// Returns `false` when nothing needed to run.
    fn begin_setup_rerun(&self, _worktree: &Path, _now_ms: u64) -> PortResult<bool> {
        Ok(false)
    }
    /// Restores set-aside local files after a setup rerun; clears the artifact marker only on success.
    fn finish_setup_rerun(
        &self,
        _worktree: &Path,
        _succeeded: bool,
        _now_ms: u64,
    ) -> PortResult<()> {
        Ok(())
    }
    /// Moves set-aside local files (and artifact marker) from an alternate repo-key folder
    /// (such as TS's `local---<hash>`) into `worktree`'s own sibling folders if absent.
    fn adopt_held_local_files(
        &self,
        _worktree: &Path,
        _alternate_worktree: &Path,
    ) -> PortResult<bool> {
        Ok(false)
    }
    /// Verifies containment, repo availability, and named branch, commits any dirty changes
    /// (keeping repository hooks enabled), and reports whether the worktree is clean and safe to
    /// remove.
    fn inspect_and_backup_worktree_for_archive(
        &self,
        _worktree: &Path,
        _session_id: &str,
    ) -> PortResult<ArchiveBackupOutcome> {
        Ok(ArchiveBackupOutcome::Retained {
            reason: "unsupported",
            branch_name: None,
            backup_commit_created: false,
        })
    }
    /// Removes an archived session worktree directory after verifying it is still contained,
    /// clean, and on `expected_branch`, preserving the branch and discarding sibling held/marker
    /// artifacts.
    fn remove_archived_worktree(
        &self,
        _worktree: &Path,
        _session_id: &str,
        _expected_branch: &str,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            "Archive worktree removal is not supported by this worktree port",
        ))
    }
    /// Discards sibling `reclaimed/<session_id>*` and `artifact-cleaned/<session_id>` files.
    fn discard_worktree_local_artifacts(&self, _worktree: &Path) -> PortResult<()> {
        Ok(())
    }
    /// Root directory containing managed `<repo_id>/worktrees/<session_id>` trees, if supported.
    fn managed_repos_root(&self) -> Option<&Path> {
        None
    }
    /// Whether `workdir` has uncommitted or untracked changes that a new fork worktree would not copy.
    fn is_git_workdir_dirty(&self, _workdir: &Path) -> PortResult<bool> {
        Ok(false)
    }
    fn inspect_git_summary(&self, _root: &Path) -> LocalProjectGitSummary {
        LocalProjectGitSummary::non_git()
    }
    fn inspect_git_summary_with_hosts(
        &self,
        root: &Path,
        _git_hosts: &[GitHostInstanceDescriptor],
    ) -> LocalProjectGitSummary {
        self.inspect_git_summary(root)
    }
    fn probe_local_project_member(&self, _root: &Path) -> ProjectLocalMemberProbe {
        ProjectLocalMemberProbe::non_git()
    }
    fn list_branches(&self, _root: &Path, _query: &BranchListQuery) -> PortResult<BranchListPage> {
        Ok(BranchListPage {
            git: false,
            current_branch: None,
            default_branch: None,
            pinned_branches: Vec::new(),
            branches: Vec::new(),
            truncated: false,
            next_cursor: None,
            total_count: 0,
        })
    }
    fn search_project_files(
        &self,
        _root: &Path,
        _query: &str,
        _limit: usize,
    ) -> PortResult<FileSearchResult> {
        Ok(FileSearchResult {
            paths: Vec::new(),
            truncated: false,
        })
    }
    fn scan_project_files(&self, _root: &Path) -> PortResult<ScannedFileIndex> {
        Ok(ScannedFileIndex {
            entries: Vec::new(),
            truncated: false,
            estimated_bytes: 2,
        })
    }
    fn prepare_project_root(&self, _root: &Path) -> PortResult<(LocalProjectId, String, PathBuf)> {
        Err(PortError::capability_unavailable("localProjectPrepare"))
    }
    fn list_browse_roots(&self, _home_dir: &Path) -> PortResult<BrowseRootsInfo> {
        Err(PortError::capability_unavailable("localProjectBrowse"))
    }
    fn browse_directory(
        &self,
        _home_dir: &Path,
        _query: &BrowseDirectoryQuery,
    ) -> PortResult<BrowseDirectoryPage> {
        Err(PortError::capability_unavailable("localProjectBrowse"))
    }
    fn create_directory(&self, _parent_path: &Path, _name: &str) -> PortResult<PathBuf> {
        Err(PortError::capability_unavailable(
            "localProjectCreateDirectory",
        ))
    }
    fn list_project_files(&self, _root: &Path, _max_files: usize) -> PortResult<FileSearchResult> {
        Ok(FileSearchResult {
            paths: Vec::new(),
            truncated: false,
        })
    }
    fn list_project_directory(
        &self,
        _root: &Path,
        _relative_path: &str,
        _limit: usize,
    ) -> PortResult<DirectoryListPage> {
        Ok(DirectoryListPage {
            entries: Vec::new(),
            truncated: false,
        })
    }
    fn read_project_file(
        &self,
        _root: &Path,
        _relative_path: &str,
        _max_bytes: usize,
        _allow_binary_images: bool,
    ) -> PortResult<Option<ProjectFileReadResult>> {
        Ok(None)
    }
    fn checkout_branch(&self, _root: &Path, _branch_name: &str) -> CheckoutBranchOutcome {
        CheckoutBranchOutcome {
            success: false,
            current_branch: None,
            error: Some("Branch checkout unavailable".to_string()),
        }
    }
    fn list_project_skills(
        &self,
        _root: &Path,
        _skill_dirs: &[String],
        _known_fingerprint: Option<&str>,
        _include_display_names: bool,
    ) -> PortResult<ProjectSkillsListing> {
        Ok(ProjectSkillsListing {
            groups: Vec::new(),
            content_fingerprint: None,
            unchanged: None,
        })
    }
    fn list_global_skills(
        &self,
        _home_dir: &Path,
        _known_fingerprint: Option<&str>,
        _data_dir: Option<&Path>,
        _magpie_gateway_url: Option<&str>,
        _include_display_names: bool,
    ) -> PortResult<ProjectSkillsListing> {
        Ok(ProjectSkillsListing {
            groups: Vec::new(),
            content_fingerprint: None,
            unchanged: None,
        })
    }
    fn resolve_session_worktree_path(
        &self,
        _repo_key: &str,
        _session_id: &SessionId,
    ) -> PortResult<PathBuf> {
        Err(PortError::new(
            PortErrorKind::NotFound,
            "Session worktree path not found.",
        ))
    }
    fn code_collab_get_file_index(
        &self,
        _root: &Path,
        _owner_session_id: &str,
        _updated_at_ms: u64,
    ) -> CodeCollabRpcResult<CodeCollabFileIndexSnapshot> {
        Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "Code Collab file index scanning is unavailable.",
        ))
    }
    fn code_collab_list_dir(
        &self,
        _root: &Path,
        _relative_path: &str,
        _limit: Option<usize>,
        _cursor: Option<&str>,
    ) -> CodeCollabRpcResult<CodeCollabListDirOk> {
        Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "Code Collab directory listing is unavailable.",
        ))
    }
    fn code_collab_search_files(
        &self,
        _root: &Path,
        _query: &str,
        _limit: Option<usize>,
    ) -> CodeCollabRpcResult<CodeCollabSearchFilesOk> {
        Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "Code Collab file search is unavailable.",
        ))
    }
    fn code_collab_open_text(
        &self,
        _root: &Path,
        _requested_path: &str,
    ) -> CodeCollabRpcResult<CodeCollabOpenTextOk> {
        Err(CodeCollabRpcError::new(
            CodeCollabErrorCode::WorkspaceRootUnavailable,
            "Code Collab text open is unavailable.",
        ))
    }
    /// Filesystem and Git operations for write-capable and diff Code Collab methods.
    fn code_collab_files(&self) -> Option<&dyn CodeCollabFilesPort> {
        None
    }
    /// Computes aggregate workspace diff counts against HEAD or merge-base without paths or content.
    fn compute_git_diff_summary(
        &self,
        _workdir: &Path,
        _scope: WorkspaceDiffSummaryScope,
        _base_branch: Option<&str>,
        _clock: Option<&dyn ClockPort>,
        _cancel: Option<&AtomicBool>,
    ) -> WorkspaceDiffGitResult {
        WorkspaceDiffGitResult::Unavailable("Git diff summary is unavailable.".to_string())
    }
    /// Computes fallback workspace diff counts from the local turn diff store and live files.
    fn compute_diff_store_summary(
        &self,
        _diff_store: &dyn DiffStorePort,
        _workspace_id: &WorkspaceId,
        _session_ids: &[SessionId],
        _workdir: &Path,
        _now_ms: i64,
        _cancel: Option<&AtomicBool>,
    ) -> Option<WorkspaceDiffSummary> {
        None
    }
}

/// Comparison scope for computing aggregate workspace diff statistics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceDiffSummaryScope {
    Branch,
    Uncommitted,
}

/// Exact added and deleted line totals when every changed file had computable line stats.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiffLineCounts {
    pub add: u64,
    pub del: u64,
}

/// Aggregate file and optional line-count summary persisted into `SessionMeta`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDiffSummary {
    pub all_change: Option<WorkspaceDiffLineCounts>,
    pub files: u64,
}

/// Outcome of computing Git-backed workspace diff statistics.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceDiffGitResult {
    Ready(WorkspaceDiffSummary),
    NotAGitWorktree,
    NoCommits,
    Canceled,
    Unavailable(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalSnapshot {
    pub terminal_id: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalOpenSpec {
    pub session_id: SessionId,
    pub cwd: PathBuf,
    pub cols: u16,
    pub rows: u16,
    pub shell_program: String,
    pub shell_args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalOpenOutcome {
    pub terminal_id: String,
    pub cwd: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalAttachReplay {
    pub title: String,
    pub scrollback: String,
    /// Monotonic in-process chunk sequence covering `scrollback` (never serialized on the wire).
    #[serde(skip)]
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalOutboundEvent {
    #[serde(rename_all = "camelCase")]
    Data {
        terminal_id: String,
        data: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        replay: Option<bool>,
        /// Monotonic in-process chunk sequence assigned in the same critical section as scrollback.
        #[serde(skip)]
        seq: u64,
    },
    #[serde(rename_all = "camelCase")]
    Title { terminal_id: String, title: String },
    #[serde(rename_all = "camelCase")]
    Exit {
        terminal_id: String,
        exit_code: i32,
        #[serde(skip_serializing_if = "Option::is_none")]
        signal: Option<String>,
    },
}

pub trait TerminalEventSink: Send + Sync {
    fn on_terminal_event(&self, event: TerminalOutboundEvent);
}

pub trait PtyPort: Send + Sync {
    fn list_session_terminals(&self, session_id: &SessionId) -> Vec<TerminalSnapshot>;
    /// Returns live OS PIDs of interactive terminals owned by `session_id`.
    fn list_session_terminal_pids(&self, _session_id: &SessionId) -> Vec<u32> {
        Vec::new()
    }
    fn open_terminal(&self, spec: TerminalOpenSpec) -> PortResult<TerminalOpenOutcome>;
    fn attach_terminal(
        &self,
        terminal_id: &str,
        cols: u16,
        rows: u16,
    ) -> PortResult<TerminalAttachReplay>;
    fn write_terminal_input(&self, terminal_id: &str, data: &str) -> PortResult<()>;
    fn resize_terminal(&self, terminal_id: &str, cols: u16, rows: u16) -> PortResult<()>;
    fn close_terminal(&self, terminal_id: &str) -> PortResult<()>;
    fn close_session_terminals(&self, session_id: &SessionId);
    fn close_all_terminals(&self);
    fn register_sink(&self, sink_id: u64, sink: Arc<dyn TerminalEventSink>);
    fn unregister_sink(&self, sink_id: u64);
}

#[derive(Default)]
pub struct UnavailablePtyPort;

impl PtyPort for UnavailablePtyPort {
    fn list_session_terminals(&self, _session_id: &SessionId) -> Vec<TerminalSnapshot> {
        Vec::new()
    }

    fn open_terminal(&self, _spec: TerminalOpenSpec) -> PortResult<TerminalOpenOutcome> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "terminal_error: PTY service unavailable",
        ))
    }

    fn attach_terminal(
        &self,
        _terminal_id: &str,
        _cols: u16,
        _rows: u16,
    ) -> PortResult<TerminalAttachReplay> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "terminal_error: PTY service unavailable",
        ))
    }

    fn write_terminal_input(&self, _terminal_id: &str, _data: &str) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "terminal_error: PTY service unavailable",
        ))
    }

    fn resize_terminal(&self, _terminal_id: &str, _cols: u16, _rows: u16) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "terminal_error: PTY service unavailable",
        ))
    }

    fn close_terminal(&self, _terminal_id: &str) -> PortResult<()> {
        Ok(())
    }

    fn close_session_terminals(&self, _session_id: &SessionId) {}

    fn close_all_terminals(&self) {}

    fn register_sink(&self, _sink_id: u64, _sink: Arc<dyn TerminalEventSink>) {}

    fn unregister_sink(&self, _sink_id: u64) {}
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomationProgramContext {
    pub session_id: SessionId,
    pub workspace_id: WorkspaceId,
    #[serde(rename = "now")]
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AutomationProgramEvaluation {
    pub matched: Option<AutomationMatchResult>,
    pub reads: Vec<String>,
    pub evidence: Vec<AutomationEvidenceEntry>,
}

pub trait AutomationHostOps: Send + Sync {
    fn read_resource(
        &self,
        resource: &str,
        parameters: &Value,
    ) -> PortResult<AutomationReadObservation>;
    fn session_workdir(&self) -> Option<PathBuf>;
    fn command_env(&self) -> BTreeMap<String, String>;
    fn override_fetch(&self, _request: &Value) -> Option<PortResult<Value>> {
        None
    }
}

pub trait AutomationSandboxPort: Send + Sync {
    fn validate_program(&self, source: &str, context: &AutomationProgramContext) -> PortResult<()>;
    fn evaluate_program(
        &self,
        source: &str,
        context: &AutomationProgramContext,
        host_ops: Arc<dyn AutomationHostOps>,
    ) -> PortResult<AutomationProgramEvaluation>;
}

#[derive(Default)]
pub struct UnavailableAutomationSandbox;

impl AutomationSandboxPort for UnavailableAutomationSandbox {
    fn validate_program(
        &self,
        _source: &str,
        _context: &AutomationProgramContext,
    ) -> PortResult<()> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation sandbox unavailable",
        ))
    }

    fn evaluate_program(
        &self,
        _source: &str,
        _context: &AutomationProgramContext,
        _host_ops: Arc<dyn AutomationHostOps>,
    ) -> PortResult<AutomationProgramEvaluation> {
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "automation sandbox unavailable",
        ))
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubMergeQueueFailure {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubPullRequestSnapshot {
    pub url: String,
    pub repository: String,
    pub pr_number: u64,
    pub state: String,
    #[serde(default)]
    pub draft: bool,
    pub merged: bool,
    pub head_sha: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_repository: Option<String>,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ci_state: Option<String>,
    #[serde(default)]
    pub ci_state_unknown: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_ci_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_state: Option<String>,
    #[serde(default)]
    pub merge_queue_enabled: bool,
    #[serde(default)]
    pub queued_for_merge: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merge_queue_failure: Option<GithubMergeQueueFailure>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubWorkflowRunItem {
    pub id: u64,
    pub name: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    pub head_sha: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_attempt: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pr_numbers: Vec<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubWorkflowRunsSnapshot {
    pub repository: String,
    pub head_sha: String,
    pub revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gap: Option<String>,
    pub runs: Vec<GithubWorkflowRunItem>,
    pub observed_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GithubPollError {
    pub kind: String,
    pub retry_after_ms: Option<i64>,
    pub message: String,
}

pub trait GithubPollerClientPort: Send + Sync {
    fn fetch_pull_request(
        &self,
        repository: &str,
        pr_number: u64,
        token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError>;
    fn fetch_workflow_runs(
        &self,
        repository: &str,
        head_sha: &str,
        token: Option<&str>,
    ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError>;
    /// Discovers the newest open and newest merged/closed same-repo PRs for `branch`.
    fn discover_pull_requests_by_branch(
        &self,
        _repository: &str,
        _branch: &str,
        _token: Option<&str>,
    ) -> Result<Vec<GithubPullRequestSnapshot>, GithubPollError> {
        Ok(Vec::new())
    }
    /// Batched branch discovery keyed by branch name. Defaults to sequential calls.
    fn discover_pull_requests_by_branches(
        &self,
        repository: &str,
        branches: &[String],
        token: Option<&str>,
    ) -> Result<std::collections::HashMap<String, Vec<GithubPullRequestSnapshot>>, GithubPollError>
    {
        let mut out = std::collections::HashMap::new();
        for branch in branches {
            out.insert(
                branch.clone(),
                self.discover_pull_requests_by_branch(repository, branch, token)?,
            );
        }
        Ok(out)
    }
}

#[derive(Default)]
pub struct UnavailableGithubPollerClient;

impl GithubPollerClientPort for UnavailableGithubPollerClient {
    fn fetch_pull_request(
        &self,
        _repository: &str,
        _pr_number: u64,
        _token: Option<&str>,
    ) -> Result<GithubPullRequestSnapshot, GithubPollError> {
        Err(GithubPollError {
            kind: "unavailable".to_string(),
            retry_after_ms: None,
            message: "github poller client unavailable".to_string(),
        })
    }

    fn fetch_workflow_runs(
        &self,
        _repository: &str,
        _head_sha: &str,
        _token: Option<&str>,
    ) -> Result<GithubWorkflowRunsSnapshot, GithubPollError> {
        Err(GithubPollError {
            kind: "unavailable".to_string(),
            retry_after_ms: None,
            message: "github poller client unavailable".to_string(),
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviewCandidateRecord {
    pub session_id: SessionId,
    pub protocol: String,
    pub host: String,
    pub port: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dev_server_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    pub reported_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveInvocationContext {
    pub requester_user_id: String,
    pub source_turn_id: String,
    pub input_config: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification_origin_turn_ids: Option<Vec<String>>,
}

/// Credential and bootstrap variables a Lody process must never pass to an agent or a user
/// terminal. `lody-env` keeps its own copy because it cannot depend on ports; the entry crate
/// tests that both lists stay equal.
pub const CHILD_CREDENTIAL_ENV_BLOCKLIST: [&str; 14] = [
    "ELECTRON_RUN_AS_NODE",
    "LODY_APP_SERVER_HOST_SECRET",
    "LODY_APP_SERVER_RUNNER_TOKEN",
    "LODY_CLI_TOKEN",
    "LODY_AGENT_SESSION_ID",
    "LODY_ELECTRON_BOOTSTRAP",
    "LODY_ELECTRON_SESSION_TOKEN",
    "LODY_GIT_CRED_BROKER_STATE_FILE",
    "LODY_GIT_CRED_BROKER_TOKEN",
    "LODY_GIT_CRED_BROKER_URL",
    "LODY_GIT_CRED_CONTEXT_TOKEN",
    "LODY_MANAGED_GH_TOKEN_SHA256",
    "GH_TOKEN",
    "GITHUB_TOKEN",
];

/// Legacy launch guard sentinels matching `packages/shared/src/agent-account-profile.ts`
/// and `packages/shared/src/codex-auth-profile.ts`.
pub const AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD: &str = "\0lody-account-profile-v1";
pub const CODEX_PROFILE_LEGACY_LAUNCH_GUARD: &str = "\0lody-codex-profile-v1";

enum LegacyGuardKind {
    RuntimeOverride(&'static str, &'static str),
    Env(&'static str, &'static str),
}

fn managed_profile_legacy_guard(raw: &Value) -> Option<LegacyGuardKind> {
    if raw.get("codexAuth").is_some_and(|v| !v.is_null()) {
        return Some(LegacyGuardKind::RuntimeOverride(
            "codexPath",
            CODEX_PROFILE_LEGACY_LAUNCH_GUARD,
        ));
    }
    if raw.get("accountProfile").is_some_and(|v| !v.is_null()) {
        return match raw.get("agentType").and_then(Value::as_str) {
            Some("claude") => Some(LegacyGuardKind::RuntimeOverride(
                "claudeCodeExecutable",
                AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
            )),
            Some("grok") => Some(LegacyGuardKind::RuntimeOverride(
                "grokPath",
                AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
            )),
            Some("minimax") => Some(LegacyGuardKind::Env(
                "MINIMAX_CODE_PATH",
                AGENT_ACCOUNT_PROFILE_LEGACY_LAUNCH_GUARD,
            )),
            _ => None,
        };
    }
    None
}

/// Strips TS `encodeAgentAccountProfileConfig` legacy launch guards when reading a raw
/// provider config row, matching `stripManagedProfileLegacyGuards`.
pub fn strip_managed_profile_legacy_guards(raw: &Value) -> Value {
    let Some(guard) = managed_profile_legacy_guard(raw) else {
        return raw.clone();
    };
    let mut out = raw.clone();
    let Some(obj) = out.as_object_mut() else {
        return out;
    };
    match guard {
        LegacyGuardKind::RuntimeOverride(key, sentinel) => {
            if let Some(ro) = obj
                .get_mut("runtimeOverrides")
                .and_then(Value::as_object_mut)
                && ro.get(key).and_then(Value::as_str) == Some(sentinel)
            {
                ro.remove(key);
                if ro.is_empty() {
                    obj.remove("runtimeOverrides");
                }
            }
        }
        LegacyGuardKind::Env(key, sentinel) => {
            if let Some(env) = obj.get_mut("env").and_then(Value::as_object_mut)
                && env.get(key).and_then(Value::as_str) == Some(sentinel)
            {
                env.remove(key);
            }
        }
    }
    out
}

/// Encodes legacy launch guards onto a persisted provider config row so older clients
/// refuse to launch an isolated account on the default account, matching
/// `encodeAgentAccountProfileConfig`.
pub fn encode_managed_profile_legacy_guards(raw: &Value) -> Value {
    let Some(guard) = managed_profile_legacy_guard(raw) else {
        return raw.clone();
    };
    let mut out = raw.clone();
    let Some(obj) = out.as_object_mut() else {
        return out;
    };
    match guard {
        LegacyGuardKind::RuntimeOverride(key, sentinel) => {
            let ro = obj
                .entry("runtimeOverrides")
                .or_insert_with(|| Value::Object(serde_json::Map::new()));
            if let Some(map) = ro.as_object_mut() {
                map.insert(key.to_string(), Value::String(sentinel.to_string()));
            }
        }
        LegacyGuardKind::Env(key, sentinel) => {
            let env = obj
                .entry("env")
                .or_insert_with(|| Value::Object(serde_json::Map::new()));
            if let Some(map) = env.as_object_mut() {
                map.insert(key.to_string(), Value::String(sentinel.to_string()));
            }
        }
    }
    out
}

#[cfg(test)]
mod branch_tests {
    use super::*;

    #[test]
    fn git_branch_name_and_ref_conflict_invariants() {
        assert_eq!(
            GitBranchName::parse("  fix/today-blur  ").unwrap().as_str(),
            "fix/today-blur"
        );
        for invalid in [
            "",
            "-bad",
            "HEAD",
            "@",
            "feat..bar",
            "bad branch",
            "foo.lock",
            "a//b",
            ".hidden",
        ] {
            assert_eq!(
                GitBranchName::parse(invalid).unwrap_err().kind,
                PortErrorKind::InvalidInput,
                "expected invalid branch: {invalid}"
            );
        }
        assert!(has_git_branch_ref_conflict("main/sub", ["main"]));
        assert!(has_git_branch_ref_conflict("main", ["main/sub"]));
        assert!(!has_git_branch_ref_conflict("main-2", ["main"]));
    }

    #[test]
    fn worktree_branch_mode_preserves_restore_precedence_over_new_branch() {
        let custom = GitBranchName::parse("feat/custom").unwrap();
        let mode =
            WorktreeBranchMode::from_parts(Some("main"), Some("session/existing"), Some(&custom));
        assert_eq!(
            mode,
            WorktreeBranchMode::Restore {
                branch: "session/existing",
                base: Some("main"),
            }
        );
        assert_eq!(mode.new_branch(), None);
        assert_eq!(
            WorktreeBranchMode::from_parts(Some("main"), None, Some(&custom)),
            WorktreeBranchMode::NewBranch {
                name: &custom,
                base: Some("main"),
            }
        );
    }

    #[test]
    fn local_session_branch_flags_require_project_context() {
        assert!(validate_local_session_branch_flags(false, true, None, None).is_err());
        assert!(validate_local_session_branch_flags(false, false, Some("main"), None).is_err());
        assert!(validate_local_session_branch_flags(false, false, None, Some("feat/x")).is_err());
        let (base, new_br) =
            validate_local_session_branch_flags(true, true, Some("main"), Some("feat/x")).unwrap();
        assert_eq!(base, Some("main"));
        assert_eq!(new_br.unwrap().as_str(), "feat/x");
    }
}
