use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId, WorkspaceSecurityMode};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) const WORKSPACE_MODE_PINS_FILE: &str = "workspace_mode_pins.json";
const PINS_SCHEMA_VERSION: u32 = 1;
static TEMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedWorkspaceModePins {
    v: u32,
    server_id: String,
    pins: BTreeMap<String, WorkspaceSecurityMode>,
}

pub(super) fn load_and_bind_pins(
    scoped_data_dir: &Path,
    expected_server_id: &str,
    pin_store_path: &RwLock<Option<PathBuf>>,
    pins: &RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
) -> PortResult<()> {
    let target = scoped_data_dir.join(WORKSPACE_MODE_PINS_FILE);
    let mut disk_pins: BTreeMap<WorkspaceId, WorkspaceSecurityMode> = BTreeMap::new();
    match fs::read(&target) {
        Ok(bytes) => {
            let parsed: PersistedWorkspaceModePins =
                serde_json::from_slice(&bytes).map_err(|e| {
                    PortError::new(
                        PortErrorKind::Forbidden,
                        format!(
                            "corrupt persisted workspace mode pins {}: {e}",
                            target.display()
                        ),
                    )
                })?;
            if parsed.v != PINS_SCHEMA_VERSION {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "unsupported persisted workspace mode pins version {}",
                        parsed.v
                    ),
                ));
            }
            if parsed.server_id != expected_server_id {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!(
                        "persisted workspace mode pins server_id mismatch: expected {expected_server_id}, found {}",
                        parsed.server_id
                    ),
                ));
            }
            for (ws, mode) in parsed.pins {
                disk_pins.insert(WorkspaceId(ws), mode);
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("read workspace mode pins {}: {err}", target.display()),
            ));
        }
    }

    let mut pins_guard = pins.write();
    let mut merged = disk_pins;
    let mut changed_vs_disk = false;
    for (ws, mem_mode) in pins_guard.iter() {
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
    if changed_vs_disk {
        persist_pins_atomically(&target, expected_server_id, &merged)?;
    }
    *pins_guard = merged;
    *pin_store_path.write() = Some(target);
    Ok(())
}

pub(super) fn verify_and_pin_mode_persisted(
    pin_store_path: &RwLock<Option<PathBuf>>,
    expected_server_id: &str,
    pins: &RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    workspace_id: &WorkspaceId,
    next_mode: &WorkspaceSecurityMode,
) -> PortResult<()> {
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
    if let Some(path) = pin_store_path.read().as_ref() {
        persist_pins_atomically(path, expected_server_id, &next_map)?;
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

    let payload = PersistedWorkspaceModePins {
        v: PINS_SCHEMA_VERSION,
        server_id: server_id.to_string(),
        pins: pins.iter().map(|(k, v)| (k.0.clone(), v.clone())).collect(),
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
