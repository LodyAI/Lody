use crate::at_rest::AtRestKeyRegistry;
use crate::content_protector::HubContentProtector;
use crate::e2ee_keyring::KeyringOwner;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::SigningKey;
use lody_ports::{
    DataPlanePushSink, DataPlaneRoom, EpochKeyMaterial, LocalWorkspaceState,
    LocalWorkspacesPort as _, MachineId, PortError, PortErrorKind, PortResult, PrivateRoomKeys,
    RemoteRoomConnectionSyncStatus, WorkspaceCatalogBaselineStatus, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_json_patch::codec::JsonCodecOptions;
use loro_json_patch::{JsonValue, json_value_to_serde, serde_to_json_value};
use loro_repo_engine::{
    ClientRequest, ContentProtector, DocRootContainerKind, EncryptionPolicy, KeyEpoch,
    LodyKeyringProtector, OpenDirOptions, RepoEngine, RepoError, RoomKey, RoomKind, RpcResult,
    SuspendOptions,
};
use loro_repo_types::{
    AtRestErrorKind, FlockBound, FlockKey, FlockOp, FlockPageCursor, FlockReadBudget,
    FlockScanQuery, FlockStateEntry, RoostErrorKind, TxId, WireValue,
};
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

pub(crate) fn map_v2_err(err: RepoError) -> PortError {
    match err {
        RepoError::RoomNotFound(r) => PortError::new(
            PortErrorKind::NotFound,
            format!("loro room not found: {:?}:{}", r.kind, r.id),
        ),
        RepoError::EncryptionPolicyMismatch(msg) => PortError::new(PortErrorKind::Forbidden, msg),
        RepoError::ProtectionBlocked { kind, message } => PortError::new(
            PortErrorKind::Forbidden,
            format!("protection blocked ({kind:?}): {message}"),
        ),
        RepoError::CryptoAuthFailed(msg) => PortError::new(PortErrorKind::Forbidden, msg),
        RepoError::InvalidPatch(msg) => {
            if msg.starts_with("roost:stale:")
                || msg == "roost:conflict"
                || msg.starts_with("roost:sealed:")
            {
                PortError::with_code(lody_ports::ErrorCode::RoostPatchConflict, msg)
            } else {
                PortError::new(PortErrorKind::InvalidInput, msg)
            }
        }
        RepoError::InvalidQuery(msg) => PortError::new(PortErrorKind::InvalidInput, msg),
        RepoError::PreconditionFailed { expected, actual } => PortError::new(
            PortErrorKind::Conflict,
            format!(
                "precondition failed: expected tx {}, actual tx {}",
                expected.0, actual.0
            ),
        ),
        RepoError::WriterNotBound { namespace, writer } => PortError::new(
            PortErrorKind::Conflict,
            format!("writer '{writer}' is not bound in namespace '{namespace}'"),
        ),
        RepoError::EngineHandingOff => {
            PortError::new(PortErrorKind::Unavailable, "repo engine is handing off")
        }
        RepoError::Suspended => PortError::new(PortErrorKind::Unavailable, "repo engine suspended"),
        RepoError::ReceiveHalted { namespace } => PortError::new(
            PortErrorKind::Unavailable,
            format!("receiving halted for workspace '{namespace}'"),
        ),
        RepoError::AtRest { kind, message } => {
            let port_kind = match kind {
                AtRestErrorKind::KeyRequired => PortErrorKind::Unavailable,
                AtRestErrorKind::KeyMismatch => PortErrorKind::Forbidden,
                AtRestErrorKind::Corrupt => PortErrorKind::Internal,
            };
            PortError::new(
                port_kind,
                format!("at-rest encryption ({kind:?}): {message}"),
            )
        }
        RepoError::RoostError { kind, message } => {
            let port_kind = match kind {
                RoostErrorKind::Stale | RoostErrorKind::Conflict | RoostErrorKind::Sealed => {
                    PortErrorKind::Conflict
                }
                RoostErrorKind::Pending => PortErrorKind::Unavailable,
                RoostErrorKind::Unauthorized => PortErrorKind::Forbidden,
                RoostErrorKind::Invalid => PortErrorKind::InvalidInput,
            };
            PortError::new(port_kind, message)
        }
        RepoError::Unsupported(msg) | RepoError::UnsupportedAnalyzer(msg) => {
            PortError::new(PortErrorKind::CapabilityUnavailable, msg)
        }
        RepoError::BudgetExceeded(msg)
        | RepoError::CursorStale(msg)
        | RepoError::Cancelled(msg) => PortError::new(PortErrorKind::Conflict, msg),
        RepoError::Storage(msg) | RepoError::Protocol(msg) => {
            PortError::new(PortErrorKind::Internal, msg)
        }
    }
}

pub(crate) fn is_disk_full_storage_message(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("sqlite_full")
        || lower.contains("database or disk is full")
        || lower.contains("enospc")
        || lower.contains("no space left on device")
        || lower.contains("not enough space on the disk")
}

fn parse_semver_triple(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().trim_start_matches('v');
    let core = trimmed.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

fn node_version_at_least(current: &str, required: &str) -> bool {
    match (parse_semver_triple(current), parse_semver_triple(required)) {
        (Some(c), Some(r)) => c >= r,
        _ => false,
    }
}

pub(crate) fn apply_builtin_pi_capabilities(
    caps: &mut Value,
    os: &str,
    arch: &str,
    host_node_version: Option<&str>,
) {
    if !matches!(os, "macos" | "linux" | "windows") || !matches!(arch, "aarch64" | "x86_64") {
        if let Some(map) = caps.as_object_mut() {
            map.remove("builtinPi");
            map.remove("piExtensions");
        }
        return;
    }
    let Ok(manifest) = serde_json::from_str::<Value>(include_str!(
        "../../../../cli/src/agent/pi-runtime-manifest.json"
    )) else {
        return;
    };
    let Some(min_node) = manifest["minNodeVersion"].as_str() else {
        return;
    };
    if !host_node_version.is_some_and(|v| node_version_at_least(v, min_node)) {
        if let Some(map) = caps.as_object_mut() {
            map.remove("builtinPi");
            map.remove("piExtensions");
        }
        return;
    }
    caps["builtinPi"] = serde_json::json!(1);
    if manifest["piExtensionsProtocolVersion"].as_u64() == Some(1) {
        caps["piExtensions"] = serde_json::json!(1);
    }
}

pub(crate) fn value_to_wire(val: &Value) -> PortResult<WireValue> {
    let jv = serde_to_json_value(val, JsonCodecOptions::default())
        .map_err(|e| PortError::new(PortErrorKind::InvalidInput, e.to_string()))?;
    Ok(WireValue(jv))
}

pub(crate) fn wire_to_value(wire: &WireValue) -> PortResult<Value> {
    json_value_to_serde(&wire.0, JsonCodecOptions::default())
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

/// Non-allocating `Write` sink that tracks exact serialized byte count and
/// aborts immediately once cumulative bytes exceed `limit`.
struct BoundedByteCount {
    used: usize,
    limit: usize,
}

impl std::io::Write for BoundedByteCount {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let next = self
            .used
            .checked_add(buf.len())
            .filter(|n| *n <= self.limit)
            .ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "flock prefix scan byte budget exceeded",
                )
            })?;
        self.used = next;
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn json_serialized_bytes_bounded(
    used_bytes: usize,
    max_bytes: usize,
    key: &[String],
    value: &Value,
) -> PortResult<usize> {
    let mut sink = BoundedByteCount {
        used: used_bytes,
        limit: max_bytes,
    };
    serde_json::to_writer(&mut sink, key)
        .and_then(|()| serde_json::to_writer(&mut sink, value))
        .map_err(|err| {
            if err.is_io() {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "flock prefix scan exceeded byte budget",
                )
            } else {
                PortError::new(PortErrorKind::Internal, err.to_string())
            }
        })?;
    Ok(sink.used)
}

pub(crate) fn flock_key(segments: &[&str]) -> FlockKey {
    segments
        .iter()
        .map(|s| WireValue(JsonValue::String((*s).to_string())))
        .collect()
}

pub(crate) fn flock_key_strings(key: &FlockKey) -> Vec<String> {
    key.iter()
        .filter_map(|w| match &w.0 {
            JsonValue::String(s) => Some(s.clone()),
            _ => None,
        })
        .collect()
}

pub(crate) fn flock_key_str(key: &FlockKey, index: usize) -> Option<&str> {
    match key.get(index).map(|w| &w.0) {
        Some(JsonValue::String(s)) => Some(s.as_str()),
        _ => None,
    }
}

/// Bounded Flock range covering all `["<section>", "session-<id>", ...]` keys.
pub(crate) fn session_meta_range_query(section: &str) -> FlockScanQuery {
    FlockScanQuery {
        prefix: None,
        start: Some(FlockBound::Inclusive {
            key: flock_key(&[section, "session-"]),
        }),
        end: Some(FlockBound::Exclusive {
            key: flock_key(&[section, "session."]),
        }),
        limit: None,
    }
}

#[derive(Clone)]
pub struct WorkspaceE2eeState {
    pub genesis: [u8; 32],
    pub genesis_hash_hex: String,
    pub signing_pubkey: [u8; 32],
    pub admitted_pubkeys: BTreeSet<[u8; 32]>,
}

/// Read-only diagnostic snapshot of a workspace's E2EE keyring lifecycle state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceE2eeLifecycleState {
    pub mode: WorkspaceSecurityMode,
    pub active_write_epoch: Option<u32>,
    pub installed_epochs: BTreeSet<u32>,
    pub sealing_held: bool,
    pub receiving_held: bool,
    pub admitted_writer_count: usize,
}

#[derive(Clone, Default)]
pub(crate) struct WorkspaceE2eeLifecycleRecord {
    pub(crate) content_version: u8,
    pub(crate) active_write_epoch: Option<u32>,
    pub(crate) installed_epochs: BTreeSet<u32>,
    pub(crate) sealing_held: bool,
    pub(crate) named_writers: BTreeSet<String>,
    pub(crate) admitted_device_count: usize,
}

type SessionDocLockMap = Mutex<BTreeMap<(String, String), Arc<Mutex<()>>>>;
type RemoteRoomGenerationKey = (String, RoomKind, String);
type RemoteRoomGenerationMap = RwLock<BTreeMap<RemoteRoomGenerationKey, (u64, bool)>>;

type ActiveV3Contexts = Mutex<
    BTreeMap<
        (WorkspaceId, String),
        std::sync::Weak<(lody_ports::E2eeCodeCollabV3ContextSnapshot, bool)>,
    >,
>;
pub struct LoroEngineHub {
    pub(crate) active_v3_contexts: ActiveV3Contexts,
    pub(crate) engine: Arc<RepoEngine>,
    keyring: Arc<LodyKeyringProtector>,
    protector: Arc<HubContentProtector>,
    pub(crate) keyring_owners: crate::content_protector::OwnerStates,
    pub(crate) keyring_op_lock: Mutex<()>,
    at_rest_keys: Arc<AtRestKeyRegistry>,
    pub(crate) data_dir: Option<PathBuf>,
    /// Workspaces whose files are in folders of their own.
    pub(crate) local_workspaces: Mutex<Vec<crate::local_workspaces::Entry>>,
    machine_id: MachineId,
    session_peer_id: u64,
    roost_owner_b64: String,
    created_rooms: RwLock<BTreeSet<(String, RoomKind, String)>>,
    remote_sync_pending_rooms: RwLock<BTreeSet<(String, RoomKind, String)>>,
    remote_bootstrapped_rooms: RwLock<BTreeSet<(String, RoomKind, String)>>,
    remote_room_generations: RemoteRoomGenerationMap,
    next_sync_generation: AtomicU64,
    workspace_e2ee: RwLock<BTreeMap<WorkspaceId, WorkspaceE2eeState>>,
    workspace_e2ee_lifecycle: Arc<RwLock<BTreeMap<WorkspaceId, WorkspaceE2eeLifecycleRecord>>>,
    pub(crate) agents: Mutex<BTreeMap<WorkspaceId, crate::agent_store::AgentStore>>,
    pub(crate) agent_publish_breakers:
        Mutex<BTreeMap<WorkspaceId, crate::agent_store::AgentPublishBreaker>>,
    session_doc_locks: SessionDocLockMap,
    push_sink_slot: RwLock<Option<Arc<dyn DataPlanePushSink>>>,
    pub(crate) lifecycle_scans: crate::session_loro::LifecycleScans,
    pub(crate) reply_backfill: crate::session_loro::ReplyBackfillRegistry,
    pub(crate) roost_empty_pending: crate::session_loro::RoostEmptyPendingCache,
    pub(crate) flock_sync_cache: crate::flock_sync_cache::FlockSyncCache,
    /// Serializes cold full-room Flock exports across workspaces/rooms so two
    /// `FlockExportRaw` + `Flock::from_file` buffers never stack in RAM concurrently.
    pub(crate) cold_export_lock: Mutex<()>,
    /// True only when this host is a standalone supervised Rust daemon on a supported platform.
    pub(crate) managed_daemon_updates: std::sync::atomic::AtomicBool,
    /// True when the daemon can serve web preview control (`has_web_preview()`).
    pub(crate) preview_control_enabled: std::sync::atomic::AtomicBool,
    /// Last recorded disk-full storage write failure (`SQLITE_FULL` / `ENOSPC`).
    pub(crate) storage_write_failure: Mutex<Option<lody_ports::StorageWriteFailureSnapshot>>,
    /// Injected clock used to timestamp storage write failures without direct `SystemTime::now()`.
    pub(crate) clock: RwLock<Option<Arc<dyn lody_ports::ClockPort>>>,
    /// Host Node version injected by the daemon host (including login-shell PATH resolution).
    pub(crate) host_node_version: RwLock<Option<String>>,
    /// Workspaces/machines registered via `register_local_machine`, for capability republication.
    pub(crate) registered_machines: RwLock<BTreeSet<(WorkspaceId, String)>>,
    /// Serializes `pause_storage`, `resume_storage`, and terminal `suspend_storage`.
    /// Always acquired before `local_writer_lock`.
    pub(crate) storage_lifecycle_lock: tokio::sync::Mutex<()>,
    /// Kept last so `RepoEngine` drops and releases `loro/files.lock` before releasing this lock.
    pub(crate) local_writer_lock:
        tokio::sync::RwLock<Option<crate::local_writer_lock::LocalWriterLock>>,
}

fn archive_machine_restore(root: &Path, ws: &WorkspaceId, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut file = tempfile::Builder::new()
        .prefix(&format!("pre-pairing-{}-", hex::encode(ws.0.as_bytes())))
        .suffix(".flock")
        .tempfile_in(root)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    let _archive = file.keep()?;
    #[cfg(unix)]
    std::fs::File::open(root)?.sync_all()?;
    Ok(())
}

/// Loro peer ID for the session operations this hub writes.
///
/// A peer is one append-only operation sequence, so two writers must never share one. Copying a
/// data directory also copies its machine ID, and a peer derived from that ID made both copies
/// issue different operations under the same ID, which Loro can never merge.
fn fresh_session_peer_id() -> u64 {
    loro::LoroDoc::new().peer_id()
}

/// This machine's public Roost owner ID (base64, 32 bytes).
///
/// Keeps the Ed25519 public key that wire v1 derived from the machine ID, so turns, `CreateOnce`
/// receipts, and `state:` segments written before wire v2 still belong to this machine.
fn derive_roost_owner_b64(machine_id: &MachineId) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"lody/roost-writer-seed/v1\0");
    hasher.update(machine_id.0.as_bytes());
    let legacy_seed: [u8; 32] = hasher.finalize().into();
    let owner = SigningKey::from_bytes(&legacy_seed).verifying_key();
    STANDARD.encode(owner.to_bytes())
}

fn is_valid_namespace_name(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty() && trimmed != "*"
}

fn decode_persisted_namespace_file_name(file_name: &str) -> Option<String> {
    let hex_stem = file_name.strip_prefix("ns_")?.strip_suffix(".sqlite3")?;
    if hex_stem.is_empty() {
        return None;
    }
    let bytes = hex::decode(hex_stem).ok()?;
    let name = String::from_utf8(bytes).ok()?;
    is_valid_namespace_name(&name).then_some(name)
}

fn read_catalog_workspace_hints(loro_dir: &Path) -> (Option<String>, Vec<String>) {
    let Some(data_dir) = loro_dir.parent() else {
        return (None, Vec::new());
    };
    let Ok(raw) = std::fs::read_to_string(data_dir.join("workspace-catalog.json")) else {
        return (None, Vec::new());
    };
    let Ok(catalog) = serde_json::from_str::<Value>(&raw) else {
        return (None, Vec::new());
    };
    let active_ws = catalog
        .get("activeWorkspaceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| is_valid_namespace_name(s))
        .map(ToOwned::to_owned);
    let mut active_rows = Vec::new();
    if let Some(rows) = catalog.get("workspaces").and_then(Value::as_array) {
        for row in rows {
            let is_active = row
                .get("state")
                .and_then(Value::as_str)
                .is_none_or(|state| state == "active");
            if is_active
                && let Some(id) = row
                    .get("workspaceId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| is_valid_namespace_name(s))
            {
                active_rows.push(id.to_string());
            }
        }
    }
    (active_ws, active_rows)
}

/// Legacy migration key types accepted by [`LoroEngineHub::open_dir_with_migration_provider`].
pub use loro_repo_engine::{AtRestKey, AtRestKeyProvider};

/// Prefer the daemon's migration key, then consult the composition root's external ring.
struct ChainedAtRestKeys {
    registry: Arc<AtRestKeyRegistry>,
    external: Arc<dyn AtRestKeyProvider>,
}

impl AtRestKeyProvider for ChainedAtRestKeys {
    fn at_rest_key(&self, namespace: &str) -> Result<Option<AtRestKey>, RepoError> {
        match self.registry.at_rest_key(namespace)? {
            Some(key) => Ok(Some(key)),
            None => self.external.at_rest_key(namespace),
        }
    }
}

impl LoroEngineHub {
    /// Until `owner` provides its keys, private conversations stay sealed and unsent for it.
    pub fn set_private_room_keys(&self, owner: KeyringOwner, keys: &Arc<dyn PrivateRoomKeys>) {
        self.protector.set_private_keys(owner, keys);
    }

    pub fn open_dir(data_dir: impl AsRef<Path>, machine_id: MachineId) -> PortResult<Arc<Self>> {
        Self::open_dir_inner(data_dir.as_ref(), machine_id, None)
    }

    /// Consults the external provider for legacy schema 2 files without a hub-installed key.
    pub fn open_dir_with_migration_provider(
        data_dir: impl AsRef<Path>,
        machine_id: MachineId,
        provider: Arc<dyn AtRestKeyProvider>,
    ) -> PortResult<Arc<Self>> {
        Self::open_dir_inner(data_dir.as_ref(), machine_id, Some(provider))
    }

    fn open_dir_inner(
        data_dir: &Path,
        machine_id: MachineId,
        external_at_rest: Option<Arc<dyn AtRestKeyProvider>>,
    ) -> PortResult<Arc<Self>> {
        let local_writer_lock =
            crate::local_writer_lock::LocalWriterLock::acquire_exclusive(data_dir)?;
        let root = data_dir.join("loro");
        let keyring = Arc::new(LodyKeyringProtector::new());
        let workspace_e2ee_lifecycle = Arc::new(RwLock::new(BTreeMap::new()));
        let keyring_owners = Arc::default();
        let protector = HubContentProtector::new(
            Arc::clone(&keyring),
            Arc::clone(&workspace_e2ee_lifecycle),
            Arc::clone(&keyring_owners),
        );
        let at_rest_keys = Arc::new(AtRestKeyRegistry::default());
        let provider: Arc<dyn AtRestKeyProvider> = match external_at_rest {
            Some(external) => Arc::new(ChainedAtRestKeys {
                registry: Arc::clone(&at_rest_keys),
                external,
            }),
            None => Arc::clone(&at_rest_keys) as Arc<dyn AtRestKeyProvider>,
        };
        let engine = RepoEngine::open_dir_with_at_rest_migration_keys(
            &root,
            OpenDirOptions {
                lock_directory: true,
                protector: Some(Arc::clone(&protector) as Arc<dyn ContentProtector>),
                default_streams_url: None,
            },
            provider,
        )
        .map_err(map_v2_err)?;
        protector.bind_engine(&engine);
        // Keep per-namespace resident room budgets bounded so multi-workspace
        // daemons stay well within the <100 MB process RSS budget.
        let local_workspaces = crate::local_workspaces::attach_registered(&engine, data_dir)?;
        engine.set_max_idle_loaded_bytes(8 << 20);
        engine.set_max_loaded_bytes(16 << 20);
        let session_peer_id = fresh_session_peer_id();
        let roost_owner_b64 = derive_roost_owner_b64(&machine_id);
        let hub = Arc::new(Self {
            engine,
            keyring,
            protector,
            keyring_owners,
            keyring_op_lock: Mutex::new(()),
            at_rest_keys,
            data_dir: Some(root),
            local_workspaces: Mutex::new(local_workspaces),
            machine_id,
            session_peer_id,
            roost_owner_b64,
            created_rooms: RwLock::new(BTreeSet::new()),
            remote_sync_pending_rooms: RwLock::new(BTreeSet::new()),
            remote_bootstrapped_rooms: RwLock::new(BTreeSet::new()),
            remote_room_generations: RwLock::new(BTreeMap::new()),
            next_sync_generation: AtomicU64::new(1),
            workspace_e2ee: RwLock::new(BTreeMap::new()),
            workspace_e2ee_lifecycle,
            active_v3_contexts: Mutex::default(),
            agents: Mutex::new(BTreeMap::new()),
            agent_publish_breakers: Mutex::new(BTreeMap::new()),
            session_doc_locks: Mutex::new(BTreeMap::new()),
            push_sink_slot: RwLock::new(None),
            lifecycle_scans: Default::default(),
            reply_backfill: Default::default(),
            roost_empty_pending: Default::default(),
            flock_sync_cache: crate::flock_sync_cache::FlockSyncCache::new(),
            cold_export_lock: Mutex::new(()),
            managed_daemon_updates: std::sync::atomic::AtomicBool::new(false),
            preview_control_enabled: std::sync::atomic::AtomicBool::new(false),
            storage_write_failure: Mutex::new(None),
            clock: RwLock::new(None),
            host_node_version: RwLock::new(None),
            registered_machines: RwLock::new(BTreeSet::new()),
            storage_lifecycle_lock: tokio::sync::Mutex::new(()),
            local_writer_lock: tokio::sync::RwLock::new(Some(local_writer_lock)),
        });
        hub.import_node_workspaces(data_dir);
        Ok(hub)
    }

    pub fn in_memory(machine_id: MachineId) -> Arc<Self> {
        let keyring = Arc::new(LodyKeyringProtector::new());
        let workspace_e2ee_lifecycle = Arc::new(RwLock::new(BTreeMap::new()));
        let keyring_owners = Arc::default();
        let protector = HubContentProtector::new(
            Arc::clone(&keyring),
            Arc::clone(&workspace_e2ee_lifecycle),
            Arc::clone(&keyring_owners),
        );
        let engine = RepoEngine::new_in_memory_with_protector(Some(
            Arc::clone(&protector) as Arc<dyn ContentProtector>
        ));
        protector.bind_engine(&engine);
        let session_peer_id = fresh_session_peer_id();
        let roost_owner_b64 = derive_roost_owner_b64(&machine_id);
        Arc::new(Self {
            engine,
            keyring,
            protector,
            keyring_owners,
            keyring_op_lock: Mutex::new(()),
            at_rest_keys: Arc::new(AtRestKeyRegistry::default()),
            data_dir: None,
            local_workspaces: Mutex::default(),
            machine_id,
            session_peer_id,
            roost_owner_b64,
            created_rooms: RwLock::new(BTreeSet::new()),
            remote_sync_pending_rooms: RwLock::new(BTreeSet::new()),
            remote_bootstrapped_rooms: RwLock::new(BTreeSet::new()),
            remote_room_generations: RwLock::new(BTreeMap::new()),
            next_sync_generation: AtomicU64::new(1),
            workspace_e2ee: RwLock::new(BTreeMap::new()),
            workspace_e2ee_lifecycle,
            active_v3_contexts: Mutex::default(),
            agents: Mutex::new(BTreeMap::new()),
            agent_publish_breakers: Mutex::new(BTreeMap::new()),
            session_doc_locks: Mutex::new(BTreeMap::new()),
            push_sink_slot: RwLock::new(None),
            lifecycle_scans: Default::default(),
            reply_backfill: Default::default(),
            roost_empty_pending: Default::default(),
            flock_sync_cache: crate::flock_sync_cache::FlockSyncCache::new(),
            cold_export_lock: Mutex::new(()),
            managed_daemon_updates: std::sync::atomic::AtomicBool::new(false),
            preview_control_enabled: std::sync::atomic::AtomicBool::new(false),
            storage_write_failure: Mutex::new(None),
            clock: RwLock::new(None),
            host_node_version: RwLock::new(None),
            registered_machines: RwLock::new(BTreeSet::new()),
            storage_lifecycle_lock: tokio::sync::Mutex::new(()),
            local_writer_lock: tokio::sync::RwLock::new(None),
        })
    }

    pub fn set_clock(&self, clock: Arc<dyn lody_ports::ClockPort>) {
        *self.clock.write() = Some(clock);
    }

    pub fn set_host_node_version(&self, version: Option<String>) {
        let changed = {
            let mut guard = self.host_node_version.write();
            if *guard == version {
                false
            } else {
                *guard = version.clone();
                true
            }
        };
        if changed {
            self.republish_builtin_pi_capabilities(version.as_deref());
        }
    }

    fn republish_builtin_pi_capabilities(&self, host_node_version: Option<&str>) {
        let targets: Vec<(WorkspaceId, String)> =
            self.registered_machines.read().iter().cloned().collect();
        let meta = RoomKey::meta();
        for (ws, mid) in targets {
            let machine = format!("machine-{mid}");
            let key = ["m", &machine, "protocolCapabilities"];
            if let Ok(Some(mut caps)) = self.flock_get_optional(&ws, &meta, &key)
                && caps.is_object()
            {
                let orig = caps.clone();
                apply_builtin_pi_capabilities(
                    &mut caps,
                    std::env::consts::OS,
                    std::env::consts::ARCH,
                    host_node_version,
                );
                if orig != caps && self.flock_put(&ws, &meta, &key, &caps).is_ok() {
                    self.notify_push_sink(&ws.0, DataPlaneRoom::Meta);
                }
            }
        }
    }

    pub fn set_managed_daemon_updates(&self, enabled: bool) {
        self.managed_daemon_updates
            .store(enabled, std::sync::atomic::Ordering::Release);
    }

    pub fn set_preview_control_enabled(&self, enabled: bool) {
        self.preview_control_enabled
            .store(enabled, std::sync::atomic::Ordering::Release);
    }

    pub fn hosts_any_encrypted_workspace(&self) -> bool {
        !self.workspace_e2ee.read().is_empty()
    }

    pub fn set_push_sink(&self, sink: Arc<dyn DataPlanePushSink>) {
        *self.push_sink_slot.write() = Some(sink);
    }

    pub fn clear_push_sink(&self) {
        *self.push_sink_slot.write() = None;
    }

    pub(crate) fn push_sink(&self) -> Option<Arc<dyn DataPlanePushSink>> {
        self.push_sink_slot.read().clone()
    }

    pub(crate) fn notify_push_sink(&self, workspace_id: &str, room: DataPlaneRoom) {
        if let Some(sink) = self.push_sink_slot.read().clone() {
            sink.notify_room_updated(workspace_id, room);
        }
    }

    pub fn machine_id(&self) -> &MachineId {
        &self.machine_id
    }

    pub(crate) fn session_peer_id(&self) -> u64 {
        self.session_peer_id
    }

    pub(crate) fn session_doc_lock(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
    ) -> Arc<Mutex<()>> {
        let mut map = self.session_doc_locks.lock();
        Arc::clone(
            map.entry((workspace_id.0.clone(), session_id.to_string()))
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    pub fn data_dir(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    fn namespace_db_path(&self, workspace_id: &WorkspaceId) -> Option<PathBuf> {
        self.engine.namespace_files_dir(&workspace_id.0).map(|dir| {
            dir.join(format!(
                "ns_{}.sqlite3",
                hex::encode(workspace_id.0.as_bytes())
            ))
        })
    }

    pub fn has_namespace_loaded_or_on_disk(&self, workspace_id: &WorkspaceId) -> bool {
        if !is_valid_namespace_name(&workspace_id.0) {
            return false;
        }
        if self
            .engine
            .loaded_namespaces()
            .iter()
            .any(|ns| ns == &workspace_id.0)
        {
            return true;
        }
        self.namespace_db_path(workspace_id)
            .is_some_and(|path| path.is_file())
    }

    pub fn candidate_workspace_ids(&self) -> Vec<WorkspaceId> {
        let mut loaded = BTreeSet::new();
        for ns in self.engine.loaded_namespaces() {
            if is_valid_namespace_name(&ns) {
                loaded.insert(ns);
            }
        }
        let mut available = loaded.clone();
        let (active_hint, catalog_hints) = if let Some(loro_dir) = self.data_dir.as_deref() {
            let ns_dir = loro_dir.join("namespaces");
            if let Ok(entries) = std::fs::read_dir(&ns_dir) {
                for entry in entries.flatten() {
                    if !entry.file_type().is_ok_and(|ft| ft.is_file()) {
                        continue;
                    }
                    if let Some(name) = entry
                        .file_name()
                        .to_str()
                        .and_then(decode_persisted_namespace_file_name)
                    {
                        available.insert(name);
                    }
                }
            }
            for workspace in self.list() {
                if workspace.state == LocalWorkspaceState::Open {
                    available.insert(workspace.workspace_id.0);
                }
            }
            read_catalog_workspace_hints(loro_dir)
        } else {
            (None, Vec::new())
        };

        let mut seen = BTreeSet::new();
        let mut ordered = Vec::with_capacity(available.len());
        let mut push_if_available = |id: &str| {
            if available.contains(id) && seen.insert(id.to_string()) {
                ordered.push(WorkspaceId(id.to_string()));
            }
        };

        if loaded.contains("local") {
            push_if_available("local");
        }
        if let Some(ref active) = active_hint
            && loaded.contains(active)
        {
            push_if_available(active);
        }
        for ns in &loaded {
            push_if_available(ns);
        }

        if let Some(ref active) = active_hint {
            push_if_available(active);
        }
        push_if_available("local");
        for id in &catalog_hints {
            push_if_available(id);
        }
        for id in &available {
            push_if_available(id);
        }
        ordered
    }

    pub fn roost_owner_b64(&self) -> &str {
        &self.roost_owner_b64
    }

    pub fn engine(&self) -> &Arc<RepoEngine> {
        &self.engine
    }

    /// Direct filesystem operations are outside RepoEngine's drain. Keep this permit
    /// through the last write or cleanup so shutdown cannot hand off the directory early.
    pub(crate) fn local_write_permit(
        &self,
    ) -> PortResult<crate::local_writer_lock::LocalWritePermit<'_>> {
        let unavailable =
            || PortError::new(PortErrorKind::Unavailable, "local storage is not active");
        let writer = self
            .local_writer_lock
            .try_read()
            .map_err(|_| unavailable())?;
        if self.engine.lifecycle_state() != loro_repo_engine::EngineLifecycleState::Active {
            return Err(unavailable());
        }
        tokio::sync::RwLockReadGuard::try_map(writer, Option::as_ref).map_err(|_| unavailable())
    }

    /// Terminal shutdown. Reopen a fresh hub to reacquire both locks before writing again.
    /// Background owners can retain an Arc after storage has already been drained.
    pub async fn suspend_storage(&self) -> PortResult<()> {
        let options = SuspendOptions::default();
        let _lifecycle =
            tokio::time::timeout(options.drain_timeout, self.storage_lifecycle_lock.lock())
                .await
                .map_err(|_| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        "storage lifecycle transition in progress during shutdown",
                    )
                })?;
        // A queued writer closes admission to new file operations. Never block the
        // executor on a filesystem writer or unlock on timeout or incomplete drain.
        let mut writer =
            tokio::time::timeout(options.drain_timeout, self.local_writer_lock.write())
                .await
                .map_err(|_| {
                    PortError::new(
                        PortErrorKind::Unavailable,
                        "local file writes did not drain during shutdown",
                    )
                })?;
        self.flock_sync_cache.shutdown(options.drain_timeout).await;
        let report = self.engine.suspend(options).await.map_err(map_v2_err)?;
        if !report.all_storage_released || (writer.is_some() && !report.directory_lock_released) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "repo engine has not released all storage during shutdown",
            ));
        }
        drop(writer.take());
        Ok(())
    }

    pub fn keyring(&self) -> &Arc<LodyKeyringProtector> {
        &self.keyring
    }

    /// Returns the wrapped [`ContentProtector`] installed into the hub's [`RepoEngine`].
    pub fn content_protector(&self) -> Arc<dyn ContentProtector> {
        Arc::clone(&self.protector) as Arc<dyn ContentProtector>
    }

    /// Keyring updates alone need not open storage. Probe an existing namespace locally so
    /// migration completes during unlock, without creating a database or starting sync.
    pub fn install_workspace_at_rest_key(
        &self,
        workspace_id: &WorkspaceId,
        key: AtRestKey,
    ) -> PortResult<()> {
        self.at_rest_keys.install(&workspace_id.0, key);
        if self.has_namespace_loaded_or_on_disk(workspace_id)
            && let Err(error) = self.execute(ClientRequest::GetRemoteStatus {
                namespace: workspace_id.0.clone(),
                remote_id: None,
            })
        {
            self.forget_workspace_at_rest_key(workspace_id);
            return Err(error);
        }
        Ok(())
    }

    /// Discards the in-memory migration key on lock or removal.
    pub fn forget_workspace_at_rest_key(&self, workspace_id: &WorkspaceId) {
        self.at_rest_keys.forget(&workspace_id.0);
    }

    pub fn execute(&self, request: ClientRequest) -> PortResult<RpcResult> {
        self.engine.execute(request).map_err(|err| {
            let now_ms = self
                .clock
                .read()
                .as_ref()
                .map_or(0, |clock| clock.now_epoch_ms().as_u64());
            self.observe_repo_error(&err, now_ms);
            map_v2_err(err)
        })
    }

    pub(crate) fn observe_repo_error(&self, err: &RepoError, now_ms: u64) {
        if let RepoError::Storage(msg) = err
            && is_disk_full_storage_message(msg)
        {
            let mut guard = self.storage_write_failure.lock();
            match guard.as_mut() {
                Some(existing) => {
                    existing.last_seen_at_ms = now_ms;
                    existing.count = existing.count.saturating_add(1);
                }
                None => {
                    *guard = Some(lody_ports::StorageWriteFailureSnapshot {
                        first_seen_at_ms: now_ms,
                        last_seen_at_ms: now_ms,
                        count: 1,
                    });
                }
            }
        }
    }

    pub fn storage_write_failure(&self) -> Option<lody_ports::StorageWriteFailureSnapshot> {
        *self.storage_write_failure.lock()
    }

    /// Looks up a raw user turn or queued message entry by `(workspace_id, session_id, turn_id)`
    /// across Roost session history, Loro session history, and the session message queue.
    pub fn find_session_turn_provenance_entry(
        &self,
        workspace_id: &WorkspaceId,
        session_id: &str,
        turn_id: &str,
    ) -> PortResult<Option<Value>> {
        let matches_turn = |entry: &Value| -> bool {
            let role_ok = entry
                .get("role")
                .and_then(Value::as_str)
                .is_none_or(|role| role == "user");
            if !role_ok {
                return false;
            }
            [
                entry.get("id"),
                entry.get("turnId"),
                entry.get("userTurnId"),
                entry.get("messageId"),
            ]
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .any(|candidate| candidate == turn_id)
        };

        let _proj_guard = crate::session_loro::enter_projection_reason(
            "hub::find_session_turn_provenance_entry",
            "scan",
        );
        if let Ok(entries) =
            crate::session_loro::roost_read_raw_entries(self, workspace_id, session_id)
            && let Some(found) = entries.into_iter().find(matches_turn)
        {
            return Ok(Some(found));
        }
        if let Ok(Some(found)) = crate::session_loro::read_loro_session_history_entry(
            self,
            workspace_id,
            session_id,
            turn_id,
        ) && matches_turn(&found)
        {
            return Ok(Some(found));
        }
        if let Ok(Some(rows)) =
            crate::session_loro::read_session_doc_mq_rows(self, workspace_id, session_id)
            && let Some(found) = rows.into_iter().find(matches_turn)
        {
            return Ok(Some(found));
        }
        Ok(None)
    }

    pub fn encryption_policy(&self, workspace_id: &WorkspaceId) -> EncryptionPolicy {
        if self.workspace_e2ee.read().contains_key(workspace_id) {
            EncryptionPolicy::Encrypted
        } else {
            EncryptionPolicy::Plaintext
        }
    }

    pub fn workspace_security_mode(&self, workspace_id: &WorkspaceId) -> WorkspaceSecurityMode {
        if let Some(st) = self.workspace_e2ee.read().get(workspace_id) {
            return WorkspaceSecurityMode::Encrypted {
                genesis_hash: st.genesis_hash_hex.clone(),
            };
        }
        if !self.has_namespace_loaded_or_on_disk(workspace_id) {
            return WorkspaceSecurityMode::Plaintext;
        }
        if let Ok(Some(val)) = self.flock_get_optional(
            workspace_id,
            &RoomKey::meta(),
            &["workspace", "securityMode"],
        ) && let Ok(mode) = serde_json::from_value::<WorkspaceSecurityMode>(val)
        {
            return mode;
        }
        WorkspaceSecurityMode::Plaintext
    }

    pub fn configure_workspace_e2ee(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        signing_seed: [u8; 32],
        admitted_pubkeys: &[[u8; 32]],
    ) -> PortResult<[u8; 32]> {
        let was_configured = self.keyring.has_namespace(&workspace_id.0);
        let signing_pubkey = self
            .keyring
            .configure_namespace(&workspace_id.0, genesis, Some(signing_seed))
            .map_err(map_v2_err)?
            .ok_or_else(|| {
                PortError::new(PortErrorKind::Internal, "missing configured signer pubkey")
            })?;
        let mut admitted = BTreeSet::new();
        admitted.insert(signing_pubkey);
        self.keyring
            .admit_writer_pubkey(&workspace_id.0, signing_pubkey)
            .map_err(map_v2_err)?;
        for pk in admitted_pubkeys {
            self.keyring
                .admit_writer_pubkey(&workspace_id.0, *pk)
                .map_err(map_v2_err)?;
            admitted.insert(*pk);
        }
        let genesis_hash_hex = hex::encode(genesis);
        self.workspace_e2ee.write().insert(
            workspace_id.clone(),
            WorkspaceE2eeState {
                genesis,
                genesis_hash_hex: genesis_hash_hex.clone(),
                signing_pubkey,
                admitted_pubkeys: admitted,
            },
        );
        {
            let mut lifecycle_guard = self.workspace_e2ee_lifecycle.write();
            let entry = lifecycle_guard.entry(workspace_id.clone()).or_default();
            if !was_configured {
                *entry = WorkspaceE2eeLifecycleRecord::default();
            }
            entry.content_version = 0;
        }
        let mode = WorkspaceSecurityMode::Encrypted {
            genesis_hash: genesis_hash_hex,
        };
        let mode_val = serde_json::to_value(&mode)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        lody_telemetry::ResultObserveExt::log_warn_if_err(
            self.flock_put(
                workspace_id,
                &RoomKey::meta(),
                &["workspace", "securityMode"],
                &mode_val,
            ),
            "engine.persist_workspace_security_mode",
        );
        Ok(signing_pubkey)
    }

    pub fn install_epoch_keys(
        &self,
        workspace_id: &WorkspaceId,
        keys: &[EpochKeyMaterial],
    ) -> PortResult<()> {
        if !self.keyring.has_namespace(&workspace_id.0) {
            return Err(PortError::capability_unavailable(
                "e2eeWorkspaceNotConfigured",
            ));
        }
        let mut parsed = Vec::with_capacity(keys.len());
        for item in keys {
            let raw: [u8; 32] = item.key_bytes.as_slice().try_into().map_err(|_| {
                PortError::new(
                    PortErrorKind::InvalidInput,
                    format!("epoch {} key must be exactly 32 bytes", item.epoch),
                )
            })?;
            let epoch = u32::try_from(item.epoch).map_err(|_| {
                PortError::new(PortErrorKind::InvalidInput, "epoch exceeds u32 range")
            })?;
            parsed.push((epoch, raw));
        }
        for (epoch, raw) in parsed {
            self.keyring
                .install_epoch_key(&workspace_id.0, KeyEpoch(epoch), raw)
                .map_err(map_v2_err)?;
            self.workspace_e2ee_lifecycle
                .write()
                .entry(workspace_id.clone())
                .or_default()
                .installed_epochs
                .insert(epoch);
        }
        Ok(())
    }

    /// Activates or releases `receive_holds` on both the in-process protector and `RepoEngine`.
    ///
    /// Setting `held = true` enforces Red Line 3 by blocking inbound opens before halting engine
    /// pulls; releasing (`held = false`) clears the protector hold before waking live pulls.
    pub fn set_workspace_receive_hold(
        &self,
        workspace_id: &WorkspaceId,
        held: bool,
    ) -> PortResult<()> {
        if held {
            self.keyring.set_receiving_held(&workspace_id.0, true);
            drop(self.execute(ClientRequest::KeyringHoldReceiving {
                namespace: workspace_id.0.clone(),
                writer: None,
            })?);
        } else {
            self.keyring.set_receiving_held(&workspace_id.0, false);
            if let Err(err) = self.execute(ClientRequest::KeyringReleaseReceiving {
                namespace: workspace_id.0.clone(),
                writer: None,
            }) {
                self.keyring.set_receiving_held(&workspace_id.0, true);
                return Err(err);
            }
        }
        Ok(())
    }

    /// Controls active write epoch switching and `sealing_held` (Red Line 2 / 3).
    ///
    /// When `sealing_held == true`, outbound sealing is held immediately while inbound reads remain
    /// operational (unless `receiving_held` is also active).
    pub fn set_workspace_sealing_state(
        &self,
        workspace_id: &WorkspaceId,
        active_write_epoch: Option<u32>,
        sealing_held: bool,
    ) -> PortResult<()> {
        self.set_workspace_sealing_state_with_writer_holds(
            workspace_id,
            active_write_epoch,
            sealing_held,
            &BTreeSet::new(),
        )
    }

    pub(crate) fn set_workspace_sealing_state_with_writer_holds(
        &self,
        workspace_id: &WorkspaceId,
        active_write_epoch: Option<u32>,
        sealing_held: bool,
        held_writers: &BTreeSet<String>,
    ) -> PortResult<()> {
        if !self.keyring.has_namespace(&workspace_id.0) {
            if sealing_held
                && active_write_epoch.is_none()
                && self.workspace_e2ee.read().contains_key(workspace_id)
            {
                let mut guard = self.workspace_e2ee_lifecycle.write();
                let entry = guard.entry(workspace_id.clone()).or_default();
                entry.sealing_held = true;
                entry.active_write_epoch = None;
                return Ok(());
            }
            return Err(PortError::capability_unavailable(
                "e2eeWorkspaceNotConfigured",
            ));
        }

        let (named_writers, prev_write_epoch, highest_installed) = {
            let guard = self.workspace_e2ee_lifecycle.read();
            match guard.get(workspace_id) {
                Some(rec) => (
                    rec.named_writers.iter().cloned().collect::<Vec<_>>(),
                    rec.active_write_epoch,
                    rec.installed_epochs.last().copied(),
                ),
                None => (Vec::new(), None, None),
            }
        };

        if sealing_held {
            self.keyring
                .hold_sealing(&workspace_id.0, None)
                .map_err(map_v2_err)?;
            for writer in &named_writers {
                self.keyring
                    .hold_sealing(&workspace_id.0, Some(writer))
                    .map_err(map_v2_err)?;
            }
            if let Some(epoch) = active_write_epoch {
                self.keyring
                    .set_seal_epoch(&workspace_id.0, KeyEpoch(epoch))
                    .map_err(map_v2_err)?;
            }
        } else {
            if let Some(epoch) = active_write_epoch {
                self.keyring
                    .set_seal_epoch(&workspace_id.0, KeyEpoch(epoch))
                    .map_err(map_v2_err)?;
            } else if prev_write_epoch.is_some()
                && let Some(highest) = highest_installed
            {
                self.keyring
                    .set_seal_epoch(&workspace_id.0, KeyEpoch(highest))
                    .map_err(map_v2_err)?;
            }
            self.keyring
                .release_sealing(&workspace_id.0, None)
                .map_err(map_v2_err)?;
            for writer in &named_writers {
                if held_writers.contains(writer) {
                    self.keyring
                        .hold_sealing(&workspace_id.0, Some(writer))
                        .map_err(map_v2_err)?;
                } else {
                    self.keyring
                        .release_sealing(&workspace_id.0, Some(writer))
                        .map_err(map_v2_err)?;
                }
            }
        }

        let mut guard = self.workspace_e2ee_lifecycle.write();
        let entry = guard.entry(workspace_id.clone()).or_default();
        entry.sealing_held = sealing_held;
        entry.active_write_epoch = active_write_epoch;
        Ok(())
    }

    /// Synchronizes the admitted Ed25519 writer public key set, revoking removed writers.
    pub fn sync_workspace_admitted_writers(
        &self,
        workspace_id: &WorkspaceId,
        admitted_pubkeys: BTreeSet<[u8; 32]>,
    ) -> PortResult<()> {
        if !self.keyring.has_namespace(&workspace_id.0) {
            return Err(PortError::capability_unavailable(
                "e2eeWorkspaceNotConfigured",
            ));
        }
        let previous = self
            .workspace_e2ee
            .read()
            .get(workspace_id)
            .map(|st| st.admitted_pubkeys.clone())
            .unwrap_or_default();

        let mut newly_added = Vec::new();
        for pk in &admitted_pubkeys {
            if !previous.contains(pk) {
                if let Err(err) = self.keyring.admit_writer_pubkey(&workspace_id.0, *pk) {
                    for rollback_pk in newly_added {
                        self.keyring
                            .revoke_writer_pubkey(&workspace_id.0, &rollback_pk);
                    }
                    return Err(map_v2_err(err));
                }
                newly_added.push(*pk);
            } else {
                // Re-admit to ensure keyring state matches even if cleared externally.
                self.keyring
                    .admit_writer_pubkey(&workspace_id.0, *pk)
                    .map_err(map_v2_err)?;
            }
        }
        for old_pk in &previous {
            if !admitted_pubkeys.contains(old_pk) {
                self.keyring.revoke_writer_pubkey(&workspace_id.0, old_pk);
            }
        }
        if let Some(st) = self.workspace_e2ee.write().get_mut(workspace_id) {
            st.admitted_pubkeys = admitted_pubkeys;
        }
        Ok(())
    }

    /// Evicts in-memory namespace keys under an active `receive_holds` barrier (Red Line 3).
    ///
    /// Retains the workspace's encrypted mode pin (`workspace_e2ee`) so no plaintext downgrade can
    /// occur while keys are absent; keeps `receiving_held` active when `hold_receiving == true`.
    pub fn clear_workspace_keyring_under_hold(
        &self,
        workspace_id: &WorkspaceId,
        hold_receiving: bool,
    ) -> PortResult<()> {
        self.set_workspace_receive_hold(workspace_id, true)?;
        self.keyring.clear_namespace_keys(&workspace_id.0);
        if let Some(st) = self.workspace_e2ee.write().get_mut(workspace_id) {
            st.admitted_pubkeys.clear();
        }
        {
            let mut guard = self.workspace_e2ee_lifecycle.write();
            let entry = guard.entry(workspace_id.clone()).or_default();
            entry.installed_epochs.clear();
            entry.active_write_epoch = None;
            entry.sealing_held = true;
            entry.named_writers.clear();
            entry.admitted_device_count = 0;
        }
        if !hold_receiving {
            self.set_workspace_receive_hold(workspace_id, false)?;
        }
        Ok(())
    }

    /// Returns a read-only diagnostic snapshot of the workspace's E2EE keyring lifecycle state.
    pub fn workspace_e2ee_lifecycle_state(
        &self,
        workspace_id: &WorkspaceId,
    ) -> WorkspaceE2eeLifecycleState {
        let mode = self.workspace_security_mode(workspace_id);
        let e2ee = self.workspace_e2ee.read().get(workspace_id).cloned();
        let lifecycle = self
            .workspace_e2ee_lifecycle
            .read()
            .get(workspace_id)
            .cloned();
        let receiving_held = self.keyring.is_receiving_held(&workspace_id.0)
            || self.engine.keyring_is_receiving_held(&workspace_id.0);

        let mut installed_epochs = BTreeSet::new();
        let mut active_write_epoch = None;
        let mut sealing_held = false;
        let mut admitted_writer_count = e2ee.as_ref().map_or(0, |st| st.admitted_pubkeys.len());

        if let Some(record) = lifecycle {
            for ep in record.installed_epochs {
                if self.keyring.has_epoch_key(&workspace_id.0, KeyEpoch(ep)) {
                    installed_epochs.insert(ep);
                }
            }
            active_write_epoch = record
                .active_write_epoch
                .filter(|ep| installed_epochs.contains(ep));
            sealing_held = record.sealing_held;
            if record.content_version == 1 {
                admitted_writer_count = record.admitted_device_count;
            }
        }

        WorkspaceE2eeLifecycleState {
            mode,
            active_write_epoch,
            installed_epochs,
            sealing_held,
            receiving_held,
            admitted_writer_count,
        }
    }

    pub fn workspace_e2ee_state(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceE2eeState> {
        self.workspace_e2ee.read().get(workspace_id).cloned()
    }

    pub(crate) fn clear_workspace_keyring_memory(&self, workspace_id: &WorkspaceId) {
        if self.engine.keyring_is_receiving_held(&workspace_id.0) {
            self.keyring.clear_namespace_keys(&workspace_id.0);
        } else {
            self.keyring.clear_namespace(&workspace_id.0);
        }
        if let Some(st) = self.workspace_e2ee.write().get_mut(workspace_id) {
            st.admitted_pubkeys.clear();
        }
        let mut guard = self.workspace_e2ee_lifecycle.write();
        let entry = guard.entry(workspace_id.clone()).or_default();
        entry.installed_epochs.clear();
        entry.active_write_epoch = None;
        entry.sealing_held = true;
        entry.named_writers.clear();
        entry.admitted_device_count = 0;
    }

    pub(crate) fn record_declarative_keyring_v0(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        signing_pubkey: [u8; 32],
        admitted_pubkeys: BTreeSet<[u8; 32]>,
        named_writers: BTreeSet<String>,
        installed_epochs: BTreeSet<u32>,
    ) {
        let genesis_hash_hex = hex::encode(genesis);
        self.workspace_e2ee.write().insert(
            workspace_id.clone(),
            WorkspaceE2eeState {
                genesis,
                genesis_hash_hex,
                signing_pubkey,
                admitted_pubkeys,
            },
        );
        let mut guard = self.workspace_e2ee_lifecycle.write();
        let entry = guard.entry(workspace_id.clone()).or_default();
        entry.content_version = 0;
        entry.named_writers = named_writers;
        entry.installed_epochs = installed_epochs;
        entry.admitted_device_count = 0;
    }

    pub(crate) fn record_declarative_keyring_v1(
        &self,
        workspace_id: &WorkspaceId,
        genesis: [u8; 32],
        signing_pubkey: [u8; 32],
        admitted_device_count: usize,
        named_writers: BTreeSet<String>,
        installed_epochs: BTreeSet<u32>,
    ) {
        let genesis_hash_hex = hex::encode(genesis);
        self.workspace_e2ee.write().insert(
            workspace_id.clone(),
            WorkspaceE2eeState {
                genesis,
                genesis_hash_hex,
                signing_pubkey,
                admitted_pubkeys: BTreeSet::new(),
            },
        );
        let mut guard = self.workspace_e2ee_lifecycle.write();
        let entry = guard.entry(workspace_id.clone()).or_default();
        entry.content_version = 1;
        entry.named_writers = named_writers;
        entry.installed_epochs = installed_epochs;
        entry.admitted_device_count = admitted_device_count;
    }

    pub(crate) fn remove_remotes(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        let res = self.execute(ClientRequest::GetRemoteStatus {
            namespace: workspace_id.0.clone(),
            remote_id: None,
        })?;
        let RpcResult::RemoteStatusSnapshot { statuses } = res else {
            return Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for get_remote_status",
            ));
        };
        for status in statuses {
            drop(self.execute(ClientRequest::RemoveRemote {
                namespace: workspace_id.0.clone(),
                remote_id: status.remote_id,
            })?);
        }
        Ok(())
    }

    pub fn ensure_room(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        root_containers: BTreeMap<String, DocRootContainerKind>,
    ) -> PortResult<()> {
        let cache_key = (workspace_id.0.clone(), room.kind, room.id.clone());
        if self.created_rooms.read().contains(&cache_key) {
            return Ok(());
        }
        let encryption = self.encryption_policy(workspace_id);
        let res = self.engine.execute(ClientRequest::CreateRoom {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            encryption,
            root_containers,
            doc_schema: None,
        });
        match res {
            Ok(_) => {
                self.created_rooms.write().insert(cache_key);
                Ok(())
            }
            Err(RepoError::EncryptionPolicyMismatch(_)) => {
                self.created_rooms.write().insert(cache_key);
                Ok(())
            }
            Err(err) => Err(map_v2_err(err)),
        }
    }

    /// Only the verified personal unlock may retire the pre-pairing restore. The hub's
    /// directory lock and keyring operation lock cover this before the workspace opens.
    pub(crate) fn recover_pre_pairing_restore(&self, ws: &WorkspaceId) -> PortResult<()> {
        let Some(root) = self.data_dir() else {
            return Ok(());
        };
        if lody_ports::names_local_workspace(&ws.0)
            || !self.has_namespace_loaded_or_on_disk(ws)
            || self.engine.namespace_files_dir(&ws.0) != Some(root.join("namespaces"))
        {
            return Ok(());
        }

        let meta = RoomKey::meta();
        let doc = RoomKey::doc(format!("machine-{}", self.machine_id().0));
        let create = |room: &RoomKey| {
            self.engine.execute(ClientRequest::CreateRoom {
                namespace: ws.0.clone(),
                room: room.clone(),
                encryption: EncryptionPolicy::Encrypted,
                root_containers: BTreeMap::new(),
                doc_schema: None,
            })
        };
        let conflict = || {
            PortError::new(
                PortErrorKind::Forbidden,
                "cannot recover unverified plaintext workspace data",
            )
        };

        // A policy mismatch can also come from an existing remote. Leave any
        // configured namespace alone, even if its remote is paused.
        let RpcResult::RemoteStatusSnapshot { statuses } =
            self.execute(ClientRequest::GetRemoteStatus {
                namespace: ws.0.clone(),
                remote_id: None,
            })?
        else {
            return Err(conflict());
        };
        if !statuses.is_empty()
            || self
                .flock_get_optional(ws, &meta, &["e", &doc.id])?
                .is_none()
        {
            return Ok(());
        }
        match create(&meta) {
            Ok(_) => return Ok(()),
            Err(RepoError::EncryptionPolicyMismatch(_)) => {}
            Err(err) => return Err(map_v2_err(err)),
        }

        // restore_machine_document wrote exactly one register and created an
        // empty Loro document. Include tombstones and metadata in the check.
        let bytes = self.export_flock_bytes_or_empty(ws, &meta)?;
        let mut original =
            crate::workspace_bundle::open_flock_from_bytes(Some(&bytes), &self.machine_id().0)?;
        let rows = original
            .try_scan(Default::default())
            .map_err(|_| conflict())?;
        if !matches!(rows.as_slice(), [row] if row.key == [Value::from("e"), Value::from(doc.id.as_str())]
            && row.value == Some(Value::Bool(true)) && row.raw.m.is_none())
        {
            return Err(conflict());
        }

        let empty_doc = match create(&doc) {
            Ok(_) => false, // Already encrypted, or retry after retiring the empty document.
            Err(RepoError::EncryptionPolicyMismatch(_)) => {
                let RpcResult::RawBytes {
                    room_tx_id: TxId::ZERO,
                    ..
                } = self.execute(ClientRequest::LoroExportRaw {
                    namespace: ws.0.clone(),
                    room: doc.clone(),
                })?
                else {
                    return Err(conflict());
                };
                true
            }
            Err(err) => return Err(map_v2_err(err)),
        };

        // Retain the original Flock including clocks outside every synced namespace.
        // No plaintext state is imported. The empty doc goes first so Meta remains
        // the retry signal across interruption until both rooms are safe.
        let _permit = self.local_write_permit()?;
        archive_machine_restore(root, ws, &bytes).map_err(|error| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("cannot archive pre-pairing Meta: {error}"),
            )
        })?;
        if empty_doc {
            self.delete_room(ws, &doc)?;
            create(&doc).map_err(map_v2_err)?;
        }
        drop(self.execute(ClientRequest::DeleteRoom {
            namespace: ws.0.clone(),
            room: meta.clone(),
        })?);
        self.created_rooms
            .write()
            .remove(&(ws.0.clone(), meta.kind, meta.id.clone()));
        self.flock_sync_cache.forget_namespace(&ws.0);
        create(&meta).map_err(map_v2_err)?;
        Ok(())
    }

    pub fn delete_room(&self, workspace_id: &WorkspaceId, room: &RoomKey) -> PortResult<()> {
        if room.kind == RoomKind::Meta {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "refusing to delete Meta room",
            ));
        }
        drop(self.execute(ClientRequest::DeleteRoom {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
        })?);
        self.created_rooms
            .write()
            .remove(&(workspace_id.0.clone(), room.kind, room.id.clone()));
        Ok(())
    }

    pub fn flock_get_optional(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        key: &[&str],
    ) -> PortResult<Option<Value>> {
        match self.engine.execute(ClientRequest::FlockGet {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            key: flock_key(key),
        }) {
            Ok(RpcResult::FlockValue { found, value, .. }) => {
                if found {
                    Ok(Some(wire_to_value(&value)?))
                } else {
                    Ok(None)
                }
            }
            Ok(_) => Err(PortError::new(
                PortErrorKind::Internal,
                "unexpected rpc result for flock_get",
            )),
            Err(RepoError::RoomNotFound(_)) => Ok(None),
            Err(err) => Err(map_v2_err(err)),
        }
    }

    pub(crate) const FLOCK_PAGE_ATTEMPTS: usize = 16;
    const MAX_BOUNDED_PREFIX_PAGES: usize = 64;
    pub(crate) const DEFAULT_FLOCK_PAGE_BUDGET: FlockReadBudget = FlockReadBudget {
        max_rows: 1024,
        max_bytes: 512 * 1024,
    };

    /// Streams live Flock entries across `query` via bounded `FlockScanPage` calls, restarting
    /// cleanly on concurrent-write snapshot conflicts (`PreconditionFailed`) without falling back
    /// to an unbounded full-room `FlockScan`.
    pub(crate) fn flock_scan_range_raw_paged<S>(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        query: FlockScanQuery,
        state: &mut S,
        on_reset: impl FnMut(&mut S),
        on_entry: impl FnMut(&mut S, FlockStateEntry) -> PortResult<()>,
    ) -> PortResult<Option<TxId>> {
        self.flock_scan_range_raw_paged_with_budget(
            workspace_id,
            room,
            query,
            Self::DEFAULT_FLOCK_PAGE_BUDGET,
            Self::FLOCK_PAGE_ATTEMPTS,
            state,
            on_reset,
            on_entry,
            || {},
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn flock_scan_range_raw_paged_with_budget<S>(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        query: FlockScanQuery,
        budget: FlockReadBudget,
        max_conflict_retries: usize,
        state: &mut S,
        on_reset: impl FnMut(&mut S),
        on_entry: impl FnMut(&mut S, FlockStateEntry) -> PortResult<()>,
        after_page: impl FnMut(),
    ) -> PortResult<Option<TxId>> {
        self.flock_scan_range_raw_paged_limited(
            workspace_id,
            room,
            query,
            budget,
            max_conflict_retries,
            None,
            state,
            on_reset,
            on_entry,
            after_page,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn flock_scan_range_raw_paged_limited<S>(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        query: FlockScanQuery,
        budget: FlockReadBudget,
        max_conflict_retries: usize,
        max_pages: Option<usize>,
        state: &mut S,
        mut on_reset: impl FnMut(&mut S),
        mut on_entry: impl FnMut(&mut S, FlockStateEntry) -> PortResult<()>,
        mut after_page: impl FnMut(),
    ) -> PortResult<Option<TxId>> {
        if query.limit == Some(0) {
            return Ok(None);
        }
        for _attempt in 0..max_conflict_retries.max(1) {
            let mut cursor: Option<FlockPageCursor> = None;
            let mut pages_read = 0_usize;
            loop {
                match self.engine.execute(ClientRequest::FlockScanPage {
                    namespace: workspace_id.0.clone(),
                    room: room.clone(),
                    query: query.clone(),
                    budget: budget.clone(),
                    cursor: cursor.clone(),
                }) {
                    Ok(RpcResult::FlockPage {
                        room_tx_id, page, ..
                    }) => {
                        pages_read = pages_read.saturating_add(1);
                        for entry in page.entries {
                            if entry.deleted {
                                continue;
                            }
                            on_entry(state, entry)?;
                        }
                        if page.eof || page.cursor.is_none() {
                            return Ok(Some(room_tx_id));
                        }
                        if max_pages.is_some_and(|limit| pages_read >= limit) {
                            on_reset(state);
                            return Err(PortError::new(
                                PortErrorKind::Unavailable,
                                "flock scan exceeded bounded page budget",
                            ));
                        }
                        after_page();
                        cursor = page.cursor;
                    }
                    Ok(_) => {
                        return Err(PortError::new(
                            PortErrorKind::Internal,
                            "unexpected rpc result for flock_scan_page",
                        ));
                    }
                    Err(RepoError::RoomNotFound(_)) => return Ok(None),
                    Err(RepoError::PreconditionFailed { .. }) => {
                        on_reset(state);
                        std::thread::yield_now();
                        break;
                    }
                    Err(err) => return Err(map_v2_err(err)),
                }
            }
        }
        on_reset(state);
        Err(PortError::new(
            PortErrorKind::Unavailable,
            "flock scan exceeded bounded page retry budget under concurrent writes",
        ))
    }

    pub(crate) fn flock_scan_prefix_raw_paged<S>(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        prefix: &[&str],
        state: &mut S,
        on_reset: impl FnMut(&mut S),
        on_entry: impl FnMut(&mut S, FlockStateEntry) -> PortResult<()>,
    ) -> PortResult<Option<TxId>> {
        self.flock_scan_range_raw_paged(
            workspace_id,
            room,
            FlockScanQuery {
                prefix: Some(flock_key(prefix)),
                start: None,
                end: None,
                limit: None,
            },
            state,
            on_reset,
            on_entry,
        )
    }

    pub fn flock_scan_prefix(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        prefix: &[&str],
    ) -> PortResult<Vec<(Vec<String>, Value)>> {
        let mut out = Vec::new();
        let _scan_tx = self.flock_scan_prefix_raw_paged(
            workspace_id,
            room,
            prefix,
            &mut out,
            |rows| rows.clear(),
            |rows, entry| {
                rows.push((flock_key_strings(&entry.key), wire_to_value(&entry.value)?));
                Ok(())
            },
        )?;
        Ok(out)
    }

    /// Streams live Flock entries under `prefix` using bounded `FlockScanPage` calls
    /// and rejects with `PortErrorKind::Unavailable` as soon as the live row count
    /// exceeds `max_rows`, exact serialized JSON bytes exceed `max_bytes`, or total
    /// scanned pages (including tombstones) exceed `MAX_BOUNDED_PREFIX_PAGES`.
    pub fn flock_scan_prefix_bounded(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        prefix: &[&str],
        max_rows: usize,
        max_bytes: usize,
    ) -> PortResult<Vec<(Vec<String>, Value)>> {
        if max_rows == 0 || max_bytes == 0 {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "flock prefix scan budget exhausted",
            ));
        }
        let budget = FlockReadBudget {
            max_rows: max_rows
                .saturating_add(1)
                .min(Self::DEFAULT_FLOCK_PAGE_BUDGET.max_rows),
            max_bytes: max_bytes.min(Self::DEFAULT_FLOCK_PAGE_BUDGET.max_bytes),
        };
        let mut state = (Vec::new(), 0_usize);
        let _scan_tx = self.flock_scan_range_raw_paged_limited(
            workspace_id,
            room,
            FlockScanQuery {
                prefix: Some(flock_key(prefix)),
                start: None,
                end: None,
                limit: None,
            },
            budget,
            Self::FLOCK_PAGE_ATTEMPTS,
            Some(Self::MAX_BOUNDED_PREFIX_PAGES),
            &mut state,
            |(rows, used_bytes)| {
                rows.clear();
                *used_bytes = 0;
            },
            |(rows, used_bytes), entry| {
                if rows.len() >= max_rows {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "flock prefix scan exceeded row budget",
                    ));
                }
                let key = flock_key_strings(&entry.key);
                let value = wire_to_value(&entry.value)?;
                *used_bytes = json_serialized_bytes_bounded(*used_bytes, max_bytes, &key, &value)?;
                rows.push((key, value));
                Ok(())
            },
            || {},
        )?;
        Ok(state.0)
    }

    pub(crate) fn now_epoch_ms(&self) -> u64 {
        self.clock
            .read()
            .as_ref()
            .map_or(0, |c| c.now_epoch_ms().as_u64())
    }

    pub(crate) fn flock_apply_ops(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        ops: Vec<FlockOp>,
    ) -> PortResult<()> {
        if ops.is_empty() {
            return Ok(());
        }
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        drop(self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            ops,
            precondition: None,
            writer: None,
        })?);
        Ok(())
    }

    pub fn flock_put(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        key: &[&str],
        value: &Value,
    ) -> PortResult<()> {
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        let wire = value_to_wire(value)?;
        drop(self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            ops: vec![FlockOp::Put {
                key: flock_key(key),
                value: wire,
            }],
            precondition: None,
            writer: None,
        })?);
        Ok(())
    }

    pub fn flock_delete(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        key: &[&str],
    ) -> PortResult<()> {
        self.ensure_room(workspace_id, room, BTreeMap::new())?;
        drop(self.execute(ClientRequest::FlockBatch {
            namespace: workspace_id.0.clone(),
            room: room.clone(),
            ops: vec![FlockOp::Delete {
                key: flock_key(key),
            }],
            precondition: None,
            writer: None,
        })?);
        Ok(())
    }

    pub(crate) fn mark_remote_room_sync_pending(&self, workspace_id: &WorkspaceId, room: &RoomKey) {
        let key = (workspace_id.0.clone(), room.kind, room.id.clone());
        if self.remote_bootstrapped_rooms.read().contains(&key) {
            return;
        }
        self.remote_sync_pending_rooms.write().insert(key);
    }

    pub(crate) fn mark_remote_room_bootstrapped(&self, workspace_id: &WorkspaceId, room: &RoomKey) {
        let key = (workspace_id.0.clone(), room.kind, room.id.clone());
        self.remote_sync_pending_rooms.write().remove(&key);
        self.remote_bootstrapped_rooms.write().insert(key);
    }

    pub(crate) fn is_remote_room_bootstrapped(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> bool {
        let key = (workspace_id.0.clone(), room.kind, room.id.clone());
        self.remote_bootstrapped_rooms.read().contains(&key)
    }

    pub(crate) fn clear_remote_workspace_bootstrap(&self, workspace_id: &WorkspaceId) {
        self.remote_sync_pending_rooms
            .write()
            .retain(|(ns, _, _)| ns != &workspace_id.0);
        self.remote_bootstrapped_rooms
            .write()
            .retain(|(ns, _, _)| ns != &workspace_id.0);
        self.remote_room_generations
            .write()
            .retain(|(ns, _, _), _| ns != &workspace_id.0);
    }

    pub(crate) fn begin_remote_room_sync_generation(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> u64 {
        let generation = self.next_sync_generation.fetch_add(1, Ordering::SeqCst);
        let key = (workspace_id.0.clone(), room.kind, room.id.clone());
        self.remote_room_generations
            .write()
            .insert(key, (generation, false));
        generation
    }

    pub(crate) fn mark_remote_room_connection_synced(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
        generation: u64,
    ) -> bool {
        if generation == 0 {
            return false;
        }
        let key = (workspace_id.0.clone(), room.kind, room.id.clone());
        let mut guard = self.remote_room_generations.write();
        if let Some(entry) = guard.get_mut(&key)
            && entry.0 == generation
        {
            entry.1 = true;
            return true;
        }
        false
    }

    pub(crate) fn remote_room_connection_sync_status(
        &self,
        workspace_id: &WorkspaceId,
        room: &RoomKey,
    ) -> RemoteRoomConnectionSyncStatus {
        let key = (workspace_id.0.clone(), room.kind, room.id.clone());
        match self.remote_room_generations.read().get(&key).copied() {
            None => RemoteRoomConnectionSyncStatus::Unmanaged,
            Some((generation, false)) => RemoteRoomConnectionSyncStatus::Syncing { generation },
            Some((generation, true)) => RemoteRoomConnectionSyncStatus::Synced { generation },
        }
    }

    pub(crate) fn inspect_workspace_catalog_baseline(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceCatalogBaselineStatus> {
        let wf_key = RoomKey::flock(format!("{}:wf:workspace", workspace_id.0));
        let room_entry = (workspace_id.0.clone(), wf_key.kind, wf_key.id.clone());
        let scan_res = self.engine.execute(ClientRequest::FlockScan {
            namespace: workspace_id.0.clone(),
            room: wf_key,
            query: FlockScanQuery {
                prefix: None,
                start: None,
                end: None,
                limit: Some(1),
            },
        });
        let room_exists = match scan_res {
            Ok(_) => true,
            Err(RepoError::RoomNotFound(_)) => false,
            Err(err) => return Err(map_v2_err(err)),
        };

        if self.remote_bootstrapped_rooms.read().contains(&room_entry) {
            return Ok(WorkspaceCatalogBaselineStatus::RemoteBootstrapped);
        }
        if self.remote_sync_pending_rooms.read().contains(&room_entry) {
            return Ok(WorkspaceCatalogBaselineStatus::RemoteSyncPending);
        }
        Ok(if room_exists {
            WorkspaceCatalogBaselineStatus::LocalRoomPresent
        } else {
            WorkspaceCatalogBaselineStatus::Missing
        })
    }

    pub(crate) fn clear_workspace_memory_for_drop(&self, workspace_id: &WorkspaceId) {
        self.created_rooms
            .write()
            .retain(|(ns, _, _)| ns != &workspace_id.0);
        self.clear_remote_workspace_bootstrap(workspace_id);
        self.session_doc_locks
            .lock()
            .retain(|(ns, _), _| ns != &workspace_id.0);
        self.agents.lock().remove(workspace_id);
        self.workspace_e2ee.write().remove(workspace_id);
        self.workspace_e2ee_lifecycle.write().remove(workspace_id);
        self.keyring_owners.lock().remove(workspace_id);
        self.keyring.clear_namespace(&workspace_id.0);
    }

    fn block_on_engine_async(&self, request: ClientRequest) -> PortResult<RpcResult> {
        let engine = Arc::clone(&self.engine);
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => match handle.runtime_flavor() {
                tokio::runtime::RuntimeFlavor::MultiThread => {
                    tokio::task::block_in_place(|| handle.block_on(engine.execute_async(request)))
                        .map_err(map_v2_err)
                }
                _ => std::thread::scope(|scope| {
                    scope
                        .spawn(move || {
                            let rt = tokio::runtime::Builder::new_current_thread()
                                .enable_all()
                                .build()
                                .map_err(|e| {
                                    PortError::new(
                                        PortErrorKind::Internal,
                                        format!("failed to build current-thread runtime: {e}"),
                                    )
                                })?;
                            rt.block_on(engine.execute_async(request))
                                .map_err(map_v2_err)
                        })
                        .join()
                        .map_err(|_| {
                            PortError::new(
                                PortErrorKind::Internal,
                                "engine async worker thread panicked",
                            )
                        })?
                }),
            },
            Err(_) => {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|e| {
                        PortError::new(
                            PortErrorKind::Internal,
                            format!("failed to build current-thread runtime: {e}"),
                        )
                    })?;
                rt.block_on(engine.execute_async(request))
                    .map_err(map_v2_err)
            }
        }
    }

    /// Fail-closed namespace wipe (Red Line 5): immediately scrubs in-memory E2EE state and
    /// keyring secrets, then awaits `DropNamespace` and propagates any durable removal error.
    pub async fn drop_workspace_fail_closed_async(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<()> {
        self.clear_workspace_memory_for_drop(workspace_id);
        drop(
            self.engine
                .execute_async(ClientRequest::DropNamespace {
                    namespace: workspace_id.0.clone(),
                })
                .await
                .map_err(map_v2_err)?,
        );
        Ok(())
    }

    /// Synchronous wrapper around [`Self::drop_workspace_fail_closed_async`], propagating all
    /// `DropNamespace` errors instead of swallowing them.
    pub fn drop_workspace_fail_closed(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.clear_workspace_memory_for_drop(workspace_id);
        drop(self.block_on_engine_async(ClientRequest::DropNamespace {
            namespace: workspace_id.0.clone(),
        })?);
        Ok(())
    }

    pub fn drop_workspace(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
        self.drop_workspace_fail_closed(workspace_id)
    }
}

#[cfg(test)]
mod managed_daemon_updates_tests {
    use super::*;
    use lody_ports::DataPlaneSyncPort;

    #[test]
    fn managed_daemon_updates_capability_requires_opt_in_and_no_encrypted_workspace() {
        let hub = LoroEngineHub::in_memory(MachineId("m-upd".to_string()));
        let ws_plain = WorkspaceId("ws-plain".to_string());
        let ws_enc = WorkspaceId("ws-enc".to_string());
        let reg = lody_ports::LocalMachineRegistration {
            machine_id: "m-upd".to_string(),
            owner_user_id: "u-owner".to_string(),
            host_type: lody_ports::MachineHostType::User,
            cli_version: "0.125.0-nightly.1".to_string(),
            os: "linux".to_string(),
            machine_name: "Test".to_string(),
        };

        // Default (desktop / unsupervised) omits managedDaemonUpdates.
        hub.register_local_machine(&ws_plain, &reg)
            .expect("reg default");
        let caps_default = hub
            .flock_get_optional(
                &ws_plain,
                &RoomKey::meta(),
                &["m", "machine-m-upd", "protocolCapabilities"],
            )
            .expect("read caps")
            .expect("caps exist");
        assert!(caps_default.get("managedDaemonUpdates").is_none());

        // Opted-in standalone supervised daemon with only plaintext workspaces advertises it.
        hub.set_managed_daemon_updates(true);
        hub.register_local_machine(&ws_plain, &reg)
            .expect("reg opted in");
        let caps_on = hub
            .flock_get_optional(
                &ws_plain,
                &RoomKey::meta(),
                &["m", "machine-m-upd", "protocolCapabilities"],
            )
            .expect("read caps")
            .expect("caps exist");
        assert_eq!(caps_on["managedDaemonUpdates"], 1);

        // Once any encrypted workspace is mounted on the hub, managedDaemonUpdates is withdrawn.
        hub.configure_workspace_e2ee(&ws_enc, [7u8; 32], [9u8; 32], &[])
            .expect("configure e2ee");
        hub.register_local_machine(&ws_plain, &reg)
            .expect("reg with encrypted workspace");
        let caps_enc = hub
            .flock_get_optional(
                &ws_plain,
                &RoomKey::meta(),
                &["m", "machine-m-upd", "protocolCapabilities"],
            )
            .expect("read caps")
            .expect("caps exist");
        assert!(caps_enc.get("managedDaemonUpdates").is_none());
    }

    #[test]
    fn preview_control_capabilities_advertised_for_local_and_encrypted_when_enabled() {
        let hub = LoroEngineHub::in_memory(MachineId("m-prev".to_string()));
        let ws_local = WorkspaceId("local".to_string());
        let ws_enc = WorkspaceId("ws-enc".to_string());
        let reg = lody_ports::LocalMachineRegistration {
            machine_id: "m-prev".to_string(),
            owner_user_id: "u-owner".to_string(),
            host_type: lody_ports::MachineHostType::User,
            cli_version: "0.125.0-nightly.1".to_string(),
            os: "darwin".to_string(),
            machine_name: "Test".to_string(),
        };

        // Default (preview disabled) omits previewControl and previewStopProcess.
        hub.register_local_machine(&ws_local, &reg).expect("reg");
        let caps_off = hub
            .flock_get_optional(
                &ws_local,
                &RoomKey::meta(),
                &["m", "machine-m-prev", "protocolCapabilities"],
            )
            .expect("read")
            .expect("caps");
        assert!(caps_off.get("previewControl").is_none());
        assert!(caps_off.get("previewStopProcess").is_none());

        // When enabled, both local and encrypted workspaces advertise previewControl: 2 and previewStopProcess: 1.
        hub.set_preview_control_enabled(true);
        hub.register_local_machine(&ws_local, &reg)
            .expect("reg local");
        let caps_local = hub
            .flock_get_optional(
                &ws_local,
                &RoomKey::meta(),
                &["m", "machine-m-prev", "protocolCapabilities"],
            )
            .expect("read")
            .expect("caps");
        assert_eq!(caps_local["previewControl"], 2);
        assert_eq!(caps_local["previewStopProcess"], 1);

        hub.configure_workspace_e2ee(&ws_enc, [7u8; 32], [9u8; 32], &[])
            .expect("configure e2ee");
        hub.register_local_machine(&ws_enc, &reg).expect("reg enc");
        let caps_enc = hub
            .flock_get_optional(
                &ws_enc,
                &RoomKey::meta(),
                &["m", "machine-m-prev", "protocolCapabilities"],
            )
            .expect("read")
            .expect("caps");
        assert_eq!(caps_enc["previewControl"], 2);
        assert_eq!(caps_enc["previewStopProcess"], 1);
    }

    #[test]
    fn storage_write_failure_records_only_disk_full_errors_and_increments_count() {
        let hub = LoroEngineHub::in_memory(MachineId("m-disk".to_string()));
        assert_eq!(hub.storage_write_failure(), None);

        // Non-disk-full storage errors must NOT emit storage_write_failed.
        hub.observe_repo_error(
            &RepoError::Storage("SQLITE_BUSY: database is locked".to_string()),
            1_000,
        );
        hub.observe_repo_error(&RepoError::Storage("permission denied".to_string()), 1_500);
        assert_eq!(hub.storage_write_failure(), None);

        // SQLITE_FULL triggers storage_write_failed.
        hub.observe_repo_error(
            &RepoError::Storage("database or disk is full (SQLITE_FULL)".to_string()),
            2_000,
        );
        let first = hub.storage_write_failure().expect("recorded");
        assert_eq!(first.first_seen_at_ms, 2_000);
        assert_eq!(first.last_seen_at_ms, 2_000);
        assert_eq!(first.count, 1);

        // ENOSPC increments count and updates last_seen_at_ms while keeping first_seen_at_ms.
        hub.observe_repo_error(
            &RepoError::Storage("No space left on device (os error 28)".to_string()),
            3_500,
        );
        let second = hub.storage_write_failure().expect("updated");
        assert_eq!(second.first_seen_at_ms, 2_000);
        assert_eq!(second.last_seen_at_ms, 3_500);
        assert_eq!(second.count, 2);
    }

    #[test]
    fn host_node_version_update_republishes_builtin_pi_and_pi_extensions() {
        let hub = LoroEngineHub::in_memory(MachineId("m-node".to_string()));
        let ws = WorkspaceId("local".to_string());
        let reg = lody_ports::LocalMachineRegistration {
            machine_id: "m-node".to_string(),
            owner_user_id: "u-owner".to_string(),
            host_type: lody_ports::MachineHostType::User,
            cli_version: "0.125.0-nightly.1".to_string(),
            os: "darwin".to_string(),
            machine_name: "Test".to_string(),
        };

        // Registered before login-shell Node is known: omits builtinPi and piExtensions.
        hub.register_local_machine(&ws, &reg).expect("reg");
        let caps_before = hub
            .flock_get_optional(
                &ws,
                &RoomKey::meta(),
                &["m", "machine-m-node", "protocolCapabilities"],
            )
            .expect("read")
            .expect("caps");
        assert!(caps_before.get("builtinPi").is_none());
        assert!(caps_before.get("piExtensions").is_none());

        // Later, login-shell probe resolves Node 22.19.0 -> republishes both capabilities.
        hub.set_host_node_version(Some("22.19.0".to_string()));
        let caps_after = hub
            .flock_get_optional(
                &ws,
                &RoomKey::meta(),
                &["m", "machine-m-node", "protocolCapabilities"],
            )
            .expect("read")
            .expect("caps");
        assert_eq!(caps_after["builtinPi"], 1);
        assert_eq!(caps_after["piExtensions"], 1);
    }

    #[test]
    fn flock_scan_prefix_bounded_rejects_over_row_and_byte_budgets() {
        let hub = LoroEngineHub::in_memory(MachineId("m-bound".to_string()));
        let ws = WorkspaceId("lw_bound".to_string());
        let room = RoomKey::flock("lw_bound:wf:workspace".to_string());

        for idx in 0..3 {
            hub.flock_put(
                &ws,
                &room,
                &["bot", &format!("b-{idx}")],
                &serde_json::json!({ "id": format!("b-{idx}"), "name": "ok" }),
            )
            .expect("seed");
        }
        let exact = hub
            .flock_scan_prefix_bounded(&ws, &room, &["bot"], 3, 1024)
            .expect("exact row limit succeeds");
        assert_eq!(exact.len(), 3);

        let over_rows = hub
            .flock_scan_prefix_bounded(&ws, &room, &["bot"], 2, 1024)
            .expect_err("over row budget must reject");
        assert_eq!(over_rows.kind, PortErrorKind::Unavailable);

        let over_bytes = hub
            .flock_scan_prefix_bounded(&ws, &room, &["bot"], 10, 64)
            .expect_err("over byte budget must reject");
        assert_eq!(over_bytes.kind, PortErrorKind::Unavailable);

        // Escaped control chars expand during JSON serialization and must trip byte budget.
        let escaped = serde_json::json!("\n\n\n\n\n\n\n\n\n\n");
        let raw_len = 10 + 10; // key + unescaped string chars
        assert!(json_serialized_bytes_bounded(0, raw_len, &["k".to_string()], &escaped).is_err());

        // Tombstone-only pages exceeding max_pages must reject instead of spinning.
        for idx in 0..20 {
            let id = format!("t-{idx:02}");
            hub.flock_put(&ws, &room, &["dead", &id], &serde_json::json!(true))
                .expect("seed tombstone");
            hub.flock_delete(&ws, &room, &["dead", &id])
                .expect("delete tombstone");
        }
        let mut live = Vec::new();
        let page_err = hub
            .flock_scan_range_raw_paged_limited(
                &ws,
                &room,
                FlockScanQuery {
                    prefix: Some(flock_key(&["dead"])),
                    start: None,
                    end: None,
                    limit: None,
                },
                FlockReadBudget {
                    max_rows: 2,
                    max_bytes: 1024,
                },
                2,
                Some(2),
                &mut live,
                Vec::clear,
                |rows, entry| {
                    rows.push(entry);
                    Ok(())
                },
                || {},
            )
            .expect_err("excessive tombstone pages must reject");
        assert_eq!(page_err.kind, PortErrorKind::Unavailable);
        assert!(live.is_empty());
    }
}
