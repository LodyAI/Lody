use crate::auth::LodyAuthTokenProvider;
use crate::commands;
use crate::doc_bridge::{ExternalDocBridgePort, LodyExternalDocBridge};
use crate::e2ee::{ClientE2eeEngine, ClientSessionGate, PlaintextStubE2eeEngine};
use crate::e2ee_runtime::LoroE2eeRuntimeEngine;
use crate::encrypted_remote::EncryptedRemoteCoordinator;
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::host_bridge::ClientHostBridge;
use crate::host_session::HostSessionGuard;
use crate::port::{
    CatalogEvent, ClientCommand, ClientEvent, ClientEventKind, ClientReply, ClientStartConfig,
    ClientStatus, E2eeState, LodyClientPort,
};
use crate::projection::{
    WorkspaceObserverHandles, WorkspaceProjection, spawn_session_observers,
    spawn_workspace_observers,
};
use crate::rooms::workspace_flock_id;
use async_trait::async_trait;
use lody_core::LodyControlBackend;
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::FlockScanQuery;
use loro_repo_client::{Namespace, ReadMode, RepoClient};
use parking_lot::{Mutex, RwLock};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use tokio::sync::broadcast;

const CLIENT_EVENT_CHANNEL_CAPACITY: usize = 256;

#[derive(Default)]
struct RuntimeState {
    started: bool,
    foreground_active: bool,
    start_config: Option<ClientStartConfig>,
    active_workspace: Option<WorkspaceId>,
    observers: BTreeMap<WorkspaceId, WorkspaceObserverHandles>,
}

/// Shared L2 client runtime implementing [`LodyClientPort`] over [`loro_repo_client::RepoClient`].
///
/// Enforces fail-closed E2EE anti-downgrade pinning before opening or writing any
/// workspace room, projects `Observation<Observed<S, D>>` streams into strictly
/// monotonic [`ClientEvent`] notifications, and exposes a pure-bytes
/// [`LodyExternalDocBridge`].
pub struct LodyClientRuntime {
    repo_client: Arc<RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    clock: Arc<dyn ClockPort>,
    session_guard: Arc<HostSessionGuard>,
    auth_provider: Arc<LodyAuthTokenProvider>,
    remote_coordinator: Arc<EncryptedRemoteCoordinator>,
    event_bus: Arc<ClientEventBus>,
    doc_bridge: LodyExternalDocBridge,
    projections: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceProjection>>>,
    state: Mutex<RuntimeState>,
}

impl LodyClientRuntime {
    /// Constructs a new [`LodyClientRuntime`] with explicit dependency injection.
    pub fn new(
        repo_client: Arc<RepoClient>,
        control_backend: Arc<dyn LodyControlBackend>,
        host_bridge: Arc<dyn ClientHostBridge>,
        e2ee_engine: Arc<dyn ClientE2eeEngine>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        let session_guard = Arc::new(HostSessionGuard::new(
            Arc::clone(&control_backend),
            Arc::clone(&host_bridge),
        ));
        session_guard.set_runtime_active(false);
        let remote_coordinator = Arc::new(EncryptedRemoteCoordinator::new(
            Arc::clone(&control_backend),
            Arc::clone(&e2ee_engine),
            Arc::clone(&clock),
            Arc::clone(&session_guard),
        ));
        session_guard.attach_coordinator(&remote_coordinator);
        e2ee_engine.attach_session_gate(Arc::clone(&session_guard) as Arc<dyn ClientSessionGate>);
        let auth_provider = Arc::new(LodyAuthTokenProvider::with_encrypted_remote(
            Arc::clone(&control_backend),
            Arc::clone(&host_bridge),
            Arc::clone(&clock),
            Arc::clone(&e2ee_engine),
            Arc::clone(&remote_coordinator),
            Arc::downgrade(&repo_client),
        ));
        let event_bus = Arc::new(ClientEventBus::new(
            Arc::clone(&clock),
            CLIENT_EVENT_CHANNEL_CAPACITY,
        ));
        let bus_for_e2ee = Arc::clone(&event_bus);
        e2ee_engine.attach_event_sink(Arc::new(move |state| {
            drop(bus_for_e2ee.emit(ClientEventKind::E2ee(state)));
        }));
        let doc_bridge = LodyExternalDocBridge::with_remote_coordinator(
            Arc::clone(&repo_client),
            Arc::clone(&e2ee_engine),
            Arc::clone(&event_bus),
            Arc::clone(&auth_provider),
            Arc::clone(&remote_coordinator),
        );
        Self {
            repo_client,
            control_backend,
            host_bridge,
            e2ee_engine,
            clock,
            session_guard,
            auth_provider,
            remote_coordinator,
            event_bus,
            doc_bridge,
            projections: Arc::new(RwLock::new(BTreeMap::new())),
            state: Mutex::new(RuntimeState::default()),
        }
    }

    /// Convenience constructor backed by [`PlaintextStubE2eeEngine`] for Phase 1
    /// non-E2EE hosts (encrypted workspaces still fail closed).
    pub fn with_plaintext_stub(
        repo_client: Arc<RepoClient>,
        control_backend: Arc<dyn LodyControlBackend>,
        host_bridge: Arc<dyn ClientHostBridge>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        Self::new(
            repo_client,
            control_backend,
            host_bridge,
            Arc::new(PlaintextStubE2eeEngine::new()),
            clock,
        )
    }

    /// One-line production constructor backed by [`LoroE2eeRuntimeEngine`] and an
    /// injected [`loro_e2ee::E2eeStore`] (`MemE2eeStore` or `SqliteE2eeStore`).
    pub fn with_e2ee_runtime(
        repo_client: Arc<RepoClient>,
        control_backend: Arc<dyn LodyControlBackend>,
        host_bridge: Arc<dyn ClientHostBridge>,
        e2ee_store: Arc<dyn loro_e2ee::E2eeStore>,
        clock: Arc<dyn ClockPort>,
    ) -> Self {
        let engine = Arc::new(LoroE2eeRuntimeEngine::new(
            Arc::clone(&repo_client),
            Arc::clone(&control_backend),
            Arc::clone(&host_bridge),
            e2ee_store,
            Arc::clone(&clock),
        ));
        Self::new(repo_client, control_backend, host_bridge, engine, clock)
    }

    /// Returns a reference to the underlying [`LodyExternalDocBridge`].
    pub fn lody_doc_bridge(&self) -> &LodyExternalDocBridge {
        &self.doc_bridge
    }

    /// Returns the injected [`ClientE2eeEngine`].
    pub fn e2ee_engine(&self) -> &Arc<dyn ClientE2eeEngine> {
        &self.e2ee_engine
    }

    /// Returns the current active workspace, if any.
    pub fn active_workspace(&self) -> Option<WorkspaceId> {
        self.state.lock().active_workspace.clone()
    }

    /// Returns whether the runtime has been started.
    pub fn is_started(&self) -> bool {
        self.state.lock().started
    }

    /// Returns whether the embedding shell currently marks this runtime foreground-active.
    pub fn is_foreground_active(&self) -> bool {
        self.state.lock().foreground_active
    }

    /// Updates foreground/background active state for mobile or desktop shells.
    pub fn set_foreground_active(&self, active: bool) -> PortResult<()> {
        self.ensure_started()?;
        self.state.lock().foreground_active = active;
        Ok(())
    }

    /// Returns a cloned snapshot of the materialized projection for `workspace_id`.
    pub fn projection_snapshot(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceProjection> {
        self.projections.read().get(workspace_id).cloned()
    }

    pub(crate) fn repo_client(&self) -> &Arc<RepoClient> {
        &self.repo_client
    }

    pub(crate) fn workspace_encryption_policy(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<loro_repo_client::loro_repo_types::EncryptionPolicy> {
        let mode = self.e2ee_engine.workspace_security_mode(workspace_id);
        crate::encrypted_remote::encryption_policy_for(&mode)
    }

    fn collect_known_workspace_ids(&self, extra: Option<&WorkspaceId>) -> Vec<WorkspaceId> {
        let mut ids: BTreeSet<WorkspaceId> = self
            .remote_coordinator
            .configured_workspace_ids()
            .into_iter()
            .collect();
        ids.extend(self.doc_bridge.known_workspace_ids());
        ids.extend(self.e2ee_engine.known_workspace_ids());
        ids.extend(self.state.lock().observers.keys().cloned());
        ids.extend(self.projections.read().keys().cloned());
        if let Some(ws) = extra {
            ids.insert(ws.clone());
        }
        ids.into_iter().collect()
    }

    pub(crate) fn control_backend(&self) -> &Arc<dyn LodyControlBackend> {
        &self.control_backend
    }

    pub(crate) fn host_bridge(&self) -> &Arc<dyn ClientHostBridge> {
        &self.host_bridge
    }

    pub(crate) fn session_guard(&self) -> &Arc<HostSessionGuard> {
        &self.session_guard
    }

    pub(crate) fn clock(&self) -> &Arc<dyn ClockPort> {
        &self.clock
    }

    pub(crate) fn event_bus(&self) -> &Arc<ClientEventBus> {
        &self.event_bus
    }

    pub(crate) fn read_only_offline(&self) -> bool {
        self.state
            .lock()
            .start_config
            .as_ref()
            .is_some_and(|c| c.read_only_offline)
    }

    pub(crate) fn ensure_started(&self) -> PortResult<()> {
        if !self.state.lock().started {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "lody client runtime is stopped; call start() first",
            ));
        }
        Ok(())
    }

    pub(crate) fn pin_workspace_mode(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        match self.e2ee_engine.verify_and_pin_mode(workspace_id, mode) {
            Ok(()) => Ok(()),
            Err(err) => {
                self.emit_e2ee_error(workspace_id, &err);
                Err(err)
            }
        }
    }

    /// Enforces the fail-closed anti-downgrade gate before any workspace room is opened or written.
    pub(crate) async fn enforce_workspace_gate(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceSecurityMode> {
        let mode = self.e2ee_engine.workspace_security_mode(workspace_id);
        match &mode {
            WorkspaceSecurityMode::Encrypted { .. } => {
                if let Err(err) = self.e2ee_engine.verify_and_pin_mode(workspace_id, &mode) {
                    self.emit_e2ee_error(workspace_id, &err);
                    return Err(err);
                }
                if let Err(err) = self.e2ee_engine.open_inbound_bytes(workspace_id, &[]).await {
                    self.emit_e2ee_error(workspace_id, &err);
                    return Err(err);
                }
                Ok(mode)
            }
            WorkspaceSecurityMode::Plaintext => Ok(mode),
            WorkspaceSecurityMode::Unknown => {
                let err = PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "workspace '{}' security mode is unverified; plaintext access blocked",
                        workspace_id.0
                    ),
                );
                self.emit_e2ee_error(workspace_id, &err);
                Err(err)
            }
        }
    }

    fn emit_e2ee_error(&self, workspace_id: &WorkspaceId, err: &PortError) {
        let state = if err.kind == PortErrorKind::Forbidden {
            E2eeState::PinRejected {
                workspace_id: workspace_id.clone(),
                reason: err.message.clone(),
            }
        } else {
            E2eeState::Locked {
                workspace_id: workspace_id.clone(),
            }
        };
        drop(self.event_bus.emit(ClientEventKind::E2ee(state)));
    }

    /// Opens a [`Namespace`] after passing the mandatory E2EE anti-downgrade gate,
    /// lazily registering [`LodyAuthTokenProvider`] and configuring the workspace remote.
    pub(crate) async fn open_namespace(&self, workspace_id: &WorkspaceId) -> PortResult<Namespace> {
        self.open_namespace_inner(workspace_id, false).await
    }

    /// Strict variant for explicit remote synchronization (`Workspace::sync`), failing loudly on
    /// transient control-plane/gateway outages rather than falling back to local-only mode.
    pub(crate) async fn open_namespace_for_sync(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Namespace> {
        self.open_namespace_inner(workspace_id, true).await
    }

    async fn open_namespace_inner(
        &self,
        workspace_id: &WorkspaceId,
        strict_network: bool,
    ) -> PortResult<Namespace> {
        let mode = self.enforce_workspace_gate(workspace_id).await?;
        self.remote_coordinator
            .open_configured_namespace(
                &self.repo_client,
                &self.auth_provider,
                workspace_id,
                &mode,
                strict_network,
            )
            .await
    }

    pub(crate) async fn attach_workspace(
        &self,
        workspace_id: &WorkspaceId,
        maybe_mode: Option<WorkspaceSecurityMode>,
    ) -> PortResult<WorkspaceSecurityMode> {
        if let Some(ref mode) = maybe_mode {
            self.pin_workspace_mode(workspace_id, mode)?;
        }
        let security_mode = self.enforce_workspace_gate(workspace_id).await?;
        let ns = self.open_namespace(workspace_id).await?;

        let should_spawn = !self.state.lock().observers.contains_key(workspace_id);
        if should_spawn {
            let handles = spawn_workspace_observers(
                workspace_id.clone(),
                ns,
                Arc::clone(&self.projections),
                Arc::clone(&self.event_bus),
            );
            let mut state = self.state.lock();
            if let Some(mut prev) = state.observers.insert(workspace_id.clone(), handles) {
                prev.abort_all();
            }
        }
        drop(
            self.event_bus
                .emit(ClientEventKind::Catalog(CatalogEvent::WorkspaceAttached {
                    workspace_id: workspace_id.clone(),
                    security_mode: security_mode.clone(),
                })),
        );
        Ok(security_mode)
    }

    pub(crate) fn detach_workspace(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.remote_coordinator.clear_workspace(workspace_id);
        let mut state = self.state.lock();
        if let Some(mut handles) = state.observers.remove(workspace_id) {
            handles.abort_all();
        }
        if state.active_workspace.as_ref() == Some(workspace_id) {
            state.active_workspace = None;
            self.doc_bridge.set_active_workspace(None);
        }
        drop(state);
        drop(self.projections.write().remove(workspace_id));
        drop(
            self.event_bus
                .emit(ClientEventKind::Catalog(CatalogEvent::WorkspaceDetached {
                    workspace_id: workspace_id.clone(),
                })),
        );
        Ok(())
    }

    pub(crate) fn ensure_session_observers(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &SessionId,
        ns: &Namespace,
    ) {
        let mut state = self.state.lock();
        let Some(handles) = state.observers.get_mut(workspace_id) else {
            return;
        };
        if handles.has_session(session_id) {
            return;
        }
        let (doc_task, roost_task) = spawn_session_observers(
            workspace_id.clone(),
            session_id.clone(),
            ns,
            Arc::clone(&self.event_bus),
        );
        handles.insert_session(session_id.clone(), doc_task, roost_task);
    }

    pub(crate) async fn load_or_refresh_projection(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceProjection> {
        let ns = self.open_namespace(workspace_id).await?;
        let meta_snap = ns
            .meta()
            .read(ReadMode::PullOnce)
            .await
            .map_err(map_client_err)?;
        let flock_entries = ns
            .flock(workspace_flock_id(workspace_id))
            .scan(FlockScanQuery::default(), ReadMode::PullOnce)
            .await
            .map_err(map_client_err)?;

        let mut guard = self.projections.write();
        let proj = guard
            .entry(workspace_id.clone())
            .or_insert_with(|| WorkspaceProjection::new(workspace_id.clone()));
        proj.apply_meta_snapshot(&meta_snap);
        proj.apply_workspace_flock_entries(&flock_entries);
        Ok(proj.clone())
    }

    pub(crate) async fn set_active_internal(
        &self,
        workspace_id: Option<WorkspaceId>,
    ) -> PortResult<()> {
        self.ensure_started()?;
        if let Some(ref ws) = workspace_id {
            drop(self.attach_workspace(ws, None).await?);
        }
        {
            let mut state = self.state.lock();
            state.active_workspace = workspace_id.clone();
        }
        self.doc_bridge.set_active_workspace(workspace_id.clone());
        drop(
            self.event_bus
                .emit(ClientEventKind::Status(ClientStatus::Ready {
                    active_workspace: workspace_id,
                })),
        );
        Ok(())
    }
}

#[async_trait]
impl LodyClientPort for LodyClientRuntime {
    async fn start(&self, config: ClientStartConfig) -> PortResult<()> {
        config.server_profile.validate()?;
        self.e2ee_engine
            .set_legacy_ts_data_dir(&config.server_profile.scoped_data_dir(&config.base_data_dir));
        self.auth_provider
            .set_server_id(config.server_profile.server_id.clone());

        let known_ws = self.collect_known_workspace_ids(config.initial_workspace_id.as_ref());
        let was_started = {
            let mut state = self.state.lock();
            for (_ws, mut handles) in std::mem::take(&mut state.observers) {
                handles.abort_all();
            }
            let prev = state.started;
            state.started = true;
            state.foreground_active = true;
            state.active_workspace = config.initial_workspace_id.clone();
            state.start_config = Some(config.clone());
            prev
        };
        if was_started {
            self.e2ee_engine.reset_session_state().await;
        }
        self.doc_bridge.close_all();
        self.projections.write().clear();

        self.remote_coordinator.clear_all();
        self.remote_coordinator
            .set_read_only_offline(config.read_only_offline);
        self.session_guard
            .observe_start(&config.server_profile.server_id, config.read_only_offline);
        if config.read_only_offline
            && let Err(err) = self
                .remote_coordinator
                .ensure_wildcard_auth_provider(&self.repo_client, &self.auth_provider, false)
                .await
        {
            let mut state = self.state.lock();
            state.started = false;
            state.foreground_active = false;
            state.active_workspace = None;
            self.session_guard.set_runtime_active(false);
            self.doc_bridge.set_active_workspace(None);
            return Err(err);
        }
        if (config.read_only_offline || was_started)
            && let Err(err) = self
                .remote_coordinator
                .pause_remotes(&self.repo_client, &known_ws, !config.read_only_offline)
                .await
        {
            let mut state = self.state.lock();
            state.started = false;
            state.foreground_active = false;
            state.active_workspace = None;
            self.session_guard.set_runtime_active(false);
            self.doc_bridge.set_active_workspace(None);
            return Err(err);
        }
        let _startup_guard = self.session_guard.enter_startup();

        let remote_id = if config.read_only_offline {
            None
        } else {
            config
                .server_profile
                .streams_sync_url()
                .map(|_| "origin".to_string())
        };
        self.doc_bridge.set_remote_id(remote_id);
        self.doc_bridge
            .set_active_workspace(config.initial_workspace_id.clone());

        drop(
            self.event_bus
                .emit(ClientEventKind::Status(ClientStatus::Starting)),
        );

        if let Some(ref ws) = config.initial_workspace_id {
            match self.e2ee_engine.workspace_security_mode(ws) {
                WorkspaceSecurityMode::Encrypted { .. } => {
                    if let Err(err) = self.enforce_workspace_gate(ws).await {
                        let mut state = self.state.lock();
                        state.started = false;
                        state.foreground_active = false;
                        state.active_workspace = None;
                        self.session_guard.set_runtime_active(false);
                        self.doc_bridge.set_active_workspace(None);
                        return Err(err);
                    }
                }
                WorkspaceSecurityMode::Plaintext => {
                    if let Err(err) = self.attach_workspace(ws, None).await {
                        let mut state = self.state.lock();
                        state.started = false;
                        state.foreground_active = false;
                        state.active_workspace = None;
                        self.session_guard.set_runtime_active(false);
                        self.doc_bridge.set_active_workspace(None);
                        return Err(err);
                    }
                }
                WorkspaceSecurityMode::Unknown => {
                    // Defer opening rooms until the host verifies/pins this workspace's mode.
                }
            }
        }

        drop(
            self.event_bus
                .emit(ClientEventKind::Status(ClientStatus::Ready {
                    active_workspace: config.initial_workspace_id,
                })),
        );
        Ok(())
    }

    async fn set_active(&self, workspace_id: Option<WorkspaceId>) -> PortResult<()> {
        self.set_active_internal(workspace_id).await
    }

    async fn stop(&self) -> PortResult<()> {
        let known_ws = self.collect_known_workspace_ids(None);
        let was_started = {
            let mut state = self.state.lock();
            let prev = state.started;
            state.started = false;
            state.foreground_active = false;
            state.active_workspace = None;
            for (_ws, mut handles) in std::mem::take(&mut state.observers) {
                handles.abort_all();
            }
            prev
        };
        self.doc_bridge.close_all();
        self.doc_bridge.set_active_workspace(None);
        self.projections.write().clear();
        self.e2ee_engine.reset_session_state().await;
        self.session_guard.reset_for_stop();
        self.remote_coordinator
            .pause_remotes(&self.repo_client, &known_ws, true)
            .await?;
        self.remote_coordinator.clear_all();
        self.remote_coordinator.set_read_only_offline(false);
        if was_started {
            drop(
                self.event_bus
                    .emit(ClientEventKind::Status(ClientStatus::Stopped)),
            );
        }
        Ok(())
    }

    async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply> {
        commands::execute_command(self, command).await
    }

    async fn subscribe_events(&self) -> PortResult<broadcast::Receiver<ClientEvent>> {
        Ok(self.event_bus.subscribe())
    }

    fn doc_bridge(&self) -> &dyn ExternalDocBridgePort {
        &self.doc_bridge
    }

    fn e2ee_engine(&self) -> Option<&dyn ClientE2eeEngine> {
        Some(self.e2ee_engine.as_ref())
    }
}
