//! UniFFI 0.32.2 mobile FFI bridge exposing `lody-client` and `lody-core`
//! primitives to iOS (Swift) and Android (Kotlin) shells under decision 2A.
//!
//! Hard invariants (`apps/cli-rs/AGENTS.md`):
//! - Open `RepoEngine` with `default_streams_url: None`; suspend `RepoEngine` and `SqliteE2eeStore` before
//!   iOS backgrounding (`0xdead10cc` protection) to release SQLite WAL/file locks.
//! - Roll `MobileFacadeState` cleanly back to `Stopped` if `start_inner` fails so callers can safely retry.

#![recursion_limit = "256"]

pub mod attachments_ffi;
pub mod callbacks;
pub mod command_json;
mod prod_backend;
mod system_clock;
pub mod today;
pub mod types;

pub use attachments_ffi::{MobileEncryptedAttachmentChunk, MobileSealedAttachment};
pub use callbacks::{
    MobileAuthBridge, MobileEventListener, MobileEventListenerV2, MobileKekCustodyBridge,
    MobileLoroKekCustody, MobilePasskeyBridge, MobilePasskeyBridgeV2,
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
    MobileCatalogEvent, MobileClientConfig, MobileClientError, MobileClientEvent,
    MobileClientEventKind, MobileClientEventKindV2, MobileClientEventV2, MobileClientStatus,
    MobileDeviceInfo, MobileE2eeState, MobileE2eeStateV2, MobileExternalDocUpdate,
    MobileMemoryTrimResult, MobileNotificationSubkey, MobileOpenedDoc,
    MobilePasskeyAssertionOutcome, MobilePasskeyRegistrationOutcome, MobilePendingPairing,
    MobileProductionConfig, MobileSessionEvent, MobileWorkspaceSecurityMode,
};

use callbacks::{MobileHostBridgeAdapter, MobileRpcHttp};
use command_json::{encode_reply_envelope, parse_command_envelope};
use lody_client::runtime::DEFAULT_REMOTE_ID;
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientEvent, ClientEventKind, ClientHostBridge, ClientReply,
    ClientStartConfig, E2eeStateV2, LodyClientPort, LodyClientRuntime, StreamsRemoteMachineRpc,
};
use lody_core::{
    BackendCapabilities, BackendNetworkPolicy, LodyControlBackend, OFFICIAL_CLOUD_SERVER_ID,
    ServerId, ServerProfile, WellKnownDiscoveryDoc, normalize_server_origin,
};
use lody_ports::{
    CapabilitySet, ClockPort, PlatformCapability, UserId, WorkspaceId, WorkspaceSecurityMode,
};
#[cfg(feature = "sqlite-store")]
use loro_e2ee::SqliteE2eeStore;
use loro_repo_client::{ClientOptions, RepoClient};
use loro_repo_engine::{
    ContentProtector, LodyKeyringProtector, OpenDirOptions, RepoEngine, SuspendMemoryBudget,
    SuspendOptions,
};
use prod_backend::{MobileConvexControlBackend, build_production_e2ee_engine};
use serde_json::{Value, json};
use std::collections::BTreeMap;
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
    event_listener_v2: Option<Arc<dyn MobileEventListenerV2>>,
}

struct ProductionStoragePlan {
    profile: ServerProfile,
    user_id: Option<UserId>,
    repo_client: Arc<RepoClient>,
    #[cfg(feature = "sqlite-store")]
    e2ee_store: Arc<SqliteE2eeStore>,
}

struct OpenExternalDocEntry {
    workspace_id: WorkspaceId,
    doc_id: String,
    forwarder_task: Option<JoinHandle<()>>,
}

enum MobileFacadeState {
    Stopped,
    Starting {
        bridges: AttachedBridges,
        event_forwarder: Option<JoinHandle<()>>,
    },
    Running {
        active: bool,
        bridges: AttachedBridges,
        event_forwarder: Option<JoinHandle<()>>,
    },
    Suspended {
        bridges: AttachedBridges,
        event_forwarder: Option<JoinHandle<()>>,
    },
    Degraded {
        reason: String,
        bridges: AttachedBridges,
        event_forwarder: Option<JoinHandle<()>>,
    },
}

impl MobileFacadeState {
    fn is_stopped(&self) -> bool {
        matches!(self, Self::Stopped)
    }

    fn is_active(&self) -> bool {
        matches!(self, Self::Running { active: true, .. })
    }

    fn bridges(&self) -> Option<&AttachedBridges> {
        match self {
            Self::Stopped => None,
            Self::Starting { bridges, .. }
            | Self::Running { bridges, .. }
            | Self::Suspended { bridges, .. }
            | Self::Degraded { bridges, .. } => Some(bridges),
        }
    }

    fn to_mobile_status(&self, active_workspace: Option<&WorkspaceId>) -> MobileClientStatus {
        match self {
            Self::Stopped => MobileClientStatus::Stopped,
            Self::Starting { .. } => MobileClientStatus::Starting,
            Self::Running { .. } => MobileClientStatus::Ready {
                active_workspace: active_workspace.map(|w| w.0.clone()),
            },
            Self::Suspended { .. } => MobileClientStatus::Suspended,
            Self::Degraded { reason, .. } => MobileClientStatus::Degraded {
                reason: reason.clone(),
            },
        }
    }

    fn replace_event_forwarder(&mut self, task: JoinHandle<()>) {
        let slot = match self {
            Self::Stopped => {
                task.abort();
                return;
            }
            Self::Starting {
                event_forwarder, ..
            }
            | Self::Running {
                event_forwarder, ..
            }
            | Self::Suspended {
                event_forwarder, ..
            }
            | Self::Degraded {
                event_forwarder, ..
            } => event_forwarder,
        };
        if let Some(prev) = slot.replace(task) {
            prev.abort();
        }
    }

    fn take_to_stopped(&mut self) -> (bool, Option<JoinHandle<()>>, Option<AttachedBridges>) {
        match std::mem::replace(self, Self::Stopped) {
            Self::Stopped => (true, None, None),
            Self::Starting {
                bridges,
                event_forwarder,
            }
            | Self::Running {
                bridges,
                event_forwarder,
                ..
            }
            | Self::Suspended {
                bridges,
                event_forwarder,
            }
            | Self::Degraded {
                bridges,
                event_forwarder,
                ..
            } => (false, event_forwarder, Some(bridges)),
        }
    }

    fn transition_to_running(&mut self, active: bool) -> bool {
        let prev = std::mem::replace(self, Self::Stopped);
        match prev {
            Self::Starting {
                bridges,
                event_forwarder,
            }
            | Self::Running {
                bridges,
                event_forwarder,
                ..
            }
            | Self::Suspended {
                bridges,
                event_forwarder,
            }
            | Self::Degraded {
                bridges,
                event_forwarder,
                ..
            } => {
                *self = Self::Running {
                    active,
                    bridges,
                    event_forwarder,
                };
                true
            }
            Self::Stopped => false,
        }
    }

    fn transition_to_degraded(&mut self, reason: String) -> bool {
        let prev = std::mem::replace(self, Self::Stopped);
        match prev {
            Self::Starting {
                bridges,
                event_forwarder,
            }
            | Self::Running {
                bridges,
                event_forwarder,
                ..
            }
            | Self::Suspended {
                bridges,
                event_forwarder,
            }
            | Self::Degraded {
                bridges,
                event_forwarder,
                ..
            } => {
                *self = Self::Degraded {
                    reason,
                    bridges,
                    event_forwarder,
                };
                true
            }
            Self::Stopped => false,
        }
    }

    fn transition_to_suspended(&mut self) -> bool {
        let prev = std::mem::replace(self, Self::Stopped);
        match prev {
            Self::Stopped => false,
            Self::Suspended {
                bridges,
                event_forwarder,
            } => {
                *self = Self::Suspended {
                    bridges,
                    event_forwarder,
                };
                false
            }
            Self::Starting {
                bridges,
                event_forwarder,
            }
            | Self::Running {
                bridges,
                event_forwarder,
                ..
            }
            | Self::Degraded {
                bridges,
                event_forwarder,
                ..
            } => {
                *self = Self::Suspended {
                    bridges,
                    event_forwarder,
                };
                true
            }
        }
    }
}

struct ClientLifecycleState {
    facade: MobileFacadeState,
    active_workspace: Option<WorkspaceId>,
    next_seq: Arc<AtomicU64>,
    next_doc_handle_id: u64,
    open_docs: BTreeMap<String, OpenExternalDocEntry>,
}

impl ClientLifecycleState {
    fn new(initial_workspace_id: Option<WorkspaceId>) -> Self {
        Self {
            facade: MobileFacadeState::Stopped,
            active_workspace: initial_workspace_id,
            next_seq: Arc::new(AtomicU64::new(1)),
            next_doc_handle_id: 1,
            open_docs: BTreeMap::new(),
        }
    }

    fn allocate_seq(&self) -> u64 {
        self.next_seq.fetch_add(1, Ordering::Relaxed)
    }

    fn allocate_doc_handle_id(&mut self) -> String {
        let id = self.next_doc_handle_id;
        self.next_doc_handle_id = self.next_doc_handle_id.saturating_add(1);
        format!("extdoc-{id}")
    }
}

/// UniFFI facade wrapping the shared L2 client SDK for iOS and Android hosts.
#[derive(uniffi::Object)]
pub struct MobileLodyClient {
    server_id: ServerId,
    base_data_dir: PathBuf,
    read_only_offline: bool,
    workspace_read_only: AtomicBool,
    system_clock: Arc<SystemClock>,
    clock: Arc<dyn ClockPort>,
    client_port: RwLock<Option<Arc<dyn LodyClientPort>>>,
    client_runtime: RwLock<Option<Arc<LodyClientRuntime>>>,
    mobile_backend: RwLock<Option<Arc<MobileConvexControlBackend>>>,
    repo_engine: RwLock<Option<Arc<RepoEngine>>>,
    production_plan: Option<ProductionStoragePlan>,
    tokio_runtime: tokio::runtime::Runtime,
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

/// Constructs a bare [`MobileLodyClient`] facade shell for callers that explicitly inject a
/// [`LodyClientPort`] via `attach_client_port`.
///
/// Without an attached `client_port` or production storage (`open_mobile_lody_client_production`),
/// lifecycle start stays degraded (`Unavailable`) and never emits `Ready` or empty writes.
#[uniffi::export]
pub fn create_mobile_lody_client(
    config: MobileClientConfig,
) -> Result<Arc<MobileLodyClient>, MobileClientError> {
    ensure_rustls_crypto_provider();
    if config.base_data_dir.trim().is_empty() {
        return Err(MobileClientError::invalid_input(
            "base_data_dir must not be empty",
        ));
    }
    let server_id = if config.server_id.trim().is_empty() {
        ServerId::official_cloud()
    } else {
        ServerId::new(config.server_id)?
    };
    let initial_workspace_id = parse_optional_workspace_id(config.initial_workspace_id)?;
    let tokio_runtime = build_tokio_runtime()?;

    let system_clock = Arc::new(SystemClock::new());
    let clock: Arc<dyn ClockPort> = Arc::clone(&system_clock) as Arc<dyn ClockPort>;
    let today = Arc::new(today::MobileTodayState::new(Arc::clone(&clock)));

    Ok(Arc::new(MobileLodyClient {
        server_id,
        base_data_dir: PathBuf::from(config.base_data_dir),
        read_only_offline: config.read_only_offline,
        workspace_read_only: AtomicBool::new(false),
        system_clock,
        clock,
        client_port: RwLock::new(None),
        client_runtime: RwLock::new(None),
        mobile_backend: RwLock::new(None),
        repo_engine: RwLock::new(None),
        production_plan: None,
        tokio_runtime,
        state: Mutex::new(ClientLifecycleState::new(initial_workspace_id)),
        today,
    }))
}

/// Opens a production-backed [`MobileLodyClient`] wired to a real on-disk `RepoEngine`,
/// `SqliteE2eeStore`, in-process `RepoClient`, and `LodyClientRuntime`.
///
/// Fails closed with `Unavailable` if `base_data_dir` storage cannot be opened.
#[uniffi::export]
pub fn open_mobile_lody_client_production(
    config: MobileProductionConfig,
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
    let repo_engine = RepoEngine::open_dir_with(
        &repo_dir,
        OpenDirOptions {
            lock_directory: true,
            protector: Some(protector),
            // Remotes are explicitly configured per workspace by `LodyClientRuntime` after passing
            // the E2EE anti-downgrade gate and minting a scoped content grant (`R18` safe).
            default_streams_url: None,
        },
    )
    .map_err(|err| {
        MobileClientError::unavailable(format!("failed to open mobile RepoEngine: {err}"))
    })?;

    #[cfg(feature = "sqlite-store")]
    let e2ee_store = {
        let store_path = base_dir.join("e2ee.sqlite3");
        Arc::new(SqliteE2eeStore::open(&store_path).map_err(|err| {
            MobileClientError::unavailable(format!(
                "failed to open SqliteE2eeStore '{}': {err}",
                store_path.display()
            ))
        })?)
    };

    #[cfg(not(feature = "sqlite-store"))]
    return Err(MobileClientError::unavailable(
        "sqlite-store feature is disabled; cannot open production E2EE store",
    ));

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
        network: BackendNetworkPolicy::default(),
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
        system_clock,
        clock,
        client_port: RwLock::new(None),
        client_runtime: RwLock::new(None),
        mobile_backend: RwLock::new(None),
        repo_engine: RwLock::new(Some(repo_engine)),
        production_plan: Some(ProductionStoragePlan {
            profile,
            user_id,
            repo_client,
            #[cfg(feature = "sqlite-store")]
            e2ee_store,
        }),
        tokio_runtime,
        state: Mutex::new(ClientLifecycleState::new(initial_workspace_id)),
        today,
    }))
}

fn client_event_kind_to_v2(
    kind: ClientEventKind,
    include_e2ee_v1: bool,
) -> Option<MobileClientEventKindV2> {
    match kind {
        ClientEventKind::Catalog(ev) => Some(MobileClientEventKindV2::Catalog { event: ev.into() }),
        ClientEventKind::Session(ev) => Some(MobileClientEventKindV2::Session { event: ev.into() }),
        ClientEventKind::Status(status) => Some(MobileClientEventKindV2::Status {
            status: status.into(),
        }),
        ClientEventKind::Runtime { event_json } => {
            Some(MobileClientEventKindV2::Runtime { event_json })
        }
        ClientEventKind::E2ee(state) => {
            if !include_e2ee_v1 {
                return None;
            }
            let mapped = match MobileE2eeState::from(state) {
                MobileE2eeState::Locked { workspace_id } => MobileE2eeStateV2::Locked {
                    workspace_id,
                    genesis_hash: None,
                },
                MobileE2eeState::Unlocked {
                    workspace_id,
                    genesis_hash,
                } => MobileE2eeStateV2::Unlocked {
                    workspace_id,
                    genesis_hash,
                    epoch: None,
                    can_seal_writes: true,
                    installed_epochs: Vec::new(),
                    write_grace_deadline_ms: None,
                },
                MobileE2eeState::Pairing {
                    workspace_id,
                    lookup_id,
                } => MobileE2eeStateV2::AwaitingApproval {
                    workspace_id,
                    channel_id: lookup_id.unwrap_or_default(),
                },
                MobileE2eeState::PendingApproval {
                    workspace_id,
                    request_id,
                } => MobileE2eeStateV2::AwaitingApproval {
                    workspace_id,
                    channel_id: request_id.unwrap_or_default(),
                },
                MobileE2eeState::UpgradeBlocked {
                    workspace_id,
                    reason,
                    ..
                } => MobileE2eeStateV2::UpgradeRequired {
                    workspace_id,
                    upgrade_required: reason,
                },
                MobileE2eeState::PinRejected {
                    workspace_id,
                    reason,
                } => {
                    if let Some(rest) = reason.strip_prefix("pending_wipe:") {
                        MobileE2eeStateV2::PendingWipe {
                            workspace_id,
                            wiped_reason: rest.to_string(),
                        }
                    } else if let Some(rest) = reason.strip_prefix("revoked:") {
                        MobileE2eeStateV2::Wiped {
                            workspace_id,
                            wiped_reason: rest.to_string(),
                        }
                    } else {
                        MobileE2eeStateV2::Locked {
                            workspace_id,
                            genesis_hash: None,
                        }
                    }
                }
            };
            Some(MobileClientEventKindV2::E2ee { state: mapped })
        }
    }
}

fn map_runtime_call_error(method: &str, err: lody_ports::PortError) -> MobileClientError {
    if err.code == lody_ports::ErrorCode::CapabilityUnavailable
        && !lody_mobile_projection::is_supported_method(method)
    {
        return MobileClientError::unsupported_method(err.message);
    }
    err.into()
}

fn json_string_field<'a>(obj: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter()
        .find_map(|k| obj.get(*k).and_then(Value::as_str))
}

fn json_u64_field(obj: &Value, keys: &[&str]) -> Option<u64> {
    keys.iter()
        .find_map(|k| obj.get(*k).and_then(Value::as_u64))
}

impl MobileLodyClient {
    /// Attaches a concrete [`LodyClientPort`] implementation. If the client has already been
    /// started in degraded/awaiting-port mode, promotes it to `Ready` and emits `Ready`.
    pub fn attach_client_port(
        &self,
        port: Arc<dyn LodyClientPort>,
    ) -> Result<(), MobileClientError> {
        {
            let mut guard = self
                .client_port
                .write()
                .map_err(|_| MobileClientError::internal("client port lock poisoned"))?;
            *guard = Some(Arc::clone(&port));
        }
        self.spawn_event_forwarder_if_started(&port)?;
        let promote_ready = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            if matches!(
                state.facade,
                MobileFacadeState::Degraded { .. } | MobileFacadeState::Starting { .. }
            ) && state.facade.transition_to_running(true)
            {
                Some(
                    state
                        .facade
                        .to_mobile_status(state.active_workspace.as_ref()),
                )
            } else {
                None
            }
        };
        if let Some(status) = promote_ready {
            self.emit_status_event(status)?;
        }
        Ok(())
    }

    /// Attaches a concrete [`RepoEngine`] so `suspend()`, `resume()`, and `trim_memory()`
    /// forward directly to the underlying storage engine.
    pub fn attach_repo_engine(&self, engine: Arc<RepoEngine>) -> Result<(), MobileClientError> {
        let mut guard = self
            .repo_engine
            .write()
            .map_err(|_| MobileClientError::internal("repo engine lock poisoned"))?;
        *guard = Some(engine);
        Ok(())
    }

    /// Attaches a full production `RepoEngine`, `RepoClient`, and `LodyClientPort` together,
    /// wiring `TodayManager` directly onto `RepoClient`.
    pub fn attach_production_runtime(
        &self,
        repo_engine: Arc<RepoEngine>,
        repo_client: Arc<RepoClient>,
        e2ee_engine: Option<Arc<dyn ClientE2eeEngine>>,
        remote_id: Option<String>,
        port: Arc<dyn LodyClientPort>,
    ) -> Result<(), MobileClientError> {
        self.attach_repo_engine(repo_engine)?;
        self.today
            .manager
            .attach_repo_client(repo_client, e2ee_engine, remote_id);
        self.attach_client_port(port)
    }

    fn spawn_event_forwarder_if_started(
        &self,
        port: &Arc<dyn LodyClientPort>,
    ) -> Result<(), MobileClientError> {
        let (listener_v1, listener_v2, seq_counter) = {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let Some(bridges) = state.facade.bridges() else {
                return Ok(());
            };
            (
                bridges.event_listener.clone(),
                bridges.event_listener_v2.clone(),
                Arc::clone(&state.next_seq),
            )
        };

        let has_e2ee_v2_sink = if let Some(ref l2) = listener_v2
            && let Some(e2ee) = port.e2ee_engine()
        {
            let l2_cb = Arc::clone(l2);
            let clock_cb = Arc::clone(&self.clock);
            let seq_cb = Arc::clone(&seq_counter);
            e2ee.attach_event_sink_v2(Arc::new(move |state_v2: E2eeStateV2| {
                let seq = seq_cb.fetch_add(1, Ordering::Relaxed);
                l2_cb.on_client_event_v2(MobileClientEventV2 {
                    seq,
                    timestamp_ms: clock_cb.now_epoch_ms().as_u64(),
                    kind: MobileClientEventKindV2::E2ee {
                        state: state_v2.into(),
                    },
                });
            }));
            true
        } else {
            false
        };

        let mut rx = self.tokio_runtime.block_on(port.subscribe_events())?;
        let port_for_lag = Arc::clone(port);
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
                        if let Some(ref l1) = listener_v1 {
                            l1.on_client_event(MobileClientEvent {
                                seq: seq_counter.fetch_add(1, Ordering::Relaxed),
                                timestamp_ms: timestamp_ms.as_u64(),
                                kind: kind.clone().into(),
                            });
                        }
                        if let Some(ref l2) = listener_v2
                            && let Some(kind_v2) = client_event_kind_to_v2(kind, !has_e2ee_v2_sink)
                        {
                            l2.on_client_event_v2(MobileClientEventV2 {
                                seq: seq_counter.fetch_add(1, Ordering::Relaxed),
                                timestamp_ms: timestamp_ms.as_u64(),
                                kind: kind_v2,
                            });
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::warn!(
                            skipped,
                            "mobile client event listener lagged; re-emitting status snapshot to self-heal"
                        );
                        let now_ms = clock_for_lag.now_epoch_ms().as_u64();
                        let status_kind = lody_client::ClientEventKind::Status(
                            lody_client::ClientStatus::Ready {
                                active_workspace: active_workspace.clone(),
                            },
                        );
                        if let Some(ref l1) = listener_v1 {
                            l1.on_client_event(MobileClientEvent {
                                seq: seq_counter.fetch_add(1, Ordering::Relaxed),
                                timestamp_ms: now_ms,
                                kind: status_kind.clone().into(),
                            });
                        }
                        if let Some(ref l2) = listener_v2 {
                            if let Some(kind_v2) =
                                client_event_kind_to_v2(status_kind, !has_e2ee_v2_sink)
                            {
                                l2.on_client_event_v2(MobileClientEventV2 {
                                    seq: seq_counter.fetch_add(1, Ordering::Relaxed),
                                    timestamp_ms: now_ms,
                                    kind: kind_v2,
                                });
                            }
                            if let Some(ref ws) = active_workspace
                                && let Some(e2ee) = port_for_lag.e2ee_engine()
                                && let Ok(Some(state_v2)) = e2ee.state_v2(ws).await
                            {
                                l2.on_client_event_v2(MobileClientEventV2 {
                                    seq: seq_counter.fetch_add(1, Ordering::Relaxed),
                                    timestamp_ms: now_ms,
                                    kind: MobileClientEventKindV2::E2ee {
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

    fn attached_port(&self) -> Result<Option<Arc<dyn LodyClientPort>>, MobileClientError> {
        let guard = self
            .client_port
            .read()
            .map_err(|_| MobileClientError::internal("client port lock poisoned"))?;
        Ok(guard.as_ref().map(Arc::clone))
    }

    fn require_client_port(&self) -> Result<Arc<dyn LodyClientPort>, MobileClientError> {
        self.attached_port()?.ok_or_else(|| {
            MobileClientError::unavailable("client_port is not attached on this mobile client")
        })
    }

    fn attached_repo_engine(&self) -> Result<Option<Arc<RepoEngine>>, MobileClientError> {
        let guard = self
            .repo_engine
            .read()
            .map_err(|_| MobileClientError::internal("repo engine lock poisoned"))?;
        Ok(guard.as_ref().map(Arc::clone))
    }

    fn require_repo_engine(&self) -> Result<Arc<RepoEngine>, MobileClientError> {
        self.attached_repo_engine()?.ok_or_else(|| {
            MobileClientError::unavailable(
                "storage RepoEngine is not attached on this mobile client",
            )
        })
    }

    pub(crate) fn require_writable(&self) -> Result<(), MobileClientError> {
        if self.workspace_read_only.load(Ordering::Acquire) {
            return Err(MobileClientError::new(
                lody_ports::ErrorCode::Forbidden.as_str(),
                "workspace_read_only",
            ));
        }
        Ok(())
    }

    pub(crate) fn check_inbound_gate(
        &self,
        ws_id: &WorkspaceId,
        bytes: &[u8],
    ) -> Result<Vec<u8>, MobileClientError> {
        let port = self.require_client_port()?;
        let Some(engine) = port.e2ee_engine() else {
            return Err(MobileClientError::unavailable(
                "e2ee_engine is not available on attached client_port",
            ));
        };
        self.tokio_runtime
            .block_on(engine.open_inbound_bytes(ws_id, bytes))
            .map_err(Into::into)
    }

    fn emit_status_event(&self, status: MobileClientStatus) -> Result<(), MobileClientError> {
        let (listener_v1, listener_v2, seq_v1, seq_v2) = {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let (l1, l2) = match state.facade.bridges() {
                Some(bridges) => (
                    bridges.event_listener.clone(),
                    bridges.event_listener_v2.clone(),
                ),
                None => (None, None),
            };
            let s1 = state.allocate_seq();
            let s2 = state.allocate_seq();
            (l1, l2, s1, s2)
        };
        let ts = self.clock.now_epoch_ms().as_u64();
        if let Some(l1) = listener_v1 {
            l1.on_client_event(MobileClientEvent {
                seq: seq_v1,
                timestamp_ms: ts,
                kind: MobileClientEventKind::Status {
                    status: status.clone(),
                },
            });
        }
        if let Some(l2) = listener_v2 {
            l2.on_client_event_v2(MobileClientEventV2 {
                seq: seq_v2,
                timestamp_ms: ts,
                kind: MobileClientEventKindV2::Status { status },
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
            MobileFacadeState::Running { .. } => {
                drop(state);
                drop(self.require_client_port()?);
                Ok(())
            }
            MobileFacadeState::Stopped => Err(MobileClientError::conflict(
                "mobile client is stopped; call start() first",
            )),
            MobileFacadeState::Starting { .. } => Err(MobileClientError::conflict(
                "mobile client is still starting",
            )),
            MobileFacadeState::Suspended { .. } => Err(MobileClientError::conflict(
                "mobile client is suspended; call resume() first",
            )),
            MobileFacadeState::Degraded { reason, .. } => {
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

    fn execute_e2ee_action(
        &self,
        workspace_id: &str,
        action: &str,
        payload: Value,
    ) -> Result<Value, MobileClientError> {
        if workspace_id.trim().is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        self.ensure_ready()?;
        let port = self.require_client_port()?;
        let reply = self
            .tokio_runtime
            .block_on(port.execute(ClientCommand::E2ee {
                workspace_id: WorkspaceId(workspace_id.to_string()),
                action: action.to_string(),
                payload,
            }))?;
        match reply {
            ClientReply::Json { data, .. } => Ok(data),
            other => Err(MobileClientError::internal(format!(
                "unexpected non-json reply for e2ee action '{action}': {other:?}"
            ))),
        }
    }

    fn start_inner(
        &self,
        auth_bridge: Arc<dyn MobileAuthBridge>,
        kek_custody: Option<Arc<dyn MobileKekCustodyBridge>>,
        passkey_v1: Option<Arc<dyn MobilePasskeyBridge>>,
        passkey_v2: Option<Arc<dyn MobilePasskeyBridgeV2>>,
        event_listener: Option<Arc<dyn MobileEventListener>>,
        event_listener_v2: Option<Arc<dyn MobileEventListenerV2>>,
    ) -> Result<(), MobileClientError> {
        ensure_rustls_crypto_provider();
        let host_bridge = Arc::new(MobileHostBridgeAdapter::new(
            auth_bridge,
            kek_custody.clone(),
            passkey_v1,
            passkey_v2,
        ));

        let active_workspace = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            if !state.facade.is_stopped() {
                return Err(MobileClientError::conflict(
                    "mobile client is already started",
                ));
            }
            state.facade = MobileFacadeState::Starting {
                bridges: AttachedBridges {
                    host_bridge: Arc::clone(&host_bridge),
                    kek_custody,
                    event_listener,
                    event_listener_v2,
                },
                event_forwarder: None,
            };
            state.active_workspace.clone()
        };

        struct StartRollbackGuard<'a> {
            client: &'a MobileLodyClient,
            armed: bool,
            started_runtime: Option<Arc<LodyClientRuntime>>,
        }

        impl Drop for StartRollbackGuard<'_> {
            fn drop(&mut self) {
                if !self.armed {
                    return;
                }
                self.armed = false;
                if let Some(rt) = self.started_runtime.take() {
                    drop(self.client.tokio_runtime.block_on(rt.stop()));
                }
                self.client.today.close_all();
                if let Ok(mut guard) = self.client.client_port.write() {
                    *guard = None;
                }
                if let Ok(mut guard) = self.client.client_runtime.write() {
                    *guard = None;
                }
                if let Ok(mut guard) = self.client.mobile_backend.write() {
                    *guard = None;
                }
                if let Ok(mut state) = self.client.state.lock() {
                    let (_, forwarder, _) = state.facade.take_to_stopped();
                    if let Some(task) = forwarder {
                        task.abort();
                    }
                }
            }
        }

        let mut rollback = StartRollbackGuard {
            client: self,
            armed: true,
            started_runtime: None,
        };

        // Ensure RepoEngine and SqliteE2eeStore are resumed if `start()` is called again after `stop()`.
        if let Some(repo_engine) = self.attached_repo_engine()?
            && repo_engine.lifecycle_state() == loro_repo_engine::EngineLifecycleState::Suspended
        {
            self.tokio_runtime
                .block_on(repo_engine.resume())
                .map_err(|err| {
                    MobileClientError::unavailable(format!("RepoEngine::resume failed: {err}"))
                })?;
        }
        #[cfg(feature = "sqlite-store")]
        if let Some(ref plan) = self.production_plan
            && plan.e2ee_store.is_suspended()
        {
            plan.e2ee_store.resume_storage().map_err(|err| {
                MobileClientError::unavailable(format!("SqliteE2eeStore::resume failed: {err}"))
            })?;
        }

        // If constructed via `open_mobile_lody_client_production` and no external port was
        // overridden, assemble the real SQLite-backed `LoroE2eeRuntimeEngine` + `LodyClientRuntime`
        // wired to `lody-backend` (`ConvexControlBackend` + `ConvexE2eeBackend`).
        if self.attached_port()?.is_none()
            && let Some(ref plan) = self.production_plan
        {
            #[cfg(feature = "sqlite-store")]
            {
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
                let lody_e2ee_engine = build_production_e2ee_engine(
                    Arc::clone(&plan.repo_client),
                    Arc::clone(&backend),
                    Arc::clone(&host_bridge_dyn),
                    Arc::clone(&plan.e2ee_store),
                    plan.profile.clone(),
                    self.read_only_offline,
                    Arc::clone(&self.clock),
                    jwt_broker,
                    cloud_rpc,
                );
                if !self.read_only_offline {
                    let rpc_http = Arc::new(MobileRpcHttp::new(&plan.profile.network)?);
                    host_bridge.attach_remote_rpc(Arc::new(StreamsRemoteMachineRpc::new(
                        &lody_e2ee_engine,
                        rpc_http,
                    )))?;
                }
                let e2ee_engine: Arc<dyn ClientE2eeEngine> = lody_e2ee_engine;
                let runtime = Arc::new(LodyClientRuntime::new(
                    Arc::clone(&plan.repo_client),
                    backend,
                    host_bridge_dyn,
                    Arc::clone(&e2ee_engine),
                    Arc::clone(&self.clock),
                ));
                runtime.set_workspace_read_only(self.workspace_read_only.load(Ordering::Acquire));
                self.tokio_runtime
                    .block_on(runtime.start(ClientStartConfig {
                        server_profile: plan.profile.clone(),
                        base_data_dir: self.base_data_dir.clone(),
                        initial_workspace_id: active_workspace.clone(),
                        read_only_offline: self.read_only_offline,
                    }))?;
                rollback.started_runtime = Some(Arc::clone(&runtime));
                let remote_id = if self.read_only_offline {
                    None
                } else {
                    plan.profile
                        .discovery
                        .streams_sync_url
                        .as_ref()
                        .map(|_| DEFAULT_REMOTE_ID.to_string())
                };
                self.today.attach_runtime(
                    Arc::clone(&plan.repo_client),
                    Some(e2ee_engine),
                    remote_id,
                    &runtime,
                );
                {
                    let mut guard = self
                        .mobile_backend
                        .write()
                        .map_err(|_| MobileClientError::internal("mobile backend lock poisoned"))?;
                    *guard = Some(mobile_backend);
                }
                {
                    let mut guard = self
                        .client_runtime
                        .write()
                        .map_err(|_| MobileClientError::internal("client runtime lock poisoned"))?;
                    *guard = Some(Arc::clone(&runtime));
                }
                let mut guard = self
                    .client_port
                    .write()
                    .map_err(|_| MobileClientError::internal("client port lock poisoned"))?;
                *guard = Some(runtime);
            }
        }

        if let Some(port) = self.attached_port()? {
            self.spawn_event_forwarder_if_started(&port)?;
            let ready_status = MobileClientStatus::Ready {
                active_workspace: active_workspace.map(|w| w.0),
            };
            {
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
                state.facade.transition_to_running(true);
            }
            rollback.armed = false;
            rollback.started_runtime = None;
            self.emit_status_event(ready_status)
        } else {
            // Audit-3 / Audit-6a: Never emit `Ready` when neither `client_port` nor
            // production storage is attached; enter `Degraded` (`Unavailable`) instead.
            let reason = "unavailable: client_port or production storage not attached".to_string();
            let degraded_status = MobileClientStatus::Degraded {
                reason: reason.clone(),
            };
            {
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
                state.facade.transition_to_degraded(reason);
            }
            rollback.armed = false;
            rollback.started_runtime = None;
            self.emit_status_event(degraded_status)
        }
    }
}

#[uniffi::export]
impl MobileLodyClient {
    /// Starts the mobile client facade using V1 host callback bridges.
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
            None,
            Some(Arc::from(event_listener)),
            None,
        )
    }

    /// Starts the mobile client facade with typed V2 Passkey & Event bridges
    /// (carrying explicit `user_verified`, `prf_enabled`, `prf_output`, and [`MobileE2eeStateV2`]).
    pub fn start_v2(
        &self,
        auth_bridge: Box<dyn MobileAuthBridge>,
        kek_custody: Option<Box<dyn MobileKekCustodyBridge>>,
        passkey_bridge_v2: Option<Box<dyn MobilePasskeyBridgeV2>>,
        event_listener_v2: Box<dyn MobileEventListenerV2>,
    ) -> Result<(), MobileClientError> {
        self.start_inner(
            Arc::from(auth_bridge),
            kek_custody.map(Arc::from),
            None,
            passkey_bridge_v2.map(Arc::from),
            None,
            Some(Arc::from(event_listener_v2)),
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
            MobileFacadeState::Running {
                active: is_active, ..
            } => {
                *is_active = active;
            }
            MobileFacadeState::Starting { .. }
            | MobileFacadeState::Suspended { .. }
            | MobileFacadeState::Degraded { .. } => {}
        }
        Ok(())
    }

    /// Suspends background synchronization and drains in-flight work on the underlying `RepoEngine`.
    pub fn suspend(&self, drain_timeout_ms: u64) -> Result<(), MobileClientError> {
        let repo_engine = {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            if state.facade.is_stopped() {
                return Err(MobileClientError::conflict(
                    "mobile client is stopped; cannot suspend",
                ));
            }
            drop(state);
            self.require_repo_engine()?
        };

        let report = self
            .tokio_runtime
            .block_on(repo_engine.suspend(SuspendOptions {
                drain_timeout: Duration::from_millis(drain_timeout_ms),
                retain: SuspendMemoryBudget::MOBILE_BACKGROUND,
            }))
            .map_err(|err| {
                MobileClientError::unavailable(format!("RepoEngine::suspend failed: {err}"))
            })?;
        tracing::debug!(
            evicted_rooms = report.evicted_rooms,
            all_storage_released = report.all_storage_released,
            "suspended mobile RepoEngine"
        );
        #[cfg(feature = "sqlite-store")]
        if let Some(ref plan) = self.production_plan {
            let deadline = self
                .system_clock
                .deadline_after(Duration::from_millis(drain_timeout_ms.max(100)));
            plan.e2ee_store.suspend_storage(deadline).map_err(|err| {
                MobileClientError::unavailable(format!("SqliteE2eeStore::suspend failed: {err}"))
            })?;
        }

        let should_emit = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            state.facade.transition_to_suspended()
        };
        if should_emit {
            self.emit_status_event(MobileClientStatus::Suspended)?;
        }
        Ok(())
    }

    /// Resumes a suspended mobile client facade and its underlying `RepoEngine` back into `Ready`.
    pub fn resume(&self) -> Result<(), MobileClientError> {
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
        if let Some(repo_engine) = self.attached_repo_engine()? {
            self.tokio_runtime
                .block_on(repo_engine.resume())
                .map_err(|err| {
                    MobileClientError::unavailable(format!("RepoEngine::resume failed: {err}"))
                })?;
        }
        #[cfg(feature = "sqlite-store")]
        if let Some(ref plan) = self.production_plan
            && plan.e2ee_store.is_suspended()
        {
            plan.e2ee_store.resume_storage().map_err(|err| {
                MobileClientError::unavailable(format!("SqliteE2eeStore::resume failed: {err}"))
            })?;
        }
        let has_port = self.attached_port()?.is_some();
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
                MobileFacadeState::Running { .. } => None,
                _ if has_port => {
                    state.facade.transition_to_running(true);
                    Some(
                        state
                            .facade
                            .to_mobile_status(state.active_workspace.as_ref()),
                    )
                }
                _ => {
                    let reason =
                        "unavailable: client_port or production storage not attached".to_string();
                    state.facade.transition_to_degraded(reason);
                    Some(
                        state
                            .facade
                            .to_mobile_status(state.active_workspace.as_ref()),
                    )
                }
            }
        };
        if let Some(status) = next_status {
            self.emit_status_event(status)?;
        }
        Ok(())
    }

    /// Releases non-essential in-memory rooms on the underlying `RepoEngine`.
    pub fn trim_memory(&self) -> Result<(), MobileClientError> {
        let _trimmed = self.trim_memory_v2(
            SuspendMemoryBudget::MOBILE_BACKGROUND.max_rooms as u32,
            SuspendMemoryBudget::MOBILE_BACKGROUND.max_bytes as u64,
        )?;
        Ok(())
    }

    /// Trims in-memory rooms on the underlying `RepoEngine` according to explicit budgets
    /// and returns the number of evicted rooms.
    pub fn trim_memory_v2(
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
        let repo_engine = self.require_repo_engine()?;
        let evicted = repo_engine.trim_memory(SuspendMemoryBudget {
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

    /// Gracefully stops the mobile client facade, closes open external docs, detaches listeners,
    /// and suspends the underlying `RepoEngine` so `files.lock` and SQLite handles are released.
    pub fn stop(&self) -> Result<(), MobileClientError> {
        let (was_stopped, forwarder, open_docs, listener_v1, listener_v2, seq_v1, seq_v2) = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let (was_stopped, forwarder, bridges) = state.facade.take_to_stopped();
            let open_docs = std::mem::take(&mut state.open_docs);
            let seq_v1 = state.allocate_seq();
            let seq_v2 = state.allocate_seq();
            let (l1, l2) = match bridges {
                Some(bridges) => (bridges.event_listener, bridges.event_listener_v2),
                None => (None, None),
            };
            (was_stopped, forwarder, open_docs, l1, l2, seq_v1, seq_v2)
        };

        if let Some(task) = forwarder {
            task.abort();
        }
        let attached_port = self.attached_port()?;
        for (_, entry) in open_docs {
            if let Some(task) = entry.forwarder_task {
                task.abort();
            }
            if let Some(port) = &attached_port
                && let Err(err) = self
                    .tokio_runtime
                    .block_on(port.doc_bridge().close_doc(&entry.doc_id))
            {
                tracing::warn!(
                    doc_id = %entry.doc_id,
                    error = %err,
                    "failed to close external doc during stop"
                );
            }
        }
        if let Some(port) = attached_port {
            self.tokio_runtime.block_on(port.stop())?;
        }
        if let Ok(mut guard) = self.client_runtime.write() {
            *guard = None;
        }
        if let Ok(mut guard) = self.mobile_backend.write() {
            *guard = None;
        }
        self.today.close_all();

        if let Some(repo_engine) = self.attached_repo_engine()? {
            match self
                .tokio_runtime
                .block_on(repo_engine.suspend(SuspendOptions {
                    drain_timeout: Duration::from_millis(2_000),
                    retain: SuspendMemoryBudget::EVICT_ALL,
                })) {
                Ok(report) => {
                    tracing::debug!(
                        evicted_rooms = report.evicted_rooms,
                        all_storage_released = report.all_storage_released,
                        directory_lock_released = report.directory_lock_released,
                        "suspended mobile RepoEngine during stop"
                    );
                    if !report.all_storage_released {
                        return Err(MobileClientError::unavailable(format!(
                            "RepoEngine::suspend during stop failed to release storage for namespaces: {:?}",
                            report.failed_namespaces
                        )));
                    }
                }
                Err(loro_repo_engine::RepoError::Suspended) => {}
                Err(err) => {
                    return Err(MobileClientError::unavailable(format!(
                        "RepoEngine::suspend during stop failed: {err}"
                    )));
                }
            }
        }
        #[cfg(feature = "sqlite-store")]
        if let Some(ref plan) = self.production_plan
            && !plan.e2ee_store.is_suspended()
        {
            let deadline = self
                .system_clock
                .deadline_after(Duration::from_millis(2_000));
            plan.e2ee_store.suspend_storage(deadline).map_err(|err| {
                MobileClientError::unavailable(format!(
                    "SqliteE2eeStore::suspend during stop failed: {err}"
                ))
            })?;
        }

        if was_stopped {
            return Ok(());
        }
        let ts = self.clock.now_epoch_ms().as_u64();
        if let Some(listener) = listener_v1 {
            listener.on_client_event(MobileClientEvent {
                seq: seq_v1,
                timestamp_ms: ts,
                kind: MobileClientEventKind::Status {
                    status: MobileClientStatus::Stopped,
                },
            });
        }
        if let Some(listener_v2) = listener_v2 {
            listener_v2.on_client_event_v2(MobileClientEventV2 {
                seq: seq_v2,
                timestamp_ms: ts,
                kind: MobileClientEventKindV2::Status {
                    status: MobileClientStatus::Stopped,
                },
            });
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
        let port = self.require_client_port()?;
        let reply = match self.tokio_runtime.block_on(port.execute(command)) {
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
        let port = self.require_client_port()?;
        let data = match self.tokio_runtime.block_on(port.runtime_call(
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
        if workspace_id.trim().is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        self.ensure_ready()?;
        let port = self.require_client_port()?;
        let engine = port.e2ee_engine().ok_or_else(|| {
            MobileClientError::unavailable("e2ee_engine is not available on attached client_port")
        })?;
        engine.mark_legacy_ts_e2ee_workspace(WorkspaceId(workspace_id))?;
        Ok(())
    }

    /// Returns the current single-oracle V2 E2EE state snapshot for `workspace_id`.
    pub fn e2ee_state_v2(
        &self,
        workspace_id: String,
    ) -> Result<Option<MobileE2eeStateV2>, MobileClientError> {
        if workspace_id.trim().is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        self.ensure_ready()?;
        let port = self.require_client_port()?;
        let Some(engine) = port.e2ee_engine() else {
            return Err(MobileClientError::unavailable(
                "e2ee_engine is not available on attached client_port",
            ));
        };
        let state = self
            .tokio_runtime
            .block_on(engine.state_v2(&WorkspaceId(workspace_id)))?;
        Ok(state.map(Into::into))
    }

    /// Derives recent `notification-v1` push subkeys (`count` defaults to 3) from `E2eeRuntime`.
    pub fn export_notification_keys(
        &self,
        workspace_id: String,
        count: Option<u32>,
    ) -> Result<Vec<MobileNotificationSubkey>, MobileClientError> {
        let mut payload = json!({});
        if let Some(c) = count
            && let Some(obj) = payload.as_object_mut()
        {
            obj.insert("maxCount".to_string(), json!(c));
        }
        let data = self.execute_e2ee_action(&workspace_id, "export_notification_keys", payload)?;
        let arr = data.get("keys").and_then(Value::as_array).ok_or_else(|| {
            MobileClientError::internal("export_notification_keys missing keys array")
        })?;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let epoch = json_u64_field(item, &["epoch"])
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| {
                    MobileClientError::internal("notification subkey entry missing epoch")
                })?;
            let subkey_hex = json_string_field(item, &["subkeyHex", "subkey_hex"])
                .ok_or_else(|| {
                    MobileClientError::internal("notification subkey entry missing subkeyHex")
                })?
                .to_string();
            out.push(MobileNotificationSubkey { epoch, subkey_hex });
        }
        Ok(out)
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
        let mut body: Value = if payload_json.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&payload_json)?
        };
        let obj = body.as_object_mut().ok_or_else(|| {
            MobileClientError::invalid_input("payload_json must be a JSON object")
        })?;
        obj.insert("machineId".to_string(), json!(target_machine_id));
        obj.insert("method".to_string(), json!(method));
        obj.insert("secret".to_string(), json!(secret));
        let data = self.execute_e2ee_action(&workspace_id, "rpc_secret_send", body)?;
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
        let mut body: Value = if payload_json.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str(&payload_json)?
        };
        let obj = body.as_object_mut().ok_or_else(|| {
            MobileClientError::invalid_input("payload_json must be a JSON object")
        })?;
        obj.insert("machineId".to_string(), json!(machine_id));
        obj.insert("operation".to_string(), json!(operation));
        let data = self.execute_e2ee_action(&workspace_id, "agent_config", body)?;
        serde_json::to_string(&data).map_err(Into::into)
    }

    /// Lists pending account-device pairing requests (`pair_list_pending`).
    pub fn pair_list_pending(
        &self,
        workspace_id: String,
    ) -> Result<Vec<MobilePendingPairing>, MobileClientError> {
        let data = self.execute_e2ee_action(&workspace_id, "pair_list_pending", json!({}))?;
        let arr = data
            .get("pending")
            .and_then(Value::as_array)
            .ok_or_else(|| {
                MobileClientError::internal("pair_list_pending missing pending array")
            })?;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let request_id = json_string_field(item, &["requestId", "request_id"])
                .unwrap_or_default()
                .to_string();
            let status = json_string_field(item, &["status"])
                .unwrap_or("pending")
                .to_string();
            let device_name = json_string_field(item, &["deviceName", "device_name"])
                .unwrap_or_default()
                .to_string();
            let approximate_location =
                json_string_field(item, &["approximateLocation", "approximate_location"])
                    .map(ToOwned::to_owned);
            let requested_at_ms =
                json_u64_field(item, &["requestedAt", "createdAtMs", "created_at_ms"]).unwrap_or(0);
            let expires_at_ms =
                json_u64_field(item, &["expiresAt", "expiresAtMs", "expires_at_ms"]).unwrap_or(0);
            out.push(MobilePendingPairing {
                request_id,
                status,
                device_name,
                approximate_location,
                requested_at_ms,
                expires_at_ms,
            });
        }
        Ok(out)
    }

    /// Withdraws an initiator's open pairing request (`pair_withdraw`).
    pub fn pair_withdraw(
        &self,
        workspace_id: String,
        lookup_id: Option<String>,
        channel_id: Option<String>,
        reason: Option<String>,
    ) -> Result<String, MobileClientError> {
        let mut body = json!({});
        if let Some(obj) = body.as_object_mut() {
            if let Some(id) = lookup_id {
                obj.insert("lookupId".to_string(), json!(id));
            }
            if let Some(ch) = channel_id {
                obj.insert("channelId".to_string(), json!(ch));
            }
            if let Some(r) = reason {
                obj.insert("reason".to_string(), json!(r));
            }
        }
        let data = self.execute_e2ee_action(&workspace_id, "pair_withdraw", body)?;
        serde_json::to_string(&data).map_err(Into::into)
    }

    /// Declines a pending account-device pairing request on the approving device (`pair_decline`).
    pub fn pair_decline(
        &self,
        workspace_id: String,
        request_id: String,
    ) -> Result<String, MobileClientError> {
        let data = self.execute_e2ee_action(
            &workspace_id,
            "pair_decline",
            json!({ "requestId": request_id }),
        )?;
        serde_json::to_string(&data).map_err(Into::into)
    }

    /// Lists active workspace devices enriched with decrypted `${workspaceId}:dn` notes.
    pub fn list_devices_v2(
        &self,
        workspace_id: String,
    ) -> Result<Vec<MobileDeviceInfo>, MobileClientError> {
        let data = self.execute_e2ee_action(&workspace_id, "list_devices", json!({}))?;
        let arr = data
            .get("devices")
            .and_then(Value::as_array)
            .ok_or_else(|| MobileClientError::internal("list_devices missing devices array"))?;
        let mut out = Vec::with_capacity(arr.len());
        for item in arr {
            let device_id = json_string_field(item, &["deviceId", "device_id"])
                .unwrap_or_default()
                .to_string();
            let membership_id = json_string_field(item, &["membershipId", "membership_id"])
                .unwrap_or_default()
                .to_string();
            let machine_id =
                json_string_field(item, &["machineId", "machine_id"]).map(ToOwned::to_owned);
            let note = json_string_field(item, &["note"]).map(ToOwned::to_owned);
            let note_unverified = item
                .get("noteUnverified")
                .and_then(Value::as_bool)
                .unwrap_or(note.is_some());
            let note_by = json_string_field(item, &["noteBy", "note_by"]).map(ToOwned::to_owned);
            let approved_at = json_u64_field(item, &["approvedAt", "approved_at"]);
            out.push(MobileDeviceInfo {
                device_id,
                membership_id,
                machine_id,
                note,
                note_unverified,
                note_by,
                approved_at,
            });
        }
        Ok(out)
    }

    /// Writes a device note into the encrypted `${workspaceId}:dn` Flock document.
    pub fn write_device_note(
        &self,
        workspace_id: String,
        target_device_id: String,
        label: String,
        by: Option<String>,
    ) -> Result<bool, MobileClientError> {
        let mut body = json!({
            "deviceId": target_device_id,
            "label": label,
        });
        if let Some(origin) = by
            && let Some(obj) = body.as_object_mut()
        {
            obj.insert("by".to_string(), json!(origin));
        }
        let data = self.execute_e2ee_action(&workspace_id, "write_device_note", body)?;
        Ok(data
            .get("written")
            .and_then(Value::as_bool)
            .unwrap_or(false))
    }

    /// Opens an external Today `LoroDoc` bridge handle and returns raw snapshot bytes (`Vec<u8>`).
    pub fn open_external_doc(
        &self,
        workspace_id: String,
        doc_id: String,
    ) -> Result<MobileOpenedDoc, MobileClientError> {
        self.ensure_ready()?;
        if workspace_id.trim().is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        if doc_id.trim().is_empty() {
            return Err(MobileClientError::invalid_input("doc_id must not be empty"));
        }

        let port = self.require_client_port()?;
        let ws_id = WorkspaceId(workspace_id.clone());
        // Fail closed unless the workspace is verified and unlocked for inbound reads.
        drop(self.check_inbound_gate(&ws_id, &[])?);

        let (handle_id, listener_v1, listener_v2) = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let handle_id = state.allocate_doc_handle_id();
            let (l1, l2) = match state.facade.bridges() {
                Some(bridges) => (
                    bridges.event_listener.clone(),
                    bridges.event_listener_v2.clone(),
                ),
                None => (None, None),
            };
            (handle_id, l1, l2)
        };

        let port_for_doc = Arc::clone(&port);
        let snapshot_bytes = self
            .tokio_runtime
            .block_on(port.doc_bridge().open_doc(&doc_id))?;
        let mut rx = self
            .tokio_runtime
            .block_on(port.doc_bridge().subscribe_updates(&doc_id))?;

        let forwarder_task = if listener_v1.is_some() || listener_v2.is_some() {
            let handle_clone = handle_id.clone();
            let ws_clone = workspace_id.clone();
            let doc_clone = doc_id.clone();
            Some(self.tokio_runtime.spawn(async move {
                let mut seq = 1u64;
                loop {
                    match rx.recv().await {
                        Ok(update_bytes) => {
                            let update = MobileExternalDocUpdate {
                                handle_id: handle_clone.clone(),
                                workspace_id: ws_clone.clone(),
                                doc_id: doc_clone.clone(),
                                seq,
                                update_bytes,
                            };
                            if let Some(ref l1) = listener_v1 {
                                l1.on_external_doc_update(update.clone());
                            }
                            if let Some(ref l2) = listener_v2 {
                                l2.on_external_doc_update(update);
                            }
                            seq = seq.saturating_add(1);
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                            tracing::warn!(
                                skipped,
                                doc_id = %doc_clone,
                                "mobile external doc listener lagged; re-exporting full snapshot"
                            );
                            match port_for_doc.doc_bridge().open_doc(&doc_clone).await {
                                Ok(full_snapshot) => {
                                    let update = MobileExternalDocUpdate {
                                        handle_id: handle_clone.clone(),
                                        workspace_id: ws_clone.clone(),
                                        doc_id: doc_clone.clone(),
                                        seq,
                                        update_bytes: full_snapshot,
                                    };
                                    if let Some(ref l1) = listener_v1 {
                                        l1.on_external_doc_update(update.clone());
                                    }
                                    if let Some(ref l2) = listener_v2 {
                                        l2.on_external_doc_update(update);
                                    }
                                    seq = seq.saturating_add(1);
                                }
                                Err(err) => {
                                    tracing::warn!(
                                        doc_id = %doc_clone,
                                        error = %err,
                                        "failed to re-export external doc snapshot after lag"
                                    );
                                }
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                            break;
                        }
                    }
                }
            }))
        } else {
            None
        };

        let mut state = self
            .state
            .lock()
            .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
        state.open_docs.insert(
            handle_id.clone(),
            OpenExternalDocEntry {
                workspace_id: ws_id,
                doc_id: doc_id.clone(),
                forwarder_task,
            },
        );

        Ok(MobileOpenedDoc {
            handle_id,
            workspace_id,
            doc_id,
            snapshot_bytes,
        })
    }

    /// Applies raw local CRDT update bytes (`Vec<u8>`) to an open external Today `LoroDoc` handle.
    pub fn apply_external_doc_update(
        &self,
        handle_id: String,
        update_bytes: Vec<u8>,
    ) -> Result<(), MobileClientError> {
        self.ensure_ready()?;
        self.require_writable()?;
        let port = self.require_client_port()?;
        let (_ws_id, doc_id) = {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            let entry = state.open_docs.get(&handle_id).ok_or_else(|| {
                MobileClientError::not_found(format!("unknown external doc handle '{handle_id}'"))
            })?;
            (entry.workspace_id.clone(), entry.doc_id.clone())
        };

        self.tokio_runtime
            .block_on(port.doc_bridge().apply_local_update(&doc_id, update_bytes))?;
        Ok(())
    }

    /// Closes an active external Today `LoroDoc` handle and releases its update subscription.
    pub fn close_external_doc(&self, handle_id: String) -> Result<(), MobileClientError> {
        let port = self.require_client_port()?;
        let entry = {
            let mut state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            state.open_docs.remove(&handle_id).ok_or_else(|| {
                MobileClientError::not_found(format!("unknown external doc handle '{handle_id}'"))
            })?
        };
        if let Some(task) = entry.forwarder_task {
            task.abort();
        }
        self.tokio_runtime
            .block_on(port.doc_bridge().close_doc(&entry.doc_id))?;
        Ok(())
    }

    /// Returns the current lifecycle status of this mobile client handle.
    pub fn status(&self) -> MobileClientStatus {
        match self.state.lock() {
            Ok(state) => state
                .facade
                .to_mobile_status(state.active_workspace.as_ref()),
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
        let ws_id = WorkspaceId(workspace_id);
        let port = self.require_client_port()?;
        let Some(engine) = port.e2ee_engine() else {
            return Err(MobileClientError::unavailable(
                "e2ee_engine is not available on attached client_port",
            ));
        };
        engine.verify_and_pin_mode(&ws_id, &WorkspaceSecurityMode::Plaintext)?;
        Ok(())
    }

    /// Updates whether the active workspace role is read-only (`viewer`/`guest`) without
    /// disabling Streams sync or E2EE unlock/ledger verification.
    pub fn set_workspace_read_only(&self, read_only: bool) -> Result<(), MobileClientError> {
        self.workspace_read_only.store(read_only, Ordering::Release);
        if let Ok(guard) = self.client_runtime.read()
            && let Some(ref rt) = *guard
        {
            rt.set_workspace_read_only(read_only);
        }
        Ok(())
    }

    /// Returns whether write operations are gated by a read-only workspace role.
    pub fn workspace_read_only(&self) -> bool {
        self.workspace_read_only.load(Ordering::Acquire)
    }

    /// Mints or returns a cached scoped encrypted attachment token for `workspace_id`
    /// via verified `content_grant` (`e2eeContent:contentStreamsToken`).
    pub fn e2ee_attachment_token(&self, workspace_id: String) -> Result<String, MobileClientError> {
        if workspace_id.trim().is_empty() {
            return Err(MobileClientError::invalid_input(
                "workspace_id must not be empty",
            ));
        }
        self.ensure_ready()?;
        let port = self.require_client_port()?;
        let engine = port.e2ee_engine().ok_or_else(|| {
            MobileClientError::unavailable("e2ee_engine is not available on attached client_port")
        })?;
        let backend = self
            .mobile_backend
            .read()
            .map_err(|_| MobileClientError::internal("mobile backend lock poisoned"))?
            .as_ref()
            .cloned()
            .ok_or_else(|| {
                MobileClientError::unavailable("production backend is not attached on this client")
            })?;
        let ws_id = WorkspaceId(workspace_id);
        let genesis_hash = match engine.workspace_security_mode(&ws_id) {
            WorkspaceSecurityMode::Encrypted { genesis_hash } => genesis_hash,
            WorkspaceSecurityMode::Plaintext => {
                return Err(MobileClientError::invalid_input(format!(
                    "workspace '{}' is plaintext; e2ee attachment token not applicable",
                    ws_id.0
                )));
            }
            WorkspaceSecurityMode::Unknown => {
                return Err(MobileClientError::new(
                    lody_ports::ErrorCode::Forbidden.as_str(),
                    format!(
                        "workspace '{}' security mode is unverified; attachment token blocked",
                        ws_id.0
                    ),
                ));
            }
        };

        if let Some(cached) = backend.cached_attachment_token(&ws_id)? {
            return Ok(cached.token);
        }

        drop(
            self.tokio_runtime
                .block_on(engine.content_grant(&ws_id, &genesis_hash))?,
        );
        let minted = backend.cached_attachment_token(&ws_id)?.ok_or_else(|| {
            MobileClientError::unavailable(
                "e2ee attachmentToken missing from contentStreamsToken reply",
            )
        })?;
        Ok(minted.token)
    }
}

#[cfg(test)]
mod lib_tests;
