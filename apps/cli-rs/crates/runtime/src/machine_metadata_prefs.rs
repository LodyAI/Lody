use crate::DaemonRuntime;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind, PortResult,
    RemoteRoomConnectionSyncStatus, WorkspaceId, WorkspaceSecurityMode,
};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::Path;

const DEVICE_NOTE_MARKER_FILE: &str = "device-note";
const DEVICE_LABEL_MAX_CHARS: usize = 128;

fn write_private_file(path: &Path, content: &[u8]) -> PortResult<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("create dir {}: {err}", parent.display()),
            )
        })?;
    }
    let tmp = path.with_extension(format!("tmp.{}", std::process::id()));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(content)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _rm = fs::remove_file(&tmp);
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("write {}: {err}", path.display()),
        ));
    }
    fs::rename(&tmp, path).map_err(|err| {
        let _rm = fs::remove_file(&tmp);
        PortError::new(
            PortErrorKind::Unavailable,
            format!("rename {}: {err}", path.display()),
        )
    })
}

fn clean_device_label(raw: &str) -> Option<String> {
    let mut cleaned = String::new();
    let mut last_was_space = true;
    for ch in raw.chars() {
        if ch.is_control() || ch == '\u{2028}' || ch == '\u{2029}' {
            if !last_was_space {
                cleaned.push(' ');
                last_was_space = true;
            }
            continue;
        }
        if ch.is_whitespace() {
            if !last_was_space {
                cleaned.push(' ');
                last_was_space = true;
            }
        } else {
            cleaned.push(ch);
            last_was_space = false;
        }
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bounded: String = trimmed.chars().take(DEVICE_LABEL_MAX_CHARS).collect();
    let final_str = bounded.trim();
    (!final_str.is_empty()).then(|| final_str.to_string())
}

/// Formats a concise human-readable device label (`"MacBook-Pro · macOS 15.4"`,
/// `"build-01 · Ubuntu 24.04.1 LTS"`), matching `formatE2eeDeviceLabel` in TS.
pub fn format_e2ee_device_label(
    name: Option<&str>,
    os: Option<&str>,
    os_version: Option<&str>,
) -> Option<String> {
    let host = name.and_then(clean_device_label);
    let os_part = match (
        os.and_then(clean_device_label),
        os_version.and_then(clean_device_label),
    ) {
        (Some(o), Some(v)) => Some(format!("{o} {v}")),
        (Some(o), None) => Some(o),
        _ => None,
    };
    let combined = match (host, os_part) {
        (Some(h), Some(o)) => format!("{h} · {o}"),
        (Some(h), None) => h,
        (None, Some(o)) => o,
        (None, None) => return None,
    };
    clean_device_label(&combined)
}

pub(crate) fn parse_macos_product_version(plist: &str) -> Option<String> {
    let key_idx = plist.find("<key>ProductVersion</key>")?;
    let after_key = &plist[key_idx + "<key>ProductVersion</key>".len()..];
    let start = after_key.find("<string>")? + "<string>".len();
    let rest = &after_key[start..];
    let end = rest.find("</string>")?;
    clean_device_label(&rest[..end])
}

pub(crate) fn parse_linux_os_release_pretty_name(os_release: &str) -> Option<String> {
    for line in os_release.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("PRETTY_NAME=") {
            let unquoted = rest.trim().trim_matches('"').trim_matches('\'');
            return clean_device_label(unquoted);
        }
    }
    None
}

/// Computes this machine's own human-readable device label for encrypted workspaces,
/// matching TS `machineDeviceLabel()` in `apps/cli/src/lib/e2ee/machine-device-note.ts`.
pub fn machine_device_label() -> Option<String> {
    let name = sysinfo::System::host_name();
    if cfg!(target_os = "macos") {
        let plist = fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist")
            .unwrap_or_default();
        let ver = parse_macos_product_version(&plist);
        format_e2ee_device_label(name.as_deref(), Some("macOS"), ver.as_deref())
    } else if cfg!(target_os = "linux") {
        let os_rel = fs::read_to_string("/etc/os-release").unwrap_or_default();
        let distro =
            parse_linux_os_release_pretty_name(&os_rel).unwrap_or_else(|| "Linux".to_string());
        format_e2ee_device_label(name.as_deref(), Some(&distro), None)
    } else if cfg!(target_os = "windows") {
        let ver = sysinfo::System::os_version();
        format_e2ee_device_label(name.as_deref(), Some("Windows"), ver.as_deref())
    } else {
        format_e2ee_device_label(name.as_deref(), Some(std::env::consts::OS), None)
    }
}

fn has_non_empty_device_label(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    room: &DataPlaneRoom,
    device_id: &str,
) -> PortResult<bool> {
    for family in ["approved", "self"] {
        let key = [family, device_id];
        let found = dp
            .flock_scan_prefix(workspace_id, room, &key)?
            .into_iter()
            .any(|(k, val)| {
                k.len() == 2
                    && k[0] == family
                    && k[1] == device_id
                    && val
                        .get("label")
                        .and_then(Value::as_str)
                        .and_then(clean_device_label)
                        .is_some()
            });
        if found {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Publishes this machine's own device note into `{workspace_id}:dn` once after the
/// workspace's Meta room has synced:
/// - Skips without writing the marker if remote Meta is not yet synced (retries on reconnect).
/// - Checks both `["approved", device_id]` and `["self", device_id]` and skips the write if
///   a non-empty label already exists under either key.
/// - Invokes `on_delivered` before recording the local `device-note` marker so the marker is
///   only persisted after delivery is queued.
pub fn publish_machine_device_note_once(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    marker_dir: &Path,
    device_id: &str,
    label_override: Option<&str>,
    on_delivered: impl FnOnce(&DataPlaneRoom),
) -> PortResult<bool> {
    let marker = marker_dir.join(DEVICE_NOTE_MARKER_FILE);
    if fs::read_to_string(&marker).ok().as_deref() == Some(device_id) {
        return Ok(false);
    }
    if !matches!(
        dp.remote_room_connection_sync_status(workspace_id, &DataPlaneRoom::Meta)?,
        RemoteRoomConnectionSyncStatus::Synced { .. }
    ) {
        return Ok(false);
    }
    let Some(label) = label_override
        .and_then(clean_device_label)
        .or_else(machine_device_label)
    else {
        return Ok(false);
    };
    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:dn", workspace_id.0),
    };
    let already_present = has_non_empty_device_label(dp, workspace_id, &room, device_id)?;
    if !already_present {
        let key = ["self", device_id];
        let payload = json!({ "v": 1, "label": label });
        dp.flock_put_batch(workspace_id, &room, &[(&key, &payload)])?;
        on_delivered(&room);
    }
    fs::create_dir_all(marker_dir).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!(
                "create device-note marker dir {}: {err}",
                marker_dir.display()
            ),
        )
    })?;
    write_private_file(&marker, device_id.as_bytes())?;
    Ok(!already_present)
}

/// Publishes `["dotlodyPath"]` into `{workspace_id}:mf:{machine_id}` when missing or
/// changed, matching TS `publishMachineDotlodyPath` in `message-handler.ts`.
pub fn publish_machine_dotlody_path(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
    data_dir: &Path,
) -> PortResult<bool> {
    let path_str = data_dir.to_string_lossy().to_string();
    if path_str.trim().is_empty() {
        return Ok(false);
    }
    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:mf:{machine_id}", workspace_id.0),
    };
    let key = ["dotlodyPath"];
    let existing = dp
        .flock_scan_prefix(workspace_id, &room, &key)?
        .into_iter()
        .find_map(|(k, v)| (k.len() == 1 && k[0] == "dotlodyPath").then_some(v));
    if existing.as_ref().and_then(Value::as_str) == Some(path_str.as_str()) {
        return Ok(false);
    }
    let val = Value::String(path_str);
    dp.flock_put_batch(workspace_id, &room, &[(&key, &val)])?;
    Ok(true)
}

impl DaemonRuntime {
    /// Best-effort publishes `dotlodyPath` into this machine's Flock doc for `workspace_id`.
    pub(crate) fn maybe_publish_machine_dotlody_path(&self, workspace_id: &WorkspaceId) {
        let Some(data_dir) = self.project_catalog_data_dir.as_deref() else {
            return;
        };
        let Some(dp) = self.data_plane_slot.read().clone() else {
            return;
        };
        match publish_machine_dotlody_path(
            dp.as_ref(),
            workspace_id,
            &self.deps.machine_id.0,
            data_dir,
        ) {
            Ok(true) => {
                if let Some(sink) = self.push_sink_slot.read().clone() {
                    sink.notify_room_updated(
                        &workspace_id.0,
                        DataPlaneRoom::FlockDoc {
                            flock_doc_id: format!(
                                "{}:mf:{}",
                                workspace_id.0, self.deps.machine_id.0
                            ),
                        },
                    );
                }
            }
            Ok(false) => {}
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    error = %err,
                    "failed to publish machine dotlodyPath"
                );
            }
        }
    }

    /// Best-effort publishes this machine's own device note into `{workspace_id}:dn` once
    /// after the encrypted workspace's Meta room has synced. Retries on the next Meta sync
    /// if offline or if the local E2EE device identity is not ready yet.
    pub(crate) fn maybe_publish_machine_device_note(&self, workspace_id: &WorkspaceId) {
        if !matches!(
            self.e2ee_gateway.workspace_security_mode(workspace_id),
            Ok(WorkspaceSecurityMode::Encrypted { .. })
        ) {
            return;
        }
        let Some(data_dir) = self.project_catalog_data_dir.as_deref() else {
            return;
        };
        let Some(dp) = self.data_plane_slot.read().clone() else {
            return;
        };
        let Some(sink) = self.push_sink_slot.read().clone() else {
            return;
        };
        let Ok(Some(device_id_bytes)) = self
            .e2ee_gateway
            .trust_port()
            .local_machine_device_id(workspace_id)
        else {
            return;
        };
        let device_id_hex: String = device_id_bytes.iter().map(|b| format!("{b:02x}")).collect();
        let marker_dir = data_dir.join("e2ee").join(&workspace_id.0);
        match publish_machine_device_note_once(
            dp.as_ref(),
            workspace_id,
            &marker_dir,
            &device_id_hex,
            None,
            |room| sink.notify_room_updated(&workspace_id.0, room.clone()),
        ) {
            Ok(_) => {}
            Err(err) => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %workspace_id.0,
                    error = %err,
                    "failed to publish machine device note"
                );
            }
        }
    }
}
