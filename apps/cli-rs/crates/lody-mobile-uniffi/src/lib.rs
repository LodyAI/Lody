//! UniFFI 0.32.2 mobile FFI bridge exposing `lody-client` and `lody-core`
//! primitives to iOS (Swift) and Android (Kotlin) shells under decision 2A.
//!
//! Hard invariants (`apps/cli-rs/AGENTS.md`):
//! - Open `RepoEngine` with `default_streams_url: None`; suspend `RepoEngine` and `SqliteE2eeStore` before
//!   iOS backgrounding (`0xdead10cc` protection) to release SQLite WAL/file locks.
//! - Roll `MobileFacadeState` cleanly back to `Stopped` if `start_inner` fails so callers can safely retry.

#![recursion_limit = "256"]

#[cfg(target_os = "android")]
mod android_tls;
pub mod attachments_ffi;
pub mod callbacks;
pub mod command_json;
mod prod_backend;
mod system_clock;
pub mod today;
pub mod today_rich;
pub mod types;

pub use attachments_ffi::{MobileEncryptedAttachmentChunk, MobileSealedAttachment};
pub use attachments_ffi::{open_encrypted_attachment, seal_encrypted_attachment};
pub use callbacks::{
    MobileAuthBridge, MobileEventListener, MobileKekCustodyBridge, MobileLoroKekCustody,
    MobilePasskeyBridge,
};
pub use command_json::{
    MOBILE_JSON_SCHEMA_VERSION, MobileJsonCommandEnvelope, MobileJsonReplyEnvelope,
};
pub use today::{
    MobileTodayAppendSessionResult, MobileTodayBreadcrumb, MobileTodayCommand,
    MobileTodayCommandResult, MobileTodayDatesChangedEvent, MobileTodayEvent,
    MobileTodayEventListener, MobileTodayExtractResult, MobileTodayFocusIntent,
    MobileTodayListDatesResult, MobileTodayMention, MobileTodayPageSnapshotPayload,
    MobileTodayPasteKind, MobileTodayRow, MobileTodaySetTodoState, MobileTodaySubtreePayload,
    MobileTodaySyncState, MobileTodayTodoState,
};
pub use types::{
    MobileCatalogEvent, MobileClientError, MobileClientEvent, MobileClientEventKind,
    MobileClientStatus, MobileDeviceInfo, MobileE2eeState, MobileMemoryTrimResult,
    MobileNotificationSubkey, MobilePasskeyAssertionOutcome, MobilePasskeyRegistrationOutcome,
    MobilePendingPairing, MobileProductionConfig, MobileSessionEvent, MobileWorkspaceSecurityMode,
};

use callbacks::MobileHostBridgeAdapter;
use command_json::{encode_reply_envelope, parse_command_envelope};
use lody_client::runtime::DEFAULT_REMOTE_ID;
use lody_client::{
    AtRestKeyRing, ClientCommand, ClientE2eeEngine, ClientEvent, ClientEventKind, ClientHostBridge,
    ClientStartConfig, E2eeStateV2, LodyClientPort, LodyClientRuntime, StreamsRemoteMachineRpc,
    WorkspaceRolePolicy, check_workspace_e2ee_read_pregate, pregate_workspace_write,
};
use lody_core::{
    BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, OFFICIAL_CLOUD_SERVER_ID,
    ServerId, ServerProfile, WellKnownDiscoveryDoc, normalize_server_origin,
};
use lody_ports::{
    CapabilitySet, ClockPort, PlatformCapability, UserId, WorkspaceId, WorkspaceSecurityMode,
};
use loro_e2ee::SqliteE2eeStore;
use loro_repo_client::{ClientOptions, RepoClient};
use loro_repo_engine::{
    AtRestKey, AtRestKeyProvider, ContentProtector, LodyKeyringProtector, OpenDirOptions,
    RepoEngine, SuspendMemoryBudget, SuspendOptions,
};
use prod_backend::{MobileConvexControlBackend, build_production_e2ee_engine};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once, RwLock};
use std::time::Duration;
use system_clock::SystemClock;
use tokio::task::JoinHandle;

uniffi::setup_scaffolding!();

fn ensure_rustls_crypto_provider() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        if rustls::crypto::CryptoProvider::get_default().is_none() {
            drop(rustls::crypto::ring::default_provider().install_default());
        }
    });
}

fn derive_server_origin(auth_issuer_url: &str) -> Result<String, MobileClientError> {
    let trimmed = auth_issuer_url.trim();
    if let Some((scheme, rest)) = trimmed.split_once("://") {
        let authority = rest.split('/').next().unwrap_or(rest);
        let candidate = format!("{scheme}://{authority}");
        if let Ok(normalized) = normalize_server_origin(&candidate) {
            return Ok(normalized);
        }
    }
    normalize_server_origin(trimmed).map_err(Into::into)
}

struct AttachedBridges {
    host_bridge: Arc<MobileHostBridgeAdapter>,
    kek_custody: Option<Arc<dyn MobileKekCustodyBridge>>,
    event_listener: Option<Arc<dyn MobileEventListener>>,
}

struct ProductionStoragePlan {
    profile: ServerProfile,
    user_id: Option<UserId>,
    repo_client: RwLock<Option<Arc<RepoClient>>>,
    at_rest_keys: Arc<AtRestKeyRing>,
    e2ee_store: Arc<SqliteE2eeStore>,
    today_asset_http: RwLock<Option<reqwest::Client>>,
}

enum FacadePhase {
    Starting,
    Running { active: bool },
    Suspended,
    Degraded { reason: String },
}

struct StartedFacade {
    bridges: AttachedBridges,
    event_forwarder: Option<JoinHandle<()>>,
    phase: FacadePhase,
}

enum MobileFacadeState {
    Stopped,
    Started(StartedFacade),
}

impl MobileFacadeState {
    fn is_stopped(&self) -> bool {
        matches!(self, Self::Stopped)
    }

    fn is_active(&self) -> bool {
        matches!(
            self,
            Self::Started(StartedFacade {
                phase: FacadePhase::Running { active: true },
                ..
            })
        )
    }

    fn bridges(&self) -> Option<&AttachedBridges> {
        match self {
            Self::Stopped => None,
            Self::Started(started) => Some(&started.bridges),
        }
    }

    fn to_mobile_status(&self, active_workspace: Option<&WorkspaceId>) -> MobileClientStatus {
        match self {
            Self::Stopped => MobileClientStatus::Stopped,
            Self::Started(started) => match &started.phase {
                FacadePhase::Starting => MobileClientStatus::Starting,
                FacadePhase::Running { .. } => MobileClientStatus::Ready {
                    active_workspace: active_workspace.map(|w| w.0.clone()),
                },
                FacadePhase::Suspended => MobileClientStatus::Suspended,
                FacadePhase::Degraded { reason } => MobileClientStatus::Degraded {
                    reason: reason.clone(),
                },
            },
        }
    }

    fn replace_event_forwarder(&mut self, task: JoinHandle<()>) {
        match self {
            Self::Stopped => task.abort(),
            Self::Started(started) => {
                if let Some(prev) = started.event_forwarder.replace(task) {
                    prev.abort();
                }
            }
        }
    }

    fn take_to_stopped(&mut self) -> Option<StartedFacade> {
        match std::mem::replace(self, Self::Stopped) {
            Self::Stopped => None,
            Self::Started(started) => Some(started),
        }
    }

    fn transition_to_running(&mut self, active: bool) -> bool {
        let Self::Started(started) = self else {
            return false;
        };
        started.phase = FacadePhase::Running { active };
        true
    }

    fn transition_to_degraded(&mut self, reason: String) -> bool {
        let Self::Started(started) = self else {
            return false;
        };
        started.phase = FacadePhase::Degraded { reason };
        true
    }

    fn transition_to_suspended(&mut self) -> bool {
        let Self::Started(started) = self else {
            return false;
        };
        if matches!(started.phase, FacadePhase::Suspended) {
            return false;
        }
        started.phase = FacadePhase::Suspended;
        true
    }
}

struct ClientLifecycleState {
    facade: MobileFacadeState,
    active_workspace: Option<WorkspaceId>,
    next_seq: Arc<AtomicU64>,
    lifecycle_gen: u64,
    stop_gen: u64,
    start_cancel: Option<tokio::sync::watch::Sender<bool>>,
}

impl ClientLifecycleState {
    fn new(initial_workspace_id: Option<WorkspaceId>) -> Self {
        Self {
            facade: MobileFacadeState::Stopped,
            active_workspace: initial_workspace_id,
            next_seq: Arc::new(AtomicU64::new(1)),
            lifecycle_gen: 0,
            stop_gen: 0,
            start_cancel: None,
        }
    }

    fn allocate_seq(&self) -> u64 {
        self.next_seq.fetch_add(1, Ordering::Relaxed)
    }
}

/// UniFFI facade wrapping the shared L2 client SDK for iOS and Android hosts.
#[derive(uniffi::Object)]
pub struct MobileLodyClient {
    server_id: ServerId,
    base_data_dir: PathBuf,
    read_only_offline: bool,
    workspace_read_only: AtomicBool,
    workspace_read_only_by_ws: RwLock<std::collections::BTreeMap<WorkspaceId, bool>>,
    system_clock: Arc<SystemClock>,
    clock: Arc<dyn ClockPort>,
    client_runtime: RwLock<Option<Arc<LodyClientRuntime>>>,
    mobile_backend: RwLock<Option<Arc<MobileConvexControlBackend>>>,
    repo_engine: Arc<RepoEngine>,
    production_plan: ProductionStoragePlan,
    tokio_runtime: tokio::runtime::Runtime,
    /// Serializes short local `start` setup/commit, `stop`, `suspend`, and `resume` transitions.
    /// Never held across `LodyClientRuntime::start` (foreign auth callbacks / cloud HTTP I/O) or
    /// external `on_client_event` listener callbacks.
    lifecycle_op_lock: Mutex<()>,
    state: Mutex<ClientLifecycleState>,
    today: Arc<today::MobileTodayState>,
}

fn build_tokio_runtime() -> Result<tokio::runtime::Runtime, MobileClientError> {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("lody-mobile-rt")
        .enable_all()
        .build()
        .map_err(|err| {
            MobileClientError::internal(format!("failed to initialize tokio runtime: {err}"))
        })
}

fn parse_optional_workspace_id(
    raw: Option<String>,
) -> Result<Option<WorkspaceId>, MobileClientError> {
    match raw {
        Some(val) if !val.trim().is_empty() => Ok(Some(WorkspaceId(val))),
        Some(_) => Err(MobileClientError::invalid_input(
            "initial_workspace_id must not be blank when provided",
        )),
        None => Ok(None),
    }
}

/// Opens a production-backed [`MobileLodyClient`] wired to a real on-disk `RepoEngine`,
/// `SqliteE2eeStore`, in-process `RepoClient`, and `LodyClientRuntime`.
///
/// Fails closed with `Unavailable` if `base_data_dir` storage cannot be opened.
#[uniffi::export]
pub fn open_mobile_lody_client_production(
    config: MobileProductionConfig,
) -> Result<Arc<MobileLodyClient>, MobileClientError> {
    open_mobile_lody_client_with_ca(config, None)
}

/// Rust hosts can provide the same PEM bundle used for Streams to the auth,
/// control and RPC clients. Apple's platform verifier ignores SSL_CERT_FILE.
/// Native UniFFI callers retain platform trust and the original config ABI.
pub fn open_mobile_lody_client_with_ca(
    config: MobileProductionConfig,
    custom_ca_bundle_path: Option<PathBuf>,
) -> Result<Arc<MobileLodyClient>, MobileClientError> {
    ensure_rustls_crypto_provider();
    if config.base_data_dir.trim().is_empty() {
        return Err(MobileClientError::invalid_input(
            "base_data_dir must not be empty",
        ));
    }
    if config.instance_id.trim().is_empty() {
        return Err(MobileClientError::invalid_input(
            "instance_id must not be empty",
        ));
    }
    if config.control_api_url.trim().is_empty() {
        return Err(MobileClientError::invalid_input(
            "control_api_url must not be empty",
        ));
    }
    if config.auth_issuer_url.trim().is_empty() {
        return Err(MobileClientError::invalid_input(
            "auth_issuer_url must not be empty",
        ));
    }
    let server_origin = derive_server_origin(&config.auth_issuer_url)?;
    let server_id = if config.server_id.trim().is_empty() {
        ServerId::from_origin(&server_origin)?
    } else {
        ServerId::new(config.server_id)?
    };
    let initial_workspace_id = parse_optional_workspace_id(config.initial_workspace_id)?;
    let tokio_runtime = build_tokio_runtime()?;

    let base_dir = PathBuf::from(&config.base_data_dir);
    let repo_dir = base_dir.join("repo");
    std::fs::create_dir_all(&repo_dir).map_err(|err| {
        MobileClientError::unavailable(format!(
            "failed to create mobile repo storage directory '{}': {err}",
            repo_dir.display()
        ))
    })?;

    let protector: Arc<dyn ContentProtector> = Arc::new(LodyKeyringProtector::new());
    let at_rest_keys = AtRestKeyRing::new();
    let at_rest_ring = Arc::clone(&at_rest_keys);
    // Only legacy schema 2 files consult the ring populated on E2EE unlock.
    let migration_provider: Arc<dyn AtRestKeyProvider> = Arc::new(move |namespace: &str| {
        Ok(at_rest_ring
            .key_for(namespace)
            .map(AtRestKey::from_zeroizing))
    });
    let repo_engine = RepoEngine::open_dir_with_at_rest_migration_keys(
        &repo_dir,
        OpenDirOptions {
            lock_directory: true,
            protector: Some(protector),
            // Remotes are explicitly configured per workspace by `LodyClientRuntime` after passing
            // the E2EE anti-downgrade gate and minting a scoped content grant (`R18` safe).
            default_streams_url: None,
        },
        migration_provider,
    )
    .map_err(|err| {
        MobileClientError::unavailable(format!("failed to open mobile RepoEngine: {err}"))
    })?;

    let e2ee_store = {
        let store_path = base_dir.join("e2ee.sqlite3");
        Arc::new(SqliteE2eeStore::open(&store_path).map_err(|err| {
            MobileClientError::unavailable(format!(
                "failed to open SqliteE2eeStore '{}': {err}",
                store_path.display()
            ))
        })?)
    };

    let repo_client = {
        let _guard = tokio_runtime.enter();
        repo_engine.connect_in_process(ClientOptions::default())
    };

    let mut capabilities = BackendCapabilities::local_only();
    capabilities.rpc_secret_v2 = true;
    if !config.read_only_offline {
        capabilities.features = CapabilitySet::new([PlatformCapability::CloudSync]);
    }

    let profile = ServerProfile {
        server_id: server_id.clone(),
        server_origin,
        discovery: WellKnownDiscoveryDoc {
            schema_version: 1,
            instance_id: config.instance_id,
            control_api_url: config.control_api_url,
            auth_issuer_url: config.auth_issuer_url,
            site_origin: None,
            auth_methods: Vec::new(),
            streams_sync_url: config.streams_sync_url,
            blob_service_url: None,
            artifact_mirror_url: None,
            preview_tunnel_url: None,
            iroh_relays: None,
            capabilities,
        },
        network: BackendNetworkPolicy {
            custom_ca_bundle_path,
            ..Default::default()
        },
    };
    profile.validate()?;
    let user_id = config
        .user_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(UserId);

    let system_clock = Arc::new(SystemClock::new());
    let clock: Arc<dyn ClockPort> = Arc::clone(&system_clock) as Arc<dyn ClockPort>;
    let today = Arc::new(today::MobileTodayState::new_with_repo(
        Arc::clone(&clock),
        Arc::clone(&repo_client),
        tokio_runtime.handle().clone(),
    ));

    Ok(Arc::new(MobileLodyClient {
        server_id,
        base_data_dir: base_dir,
        read_only_offline: config.read_only_offline,
        workspace_read_only: AtomicBool::new(false),
        workspace_read_only_by_ws: RwLock::new(std::collections::BTreeMap::new()),
        system_clock,
        clock,
        client_runtime: RwLock::new(None),
        mobile_backend: RwLock::new(None),
        repo_engine,
        production_plan: ProductionStoragePlan {
            profile,
            user_id,
            repo_client: RwLock::new(Some(repo_client)),
            at_rest_keys,
            e2ee_store,
            today_asset_http: RwLock::new(None),
        },
        tokio_runtime,
        lifecycle_op_lock: Mutex::new(()),
        state: Mutex::new(ClientLifecycleState::new(initial_workspace_id)),
        today,
    }))
}

fn map_client_event_kind(
    kind: ClientEventKind,
    include_e2ee_v1: bool,
) -> Option<MobileClientEventKind> {
    match kind {
        ClientEventKind::Catalog(ev) => Some(MobileClientEventKind::Catalog { event: ev.into() }),
        ClientEventKind::Session(ev) => Some(MobileClientEventKind::Session { event: ev.into() }),
        ClientEventKind::Status(status) => Some(MobileClientEventKind::Status {
            status: status.into(),
        }),
        ClientEventKind::Runtime { event_json } => {
            Some(MobileClientEventKind::Runtime { event_json })
        }
        ClientEventKind::E2ee(state) => include_e2ee_v1.then(|| MobileClientEventKind::E2ee {
            state: state.into(),
        }),
    }
}

fn map_runtime_call_error(method: &str, err: lody_ports::PortError) -> MobileClientError {
    if method == "e2eePairStart"
        && err.code == lody_ports::ErrorCode::Conflict
        && err.message == lody_client::e2ee::E2EE_PAIRING_SHOWN_BY_NEW_DEVICE
    {
        return MobileClientError::new(
            lody_client::e2ee::E2EE_PAIRING_SHOWN_BY_NEW_DEVICE,
            err.message,
        );
    }
    // The native bridges may discard the error message. A stale page needs
    // a fresh first request, whereas a generic conflict may indicate cancellation.
    if matches!(
        method,
        "listDir" | "workspaceChanges" | "turnDiff" | "fileDiff" | "readFileChunk" | "readFile"
    ) && err.code == lody_ports::ErrorCode::Conflict
        && err.message == "stale"
    {
        return MobileClientError::new("stale", err.message);
    }
    if matches!(method, "deleteSession" | "delete")
        && err.code == lody_ports::ErrorCode::Forbidden
        && err.message == "session_delete_denied"
    {
        return MobileClientError::new("session_delete_denied", err.message);
    }
    if matches!(method, "deleteSession" | "delete")
        && err.code == lody_ports::ErrorCode::UpstreamUnavailable
        && err.message == "session_delete_verify_unavailable"
    {
        return MobileClientError::new("session_delete_verify_unavailable", err.message);
    }
    if err.code == lody_ports::ErrorCode::CapabilityUnavailable
        && !lody_mobile_projection::is_supported_method(method)
    {
        return MobileClientError::unsupported_method(err.message);
    }
    err.into()
}

impl MobileLodyClient {
    fn spawn_event_forwarder_if_started(
        &self,
        runtime: &Arc<LodyClientRuntime>,
    ) -> Result<(), MobileClientError> {
        let (listener, seq_counter) = {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let Some(bridges) = state.facade.bridges() else {
                return Ok(());
            };
            (bridges.event_listener.clone(), Arc::clone(&state.next_seq))
        };

        let has_e2ee_v2_sink = if let Some(ref listener_arc) = listener {
            let l_cb = Arc::clone(listener_arc);
            let clock_cb = Arc::clone(&self.clock);
            let seq_cb = Arc::clone(&seq_counter);
            runtime
                .e2ee_engine()
                .attach_event_sink_v2(Arc::new(move |state_v2: E2eeStateV2| {
                    let seq = seq_cb.fetch_add(1, Ordering::Relaxed);
                    l_cb.on_client_event(MobileClientEvent {
                        seq,
                        timestamp_ms: clock_cb.now_epoch_ms().as_u64(),
                        kind: MobileClientEventKind::E2ee {
                            state: state_v2.into(),
                        },
                    });
                }));
            true
        } else {
            false
        };

        let mut rx = self.tokio_runtime.block_on(runtime.subscribe_events())?;
        let runtime_for_lag = Arc::clone(runtime);
        let clock_for_lag = Arc::clone(&self.clock);
        let task = self.tokio_runtime.spawn(async move {
            let mut active_workspace: Option<WorkspaceId> = None;
            loop {
                match rx.recv().await {
                    Ok(event) => {
                        let ClientEvent {
                            seq: _,
                            timestamp_ms,
                            kind,
                        } = event;
                        match &kind {
                            lody_client::ClientEventKind::Catalog(
                                lody_client::CatalogEvent::WorkspaceAttached { workspace_id, .. },
                            ) => {
                                active_workspace = Some(workspace_id.clone());
                            }
                            lody_client::ClientEventKind::Catalog(
                                lody_client::CatalogEvent::WorkspaceDetached { workspace_id },
                            ) if active_workspace.as_ref() == Some(workspace_id) => {
                                active_workspace = None;
                            }
                            lody_client::ClientEventKind::Status(
                                lody_client::ClientStatus::Ready {
                                    active_workspace: ws,
                                },
                            ) => {
                                active_workspace = ws.clone();
                            }
                            _ => {}
                        }
                        if let Some(ref listener_arc) = listener
                            && let Some(mapped_kind) =
                                map_client_event_kind(kind, !has_e2ee_v2_sink)
                        {
                            listener_arc.on_client_event(MobileClientEvent {
                                seq: seq_counter.fetch_add(1, Ordering::Relaxed),
                                timestamp_ms: timestamp_ms.as_u64(),
                                kind: mapped_kind,
                            });
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::warn!(
                            skipped,
                            "mobile client event listener lagged; re-emitting status snapshot to self-heal"
                        );
                        let now_ms = clock_for_lag.now_epoch_ms().as_u64();
                        if let Some(ref listener_arc) = listener {
                            let status_kind = lody_client::ClientEventKind::Status(
                                lody_client::ClientStatus::Ready {
                                    active_workspace: active_workspace.clone(),
                                },
                            );
                            if let Some(mapped_kind) =
                                map_client_event_kind(status_kind, !has_e2ee_v2_sink)
                            {
                                listener_arc.on_client_event(MobileClientEvent {
                                    seq: seq_counter.fetch_add(1, Ordering::Relaxed),
                                    timestamp_ms: now_ms,
                                    kind: mapped_kind,
                                });
                            }
                            if let Some(ref ws) = active_workspace
                                && let Ok(Some(state_v2)) =
                                    runtime_for_lag.e2ee_engine().state_v2(ws).await
                            {
                                listener_arc.on_client_event(MobileClientEvent {
                                    seq: seq_counter.fetch_add(1, Ordering::Relaxed),
                                    timestamp_ms: now_ms,
                                    kind: MobileClientEventKind::E2ee {
                                        state: state_v2.into(),
                                    },
                                });
                            }
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                        break;
                    }
                }
            }
        });
        let mut state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        state.facade.replace_event_forwarder(task);
        Ok(())
    }

    /// Returns the attached [`ClientHostBridge`] adapter when the client is started.
    pub fn host_bridge_adapter(
        &self,
    ) -> Result<Option<Arc<dyn ClientHostBridge>>, MobileClientError> {
        let state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        Ok(state
            .facade
            .bridges()
            .map(|bridges| Arc::clone(&bridges.host_bridge) as Arc<dyn ClientHostBridge>))
    }

    /// Returns the attached [`MobileKekCustodyBridge`] when configured by the host shell.
    pub fn kek_custody_bridge(
        &self,
    ) -> Result<Option<Arc<dyn MobileKekCustodyBridge>>, MobileClientError> {
        let state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        Ok(state
            .facade
            .bridges()
            .and_then(|bridges| bridges.kek_custody.as_ref().map(Arc::clone)))
    }

    fn block_on_runtime<F, R>(&self, fut: F) -> Result<R, MobileClientError>
    where
        F: std::future::Future<Output = R> + Send,
        R: Send,
    {
        if tokio::runtime::Handle::try_current().is_ok() {
            std::thread::scope(|scope| scope.spawn(|| self.tokio_runtime.block_on(fut)).join())
                .map_err(|_| {
                    MobileClientError::internal("lifecycle runtime bridge thread panicked")
                })
        } else {
            Ok(self.tokio_runtime.block_on(fut))
        }
    }

    fn attached_client_runtime(&self) -> Result<Option<Arc<LodyClientRuntime>>, MobileClientError> {
        self.client_runtime
            .read()
            .map(|guard| guard.clone())
            .map_err(|_| MobileClientError::internal("client runtime lock poisoned"))
    }

    fn require_client_runtime(&self) -> Result<Arc<LodyClientRuntime>, MobileClientError> {
        self.attached_client_runtime()?.ok_or_else(|| {
            MobileClientError::unavailable("client runtime is not started on this mobile client")
        })
    }

    fn resolved_active_workspace(&self) -> Option<WorkspaceId> {
        if let Ok(guard) = self.client_runtime.read()
            && let Some(ref rt) = *guard
        {
            return rt.active_workspace();
        }
        self.state
            .lock()
            .ok()
            .and_then(|st| st.active_workspace.clone())
    }

    pub(crate) fn effective_role_policy_for(&self, workspace_id: &str) -> WorkspaceRolePolicy {
        if self.read_only_offline {
            return WorkspaceRolePolicy::ReadOnlyRole;
        }
        let ws = WorkspaceId(workspace_id.trim().to_string());
        let ro = if let Ok(guard) = self.client_runtime.read()
            && let Some(ref rt) = *guard
        {
            rt.read_only_offline() || rt.workspace_read_only_for(&ws)
        } else {
            self.workspace_read_only_by_ws
                .read()
                .ok()
                .and_then(|map| map.get(&ws).copied())
                .unwrap_or_else(|| self.workspace_read_only.load(Ordering::Acquire))
        };
        if ro {
            WorkspaceRolePolicy::ReadOnlyRole
        } else {
            WorkspaceRolePolicy::ReadWrite
        }
    }

    pub(crate) fn require_writable_for(&self, workspace_id: &str) -> Result<(), MobileClientError> {
        if self.effective_role_policy_for(workspace_id) == WorkspaceRolePolicy::ReadOnlyRole {
            return Err(MobileClientError::new(
                lody_ports::ErrorCode::Forbidden.as_str(),
                "workspace_read_only",
            ));
        }
        Ok(())
    }

    /// Runs canonical E2EE read pre-gate (`e2ee_upgrade_required` including `ReceiveHalted` >
    /// `e2ee_device_revoked` > `e2ee_workspace_locked`), returning the trimmed `WorkspaceId`.
    pub(crate) fn pregate_workspace_read(
        &self,
        workspace_id: &str,
    ) -> Result<WorkspaceId, MobileClientError> {
        let trimmed = workspace_id.trim();
        if trimmed.is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        let ws_id = WorkspaceId(trimmed.to_string());
        let rt = self.require_client_runtime()?;
        self.tokio_runtime
            .block_on(check_workspace_e2ee_read_pregate(&rt, &ws_id))?;
        Ok(ws_id)
    }

    /// Runs unified E2EE write pre-gate (`e2ee_upgrade_required` including `ReceiveHalted` >
    /// `e2ee_device_revoked` > `e2ee_workspace_locked` > `workspace_read_only` > writer-only
    /// `SealingHeld`) BEFORE `require_writable_for`, returning the trimmed `WorkspaceId`.
    pub(crate) fn pregate_workspace_write(
        &self,
        workspace_id: &str,
    ) -> Result<WorkspaceId, MobileClientError> {
        let trimmed = workspace_id.trim();
        if trimmed.is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        let ws_id = WorkspaceId(trimmed.to_string());
        let rt = self.require_client_runtime()?;
        self.tokio_runtime
            .block_on(pregate_workspace_write(&rt, &ws_id))?;
        self.require_writable_for(trimmed)?;
        Ok(ws_id)
    }

    fn emit_status_event(&self, status: MobileClientStatus) -> Result<(), MobileClientError> {
        let (listener, seq) = {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let listener = state
                .facade
                .bridges()
                .and_then(|bridges| bridges.event_listener.clone());
            (listener, state.allocate_seq())
        };
        if let Some(listener) = listener {
            listener.on_client_event(MobileClientEvent {
                seq,
                timestamp_ms: self.clock.now_epoch_ms().as_u64(),
                kind: MobileClientEventKind::Status { status },
            });
        }
        Ok(())
    }

    fn ensure_ready(&self) -> Result<(), MobileClientError> {
        let state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        match &state.facade {
            MobileFacadeState::Started(StartedFacade {
                phase: FacadePhase::Running { .. },
                ..
            }) => {
                drop(state);
                drop(self.require_client_runtime()?);
                Ok(())
            }
            MobileFacadeState::Stopped => Err(MobileClientError::conflict(
                "mobile client is stopped; call start() first",
            )),
            MobileFacadeState::Started(StartedFacade {
                phase: FacadePhase::Starting,
                ..
            }) => Err(MobileClientError::conflict(
                "mobile client is still starting",
            )),
            MobileFacadeState::Started(StartedFacade {
                phase: FacadePhase::Suspended,
                ..
            }) => Err(MobileClientError::conflict(
                "mobile client is suspended; call resume() first",
            )),
            MobileFacadeState::Started(StartedFacade {
                phase: FacadePhase::Degraded { reason },
                ..
            }) => {
                if reason.starts_with("unavailable:") {
                    Err(MobileClientError::unavailable(reason.clone()))
                } else {
                    Err(MobileClientError::conflict(format!(
                        "mobile client is degraded: {reason}"
                    )))
                }
            }
        }
    }

    fn with_ready_e2ee_engine<T>(
        &self,
        workspace_id: &str,
        op: impl FnOnce(
            &tokio::runtime::Runtime,
            &WorkspaceId,
            &dyn ClientE2eeEngine,
        ) -> lody_ports::PortResult<T>,
    ) -> Result<T, MobileClientError> {
        let trimmed = workspace_id.trim();
        if trimmed.is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        self.ensure_ready()?;
        let runtime = self.require_client_runtime()?;
        op(
            &self.tokio_runtime,
            &WorkspaceId(trimmed.to_string()),
            runtime.e2ee_engine().as_ref(),
        )
        .map_err(Into::into)
    }

    fn start_inner(
        &self,
        auth_bridge: Arc<dyn MobileAuthBridge>,
        kek_custody: Option<Arc<dyn MobileKekCustodyBridge>>,
        passkey_bridge: Option<Arc<dyn MobilePasskeyBridge>>,
        event_listener: Option<Arc<dyn MobileEventListener>>,
    ) -> Result<(), MobileClientError> {
        ensure_rustls_crypto_provider();
        let host_bridge = Arc::new(MobileHostBridgeAdapter::new(
            auth_bridge,
            kek_custody.clone(),
            passkey_bridge,
        ));

        struct PreparedProductionStart {
            runtime: Arc<LodyClientRuntime>,
            mobile_backend: Arc<MobileConvexControlBackend>,
            repo_client: Arc<RepoClient>,
            e2ee_engine: Arc<dyn ClientE2eeEngine>,
            remote_id: Option<String>,
            start_config: ClientStartConfig,
            created_repo_client: bool,
        }

        // Phase 1 (brief local lock — zero external callbacks or network I/O):
        // validate Stopped -> Starting, resume local storage, and construct unpublished handles.
        let (active_workspace, start_gen, start_stop_gen, mut cancel_rx, prepared) = {
            let _phase1_guard = self
                .lifecycle_op_lock
                .lock()
                .map_err(|_| MobileClientError::internal("lifecycle lock poisoned"))?;
            let (active_workspace, start_gen, start_stop_gen, cancel_rx) = {
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
                if !state.facade.is_stopped() {
                    return Err(MobileClientError::conflict(
                        "mobile client is already started",
                    ));
                }
                state.lifecycle_gen = state.lifecycle_gen.saturating_add(1);
                let start_gen = state.lifecycle_gen;
                let start_stop_gen = state.stop_gen;
                let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
                state.start_cancel = Some(cancel_tx);
                state.facade = MobileFacadeState::Started(StartedFacade {
                    bridges: AttachedBridges {
                        host_bridge: Arc::clone(&host_bridge),
                        kek_custody,
                        event_listener,
                    },
                    event_forwarder: None,
                    phase: FacadePhase::Starting,
                });
                (
                    state.active_workspace.clone(),
                    start_gen,
                    start_stop_gen,
                    cancel_rx,
                )
            };

            let prepare_res: Result<PreparedProductionStart, MobileClientError> = (|| {
                if self.repo_engine.lifecycle_state()
                    == loro_repo_engine::EngineLifecycleState::Suspended
                {
                    self.tokio_runtime
                        .block_on(self.repo_engine.resume())
                        .map_err(|err| {
                            MobileClientError::unavailable(format!(
                                "RepoEngine::resume failed: {err}"
                            ))
                        })?;
                }
                let plan = &self.production_plan;
                if plan.e2ee_store.is_suspended() {
                    plan.e2ee_store.resume_storage().map_err(|err| {
                        MobileClientError::unavailable(format!(
                            "SqliteE2eeStore::resume failed: {err}"
                        ))
                    })?;
                }

                let host_bridge_dyn: Arc<dyn ClientHostBridge> =
                    Arc::clone(&host_bridge) as Arc<dyn ClientHostBridge>;
                let mobile_backend = Arc::new(MobileConvexControlBackend::new(
                    plan.profile.clone(),
                    Arc::clone(&host_bridge_dyn),
                    Arc::clone(&self.clock),
                    self.read_only_offline,
                    plan.user_id.clone(),
                )?);
                let jwt_broker = mobile_backend.jwt_broker();
                let cloud_rpc: Option<Arc<dyn lody_client::E2eeCloudRpcPort>> =
                    if self.read_only_offline {
                        None
                    } else {
                        Some(Arc::clone(&mobile_backend) as Arc<dyn lody_client::E2eeCloudRpcPort>)
                    };
                let backend: Arc<dyn LodyControlBackend> =
                    Arc::clone(&mobile_backend) as Arc<dyn LodyControlBackend>;
                let existing_client = plan
                    .repo_client
                    .read()
                    .map_err(|_| MobileClientError::internal("repo client lock poisoned"))?
                    .clone();
                let (repo_client, created_repo_client) = match existing_client {
                    Some(client) => (client, false),
                    None => {
                        let fresh = {
                            let _guard = self.tokio_runtime.enter();
                            self.repo_engine
                                .connect_in_process(ClientOptions::default())
                        };
                        let mut guard = plan.repo_client.write().map_err(|_| {
                            MobileClientError::internal("repo client lock poisoned")
                        })?;
                        *guard = Some(Arc::clone(&fresh));
                        (fresh, true)
                    }
                };
                let lody_e2ee_engine = build_production_e2ee_engine(
                    Arc::clone(&repo_client),
                    Arc::clone(&backend),
                    Arc::clone(&host_bridge_dyn),
                    Arc::clone(&plan.e2ee_store),
                    plan.profile.clone(),
                    self.read_only_offline,
                    Arc::clone(&self.clock),
                    jwt_broker,
                    cloud_rpc,
                    Arc::clone(&plan.at_rest_keys),
                );
                let e2ee_engine: Arc<dyn ClientE2eeEngine> = lody_e2ee_engine.clone();
                let mut runtime = LodyClientRuntime::new(
                    Arc::clone(&repo_client),
                    backend,
                    host_bridge_dyn,
                    Arc::clone(&e2ee_engine),
                    Arc::clone(&self.clock),
                );
                if !self.read_only_offline {
                    let rpc_http =
                        match lody_backend::ReqwestRpcStreamsHttp::new(&plan.profile.network) {
                            Ok(http) => Arc::new(http),
                            Err(err) => {
                                if created_repo_client
                                    && let Ok(mut guard) = plan.repo_client.write()
                                    && guard
                                        .as_ref()
                                        .is_some_and(|cur| Arc::ptr_eq(cur, &repo_client))
                                {
                                    *guard = None;
                                    drop(self.tokio_runtime.block_on(repo_client.close()));
                                }
                                return Err(err.into());
                            }
                        };
                    if let Err(err) = host_bridge.attach_remote_rpc(Arc::new(
                        StreamsRemoteMachineRpc::new(&lody_e2ee_engine, rpc_http.clone()),
                    )) {
                        if created_repo_client
                            && let Ok(mut guard) = plan.repo_client.write()
                            && guard
                                .as_ref()
                                .is_some_and(|cur| Arc::ptr_eq(cur, &repo_client))
                        {
                            *guard = None;
                            drop(self.tokio_runtime.block_on(repo_client.close()));
                        }
                        return Err(err.into());
                    }
                    let control = prod_backend::NativeReadControl {
                        backend: mobile_backend.clone(),
                        http: rpc_http.clone(),
                    };
                    runtime = runtime.with_plain_session_reads(Arc::new(control), rpc_http);
                }
                let runtime = Arc::new(runtime);
                runtime.set_workspace_read_only(self.workspace_read_only.load(Ordering::Acquire));
                if let Ok(by_ws) = self.workspace_read_only_by_ws.read() {
                    for (ws_id, ro) in by_ws.iter() {
                        runtime.set_workspace_read_only_for(ws_id, *ro);
                    }
                }
                let remote_id = if self.read_only_offline {
                    None
                } else {
                    plan.profile
                        .discovery
                        .streams_sync_url
                        .as_ref()
                        .map(|_| DEFAULT_REMOTE_ID.to_string())
                };
                let start_config = ClientStartConfig {
                    server_profile: plan.profile.clone(),
                    base_data_dir: self.base_data_dir.clone(),
                    initial_workspace_id: active_workspace.clone(),
                    read_only_offline: self.read_only_offline,
                };
                Ok(PreparedProductionStart {
                    runtime,
                    mobile_backend,
                    repo_client,
                    e2ee_engine,
                    remote_id,
                    start_config,
                    created_repo_client,
                })
            })();

            match prepare_res {
                Ok(prepared) => (
                    active_workspace,
                    start_gen,
                    start_stop_gen,
                    cancel_rx,
                    prepared,
                ),
                Err(err) => {
                    if let Ok(mut state) = self.state.lock()
                        && state.lifecycle_gen == start_gen
                    {
                        state.start_cancel = None;
                        if let Some(started) = state.facade.take_to_stopped()
                            && let Some(task) = started.event_forwarder
                        {
                            task.abort();
                        }
                    }
                    return Err(err);
                }
            }
        };

        struct StartRollbackGuard<'a> {
            client: &'a MobileLodyClient,
            armed: bool,
            start_gen: u64,
            built_runtime: Option<Arc<LodyClientRuntime>>,
            own_repo_client: Option<Arc<RepoClient>>,
            created_repo_client: bool,
        }

        impl Drop for StartRollbackGuard<'_> {
            fn drop(&mut self) {
                if !self.armed {
                    return;
                }
                self.armed = false;
                if let Some(rt) = self.built_runtime.take() {
                    rt.abort_unpublished_start();
                }
                let is_current = {
                    let _guard = self.client.lifecycle_op_lock.lock();
                    let current = self
                        .client
                        .state
                        .lock()
                        .ok()
                        .is_some_and(|st| st.lifecycle_gen == self.start_gen);
                    if current {
                        self.client.today.close_all();
                        self.client.production_plan.at_rest_keys.forget_all();
                        if let Some(ref own_client) = self.own_repo_client
                            && let Ok(mut guard) = self.client.production_plan.repo_client.write()
                            && guard
                                .as_ref()
                                .is_some_and(|cur| Arc::ptr_eq(cur, own_client))
                        {
                            *guard = None;
                        }
                        if let Ok(mut guard) = self.client.client_runtime.write() {
                            *guard = None;
                        }
                        if let Ok(mut guard) = self.client.mobile_backend.write() {
                            *guard = None;
                        }
                        if let Ok(mut state) = self.client.state.lock() {
                            state.start_cancel = None;
                            if let Some(started) = state.facade.take_to_stopped()
                                && let Some(task) = started.event_forwarder
                            {
                                task.abort();
                            }
                        }
                    }
                    current
                };
                if let Some(own_client) = self.own_repo_client.take()
                    && (is_current || self.created_repo_client)
                {
                    drop(self.client.block_on_runtime(own_client.close()));
                }
            }
        }

        let mut rollback = StartRollbackGuard {
            client: self,
            armed: true,
            start_gen,
            built_runtime: Some(Arc::clone(&prepared.runtime)),
            own_repo_client: Some(Arc::clone(&prepared.repo_client)),
            created_repo_client: prepared.created_repo_client,
        };

        // Phase 2 (NO `lifecycle_op_lock` held!): run `LodyClientRuntime::start`, which may invoke
        // foreign `MobileAuthBridge::current_auth_token` callbacks and cloud HTTP token minting.
        // Concurrent `stop()` preempts immediately via `cancel_rx`, and `suspend()` runs unblocked.
        let start_res = self.tokio_runtime.block_on(async {
            tokio::select! {
                biased;
                _ = cancel_rx.wait_for(|cancelled| *cancelled) => None,
                res = prepared.runtime.start(prepared.start_config.clone()) => Some(res),
            }
        });
        match start_res {
            Some(Ok(())) => {}
            Some(Err(_)) if *cancel_rx.borrow() => {
                return Err(MobileClientError::conflict(
                    "mobile client stopped during start",
                ));
            }
            Some(Err(err)) => return Err(err.into()),
            None => {
                return Err(MobileClientError::conflict(
                    "mobile client stopped during start",
                ));
            }
        }

        // Phase 3 (brief local commit under `lifecycle_op_lock`, fenced by `stop_gen` & `start_gen`):
        // publish handles only if no `stop()` superseded us, preserving `Suspended` if backgrounded.
        let phase3_res: Result<Option<MobileClientStatus>, MobileClientError> = (|| {
            let _phase3_guard = self
                .lifecycle_op_lock
                .lock()
                .map_err(|_| MobileClientError::internal("lifecycle lock poisoned"))?;
            {
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
                if state.stop_gen != start_stop_gen
                    || state.lifecycle_gen != start_gen
                    || state.facade.is_stopped()
                {
                    return Err(MobileClientError::conflict(
                        "mobile client stopped during start",
                    ));
                }
                state.start_cancel = None;
            }

            self.today.attach_runtime(
                Arc::clone(&prepared.repo_client),
                Some(prepared.e2ee_engine),
                prepared.remote_id,
                &prepared.runtime,
            );
            {
                let mut guard = self
                    .mobile_backend
                    .write()
                    .map_err(|_| MobileClientError::internal("mobile backend lock poisoned"))?;
                *guard = Some(prepared.mobile_backend);
            }
            {
                let mut guard = self
                    .client_runtime
                    .write()
                    .map_err(|_| MobileClientError::internal("client runtime lock poisoned"))?;
                *guard = Some(Arc::clone(&prepared.runtime));
            }

            self.spawn_event_forwarder_if_started(&prepared.runtime)?;
            let ready_status = MobileClientStatus::Ready {
                active_workspace: active_workspace.map(|w| w.0),
            };
            let status = {
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
                match &mut state.facade {
                    MobileFacadeState::Stopped => {
                        return Err(MobileClientError::conflict(
                            "mobile client stopped during start",
                        ));
                    }
                    MobileFacadeState::Started(StartedFacade {
                        phase: FacadePhase::Suspended,
                        ..
                    }) => None,
                    MobileFacadeState::Started(started) => {
                        started.phase = FacadePhase::Running { active: true };
                        Some(ready_status)
                    }
                }
            };

            rollback.armed = false;
            rollback.built_runtime = None;
            rollback.own_repo_client = None;
            Ok(status)
        })();
        let status_to_emit = phase3_res?;

        if let Some(status) = status_to_emit {
            self.emit_status_event(status)?;
        }
        Ok(())
    }
}

#[uniffi::export]
impl MobileLodyClient {
    /// Starts the mobile client facade with typed Passkey & Event bridges
    /// (carrying explicit `user_verified`, `prf_enabled`, `prf_output`, and [`MobileE2eeState`]).
    pub fn start(
        &self,
        auth_bridge: Box<dyn MobileAuthBridge>,
        kek_custody: Option<Box<dyn MobileKekCustodyBridge>>,
        passkey_bridge: Option<Box<dyn MobilePasskeyBridge>>,
        event_listener: Box<dyn MobileEventListener>,
    ) -> Result<(), MobileClientError> {
        self.start_inner(
            Arc::from(auth_bridge),
            kek_custody.map(Arc::from),
            passkey_bridge.map(Arc::from),
            Some(Arc::from(event_listener)),
        )
    }

    /// Updates foreground active state for the embedding mobile shell.
    pub fn set_active(&self, active: bool) -> Result<(), MobileClientError> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        match &mut state.facade {
            MobileFacadeState::Stopped => {
                return Err(MobileClientError::conflict(
                    "mobile client is stopped; call start() first",
                ));
            }
            MobileFacadeState::Started(StartedFacade {
                phase: FacadePhase::Running { active: is_active },
                ..
            }) => {
                *is_active = active;
            }
            MobileFacadeState::Started(_) => {}
        }
        Ok(())
    }

    /// Suspends background synchronization and drains in-flight work on the underlying `RepoEngine`.
    pub fn suspend(&self, drain_timeout_ms: u64) -> Result<(), MobileClientError> {
        let lifecycle_guard = self
            .lifecycle_op_lock
            .lock()
            .map_err(|_| MobileClientError::internal("lifecycle lock poisoned"))?;
        {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            if state.facade.is_stopped() {
                return Err(MobileClientError::conflict(
                    "mobile client is stopped; cannot suspend",
                ));
            }
        }

        let report = self
            .block_on_runtime(self.repo_engine.suspend(SuspendOptions {
                drain_timeout: Duration::from_millis(drain_timeout_ms),
                retain: SuspendMemoryBudget::MOBILE_BACKGROUND,
            }))?
            .map_err(|err| {
                MobileClientError::unavailable(format!("RepoEngine::suspend failed: {err}"))
            })?;
        tracing::debug!(
            evicted_rooms = report.evicted_rooms,
            all_storage_released = report.all_storage_released,
            "suspended mobile RepoEngine"
        );
        let deadline = self
            .system_clock
            .deadline_after(Duration::from_millis(drain_timeout_ms.max(100)));
        self.production_plan
            .e2ee_store
            .suspend_storage(deadline)
            .map_err(|err| {
                MobileClientError::unavailable(format!("SqliteE2eeStore::suspend failed: {err}"))
            })?;

        let should_emit = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            state.facade.transition_to_suspended()
        };
        drop(lifecycle_guard);
        if should_emit {
            self.emit_status_event(MobileClientStatus::Suspended)?;
        }
        Ok(())
    }

    /// Resumes a suspended mobile client facade and its underlying `RepoEngine` back into `Ready`.
    pub fn resume(&self) -> Result<(), MobileClientError> {
        let lifecycle_guard = self
            .lifecycle_op_lock
            .lock()
            .map_err(|_| MobileClientError::internal("lifecycle lock poisoned"))?;
        {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            if state.facade.is_stopped() {
                return Err(MobileClientError::conflict(
                    "mobile client is stopped; call start() first",
                ));
            }
        }
        self.block_on_runtime(self.repo_engine.resume())?
            .map_err(|err| {
                MobileClientError::unavailable(format!("RepoEngine::resume failed: {err}"))
            })?;
        if self.production_plan.e2ee_store.is_suspended() {
            self.production_plan
                .e2ee_store
                .resume_storage()
                .map_err(|err| {
                    MobileClientError::unavailable(format!("SqliteE2eeStore::resume failed: {err}"))
                })?;
        }
        let has_runtime = self.attached_client_runtime()?.is_some();
        let active_ws = self.resolved_active_workspace();
        let next_status = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            match &state.facade {
                MobileFacadeState::Stopped => {
                    return Err(MobileClientError::conflict(
                        "mobile client is stopped; call start() first",
                    ));
                }
                MobileFacadeState::Started(StartedFacade {
                    phase: FacadePhase::Running { .. },
                    ..
                }) => None,
                MobileFacadeState::Started(_) if has_runtime => {
                    state.facade.transition_to_running(true);
                    Some(state.facade.to_mobile_status(active_ws.as_ref()))
                }
                MobileFacadeState::Started(_) => {
                    let reason =
                        "unavailable: client_port or production storage not attached".to_string();
                    state.facade.transition_to_degraded(reason);
                    Some(state.facade.to_mobile_status(active_ws.as_ref()))
                }
            }
        };
        drop(lifecycle_guard);
        if let Some(status) = next_status {
            self.emit_status_event(status)?;
        }
        Ok(())
    }

    /// Trims in-memory rooms on the underlying `RepoEngine` according to explicit budgets
    /// and returns the number of evicted rooms.
    pub fn trim_memory(
        &self,
        max_rooms: u32,
        max_bytes: u64,
    ) -> Result<MobileMemoryTrimResult, MobileClientError> {
        {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            if state.facade.is_stopped() {
                return Err(MobileClientError::conflict(
                    "mobile client is stopped; cannot trim memory",
                ));
            }
        }
        let evicted = self.repo_engine.trim_memory(SuspendMemoryBudget {
            max_rooms: max_rooms as usize,
            max_bytes: usize::try_from(max_bytes).unwrap_or(usize::MAX),
        });
        tracing::debug!(
            evicted_rooms = evicted,
            "trimmed mobile RepoEngine in-memory rooms"
        );
        Ok(MobileMemoryTrimResult {
            evicted_rooms: evicted as u64,
        })
    }

    /// Gracefully stops the mobile client facade, detaches listeners,
    /// and suspends the underlying `RepoEngine` so `files.lock` and SQLite handles are released.
    pub fn stop(&self) -> Result<(), MobileClientError> {
        let lifecycle_guard = self
            .lifecycle_op_lock
            .lock()
            .map_err(|_| MobileClientError::internal("lifecycle lock poisoned"))?;
        let (stopped, seq) = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            state.lifecycle_gen = state.lifecycle_gen.saturating_add(1);
            state.stop_gen = state.stop_gen.saturating_add(1);
            if let Some(cancel_tx) = state.start_cancel.take() {
                cancel_tx.send_replace(true);
            }
            let stopped = state.facade.take_to_stopped();
            let seq = state.allocate_seq();
            (stopped, seq)
        };
        let listener = stopped
            .as_ref()
            .and_then(|s| s.bridges.event_listener.clone());
        let was_stopped = stopped.is_none();

        if let Some(started) = stopped
            && let Some(task) = started.event_forwarder
        {
            task.abort();
        }
        let mut first_err: Option<MobileClientError> = None;
        if let Some(runtime) = self.attached_client_runtime()? {
            match self.block_on_runtime(runtime.stop()) {
                Ok(Ok(())) => {}
                Ok(Err(err)) if first_err.is_none() => first_err = Some(err.into()),
                Err(err) if first_err.is_none() => first_err = Some(err),
                _ => {}
            }
        }
        if let Ok(mut guard) = self.client_runtime.write() {
            *guard = None;
        }
        if let Ok(mut guard) = self.mobile_backend.write() {
            *guard = None;
        }
        self.today.close_all();

        // Scrub cached at-rest keys and close the old in-process `RepoClient` connection so
        // `RepoEngine` releases its connection-scoped writer bindings, keyring participation,
        // and receive holds cleanly before suspension; `start()` reconnects a fresh client.
        self.production_plan.at_rest_keys.forget_all();
        let old_client = match self.production_plan.repo_client.write() {
            Ok(mut guard) => guard.take(),
            Err(_) => None,
        };
        if let Some(old_client) = old_client
            && let Ok(Err(err)) = self.block_on_runtime(old_client.close())
        {
            tracing::debug!(
                error = %err,
                "closing in-process RepoClient during stop returned non-fatal error"
            );
        }

        match self.block_on_runtime(self.repo_engine.suspend(SuspendOptions {
            drain_timeout: Duration::from_millis(2_000),
            retain: SuspendMemoryBudget::EVICT_ALL,
        })) {
            Ok(Ok(report)) => {
                tracing::debug!(
                    evicted_rooms = report.evicted_rooms,
                    all_storage_released = report.all_storage_released,
                    directory_lock_released = report.directory_lock_released,
                    "suspended mobile RepoEngine during stop"
                );
                if !report.all_storage_released && first_err.is_none() {
                    first_err = Some(MobileClientError::unavailable(format!(
                        "RepoEngine::suspend during stop failed to release storage for namespaces: {:?}",
                        report.failed_namespaces
                    )));
                }
            }
            Ok(Err(loro_repo_engine::RepoError::Suspended)) => {}
            Ok(Err(err)) => {
                if first_err.is_none() {
                    first_err = Some(MobileClientError::unavailable(format!(
                        "RepoEngine::suspend during stop failed: {err}"
                    )));
                }
            }
            Err(err) => {
                if first_err.is_none() {
                    first_err = Some(err);
                }
            }
        }
        if !self.production_plan.e2ee_store.is_suspended()
            && let Err(err) = self.production_plan.e2ee_store.suspend_storage(
                self.system_clock
                    .deadline_after(Duration::from_millis(2_000)),
            )
            && first_err.is_none()
        {
            first_err = Some(MobileClientError::unavailable(format!(
                "SqliteE2eeStore::suspend during stop failed: {err}"
            )));
        }

        drop(lifecycle_guard);
        if !was_stopped && let Some(listener) = listener {
            listener.on_client_event(MobileClientEvent {
                seq,
                timestamp_ms: self.clock.now_epoch_ms().as_u64(),
                kind: MobileClientEventKind::Status {
                    status: MobileClientStatus::Stopped,
                },
            });
        }
        if let Some(err) = first_err {
            return Err(err);
        }
        Ok(())
    }

    /// Executes a versioned long-tail management command serialized as JSON.
    pub fn execute_json(&self, command_json: String) -> Result<String, MobileClientError> {
        self.ensure_ready()?;
        let command = parse_command_envelope(&command_json)?;
        let runtime_action = match &command {
            ClientCommand::Extended {
                namespace, action, ..
            } if namespace == "runtime" => Some(action.clone()),
            _ => None,
        };
        let runtime = self.require_client_runtime()?;
        let reply = match self.tokio_runtime.block_on(runtime.execute(command)) {
            Ok(reply) => reply,
            Err(err) => {
                if let Some(action) = runtime_action {
                    return Err(map_runtime_call_error(&action, err));
                }
                return Err(err.into());
            }
        };
        encode_reply_envelope(reply)
    }

    /// Executes a unified `runtime` JSON-RPC method (`hello`, `ping`, `capabilities`, ...).
    pub fn runtime_call(
        &self,
        method: String,
        params_json: String,
    ) -> Result<String, MobileClientError> {
        let trimmed_method = method.trim();
        if trimmed_method.is_empty() {
            return Err(MobileClientError::invalid_input("method must not be empty"));
        }
        self.ensure_ready()?;
        let params: Value = if params_json.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&params_json)?
        };
        let ws_id = params
            .get("workspaceId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| WorkspaceId(s.to_string()));
        let runtime = self.require_client_runtime()?;
        let data = match self.tokio_runtime.block_on(runtime.runtime_call(
            ws_id.as_ref(),
            trimmed_method,
            params,
        )) {
            Ok(data) => data,
            Err(err) => return Err(map_runtime_call_error(trimmed_method, err)),
        };
        serde_json::to_string(&data).map_err(Into::into)
    }

    /// Reports a legacy TS E2EE marker found in host-owned storage on this device.
    /// Call after starting the client and before reading the workspace's E2EE state.
    pub fn mark_legacy_ts_e2ee_workspace(
        &self,
        workspace_id: String,
    ) -> Result<(), MobileClientError> {
        self.with_ready_e2ee_engine(&workspace_id, |_, ws, e| {
            e.mark_legacy_ts_e2ee_workspace(ws.clone())
        })
    }

    /// Returns the current single-oracle E2EE state snapshot for `workspace_id`.
    pub fn e2ee_state(
        &self,
        workspace_id: String,
    ) -> Result<Option<MobileE2eeState>, MobileClientError> {
        let state =
            self.with_ready_e2ee_engine(&workspace_id, |rt, ws, e| rt.block_on(e.state_v2(ws)))?;
        Ok(state.map(Into::into))
    }

    /// Derives recent `notification-v1` push subkeys (`count` defaults to 3) from `E2eeRuntime`.
    pub fn export_notification_keys(
        &self,
        workspace_id: String,
        count: Option<u32>,
    ) -> Result<Vec<MobileNotificationSubkey>, MobileClientError> {
        let max_count = usize::try_from(count.unwrap_or(3)).unwrap_or(3);
        let keys = self.with_ready_e2ee_engine(&workspace_id, |rt, ws, e| {
            rt.block_on(e.export_notification_keys_typed(ws, max_count))
        })?;
        Ok(keys
            .into_iter()
            .map(|k| MobileNotificationSubkey {
                epoch: k.epoch,
                subkey_hex: k.subkey_hex,
            })
            .collect())
    }

    /// Sends an encrypted `rpc-secret v2` (X-Wing) request to `target_machine_id` (no P-256 fallback).
    pub fn rpc_secret_send(
        &self,
        workspace_id: String,
        target_machine_id: String,
        method: String,
        secret: String,
        payload_json: String,
    ) -> Result<String, MobileClientError> {
        self.ensure_ready()?;
        let ws = self.pregate_workspace_write(&workspace_id)?;
        let body: Value = if payload_json.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&payload_json)?
        };
        if !body.is_object() {
            return Err(MobileClientError::invalid_input(
                "payload_json must be a JSON object",
            ));
        }
        let data = self.with_ready_e2ee_engine(&ws.0, |rt, ws, e| {
            rt.block_on(e.rpc_secret_send_typed(ws, &target_machine_id, &method, &secret, body))
        })?;
        serde_json::to_string(&data).map_err(Into::into)
    }

    /// Runs an owner-only `machine/agent-config` RPC operation over `rpc-secret v2`.
    pub fn agent_config_rpc(
        &self,
        workspace_id: String,
        machine_id: String,
        operation: String,
        payload_json: String,
    ) -> Result<String, MobileClientError> {
        self.ensure_ready()?;
        let ws = self.pregate_workspace_write(&workspace_id)?;
        let body: Value = if payload_json.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&payload_json)?
        };
        if !body.is_object() {
            return Err(MobileClientError::invalid_input(
                "payload_json must be a JSON object",
            ));
        }
        let data = self.with_ready_e2ee_engine(&ws.0, |rt, ws, e| {
            rt.block_on(e.agent_config_rpc_typed(ws, &machine_id, &operation, body))
        })?;
        serde_json::to_string(&data).map_err(Into::into)
    }

    /// Lists pending account-device pairing requests (`pair_list_pending`).
    pub fn pair_list_pending(
        &self,
        workspace_id: String,
    ) -> Result<Vec<MobilePendingPairing>, MobileClientError> {
        let pending = self.with_ready_e2ee_engine(&workspace_id, |rt, ws, e| {
            rt.block_on(e.pair_list_pending_typed(ws))
        })?;
        Ok(pending
            .into_iter()
            .map(|item| MobilePendingPairing {
                request_id: item.request_id,
                status: item.status,
                device_name: item.device_name,
                approximate_location: item.approximate_location,
                requested_at_ms: item.requested_at_ms,
                expires_at_ms: item.expires_at_ms,
            })
            .collect())
    }

    /// Withdraws an initiator's open pairing request (`pair_withdraw`).
    pub fn pair_withdraw(
        &self,
        workspace_id: String,
        lookup_id: Option<String>,
        channel_id: Option<String>,
        _reason: Option<String>,
    ) -> Result<String, MobileClientError> {
        let resolved_lookup = lookup_id.or(channel_id);
        let data = self.with_ready_e2ee_engine(&workspace_id, |rt, ws, e| {
            rt.block_on(e.pair_withdraw_typed(ws, resolved_lookup.as_deref()))
        })?;
        serde_json::to_string(&data).map_err(Into::into)
    }

    /// Declines a pending account-device pairing request on the approving device (`pair_decline`).
    pub fn pair_decline(
        &self,
        workspace_id: String,
        request_id: String,
    ) -> Result<String, MobileClientError> {
        let data = self.with_ready_e2ee_engine(&workspace_id, |rt, ws, e| {
            rt.block_on(e.pair_decline_typed(ws, &request_id))
        })?;
        serde_json::to_string(&data).map_err(Into::into)
    }

    /// Lists active workspace devices enriched with decrypted `${workspaceId}:dn` notes.
    pub fn list_devices(
        &self,
        workspace_id: String,
    ) -> Result<Vec<MobileDeviceInfo>, MobileClientError> {
        let devices = self.with_ready_e2ee_engine(&workspace_id, |rt, ws, e| {
            rt.block_on(e.list_devices_typed(ws))
        })?;
        Ok(devices
            .into_iter()
            .map(|d| MobileDeviceInfo {
                device_id: d.device_id,
                membership_id: d.membership_id,
                machine_id: d.machine_id,
                note: d.note,
                note_unverified: d.note_unverified,
                note_by: d.note_by,
                approved_at: d.approved_at,
            })
            .collect())
    }

    /// Writes a device note into the encrypted `${workspaceId}:dn` Flock document.
    pub fn write_device_note(
        &self,
        workspace_id: String,
        target_device_id: String,
        label: String,
        by: Option<String>,
    ) -> Result<bool, MobileClientError> {
        self.ensure_ready()?;
        let ws = self.pregate_workspace_write(&workspace_id)?;
        self.with_ready_e2ee_engine(&ws.0, |rt, ws, e| {
            rt.block_on(e.write_device_note_typed(ws, &target_device_id, &label, by.as_deref()))
        })
    }

    /// Returns the current lifecycle status of this mobile client handle.
    pub fn status(&self) -> MobileClientStatus {
        let active_ws = self.resolved_active_workspace();
        match self.state.lock() {
            Ok(state) => state.facade.to_mobile_status(active_ws.as_ref()),
            Err(_) => MobileClientStatus::Degraded {
                reason: "client state lock poisoned".to_string(),
            },
        }
    }

    /// Returns whether the embedding shell currently marks this client as active.
    pub fn is_active(&self) -> bool {
        match self.state.lock() {
            Ok(state) => state.facade.is_active(),
            Err(_) => false,
        }
    }

    /// Returns the resolved server identifier (`"lody-cloud"` for official cloud).
    pub fn server_id(&self) -> String {
        self.server_id.as_str().to_string()
    }

    /// Returns the official Lody Cloud server identifier constant.
    pub fn official_cloud_server_id(&self) -> String {
        OFFICIAL_CLOUD_SERVER_ID.to_string()
    }

    /// Returns the base data directory configured for this mobile client.
    pub fn base_data_dir(&self) -> String {
        self.base_data_dir.to_string_lossy().into_owned()
    }

    /// Verifies and pins a plaintext workspace against anti-downgrade rules.
    pub fn verify_plaintext_workspace(
        &self,
        workspace_id: String,
    ) -> Result<(), MobileClientError> {
        let ws_id = WorkspaceId(workspace_id.trim().to_string());
        let runtime = self.require_client_runtime()?;
        runtime
            .e2ee_engine()
            .verify_and_pin_mode(&ws_id, &WorkspaceSecurityMode::Plaintext)?;
        Ok(())
    }

    /// Updates whether the active workspace role is read-only (`viewer`/`guest`) without
    /// disabling Streams sync or E2EE unlock/ledger verification.
    pub fn set_workspace_read_only(&self, read_only: bool) -> Result<(), MobileClientError> {
        let active_ws = self.resolved_active_workspace();
        if let Some(ws) = active_ws {
            if let Ok(mut by_ws) = self.workspace_read_only_by_ws.write() {
                by_ws.insert(ws.clone(), read_only);
            }
            if let Ok(guard) = self.client_runtime.read()
                && let Some(ref rt) = *guard
            {
                rt.set_workspace_read_only_for(&ws, read_only);
            }
        } else {
            self.workspace_read_only.store(read_only, Ordering::Release);
            if let Ok(guard) = self.client_runtime.read()
                && let Some(ref rt) = *guard
            {
                rt.set_workspace_read_only(read_only);
            }
        }
        Ok(())
    }

    /// Updates whether `workspace_id` has a read-only (`viewer`/`guest`) role without
    /// affecting sibling workspaces, Streams sync, or E2EE unlock (`REQ-SYNC-05`, `REQ-IOS-01`).
    pub fn set_workspace_read_only_for(
        &self,
        workspace_id: String,
        read_only: bool,
    ) -> Result<(), MobileClientError> {
        let trimmed = workspace_id.trim();
        if trimmed.is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        let ws = WorkspaceId(trimmed.to_string());
        if let Ok(mut by_ws) = self.workspace_read_only_by_ws.write() {
            by_ws.insert(ws.clone(), read_only);
        }
        if let Ok(guard) = self.client_runtime.read()
            && let Some(ref rt) = *guard
        {
            rt.set_workspace_read_only_for(&ws, read_only);
        }
        Ok(())
    }

    /// Returns whether write operations are gated by a read-only workspace role for the active
    /// workspace (or default policy when no active workspace is selected).
    pub fn workspace_read_only(&self) -> bool {
        let active_ws = self.resolved_active_workspace();
        if let Some(ws) = active_ws {
            if let Ok(guard) = self.client_runtime.read()
                && let Some(ref rt) = *guard
            {
                return rt.workspace_read_only_for(&ws);
            }
            if let Ok(by_ws) = self.workspace_read_only_by_ws.read()
                && let Some(ro) = by_ws.get(&ws).copied()
            {
                return ro;
            }
        } else if let Ok(guard) = self.client_runtime.read()
            && let Some(ref rt) = *guard
        {
            return rt.workspace_read_only();
        }
        self.workspace_read_only.load(Ordering::Acquire)
    }

    /// Mints or returns a cached scoped encrypted attachment token for `workspace_id`
    /// via verified `content_grant` (`e2eeContent:contentStreamsToken`).
    pub fn e2ee_attachment_token(&self, workspace_id: String) -> Result<String, MobileClientError> {
        self.refresh_e2ee_attachment_token(workspace_id, false)
    }

    /// Mints (or returns cached unless `force_refresh` is true) a scoped encrypted attachment
    /// token for `workspace_id`, enforcing the canonical E2EE read custody pre-gate
    /// (`e2ee_upgrade_required` > `e2ee_device_revoked` > `e2ee_workspace_locked`) while
    /// permitting unlocked `SealingHeld` / Guest readers.
    pub fn refresh_e2ee_attachment_token(
        &self,
        workspace_id: String,
        force_refresh: bool,
    ) -> Result<String, MobileClientError> {
        let trimmed = workspace_id.trim();
        if trimmed.is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        self.ensure_ready()?;
        let runtime = self.require_client_runtime()?;
        let engine = runtime.e2ee_engine().as_ref();
        let backend = self
            .mobile_backend
            .read()
            .map_err(|_| MobileClientError::internal("mobile backend lock poisoned"))?
            .as_ref()
            .cloned()
            .ok_or_else(|| {
                MobileClientError::unavailable("production backend is not attached on this client")
            })?;
        let ws_id = WorkspaceId(trimmed.to_string());
        let security_mode = engine.workspace_security_mode(&ws_id);
        if matches!(security_mode, WorkspaceSecurityMode::Plaintext) {
            drop(backend.evict_attachment_token(&ws_id));
            return Err(MobileClientError::invalid_input(format!(
                "workspace '{}' is plaintext; e2ee attachment token not applicable",
                ws_id.0
            )));
        }
        let pregate_res = self
            .tokio_runtime
            .block_on(check_workspace_e2ee_read_pregate(&runtime, &ws_id));
        if let Err(err) = pregate_res {
            drop(backend.evict_attachment_token(&ws_id));
            return Err(err.into());
        }
        let WorkspaceSecurityMode::Encrypted { genesis_hash } = security_mode else {
            drop(backend.evict_attachment_token(&ws_id));
            return Err(MobileClientError::new(
                lody_ports::ErrorCode::Forbidden.as_str(),
                "e2ee_workspace_locked",
            ));
        };

        if force_refresh {
            backend.evict_attachment_token(&ws_id)?;
        } else if let Some(cached) = backend.cached_attachment_token(&ws_id)? {
            return Ok(cached.token);
        }

        if let Err(err) = self
            .tokio_runtime
            .block_on(engine.content_grant(&ws_id, &genesis_hash))
        {
            drop(backend.evict_attachment_token(&ws_id));
            return Err(err.into());
        }
        let minted = backend.cached_attachment_token(&ws_id)?.ok_or_else(|| {
            MobileClientError::unavailable(
                "e2ee attachmentToken missing from contentStreamsToken reply",
            )
        })?;
        Ok(minted.token)
    }
}

#[cfg(test)]
mod entry_gates_tests;
#[cfg(test)]
mod lib_tests;
