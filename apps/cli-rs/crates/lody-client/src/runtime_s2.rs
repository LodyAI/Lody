use std::sync::Arc;

use lody_mobile_projection::{
    CloseSessionParams, EnsureSessionParams, ItemDetailParams, LoadOlderSessionParams,
    OpenSessionParams, ReleaseReserveParams, RestoreSessionSubscriptionsParams,
    SessionLiveStatusParams,
};
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;

pub(crate) async fn handle_runtime_call(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    method: &str,
    params: Value,
) -> PortResult<Value> {
    match method {
        "openSession" => handle_open_session(runtime, effective_workspace, params).await,
        "closeSession" => handle_close_session(runtime, effective_workspace, params).await,
        "ensureSession" => handle_ensure_session(runtime, effective_workspace, params).await,
        "loadOlderSession" => handle_load_older_session(runtime, effective_workspace, params).await,
        "releaseReserve" => handle_release_reserve(runtime, effective_workspace, params).await,
        "itemDetail" => handle_item_detail(runtime, effective_workspace, params).await,
        "sessionLiveStatus" => {
            handle_session_live_status(runtime, effective_workspace, params).await
        }
        other => Err(PortError::new(
            PortErrorKind::CapabilityUnavailable,
            format!("unsupported_method: {other}"),
        )),
    }
}

pub(crate) async fn handle_restore_session_subscriptions(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<()> {
    let parsed: RestoreSessionSubscriptionsParams = decode_params("restoreSessions", params)?;
    let Some(ws) = effective_workspace else {
        return Ok(());
    };
    let coord = resolve_session_coord(runtime, Some(ws)).await?;
    coord.restore_sessions(parsed).await
}

fn decode_params<T: DeserializeOwned>(method: &str, params: Value) -> PortResult<T> {
    serde_json::from_value(params).map_err(|err| {
        PortError::new(
            PortErrorKind::InvalidInput,
            format!("invalid_params: {method}: {err}"),
        )
    })
}

fn encode_result<T: Serialize>(method: &str, value: T) -> PortResult<Value> {
    serde_json::to_value(value).map_err(|err| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("serialize runtime {method} result: {err}"),
            err,
        )
    })
}

fn validate_non_empty_session_id(session_id: &str) -> PortResult<()> {
    if session_id.trim().is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_session: sessionId must not be empty",
        ));
    }
    Ok(())
}

async fn resolve_session_coord(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
) -> PortResult<Arc<WorkspaceSessionCoordinator>> {
    let Some(ws) = effective_workspace else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_params: workspaceId is required",
        ));
    };
    let (_, _, coord) = runtime.ensure_s2_workspace(&ws).await?;
    Ok(coord)
}

async fn handle_open_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: OpenSessionParams = decode_params("openSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    coord.open_session(parsed, true).await?;
    Ok(json!({}))
}

async fn handle_close_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: CloseSessionParams = decode_params("closeSession", params)?;
    let ws = effective_workspace.or_else(|| {
        parsed
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| WorkspaceId(s.to_string()))
    });
    if let Some(ws) = ws
        && let Some(coord) = runtime.get_s2_workspace(&ws)
    {
        coord.close_session(parsed.session_id.as_deref());
    }
    Ok(json!({}))
}

async fn handle_ensure_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: EnsureSessionParams = decode_params("ensureSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    coord.ensure_session(parsed.session_id).await?;
    Ok(json!({}))
}

async fn handle_load_older_session(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: LoadOlderSessionParams = decode_params("loadOlderSession", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    coord.load_older_session(parsed).await?;
    Ok(json!({}))
}

async fn handle_release_reserve(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ReleaseReserveParams = decode_params("releaseReserve", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    if let Some(ws) = effective_workspace
        && let Some(coord) = runtime.get_s2_workspace(&ws)
    {
        coord.release_reserve(&parsed.session_id);
    }
    Ok(json!({}))
}

async fn handle_item_detail(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: ItemDetailParams = decode_params("itemDetail", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let coord = resolve_session_coord(runtime, effective_workspace).await?;
    let detail = coord.item_detail(&parsed)?;
    encode_result("itemDetail", detail)
}

async fn handle_session_live_status(
    runtime: &LodyClientRuntime,
    effective_workspace: Option<WorkspaceId>,
    params: Value,
) -> PortResult<Value> {
    let parsed: SessionLiveStatusParams = decode_params("sessionLiveStatus", params)?;
    validate_non_empty_session_id(&parsed.session_id)?;
    let ws = effective_workspace.or_else(|| {
        parsed
            .workspace_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| WorkspaceId(s.to_string()))
    });
    let (_, _, cat_coord) = runtime
        .ensure_s1_workspace(ws.as_ref().ok_or_else(|| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "invalid_params: workspaceId is required",
            )
        })?)
        .await?;
    let pull_once = !runtime.read_only_offline();
    drop(cat_coord.ensure_snapshot(pull_once).await);
    let sess_coord = resolve_session_coord(runtime, ws).await?;
    let result = sess_coord.inspect_live_status(&parsed);
    encode_result("sessionLiveStatus", result)
}
