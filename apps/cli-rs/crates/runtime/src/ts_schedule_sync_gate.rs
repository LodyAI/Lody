use crate::DaemonRuntime;
use lody_app::{UserId, WorkspaceId};
use lody_ports::{
    DataPlaneRoom, DataPlaneSyncPort, LocalProjectId, MachineAccessCheck, MachineAccessDecision,
    RemoteRoomConnectionSyncStatus, StorageLeaseMode, TsExecutableSchedule, WorkspaceSecurityMode,
    has_e2ee_catalog_evidence, is_local_workspace_id, pure_local_catalog_owner,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TsWorkspaceExecutionGate {
    PureLocal {
        owner_user_id: String,
    },
    ConnectedReady {
        auth_user_id: String,
        is_service_principal: bool,
        encrypted_genesis_hex: Option<String>,
    },
    ConnectedSyncPending,
    Blocked,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum TsLiveGateVerdict {
    Authorized {
        session_owner_uid: String,
        is_connected: bool,
        encrypted_genesis_hex: Option<String>,
    },
    PreserveLedger,
    Mismatch,
}

pub(crate) fn is_workspace_service_principal(user_id: &str, workspace_id: &WorkspaceId) -> bool {
    !workspace_id.0.is_empty() && user_id == format!("svc_ws_{}", workspace_id.0)
}

pub(crate) fn read_json_file(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

fn read_pure_local_owner(
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    let identity = read_json_file(&data_dir.join("local-identity.json"))?;
    let catalog = read_json_file(&data_dir.join("workspace-catalog.json"))?;
    pure_local_catalog_owner(&identity, &catalog, workspace_id, machine_id)
}

pub(crate) fn is_safe_workspace_segment(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn has_local_e2ee_workspace_marker(
    data_dir: &Path,
    workspace_id: &WorkspaceId,
    auth_user_id: &str,
    machine_id: &str,
) -> bool {
    let invalid_path = data_dir.join("workspace-catalog.json.e2ee-invalid");
    if invalid_path.try_exists().unwrap_or(true) {
        return true;
    }

    let encrypted_path = data_dir.join("workspace-catalog.json.e2ee");
    match std::fs::read_to_string(&encrypted_path) {
        Ok(raw) => match serde_json::from_str::<Value>(&raw) {
            Ok(catalog) => {
                // Fail closed if an existing `.e2ee` catalog lacks a complete v1 identity/machine/workspaces schema
                // (e.g. `{}` test/corrupt marker) or matches the current user/machine and includes `workspace_id`.
                let Some(uid) = catalog.pointer("/identity/userId").and_then(Value::as_str) else {
                    return true;
                };
                let Some(mid) = catalog
                    .pointer("/machine/machineId")
                    .and_then(Value::as_str)
                else {
                    return true;
                };
                let Some(items) = catalog.get("workspaces").and_then(Value::as_array) else {
                    return true;
                };
                if uid == auth_user_id
                    && mid == machine_id
                    && items.iter().any(|ws| {
                        ws.get("workspaceId").and_then(Value::as_str)
                            == Some(workspace_id.0.as_str())
                    })
                {
                    return true;
                }
            }
            Err(_) => return true,
        },
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return true,
    }

    if !is_safe_workspace_segment(&workspace_id.0) {
        return true;
    }
    let user_hash = hex::encode(Sha256::digest(auth_user_id.as_bytes()));
    let binding_path = data_dir
        .join("e2ee")
        .join(user_hash)
        .join(&workspace_id.0)
        .join("binding.json");
    binding_path.try_exists().unwrap_or(true)
}

fn resolve_connected_plaintext_user_id(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> Option<String> {
    let backend = runtime.deps.backend.as_ref()?;
    if backend.control_plane().has_authenticated_session() == Some(false) {
        return None;
    }

    let Some(data_dir) = runtime.project_catalog_data_dir.as_deref() else {
        let uid = backend
            .control_plane()
            .authenticated_user_id()
            .ok()
            .flatten()?
            .0
            .trim()
            .to_string();
        if uid.is_empty() || uid == "local-host" || uid.starts_with("local:") {
            return None;
        }
        return Some(uid);
    };

    let credentials_path = data_dir.join("credentials.json");
    let cred_uid: Option<String> = match credentials_path.try_exists() {
        Ok(false) => {
            // DesktopHost-managed `lody-app-server` authenticates via in-memory CLI
            // credentials / `DesktopAuthProvider` synced into `ControlPlanePort` and never
            // writes `credentials.json`. When `auth_provider` is present,
            // `has_authenticated_session()` returns `None` (not `Some(true)`), while explicit
            // unauthenticated states (`Some(false)`) were already rejected above.
            let uid = backend
                .control_plane()
                .cached_authenticated_user_id()
                .or_else(|| {
                    backend
                        .control_plane()
                        .authenticated_user_id()
                        .ok()
                        .flatten()
                })?
                .0
                .trim()
                .to_string();
            if uid.is_empty() || uid == "local-host" || uid.starts_with("local:") {
                return None;
            }
            Some(uid)
        }
        Ok(true) => {
            let credentials_doc = read_json_file(&credentials_path)?;
            credentials_doc
                .get("token")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            if let Some(cred_mid) = credentials_doc
                .pointer("/machine/machineId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && cred_mid != runtime.deps.machine_id.0
            {
                return None;
            }
            credentials_doc
                .pointer("/user/id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        }
        Err(_) => return None,
    };

    let catalog_doc = read_json_file(&data_dir.join("workspace-catalog.json"))?;
    let catalog_uid = catalog_doc
        .pointer("/identity/userId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "local-host" && !s.starts_with("local:"))?;
    if let Some(cuid) = cred_uid.as_deref()
        && cuid != catalog_uid
    {
        return None;
    }
    if let Some(catalog_mid) = catalog_doc
        .pointer("/machine/machineId")
        .and_then(Value::as_str)
        && catalog_mid != runtime.deps.machine_id.0
    {
        return None;
    }
    if catalog_doc
        .get("e2ee")
        .and_then(Value::as_object)
        .is_some_and(|map| map.get(&workspace_id.0).is_some_and(|val| !val.is_null()))
    {
        return None;
    }

    let workspaces = catalog_doc.get("workspaces").and_then(Value::as_array)?;
    let mut matched = false;
    for ws in workspaces {
        if ws.get("workspaceId").and_then(Value::as_str) != Some(workspace_id.0.as_str()) {
            continue;
        }
        let state = ws.get("state").and_then(Value::as_str).unwrap_or("");
        let slug = ws.get("slug").and_then(Value::as_str);
        if state != "active"
            || slug == Some("local")
            || has_e2ee_catalog_evidence(ws)
            || ws.get("encrypted").and_then(Value::as_bool) == Some(true)
            || ws.get("locked").and_then(Value::as_bool) == Some(true)
            || ws.get("cryptoOrgId").is_some_and(|v| !v.is_null())
            || ws.get("activation").is_some_and(|v| !v.is_null())
        {
            return None;
        }
        match ws.get("contentMode") {
            None | Some(Value::Null) => {}
            Some(Value::String(mode)) if mode == "plaintext" => {}
            _ => return None,
        }
        matched = true;
    }
    if !matched {
        return None;
    }
    if has_local_e2ee_workspace_marker(
        data_dir,
        workspace_id,
        catalog_uid,
        &runtime.deps.machine_id.0,
    ) {
        return None;
    }

    Some(catalog_uid.to_string())
}

/// Proves that `workspace_id` is a purely local, plaintext workspace owned by
/// the local `local:*` identity on this machine, with or without a logged-in account.
pub(crate) fn verify_pure_local_ts_workspace_owner(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> Option<String> {
    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost
        || runtime.loro_runner.is_none()
    {
        return None;
    }
    if !lody_ports::is_local_workspace_id(&workspace_id.0) {
        return None;
    }
    let dp = runtime.data_plane_slot.read().clone()?;
    if !matches!(
        runtime.resolve_workspace_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return None;
    }
    if !matches!(
        dp.workspace_bundle_security_mode(workspace_id),
        Ok(WorkspaceSecurityMode::Plaintext)
    ) {
        return None;
    }

    let data_dir = runtime.project_catalog_data_dir.as_deref()?;
    let local_uid = read_pure_local_owner(data_dir, workspace_id, &runtime.deps.machine_id.0)?;

    if let Ok(Some(mode_val)) = dp.flock_get_value(
        workspace_id,
        &DataPlaneRoom::Meta,
        &["workspace", "securityMode"],
    ) {
        let Ok(mode) = serde_json::from_value::<WorkspaceSecurityMode>(mode_val) else {
            return None;
        };
        if mode != WorkspaceSecurityMode::Plaintext {
            return None;
        }
    }

    let machine_room_id = format!("machine-{}", runtime.deps.machine_id.0);
    if matches!(
        dp.flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["e", &machine_room_id]),
        Ok(Some(Value::Bool(false))) | Err(_)
    ) {
        return None;
    }
    let meta_owner = dp
        .flock_get_value(
            workspace_id,
            &DataPlaneRoom::Meta,
            &["m", &machine_room_id, "ownerUserId"],
        )
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(str::to_owned));
    if meta_owner.as_deref() != Some(local_uid.as_str()) {
        return None;
    }
    if let Ok(Some(host_type)) = dp.flock_get_value(
        workspace_id,
        &DataPlaneRoom::Meta,
        &["m", &machine_room_id, "hostType"],
    ) && host_type.as_str() != Some("user")
    {
        return None;
    }

    Some(local_uid)
}

pub(crate) fn evaluate_ts_workspace_gate(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> TsWorkspaceExecutionGate {
    if is_local_workspace_id(&workspace_id.0)
        || (runtime.deps.backend.is_none()
            && !matches!(
                runtime.resolve_workspace_mode(workspace_id),
                Ok(WorkspaceSecurityMode::Encrypted { .. })
            ))
    {
        return match verify_pure_local_ts_workspace_owner(runtime, workspace_id) {
            Some(owner_user_id) => TsWorkspaceExecutionGate::PureLocal { owner_user_id },
            None => TsWorkspaceExecutionGate::Blocked,
        };
    }

    if runtime.deps.storage_lease_mode != StorageLeaseMode::OnlineHost
        || runtime.loro_runner.is_none()
        || workspace_id.0 == "local"
    {
        return TsWorkspaceExecutionGate::Blocked;
    }

    let Some(dp) = runtime.data_plane_slot.read().clone() else {
        return TsWorkspaceExecutionGate::Blocked;
    };
    let (auth_user_id, encrypted_genesis_hex) = match (
        runtime.resolve_workspace_mode(workspace_id),
        dp.workspace_bundle_security_mode(workspace_id),
    ) {
        (Ok(WorkspaceSecurityMode::Plaintext), Ok(WorkspaceSecurityMode::Plaintext)) => {
            match dp.flock_get_value(
                workspace_id,
                &DataPlaneRoom::Meta,
                &["workspace", "securityMode"],
            ) {
                Ok(Some(mode_val)) => {
                    let Ok(mode) = serde_json::from_value::<WorkspaceSecurityMode>(mode_val) else {
                        return TsWorkspaceExecutionGate::Blocked;
                    };
                    if mode != WorkspaceSecurityMode::Plaintext {
                        return TsWorkspaceExecutionGate::Blocked;
                    }
                }
                Ok(None) => {}
                Err(_) => return TsWorkspaceExecutionGate::Blocked,
            }
            let Some(uid) = resolve_connected_plaintext_user_id(runtime, workspace_id) else {
                return TsWorkspaceExecutionGate::Blocked;
            };
            (uid, None)
        }
        (
            Ok(WorkspaceSecurityMode::Encrypted { genesis_hash }),
            Ok(WorkspaceSecurityMode::Encrypted {
                genesis_hash: bundle_genesis,
            }),
        ) if genesis_hash == bundle_genesis => {
            match dp.flock_get_value(
                workspace_id,
                &DataPlaneRoom::Meta,
                &["workspace", "securityMode"],
            ) {
                Ok(Some(mode_val)) => {
                    let Ok(mode) = serde_json::from_value::<WorkspaceSecurityMode>(mode_val) else {
                        return TsWorkspaceExecutionGate::Blocked;
                    };
                    if !matches!(
                        mode,
                        WorkspaceSecurityMode::Encrypted { genesis_hash: meta_genesis }
                            if meta_genesis == genesis_hash
                    ) {
                        return TsWorkspaceExecutionGate::Blocked;
                    }
                }
                Ok(None) => {}
                Err(_) => return TsWorkspaceExecutionGate::Blocked,
            }
            let Some(uid) = crate::ts_schedule_e2ee_auth::resolve_connected_e2ee_user_id(
                runtime,
                workspace_id,
                &genesis_hash,
            ) else {
                return TsWorkspaceExecutionGate::Blocked;
            };
            (uid, Some(genesis_hash))
        }
        _ => return TsWorkspaceExecutionGate::Blocked,
    };

    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: format!("{}:sr", workspace_id.0),
    };
    match dp.remote_room_connection_sync_status(workspace_id, &sr_room) {
        Ok(RemoteRoomConnectionSyncStatus::Synced { .. }) => {}
        Ok(
            RemoteRoomConnectionSyncStatus::Syncing { .. }
            | RemoteRoomConnectionSyncStatus::Unmanaged,
        )
        | Err(_) => {
            return TsWorkspaceExecutionGate::ConnectedSyncPending;
        }
    }

    let machine_room_id = format!("machine-{}", runtime.deps.machine_id.0);
    if !matches!(
        dp.flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["e", &machine_room_id]),
        Ok(Some(Value::Bool(true)))
    ) {
        return TsWorkspaceExecutionGate::Blocked;
    }
    let meta_owner = dp
        .flock_get_value(
            workspace_id,
            &DataPlaneRoom::Meta,
            &["m", &machine_room_id, "ownerUserId"],
        )
        .ok()
        .flatten()
        .and_then(|v| v.as_str().map(str::to_owned));
    if meta_owner.as_deref() != Some(auth_user_id.as_str()) {
        return TsWorkspaceExecutionGate::Blocked;
    }

    let is_service_principal = encrypted_genesis_hex.is_none()
        && is_workspace_service_principal(&auth_user_id, workspace_id);
    match dp.flock_get_value(
        workspace_id,
        &DataPlaneRoom::Meta,
        &["m", &machine_room_id, "hostType"],
    ) {
        Ok(Some(host_type)) => {
            let allowed = match host_type.as_str() {
                Some("user") => true,
                Some("cloud") => is_service_principal,
                _ => false,
            };
            if !allowed {
                return TsWorkspaceExecutionGate::Blocked;
            }
        }
        Ok(None) => {}
        Err(_) => return TsWorkspaceExecutionGate::Blocked,
    }

    TsWorkspaceExecutionGate::ConnectedReady {
        auth_user_id,
        is_service_principal,
        encrypted_genesis_hex,
    }
}

pub(crate) fn is_ts_schedule_doc_synced(
    dp: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
) -> bool {
    let doc_room = DataPlaneRoom::Doc {
        doc_id: format!("schedule-{schedule_id}"),
    };
    matches!(
        dp.remote_room_connection_sync_status(workspace_id, &doc_room),
        Ok(RemoteRoomConnectionSyncStatus::Synced { .. })
    )
}

pub(crate) fn is_ts_schedule_doc_synced_for_runtime(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
) -> bool {
    let Some(dp) = runtime.data_plane_slot.read().clone() else {
        return false;
    };
    is_ts_schedule_doc_synced(dp.as_ref(), workspace_id, schedule_id)
}

pub(crate) fn ts_schedule_author_matches(
    gate: &TsWorkspaceExecutionGate,
    author_user_id: &UserId,
) -> bool {
    match gate {
        TsWorkspaceExecutionGate::PureLocal { owner_user_id } => author_user_id.0 == *owner_user_id,
        TsWorkspaceExecutionGate::ConnectedReady {
            auth_user_id,
            is_service_principal,
            ..
        } => {
            if *is_service_principal {
                !author_user_id.0.trim().is_empty()
            } else {
                author_user_id.0 == *auth_user_id
            }
        }
        TsWorkspaceExecutionGate::ConnectedSyncPending | TsWorkspaceExecutionGate::Blocked => false,
    }
}

pub(crate) fn evaluate_ts_run_live_gate_for_run(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    schedule_id: &str,
    ts_sched: Option<&TsExecutableSchedule>,
    expected_act: &str,
    expected_fp: &str,
    is_manual: bool,
) -> TsLiveGateVerdict {
    let gate = evaluate_ts_workspace_gate(runtime, workspace_id);
    match &gate {
        TsWorkspaceExecutionGate::PureLocal { owner_user_id } => {
            let Some(sched) = ts_sched else {
                return TsLiveGateVerdict::Mismatch;
            };
            let s = &sched.record;
            if (s.enabled || is_manual)
                && s.machine_id == runtime.deps.machine_id
                && s.author_user_id.0 == *owner_user_id
                && s.activation_id == expected_act
                && s.definition_fingerprint == expected_fp
            {
                TsLiveGateVerdict::Authorized {
                    session_owner_uid: owner_user_id.clone(),
                    is_connected: false,
                    encrypted_genesis_hex: None,
                }
            } else {
                TsLiveGateVerdict::Mismatch
            }
        }
        TsWorkspaceExecutionGate::ConnectedReady {
            encrypted_genesis_hex,
            ..
        } => {
            if !is_ts_schedule_doc_synced_for_runtime(runtime, workspace_id, schedule_id) {
                return TsLiveGateVerdict::PreserveLedger;
            }
            let Some(sched) = ts_sched else {
                return TsLiveGateVerdict::Mismatch;
            };
            let s = &sched.record;
            if (s.enabled || is_manual)
                && s.machine_id == runtime.deps.machine_id
                && ts_schedule_author_matches(&gate, &s.author_user_id)
                && s.activation_id == expected_act
                && s.definition_fingerprint == expected_fp
            {
                TsLiveGateVerdict::Authorized {
                    session_owner_uid: s.author_user_id.0.clone(),
                    is_connected: true,
                    encrypted_genesis_hex: encrypted_genesis_hex.clone(),
                }
            } else {
                TsLiveGateVerdict::Mismatch
            }
        }
        TsWorkspaceExecutionGate::ConnectedSyncPending => TsLiveGateVerdict::PreserveLedger,
        TsWorkspaceExecutionGate::Blocked => {
            if runtime.deps.backend.is_none() {
                TsLiveGateVerdict::Mismatch
            } else {
                TsLiveGateVerdict::PreserveLedger
            }
        }
    }
}

pub(crate) async fn verify_connected_schedule_member_access(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    owner_user_id: &UserId,
    local_project_id: Option<LocalProjectId>,
) -> bool {
    let Some(backend) = runtime.deps.backend.as_ref().map(Arc::clone) else {
        return false;
    };
    if backend.control_plane().has_authenticated_session() == Some(false) {
        return false;
    }
    let check = MachineAccessCheck {
        workspace_id: workspace_id.clone(),
        requester_user_id: owner_user_id.clone(),
        machine_id: Some(runtime.deps.machine_id.clone()),
        local_project_id,
    };
    let res =
        tokio::task::spawn_blocking(move || backend.control_plane().verify_machine_access(&check))
            .await;
    matches!(res, Ok(Ok(MachineAccessDecision::Allowed)))
}

pub(crate) fn is_schedule_room(workspace_id: &WorkspaceId, room: &DataPlaneRoom) -> bool {
    match room {
        DataPlaneRoom::FlockDoc { flock_doc_id } => {
            flock_doc_id == &format!("{}:sr", workspace_id.0)
        }
        DataPlaneRoom::Doc { doc_id } => doc_id.starts_with("schedule-"),
        DataPlaneRoom::Meta | DataPlaneRoom::RoostStream { .. } => false,
    }
}

pub(crate) fn should_auto_attach_schedule_workspace(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
) -> bool {
    let gate = evaluate_ts_workspace_gate(runtime, workspace_id);
    let is_local = matches!(gate, TsWorkspaceExecutionGate::PureLocal { .. });
    if !is_local && !matches!(gate, TsWorkspaceExecutionGate::ConnectedReady { .. }) {
        return false;
    }
    let Some(dp) = runtime.data_plane_slot.read().clone() else {
        return false;
    };
    let is_ready = |schedule_id: &str| {
        is_local || is_ts_schedule_doc_synced(dp.as_ref(), workspace_id, schedule_id)
    };
    if let Ok(runs) = runtime.deps.schedule_ledger.unfinished_runs(workspace_id)
        && !runs.is_empty()
    {
        return true;
    }
    if let Ok(schedules) =
        runtime
            .deps
            .schedule_repo
            .list_ts_executable_schedules(workspace_id, 200, 0)
    {
        if schedules.iter().any(|ts_sched| {
            let s = &ts_sched.record;
            s.enabled
                && s.machine_id == runtime.deps.machine_id
                && ts_schedule_author_matches(&gate, &s.author_user_id)
                && is_ready(&s.schedule_id)
        }) {
            return true;
        }
        if let Ok(manual_reqs) = runtime
            .deps
            .schedule_repo
            .list_ts_manual_run_requests(workspace_id)
            && manual_reqs.iter().any(|req| {
                runtime
                    .deps
                    .schedule_repo
                    .get_ts_executable_schedule_for_run(workspace_id, &req.schedule_id, true)
                    .ok()
                    .flatten()
                    .is_some_and(|ts_sched| {
                        let s = &ts_sched.record;
                        s.activation_id == req.activation_id
                            && s.machine_id == runtime.deps.machine_id
                            && ts_schedule_author_matches(&gate, &s.author_user_id)
                            && is_ready(&s.schedule_id)
                    })
            })
        {
            return true;
        }
    }
    crate::ts_schedule_cloud_wake::has_owned_cloud_runtime_sync_work(runtime, workspace_id, &gate)
}

pub(crate) fn handle_schedule_room_changed(
    runtime: &DaemonRuntime,
    workspace_id: &WorkspaceId,
    room: &DataPlaneRoom,
) {
    if !is_schedule_room(workspace_id, room) {
        return;
    }
    let already_mounted = runtime.workspaces.read().get(workspace_id).is_some();
    if already_mounted {
        runtime.wake_workspace_supervisor(workspace_id);
        return;
    }
    if !runtime.workspaces.read().is_detaching(workspace_id)
        && runtime.ensure_not_shutting_down().is_ok()
        && should_auto_attach_schedule_workspace(runtime, workspace_id)
    {
        let attach_mode = match evaluate_ts_workspace_gate(runtime, workspace_id) {
            TsWorkspaceExecutionGate::ConnectedReady {
                encrypted_genesis_hex: Some(genesis_hash),
                ..
            } => WorkspaceSecurityMode::Encrypted { genesis_hash },
            _ => WorkspaceSecurityMode::Plaintext,
        };
        drop(runtime.attach_workspace(workspace_id, Some(attach_mode)));
        runtime.wake_workspace_supervisor(workspace_id);
    }
}

#[cfg(test)]
mod connected_auth_gate_tests {
    use super::*;
    use crate::DaemonRuntime;
    use lody_app::{MachineId, PortResult, ProfileId, SessionId, WorkspaceId};
    use lody_ports::{
        AuthMethodDescriptor, BackendNetworkPolicy, BackendPort, BackendProfile, CapabilitySet,
        ControlPlanePort, MachineAccessCheck, MachineAccessDecision, StreamsSyncToken,
        WellKnownDiscoveryDocument,
    };
    use serde_json::json;
    use std::sync::Arc;
    use std::time::Duration;

    struct InMemoryAuthControlPlane {
        has_session: Option<bool>,
        user_id: Option<String>,
    }

    impl ControlPlanePort for InMemoryAuthControlPlane {
        fn verify_machine_access(
            &self,
            _check: &MachineAccessCheck,
        ) -> PortResult<MachineAccessDecision> {
            Ok(MachineAccessDecision::Allowed)
        }
        fn register_machine(&self, _ws: &WorkspaceId, _mid: &MachineId) -> PortResult<()> {
            Ok(())
        }
        fn mint_streams_sync_token(&self, _ws: &WorkspaceId) -> PortResult<StreamsSyncToken> {
            unreachable!()
        }
        fn verify_session_history_read(
            &self,
            _ws: &WorkspaceId,
            _mid: &MachineId,
            _sid: &SessionId,
            _turn_id: &str,
        ) -> PortResult<bool> {
            Ok(true)
        }
        fn has_authenticated_session(&self) -> Option<bool> {
            self.has_session
        }
        fn cached_authenticated_user_id(&self) -> Option<UserId> {
            self.user_id.clone().map(UserId)
        }
        fn authenticated_user_id(&self) -> PortResult<Option<UserId>> {
            Ok(self.user_id.clone().map(UserId))
        }
    }

    struct TestBackend {
        profile: BackendProfile,
        cp: InMemoryAuthControlPlane,
    }

    impl BackendPort for TestBackend {
        fn profile(&self) -> &BackendProfile {
            &self.profile
        }
        fn control_plane(&self) -> &dyn ControlPlanePort {
            &self.cp
        }
    }

    fn make_runtime_with_catalog(
        data_dir: &Path,
        mid: &MachineId,
        has_session: Option<bool>,
        user_id: Option<&str>,
    ) -> DaemonRuntime {
        let mut deps = crate::test_support::noop_deps(mid.clone());
        deps.default_cwd = data_dir.to_path_buf();
        deps.backend = Some(Arc::new(TestBackend {
            profile: BackendProfile {
                profile_id: ProfileId("cloud-test".to_string()),
                server_origin: "https://cloud.invalid".to_string(),
                discovery: WellKnownDiscoveryDocument {
                    schema_version: 1,
                    instance_id: "inst_cloud_test".to_string(),
                    control_api_url: "https://cloud.invalid".to_string(),
                    auth_issuer_url: "https://cloud.invalid/auth".to_string(),
                    site_origin: None,
                    auth_methods: vec![AuthMethodDescriptor::PersonalAccessToken],
                    streams_sync_url: Some("https://streams.invalid".to_string()),
                    blob_service_url: None,
                    artifact_mirror_url: None,
                    preview_tunnel_url: None,
                    iroh_relays: None,
                    capabilities: CapabilitySet::default(),
                },
                network: BackendNetworkPolicy::default(),
            },
            cp: InMemoryAuthControlPlane {
                has_session,
                user_id: user_id.map(str::to_string),
            },
        }));
        let mut rt = DaemonRuntime::with_settling_timeout(deps, Duration::from_millis(50));
        rt.project_catalog_data_dir = Some(data_dir.to_path_buf());
        rt
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn connected_plaintext_user_id_uses_in_memory_auth_when_credentials_file_absent() {
        let temp = tempfile::tempdir().expect("tempdir");
        let mid = MachineId("m-desktop-host".to_string());
        let ws = WorkspaceId("ws-cloud-plain".to_string());
        let uid = "u-desktop-host-1";

        std::fs::write(
            temp.path().join("workspace-catalog.json"),
            serde_json::to_string(&json!({
                "identity": { "userId": uid },
                "machine": { "machineId": mid.0 },
                "workspaces": [{
                    "workspaceId": ws.0,
                    "slug": "my-cloud",
                    "state": "active",
                    "contentMode": "plaintext"
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        // 1. DesktopHost-managed mode: no credentials.json on disk, in-memory ControlPlane authenticated
        //    (both static CLI credential `Some(true)` and dynamic `DesktopAuthProvider` `None`).
        let rt_ok = make_runtime_with_catalog(temp.path(), &mid, Some(true), Some(uid));
        assert_eq!(
            resolve_connected_plaintext_user_id(&rt_ok, &ws).as_deref(),
            Some(uid),
            "must authorize plaintext cloud schedules via in-memory ControlPlane when credentials.json is absent"
        );
        rt_ok.shutdown().await;

        let rt_provider_ok = make_runtime_with_catalog(temp.path(), &mid, None, Some(uid));
        assert_eq!(
            resolve_connected_plaintext_user_id(&rt_provider_ok, &ws).as_deref(),
            Some(uid),
            "must authorize plaintext cloud schedules when DesktopAuthProvider reports has_authenticated_session=None with cached user id"
        );
        rt_provider_ok.shutdown().await;

        // 2. Fail closed when ControlPlane reports unauthenticated, missing user id, or mismatched user.
        let rt_unauth = make_runtime_with_catalog(temp.path(), &mid, Some(false), Some(uid));
        assert_eq!(resolve_connected_plaintext_user_id(&rt_unauth, &ws), None);
        rt_unauth.shutdown().await;

        let rt_provider_signed_out = make_runtime_with_catalog(temp.path(), &mid, None, None);
        assert_eq!(
            resolve_connected_plaintext_user_id(&rt_provider_signed_out, &ws),
            None
        );
        rt_provider_signed_out.shutdown().await;

        let rt_mismatch =
            make_runtime_with_catalog(temp.path(), &mid, Some(true), Some("u-other-user"));
        assert_eq!(resolve_connected_plaintext_user_id(&rt_mismatch, &ws), None);
        rt_mismatch.shutdown().await;

        // 3. Fail closed if credentials.json exists on disk and is corrupt.
        std::fs::write(temp.path().join("credentials.json"), "{corrupt").unwrap();
        let rt_corrupt = make_runtime_with_catalog(temp.path(), &mid, Some(true), Some(uid));
        assert_eq!(resolve_connected_plaintext_user_id(&rt_corrupt, &ws), None);
        rt_corrupt.shutdown().await;
    }
}
