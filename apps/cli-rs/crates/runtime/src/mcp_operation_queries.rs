use super::{err_resp, notify_wait_operation, ok_json, sha256_hex};
use crate::DaemonRuntime;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use lody_app::{
    AppResponse, McpOperationCancelRequest, McpOperationGetRequest, McpOperationListRequest,
    McpOrchestrationOutcome, McpStructuredError,
};
use lody_ports::{
    OperationItemRecord, OperationItemStatus, OperationState, PortError, PortErrorKind, PortResult,
    SessionId, StoredOperationRecord, VerifiedPrincipal,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Value, json};

const BATCH_PAGE_BYTES: usize = 128 * 1024;
const BATCH_MAX_LIMIT: usize = 50;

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
        let (uid, _data_plane, _metas, _raw, _active_tid, _depth) = match self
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

        if let Some(ref raw_batch_id) = req.batch_id {
            return self.mcp_operation_batch(&uid.0, &req, raw_batch_id).await;
        }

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
        let (_requester_uid, data_plane, metas, _raw, _active_tid, _depth) = match self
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
                notify_wait_operation(&req.invoking_session_id.0, op_id);
                if did_cancel && !updated.items.iter().any(|item| item.standalone) {
                    self.wake_workspace_supervisor(&req.workspace_id);
                }
            }
            (before, updated, did_cancel)
        };

        if did_cancel && before.state == OperationState::Active {
            let local_machine_id = self.deps.machine_id.0.as_str();
            for item in &before.items {
                if item.status == OperationItemStatus::Accepted
                    && item.input_durable
                    && let (Some(target_sid), Some(user_turn_id)) =
                        (&item.target_session_id, &item.user_turn_id)
                {
                    let target_machine_id = metas
                        .get(target_sid)
                        .map(|m| m.machine_id.as_str())
                        .or_else(|| {
                            data_plane
                                .read_session_meta_entry(&req.workspace_id, target_sid)
                                .ok()
                                .flatten()
                                .map(|m| {
                                    if m.machine_id == local_machine_id {
                                        local_machine_id
                                    } else {
                                        ""
                                    }
                                })
                        });
                    let is_remote = metas.get(target_sid).is_some_and(|m| {
                        !m.machine_id.is_empty() && m.machine_id != local_machine_id
                    }) || target_machine_id == Some("");

                    if is_remote {
                        if let Err(err) = self
                            .dispatch_remote_session_cancel_signal(
                                &req.workspace_id,
                                target_sid,
                                user_turn_id,
                            )
                            .await
                        {
                            Err::<(), _>(PortError::new(
                                PortErrorKind::Unavailable,
                                format!("{}: {}", err.code, err.message),
                            ))
                            .log_warn_if_err("mcp_orchestration.cancel_operation_remote_target");
                        }
                    } else {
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
        }

        Ok(ok_json(updated.to_snapshot_json()))
    }

    async fn mcp_operation_batch(
        &self,
        requester_uid: &str,
        req: &McpOperationListRequest,
        raw_batch_id: &str,
    ) -> PortResult<AppResponse> {
        let batch_id = raw_batch_id.trim();
        if batch_id.is_empty() || !super::is_valid_operation_id(batch_id) {
            return Ok(err_resp(
                "INVALID_INPUT",
                "batchId must be a valid non-empty identifier",
                false,
            ));
        }
        let limit = match req.limit {
            None => 20,
            Some(n) if (1..=BATCH_MAX_LIMIT).contains(&n) => n,
            Some(_) => {
                return Ok(err_resp(
                    "INVALID_INPUT",
                    format!("limit must be an integer between 1 and {BATCH_MAX_LIMIT}"),
                    false,
                ));
            }
        };

        let scope_digest = sha256_hex(&format!(
            "{}:{}:{}:{}",
            req.workspace_id.0, req.invoking_session_id.0, requester_uid, batch_id
        ));
        let (after_seq, char_offset) = match req
            .cursor
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None => (0u32, 0usize),
            Some(raw_cursor) => match decode_batch_cursor(raw_cursor, &scope_digest) {
                Ok(parsed) => parsed,
                Err(err) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            },
        };

        let deps = std::sync::Arc::clone(&self.deps);
        let ws_id = req.workspace_id.0.clone();
        let req_sid = req.invoking_session_id.0.clone();
        let uid = requester_uid.to_string();
        let bid = batch_id.to_string();
        let now_ms = self.deps.clock.now_epoch_ms().as_i64();

        let found_op =
            tokio::task::spawn_blocking(move || -> PortResult<Option<StoredOperationRecord>> {
                deps.inbox
                    .expire_overdue_operations(now_ms)
                    .log_warn_if_err("mcp_orchestration.batch_expire_overdue");
                let mut cursor: Option<String> = None;
                loop {
                    let (page, next) = deps.inbox.list_operations_for_requester(
                        &req_sid,
                        None,
                        100,
                        cursor.as_deref(),
                    )?;
                    for op in page {
                        if op.workspace_id == ws_id
                            && op.requester_user_id == uid
                            && (op.operation_id == bid
                                || extract_batch_id_from_frozen(&op.frozen_config_json).as_deref()
                                    == Some(bid.as_str()))
                        {
                            return Ok(Some(op));
                        }
                    }
                    match next {
                        Some(nc) => cursor = Some(nc),
                        None => return Ok(None),
                    }
                }
            })
            .await
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))??;

        let Some(op) = found_op else {
            return Ok(err_resp(
                "BATCH_NOT_FOUND",
                format!("Batch '{batch_id}' not found"),
                false,
            ));
        };

        let total = op.items.len();
        let members: Vec<Value> = op
            .items
            .iter()
            .map(|item| build_batch_member(&op, item))
            .collect();

        let min_seq = if char_offset > 0 {
            after_seq
        } else {
            after_seq.saturating_add(1)
        };
        let candidates: Vec<(u32, Value)> = members
            .into_iter()
            .filter_map(|m| {
                let seq = m.get("sequence").and_then(Value::as_u64)? as u32;
                (seq >= min_seq).then_some((seq, m))
            })
            .collect();

        if char_offset > 0 && candidates.first().is_none_or(|(seq, _)| *seq != after_seq) {
            return Ok(err_resp(
                "INVALID_INPUT",
                "Invalid batch content cursor",
                false,
            ));
        }

        let (paged_items, has_more, next_pos) =
            match page_batch_members(&candidates, limit, char_offset) {
                Ok(res) => res,
                Err(err) => {
                    return Ok(AppResponse::McpOrchestration(
                        McpOrchestrationOutcome::Error { error: err },
                    ));
                }
            };

        let batch_state = if op.state == OperationState::Finished {
            "announced"
        } else {
            "pending"
        };

        let mut payload = serde_json::Map::new();
        payload.insert("batchId".to_string(), json!(batch_id));
        payload.insert("total".to_string(), json!(total));
        payload.insert("state".to_string(), json!(batch_state));
        payload.insert("items".to_string(), Value::Array(paged_items));
        payload.insert("hasMore".to_string(), json!(has_more));
        if let Some((next_seq, next_off)) = next_pos {
            let encoded = encode_batch_cursor(&scope_digest, next_seq, next_off);
            payload.insert("nextCursor".to_string(), json!(encoded));
        }
        Ok(ok_json(Value::Object(payload)))
    }
}

fn extract_batch_id_from_frozen(raw: &str) -> Option<String> {
    let v: Value = serde_json::from_str(raw).ok()?;
    v.get("batchId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn build_batch_member(op: &StoredOperationRecord, item: &OperationItemRecord) -> Value {
    let sequence = item.index.saturating_add(1);
    let completion = json!({
        "type": "result",
        "value": {
            "items": [item.to_public_json()],
        }
    });
    json!({
        "sequence": sequence,
        "operationId": op.operation_id,
        "itemKey": item.key,
        "completion": completion,
    })
}

type BatchPageResult = (Vec<Value>, bool, Option<(u32, usize)>);

fn page_batch_members(
    candidates: &[(u32, Value)],
    limit: usize,
    offset: usize,
) -> Result<BatchPageResult, McpStructuredError> {
    let mut items = Vec::new();
    let mut bytes = 2048usize;
    let mut next: Option<(u32, usize)> = None;

    for (seq, member) in candidates.iter().take(limit) {
        let serialized = serde_json::to_string(member).unwrap_or_else(|_| "{}".to_string());
        let size = serialized.len();
        if offset == 0 && bytes + size < BATCH_PAGE_BYTES {
            items.push(member.clone());
            bytes += size;
            next = Some((*seq, 0));
            continue;
        }
        if !items.is_empty() {
            break;
        }
        let utf16_units: Vec<u16> = serialized.encode_utf16().collect();
        if offset >= utf16_units.len() {
            return Err(McpStructuredError::new(
                "INVALID_INPUT",
                "Invalid batch content cursor",
                false,
            ));
        }
        let max_units = ((BATCH_PAGE_BYTES.saturating_sub(bytes)) / 8).max(1);
        let mut count = (utf16_units.len() - offset).min(max_units);
        if offset + count < utf16_units.len()
            && (0xD800..=0xDBFF).contains(&utf16_units[offset + count - 1])
        {
            count = count.saturating_sub(1).max(1);
        }
        let chunk = String::from_utf16_lossy(&utf16_units[offset..offset + count]);
        let next_off = if offset + count < utf16_units.len() {
            offset + count
        } else {
            0
        };
        let op_id = member
            .get("operationId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        items.push(json!({
            "sequence": seq,
            "operationId": op_id,
            "encoding": "member-json",
            "offset": offset,
            "totalChars": utf16_units.len(),
            "jsonChunk": chunk,
        }));
        next = Some((*seq, next_off));
        break;
    }

    let fragmented_incomplete = items.last().is_some_and(|last| {
        last.get("encoding").and_then(Value::as_str) == Some("member-json")
            && next.is_some_and(|(_, off)| off > 0)
    });
    let has_more = candidates.len() > items.len() || fragmented_incomplete;
    let out_next = if has_more { next } else { None };
    Ok((items, has_more, out_next))
}

fn encode_batch_cursor(scope_digest: &str, after: u32, offset: usize) -> String {
    let payload = json!({
        "s": scope_digest,
        "a": after,
        "o": offset,
    });
    URL_SAFE_NO_PAD.encode(payload.to_string().as_bytes())
}

fn decode_batch_cursor(
    raw: &str,
    expected_scope: &str,
) -> Result<(u32, usize), McpStructuredError> {
    let decoded = URL_SAFE_NO_PAD
        .decode(raw.as_bytes())
        .map_err(|_| McpStructuredError::new("INVALID_INPUT", "Invalid batch cursor", false))?;
    let val: Value = serde_json::from_slice(&decoded)
        .map_err(|_| McpStructuredError::new("INVALID_INPUT", "Invalid batch cursor", false))?;
    if val.get("s").and_then(Value::as_str) != Some(expected_scope) {
        return Err(McpStructuredError::new(
            "INVALID_INPUT",
            "Batch cursor does not match the requested batchId/scope",
            false,
        ));
    }
    let after = val
        .get("a")
        .and_then(Value::as_u64)
        .and_then(|n| u32::try_from(n).ok())
        .ok_or_else(|| McpStructuredError::new("INVALID_INPUT", "Invalid batch cursor", false))?;
    let offset = val
        .get("o")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .ok_or_else(|| McpStructuredError::new("INVALID_INPUT", "Invalid batch cursor", false))?;
    Ok((after, offset))
}
