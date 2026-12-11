#![forbid(unsafe_code)]

mod authentication;
mod capabilities_probe;
pub mod extensions;
pub mod launch;
mod managed_runtime;
pub mod protocol;
pub mod protocol_fsm;
pub mod quirks;
pub mod runtime_port;
pub mod session;
pub mod sorbet;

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
    AcpEventSink, AcpInboundEvent, AcpLauncherPort, AcpSessionArchiveOutcome, AcpSessionPort,
    AcpSpawnSpec, AgentConfigRecord, ArtifactRegistryPort, ClockPort, IdGeneratorPort,
    InstalledArtifact, ManagedArtifactSource, McpServerMount, PortError, PortErrorKind, PortResult,
};
use lody_telemetry::ResultObserveExt as _;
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
    proxy_url: Option<String>,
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
            proxy_url: None,
            in_flight: managed_runtime::InFlightRegistry::default(),
            version_cache: Arc::new(protocol::ProtocolVersionCache::default()),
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

    pub fn version_cache(&self) -> Arc<protocol::ProtocolVersionCache> {
        Arc::clone(&self.version_cache)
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

    pub fn with_handshake_timeout(mut self, timeout: Duration) -> Self {
        self.handshake_timeout = timeout;
        self
    }

    pub fn with_cold_npx_handshake_timeout(mut self, timeout: Duration) -> Self {
        self.cold_npx_handshake_timeout = timeout;
        self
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
        let session =
            StdioAcpSession::spawn_with_cache(spec, sink, timeout, Some(&self.version_cache))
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

        let (supervisor, stdout) = ProcessSupervisor::spawn(
            &spec.command,
            &spec.args,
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{
        AcpFailure, AcpPhase, AcpUserAction, ErrorDisposition, MissingRuntime, PermissionDecision,
    };
    use serde_json::json;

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
        };
        assert_eq!(
            AcpSessionPort::reply_permission(&session2, &bad)
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
    }
}
