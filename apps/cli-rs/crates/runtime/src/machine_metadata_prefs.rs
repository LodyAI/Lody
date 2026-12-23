use crate::DaemonRuntime;
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, PortError, PortErrorKind, PortResult, WorkspaceId,
};
use serde_json::{Value, json};
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use uuid::Uuid;

const USAGE_SHARING_FILE: &str = "usage-sharing";
const DEVICE_NOTE_MARKER_FILE: &str = "device-note";

pub fn usage_sharing_path(data_dir: &Path) -> PathBuf {
    data_dir.join(USAGE_SHARING_FILE)
}

fn is_valid_on_revision(raw: &str) -> bool {
    let Some(id) = raw.strip_prefix("on:") else {
        return false;
    };
    id.len() == 36
        && id
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
        && Uuid::parse_str(id).is_ok()
}

fn stored_usage_sharing_revision(data_dir: &Path, env_disabled: bool) -> Option<String> {
    if env_disabled {
        return None;
    }
    match fs::read_to_string(usage_sharing_path(data_dir)) {
        Ok(choice) => is_valid_on_revision(&choice).then_some(choice),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Some("default".to_string()),
        Err(_) => None,
    }
}

/// Reads the shared `usage-sharing` preference revision, matching
/// `packages/shared/src/node/usage-sharing.ts`.
pub fn usage_sharing_revision(data_dir: &Path, require_choice: bool) -> Option<String> {
    usage_sharing_revision_with_env(
        data_dir,
        require_choice,
        lody_env::is_env_usage_sharing_disabled(),
    )
}

pub(crate) fn usage_sharing_revision_with_env(
    data_dir: &Path,
    require_choice: bool,
    env_disabled: bool,
) -> Option<String> {
    let rev = stored_usage_sharing_revision(data_dir, env_disabled)?;
    if require_choice && rev == "default" {
        None
    } else {
        Some(rev)
    }
}

/// Returns `None` when the user has not made an explicit choice yet, `Some(true)` when
/// enabled (`on:<uuid>`), or `Some(false)` when disabled (`off` or env-disabled).
pub fn desktop_usage_choice(data_dir: &Path) -> Option<bool> {
    desktop_usage_choice_with_env(data_dir, lody_env::is_env_usage_sharing_disabled())
}

pub(crate) fn desktop_usage_choice_with_env(data_dir: &Path, env_disabled: bool) -> Option<bool> {
    match stored_usage_sharing_revision(data_dir, env_disabled) {
        Some(rev) if rev == "default" => None,
        Some(_) => Some(true),
        None => Some(false),
    }
}

/// Atomically writes the `usage-sharing` preference file (`on:<uuid>` or `off`) with
/// `0o600` permissions so TS and Rust engines share the exact same preference file.
pub fn write_usage_sharing(data_dir: &Path, enabled: bool) -> PortResult<()> {
    if enabled && desktop_usage_choice_with_env(data_dir, false) == Some(true) {
        return Ok(());
    }
    fs::create_dir_all(data_dir).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("create usage-sharing dir {}: {err}", data_dir.display()),
        )
    })?;
    let path = usage_sharing_path(data_dir);
    let rev = Uuid::new_v4().hyphenated().to_string();
    let tmp = data_dir.join(format!("{USAGE_SHARING_FILE}.{rev}"));
    let content = if enabled {
        format!("on:{rev}")
    } else {
        "off".to_string()
    };
    write_private_file(&tmp, content.as_bytes())?;
    fs::rename(&tmp, &path).map_err(|err| {
        let _rm = fs::remove_file(&tmp);
        PortError::new(
            PortErrorKind::Unavailable,
            format!("rename usage-sharing file {}: {err}", path.display()),
        )
    })?;
    Ok(())
}

pub fn sync_account_usage_sharing(data_dir: &Path, enabled: bool) -> PortResult<()> {
    if lody_env::is_env_usage_sharing_disabled() {
        return Ok(());
    }
    write_usage_sharing(data_dir, enabled)
}

fn write_private_file(path: &Path, bytes: &[u8]) -> PortResult<()> {
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        opts.mode(0o600);
    }
    let mut file = opts.open(path).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("open private file {}: {err}", path.display()),
        )
    })?;
    file.write_all(bytes).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("write private file {}: {err}", path.display()),
        )
    })?;
    Ok(())
}

/// Formats a device note label matching TS `formatE2eeDeviceLabel` / `machineDeviceLabel`:
/// `"build-01 · Ubuntu 24.04.1 LTS"`, `"MacBook-Pro · macOS 26.1"`.
pub fn format_e2ee_device_label(
    name: Option<&str>,
    os: Option<&str>,
    os_version: Option<&str>,
) -> Option<String> {
    let clean = |v: Option<&str>| {
        v.map(|s| s.split_whitespace().collect::<Vec<_>>().join(" "))
            .filter(|s| !s.is_empty())
    };
    let name_clean = clean(name);
    let os_part = match (clean(os), clean(os_version)) {
        (Some(o), Some(v)) => Some(format!("{o} {v}")),
        (Some(o), None) => Some(o),
        (None, Some(v)) => Some(v),
        (None, None) => None,
    };
    match (name_clean, os_part) {
        (Some(n), Some(o)) => Some(format!("{n} · {o}")),
        (Some(n), None) => Some(n),
        (None, Some(o)) => Some(o),
        (None, None) => None,
    }
}

pub(crate) fn parse_darwin_product_version(plist: &str) -> Option<String> {
    let after_key = plist.split("<key>ProductVersion</key>").nth(1)?;
    let start = after_key.find("<string>")? + "<string>".len();
    let rest = &after_key[start..];
    let end = rest.find("</string>")?;
    let val = rest[..end].trim();
    (!val.is_empty()).then(|| val.to_string())
}

pub(crate) fn parse_linux_pretty_name(os_release: &str) -> Option<String> {
    for line in os_release.lines() {
        if let Some(rest) = line.strip_prefix("PRETTY_NAME=") {
            let trimmed = rest.trim().trim_matches('"').trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Computes this host's human-readable device label (`"<hostname> · <OS>"`),
/// matching TS `machineDeviceLabel()` in `apps/cli/src/lib/e2ee/machine-device-note.ts`.
pub fn machine_device_label() -> Option<String> {
    let name = sysinfo::System::host_name();
    if cfg!(target_os = "macos") {
        let plist = fs::read_to_string("/System/Library/CoreServices/SystemVersion.plist")
            .unwrap_or_default();
        let ver = parse_darwin_product_version(&plist);
        format_e2ee_device_label(name.as_deref(), Some("macOS"), ver.as_deref())
    } else if cfg!(target_os = "linux") {
        let os_release = fs::read_to_string("/etc/os-release").unwrap_or_default();
        let distro = parse_linux_pretty_name(&os_release).unwrap_or_else(|| "Linux".to_string());
        format_e2ee_device_label(name.as_deref(), Some(&distro), None)
    } else if cfg!(target_os = "windows") {
        let ver = sysinfo::System::os_version();
        format_e2ee_device_label(name.as_deref(), Some("Windows"), ver.as_deref())
    } else {
        format_e2ee_device_label(name.as_deref(), Some(std::env::consts::OS), None)
    }
}

/// Publishes this machine's own device note once into `${workspace_id}:dn` at
/// `["self", device_id] -> { "v": 1, "label": label }` and records a local marker file
/// (`marker_dir/device-note`) so subsequent starts stay silent.
pub fn publish_machine_device_note_once(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    marker_dir: &Path,
    device_id: &str,
    label_override: Option<&str>,
) -> PortResult<bool> {
    let marker = marker_dir.join(DEVICE_NOTE_MARKER_FILE);
    if fs::read_to_string(&marker).ok().as_deref() == Some(device_id) {
        return Ok(false);
    }
    let Some(label) = label_override
        .map(ToOwned::to_owned)
        .or_else(machine_device_label)
    else {
        return Ok(false);
    };
    let room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:dn", workspace_id.0),
    };
    let key = ["self", device_id];
    let already_present = dp
        .flock_scan_prefix(workspace_id, &room, &key)?
        .into_iter()
        .any(|(_, val)| {
            val.get("label")
                .and_then(Value::as_str)
                .is_some_and(|s| !s.trim().is_empty())
        });
    if !already_present {
        let payload = json!({ "v": 1, "label": label });
        dp.flock_put_batch(workspace_id, &room, &[(&key, &payload)])?;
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
    /// for encrypted workspaces, using a per-workspace local marker file.
    pub(crate) fn maybe_publish_machine_device_note(&self, workspace_id: &WorkspaceId) {
        let Some(data_dir) = self.project_catalog_data_dir.as_deref() else {
            return;
        };
        let Some(dp) = self.data_plane_slot.read().clone() else {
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
        ) {
            Ok(true) => {
                if let Some(sink) = self.push_sink_slot.read().clone() {
                    sink.notify_room_updated(
                        &workspace_id.0,
                        DataPlaneRoom::FlockDoc {
                            flock_doc_id: format!("{}:dn", workspace_id.0),
                        },
                    );
                }
            }
            Ok(false) => {}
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
