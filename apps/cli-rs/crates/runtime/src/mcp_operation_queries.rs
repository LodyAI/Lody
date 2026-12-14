use super::{err_resp, ok_json};
use crate::DaemonRuntime;
use lody_app::{
    AppResponse, McpOperationCancelRequest, McpOperationGetRequest, McpOperationListRequest,
    McpOrchestrationOutcome,
};
use lody_ports::{OperationItemStatus, OperationState, PortResult, SessionId, VerifiedPrincipal};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};

impl DaemonRuntime {
    pub(crate) async fn mcp_operation_get(
        &self,
        caller: &VerifiedPrincipal,
        req: McpOperationGetRequest,
    ) -> PortResult<AppResponse> {
        let (_uid, _data_plane, _metas, _raw, _active_tid, _depth) = match self
            .resolve_invoking_state(caller, &req.workspace_id, &req.invoking_session_id, false)
            .await
        {
            Ok(state) => state,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let op_id = req.operation_id.trim();
        if op_id.is_empty() {
            return Ok(err_resp("INVALID_INPUT", "operationId is required", false));
        }
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let deps = std::sync::Arc::clone(&self.deps);
        let req_sid = req.invoking_session_id.0.clone();
        let op_id_owned = op_id.to_string();
        let op = tokio::task::spawn_blocking(move || -> PortResult<Option<_>> {
            deps.inbox
                .expire_overdue_operations(now_ms)
                .log_warn_if_err("mcp_orchestration.expire_overdue");
            let found = deps
                .inbox
                .get_operation_for_requester(&req_sid, &op_id_owned)?;
            if let Some(ref op) = found
                && op.state == OperationState::Finished
            {
                deps.inbox
                    .acknowledge_operation_receipt(&req_sid, &op_id_owned, now_ms)
                    .log_warn_if_err("mcp_orchestration.ack_get");
            }
            Ok(found)
        })
        .await
        .map_err(|e| {
            lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
        })??;
        let Some(op) = op else {
            return Ok(err_resp(
                "OPERATION_NOT_FOUND",
                format!("Operation '{op_id}' not found"),
                false,
            ));
        };
        Ok(ok_json(op.to_snapshot_json()))
    }

    pub(crate) async fn mcp_operation_list(
        &self,
        caller: &VerifiedPrincipal,
        req: McpOperationListRequest,
    ) -> PortResult<AppResponse> {
        let (_uid, _data_plane, _metas, _raw, _active_tid, _depth) = match self
            .resolve_invoking_state(caller, &req.workspace_id, &req.invoking_session_id, false)
            .await
        {
            Ok(state) => state,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let state_filter = match req
            .state
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None => None,
            Some("active") => Some(OperationState::Active),
            Some("finished") => Some(OperationState::Finished),
            Some(other) => {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    format!(
                        "Unsupported operation state filter '{other}'; expected active or finished"
                    ),
                    false,
                ));
            }
        };
        let limit = req.limit.unwrap_or(20).clamp(1, 100);
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();
        let rt = self.clone();
        let req_sid = req.invoking_session_id.0.clone();
        let cursor = req.cursor.clone();
        let (ops, next_cursor) = tokio::task::spawn_blocking(move || {
            rt.deps
                .inbox
                .expire_overdue_operations(now_ms)
                .log_warn_if_err("mcp_orchestration.expire_overdue");
            rt.sync_held_delegated_operation_watches();
            rt.deps.inbox.list_operations_for_requester(
                &req_sid,
                state_filter,
                limit,
                cursor.as_deref(),
            )
        })
        .await
        .map_err(|e| {
            lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
        })??;
        let items: Vec<Value> = ops.into_iter().map(|o| o.to_snapshot_json()).collect();
        let mut obj = serde_json::Map::new();
        obj.insert("operations".to_string(), Value::Array(items));
        if let Some(c) = next_cursor {
            obj.insert("nextCursor".to_string(), json!(c));
        }
        Ok(ok_json(Value::Object(obj)))
    }

    pub(crate) async fn mcp_operation_cancel(
        &self,
        caller: &VerifiedPrincipal,
        req: McpOperationCancelRequest,
    ) -> PortResult<AppResponse> {
        let (_uid, _data_plane, _metas, _raw, _active_tid, _depth) = match self
            .resolve_invoking_state_with_collab_check(
                caller,
                &req.workspace_id,
                &req.invoking_session_id,
                false,
                false,
            )
            .await
        {
            Ok(state) => state,
            Err(err) => {
                return Ok(AppResponse::McpOrchestration(
                    McpOrchestrationOutcome::Error { error: err },
                ));
            }
        };

        let op_id = req.operation_id.trim();
        if op_id.is_empty() {
            return Ok(err_resp("INVALID_INPUT", "operationId is required", false));
        }
        let (before, updated, did_cancel) = {
            let _op_guard = self
                .acquire_mcp_op_lock(&req.invoking_session_id.0, op_id)
                .await;
            let now_ms = self.deps.clock.now_epoch_ms().as_i64();
            let deps = std::sync::Arc::clone(&self.deps);
            let req_sid = req.invoking_session_id.0.clone();
            let op_id_owned = op_id.to_string();
            let res = tokio::task::spawn_blocking(move || -> PortResult<Option<_>> {
                let Some(before) = deps
                    .inbox
                    .get_operation_for_requester(&req_sid, &op_id_owned)?
                else {
                    return Ok(None);
                };
                let Some((updated, did_cancel)) =
                    deps.inbox
                        .cancel_operation_for_requester(&req_sid, &op_id_owned, now_ms)?
                else {
                    return Ok(None);
                };
                Ok(Some((before, updated, did_cancel)))
            })
            .await
            .map_err(|e| {
                lody_ports::PortError::new(lody_ports::PortErrorKind::Internal, e.to_string())
            })??;
            let Some((before, updated, did_cancel)) = res else {
                return Ok(err_resp(
                    "OPERATION_NOT_FOUND",
                    format!("Operation '{op_id}' not found"),
                    false,
                ));
            };
            if did_cancel || updated.state != OperationState::Active {
                self.release_delegated_operation_watch(&req.invoking_session_id.0, op_id);
            }
            (before, updated, did_cancel)
        };

        if did_cancel && before.state == OperationState::Active {
            for item in &before.items {
                if item.status == OperationItemStatus::Accepted
                    && item.input_durable
                    && let (Some(target_sid), Some(user_turn_id)) =
                        (&item.target_session_id, &item.user_turn_id)
                {
                    let target_turn = format!("assistant:{user_turn_id}");
                    self.execute_cancel_session_core(
                        &req.workspace_id,
                        &SessionId(target_sid.clone()),
                        Some(&target_turn),
                        None,
                        None,
                        false,
                    )
                    .await
                    .log_debug_if_err("mcp_orchestration.cancel_operation_target");
                }
            }
        }

        Ok(ok_json(updated.to_snapshot_json()))
    }
}
