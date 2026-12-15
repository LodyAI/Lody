//! UniFFI 0.32.2 mobile FFI bridge exposing `lody-client` and `lody-core`
//! primitives to iOS (Swift) and Android (Kotlin) shells under decision 2A.

#![recursion_limit = "256"]

pub mod callbacks;
pub mod command_json;
mod prod_backend;
mod system_clock;
pub mod today;
pub mod types;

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

use callbacks::MobileHostBridgeAdapter;
use command_json::{encode_reply_envelope, parse_command_envelope};
use lody_client::runtime::DEFAULT_REMOTE_ID;
use lody_client::{
    ClientCommand, ClientE2eeEngine, ClientEvent, ClientEventKind, ClientHostBridge, ClientReply,
    ClientStartConfig, E2eeStateV2, LodyClientPort, LodyClientRuntime,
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
use std::sync::atomic::{AtomicU64, Ordering};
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

struct ClientLifecycleState {
    status: MobileClientStatus,
    active: bool,
    active_workspace: Option<WorkspaceId>,
    next_seq: Arc<AtomicU64>,
    next_doc_handle_id: u64,
    bridges: Option<AttachedBridges>,
    event_forwarder: Option<JoinHandle<()>>,
    open_docs: BTreeMap<String, OpenExternalDocEntry>,
}

impl ClientLifecycleState {
    fn new(initial_workspace_id: Option<WorkspaceId>) -> Self {
        Self {
            status: MobileClientStatus::Stopped,
            active: false,
            active_workspace: initial_workspace_id,
            next_seq: Arc::new(AtomicU64::new(1)),
            next_doc_handle_id: 1,
            bridges: None,
            event_forwarder: None,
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
    system_clock: Arc<SystemClock>,
    clock: Arc<dyn ClockPort>,
    client_port: RwLock<Option<Arc<dyn LodyClientPort>>>,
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
        system_clock,
        clock,
        client_port: RwLock::new(None),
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
            default_streams_url: if config.read_only_offline {
                None
            } else {
                config.streams_sync_url.clone()
            },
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
    let today = Arc::new(today::MobileTodayState::new(Arc::clone(&clock)));

    Ok(Arc::new(MobileLodyClient {
        server_id,
        base_data_dir: base_dir,
        read_only_offline: config.read_only_offline,
        system_clock,
        clock,
        client_port: RwLock::new(None),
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
        && !lody_mobile_projection::is_s0_supported_method(method)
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
            if state.bridges.is_some()
                && matches!(
                    state.status,
                    MobileClientStatus::Degraded { .. } | MobileClientStatus::Starting
                )
            {
                let next = MobileClientStatus::Ready {
                    active_workspace: state.active_workspace.as_ref().map(|w| w.0.clone()),
                };
                state.status = next.clone();
                state.active = true;
                Some(next)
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
            let Some(bridges) = state.bridges.as_ref() else {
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
        if let Some(prev) = state.event_forwarder.replace(task) {
            prev.abort();
        }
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
            .bridges
            .as_ref()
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
            .bridges
            .as_ref()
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
            let (l1, l2) = match state.bridges.as_ref() {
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
        match &state.status {
            MobileClientStatus::Ready { .. } => {
                drop(state);
                drop(self.require_client_port()?);
                Ok(())
            }
            MobileClientStatus::Stopped => Err(MobileClientError::conflict(
                "mobile client is stopped; call start() first",
            )),
            MobileClientStatus::Starting => Err(MobileClientError::conflict(
                "mobile client is still starting",
            )),
            MobileClientStatus::Suspended => Err(MobileClientError::conflict(
                "mobile client is suspended; call resume() first",
            )),
            MobileClientStatus::Degraded { reason } => {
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
            if !matches!(state.status, MobileClientStatus::Stopped) {
                return Err(MobileClientError::conflict(
                    "mobile client is already started",
                ));
            }
            state.status = MobileClientStatus::Starting;
            state.bridges = Some(AttachedBridges {
                host_bridge: Arc::clone(&host_bridge),
                kek_custody,
                event_listener,
                event_listener_v2,
            });
            state.active_workspace.clone()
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
                let backend: Arc<dyn LodyControlBackend> = mobile_backend;
                let e2ee_engine: Arc<dyn ClientE2eeEngine> = build_production_e2ee_engine(
                    Arc::clone(&plan.repo_client),
                    Arc::clone(&backend),
                    Arc::clone(&host_bridge_dyn),
                    Arc::clone(&plan.e2ee_store),
                    plan.profile.clone(),
                    self.read_only_offline,
                    Arc::clone(&self.clock),
                    jwt_broker,
                );
                let runtime = Arc::new(LodyClientRuntime::new(
                    Arc::clone(&plan.repo_client),
                    backend,
                    host_bridge_dyn,
                    Arc::clone(&e2ee_engine),
                    Arc::clone(&self.clock),
                ));
                self.tokio_runtime
                    .block_on(runtime.start(ClientStartConfig {
                        server_profile: plan.profile.clone(),
                        base_data_dir: self.base_data_dir.clone(),
                        initial_workspace_id: active_workspace.clone(),
                        read_only_offline: self.read_only_offline,
                    }))?;
                let remote_id = if self.read_only_offline {
                    None
                } else {
                    plan.profile
                        .discovery
                        .streams_sync_url
                        .as_ref()
                        .map(|_| DEFAULT_REMOTE_ID.to_string())
                };
                self.today.manager.attach_repo_client(
                    Arc::clone(&plan.repo_client),
                    Some(e2ee_engine),
                    remote_id,
                );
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
                state.status = ready_status.clone();
                state.active = true;
            }
            self.emit_status_event(ready_status)
        } else {
            // Audit-3 / Audit-6a: Never emit `Ready` when neither `client_port` nor
            // production storage is attached; enter `Degraded` (`Unavailable`) instead.
            let degraded_status = MobileClientStatus::Degraded {
                reason: "unavailable: client_port or production storage not attached".to_string(),
            };
            {
                let mut state = self
                    .state
                    .lock()
                    .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
                state.status = degraded_status.clone();
                state.active = false;
            }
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
        if matches!(state.status, MobileClientStatus::Stopped) {
            return Err(MobileClientError::conflict(
                "mobile client is stopped; call start() first",
            ));
        }
        state.active = active;
        Ok(())
    }

    /// Suspends background synchronization and drains in-flight work on the underlying `RepoEngine`.
    pub fn suspend(&self, drain_timeout_ms: u64) -> Result<(), MobileClientError> {
        let repo_engine = {
            let state = self
                .state
                .lock()
                .map_err(|_| MobileClientError::internal("client state lock poisoned"))?;
            if matches!(state.status, MobileClientStatus::Stopped) {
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
            match &state.status {
                MobileClientStatus::Stopped => false,
                MobileClientStatus::Suspended => false,
                _ => {
                    state.status = MobileClientStatus::Suspended;
                    state.active = false;
                    true
                }
            }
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
            if matches!(state.status, MobileClientStatus::Stopped) {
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
            match &state.status {
                MobileClientStatus::Stopped => {
                    return Err(MobileClientError::conflict(
                        "mobile client is stopped; call start() first",
                    ));
                }
                MobileClientStatus::Ready { .. } => None,
                _ if has_port => {
                    let next = MobileClientStatus::Ready {
                        active_workspace: state.active_workspace.as_ref().map(|w| w.0.clone()),
                    };
                    state.status = next.clone();
                    state.active = true;
                    Some(next)
                }
                _ => {
                    let next = MobileClientStatus::Degraded {
                        reason: "unavailable: client_port or production storage not attached"
                            .to_string(),
                    };
                    state.status = next.clone();
                    state.active = false;
                    Some(next)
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
            if matches!(state.status, MobileClientStatus::Stopped) {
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
            let was_stopped = matches!(state.status, MobileClientStatus::Stopped);
            state.status = MobileClientStatus::Stopped;
            state.active = false;
            let forwarder = state.event_forwarder.take();
            let open_docs = std::mem::take(&mut state.open_docs);
            let seq_v1 = state.allocate_seq();
            let seq_v2 = state.allocate_seq();
            let (l1, l2) = match state.bridges.take() {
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
            let (l1, l2) = match state.bridges.as_ref() {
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
            Ok(state) => state.status.clone(),
            Err(_) => MobileClientStatus::Degraded {
                reason: "client state lock poisoned".to_string(),
            },
        }
    }

    /// Returns whether the embedding shell currently marks this client as active.
    pub fn is_active(&self) -> bool {
        match self.state.lock() {
            Ok(state) => state.active,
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::VirtualClock;
    use std::sync::Mutex as StdMutex;

    struct MockAuthBridge {
        token: Option<String>,
    }

    impl MobileAuthBridge for MockAuthBridge {
        fn current_auth_token(
            &self,
            _server_id: String,
        ) -> Result<Option<String>, MobileClientError> {
            Ok(self.token.clone())
        }
    }

    struct MockKekBridge {
        deleted: StdMutex<Vec<(String, String)>>,
    }

    impl MobileKekCustodyBridge for MockKekBridge {
        fn wrap_kek(
            &self,
            _namespace: String,
            _key_id: String,
            plaintext_kek: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            let mut out = vec![0xAA];
            out.extend_from_slice(&plaintext_kek);
            Ok(out)
        }

        fn unwrap_kek(
            &self,
            _namespace: String,
            _key_id: String,
            wrapped_kek: Vec<u8>,
        ) -> Result<Vec<u8>, MobileClientError> {
            if wrapped_kek.first() != Some(&0xAA) {
                return Err(MobileClientError::invalid_input(
                    "invalid wrapped kek frame",
                ));
            }
            Ok(wrapped_kek[1..].to_vec())
        }

        fn delete_kek(&self, namespace: String, key_id: String) -> Result<(), MobileClientError> {
            let mut guard = self.deleted.lock().expect("deleted lock");
            guard.push((namespace, key_id));
            Ok(())
        }
    }

    struct MockPasskeyBridge;

    impl MobilePasskeyBridge for MockPasskeyBridge {
        fn create_credential(
            &self,
            challenge: Vec<u8>,
            _rp_id: String,
            _user_id: String,
        ) -> Result<Vec<u8>, MobileClientError> {
            Ok(challenge)
        }

        fn get_assertion(
            &self,
            challenge: Vec<u8>,
            _rp_id: String,
            _allow_credential_ids: Vec<Vec<u8>>,
        ) -> Result<Vec<u8>, MobileClientError> {
            Ok(challenge)
        }
    }

    #[derive(Default)]
    struct MockEventListener {
        events: StdMutex<Vec<MobileClientEvent>>,
        doc_updates: StdMutex<Vec<MobileExternalDocUpdate>>,
    }

    impl MobileEventListener for MockEventListener {
        fn on_client_event(&self, event: MobileClientEvent) {
            self.events.lock().expect("events lock").push(event);
        }

        fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
            self.doc_updates.lock().expect("updates lock").push(update);
        }
    }

    fn test_config() -> MobileClientConfig {
        MobileClientConfig {
            server_id: String::new(),
            base_data_dir: "/var/mobile/lody".to_string(),
            initial_workspace_id: Some("ws-mobile-1".to_string()),
            read_only_offline: false,
        }
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "lody-mobile-uniffi-test-{}-{label}-{id}",
            std::process::id()
        ));
        if dir.exists() {
            let _rm = std::fs::remove_dir_all(&dir);
        }
        std::fs::create_dir_all(&dir).expect("create test temp dir");
        dir
    }

    fn production_test_config(
        dir: &std::path::Path,
        initial_ws: Option<&str>,
    ) -> MobileProductionConfig {
        MobileProductionConfig {
            server_id: String::new(),
            base_data_dir: dir.to_string_lossy().into_owned(),
            initial_workspace_id: initial_ws.map(ToOwned::to_owned),
            read_only_offline: true,
            instance_id: "inst-mobile-prod-test".to_string(),
            control_api_url: "http://127.0.0.1:1/api".to_string(),
            auth_issuer_url: "http://127.0.0.1:1".to_string(),
            streams_sync_url: None,
            user_id: Some("mobile-u1".to_string()),
        }
    }

    struct MockPasskeyBridgeV2 {
        outcome: MobilePasskeyAssertionOutcome,
        reg: MobilePasskeyRegistrationOutcome,
    }

    impl MobilePasskeyBridgeV2 for MockPasskeyBridgeV2 {
        fn create_credential_v2(
            &self,
            _challenge: Vec<u8>,
            _rp_id: String,
            _user_id: String,
        ) -> Result<MobilePasskeyRegistrationOutcome, MobileClientError> {
            Ok(self.reg.clone())
        }

        fn get_assertion_v2(
            &self,
            _challenge: Vec<u8>,
            _rp_id: String,
            _allow_credential_ids: Vec<Vec<u8>>,
        ) -> Result<MobilePasskeyAssertionOutcome, MobileClientError> {
            Ok(self.outcome.clone())
        }
    }

    #[derive(Default)]
    struct MockEventListenerV2 {
        events: StdMutex<Vec<MobileClientEventV2>>,
        doc_updates: StdMutex<Vec<MobileExternalDocUpdate>>,
    }

    impl MobileEventListenerV2 for MockEventListenerV2 {
        fn on_client_event_v2(&self, event: MobileClientEventV2) {
            self.events.lock().expect("events v2 lock").push(event);
        }

        fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
            self.doc_updates
                .lock()
                .expect("updates v2 lock")
                .push(update);
        }
    }

    #[test]
    fn missing_client_port_never_emits_ready_and_fails_closed_with_unavailable() {
        let client = create_mobile_lody_client(test_config()).expect("create bare mobile client");
        assert_eq!(client.server_id(), OFFICIAL_CLOUD_SERVER_ID);
        assert_eq!(client.official_cloud_server_id(), OFFICIAL_CLOUD_SERVER_ID);
        assert_eq!(client.status(), MobileClientStatus::Stopped);

        // Pre-start command still rejects with conflict.
        let pre_start_err = client
            .execute_json(r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#.to_string())
            .expect_err("execute_json before start must fail");
        assert!(matches!(
            pre_start_err,
            MobileClientError::Failed { ref code, .. } if code == "conflict"
        ));

        let events = Arc::new(MockEventListener::default());
        struct ArcMockListener(Arc<MockEventListener>);
        impl MobileEventListener for ArcMockListener {
            fn on_client_event(&self, event: MobileClientEvent) {
                self.0.on_client_event(event);
            }
            fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
                self.0.on_external_doc_update(update);
            }
        }

        client
            .start(
                Box::new(MockAuthBridge {
                    token: Some("tok-1".to_string()),
                }),
                Some(Box::new(MockKekBridge {
                    deleted: StdMutex::new(Vec::new()),
                })),
                Some(Box::new(MockPasskeyBridge)),
                Box::new(ArcMockListener(Arc::clone(&events))),
            )
            .expect("start without port enters Degraded");

        // Never emits Ready without client_port or production storage!
        assert!(matches!(
            client.status(),
            MobileClientStatus::Degraded { .. }
        ));
        assert!(!client.is_active());
        assert!(
            !events
                .events
                .lock()
                .expect("events")
                .iter()
                .any(|e| matches!(
                    e.kind,
                    MobileClientEventKind::Status {
                        status: MobileClientStatus::Ready { .. }
                    }
                ))
        );

        // Commands, external doc writes, pin, suspend, and trim_memory all fail closed with Unavailable.
        for err in [
            client
                .verify_plaintext_workspace("ws-mobile-1".to_string())
                .expect_err("pin without port must fail"),
            client
                .execute_json(r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#.to_string())
                .expect_err("execute_json without port must fail"),
            client
                .open_external_doc("ws-mobile-1".to_string(), "today-u1-2026-12-11".to_string())
                .expect_err("open_external_doc without port must fail"),
            client
                .suspend(100)
                .expect_err("suspend without repo_engine must fail"),
            client
                .trim_memory()
                .expect_err("trim_memory without repo_engine must fail"),
        ] {
            assert!(
                matches!(err, MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"),
                "expected upstream_unavailable, got {err:?}"
            );
        }

        client.stop().expect("stop succeeds");
        assert_eq!(client.status(), MobileClientStatus::Stopped);
    }

    #[test]
    fn production_factory_wires_real_repo_engine_sqlite_store_and_lifecycle() {
        let dir = unique_temp_dir("prod-lifecycle");
        let client =
            open_mobile_lody_client_production(production_test_config(&dir, Some("ws-prod-1")))
                .expect("open production mobile client");
        assert_eq!(client.status(), MobileClientStatus::Stopped);

        let events_v2 = Arc::new(MockEventListenerV2::default());
        struct ArcV2Listener(Arc<MockEventListenerV2>);
        impl MobileEventListenerV2 for ArcV2Listener {
            fn on_client_event_v2(&self, event: MobileClientEventV2) {
                self.0.on_client_event_v2(event);
            }
            fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
                self.0.on_external_doc_update(update);
            }
        }

        let valid_prf = vec![0x42u8; 32];
        client
            .start_v2(
                Box::new(MockAuthBridge {
                    token: Some("tok-prod-1".to_string()),
                }),
                Some(Box::new(MockKekBridge {
                    deleted: StdMutex::new(Vec::new()),
                })),
                Some(Box::new(MockPasskeyBridgeV2 {
                    reg: MobilePasskeyRegistrationOutcome {
                        credential_id: vec![1, 2, 3],
                        user_verified: true,
                        prf_enabled: true,
                        prf_output: Some(valid_prf.clone()),
                        attestation_object: None,
                        client_data_json: None,
                    },
                    outcome: MobilePasskeyAssertionOutcome {
                        credential_id: vec![1, 2, 3],
                        user_verified: true,
                        prf_enabled: true,
                        prf_output: Some(valid_prf),
                        authenticator_data: None,
                        client_data_json: None,
                        signature: None,
                    },
                })),
                Box::new(ArcV2Listener(Arc::clone(&events_v2))),
            )
            .expect("production start_v2 succeeds");
        assert!(matches!(client.status(), MobileClientStatus::Ready { .. }));
        assert!(client.is_active());

        // Real RepoEngine + SqliteE2eeStore directory artifacts exist on disk.
        assert!(dir.join("repo").exists());
        assert!(dir.join("e2ee.sqlite3").exists());

        // Auth status works without leaking raw token, unsupported schemaVersion rejected.
        let auth_reply = client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                    .to_string(),
            )
            .expect("auth status succeeds");
        assert!(auth_reply.contains(r#""authenticated":true"#));
        assert!(!auth_reply.contains("tok-prod-1"));

        let bad_ver = client
            .execute_json(
                r#"{"schemaVersion":99,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                    .to_string(),
            )
            .expect_err("unsupported schemaVersion must fail");
        assert!(matches!(
            bad_ver,
            MobileClientError::Failed { ref code, .. } if code == "invalid_input"
        ));

        // Verify passkey bridge v2 returns typed outcome via HostBridge.
        let host = client
            .host_bridge_adapter()
            .expect("lock")
            .expect("host bridge");
        let rt = tokio::runtime::Runtime::new().expect("rt");
        let reg_typed = rt
            .block_on(
                host.passkey()
                    .expect("passkey")
                    .create_credential_typed(b"ch", "lody.ai", "u1"),
            )
            .expect("typed registration");
        assert!(reg_typed.user_verified);
        assert!(reg_typed.prf_enabled);
        assert_eq!(reg_typed.prf_output, Some([0x42u8; 32]));

        // Plaintext workspace opens a real persisted LoroDoc via RepoEngine!
        client
            .verify_plaintext_workspace("ws-prod-1".to_string())
            .expect("pin plaintext");
        let doc = loro::LoroDoc::new();
        doc.get_text("t").insert(0, "hello mobile").expect("insert");
        let snapshot = doc.export(loro::ExportMode::Snapshot).expect("export");
        let opened = client
            .open_external_doc("ws-prod-1".to_string(), "today-u1-2026-12-11".to_string())
            .expect("open real external doc");
        assert!(opened.handle_id.starts_with("extdoc-"));
        client
            .apply_external_doc_update(opened.handle_id.clone(), snapshot.clone())
            .expect("apply update to real RepoEngine");
        client
            .close_external_doc(opened.handle_id)
            .expect("close real external doc");

        let reopened = client
            .open_external_doc("ws-prod-1".to_string(), "today-u1-2026-12-11".to_string())
            .expect("reopen persisted external doc");
        assert_eq!(reopened.snapshot_bytes, snapshot);
        client
            .close_external_doc(reopened.handle_id)
            .expect("close reopened doc");

        // Real RepoEngine suspend -> suspended -> resume -> trim_memory_v2!
        let repo_engine = client
            .attached_repo_engine()
            .expect("lock")
            .expect("repo engine");
        client.suspend(250).expect("suspend forwards to RepoEngine");
        assert_eq!(client.status(), MobileClientStatus::Suspended);
        assert_eq!(
            repo_engine.lifecycle_state(),
            loro_repo_engine::EngineLifecycleState::Suspended
        );
        assert!(!client.is_active());

        let suspended_err = client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"auth","action":"current_token_status","payload":{}}}"#
                    .to_string(),
            )
            .expect_err("execute_json while suspended must fail");
        assert!(matches!(
            suspended_err,
            MobileClientError::Failed { ref code, .. } if code == "conflict"
        ));

        client.resume().expect("resume forwards to RepoEngine");
        assert_eq!(
            repo_engine.lifecycle_state(),
            loro_repo_engine::EngineLifecycleState::Active
        );
        assert!(matches!(client.status(), MobileClientStatus::Ready { .. }));

        let trimmed = client
            .trim_memory_v2(0, 0)
            .expect("trim_memory_v2 forwards to RepoEngine");
        assert!(trimmed.evicted_rooms <= 4);

        client.stop().expect("stop succeeds");
        assert_eq!(client.status(), MobileClientStatus::Stopped);
        let _rm = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn external_doc_bridge_enforces_plaintext_pin_and_rejects_unverified_or_downgrade() {
        let dir = unique_temp_dir("extdoc-gates");
        let client =
            open_mobile_lody_client_production(production_test_config(&dir, Some("ws-plain")))
                .expect("open production mobile client");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start succeeds");

        // Unverified workspace must fail closed before opening external doc.
        let unverified = client
            .open_external_doc(
                "ws-unverified".to_string(),
                "today-u1-2026-12-11".to_string(),
            )
            .expect_err("unverified workspace must block external doc");
        assert!(matches!(
            unverified,
            MobileClientError::Failed { ref code, .. } if code == "forbidden"
        ));

        // Encrypted workspace without initialized custody locks/fails closed and blocks downgrade.
        client
            .execute_json(format!(
                r#"{{"schemaVersion":1,"command":{{"domain":"workspace","action":"pin_security_mode","workspace_id":"ws-enc","payload":{{"mode":"encrypted","genesis_hash":"{}"}}}}}}"#,
                "a".repeat(64)
            ))
            .expect("pin encrypted workspace on LoroE2eeRuntimeEngine");

        let enc_doc_err = client
            .open_external_doc("ws-enc".to_string(), "today-u1-2026-12-11".to_string())
            .expect_err("locked encrypted workspace must block external doc");
        assert!(matches!(
            enc_doc_err,
            MobileClientError::Failed { ref code, .. } if code == "upstream_unavailable"
        ));

        let downgrade_err = client
            .verify_plaintext_workspace("ws-enc".to_string())
            .expect_err("downgrade from encrypted to plaintext must fail");
        assert!(matches!(
            downgrade_err,
            MobileClientError::Failed { ref code, .. } if code == "forbidden"
        ));

        // Closed handle fails with not_found.
        client
            .verify_plaintext_workspace("ws-plain".to_string())
            .expect("pin plaintext");
        let doc = loro::LoroDoc::new();
        doc.get_text("t").insert(0, "raw").expect("insert");
        let raw_binary = doc.export(loro::ExportMode::Snapshot).expect("export");
        let opened = client
            .open_external_doc("ws-plain".to_string(), "today-u1-2026-12-11".to_string())
            .expect("open plaintext external doc");
        client
            .apply_external_doc_update(opened.handle_id.clone(), raw_binary)
            .expect("apply real CRDT update");
        client
            .close_external_doc(opened.handle_id.clone())
            .expect("close external doc");

        let closed_err = client
            .apply_external_doc_update(opened.handle_id, vec![1, 2, 3])
            .expect_err("closed handle must fail");
        assert!(matches!(
            closed_err,
            MobileClientError::Failed { ref code, .. } if code == "not_found"
        ));
        client.stop().expect("stop");
        let _rm = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn v1_passkey_bridge_never_forges_prf_and_v2_rejects_mismatched_prf() {
        let host_v1 = MobileHostBridgeAdapter::new(
            Arc::new(MockAuthBridge { token: None }),
            None,
            Some(Arc::new(MockPasskeyBridge)),
            None,
        );
        let rt = tokio::runtime::Runtime::new().expect("rt");
        let v1_err = rt
            .block_on(host_v1.passkey().expect("passkey").get_assertion_typed(
                b"ch",
                "lody.ai",
                &[],
            ))
            .expect_err("V1 passkey must not forge PRF output");
        assert_eq!(
            v1_err.kind,
            lody_ports::PortErrorKind::CapabilityUnavailable
        );

        let host_v2_bad = MobileHostBridgeAdapter::new(
            Arc::new(MockAuthBridge { token: None }),
            None,
            None,
            Some(Arc::new(MockPasskeyBridgeV2 {
                reg: MobilePasskeyRegistrationOutcome {
                    credential_id: vec![1],
                    user_verified: true,
                    prf_enabled: false,
                    prf_output: Some(vec![7u8; 32]),
                    attestation_object: None,
                    client_data_json: None,
                },
                outcome: MobilePasskeyAssertionOutcome {
                    credential_id: vec![1],
                    user_verified: true,
                    prf_enabled: true,
                    prf_output: Some(vec![7u8; 16]),
                    authenticator_data: None,
                    client_data_json: None,
                    signature: None,
                },
            })),
        );
        let disabled_err = rt
            .block_on(
                host_v2_bad
                    .passkey()
                    .expect("passkey")
                    .create_credential_typed(b"ch", "lody.ai", "u1"),
            )
            .expect_err("prf_output when prf_enabled = false must fail closed");
        assert_eq!(disabled_err.kind, lody_ports::PortErrorKind::Forbidden);

        let len_err = rt
            .block_on(host_v2_bad.passkey().expect("passkey").get_assertion_typed(
                b"ch",
                "lody.ai",
                &[],
            ))
            .expect_err("non-32B prf_output must fail closed");
        assert_eq!(len_err.kind, lody_ports::PortErrorKind::InvalidInput);
    }

    #[test]
    fn kek_custody_bridge_roundtrips_raw_bytes_across_trait() {
        let client = create_mobile_lody_client(test_config()).expect("create mobile client");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                Some(Box::new(MockKekBridge {
                    deleted: StdMutex::new(Vec::new()),
                })),
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start succeeds");
        let kek = client
            .kek_custody_bridge()
            .expect("lock ok")
            .expect("kek custody attached");
        let wrapped = kek
            .wrap_kek("lody-cloud".to_string(), "k1".to_string(), vec![1, 2, 3, 4])
            .expect("wrap kek");
        let unwrapped = kek
            .unwrap_kek("lody-cloud".to_string(), "k1".to_string(), wrapped)
            .expect("unwrap kek");
        assert_eq!(unwrapped, vec![1, 2, 3, 4]);
        kek.delete_kek("lody-cloud".to_string(), "k1".to_string())
            .expect("delete kek");
    }

    struct MockDocBridge {
        applied: StdMutex<Vec<(String, Vec<u8>)>>,
        closed: StdMutex<Vec<String>>,
        update_tx: tokio::sync::broadcast::Sender<Vec<u8>>,
    }

    #[async_trait::async_trait]
    impl lody_client::ExternalDocBridgePort for MockDocBridge {
        async fn open_doc(&self, _doc_id: &str) -> lody_ports::PortResult<Vec<u8>> {
            Ok(vec![0xDE, 0xAD, 0xBE, 0xEF])
        }

        async fn apply_local_update(
            &self,
            doc_id: &str,
            update: Vec<u8>,
        ) -> lody_ports::PortResult<()> {
            self.applied
                .lock()
                .expect("applied lock")
                .push((doc_id.to_string(), update));
            Ok(())
        }

        async fn subscribe_updates(
            &self,
            _doc_id: &str,
        ) -> lody_ports::PortResult<tokio::sync::broadcast::Receiver<Vec<u8>>> {
            Ok(self.update_tx.subscribe())
        }

        async fn close_doc(&self, doc_id: &str) -> lody_ports::PortResult<()> {
            self.closed
                .lock()
                .expect("closed lock")
                .push(doc_id.to_string());
            Ok(())
        }
    }

    struct MockClientPort {
        doc_bridge: MockDocBridge,
        e2ee: lody_client::PlaintextStubE2eeEngine,
        event_tx: tokio::sync::broadcast::Sender<lody_client::ClientEvent>,
        stopped: StdMutex<bool>,
    }

    #[async_trait::async_trait]
    impl LodyClientPort for MockClientPort {
        async fn start(
            &self,
            _config: lody_client::ClientStartConfig,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }

        async fn set_active(
            &self,
            _workspace_id: Option<WorkspaceId>,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }

        async fn stop(&self) -> lody_ports::PortResult<()> {
            *self.stopped.lock().expect("stopped lock") = true;
            Ok(())
        }

        async fn execute(&self, _command: ClientCommand) -> lody_ports::PortResult<ClientReply> {
            Ok(ClientReply::Json {
                schema_version: 1,
                data: json!({ "handledByPort": true }),
            })
        }

        async fn subscribe_events(
            &self,
        ) -> lody_ports::PortResult<tokio::sync::broadcast::Receiver<lody_client::ClientEvent>>
        {
            Ok(self.event_tx.subscribe())
        }

        fn doc_bridge(&self) -> &dyn lody_client::ExternalDocBridgePort {
            &self.doc_bridge
        }

        fn e2ee_engine(&self) -> Option<&dyn ClientE2eeEngine> {
            Some(&self.e2ee)
        }
    }

    #[test]
    fn attached_lody_client_port_delegates_json_and_raw_doc_bytes() {
        let (event_tx, _) = tokio::sync::broadcast::channel(16);
        let (update_tx, _) = tokio::sync::broadcast::channel(16);
        let port = Arc::new(MockClientPort {
            doc_bridge: MockDocBridge {
                applied: StdMutex::new(Vec::new()),
                closed: StdMutex::new(Vec::new()),
                update_tx,
            },
            e2ee: lody_client::PlaintextStubE2eeEngine::new(),
            event_tx,
            stopped: StdMutex::new(false),
        });

        let client = create_mobile_lody_client(test_config()).expect("create mobile client");
        client
            .attach_client_port(Arc::clone(&port) as Arc<dyn LodyClientPort>)
            .expect("attach client port");
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("start succeeds");

        let reply = client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"session","action":"list","workspace_id":"ws-1","payload":{}}}"#
                    .to_string(),
            )
            .expect("delegated execute_json succeeds");
        assert!(reply.contains(r#""handledByPort":true"#));

        client
            .verify_plaintext_workspace("ws-1".to_string())
            .expect("pin plaintext");
        let opened = client
            .open_external_doc("ws-1".to_string(), "today-u1-2026-12-11".to_string())
            .expect("open doc via port");
        assert_eq!(opened.snapshot_bytes, vec![0xDE, 0xAD, 0xBE, 0xEF]);

        let raw_update = vec![0x01, 0xFE, 0x02, 0xFD];
        client
            .apply_external_doc_update(opened.handle_id.clone(), raw_update.clone())
            .expect("apply update via port");
        assert_eq!(
            port.doc_bridge
                .applied
                .lock()
                .expect("applied lock")
                .as_slice(),
            &[("today-u1-2026-12-11".to_string(), raw_update)]
        );

        client
            .close_external_doc(opened.handle_id)
            .expect("close doc via port");
        assert_eq!(
            port.doc_bridge
                .closed
                .lock()
                .expect("closed lock")
                .as_slice(),
            &["today-u1-2026-12-11".to_string()]
        );

        client.stop().expect("stop succeeds");
        assert!(*port.stopped.lock().expect("stopped lock"));
    }

    struct SmokeAuthAccess;

    #[async_trait::async_trait]
    impl lody_core::AuthAndAccessPort for SmokeAuthAccess {
        async fn verify_machine_access(
            &self,
            _check: &lody_ports::MachineAccessCheck,
        ) -> lody_ports::PortResult<lody_ports::MachineAccessDecision> {
            Ok(lody_ports::MachineAccessDecision::Allowed)
        }

        async fn register_machine(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &lody_ports::MachineId,
        ) -> lody_ports::PortResult<()> {
            Ok(())
        }

        async fn current_user_id(&self) -> lody_ports::PortResult<Option<lody_ports::UserId>> {
            Ok(Some(lody_ports::UserId("mobile-u1".to_string())))
        }
    }

    struct SmokeStreamsTokens;

    #[async_trait::async_trait]
    impl lody_core::StreamsTokenPort for SmokeStreamsTokens {
        async fn mint_streams_sync_token(
            &self,
            _workspace_id: &WorkspaceId,
        ) -> lody_ports::PortResult<lody_ports::StreamsSyncToken> {
            Ok(lody_ports::StreamsSyncToken {
                token: "tok".to_string(),
                sync_url: "https://streams.invalid".to_string(),
                expires_at_epoch_ms: 1_760_000_060_000,
            })
        }
    }

    struct SmokeBackend {
        profile: lody_core::ServerProfile,
        auth: SmokeAuthAccess,
        streams: SmokeStreamsTokens,
    }

    impl lody_core::LodyControlBackend for SmokeBackend {
        fn profile(&self) -> &lody_core::ServerProfile {
            &self.profile
        }

        fn auth_and_access(&self) -> &dyn lody_core::AuthAndAccessPort {
            &self.auth
        }

        fn streams_tokens(&self) -> &dyn lody_core::StreamsTokenPort {
            &self.streams
        }
    }

    #[test]
    fn attach_client_port_wires_real_lody_client_runtime_smoke() {
        use lody_client::{ClientStartConfig, LodyClientRuntime};
        use lody_core::{
            BackendCapabilities, BackendNetworkPolicy, ServerProfile, WellKnownDiscoveryDoc,
        };
        use loro_repo_client::loro_repo_types::{
            ClientEnvelope, ClientRequest, RpcResult, ServerMessage, TxId, decode_json_body,
            encode_length_prefixed,
        };
        use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
        use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("tokio rt");

        let (repo_client, server_task) = rt.block_on(async {
            let (client_io, server_io) = duplex(64 * 1024);
            let task = tokio::spawn(async move {
                let (mut reader, mut writer) = tokio::io::split(server_io);
                let mut len_buf = [0u8; 4];
                let mut tx = 1u64;
                while reader.read_exact(&mut len_buf).await.is_ok() {
                    let len = u32::from_be_bytes(len_buf) as usize;
                    let mut body = vec![0u8; len];
                    if reader.read_exact(&mut body).await.is_err() {
                        break;
                    }
                    let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                        continue;
                    };
                    tx += 1;
                    let data = match env.request {
                        ClientRequest::LoroExportRaw { .. } => RpcResult::RawBytes {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(1),
                            // Base64 encoding of [0x00, 0xFF, 0x42].
                            bytes_b64: "AP9C".to_string(),
                        },
                        ClientRequest::FlockSubscribeChanges { .. }
                        | ClientRequest::DocSubscribeUpdates { .. } => RpcResult::Subscribed {
                            sub_id: tx,
                            tx_id: TxId(tx),
                            room_tx_id: TxId(0),
                            snapshot: loro_repo_client::loro_repo_types::WireValue::default(),
                        },
                        ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(0),
                            entries: Vec::new(),
                        },
                        ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(0),
                            page: loro_repo_client::loro_repo_types::FlockReadPage {
                                entries: Vec::new(),
                                cursor: None,
                                eof: true,
                                examined_rows: 0,
                                examined_bytes: 0,
                            },
                        },
                        _ => RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(1),
                        },
                    };
                    let msg = ServerMessage::Ok {
                        req_id: env.req_id,
                        data,
                    };
                    if let Ok(frame) = encode_length_prefixed(&msg)
                        && (writer.write_all(&frame).await.is_err()
                            || writer.flush().await.is_err())
                    {
                        break;
                    }
                }
            });
            let client = RepoClient::new(
                Box::new(FramedStreamTransport::new(client_io)),
                ClientOptions::default(),
            );
            (client, task)
        });

        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_string(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-mobile-smoke".to_string(),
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

        let mobile_client = create_mobile_lody_client(test_config()).expect("create mobile client");
        mobile_client
            .start(
                Box::new(MockAuthBridge {
                    token: Some("mobile-token".to_string()),
                }),
                None,
                None,
                Box::new(MockEventListener::default()),
            )
            .expect("mobile start");

        let host_bridge = mobile_client
            .host_bridge_adapter()
            .expect("lock")
            .expect("host bridge");
        let runtime = Arc::new(LodyClientRuntime::with_plaintext_stub(
            repo_client,
            Arc::new(SmokeBackend {
                profile: profile.clone(),
                auth: SmokeAuthAccess,
                streams: SmokeStreamsTokens,
            }),
            host_bridge,
            Arc::new(VirtualClock::default()),
        ));

        rt.block_on(runtime.start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: PathBuf::from("/tmp/lody-mobile-smoke"),
            initial_workspace_id: None,
            read_only_offline: true,
        }))
        .expect("runtime start");

        mobile_client
            .attach_client_port(Arc::clone(&runtime) as Arc<dyn LodyClientPort>)
            .expect("attach LodyClientRuntime");

        mobile_client
            .verify_plaintext_workspace("ws-smoke".to_string())
            .expect("pin mobile stub");
        let _pin_reply = mobile_client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"pin_security_mode","workspace_id":"ws-smoke","payload":{"mode":"plaintext"}}}"#
                    .to_string(),
            )
            .expect("pin runtime");
        let _active_reply = mobile_client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"set_active","workspace_id":"ws-smoke","payload":{}}}"#
                    .to_string(),
            )
            .expect("set active");
        let reply = mobile_client
            .execute_json(
                r#"{"schemaVersion":1,"command":{"domain":"workspace","action":"list_sessions","workspace_id":"ws-smoke","payload":{}}}"#
                    .to_string(),
            )
            .expect("list sessions");
        assert!(reply.contains("ws-smoke"));

        let opened = mobile_client
            .open_external_doc("ws-smoke".to_string(), "today-u1-2026-12-11".to_string())
            .expect("open external doc via LodyClientRuntime");
        assert_eq!(opened.snapshot_bytes, vec![0x00, 0xFF, 0x42]);

        mobile_client
            .apply_external_doc_update(opened.handle_id.clone(), vec![0x11, 0x22])
            .expect("apply external doc update");
        mobile_client
            .close_external_doc(opened.handle_id)
            .expect("close external doc");
        mobile_client.stop().expect("stop mobile client");
        server_task.abort();
    }

    #[test]
    fn runtime_event_kind_bridges_to_v1_and_v2_mobile_event_listeners() {
        let dir = unique_temp_dir("runtime-event-bridge");
        let client =
            open_mobile_lody_client_production(production_test_config(&dir, Some("ws-ev-1")))
                .expect("open production client");
        let listener_v1 = Arc::new(MockEventListener::default());
        struct ArcV1(Arc<MockEventListener>);
        impl MobileEventListener for ArcV1 {
            fn on_client_event(&self, event: MobileClientEvent) {
                self.0.on_client_event(event);
            }
            fn on_external_doc_update(&self, update: MobileExternalDocUpdate) {
                self.0.on_external_doc_update(update);
            }
        }
        client
            .start(
                Box::new(MockAuthBridge { token: None }),
                None,
                None,
                Box::new(ArcV1(Arc::clone(&listener_v1))),
            )
            .expect("start v1");

        let env = lody_mobile_projection::RuntimeEventEnvelope::for_topic(
            2,
            lody_mobile_projection::RuntimeEventTopic::SyncState,
            Some("ws-ev-1".to_string()),
            Some(1_765_803_516_500),
            json!({ "revision": 9, "streams": 3 }),
        );
        let event_json = env.to_json_string().expect("serialize envelope");

        let v1_kind: MobileClientEventKind = ClientEventKind::Runtime {
            event_json: event_json.clone(),
        }
        .into();
        assert_eq!(
            v1_kind,
            MobileClientEventKind::Runtime {
                event_json: event_json.clone()
            }
        );

        let v2_kind = client_event_kind_to_v2(
            ClientEventKind::Runtime {
                event_json: event_json.clone(),
            },
            true,
        )
        .expect("v2 mapping must produce Runtime");
        assert_eq!(
            v2_kind,
            MobileClientEventKindV2::Runtime {
                event_json: event_json.clone()
            }
        );

        // Emit directly through attached LodyClientRuntime if downcastable or via ClientEventKind::Runtime forwarding.
        let port = client.require_client_port().expect("attached port");
        let mut rx = client
            .tokio_runtime
            .block_on(port.subscribe_events())
            .expect("subscribe");
        drop(rx.try_recv());

        // Verify runtime_call works on production MobileLodyClient in offline mode too.
        let caps_json = client
            .runtime_call("capabilities".to_string(), "{}".to_string())
            .expect("capabilities");
        let caps: Value = serde_json::from_str(&caps_json).expect("parse caps");
        assert_eq!(caps["engine"], json!("rust"));
        assert_eq!(caps["e2ee"], json!(true));
        assert_eq!(caps["todayNative"], json!(true));
        assert_eq!(caps["readOnlyOffline"], json!(true));
        assert_eq!(caps["workspaceId"], json!("ws-ev-1"));

        let err = client
            .runtime_call("sendTurn".to_string(), "{}".to_string())
            .expect_err("sendTurn must fail closed");
        assert!(matches!(
            err,
            MobileClientError::Failed { ref code, .. } if code == "unsupported_method"
        ));

        client.stop().expect("stop");
        let _rm = std::fs::remove_dir_all(&dir);
    }
}
