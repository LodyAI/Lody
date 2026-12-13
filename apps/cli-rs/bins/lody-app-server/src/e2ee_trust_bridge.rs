use crate::assembly::{AgentSubsystemController, DaemonSubsystemConfig};
use crate::router::AppServerState;
use lody_client::{
    ClientEvent, ClientEventKind, E2EE_REASON_PENDING_WIPE, E2EE_REASON_REVOKED,
    E2EE_REASON_UPGRADE_REQUIRED, E2eeState, E2eeStateV2, LodyClientPort,
};
use lody_entry::{DaemonHostConfig, prepare_daemon_host_context};
use lody_env::HostEnv;
use lody_ports::{
    ClockPort, IdGeneratorPort, MachineId, MachineIdentityPort, PortResult, WorkspaceId,
};
use lody_runtime::{
    E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState, LedgerE2eeWorkspaceTrust,
    MachineSharingReadPort,
};
use lody_sqlite::{LocalMachineIdentityStore, MachineIdentityConfig};
use loro_e2ee::loro_e2ee_core::ProtocolProfile;
use loro_e2ee::loro_e2ee_core::protocol::ledger::{LedgerView, RetainedStateExpectation};
use parking_lot::RwLock;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Arc, Weak};
use tokio::sync::broadcast;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

/// Observed projection and verification status for a workspace managed by
/// [`AppServerE2eeTrustBridge`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TrustProjectionStatus {
    /// No verified client projection or ledger state has been observed yet.
    Unconfigured,
    /// Client E2EE runtime projected an encrypted/unlocked state, but no
    /// cryptographically verified `LedgerView` / `RetainedStateV7` has been
    /// supplied yet; daemon execution remains fail-closed (`None`).
    AwaitingVerifiedLedger {
        workspace_id: WorkspaceId,
        genesis_hash: Option<String>,
        client_phase: &'static str,
    },
    /// Verified ledger state is active for `workspace_id` and consistent with
    /// any observed client projection.
    Verified {
        workspace_id: WorkspaceId,
        genesis_hash: String,
        generation: String,
    },
    /// Trust has been revoked by ledger transition, wipe/revocation client
    /// projection, or genesis conflict; keys are cleared until re-admitted
    /// under a new machine generation.
    Revoked {
        workspace_id: WorkspaceId,
        reason: String,
    },
}

/// Lifecycle handle keeping the in-process client projection subscriber active.
pub struct TrustBridgeHandle {
    cancel: CancellationToken,
    task: Option<JoinHandle<()>>,
}

impl TrustBridgeHandle {
    /// Cancels and awaits the background client-projection watcher task.
    pub async fn shutdown(mut self) {
        self.cancel.cancel();
        if let Some(task) = self.task.take() {
            drop(task.await);
        }
    }
}

impl Drop for TrustBridgeHandle {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// Bridges `lody-app-server`'s in-process E2EE client projections (`ClientE2eeEngine`
/// & `LodyClientPort`) into the daemon's fail-closed [`LedgerE2eeWorkspaceTrust`].
///
/// Security invariants preserved:
/// - Never fabricates `E2eeWorkspaceTrustState` or device/ledger authority from
///   unverified UI/client JSON or `E2eeStateV2::Unlocked` snapshots alone;
/// - Immediately latches revocation and invalidates active daemon caches when
///   the client projects wipe, revocation, upgrade halt, downgrade, or genesis
///   mismatch;
/// - Never reads peer/TS SQLite databases or copies private custody keys.
pub struct AppServerE2eeTrustBridge {
    trust: Arc<LedgerE2eeWorkspaceTrust>,
    agent_subsystem: Arc<RwLock<Option<Weak<AgentSubsystemController>>>>,
    statuses: RwLock<BTreeMap<WorkspaceId, TrustProjectionStatus>>,
}

impl AppServerE2eeTrustBridge {
    /// Creates a trust bridge bound to `local_machine_id`.
    pub fn new(local_machine_id: MachineId) -> Self {
        let agent_subsystem: Arc<RwLock<Option<Weak<AgentSubsystemController>>>> =
            Arc::new(RwLock::new(None));
        let hook_slot = Arc::clone(&agent_subsystem);
        let trust = Arc::new(
            LedgerE2eeWorkspaceTrust::new(local_machine_id).with_cache_invalidation(Arc::new(
                move || {
                    let controller = hook_slot.read().as_ref().and_then(Weak::upgrade);
                    if let Some(ctrl) = controller
                        && let Some(runtime) = ctrl.active_runtime()
                    {
                        runtime.e2ee_gateway().invalidate_machine_sharing_cache();
                    }
                },
            )),
        );
        Self {
            trust,
            agent_subsystem,
            statuses: RwLock::new(BTreeMap::new()),
        }
    }

    /// Resolves the daemon `MachineId` using `DaemonHostConfig` + `LocalMachineIdentityStore`,
    /// creates a bridge, populates `daemon_config.e2ee_trust`, and forces
    /// `daemon_config.e2ee_remote_control_enabled = false` fail-closed until
    /// full verified ledger + `MachineSharingReadPort` dependencies are connected.
    pub fn prepare_daemon_config(
        daemon_config: &mut DaemonSubsystemConfig,
        data_dir: &Path,
        clock: Arc<dyn ClockPort>,
        ids: Arc<dyn IdGeneratorPort>,
    ) -> PortResult<Arc<Self>> {
        let ctx = prepare_daemon_host_context(DaemonHostConfig {
            effective_data_dir: data_dir.to_path_buf(),
            host_env: daemon_config.host_env.clone(),
            has_isolated_backend_profile: daemon_config.has_isolated_backend_profile,
            backend: None,
            storage_lease_mode: daemon_config.storage_lease_mode,
            use_storage_lease: false,
            clock: Arc::clone(&clock),
            ids,
            default_cwd: Some(data_dir.to_path_buf()),
            enable_mcp_stdio_mount: false,
            launch_mode: Some("electron".to_string()),
        })?;

        let identity_store = LocalMachineIdentityStore::new(MachineIdentityConfig {
            data_dir: data_dir.to_path_buf(),
            is_default_data_dir: ctx.is_default_data_dir,
            namespace: ctx.host_env.platform.namespace().to_string(),
            user_identity: ctx.host_env.user_identity.clone(),
            state_anchor_dir: ctx.host_env.state_anchor_dir.clone(),
            platform: HostEnv::os_platform_tag(),
        })
        .with_clock(clock);
        let machine_id = identity_store.get_or_create_machine_id()?;

        let bridge = Arc::new(Self::new(machine_id));
        daemon_config.e2ee_trust = Some(bridge.trust_port());
        daemon_config.e2ee_remote_control_enabled = false;
        Ok(bridge)
    }

    /// Returns the concrete [`LedgerE2eeWorkspaceTrust`] handle.
    pub fn ledger_trust(&self) -> &Arc<LedgerE2eeWorkspaceTrust> {
        &self.trust
    }

    /// Returns the trait object passed into `DaemonSubsystemConfig::e2ee_trust`.
    pub fn trust_port(&self) -> Arc<dyn E2eeWorkspaceTrustPort> {
        Arc::clone(&self.trust) as Arc<dyn E2eeWorkspaceTrustPort>
    }

    /// Attaches the control-plane `MachineSharingV4` policy reader.
    pub fn set_machine_sharing_reader(&self, reader: Option<Arc<dyn MachineSharingReadPort>>) {
        self.trust.set_machine_sharing_reader(reader);
    }

    /// Feeds a cryptographically verified [`LedgerView`] into the daemon trust port.
    pub fn ingest_verified_ledger(
        &self,
        workspace_id: &WorkspaceId,
        ledger: LedgerView,
    ) -> PortResult<E2eeWorkspaceTrustState> {
        match self.trust.apply_verified_ledger(workspace_id, ledger) {
            Ok(state) => {
                self.statuses.write().insert(
                    workspace_id.clone(),
                    TrustProjectionStatus::Verified {
                        workspace_id: workspace_id.clone(),
                        genesis_hash: hex::encode(state.genesis),
                        generation: state.generation.clone(),
                    },
                );
                Ok(state)
            }
            Err(err) => {
                if err.disposition().is_auth_revoked() {
                    self.statuses.write().insert(
                        workspace_id.clone(),
                        TrustProjectionStatus::Revoked {
                            workspace_id: workspace_id.clone(),
                            reason: err.message().to_string(),
                        },
                    );
                }
                Err(err)
            }
        }
    }

    /// Feeds verified retained v7 state bytes + expectation into the daemon trust port.
    pub fn ingest_retained_state(
        &self,
        workspace_id: &WorkspaceId,
        bytes: &[u8],
        expected: &RetainedStateExpectation,
        budget: Option<usize>,
        profile: &ProtocolProfile,
    ) -> PortResult<E2eeWorkspaceTrustState> {
        match self
            .trust
            .apply_retained_state(workspace_id, bytes, expected, budget, profile)
        {
            Ok(state) => {
                self.statuses.write().insert(
                    workspace_id.clone(),
                    TrustProjectionStatus::Verified {
                        workspace_id: workspace_id.clone(),
                        genesis_hash: hex::encode(state.genesis),
                        generation: state.generation.clone(),
                    },
                );
                Ok(state)
            }
            Err(err) => {
                if err.disposition().is_auth_revoked() {
                    self.statuses.write().insert(
                        workspace_id.clone(),
                        TrustProjectionStatus::Revoked {
                            workspace_id: workspace_id.clone(),
                            reason: err.message().to_string(),
                        },
                    );
                }
                Err(err)
            }
        }
    }

    /// Registers a verified epoch key once the workspace ledger is admitted.
    pub fn set_epoch_key(
        &self,
        workspace_id: &WorkspaceId,
        epoch: u32,
        key: Zeroizing<[u8; 32]>,
    ) -> PortResult<()> {
        self.trust.set_epoch_key(workspace_id, epoch, key)
    }

    /// Registers an `rpc-secret` v2 seed once the workspace ledger is admitted.
    pub fn set_rpc_secret_seed(
        &self,
        workspace_id: &WorkspaceId,
        key_id: impl Into<String>,
        seed: Zeroizing<[u8; 32]>,
    ) -> PortResult<()> {
        self.trust.set_rpc_secret_seed(workspace_id, key_id, seed)
    }

    /// Returns the current bridge status for `workspace_id`.
    pub fn status(&self, workspace_id: &WorkspaceId) -> TrustProjectionStatus {
        self.statuses
            .read()
            .get(workspace_id)
            .cloned()
            .unwrap_or(TrustProjectionStatus::Unconfigured)
    }

    /// Binds this bridge to an assembled [`AppServerState`] (`agent_subsystem` + `client_port`).
    pub async fn bind_assembled_server(
        self: &Arc<Self>,
        state: &AppServerState,
    ) -> TrustBridgeHandle {
        self.attach_agent_subsystem(&state.agent_subsystem);
        self.attach_client_port(Arc::clone(&state.ports.client_port))
            .await
    }

    /// Binds cache invalidation notifications to `controller`.
    pub fn attach_agent_subsystem(&self, controller: &Arc<AgentSubsystemController>) {
        *self.agent_subsystem.write() = Some(Arc::downgrade(controller));
        if let Some(runtime) = controller.active_runtime() {
            runtime.e2ee_gateway().invalidate_machine_sharing_cache();
        }
    }

    /// Attaches the bridge to `client_port`'s V2 `ClientE2eeEngine` sink and V1
    /// `subscribe_events()` broadcast stream.
    pub async fn attach_client_port(
        self: &Arc<Self>,
        client_port: Arc<dyn LodyClientPort>,
    ) -> TrustBridgeHandle {
        if let Some(engine) = client_port.e2ee_engine() {
            let weak_self = Arc::downgrade(self);
            engine.attach_event_sink_v2(Arc::new(move |state_v2| {
                if let Some(bridge) = weak_self.upgrade() {
                    bridge.observe_state_v2(state_v2);
                }
            }));
        }

        let cancel = CancellationToken::new();
        let rx_result = client_port.subscribe_events().await;
        let task = match rx_result {
            Ok(mut rx) => {
                let weak_self = Arc::downgrade(self);
                let task_cancel = cancel.clone();
                Some(tokio::spawn(async move {
                    loop {
                        tokio::select! {
                            () = task_cancel.cancelled() => break,
                            recv = rx.recv() => match recv {
                                Ok(event) => {
                                    let Some(bridge) = weak_self.upgrade() else {
                                        break;
                                    };
                                    bridge.observe_client_event(event);
                                }
                                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                                Err(broadcast::error::RecvError::Closed) => break,
                            }
                        }
                    }
                }))
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    error = %err.message,
                    "failed to subscribe to client E2EE events for daemon trust bridge"
                );
                None
            }
        };

        TrustBridgeHandle { cancel, task }
    }

    /// Explicitly pulls and reconciles the latest V2 E2EE client projection for
    /// `workspace_id` (for startup/reconnect recovery paths).
    pub async fn reconcile_workspace(
        &self,
        client_port: &dyn LodyClientPort,
        workspace_id: &WorkspaceId,
    ) -> PortResult<TrustProjectionStatus> {
        let Some(engine) = client_port.e2ee_engine() else {
            return Ok(self.status(workspace_id));
        };
        if let Some(state_v2) = engine.state_v2(workspace_id).await? {
            self.observe_state_v2(state_v2);
        }
        Ok(self.status(workspace_id))
    }

    /// Processes a V1 [`ClientEvent`] from `LodyClientPort::subscribe_events`.
    pub fn observe_client_event(&self, event: ClientEvent) {
        if let ClientEventKind::E2ee(v1) = event.kind {
            self.observe_state_v1(v1);
        }
    }

    /// Processes a V1 [`E2eeState`] projection.
    pub fn observe_state_v1(&self, state: E2eeState) {
        match state {
            E2eeState::PinRejected {
                workspace_id,
                reason,
            } => {
                if reason.starts_with(E2EE_REASON_REVOKED)
                    || reason.starts_with(E2EE_REASON_PENDING_WIPE)
                    || reason.starts_with(E2EE_REASON_UPGRADE_REQUIRED)
                {
                    self.revoke_from_projection(&workspace_id, reason);
                }
            }
            E2eeState::Unlocked {
                workspace_id,
                genesis_hash,
            } => {
                self.on_client_genesis_observed(&workspace_id, &genesis_hash, "unlocked_v1");
            }
            E2eeState::Locked { workspace_id } => {
                self.mark_awaiting_ledger_if_unverified(&workspace_id, None, "locked_v1");
            }
        }
    }

    /// Processes a V2 [`E2eeStateV2`] projection emitted by `ClientE2eeEngine`.
    pub fn observe_state_v2(&self, state: E2eeStateV2) {
        match state {
            E2eeStateV2::PendingWipe {
                workspace_id,
                wiped_reason,
            } => {
                self.revoke_from_projection(
                    &workspace_id,
                    format!("client projection pending_wipe: {wiped_reason}"),
                );
            }
            E2eeStateV2::Wiped {
                workspace_id,
                wiped_reason,
            } => {
                self.revoke_from_projection(
                    &workspace_id,
                    format!("client projection wiped: {wiped_reason}"),
                );
            }
            E2eeStateV2::UpgradeRequired {
                workspace_id,
                upgrade_required,
            } => {
                self.revoke_from_projection(
                    &workspace_id,
                    format!("client projection upgrade_required: {upgrade_required}"),
                );
            }
            E2eeStateV2::LocalDataIncompatible {
                workspace_id,
                reason,
            } => {
                self.revoke_from_projection(
                    &workspace_id,
                    format!("client projection local_data_incompatible: {reason}"),
                );
            }
            E2eeStateV2::Unlocked {
                workspace_id,
                genesis_hash,
                ..
            } => {
                self.on_client_genesis_observed(&workspace_id, &genesis_hash, "unlocked");
            }
            E2eeStateV2::Locked {
                workspace_id,
                genesis_hash: Some(genesis_hash),
            } => {
                self.on_client_genesis_observed(&workspace_id, &genesis_hash, "locked");
            }
            E2eeStateV2::Locked {
                workspace_id,
                genesis_hash: None,
            } => {
                self.mark_awaiting_ledger_if_unverified(&workspace_id, None, "locked");
            }
            E2eeStateV2::AwaitingApproval { workspace_id, .. } => {
                self.mark_awaiting_ledger_if_unverified(&workspace_id, None, "awaiting_approval");
            }
            E2eeStateV2::AwaitingKeys { workspace_id, .. } => {
                self.mark_awaiting_ledger_if_unverified(&workspace_id, None, "awaiting_keys");
            }
            E2eeStateV2::SealingHeld { workspace_id, .. } => {
                self.mark_awaiting_ledger_if_unverified(&workspace_id, None, "sealing_held");
            }
            E2eeStateV2::Plaintext { workspace_id } => {
                if self
                    .trust
                    .workspace_trust(&workspace_id)
                    .is_ok_and(|s| s.is_some())
                {
                    self.revoke_from_projection(
                        &workspace_id,
                        "client projection downgraded verified E2EE workspace to plaintext"
                            .to_string(),
                    );
                }
            }
        }
    }

    fn revoke_from_projection(&self, workspace_id: &WorkspaceId, reason: String) {
        self.trust
            .mark_workspace_revoked(workspace_id, reason.clone());
        self.statuses.write().insert(
            workspace_id.clone(),
            TrustProjectionStatus::Revoked {
                workspace_id: workspace_id.clone(),
                reason,
            },
        );
    }

    fn on_client_genesis_observed(
        &self,
        workspace_id: &WorkspaceId,
        genesis_hash: &str,
        client_phase: &'static str,
    ) {
        match self.trust.workspace_trust(workspace_id) {
            Ok(Some(verified)) => {
                let verified_hex = hex::encode(verified.genesis);
                if verified_hex.eq_ignore_ascii_case(genesis_hash) {
                    self.statuses.write().insert(
                        workspace_id.clone(),
                        TrustProjectionStatus::Verified {
                            workspace_id: workspace_id.clone(),
                            genesis_hash: verified_hex,
                            generation: verified.generation,
                        },
                    );
                } else {
                    self.revoke_from_projection(
                        workspace_id,
                        format!(
                            "client genesis '{genesis_hash}' conflicts with verified ledger genesis '{verified_hex}'"
                        ),
                    );
                }
            }
            Ok(None) => {
                self.mark_awaiting_ledger_if_unverified(
                    workspace_id,
                    Some(genesis_hash.to_string()),
                    client_phase,
                );
            }
            Err(err) => {
                self.statuses.write().insert(
                    workspace_id.clone(),
                    TrustProjectionStatus::Revoked {
                        workspace_id: workspace_id.clone(),
                        reason: err.message().to_string(),
                    },
                );
            }
        }
    }

    fn mark_awaiting_ledger_if_unverified(
        &self,
        workspace_id: &WorkspaceId,
        genesis_hash: Option<String>,
        client_phase: &'static str,
    ) {
        if let Err(err) = self.trust.workspace_trust(workspace_id) {
            self.statuses.write().insert(
                workspace_id.clone(),
                TrustProjectionStatus::Revoked {
                    workspace_id: workspace_id.clone(),
                    reason: err.message().to_string(),
                },
            );
            return;
        }
        if matches!(self.trust.workspace_trust(workspace_id), Ok(Some(_))) {
            return;
        }
        self.statuses.write().insert(
            workspace_id.clone(),
            TrustProjectionStatus::AwaitingVerifiedLedger {
                workspace_id: workspace_id.clone(),
                genesis_hash,
                client_phase,
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::assembly::{DaemonSubsystemFactory, LocalDaemonSubsystemFactory};
    use crate::ports::StubLodyClientPort;
    use async_trait::async_trait;
    use lody_app::RemoteE2eeRpcEnvelope;
    use lody_client::{
        ClientCommand, ClientE2eeEngine, ClientReply, ClientStartConfig, ExternalDocBridgePort,
    };
    use lody_engine::LoroEngineHub;
    use lody_ports::{
        PortErrorKind, SequentialIdGenerator, StorageLeaseMode, VirtualClock, WorkspaceSecurityMode,
    };
    use loro_e2ee::loro_e2ee_core::pq_sig::RND_LEN;
    use loro_e2ee::loro_e2ee_core::protocol::ledger::{
        DeviceKeySet, DeviceKind, LedgerTip, Operation, derive_device_key_set,
        sign_genesis_record_with_rnd, sign_ordinary_record_with_rnd,
    };
    use serde_json::json;
    use std::sync::atomic::{AtomicU8, Ordering};

    type TestStateV2Sink = Arc<dyn Fn(E2eeStateV2) + Send + Sync>;

    struct TestE2eeEngine {
        sink_v2: RwLock<Option<TestStateV2Sink>>,
        states_v2: RwLock<BTreeMap<WorkspaceId, E2eeStateV2>>,
    }

    impl Default for TestE2eeEngine {
        fn default() -> Self {
            Self {
                sink_v2: RwLock::new(None),
                states_v2: RwLock::new(BTreeMap::new()),
            }
        }
    }

    impl TestE2eeEngine {
        fn emit_v2(&self, state: E2eeStateV2) {
            let ws = match &state {
                E2eeStateV2::Plaintext { workspace_id }
                | E2eeStateV2::Locked { workspace_id, .. }
                | E2eeStateV2::Unlocked { workspace_id, .. }
                | E2eeStateV2::AwaitingApproval { workspace_id, .. }
                | E2eeStateV2::AwaitingKeys { workspace_id, .. }
                | E2eeStateV2::SealingHeld { workspace_id, .. }
                | E2eeStateV2::PendingWipe { workspace_id, .. }
                | E2eeStateV2::Wiped { workspace_id, .. }
                | E2eeStateV2::UpgradeRequired { workspace_id, .. }
                | E2eeStateV2::LocalDataIncompatible { workspace_id, .. } => workspace_id.clone(),
            };
            self.states_v2.write().insert(ws, state.clone());
            if let Some(sink) = self.sink_v2.read().clone() {
                sink(state);
            }
        }
    }

    #[async_trait]
    impl ClientE2eeEngine for TestE2eeEngine {
        fn pinned_mode(&self, _workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
            None
        }

        fn verify_and_pin_mode(
            &self,
            _workspace_id: &WorkspaceId,
            _next_mode: &WorkspaceSecurityMode,
        ) -> PortResult<()> {
            Ok(())
        }

        async fn seal_outbound_bytes(
            &self,
            _workspace_id: &WorkspaceId,
            plaintext: &[u8],
        ) -> PortResult<Vec<u8>> {
            Ok(plaintext.to_vec())
        }

        async fn open_inbound_bytes(
            &self,
            _workspace_id: &WorkspaceId,
            payload: &[u8],
        ) -> PortResult<Vec<u8>> {
            Ok(payload.to_vec())
        }

        fn attach_event_sink_v2(&self, sink: Arc<dyn Fn(E2eeStateV2) + Send + Sync>) {
            *self.sink_v2.write() = Some(sink);
        }

        async fn state_v2(&self, workspace_id: &WorkspaceId) -> PortResult<Option<E2eeStateV2>> {
            Ok(self.states_v2.read().get(workspace_id).cloned())
        }
    }

    struct TestClientPortWithE2ee {
        inner: StubLodyClientPort,
        engine: TestE2eeEngine,
    }

    impl TestClientPortWithE2ee {
        fn new(clock: Arc<dyn ClockPort>) -> Self {
            Self {
                inner: StubLodyClientPort::new(clock),
                engine: TestE2eeEngine::default(),
            }
        }

        fn emit_v1(&self, state: E2eeState) {
            self.inner.push_event(ClientEventKind::E2ee(state));
        }

        fn emit_v2(&self, state: E2eeStateV2) {
            self.engine.emit_v2(state);
        }
    }

    #[async_trait]
    impl LodyClientPort for TestClientPortWithE2ee {
        async fn start(&self, config: ClientStartConfig) -> PortResult<()> {
            self.inner.start(config).await
        }

        async fn set_active(&self, workspace_id: Option<WorkspaceId>) -> PortResult<()> {
            self.inner.set_active(workspace_id).await
        }

        async fn stop(&self) -> PortResult<()> {
            self.inner.stop().await
        }

        async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply> {
            self.inner.execute(command).await
        }

        async fn subscribe_events(&self) -> PortResult<broadcast::Receiver<ClientEvent>> {
            self.inner.subscribe_events().await
        }

        fn doc_bridge(&self) -> &dyn ExternalDocBridgePort {
            self.inner.doc_bridge()
        }

        fn e2ee_engine(&self) -> Option<&dyn ClientE2eeEngine> {
            Some(&self.engine)
        }
    }

    struct TestDevice {
        seed: [u8; 32],
        keys: DeviceKeySet,
    }

    fn test_device(byte: u8, profile: &ProtocolProfile) -> TestDevice {
        let seed = [byte; 32];
        let enc = [byte.wrapping_add(0x40); 32];
        let tr = [byte.wrapping_add(0x80); 32];
        let keys = derive_device_key_set(&seed, &enc, &tr, profile).expect("derive keys");
        TestDevice { seed, keys }
    }

    fn build_verified_machine_ledger(
        local_machine: &MachineId,
        owner: &TestDevice,
        machine_dev: &TestDevice,
        extra_ops: &[Operation],
    ) -> (LedgerView, [u8; 32]) {
        let profile = ProtocolProfile::lody_v1();
        let owner_uid = [0xAAu8; 32];
        let owner_mem = [0x11u8; 16];
        let (genesis_bytes, genesis_hash) = sign_genesis_record_with_rnd(
            &owner.seed,
            &owner.keys.bundle,
            &owner_uid,
            &owner_mem,
            &[0x01u8; 32],
            &[0u8; RND_LEN],
            &profile,
        )
        .expect("genesis");
        let (caps_bytes, caps_hash) = sign_ordinary_record_with_rnd(
            &owner.seed,
            &owner.keys.device_id,
            &genesis_hash,
            &Operation::DeclareCapabilities {
                capabilities: vec![1, 2],
            },
            &[0u8; RND_LEN],
            &profile,
        )
        .expect("caps");
        let (mach_bytes, mut last_hash) = sign_ordinary_record_with_rnd(
            &owner.seed,
            &owner.keys.device_id,
            &caps_hash,
            &Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: machine_dev.keys.bundle.clone(),
                possession_digest: [0x22u8; 32],
                machine_id: Some(local_machine.0.clone()),
                replaces: None,
            },
            &[0u8; RND_LEN],
            &profile,
        )
        .expect("admit machine");
        let mut records = vec![genesis_bytes, caps_bytes, mach_bytes];
        for op in extra_ops {
            let (bytes, hash) = sign_ordinary_record_with_rnd(
                &owner.seed,
                &owner.keys.device_id,
                &last_hash,
                op,
                &[0u8; RND_LEN],
                &profile,
            )
            .expect("extra op");
            records.push(bytes);
            last_hash = hash;
        }
        let refs: Vec<&[u8]> = records.iter().map(Vec::as_slice).collect();
        let tip = LedgerTip {
            head: last_hash,
            length: records.len() as u64,
        };
        let view =
            LedgerView::verify_ledger(genesis_hash, &refs, tip, &profile).expect("verify ledger");
        (view, genesis_hash)
    }

    fn isolated_host_env(root: &Path) -> HostEnv {
        HostEnv::from_lookup(|key| match key {
            "LODY_DATA_DIR" => Some(root.join("data").to_string_lossy().into_owned()),
            "LODY_LOCKS_DIR" => Some(root.join("locks").to_string_lossy().into_owned()),
            "HOME" => Some(root.to_string_lossy().into_owned()),
            "USER" => Some("app-server-test".to_string()),
            _ => None,
        })
        .expect("host env")
    }

    #[tokio::test]
    async fn prepare_daemon_config_wires_ledger_trust_and_keeps_remote_control_disabled() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).expect("create data dir");
        std::fs::create_dir_all(tmp.path().join("locks")).expect("create locks dir");

        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let ids: Arc<dyn IdGeneratorPort> = Arc::new(SequentialIdGenerator::default());
        let host_env = isolated_host_env(tmp.path());

        let mut daemon_cfg =
            DaemonSubsystemConfig::new(data_dir.clone(), Arc::clone(&clock), Arc::clone(&ids));
        daemon_cfg.host_env = Some(host_env);
        daemon_cfg.storage_lease_mode = StorageLeaseMode::StorageOnly;
        daemon_cfg.use_storage_lease = false;
        assert!(
            daemon_cfg.e2ee_remote_control_enabled,
            "default DaemonSubsystemConfig enables remote control before bridge hardening"
        );

        let bridge =
            AppServerE2eeTrustBridge::prepare_daemon_config(&mut daemon_cfg, &data_dir, clock, ids)
                .expect("prepare daemon trust config");
        assert!(daemon_cfg.e2ee_trust.is_some());
        assert!(!daemon_cfg.e2ee_remote_control_enabled);

        let local_machine = bridge.ledger_trust().local_machine_id().clone();
        let hub = LoroEngineHub::in_memory(local_machine.clone());
        let ws = WorkspaceId("ws-bridge-daemon".to_string());
        let profile = ProtocolProfile::lody_v1();
        let owner = test_device(0x31, &profile);
        let machine_dev = test_device(0x32, &profile);
        let (view, genesis) =
            build_verified_machine_ledger(&local_machine, &owner, &machine_dev, &[]);
        hub.configure_workspace_e2ee(&ws, genesis, [0x09u8; 32], &[])
            .expect("configure encrypted workspace");
        daemon_cfg.in_memory_hub = Some(hub);

        let (runtime, _mirror) = LocalDaemonSubsystemFactory::new(daemon_cfg)
            .start_daemon()
            .await
            .expect("start daemon with bridged trust");
        assert!(!runtime.e2ee_gateway().is_remote_control_enabled());

        // Unverified workspace fails closed before ledger ingestion.
        let unverified_err = runtime
            .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
                workspace_id: ws.clone(),
                machine_id: local_machine.clone(),
                request_id: "req-before-ledger".to_string(),
                method: "machine/ping".to_string(),
                params: json!({}),
                requester_device_id_hex: hex::encode(owner.keys.device_id),
                e2ee_intent: None,
            })
            .await
            .expect_err("must fail closed before ledger ingestion");
        assert_eq!(unverified_err.kind(), PortErrorKind::Unauthorized);

        // Once verified ledger is ingested into the shared handle, machine/ping works while
        // remote-control business methods remain blocked.
        bridge
            .ingest_verified_ledger(&ws, view)
            .expect("ingest verified ledger");
        let pong = runtime
            .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
                workspace_id: ws.clone(),
                machine_id: local_machine.clone(),
                request_id: "req-after-ledger".to_string(),
                method: "machine/ping".to_string(),
                params: json!({}),
                requester_device_id_hex: hex::encode(owner.keys.device_id),
                e2ee_intent: None,
            })
            .await
            .expect("machine/ping succeeds after verified ledger ingestion");
        assert_eq!(pong["ok"], json!(true));

        let steer_err = runtime
            .execute_remote_e2ee_rpc_async(RemoteE2eeRpcEnvelope {
                workspace_id: ws,
                machine_id: local_machine,
                request_id: "req-steer-blocked".to_string(),
                method: "session/steer".to_string(),
                params: json!({"sessionId": "s1", "text": "hello"}),
                requester_device_id_hex: hex::encode(owner.keys.device_id),
                e2ee_intent: None,
            })
            .await
            .expect_err("session/steer must remain disabled");
        assert_eq!(steer_err.kind(), PortErrorKind::CapabilityUnavailable);

        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn client_projections_never_forge_trust_detect_conflict_and_propagate_revocation() {
        let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
        let local_machine = MachineId("machine-app-bridge-1".to_string());
        let ws = WorkspaceId("ws-bridge-proj".to_string());
        let bridge = Arc::new(AppServerE2eeTrustBridge::new(local_machine.clone()));
        let client_port = Arc::new(TestClientPortWithE2ee::new(Arc::clone(&clock)));
        let handle = bridge
            .attach_client_port(Arc::clone(&client_port) as Arc<dyn LodyClientPort>)
            .await;

        let profile = ProtocolProfile::lody_v1();
        let owner = test_device(0x41, &profile);
        let machine_v1 = test_device(0x42, &profile);
        let machine_v2 = test_device(0x43, &profile);
        let (view_v1, genesis) =
            build_verified_machine_ledger(&local_machine, &owner, &machine_v1, &[]);
        let genesis_hex = hex::encode(genesis);

        // 1. Unlocked V2 projection alone MUST NOT fabricate ledger trust.
        client_port.emit_v2(E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: genesis_hex.clone(),
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        });
        assert!(
            bridge
                .trust_port()
                .workspace_trust(&ws)
                .expect("read trust")
                .is_none(),
            "Unlocked V2 projection without LedgerView must stay fail-closed None"
        );
        assert!(matches!(
            bridge.status(&ws),
            TrustProjectionStatus::AwaitingVerifiedLedger {
                client_phase: "unlocked",
                ..
            }
        ));

        // 2. Ingest verified ledger -> Verified, and reconcile preserves Verified.
        bridge
            .ingest_verified_ledger(&ws, view_v1)
            .expect("ingest verified ledger");
        assert!(matches!(
            bridge
                .reconcile_workspace(client_port.as_ref(), &ws)
                .await
                .expect("reconcile"),
            TrustProjectionStatus::Verified { .. }
        ));

        // 3. Mismatched genesis from client immediately revokes trust.
        let conflicting_genesis = hex::encode([0xEEu8; 32]);
        client_port.emit_v2(E2eeStateV2::Unlocked {
            workspace_id: ws.clone(),
            genesis_hash: conflicting_genesis,
            epoch: Some(1),
            can_seal_writes: true,
            installed_epochs: vec![1],
            write_grace_deadline_ms: None,
        });
        assert!(
            bridge
                .trust_port()
                .workspace_trust(&ws)
                .expect_err("genesis conflict revokes trust")
                .disposition()
                .is_auth_revoked()
        );
        assert!(matches!(
            bridge.status(&ws),
            TrustProjectionStatus::Revoked { .. }
        ));

        // 4. Re-admission under new generation clears projection-latched revocation.
        let ops = [
            Operation::RevokeDevice {
                target: machine_v1.keys.device_id,
            },
            Operation::AdmitDevice {
                kind: DeviceKind::Machine,
                key_bundle: machine_v2.keys.bundle.clone(),
                possession_digest: [0x29u8; 32],
                machine_id: Some(local_machine.0.clone()),
                replaces: None,
            },
        ];
        let (view_v2, _) = build_verified_machine_ledger(&local_machine, &owner, &machine_v1, &ops);
        bridge
            .ingest_verified_ledger(&ws, view_v2)
            .expect("re-admission under new generation recovers trust");
        assert!(matches!(
            bridge.status(&ws),
            TrustProjectionStatus::Verified { .. }
        ));

        // 5. V1 PinRejected(revoked:...) via subscribe_events propagates asynchronously and revokes trust.
        client_port.emit_v1(E2eeState::PinRejected {
            workspace_id: ws.clone(),
            reason: format!("{E2EE_REASON_REVOKED}device_revoked"),
        });
        let counter = AtomicU8::new(0);
        for _ in 0..20 {
            if bridge.trust_port().workspace_trust(&ws).is_err() {
                counter.store(1, Ordering::SeqCst);
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(counter.load(Ordering::SeqCst), 1);
        assert!(matches!(
            bridge.status(&ws),
            TrustProjectionStatus::Revoked { .. }
        ));

        handle.shutdown().await;
    }
}
