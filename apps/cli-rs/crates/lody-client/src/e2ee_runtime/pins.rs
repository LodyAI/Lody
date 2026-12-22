//! Durable anti-downgrade workspace mode pinning (`workspace_mode_pins.json`).
//!
//! Hard Invariant (`R46`): any whole-file corruption, schema/server mismatch, or
//! per-entry corruption in `workspace_mode_pins.json` must fail closed and
//! remain isolated; valid persisted pins must never be silently erased and an
//! unresolved workspace must never fall back to `Plaintext`.
//!
//! Compile-time Pin Proof (`R33`): [`WorkspaceModePins::commit_verified_pin`]
//! accepts only a sealed [`VerifiedPinProof`] constructed after ledger
//! verification, `e2eeWorkspaces:describe` validation, or verified creation/join.

use lody_core::GenesisHash;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use parking_lot::RwLock;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) const WORKSPACE_MODE_PINS_FILE: &str = "workspace_mode_pins.json";
const PINS_SCHEMA_VERSION: u32 = 1;
static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Sealed token proving a workspace's security mode was verified before persisting (`R33`).
///
/// The private `_sealed` field prevents arbitrary external construction; callers
/// must obtain a proof through a verified ledger, `e2eeWorkspaces:describe`,
/// workspace-creation, or explicit host-pin path.
#[derive(Debug, Clone)]
pub struct VerifiedPinProof {
    workspace_id: WorkspaceId,
    mode: WorkspaceSecurityMode,
    _sealed: (),
}

impl VerifiedPinProof {
    /// Constructs a proof after local/remote ledger verification established `genesis`.
    pub fn from_verified_ledger(workspace_id: WorkspaceId, genesis: GenesisHash) -> Self {
        Self {
            workspace_id,
            mode: WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis.to_hex(),
            },
            _sealed: (),
        }
    }

    /// Constructs a proof after `e2eeWorkspaces:create` + KEK rewrap succeeded for `genesis`.
    pub fn from_verified_workspace_create(workspace_id: WorkspaceId, genesis: GenesisHash) -> Self {
        Self::from_verified_ledger(workspace_id, genesis)
    }

    /// Constructs a proof after `e2eeMembers:submit` + genesis verification succeeded.
    pub fn from_verified_invite_submit(workspace_id: WorkspaceId, genesis: GenesisHash) -> Self {
        Self::from_verified_ledger(workspace_id, genesis)
    }

    /// Constructs a proof only after validating an `e2eeWorkspaces:describe` backend reply
    /// against `expected_mode` (`R33`).
    pub fn from_backend_workspace_describe(
        workspace_id: WorkspaceId,
        expected_mode: &WorkspaceSecurityMode,
        describe_reply: &Value,
    ) -> PortResult<Self> {
        if let Some(reply_ws) = describe_reply.get("workspaceId").and_then(Value::as_str)
            && reply_ws != workspace_id.0
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2eeWorkspaces:describe workspaceId mismatch",
            ));
        }
        let content_mode = describe_reply
            .get("contentMode")
            .and_then(Value::as_str)
            .map(str::trim);
        let reply_genesis = describe_reply
            .get("genesisHash")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        match expected_mode {
            WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                let parsed = GenesisHash::parse_lowercase_hex(genesis_hash)?;
                if content_mode != Some("e2ee") {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2eeWorkspaces:describe contentMode is not e2ee",
                    ));
                }
                let Some(server_genesis) = reply_genesis else {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2eeWorkspaces:describe missing genesisHash",
                    ));
                };
                if server_genesis != parsed.to_hex() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2eeWorkspaces:describe genesisHash mismatch",
                    ));
                }
                Ok(Self::from_verified_ledger(workspace_id, parsed))
            }
            WorkspaceSecurityMode::Plaintext => {
                if content_mode == Some("e2ee") || reply_genesis.is_some() {
                    return Err(PortError::new(
                        PortErrorKind::Forbidden,
                        "e2eeWorkspaces:describe indicates encrypted workspace; plaintext pin rejected",
                    ));
                }
                Ok(Self {
                    workspace_id,
                    mode: WorkspaceSecurityMode::Plaintext,
                    _sealed: (),
                })
            }
            WorkspaceSecurityMode::Unknown => Err(PortError::new(
                PortErrorKind::Forbidden,
                "cannot commit Unknown workspace security mode pin",
            )),
        }
    }

    pub(crate) fn from_host_pin_assertion(
        workspace_id: WorkspaceId,
        mode: WorkspaceSecurityMode,
    ) -> PortResult<Self> {
        validate_security_mode(&mode)?;
        Ok(Self {
            workspace_id,
            mode,
            _sealed: (),
        })
    }

    /// Returns the verified workspace identifier.
    pub fn workspace_id(&self) -> &WorkspaceId {
        &self.workspace_id
    }

    /// Returns the verified [`WorkspaceSecurityMode`].
    pub fn mode(&self) -> &WorkspaceSecurityMode {
        &self.mode
    }
}

/// Durable anti-downgrade workspace pin store guarded by [`VerifiedPinProof`] (`R33` / `R46`).
#[derive(Debug, Default)]
pub struct WorkspaceModePins {
    pin_store_path: RwLock<Option<PathBuf>>,
    pins: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    isolation: RwLock<PinIsolationState>,
}

impl WorkspaceModePins {
    /// Creates an unbound in-memory [`WorkspaceModePins`] instance.
    pub fn new() -> Self {
        Self::default()
    }

    /// Loads and binds `workspace_mode_pins.json` under `scoped_data_dir`, isolating
    /// any corrupt file or corrupt per-workspace entries fail-closed (`R46`).
    pub fn load_and_bind(
        &self,
        scoped_data_dir: &Path,
        expected_server_id: &str,
    ) -> PortResult<()> {
        load_and_bind_pins(
            scoped_data_dir,
            expected_server_id,
            &self.pin_store_path,
            &self.pins,
            &self.isolation,
        )
    }

    /// Atomically persists a verified mode transition after checking isolation and
    /// anti-downgrade rules (`R33`).
    pub fn commit_verified_pin(
        &self,
        expected_server_id: &str,
        proof: VerifiedPinProof,
    ) -> PortResult<()> {
        verify_and_pin_mode_persisted(
            &self.pin_store_path,
            expected_server_id,
            &self.pins,
            &self.isolation,
            &proof.workspace_id,
            &proof.mode,
        )
    }

    /// Returns a cloned snapshot of all currently bound workspace pins.
    pub fn snapshot(&self) -> BTreeMap<WorkspaceId, WorkspaceSecurityMode> {
        self.pins.read().clone()
    }

    /// Returns the currently pinned [`WorkspaceSecurityMode`] for `workspace_id`, if any.
    pub fn get(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.pins.read().get(workspace_id).cloned()
    }

    /// Checks whether `workspace_id` or the whole pin store is currently isolated due to corruption.
    pub fn check_isolation(
        &self,
        workspace_id: &WorkspaceId,
        require_encrypted_store: bool,
    ) -> PortResult<()> {
        check_pin_isolation_for_workspace(&self.isolation, workspace_id, require_encrypted_store)
    }

    /// Returns the bound `scoped_data_dir` containing `workspace_mode_pins.json`.
    pub fn scoped_dir(&self) -> Option<PathBuf> {
        self.pin_store_path
            .read()
            .as_ref()
            .and_then(|p| p.parent().map(Path::to_path_buf))
    }

    /// Returns the number of valid pinned workspaces loaded in memory.
    pub fn len(&self) -> usize {
        self.pins.read().len()
    }

    /// Returns `true` when no valid workspace pins are loaded.
    pub fn is_empty(&self) -> bool {
        self.pins.read().is_empty()
    }

    /// Strict read of all persisted pins distinguishing confirmed absence (`NotFound`)
    /// from any I/O, parse, or per-workspace isolation error.
    pub(super) fn read_all_pins_strict(
        &self,
        expected_server_id: &str,
        workspace_id: &WorkspaceId,
    ) -> Result<BTreeMap<WorkspaceId, WorkspaceSecurityMode>, String> {
        {
            let iso = self.isolation.read();
            if iso.whole_file_error.is_some() {
                return Err("pin_store_corrupt".to_string());
            }
            if iso.corrupt_entries.contains_key(workspace_id) {
                return Err("pin_entry_corrupt".to_string());
            }
        }
        let path_opt = self.pin_store_path.read().clone();
        if let Some(path) = path_opt {
            match fs::read(&path) {
                Ok(raw) => {
                    let (disk_pins, disk_iso) = parse_disk_pins(&raw, &path, expected_server_id);
                    if disk_iso.whole_file_error.is_some() {
                        return Err("pin_store_corrupt".to_string());
                    }
                    if disk_iso.corrupt_entries.contains_key(workspace_id) {
                        return Err("pin_entry_corrupt".to_string());
                    }
                    return Ok(disk_pins);
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(BTreeMap::new());
                }
                Err(err) => {
                    return Err(format!("pin_read_error: {err}"));
                }
            }
        }
        Ok(self.pins.read().clone())
    }

    /// Strict read of a single workspace's pin distinguishing confirmed absence (`NotFound`)
    /// from any I/O, parse, or isolation error.
    pub(super) fn read_pin_strict(
        &self,
        expected_server_id: &str,
        workspace_id: &WorkspaceId,
    ) -> Result<Option<WorkspaceSecurityMode>, String> {
        self.read_all_pins_strict(expected_server_id, workspace_id)
            .map(|pins| pins.get(workspace_id).cloned())
    }

    /// Atomically removes a single workspace's pin under the pin write lock ONLY if both the
    /// in-memory pin and the persisted pin on disk (when bound) still match `expected_genesis`.
    /// Never removes a pin that has been replaced by a newer genesis.
    pub(super) fn remove_pin_if_matches_for_explicit_reset(
        &self,
        expected_server_id: &str,
        workspace_id: &WorkspaceId,
        expected_genesis: Option<&str>,
    ) -> PortResult<bool> {
        let mut guard = self.pins.write();
        let iso = self.isolation.read();
        if iso.whole_file_error.is_some() || iso.corrupt_entries.contains_key(workspace_id) {
            return Ok(false);
        }
        let path_opt = self.pin_store_path.read().clone();
        let mut next_map = if let Some(ref path) = path_opt {
            match fs::read(path) {
                Ok(raw) => {
                    let (disk_pins, disk_iso) = parse_disk_pins(&raw, path, expected_server_id);
                    if disk_iso.whole_file_error.is_some()
                        || disk_iso.corrupt_entries.contains_key(workspace_id)
                    {
                        return Ok(false);
                    }
                    disk_pins
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => guard.clone(),
                Err(err) => {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        format!("read pins before reset remove failed: {err}"),
                    ));
                }
            }
        } else {
            guard.clone()
        };
        let matches = match (next_map.get(workspace_id), expected_genesis) {
            (Some(WorkspaceSecurityMode::Encrypted { genesis_hash }), Some(exp)) => {
                genesis_hash == exp
            }
            (Some(WorkspaceSecurityMode::Encrypted { .. }), None) => true,
            _ => false,
        };
        if !matches {
            return Ok(false);
        }
        next_map.remove(workspace_id);
        if let Some(ref path) = path_opt {
            persist_pins_atomically(path, expected_server_id, &next_map, &iso.corrupt_entries)?;
        }
        *guard = next_map;
        Ok(true)
    }
}

#[derive(Debug, Clone, Default)]
pub(super) struct PinIsolationState {
    pub(super) whole_file_error: Option<String>,
    pub(super) corrupt_entries: BTreeMap<WorkspaceId, (Value, String)>,
}

#[derive(Debug, Clone, Serialize)]
struct PersistedWorkspaceModePinsRaw {
    v: u32,
    server_id: String,
    pins: BTreeMap<String, Value>,
}

pub(super) fn validate_security_mode(mode: &WorkspaceSecurityMode) -> PortResult<()> {
    if let WorkspaceSecurityMode::Encrypted { genesis_hash } = mode
        && GenesisHash::parse_lowercase_hex(genesis_hash).is_err()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_genesis_hash: genesis_hash must be 64 lowercase hex characters",
        ));
    }
    Ok(())
}

pub(super) fn check_pin_isolation_for_workspace(
    isolation: &RwLock<PinIsolationState>,
    workspace_id: &WorkspaceId,
    _require_encrypted_store: bool,
) -> PortResult<()> {
    let iso = isolation.read();
    if let Some((_, reason)) = iso.corrupt_entries.get(workspace_id) {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!(
                "pin_entry_isolated: persisted mode pin for workspace '{}' is corrupt: {reason}",
                workspace_id.0
            ),
        ));
    }
    // Whole-file corruption makes it impossible to distinguish encrypted vs plaintext pins,
    // so never silently fail open to Plaintext.
    if let Some(ref reason) = iso.whole_file_error {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            format!("pin_store_isolated: {reason}"),
        ));
    }
    Ok(())
}

fn parse_disk_pins(
    bytes: &[u8],
    target: &Path,
    expected_server_id: &str,
) -> (
    BTreeMap<WorkspaceId, WorkspaceSecurityMode>,
    PinIsolationState,
) {
    let mut disk_pins = BTreeMap::new();
    let mut isolation = PinIsolationState::default();

    let raw_doc: Value = match serde_json::from_slice(bytes) {
        Ok(v) => v,
        Err(e) => {
            isolation.whole_file_error = Some(format!(
                "corrupt persisted workspace mode pins {}: {e}",
                target.display()
            ));
            return (disk_pins, isolation);
        }
    };
    let Some(obj) = raw_doc.as_object() else {
        isolation.whole_file_error = Some(format!(
            "corrupt persisted workspace mode pins {}: top-level JSON must be an object",
            target.display()
        ));
        return (disk_pins, isolation);
    };
    let version = obj.get("v").and_then(Value::as_u64);
    if version != Some(u64::from(PINS_SCHEMA_VERSION)) {
        isolation.whole_file_error = Some(format!(
            "unsupported persisted workspace mode pins version {:?}",
            obj.get("v")
        ));
        return (disk_pins, isolation);
    }
    let Some(server_id) = obj.get("server_id").and_then(Value::as_str) else {
        isolation.whole_file_error = Some(format!(
            "corrupt persisted workspace mode pins {}: missing string server_id",
            target.display()
        ));
        return (disk_pins, isolation);
    };
    if server_id != expected_server_id {
        isolation.whole_file_error = Some(format!(
            "persisted workspace mode pins server_id mismatch: expected {expected_server_id}, found {server_id}"
        ));
        return (disk_pins, isolation);
    }
    let Some(entries) = obj.get("pins").and_then(Value::as_object) else {
        isolation.whole_file_error = Some(format!(
            "corrupt persisted workspace mode pins {}: missing object pins",
            target.display()
        ));
        return (disk_pins, isolation);
    };

    for (ws, raw_val) in entries {
        let ws_id = WorkspaceId(ws.clone());
        match serde_json::from_value::<WorkspaceSecurityMode>(raw_val.clone()) {
            Ok(mode) => {
                if let Err(err) = validate_security_mode(&mode) {
                    isolation
                        .corrupt_entries
                        .insert(ws_id, (raw_val.clone(), err.message));
                } else {
                    disk_pins.insert(ws_id, mode);
                }
            }
            Err(err) => {
                isolation
                    .corrupt_entries
                    .insert(ws_id, (raw_val.clone(), err.to_string()));
            }
        }
    }

    (disk_pins, isolation)
}

pub(super) fn load_and_bind_pins(
    scoped_data_dir: &Path,
    expected_server_id: &str,
    pin_store_path: &RwLock<Option<PathBuf>>,
    pins: &RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    pin_isolation: &RwLock<PinIsolationState>,
) -> PortResult<()> {
    let target = scoped_data_dir.join(WORKSPACE_MODE_PINS_FILE);
    let (disk_pins, isolation) = match fs::read(&target) {
        Ok(bytes) => parse_disk_pins(&bytes, &target, expected_server_id),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            (BTreeMap::new(), PinIsolationState::default())
        }
        Err(err) => (
            BTreeMap::new(),
            PinIsolationState {
                whole_file_error: Some(format!(
                    "read workspace mode pins {}: {err}",
                    target.display()
                )),
                corrupt_entries: BTreeMap::new(),
            },
        ),
    };

    let mut pins_guard = pins.write();
    let mut merged = disk_pins;
    let mut changed_vs_disk = false;
    for (ws, mem_mode) in pins_guard.iter() {
        validate_security_mode(mem_mode)?;
        if let Some((_, reason)) = isolation.corrupt_entries.get(ws) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                format!(
                    "pin_entry_isolated: persisted mode pin for workspace '{}' is corrupt: {reason}",
                    ws.0
                ),
            ));
        }
        match merged.get(ws) {
            Some(disk_mode) => {
                disk_mode
                    .validate_transition(mem_mode)
                    .map_err(|reason| PortError::new(PortErrorKind::Forbidden, reason))?;
                if should_replace_pin(disk_mode, mem_mode) {
                    merged.insert(ws.clone(), mem_mode.clone());
                    changed_vs_disk = true;
                }
            }
            None => {
                merged.insert(ws.clone(), mem_mode.clone());
                changed_vs_disk = true;
            }
        }
    }
    if changed_vs_disk && isolation.whole_file_error.is_none() {
        persist_pins_atomically(
            &target,
            expected_server_id,
            &merged,
            &isolation.corrupt_entries,
        )?;
    }
    *pins_guard = merged;
    *pin_isolation.write() = isolation;
    *pin_store_path.write() = Some(target);
    Ok(())
}

pub(super) fn verify_and_pin_mode_persisted(
    pin_store_path: &RwLock<Option<PathBuf>>,
    expected_server_id: &str,
    pins: &RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    pin_isolation: &RwLock<PinIsolationState>,
    workspace_id: &WorkspaceId,
    next_mode: &WorkspaceSecurityMode,
) -> PortResult<()> {
    validate_security_mode(next_mode)?;
    check_pin_isolation_for_workspace(pin_isolation, workspace_id, true)?;

    let mut guard = pins.write();
    let mut changed = false;
    if let Some(current) = guard.get(workspace_id) {
        current
            .validate_transition(next_mode)
            .map_err(|reason| PortError::new(PortErrorKind::Forbidden, reason))?;
        if should_replace_pin(current, next_mode) {
            changed = true;
        }
    } else {
        changed = true;
    }

    if !changed {
        return Ok(());
    }

    let mut next_map = guard.clone();
    next_map.insert(workspace_id.clone(), next_mode.clone());
    let iso = pin_isolation.read();
    if iso.whole_file_error.is_none()
        && let Some(path) = pin_store_path.read().as_ref()
    {
        persist_pins_atomically(path, expected_server_id, &next_map, &iso.corrupt_entries)?;
    }
    *guard = next_map;
    Ok(())
}

fn should_replace_pin(current: &WorkspaceSecurityMode, next: &WorkspaceSecurityMode) -> bool {
    match (current, next) {
        (WorkspaceSecurityMode::Unknown, _) => !matches!(next, WorkspaceSecurityMode::Unknown),
        (WorkspaceSecurityMode::Plaintext, WorkspaceSecurityMode::Encrypted { .. }) => true,
        _ => false,
    }
}

fn persist_pins_atomically(
    target: &Path,
    server_id: &str,
    pins: &BTreeMap<WorkspaceId, WorkspaceSecurityMode>,
    preserved_corrupt_entries: &BTreeMap<WorkspaceId, (Value, String)>,
) -> PortResult<()> {
    let parent = target.parent().ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid workspace pin store path: {}", target.display()),
        )
    })?;
    fs::create_dir_all(parent).map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("create pin store dir {}: {e}", parent.display()),
        )
    })?;

    let mut serialized_pins: BTreeMap<String, Value> = BTreeMap::new();
    for (ws, (raw_val, _)) in preserved_corrupt_entries {
        serialized_pins.insert(ws.0.clone(), raw_val.clone());
    }
    for (ws, mode) in pins {
        let encoded_mode = serde_json::to_value(mode).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("serialize workspace mode pin {}: {e}", ws.0),
            )
        })?;
        serialized_pins.insert(ws.0.clone(), encoded_mode);
    }
    let payload = PersistedWorkspaceModePinsRaw {
        v: PINS_SCHEMA_VERSION,
        server_id: server_id.to_string(),
        pins: serialized_pins,
    };
    let encoded = serde_json::to_vec_pretty(&payload).map_err(|e| {
        PortError::new(
            PortErrorKind::Internal,
            format!("serialize workspace mode pins: {e}"),
        )
    })?;

    let nonce = TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!(
        "{WORKSPACE_MODE_PINS_FILE}.tmp-{}-{nonce}",
        std::process::id()
    );
    let tmp_path = parent.join(tmp_name);

    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }

    let write_res: std::io::Result<()> = (|| {
        let mut file = options.open(&tmp_path)?;
        file.write_all(&encoded)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        drop(fs::remove_file(&tmp_path));
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("write temp pin file {}: {err}", tmp_path.display()),
        ));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
            drop(fs::remove_file(&tmp_path));
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("chmod temp pin file {}: {err}", tmp_path.display()),
            ));
        }
    }

    fs::rename(&tmp_path, target).map_err(|err| {
        drop(fs::remove_file(&tmp_path));
        PortError::new(
            PortErrorKind::Unavailable,
            format!(
                "rename pin file {} -> {}: {err}",
                tmp_path.display(),
                target.display()
            ),
        )
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn verified_pin_proof_validates_describe_and_commits_atomically() {
        let ws = WorkspaceId("ws-pin-proof".to_string());
        let genesis = "ab".repeat(32);

        let mismatch = VerifiedPinProof::from_backend_workspace_describe(
            ws.clone(),
            &WorkspaceSecurityMode::Plaintext,
            &json!({
                "workspaceId": ws.0,
                "contentMode": "e2ee",
                "genesisHash": genesis,
            }),
        )
        .expect_err("e2ee describe must reject plaintext pin proof");
        assert_eq!(mismatch.kind, PortErrorKind::Forbidden);

        let proof = VerifiedPinProof::from_backend_workspace_describe(
            ws.clone(),
            &WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis.clone(),
            },
            &json!({
                "workspaceId": ws.0,
                "contentMode": "e2ee",
                "genesisHash": genesis,
            }),
        )
        .expect("matching describe produces proof");

        let pins = WorkspaceModePins::new();
        pins.commit_verified_pin("lody-cloud", proof)
            .expect("commit verified pin");
        assert_eq!(
            pins.get(&ws),
            Some(WorkspaceSecurityMode::Encrypted {
                genesis_hash: genesis
            })
        );
    }

    fn encrypted(genesis_hash: String) -> WorkspaceSecurityMode {
        WorkspaceSecurityMode::Encrypted { genesis_hash }
    }

    fn pins_doc(server_id: &str, pins: Value) -> Vec<u8> {
        serde_json::to_vec(
            &json!({ "v": PINS_SCHEMA_VERSION, "server_id": server_id, "pins": pins }),
        )
        .expect("encode pins doc")
    }

    #[test]
    fn r46_corrupt_entry_is_isolated_without_erasing_valid_pins_or_blocking_plaintext() {
        let enc = encrypted("ab".repeat(32));
        let bytes = pins_doc(
            "srv",
            json!({
                "ws-enc": serde_json::to_value(&enc).expect("encode mode"),
                "ws-plain": serde_json::to_value(WorkspaceSecurityMode::Plaintext).expect("encode"),
                "ws-corrupt": { "corrupt": true },
                // R47: a non-canonical genesis hash is isolated, never trusted.
                "ws-upper": serde_json::to_value(encrypted("AB".repeat(32))).expect("encode"),
            }),
        );
        let (pins, isolation) = parse_disk_pins(&bytes, Path::new("pins.json"), "srv");
        assert_eq!(pins.get(&WorkspaceId("ws-enc".into())), Some(&enc));
        assert_eq!(pins.len(), 2);
        assert!(isolation.whole_file_error.is_none());
        let isolation = RwLock::new(isolation);
        for ws in ["ws-enc", "ws-plain", "ws-new"] {
            check_pin_isolation_for_workspace(&isolation, &WorkspaceId(ws.into()), false)
                .expect("valid and unknown workspaces stay usable");
        }
        for ws in ["ws-corrupt", "ws-upper"] {
            let err = check_pin_isolation_for_workspace(&isolation, &WorkspaceId(ws.into()), false)
                .expect_err("corrupt entry fails closed");
            assert_eq!(err.kind, PortErrorKind::Forbidden);
            assert!(err.message.starts_with("pin_entry_isolated"));
        }
    }

    #[test]
    fn r46_whole_file_corruption_or_foreign_server_never_fails_open_to_plaintext() {
        for bytes in [
            b"{not valid json!!!".to_vec(),
            b"[]".to_vec(),
            pins_doc("other-server", json!({})),
            serde_json::to_vec(&json!({ "v": 99, "server_id": "srv", "pins": {} }))
                .expect("encode"),
        ] {
            let (pins, isolation) = parse_disk_pins(&bytes, Path::new("pins.json"), "srv");
            assert!(pins.is_empty());
            let isolation = RwLock::new(isolation);
            let err =
                check_pin_isolation_for_workspace(&isolation, &WorkspaceId("ws-any".into()), false)
                    .expect_err("whole-file corruption isolates every workspace");
            assert!(err.message.starts_with("pin_store_isolated"));
        }
    }

    #[test]
    fn r46_load_and_bind_never_rewrites_a_corrupt_pin_file() {
        let dir = std::env::temp_dir().join(format!(
            "lody-pins-r46-{}-{}",
            std::process::id(),
            TEMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("create pins dir");
        let target = dir.join(WORKSPACE_MODE_PINS_FILE);
        let corrupt = b"{not valid json!!!";
        fs::write(&target, corrupt).expect("write corrupt pins");

        let pins = WorkspaceModePins::new();
        pins.load_and_bind(&dir, "srv")
            .expect("bind isolates instead of failing");
        let proof = VerifiedPinProof::from_verified_workspace_create(
            WorkspaceId("ws-new".into()),
            GenesisHash::parse_lowercase_hex(&"cd".repeat(32)).expect("genesis"),
        );
        let err = pins
            .commit_verified_pin("srv", proof)
            .expect_err("isolated store rejects writes");
        assert!(err.message.contains("pin_store_isolated"));
        assert_eq!(fs::read(&target).expect("read pins"), corrupt);
        fs::remove_dir_all(&dir).expect("cleanup pins dir");
    }
}
