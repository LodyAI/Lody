//! Which cloud workspaces the daemon has mounted, as its catalog and encryption state on disk say.

use crate::DaemonRuntime;
use crate::ts_schedule_sync_gate::{is_safe_workspace_segment, read_json_file};
use lody_app::{ApplicationService, PortErrorKind, WorkspaceId};
use lody_ports::{EnginePort, PortResult, WorkspaceSecurityMode};
use serde_json::Value;
use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::Path;

/// The engine's security mode; a disconnected engine leaves only `local` plaintext.
pub(crate) fn resolve_workspace_mode(
    engine: &dyn EnginePort,
    workspace_id: &WorkspaceId,
) -> PortResult<WorkspaceSecurityMode> {
    match engine.read_workspace_security_mode(workspace_id) {
        Ok(mode) => Ok(mode),
        Err(err)
            if err.kind == PortErrorKind::Unavailable
                && !engine.is_connected()
                && workspace_id.0 == "local" =>
        {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
        Err(err) => Err(err),
    }
}

pub(crate) fn is_cloud_workspace_id(workspace_id: &WorkspaceId) -> bool {
    let ws = workspace_id.0.trim();
    !ws.is_empty() && !lody_ports::names_local_workspace(ws) && ws != "*"
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloudWorkspaceDiskStatus {
    Active {
        e2ee_evidence: bool,
        e2ee_wiped_or_removed: bool,
    },
    Removed {
        e2ee_active_binding: bool,
    },
    Absent,
}

fn scan_e2ee_dir_for_workspace(data_dir: &Path, workspace_id: &str) -> (bool, bool) {
    if !is_safe_workspace_segment(workspace_id) {
        return (false, false);
    }
    let e2ee_dir = data_dir.join("e2ee");
    let Ok(accounts) = std::fs::read_dir(&e2ee_dir) else {
        return (false, false);
    };
    let mut active_binding = false;
    let mut wiped_or_removed = false;
    for acc in accounts.flatten() {
        // controller-index.json is a sibling of the account directories. Probing
        // through it would turn NotADirectory into binding evidence for every ID.
        if acc.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let ws_dir = acc.path().join(workspace_id);
        let binding_meta = std::fs::symlink_metadata(ws_dir.join("binding.json"));
        let has_binding = match binding_meta {
            Ok(_) => true,
            Err(err) => err.kind() != ErrorKind::NotFound,
        };
        if has_binding {
            active_binding = true;
            continue;
        }
        let has_removal_marker = ws_dir.join("removed.json").try_exists().unwrap_or(false)
            || ws_dir
                .join("pending_wipe.json")
                .try_exists()
                .unwrap_or(false);
        if has_removal_marker {
            wiped_or_removed = true;
        }
    }
    (active_binding, wiped_or_removed)
}

fn catalog_e2ee_lists_workspace(data_dir: &Path, workspace_id: &str) -> bool {
    let invalid_path = data_dir.join("workspace-catalog.json.e2ee-invalid");
    if invalid_path.try_exists().unwrap_or(true) {
        return true;
    }
    let encrypted_path = data_dir.join("workspace-catalog.json.e2ee");
    match std::fs::read_to_string(&encrypted_path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(doc) => doc
                .get("workspaces")
                .and_then(Value::as_array)
                .is_none_or(|rows| {
                    rows.iter().any(|row| {
                        row.get("workspaceId").and_then(Value::as_str) == Some(workspace_id)
                    })
                }),
            Err(_) => true,
        },
        Err(err) if err.kind() == ErrorKind::NotFound => false,
        Err(_) => true,
    }
}

/// Fails closed when `workspace-catalog.json.e2ee-invalid` exists, when
/// `workspace-catalog.json.e2ee` is unreadable/malformed or lists `workspace_id`, when
/// `workspace_id` is not a safe path segment, or when any account directory under `e2ee/`
/// holds a `binding.json` (or unreadable metadata) for `workspace_id`.
pub(crate) fn has_disk_e2ee_catalog_or_binding(data_dir: &Path, workspace_id: &str) -> bool {
    if catalog_e2ee_lists_workspace(data_dir, workspace_id) {
        return true;
    }
    if !is_safe_workspace_segment(workspace_id) {
        return true;
    }
    let e2ee_dir = data_dir.join("e2ee");
    let accounts = match std::fs::read_dir(&e2ee_dir) {
        Ok(accounts) => accounts,
        Err(err) if err.kind() == ErrorKind::NotFound => return false,
        Err(_) => return true,
    };
    for acc in accounts {
        let Ok(acc) = acc else {
            return true;
        };
        // Skip sibling files (e.g. controller-index.json) so ENOTDIR is not read as a binding.
        if acc.file_type().is_ok_and(|kind| kind.is_file()) {
            continue;
        }
        let binding_path = acc.path().join(workspace_id).join("binding.json");
        match std::fs::symlink_metadata(binding_path) {
            Ok(_) => return true,
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(_) => return true,
        }
    }
    false
}

fn inspect_cloud_workspace_disk_status(
    data_dir: Option<&Path>,
    workspace_id: &WorkspaceId,
) -> CloudWorkspaceDiskStatus {
    let Some(dir) = data_dir else {
        return CloudWorkspaceDiskStatus::Absent;
    };
    let (e2ee_active_binding, e2ee_wiped_or_removed) =
        scan_e2ee_dir_for_workspace(dir, &workspace_id.0);
    let mut e2ee_evidence =
        e2ee_active_binding || catalog_e2ee_lists_workspace(dir, &workspace_id.0);

    if let Some(catalog) = read_json_file(&dir.join("workspace-catalog.json"))
        && let Some(rows) = catalog.get("workspaces").and_then(Value::as_array)
        && let Some(row) = rows
            .iter()
            .find(|r| r.get("workspaceId").and_then(Value::as_str) == Some(&workspace_id.0))
    {
        if !lody_ports::is_cached_plaintext_catalog_workspace(row)
            || lody_ports::catalog_e2ee_map_marks_workspace(&catalog, &workspace_id.0)
        {
            e2ee_evidence = true;
        }
        let state = row.get("state").and_then(Value::as_str).unwrap_or("active");
        if state != "active" {
            return CloudWorkspaceDiskStatus::Removed {
                e2ee_active_binding,
            };
        }
        return CloudWorkspaceDiskStatus::Active {
            e2ee_evidence,
            e2ee_wiped_or_removed: !e2ee_active_binding && e2ee_wiped_or_removed,
        };
    }

    if !e2ee_active_binding && e2ee_wiped_or_removed {
        return CloudWorkspaceDiskStatus::Removed {
            e2ee_active_binding: false,
        };
    }
    if e2ee_evidence {
        return CloudWorkspaceDiskStatus::Active {
            e2ee_evidence: true,
            e2ee_wiped_or_removed: false,
        };
    }
    CloudWorkspaceDiskStatus::Absent
}

fn is_removed_on_disk(disk: CloudWorkspaceDiskStatus) -> bool {
    matches!(
        disk,
        CloudWorkspaceDiskStatus::Removed {
            e2ee_active_binding: false
        } | CloudWorkspaceDiskStatus::Active {
            e2ee_wiped_or_removed: true,
            ..
        }
    )
}

/// This machine lost its access to the cloud workspace, or the account left it.
pub(crate) fn is_cloud_workspace_removed(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> bool {
    is_cloud_workspace_id(workspace_id)
        && is_removed_on_disk(inspect_cloud_workspace_disk_status(
            runtime.project_catalog_data_dir.as_deref(),
            workspace_id,
        ))
}

pub(crate) fn spawn_detach_cloud_workspace(runtime: &DaemonRuntime, workspace_id: &WorkspaceId) {
    if runtime.root_cancel.is_cancelled() {
        return;
    }
    let Ok(rt) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let this = runtime.clone();
    let ws = workspace_id.clone();
    drop(rt.spawn(async move {
        if let Err(err) = this.detach_workspace(&ws, false).await {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws.0,
                error = %err.message,
                "runtime.cloud_workspace_detach_failed"
            );
        }
    }));
}

fn is_cloud_sync_enabled(runtime: &DaemonRuntime) -> bool {
    runtime.deps.backend.is_some() || runtime.remote_sync_handle.read().is_some()
}

pub(crate) fn sync_cloud_workspace_mount_state(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) {
    reconcile_cloud_mount(runtime, workspace_id, MountTrigger::RoomChange);
}

enum MountTrigger {
    RoomChange,
    CatalogScan,
}

fn reconcile_cloud_mount(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    trigger: MountTrigger,
) {
    if runtime.root_cancel.is_cancelled()
        || !is_cloud_sync_enabled(runtime)
        || !is_cloud_workspace_id(workspace_id)
    {
        return;
    }

    // A live prepare or remote claim precedes binding.json. Sealed prepared
    // files may outlive their session, so only the controller can attest to it.
    let controller_e2ee = runtime.is_workspace_encrypted(&workspace_id.0);
    let disk = inspect_cloud_workspace_disk_status(
        runtime.project_catalog_data_dir.as_deref(),
        workspace_id,
    );
    // A directory left by an interrupted prepare supplies an ID, not a reason
    // to open its namespace. A targeted room event can still discover a workspace.
    if matches!(trigger, MountTrigger::CatalogScan)
        && disk == CloudWorkspaceDiskStatus::Absent
        && !controller_e2ee
        && runtime.workspaces.read().get(workspace_id).is_none()
    {
        return;
    }
    if is_removed_on_disk(disk) {
        let mounted = {
            let guard = runtime.workspaces.read();
            guard.get(workspace_id).is_some() && !guard.is_detaching(workspace_id)
        };
        if mounted {
            spawn_detach_cloud_workspace(runtime, workspace_id);
        }
        return;
    }

    let disk_e2ee = matches!(
        disk,
        CloudWorkspaceDiskStatus::Active {
            e2ee_evidence: true,
            ..
        } | CloudWorkspaceDiskStatus::Removed {
            e2ee_active_binding: true,
        }
    );
    let target_mode = match runtime.resolve_workspace_mode(workspace_id) {
        Ok(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
            WorkspaceSecurityMode::Encrypted { genesis_hash }
        }
        Ok(WorkspaceSecurityMode::Plaintext) => {
            if controller_e2ee || disk_e2ee {
                // Keep fail-closed Unknown until the E2EE hub namespace is loaded and reports
                // the authoritative Encrypted genesis hash.
                WorkspaceSecurityMode::Unknown
            } else {
                WorkspaceSecurityMode::Plaintext
            }
        }
        Ok(WorkspaceSecurityMode::Unknown) => WorkspaceSecurityMode::Unknown,
        Err(err) if err.kind == PortErrorKind::Unavailable => WorkspaceSecurityMode::Unknown,
        Err(_) => return,
    };

    {
        let guard = runtime.workspaces.read();
        if guard.is_detaching(workspace_id) {
            return;
        }
        if let Some(existing) = guard.get(workspace_id) {
            let current = existing.security_mode();
            if current == &target_mode || current.validate_transition(&target_mode).is_err() {
                drop(guard);
                runtime.ensure_workspace_supervisor(workspace_id);
                return;
            }
        }
    }

    if let Err(err) = runtime.attach_workspace(workspace_id, Some(target_mode)) {
        lody_telemetry::tracing::debug!(
            workspace_id = %workspace_id.0,
            error = %err.message,
            "runtime.cloud_workspace_attach_skipped"
        );
    }
}

pub(crate) fn reconcile_cloud_catalog_mounts(runtime: &DaemonRuntime) {
    if runtime.root_cancel.is_cancelled() || !is_cloud_sync_enabled(runtime) {
        return;
    }
    let mut candidates = BTreeSet::new();
    for view in runtime.workspaces.read().list_views() {
        if is_cloud_workspace_id(&view.workspace_id) {
            candidates.insert(view.workspace_id.0);
        }
    }
    if let Some(dir) = runtime.project_catalog_data_dir.as_deref() {
        for name in ["workspace-catalog.json", "workspace-catalog.json.e2ee"] {
            if let Some(doc) = read_json_file(&dir.join(name))
                && let Some(rows) = doc.get("workspaces").and_then(Value::as_array)
            {
                for row in rows {
                    if let Some(id) = row.get("workspaceId").and_then(Value::as_str) {
                        let ws = WorkspaceId(id.to_string());
                        if is_cloud_workspace_id(&ws) {
                            candidates.insert(ws.0);
                        }
                    }
                }
            }
        }
        if let Ok(accounts) = std::fs::read_dir(dir.join("e2ee")) {
            for acc in accounts.flatten() {
                let Ok(workspaces) = std::fs::read_dir(acc.path()) else {
                    continue;
                };
                for entry in workspaces.flatten() {
                    if entry.path().is_dir()
                        && let Some(name) = entry.file_name().to_str()
                    {
                        let ws = WorkspaceId(name.to_string());
                        if is_cloud_workspace_id(&ws) {
                            candidates.insert(ws.0);
                        }
                    }
                }
            }
        }
    }
    for id in candidates {
        reconcile_cloud_mount(runtime, &WorkspaceId(id), MountTrigger::CatalogScan);
    }
}
