#![forbid(unsafe_code)]

use crate::{ManagedArtifactInstaller, StdioAcpLauncher, StdioAcpSession};
use lody_ports::{
    AcpAuthenticateOutcome, AcpAuthenticateRequest, AcpAuthenticationProgress,
    AcpBinaryInstallOutcome, AcpBinaryProgress, AcpBinaryStatus, AcpCapabilityRefreshOutcome,
    AcpEventSink, AcpGoalCapability, AcpGoalControlResult, AcpLauncherPort, AcpLiveConfigOption,
    AcpObservedSessionCapabilities, AcpPromptBlock, AcpSessionArchiveOutcome, AcpSessionPort,
    AcpSpawnSpec, AgentConfigRecord, ArtifactRegistryPort, PermissionDecision, PortError,
    PortResult, SteerConfigPolicy, SteerVerdict,
};
use serde_json::Value;
use std::sync::Arc;

/// Machine-level handle for controlling a live agent session.
///
/// Mirrors the session control contract exposed by [`AcpSessionPort`] so higher
/// layers and new runtime implementations (such as `lody-acp-rs` in T7) can
/// target `lody-agent` directly without depending on daemon-internal crates.
pub trait AgentSessionHandle: Send + Sync {
    /// Returns the native ACP session identifier assigned to this live session.
    fn acp_session_id(&self) -> &str;

    /// Returns `true` when the agent advertised native session activity updates
    /// (for example `_lody/session/activity_update` v1 or ACP v2 `state_update`).
    fn advertises_session_activity(&self) -> bool {
        false
    }

    /// Returns the advertised goal capability, if any.
    fn goal_capability(&self) -> Option<AcpGoalCapability> {
        None
    }

    /// Sends an out-of-band `_lody/session/goal` control request (`pause` or `clear`).
    fn control_goal(&self, _action: &str) -> PortResult<AcpGoalControlResult> {
        Err(PortError::capability_unavailable("goalControl"))
    }

    /// Updates a session-scoped ACP configuration option (such as mode or model).
    fn set_config_option(&self, _config_id: &str, _value: &Value) -> PortResult<()> {
        Ok(())
    }

    /// Sends a plain-text user prompt to start or continue a turn.
    fn send_prompt(&self, prompt_text: &str) -> PortResult<()>;

    /// Sends structured prompt content blocks (text, images, and resource links) to start or continue a turn.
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

    /// Sends structured prompt blocks with optional JSON-RPC `_meta` payload.
    fn send_prompt_blocks_with_meta(
        &self,
        blocks: &[AcpPromptBlock],
        _meta: Option<&Value>,
    ) -> PortResult<()> {
        self.send_prompt_blocks(blocks)
    }

    /// Attempts to inject live steering guidance into an in-flight turn.
    fn steer(&self, prompt_text: &str) -> PortResult<SteerVerdict>;

    /// Attempts to inject structured steering content blocks into an in-flight turn.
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
        Ok(SteerVerdict::NotApplied)
    }

    /// Steering configuration policy advertised by this session, if steering is supported.
    fn steer_config_policy(&self) -> Option<SteerConfigPolicy> {
        Some(SteerConfigPolicy::Apply)
    }

    /// Current live ACP configuration options tracked by this session.
    fn current_config_options(&self) -> Vec<AcpLiveConfigOption> {
        Vec::new()
    }

    /// Submits a decision for a pending tool permission request.
    fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()>;

    /// Requests cancellation of the currently active turn.
    fn cancel_turn(&self) -> PortResult<()>;

    /// Requests cancellation of a single subagent task or V2 child session.
    fn cancel_subagent(&self, _task_id: &str) -> PortResult<()> {
        Err(lody_ports::PortError::capability_unavailable(
            "subagentCancel",
        ))
    }

    /// Terminates the underlying agent process and cleans up its process group.
    fn terminate(&self) -> PortResult<()>;

    /// Capabilities observed directly from this session's initial handshake.
    fn observed_capabilities(&self) -> Option<AcpObservedSessionCapabilities> {
        None
    }
}

impl AgentSessionHandle for StdioAcpSession {
    fn acp_session_id(&self) -> &str {
        <Self as AcpSessionPort>::acp_session_id(self)
    }

    fn advertises_session_activity(&self) -> bool {
        <Self as AcpSessionPort>::advertises_session_activity(self)
    }

    fn goal_capability(&self) -> Option<AcpGoalCapability> {
        <Self as AcpSessionPort>::goal_capability(self)
    }

    fn control_goal(&self, action: &str) -> PortResult<AcpGoalControlResult> {
        <Self as AcpSessionPort>::control_goal(self, action)
    }

    fn set_config_option(&self, config_id: &str, value: &Value) -> PortResult<()> {
        <Self as AcpSessionPort>::set_config_option(self, config_id, value)
    }

    fn send_prompt(&self, prompt_text: &str) -> PortResult<()> {
        <Self as AcpSessionPort>::send_prompt(self, prompt_text)
    }

    fn send_prompt_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<()> {
        <Self as AcpSessionPort>::send_prompt_blocks(self, blocks)
    }

    fn send_prompt_blocks_with_meta(
        &self,
        blocks: &[AcpPromptBlock],
        meta: Option<&Value>,
    ) -> PortResult<()> {
        <Self as AcpSessionPort>::send_prompt_blocks_with_meta(self, blocks, meta)
    }

    fn steer(&self, prompt_text: &str) -> PortResult<SteerVerdict> {
        <Self as AcpSessionPort>::steer(self, prompt_text)
    }

    fn steer_blocks(&self, blocks: &[AcpPromptBlock]) -> PortResult<SteerVerdict> {
        <Self as AcpSessionPort>::steer_blocks(self, blocks)
    }

    fn steer_config_policy(&self) -> Option<SteerConfigPolicy> {
        <Self as AcpSessionPort>::steer_config_policy(self)
    }

    fn current_config_options(&self) -> Vec<AcpLiveConfigOption> {
        <Self as AcpSessionPort>::current_config_options(self)
    }

    fn reply_permission(&self, decision: &PermissionDecision) -> PortResult<()> {
        <Self as AcpSessionPort>::reply_permission(self, decision)
    }

    fn cancel_turn(&self) -> PortResult<()> {
        <Self as AcpSessionPort>::cancel_turn(self)
    }

    fn cancel_subagent(&self, task_id: &str) -> PortResult<()> {
        <Self as AcpSessionPort>::cancel_subagent(self, task_id)
    }

    fn terminate(&self) -> PortResult<()> {
        <Self as AcpSessionPort>::terminate(self)
    }

    fn observed_capabilities(&self) -> Option<AcpObservedSessionCapabilities> {
        <Self as AcpSessionPort>::observed_capabilities(self)
    }
}

/// Unified machine-level agent runtime port exposed by `lody-agent`.
///
/// Consolidates ACP session launching, lifecycle control, managed runtime binary
/// installation/status, capability probing, authentication, and archive
/// negotiation behind a workspace-agnostic boundary.
pub trait AgentRuntimePort: Send + Sync {
    /// Returns the maximum number of concurrent agent starts allowed by this runtime.
    fn max_concurrent_starts(&self) -> usize;

    /// Spawns and initializes a new or resumed agent session over `spec`,
    /// forwarding inbound protocol events to `sink`.
    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AgentSessionHandle>>;

    /// Queries installation and version status for the managed binary of `agent_type`.
    fn binary_status(&self, agent_type: &str) -> PortResult<AcpBinaryStatus>;

    /// Installs or verifies the managed binary for `agent_type`, emitting progress updates.
    fn binary_install(
        &self,
        agent_type: &str,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpBinaryInstallOutcome>;

    /// Probes live ACP capabilities (modes, models, config options, auth requirements)
    /// for the given machine-local `config`.
    fn probe_capabilities(
        &self,
        config: &AgentConfigRecord,
        read_model_options: bool,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome>;

    /// Executes or advances an ACP authentication flow (start, cancel, code, or form input).
    fn authenticate(
        &self,
        config: Option<&AgentConfigRecord>,
        request: &AcpAuthenticateRequest,
        on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome>;

    /// Negotiates and applies native or title-marker session archive state without
    /// starting a full turn.
    fn set_session_archived(
        &self,
        _spec: &AcpSpawnSpec,
        _native_session_id: &str,
        _archived: bool,
    ) -> PortResult<AcpSessionArchiveOutcome> {
        Ok(AcpSessionArchiveOutcome::Unsupported)
    }
}

/// Default [`AgentRuntimePort`] implementation backed by [`StdioAcpLauncher`]
/// and [`ManagedArtifactInstaller`].
pub struct StdioAgentRuntime {
    launcher: StdioAcpLauncher,
    installer: ManagedArtifactInstaller,
}

impl StdioAgentRuntime {
    /// Creates a runtime combining `launcher` and `installer`, sharing the protocol version cache.
    pub fn new(launcher: StdioAcpLauncher, installer: ManagedArtifactInstaller) -> Self {
        Self {
            launcher: launcher.with_version_cache(installer.version_cache()),
            installer,
        }
    }

    /// Returns a reference to the underlying [`StdioAcpLauncher`].
    pub fn launcher(&self) -> &StdioAcpLauncher {
        &self.launcher
    }

    /// Returns a reference to the underlying [`ManagedArtifactInstaller`].
    pub fn installer(&self) -> &ManagedArtifactInstaller {
        &self.installer
    }
}

impl AgentRuntimePort for StdioAgentRuntime {
    fn max_concurrent_starts(&self) -> usize {
        self.launcher.max_concurrent_starts()
    }

    fn launch_session(
        &self,
        spec: &AcpSpawnSpec,
        sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AgentSessionHandle>> {
        let timeout = self.launcher.effective_handshake_timeout(spec);
        let session = StdioAcpSession::spawn_with_cache(
            spec,
            sink,
            timeout,
            Some(self.launcher.version_cache()),
        )
        .map_err(PortError::from)?;
        Ok(Box::new(session))
    }

    fn binary_status(&self, agent_type: &str) -> PortResult<AcpBinaryStatus> {
        self.installer.acp_binary_status(agent_type)
    }

    fn binary_install(
        &self,
        agent_type: &str,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpBinaryInstallOutcome> {
        self.installer.acp_binary_install(agent_type, on_progress)
    }

    fn probe_capabilities(
        &self,
        config: &AgentConfigRecord,
        read_model_options: bool,
        on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        self.installer
            .probe_acp_capabilities(config, read_model_options, on_progress)
    }

    fn authenticate(
        &self,
        config: Option<&AgentConfigRecord>,
        request: &AcpAuthenticateRequest,
        on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome> {
        self.installer
            .authenticate_acp(config, request, on_progress)
    }

    fn set_session_archived(
        &self,
        spec: &AcpSpawnSpec,
        native_session_id: &str,
        archived: bool,
    ) -> PortResult<AcpSessionArchiveOutcome> {
        self.launcher
            .set_session_archived(spec, native_session_id, archived)
    }
}

/// Stub [`AgentRuntimePort`] returning explicit `CapabilityUnavailable` errors
/// for tests and unwired composition.
#[derive(Debug, Default)]
pub struct UnavailableAgentRuntime;

impl AgentRuntimePort for UnavailableAgentRuntime {
    fn max_concurrent_starts(&self) -> usize {
        1
    }

    fn launch_session(
        &self,
        _spec: &AcpSpawnSpec,
        _sink: Arc<dyn AcpEventSink>,
    ) -> PortResult<Box<dyn AgentSessionHandle>> {
        Err(PortError::capability_unavailable("agentRuntime"))
    }

    fn binary_status(&self, agent_type: &str) -> PortResult<AcpBinaryStatus> {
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
            error: Some("agent runtime unavailable".to_string()),
        })
    }

    fn binary_install(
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
            error: Some("agent runtime unavailable".to_string()),
        })
    }

    fn probe_capabilities(
        &self,
        _config: &AgentConfigRecord,
        _read_model_options: bool,
        _on_progress: &(dyn Fn(AcpBinaryProgress) + Send + Sync),
    ) -> PortResult<AcpCapabilityRefreshOutcome> {
        Err(PortError::capability_unavailable("acpCapabilityProbe"))
    }

    fn authenticate(
        &self,
        _config: Option<&AgentConfigRecord>,
        _request: &AcpAuthenticateRequest,
        _on_progress: &(dyn Fn(AcpAuthenticationProgress) + Send + Sync),
    ) -> PortResult<AcpAuthenticateOutcome> {
        Err(PortError::capability_unavailable("acpAuthentication"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::{AcpInboundEvent, ManagedArtifactSource, PortErrorKind};
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};

    struct NoopSink;
    impl AcpEventSink for NoopSink {
        fn on_acp_event(&self, _event: AcpInboundEvent) {}
    }

    struct StubSession {
        id: String,
        terminated: AtomicBool,
    }

    impl AgentSessionHandle for StubSession {
        fn acp_session_id(&self) -> &str {
            &self.id
        }

        fn send_prompt(&self, _prompt_text: &str) -> PortResult<()> {
            Ok(())
        }

        fn steer(&self, _prompt_text: &str) -> PortResult<SteerVerdict> {
            Ok(SteerVerdict::Applied)
        }

        fn reply_permission(&self, _decision: &PermissionDecision) -> PortResult<()> {
            Ok(())
        }

        fn cancel_turn(&self) -> PortResult<()> {
            Ok(())
        }

        fn terminate(&self) -> PortResult<()> {
            self.terminated.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    #[test]
    fn unavailable_agent_runtime_stub_and_session_handle_compile_and_behave_explicitly() {
        let runtime = UnavailableAgentRuntime;
        assert_eq!(runtime.max_concurrent_starts(), 1);
        assert_eq!(
            runtime.binary_status("claude").expect("status").status,
            "not-installed"
        );
        let spec = AcpSpawnSpec {
            adapter_id: "custom".to_string(),
            command: PathBuf::from("echo"),
            args: Vec::new(),
            cwd: PathBuf::from("."),
            env: BTreeMap::new(),
            mcp_mounts: Vec::new(),
            resume_session_id: None,
            session_config: None,
        };
        let err = match runtime.launch_session(&spec, Arc::new(NoopSink)) {
            Ok(_) => panic!("expected unavailable error"),
            Err(err) => err,
        };
        assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);

        let handle: Box<dyn AgentSessionHandle> = Box::new(StubSession {
            id: "stub-sess-1".to_string(),
            terminated: AtomicBool::new(false),
        });
        assert_eq!(handle.acp_session_id(), "stub-sess-1");
        assert!(!handle.advertises_session_activity());
        handle
            .send_prompt_blocks(&[AcpPromptBlock::Text {
                text: "hello".to_string(),
            }])
            .expect("send_prompt_blocks delegates to send_prompt");
        assert_eq!(handle.steer("nudge").expect("steer"), SteerVerdict::Applied);
        handle.cancel_turn().expect("cancel");
        handle.terminate().expect("terminate");

        let stdio_rt = StdioAgentRuntime::new(
            StdioAcpLauncher::new(3),
            ManagedArtifactInstaller::new(ManagedArtifactSource::Disabled),
        );
        assert_eq!(stdio_rt.max_concurrent_starts(), 3);
    }
}
