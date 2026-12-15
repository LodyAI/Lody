use crate::auth::LodyAuthTokenProvider;
use crate::catalog_sync::{CatalogSyncHub, WorkspaceCatalogCoordinator};
use crate::commands;
use crate::doc_bridge::{ExternalDocBridgePort, LodyExternalDocBridge};
use crate::e2ee::{ClientE2eeEngine, PlaintextStubE2eeEngine};
use crate::e2ee_runtime::LoroE2eeRuntimeEngine;
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::host_bridge::ClientHostBridge;
use crate::port::{
    CatalogEvent, ClientCommand, ClientEvent, ClientEventKind, ClientReply, ClientStartConfig,
    ClientStatus, E2eeState, LodyClientPort,
};
use crate::projection::{
    WorkspaceObserverHandles, WorkspaceProjection, spawn_session_observers,
    spawn_workspace_observers,
};
use crate::rooms::{
    LODY_E2EE_STREAMS_BUCKET_ID, LODY_STREAMS_BUCKET_ID, lody_workspace_routes, workspace_flock_id,
};
use crate::session_sync::{SessionSyncHub, WorkspaceSessionCoordinator};
use async_trait::async_trait;
use lody_core::{LodyControlBackend, ServerProfile};
use lody_mobile_projection::{
    RUNTIME_ENGINE_NAME, RUNTIME_PROTOCOL_VERSION, RuntimeCapabilitiesResult, RuntimeEventEnvelope,
    RuntimeHelloParams, RuntimeHelloResult, RuntimePingResult, supported_methods,
};
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{EncryptionPolicy, FlockScanQuery, RemoteConfig};
use loro_repo_client::{Namespace, NamespaceConfig, ReadMode, RepoClient};
use parking_lot::{Mutex, RwLock};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::sync::broadcast;

/// Canonical remote ID used by `loro-repo-engine` and `lody-client`.
pub const DEFAULT_REMOTE_ID: &str = crate::rooms::DEFAULT_REMOTE_ID;

const CLIENT_EVENT_CHANNEL_CAPACITY: usize = 256;

#[derive(Default)]
struct RuntimeState {
    started: bool,
    foreground_active: bool,
    start_config: Option<ClientStartConfig>,
    active_workspace: Option<WorkspaceId>,
    auth_registered_namespaces: BTreeSet<WorkspaceId>,
    attached_remotes: BTreeSet<WorkspaceId>,
    degraded_remote_workspaces: BTreeSet<WorkspaceId>,
    observers: BTreeMap<WorkspaceId, WorkspaceObserverHandles>,
    title_gen_cancels: BTreeMap<String, tokio::sync::watch::Sender<bool>>,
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
    auth_provider: Arc<LodyAuthTokenProvider>,
    event_bus: Arc<ClientEventBus>,
    doc_bridge: LodyExternalDocBridge,
    projections: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceProjection>>>,
    catalog_sync: Arc<CatalogSyncHub>,
    session_sync: Arc<SessionSyncHub>,
    workspace_read_only: AtomicBool,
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
        let auth_provider = Arc::new(
            LodyAuthTokenProvider::new(
                Arc::clone(&control_backend),
                Arc::clone(&host_bridge),
                Arc::clone(&clock),
            )
            .with_security(&e2ee_engine),
        );
        let event_bus = Arc::new(ClientEventBus::new(
            Arc::clone(&clock),
            CLIENT_EVENT_CHANNEL_CAPACITY,
        ));
        let bus_for_e2ee = Arc::clone(&event_bus);
        e2ee_engine.attach_event_sink(Arc::new(move |state| {
            drop(bus_for_e2ee.emit(ClientEventKind::E2ee(state)));
        }));
        let doc_bridge = LodyExternalDocBridge::new(
            Arc::clone(&repo_client),
            Arc::clone(&e2ee_engine),
            Arc::clone(&event_bus),
        );
        let catalog_sync = Arc::new(CatalogSyncHub::new(
            Arc::clone(&repo_client),
            Arc::clone(&clock),
            Arc::clone(&event_bus),
        ));
        let session_sync = Arc::new(SessionSyncHub::new(
            Arc::clone(&clock),
            Arc::clone(&event_bus),
        ));
        let runtime = Self {
            repo_client,
            control_backend,
            host_bridge,
            e2ee_engine,
            clock,
            auth_provider,
            event_bus,
            doc_bridge,
            projections: Arc::new(RwLock::new(BTreeMap::new())),
            catalog_sync,
            session_sync,
            workspace_read_only: AtomicBool::new(false),
            state: Mutex::new(RuntimeState::default()),
        };
        let bus_for_e2ee = Arc::clone(&runtime.event_bus);
        let clock_for_e2ee = Arc::clone(&runtime.clock);
        let e2ee_event_gen = Arc::new(std::sync::atomic::AtomicU64::new(1));
        runtime
            .e2ee_engine
            .attach_runtime_event_sink(Arc::new(move |ev| {
                let seq = e2ee_event_gen.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                let ts = Some(clock_for_e2ee.now_epoch_ms().as_u64());
                if let Ok(env) = lody_mobile_projection::e2ee_state_changed_envelope(seq, ts, &ev)
                    && let Ok(event_json) = env.to_json_string()
                {
                    drop(bus_for_e2ee.emit(ClientEventKind::Runtime { event_json }));
                }
            }));
        runtime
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

    pub(crate) fn host_bridge_ref(&self) -> &Arc<dyn ClientHostBridge> {
        &self.host_bridge
    }

    pub(crate) fn clock_ref(&self) -> &Arc<dyn ClockPort> {
        &self.clock
    }

    pub(crate) fn remote_streams_configured(&self) -> bool {
        let guard = self.state.lock();
        guard.start_config.as_ref().is_some_and(|cfg| {
            !cfg.read_only_offline && cfg.server_profile.streams_sync_url().is_some()
        })
    }

    pub(crate) fn begin_title_gen(&self, key: &str) -> tokio::sync::watch::Receiver<bool> {
        let (tx, rx) = tokio::sync::watch::channel(false);
        let prev = self
            .state
            .lock()
            .title_gen_cancels
            .insert(key.to_string(), tx);
        if let Some(old_tx) = prev
            && old_tx.send(true).is_err()
        {}
        rx
    }

    pub(crate) fn cancel_title_gen(&self, key: &str) {
        if let Some(tx) = self.state.lock().title_gen_cancels.remove(key)
            && tx.send(true).is_err()
        {}
    }

    pub(crate) fn finish_title_gen(&self, key: &str) {
        self.state.lock().title_gen_cancels.remove(key);
    }

    /// Executes a unified `runtime` JSON-RPC method (`hello`, `ping`, `capabilities`, etc.).
    ///
    /// Both direct callers and `ClientCommand::Extended { namespace: "runtime", .. }`
    /// converge onto this single handler. Unimplemented methods fail closed with
    /// [`PortErrorKind::CapabilityUnavailable`] (`unsupported_method: <method>`).
    pub async fn runtime_call(
        &self,
        workspace_id: Option<&WorkspaceId>,
        method: &str,
        params: serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        self.ensure_started()?;
        let method = method.trim();
        if method.is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "runtime_call method must not be empty",
            ));
        }

        let normalized_params = match params {
            serde_json::Value::Null => serde_json::Value::Object(serde_json::Map::new()),
            obj @ serde_json::Value::Object(_) => obj,
            other => {
                return Err(PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("runtime_call '{method}' params must be a JSON object, got {other}"),
                ));
            }
        };

        let param_workspace_id = normalized_params
            .get("workspaceId")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| WorkspaceId(s.to_string()));
        let effective_workspace = workspace_id
            .cloned()
            .or(param_workspace_id)
            .or_else(|| self.active_workspace());

        match method {
            "hello" => {
                let hello_params: RuntimeHelloParams = serde_json::from_value(normalized_params)
                    .map_err(|err| {
                        PortError::new(
                            PortErrorKind::InvalidInput,
                            format!("invalid_params: hello: {err}"),
                        )
                    })?;
                if let Err(err_payload) = hello_params.validate() {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        err_payload
                            .detail
                            .unwrap_or_else(|| "invalid_params: hello".to_string()),
                    ));
                }
                if let Some(generation) = hello_params.generation {
                    self.catalog_sync.set_generation(generation);
                    self.session_sync.set_generation(generation);
                }
                if let Some(ref ws) = hello_params
                    .workspace_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| WorkspaceId(s.to_string()))
                {
                    let mut guard = self.state.lock();
                    if guard.active_workspace.is_none() {
                        guard.active_workspace = Some(ws.clone());
                        drop(guard);
                        self.doc_bridge.set_active_workspace(Some(ws.clone()));
                    }
                }
                let methods = supported_methods();
                let result = RuntimeHelloResult {
                    engine: RUNTIME_ENGINE_NAME.to_string(),
                    protocol_version: RUNTIME_PROTOCOL_VERSION,
                    protocol: RUNTIME_PROTOCOL_VERSION,
                    workspace_id: effective_workspace.map(|w| w.0),
                    supported_methods: methods.clone(),
                    methods,
                    read_only_offline: self.read_only_offline(),
                };
                serde_json::to_value(result).map_err(|err| {
                    PortError::from_source(
                        PortErrorKind::Internal,
                        format!("serialize runtime hello result: {err}"),
                        err,
                    )
                })
            }
            "ping" => {
                let result = RuntimePingResult {
                    ok: true,
                    engine: RUNTIME_ENGINE_NAME.to_string(),
                    timestamp_ms: self.clock.now_epoch_ms().as_u64(),
                };
                serde_json::to_value(result).map_err(|err| {
                    PortError::from_source(
                        PortErrorKind::Internal,
                        format!("serialize runtime ping result: {err}"),
                        err,
                    )
                })
            }
            "capabilities" => {
                let result = RuntimeCapabilitiesResult {
                    engine: RUNTIME_ENGINE_NAME.to_string(),
                    protocol_version: RUNTIME_PROTOCOL_VERSION,
                    methods: supported_methods(),
                    e2ee: self.e2ee_engine.engine_mode_name() == "loro_e2ee",
                    today_native: true,
                    read_only_offline: self.read_only_offline(),
                    workspace_id: effective_workspace.map(|w| w.0),
                };
                serde_json::to_value(result).map_err(|err| {
                    PortError::from_source(
                        PortErrorKind::Internal,
                        format!("serialize runtime capabilities result: {err}"),
                        err,
                    )
                })
            }
            other => {
                if self.workspace_read_only()
                    && is_read_only_blocked_runtime_call(other, &normalized_params)
                {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "workspace_read_only",
                    ));
                }
                crate::runtime_s1::handle_runtime_call(
                    self,
                    effective_workspace,
                    other,
                    normalized_params,
                )
                .await
            }
        }
    }

    /// Emits a unified [`RuntimeEventEnvelope`] on the client event bus as
    /// [`ClientEventKind::Runtime`].
    pub fn emit_runtime_event(&self, envelope: &RuntimeEventEnvelope) -> PortResult<ClientEvent> {
        let event_json = envelope.to_json_string().map_err(|err| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("serialize runtime event envelope: {err}"),
                err,
            )
        })?;
        Ok(self.event_bus.emit(ClientEventKind::Runtime { event_json }))
    }

    pub(crate) fn repo_client(&self) -> &Arc<RepoClient> {
        &self.repo_client
    }

    pub(crate) fn workspace_encryption_policy(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<EncryptionPolicy> {
        match self.e2ee_engine.workspace_security_mode(workspace_id) {
            WorkspaceSecurityMode::Encrypted { .. } => Ok(EncryptionPolicy::Encrypted),
            WorkspaceSecurityMode::Plaintext => Ok(EncryptionPolicy::Plaintext),
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                "workspace security mode is unresolved; verify and pin workspace mode first",
            )),
        }
    }

    pub(crate) fn control_backend(&self) -> &Arc<dyn LodyControlBackend> {
        &self.control_backend
    }

    pub(crate) fn host_bridge(&self) -> &Arc<dyn ClientHostBridge> {
        &self.host_bridge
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

    /// Updates whether the current workspace role is read-only (`viewer`/`guest`)
    /// without disabling cloud Streams sync or E2EE unlock.
    pub fn set_workspace_read_only(&self, read_only: bool) {
        self.workspace_read_only.store(read_only, Ordering::Release);
    }

    /// Returns whether write operations are blocked by a read-only workspace role.
    pub fn workspace_read_only(&self) -> bool {
        self.workspace_read_only.load(Ordering::Acquire)
    }

    pub(crate) fn is_workspace_e2ee(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            self.e2ee_engine.workspace_security_mode(workspace_id),
            WorkspaceSecurityMode::Encrypted { .. }
        )
    }

    pub(crate) async fn resolved_user_id(&self) -> Option<String> {
        match self
            .control_backend
            .auth_and_access()
            .current_user_id()
            .await
        {
            Ok(opt) => opt.map(|u| u.0),
            Err(err) => {
                drop(err);
                None
            }
        }
    }

    pub(crate) async fn ensure_s1_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(WorkspaceId, Namespace, Arc<WorkspaceCatalogCoordinator>)> {
        if let Some(coord) = self.catalog_sync.get_workspace(workspace_id) {
            let ns = self.open_namespace(workspace_id).await?;
            let ns = self.try_promote_degraded_remote(workspace_id, ns).await?;
            return Ok((workspace_id.clone(), ns, coord));
        }
        drop(self.attach_workspace(workspace_id, None).await?);
        let ns = self.open_namespace(workspace_id).await?;
        let remote_configured = {
            let guard = self.state.lock();
            let configured = guard.start_config.as_ref().is_some_and(|cfg| {
                !cfg.read_only_offline && cfg.server_profile.streams_sync_url().is_some()
            });
            configured && !guard.degraded_remote_workspaces.contains(workspace_id)
        };
        let coord = self
            .catalog_sync
            .attach_workspace(workspace_id, ns.clone(), remote_configured);
        Ok((workspace_id.clone(), ns, coord))
    }

    pub(crate) async fn ensure_s2_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(WorkspaceId, Namespace, Arc<WorkspaceSessionCoordinator>)> {
        let (ws, ns, cat_coord) = self.ensure_s1_workspace(workspace_id).await?;
        let remote_configured = {
            let guard = self.state.lock();
            let configured = guard.start_config.as_ref().is_some_and(|cfg| {
                !cfg.read_only_offline && cfg.server_profile.streams_sync_url().is_some()
            });
            configured && !guard.degraded_remote_workspaces.contains(&ws)
        };
        let sess_coord =
            self.session_sync
                .ensure_workspace(&ws, ns.clone(), Some(cat_coord), remote_configured);
        Ok((ws, ns, sess_coord))
    }

    pub(crate) fn get_s2_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<Arc<WorkspaceSessionCoordinator>> {
        self.session_sync.get_workspace(workspace_id)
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
        let kind = if err.kind == PortErrorKind::Forbidden {
            lody_mobile_projection::E2eeWorkspaceStateKind::Error
        } else {
            lody_mobile_projection::E2eeWorkspaceStateKind::Locked
        };
        let ev = lody_mobile_projection::E2eeStateEvent {
            workspace_id: workspace_id.0.clone(),
            state: kind,
            genesis_hash: None,
            epoch: None,
            device_id: None,
            safety_number: None,
            reason: Some(err.message.clone()),
            requires_recovery: None,
        };
        let ts = Some(self.clock.now_epoch_ms().as_u64());
        if let Ok(env) = lody_mobile_projection::e2ee_state_changed_envelope(1, ts, &ev)
            && let Ok(event_json) = env.to_json_string()
        {
            drop(self.event_bus.emit(ClientEventKind::Runtime { event_json }));
        }
    }

    /// Returns the effective `NamespaceConfig.remote` ID for `workspace_id`,
    /// omitting the remote until attached cleanly (or while degraded offline).
    pub fn effective_remote_id_for(&self, workspace_id: &WorkspaceId) -> Option<String> {
        let guard = self.state.lock();
        let ro = guard
            .start_config
            .as_ref()
            .is_some_and(|c| c.read_only_offline);
        if ro
            || !guard.attached_remotes.contains(workspace_id)
            || guard.degraded_remote_workspaces.contains(workspace_id)
        {
            return None;
        }
        guard
            .start_config
            .as_ref()
            .and_then(|c| c.server_profile.streams_sync_url())
            .map(|_| DEFAULT_REMOTE_ID.to_string())
    }

    fn namespace_config_for(
        &self,
        workspace_id: &WorkspaceId,
        mode: &WorkspaceSecurityMode,
    ) -> PortResult<NamespaceConfig> {
        let (read_only_offline, degraded, remote_id) = {
            let guard = self.state.lock();
            let ro = guard
                .start_config
                .as_ref()
                .is_some_and(|c| c.read_only_offline);
            let degraded = guard.degraded_remote_workspaces.contains(workspace_id);
            let rid = guard
                .start_config
                .as_ref()
                .and_then(|c| c.server_profile.streams_sync_url())
                .map(|_| DEFAULT_REMOTE_ID.to_string());
            (ro, degraded, rid)
        };
        namespace_config_for_mode(
            workspace_id,
            mode,
            if read_only_offline || degraded {
                None
            } else {
                remote_id
            },
        )
    }

    /// Opens a [`Namespace`] after passing the mandatory E2EE anti-downgrade gate,
    /// lazily registering the [`LodyAuthTokenProvider`] when online.
    pub(crate) async fn open_namespace(&self, workspace_id: &WorkspaceId) -> PortResult<Namespace> {
        let mode = self.enforce_workspace_gate(workspace_id).await?;
        let ns = self.repo_client.namespace(
            &workspace_id.0,
            self.namespace_config_for(workspace_id, &mode)?,
        );

        let should_register_auth = {
            let guard = self.state.lock();
            let offline = guard
                .start_config
                .as_ref()
                .is_some_and(|c| c.read_only_offline);
            !offline && !guard.auth_registered_namespaces.contains(workspace_id)
        };
        if should_register_auth {
            let provider: Arc<dyn loro_repo_client::AuthTokenProvider> =
                Arc::clone(&self.auth_provider) as Arc<dyn loro_repo_client::AuthTokenProvider>;
            ns.register_auth_provider(vec!["*".to_string()], 10, provider)
                .await
                .map_err(map_client_err)?;
            self.state
                .lock()
                .auth_registered_namespaces
                .insert(workspace_id.clone());
        }
        Ok(ns)
    }

    fn remote_security_config(
        workspace_id: &WorkspaceId,
        security_mode: &WorkspaceSecurityMode,
    ) -> PortResult<(bool, String, Option<String>)> {
        match security_mode {
            WorkspaceSecurityMode::Encrypted { genesis_hash } => Ok((
                true,
                LODY_E2EE_STREAMS_BUCKET_ID.to_string(),
                Some(format!("lody-e2ee:{genesis_hash}")),
            )),
            WorkspaceSecurityMode::Plaintext => {
                Ok((false, LODY_STREAMS_BUCKET_ID.to_string(), None))
            }
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; refusing remote sync configuration",
                    workspace_id.0
                ),
            )),
        }
    }

    async fn configure_workspace_remote(
        &self,
        workspace_id: &WorkspaceId,
        ns: &Namespace,
        security_mode: &WorkspaceSecurityMode,
        profile: &ServerProfile,
        configured_sync_url: &str,
    ) -> PortResult<bool> {
        let (encrypted, bucket, aad_domain) =
            Self::remote_security_config(workspace_id, security_mode)?;
        let host_token = match self
            .host_bridge
            .current_auth_token(&profile.server_id)
            .await
        {
            Ok(tok) => tok.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    error = %err,
                    "failed to read host auth token during attach_workspace"
                );
                None
            }
        };
        let minted = if let WorkspaceSecurityMode::Encrypted { genesis_hash } = security_mode {
            match self
                .e2ee_engine
                .content_grant(workspace_id, genesis_hash)
                .await
            {
                Ok(grant) => Ok((grant, host_token.as_deref())),
                Err(err) if err.kind == PortErrorKind::CapabilityUnavailable => Err(err),
                Err(err) if is_transient_network_error(&err) => {
                    lody_telemetry::tracing::warn!(
                        workspace_id = %workspace_id.0,
                        error = %err,
                        "encrypted content_grant failed due to network unavailability; keeping local workspace unlocked with remote_ready=false"
                    );
                    return Ok(false);
                }
                Err(err) => return Err(err),
            }
        } else {
            match host_token {
                Some(ref host_tok) => self
                    .control_backend
                    .streams_tokens()
                    .mint_streams_sync_token_with_host_auth(workspace_id, host_tok)
                    .await
                    .map(|tok| (tok, Some(host_tok.as_str()))),
                None => self
                    .control_backend
                    .streams_tokens()
                    .mint_streams_sync_token(workspace_id)
                    .await
                    .map(|tok| (tok, None)),
            }
        };
        let (sync_url, auth_token) = match minted {
            Ok((tok, host_tok_opt)) => {
                let url = if tok.sync_url.trim().is_empty() {
                    configured_sync_url.to_string()
                } else {
                    tok.sync_url
                };
                let token = tok.token.trim().to_string();
                let valid = !token.is_empty() && host_tok_opt.is_none_or(|ht| ht != token);
                (url, valid.then_some(token))
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    error = %err,
                    "failed to mint streams sync token during attach_workspace; deferring to AuthTokenProvider"
                );
                (configured_sync_url.to_string(), None)
            }
        };
        ns.configure_remote(RemoteConfig {
            remote_id: DEFAULT_REMOTE_ID.to_string(),
            base_url: sync_url,
            encrypted,
            bucket: Some(bucket),
            space: None,
            snapshot_zstd: true,
            paused: false,
            auth_token,
            routes: lody_workspace_routes(&workspace_id.0),
            shard_urls: None,
            aad_domain,
        })
        .await
        .map_err(map_client_err)?;
        Ok(true)
    }

    async fn try_promote_degraded_remote(
        &self,
        workspace_id: &WorkspaceId,
        ns: Namespace,
    ) -> PortResult<Namespace> {
        let should_retry = self
            .state
            .lock()
            .degraded_remote_workspaces
            .contains(workspace_id);
        if !should_retry {
            return Ok(ns);
        }
        let remote_profile = {
            let guard = self.state.lock();
            guard.start_config.as_ref().and_then(|cfg| {
                (!cfg.read_only_offline && cfg.server_profile.streams_sync_url().is_some())
                    .then(|| cfg.server_profile.clone())
            })
        };
        let Some(ref profile) = remote_profile else {
            self.state
                .lock()
                .degraded_remote_workspaces
                .remove(workspace_id);
            return Ok(ns);
        };
        let Some(sync_url) = profile.streams_sync_url() else {
            self.state
                .lock()
                .degraded_remote_workspaces
                .remove(workspace_id);
            return Ok(ns);
        };
        let security_mode = self.enforce_workspace_gate(workspace_id).await?;
        let ready = self
            .configure_workspace_remote(workspace_id, &ns, &security_mode, profile, sync_url)
            .await?;
        if ready {
            {
                let mut state = self.state.lock();
                state.degraded_remote_workspaces.remove(workspace_id);
                state.attached_remotes.insert(workspace_id.clone());
            }
            self.doc_bridge
                .set_workspace_remote_degraded(workspace_id, false);
            self.e2ee_engine.set_content_remote_ready(
                workspace_id,
                matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. }),
            );
            let promoted_ns = self.open_namespace(workspace_id).await?;
            let cat_coord =
                self.catalog_sync
                    .attach_workspace(workspace_id, promoted_ns.clone(), true);
            drop(self.session_sync.ensure_workspace(
                workspace_id,
                promoted_ns.clone(),
                Some(cat_coord),
                true,
            ));
            return Ok(promoted_ns);
        }
        Ok(ns)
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
        let remote_profile = {
            let guard = self.state.lock();
            guard.start_config.as_ref().and_then(|cfg| {
                (!cfg.read_only_offline && cfg.server_profile.streams_sync_url().is_some())
                    .then(|| cfg.server_profile.clone())
            })
        };
        let mut remote_ready = false;
        if let Some(ref profile) = remote_profile
            && let Some(sync_url) = profile.streams_sync_url()
        {
            remote_ready = self
                .configure_workspace_remote(workspace_id, &ns, &security_mode, profile, sync_url)
                .await?;
        }

        {
            let mut state = self.state.lock();
            if remote_profile.is_some() && !remote_ready {
                state.attached_remotes.remove(workspace_id);
                state
                    .degraded_remote_workspaces
                    .insert(workspace_id.clone());
            } else {
                state.degraded_remote_workspaces.remove(workspace_id);
                if remote_profile.is_some() {
                    state.attached_remotes.insert(workspace_id.clone());
                } else {
                    state.attached_remotes.remove(workspace_id);
                }
            }
        }
        let remote_configured = remote_profile.is_some() && remote_ready;
        self.doc_bridge
            .set_workspace_remote_degraded(workspace_id, remote_profile.is_some() && !remote_ready);
        let ns = if remote_profile.is_some() && !remote_ready {
            self.open_namespace(workspace_id).await?
        } else {
            ns
        };
        self.e2ee_engine.set_content_remote_ready(
            workspace_id,
            remote_configured && matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. }),
        );
        let cat_coord =
            self.catalog_sync
                .attach_workspace(workspace_id, ns.clone(), remote_configured);
        drop(self.session_sync.ensure_workspace(
            workspace_id,
            ns.clone(),
            Some(cat_coord),
            remote_configured,
        ));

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
        let mut state = self.state.lock();
        if let Some(mut handles) = state.observers.remove(workspace_id) {
            handles.abort_all();
        }
        state.auth_registered_namespaces.remove(workspace_id);
        state.attached_remotes.remove(workspace_id);
        state.degraded_remote_workspaces.remove(workspace_id);
        if state.active_workspace.as_ref() == Some(workspace_id) {
            state.active_workspace = None;
            self.doc_bridge.set_active_workspace(None);
        }
        drop(state);
        self.doc_bridge
            .set_workspace_remote_degraded(workspace_id, false);
        self.e2ee_engine
            .set_content_remote_ready(workspace_id, false);
        self.session_sync.detach_workspace(workspace_id);
        self.catalog_sync.detach_workspace(workspace_id);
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
        let scoped_dir = config.server_profile.scoped_data_dir(&config.base_data_dir);
        self.e2ee_engine.set_legacy_ts_data_dir(&scoped_dir);
        self.e2ee_engine.set_pin_store_dir(&scoped_dir)?;
        self.auth_provider
            .set_server_id(config.server_profile.server_id.clone());

        {
            let mut state = self.state.lock();
            for (_ws, mut handles) in std::mem::take(&mut state.observers) {
                handles.abort_all();
            }
            state.auth_registered_namespaces.clear();
            state.attached_remotes.clear();
            state.degraded_remote_workspaces.clear();
            state.started = true;
            state.foreground_active = true;
            state.active_workspace = config.initial_workspace_id.clone();
            state.start_config = Some(config.clone());
        }
        self.e2ee_engine.clear_content_remotes();
        self.session_sync.stop_all();
        self.catalog_sync.stop_all();
        self.doc_bridge.close_all();
        self.projections.write().clear();

        let remote_id = if config.read_only_offline {
            None
        } else {
            config
                .server_profile
                .streams_sync_url()
                .map(|_| DEFAULT_REMOTE_ID.to_string())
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
                        self.doc_bridge.set_active_workspace(None);
                        return Err(err);
                    }
                }
                WorkspaceSecurityMode::Plaintext => {
                    if let Err(err) = self.attach_workspace(ws, None).await {
                        let mut state = self.state.lock();
                        state.started = false;
                        state.foreground_active = false;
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
        let was_started = {
            let mut state = self.state.lock();
            let prev = state.started;
            state.started = false;
            state.foreground_active = false;
            state.active_workspace = None;
            state.auth_registered_namespaces.clear();
            state.attached_remotes.clear();
            state.degraded_remote_workspaces.clear();
            for (_ws, mut handles) in std::mem::take(&mut state.observers) {
                handles.abort_all();
            }
            prev
        };
        self.e2ee_engine.clear_content_remotes();
        self.session_sync.stop_all();
        self.catalog_sync.stop_all();
        self.doc_bridge.close_all();
        self.doc_bridge.set_active_workspace(None);
        self.projections.write().clear();
        if was_started {
            drop(
                self.event_bus
                    .emit(ClientEventKind::Status(ClientStatus::Stopped)),
            );
        }
        Ok(())
    }

    async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply> {
        if self.workspace_read_only() && is_read_only_blocked_command(&command) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "workspace_read_only",
            ));
        }
        commands::execute_command(self, command).await
    }

    async fn runtime_call(
        &self,
        workspace_id: Option<&WorkspaceId>,
        method: &str,
        params: serde_json::Value,
    ) -> PortResult<serde_json::Value> {
        self.runtime_call(workspace_id, method, params).await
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

pub(crate) fn namespace_config_for_mode(
    workspace_id: &WorkspaceId,
    mode: &WorkspaceSecurityMode,
    remote_id: Option<String>,
) -> PortResult<NamespaceConfig> {
    let (encryption, writer) = match mode {
        WorkspaceSecurityMode::Encrypted { .. } => (
            EncryptionPolicy::Encrypted,
            Some(crate::e2ee_runtime::DEFAULT_WRITER_ID.to_owned()),
        ),
        WorkspaceSecurityMode::Plaintext => (EncryptionPolicy::Plaintext, None),
        WorkspaceSecurityMode::Unknown => {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "workspace '{}' security mode is unverified; access blocked",
                    workspace_id.0
                ),
            ));
        }
    };
    Ok(NamespaceConfig {
        encryption,
        writer,
        remote_id,
        ..NamespaceConfig::default()
    })
}

pub(crate) fn namespace_config_for_engine(
    e2ee_engine: Option<&Arc<dyn ClientE2eeEngine>>,
    workspace_id: &WorkspaceId,
    remote_id: Option<String>,
    allow_unattached_plaintext: bool,
) -> PortResult<NamespaceConfig> {
    match e2ee_engine {
        Some(engine) => {
            let mode = engine.workspace_security_mode(workspace_id);
            namespace_config_for_mode(workspace_id, &mode, remote_id)
        }
        None if allow_unattached_plaintext => Ok(NamespaceConfig {
            encryption: EncryptionPolicy::Plaintext,
            writer: None,
            remote_id,
            ..NamespaceConfig::default()
        }),
        None => Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "workspace '{}' security mode is unverified (no E2EE engine); access blocked",
                workspace_id.0
            ),
        )),
    }
}

fn is_transient_network_error(err: &PortError) -> bool {
    matches!(
        err.kind,
        PortErrorKind::Unavailable | PortErrorKind::Timeout
    ) || err.disposition.is_retryable()
}

fn is_read_only_blocked_runtime_call(method: &str, params: &serde_json::Value) -> bool {
    match method {
        "renameSession"
        | "archiveSession"
        | "deleteSession"
        | "pinSession"
        | "markSessionRead"
        | "markSessionUnread"
        | "sendTurn"
        | "manageMessageQueue"
        | "retryPendingInput"
        | "forgetPendingInput"
        | "createSession"
        | "createTab"
        | "controlTurn"
        | "respondPermission"
        | "setCollaborationStopped"
        | "forkSession"
        | "editSession"
        | "generateSessionTitle"
        | "setParentConversation"
        | "setSessionOwner"
        | "setTabClosed"
        | "scheduleCommand"
        | "statusViewCommand"
        | "unlinkPullRequest" => true,
        "machineSettings" => {
            params.get("action").and_then(serde_json::Value::as_str) != Some("list")
        }
        "projectSettings" => {
            params.get("action").and_then(serde_json::Value::as_str) != Some("getWorktree")
        }
        "remoteSettings" => params.get("edit").is_some_and(|v| !v.is_null()),
        "sessionSharing" => matches!(
            params.get("action").and_then(serde_json::Value::as_str),
            Some("publish" | "revoke")
        ),
        "sessionAutomation" => matches!(
            params
                .pointer("/command/action")
                .or_else(|| params.get("action"))
                .and_then(serde_json::Value::as_str),
            Some("configure" | "cancel")
        ),
        _ => false,
    }
}

fn is_read_only_blocked_command(command: &ClientCommand) -> bool {
    match command {
        ClientCommand::Session { action, .. } => {
            !matches!(action.as_str(), "get" | "list" | "status" | "summary")
        }
        ClientCommand::History { action, .. } => {
            !matches!(action.as_str(), "read" | "list" | "page" | "search")
        }
        ClientCommand::Schedule { action, .. } | ClientCommand::Automation { action, .. } => {
            !matches!(action.as_str(), "list" | "get" | "status")
        }
        ClientCommand::Project { action, .. } | ClientCommand::Machine { action, .. } => {
            !matches!(action.as_str(), "list" | "get" | "status")
        }
        ClientCommand::Extended {
            namespace, action, ..
        } => namespace == "message" && action != "list",
        ClientCommand::Auth { .. }
        | ClientCommand::Workspace { .. }
        | ClientCommand::E2ee { .. } => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_security_config_selects_e2ee_bucket_and_fails_closed_on_unknown() {
        let ws = WorkspaceId("ws-bucket-check".to_string());

        let (plain_enc, plain_bucket, plain_aad) =
            LodyClientRuntime::remote_security_config(&ws, &WorkspaceSecurityMode::Plaintext)
                .expect("plaintext config");
        assert!(!plain_enc);
        assert_eq!(plain_bucket, "lody");
        assert_eq!(plain_aad, None);

        let (e2ee_enc, e2ee_bucket, e2ee_aad) = LodyClientRuntime::remote_security_config(
            &ws,
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: "deadbeef".to_string(),
            },
        )
        .expect("encrypted config");
        assert!(e2ee_enc);
        assert_eq!(e2ee_bucket, "lody-ec");
        assert_eq!(e2ee_aad.as_deref(), Some("lody-e2ee:deadbeef"));

        let err = LodyClientRuntime::remote_security_config(&ws, &WorkspaceSecurityMode::Unknown)
            .expect_err("unknown security mode must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
    }
}
