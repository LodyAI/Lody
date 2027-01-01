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
use crate::e2ee::{ClientE2eeEngine, PlaintextStubE2eeEngine};
use crate::e2ee_runtime::LoroE2eeRuntimeEngine;
use crate::error::map_client_err;
use crate::event_bus::ClientEventBus;
use crate::host_bridge::ClientHostBridge;
use crate::port::{
    CatalogEvent, ClientCommand, ClientEvent, ClientEventKind, ClientReply, ClientStartConfig,
    ClientStatus, ConnectivityMode, E2eeState, LodyClientPort, WorkspaceRolePolicy,
};
use crate::rooms::workspace_remote_config;
use crate::session_sync::{SessionSyncHub, WorkspaceSessionCoordinator};
use async_trait::async_trait;
use lody_core::{LodyControlBackend, ServerProfile, StreamsSyncUrl};
use lody_mobile_projection::{
    RUNTIME_ENGINE_NAME, RUNTIME_PROTOCOL_VERSION, RuntimeCapabilitiesResult, RuntimeEventEnvelope,
    RuntimeHelloParams, RuntimeHelloResult, RuntimePingResult, supported_methods,
};
use lody_ports::{
    ClockPort, DataPlaneRoom, E2eeAction, PortError, PortErrorKind, PortResult, WorkspaceId,
    WorkspaceSecurityMode, is_local_workspace_id,
};
use loro_repo_client::loro_repo_types::EncryptionPolicy;
use loro_repo_client::{Namespace, RepoClient};
use parking_lot::{Mutex, RwLock};
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Weak};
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
#[derive(Clone)]
pub(crate) struct AttachedWorkspace {
    /// True only once `attach_workspace` has completed end-to-end (not on `open_namespace` placeholders).
    pub(crate) attached: bool,
    /// Set once the engine remote was configured. `remote` alone turns `Attached` as soon as a
    /// namespace is opened.
    pub(crate) connected: bool,
    pub(crate) auth_registered: bool,
    pub(crate) remote: WorkspaceRemoteState,
    pub(crate) ns: Option<(WorkspaceSecurityMode, Option<String>, Namespace)>,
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
}

const DROP_NAMESPACE_MAX_ATTEMPTS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WorkspaceEvictionReason {
    Detached,
    Revoked,
}

/// Cached plaintext Streams RPC token scoped to one [`LodyClientRuntime`] instance.
#[derive(Clone)]
pub(crate) struct CachedPlaintextRpcToken {
    pub(crate) token: zeroize::Zeroizing<String>,
    pub(crate) gateway_base_url: String,
    pub(crate) bucket_id: String,
    pub(crate) expires_at_ms: u64,
}

/// Shared handles for idempotent, reentrancy-safe workspace eviction (`REQ-SYNC-07`).
#[derive(Clone)]
struct WorkspaceEvictionHandles {
    repo_client: Arc<RepoClient>,
    doc_bridge: Arc<LodyExternalDocBridge>,
    catalog_sync: Arc<CatalogSyncHub>,
    session_sync: Arc<SessionSyncHub>,
    state: Arc<Mutex<RuntimePhase>>,
    plain_reads: Arc<Mutex<Option<Arc<crate::streams_remote_rpc::plain_reads::PlainReads>>>>,
    plaintext_rpc_tokens: Arc<Mutex<BTreeMap<WorkspaceId, CachedPlaintextRpcToken>>>,
    plaintext_rpc_token_gen: Arc<AtomicU64>,
    role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
    control_backend: Arc<RwLock<Arc<dyn LodyControlBackend>>>,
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
        if let Some(engine) = e2ee_engine_for_detach {
            engine.set_content_remote_ready(workspace_id, false);
        }

        let mut invalidate_plain_reads = false;
        let search_data_dir = {
            let mut guard = self.state.lock();
            if let RuntimePhase::Running {
                start_config,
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
                Some(start_config.base_data_dir.join("native-repo").join("v1"))
            } else {
                None
            }
        };
        if invalidate_plain_reads {
            let reads = self.plain_reads.lock().clone();
            if let Some(reads) = reads {
                reads.invalidate();
            }
        }
        let _removed_policy = self.role_policies.write().remove(workspace_id);
        {
            let mut map = self.plaintext_rpc_tokens.lock();
            self.plaintext_rpc_token_gen.fetch_add(1, Ordering::AcqRel);
            map.remove(workspace_id);
        }
        let backend = Arc::clone(&self.control_backend.read());
        backend.release_streams_grant(&format!("ws:{}", workspace_id.0));
        backend.release_streams_grant(&format!("e2ee:{}", workspace_id.0));
        backend.release_streams_grant(&format!("rpc:{}", workspace_id.0));

        if let Some(ref dir) = search_data_dir {
            if reason == WorkspaceEvictionReason::Revoked {
                crate::desktop_workspace::persist_pending_text_index_drop(dir, &workspace_id.0);
                crate::desktop_workspace::persist_pending_roost_drop(dir, &workspace_id.0);
            } else {
                crate::desktop_workspace::stop_roost_search_worker(dir, &workspace_id.0);
            }
        }

        if reason == WorkspaceEvictionReason::Revoked
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let repo_client = Arc::clone(&self.repo_client);
            let ws_name = workspace_id.0.clone();
            drop(handle.spawn(async move {
                if let Some(ref dir) = search_data_dir {
                    crate::desktop_workspace::stop_and_drop_roost_search_workspace(dir, &ws_name)
                        .await;
                }
                let mut backoff_ms = 25u64;
                for attempt in 0..DROP_NAMESPACE_MAX_ATTEMPTS {
                    match repo_client.drop_namespace(&ws_name).await {
                        Ok(()) => {
                            if let Some(ref dir) = search_data_dir {
                                crate::desktop_workspace::clear_pending_text_index_drop(
                                    dir, &ws_name,
                                );
                            }
                            return;
                        }
                        Err(loro_repo_client::ClientError::Rpc(
                            loro_repo_client::loro_repo_types::RepoError::RoomNotFound(_),
                        )) => {
                            if let Some(ref dir) = search_data_dir {
                                crate::desktop_workspace::clear_pending_text_index_drop(
                                    dir, &ws_name,
                                );
                            }
                            return;
                        }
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
    pub(crate) plaintext_rpc_tokens: Arc<Mutex<BTreeMap<WorkspaceId, CachedPlaintextRpcToken>>>,
    pub(crate) plaintext_rpc_token_gen: Arc<AtomicU64>,
    pub(crate) mobile_cursor_key: std::sync::OnceLock<zeroize::Zeroizing<[u8; 32]>>,
    repo_client: Arc<RepoClient>,
    control_backend: Arc<RwLock<Arc<dyn LodyControlBackend>>>,
    host_bridge: Arc<dyn ClientHostBridge>,
    e2ee_engine: Arc<dyn ClientE2eeEngine>,
    clock: Arc<dyn ClockPort>,
    auth_provider: Arc<LodyAuthTokenProvider>,
    event_bus: Arc<ClientEventBus>,
    doc_bridge: Arc<LodyExternalDocBridge>,
    catalog_sync: Arc<CatalogSyncHub>,
    session_sync: Arc<SessionSyncHub>,
    role_policies: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceRolePolicy>>>,
    default_role_policy: Arc<RwLock<WorkspaceRolePolicy>>,
    state: Arc<Mutex<RuntimePhase>>,
    provider_auth_flows: ProviderAuthFlows,
    local_edits: broadcast::Sender<(WorkspaceId, DataPlaneRoom)>,
    /// Per-workspace locks so concurrent callers for the same workspace share one connect while
    /// different workspaces connect concurrently.
    connecting: Mutex<HashMap<WorkspaceId, Weak<tokio::sync::Mutex<()>>>>,
    cached_engine_info: tokio::sync::OnceCell<loro_repo_client::loro_repo_types::EngineIdentity>,
}

const LOCAL_EDITS_CAPACITY: usize = 256;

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
        let role_policies = Arc::new(RwLock::new(BTreeMap::new()));
        let default_role_policy = Arc::new(RwLock::new(WorkspaceRolePolicy::ReadWrite));
        let doc_bridge = Arc::new(LodyExternalDocBridge::new(
            Arc::clone(&repo_client),
            Arc::clone(&e2ee_engine),
            Arc::clone(&event_bus),
            Arc::clone(&role_policies),
            Arc::clone(&default_role_policy),
        ));
        let catalog_sync = Arc::new(CatalogSyncHub::new(
            Arc::clone(&repo_client),
            Arc::clone(&clock),
            Arc::clone(&event_bus),
        ));
        let session_sync = Arc::new(SessionSyncHub::new(
            Arc::clone(&clock),
            Arc::clone(&event_bus),
            Arc::clone(&e2ee_engine),
            Arc::clone(&role_policies),
            Arc::clone(&default_role_policy),
        ));
        let plain_reads = Arc::new(Mutex::new(None));
        let plaintext_rpc_tokens = Arc::new(Mutex::new(BTreeMap::new()));
        let plaintext_rpc_token_gen = Arc::new(AtomicU64::new(0));
        let state = Arc::new(Mutex::new(RuntimePhase::Stopped));
        let control_backend = Arc::new(RwLock::new(control_backend));
        let eviction = WorkspaceEvictionHandles {
            repo_client: Arc::clone(&repo_client),
            doc_bridge: Arc::clone(&doc_bridge),
            catalog_sync: Arc::clone(&catalog_sync),
            session_sync: Arc::clone(&session_sync),
            state: Arc::clone(&state),
            plain_reads: Arc::clone(&plain_reads),
            plaintext_rpc_tokens: Arc::clone(&plaintext_rpc_tokens),
            plaintext_rpc_token_gen: Arc::clone(&plaintext_rpc_token_gen),
            role_policies: Arc::clone(&role_policies),
            control_backend: Arc::clone(&control_backend),
        };
        let bus_for_e2ee_v1 = Arc::clone(&event_bus);
        let session_sync_v1 = Arc::clone(&session_sync);
        let eviction_v1 = eviction.clone();
        let e2ee_engine_v1 = Arc::clone(&e2ee_engine);
        let session_sync_pre_logout = Arc::clone(&session_sync);
        let plaintext_tokens_pre_logout = Arc::clone(&plaintext_rpc_tokens);
        let plaintext_token_gen_pre_logout = Arc::clone(&plaintext_rpc_token_gen);
        e2ee_engine.attach_pre_logout_hook(Arc::new(move || {
            session_sync_pre_logout.halt_all_for_logout();
            let mut map = plaintext_tokens_pre_logout.lock();
            plaintext_token_gen_pre_logout.fetch_add(1, Ordering::AcqRel);
            map.clear();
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
            plaintext_rpc_tokens,
            plaintext_rpc_token_gen,
            mobile_cursor_key: std::sync::OnceLock::new(),
            repo_client,
            control_backend,
            host_bridge,
            e2ee_engine,
            clock,
            auth_provider,
            event_bus,
            doc_bridge,
            catalog_sync,
            session_sync,
            role_policies,
            default_role_policy,
            state,
            provider_auth_flows: Arc::default(),
            local_edits: broadcast::channel(LOCAL_EDITS_CAPACITY).0,
            connecting: Mutex::new(HashMap::new()),
            cached_engine_info: tokio::sync::OnceCell::new(),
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
            repo_client: Arc::clone(&self.repo_client),
            doc_bridge: Arc::clone(&self.doc_bridge),
            catalog_sync: Arc::clone(&self.catalog_sync),
            session_sync: Arc::clone(&self.session_sync),
            state: Arc::clone(&self.state),
            plain_reads: Arc::clone(&self.plain_reads),
            plaintext_rpc_tokens: Arc::clone(&self.plaintext_rpc_tokens),
            plaintext_rpc_token_gen: Arc::clone(&self.plaintext_rpc_token_gen),
            role_policies: Arc::clone(&self.role_policies),
            control_backend: Arc::clone(&self.control_backend),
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

    /// Returns whether `workspace_id` has completed attachment in this running runtime.
    pub fn is_workspace_attached(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            &*self.state.lock(),
            RuntimePhase::Running { workspaces, .. }
                if workspaces.get(workspace_id).is_some_and(|w| w.attached)
        )
    }

    /// Returns all currently attached workspace IDs in deterministic sorted order.
    pub fn attached_workspaces(&self) -> Vec<WorkspaceId> {
        match &*self.state.lock() {
            RuntimePhase::Stopped => Vec::new(),
            RuntimePhase::Running { workspaces, .. } => workspaces
                .iter()
                .filter(|(_, w)| w.attached)
                .map(|(ws, _)| ws.clone())
                .collect(),
        }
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
                    session_input_protocol: 1,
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
                            if !matches!(
                                other,
                                "sendTurn"
                                    | "manageMessageQueue"
                                    | "editSession"
                                    | "createSession"
                                    | "createTab"
                            ) {
                                if let Some(ref ws) = effective_workspace {
                                    crate::rpc::roost_access::pregate_workspace_write(self, ws)
                                        .await?;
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

    /// Returns the engine identity cached after the first successful RPC. Errors are never
    /// cached so callers retain exact error semantics and transient failures remain retryable.
    pub(crate) async fn cached_engine_info(
        &self,
    ) -> Result<&loro_repo_client::loro_repo_types::EngineIdentity, loro_repo_client::ClientError>
    {
        self.cached_engine_info
            .get_or_try_init(|| self.repo_client.engine_info())
            .await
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

    pub(crate) fn control_backend(&self) -> Arc<dyn LodyControlBackend> {
        Arc::clone(&self.control_backend.read())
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

    pub(crate) fn scoped_data_dir(&self) -> Option<std::path::PathBuf> {
        match &*self.state.lock() {
            RuntimePhase::Running { start_config, .. } => Some(
                start_config
                    .server_profile
                    .scoped_data_dir(&start_config.base_data_dir),
            ),
            RuntimePhase::Stopped => None,
        }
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

    pub(crate) fn is_local_only_workspace(&self, workspace_id: &WorkspaceId) -> bool {
        if self.is_workspace_e2ee(workspace_id) {
            return false;
        }
        is_local_workspace_id(&workspace_id.0)
            || !self
                .control_backend()
                .profile()
                .supports(lody_ports::PlatformCapability::CloudSync)
    }

    pub(crate) async fn resolved_user_id(&self) -> Option<String> {
        let backend = self.control_backend();
        match backend.auth_and_access().current_user_id().await {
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
        if is_local_workspace_id(&workspace_id.0) {
            return false;
        }
        let guard = self.state.lock();
        match &*guard {
            RuntimePhase::Running {
                connectivity,
                workspaces,
                ..
            } => {
                connectivity.streams_sync_url().is_some()
                    && !matches!(
                        workspaces.get(workspace_id).map(|w| w.remote),
                        Some(WorkspaceRemoteState::Degraded)
                    )
            }
            RuntimePhase::Stopped => false,
        }
    }

    /// A desktop writer already has a connected, authorized workspace. Start
    /// its write coordinators without reattaching the workspace, which would
    /// invalidate every open window's authority during the first submission.
    pub(crate) async fn connected_write_context(
        &self,
        ws: &WorkspaceId,
        owner: &str,
    ) -> PortResult<(
        Namespace,
        Arc<WorkspaceCatalogCoordinator>,
        Arc<WorkspaceSessionCoordinator>,
    )> {
        let denied = || PortError::new(PortErrorKind::Forbidden, "cloud_write_scope_changed");
        let backend = self.control_backend();
        let mode = self.enforce_workspace_gate(ws).await?;
        let user = backend.auth_and_access().current_user_id().await?;
        if user.as_ref().map(|id| id.0.as_str()) != Some(owner)
            || !Arc::ptr_eq(&backend, &self.control_backend())
            || self.e2ee_engine.workspace_security_mode(ws) != mode
            || !self.remote_configured_for(ws)
            || self.workspace_read_only_for(ws)
            || self.is_workspace_receive_halted(ws)
        {
            return Err(denied());
        }
        let ns = match &*self.state.lock() {
            RuntimePhase::Running { workspaces, .. } => workspaces
                .get(ws)
                .filter(|w| w.connected && w.remote == WorkspaceRemoteState::Attached)
                .and_then(|w| w.ns.as_ref())
                .filter(|(pin, remote, ns)| {
                    pin == &mode && remote.is_some() && !ns.is_receive_halted()
                })
                .map(|(_, _, ns)| ns.clone()),
            RuntimePhase::Stopped => None,
        }
        .ok_or_else(denied)?;
        let catalog = self.catalog_sync.attach_workspace(ws, ns.clone(), true);
        catalog.set_scope_context(user.map(|id| id.0), self.workspace_read_only_for(ws));
        let sessions =
            self.session_sync
                .ensure_workspace(ws, ns.clone(), Some(catalog.clone()), true);
        Ok((ns, catalog, sessions))
    }

    pub(crate) async fn ensure_s1_workspace(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<(WorkspaceId, Namespace, Arc<WorkspaceCatalogCoordinator>)> {
        if let Some(coord) = self.catalog_sync.get_workspace(workspace_id) {
            let ns = self.open_namespace(workspace_id).await?;
            let (ns, promoted_coord) = self.try_promote_degraded_remote(workspace_id, ns).await?;
            return Ok((workspace_id.clone(), ns, promoted_coord.unwrap_or(coord)));
        }
        drop(self.attach_workspace(workspace_id, None).await?);
        let ns = self.open_namespace(workspace_id).await?;
        let remote_configured = self.remote_configured_for(workspace_id);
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
        let remote_configured = self.remote_configured_for(&ws);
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

    /// Returns `true` only when `workspace_id` has completed attachment in this running online
    /// runtime (`!read_only_offline`, `catalog_sync` attached, and `workspaces.get(ws).ns.is_some()`),
    /// so local outbox probes never cold-open unattached/failed-attach namespaces or wake
    /// `RepoEngine` background push loops.
    pub(crate) fn is_workspace_attached_for_local_probe(&self, workspace_id: &WorkspaceId) -> bool {
        if self.catalog_sync.get_workspace(workspace_id).is_none() {
            return false;
        }
        let guard = self.state.lock();
        match &*guard {
            RuntimePhase::Running {
                connectivity,
                workspaces,
                ..
            } => {
                !connectivity.is_offline()
                    && workspaces.get(workspace_id).is_some_and(|w| w.ns.is_some())
            }
            RuntimePhase::Stopped => false,
        }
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

    /// Returns `true` while the runtime is in [`RuntimePhase::Running`].
    pub(crate) fn is_running(&self) -> bool {
        self.state.lock().is_running()
    }

    pub(crate) fn base_data_dir(&self) -> Option<std::path::PathBuf> {
        match &*self.state.lock() {
            RuntimePhase::Running { start_config, .. } => Some(start_config.base_data_dir.clone()),
            RuntimePhase::Stopped => None,
        }
    }

    pub(crate) fn clear_plaintext_rpc_tokens(&self) {
        let mut map = self.plaintext_rpc_tokens.lock();
        self.plaintext_rpc_token_gen.fetch_add(1, Ordering::AcqRel);
        map.clear();
    }

    /// Synchronously tears down local sync tasks and caches on an unpublished `LodyClientRuntime`
    /// whose `start()` was canceled or failed before publication, without wiping shared host
    /// at-rest key rings that a newer start generation may already be using.
    pub fn abort_unpublished_start(&self) {
        let prev = std::mem::replace(&mut *self.state.lock(), RuntimePhase::Stopped);
        if let RuntimePhase::Running { ref workspaces, .. } = prev {
            let backend = self.control_backend();
            for ws in workspaces.keys() {
                backend.release_streams_grant(&format!("ws:{}", ws.0));
                backend.release_streams_grant(&format!("e2ee:{}", ws.0));
                backend.release_streams_grant(&format!("rpc:{}", ws.0));
            }
        }
        self.close_plain_reads();
        self.clear_plaintext_rpc_tokens();
        self.e2ee_engine.clear_content_remotes();
        self.session_sync.stop_all();
        self.catalog_sync.stop_all();
        self.doc_bridge.close_all();
        self.doc_bridge.set_active_workspace(None);
        drop(prev);
    }

    /// Queries native `loro-repo-client` `Namespace::is_receive_halted()` across live workspace
    /// handles (`session_sync` and `AttachedWorkspace.ns`) with zero shadow state.
    pub(crate) fn is_workspace_receive_halted(&self, workspace_id: &WorkspaceId) -> bool {
        if self.session_sync.is_workspace_receive_halted(workspace_id) {
            return true;
        }
        let guard = self.state.lock();
        matches!(
            &*guard,
            RuntimePhase::Running { workspaces, .. }
                if workspaces
                    .get(workspace_id)
                    .and_then(|w| w.ns.as_ref())
                    .is_some_and(|(_, _, ns)| ns.is_receive_halted())
        )
    }

    /// Returns the effective `NamespaceConfig.remote` ID for `workspace_id`,
    /// omitting the remote until attached cleanly (or while degraded offline).
    pub fn effective_remote_id_for(&self, workspace_id: &WorkspaceId) -> Option<String> {
        let guard = self.state.lock();
        let RuntimePhase::Running {
            connectivity,
            workspaces,
            ..
        } = &*guard
        else {
            return None;
        };
        if connectivity.is_offline()
            || !matches!(
                workspaces.get(workspace_id).map(|w| w.remote),
                Some(WorkspaceRemoteState::Attached)
            )
        {
            return None;
        }
        connectivity
            .streams_sync_url()
            .map(|_| DEFAULT_REMOTE_ID.to_string())
    }

    /// Opens a [`Namespace`] after passing the mandatory E2EE anti-downgrade gate,
    /// reusing the attached workspace's live handle when `(security_mode, remote_id)` match
    /// and lazily registering the [`LodyAuthTokenProvider`] when online.
    pub(crate) async fn open_namespace(&self, workspace_id: &WorkspaceId) -> PortResult<Namespace> {
        let mode = self.enforce_workspace_gate(workspace_id).await?;
        let mut inserted_placeholder = false;
        let ns = {
            let mut desired_remote = self.effective_remote_id_for(workspace_id);
            let mut attempts = 0u8;
            loop {
                attempts += 1;
                let (reused_ns, prev_halted) = {
                    let guard = self.state.lock();
                    match &*guard {
                        RuntimePhase::Running { workspaces, .. } => {
                            match workspaces.get(workspace_id).and_then(|w| w.ns.as_ref()) {
                                Some((cached_mode, cached_remote, cached_ns))
                                    if cached_mode == &mode && cached_remote == &desired_remote =>
                                {
                                    (Some(cached_ns.clone()), false)
                                }
                                Some((_, _, cached_ns)) => (None, cached_ns.is_receive_halted()),
                                None => (None, false),
                            }
                        }
                        RuntimePhase::Stopped => (None, false),
                    }
                };
                if let Some(existing) = reused_ns {
                    break existing;
                }

                let fresh = crate::util::open_guarded_namespace(
                    &self.repo_client,
                    workspace_id,
                    &mode,
                    desired_remote.clone(),
                )?;
                let mut replaced = None;
                let mut retry_with_remote: Option<Option<String>> = None;
                let resolved = {
                    let mut guard = self.state.lock();
                    if let RuntimePhase::Running {
                        connectivity,
                        workspaces,
                        ..
                    } = &mut *guard
                    {
                        let existing_remote = workspaces.get(workspace_id).map(|w| w.remote);
                        let current_desired_remote = if connectivity.is_offline()
                            || !matches!(existing_remote, Some(WorkspaceRemoteState::Attached))
                        {
                            None
                        } else {
                            connectivity
                                .streams_sync_url()
                                .map(|_| DEFAULT_REMOTE_ID.to_string())
                        };
                        if let Some((cached_mode, cached_remote, cached_ns)) =
                            workspaces.get(workspace_id).and_then(|w| w.ns.as_ref())
                            && cached_mode == &mode
                            && cached_remote == &current_desired_remote
                        {
                            Some(cached_ns.clone())
                        } else if current_desired_remote != desired_remote {
                            if attempts < 4 {
                                retry_with_remote = Some(current_desired_remote);
                                None
                            } else {
                                if prev_halted
                                    || workspaces
                                        .get(workspace_id)
                                        .and_then(|w| w.ns.as_ref())
                                        .is_some_and(|(_, _, cur)| cur.is_receive_halted())
                                    || self.session_sync.is_workspace_receive_halted(workspace_id)
                                {
                                    fresh.set_receive_halted(true);
                                }
                                Some(fresh)
                            }
                        } else {
                            let existed = workspaces.contains_key(workspace_id);
                            let entry = workspaces.entry(workspace_id.clone()).or_insert(
                                AttachedWorkspace {
                                    attached: false,
                                    connected: false,
                                    auth_registered: false,
                                    remote: WorkspaceRemoteState::OfflineLocalOnly,
                                    ns: None,
                                },
                            );
                            if !existed {
                                inserted_placeholder = true;
                            }
                            if prev_halted
                                || entry
                                    .ns
                                    .as_ref()
                                    .is_some_and(|(_, _, cur)| cur.is_receive_halted())
                                || self.session_sync.is_workspace_receive_halted(workspace_id)
                            {
                                fresh.set_receive_halted(true);
                            }
                            replaced = entry.ns.replace((
                                mode.clone(),
                                desired_remote.clone(),
                                fresh.clone(),
                            ));
                            Some(fresh)
                        }
                    } else {
                        if prev_halted
                            || self.session_sync.is_workspace_receive_halted(workspace_id)
                        {
                            fresh.set_receive_halted(true);
                        }
                        Some(fresh)
                    }
                };
                drop(replaced);
                if let Some(next_remote) = retry_with_remote {
                    desired_remote = next_remote;
                    continue;
                }
                if let Some(chosen) = resolved {
                    break chosen;
                }
            }
        };

        let should_register_auth = {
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
                    WorkspaceRemoteState::Attached
                };
                workspaces
                    .entry(workspace_id.clone())
                    .and_modify(|w| {
                        w.auth_registered = true;
                        if inserted_placeholder
                            && w.remote == WorkspaceRemoteState::OfflineLocalOnly
                        {
                            w.remote = default_remote;
                        }
                    })
                    .or_insert(AttachedWorkspace {
                        attached: false,
                        connected: false,
                        auth_registered: true,
                        remote: default_remote,
                        ns: None,
                    });
            }
        }
        Ok(ns)
    }

    async fn configure_workspace_remote(
        &self,
        workspace_id: &WorkspaceId,
        ns: &Namespace,
        security_mode: &WorkspaceSecurityMode,
        profile: &ServerProfile,
        configured_sync_url: &StreamsSyncUrl,
    ) -> PortResult<bool> {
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
            let backend = self.control_backend();
            match host_token {
                Some(ref host_tok) => backend
                    .streams_tokens()
                    .mint_streams_sync_token_with_host_auth(workspace_id, host_tok)
                    .await
                    .map(|tok| (tok, Some(host_tok.as_str()))),
                None => backend
                    .streams_tokens()
                    .mint_streams_sync_token(workspace_id)
                    .await
                    .map(|tok| (tok, None)),
            }
        };
        let (sync_url, auth_token, shard_host_suffix) = match minted {
            Ok((tok, host_tok_opt)) => {
                // Token-minted `gatewayBaseUrl` is authoritative; `configured_sync_url`
                // may only be a fallback control-API origin when no Streams URL env is set.
                let minted_url = tok.sync_url.trim();
                let url = if !minted_url.is_empty() {
                    minted_url.to_string()
                } else {
                    configured_sync_url.as_str().to_string()
                };
                let token = tok.token.trim().to_string();
                let valid = !token.is_empty() && host_tok_opt.is_none_or(|ht| ht != token);
                let owner_prefix =
                    if matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. }) {
                        "e2ee"
                    } else {
                        "ws"
                    };
                self.control_backend()
                    .observe_streams_grant(&format!("{owner_prefix}:{}", workspace_id.0), &tok);
                (url, valid.then_some(token), tok.shard_host_suffix)
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %workspace_id.0,
                    error = %err,
                    "failed to mint streams sync token during attach_workspace; deferring to AuthTokenProvider"
                );
                (configured_sync_url.as_str().to_string(), None, None)
            }
        };
        ns.configure_remote(workspace_remote_config(
            workspace_id,
            security_mode,
            sync_url,
            auth_token,
            shard_host_suffix.as_deref(),
        )?)
        .await
        .map_err(map_client_err)?;
        Ok(true)
    }

    async fn try_promote_degraded_remote(
        &self,
        workspace_id: &WorkspaceId,
        ns: Namespace,
    ) -> PortResult<(Namespace, Option<Arc<WorkspaceCatalogCoordinator>>)> {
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
            return Ok((ns, None));
        }
        let remote_target = self.state.lock().remote_target();
        let Some((ref profile, ref sync_url)) = remote_target else {
            if let RuntimePhase::Running { workspaces, .. } = &mut *self.state.lock()
                && let Some(entry) = workspaces.get_mut(workspace_id)
            {
                entry.remote = WorkspaceRemoteState::OfflineLocalOnly;
            }
            return Ok((ns, None));
        };
        let security_mode = self.enforce_workspace_gate(workspace_id).await?;
        let ready = self
            .configure_workspace_remote(workspace_id, &ns, &security_mode, profile, sync_url)
            .await?;
        if ready {
            if let RuntimePhase::Running { workspaces, .. } = &mut *self.state.lock() {
                workspaces
                    .entry(workspace_id.clone())
                    .and_modify(|w| w.remote = WorkspaceRemoteState::Attached)
                    .or_insert(AttachedWorkspace {
                        attached: true,
                        connected: true,
                        auth_registered: false,
                        remote: WorkspaceRemoteState::Attached,
                        ns: None,
                    });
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
                Some(Arc::clone(&cat_coord)),
                true,
            ));
            return Ok((promoted_ns, Some(cat_coord)));
        }
        Ok((ns, None))
    }

    /// Reports a user edit made in this process. The daemon that shares the engine cannot tell it
    /// from its own commits, which carry the same origin.
    pub(crate) fn note_local_edit(&self, workspace_id: &WorkspaceId, room: DataPlaneRoom) {
        drop(self.local_edits.send((workspace_id.clone(), room)));
    }

    pub(crate) fn local_edits(&self) -> broadcast::Receiver<(WorkspaceId, DataPlaneRoom)> {
        self.local_edits.subscribe()
    }

    pub(crate) fn workspace_remote_attached(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            &*self.state.lock(),
            RuntimePhase::Running { workspaces, .. }
                if workspaces
                    .get(workspace_id)
                    .is_some_and(|w| w.connected && w.remote == WorkspaceRemoteState::Attached)
        )
    }

    /// Whether connecting the workspace again could change anything. A local one never has a remote.
    fn workspace_settled(&self, workspace_id: &WorkspaceId) -> bool {
        self.workspace_remote_attached(workspace_id)
            || (is_local_workspace_id(&workspace_id.0) && self.is_workspace_connected(workspace_id))
    }

    /// True once the workspace is open on this device, with or without a reachable remote.
    pub(crate) fn is_workspace_connected(&self, workspace_id: &WorkspaceId) -> bool {
        matches!(
            &*self.state.lock(),
            RuntimePhase::Running { workspaces, .. }
                if workspaces.get(workspace_id).is_some_and(|w| w.connected)
        )
    }

    fn workspace_connect_lock(&self, workspace_id: &WorkspaceId) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self.connecting.lock();
        locks.retain(|_, weak| weak.strong_count() > 0);
        if let Some(existing) = locks.get(workspace_id).and_then(Weak::upgrade) {
            return existing;
        }
        let lock = Arc::new(tokio::sync::Mutex::new(()));
        locks.insert(workspace_id.clone(), Arc::downgrade(&lock));
        lock
    }

    /// Connects the workspace unless its remote already is. Windows and the daemon share the
    /// result, and one that failed to reach the remote is retried by the next caller.
    pub(crate) async fn ensure_workspace_connected(
        &self,
        workspace_id: &WorkspaceId,
        known_mode: Option<WorkspaceSecurityMode>,
    ) -> PortResult<()> {
        if self.workspace_settled(workspace_id) {
            return Ok(());
        }
        let lock = self.workspace_connect_lock(workspace_id);
        let _connecting = lock.lock().await;
        if self.workspace_settled(workspace_id) {
            return Ok(());
        }
        if known_mode.is_none() {
            self.e2ee_engine.resolve_unknown_mode(workspace_id).await?;
        }
        drop(self.connect_workspace(workspace_id, known_mode).await?);
        Ok(())
    }

    /// Connects the workspace's engine namespace to its remote without starting the catalog and
    /// session projections, which only a mobile UI reads.
    pub(crate) async fn connect_workspace(
        &self,
        workspace_id: &WorkspaceId,
        maybe_mode: Option<WorkspaceSecurityMode>,
    ) -> PortResult<(WorkspaceSecurityMode, Namespace, WorkspaceRemoteState)> {
        if let Some(ref mode) = maybe_mode {
            self.pin_workspace_mode(workspace_id, mode)?;
        }
        let security_mode = self.enforce_workspace_gate(workspace_id).await?;
        let ns = self.open_namespace(workspace_id).await?;
        let local = is_local_workspace_id(&workspace_id.0);
        // Signing in must not give a local workspace a remote.
        let remote_target = (!local)
            .then(|| self.state.lock().remote_target())
            .flatten();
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
        if let RuntimePhase::Running { workspaces, .. } = &mut *self.state.lock() {
            workspaces
                .entry(workspace_id.clone())
                .and_modify(|w| {
                    w.remote = remote_state;
                    w.connected = true;
                })
                .or_insert(AttachedWorkspace {
                    attached: false,
                    connected: true,
                    auth_registered: false,
                    remote: remote_state,
                    ns: None,
                });
        }
        let remote_configured = remote_state == WorkspaceRemoteState::Attached;
        self.doc_bridge.set_workspace_remote_degraded(
            workspace_id,
            local || remote_state == WorkspaceRemoteState::Degraded,
        );
        let ns = if remote_state != WorkspaceRemoteState::OfflineLocalOnly {
            self.open_namespace(workspace_id).await?
        } else {
            ns
        };
        self.e2ee_engine.set_content_remote_ready(
            workspace_id,
            remote_configured && matches!(security_mode, WorkspaceSecurityMode::Encrypted { .. }),
        );
        Ok((security_mode, ns, remote_state))
    }

    pub(crate) async fn attach_workspace(
        &self,
        workspace_id: &WorkspaceId,
        maybe_mode: Option<WorkspaceSecurityMode>,
    ) -> PortResult<WorkspaceSecurityMode> {
        let (security_mode, ns, remote_state) =
            self.connect_workspace(workspace_id, maybe_mode).await?;
        let remote_configured = remote_state == WorkspaceRemoteState::Attached;
        drop(
            self.event_bus
                .emit(ClientEventKind::Catalog(CatalogEvent::WorkspaceAttached {
                    workspace_id: workspace_id.clone(),
                    security_mode: security_mode.clone(),
                })),
        );
        let cat_coord =
            self.catalog_sync
                .attach_workspace(workspace_id, ns.clone(), remote_configured);
        cat_coord.set_scope_context(
            self.resolved_user_id().await,
            self.workspace_read_only_for(workspace_id),
        );
        drop(self.session_sync.ensure_workspace(
            workspace_id,
            ns,
            Some(cat_coord),
            remote_configured,
        ));
        if let RuntimePhase::Running { workspaces, .. } = &mut *self.state.lock() {
            workspaces
                .entry(workspace_id.clone())
                .and_modify(|w| w.attached = true)
                .or_insert(AttachedWorkspace {
                    attached: true,
                    connected: false,
                    auth_registered: false,
                    remote: remote_state,
                    ns: None,
                });
        }
        Ok(security_mode)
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
    fn open_desktop_window(
        self: Arc<Self>,
        sink: crate::desktop_workspace::DesktopEventSink,
    ) -> Option<Arc<crate::desktop_workspace::DesktopWindow>> {
        Some(Arc::new(crate::desktop_workspace::DesktopWindow::new(
            self, sink,
        )))
    }

    async fn start(&self, config: ClientStartConfig) -> PortResult<()> {
        config.server_profile.validate()?;
        let connectivity = config.connectivity_mode()?;
        let scoped_dir = config.server_profile.scoped_data_dir(&config.base_data_dir);
        self.e2ee_engine.set_legacy_ts_data_dir(&scoped_dir);
        self.e2ee_engine.set_pin_store_dir(&scoped_dir)?;
        self.auth_provider
            .set_server_id(config.server_profile.server_id.clone());

        *self.state.lock() = RuntimePhase::Running {
            foreground_active: true,
            connectivity: connectivity.clone(),
            start_config: Box::new(config.clone()),
            active_workspace: config.initial_workspace_id.clone(),
            workspaces: BTreeMap::new(),
            title_gen_cancels: BTreeMap::new(),
        };
        self.clear_plaintext_rpc_tokens();
        self.e2ee_engine.clear_content_remotes();
        self.session_sync.stop_all();
        self.catalog_sync.stop_all();
        self.doc_bridge.close_all();

        let remote_id = connectivity
            .streams_sync_url()
            .map(|_| DEFAULT_REMOTE_ID.to_string());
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
        let prev = std::mem::replace(&mut *self.state.lock(), RuntimePhase::Stopped);
        if let RuntimePhase::Running { ref workspaces, .. } = prev {
            let backend = self.control_backend();
            for ws in workspaces.keys() {
                backend.release_streams_grant(&format!("ws:{}", ws.0));
                backend.release_streams_grant(&format!("e2ee:{}", ws.0));
                backend.release_streams_grant(&format!("rpc:{}", ws.0));
            }
        }
        self.close_plain_reads();
        self.clear_plaintext_rpc_tokens();
        let was_started = prev.is_running();
        self.e2ee_engine.clear_content_remotes();
        self.session_sync.stop_all();
        self.catalog_sync.stop_all();
        self.doc_bridge.close_all();
        self.doc_bridge.set_active_workspace(None);
        drop(prev);
        self.e2ee_engine.clear_runtime_secrets().await;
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
                    crate::rpc::roost_access::pregate_workspace_write(self, ws).await?;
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
                if E2eeAction::parse_wire(action.as_str())
                    .is_some_and(is_e2ee_workspace_gate_exempt)
                {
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

/// Exhaustive gate exemption classification for [`E2eeAction`] (`INV-1`).
///
/// Read/lifecycle/custody/pairing/key-sync actions stay callable by locked/guest/offline devices.
/// Mutating workspace-content / remote-machine-RPC actions (`write_device_note`,
/// `rpc_secret_send`, `agent_config`) and any unknown wire action fail closed (`is_write = true`).
fn is_e2ee_workspace_gate_exempt(action: E2eeAction) -> bool {
    match action {
        E2eeAction::PinSecurityMode
        | E2eeAction::Status
        | E2eeAction::GetState
        | E2eeAction::CreateGroup
        | E2eeAction::SyncLedger
        | E2eeAction::SyncEnvelopes
        | E2eeAction::PairInitiate
        | E2eeAction::PairApprove
        | E2eeAction::PairComplete
        | E2eeAction::PairListPending
        | E2eeAction::PairWithdraw
        | E2eeAction::PairDecline
        | E2eeAction::InviteMember
        | E2eeAction::AdmitMember
        | E2eeAction::RotateEpoch
        | E2eeAction::ResumePendingRotations
        | E2eeAction::RevokeDevice
        | E2eeAction::RemoveMember
        | E2eeAction::ListDevices
        | E2eeAction::ExportNotificationKeys
        | E2eeAction::VaultCreate
        | E2eeAction::VaultUnlock
        | E2eeAction::VaultAddSlot
        | E2eeAction::VaultRemoveSlot
        | E2eeAction::RewrapKek
        | E2eeAction::Lock
        | E2eeAction::Unlock
        | E2eeAction::CompletePendingWipe
        | E2eeAction::ResetRevokedIdentity
        | E2eeAction::SecurityCode
        | E2eeAction::DesktopPrepareCreation
        | E2eeAction::DesktopRecordCreated
        | E2eeAction::DesktopOpen
        | E2eeAction::DesktopClose
        | E2eeAction::DesktopStatus
        | E2eeAction::DesktopRefresh
        | E2eeAction::DesktopReadIdentity
        | E2eeAction::DesktopUpgradeHalt
        | E2eeAction::DesktopIngestLedgerRecords
        | E2eeAction::DesktopLedgerView
        | E2eeAction::DesktopResetIdentity
        | E2eeAction::DesktopContentStreamsToken
        | E2eeAction::DesktopPrivate
        | E2eeAction::DesktopSeal
        | E2eeAction::DesktopOpenContent
        | E2eeAction::DesktopPrepareDispatch
        | E2eeAction::DesktopAcceptDispatchResponse
        | E2eeAction::DesktopPrepareFeatureRpc
        | E2eeAction::DesktopAcceptFeatureRpcResponse
        | E2eeAction::DesktopSignPermissionResponse
        | E2eeAction::DesktopSignScheduleDeclaration
        | E2eeAction::DesktopSignForkClaimResolution
        | E2eeAction::DesktopPrepareLocalAgent
        | E2eeAction::DesktopAdmitLocalAgent
        | E2eeAction::DesktopResetLocalAgent
        | E2eeAction::DesktopRequestAccountPairing
        | E2eeAction::DesktopAccountPairingRequest
        | E2eeAction::DesktopCancelAccountPairing
        | E2eeAction::DesktopAccountPairingCode
        | E2eeAction::DesktopInspectAccountPairing
        | E2eeAction::DesktopApproveAccountPairing
        | E2eeAction::DesktopDeclineAccountPairing
        | E2eeAction::DesktopManagementState
        | E2eeAction::DesktopUpdateKeys
        | E2eeAction::DesktopRevokeDevice
        | E2eeAction::DesktopRevokeDeviceAndRotate
        | E2eeAction::DesktopCreateMemberInvitation
        | E2eeAction::DesktopRevokeMemberInvitation
        | E2eeAction::DesktopPrepareMemberJoin
        | E2eeAction::DesktopClaimMemberJoin
        | E2eeAction::DesktopPendingMemberJoin
        | E2eeAction::DesktopCancelPendingMemberJoin
        | E2eeAction::DesktopMemberJoinRequests
        | E2eeAction::DesktopApproveMemberJoin
        | E2eeAction::DesktopRejectMemberJoin
        | E2eeAction::DesktopMemberKeyDeliveries
        | E2eeAction::DesktopRetryMemberKeyDelivery
        | E2eeAction::DesktopRemoveMember
        | E2eeAction::DesktopSetMemberRole
        | E2eeAction::DesktopTransferOwnership
        | E2eeAction::DesktopRecoveryReplacementPlan
        | E2eeAction::DesktopRecentAccountSecurityEvents
        | E2eeAction::DesktopRecoveryPasskeyAvailable
        | E2eeAction::DesktopRecoveryPasskeyDefaultLabel
        | E2eeAction::DesktopCreateRecoveryVault
        | E2eeAction::DesktopSaveRecoveryVaultFile
        | E2eeAction::DesktopSetRecoveryPassword
        | E2eeAction::DesktopRemoveRecoveryPassword
        | E2eeAction::DesktopSetupWorkspaceRecovery
        | E2eeAction::DesktopSetupRecoveryForWorkspaces
        | E2eeAction::DesktopListRecoveryPasskeys
        | E2eeAction::DesktopAddRecoveryPasskey
        | E2eeAction::DesktopRemoveRecoveryPasskey
        | E2eeAction::DesktopBeginRecoveryReplacement
        | E2eeAction::DesktopReplaceRecoveryVault
        | E2eeAction::DesktopContinueRecoveryReplacement
        | E2eeAction::DesktopAbandonRecoveryReplacement
        | E2eeAction::DesktopInspectRecoveryFile
        | E2eeAction::DesktopRestoreFromRecoveryFile
        | E2eeAction::DesktopReadMachineSharing
        | E2eeAction::DesktopUpdateMachineSharing
        | E2eeAction::DesktopBeginRemoteMachinePairing
        | E2eeAction::DesktopInspectRemoteMachinePairing
        | E2eeAction::DesktopApproveRemoteMachinePairing
        | E2eeAction::DesktopCancelRemoteMachinePairing => true,
        E2eeAction::WriteDeviceNote | E2eeAction::RpcSecretSend | E2eeAction::AgentConfig => false,
    }
}

/// Fail-closed read-action allowlist for `LodyClientPort::execute()` (`INV-1`).
///
/// Returns `false` ONLY for explicitly verified pure read / workspace-free control actions.
/// Any mutating action, unlisted action, or unknown namespace defaults to `true` (write-blocked).
fn is_read_only_blocked_command(command: &ClientCommand) -> bool {
    match command {
        ClientCommand::Auth { .. } => false,
        ClientCommand::E2ee { action, .. } => {
            !E2eeAction::parse_wire(action.as_str()).is_some_and(is_e2ee_workspace_gate_exempt)
        }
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
mod tests {
    use super::*;
    use crate::host_bridge::ClientHostBridge;
    use lody_core::{
        AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, ServerId, StreamsTokenPort,
        WellKnownDiscoveryDoc,
    };
    use lody_ports::{
        MachineAccessCheck, MachineAccessDecision, StreamsSyncToken, UserId, VirtualClock,
    };
    use loro_repo_client::{ClientOptions, FramedStreamTransport};
    use serde_json::json;
    use tokio::io::duplex;

    struct DummyBackend {
        profile: ServerProfile,
    }

    #[async_trait]
    impl AuthAndAccessPort for DummyBackend {
        async fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }

        async fn verify_delegated_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }

        async fn register_machine(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &lody_ports::MachineId,
        ) -> PortResult<()> {
            Ok(())
        }

        async fn current_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(Some(UserId("u-test".to_string())))
        }
    }

    #[async_trait]
    impl StreamsTokenPort for DummyBackend {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }

        async fn mint_streams_sync_token_with_host_auth(
            &self,
            _workspace_id: &WorkspaceId,
            _host_auth_token: &str,
        ) -> PortResult<StreamsSyncToken> {
            Err(PortError::capability_unavailable("offline"))
        }
    }

    impl LodyControlBackend for DummyBackend {
        fn profile(&self) -> &ServerProfile {
            &self.profile
        }

        fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
            self
        }

        fn streams_tokens(&self) -> &dyn StreamsTokenPort {
            self
        }
    }

    struct DummyBridge;

    #[async_trait]
    impl ClientHostBridge for DummyBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(None)
        }
    }

    /// Domain assumption: encrypted content only ever goes to the encrypted bucket, and a workspace
    /// whose mode is not known yet does not sync.
    #[test]
    fn the_workspace_mode_decides_the_bucket() {
        let ws = WorkspaceId("ws-bucket-check".to_string());
        let genesis = "ab".repeat(32);
        let config = |mode| {
            crate::rooms::workspace_remote_config(
                &ws,
                &mode,
                "https://streams.test".into(),
                None,
                None,
            )
        };

        let plain = config(WorkspaceSecurityMode::Plaintext).expect("plaintext");
        assert!(!plain.encrypted);
        assert_eq!(
            (plain.bucket.as_deref(), plain.aad_domain),
            (Some("lody"), None)
        );

        let encrypted = config(WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis.clone(),
        })
        .expect("encrypted");
        assert!(encrypted.encrypted);
        assert_eq!(encrypted.bucket.as_deref(), Some("lody-ec"));
        assert_eq!(encrypted.aad_domain, Some(format!("lody-e2ee:{genesis}")));

        let unknown = config(WorkspaceSecurityMode::Unknown).expect_err("unknown mode");
        assert_eq!(unknown.kind, PortErrorKind::Forbidden);
    }

    #[test]
    fn runtime_rpc_access_class_covers_all_supported_methods_exhaustively() {
        for method in supported_methods().into_iter().chain(
            ["hello", "ping", "capabilities"]
                .into_iter()
                .map(str::to_string),
        ) {
            assert!(
                RuntimeRpcMethod::parse(&method).is_some(),
                "supported runtime method '{method}' must have an exhaustive RuntimeRpcMethod entry"
            );
        }

        assert_eq!(
            RuntimeRpcMethod::RestoreSessions.access_class(&json!({})),
            RuntimeRpcAccessClass::ReadOnly
        );
        assert_eq!(
            RuntimeRpcMethod::ForgetPendingInput.access_class(&json!({})),
            RuntimeRpcAccessClass::ReadOnly
        );
        assert_eq!(
            RuntimeRpcMethod::EditSession.access_class(&json!({ "action": "read" })),
            RuntimeRpcAccessClass::ReadOnly
        );
        assert_eq!(
            RuntimeRpcMethod::EditSession.access_class(&json!({ "action": "send" })),
            RuntimeRpcAccessClass::WorkspaceWrite
        );
        assert_eq!(
            RuntimeRpcMethod::PromptShortcuts.access_class(&json!({ "action": "save" })),
            RuntimeRpcAccessClass::WorkspaceWrite
        );
        assert_eq!(
            RuntimeRpcMethod::PromptShortcuts.access_class(&json!({ "action": "list" })),
            RuntimeRpcAccessClass::ReadOnly
        );
        assert_eq!(
            RuntimeRpcMethod::E2eeStatus.access_class(&json!({})),
            RuntimeRpcAccessClass::E2eeControl
        );
    }

    #[tokio::test]
    async fn read_only_role_behaves_identically_online_and_offline() {
        let dir = std::env::temp_dir().join(format!("lody-r02-role-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-r02".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: Some("https://streams.lody.ai".to_string()),
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };

        for offline in [false, true] {
            let (client_io, _server_io) = duplex(8 * 1024);
            let repo_client = RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            );
            let runtime = LodyClientRuntime::with_plaintext_stub(
                repo_client,
                Arc::new(DummyBackend {
                    profile: profile.clone(),
                }),
                Arc::new(DummyBridge),
                Arc::new(VirtualClock::new(1_000)),
            );
            runtime
                .e2ee_engine()
                .verify_and_pin_mode(
                    &WorkspaceId("ws-1".to_string()),
                    &WorkspaceSecurityMode::Plaintext,
                )
                .expect("pin plaintext test workspace");
            runtime.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
            runtime
                .start(ClientStartConfig {
                    server_profile: profile.clone(),
                    base_data_dir: dir.clone(),
                    initial_workspace_id: None,
                    read_only_offline: offline,
                })
                .await
                .expect("start runtime");

            assert_eq!(runtime.role_policy(), WorkspaceRolePolicy::ReadOnlyRole);
            assert_eq!(runtime.connectivity_mode().is_offline(), offline);

            for (method, params) in [
                (
                    "renameSession",
                    json!({ "workspaceId": "ws-1", "sessionId": "s1", "title": "x" }),
                ),
                (
                    "promptShortcuts",
                    json!({ "workspaceId": "ws-1", "action": "save" }),
                ),
                (
                    "localProjects",
                    json!({ "workspaceId": "ws-1", "action": "add", "machineId": "m1", "path": "/a" }),
                ),
            ] {
                let err = runtime
                    .runtime_call(Some(&WorkspaceId("ws-1".to_string())), method, params)
                    .await
                    .expect_err("ReadOnlyRole must reject write in both connectivity modes");
                assert_eq!(err.kind, PortErrorKind::Forbidden);
                assert_eq!(err.message, "workspace_read_only");
            }
            let create_res = runtime
                .runtime_call(
                    Some(&WorkspaceId("ws-1".to_string())),
                    "createSession",
                    json!({
                        "workspaceId": "ws-1",
                        "machineId": "m1",
                        "agentConfigId": "cfg1",
                        "title": "x",
                    }),
                )
                .await
                .expect("ReadOnlyRole createSession must return structured Rejected");
            assert_eq!(create_res, json!({ "state": "rejected" }));
        }
        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn e2ee_sinks_guard_plaintext_locked_and_handle_local_data_incompatible_and_encrypted_guest_role()
     {
        use crate::e2ee::{ClientE2eeEngine, E2eeStateV2};
        use crate::port::E2eeState;
        use lody_mobile_projection::{E2eeStateEvent, E2eeWorkspaceStateKind, OpenSessionParams};
        use loro_repo_client::NamespaceConfig;
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
            encode_length_prefixed,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        type V1Sink = Arc<dyn Fn(E2eeState) + Send + Sync>;
        type RtSink = Arc<dyn Fn(E2eeStateEvent) + Send + Sync>;

        struct ControllableE2eeEngine {
            modes: Mutex<std::collections::HashMap<WorkspaceId, WorkspaceSecurityMode>>,
            states_v2: Mutex<std::collections::HashMap<WorkspaceId, E2eeStateV2>>,
            v1_sink: Mutex<Option<V1Sink>>,
            rt_sink: Mutex<Option<RtSink>>,
        }

        #[async_trait]
        impl ClientE2eeEngine for ControllableE2eeEngine {
            fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
                self.modes.lock().get(workspace_id).cloned()
            }
            fn verify_and_pin_mode(
                &self,
                workspace_id: &WorkspaceId,
                next_mode: &WorkspaceSecurityMode,
            ) -> PortResult<()> {
                self.modes
                    .lock()
                    .insert(workspace_id.clone(), next_mode.clone());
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
            fn attach_event_sink(&self, sink: Arc<dyn Fn(E2eeState) + Send + Sync>) {
                *self.v1_sink.lock() = Some(sink);
            }
            fn attach_runtime_event_sink(&self, sink: Arc<dyn Fn(E2eeStateEvent) + Send + Sync>) {
                *self.rt_sink.lock() = Some(sink);
            }
            async fn state_v2(
                &self,
                workspace_id: &WorkspaceId,
            ) -> PortResult<Option<E2eeStateV2>> {
                Ok(self.states_v2.lock().get(workspace_id).cloned())
            }
        }

        let (client_io, server_io) = duplex(128 * 1024);
        let srv_task = tokio::spawn(async move {
            let (mut reader, mut writer) = tokio::io::split(server_io);
            let mut len_buf = [0u8; 4];
            while reader.read_exact(&mut len_buf).await.is_ok() {
                let len = u32::from_be_bytes(len_buf) as usize;
                let mut body = vec![0u8; len];
                if reader.read_exact(&mut body).await.is_err() {
                    break;
                }
                let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                    continue;
                };
                let data = match env.request {
                    ClientRequest::DocRead { .. } => RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(json!({
                            "history": [{
                                "id": "u-1",
                                "role": "user",
                                "status": "complete",
                                "finished": true,
                                "items": [{ "type": "text", "text": "hello" }]
                            }]
                        }))
                        .expect("doc"),
                    },
                    ClientRequest::RoostRead { .. } => RpcResult::DocSnapshot {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        value: serde_json::from_value(json!({
                            "data": { "headers": [], "has_more": false }
                        }))
                        .expect("roost"),
                    },
                    _ => RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                };
                let msg = ServerMessage::Ok {
                    req_id: env.req_id,
                    data,
                };
                if let Ok(frame) = encode_length_prefixed(&msg) {
                    drop(writer.write_all(&frame).await);
                }
            }
        });

        let ws_plain = WorkspaceId("ws-plain-sink".to_string());
        let ws_enc = WorkspaceId("ws-enc-sink".to_string());
        let sid = lody_ports::SessionId("s-1".to_string());

        let e2ee = Arc::new(ControllableE2eeEngine {
            modes: Mutex::new(std::collections::HashMap::from([
                (ws_plain.clone(), WorkspaceSecurityMode::Plaintext),
                (
                    ws_enc.clone(),
                    WorkspaceSecurityMode::Encrypted {
                        genesis_hash: "c".repeat(64),
                    },
                ),
            ])),
            states_v2: Mutex::new(std::collections::HashMap::from([(
                ws_enc.clone(),
                E2eeStateV2::SealingHeld {
                    workspace_id: ws_enc.clone(),
                    epoch: Some(1),
                },
            )])),
            v1_sink: Mutex::new(None),
            rt_sink: Mutex::new(None),
        });

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-sink".to_string(),
                control_api_url: "https://api.lody.ai/api".to_string(),
                auth_issuer_url: "https://api.lody.ai".to_string(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities::local_only(),
            },
            network: BackendNetworkPolicy::default(),
        };
        let repo_client = RepoClient::new(
            Box::new(FramedStreamTransport::new(client_io)),
            ClientOptions::default(),
        );
        let dir = std::env::temp_dir().join(format!("lody-sink-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        let runtime = LodyClientRuntime::new(
            Arc::clone(&repo_client),
            Arc::new(DummyBackend {
                profile: profile.clone(),
            }),
            Arc::new(DummyBridge),
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_000)),
        );
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");

        let ns_plain = repo_client.namespace(&ws_plain.0, NamespaceConfig::default());
        let coord_plain = runtime
            .session_sync
            .ensure_workspace(&ws_plain, ns_plain, None, false);
        coord_plain
            .open_session(
                OpenSessionParams {
                    session_id: sid.0.clone(),
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await
            .expect("open plaintext session");

        // 1. V1 `E2eeState::Locked` on a Plaintext workspace MUST NOT halt or purge the session.
        let v1_sink = e2ee.v1_sink.lock().clone().expect("v1 sink attached");
        v1_sink(E2eeState::Locked {
            workspace_id: ws_plain.clone(),
        });
        let (plain_synced, plain_doc, _) = coord_plain
            .session_doc_and_roost_snapshot(&sid)
            .expect("plaintext session still tracked");
        assert!(
            plain_synced,
            "V1 Locked must not halt a Plaintext workspace"
        );
        assert!(
            plain_doc.is_some(),
            "V1 Locked must not purge a Plaintext workspace cache"
        );

        // 2. Runtime event `Error { reason: "local_data_incompatible" }` MUST halt & purge encrypted sessions.
        let ns_enc = repo_client.namespace(&ws_enc.0, NamespaceConfig::default());
        let coord_enc = runtime
            .session_sync
            .ensure_workspace(&ws_enc, ns_enc, None, false);
        coord_enc
            .open_session(
                OpenSessionParams {
                    session_id: sid.0.clone(),
                    history_start: None,
                    history_anchor_id: None,
                },
                true,
            )
            .await
            .expect("open encrypted session");
        let rt_sink = e2ee.rt_sink.lock().clone().expect("rt sink attached");
        rt_sink(E2eeStateEvent {
            workspace_id: ws_enc.0.clone(),
            state: E2eeWorkspaceStateKind::Error,
            genesis_hash: None,
            epoch: None,
            device_id: None,
            safety_number: None,
            reason: Some("local_data_incompatible".to_string()),
            requires_recovery: None,
        });
        let (enc_synced, enc_doc, enc_roost) = coord_enc
            .session_doc_and_roost_snapshot(&sid)
            .expect("encrypted session tracked");
        assert!(
            !enc_synced && enc_doc.is_none() && enc_roost.is_empty(),
            "local_data_incompatible runtime event must halt and purge encrypted cache"
        );

        // 3. Unlocked encrypted Guest (`SealingHeld` + `ReadOnlyRole`) receives `workspace_read_only`,
        //    whereas `UpgradeRequired` still precedes `workspace_read_only`.
        runtime.set_role_policy(WorkspaceRolePolicy::ReadOnlyRole);
        let guest_err = runtime
            .runtime_call(
                Some(&ws_enc),
                "renameSession",
                json!({ "workspaceId": ws_enc.0, "sessionId": "s-1", "title": "x" }),
            )
            .await
            .expect_err("encrypted guest write must be refused");
        assert_eq!(guest_err.kind, PortErrorKind::Forbidden);
        assert_eq!(guest_err.message, "workspace_read_only");

        e2ee.states_v2.lock().insert(
            ws_enc.clone(),
            E2eeStateV2::UpgradeRequired {
                workspace_id: ws_enc.clone(),
                upgrade_required: "v99".to_string(),
            },
        );
        let upgrade_err = runtime
            .runtime_call(
                Some(&ws_enc),
                "renameSession",
                json!({ "workspaceId": ws_enc.0, "sessionId": "s-1", "title": "x" }),
            )
            .await
            .expect_err("upgrade_required must win over workspace_read_only");
        assert_eq!(upgrade_err.kind, PortErrorKind::Forbidden);
        assert_eq!(upgrade_err.message, "e2ee_upgrade_required");

        runtime.session_sync.stop_all();
        srv_task.abort();
        drop(std::fs::remove_dir_all(&dir));
    }
}

#[cfg(test)]
#[path = "runtime_tests.rs"]
mod extra_tests;
