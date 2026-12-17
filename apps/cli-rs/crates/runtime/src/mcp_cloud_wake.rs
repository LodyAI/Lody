//! Cloud Machine availability probing, automatic wake-on-dispatch, and
//! best-effort delegated turn completion wake orchestration.

use crate::mcp_session_orchestration::err_struct;
use lody_app::{McpStructuredError, UserId, WorkspaceId};
use lody_ports::{
    BackendPort, CloudMachineWakeDecision, CloudMachineWakeRequest, DataPlaneRoom,
    DataPlaneSyncPort, LocalProjectId, MachineId, PortError, PortErrorKind, RemoteMachinePresence,
    RemoteSyncHandle,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;

/// Deduplicates remote Cloud Machine wake checks per `(machine_id, local_project_id)`
/// across items within a single batch create or batch chat invocation.
#[derive(Default)]
pub(crate) struct BatchCloudWakeCache {
    outcomes: BTreeMap<(String, Option<String>), Result<(), McpStructuredError>>,
}

impl BatchCloudWakeCache {
    fn get(&self, key: &(String, Option<String>)) -> Option<&Result<(), McpStructuredError>> {
        self.outcomes.get(key)
    }

    fn insert(&mut self, key: (String, Option<String>), outcome: Result<(), McpStructuredError>) {
        self.outcomes.insert(key, outcome);
    }
}

pub(crate) fn is_transient_port_error(err: &PortError) -> bool {
    err.disposition.is_retryable()
        || matches!(
            err.kind(),
            PortErrorKind::Unavailable | PortErrorKind::Timeout
        )
}

pub(crate) fn is_machine_registered_in_meta(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> bool {
    let room_id = format!("machine-{machine_id}");
    if matches!(
        data_plane.flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["e", &room_id]),
        Ok(Some(Value::Bool(true)))
    ) {
        return true;
    }
    matches!(
        data_plane.flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["m", &room_id, "id"]),
        Ok(Some(Value::String(id))) if id.trim() == machine_id
    )
}

/// Reads `hostType` for `machine_id` from workspace `Meta` (`["m", "machine-<id>", "hostType"]`
/// with fallback to the `["m", "machine-<id>"]` object).
pub(crate) fn read_machine_host_type_in_meta(
    data_plane: &dyn DataPlaneSyncPort,
    workspace_id: &WorkspaceId,
    machine_id: &str,
) -> Option<String> {
    let room_id = format!("machine-{machine_id}");
    if let Ok(Some(val)) = data_plane.flock_get_value(
        workspace_id,
        &DataPlaneRoom::Meta,
        &["m", &room_id, "hostType"],
    ) && let Some(host_type) = val.as_str().map(str::trim).filter(|s| !s.is_empty())
    {
        return Some(host_type.to_string());
    }
    if let Ok(Some(Value::Object(obj))) =
        data_plane.flock_get_value(workspace_id, &DataPlaneRoom::Meta, &["m", &room_id])
        && let Some(host_type) = obj
            .get("hostType")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
    {
        return Some(host_type.to_string());
    }
    None
}

async fn invoke_cloud_machine_wake(
    backend: Arc<dyn BackendPort>,
    wake_req: CloudMachineWakeRequest,
) -> Result<Result<CloudMachineWakeDecision, PortError>, McpStructuredError> {
    tokio::task::spawn_blocking(move || {
        backend
            .control_plane()
            .ensure_cloud_machine_awake(&wake_req)
    })
    .await
    .map_err(|e| err_struct("INTERNAL_ERROR", e.to_string(), false))
}

/// Ensures `target_machine_id` is registered in workspace `Meta` and ready to accept
/// remote dispatch, waking an offline or stale-presence Cloud Machine on demand.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn ensure_remote_machine_ready_or_wake(
    backend: Option<&Arc<dyn BackendPort>>,
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    workspace_id: &WorkspaceId,
    requester_uid: &UserId,
    target_machine_id: &str,
    local_project_id: Option<&str>,
    remote_handle: &Arc<dyn RemoteSyncHandle>,
    wake_cache: Option<&mut BatchCloudWakeCache>,
) -> Result<(), McpStructuredError> {
    if !is_machine_registered_in_meta(data_plane.as_ref(), workspace_id, target_machine_id) {
        let rh = Arc::clone(remote_handle);
        let ws = workspace_id.0.clone();
        drop(tokio::task::spawn_blocking(move || rh.refresh_workspace_meta(&ws)).await);
        if !is_machine_registered_in_meta(data_plane.as_ref(), workspace_id, target_machine_id) {
            return Err(err_struct(
                "MACHINE_NOT_FOUND",
                format!("Target machine '{target_machine_id}' is not registered in workspace"),
                false,
            ));
        }
    }

    let normalized_project_id = local_project_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let cache_key = (target_machine_id.to_string(), normalized_project_id.clone());
    if let Some(cached) = wake_cache
        .as_deref()
        .and_then(|cache| cache.get(&cache_key))
    {
        return cached.clone();
    }

    let presence = remote_handle.machine_presence(&workspace_id.0, target_machine_id);
    let host_type =
        read_machine_host_type_in_meta(data_plane.as_ref(), workspace_id, target_machine_id);

    let outcome = match presence {
        RemoteMachinePresence::Offline => {
            if host_type.as_deref() == Some("user") {
                Err(err_struct(
                    "MACHINE_OFFLINE",
                    format!("Target Machine is offline: {target_machine_id}"),
                    true,
                ))
            } else if let Some(backend) = backend.map(Arc::clone) {
                let wake_req = CloudMachineWakeRequest {
                    workspace_id: workspace_id.clone(),
                    machine_id: MachineId(target_machine_id.to_string()),
                    requester_user_id: Some(requester_uid.clone()),
                    local_project_id: normalized_project_id.map(LocalProjectId),
                    caller_observed_offline: true,
                };
                match invoke_cloud_machine_wake(backend, wake_req).await? {
                    Ok(CloudMachineWakeDecision::CloudMachine { wakeable: true, .. }) => Ok(()),
                    Ok(CloudMachineWakeDecision::NotCloudMachine)
                    | Ok(CloudMachineWakeDecision::CloudMachine {
                        wakeable: false, ..
                    }) => Err(err_struct(
                        "MACHINE_OFFLINE",
                        format!("Target Machine is offline: {target_machine_id}"),
                        true,
                    )),
                    Err(err)
                        if matches!(
                            err.kind(),
                            PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                        ) =>
                    {
                        Err(err_struct(
                            "SESSION_PERMISSION_DENIED",
                            err.message().to_string(),
                            false,
                        ))
                    }
                    Err(err)
                        if is_transient_port_error(&err)
                            && host_type.as_deref() == Some("cloud") =>
                    {
                        let msg = err.message().to_string();
                        Err::<(), _>(err).log_warn_if_err("mcp_cloud_wake.ensure_awake_offline");
                        Err(err_struct("MACHINE_ACCESS_UNAVAILABLE", msg, true))
                    }
                    Err(err) => {
                        Err::<(), _>(err).log_warn_if_err("mcp_cloud_wake.ensure_awake_offline");
                        Err(err_struct(
                            "MACHINE_OFFLINE",
                            format!("Target Machine is offline: {target_machine_id}"),
                            true,
                        ))
                    }
                }
            } else {
                Err(err_struct(
                    "MACHINE_OFFLINE",
                    format!("Target Machine is offline: {target_machine_id}"),
                    true,
                ))
            }
        }
        RemoteMachinePresence::Online | RemoteMachinePresence::Unknown
            if host_type.as_deref() == Some("cloud") =>
        {
            if let Some(backend) = backend.map(Arc::clone) {
                let wake_req = CloudMachineWakeRequest {
                    workspace_id: workspace_id.clone(),
                    machine_id: MachineId(target_machine_id.to_string()),
                    requester_user_id: Some(requester_uid.clone()),
                    local_project_id: normalized_project_id.map(LocalProjectId),
                    caller_observed_offline: false,
                };
                match invoke_cloud_machine_wake(backend, wake_req).await? {
                    Ok(_) => Ok(()),
                    Err(err)
                        if matches!(
                            err.kind(),
                            PortErrorKind::Forbidden | PortErrorKind::Unauthorized
                        ) =>
                    {
                        Err(err_struct(
                            "SESSION_PERMISSION_DENIED",
                            err.message().to_string(),
                            false,
                        ))
                    }
                    Err(err) => {
                        Err::<(), _>(err).log_warn_if_err("mcp_cloud_wake.ensure_awake_guard");
                        Ok(())
                    }
                }
            } else {
                Ok(())
            }
        }
        RemoteMachinePresence::Online | RemoteMachinePresence::Unknown => Ok(()),
    };

    if let Some(cache) = wake_cache {
        cache.insert(cache_key, outcome.clone());
    }
    outcome
}

/// Fires best-effort, non-blocking Cloud Machine wake calls for remote `hostType == "cloud"`
/// requester machines when non-standalone agent-authored turns settle locally.
pub(crate) fn spawn_delegated_completion_cloud_wakes(
    backend: Arc<dyn BackendPort>,
    data_plane: Arc<dyn DataPlaneSyncPort>,
    remote_sync_handle: Arc<parking_lot::RwLock<Option<Arc<dyn RemoteSyncHandle>>>>,
    local_machine_id: &str,
    workspace_id: &WorkspaceId,
    entries: &[Value],
    turn_ids: &[String],
) {
    if turn_ids.is_empty() {
        return;
    }

    let mut targets_by_machine: BTreeMap<String, Option<UserId>> = BTreeMap::new();
    for entry in entries {
        if entry.get("role").and_then(Value::as_str) != Some("user") {
            continue;
        }
        let Some(entry_id) = entry.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !turn_ids.iter().any(|tid| tid == entry_id) {
            continue;
        }
        let is_standalone = entry
            .get("inputConfig")
            .and_then(|cfg| cfg.get("_lodyStandaloneCreate"))
            .and_then(Value::as_bool)
            == Some(true);
        if is_standalone {
            continue;
        }
        let Some(author) = entry.get("author").and_then(Value::as_object) else {
            continue;
        };
        if author.get("kind").and_then(Value::as_str) != Some("agent") {
            continue;
        }
        let Some(requester_sid) = author
            .get("sessionId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let Ok(Some(requester_meta)) =
            data_plane.read_session_meta_entry(workspace_id, requester_sid)
        else {
            continue;
        };
        let requester_machine_id = requester_meta.machine_id.trim();
        if requester_machine_id.is_empty() || requester_machine_id == local_machine_id {
            continue;
        }
        if read_machine_host_type_in_meta(data_plane.as_ref(), workspace_id, requester_machine_id)
            .as_deref()
            != Some("cloud")
        {
            continue;
        }
        let requester_uid = entry
            .get("userId")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                requester_meta
                    .owner_user_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            })
            .map(UserId);
        targets_by_machine
            .entry(requester_machine_id.to_string())
            .and_modify(|existing| {
                if existing.is_none() {
                    *existing = requester_uid.clone();
                }
            })
            .or_insert(requester_uid);
    }

    if targets_by_machine.is_empty() {
        return;
    }

    let remote_handle_opt = remote_sync_handle.read().clone();
    for (machine_id, requester_user_id) in targets_by_machine {
        let caller_observed_offline = remote_handle_opt.as_ref().is_some_and(|rh| {
            rh.machine_presence(&workspace_id.0, &machine_id) == RemoteMachinePresence::Offline
        });
        let wake_req = CloudMachineWakeRequest {
            workspace_id: workspace_id.clone(),
            machine_id: MachineId(machine_id),
            requester_user_id,
            local_project_id: None,
            caller_observed_offline,
        };
        let backend_for_wake = Arc::clone(&backend);
        drop(tokio::task::spawn_blocking(move || {
            backend_for_wake
                .control_plane()
                .ensure_cloud_machine_awake(&wake_req)
                .log_warn_if_err("mcp_cloud_wake.delegated_completion_wake");
        }));
    }
}
