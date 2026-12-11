#![forbid(unsafe_code)]

mod authentication;
mod capabilities_probe;
pub mod launch;
mod managed_runtime;
pub mod protocol;
pub mod protocol_fsm;
mod quirks;
pub mod runtime_port;
pub mod sorbet;

pub use protocol::{ProtocolVersionCache, RpcId};
pub use protocol_fsm::{AcpProtocolMachine, AcpProtocolPhase, AcpSessionOpenMethod};
pub use runtime_port::{
    AgentRuntimePort, AgentSessionHandle, StdioAgentRuntime, UnavailableAgentRuntime,
};
pub use sorbet::{
    SorbetAuthMethodType, SorbetAuthenticationMethod, SorbetAvailableModel, SorbetControlCommand,
    SorbetControlPort, SorbetControlResult, SorbetCredentialSummary, SorbetCustomProvider,
    SorbetCustomProviderEdit, SorbetCustomProviderInput, SorbetCustomProviderModel,
    SorbetCustomProviderProtocol, SorbetHarnessFeedback, SorbetHostSettings,
    SorbetHostSettingsModelRef, SorbetHostSettingsNetwork, SorbetHostSettingsUpdate,
    SorbetNetworkMode, SorbetPermissionModeCeiling, SorbetSandboxMode, SorbetStoreMirror,
    StoreMirrorSink, StoreMirrorSubscription, UnavailableSorbetControl,
};

use crate::quirks::{AntigravityPlanTracker, PlanTranslation, translate_antigravity_plan_update};
use lody_ports::{
    AcpAuthenticateOutcome, AcpAuthenticateRequest, AcpAuthenticationProgress,
    AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus, AcpCapabilityRefreshOutcome,
    AcpEventSink, AcpFailure, AcpInboundEvent, AcpLauncherPort, AcpNativeActivity, AcpPhase,
    AcpPromptBlock, AcpProtocolVersion, AcpSessionArchiveMode, AcpSessionArchiveOutcome,
    AcpSessionPort, AcpSpawnSpec, AgentConfigRecord, ArtifactRegistryPort, ClockPort,
    IdGeneratorPort, InstalledArtifact, ManagedArtifactSource, McpHttpHeader, McpServerMount,
    McpServerTransport, PermissionDecision, PortError, PortErrorKind, PortResult, SteerVerdict,
};
use lody_telemetry::{ResultObserveExt as _, acp_span};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::Duration;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactManifestEntry {
    executable_rel_path: String,
    sha256: String,
    download_url: Option<String>,
}

fn sha256_bytes_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub struct ManagedArtifactInstaller {
    source: ManagedArtifactSource,
    install_root: PathBuf,
    proxy_url: Option<String>,
    in_flight: managed_runtime::InFlightRegistry,
    version_cache: protocol::ProtocolVersionCache,
    auth_coordinator: authentication::AcpAuthCoordinator,
}

impl ManagedArtifactInstaller {
    pub fn new(source: ManagedArtifactSource) -> Self {
        Self::with_install_root(source, PathBuf::from(".lody-oss/agent-binaries"))
    }

    pub fn with_install_root(
        source: ManagedArtifactSource,
        install_root: impl Into<PathBuf>,
    ) -> Self {
        Self {
            source,
            install_root: install_root.into(),
            proxy_url: None,
            in_flight: managed_runtime::InFlightRegistry::default(),
            version_cache: protocol::ProtocolVersionCache::default(),
            auth_coordinator: authentication::AcpAuthCoordinator::default(),
        }
    }

    pub fn with_proxy_url(mut self, proxy_url: Option<String>) -> Self {
        self.proxy_url = proxy_url;
        self
    }

    pub fn with_effects(
        mut self,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> Self {
        self.in_flight =
            managed_runtime::InFlightRegistry::with_effects(Arc::clone(&clock), Arc::clone(&ids));
        self.auth_coordinator = authentication::AcpAuthCoordinator::with_effects(clock, ids);
        self
    }

    fn verify_existing_file(path: &Path, expected_sha256: &str) -> PortResult<bool> {
        let Ok(bytes) = fs::read(path) else {
            return Ok(false);
        };
        Ok(sha256_bytes_hex(&bytes).eq_ignore_ascii_case(expected_sha256))
    }

    fn mark_executable(path: &Path) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755))
                .log_debug_if_err("acp.chmod_runtime");
        }
        #[cfg(not(unix))]
        {
            drop(path);
        }
    }

    fn fetch_remote_artifact(
        &self,
        base_url: &str,
        artifact_id: &str,
        version: &str,
    ) -> PortResult<InstalledArtifact> {
        let trimmed = base_url.trim_end_matches('/');
        let manifest_url = format!("{trimmed}/{artifact_id}/{version}/manifest.json");
        let install_dir = self.install_root.join(artifact_id).join(version);
        let proxy_url = self.proxy_url.clone();

        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

        rt.block_on(async move {
            let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(30));
            if let Some(proxy_raw) = proxy_url
                && let Ok(proxy) = reqwest::Proxy::all(&proxy_raw)
            {
                builder = builder.proxy(proxy);
            }
            let client = builder
                .build()
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

            let resp = client
                .get(&manifest_url)
                .send()
                .await
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            if !resp.status().is_success() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("artifact manifest HTTP {}", resp.status()),
                ));
            }
            let manifest: ArtifactManifestEntry = resp
                .json()
                .await
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

            let dest = install_dir.join(&manifest.executable_rel_path);
            if Self::verify_existing_file(&dest, &manifest.sha256)? {
                return Ok(InstalledArtifact {
                    artifact_id: artifact_id.to_string(),
                    version: version.to_string(),
                    executable_path: dest,
                    sha256_hex: manifest.sha256.to_ascii_lowercase(),
                });
            }

            let dl_url = manifest.download_url.unwrap_or_else(|| {
                format!(
                    "{trimmed}/{artifact_id}/{version}/{}",
                    manifest.executable_rel_path
                )
            });
            let bin_resp = client
                .get(&dl_url)
                .send()
                .await
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            if !bin_resp.status().is_success() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("artifact binary HTTP {}", bin_resp.status()),
                ));
            }
            let bytes = bin_resp
                .bytes()
                .await
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            let actual_sha = sha256_bytes_hex(&bytes);
            if !actual_sha.eq_ignore_ascii_case(&manifest.sha256) {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "artifact '{artifact_id}' SHA-256 mismatch: expected {}, got {actual_sha}",
                        manifest.sha256
                    ),
                ));
            }

            if let Some(parent) = dest.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            }
            let tmp = dest.with_extension("download.tmp");
            fs::write(&tmp, &bytes)
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;
            Self::mark_executable(&tmp);
            fs::rename(&tmp, &dest)
                .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

            Ok(InstalledArtifact {
                artifact_id: artifact_id.to_string(),
                version: version.to_string(),
                executable_path: dest,
                sha256_hex: actual_sha,
            })
        })
    }
}

impl ArtifactRegistryPort for ManagedArtifactInstaller {
    fn source(&self) -> &ManagedArtifactSource {
        &self.source
    }

    fn ensure_installed(&self, artifact_id: &str, version: &str) -> PortResult<InstalledArtifact> {
        match &self.source {
            ManagedArtifactSource::Disabled => {
                Err(PortError::capability_unavailable("managedRuntimeArtifacts"))
            }
            ManagedArtifactSource::OfflineBundle { bundle_dir } => {
                let version_dir = bundle_dir.join(artifact_id).join(version);
                let manifest_raw = fs::read_to_string(version_dir.join("manifest.json"))
                    .map_err(|e| PortError::new(PortErrorKind::NotFound, e.to_string()))?;
                let manifest: ArtifactManifestEntry = serde_json::from_str(&manifest_raw)
                    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
                let exe_path = version_dir.join(&manifest.executable_rel_path);
                if !Self::verify_existing_file(&exe_path, &manifest.sha256)? {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        format!("offline bundle SHA-256 verification failed for '{artifact_id}'"),
                    ));
                }
                Ok(InstalledArtifact {
                    artifact_id: artifact_id.to_string(),
                    version: version.to_string(),
                    executable_path: exe_path,
                    sha256_hex: manifest.sha256.to_ascii_lowercase(),
                })
            }
            ManagedArtifactSource::PublicDefault { base_url }
            | ManagedArtifactSource::Mirror { base_url } => {
                self.fetch_remote_artifact(base_url, artifact_id, version)
            }
        }
    }

    fn acp_binary_status(&self, agent_type: &str) -> PortResult<AcpBinaryStatus> {
        Ok(managed_runtime::query_acp_binary_status(
            &self.install_root,
            agent_type,
        ))
    }

    fn acp_binary_install(
        &self,
        agent_type: &str,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpBinaryInstallOutcome> {
        Ok(managed_runtime::install_acp_binary_deduped(
            &self.in_flight,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            agent_type,
            on_progress,
        ))
    }

    fn probe_acp_capabilities(
        &self,
        config: &AgentConfigRecord,
        read_model_options: bool,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        capabilities_probe::probe_acp_capabilities(
            &self.in_flight,
            &self.version_cache,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            config,
            read_model_options,
            on_progress,
        )
        .map_err(PortError::from)
    }

    fn authenticate_acp(
        &self,
        config: Option<&AgentConfigRecord>,
        request: &AcpAuthenticateRequest,
        on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome> {
        self.auth_coordinator.handle(
            &self.in_flight,
            &self.version_cache,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            config,
            request,
            on_progress,
        )
    }

    fn resolve_acp_launch_spec(
        &self,
        config: &AgentConfigRecord,
        cwd: &Path,
        mcp_mounts: Vec<McpServerMount>,
    ) -> PortResult<AcpSpawnSpec> {
        let noop = |_p: AcpBinaryProgress| {};
        let base_env = BTreeMap::new();
        let launch_req = launch::LaunchRequest::new(
            &self.in_flight,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            config,
            &base_env,
            &noop,
        );
        let launch = launch::resolve(&launch_req).map_err(PortError::from)?;
        Ok(AcpSpawnSpec {
            adapter_id: format!("{}:{}", config.cli_type, config.agent_type),
            command: launch.command,
            args: launch.args,
            cwd: cwd.to_path_buf(),
            env: launch.env,
            mcp_mounts,
            resume_session_id: None,
        })
    }
}

struct NoopAcpEventSink;
impl AcpEventSink for NoopAcpEventSink {
    fn on_acp_event(&self, _event: AcpInboundEvent) {}
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SteerTransport {
    Request { method: String },
    Prompt { meta_namespace: &'static str },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AcknowledgedSteerCapability {
    transport: SteerTransport,
    applied_notification_method: String,
}

fn parse_acknowledged_steer_capability(init_res: &Value) -> Option<AcknowledgedSteerCapability> {
    let meta = init_res.get("agentCapabilities")?.get("_meta")?;

    if let Some(steering) = meta.get("lody").and_then(|l| l.get("steering"))
        && steering.get("version").and_then(Value::as_u64) == Some(1)
        && matches!(
            steering.get("upstreamTurn").and_then(Value::as_str),
            Some("same" | "handoff")
        )
        && matches!(
            steering.get("configPolicy").and_then(Value::as_str),
            Some("active" | "apply")
        )
    {
        match steering.get("transport").and_then(Value::as_str) {
            Some("request") => {
                return Some(AcknowledgedSteerCapability {
                    transport: SteerTransport::Request {
                        method: "_lody/session/steer".to_string(),
                    },
                    applied_notification_method: "lody/session/steer_applied".to_string(),
                });
            }
            Some("prompt") => {
                return Some(AcknowledgedSteerCapability {
                    transport: SteerTransport::Prompt {
                        meta_namespace: "lody",
                    },
                    applied_notification_method: "lody/session/steer_applied".to_string(),
                });
            }
            _ => {}
        }
    }

    if let Some(codex) = meta.get("codex").and_then(|c| c.get("steer"))
        && codex.get("method").and_then(Value::as_str) == Some("_session/steering")
        && codex.get("upstreamTurn").and_then(Value::as_str) == Some("same")
        && codex.get("configPolicy").and_then(Value::as_str) == Some("active")
        && let Some(applied) = codex
            .get("appliedNotification")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        let normalized = applied.trim_start_matches('_');
        if !normalized.is_empty() {
            return Some(AcknowledgedSteerCapability {
                transport: SteerTransport::Request {
                    method: "_session/steering".to_string(),
                },
                applied_notification_method: normalized.to_string(),
            });
        }
    }

    if let Some(claude) = meta.get("claudeCode").and_then(|c| c.get("steer"))
        && let Some(applied) = claude
            .get("appliedNotification")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        let normalized = applied.trim_start_matches('_');
        if !normalized.is_empty() {
            return Some(AcknowledgedSteerCapability {
                transport: SteerTransport::Prompt {
                    meta_namespace: "claudeCode",
                },
                applied_notification_method: normalized.to_string(),
            });
        }
    }

    None
}

fn parse_lody_extension_capabilities(
    init_res: &Value,
) -> (
    bool,
    Option<AcpSessionArchiveMode>,
    Option<AcknowledgedSteerCapability>,
) {
    let steer_cap = parse_acknowledged_steer_capability(init_res);
    let Some(lody) = init_res
        .get("agentCapabilities")
        .and_then(|c| c.get("_meta"))
        .and_then(|m| m.get("lody"))
    else {
        return (false, None, steer_cap);
    };

    let session_activity = lody
        .get("sessionActivity")
        .and_then(|v| v.get("version"))
        .and_then(Value::as_u64)
        == Some(1);

    let archive_mode = lody.get("sessionArchive").and_then(|sa| {
        if sa.get("version").and_then(Value::as_u64) != Some(1) {
            return None;
        }
        match sa.get("mode").and_then(Value::as_str)? {
            "native" => Some(AcpSessionArchiveMode::Native),
            "title-marker" => Some(AcpSessionArchiveMode::TitleMarker),
            _ => None,
        }
    });

    (session_activity, archive_mode, steer_cap)
}

pub struct StdioAcpLauncher {
    max_concurrent_starts: usize,
    handshake_timeout: Duration,
    cold_npx_handshake_timeout: Duration,
}

impl StdioAcpLauncher {
    pub fn new(max_concurrent_starts: usize) -> Self {
        Self {
            max_concurrent_starts: max_concurrent_starts.max(1),
            handshake_timeout: launch::ACP_INIT_TIMEOUT,
            cold_npx_handshake_timeout: launch::ACP_COLD_NPX_INIT_TIMEOUT,
        }
    }

    pub fn with_handshake_timeout(mut self, timeout: Duration) -> Self {
        self.handshake_timeout = timeout;
        self
    }

    pub fn with_cold_npx_handshake_timeout(mut self, timeout: Duration) -> Self {
        self.cold_npx_handshake_timeout = timeout;
        self
    }

    fn effective_handshake_timeout(&self, spec: &AcpSpawnSpec) -> Duration {
        let cmd_name = spec
            .command
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let looks_npx =
            matches!(cmd_name, "npx" | "npx.cmd" | "npx.exe") || spec.env.contains_key("DSH_HOME");
        if looks_npx {
            self.cold_npx_handshake_timeout
        } else {
            self.handshake_timeout
        }
    }
}

impl Default for StdioAcpLauncher {
    fn default() -> Self {
        Self::new(2)
    }
}

impl AcpLauncherPort for StdioAcpLauncher {
    fn max_concurrent_starts(&self) -> usize {
        self.max_concurrent_starts
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        let timeout = self.effective_handshake_timeout(spec);
        let session = StdioAcpSession::spawn(spec, sink, timeout).map_err(PortError::from)?;
        Ok(Box::new(session))
    }

    fn set_session_archived(
        &self,
        spec: &AcpSpawnSpec,
        native_session_id: &str,
        archived: bool,
    ) -> PortResult<AcpSessionArchiveOutcome> {
        let temp_dir = tempfile::Builder::new()
            .prefix("lody-session-archive-")
            .tempdir()
            .map_err(|e| PortError::new(PortErrorKind::Unavailable, e.to_string()))?;

        let isolated_spec = AcpSpawnSpec {
            adapter_id: spec.adapter_id.clone(),
            command: spec.command.clone(),
            args: spec.args.clone(),
            cwd: temp_dir.path().to_path_buf(),
            env: spec.env.clone(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
        };

        let shared = spawn_acp_process(&isolated_spec, Arc::new(NoopAcpEventSink))
            .map_err(PortError::from)?;
        let timeout = self.effective_handshake_timeout(spec);
        let outcome = (|| -> Result<AcpSessionArchiveOutcome, AcpFailure> {
            let init_res = shared.call_blocking(
                "initialize",
                json!({
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "terminal": false,
                        "fs": { "readTextFile": false, "writeTextFile": false }
                    },
                    "clientInfo": { "name": "lody", "version": "0.1.0" }
                }),
                timeout,
            )?;
            let (_, archive_mode, _) = parse_lody_extension_capabilities(&init_res);
            let Some(mode) = archive_mode else {
                return Ok(AcpSessionArchiveOutcome::Unsupported);
            };
            let method = if archived {
                "_lody/session/archive"
            } else {
                "_lody/session/unarchive"
            };
            drop(shared.call_blocking(
                method,
                json!({ "sessionId": native_session_id }),
                timeout,
            )?);
            Ok(match mode {
                AcpSessionArchiveMode::Native => AcpSessionArchiveOutcome::Native,
                AcpSessionArchiveMode::TitleMarker => AcpSessionArchiveOutcome::TitleMarker,
            })
        })();

        shared.terminate_child();
        outcome.map_err(PortError::from)
    }
}

struct SteerWaiter {
    session_id: String,
    applied_notification_method: String,
    rpc_id: u64,
    target_prompt_id: u64,
    is_prompt_transport: bool,
    submission_settled: bool,
    turn_completed: bool,
    verdict_tx: mpsc::Sender<Result<SteerVerdict, AcpFailure>>,
}

const STEER_WAIT_TIMEOUT: Duration = Duration::from_secs(15);
const JSONRPC_INVALID_REQUEST_CODE: i64 = -32600;
const JSONRPC_METHOD_NOT_FOUND_CODE: i64 = -32601;

#[derive(Clone)]
struct HttpMcpBridgeTarget {
    url: String,
    bearer_token: Option<String>,
    headers: Vec<McpHttpHeader>,
}

const MAX_ACP_STDERR_TAIL_LINES: usize = 16;
const MAX_ACP_STDERR_LINE_CHARS: usize = 512;

fn is_acp_stderr_error_line(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    lower.contains("error")
        || lower.contains("fatal")
        || lower.contains("panic")
        || lower.contains("exception")
        || lower.contains("traceback")
        || lower.contains("unauthorized")
        || lower.contains("econnrefused")
        || lower.contains("enoent")
        || lower.contains("status 401")
        || lower.contains("status 403")
        || lower.contains("status 500")
}

fn truncate_stderr_line(line: &str) -> String {
    let trimmed = line.trim();
    if trimmed.chars().count() <= MAX_ACP_STDERR_LINE_CHARS {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(MAX_ACP_STDERR_LINE_CHARS).collect();
    out.push_str("...");
    out
}

struct PendingRpcWaiter {
    method: String,
    tx: mpsc::Sender<Result<Value, AcpFailure>>,
}

#[derive(Default)]
struct PendingRpcTable {
    closed: Option<AcpFailure>,
    waiters: HashMap<RpcId, PendingRpcWaiter>,
}

impl PendingRpcTable {
    fn remove_matching(&mut self, id: &RpcId) -> Option<PendingRpcWaiter> {
        if let Some(waiter) = self.waiters.remove(id) {
            return Some(waiter);
        }
        if let RpcId::Str(raw) = id
            && let Ok(num) = raw.parse::<u64>()
        {
            return self.waiters.remove(&RpcId::Uint(num));
        }
        None
    }

    fn close_with(&mut self, failure: AcpFailure) {
        self.closed = Some(failure.clone());
        for (_, waiter) in self.waiters.drain() {
            waiter
                .tx
                .send(Err(failure.clone()))
                .log_trace_if_err("acp.pending_rpc_close_send");
        }
    }
}

#[derive(Default)]
struct PendingSteerTable {
    closed: Option<AcpFailure>,
    waiters: HashMap<String, SteerWaiter>,
}

impl PendingSteerTable {
    fn close_with(&mut self, failure: AcpFailure) {
        self.closed = Some(failure.clone());
        for (_, waiter) in self.waiters.drain() {
            waiter
                .verdict_tx
                .send(Err(failure.clone()))
                .log_trace_if_err("acp.steer_close_send");
        }
    }
}

fn phase_for_method(method: &str) -> AcpPhase {
    match method {
        "initialize" => AcpPhase::Initialize,
        "session/new" | "session/resume" | "session/load" => AcpPhase::SessionOpen,
        "authenticate" | "auth/login" => AcpPhase::Authenticate,
        "session/prompt" => AcpPhase::Prompt,
        "session/set_config_option" | "session/set_mode" | "session/set_model" => {
            AcpPhase::ConfigOption
        }
        "session/cancel" => AcpPhase::Cancel,
        "_lody/session/archive" | "_lody/session/unarchive" => AcpPhase::Archive,
        _ => AcpPhase::Running,
    }
}

struct SharedProcessState {
    pid: u32,
    adapter_id: String,
    is_antigravity: bool,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Child>,
    stderr_tail: Mutex<VecDeque<String>>,
    pending_rpc: Mutex<PendingRpcTable>,
    steer_waiters: Mutex<PendingSteerTable>,
    pending_permissions: Mutex<HashMap<String, Value>>,
    mcp_http_bridges: Mutex<HashMap<String, HttpMcpBridgeTarget>>,
    plan_tracker: Mutex<AntigravityPlanTracker>,
    last_phase: Mutex<AcpPhase>,
    init_rpc_id: AtomicU64,
    session_new_rpc_id: AtomicU64,
    advertises_session_activity: AtomicBool,
    v2_protocol: AtomicBool,
    v2_prompt_accepted: AtomicBool,
    current_acp_session_id: Mutex<Option<String>>,
    protocol_fsm: Mutex<protocol_fsm::AcpProtocolMachine>,
    active_prompt_id: AtomicU64,
    prompt_in_flight: AtomicBool,
    terminated: AtomicBool,
    next_rpc_id: AtomicU64,
}

impl SharedProcessState {
    fn record_stderr_line(&self, line: String) {
        let mut tail = self.stderr_tail.lock();
        if tail.len() >= MAX_ACP_STDERR_TAIL_LINES {
            tail.pop_front();
        }
        tail.push_back(line);
    }

    fn stderr_summary(&self) -> String {
        let tail = self.stderr_tail.lock();
        if tail.is_empty() {
            return String::new();
        }
        tail.iter().cloned().collect::<Vec<_>>().join(" | ")
    }

    fn close_pending_with(&self, failure: AcpFailure) {
        self.pending_rpc.lock().close_with(failure.clone());
        self.steer_waiters.lock().close_with(failure);
    }

    fn write_json(&self, payload: &Value) -> Result<(), AcpFailure> {
        let mut guard = self.stdin.lock();
        let Some(stdin) = guard.as_mut() else {
            return Err(AcpFailure::TransportIo {
                operation: "acp_stdin_write".to_string(),
                detail: "acp stdin closed".to_string(),
            });
        };
        let encoded = serde_json::to_string(payload).map_err(|e| AcpFailure::TransportIo {
            operation: "jsonrpc_serialize".to_string(),
            detail: e.to_string(),
        })?;
        writeln!(stdin, "{encoded}")
            .and_then(|()| stdin.flush())
            .map_err(|e| AcpFailure::TransportIo {
                operation: "acp_stdin_write".to_string(),
                detail: e.to_string(),
            })
    }

    fn call_blocking(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AcpFailure> {
        self.call_blocking_with_id(method, params, timeout, None)
    }

    fn call_blocking_with_id(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        tracked_id_slot: Option<&AtomicU64>,
    ) -> Result<Value, AcpFailure> {
        let req_id = self.next_rpc_id.fetch_add(1, Ordering::SeqCst);
        if let Some(slot) = tracked_id_slot {
            slot.store(req_id, Ordering::SeqCst);
        }
        self.call_blocking_rpc_id(RpcId::Uint(req_id), method, params, timeout)
    }

    fn call_blocking_rpc_id(
        &self,
        rpc_id: RpcId,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AcpFailure> {
        *self.last_phase.lock() = phase_for_method(method);
        let (tx, rx) = mpsc::channel();
        {
            let mut table = self.pending_rpc.lock();
            if let Some(ref closed) = table.closed {
                return Err(closed.clone());
            }
            table.waiters.insert(
                rpc_id.clone(),
                PendingRpcWaiter {
                    method: method.to_string(),
                    tx,
                },
            );
        }
        if let Err(err) = self.write_json(&json!({
            "jsonrpc": "2.0",
            "id": rpc_id.to_json(),
            "method": method,
            "params": params,
        })) {
            let mut table = self.pending_rpc.lock();
            drop(table.waiters.remove(&rpc_id));
            if let Some(closed) = table.closed.clone() {
                return Err(closed);
            }
            return Err(err);
        }
        match rx.recv_timeout(timeout) {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(failure)) => Err(failure),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let closed = self.pending_rpc.lock().closed.clone();
                Err(closed.unwrap_or_else(|| AcpFailure::ProcessCrashed {
                    exit: None,
                    phase: phase_for_method(method),
                    stderr_tail: self.stderr_summary(),
                }))
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut table = self.pending_rpc.lock();
                drop(table.waiters.remove(&rpc_id));
                if let Some(closed) = table.closed.clone() {
                    return Err(closed);
                }
                Err(AcpFailure::Timeout {
                    operation: method.to_string(),
                    timeout_ms: u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX),
                })
            }
        }
    }

    fn terminate_child(&self) {
        if self.terminated.swap(true, Ordering::SeqCst) {
            return;
        }
        self.protocol_fsm.lock().on_closed();
        self.close_pending_with(AcpFailure::TransportIo {
            operation: "acp_process".to_string(),
            detail: "ACP process terminated".to_string(),
        });
        drop(self.stdin.lock().take());
        for _ in 0..10 {
            if let Ok(Some(_)) = self.child.lock().try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(15));
        }
        #[cfg(unix)]
        if self.pid > 0 {
            let neg_pgid = format!("-{}", self.pid);
            Command::new("kill")
                .args(["-KILL", &neg_pgid])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .log_trace_if_err("acp.kill_pgid");
        }
        {
            let mut child = self.child.lock();
            child.kill().log_trace_if_err("acp.child_kill");
            child.wait().log_trace_if_err("acp.child_wait");
        }
    }
}

fn run_stderr_reader(stderr: ChildStderr, shared: Arc<SharedProcessState>) {
    let reader = BufReader::new(stderr);
    for line_res in reader.lines() {
        let Ok(raw_line) = line_res else {
            break;
        };
        let line = truncate_stderr_line(&raw_line);
        if line.is_empty() {
            continue;
        }
        shared.record_stderr_line(line.clone());
        if is_acp_stderr_error_line(&line) {
            lody_telemetry::tracing::warn!(
                adapter_id = %shared.adapter_id,
                pid = shared.pid,
                stderr = %line,
                "acp process stderr error"
            );
        } else {
            lody_telemetry::tracing::debug!(
                adapter_id = %shared.adapter_id,
                pid = shared.pid,
                stderr = %line,
                "acp process stderr"
            );
        }
    }
}

fn spawn_acp_process(
    spec: &AcpSpawnSpec,
    sink: Arc<dyn AcpEventSink>,
) -> Result<Arc<SharedProcessState>, AcpFailure> {
    let _span = acp_span("spawn_process", &spec.adapter_id).entered();
    let mut cmd = Command::new(&spec.command);
    cmd.args(&spec.args)
        .current_dir(&spec.cwd)
        .envs(&spec.env)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = cmd.spawn().map_err(|e| {
        lody_telemetry::tracing::warn!(
            adapter_id = %spec.adapter_id,
            command = %spec.command.display(),
            cwd = %spec.cwd.display(),
            error = %e,
            "failed spawning acp process"
        );
        AcpFailure::ProcessSpawn {
            command: spec.command.to_string_lossy().into_owned(),
            detail: e.to_string(),
        }
    })?;

    let pid = child.id();
    lody_telemetry::tracing::debug!(
        adapter_id = %spec.adapter_id,
        command = %spec.command.display(),
        pid = pid,
        cwd = %spec.cwd.display(),
        "spawned acp process"
    );
    let stderr = child.stderr.take();
    let stdin = match child.stdin.take() {
        Some(s) => s,
        None => {
            child.kill().log_trace_if_err("acp.missing_stdin_kill");
            child.wait().log_trace_if_err("acp.missing_stdin_wait");
            return Err(AcpFailure::TransportIo {
                operation: "spawn_acp_stdin".to_string(),
                detail: "missing acp stdin".to_string(),
            });
        }
    };
    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            child.kill().log_trace_if_err("acp.missing_stdout_kill");
            child.wait().log_trace_if_err("acp.missing_stdout_wait");
            return Err(AcpFailure::TransportIo {
                operation: "spawn_acp_stdout".to_string(),
                detail: "missing acp stdout".to_string(),
            });
        }
    };

    let mut mcp_http_bridges = HashMap::new();
    for m in &spec.mcp_mounts {
        if let McpServerTransport::Http {
            url,
            bearer_token,
            headers,
        } = &m.transport
        {
            mcp_http_bridges.insert(
                m.name.clone(),
                HttpMcpBridgeTarget {
                    url: url.clone(),
                    bearer_token: bearer_token.clone(),
                    headers: headers.clone(),
                },
            );
        }
    }

    let is_antigravity = spec.adapter_id.to_ascii_lowercase().contains("antigravity");
    let shared = Arc::new(SharedProcessState {
        pid,
        adapter_id: spec.adapter_id.clone(),
        is_antigravity,
        stdin: Mutex::new(Some(stdin)),
        child: Mutex::new(child),
        stderr_tail: Mutex::new(VecDeque::with_capacity(MAX_ACP_STDERR_TAIL_LINES)),
        pending_rpc: Mutex::new(PendingRpcTable::default()),
        steer_waiters: Mutex::new(PendingSteerTable::default()),
        pending_permissions: Mutex::new(HashMap::new()),
        mcp_http_bridges: Mutex::new(mcp_http_bridges),
        plan_tracker: Mutex::new(AntigravityPlanTracker::new()),
        last_phase: Mutex::new(AcpPhase::Initialize),
        init_rpc_id: AtomicU64::new(0),
        session_new_rpc_id: AtomicU64::new(0),
        advertises_session_activity: AtomicBool::new(false),
        v2_protocol: AtomicBool::new(false),
        v2_prompt_accepted: AtomicBool::new(false),
        current_acp_session_id: Mutex::new(None),
        protocol_fsm: Mutex::new(protocol_fsm::AcpProtocolMachine::new()),
        active_prompt_id: AtomicU64::new(0),
        prompt_in_flight: AtomicBool::new(false),
        terminated: AtomicBool::new(false),
        next_rpc_id: AtomicU64::new(1),
    });

    if let Some(stderr_pipe) = stderr {
        let stderr_shared = Arc::clone(&shared);
        thread::spawn(move || run_stderr_reader(stderr_pipe, stderr_shared));
    }
    let reader_shared = Arc::clone(&shared);
    thread::spawn(move || run_stdout_reader(stdout, reader_shared, sink));
    Ok(shared)
}

pub struct StdioAcpSession {
    acp_session_id: String,
    protocol_version: AcpProtocolVersion,
    advertises_session_activity: bool,
    steer_capability: Option<AcknowledgedSteerCapability>,
    shared: Arc<SharedProcessState>,
}

impl StdioAcpSession {
    fn spawn(
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
        handshake_timeout: Duration,
    ) -> Result<Self, AcpFailure> {
        let shared = spawn_acp_process(spec, sink)?;

        let handshake = (|| -> Result<
            (
                String,
                AcpProtocolVersion,
                bool,
                Option<AcknowledgedSteerCapability>,
            ),
            AcpFailure,
        > {
            let (protocol_version, init_res) = match shared.call_blocking_with_id(
                "initialize",
                protocol::v2_initialize_params(false),
                handshake_timeout,
                Some(&shared.init_rpc_id),
            ) {
                Ok(res) => {
                    if protocol::is_valid_v2_init_result(&res) {
                        (AcpProtocolVersion::V2, res)
                    } else {
                        (AcpProtocolVersion::V1, res)
                    }
                }
                Err(AcpFailure::AgentRpc {
                    code,
                    ref message,
                    ref data,
                    ..
                }) => {
                    let err_obj = protocol::JsonRpcErrorObj {
                        code,
                        message: message.clone(),
                        data: data.clone(),
                    };
                    if protocol::is_v2_downgrade_error(&err_obj) {
                        lody_telemetry::tracing::warn!(
                            adapter_id = %shared.adapter_id,
                            pid = shared.pid,
                            code = err_obj.code,
                            message = %err_obj.message,
                            "acp v2 initialize downgraded to v1"
                        );
                        let v1_res = shared.call_blocking_with_id(
                            "initialize",
                            protocol::v1_initialize_params(false),
                            handshake_timeout,
                            Some(&shared.init_rpc_id),
                        )?;
                        (AcpProtocolVersion::V1, v1_res)
                    } else {
                        return Err(AcpFailure::ProtocolNegotiation {
                            detail: format!(
                                "ACP initialize error ({}): {}",
                                err_obj.code, err_obj.message
                            ),
                        });
                    }
                }
                Err(err) => return Err(err),
            };

            let negotiated = protocol::extract_negotiated_capabilities(protocol_version, &init_res);
            shared
                .protocol_fsm
                .lock()
                .on_initialized(protocol_version, negotiated.session_resume)
                .map_err(|e| AcpFailure::ProtocolNegotiation { detail: e.message })?;
            let (mut advertises_activity, _, steer_capability) =
                parse_lody_extension_capabilities(&init_res);
            if protocol_version == AcpProtocolVersion::V2 {
                advertises_activity = true;
            }
            shared
                .v2_protocol
                .store(protocol_version == AcpProtocolVersion::V2, Ordering::SeqCst);
            shared
                .advertises_session_activity
                .store(advertises_activity, Ordering::SeqCst);

            let mcp_servers: Vec<Value> = spec
                .mcp_mounts
                .iter()
                .map(|m| match &m.transport {
                    McpServerTransport::Http {
                        url,
                        bearer_token,
                        headers,
                    } => {
                        if protocol_version == AcpProtocolVersion::V2
                            && negotiated.mcp_acp_channel
                        {
                            json!({
                                "type": "acp",
                                "name": m.name,
                                "serverId": m.name,
                            })
                        } else {
                            let mut headers_json: Vec<Value> = headers
                                .iter()
                                .map(|h| json!({ "name": h.name, "value": h.value }))
                                .collect();
                            let has_auth = headers
                                .iter()
                                .any(|h| h.name.eq_ignore_ascii_case("authorization"));
                            if !has_auth
                                && let Some(tok) = bearer_token
                                && !tok.trim().is_empty()
                            {
                                headers_json.push(json!({
                                    "name": "Authorization",
                                    "value": format!("Bearer {tok}"),
                                }));
                            }
                            json!({
                                "name": m.name,
                                "type": "http",
                                "url": url,
                                "headers": headers_json,
                            })
                        }
                    }
                    McpServerTransport::Stdio { command, args, env } => {
                        let env_json: Vec<Value> = env
                            .iter()
                            .map(|e| json!({ "name": e.name, "value": e.value }))
                            .collect();
                        if protocol_version == AcpProtocolVersion::V2 {
                            json!({
                                "type": "stdio",
                                "name": m.name,
                                "command": command,
                                "args": args,
                                "env": env_json,
                            })
                        } else {
                            json!({
                                "name": m.name,
                                "command": command,
                                "args": args,
                                "env": env_json,
                            })
                        }
                    }
                })
                .collect();

            let open_method = shared
                .protocol_fsm
                .lock()
                .select_session_open_method(spec.resume_session_id.as_deref())
                .map_err(|e| AcpFailure::ProtocolNegotiation { detail: e.message })?;
            let resumed_sid = match open_method {
                protocol_fsm::AcpSessionOpenMethod::Resume {
                    session_id: existing_sid,
                } => match shared.call_blocking(
                    "session/resume",
                    json!({
                        "sessionId": existing_sid,
                        "cwd": spec.cwd,
                        "mcpServers": mcp_servers,
                    }),
                    handshake_timeout,
                ) {
                    Ok(resume_res) => Some(
                        resume_res
                            .get("sessionId")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or(&existing_sid)
                            .to_string(),
                    ),
                    Err(err)
                        if matches!(
                            err,
                            AcpFailure::AgentRpc { .. }
                                | AcpFailure::SessionNotFound { .. }
                                | AcpFailure::Unsupported(_)
                        ) =>
                    {
                        lody_telemetry::tracing::warn!(
                            adapter_id = %shared.adapter_id,
                            pid = shared.pid,
                            resume_session_id = %existing_sid,
                            error = %err,
                            "acp session/resume failed; falling back to session/new"
                        );
                        None
                    }
                    Err(err) => return Err(err),
                },
                protocol_fsm::AcpSessionOpenMethod::New => None,
            };

            let sid = match resumed_sid {
                Some(existing) => existing,
                None => {
                    let new_res = shared.call_blocking_with_id(
                        "session/new",
                        json!({
                            "cwd": spec.cwd,
                            "mcpServers": mcp_servers,
                        }),
                        handshake_timeout,
                        Some(&shared.session_new_rpc_id),
                    )?;

                    new_res
                        .get("sessionId")
                        .and_then(Value::as_str)
                        .ok_or_else(|| AcpFailure::ProtocolNegotiation {
                            detail: format!("missing sessionId in session/new response: {new_res}"),
                        })
                        .map(ToOwned::to_owned)?
                }
            };
            shared
                .protocol_fsm
                .lock()
                .on_session_opened(sid.clone())
                .map_err(|e| AcpFailure::ProtocolNegotiation { detail: e.message })?;
            *shared.current_acp_session_id.lock() = Some(sid.clone());
            *shared.last_phase.lock() = AcpPhase::Running;
            Ok((sid, protocol_version, advertises_activity, steer_capability))
        })();

        match handshake {
            Ok((
                acp_session_id,
                protocol_version,
                advertises_session_activity,
                steer_capability,
            )) => {
                lody_telemetry::tracing::debug!(
                    adapter_id = %shared.adapter_id,
                    pid = shared.pid,
                    acp_session_id = %acp_session_id,
                    protocol_version = ?protocol_version,
                    "acp session handshake ready"
                );
                Ok(Self {
                    acp_session_id,
                    protocol_version,
                    advertises_session_activity,
                    steer_capability,
                    shared,
                })
            }
            Err(err) => {
                let stderr_tail = shared.stderr_summary();
                lody_telemetry::tracing::warn!(
                    adapter_id = %shared.adapter_id,
                    pid = shared.pid,
                    error = %err,
                    stderr_tail = %stderr_tail,
                    "acp session handshake failed"
                );
                shared.terminate_child();
                Err(err)
            }
        }
    }
}

impl Drop for StdioAcpSession {
    fn drop(&mut self) {
        self.shared.terminate_child();
    }
}

enum PermissionReply {
    Selected(String),
    Cancelled,
}

impl TryFrom<&PermissionDecision> for PermissionReply {
    type Error = AcpFailure;

    fn try_from(decision: &PermissionDecision) -> Result<Self, Self::Error> {
        if decision.cancelled {
            return Ok(Self::Cancelled);
        }
        match decision
            .selected_option_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(option_id) => Ok(Self::Selected(option_id.to_string())),
            None => Err(AcpFailure::LaunchConfig {
                agent_type: "acp".to_string(),
                detail: format!(
                    "Invalid permission decision for '{}': selected_option_id is required when cancelled is false",
                    decision.request_id
                ),
            }),
        }
    }
}

impl StdioAcpSession {
    fn steer_internal(&self, prompt_text: &str) -> Result<SteerVerdict, AcpFailure> {
        *self.shared.last_phase.lock() = AcpPhase::Steer;
        if self.protocol_version == AcpProtocolVersion::V2 {
            if !self.shared.prompt_in_flight.load(Ordering::SeqCst) {
                return Ok(SteerVerdict::NotApplied);
            }
            let req_id = self.shared.next_rpc_id.fetch_add(1, Ordering::SeqCst);
            let idempotency_key = format!("v2-steer-{}-{req_id}", self.shared.pid);
            let mut res = self.shared.call_blocking(
                "session/prompt",
                json!({
                    "sessionId": self.acp_session_id,
                    "prompt": [{ "type": "text", "text": prompt_text }],
                    "idempotencyKey": idempotency_key,
                    "steer": true,
                }),
                STEER_WAIT_TIMEOUT,
            );
            if let Err(AcpFailure::AgentRpc {
                code: -32602,
                ref message,
                ..
            }) = res
                && message.contains("Keyed prompts are not supported")
            {
                res = self.shared.call_blocking(
                    "session/prompt",
                    json!({
                        "sessionId": self.acp_session_id,
                        "prompt": [{ "type": "text", "text": prompt_text }],
                        "steer": true,
                    }),
                    STEER_WAIT_TIMEOUT,
                );
            }
            return match res {
                Ok(_) => Ok(SteerVerdict::Applied),
                Err(
                    err @ (AcpFailure::ProcessCrashed { .. }
                    | AcpFailure::Timeout { .. }
                    | AcpFailure::TransportIo { .. }),
                ) => Err(err),
                Err(
                    err
                    @ (AcpFailure::AuthRequired { .. } | AcpFailure::ProtocolNegotiation { .. }),
                ) => Err(err),
                Err(_) => Ok(SteerVerdict::NotApplied),
            };
        }
        let Some(cap) = &self.steer_capability else {
            return Ok(SteerVerdict::NotApplied);
        };
        if !self.shared.prompt_in_flight.load(Ordering::SeqCst) {
            return Ok(SteerVerdict::NotApplied);
        }
        let target_prompt_id = self.shared.active_prompt_id.load(Ordering::SeqCst);
        if target_prompt_id == 0 {
            return Ok(SteerVerdict::NotApplied);
        }

        let req_id = self.shared.next_rpc_id.fetch_add(1, Ordering::SeqCst);
        let steer_id = format!("steer-{}-{req_id}", self.shared.pid);
        let (verdict_tx, verdict_rx) = mpsc::channel();
        let is_prompt_transport = matches!(cap.transport, SteerTransport::Prompt { .. });

        {
            let mut guard = self.shared.steer_waiters.lock();
            if let Some(ref closed) = guard.closed {
                return Err(closed.clone());
            }
            guard.waiters.insert(
                steer_id.clone(),
                SteerWaiter {
                    session_id: self.acp_session_id.clone(),
                    applied_notification_method: cap.applied_notification_method.clone(),
                    rpc_id: req_id,
                    target_prompt_id,
                    is_prompt_transport,
                    submission_settled: false,
                    turn_completed: false,
                    verdict_tx,
                },
            );
        }

        let payload = match &cap.transport {
            SteerTransport::Request { method } => json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": method,
                "params": {
                    "sessionId": self.acp_session_id,
                    "prompt": [{ "type": "text", "text": prompt_text }],
                    "steerId": steer_id,
                }
            }),
            SteerTransport::Prompt { meta_namespace } => {
                let mut meta = serde_json::Map::new();
                meta.insert(
                    (*meta_namespace).to_string(),
                    json!({ "steer": { "id": steer_id } }),
                );
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "method": "session/prompt",
                    "params": {
                        "sessionId": self.acp_session_id,
                        "prompt": [{ "type": "text", "text": prompt_text }],
                        "_meta": Value::Object(meta),
                    }
                })
            }
        };

        if let Err(err) = self.shared.write_json(&payload) {
            let mut guard = self.shared.steer_waiters.lock();
            drop(guard.waiters.remove(&steer_id));
            if let Some(closed) = guard.closed.clone() {
                return Err(closed);
            }
            return Err(err);
        }

        match verdict_rx.recv_timeout(STEER_WAIT_TIMEOUT) {
            Ok(Ok(verdict)) => Ok(verdict),
            Ok(Err(err)) => Err(err),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let closed = self.shared.steer_waiters.lock().closed.clone();
                Err(closed.unwrap_or_else(|| AcpFailure::ProcessCrashed {
                    exit: None,
                    phase: AcpPhase::Steer,
                    stderr_tail: self.shared.stderr_summary(),
                }))
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                let mut guard = self.shared.steer_waiters.lock();
                drop(guard.waiters.remove(&steer_id));
                if let Some(closed) = guard.closed.clone() {
                    return Err(closed);
                }
                Err(AcpFailure::Timeout {
                    operation: "steer".to_string(),
                    timeout_ms: u64::try_from(STEER_WAIT_TIMEOUT.as_millis()).unwrap_or(u64::MAX),
                })
            }
        }
    }
}

impl AcpSessionPort for StdioAcpSession {
    fn acp_session_id(&self) -> &str {
        &self.acp_session_id
    }

    fn advertises_session_activity(&self) -> bool {
        self.advertises_session_activity
    }

    fn set_config_option(&self, config_id: &str, value: &Value) -> PortResult<()> {
        if self.protocol_version == AcpProtocolVersion::V2 {
            let params = if let Some(b) = value.as_bool() {
                json!({
                    "sessionId": self.acp_session_id,
                    "configId": config_id,
                    "type": "boolean",
                    "value": b,
                })
            } else {
                json!({
                    "sessionId": self.acp_session_id,
                    "configId": config_id,
                    "type": "id",
                    "value": value,
                })
            };
            drop(
                self.shared
                    .call_blocking("session/set_config_option", params, Duration::from_secs(10))
                    .map_err(PortError::from)?,
            );
            return Ok(());
        }

        let res = self.shared.call_blocking(
            "session/set_config_option",
            json!({
                "sessionId": self.acp_session_id,
                "configId": config_id,
                "value": value,
            }),
            Duration::from_secs(10),
        );
        if res.is_ok() {
            return Ok(());
        }
        if config_id == "mode"
            && let Some(mode_id) = value.as_str()
        {
            drop(
                self.shared
                    .call_blocking(
                        "session/set_mode",
                        json!({
                            "sessionId": self.acp_session_id,
                            "modeId": mode_id,
                        }),
                        Duration::from_secs(10),
                    )
                    .map_err(PortError::from)?,
            );
            return Ok(());
        }
        if config_id == "model"
            && let Some(model_id) = value.as_str()
        {
            drop(
                self.shared
                    .call_blocking(
                        "session/set_model",
                        json!({
                            "sessionId": self.acp_session_id,
                            "modelId": model_id,
                        }),
                        Duration::from_secs(10),
                    )
                    .map_err(PortError::from)?,
            );
            return Ok(());
        }
        res.map(|_| ()).map_err(PortError::from)
    }

    fn send_prompt(&self, prompt_text: &str) -> PortResult<()> {
        AcpSessionPort::send_prompt_blocks(
            self,
            &[AcpPromptBlock::Text {
                text: prompt_text.to_string(),
            }],
        )
    }

    fn send_prompt_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<()> {
        *self.shared.last_phase.lock() = AcpPhase::Prompt;
        self.shared
            .protocol_fsm
            .lock()
            .on_prompt_started()
            .log_debug_if_err("acp.prompt_started_fsm");
        let req_id = self.shared.next_rpc_id.fetch_add(1, Ordering::SeqCst);
        self.shared
            .v2_prompt_accepted
            .store(false, Ordering::SeqCst);
        self.shared.active_prompt_id.store(req_id, Ordering::SeqCst);
        self.shared.prompt_in_flight.store(true, Ordering::SeqCst);
        let prompt_items: Vec<Value> = if blocks.is_empty() {
            vec![json!({ "type": "text", "text": "" })]
        } else {
            blocks
                .iter()
                .map(|block| match block {
                    AcpPromptBlock::Text { text } => json!({
                        "type": "text",
                        "text": text,
                    }),
                    AcpPromptBlock::Image { data, mime_type } => json!({
                        "type": "image",
                        "data": data,
                        "mimeType": mime_type,
                    }),
                })
                .collect()
        };
        let res = self.shared.write_json(&json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "method": "session/prompt",
            "params": {
                "sessionId": self.acp_session_id,
                "prompt": prompt_items,
            }
        }));
        if res.is_err() {
            self.shared.prompt_in_flight.store(false, Ordering::SeqCst);
            self.shared
                .protocol_fsm
                .lock()
                .on_turn_finished()
                .log_debug_if_err("acp.prompt_send_err_fsm");
        }
        res.map_err(PortError::from)
    }

    fn steer(&self, prompt_text: &str) -> PortResult<SteerVerdict> {
        match self.steer_internal(prompt_text) {
            Ok(verdict) => Ok(verdict),
            // Transport/process crash or timeout keeps the 3-state Unknown contract
            // (`AGENTS.md`: process/transport ambiguity stays unknown) while failing immediately
            // inside `steer_internal` rather than waiting for timeout.
            Err(
                AcpFailure::ProcessCrashed { .. }
                | AcpFailure::Timeout { .. }
                | AcpFailure::TransportIo { .. },
            ) => Ok(SteerVerdict::Unknown),
            Err(err) => Err(PortError::from(err)),
        }
    }

    fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()> {
        let reply = PermissionReply::try_from(decision).map_err(PortError::from)?;
        self.shared
            .protocol_fsm
            .lock()
            .on_permission_replied(&decision.request_id)
            .log_debug_if_err("acp.permission_replied_fsm");
        let raw_id = self
            .shared
            .pending_permissions
            .lock()
            .remove(&decision.request_id)
            .unwrap_or_else(|| json!(decision.request_id));

        let outcome = match reply {
            PermissionReply::Cancelled => json!({ "outcome": "cancelled" }),
            PermissionReply::Selected(option_id) => json!({
                "outcome": "selected",
                "optionId": option_id,
            }),
        };

        self.shared
            .write_json(&json!({
                "jsonrpc": "2.0",
                "id": raw_id,
                "result": { "outcome": outcome }
            }))
            .map_err(PortError::from)
    }

    fn cancel_turn(&self) -> PortResult<()> {
        *self.shared.last_phase.lock() = AcpPhase::Cancel;
        self.shared
            .protocol_fsm
            .lock()
            .on_cancel_requested()
            .log_debug_if_err("acp.cancel_requested_fsm");
        if self.protocol_version == AcpProtocolVersion::V2 {
            return self
                .shared
                .write_json(&json!({
                    "jsonrpc": "2.0",
                    "method": "session/cancel",
                    "params": { "sessionId": self.acp_session_id }
                }))
                .map_err(PortError::from);
        }
        let req_id = self.shared.next_rpc_id.fetch_add(1, Ordering::SeqCst);
        self.shared
            .write_json(&json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "session/cancel",
                "params": { "sessionId": self.acp_session_id }
            }))
            .map_err(PortError::from)
    }

    fn terminate(&self) -> PortResult<()> {
        self.shared.terminate_child();
        Ok(())
    }
}

fn parse_session_activity_update(
    params: &Value,
    expected_session_id: &str,
) -> Option<AcpNativeActivity> {
    if params.get("version").and_then(Value::as_u64) != Some(1) {
        return None;
    }
    let session_id = params.get("sessionId").and_then(Value::as_str)?;
    if session_id.is_empty() || session_id != expected_session_id {
        return None;
    }
    let background_task_count = params.get("backgroundTaskCount").and_then(Value::as_u64)?;
    match params.get("state").and_then(Value::as_str)? {
        "running" | "requires_action" => Some(AcpNativeActivity::Running),
        "idle" if background_task_count > 0 => Some(AcpNativeActivity::Background),
        "idle" => Some(AcpNativeActivity::Idle),
        _ => None,
    }
}

fn is_jsonrpc_invalid_request(err: &Value) -> bool {
    err.get("code").and_then(Value::as_i64) == Some(JSONRPC_INVALID_REQUEST_CODE)
}

fn handle_steer_rpc_response(shared: &SharedProcessState, rpc_id: u64, msg: &Value) -> bool {
    let mut guard = shared.steer_waiters.lock();
    let Some(key) = guard
        .waiters
        .iter()
        .find_map(|(k, w)| (w.rpc_id == rpc_id).then(|| k.clone()))
    else {
        return false;
    };

    if let Some(err) = msg.get("error") {
        if let Some(waiter) = guard.waiters.remove(&key) {
            let verdict = if is_jsonrpc_invalid_request(err) {
                Ok(SteerVerdict::NotApplied)
            } else {
                Ok(SteerVerdict::Unknown)
            };
            waiter
                .verdict_tx
                .send(verdict)
                .log_trace_if_err("acp.steer_verdict_send");
        }
        return true;
    }

    let res = msg.get("result").cloned().unwrap_or(Value::Null);
    let is_prompt_transport = guard
        .waiters
        .get(&key)
        .is_some_and(|w| w.is_prompt_transport);
    if is_prompt_transport {
        if let Some(waiter) = guard.waiters.remove(&key) {
            waiter
                .verdict_tx
                .send(Ok(SteerVerdict::Unknown))
                .log_trace_if_err("acp.steer_verdict_send");
        }
        return true;
    }

    match res.get("outcome").and_then(Value::as_str) {
        Some("failed") => {
            if let Some(waiter) = guard.waiters.remove(&key) {
                waiter
                    .verdict_tx
                    .send(Ok(SteerVerdict::NotApplied))
                    .log_trace_if_err("acp.steer_verdict_send");
            }
        }
        Some("injected") => {
            let settle_unknown = if let Some(waiter) = guard.waiters.get_mut(&key) {
                waiter.submission_settled = true;
                waiter.turn_completed
            } else {
                false
            };
            if settle_unknown && let Some(waiter) = guard.waiters.remove(&key) {
                waiter
                    .verdict_tx
                    .send(Ok(SteerVerdict::Unknown))
                    .log_trace_if_err("acp.steer_verdict_send");
            }
        }
        _ => {
            if let Some(waiter) = guard.waiters.remove(&key) {
                waiter
                    .verdict_tx
                    .send(Ok(SteerVerdict::Unknown))
                    .log_trace_if_err("acp.steer_verdict_send");
            }
        }
    }
    true
}

fn notify_steer_waiters_on_turn_end(shared: &SharedProcessState, finished_prompt_id: u64) {
    let mut guard = shared.steer_waiters.lock();
    let mut ready_unknown = Vec::new();
    for (key, waiter) in guard.waiters.iter_mut() {
        if !waiter.is_prompt_transport && waiter.target_prompt_id == finished_prompt_id {
            waiter.turn_completed = true;
            if waiter.submission_settled {
                ready_unknown.push(key.clone());
            }
        }
    }
    for key in ready_unknown {
        if let Some(waiter) = guard.waiters.remove(&key) {
            waiter
                .verdict_tx
                .send(Ok(SteerVerdict::Unknown))
                .log_trace_if_err("acp.steer_verdict_send");
        }
    }
}

fn try_apply_steer_notification(
    shared: &SharedProcessState,
    normalized_method: &str,
    params: &Value,
) -> bool {
    let Some(session_id) = params
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let Some(steer_id) = params
        .get("steerId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };

    let mut guard = shared.steer_waiters.lock();
    let matches_waiter = guard.waiters.get(steer_id).is_some_and(|w| {
        w.session_id == session_id && w.applied_notification_method == normalized_method
    });
    if !matches_waiter {
        return false;
    }
    if let Some(waiter) = guard.waiters.remove(steer_id) {
        if waiter.is_prompt_transport {
            shared
                .active_prompt_id
                .store(waiter.rpc_id, Ordering::SeqCst);
            shared.prompt_in_flight.store(true, Ordering::SeqCst);
        }
        waiter
            .verdict_tx
            .send(Ok(SteerVerdict::Applied))
            .log_trace_if_err("acp.steer_verdict_send");
    }
    true
}

fn run_stdout_reader(
    stdout: std::process::ChildStdout,
    shared: Arc<SharedProcessState>,
    sink: Arc<dyn AcpEventSink>,
) {
    let reader = BufReader::new(stdout);
    for line in reader.lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        let is_response = msg.get("method").is_none()
            && (msg.get("result").is_some() || msg.get("error").is_some());
        if is_response {
            if let Some(rpc_id) = RpcId::from_value(msg.get("id")) {
                let id_num_opt = match &rpc_id {
                    RpcId::Uint(u) => Some(*u),
                    RpcId::Int(i) if *i >= 0 => Some(*i as u64),
                    RpcId::Str(s) => s.parse::<u64>().ok(),
                    _ => None,
                };
                if let Some(id_num) = id_num_opt {
                    if msg.get("error").is_none()
                        && let Some(res_val) = msg.get("result")
                    {
                        if id_num != 0 && shared.init_rpc_id.load(Ordering::SeqCst) == id_num {
                            let (advertises, _, _) = parse_lody_extension_capabilities(res_val);
                            shared
                                .advertises_session_activity
                                .store(advertises, Ordering::SeqCst);
                        } else if id_num != 0
                            && shared.session_new_rpc_id.load(Ordering::SeqCst) == id_num
                            && let Some(sid) = res_val.get("sessionId").and_then(Value::as_str)
                        {
                            *shared.current_acp_session_id.lock() = Some(sid.to_string());
                        }
                    }

                    if handle_steer_rpc_response(&shared, id_num, &msg) {
                        continue;
                    }
                }

                let pending_waiter = shared.pending_rpc.lock().remove_matching(&rpc_id);
                if let Some(waiter) = pending_waiter {
                    if let Some(err) = msg.get("error") {
                        let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32603);
                        let message = err
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("ACP request error")
                            .to_string();
                        let data = err.get("data").cloned();
                        let failure =
                            AcpFailure::from_rpc_error(waiter.method, code, message, data);
                        waiter
                            .tx
                            .send(Err(failure))
                            .log_trace_if_err("acp.rpc_err_reply_send");
                    } else {
                        waiter
                            .tx
                            .send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)))
                            .log_trace_if_err("acp.rpc_ok_reply_send");
                    }
                    continue;
                }

                if let Some(id_num) = id_num_opt
                    && shared.active_prompt_id.load(Ordering::SeqCst) == id_num
                {
                    if let Some(err) = msg.get("error") {
                        shared.prompt_in_flight.store(false, Ordering::SeqCst);
                        shared.v2_prompt_accepted.store(false, Ordering::SeqCst);
                        shared
                            .protocol_fsm
                            .lock()
                            .on_turn_finished()
                            .log_debug_if_err("acp.prompt_err_finished_fsm");
                        notify_steer_waiters_on_turn_end(&shared, id_num);
                        let message = err
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("ACP prompt failed")
                            .to_string();
                        let stderr_tail = shared.stderr_summary();
                        lody_telemetry::tracing::warn!(
                            adapter_id = %shared.adapter_id,
                            pid = shared.pid,
                            error = %message,
                            stderr_tail = %stderr_tail,
                            "acp prompt returned rpc error"
                        );
                        sink.on_acp_event(AcpInboundEvent::PromptFailed { message });
                    } else {
                        let explicit_stop_reason = msg
                            .get("result")
                            .and_then(|r| r.get("stopReason"))
                            .and_then(Value::as_str);
                        if let Some(sr) = explicit_stop_reason {
                            shared.prompt_in_flight.store(false, Ordering::SeqCst);
                            shared.v2_prompt_accepted.store(false, Ordering::SeqCst);
                            shared
                                .protocol_fsm
                                .lock()
                                .on_turn_finished()
                                .log_debug_if_err("acp.prompt_stop_reason_finished_fsm");
                            notify_steer_waiters_on_turn_end(&shared, id_num);
                            sink.on_acp_event(AcpInboundEvent::PromptFinished {
                                stop_reason: sr.to_string(),
                            });
                        } else if shared.v2_protocol.load(Ordering::SeqCst) {
                            shared.v2_prompt_accepted.store(true, Ordering::SeqCst);
                        } else {
                            shared.prompt_in_flight.store(false, Ordering::SeqCst);
                            shared.v2_prompt_accepted.store(false, Ordering::SeqCst);
                            shared
                                .protocol_fsm
                                .lock()
                                .on_turn_finished()
                                .log_debug_if_err("acp.v1_prompt_finished_fsm");
                            notify_steer_waiters_on_turn_end(&shared, id_num);
                            sink.on_acp_event(AcpInboundEvent::PromptFinished {
                                stop_reason: "end_turn".to_string(),
                            });
                        }
                    }
                }
            }
            continue;
        }

        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let normalized_method = method.strip_prefix('_').unwrap_or(method);
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        if try_apply_steer_notification(&shared, normalized_method, &params) {
            continue;
        }
        match normalized_method {
            "session/update" => {
                if let Some(update) = params.get("update") {
                    let update_sid = params.get("sessionId").and_then(Value::as_str);
                    dispatch_session_update(update, update_sid, &shared, sink.as_ref());
                }
            }
            "lody/session/activity_update" => {
                if shared.advertises_session_activity.load(Ordering::SeqCst) {
                    let current_sid = shared.current_acp_session_id.lock().clone();
                    if let Some(expected_sid) = current_sid
                        && let Some(activity) =
                            parse_session_activity_update(&params, &expected_sid)
                    {
                        sink.on_acp_event(AcpInboundEvent::SessionActivity { activity });
                    }
                }
            }
            "mcp/message" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    let server_id = params
                        .get("serverId")
                        .and_then(Value::as_str)
                        .unwrap_or("lody")
                        .to_string();
                    let target = {
                        let guard = shared.mcp_http_bridges.lock();
                        guard.get(&server_id).cloned()
                    };
                    let shared_reply = Arc::clone(&shared);
                    let params_owned = params.clone();
                    thread::spawn(move || {
                        let outcome = match target {
                            Some(t) => protocol::forward_mcp_message_to_http(
                                &t.url,
                                t.bearer_token.as_deref(),
                                &t.headers,
                                &params_owned,
                            ),
                            None => json!({
                                "error": {
                                    "code": -32602,
                                    "message": format!("Unknown MCP bridge serverId: {server_id}"),
                                }
                            }),
                        };
                        let mut reply = serde_json::Map::new();
                        reply.insert("jsonrpc".to_string(), json!("2.0"));
                        reply.insert("id".to_string(), raw_id);
                        if let Some(err) = outcome.get("error") {
                            reply.insert("error".to_string(), err.clone());
                        } else {
                            reply.insert(
                                "result".to_string(),
                                outcome.get("result").cloned().unwrap_or_else(|| json!({})),
                            );
                        }
                        shared_reply
                            .write_json(&Value::Object(reply))
                            .log_warn_if_err("acp.mcp_bridge_reply_write");
                    });
                }
            }
            "session/request_permission" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    let req_id = raw_id
                        .as_str()
                        .map(ToOwned::to_owned)
                        .unwrap_or_else(|| raw_id.to_string());
                    let tool_call = params
                        .get("toolCall")
                        .or_else(|| params.pointer("/subject/toolCall"))
                        .cloned()
                        .unwrap_or(Value::Null);
                    let tool_call_id = tool_call
                        .get("toolCallId")
                        .and_then(Value::as_str)
                        .unwrap_or("tool-1")
                        .to_string();
                    let title = tool_call
                        .get("title")
                        .or_else(|| params.get("title"))
                        .and_then(Value::as_str)
                        .unwrap_or("Permission request")
                        .to_string();
                    let options = params
                        .get("options")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    shared
                        .protocol_fsm
                        .lock()
                        .on_permission_requested(req_id.clone())
                        .log_debug_if_err("acp.permission_requested_fsm");
                    shared
                        .pending_permissions
                        .lock()
                        .insert(req_id.clone(), raw_id);
                    sink.on_acp_event(AcpInboundEvent::PermissionRequest {
                        request_id: req_id.clone(),
                        tool_call_id: tool_call_id.clone(),
                        title: title.clone(),
                    });
                    sink.on_acp_event(AcpInboundEvent::PermissionOptions {
                        request_id: req_id,
                        tool_call_id,
                        title,
                        options,
                    });
                }
            }
            "elicitation/create" => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    shared
                        .write_json(&json!({
                            "jsonrpc": "2.0",
                            "id": raw_id,
                            "result": { "action": "decline" },
                        }))
                        .log_warn_if_err("acp.elicitation_decline_reply_write");
                }
            }
            _ => {
                if let Some(raw_id) = msg.get("id").filter(|id| !id.is_null()).cloned() {
                    shared
                        .write_json(&json!({
                            "jsonrpc": "2.0",
                            "id": raw_id,
                            "error": {
                                "code": JSONRPC_METHOD_NOT_FOUND_CODE,
                                "message": format!("Method not found: {method}"),
                            }
                        }))
                        .log_warn_if_err("acp.method_not_found_reply_write");
                }
            }
        }
    }

    shared.protocol_fsm.lock().on_closed();
    if shared.terminated.load(Ordering::SeqCst) {
        shared.close_pending_with(AcpFailure::TransportIo {
            operation: "acp_process".to_string(),
            detail: "ACP process terminated".to_string(),
        });
        return;
    }
    let was_in_flight = shared.prompt_in_flight.swap(false, Ordering::SeqCst);
    let exit_code = shared.child.lock().wait().ok().and_then(|s| s.code());
    let stderr_tail = shared.stderr_summary();
    let phase = *shared.last_phase.lock();
    shared.close_pending_with(AcpFailure::ProcessCrashed {
        exit: exit_code,
        phase,
        stderr_tail: stderr_tail.clone(),
    });
    lody_telemetry::tracing::warn!(
        adapter_id = %shared.adapter_id,
        pid = shared.pid,
        exit_code = ?exit_code,
        phase = %phase,
        prompt_was_in_flight = was_in_flight,
        stderr_tail = %stderr_tail,
        "acp process exited unexpectedly"
    );
    sink.on_acp_event(AcpInboundEvent::ProcessExited {
        exit_code,
        prompt_was_in_flight: was_in_flight,
    });
}

fn dispatch_session_update(
    update: &Value,
    update_session_id: Option<&str>,
    shared: &SharedProcessState,
    sink: &dyn AcpEventSink,
) {
    let kind = update
        .get("sessionUpdate")
        .or_else(|| update.get("type"))
        .and_then(Value::as_str)
        .unwrap_or("");
    match kind {
        "agent_message_chunk" | "session_message_chunk" => {
            if kind == "session_message_chunk"
                && update.get("role").and_then(Value::as_str) == Some("user")
            {
                return;
            }
            if let Some(content) = update.get("content")
                && let Some(text) = content.get("text").and_then(Value::as_str)
            {
                let content_type = content
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("text");
                if matches!(content_type, "thought" | "thinking") {
                    sink.on_acp_event(AcpInboundEvent::ThoughtChunk {
                        text: text.to_string(),
                    });
                } else {
                    sink.on_acp_event(AcpInboundEvent::MessageChunk {
                        text: text.to_string(),
                    });
                }
            }
        }
        "agent_thought_chunk" | "session_thought_chunk" | "thought_chunk" => {
            if let Some(text) = update
                .get("content")
                .and_then(|c| c.get("text"))
                .or_else(|| update.get("text"))
                .and_then(Value::as_str)
            {
                sink.on_acp_event(AcpInboundEvent::ThoughtChunk {
                    text: text.to_string(),
                });
            }
        }
        "state_update" => {
            if let Some(state) = update.get("state").and_then(Value::as_str) {
                let activity = match state {
                    "working" | "running" | "waiting_permission" | "requires_action" => {
                        Some(AcpNativeActivity::Running)
                    }
                    "background" => Some(AcpNativeActivity::Background),
                    "idle" => Some(AcpNativeActivity::Idle),
                    _ => None,
                };
                if let Some(act) = activity {
                    sink.on_acp_event(AcpInboundEvent::SessionActivity { activity: act });
                }
                if state == "idle" && shared.v2_protocol.load(Ordering::SeqCst) {
                    let matches_root = match (
                        update_session_id,
                        shared.current_acp_session_id.lock().as_deref(),
                    ) {
                        (Some(got), Some(expected)) => got == expected,
                        _ => true,
                    };
                    let ready_to_finish = matches_root
                        && shared.prompt_in_flight.load(Ordering::SeqCst)
                        && (shared.v2_prompt_accepted.load(Ordering::SeqCst)
                            || update.get("stopReason").is_some());
                    if ready_to_finish && shared.prompt_in_flight.swap(false, Ordering::SeqCst) {
                        shared
                            .protocol_fsm
                            .lock()
                            .on_turn_finished()
                            .log_debug_if_err("acp.v2_turn_finished_fsm");
                        shared.v2_prompt_accepted.store(false, Ordering::SeqCst);
                        let active_id = shared.active_prompt_id.load(Ordering::SeqCst);
                        notify_steer_waiters_on_turn_end(shared, active_id);
                        let stop_reason = update
                            .get("stopReason")
                            .and_then(Value::as_str)
                            .unwrap_or("end_turn");
                        if stop_reason == "error" {
                            let message = update
                                .get("error")
                                .and_then(|e| e.get("message"))
                                .and_then(Value::as_str)
                                .unwrap_or("ACP turn failed")
                                .to_string();
                            sink.on_acp_event(AcpInboundEvent::PromptFailed { message });
                        } else {
                            sink.on_acp_event(AcpInboundEvent::PromptFinished {
                                stop_reason: stop_reason.to_string(),
                            });
                        }
                    }
                }
            }
        }
        "plan" => {
            if let Some(entries) = update.get("entries").and_then(Value::as_array) {
                sink.on_acp_event(AcpInboundEvent::PlanUpdated {
                    entries: entries.clone(),
                });
            }
        }
        "tool_call" | "tool_call_update" => {
            if shared.is_antigravity {
                let mut tracker = shared.plan_tracker.lock();
                match translate_antigravity_plan_update(kind, update, &mut tracker) {
                    PlanTranslation::Plan(entries) => {
                        drop(tracker);
                        sink.on_acp_event(AcpInboundEvent::PlanUpdated { entries });
                        return;
                    }
                    PlanTranslation::Drop => return,
                    PlanTranslation::Pass => {}
                }
            }
            let tool_call_id = update
                .get("toolCallId")
                .and_then(Value::as_str)
                .unwrap_or("tool")
                .to_string();
            let title_opt = update
                .get("title")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let title = title_opt.clone().unwrap_or_else(|| "tool".to_string());
            let status = update
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending")
                .to_string();
            let tool_kind = update
                .get("kind")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned);
            let raw_input = update.get("rawInput").cloned();
            let raw_output = update.get("rawOutput").cloned();
            let content = update.get("content").cloned();
            sink.on_acp_event(AcpInboundEvent::ToolStatus {
                tool_call_id: tool_call_id.clone(),
                title,
                status: status.clone(),
            });
            sink.on_acp_event(AcpInboundEvent::ToolCallDetail {
                tool_call_id,
                title: title_opt,
                status,
                kind: tool_kind,
                raw_input,
                raw_output,
                content,
            });
        }
        _ => {}
    }
}

#[cfg(test)]
mod plan_and_handshake_tests {
    use super::*;

    #[test]
    fn v2_initialize_params_carries_v1_client_info_for_steering_peers() {
        let params = protocol::v2_initialize_params(true);
        assert_eq!(params["protocolVersion"], 2);
        assert_eq!(params["info"]["name"], "lody");
        assert_eq!(params["clientInfo"]["name"], "lody");
        assert_eq!(params["clientInfo"]["version"], "1");
        assert!(params["clientCapabilities"].is_object());
    }

    #[test]
    fn antigravity_update_steps_translates_and_deduplicates_plan_updates() {
        let mut tracker = AntigravityPlanTracker::new();
        let first = json!({
            "sessionUpdate": "tool_call",
            "toolCallId": "tc-1",
            "name": "update_steps",
            "status": "in_progress",
            "rawInput": {
                "steps": [
                    { "title": "Merge main", "status": "done" },
                    { "title": "Sync Rust", "status": "in_progress" },
                    { "title": "Broken step", "status": "failed" }
                ]
            }
        });
        match translate_antigravity_plan_update("tool_call", &first, &mut tracker) {
            PlanTranslation::Plan(entries) => {
                assert_eq!(entries.len(), 3);
                assert_eq!(entries[0]["status"], "completed");
                assert_eq!(entries[1]["status"], "in_progress");
                assert_eq!(entries[2]["content"], "[failed] Broken step");
                assert_eq!(entries[2]["status"], "pending");
            }
            _ => panic!("expected plan replacement"),
        }

        let dup = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "tc-1",
            "status": "completed",
            "rawInput": {
                "steps": [
                    { "title": "Merge main", "status": "done" },
                    { "title": "Sync Rust", "status": "in_progress" },
                    { "title": "Broken step", "status": "failed" }
                ]
            }
        });
        assert!(matches!(
            translate_antigravity_plan_update("tool_call_update", &dup, &mut tracker),
            PlanTranslation::Drop
        ));
    }

    #[test]
    fn url_elicitation_extracts_user_code_from_query_or_message() {
        assert_eq!(
            authentication::extract_user_code_from_url_or_message(
                "https://provider.example/oauth?user_code=ABCD-1234",
                None,
            )
            .as_deref(),
            Some("ABCD-1234")
        );
        assert_eq!(
            authentication::extract_user_code_from_url_or_message(
                "https://provider.example/oauth",
                Some("Open page. Verification code: WXYZ-9876"),
            )
            .as_deref(),
            Some("WXYZ-9876")
        );
    }

    #[test]
    fn acp_failure_mapping_matrix_preserves_structured_errors_across_port_boundary() {
        use lody_ports::{AcpUserAction, ErrorDisposition, MissingRuntime};

        let auth_rpc = AcpFailure::from_rpc_error(
            "session/prompt",
            -32000,
            "Authentication required before prompting",
            None,
        );
        assert!(matches!(auth_rpc, AcpFailure::AuthRequired { .. }));
        assert_eq!(auth_rpc.port_kind(), PortErrorKind::Unauthorized);
        assert_eq!(auth_rpc.user_action(), AcpUserAction::SignIn);
        let auth_port: PortError = auth_rpc.clone().into();
        assert_eq!(auth_port.kind, PortErrorKind::Unauthorized);
        assert_eq!(auth_port.acp_failure(), Some(&auth_rpc));

        let v2_rejected = AcpFailure::from_rpc_error(
            "session/prompt",
            -32001,
            "rejected",
            Some(json!({
                "outcome": {
                    "status": "rejected_before_insert",
                    "authRequired": true,
                    "methodHint": "oauth-device",
                }
            })),
        );
        assert_eq!(
            v2_rejected,
            AcpFailure::AuthRequired {
                method_hint: Some("oauth-device".to_string()),
                detail: "rejected".to_string(),
            }
        );

        let cases = [
            (
                MissingRuntime::NodeJs {
                    detail: "missing".into(),
                },
                AcpUserAction::InstallNode,
            ),
            (
                MissingRuntime::Npx {
                    detail: "missing".into(),
                },
                AcpUserAction::InstallNode,
            ),
            (
                MissingRuntime::BundledAdapter {
                    file: "claude-acp.js".into(),
                },
                AcpUserAction::ReinstallLody,
            ),
            (
                MissingRuntime::ManagedRuntime {
                    runtime: "claude".into(),
                    detail: "missing".into(),
                },
                AcpUserAction::InstallRuntime,
            ),
            (
                MissingRuntime::UserCli {
                    command: "bub".into(),
                    agent_type: "bub".into(),
                },
                AcpUserAction::InstallRuntime,
            ),
        ];
        for (missing, expected_action) in cases {
            let failure = AcpFailure::RuntimeMissing(missing);
            assert_eq!(failure.user_action(), expected_action);
            assert_eq!(failure.disposition(), ErrorDisposition::Unavailable);
            assert_eq!(failure.port_kind(), PortErrorKind::Unavailable);
        }
    }

    #[test]
    fn bug_b_permission_reply_rejects_missing_option_id_without_defaulting() {
        let missing = PermissionDecision {
            request_id: "perm-1".to_string(),
            selected_option_id: None,
            cancelled: false,
            notes: None,
        };
        let err = match PermissionReply::try_from(&missing) {
            Ok(_) => panic!("expected error when selected_option_id is None"),
            Err(e) => e,
        };
        let port_err: PortError = err.into();
        assert_eq!(port_err.kind, PortErrorKind::InvalidInput);

        let blank = PermissionDecision {
            request_id: "perm-2".to_string(),
            selected_option_id: Some("   ".to_string()),
            cancelled: false,
            notes: None,
        };
        assert!(PermissionReply::try_from(&blank).is_err());

        let cancelled = PermissionDecision {
            request_id: "perm-3".to_string(),
            selected_option_id: None,
            cancelled: true,
            notes: None,
        };
        assert!(matches!(
            PermissionReply::try_from(&cancelled),
            Ok(PermissionReply::Cancelled)
        ));
    }

    #[allow(clippy::disallowed_methods)]
    #[test]
    fn bug_d_and_e_process_crash_fails_pending_rpc_and_steer_immediately_and_routes_string_ids() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("crash-and-ids.mjs");
        fs::write(
            &script,
            r#"
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          _meta: {
            lody: {
              steering: {
                version: 1,
                upstreamTurn: "same",
                configPolicy: "active",
                transport: "request"
              }
            }
          }
        }
      }
    }) + "\n");
  } else if (msg.method === "session/new") {
    // Reply with stringified numeric ID to verify Bug E string/number ID matching.
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: String(msg.id),
      result: { sessionId: "sess-1" }
    }) + "\n");
  } else if (msg.method === "custom/string_rpc") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { ok: true, echoedId: msg.id }
    }) + "\n");
  } else if (msg.method === "session/prompt") {
    // Stay open until steer arrives.
  } else if (msg.method === "_lody/session/steer" || msg.method === "session/steer") {
    process.stderr.write("fatal: boom during steer\n");
    process.exit(42);
  } else if (msg.method === "custom/crash_pending") {
    process.stderr.write("fatal: boom during pending rpc\n");
    process.exit(43);
  }
});
"#,
        )
        .unwrap();

        let session = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "bug-d-e-test".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
            },
            Arc::new(NoopAcpEventSink),
            Duration::from_secs(10),
        )
        .expect("spawn session with stringified session/new id");
        assert_eq!(AcpSessionPort::acp_session_id(&session), "sess-1");

        // String RPC ID roundtrip.
        let str_res = session
            .shared
            .call_blocking_rpc_id(
                RpcId::Str("req-string-42".to_string()),
                "custom/string_rpc",
                json!({}),
                Duration::from_secs(5),
            )
            .expect("string RpcId response matches");
        assert_eq!(str_res["echoedId"], "req-string-42");

        // Crash while steer is pending: must return Err(ProcessCrashed) IMMEDIATELY, NOT 15s Timeout!
        AcpSessionPort::send_prompt(&session, "hold").unwrap();
        let started = std::time::Instant::now();
        let steer_err = session
            .steer_internal("steer while crashing")
            .expect_err("expected ProcessCrashed from steer_internal");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "Bug D regression: steer waited instead of failing immediately ({:?})",
            started.elapsed()
        );
        match steer_err {
            AcpFailure::ProcessCrashed {
                exit,
                phase,
                stderr_tail,
            } => {
                assert_eq!(exit, Some(42));
                assert_eq!(phase, AcpPhase::Steer);
                assert!(
                    stderr_tail.contains("fatal: boom during steer"),
                    "{stderr_tail}"
                );
            }
            other => panic!("expected ProcessCrashed, got {other:?}"),
        }

        // Now verify another call on an already-closed process fails immediately without waiting!
        let call_err = session
            .shared
            .call_blocking("session/set_mode", json!({}), Duration::from_secs(120))
            .expect_err("closed table must fail immediately");
        assert!(matches!(call_err, AcpFailure::ProcessCrashed { .. }));

        // Also verify in-flight pending RPC fails immediately on abrupt process crash (exit 43).
        let session2 = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "bug-d-pending".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
            },
            Arc::new(NoopAcpEventSink),
            Duration::from_secs(10),
        )
        .expect("spawn session2");
        let started2 = std::time::Instant::now();
        let pending_err = session2
            .shared
            .call_blocking("custom/crash_pending", json!({}), Duration::from_secs(120))
            .expect_err("expected ProcessCrashed for pending_rpc");
        assert!(started2.elapsed() < Duration::from_secs(3));
        match pending_err {
            AcpFailure::ProcessCrashed {
                exit, stderr_tail, ..
            } => {
                assert_eq!(exit, Some(43));
                assert!(
                    stderr_tail.contains("fatal: boom during pending rpc"),
                    "{stderr_tail}"
                );
            }
            other => panic!("expected ProcessCrashed, got {other:?}"),
        }
    }
}
