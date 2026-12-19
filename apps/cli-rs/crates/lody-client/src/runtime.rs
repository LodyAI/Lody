//! Client runtime orchestrating workspace lifecycle, catalog/session sync, and RPC dispatch.
//!
//! Hard invariants (`apps/cli-rs/AGENTS.md`):
//! - Startup opens local storage without remote Streams until pin verification, E2EE unlock, and grants finish.
//! - Re-check generation and active-workspace fencing across every `await` before writing state/caches.
//! - Enforce orthogonal [`ConnectivityMode`] and [`WorkspaceRolePolicy`] uniformly across RPCs.

use crate::auth::LodyAuthTokenProvider;
use crate::catalog_sync::{CatalogSyncHub, WorkspaceCatalogCoordinator};
use crate::commands;
use crate::doc_bridge::{ExternalDocBridgePort, LodyExternalDocBridge};
use crate::e2ee::{ClientE2eeEngine, PlaintextStubE2eeEngine, VerifiedNamespaceEncryption};
use crate::e2ee_runtime::LoroE2eeRuntimeEngine;
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::host_bridge::ClientHostBridge;
use crate::namespace_registry::WorkspaceNamespaceRegistry;
use crate::port::{
    CatalogEvent, ClientCommand, ClientEvent, ClientEventKind, ClientReply, ClientStartConfig,
    ClientStatus, ConnectivityMode, E2eeState, LodyClientPort, WorkspaceRolePolicy,
};
use crate::rooms::lody_workspace_routes;
use crate::session_sync::{SessionSyncHub, WorkspaceSessionCoordinator};
use crate::session_sync_recovery::NamespaceOpenMeta;
use async_trait::async_trait;
use lody_core::{LodyControlBackend, ServerProfile, StreamsSyncUrl};
use lody_mobile_projection::{
    RUNTIME_ENGINE_NAME, RUNTIME_PROTOCOL_VERSION, RuntimeCapabilitiesResult, RuntimeEventEnvelope,
    RuntimeHelloParams, RuntimeHelloResult, RuntimePingResult, supported_methods,
};
use lody_ports::{
    ClockPort, PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{EncryptionPolicy, RemoteConfig};
use loro_repo_client::{Namespace, RepoClient};
use parking_lot::{Mutex, RwLock};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio::sync::broadcast;

/// Canonical remote ID used by `loro-repo-engine` and `lody-client`.
pub const DEFAULT_REMOTE_ID: &str = crate::rooms::DEFAULT_REMOTE_ID;

const CLIENT_EVENT_CHANNEL_CAPACITY: usize = 256;

pub use crate::runtime_rpc_method::{RuntimeRpcAccessClass, RuntimeRpcMethod};

/// Per-workspace remote transport lifecycle state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WorkspaceRemoteState {
    OfflineLocalOnly,
    Degraded,
    Attached,
}

/// Per-workspace attachment state tracked while the runtime is [`RuntimePhase::Running`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AttachedWorkspace {
    pub(crate) auth_registered: bool,
    pub(crate) remote: WorkspaceRemoteState,
}

/// Explicit lifecycle state machine for [`LodyClientRuntime`].
#[derive(Default)]
enum RuntimePhase {
    #[default]
    Stopped,
    Running {
        foreground_active: bool,
        connectivity: ConnectivityMode,
        start_config: Box<ClientStartConfig>,
        active_workspace: Option<WorkspaceId>,
        workspaces: BTreeMap<WorkspaceId, AttachedWorkspace>,
        title_gen_cancels: BTreeMap<String, tokio::sync::watch::Sender<bool>>,
    },
}

impl RuntimePhase {
    fn is_running(&self) -> bool {
        matches!(self, Self::Running { .. })
    }

    fn active_workspace(&self) -> Option<WorkspaceId> {
        match self {
            Self::Stopped => None,
            Self::Running {
                active_workspace, ..
            } => active_workspace.clone(),
        }
    }

    fn connectivity(&self) -> ConnectivityMode {
        match self {
            Self::Stopped => ConnectivityMode::OfflineLocalOnly,
            Self::Running { connectivity, .. } => connectivity.clone(),
        }
    }

    fn remote_target(&self) -> Option<(ServerProfile, StreamsSyncUrl)> {
        match self {
            Self::Running {
                connectivity:
                    ConnectivityMode::Online {
                        streams_sync_url: Some(sync_url),
                    },
                start_config,
                ..
            } => Some((start_config.server_profile.clone(), sync_url.clone())),
            _ => None,
        }
    }

    fn attached_remote_id(
        &self,
        ws: &WorkspaceId,
        requested: Option<String>,
    ) -> PortResult<Option<String>> {
        match self {
            Self::Stopped => Err(PortError::new(
                PortErrorKind::Unavailable,
                "runtime_stopped",
            )),
            Self::Running {
                connectivity,
                workspaces,
                ..
            } if !connectivity.is_offline()
                && matches!(
                    workspaces.get(ws).map(|w| w.remote),
                    Some(WorkspaceRemoteState::Attached)
                ) =>
            {
                Ok(requested.or_else(|| {
                    connectivity
                        .streams_sync_url()
                        .map(|_| DEFAULT_REMOTE_ID.to_string())
                }))
            }
            Self::Running { .. } => Ok(None),
        }
    }
}

const DROP_NAMESPACE_MAX_ATTEMPTS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WorkspaceEvictionReason {
    Detached,
    Revoked,
}

/// Shared handles for idempotent, reentrancy-safe workspace eviction (`REQ-SYNC-07`).
#[derive(Clone)]
struct WorkspaceEvictionHandles {
    lifecycle_commit_lock: Arc<Mutex<()>>,
    repo_client: Arc<RepoClient>,
    namespaces: Arc<WorkspaceNamespaceRegistry>,
    doc_bridge: Arc<LodyExternalDocBridge>,
    catalog_sync: Arc<CatalogSyncHub>,
    session_sync: Arc<SessionSyncHub>,
    state: Arc<Mutex<RuntimePhase>>,
    plain_reads: Arc<Mutex<Option<Arc<crate::streams_remote_rpc::plain_reads::PlainReads>>>>,
    role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
    billable_count_cache: Arc<crate::rpc::roost_access::RoostBillableCountCache>,
}

impl WorkspaceEvictionHandles {
    /// Executes the 7-step fail-closed eviction sequence without nested locks or reentering
    /// `e2ee_engine` from synchronous E2EE event sinks (`REQ-SYNC-07`).
    fn evict_workspace(
        &self,
        workspace_id: &WorkspaceId,
        reason: WorkspaceEvictionReason,
        e2ee_engine_for_detach: Option<&Arc<dyn ClientE2eeEngine>>,
    ) {
        {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            if reason == WorkspaceEvictionReason::Revoked {
                self.session_sync.halt_workspace_for_e2ee(
                    workspace_id,
                    "e2ee_device_revoked",
                    lody_mobile_projection::RoostHistorySyncState {
                        source: "streams".to_string(),
                        phase: "refused".to_string(),
                        http_status: Some(403),
                        write_blocked: Some(true),
                    },
                    true,
                );
            }
            self.session_sync.detach_workspace(workspace_id);
            self.catalog_sync.detach_workspace(workspace_id);
            self.doc_bridge.close_workspace(workspace_id);
            self.namespaces.evict(workspace_id);
            if let Some(engine) = e2ee_engine_for_detach {
                engine.set_content_remote_ready(workspace_id, false);
            }

            let mut invalidate_plain_reads = false;
            {
                let mut guard = self.state.lock();
                if let RuntimePhase::Running {
                    active_workspace,
                    workspaces,
                    ..
                } = &mut *guard
                {
                    let _removed = workspaces.remove(workspace_id);
                    if active_workspace.as_ref() == Some(workspace_id) {
                        *active_workspace = None;
                        invalidate_plain_reads = true;
                    }
                }
            }
            if invalidate_plain_reads {
                let reads = self.plain_reads.lock().clone();
                if let Some(reads) = reads {
                    reads.invalidate();
                }
            }
            let _removed_policy = self.role_policies.write().remove(workspace_id);
            self.billable_count_cache.evict_workspace(workspace_id);
        }

        if reason == WorkspaceEvictionReason::Revoked
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let repo_client = Arc::clone(&self.repo_client);
            let ws_name = workspace_id.0.clone();
            drop(handle.spawn(async move {
                let mut backoff_ms = 25u64;
                for attempt in 0..DROP_NAMESPACE_MAX_ATTEMPTS {
                    match repo_client.drop_namespace(&ws_name).await {
                        Ok(()) => return,
                        Err(loro_repo_client::ClientError::Rpc(
                            loro_repo_client::loro_repo_types::RepoError::RoomNotFound(_),
                        )) => return,
                        Err(loro_repo_client::ClientError::Rpc(
                            loro_repo_client::loro_repo_types::RepoError::Storage(ref msg),
                        )) if msg.contains("NAMESPACE_DROP_BUSY")
                            && attempt + 1 < DROP_NAMESPACE_MAX_ATTEMPTS =>
                        {
                            tokio::time::sleep(std::time::Duration::from_millis(backoff_ms)).await;
                            backoff_ms = (backoff_ms * 2).min(400);
                        }
                        Err(err) => {
                            lody_telemetry::tracing::warn!(
                                workspace_id = %ws_name,
                                attempt,
                                error = %err,
                                "evict_workspace drop_namespace stopped"
                            );
                            return;
                        }
                    }
                }
            }));
        }
    }
}

/// Shared L2 client runtime implementing [`LodyClientPort`] over [`loro_repo_client::RepoClient`].
///
/// Enforces fail-closed E2EE anti-downgrade pinning before opening or writing any
/// workspace room, projects `Observation<Observed<S, D>>` streams into strictly
/// monotonic [`ClientEvent`] notifications, and exposes a pure-bytes
/// [`LodyExternalDocBridge`].
pub struct LodyClientRuntime {
    pub(crate) plain_reads:
        Arc<Mutex<Option<Arc<crate::streams_remote_rpc::plain_reads::PlainReads>>>>,
    pub(crate) mobile_cursor_key: std::sync::OnceLock<zeroize::Zeroizing<[u8; 32]>>,
    repo_client: Arc<RepoClient>,
    control_backend: Arc<dyn LodyControlBackend>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    clock: Arc<dyn ClockPort>,
    auth_provider: Arc<LodyAuthTokenProvider>,
    event_bus: Arc<ClientEventBus>,
    namespaces: Arc<WorkspaceNamespaceRegistry>,
    doc_bridge: Arc<LodyExternalDocBridge>,
    catalog_sync: Arc<CatalogSyncHub>,
    session_sync: Arc<SessionSyncHub>,
    role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
    default_role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    billable_count_cache: Arc<crate::rpc::roost_access::RoostBillableCountCache>,
    lifecycle_commit_lock: Arc<Mutex<()>>,
    state: Arc<Mutex<RuntimePhase>>,
    last_start_scope: Mutex<Option<(String, std::path::PathBuf)>>,
    provider_auth_flows: ProviderAuthFlows,
}

/// Agent sign-in flows by `flowId`: the flow's scope key and its last state.
pub(crate) type ProviderAuthFlows = Arc<Mutex<BTreeMap<String, (String, serde_json::Value)>>>;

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
        let namespaces = Arc::new(WorkspaceNamespaceRegistry::new());
        let catalog_sync = Arc::new(CatalogSyncHub::new(
            Arc::clone(&repo_client),
            Arc::clone(&clock),
            Arc::clone(&event_bus),
        ));
        let role_policies = Arc::new(RwLock::new(BTreeMap::new()));
        let default_role_policy = Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite));
        let session_sync = Arc::new(SessionSyncHub::new(
            Arc::clone(&clock),
            Arc::clone(&event_bus),
            Arc::clone(&e2ee_engine),
            Arc::clone(&role_policies),
            Arc::clone(&default_role_policy),
        ));
        let lifecycle_commit_lock = Arc::new(Mutex::new(()));
        let state = Arc::new(Mutex::new(RuntimePhase::Stopped));
        let state_for_doc_bridge = Arc::clone(&state);
        let doc_bridge_remote_resolver: crate::doc_bridge::WorkspaceRemoteResolver =
            Arc::new(move |ws| state_for_doc_bridge.lock().attached_remote_id(ws, None));
        let doc_bridge = Arc::new(LodyExternalDocBridge::new(
            Arc::clone(&repo_client),
            Arc::clone(&e2ee_engine),
            Arc::clone(&event_bus),
            Arc::clone(&namespaces),
            Arc::clone(&session_sync),
            Arc::clone(&lifecycle_commit_lock),
            doc_bridge_remote_resolver,
        ));
        let plain_reads = Arc::new(Mutex::new(None));
        let billable_count_cache =
            Arc::new(crate::rpc::roost_access::RoostBillableCountCache::new());
        let eviction = WorkspaceEvictionHandles {
            lifecycle_commit_lock: Arc::clone(&lifecycle_commit_lock),
            repo_client: Arc::clone(&repo_client),
            namespaces: Arc::clone(&namespaces),
            doc_bridge: Arc::clone(&doc_bridge),
            catalog_sync: Arc::clone(&catalog_sync),
            session_sync: Arc::clone(&session_sync),
            state: Arc::clone(&state),
            plain_reads: Arc::clone(&plain_reads),
            role_policies: Arc::clone(&role_policies),
            billable_count_cache: Arc::clone(&billable_count_cache),
        };
        let namespaces_for_e2ee = Arc::clone(&namespaces);
        let repo_for_e2ee = Arc::clone(&repo_client);
        let e2ee_for_ns = Arc::downgrade(&e2ee_engine);
        let session_sync_for_ns = Arc::clone(&session_sync);
        let state_for_ns = Arc::clone(&state);
        let commit_lock_for_ns = Arc::clone(&lifecycle_commit_lock);
        e2ee_engine.attach_namespace_resolver(Arc::new(move |ws, mode, requested_remote_id| {
            let Some(engine) = e2ee_for_ns.upgrade() else {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "e2ee_workspace_locked",
                ));
            };
            let _commit_guard = commit_lock_for_ns.lock();
            let effective_remote_id = state_for_ns
                .lock()
                .attached_remote_id(ws, requested_remote_id)?;
            let halted = session_sync_for_ns.is_ns_or_stopped_receive_halted(ws);
            namespaces_for_e2ee.reuse_or_open_namespace_with_mode_sync(
                &repo_for_e2ee,
                engine.as_ref(),
                ws,
                mode,
                effective_remote_id,
                halted,
            )
        }));
        let bus_for_e2ee_v1 = Arc::clone(&event_bus);
        let session_sync_v1 = Arc::clone(&session_sync);
        let eviction_v1 = eviction.clone();
        let e2ee_engine_v1 = Arc::clone(&e2ee_engine);
        let session_sync_pre_logout = Arc::clone(&session_sync);
        e2ee_engine.attach_pre_logout_hook(Arc::new(move || {
            session_sync_pre_logout.halt_all_for_logout();
        }));
        e2ee_engine.attach_event_sink(Arc::new(move |state| {
            match &state {
                E2eeState::PinRejected {
                    workspace_id,
                    reason,
                } => {
                    if reason.starts_with(crate::e2ee::E2EE_REASON_PENDING_WIPE)
                        || reason.starts_with(crate::e2ee::E2EE_REASON_REVOKED)
                    {
                        eviction_v1.evict_workspace(
                            workspace_id,
                            WorkspaceEvictionReason::Revoked,
                            None,
                        );
                    } else if reason.starts_with(crate::e2ee::E2EE_REASON_UPGRADE_REQUIRED) {
                        session_sync_v1.halt_workspace_for_e2ee(
                            workspace_id,
                            "e2ee_upgrade_required",
                            lody_mobile_projection::RoostHistorySyncState {
                                source: "streams".to_string(),
                                phase: "refused".to_string(),
                                http_status: None,
                                write_blocked: Some(true),
                            },
                            false,
                        );
                    }
                }
                E2eeState::Locked { workspace_id } => {
                    // V1 `E2eeState` has no `Plaintext` variant, so `LoroE2eeRuntimeEngine` projects
                    // plaintext workspaces as V1 `Locked`. Only halt encrypted workspaces.
                    if matches!(
                        e2ee_engine_v1.workspace_security_mode(workspace_id),
                        WorkspaceSecurityMode::Encrypted { .. }
                    ) {
                        session_sync_v1.halt_workspace_for_e2ee(
                            workspace_id,
                            "e2ee_workspace_locked",
                            lody_mobile_projection::RoostHistorySyncState {
                                source: "streams".to_string(),
                                phase: "refused".to_string(),
                                http_status: None,
                                write_blocked: Some(true),
                            },
                            true,
                        );
                    }
                }
                _ => {}
            }
            drop(bus_for_e2ee_v1.emit(ClientEventKind::E2ee(state)));
        }));
        let runtime = Self {
            plain_reads,
            mobile_cursor_key: std::sync::OnceLock::new(),
            repo_client,
            control_backend,
            host_bridge,
            e2ee_engine,
            clock,
            auth_provider,
            event_bus,
            namespaces,
            doc_bridge,
            catalog_sync,
            session_sync,
            role_policies,
            default_role_policy,
            billable_count_cache,
            lifecycle_commit_lock,
            state,
            last_start_scope: Mutex::new(None),
            provider_auth_flows: Arc::default(),
        };
        let bus_for_e2ee = Arc::clone(&runtime.event_bus);
        let clock_for_e2ee = Arc::clone(&runtime.clock);
        let session_sync_for_e2ee = Arc::clone(&runtime.session_sync);
        let eviction_v2 = eviction;
        let e2ee_engine_for_rt = Arc::clone(&runtime.e2ee_engine);
        let e2ee_event_gen = Arc::new(std::sync::atomic::AtomicU64::new(1));
        runtime
            .e2ee_engine
            .attach_runtime_event_sink(Arc::new(move |ev| {
                let ws = WorkspaceId(ev.workspace_id.clone());
                match ev.state {
                    lody_mobile_projection::E2eeWorkspaceStateKind::Revoked => {
                        eviction_v2.evict_workspace(&ws, WorkspaceEvictionReason::Revoked, None);
                    }
                    lody_mobile_projection::E2eeWorkspaceStateKind::UpgradeRequired => {
                        session_sync_for_e2ee.halt_workspace_for_e2ee(
                            &ws,
                            "e2ee_upgrade_required",
                            lody_mobile_projection::RoostHistorySyncState {
                                source: "streams".to_string(),
                                phase: "refused".to_string(),
                                http_status: None,
                                write_blocked: Some(true),
                            },
                            false,
                        );
                    }
                    lody_mobile_projection::E2eeWorkspaceStateKind::Locked
                    | lody_mobile_projection::E2eeWorkspaceStateKind::AwaitingApproval
                        if !matches!(
                            e2ee_engine_for_rt.workspace_security_mode(&ws),
                            WorkspaceSecurityMode::Plaintext
                        ) =>
                    {
                        session_sync_for_e2ee.halt_workspace_for_e2ee(
                            &ws,
                            "e2ee_workspace_locked",
                            lody_mobile_projection::RoostHistorySyncState {
                                source: "streams".to_string(),
                                phase: "refused".to_string(),
                                http_status: None,
                                write_blocked: Some(true),
                            },
                            true,
                        );
                    }
                    lody_mobile_projection::E2eeWorkspaceStateKind::Error
                        if matches!(
                            ev.reason.as_deref(),
                            Some("local_data_incompatible" | "local-data-incompatible")
                        ) =>
                    {
                        session_sync_for_e2ee.halt_workspace_for_e2ee(
                            &ws,
                            "e2ee_workspace_locked",
                            lody_mobile_projection::RoostHistorySyncState {
                                source: "streams".to_string(),
                                phase: "refused".to_string(),
                                http_status: None,
                                write_blocked: Some(true),
                            },
                            true,
                        );
                    }
                    _ => {}
                }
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

    fn eviction_handles(&self) -> WorkspaceEvictionHandles {
        WorkspaceEvictionHandles {
            lifecycle_commit_lock: Arc::clone(&self.lifecycle_commit_lock),
            repo_client: Arc::clone(&self.repo_client),
            namespaces: Arc::clone(&self.namespaces),
            doc_bridge: Arc::clone(&self.doc_bridge),
            catalog_sync: Arc::clone(&self.catalog_sync),
            session_sync: Arc::clone(&self.session_sync),
            state: Arc::clone(&self.state),
            plain_reads: Arc::clone(&self.plain_reads),
            role_policies: Arc::clone(&self.role_policies),
            billable_count_cache: Arc::clone(&self.billable_count_cache),
        }
    }

    pub(crate) fn billable_count_cache(
        &self,
    ) -> &crate::rpc::roost_access::RoostBillableCountCache {
        &self.billable_count_cache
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

    pub(crate) fn host_bridge_arc(&self) -> Arc<dyn ClientHostBridge> {
        Arc::clone(&self.host_bridge)
    }

    pub(crate) fn provider_auth_flows(&self) -> ProviderAuthFlows {
        Arc::clone(&self.provider_auth_flows)
    }

    /// Returns the current active workspace, if any.
    pub fn active_workspace(&self) -> Option<WorkspaceId> {
        self.state.lock().active_workspace()
    }

    /// Returns whether the runtime has been started.
    pub fn is_started(&self) -> bool {
        self.state.lock().is_running()
    }

    /// Returns whether the embedding shell currently marks this runtime foreground-active.
    pub fn is_foreground_active(&self) -> bool {
        matches!(
            *self.state.lock(),
            RuntimePhase::Running {
                foreground_active: true,
                ..
            }
        )
    }

    /// Updates foreground/background active state for mobile or desktop shells.
    pub fn set_foreground_active(&self, active: bool) -> PortResult<()> {
        let mut guard = self.state.lock();
        match &mut *guard {
            RuntimePhase::Stopped => Err(PortError::new(
                PortErrorKind::Conflict,
                "lody client runtime is stopped; call start() first",
            )),
            RuntimePhase::Running {
                foreground_active, ..
            } => {
                *foreground_active = active;
                Ok(())
            }
        }
    }

    pub(crate) fn catalog_sync(&self) -> &Arc<CatalogSyncHub> {
        &self.catalog_sync
    }

    pub fn cached_session_title(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Option<String> {
        let coord = self.catalog_sync.get_workspace(workspace_id)?;
        let fields = coord.session_meta_fields(session_id)?;
        fields
            .get("title")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    }

    pub fn has_cached_session(&self, workspace_id: &WorkspaceId, session_id: &str) -> bool {
        self.catalog_sync
            .get_workspace(workspace_id)
            .is_some_and(|c| {
                c.legacy_catalog_snapshot()
                    .sessions
                    .iter()
                    .any(|s| s.id == session_id)
            })
    }

    pub(crate) fn host_bridge_ref(&self) -> &Arc<dyn ClientHostBridge> {
        &self.host_bridge
    }

    pub(crate) fn clock_ref(&self) -> &Arc<dyn ClockPort> {
        &self.clock
    }

    pub(crate) fn remote_streams_configured(&self) -> bool {
        self.state
            .lock()
            .connectivity()
            .streams_sync_url()
            .is_some()
    }

    /// Returns the active orthogonal [`ConnectivityMode`] (`R02`).
    pub fn connectivity_mode(&self) -> ConnectivityMode {
        self.state.lock().connectivity()
    }

    /// Returns the orthogonal [`WorkspaceRolePolicy`] for `workspace_id`, falling back to the
    /// default policy when no workspace-specific override is recorded (`REQ-SYNC-05`).
    pub fn role_policy_for(&self, workspace_id: &WorkspaceId) -> WorkspaceRolePolicy {
        let trimmed = workspace_id.0.trim();
        let lookup = if trimmed.len() == workspace_id.0.len() {
            workspace_id.clone()
        } else {
            WorkspaceId(trimmed.to_string())
        };
        self.role_policies
            .read()
            .get(&lookup)
            .copied()
            .unwrap_or_else(|| *self.default_role_policy.read())
    }

    /// Updates the orthogonal [`WorkspaceRolePolicy`] for `workspace_id` without affecting
    /// sibling workspaces (`REQ-SYNC-05`).
    pub fn set_workspace_role_policy(
        &self,
        workspace_id: &WorkspaceId,
        policy: WorkspaceRolePolicy,
    ) {
        let trimmed = workspace_id.0.trim();
        let normalized = if trimmed.len() == workspace_id.0.len() {
            workspace_id.clone()
        } else {
            WorkspaceId(trimmed.to_string())
        };
        self.role_policies
            .write()
            .insert(normalized.clone(), policy);
        let read_only = policy == WorkspaceRolePolicy::ReadOnlyRole;
        self.catalog_sync.set_read_only_for(&normalized, read_only);
        self.session_sync.set_read_only_for(&normalized, read_only);
    }

    /// Returns whether writes are blocked by a read-only role on `workspace_id` (`REQ-SYNC-05`).
    pub fn workspace_read_only_for(&self, workspace_id: &WorkspaceId) -> bool {
        self.role_policy_for(workspace_id) == WorkspaceRolePolicy::ReadOnlyRole
    }

    /// Updates whether `workspace_id` has a read-only (`viewer`/`guest`) role without disabling
    /// cloud Streams sync, E2EE unlock, or mutating sibling workspaces (`REQ-SYNC-05`).
    pub fn set_workspace_read_only_for(&self, workspace_id: &WorkspaceId, read_only: bool) {
        self.set_workspace_role_policy(
            workspace_id,
            if read_only {
                WorkspaceRolePolicy::ReadOnlyRole
            } else {
                WorkspaceRolePolicy::ReadWrite
            },
        );
    }

    /// Returns the active orthogonal [`WorkspaceRolePolicy`] (`R02`).
    pub fn role_policy(&self) -> WorkspaceRolePolicy {
        if let Some(active) = self.active_workspace() {
            self.role_policy_for(&active)
        } else {
            *self.default_role_policy.read()
        }
    }

    /// Updates the orthogonal [`WorkspaceRolePolicy`] for the active workspace, or the default
    /// fallback policy when no active workspace is set (`REQ-SYNC-05`).
    pub fn set_role_policy(&self, policy: WorkspaceRolePolicy) {
        if let Some(active) = self.active_workspace() {
            self.role_policies.write().insert(active, policy);
        } else {
            *self.default_role_policy.write() = policy;
        }
    }

    pub(crate) fn begin_title_gen(&self, key: &str) -> tokio::sync::watch::Receiver<bool> {
        let (tx, rx) = tokio::sync::watch::channel(false);
        let prev = match &mut *self.state.lock() {
            RuntimePhase::Running {
                title_gen_cancels, ..
            } => title_gen_cancels.insert(key.to_string(), tx),
            RuntimePhase::Stopped => None,
        };
        if let Some(old_tx) = prev
            && old_tx.send(true).is_err()
        {}
        rx
    }

    pub(crate) fn cancel_title_gen(&self, key: &str) {
        let removed = match &mut *self.state.lock() {
            RuntimePhase::Running {
                title_gen_cancels, ..
            } => title_gen_cancels.remove(key),
            RuntimePhase::Stopped => None,
        };
        if let Some(tx) = removed
            && tx.send(true).is_err()
        {}
    }

    pub(crate) fn finish_title_gen(&self, key: &str) {
        if let RuntimePhase::Running {
            title_gen_cancels, ..
        } = &mut *self.state.lock()
        {
            title_gen_cancels.remove(key);
        }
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
                    if let Some(reads) = self.plain_reads.lock().clone() {
                        reads.set_generation(generation);
                    }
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
                    if let RuntimePhase::Running {
                        active_workspace, ..
                    } = &mut *guard
                        && active_workspace.is_none()
                    {
                        *active_workspace = Some(ws.clone());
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
                if let Some(rpc) = RuntimeRpcMethod::parse(other) {
                    match rpc.access_class(&normalized_params) {
                        RuntimeRpcAccessClass::E2eeControl => {}
                        RuntimeRpcAccessClass::WorkspaceWrite => {
                            if !matches!(other, "sendTurn" | "manageMessageQueue" | "editSession") {
                                if let Some(ref ws) = effective_workspace {
                                    crate::rpc::roost_access::check_workspace_e2ee_write_pregate(
                                        self, ws,
                                    )
                                    .await?;
                                    if self.read_only_offline()
                                        || self.role_policy_for(ws)
                                            == WorkspaceRolePolicy::ReadOnlyRole
                                    {
                                        return Err(PortError::new(
                                            PortErrorKind::Forbidden,
                                            "workspace_read_only",
                                        ));
                                    }
                                } else if self.read_only_offline()
                                    || self.role_policy() == WorkspaceRolePolicy::ReadOnlyRole
                                {
                                    return Err(PortError::new(
                                        PortErrorKind::Forbidden,
                                        "workspace_read_only",
                                    ));
                                }
                            }
                        }
                        RuntimeRpcAccessClass::ReadOnly => {
                            let exempt = matches!(
                                other,
                                "snoozePresets"
                                    | "closeSession"
                                    | "releaseReserve"
                                    | "forgetPendingInput"
                                    | "openSession"
                                    | "ensureSession"
                                    | "loadOlderSession"
                                    | "editSession"
                                    | "generateSessionTitle"
                            );
                            if !exempt && let Some(ref ws) = effective_workspace {
                                crate::rpc::roost_access::check_workspace_e2ee_read_pregate(
                                    self, ws,
                                )
                                .await?;
                            }
                        }
                    }
                }
                crate::rpc::handle_runtime_call(self, effective_workspace, other, normalized_params)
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

    pub fn read_only_offline(&self) -> bool {
        self.state.lock().connectivity().is_offline()
    }

    /// Updates whether the current active workspace role is read-only (`viewer`/`guest`)
    /// without disabling cloud Streams sync or E2EE unlock. When no active workspace is set,
    /// updates the fallback default policy (`REQ-SYNC-05`).
    pub fn set_workspace_read_only(&self, read_only: bool) {
        let policy = if read_only {
            WorkspaceRolePolicy::ReadOnlyRole
        } else {
            WorkspaceRolePolicy::ReadWrite
        };
        if let Some(active) = self.active_workspace() {
            self.set_workspace_role_policy(&active, policy);
        } else {
            *self.default_role_policy.write() = policy;
            if self.role_policies.read().is_empty() {
                self.catalog_sync.set_read_only_all(read_only);
                self.session_sync.set_read_only_all(read_only);
            }
        }
    }

    /// Returns whether write operations are blocked by a read-only workspace role.
    pub fn workspace_read_only(&self) -> bool {
        self.role_policy() == WorkspaceRolePolicy::ReadOnlyRole
    }

    pub(crate) fn verified_plain_workspace(&self, workspace_id: &WorkspaceId) -> bool {
        self.e2ee_engine.workspace_security_mode(workspace_id) == WorkspaceSecurityMode::Plaintext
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

    pub(crate) fn namespace_has_remote(&self, workspace_id: &WorkspaceId) -> bool {
        self.remote_configured_for(workspace_id)
    }

    fn remote_configured_for(&self, workspace_id: &WorkspaceId) -> bool {
        let guard = self.state.lock();
        match &*guard {
            RuntimePhase::Running {
                connectivity,
                workspaces,
                ..
            } => {
                connectivity.streams_sync_url().is_some()
                    && matches!(
                        workspaces.get(workspace_id).map(|w| w.remote),
                        Some(WorkspaceRemoteState::Attached)
                    )
            }
            RuntimePhase::Stopped => false,
        }
    }

    fn verify_live_security_mode(
        &self,
        workspace_id: &WorkspaceId,
        expected: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        if &self.e2ee_engine.workspace_security_mode(workspace_id) != expected {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            ));
        }
        Ok(())
    }

    fn check_fenced_live_namespace_locked(
        &self,
        workspace_id: &WorkspaceId,
        start_gen: (u64, u64),
        expected_encrypted: bool,
        op_name: &str,
    ) -> PortResult<crate::namespace_registry::RegisteredNamespace> {
        if self.namespaces.generation_of(workspace_id) != start_gen || !self.is_started() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("workspace evicted or runtime stopped during {op_name}"),
            ));
        }
        let Some(live) = self.namespaces.get(workspace_id) else {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                format!("workspace evicted or runtime stopped during {op_name}"),
            ));
        };
        let live_mode = self.e2ee_engine.workspace_security_mode(workspace_id);
        let live_encrypted = matches!(live_mode, WorkspaceSecurityMode::Encrypted { .. });
        if live.encrypted != live_encrypted || expected_encrypted != live_encrypted {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_workspace_locked",
            ));
        }
        Ok(live)
    }

    pub(crate) async fn ensure_s1_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(WorkspaceId, Namespace, Arc<WorkspaceCatalogCoordinator>)> {
        let start_gen = self.namespaces.generation_of(workspace_id);
        if self.catalog_sync.get_workspace(workspace_id).is_some() {
            let (ns, ns_meta) = self.open_namespace_with_meta(workspace_id).await?;
            let (promoted_ns, promoted_coord) =
                self.try_promote_degraded_remote(workspace_id, ns).await?;
            let (live_ns, live_coord) = {
                let _commit_guard = self.lifecycle_commit_lock.lock();
                if self.namespaces.generation_of(workspace_id) != start_gen || !self.is_started() {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "workspace evicted or runtime stopped during ensure_s1_workspace",
                    ));
                }
                let Some(live) = self.namespaces.get(workspace_id) else {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "workspace evicted or runtime stopped during ensure_s1_workspace",
                    ));
                };
                let live_encrypted = matches!(
                    self.e2ee_engine.workspace_security_mode(workspace_id),
                    WorkspaceSecurityMode::Encrypted { .. }
                );
                if live.encrypted != live_encrypted || (ns_meta.encrypted && !live_encrypted) {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_workspace_locked",
                    ));
                }
                let Some(live_coord) = self.catalog_sync.get_workspace(workspace_id) else {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "workspace evicted or runtime stopped during ensure_s1_workspace",
                    ));
                };
                (live.ns, live_coord)
            };
            drop(promoted_ns);
            drop(promoted_coord);
            return Ok((workspace_id.clone(), live_ns, live_coord));
        }
        drop(self.attach_workspace(workspace_id, None).await?);
        let (ns, ns_meta) = self.open_namespace_with_meta(workspace_id).await?;
        let (live_ns, coord) = {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            let live = self.check_fenced_live_namespace_locked(
                workspace_id,
                start_gen,
                ns_meta.encrypted,
                "ensure_s1_workspace",
            )?;
            let remote_configured = self.remote_configured_for(workspace_id);
            let actual_meta = NamespaceOpenMeta {
                encrypted: live.encrypted,
                remote_id: live.remote_id,
            };
            let coord = self.catalog_sync.attach_workspace_with_meta(
                workspace_id,
                live.ns.clone(),
                actual_meta,
                remote_configured,
            );
            (live.ns, coord)
        };
        drop(ns);
        Ok((workspace_id.clone(), live_ns, coord))
    }

    pub(crate) async fn ensure_s1_s2_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(
        WorkspaceId,
        Namespace,
        Arc<WorkspaceCatalogCoordinator>,
        Arc<WorkspaceSessionCoordinator>,
    )> {
        let start_gen = self.namespaces.generation_of(workspace_id);
        let (ws, _ns1, cat_coord) = self.ensure_s1_workspace(workspace_id).await?;
        let (ns, ns_meta) = self.open_namespace_with_meta(&ws).await?;
        let (live_ns, sess_coord) = {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            let live = self.check_fenced_live_namespace_locked(
                &ws,
                start_gen,
                ns_meta.encrypted,
                "ensure_s1_s2_workspace",
            )?;
            let remote_configured = self.remote_configured_for(&ws);
            let actual_meta = NamespaceOpenMeta {
                encrypted: live.encrypted,
                remote_id: live.remote_id,
            };
            let sess_coord = self.session_sync.ensure_workspace_with_meta(
                &ws,
                live.ns.clone(),
                actual_meta,
                Some(Arc::clone(&cat_coord)),
                remote_configured,
            );
            (live.ns, sess_coord)
        };
        drop(ns);
        Ok((ws, live_ns, cat_coord, sess_coord))
    }

    pub(crate) async fn ensure_s2_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(WorkspaceId, Namespace, Arc<WorkspaceSessionCoordinator>)> {
        let (ws, ns, _cat_coord, sess_coord) = self.ensure_s1_s2_workspace(workspace_id).await?;
        Ok((ws, ns, sess_coord))
    }

    #[cfg(test)]
    pub(crate) fn registered_namespace_meta(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<NamespaceOpenMeta> {
        self.namespaces
            .get(workspace_id)
            .map(|entry| NamespaceOpenMeta {
                encrypted: entry.encrypted,
                remote_id: entry.remote_id,
            })
    }

    pub(crate) fn get_s2_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> Option<Arc<WorkspaceSessionCoordinator>> {
        self.session_sync.get_workspace(workspace_id)
    }

    pub(crate) fn mark_workspace_receive_halted(&self, workspace_id: &WorkspaceId) {
        self.session_sync
            .mark_workspace_receive_halted(workspace_id);
    }

    pub(crate) fn sync_workspace_receive_halted(&self, workspace_id: &WorkspaceId) {
        self.session_sync
            .sync_workspace_receive_halted(workspace_id);
    }

    pub(crate) fn sync_workspace_receive_halted_from_ns(
        &self,
        workspace_id: &WorkspaceId,
        ns: &Namespace,
    ) {
        self.session_sync
            .sync_workspace_receive_halted_from_ns(workspace_id, ns);
    }

    pub(crate) fn is_workspace_receive_halted(&self, workspace_id: &WorkspaceId) -> bool {
        self.session_sync.is_workspace_receive_halted(workspace_id)
    }

    pub(crate) fn ensure_started(&self) -> PortResult<()> {
        if !self.state.lock().is_running() {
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
        self.state
            .lock()
            .attached_remote_id(workspace_id, None)
            .ok()
            .flatten()
    }

    /// Synchronous single-slot [`Namespace`] accessor (`INV-7`) for Today stores/managers
    /// and internal sync helpers: reuses the live registered [`Namespace`] or opens & stores one
    /// without ever creating a transient orphan handle.
    pub fn reuse_or_open_namespace_sync(
        &self,
        workspace_id: &WorkspaceId,
        requested_remote_id: Option<String>,
    ) -> PortResult<Namespace> {
        let _commit_guard = self.lifecycle_commit_lock.lock();
        let effective_remote_id = self
            .state
            .lock()
            .attached_remote_id(workspace_id, requested_remote_id)?;
        let halted = self
            .session_sync
            .is_ns_or_stopped_receive_halted(workspace_id);
        self.namespaces.reuse_or_open_namespace_sync(
            &self.repo_client,
            self.e2ee_engine.as_ref(),
            workspace_id,
            effective_remote_id,
            halted,
        )
    }

    /// Opens a [`Namespace`] after passing the mandatory E2EE anti-downgrade gate,
    /// reusing the authoritative [`WorkspaceNamespaceRegistry`] entry so callers never
    /// overwrite `RepoClient`'s active workspace slot (`INV-7`).
    pub(crate) async fn open_namespace(&self, workspace_id: &WorkspaceId) -> PortResult<Namespace> {
        self.open_namespace_with_meta(workspace_id)
            .await
            .map(|(ns, _)| ns)
    }

    async fn open_namespace_with_meta(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(Namespace, NamespaceOpenMeta)> {
        let start_gen = self.namespaces.generation_of(workspace_id);
        let mode = self.enforce_workspace_gate(workspace_id).await?;
        let expected_encrypted = matches!(mode, WorkspaceSecurityMode::Encrypted { .. });

        let resolved = {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            if self.namespaces.generation_of(workspace_id) != start_gen || !self.is_started() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "workspace evicted or runtime stopped during open_namespace",
                ));
            }
            let halted = self
                .session_sync
                .is_ns_or_stopped_receive_halted(workspace_id);
            if let Some(live) = self.namespaces.get(workspace_id) {
                self.verify_live_security_mode(workspace_id, &mode)?;
                if live.encrypted == expected_encrypted {
                    if halted && !live.ns.is_receive_halted() {
                        live.ns.set_receive_halted(true);
                    }
                    let meta = NamespaceOpenMeta {
                        encrypted: live.encrypted,
                        remote_id: live.remote_id,
                    };
                    Some((live.ns, meta))
                } else if !live.encrypted && expected_encrypted {
                    None
                } else {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2ee_workspace_locked",
                    ));
                }
            } else {
                let remote_id = self.effective_remote_id_for(workspace_id);
                let ns = self.namespaces.reuse_or_open_namespace_with_mode_sync(
                    &self.repo_client,
                    self.e2ee_engine.as_ref(),
                    workspace_id,
                    &mode,
                    remote_id.clone(),
                    halted,
                )?;
                let actual_remote_id = self
                    .namespaces
                    .get(workspace_id)
                    .map_or(remote_id, |entry| entry.remote_id);
                Some((
                    ns,
                    NamespaceOpenMeta {
                        encrypted: expected_encrypted,
                        remote_id: actual_remote_id,
                    },
                ))
            }
        };

        let (ns, actual_meta) = match resolved {
            Some(pair) => pair,
            None => {
                let lock = self.namespaces.attach_lock_for(workspace_id);
                let attach_guard = lock.lock().await;
                let latest_mode = self.enforce_workspace_gate(workspace_id).await?;
                let _commit_guard = self.lifecycle_commit_lock.lock();
                if self.namespaces.generation_of(workspace_id) != start_gen || !self.is_started() {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "workspace evicted or runtime stopped during namespace upgrade",
                    ));
                }
                let online = self.state.lock().remote_target().is_some();
                let desired_remote_id = self.effective_remote_id_for(workspace_id);
                let (upgraded_ns, _replaced, target_remote_id) = self
                    .upgrade_or_ensure_namespace_committed_locked(
                        &attach_guard,
                        workspace_id,
                        &latest_mode,
                        online,
                        desired_remote_id,
                    )?;
                let encrypted = matches!(latest_mode, WorkspaceSecurityMode::Encrypted { .. });
                let actual_remote_id = self
                    .namespaces
                    .get(workspace_id)
                    .map_or(target_remote_id, |entry| entry.remote_id);
                (
                    upgraded_ns,
                    NamespaceOpenMeta {
                        encrypted,
                        remote_id: actual_remote_id,
                    },
                )
            }
        };

        self.ensure_auth_provider_registered(workspace_id, &ns, start_gen)
            .await?;
        Ok((ns, actual_meta))
    }

    fn upgrade_or_ensure_namespace_committed_locked(
        &self,
        attach_guard: &tokio::sync::MutexGuard<'_, ()>,
        workspace_id: &WorkspaceId,
        security_mode: &WorkspaceSecurityMode,
        online: bool,
        desired_remote_id: Option<String>,
    ) -> PortResult<(Namespace, bool, Option<String>)> {
        let expected_encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });
        let was_plaintext = self
            .namespaces
            .get(workspace_id)
            .is_some_and(|entry| !entry.encrypted);
        let online_plaintext_upgrade = online && was_plaintext && expected_encrypted;
        let effective_remote_id = if online_plaintext_upgrade {
            None
        } else {
            desired_remote_id
        };
        let halted = self
            .session_sync
            .is_ns_or_stopped_receive_halted(workspace_id);
        let (ns, replaced) = self.namespaces.ensure_or_upgrade_namespace_locked(
            attach_guard,
            &self.repo_client,
            self.e2ee_engine.as_ref(),
            workspace_id,
            security_mode,
            effective_remote_id.clone(),
            halted,
        )?;
        if online_plaintext_upgrade {
            if let RuntimePhase::Running { workspaces, .. } = &mut *self.state.lock() {
                workspaces
                    .entry(workspace_id.clone())
                    .and_modify(|w| w.remote = WorkspaceRemoteState::Degraded)
                    .or_insert(AttachedWorkspace {
                        auth_registered: false,
                        remote: WorkspaceRemoteState::Degraded,
                    });
            }
            self.doc_bridge
                .set_workspace_remote_degraded(workspace_id, true);
            self.e2ee_engine
                .set_content_remote_ready(workspace_id, false);
        }
        if replaced {
            self.sync_upgraded_namespace_to_coordinators(
                workspace_id,
                &ns,
                expected_encrypted,
                effective_remote_id.clone(),
            );
        }
        Ok((ns, replaced, effective_remote_id))
    }

    fn sync_upgraded_namespace_to_coordinators(
        &self,
        workspace_id: &WorkspaceId,
        ns: &Namespace,
        encrypted: bool,
        remote_id: Option<String>,
    ) {
        let remote_configured = self.remote_configured_for(workspace_id);
        let ns_meta = NamespaceOpenMeta {
            encrypted,
            remote_id,
        };
        self.doc_bridge.rebind_workspace(workspace_id, ns);
        let cat_coord = if self.catalog_sync.get_workspace(workspace_id).is_some() {
            Some(self.catalog_sync.rebind_workspace_with_meta(
                workspace_id,
                ns.clone(),
                ns_meta.clone(),
                remote_configured,
            ))
        } else {
            None
        };
        if self.session_sync.get_workspace(workspace_id).is_some() {
            drop(self.session_sync.rebind_workspace_with_meta(
                workspace_id,
                ns.clone(),
                ns_meta,
                cat_coord,
                remote_configured,
            ));
        }
    }

    async fn ensure_auth_provider_registered(
        &self,
        workspace_id: &WorkspaceId,
        ns: &Namespace,
        start_gen: (u64, u64),
    ) -> PortResult<()> {
        let should_register_auth = {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            if self.namespaces.generation_of(workspace_id) != start_gen || !self.is_started() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "workspace evicted or runtime stopped during auth registration",
                ));
            }
            let guard = self.state.lock();
            match &*guard {
                RuntimePhase::Running {
                    connectivity,
                    workspaces,
                    ..
                } => {
                    !connectivity.is_offline()
                        && !workspaces
                            .get(workspace_id)
                            .is_some_and(|w| w.auth_registered)
                }
                RuntimePhase::Stopped => false,
            }
        };
        if should_register_auth {
            let provider: Arc<dyn loro_repo_client::AuthTokenProvider> =
                Arc::clone(&self.auth_provider) as Arc<dyn loro_repo_client::AuthTokenProvider>;
            ns.register_auth_provider(vec!["*".to_string()], 10, provider)
                .await
                .map_err(map_client_err)?;
            let _commit_guard = self.lifecycle_commit_lock.lock();
            if self.namespaces.generation_of(workspace_id) != start_gen
                || self.namespaces.get(workspace_id).is_none()
                || !self.is_started()
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "workspace evicted or runtime stopped during auth registration",
                ));
            }
            let mut guard = self.state.lock();
            if let RuntimePhase::Running {
                connectivity,
                workspaces,
                ..
            } = &mut *guard
            {
                let default_remote = if connectivity.is_offline() {
                    WorkspaceRemoteState::OfflineLocalOnly
                } else {
                    WorkspaceRemoteState::Degraded
                };
                workspaces
                    .entry(workspace_id.clone())
                    .and_modify(|w| w.auth_registered = true)
                    .or_insert(AttachedWorkspace {
                        auth_registered: true,
                        remote: default_remote,
                    });
            }
        }
        Ok(())
    }

    fn remote_security_config(
        workspace_id: &WorkspaceId,
        security_mode: &WorkspaceSecurityMode,
    ) -> PortResult<(bool, String, Option<String>)> {
        let verified =
            VerifiedNamespaceEncryption::from_security_mode(workspace_id, security_mode)?;
        let (encrypted, bucket, aad_domain) = verified.remote_security_config();
        Ok((encrypted, bucket.to_string(), aad_domain))
    }

    async fn configure_workspace_remote(
        &self,
        workspace_id: &WorkspaceId,
        ns: &Namespace,
        security_mode: &WorkspaceSecurityMode,
        profile: &ServerProfile,
        configured_sync_url: &StreamsSyncUrl,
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
                let configured = configured_sync_url.as_str().trim();
                let url = if !configured.is_empty() {
                    configured.to_string()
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
                (configured_sync_url.as_str().to_string(), None)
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
    ) -> PortResult<(Namespace, Option<Arc<WorkspaceCatalogCoordinator>>)> {
        let lock = self.namespaces.attach_lock_for(workspace_id);
        let attach_guard = lock.lock().await;
        let start_gen = self.namespaces.generation_of(workspace_id);

        let should_retry = {
            let guard = self.state.lock();
            matches!(
                &*guard,
                RuntimePhase::Running { workspaces, .. }
                    if matches!(
                        workspaces.get(workspace_id).map(|w| w.remote),
                        Some(WorkspaceRemoteState::Degraded)
                    )
            )
        };
        if !should_retry {
            let live_ns = self
                .namespaces
                .get(workspace_id)
                .map_or(ns, |entry| entry.ns);
            return Ok((live_ns, None));
        }
        let remote_target = self.state.lock().remote_target();
        let Some((ref profile, ref sync_url)) = remote_target else {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            if self.namespaces.generation_of(workspace_id) == start_gen
                && self.namespaces.get(workspace_id).is_some()
                && let RuntimePhase::Running { workspaces, .. } = &mut *self.state.lock()
                && let Some(entry) = workspaces.get_mut(workspace_id)
            {
                entry.remote = WorkspaceRemoteState::OfflineLocalOnly;
            }
            return Ok((ns, None));
        };
        let security_mode = self.enforce_workspace_gate(workspace_id).await?;
        let expected_encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });
        let auth_ns = {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            if self.namespaces.generation_of(workspace_id) != start_gen || !self.is_started() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "workspace evicted or runtime stopped during remote promotion",
                ));
            }
            let halted = self
                .session_sync
                .is_ns_or_stopped_receive_halted(workspace_id);
            let (ns_pre, replaced) = self.namespaces.ensure_or_upgrade_namespace_locked(
                &attach_guard,
                &self.repo_client,
                self.e2ee_engine.as_ref(),
                workspace_id,
                &security_mode,
                None,
                halted,
            )?;
            if replaced {
                self.sync_upgraded_namespace_to_coordinators(
                    workspace_id,
                    &ns_pre,
                    expected_encrypted,
                    None,
                );
            }
            ns_pre
        };
        self.ensure_auth_provider_registered(workspace_id, &auth_ns, start_gen)
            .await?;
        if self.namespaces.generation_of(workspace_id) != start_gen || !self.is_started() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "workspace evicted or runtime stopped during remote promotion",
            ));
        }
        self.verify_live_security_mode(workspace_id, &security_mode)?;
        let ready = self
            .configure_workspace_remote(workspace_id, &auth_ns, &security_mode, profile, sync_url)
            .await?;
        let _commit_guard = self.lifecycle_commit_lock.lock();
        if self.namespaces.generation_of(workspace_id) != start_gen
            || self.namespaces.get(workspace_id).is_none()
            || !self.is_started()
        {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "workspace evicted or runtime stopped during remote promotion",
            ));
        }
        self.verify_live_security_mode(workspace_id, &security_mode)?;
        if ready {
            let commit_halted = self
                .session_sync
                .is_ns_or_stopped_receive_halted(workspace_id);
            let desired_remote = Some(DEFAULT_REMOTE_ID.to_string());
            let (promoted_ns, promoted_replaced) =
                self.namespaces.ensure_or_upgrade_namespace_locked(
                    &attach_guard,
                    &self.repo_client,
                    self.e2ee_engine.as_ref(),
                    workspace_id,
                    &security_mode,
                    desired_remote.clone(),
                    commit_halted,
                )?;
            if let RuntimePhase::Running { workspaces, .. } = &mut *self.state.lock() {
                workspaces
                    .entry(workspace_id.clone())
                    .and_modify(|w| w.remote = WorkspaceRemoteState::Attached)
                    .or_insert(AttachedWorkspace {
                        auth_registered: false,
                        remote: WorkspaceRemoteState::Attached,
                    });
            }
            self.doc_bridge
                .set_workspace_remote_degraded(workspace_id, false);
            if promoted_replaced {
                self.doc_bridge.rebind_workspace(workspace_id, &promoted_ns);
            }
            self.e2ee_engine
                .set_content_remote_ready(workspace_id, expected_encrypted);
            let promoted_meta = NamespaceOpenMeta {
                encrypted: expected_encrypted,
                remote_id: desired_remote,
            };
            let cat_coord = self.catalog_sync.rebind_workspace_with_meta(
                workspace_id,
                promoted_ns.clone(),
                promoted_meta.clone(),
                true,
            );
            drop(self.session_sync.rebind_workspace_with_meta(
                workspace_id,
                promoted_ns.clone(),
                promoted_meta,
                Some(Arc::clone(&cat_coord)),
                true,
            ));
            return Ok((promoted_ns, Some(cat_coord)));
        }
        Ok((auth_ns, None))
    }

    pub(crate) async fn attach_workspace(
        &self,
        workspace_id: &WorkspaceId,
        maybe_mode: Option<WorkspaceSecurityMode>,
    ) -> PortResult<WorkspaceSecurityMode> {
        let lock = self.namespaces.attach_lock_for(workspace_id);
        let attach_guard = lock.lock().await;
        let start_gen = self.namespaces.generation_of(workspace_id);

        if let Some(ref mode) = maybe_mode {
            self.pin_workspace_mode(workspace_id, mode)?;
        }
        let security_mode = self.enforce_workspace_gate(workspace_id).await?;
        let expected_encrypted = matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. });
        let current_user_id = self.resolved_user_id().await;

        let remote_target = self.state.lock().remote_target();
        let (ns, mut namespace_replaced) = {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            if self.namespaces.generation_of(workspace_id) != start_gen || !self.is_started() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "workspace evicted or runtime stopped during attach_workspace",
                ));
            }
            let pre_remote_id =
                if remote_target.is_some() && self.remote_configured_for(workspace_id) {
                    Some(DEFAULT_REMOTE_ID.to_string())
                } else {
                    None
                };
            let (ns_pre, replaced, _) = self.upgrade_or_ensure_namespace_committed_locked(
                &attach_guard,
                workspace_id,
                &security_mode,
                remote_target.is_some(),
                pre_remote_id,
            )?;
            (ns_pre, replaced)
        };
        self.ensure_auth_provider_registered(workspace_id, &ns, start_gen)
            .await?;
        if self.namespaces.generation_of(workspace_id) != start_gen || !self.is_started() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "workspace evicted or runtime stopped during attach_workspace",
            ));
        }
        self.verify_live_security_mode(workspace_id, &security_mode)?;

        let mut remote_ready = false;
        if let Some((ref profile, ref sync_url)) = remote_target {
            remote_ready = self
                .configure_workspace_remote(workspace_id, &ns, &security_mode, profile, sync_url)
                .await?;
        }
        let remote_state = match (&remote_target, remote_ready) {
            (Some(_), false) => WorkspaceRemoteState::Degraded,
            (Some(_), true) => WorkspaceRemoteState::Attached,
            (None, _) => WorkspaceRemoteState::OfflineLocalOnly,
        };
        let remote_configured = remote_state == WorkspaceRemoteState::Attached;
        let desired_remote_id = remote_configured.then(|| DEFAULT_REMOTE_ID.to_string());

        {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            if self.namespaces.generation_of(workspace_id) != start_gen
                || self.namespaces.get(workspace_id).is_none()
                || !self.is_started()
            {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "workspace evicted or runtime stopped during attach_workspace",
                ));
            }
            self.verify_live_security_mode(workspace_id, &security_mode)?;
            let commit_halted = self
                .session_sync
                .is_ns_or_stopped_receive_halted(workspace_id);
            let (final_ns, final_replaced) = self.namespaces.ensure_or_upgrade_namespace_locked(
                &attach_guard,
                &self.repo_client,
                self.e2ee_engine.as_ref(),
                workspace_id,
                &security_mode,
                desired_remote_id.clone(),
                commit_halted,
            )?;
            namespace_replaced = namespace_replaced || final_replaced;
            let prev_remote_configured = self.remote_configured_for(workspace_id);
            if let RuntimePhase::Running { workspaces, .. } = &mut *self.state.lock() {
                workspaces
                    .entry(workspace_id.clone())
                    .and_modify(|w| w.remote = remote_state)
                    .or_insert(AttachedWorkspace {
                        auth_registered: false,
                        remote: remote_state,
                    });
            }
            self.doc_bridge.set_workspace_remote_degraded(
                workspace_id,
                remote_state == WorkspaceRemoteState::Degraded,
            );
            if final_replaced {
                self.doc_bridge.rebind_workspace(workspace_id, &final_ns);
            }
            self.e2ee_engine
                .set_content_remote_ready(workspace_id, remote_configured && expected_encrypted);
            let ns_meta = NamespaceOpenMeta {
                encrypted: expected_encrypted,
                remote_id: desired_remote_id,
            };
            let cat_coord = if namespace_replaced || prev_remote_configured != remote_configured {
                self.catalog_sync.rebind_workspace_with_meta(
                    workspace_id,
                    final_ns.clone(),
                    ns_meta.clone(),
                    remote_configured,
                )
            } else {
                self.catalog_sync.attach_workspace_with_meta(
                    workspace_id,
                    final_ns.clone(),
                    ns_meta.clone(),
                    remote_configured,
                )
            };
            cat_coord
                .set_scope_context(current_user_id, self.workspace_read_only_for(workspace_id));
            if namespace_replaced
                || prev_remote_configured != remote_configured
                || remote_configured
            {
                drop(self.session_sync.rebind_workspace_with_meta(
                    workspace_id,
                    final_ns,
                    ns_meta,
                    Some(cat_coord),
                    remote_configured,
                ));
            } else {
                drop(self.session_sync.ensure_workspace_with_meta(
                    workspace_id,
                    final_ns,
                    ns_meta,
                    Some(cat_coord),
                    remote_configured,
                ));
            }
        }
        drop(ns);
        drop(
            self.event_bus
                .emit(ClientEventKind::Catalog(CatalogEvent::WorkspaceAttached {
                    workspace_id: workspace_id.clone(),
                    security_mode: security_mode.clone(),
                })),
        );
        Ok(security_mode)
    }

    pub(crate) async fn detach_workspace_async(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        let lock = self.namespaces.attach_lock_for(workspace_id);
        let _attach_guard = lock.lock().await;
        self.detach_workspace(workspace_id)
    }

    pub(crate) fn detach_workspace(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.eviction_handles().evict_workspace(
            workspace_id,
            WorkspaceEvictionReason::Detached,
            Some(&self.e2ee_engine),
        );
        drop(
            self.event_bus
                .emit(ClientEventKind::Catalog(CatalogEvent::WorkspaceDetached {
                    workspace_id: workspace_id.clone(),
                })),
        );
        Ok(())
    }

    pub(crate) async fn set_active_internal(
        &self,
        workspace_id: Option<WorkspaceId>,
    ) -> PortResult<()> {
        self.ensure_started()?;
        if let Some(ref ws) = workspace_id {
            drop(self.attach_workspace(ws, None).await?);
        }
        let mut workspace_changed = false;
        if let RuntimePhase::Running {
            active_workspace, ..
        } = &mut *self.state.lock()
        {
            if active_workspace != &workspace_id {
                workspace_changed = true;
            }
            *active_workspace = workspace_id.clone();
        }
        if workspace_changed {
            self.close_plain_reads();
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
        let connectivity = config.connectivity_mode()?;
        let scoped_dir = config.server_profile.scoped_data_dir(&config.base_data_dir);
        let start_scope = (
            config.server_profile.server_id.0.clone(),
            scoped_dir.clone(),
        );
        let switched_scope = {
            let mut prev = self.last_start_scope.lock();
            let switched = prev.as_ref().is_some_and(|last| last != &start_scope);
            *prev = Some(start_scope);
            switched
        };
        self.e2ee_engine.set_legacy_ts_data_dir(&scoped_dir);
        self.e2ee_engine.set_pin_store_dir(&scoped_dir)?;
        self.auth_provider
            .set_server_id(config.server_profile.server_id.clone());

        {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            *self.state.lock() = RuntimePhase::Running {
                foreground_active: true,
                connectivity: connectivity.clone(),
                start_config: Box::new(config.clone()),
                active_workspace: config.initial_workspace_id.clone(),
                workspaces: BTreeMap::new(),
                title_gen_cancels: BTreeMap::new(),
            };
            self.e2ee_engine.clear_content_remotes();
            self.session_sync.stop_all();
            if switched_scope {
                self.session_sync.clear_stopped_receive_halted();
            }
            self.catalog_sync.stop_all();
            self.billable_count_cache.clear_all();
            self.doc_bridge.close_all();
            self.namespaces.clear_all();
        }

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
                        *self.state.lock() = RuntimePhase::Stopped;
                        self.doc_bridge.set_active_workspace(None);
                        return Err(err);
                    }
                }
                WorkspaceSecurityMode::Plaintext => {
                    if let Err(err) = self.attach_workspace(ws, None).await {
                        *self.state.lock() = RuntimePhase::Stopped;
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
        let was_started = {
            let _commit_guard = self.lifecycle_commit_lock.lock();
            let prev = std::mem::replace(&mut *self.state.lock(), RuntimePhase::Stopped);
            self.close_plain_reads();
            self.e2ee_engine.clear_content_remotes();
            self.session_sync.stop_all();
            self.catalog_sync.stop_all();
            self.billable_count_cache.clear_all();
            self.doc_bridge.close_all();
            self.namespaces.clear_all();
            self.doc_bridge.set_active_workspace(None);
            prev.is_running()
        };
        if was_started {
            drop(
                self.event_bus
                    .emit(ClientEventKind::Status(ClientStatus::Stopped)),
            );
        }
        Ok(())
    }

    async fn execute(&self, command: ClientCommand) -> PortResult<ClientReply> {
        if let Some((target_ws, is_write)) = self.command_access_policy(&command) {
            if is_write {
                if let Some(ref ws) = target_ws {
                    crate::rpc::roost_access::check_workspace_e2ee_write_pregate(self, ws).await?;
                    if self.read_only_offline() || self.workspace_read_only_for(ws) {
                        return Err(PortError::new(
                            PortErrorKind::Forbidden,
                            "workspace_read_only",
                        ));
                    }
                } else if self.read_only_offline() || self.workspace_read_only() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "workspace_read_only",
                    ));
                }
            } else if let Some(ref ws) = target_ws {
                crate::rpc::roost_access::check_workspace_e2ee_read_pregate(self, ws).await?;
            }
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
        self.doc_bridge.as_ref()
    }

    fn e2ee_engine(&self) -> Option<&dyn ClientE2eeEngine> {
        Some(self.e2ee_engine.as_ref())
    }
}

impl LodyClientRuntime {
    /// Extracts `(target_workspace, is_write)` for `execute()` global E2EE & role-policy
    /// precedence symmetry (`REQ-E2EE-29`). Returns `None` for exempt commands (`Auth`,
    /// allowlisted E2EE custody/read/pairing/key-sync actions,
    /// `Workspace(pin_security_mode | detach | close | status | get)` or `attach` with explicit
    /// mode payload, and `Extended { namespace: "runtime" | "client" | "mobile", .. }` which
    /// enforce their own gates or are workspace-free control commands). Mutating `ClientCommand::E2ee`
    /// actions (`write_device_note`, `rpc_secret_send`, `agent_config`, and any unknown action)
    /// are NOT exempt and run the full E2EE + read-only write pre-gate.
    fn command_access_policy(
        &self,
        command: &ClientCommand,
    ) -> Option<(Option<WorkspaceId>, bool)> {
        let is_write = is_read_only_blocked_command(command);
        match command {
            ClientCommand::Auth { .. } => None,
            ClientCommand::E2ee {
                action,
                workspace_id,
                ..
            } => {
                if is_e2ee_control_or_read_action(action.as_str()) {
                    None
                } else {
                    Some((Some(WorkspaceId(workspace_id.0.trim().to_string())), true))
                }
            }
            ClientCommand::Workspace {
                action,
                workspace_id,
                payload,
            } => {
                if matches!(
                    action.as_str(),
                    "pin_security_mode" | "detach" | "close" | "status" | "get"
                ) || (action == "attach"
                    && (payload.get("mode").is_some() || payload.get("securityMode").is_some()))
                    || (action == "set_active" && workspace_id.is_none())
                {
                    return None;
                }
                let ws = workspace_id.clone().or_else(|| self.active_workspace());
                Some((ws, is_write))
            }
            ClientCommand::Session { workspace_id, .. }
            | ClientCommand::History { workspace_id, .. }
            | ClientCommand::Project { workspace_id, .. }
            | ClientCommand::Schedule { workspace_id, .. }
            | ClientCommand::Automation { workspace_id, .. } => {
                Some((Some(workspace_id.clone()), is_write))
            }
            ClientCommand::Machine { workspace_id, .. } => {
                let ws = workspace_id.clone().or_else(|| self.active_workspace());
                Some((ws, is_write))
            }
            ClientCommand::Extended {
                namespace,
                action,
                payload,
                ..
            } => {
                if namespace == "runtime"
                    || (matches!(namespace.as_str(), "client" | "mobile")
                        && matches!(
                            action.as_str(),
                            "capabilities" | "status" | "set_foreground_active"
                        ))
                {
                    return None;
                }
                let ws = payload_workspace_id(payload).or_else(|| self.active_workspace());
                Some((ws, is_write))
            }
        }
    }
}

pub(crate) fn payload_workspace_id(payload: &serde_json::Value) -> Option<WorkspaceId> {
    payload
        .get("workspaceId")
        .or_else(|| payload.get("workspace_id"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| WorkspaceId(s.to_string()))
}

fn is_transient_network_error(err: &PortError) -> bool {
    matches!(
        err.kind,
        PortErrorKind::Unavailable | PortErrorKind::Timeout
    ) || err.disposition.is_retryable()
}

fn is_workspace_read_only_action(action: &str) -> bool {
    matches!(
        action,
        "pin_security_mode"
            | "attach"
            | "detach"
            | "close"
            | "set_active"
            | "status"
            | "get"
            | "sync"
            | "list_sessions"
            | "list_catalog"
            | "snapshot"
            | "entitlement"
    )
}

/// Explicit allowlist of `ClientCommand::E2ee` read/lifecycle/custody/pairing/key-sync actions
/// that must remain callable by locked/guest/offline devices (`INV-1`).
///
/// Mutating workspace-content / remote-machine-RPC actions (`write_device_note`,
/// `rpc_secret_send`, `agent_config`) and any unknown action MUST NOT appear here so they default
/// fail-closed to `is_write = true`.
fn is_e2ee_control_or_read_action(action: &str) -> bool {
    matches!(
        action,
        "pin_security_mode"
            | "status"
            | "get_state"
            | "create_group"
            | "sync_ledger"
            | "sync_envelopes"
            | "pair_initiate"
            | "pair_approve"
            | "pair_complete"
            | "pair_list_pending"
            | "pair_withdraw"
            | "pair_decline"
            | "invite_member"
            | "admit_member"
            | "rotate_epoch"
            | "resume_pending_rotations"
            | "revoke_device"
            | "remove_member"
            | "list_devices"
            | "export_notification_keys"
            | "vault_create"
            | "vault_unlock"
            | "vault_add_slot"
            | "vault_remove_slot"
            | "rewrap_kek"
            | "lock"
            | "unlock"
            | "complete_pending_wipe"
            | "security_code"
    )
}

/// Fail-closed read-action allowlist for `LodyClientPort::execute()` (`INV-1`).
///
/// Returns `false` ONLY for explicitly verified pure read / workspace-free control actions.
/// Any mutating action, unlisted action, or unknown namespace defaults to `true` (write-blocked).
fn is_read_only_blocked_command(command: &ClientCommand) -> bool {
    match command {
        ClientCommand::Auth { .. } => false,
        ClientCommand::E2ee { action, .. } => !is_e2ee_control_or_read_action(action.as_str()),
        ClientCommand::Workspace { action, .. } => !is_workspace_read_only_action(action.as_str()),
        ClientCommand::Session { action, .. } => !matches!(
            action.as_str(),
            "list" | "get" | "read_meta" | "subscribe" | "watch" | "read_presence"
        ),
        ClientCommand::History { action, .. } => !matches!(
            action.as_str(),
            "read" | "read_turns" | "read_turn" | "list" | "search"
        ),
        ClientCommand::Project { action, .. } => {
            !matches!(action.as_str(), "list" | "get" | "list_local")
        }
        ClientCommand::Schedule { action, .. } => !matches!(action.as_str(), "list" | "get"),
        ClientCommand::Automation { action, .. } => {
            !matches!(action.as_str(), "list" | "get" | "list_receipts")
        }
        ClientCommand::Machine { action, .. } => !matches!(
            action.as_str(),
            "verify_access"
                | "read_agent_configs"
                | "read_acp_capabilities"
                | "list_state"
                | "read_presence"
        ),
        ClientCommand::Extended {
            namespace,
            action,
            payload,
            ..
        } => match namespace.as_str() {
            "catalog" => action != "sessions" && !is_workspace_read_only_action(action.as_str()),
            "settings" => action != "get",
            "preview" => !matches!(action.as_str(), "issue_ice_servers" | "comments_list"),
            "search" => !matches!(action.as_str(), "query" | "status"),
            "message" => action != "list",
            "client" | "mobile" => !matches!(
                action.as_str(),
                "capabilities"
                    | "status"
                    | "set_foreground_active"
                    | "diagnostics"
                    | "remote_status"
            ),
            "runtime" => match RuntimeRpcMethod::parse(action.as_str()) {
                Some(rpc) => matches!(
                    rpc.access_class(payload),
                    RuntimeRpcAccessClass::WorkspaceWrite
                ),
                None => true,
            },
            _ => true,
        },
    }
}

#[cfg(test)]
#[path = "runtime_unit_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "runtime_tests.rs"]
mod extra_tests;
