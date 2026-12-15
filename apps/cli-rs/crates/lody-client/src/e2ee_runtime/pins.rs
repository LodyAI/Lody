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

/// Returns `true` iff `genesis_hash` is strictly 64 lowercase hexadecimal characters.
pub(super) fn is_valid_genesis_hash(genesis_hash: &str) -> bool {
    genesis_hash.len() == 64
        && genesis_hash
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn validate_security_mode(mode: &WorkspaceSecurityMode) -> PortResult<()> {
    if let WorkspaceSecurityMode::Encrypted { genesis_hash } = mode
        && !is_valid_genesis_hash(genesis_hash)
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
