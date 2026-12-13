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
        self.deps
            .inbox
            .expire_overdue_operations(now_ms)
            .log_warn_if_err("mcp_orchestration.expire_overdue");
        self.sync_held_delegated_operation_watches();

        let Some(mut op) = self
            .deps
            .inbox
            .get_operation_for_requester(&req.invoking_session_id.0, op_id)?
        else {
            return Ok(err_resp(
                "OPERATION_NOT_FOUND",
                format!("Operation '{op_id}' not found"),
                false,
            ));
        };

        if op.state == OperationState::Active {
            op = self.recover_or_sync_operation_on_get(op).await;
        }
        self.sync_held_delegated_operation_watches();

        if op.state == OperationState::Finished {
            self.deps
                .inbox
                .acknowledge_operation_receipt(&req.invoking_session_id.0, op_id, now_ms)
                .log_warn_if_err("mcp_orchestration.ack_get");
        }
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
        self.deps
            .inbox
            .expire_overdue_operations(now_ms)
            .log_warn_if_err("mcp_orchestration.expire_overdue");
        self.sync_held_delegated_operation_watches();

        let (ops, next_cursor) = self.deps.inbox.list_operations_for_requester(
            &req.invoking_session_id.0,
            state_filter,
            limit,
            req.cursor.as_deref(),
        )?;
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
            let Some(before) = self
                .deps
                .inbox
                .get_operation_for_requester(&req.invoking_session_id.0, op_id)?
            else {
                return Ok(err_resp(
                    "OPERATION_NOT_FOUND",
                    format!("Operation '{op_id}' not found"),
                    false,
                ));
            };
            let Some((updated, did_cancel)) = self.deps.inbox.cancel_operation_for_requester(
                &req.invoking_session_id.0,
                op_id,
                now_ms,
            )?
            else {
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
