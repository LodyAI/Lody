#![forbid(unsafe_code)]

mod authentication;
mod capabilities_probe;
pub mod extensions;
mod history_replay;
pub mod launch;
pub mod login_shell_env;
mod managed_runtime;
pub mod node_runtime;
pub mod protocol;
pub mod protocol_fsm;
pub mod quirks;
mod rate_limits;
pub mod runtime_port;
pub mod session;
pub mod sorbet;
pub mod sorbet_control;
mod subagent_events;
mod v2_subagents;

pub use managed_runtime::{detect_node_version_for_env, pi_extensions_supported};
pub use protocol::{ProtocolVersionCache, RpcId};
pub use protocol_fsm::{AcpProtocolMachine, AcpProtocolPhase, AcpSessionOpenMethod};
pub use quirks::{OpenPreference, ProviderId};
pub use runtime_port::{
    AgentRuntimePort, AgentSessionHandle, StdioAgentRuntime, UnavailableAgentRuntime,
};
pub use session::{ConnPhase, Illegal, StdioAcpSession};
pub use sorbet::{
    SorbetAuthMethodType, SorbetAuthenticationMethod, SorbetAvailableModel, SorbetControlCommand,
    SorbetControlPort, SorbetControlResult, SorbetCredentialSummary, SorbetCustomProvider,
    SorbetCustomProviderEdit, SorbetCustomProviderInput, SorbetCustomProviderModel,
    SorbetCustomProviderProtocol, SorbetHarnessFeedback, SorbetHostSettings,
    SorbetHostSettingsModelRef, SorbetHostSettingsNetwork, SorbetHostSettingsUpdate,
    SorbetNetworkMode, SorbetPermissionModeCeiling, SorbetSandboxMode, SorbetStoreMirror,
    StoreMirrorSink, StoreMirrorSubscription, UnavailableSorbetControl,
};

use lody_ports::{
    AcpAuthenticateOutcome, AcpAuthenticateRequest, AcpAuthenticationProgress,
    AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus, AcpCapabilityRefreshOutcome,
    AcpEventSink, AcpForkRequest, AcpInboundEvent, AcpLauncherPort, AcpSessionArchiveOutcome,
    AcpSessionPort, AcpSpawnSpec, AgentConfigRecord, AgentHistoryListQuery, AgentHistoryReplay,
    AgentHistorySession, ArtifactRegistryPort, ClockPort, IdGeneratorPort, InstalledArtifact,
    ManagedArtifactSource, McpServerMount, PortError, PortErrorKind, PortResult,
};
use parking_lot::Mutex;
use serde::Deserialize;
use session::ConnState;
use session::handshake::{set_session_archived_over_channel, source_version_hint};
use session::process::ProcessSupervisor;
use session::reader::{ReaderCallbacks, spawn_stdout_reader};
use session::rpc::RpcChannel;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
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
    launch_paths: BTreeMap<String, String>,
    proxy_url: Option<String>,
    gh_shim_session_bin_root: Option<PathBuf>,
    in_flight: managed_runtime::InFlightRegistry,
    version_cache: Arc<protocol::ProtocolVersionCache>,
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
            launch_paths: BTreeMap::new(),
            proxy_url: None,
            gh_shim_session_bin_root: None,
            in_flight: managed_runtime::InFlightRegistry::default(),
            version_cache: Arc::new(protocol::ProtocolVersionCache::default()),
            auth_coordinator: authentication::AcpAuthCoordinator::default(),
        }
    }

    fn merged_launch_paths(&self, config: &AgentConfigRecord) -> BTreeMap<String, String> {
        let mut base = self.launch_paths.clone();
        for (key, value) in &config.env {
            if matches!(key.as_str(), "HOME" | "USERPROFILE" | "PATH" | "SystemRoot") {
                base.insert(key.clone(), value.clone());
            }
        }
        base
    }

    /// Stores host environment defaults for builtin/registry launch, probe, and auth resolution.
    pub fn with_launch_paths(mut self, host: BTreeMap<String, String>) -> Self {
        self.launch_paths = host;
        self
    }

    pub fn with_proxy_url(mut self, proxy_url: Option<String>) -> Self {
        self.proxy_url = proxy_url;
        self
    }

    pub fn with_gh_shim_session_bin_root(mut self, root: impl Into<PathBuf>) -> Self {
        self.gh_shim_session_bin_root = Some(root.into());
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

    pub fn version_cache(&self) -> Arc<protocol::ProtocolVersionCache> {
        Arc::clone(&self.version_cache)
    }

    fn verify_existing_file(path: &Path, expected_sha256: &str) -> PortResult<bool> {
        let Ok(bytes) = fs::read(path) else {
            return Ok(false);
        };
        Ok(sha256_bytes_hex(&bytes).eq_ignore_ascii_case(expected_sha256))
    }

    #[cfg_attr(not(unix), allow(unused_variables))]
    fn mark_executable(path: &Path) {
        #[cfg(unix)]
        {
            use lody_telemetry::ResultObserveExt as _;
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755))
                .log_debug_if_err("acp.chmod_runtime");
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
    fn is_builtin(&self, agent: &str) -> bool {
        launch::builtin::find_builtin_spec(agent).is_some()
    }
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
            &self.in_flight,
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

    fn acp_binary_install_cancellable(
        &self,
        agent_type: &str,
        cancel: &std::sync::atomic::AtomicBool,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpBinaryInstallOutcome> {
        Ok(managed_runtime::install_acp_binary_deduped_cancellable(
            &self.in_flight,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            agent_type,
            cancel,
            on_progress,
        ))
    }

    fn list_available_managed_runtime_updates(&self) -> Vec<(String, String)> {
        managed_runtime::list_available_updates(&self.install_root)
    }

    fn prune_superseded_managed_runtime_versions(&self, agent_type: &str) -> PortResult<()> {
        managed_runtime::prune_superseded_versions(&self.install_root, agent_type);
        Ok(())
    }

    fn prepare_managed_runtime_cache(&self) -> PortResult<()> {
        managed_runtime::prepare_cache(&self.install_root);
        Ok(())
    }

    fn probe_acp_capabilities(
        &self,
        config: &AgentConfigRecord,
        read_model_options: bool,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        let base_env = self.merged_launch_paths(config);
        capabilities_probe::probe_acp_capabilities(
            &self.in_flight,
            &self.version_cache,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            config,
            &base_env,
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
        let base_env = config
            .map(|c| self.merged_launch_paths(c))
            .unwrap_or_else(|| self.launch_paths.clone());
        self.auth_coordinator.handle(
            &self.in_flight,
            &self.version_cache,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            config,
            &base_env,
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
        let launch_paths = self.merged_launch_paths(config);
        let mut launch_req = launch::LaunchRequest::new(
            &self.in_flight,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            config,
            &launch_paths,
            &noop,
        );
        launch_req.cwd = Some(cwd);
        launch_req.gh_shim_session_bin_root = self.gh_shim_session_bin_root.as_deref();
        let launch = launch::resolve(&launch_req).map_err(PortError::from)?;
        Ok(AcpSpawnSpec {
            adapter_id: format!("{}:{}", config.cli_type, config.agent_type),
            command: launch.command,
            args: launch.args,
            cwd: cwd.to_path_buf(),
            env: launch.env,
            mcp_mounts,
            resume_session_id: None,
            session_config: None,
        })
    }

    fn discover_pi_extensions(
        &self,
        provider_env: Option<&BTreeMap<String, String>>,
    ) -> PortResult<lody_ports::PiExtensionDiscovery> {
        managed_runtime::discover_managed_pi_extensions(
            &self.in_flight,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            &self.launch_paths,
            provider_env,
        )
    }

    fn query_acp_rate_limits(
        &self,
        config: &AgentConfigRecord,
    ) -> PortResult<Vec<serde_json::Value>> {
        let launch_paths = self.merged_launch_paths(config);
        rate_limits::query_acp_rate_limits(
            &self.in_flight,
            &self.version_cache,
            &self.source,
            &self.install_root,
            self.proxy_url.as_deref(),
            config,
            &launch_paths,
        )
        .map_err(PortError::from)
    }
}

pub(crate) struct NoopAcpEventSink;
impl AcpEventSink for NoopAcpEventSink {
    fn on_acp_event(&self, _event: AcpInboundEvent) {}
}

pub struct StdioAcpLauncher {
    max_concurrent_starts: usize,
    handshake_timeout: Duration,
    cold_npx_handshake_timeout: Duration,
    version_cache: Arc<protocol::ProtocolVersionCache>,
}

impl StdioAcpLauncher {
    pub fn new(max_concurrent_starts: usize) -> Self {
        Self {
            max_concurrent_starts: max_concurrent_starts.max(1),
            handshake_timeout: launch::ACP_INIT_TIMEOUT,
            cold_npx_handshake_timeout: launch::ACP_COLD_NPX_INIT_TIMEOUT,
            version_cache: Arc::new(protocol::ProtocolVersionCache::default()),
        }
    }

    pub fn with_version_cache(mut self, cache: Arc<protocol::ProtocolVersionCache>) -> Self {
        self.version_cache = cache;
        self
    }

    pub fn version_cache(&self) -> &Arc<protocol::ProtocolVersionCache> {
        &self.version_cache
    }

    pub(crate) fn effective_handshake_timeout(&self, spec: &AcpSpawnSpec) -> Duration {
        let cmd_name = spec
            .command
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("");
        let looks_npx = matches!(cmd_name, "npx" | "npx.cmd" | "npx.exe")
            || spec.env.contains_key("DSH_HOME")
            || (matches!(cmd_name, "node" | "node.exe")
                && spec.args.first().is_some_and(|script| {
                    std::path::Path::new(script) == node_runtime::npx_script(&spec.command)
                }));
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
        let session =
            StdioAcpSession::spawn_with_cache(spec, sink, timeout, Some(&self.version_cache))
                .map_err(PortError::from)?;
        Ok(Box::new(session))
    }

    fn launch_session_strict_resume(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        let timeout = self.effective_handshake_timeout(spec);
        let session = StdioAcpSession::spawn_strict_resume_with_cache(
            spec,
            sink,
            timeout,
            Some(&self.version_cache),
        )
        .map_err(PortError::from)?;
        Ok(Box::new(session))
    }

    fn launch_session_fork(
        &self,
        spec: &AcpSpawnSpec,
        fork: &AcpForkRequest,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AcpSessionPort>> {
        let timeout = self.effective_handshake_timeout(spec);
        let session = StdioAcpSession::spawn_fork_with_cache(
            spec,
            fork,
            sink,
            timeout,
            Some(&self.version_cache),
        )
        .map_err(PortError::from)?;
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

        let archive_args = if spec.adapter_id == "builtin/pi" {
            strip_pi_extension_flags(&spec.args)
        } else {
            spec.args.clone()
        };
        let (supervisor, stdout) = ProcessSupervisor::spawn(
            &spec.command,
            &archive_args,
            Some(temp_dir.path()),
            &spec.env,
            &spec.adapter_id,
        )
        .map_err(PortError::from)?;
        let state = Arc::new(Mutex::new(ConnState::new(&spec.adapter_id)));
        let rpc = RpcChannel::new(supervisor, state, Arc::new(NoopAcpEventSink));
        drop(spawn_stdout_reader(
            stdout,
            Arc::clone(&rpc),
            ReaderCallbacks::default(),
        ));

        let timeout = self.effective_handshake_timeout(spec);
        let ver_hint = source_version_hint(spec);
        let outcome = set_session_archived_over_channel(
            &rpc,
            native_session_id,
            archived,
            timeout,
            Some((
                &self.version_cache,
                &spec.adapter_id,
                Some(ver_hint.as_str()),
            )),
        );
        rpc.shutdown();
        outcome.map_err(PortError::from)
    }

    fn list_history_sessions(
        &self,
        spec: &AcpSpawnSpec,
        query: &AgentHistoryListQuery,
    ) -> PortResult<Vec<AgentHistorySession>> {
        history_replay::list_sessions(spec, query).map_err(PortError::from)
    }

    fn read_history_session(
        &self,
        spec: &AcpSpawnSpec,
        session_id: &str,
    ) -> PortResult<AgentHistoryReplay> {
        history_replay::read_session(spec, session_id).map_err(PortError::from)
    }
}

/// Strip `-e <path>` / `--extension <path>` flags from a builtin Pi launch spec
/// for standalone `initialize`-only handshakes (such as session archive) that
/// never start a session or load user extensions.
fn strip_pi_extension_flags(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "-e" || arg == "--extension" {
            i = (i + 2).min(args.len());
            continue;
        }
        if arg.starts_with("--extension=") {
            i += 1;
            continue;
        }
        out.push(args[i].clone());
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{
        AcpFailure, AcpPhase, AcpUserAction, ErrorDisposition, MissingRuntime, PermissionDecision,
    };
    use serde_json::json;

    #[test]
    fn strip_pi_extension_flags_omits_user_extensions_for_standalone_handshakes() {
        let args = vec![
            "/managed/pi/dist/index.js".to_string(),
            "-e".to_string(),
            "/user/ext-a.ts".to_string(),
            "--model".to_string(),
            "gpt-5".to_string(),
            "--extension".to_string(),
            "/user/ext-b.ts".to_string(),
            "--extension=/user/ext-c.ts".to_string(),
        ];
        assert_eq!(
            strip_pi_extension_flags(&args),
            vec![
                "/managed/pi/dist/index.js".to_string(),
                "--model".to_string(),
                "gpt-5".to_string(),
            ]
        );
    }

    #[test]
    fn v2_initialize_params_carries_v1_client_info_for_steering_peers() {
        let q = quirks::ProviderQuirks::from_adapter_id("custom:test");
        let params = q.v2_initialize_params(true, None);
        assert_eq!(params["protocolVersion"], 2);
        assert_eq!(params["info"]["name"], "lody");
        assert_eq!(params["clientInfo"]["name"], "lody");
        assert_eq!(params["clientInfo"]["version"], "1");
        assert!(params["clientCapabilities"].is_object());
    }

    #[test]
    fn antigravity_update_steps_translates_and_deduplicates_plan_updates() {
        let mut tracker = quirks::antigravity::AntigravityPlanTracker::new();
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
        match tracker.translate("tool_call", &first) {
            quirks::antigravity::PlanTranslation::Plan(entries) => {
                assert_eq!(entries.len(), 3);
                assert_eq!(entries[0]["status"], "completed");
                assert_eq!(entries[1]["status"], "in_progress");
                assert_eq!(entries[1]["priority"], "medium");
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
            tracker.translate("tool_call_update", &dup),
            quirks::antigravity::PlanTranslation::Drop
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
    fn session_open_transmits_external_mcp_config_and_redacts_echoed_credentials() {
        use lody_ports::{McpEnvVar, McpHttpHeader, McpServerTransport};

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("mcp-auth.mjs");
        fs::write(
            &script,
            r#"
import readline from "node:readline";
const send = (id, contents) => process.stdout.write(JSON.stringify({jsonrpc: "2.0", id, ...contents}) + "\n");
const rl = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
rl.on("line", line => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send(request.id, {result: {
      protocolVersion: 1,
      agentCapabilities: {mcpCapabilities: {http: true, sse: true}},
    }});
  } else if (request.method === "session/new") {
    const [stdio, http, sse] = request.params.mcpServers;
    const valid = stdio?.command === "mcp-tool" && stdio?.args[0] === "--docs" &&
      stdio?.env[0]?.value === "env-fixture" &&
      http?.type === "http" && http?.headers[0]?.value === "Bearer auth-fixture" &&
      sse?.type === "sse" && sse?.headers[0]?.value === "key-fixture";
    send(request.id, {error: {
      code: valid ? -32009 : -32602, message: JSON.stringify(request.params),
      data: {connection: request.params.mcpServers},
    }});
  }
});
"#,
        )
        .unwrap();

        let result = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "external-mcp-auth".into(),
                command: "node".into(),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_owned(),
                env: BTreeMap::new(),
                mcp_mounts: vec![
                    McpServerMount {
                        name: "files".into(),
                        transport: McpServerTransport::Stdio {
                            command: "mcp-tool".into(),
                            args: vec!["--docs".into()],
                            env: vec![McpEnvVar {
                                name: "SECRET".into(),
                                value: "env-fixture".into(),
                            }],
                        },
                    },
                    McpServerMount {
                        name: "search".into(),
                        transport: McpServerTransport::Http {
                            url: "https://search.example.test/mcp".into(),
                            bearer_token: Some("auth-fixture".into()),
                            headers: vec![],
                        },
                    },
                    McpServerMount {
                        name: "stream".into(),
                        transport: McpServerTransport::Sse {
                            url: "https://stream.example.test/sse".into(),
                            headers: vec![McpHttpHeader {
                                name: "X-API-Key".into(),
                                value: "key-fixture".into(),
                            }],
                        },
                    },
                ],
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(NoopAcpEventSink),
            Duration::from_secs(5),
        );
        let Err(failure) = result else {
            panic!("test agent must report a session/new error");
        };
        assert_eq!(
            failure,
            AcpFailure::AgentRpc {
                method: "session/new".into(),
                code: -32009,
                message: "[REDACTED]".into(),
                data: None,
            },
        );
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
                session_config: None,
            },
            Arc::new(NoopAcpEventSink),
            Duration::from_secs(10),
        )
        .expect("spawn session with stringified session/new id");
        assert_eq!(AcpSessionPort::acp_session_id(&session), "sess-1");

        let str_res = session
            .rpc
            .call_blocking_rpc_id(
                RpcId::Str("req-string-42".to_string()),
                "custom/string_rpc",
                json!({}),
                Duration::from_secs(5),
            )
            .expect("string RpcId response matches");
        assert_eq!(str_res["echoedId"], "req-string-42");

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

        let call_err = session
            .rpc
            .call_blocking("session/set_mode", json!({}), Duration::from_secs(120))
            .expect_err("closed table must fail immediately");
        assert!(matches!(call_err, AcpFailure::ProcessCrashed { .. }));

        let session2 = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "bug-d-pending".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(NoopAcpEventSink),
            Duration::from_secs(10),
        )
        .expect("spawn session2");
        let started2 = std::time::Instant::now();
        let pending_err = session2
            .rpc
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

        // Verify permission decision validation still rejects missing optionId.
        let bad = PermissionDecision {
            request_id: "p1".to_string(),
            selected_option_id: None,
            cancelled: false,
            notes: None,
            meta: None,
        };
        assert_eq!(
            AcpSessionPort::reply_permission(&session2, &bad)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
    }

    #[allow(clippy::disallowed_methods)]
    #[test]
    fn a01_non_utf8_stdout_frame_and_oversized_line_do_not_kill_reader_or_hang_shutdown() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("non-utf8.mjs");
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
      result: { protocolVersion: 1, agentCapabilities: {} }
    }) + "\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "sess-utf8" }
    }) + "\n");
  } else if (msg.method === "session/prompt") {
    // Emit raw 0xFF non-UTF-8 frame, a >17 MiB valid JSON-RPC session/update, another raw 0xFF frame,
    // and a >17 MiB valid JSON-RPC session/prompt response.
    process.stdout.write(Buffer.from([0xff, 0xfe, 0x7b, 0x0a]));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-utf8",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "LARGE_17MIB:" + "x".repeat(17 * 1024 * 1024) + ":END_17MIB;" }
        }
      }
    }) + "\n");
    process.stdout.write(Buffer.concat([
      Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-utf8",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "SURVIVED_NON_UTF8:" }
          }
        }
      })),
      Buffer.from("\n"),
      Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x0a]),
    ]));
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", largePayload: "y".repeat(17 * 1024 * 1024) }
    }) + "\n");
  }
});
"#,
        )
        .unwrap();

        let (tx, rx) = std::sync::mpsc::channel();
        let session = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:a01".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(ChannelEventSink(tx)),
            Duration::from_secs(10),
        )
        .expect("spawn non-utf8 session");

        AcpSessionPort::send_prompt(&session, "go").expect("send prompt");
        let mut got_text = String::new();
        let mut finished = false;
        let deadline = std::time::Instant::now() + Duration::from_secs(15);
        while std::time::Instant::now() < deadline {
            if let Ok(ev) = rx.recv_timeout(Duration::from_millis(100)) {
                match ev {
                    AcpInboundEvent::MessageChunk { text } => got_text.push_str(&text),
                    AcpInboundEvent::PromptFinished { .. } => {
                        finished = true;
                        break;
                    }
                    _ => {}
                }
            }
        }
        assert!(
            finished
                && got_text.len() > 17 * 1024 * 1024
                && got_text.contains("LARGE_17MIB:")
                && got_text.contains(":END_17MIB;")
                && got_text.contains("SURVIVED_NON_UTF8:"),
            "A-01/A2-4: reader dropped >17MiB line or exited on 0xFF frame (finished={finished}, text_len={})",
            got_text.len()
        );

        let term_started = std::time::Instant::now();
        AcpSessionPort::terminate(&session).expect("terminate");
        assert!(
            term_started.elapsed() < Duration::from_secs(3),
            "A-01: graceful_shutdown hung after 0xFF frame"
        );
    }

    #[cfg(unix)]
    #[allow(clippy::disallowed_methods)]
    #[test]
    fn a02_blocked_stdin_over_128kib_kills_process_group_on_shutdown_and_times_out_rpc() {
        let temp = tempfile::tempdir().unwrap();
        let pid_file = temp.path().join("grandchild.pid");
        let script = temp.path().join("paused-stdin.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ spawn }} from "node:child_process";
import {{ writeFileSync }} from "node:fs";
import readline from "node:readline";
const gc = spawn("/bin/sleep", ["30"], {{ stdio: "ignore" }});
writeFileSync({:?}, String(gc.pid));
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ protocolVersion: 1, agentCapabilities: {{}} }}
    }}) + "\n");
  }} else if (msg.method === "session/new") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ sessionId: "sess-a02" }}
    }}) + "\n");
    // Stop draining stdin completely so >128KiB writes fill the OS pipe buffer and block.
    rl.close();
    process.stdin.pause();
  }}
}});
"#,
                pid_file.to_string_lossy().into_owned()
            ),
        )
        .unwrap();

        let (tx, _rx) = std::sync::mpsc::channel();
        let session = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:a02".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(ChannelEventSink(tx)),
            Duration::from_secs(10),
        )
        .expect("spawn paused-stdin session");

        let grandchild_pid: u32 = fs::read_to_string(&pid_file)
            .expect("grandchild pid file")
            .trim()
            .parse()
            .expect("parse grandchild pid");

        let large_payload = "A".repeat(256 * 1024);
        let started = std::time::Instant::now();
        let rpc_err = session
            .rpc
            .call_blocking(
                "custom/large",
                json!({ "blob": large_payload }),
                Duration::from_millis(150),
            )
            .expect_err("A-02: call_blocking must time out during blocked write phase");
        assert!(
            matches!(rpc_err, AcpFailure::Timeout { .. }),
            "expected Timeout during blocked write, got {rpc_err:?}"
        );
        assert!(started.elapsed() < Duration::from_secs(2));

        let prompt_started = std::time::Instant::now();
        AcpSessionPort::send_prompt(&session, &"B".repeat(256 * 1024))
            .expect("enqueue >128KiB prompt");
        AcpSessionPort::terminate(&session).expect("shutdown after >128KiB blocked write");
        assert!(
            prompt_started.elapsed() < Duration::from_secs(5),
            "A-02: shutdown hung on blocked stdin ({:?})",
            prompt_started.elapsed()
        );

        let mut dead = false;
        for _ in 0..100 {
            let alive = std::process::Command::new("/bin/kill")
                .args(["-0", &grandchild_pid.to_string()])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success());
            if !alive {
                dead = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            dead,
            "A-02: grandchild pid {grandchild_pid} survived shutdown"
        );
    }

    #[cfg(unix)]
    #[allow(clippy::disallowed_methods)]
    #[test]
    fn a03_leader_exit_with_detached_pipe_holding_grandchild_closes_connection_bounded() {
        let temp = tempfile::tempdir().unwrap();
        let pid_file = temp.path().join("detached-pipe.pid");
        let script = temp.path().join("leader-exit-pipe-leak.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ spawn }} from "node:child_process";
import {{ writeFileSync }} from "node:fs";
import readline from "node:readline";
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ protocolVersion: 1, agentCapabilities: {{}} }}
    }}) + "\n");
  }} else if (msg.method === "session/new") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ sessionId: "sess-a03" }}
    }}) + "\n");
  }} else if (msg.method === "custom/exit_leaking_pipes") {{
    const gc = spawn(process.execPath, ["-e", "setTimeout(() => {{}}, 30000)"], {{
      detached: true,
      stdio: ["ignore", process.stdout, process.stderr],
    }});
    gc.unref();
    writeFileSync({:?}, String(gc.pid));
    process.stderr.write("fatal: leader exited leaving pipe holder\n");
    process.exit(19);
  }}
}});
"#,
                pid_file.to_string_lossy().into_owned()
            ),
        )
        .unwrap();

        let (tx, rx) = std::sync::mpsc::channel();
        let session = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:a03".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: None,
                session_config: None,
            },
            Arc::new(ChannelEventSink(tx)),
            Duration::from_secs(10),
        )
        .expect("spawn a03 session");

        let started = std::time::Instant::now();
        let err = session
            .rpc
            .call_blocking(
                "custom/exit_leaking_pipes",
                json!({}),
                Duration::from_secs(60),
            )
            .expect_err(
                "A-03: pending_rpc must wake when leader exits despite pipe-holding grandchild",
            );
        let elapsed = started.elapsed();

        if let Ok(raw) = fs::read_to_string(&pid_file)
            && let Ok(pid) = raw.trim().parse::<u32>()
        {
            drop(
                std::process::Command::new("/bin/kill")
                    .args(["-KILL", &pid.to_string()])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status(),
            );
        }

        assert!(
            elapsed < Duration::from_secs(3),
            "A-03: connection did not close in bounded time ({elapsed:?})"
        );
        assert!(
            matches!(err, AcpFailure::ProcessCrashed { exit: Some(19), .. }),
            "expected ProcessCrashed(19), got {err:?}"
        );

        let mut saw_exited_event = false;
        while let Ok(ev) = rx.try_recv() {
            if matches!(
                ev,
                AcpInboundEvent::ProcessExited {
                    exit_code: Some(19),
                    ..
                }
            ) {
                saw_exited_event = true;
            }
        }
        assert!(saw_exited_event, "A-03: expected ProcessExited event");
    }

    #[test]
    fn session_load_replay_is_excluded_from_first_prompt_output() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("load-replay.mjs");
        fs::write(&script, r#"
import readline from "node:readline";
const write = payload => console.log(JSON.stringify({ jsonrpc: "2.0", ...payload }));
const update = update => write({ method: "session/update", params: { sessionId: "saved", update } });
const chunk = text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
for await (const line of readline.createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") {
    write({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (method === "session/load") {
    chunk("a".repeat(300));
    chunk("b".repeat(278));
    update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "help", description: "Help" }] });
    write({ id, result: {} });
  } else if (method === "session/prompt") {
    chunk("01234567");
    chunk("89abcdef");
    write({ id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined) {
    write({ id, error: { code: -32601, message: "unsupported" } });
  }
}
"#).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let session = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:replay".into(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: Some("saved".into()),
                session_config: None,
            },
            Arc::new(ChannelEventSink(tx)),
            Duration::from_secs(10),
        )
        .unwrap();
        AcpSessionPort::send_prompt(&session, "go").unwrap();
        let mut output = String::new();
        let mut has_help = false;
        loop {
            match rx.recv_timeout(Duration::from_secs(10)).unwrap() {
                AcpInboundEvent::MessageChunk { text } => output.push_str(&text),
                AcpInboundEvent::AvailableCommandsUpdated { commands } => {
                    has_help |= commands.iter().any(|cmd| cmd["name"] == "help");
                }
                AcpInboundEvent::PromptFinished { .. } => break,
                _ => {}
            }
        }
        assert!(has_help);
        assert_eq!(
            output,
            "0123456789abcdef",
            "received {} bytes",
            output.len()
        );
    }

    #[allow(clippy::disallowed_methods)]
    #[test]
    fn a04_session_load_transient_32603_never_falls_back_to_session_new() {
        let temp = tempfile::tempdir().unwrap();
        let log_path = temp.path().join("calls.log");
        let script = temp.path().join("load-32603.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ appendFileSync }} from "node:fs";
import readline from "node:readline";
const logPath = {:?};
const mode = process.env.LOAD_ERR_MODE || "internal";
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, msg.method + "\n");
  if (msg.method === "initialize") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{
        protocolVersion: 1,
        agentCapabilities: {{ loadSession: true }}
      }}
    }}) + "\n");
  }} else if (msg.method === "session/load") {{
    const cases = {{
      not_found: {{ code: -32001, message: "session missing" }},
      resource_not_found_session: {{ code: -32002, message: "Session not found: missing-sid" }},
      resource_not_found_file: {{ code: -32002, message: "Resource not found: /missing/file" }},
      internal: {{ code: -32603, message: "transient internal error" }}
    }};
    const err = cases[mode] || cases.internal;
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      error: err
    }}) + "\n");
  }} else if (msg.method === "session/new") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ sessionId: "unexpected-new-sess" }}
    }}) + "\n");
  }}
}});
"#,
                log_path.to_string_lossy().into_owned()
            ),
        )
        .unwrap();

        let (tx, _rx) = std::sync::mpsc::channel();
        let err = match StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:a04".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::new(),
                mcp_mounts: Vec::new(),
                resume_session_id: Some("orig-native-sid".to_string()),
                session_config: None,
            },
            Arc::new(ChannelEventSink(tx)),
            Duration::from_secs(10),
        ) {
            Ok(_) => {
                panic!("A-04: -32603 on session/load must fail instead of calling session/new")
            }
            Err(e) => e,
        };
        assert!(
            matches!(err, AcpFailure::AgentRpc { code: -32603, .. }),
            "expected AgentRpc(-32603), got {err:?}"
        );
        let calls = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            !calls.lines().any(|l| l == "session/new"),
            "A-04: session/new was silently called after -32603! calls={calls:?}"
        );

        // Explicit -32001 (SessionNotFound) MUST still fall back cleanly to session/new.
        fs::write(&log_path, "").unwrap();
        let (tx2, _rx2) = std::sync::mpsc::channel();
        let session2 = StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:a04".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::from([("LOAD_ERR_MODE".to_string(), "not_found".to_string())]),
                mcp_mounts: Vec::new(),
                resume_session_id: Some("missing-sid".to_string()),
                session_config: None,
            },
            Arc::new(ChannelEventSink(tx2)),
            Duration::from_secs(10),
        )
        .expect("-32001 should fall back to session/new");
        assert_eq!(
            AcpSessionPort::acp_session_id(&session2),
            "unexpected-new-sess"
        );

        // Strict resume mode MUST NOT call session/new on -32001 so runtime can sync/replay first.
        fs::write(&log_path, "").unwrap();
        let (tx3, _rx3) = std::sync::mpsc::channel();
        let launcher = StdioAcpLauncher::default();
        let err3 = match launcher.launch_session_strict_resume(
            &AcpSpawnSpec {
                adapter_id: "custom:a04".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::from([("LOAD_ERR_MODE".to_string(), "not_found".to_string())]),
                mcp_mounts: Vec::new(),
                resume_session_id: Some("missing-sid".to_string()),
                session_config: None,
            },
            Arc::new(ChannelEventSink(tx3)),
        ) {
            Ok(_) => panic!("strict resume must not call session/new on -32001"),
            Err(e) => e,
        };
        assert!(
            matches!(
                err3.acp_failure(),
                Some(AcpFailure::SessionNotFound { session_id, .. }) if session_id == "missing-sid"
            ),
            "expected SessionNotFound, got {:?}",
            err3.acp_failure()
        );
        let calls3 = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            !calls3.lines().any(|l| l == "session/new"),
            "strict resume must never call session/new on -32001: calls={calls3:?}"
        );

        // Definitive -32002 "Session not found" follows the same contract as -32001.
        fs::write(&log_path, "").unwrap();
        let (tx4, _rx4) = std::sync::mpsc::channel();
        let err4 = match launcher.launch_session_strict_resume(
            &AcpSpawnSpec {
                adapter_id: "custom:a04".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::from([(
                    "LOAD_ERR_MODE".to_string(),
                    "resource_not_found_session".to_string(),
                )]),
                mcp_mounts: Vec::new(),
                resume_session_id: Some("missing-sid".to_string()),
                session_config: None,
            },
            Arc::new(ChannelEventSink(tx4)),
        ) {
            Ok(_) => panic!("strict resume must not call session/new on -32002 Session not found"),
            Err(e) => e,
        };
        assert!(
            matches!(
                err4.acp_failure(),
                Some(AcpFailure::SessionNotFound { session_id, .. }) if session_id == "missing-sid"
            ),
            "expected SessionNotFound for -32002 Session not found, got {:?}",
            err4.acp_failure()
        );
        let calls4 = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            !calls4.lines().any(|l| l == "session/new"),
            "strict resume must never call session/new on -32002: calls={calls4:?}"
        );

        // Non-session -32002 (e.g. missing file) MUST stay AgentRpc(-32002) and never fall back.
        fs::write(&log_path, "").unwrap();
        let (tx5, _rx5) = std::sync::mpsc::channel();
        let err5 = match StdioAcpSession::spawn(
            &AcpSpawnSpec {
                adapter_id: "custom:a04".to_string(),
                command: PathBuf::from("node"),
                args: vec![script.to_string_lossy().into_owned()],
                cwd: temp.path().to_path_buf(),
                env: BTreeMap::from([(
                    "LOAD_ERR_MODE".to_string(),
                    "resource_not_found_file".to_string(),
                )]),
                mcp_mounts: Vec::new(),
                resume_session_id: Some("orig-native-sid".to_string()),
                session_config: None,
            },
            Arc::new(ChannelEventSink(tx5)),
            Duration::from_secs(10),
        ) {
            Ok(_) => panic!("non-session -32002 must not fall back to session/new"),
            Err(e) => e,
        };
        assert!(
            matches!(err5, AcpFailure::AgentRpc { code: -32002, .. }),
            "expected AgentRpc(-32002) for non-session resource error, got {err5:?}"
        );
        let calls5 = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            !calls5.lines().any(|l| l == "session/new"),
            "non-session -32002 must never call session/new: calls={calls5:?}"
        );
    }

    #[test]
    fn a08_prompt_and_cancel_preserve_strict_fifo_order() {
        let temp = tempfile::tempdir().unwrap();
        let log_path = temp.path().join("order.log");
        let script = temp.path().join("fifo-order.mjs");
        fs::write(
            &script,
            format!(
                r#"
import {{ appendFileSync }} from "node:fs";
import readline from "node:readline";
const logPath = {:?};
let pendingPromptId = null;
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
rl.on("line", (line) => {{
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, msg.method + "\n");
  if (msg.method === "initialize") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ protocolVersion: 1, agentCapabilities: {{}} }}
    }}) + "\n");
  }} else if (msg.method === "session/new") {{
    process.stdout.write(JSON.stringify({{
      jsonrpc: "2.0",
      id: msg.id,
      result: {{ sessionId: "sess-a08" }}
    }}) + "\n");
  }} else if (msg.method === "session/prompt") {{
    pendingPromptId = msg.id;
  }} else if (msg.method === "session/cancel") {{
    if (pendingPromptId !== null) {{
      const pid = pendingPromptId;
      pendingPromptId = null;
      process.stdout.write(JSON.stringify({{
        jsonrpc: "2.0",
        id: pid,
        result: {{ stopReason: "cancelled" }}
      }}) + "\n");
    }}
  }}
}});
"#,
                log_path.to_string_lossy().into_owned()
            ),
        )
        .unwrap();

        let (tx, rx) = std::sync::mpsc::channel();
        let session = Arc::new(
            StdioAcpSession::spawn(
                &AcpSpawnSpec {
                    adapter_id: "custom:a08".to_string(),
                    command: PathBuf::from("node"),
                    args: vec![script.to_string_lossy().into_owned()],
                    cwd: temp.path().to_path_buf(),
                    env: BTreeMap::new(),
                    mcp_mounts: Vec::new(),
                    resume_session_id: None,
                    session_config: None,
                },
                Arc::new(ChannelEventSink(tx)),
                Duration::from_secs(10),
            )
            .expect("spawn fifo session"),
        );

        for round in 0..8 {
            let s_cancel = Arc::clone(&session);
            let cancel_handle = std::thread::spawn(move || {
                while !matches!(s_cancel.rpc.state.lock().phase, ConnPhase::InTurn { .. }) {
                    std::thread::yield_now();
                }
                AcpSessionPort::cancel_turn(s_cancel.as_ref()).expect("cancel_turn");
            });
            let large_pad = "Z".repeat(200 * 1024);
            AcpSessionPort::send_prompt(session.as_ref(), &format!("prompt-{round}-{large_pad}"))
                .expect("send prompt");
            cancel_handle.join().expect("cancel thread");

            let mut done = false;
            for _ in 0..50 {
                if let Ok(AcpInboundEvent::PromptFinished { .. }) =
                    rx.recv_timeout(Duration::from_millis(100))
                {
                    done = true;
                    break;
                }
            }
            assert!(done, "round {round} did not finish");
        }

        let methods: Vec<String> = fs::read_to_string(&log_path)
            .unwrap()
            .lines()
            .filter(|l| *l == "session/prompt" || *l == "session/cancel")
            .map(ToOwned::to_owned)
            .collect();
        assert_eq!(methods.len(), 16, "methods={methods:?}");
        let (pairs, remainder) = methods.as_chunks::<2>();
        assert!(remainder.is_empty(), "methods={methods:?}");
        for pair in pairs {
            assert_eq!(
                pair,
                &["session/prompt".to_string(), "session/cancel".to_string()],
                "A-08: session/cancel arrived before session/prompt: {methods:?}"
            );
        }
    }

    struct ChannelEventSink(std::sync::mpsc::Sender<AcpInboundEvent>);
    impl AcpEventSink for ChannelEventSink {
        fn on_acp_event(&self, event: AcpInboundEvent) {
            drop(self.0.send(event));
        }
    }
}
