//! Plaintext cloud canonical workspace lifecycle and turn control on [`DesktopWindow`].
//!
//! Keeps encrypted cloud workspaces fenced behind `CapabilityUnavailable` (`Unsupported`)
//! until dedicated E2EE canonical cutover is verified, while reusing the existing
//! `DesktopWindow` workspace access, entitlement, Roost write/guide, receipt, and cancel paths.

use super::{
    DesktopWindow,
    access::{SessionAccess, WorkspaceAccessMode},
};
use crate::owed_dispatch::{has_pending_owed_publish_for_input, load_pending_create_row_for_input};
use crate::rooms::{session_doc, session_doc_id, session_roost_id};
use crate::rpc::{
    best_effort_feature_rpc,
    guide_steer::send_roost_guide_turn,
    load_meta_docs_cas_with_client, load_session_meta_fields_cas, now_epoch_ms, now_iso,
    read_machine_rows, read_session_doc_root,
    roost_access::{
        assert_roost_write_allowed, is_roost_session, machine_fields_from_rows,
        read_session_doc_root_strict,
    },
    roost_mq::handle_roost_manage_message_queue,
    roost_ops::{
        ROOST_RECOVERY_PULL_TIMEOUT_MS, RoostUserTurnLookup, lookup_roost_user_turn,
        room_has_pending_outbox_or_block,
    },
    roost_steer::mq_item_matches_explicit_id,
    roost_upload_confirm::confirm_room_upload_bounded,
    roost_write::{
        ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostSendTurnContext, meta_fields_mark_turn_retired,
        send_roost_direct_turn, send_roost_direct_turn_interrupting,
    },
    trimmed_str,
    turns_helpers::{
        meta_fields_retire_retry_input, meta_steer_turn_status, pause_unpaused_mq_items_doc_cas,
    },
};
use lody_mobile_projection::{
    ClearableString, ManageMessageQueueParams, ManageMessageQueueResult,
    ManageMessageQueueResultState, MessageQuoteInput, RetryPendingInputState as OwnedInputState,
    SendTurnResult, build_queue_task_preview,
    session_input::{Receipt as OwnedReceipt, host_queue},
    validate_uuid_like,
};
use lody_ports::data_plane::{LocalDraftChange, LocalDraftEdit};
use lody_ports::input_queue::{QueueBody, QueueCommand, QueueRequest};
use lody_ports::{
    EntitlementStatus, PlatformCapability, PortError, PortErrorKind, PortResult, SessionId, UserId,
    WorkspaceId, WorkspaceSecurityMode, names_local_workspace,
};
use loro_repo_client::ReadMode;
use loro_repo_client::loro_repo_types::RoomKey;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;

const CLOUD_QUEUE_EDIT_LEASE_MS: u64 = 5 * 60 * 1000;

/// Canonical submit mode supported on plaintext cloud Roost conversations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlaintextCloudSubmitMode {
    Send,
    Queue,
    Steer { expected_turn_id: String },
    InterruptAndSend { expected_turn_id: String },
}

/// Receipt verdict for a plaintext cloud Roost user turn lookup.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaintextCloudReceipt {
    Accepted,
    Unknown,
}

fn forbidden(msg: &str) -> PortError {
    PortError::new(PortErrorKind::Forbidden, msg)
}

fn unsupported(msg: &str) -> PortError {
    PortError::new(PortErrorKind::CapabilityUnavailable, msg)
}

/// Maps internal cloud submit/write `PortError` reasons to safe, user-facing messages
/// without leaking internal paths or backend details.
pub fn user_facing_cloud_input_error(err: &PortError) -> Option<&'static str> {
    let lower = err.message.to_ascii_lowercase();
    if lower.contains("entitlement does not allow send")
        || lower.contains("entitlement token is not valid")
        || lower.contains("quota")
    {
        return Some(
            "Your workspace plan or billing status does not allow sending messages right now.",
        );
    }
    if lower.contains("read only")
        || lower.contains("read_only")
        || lower.contains("read-only")
        || lower.contains("write permission")
        || lower.contains("native_doc_write_denied")
    {
        return Some("You have read-only access in this workspace and cannot send messages.");
    }
    if lower.contains("archived") {
        return Some("This conversation is archived and cannot receive new messages.");
    }
    if err.kind == PortErrorKind::NotFound
        || lower.contains("not_found")
        || lower.contains("not found")
        || lower.contains("deleted")
    {
        return Some("This conversation was deleted or is no longer available.");
    }
    None
}

fn entitlement_allows_send(status: EntitlementStatus) -> bool {
    matches!(
        status,
        EntitlementStatus::Active
            | EntitlementStatus::GracePeriod {
                remaining_secs: 1..,
                ..
            }
    )
}

fn active_processing_turn(fields: &BTreeMap<String, Value>) -> Option<&str> {
    ["processingUserMsgId", "processingOwnedInputId"]
        .into_iter()
        .find_map(|key| {
            fields.get(key)?.as_str().filter(|id| {
                !id.is_empty()
                    && id.len() <= 256
                    && id.trim() == *id
                    && *id != "cancel-active"
                    && !id.chars().any(char::is_control)
                    && !meta_fields_mark_turn_retired(fields, id)
            })
        })
}

fn session_cancel_params(
    session_id: &str,
    turn_id: &str,
    cancel_id: &str,
    pause_inbox: bool,
) -> Value {
    // Plaintext `session/cancel` is strict on Node CLI (`local-machine-rpc.ts`):
    // it carries no `userId` field (the owner derives identity from auth).
    json!({
        "sessionId": session_id,
        "turnId": turn_id,
        "cancelId": cancel_id,
        "pauseInbox": pause_inbox,
    })
}

fn has_local_only_input_blocks(input_config: &Value) -> bool {
    input_config
        .get("inputBlocks")
        .and_then(Value::as_array)
        .is_some_and(|blocks| {
            blocks.iter().any(|b| {
                let kind = b.get("type").and_then(Value::as_str);
                kind == Some("local_attachment")
                    || (matches!(kind, Some("image" | "file"))
                        && b.get("transport").and_then(Value::as_str) == Some("local"))
            })
        })
}

fn should_use_owned_queue_enqueue(
    existing_root: Option<&Value>,
    input_config: &Value,
    owner_matches: bool,
    machine_supports_queue_ops: bool,
) -> bool {
    if let Some(root) = existing_root
        && host_queue(root).next().is_some()
    {
        return true;
    }
    if !owner_matches || !machine_supports_queue_ops || has_local_only_input_blocks(input_config) {
        return false;
    }
    if let Some(root) = existing_root
        && root
            .get("mq")
            .and_then(Value::as_array)
            .is_some_and(|mq| !mq.is_empty())
    {
        return false;
    }
    true
}

async fn machine_supports_session_queue_operations(
    runtime: &crate::runtime::LodyClientRuntime,
    ws: &WorkspaceId,
    machine_id: &str,
) -> bool {
    let local = read_machine_rows(runtime, ws, machine_id)
        .await
        .and_then(|r| machine_fields_from_rows(&r, machine_id));
    let caps = if let Some(caps) = local.as_ref().and_then(|f| f.get("protocolCapabilities")) {
        Some(caps.clone())
    } else {
        let machine_doc_id = format!("machine-{machine_id}");
        load_meta_docs_cas_with_client(runtime.repo_client(), ws, &[&machine_doc_id])
            .await
            .ok()
            .and_then(|(_, rows)| {
                machine_fields_from_rows(&rows, machine_id)
                    .and_then(|f| f.get("protocolCapabilities").cloned())
            })
    };
    caps.and_then(|c| c.get("sessionQueueOperations").cloned())
        .and_then(|v| v.as_u64())
        .is_some_and(|v| (1..=9_007_199_254_740_991).contains(&v))
}

fn map_queue_enqueue_rpc_error(input_id: &str, err: PortError) -> PortResult<SendTurnResult> {
    match err.kind {
        PortErrorKind::Forbidden | PortErrorKind::InvalidInput => Err(err),
        PortErrorKind::Timeout if err.message == "rpc_pre_send_timeout" => {
            Err(PortError::new(PortErrorKind::Unavailable, err.message))
        }
        PortErrorKind::Unavailable
            if matches!(
                err.message.as_str(),
                "rpc_unavailable" | "machine_unavailable" | "machine_offline"
            ) =>
        {
            Err(err)
        }
        _ => Ok(SendTurnResult::Unknown {
            id: input_id.to_owned(),
            reason: Some("queue_operation_unconfirmed".to_owned()),
        }),
    }
}

fn parse_queue_enqueue_reply(sid: &str, input_id: &str, reply: &Value) -> SendTurnResult {
    let envelope_ok = reply["type"] == "session/queue-operation_response"
        && reply["sessionId"] == sid
        && reply["receipt"].is_object();
    if envelope_ok {
        let receipt = &reply["receipt"];
        if receipt["state"] == "accepted" {
            return SendTurnResult::Queued {
                id: input_id.to_owned(),
                revision_id: receipt["revisionId"].as_str().map(ToOwned::to_owned),
            };
        }
        if receipt["state"] == "rejected" {
            return SendTurnResult::NotSent {
                id: Some(input_id.to_owned()),
                reason: receipt["outcome"]
                    .as_str()
                    .unwrap_or("queue_rejected")
                    .to_owned(),
            };
        }
    }
    SendTurnResult::Unknown {
        id: input_id.to_owned(),
        reason: Some("queue_operation_unconfirmed".to_owned()),
    }
}

/// Matches the recorded user turn id against a requested id, which the desktop
/// sends as the assistant entry id (`assistant-<id>` or `assistant:<id>`).
fn is_active_turn(active_user_turn_id: &str, requested_turn_id: &str) -> bool {
    requested_turn_id == active_user_turn_id
        || requested_turn_id
            .strip_prefix("assistant-")
            .or_else(|| requested_turn_id.strip_prefix("assistant:"))
            == Some(active_user_turn_id)
}

fn target_machine_from_meta(fields: &BTreeMap<String, Value>) -> PortResult<&str> {
    fields
        .get("machineId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|m| !m.is_empty() && !m.chars().any(char::is_control))
        .ok_or_else(|| forbidden("cloud session missing machineId"))
}

fn ensure_target_machine(
    fields: &BTreeMap<String, Value>,
    expected_machine_id: Option<&str>,
) -> PortResult<String> {
    let actual = target_machine_from_meta(fields)?.to_owned();
    if let Some(expected) = expected_machine_id
        && actual != expected.trim()
    {
        return Err(forbidden("cloud session target machine mismatch"));
    }
    Ok(actual)
}

fn map_mq_result_bool(raw: Value) -> PortResult<bool> {
    let parsed: ManageMessageQueueResult = serde_json::from_value(raw).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("invalid queue result: {err}"),
        )
    })?;
    match parsed.state {
        ManageMessageQueueResultState::Ok => Ok(true),
        ManageMessageQueueResultState::Gone => Ok(false),
        ManageMessageQueueResultState::Rejected => {
            let reason = parsed.reason.unwrap_or_else(|| "queue_rejected".to_owned());
            let kind = match reason.as_str() {
                "workspace_read_only" | "forbidden" | "unauthorized" => PortErrorKind::Forbidden,
                "invalid_order" | "invalid_queue" | "invalid_message" | "empty_message"
                | "invalid_attachment" | "session_archived" => PortErrorKind::InvalidInput,
                "role_unavailable" | "message_not_queued" => PortErrorKind::Conflict,
                _ => PortErrorKind::Conflict,
            };
            Err(PortError::new(kind, reason))
        }
        ManageMessageQueueResultState::Unknown => Err(PortError::new(
            PortErrorKind::Unavailable,
            parsed
                .reason
                .unwrap_or_else(|| "queue_outcome_unknown".to_owned()),
        )),
    }
}

fn cloud_queue_item_version(row: &Value) -> String {
    let payload = json!({
        "task": row.get("task").cloned().unwrap_or(Value::Null),
        "acpSessionConfig": row.get("acpSessionConfig").cloned().unwrap_or(Value::Null),
        "paused": row.get("paused").and_then(Value::as_bool) == Some(true),
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    hex::encode(Sha256::digest(&bytes))
}

fn cloud_queue_row_text(row: &Value) -> String {
    row.pointer("/acpSessionConfig/prompt")
        .and_then(Value::as_str)
        .or_else(|| row.get("task").and_then(Value::as_str))
        .unwrap_or("")
        .to_owned()
}

fn cloud_queue_row_has_media(row: &Value) -> bool {
    row.pointer("/acpSessionConfig/inputBlocks")
        .and_then(Value::as_array)
        .is_some_and(|blocks| {
            blocks.iter().any(|b| {
                matches!(
                    b.get("type").and_then(Value::as_str),
                    Some("image" | "file" | "local_attachment")
                )
            })
        })
}

fn cloud_queue_row_has_quotes(row: &Value) -> bool {
    row.pointer("/acpSessionConfig/inputBlocks")
        .and_then(Value::as_array)
        .is_some_and(|blocks| {
            blocks.iter().any(|b| {
                b.get("spans")
                    .and_then(Value::as_array)
                    .is_some_and(|spans| {
                        spans
                            .iter()
                            .any(|s| s.get("kind").and_then(Value::as_str) == Some("message_quote"))
                    })
            })
        })
}

fn cloud_queue_row_matches(row: &Value, queue_item_id: &str, input_id: &str) -> bool {
    let matches_cid = mq_item_matches_explicit_id(row, queue_item_id);
    let matches_input = mq_item_matches_explicit_id(row, input_id);
    matches_cid && matches_input
}

fn cloud_queue_row_owner_matches(row: &Value, user_id: &str) -> bool {
    let owner = row.get("userId").and_then(Value::as_str).unwrap_or("");
    let author_ok = row
        .get("author")
        .is_none_or(|a| a.is_null() || a.get("kind").and_then(Value::as_str) == Some("human"));
    let derived_ok = row.get("derivedFrom").is_none_or(Value::is_null);
    owner == user_id && author_ok && derived_ok
}

fn ensure_writable_roost_meta(fields: &BTreeMap<String, Value>) -> PortResult<()> {
    if !is_roost_session(fields) {
        return Err(forbidden("cloud canonical submit requires roost session"));
    }
    if fields.get("isDeleted").is_some_and(|v| v != false)
        || fields.get("deleted").is_some_and(|v| v != false)
    {
        return Err(forbidden("cloud session deleted"));
    }
    if fields.get("isArchived").is_some_and(|v| v == true) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "cloud session archived",
        ));
    }
    Ok(())
}

impl DesktopWindow {
    /// Authenticates and opens a plaintext cloud workspace for canonical `Host` views and input.
    ///
    /// Returns `CapabilityUnavailable` (`Unsupported`) for encrypted cloud workspaces or
    /// non-cloud profiles so callers stay on their existing E2EE / legacy paths.
    pub async fn next_plaintext_cloud_open(
        self: &Arc<Self>,
        ws: &WorkspaceId,
    ) -> PortResult<UserId> {
        if names_local_workspace(&ws.0) {
            return Err(forbidden("local workspace cannot open via cloud path"));
        }
        let runtime = self.runtime();
        let backend = runtime.control_backend();
        if self.closed_token().is_cancelled()
            || !backend.profile().supports(PlatformCapability::CloudSync)
        {
            return Err(unsupported("cloud sync unavailable"));
        }
        if runtime.read_only_offline() || runtime.is_workspace_receive_halted(ws) {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud workspace offline",
            ));
        }
        let user = backend
            .auth_and_access()
            .current_user_id()
            .await?
            .filter(|u| !u.0.trim().is_empty() && !u.0.starts_with("local:"))
            .ok_or_else(|| forbidden("cloud user not authenticated"))?;
        self.access.reconcile_account(Some(&user.0));

        if self.next_cloud_mode(ws) == WorkspaceSecurityMode::Unknown {
            runtime.e2ee_engine().resolve_unknown_mode(ws).await?;
        }
        match self.next_cloud_mode(ws) {
            WorkspaceSecurityMode::Plaintext => {}
            WorkspaceSecurityMode::Encrypted { .. } => {
                return Err(unsupported("encrypted cloud canonical unsupported"));
            }
            WorkspaceSecurityMode::Unknown => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "cloud workspace mode unresolved",
                ));
            }
        }
        match self.resolve_workspace_access_mode(ws).await? {
            WorkspaceAccessMode::PlaintextCloud { account_id, .. } if account_id == user.0 => {}
            _ => return Err(forbidden("cloud plaintext workspace access denied")),
        }

        runtime.ensure_workspace_connected(ws, None).await?;
        self.execute("available", json!({ "workspaceId": ws.0 }))
            .await?;
        if !runtime.verified_plain_workspace(ws) || !runtime.is_workspace_connected(ws) {
            return Err(forbidden("cloud plaintext workspace not attached"));
        }
        Ok(user)
    }

    /// Re-verifies that an already attached plaintext cloud workspace still matches
    /// the authenticated user and plaintext mode.
    pub async fn next_plaintext_cloud_verify(
        &self,
        ws: &WorkspaceId,
        expected_user: &UserId,
    ) -> PortResult<()> {
        if self.closed_token().is_cancelled() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "desktop window closed",
            ));
        }
        let runtime = self.runtime();
        let backend = runtime.control_backend();
        if !backend.profile().supports(PlatformCapability::CloudSync)
            || runtime.read_only_offline()
            || runtime.is_workspace_receive_halted(ws)
            || !runtime.verified_plain_workspace(ws)
            || !runtime.is_workspace_connected(ws)
        {
            return Err(forbidden("cloud plaintext workspace no longer verified"));
        }
        self.require_attached(ws)?;
        let current = backend.auth_and_access().current_user_id().await?;
        if current.as_ref() != Some(expected_user) {
            return Err(forbidden("cloud user identity changed"));
        }
        Ok(())
    }

    /// Refreshes the cached read-only state from the live workspace role. A lookup
    /// that fails or returns nothing leaves the last known state in place.
    async fn refresh_cloud_write_role(&self, ws: &WorkspaceId, user: &UserId) {
        let runtime = self.runtime();
        let Ok(Some(role)) = runtime
            .control_backend()
            .auth_and_access()
            .fetch_ordinary_workspace_role(ws, user)
            .await
        else {
            return;
        };
        match role.trim().to_ascii_lowercase().as_str() {
            "guest" | "viewer" => runtime.set_workspace_read_only_for(ws, true),
            "owner" | "admin" | "member" => runtime.set_workspace_read_only_for(ws, false),
            _ => {}
        }
    }

    async fn check_cloud_entitlement(&self, ws: &WorkspaceId, user: &UserId) -> PortResult<()> {
        let runtime = self.runtime();
        let backend = runtime.control_backend();
        if !backend.profile().supports(PlatformCapability::Billing) {
            return Ok(());
        }
        let entitlement = backend
            .entitlement()
            .ok_or_else(|| PortError::new(PortErrorKind::Unavailable, "entitlement unavailable"))?;
        let status = entitlement.workspace_entitlement(ws).await?;
        if !entitlement_allows_send(status) {
            return Err(forbidden("workspace entitlement does not allow send"));
        }
        self.next_plaintext_cloud_verify(ws, user).await
    }

    /// Submits a canonical `input/submit` (`Send` or `Steer`) to a plaintext cloud Roost session
    /// using the authoritative `lody-client` Roost write/dispatch path.
    #[allow(clippy::too_many_arguments)]
    pub async fn next_plaintext_cloud_submit(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
        expected_machine_id: Option<&str>,
        input_id: &str,
        mode: PlaintextCloudSubmitMode,
        composed_text: &str,
        input_config: Value,
    ) -> PortResult<SendTurnResult> {
        let has_non_text_block = input_config
            .get("inputBlocks")
            .and_then(Value::as_array)
            .is_some_and(|blocks| {
                blocks
                    .iter()
                    .any(|b| b.get("type").and_then(Value::as_str) != Some("text"))
            });
        if !validate_uuid_like(input_id) || (composed_text.trim().is_empty() && !has_non_text_block)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid cloud canonical input",
            ));
        }
        if let PlaintextCloudSubmitMode::InterruptAndSend {
            ref expected_turn_id,
        }
        | PlaintextCloudSubmitMode::Steer {
            ref expected_turn_id,
        } = mode
            && (expected_turn_id.trim().is_empty()
                || expected_turn_id.len() > 256
                || expected_turn_id == input_id)
        {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid expected_turn_id",
            ));
        }
        self.next_plaintext_cloud_verify(ws, user).await?;
        let ((), entitlement) = tokio::join!(
            self.refresh_cloud_write_role(ws, user),
            self.check_cloud_entitlement(ws, user),
        );
        let runtime = self.runtime();
        if runtime.workspace_read_only_for(ws) {
            return Err(forbidden("cloud workspace read only"));
        }
        self.authorize_workspace_write(ws).await?;
        self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Write)
            .await?;
        entitlement?;

        let (_, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        ensure_writable_roost_meta(&fields)?;
        let target_machine_id = ensure_target_machine(&fields, expected_machine_id)?;
        assert_roost_write_allowed(runtime, ws, &fields, None).await?;

        let (ns, catalog, sessions) = runtime.connected_write_context(ws, &user.0).await?;
        if !sessions.is_remote_configured() || sessions.is_workspace_receive_halted() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud write remote unavailable",
            ));
        }
        let doc = session_doc(&ns, sid);
        let now_ms = now_epoch_ms(runtime);
        let iso = now_iso(now_ms);
        let ctx = RoostSendTurnContext {
            runtime,
            ws,
            ns: &ns,
            sid,
            doc: &doc,
            catalog_coord: &catalog,
            session_coord: &sessions,
            meta_fields: &fields,
            target_machine_id: &target_machine_id,
            turn_id: input_id.to_owned(),
            user_id: &user.0,
            now_ms,
            iso: &iso,
            composed_text,
            input_config: &input_config,
            e2ee_intent: None,
            background_task_id: None,
        };
        match mode {
            PlaintextCloudSubmitMode::Send => Box::pin(send_roost_direct_turn(ctx)).await,
            PlaintextCloudSubmitMode::Queue => {
                let attachments: Vec<Value> = input_config
                    .get("inputBlocks")
                    .and_then(Value::as_array)
                    .map(|blocks| {
                        blocks
                            .iter()
                            .filter(|b| b.get("type").and_then(Value::as_str) != Some("text"))
                            .cloned()
                            .collect()
                    })
                    .unwrap_or_default();
                let task_preview = build_queue_task_preview(composed_text, &attachments);
                let existing_root = read_session_doc_root(&doc, ReadMode::LocalOnly)
                    .await
                    .ok()
                    .map(|(_, root)| root);
                let owner_matches =
                    fields.get("userId").and_then(Value::as_str) == Some(user.0.as_str());
                let machine_supports_queue_ops = if existing_root
                    .as_ref()
                    .is_some_and(|r| host_queue(r).next().is_some())
                {
                    true
                } else {
                    machine_supports_session_queue_operations(runtime, ws, &target_machine_id).await
                };
                if should_use_owned_queue_enqueue(
                    existing_root.as_ref(),
                    &input_config,
                    owner_matches,
                    machine_supports_queue_ops,
                ) {
                    let req = QueueRequest {
                        session_id: sid.0.clone(),
                        machine_id: target_machine_id.clone(),
                        user_id: user.0.clone(),
                        operation_id: format!("enqueue:{input_id}"),
                        command: QueueCommand::Enqueue {
                            input_id: input_id.to_owned(),
                            body: QueueBody {
                                task: task_preview.clone(),
                                acp_session_config: input_config.clone(),
                                user_name: None,
                            },
                        },
                    };
                    let rpc_params = serde_json::to_value(&req)
                        .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?;
                    return match best_effort_feature_rpc(
                        runtime,
                        ws,
                        &target_machine_id,
                        "session/queue-operation",
                        rpc_params,
                    )
                    .await
                    {
                        Ok(reply) => {
                            let res = parse_queue_enqueue_reply(&sid.0, input_id, &reply);
                            if matches!(res, SendTurnResult::Queued { .. }) {
                                drop(sessions.refresh_session(sid, false, true).await);
                            }
                            Ok(res)
                        }
                        Err(err) => map_queue_enqueue_rpc_error(input_id, err),
                    };
                }
                let mq_item = json!({
                    "userTurnId": input_id,
                    "operationId": format!("queue:{input_id}"),
                    "task": task_preview,
                    "timestamp": iso,
                    "userId": user.0,
                    "acpSessionConfig": input_config,
                });
                let sealed = Box::pin(crate::rpc::post_seal::prepare_roost_queued_send(
                    runtime,
                    ws,
                    &ns,
                    sid,
                    &doc,
                    &catalog,
                    &sessions,
                    input_id.to_owned(),
                    &user.0,
                    &mq_item,
                    now_ms,
                ))
                .await?;
                Ok(Box::pin(crate::rpc::post_seal::finish_roost_queued_send(sealed)).await)
            }
            PlaintextCloudSubmitMode::Steer { expected_turn_id } => {
                Box::pin(send_roost_guide_turn(ctx, &expected_turn_id)).await
            }
            PlaintextCloudSubmitMode::InterruptAndSend { expected_turn_id } => {
                if !active_processing_turn(&fields)
                    .is_some_and(|active| is_active_turn(active, expected_turn_id.as_str()))
                {
                    return Ok(SendTurnResult::NotSent {
                        id: Some(input_id.to_owned()),
                        reason: "stale_turn".to_owned(),
                    });
                }
                Box::pin(send_roost_direct_turn_interrupting(ctx, &expected_turn_id)).await
            }
        }
    }

    /// Stops an active turn on a plaintext cloud Roost session via `session/cancel`.
    /// Returns `Ok(true)` if the cancel RPC confirmed cancellation, `Ok(false)` if stale/no-op.
    #[allow(clippy::too_many_arguments)]
    pub async fn next_plaintext_cloud_stop(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
        expected_machine_id: Option<&str>,
        expected_turn_id: &str,
    ) -> PortResult<bool> {
        if expected_turn_id.trim().is_empty() || expected_turn_id.len() > 256 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid expected_turn_id",
            ));
        }
        self.next_plaintext_cloud_verify(ws, user).await?;
        self.authorize_workspace_write(ws).await?;
        self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Write)
            .await?;

        let runtime = self.runtime();
        let (_, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        ensure_writable_roost_meta(&fields)?;
        let target_machine_id = ensure_target_machine(&fields, expected_machine_id)?;
        if !active_processing_turn(&fields)
            .is_some_and(|active| is_active_turn(active, expected_turn_id))
        {
            return Ok(false);
        }
        let request = session_cancel_params(
            &sid.0,
            expected_turn_id,
            &crate::util::random_uuid_v4()?,
            true,
        );
        let result =
            best_effort_feature_rpc(runtime, ws, &target_machine_id, "session/cancel", request)
                .await;
        match result {
            Ok(reply) => {
                let confirmed = reply["type"] == "session/cancel_response"
                    && reply["sessionId"] == sid.0
                    && reply["success"] == true;
                if confirmed {
                    self.pause_plaintext_cloud_mq_after_stop(ws, sid, user)
                        .await;
                }
                Ok(confirmed)
            }
            Err(err) if err.kind == PortErrorKind::Timeout => Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud stop unconfirmed",
            )),
            Err(err) => Err(err),
        }
    }

    /// Marks any unpaused legacy `mq` drafts as `paused = true` after a confirmed cloud Stop,
    /// matching local `LocalQueueOp::PauseAfterStop` and legacy renderer Stop semantics.
    async fn pause_plaintext_cloud_mq_after_stop(
        &self,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
    ) {
        let runtime = self.runtime();
        let Ok((ns, _catalog, sessions)) = runtime.connected_write_context(ws, &user.0).await
        else {
            return;
        };
        if !runtime.read_only_offline() && runtime.namespace_has_remote(ws) {
            drop(read_session_doc_root_strict(runtime, &ns, ws, sid).await);
        }
        let doc = session_doc(&ns, sid);
        match pause_unpaused_mq_items_doc_cas(&doc, ReadMode::LocalOnly).await {
            Ok(Some(updated_doc)) => {
                sessions.set_doc_value_and_flush(sid, updated_doc);
                let doc_room = RoomKey::doc(crate::rooms::session_doc_id(sid));
                drop(
                    confirm_room_upload_bounded(
                        runtime,
                        &ns,
                        ws,
                        sid,
                        &[doc_room],
                        sessions.is_remote_configured(),
                        ROOST_UPLOAD_ACK_TIMEOUT_MS,
                    )
                    .await,
                );
                drop(sessions.refresh_session(sid, false, true).await);
            }
            Ok(None) => {}
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ws.0,
                    session_id = %sid.0,
                    error = %err,
                    "cloud canonical stop could not persist mq pause"
                );
            }
        }
    }

    /// Looks up the authoritative delivery receipt for a user input on a plaintext cloud Roost session.
    pub async fn next_plaintext_cloud_receipt(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
        expected_machine_id: Option<&str>,
        input_id: &str,
    ) -> PortResult<PlaintextCloudReceipt> {
        if input_id.trim().is_empty() || input_id.len() > 256 {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid input_id",
            ));
        }
        self.next_plaintext_cloud_verify(ws, user).await?;
        let runtime = self.runtime();
        let ns = runtime.open_namespace(ws).await?;
        let remote_configured = runtime.workspace_remote_attached(ws);
        match self
            .authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Read)
            .await
        {
            Ok(_) => {}
            Err(err) if err.kind == PortErrorKind::Forbidden => {
                // An unpublished createSession initial turn may have `crt:` locally before `:meta`
                // exists. Pull `:meta` once best-effort in case recovery/daemon already published
                // it; if still absent and owned by this caller, report `Unknown` (never `Accepted`
                // and never a spurious `Forbidden`).
                let meta_missing = load_session_meta_fields_cas(runtime, ws, sid)
                    .await
                    .is_err_and(|e| e.kind == PortErrorKind::NotFound);
                let roost = ns.roost(session_roost_id(ws, sid));
                let own_crt = if meta_missing {
                    load_pending_create_row_for_input(&roost, input_id)
                        .await
                        .ok()
                        .flatten()
                        .filter(|rec| {
                            trimmed_str(rec.meta_fields.get("userId")).as_deref()
                                == Some(user.0.as_str())
                        })
                } else {
                    None
                };
                let Some(crt) = own_crt else {
                    return Err(err);
                };
                ensure_target_machine(&crt.meta_fields, expected_machine_id)?;
                if remote_configured {
                    drop(
                        tokio::time::timeout(
                            std::time::Duration::from_millis(ROOST_RECOVERY_PULL_TIMEOUT_MS),
                            ns.sync_rooms(
                                vec![RoomKey::meta()],
                                Some(crate::runtime::DEFAULT_REMOTE_ID),
                                true,
                            ),
                        )
                        .await,
                    );
                }
                if self
                    .authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Read)
                    .await
                    .is_err()
                {
                    return Ok(PlaintextCloudReceipt::Unknown);
                }
            }
            Err(err) => return Err(err),
        }

        let (_, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        ensure_target_machine(&fields, expected_machine_id)?;
        resolve_cloud_input_receipt(CloudReceiptContext {
            runtime,
            ns: &ns,
            ws,
            sid,
            meta_fields: Some(&fields),
            local_root: None,
            input_id,
            remote_configured,
            encrypted: false,
            pull_remote: remote_configured,
        })
        .await
    }

    /// Runs canonical `queue/{move,withdraw,promote}` against a plaintext cloud Roost session
    /// using the authoritative `roost_mq::handle_roost_manage_message_queue` path.
    #[allow(clippy::too_many_arguments)]
    pub async fn next_plaintext_cloud_queue_change(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
        expected_machine_id: Option<&str>,
        queue_item_id: &str,
        input_id: &str,
        change: LocalDraftChange,
    ) -> PortResult<bool> {
        if queue_item_id.starts_with("qr1:") {
            return Err(unsupported(
                "owned inputQueue item requires session/queue-operation",
            ));
        }
        self.next_plaintext_cloud_verify(ws, user).await?;
        let runtime = self.runtime();
        if runtime.workspace_read_only_for(ws) {
            return Err(forbidden("cloud workspace read only"));
        }
        self.authorize_workspace_write(ws).await?;
        self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Write)
            .await?;

        let (_, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        ensure_writable_roost_meta(&fields)?;
        let target_machine_id = ensure_target_machine(&fields, expected_machine_id)?;
        assert_roost_write_allowed(runtime, ws, &fields, None).await?;

        let (ns, catalog, sessions) = runtime.connected_write_context(ws, &user.0).await?;
        if !sessions.is_remote_configured() || sessions.is_workspace_receive_halted() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud write remote unavailable",
            ));
        }
        let doc = session_doc(&ns, sid);
        let now_ms = now_epoch_ms(runtime);

        let (_, root_val) = match read_session_doc_root_strict(runtime, &ns, ws, sid).await {
            Ok(pair) => pair,
            Err(err) if err.kind == PortErrorKind::NotFound => return Ok(false),
            Err(err) => return Err(err),
        };
        let mq = root_val
            .get("mq")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let Some(row) = mq
            .iter()
            .find(|item| cloud_queue_row_matches(item, queue_item_id, input_id))
        else {
            return Ok(false);
        };
        if !cloud_queue_row_owner_matches(row, &user.0) {
            return Err(forbidden("queue item owner mismatch"));
        }

        let params = match change {
            LocalDraftChange::Withdraw => ManageMessageQueueParams::Remove {
                workspace_id: Some(ws.0.clone()),
                session_id: sid.0.clone(),
                item_id: queue_item_id.to_owned(),
            },
            LocalDraftChange::Move { before } => {
                if before.as_deref() == Some(queue_item_id) {
                    return Err(PortError::new(PortErrorKind::InvalidInput, "invalid_order"));
                }
                let row_key = |item: &Value| -> Option<String> {
                    item.get("$cid")
                        .or_else(|| item.get("userTurnId"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                };
                let mut ordered: Vec<String> = mq.iter().filter_map(row_key).collect();
                let Some(active_pos) = mq
                    .iter()
                    .position(|item| cloud_queue_row_matches(item, queue_item_id, input_id))
                else {
                    return Ok(false);
                };
                let Some(active_id) = row_key(&mq[active_pos]) else {
                    return Ok(false);
                };
                ordered.retain(|id| id != &active_id);
                let insert_at = match before.as_deref() {
                    Some(before_id) => {
                        let Some(target_pos) = ordered.iter().position(|id| id == before_id) else {
                            return Err(PortError::new(
                                PortErrorKind::Conflict,
                                "queue_move_target_missing",
                            ));
                        };
                        target_pos
                    }
                    None => ordered.len(),
                };
                ordered.insert(insert_at, active_id);
                ManageMessageQueueParams::Reorder {
                    workspace_id: Some(ws.0.clone()),
                    session_id: sid.0.clone(),
                    ordered_ids: ordered,
                }
            }
            LocalDraftChange::Send => ManageMessageQueueParams::Send {
                workspace_id: Some(ws.0.clone()),
                session_id: sid.0.clone(),
                machine_id: target_machine_id.clone(),
                item_id: queue_item_id.to_owned(),
                user_id: user.0.clone(),
                user_name: None,
            },
            LocalDraftChange::Promote {
                interrupt_expected_turn_id,
            } => {
                if let Some(expected) = interrupt_expected_turn_id {
                    if !active_processing_turn(&fields)
                        .is_some_and(|active| is_active_turn(active, expected.0.as_str()))
                    {
                        return Ok(false);
                    }
                    let paused = row.get("paused").and_then(Value::as_bool) == Some(true);
                    let cancel_req = session_cancel_params(
                        &sid.0,
                        &expected.0,
                        &crate::util::random_uuid_v4()?,
                        false,
                    );
                    let cancel_reply = best_effort_feature_rpc(
                        runtime,
                        ws,
                        &target_machine_id,
                        "session/cancel",
                        cancel_req,
                    )
                    .await
                    .map_err(|err| {
                        if err.kind == PortErrorKind::Timeout {
                            PortError::new(
                                PortErrorKind::Unavailable,
                                "cloud promote interrupt unconfirmed",
                            )
                        } else {
                            err
                        }
                    })?;
                    let cancelled = cancel_reply["type"] == "session/cancel_response"
                        && cancel_reply["sessionId"] == sid.0
                        && cancel_reply["success"] == true;
                    if !cancelled {
                        return Ok(false);
                    }
                    if !paused {
                        // Stable contract: leave the unpaused head durable so the owner promotes
                        // it under its original id after the cancelled turn exits.
                        return Ok(true);
                    }
                }
                ManageMessageQueueParams::Send {
                    workspace_id: Some(ws.0.clone()),
                    session_id: sid.0.clone(),
                    machine_id: target_machine_id,
                    item_id: queue_item_id.to_owned(),
                    user_id: user.0.clone(),
                    user_name: None,
                }
            }
        };

        let raw = handle_roost_manage_message_queue(
            runtime, ws, &ns, sid, &doc, fields, &catalog, &sessions, &params, now_ms,
        )
        .await?;
        map_mq_result_bool(raw)
    }

    /// Runs canonical `queue/edit` (`start`/`renew`/`save`/`cancel`) against a plaintext cloud
    /// Roost session using `roost_mq::handle_roost_manage_message_queue` and CAS lease checks.
    #[allow(clippy::too_many_arguments)]
    pub async fn next_plaintext_cloud_queue_edit(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        user: &UserId,
        expected_machine_id: Option<&str>,
        queue_item_id: &str,
        input_id: &str,
        edit: LocalDraftEdit,
    ) -> PortResult<Value> {
        if queue_item_id.starts_with("qr1:") {
            return Err(unsupported(
                "owned inputQueue item requires session/queue-operation",
            ));
        }
        self.next_plaintext_cloud_verify(ws, user).await?;
        let runtime = self.runtime();
        if runtime.workspace_read_only_for(ws) {
            return Err(forbidden("cloud workspace read only"));
        }
        self.authorize_workspace_write(ws).await?;
        self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Write)
            .await?;

        let (_, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        ensure_writable_roost_meta(&fields)?;
        ensure_target_machine(&fields, expected_machine_id)?;
        assert_roost_write_allowed(runtime, ws, &fields, None).await?;

        let (ns, catalog, sessions) = runtime.connected_write_context(ws, &user.0).await?;
        if !sessions.is_remote_configured() || sessions.is_workspace_receive_halted() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud write remote unavailable",
            ));
        }
        let doc = session_doc(&ns, sid);
        let now_ms = now_epoch_ms(runtime);

        let (_, root_val) = read_session_doc_root_strict(runtime, &ns, ws, sid).await?;
        let mq = root_val
            .get("mq")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let row = mq
            .iter()
            .find(|item| cloud_queue_row_matches(item, queue_item_id, input_id))
            .ok_or_else(|| PortError::new(PortErrorKind::NotFound, "draft missing"))?;
        if !cloud_queue_row_owner_matches(row, &user.0) {
            return Err(forbidden("queue item owner mismatch"));
        }

        let paused = row.get("paused").and_then(Value::as_bool) == Some(true);
        let is_editing = row.get("isEditing").and_then(Value::as_bool) == Some(true);
        let current_started_at = row.get("editingStartedAt").and_then(Value::as_u64);
        let has_attachments = cloud_queue_row_has_media(row);
        let has_quotes = cloud_queue_row_has_quotes(row);
        let current_version = cloud_queue_item_version(row);
        let current_text = cloud_queue_row_text(row);

        match edit {
            LocalDraftEdit::Start { .. } => {
                if is_editing
                    && current_started_at
                        .is_some_and(|ts| now_ms.saturating_sub(ts) < CLOUD_QUEUE_EDIT_LEASE_MS)
                {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "draft already being edited",
                    ));
                }
                let raw = handle_roost_manage_message_queue(
                    runtime,
                    ws,
                    &ns,
                    sid,
                    &doc,
                    fields,
                    &catalog,
                    &sessions,
                    &ManageMessageQueueParams::Lock {
                        workspace_id: Some(ws.0.clone()),
                        session_id: sid.0.clone(),
                        item_id: queue_item_id.to_owned(),
                    },
                    now_ms,
                )
                .await?;
                if !map_mq_result_bool(raw)? {
                    return Err(PortError::new(PortErrorKind::NotFound, "draft missing"));
                }
                Ok(json!({
                    "queueItemId": queue_item_id,
                    "inputId": input_id,
                    "editing": true,
                    "paused": paused,
                    "text": current_text,
                    "editingStartedAt": now_ms,
                    "version": current_version,
                    "hasAttachments": has_attachments,
                    "hasQuotes": has_quotes,
                }))
            }
            LocalDraftEdit::Renew {
                expected_started_at,
                ..
            } => {
                if !is_editing || current_started_at != Some(expected_started_at) {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "draft edit lease stale",
                    ));
                }
                let raw = handle_roost_manage_message_queue(
                    runtime,
                    ws,
                    &ns,
                    sid,
                    &doc,
                    fields,
                    &catalog,
                    &sessions,
                    &ManageMessageQueueParams::Lock {
                        workspace_id: Some(ws.0.clone()),
                        session_id: sid.0.clone(),
                        item_id: queue_item_id.to_owned(),
                    },
                    now_ms,
                )
                .await?;
                if !map_mq_result_bool(raw)? {
                    return Err(PortError::new(PortErrorKind::NotFound, "draft missing"));
                }
                Ok(json!({
                    "queueItemId": queue_item_id,
                    "inputId": input_id,
                    "editing": true,
                    "paused": paused,
                    "editingStartedAt": now_ms,
                    "version": current_version,
                    "hasAttachments": has_attachments,
                    "hasQuotes": has_quotes,
                }))
            }
            LocalDraftEdit::Cancel {
                expected_started_at,
                ..
            } => {
                if !is_editing || current_started_at != Some(expected_started_at) {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "draft edit lease stale",
                    ));
                }
                let raw = handle_roost_manage_message_queue(
                    runtime,
                    ws,
                    &ns,
                    sid,
                    &doc,
                    fields,
                    &catalog,
                    &sessions,
                    &ManageMessageQueueParams::Unlock {
                        workspace_id: Some(ws.0.clone()),
                        session_id: sid.0.clone(),
                        item_id: queue_item_id.to_owned(),
                    },
                    now_ms,
                )
                .await?;
                if !map_mq_result_bool(raw)? {
                    return Err(PortError::new(PortErrorKind::NotFound, "draft missing"));
                }
                Ok(json!({
                    "queueItemId": queue_item_id,
                    "inputId": input_id,
                    "editing": false,
                    "paused": paused,
                    "hasAttachments": has_attachments,
                    "hasQuotes": has_quotes,
                }))
            }
            LocalDraftEdit::Save {
                expected_started_at,
                expected_version,
                content,
                ..
            } => {
                if !is_editing || current_started_at != Some(expected_started_at) {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "draft edit lease stale",
                    ));
                }
                if current_version != expected_version {
                    return Err(PortError::new(
                        PortErrorKind::Conflict,
                        "draft version stale",
                    ));
                }
                let quotes = content
                    .quotes
                    .map(|qs| {
                        qs.into_iter()
                            .map(|q| {
                                serde_json::from_value::<MessageQuoteInput>(q).map_err(|_| {
                                    PortError::new(PortErrorKind::InvalidInput, "invalid_quote")
                                })
                            })
                            .collect::<PortResult<Vec<_>>>()
                    })
                    .transpose()?;
                let (retained_ids, attachment_blocks) = match content.input_blocks {
                    Some(blocks) => {
                        let non_text: Vec<Value> = blocks
                            .into_iter()
                            .filter(|b| b.get("type").and_then(Value::as_str) != Some("text"))
                            .collect();
                        (Some(Vec::new()), Some(non_text))
                    }
                    None => (None, None),
                };
                let (config_changed, model_id, mode_id, config_option_values, agent_role_id) =
                    match content.run_config.as_ref().and_then(Value::as_object) {
                        Some(cfg) => (
                            Some(true),
                            cfg.get("modelId")
                                .and_then(Value::as_str)
                                .map(|s| ClearableString {
                                    value: Some(s.to_owned()),
                                }),
                            cfg.get("modeId")
                                .and_then(Value::as_str)
                                .map(ToOwned::to_owned),
                            cfg.get("configOptionValues")
                                .and_then(Value::as_object)
                                .cloned(),
                            match cfg.get("agentRoleId") {
                                Some(Value::Null) => Some(ClearableString { value: None }),
                                Some(Value::String(s)) => Some(ClearableString {
                                    value: Some(s.to_owned()),
                                }),
                                _ => None,
                            },
                        ),
                        None => (Some(false), None, None, None, None),
                    };
                let raw = handle_roost_manage_message_queue(
                    runtime,
                    ws,
                    &ns,
                    sid,
                    &doc,
                    fields,
                    &catalog,
                    &sessions,
                    &ManageMessageQueueParams::Save {
                        workspace_id: Some(ws.0.clone()),
                        session_id: sid.0.clone(),
                        item_id: queue_item_id.to_owned(),
                        user_id: user.0.clone(),
                        user_name: None,
                        text: content.text.clone(),
                        quotes,
                        retained_ids,
                        attachment_blocks,
                        attachments: None,
                        config_changed,
                        model_id,
                        mode_id,
                        reasoning_effort: None,
                        reasoning_effort_config_id: None,
                        fast_mode: None,
                        speed_tier: None,
                        plan_mode: None,
                        config_option_values,
                        agent_role_id,
                    },
                    now_ms,
                )
                .await?;
                if !map_mq_result_bool(raw)? {
                    return Err(PortError::new(PortErrorKind::NotFound, "draft missing"));
                }
                let (_, fresh_root) = read_session_doc_root(&doc, ReadMode::LocalOnly).await?;
                let fresh_row = fresh_root
                    .get("mq")
                    .and_then(Value::as_array)
                    .and_then(|arr| {
                        arr.iter()
                            .find(|item| cloud_queue_row_matches(item, queue_item_id, input_id))
                    });
                let next_version = fresh_row
                    .map(cloud_queue_item_version)
                    .unwrap_or(current_version);
                let next_text = fresh_row.map(cloud_queue_row_text).unwrap_or(content.text);
                let next_has_attachments = fresh_row
                    .map(cloud_queue_row_has_media)
                    .unwrap_or(has_attachments);
                let next_has_quotes = fresh_row
                    .map(cloud_queue_row_has_quotes)
                    .unwrap_or(has_quotes);
                Ok(json!({
                    "queueItemId": queue_item_id,
                    "inputId": input_id,
                    "editing": false,
                    "paused": paused,
                    "text": next_text,
                    "version": next_version,
                    "operationId": content.operation_id,
                    "hasAttachments": next_has_attachments,
                    "hasQuotes": next_has_quotes,
                }))
            }
        }
    }
}

/// Evidence flags evaluated by [`evaluate_cloud_receipt`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct CloudReceiptEvidence {
    pub(crate) host_seen: bool,
    pub(crate) stored: bool,
    pub(crate) uploaded: bool,
    pub(crate) publish_owed: bool,
}

/// Pure receipt decision shared across all cloud input receipt paths.
///
/// Returns `Accepted` only when execution-side evidence proves the host daemon has already
/// observed or handled the input, OR the record is stored, its room upload is confirmed, and no
/// local owed `:meta` publication (`disp:`/`qst:`/`crt:`) remains. Never requires
/// `:meta.latestUserMsgId` to equal this input.
pub(crate) fn evaluate_cloud_receipt(evidence: &CloudReceiptEvidence) -> PlaintextCloudReceipt {
    if evidence.host_seen || (evidence.stored && evidence.uploaded && !evidence.publish_owed) {
        PlaintextCloudReceipt::Accepted
    } else {
        PlaintextCloudReceipt::Unknown
    }
}

pub(crate) struct CloudReceiptContext<'a> {
    pub(crate) runtime: &'a crate::runtime::LodyClientRuntime,
    pub(crate) ns: &'a loro_repo_client::Namespace,
    pub(crate) ws: &'a WorkspaceId,
    pub(crate) sid: &'a SessionId,
    pub(crate) meta_fields: Option<&'a BTreeMap<String, Value>>,
    pub(crate) local_root: Option<&'a Value>,
    pub(crate) input_id: &'a str,
    pub(crate) remote_configured: bool,
    pub(crate) encrypted: bool,
    pub(crate) pull_remote: bool,
}

fn meta_shows_host_seen(fields: &BTreeMap<String, Value>, input_id: &str) -> bool {
    meta_fields_retire_retry_input(fields, input_id)
        || trimmed_str(fields.get("processingUserMsgId")).as_deref() == Some(input_id)
        || matches!(
            meta_steer_turn_status(fields, input_id),
            Some("processing" | "handled" | "canceled" | "cancelled" | "failed")
        )
}

/// Unified cloud input receipt resolver shared by [`DesktopWindow::next_plaintext_cloud_receipt`],
/// [`super::NextCloudHistory::cloud_receipt`], and [`crate::rpc::cloud_create`].
pub(crate) async fn resolve_cloud_input_receipt(
    ctx: CloudReceiptContext<'_>,
) -> PortResult<PlaintextCloudReceipt> {
    let roost = ctx.ns.roost(session_roost_id(ctx.ws, ctx.sid));
    let publish_owed = match has_pending_owed_publish_for_input(&roost, ctx.input_id).await {
        Ok(owed) => owed,
        Err(_) => return Ok(PlaintextCloudReceipt::Unknown),
    };

    if ctx
        .meta_fields
        .is_some_and(|fields| meta_shows_host_seen(fields, ctx.input_id))
    {
        return Ok(evaluate_cloud_receipt(&CloudReceiptEvidence {
            host_seen: true,
            stored: false,
            uploaded: false,
            publish_owed,
        }));
    }

    if publish_owed && ctx.remote_configured && ctx.pull_remote {
        drop(
            tokio::time::timeout(
                std::time::Duration::from_millis(ROOST_RECOVERY_PULL_TIMEOUT_MS),
                ctx.ns.sync_rooms(
                    vec![RoomKey::meta()],
                    Some(crate::runtime::DEFAULT_REMOTE_ID),
                    true,
                ),
            )
            .await,
        );
        if let Ok((_, fresh_fields)) =
            load_session_meta_fields_cas(ctx.runtime, ctx.ws, ctx.sid).await
            && meta_shows_host_seen(&fresh_fields, ctx.input_id)
        {
            return Ok(evaluate_cloud_receipt(&CloudReceiptEvidence {
                host_seen: true,
                stored: false,
                uploaded: false,
                publish_owed,
            }));
        }
    }

    let doc = session_doc(ctx.ns, ctx.sid);
    let owned_root = match ctx.local_root {
        Some(root) => Some(root.clone()),
        None => read_session_doc_root(&doc, ReadMode::LocalOnly)
            .await
            .ok()
            .map(|(_, root)| root),
    };
    if let Some(root_val) = owned_root.as_ref() {
        if root_val
            .get("inputQueue")
            .and_then(Value::as_array)
            .is_some_and(|rows| {
                rows.iter()
                    .any(|row| row.get("inputId").and_then(Value::as_str) == Some(ctx.input_id))
            })
        {
            return Ok(evaluate_cloud_receipt(&CloudReceiptEvidence {
                host_seen: true,
                stored: true,
                uploaded: true,
                publish_owed,
            }));
        }
        if root_val
            .get("mq")
            .and_then(Value::as_array)
            .is_some_and(|mq| {
                mq.iter()
                    .any(|item| mq_item_matches_explicit_id(item, ctx.input_id))
            })
        {
            let doc_room = RoomKey::doc(session_doc_id(ctx.sid));
            let uploaded = !ctx.remote_configured
                || !room_has_pending_outbox_or_block(ctx.ns, ctx.ws, &doc_room).await;
            return Ok(evaluate_cloud_receipt(&CloudReceiptEvidence {
                host_seen: false,
                stored: true,
                uploaded,
                publish_owed,
            }));
        }
    }

    let lookup = match lookup_roost_user_turn(
        ctx.runtime,
        ctx.ns,
        ctx.ws,
        ctx.sid,
        ctx.input_id,
        ctx.remote_configured,
        ctx.pull_remote,
        ctx.encrypted,
    )
    .await
    {
        Ok(found) => found,
        Err(err)
            if err.kind == PortErrorKind::Forbidden || err.kind == PortErrorKind::Unauthorized =>
        {
            return Err(err);
        }
        Err(_) => return Ok(PlaintextCloudReceipt::Unknown),
    };

    match lookup {
        RoostUserTurnLookup::Confirmed {
            entry,
            has_assistant_reply,
            ..
        } => {
            if let Some(rev) = entry.get("queueRevisionId").and_then(Value::as_str) {
                let root_val = match owned_root {
                    Some(root) => Some(root),
                    None => read_session_doc_root_strict(ctx.runtime, ctx.ns, ctx.ws, ctx.sid)
                        .await
                        .ok()
                        .map(|(_, root)| root),
                };
                let confirmed = root_val
                    .as_ref()
                    .and_then(|root| OwnedReceipt::evidence(root, ctx.input_id, rev))
                    .is_some_and(|receipt| {
                        matches!(
                            receipt.decision(),
                            OwnedInputState::Accepted
                                | OwnedInputState::Settled
                                | OwnedInputState::SteerApplied
                        )
                    });
                return Ok(evaluate_cloud_receipt(&CloudReceiptEvidence {
                    host_seen: confirmed,
                    stored: false,
                    uploaded: false,
                    publish_owed,
                }));
            }
            let status = entry.get("status").and_then(Value::as_str).unwrap_or("");
            if matches!(status, "delivery_unknown" | "pending_apply") {
                return Ok(PlaintextCloudReceipt::Unknown);
            }
            let host_seen = has_assistant_reply
                || matches!(
                    status,
                    "seen" | "processing" | "handled" | "failed" | "canceled" | "cancelled"
                );
            Ok(evaluate_cloud_receipt(&CloudReceiptEvidence {
                host_seen,
                stored: true,
                uploaded: true,
                publish_owed,
            }))
        }
        RoostUserTurnLookup::PendingUpload { .. } => {
            Ok(evaluate_cloud_receipt(&CloudReceiptEvidence {
                host_seen: false,
                stored: true,
                uploaded: false,
                publish_owed,
            }))
        }
        RoostUserTurnLookup::UnverifiedPullFailed
        | RoostUserTurnLookup::Superseded
        | RoostUserTurnLookup::NotFound => Ok(evaluate_cloud_receipt(&CloudReceiptEvidence {
            host_seen: false,
            stored: false,
            uploaded: false,
            publish_owed,
        })),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        CloudReceiptEvidence, DesktopWindow, PlaintextCloudReceipt, PortError, PortErrorKind,
        PortResult, QueueBody, QueueCommand, QueueRequest, SendTurnResult, SessionId, UserId,
        WorkspaceId, WorkspaceSecurityMode, evaluate_cloud_receipt, is_active_turn,
        parse_queue_enqueue_reply, session_cancel_params, should_use_owned_queue_enqueue,
        user_facing_cloud_input_error,
    };

    #[test]
    fn evaluate_cloud_receipt_truth_table() {
        // Local-only / unuploaded / owed publish MUST stay Unknown without host_seen.
        for (stored, uploaded, publish_owed) in [
            (false, false, false),
            (true, false, false),
            (true, false, true),
            (true, true, true),
            (false, true, false),
        ] {
            assert_eq!(
                evaluate_cloud_receipt(&CloudReceiptEvidence {
                    host_seen: false,
                    stored,
                    uploaded,
                    publish_owed,
                }),
                PlaintextCloudReceipt::Unknown,
                "expected Unknown for stored={stored} uploaded={uploaded} publish_owed={publish_owed}"
            );
        }
        // Stored + uploaded + no owed publish => Accepted.
        assert_eq!(
            evaluate_cloud_receipt(&CloudReceiptEvidence {
                host_seen: false,
                stored: true,
                uploaded: true,
                publish_owed: false,
            }),
            PlaintextCloudReceipt::Accepted
        );
        // Host-seen evidence => Accepted even if local owed publish has not cleared yet.
        for (stored, uploaded, publish_owed) in [
            (false, false, true),
            (true, false, true),
            (true, true, true),
        ] {
            assert_eq!(
                evaluate_cloud_receipt(&CloudReceiptEvidence {
                    host_seen: true,
                    stored,
                    uploaded,
                    publish_owed,
                }),
                PlaintextCloudReceipt::Accepted
            );
        }
    }
    use crate::desktop_workspace::cloud_canonical_interactions::{
        hold_interaction_payload, respond_interaction_payload,
    };
    use crate::desktop_workspace::test_support::{
        StubControlBackend, TestAccess, spawn_duplex_repo_server, test_server_profile,
    };
    use crate::e2ee::PlaintextStubE2eeEngine;
    use crate::host_bridge::{ClientHostBridge, RemoteFeatureRpcReply, RemoteMachineRpcPort};
    use crate::port::{ClientStartConfig, LodyClientPort};
    use crate::rooms::wire_value_from_json;
    use crate::runtime::LodyClientRuntime;
    use async_trait::async_trait;
    use lody_core::ServerId;
    use lody_ports::{MachineId, VirtualClock};
    use loro_repo_client::loro_repo_types::{
        ClientRequest, FlockEntry, FlockKey, FlockReadPage, FlockStateEntry, RoomKey, RpcResult,
        ServerMessage, TxId,
    };
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use std::collections::HashSet;
    use std::sync::Arc;

    struct CancelTestRpc {
        reply_success: Mutex<bool>,
        calls: Mutex<Vec<(String, Value)>>,
    }

    #[async_trait]
    impl RemoteMachineRpcPort for CancelTestRpc {
        async fn send_feature_rpc(
            &self,
            _workspace_id: &WorkspaceId,
            _machine_id: &MachineId,
            _request_id: &str,
            method: &str,
            params: Value,
            _e2ee_intent: Option<String>,
        ) -> PortResult<RemoteFeatureRpcReply> {
            self.calls.lock().push((method.to_owned(), params.clone()));
            let ok = *self.reply_success.lock();
            Ok(RemoteFeatureRpcReply {
                responder_device_id: "dev-1".to_owned(),
                result: json!({
                    "type": "session/cancel_response",
                    "sessionId": params["sessionId"],
                    "success": ok,
                }),
            })
        }
    }

    struct CancelTestBridge {
        rpc: Arc<CancelTestRpc>,
    }

    #[async_trait]
    impl ClientHostBridge for CancelTestBridge {
        async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
            Ok(Some("tok-test".to_owned()))
        }

        fn remote_machine_rpc(&self) -> Option<&dyn RemoteMachineRpcPort> {
            Some(self.rpc.as_ref())
        }
    }

    fn apply_test_ops(doc: &mut Value, patch_val: &Value) {
        let Some(ops) = patch_val.as_array() else {
            return;
        };
        for op in ops {
            if op.get("op").and_then(Value::as_str) == Some("set")
                && let Some(path) = op.get("path").and_then(Value::as_array)
                && path.len() == 3
                && path[0].as_str() == Some("mq")
                && let Some(idx) = path[1].as_u64().map(|n| n as usize)
                && let Some(field) = path[2].as_str()
                && let Some(val) = op.get("value")
                && let Some(arr) = doc.get_mut("mq").and_then(Value::as_array_mut)
                && let Some(obj) = arr.get_mut(idx).and_then(Value::as_object_mut)
            {
                obj.insert(field.to_owned(), val.clone());
            }
        }
    }

    #[tokio::test]
    async fn next_plaintext_cloud_stop_pauses_unpaused_mq_items_only_when_cancel_confirmed() {
        let ws = WorkspaceId("ws-stop-pause".to_owned());
        let sid = SessionId("sess-stop-pause".to_owned());
        let user = UserId("user-1".to_owned());
        let session_doc_id = format!("session-{}", sid.0);

        let fk = |segs: &[&str]| -> FlockKey {
            segs.iter()
                .map(|s| wire_value_from_json(&json!(s)).unwrap())
                .collect()
        };
        let meta_entries = vec![
            FlockEntry {
                key: fk(&["e", &session_doc_id]),
                value: wire_value_from_json(&json!(true)).unwrap(),
            },
            FlockEntry {
                key: fk(&["m", &session_doc_id, "id"]),
                value: wire_value_from_json(&json!(sid.0)).unwrap(),
            },
            FlockEntry {
                key: fk(&["m", &session_doc_id, "historyBackend"]),
                value: wire_value_from_json(&json!("roost")).unwrap(),
            },
            FlockEntry {
                key: fk(&["m", &session_doc_id, "machineId"]),
                value: wire_value_from_json(&json!("machine-1")).unwrap(),
            },
            FlockEntry {
                key: fk(&["m", &session_doc_id, "userId"]),
                value: wire_value_from_json(&json!(user.0)).unwrap(),
            },
            FlockEntry {
                key: fk(&["m", &session_doc_id, "processingUserMsgId"]),
                value: wire_value_from_json(&json!("turn-active")).unwrap(),
            },
        ];
        let session_root = Arc::new(Mutex::new((
            1u64,
            json!({
                "meta": { "sessionId": sid.0, "queuePaused": false },
                "history": [],
                "mq": [
                    { "userTurnId": "u-q1", "task": "first", "userId": user.0 },
                    { "userTurnId": "u-q2", "task": "already paused", "userId": user.0, "paused": true },
                    { "userTurnId": "u-q3", "task": "third", "userId": user.0, "paused": false }
                ]
            }),
        )));

        let sess_srv = Arc::clone(&session_root);
        let sid_doc_key = RoomKey::doc(session_doc_id.clone());
        let duplex = spawn_duplex_repo_server(128 * 1024, move |env, out_tx| {
            let req_id = env.req_id;
            let reply = match env.request {
                ClientRequest::FlockScan { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::FlockEntries {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        entries: meta_entries.clone(),
                    },
                },
                ClientRequest::FlockScanPage { .. } => {
                    let entries: Vec<FlockStateEntry> = meta_entries
                        .iter()
                        .map(|e| FlockStateEntry {
                            key: e.key.clone(),
                            value: e.value.clone(),
                            deleted: false,
                        })
                        .collect();
                    let examined_rows = entries.len();
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::FlockPage {
                            tx_id: TxId(1),
                            room_tx_id: TxId(1),
                            page: FlockReadPage {
                                entries,
                                cursor: None,
                                eof: true,
                                examined_rows,
                                examined_bytes: 0,
                            },
                        },
                    }
                }
                ClientRequest::DocRead { room, .. } => {
                    let (tx, val) = if room == sid_doc_key {
                        let guard = sess_srv.lock();
                        (guard.0, guard.1.clone())
                    } else {
                        (1u64, Value::Null)
                    };
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::DocSnapshot {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            value: wire_value_from_json(&val).unwrap(),
                        },
                    }
                }
                ClientRequest::GetRemoteStatus { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::RemoteStatusSnapshot {
                        statuses: Vec::new(),
                    },
                },
                ClientRequest::DocApplyPatch { room, patch, .. } if room == sid_doc_key => {
                    let mut guard = sess_srv.lock();
                    let patch_json = serde_json::to_value(&patch).unwrap();
                    apply_test_ops(&mut guard.1, &patch_json);
                    guard.0 += 1;
                    let tx = guard.0;
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            receiving_held: false,
                        },
                    }
                }
                _ => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                },
            };
            drop(out_tx.send(reply));
        });

        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        e2ee.seed_pin(ws.clone(), WorkspaceSecurityMode::Plaintext)
            .expect("seed pin");
        let rpc = Arc::new(CancelTestRpc {
            reply_success: Mutex::new(false),
            calls: Mutex::new(Vec::new()),
        });
        let mut profile = test_server_profile("inst-stop-pause", Some("http://127.0.0.1:19999"));
        profile.discovery.capabilities.features =
            lody_ports::CapabilitySet::new([super::PlatformCapability::CloudSync]);
        let base_dir = std::env::temp_dir().join(format!(
            "lody-cloud-stop-test-{}",
            crate::util::random_uuid_v4().unwrap()
        ));
        std::fs::create_dir_all(&base_dir).unwrap();
        let runtime = Arc::new(LodyClientRuntime::new(
            duplex.repo_client,
            Arc::new(StubControlBackend::new(profile.clone(), "user-1")),
            Arc::new(CancelTestBridge {
                rpc: Arc::clone(&rpc),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile,
                base_data_dir: base_dir.clone(),
                initial_workspace_id: Some(ws.clone()),
                read_only_offline: false,
            })
            .await
            .unwrap();
        let access = Arc::new(TestAccess::allowing(
            &user.0,
            HashSet::from([sid.0.clone()]),
            true,
        ));
        let window = Arc::new(DesktopWindow::with_test_access(
            Arc::clone(&runtime),
            Arc::new(|_| {}),
            access,
        ));
        assert_eq!(window.next_plaintext_cloud_open(&ws).await.unwrap(), user);

        // 1. Unconfirmed cancel (`success: false`) must NOT pause mq rows.
        let unconfirmed = window
            .next_plaintext_cloud_stop(&ws, &sid, &user, Some("machine-1"), "turn-active")
            .await
            .unwrap();
        assert!(!unconfirmed);
        {
            let mq = session_root.lock().1["mq"].as_array().unwrap().clone();
            assert_ne!(mq[0].get("paused"), Some(&json!(true)));
            assert_eq!(mq[1].get("paused"), Some(&json!(true)));
            assert_eq!(mq[2].get("paused"), Some(&json!(false)));
        }

        // 2. Confirmed cancel (`success: true`) must durably mark all unpaused mq rows paused=true.
        *rpc.reply_success.lock() = true;
        let confirmed = window
            .next_plaintext_cloud_stop(&ws, &sid, &user, Some("machine-1"), "turn-active")
            .await
            .unwrap();
        assert!(confirmed);
        {
            let mq = session_root.lock().1["mq"].as_array().unwrap().clone();
            assert_eq!(
                mq[0]["paused"],
                json!(true),
                "mq[0] must be paused after stop"
            );
            assert_eq!(mq[1]["paused"], json!(true), "mq[1] must stay paused");
            assert_eq!(
                mq[2]["paused"],
                json!(true),
                "mq[2] must be paused after stop"
            );
        }
        let calls = rpc.calls.lock();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[1].0, "session/cancel");
        assert_eq!(calls[1].1["pauseInbox"], json!(true));

        drop(std::fs::remove_dir_all(&base_dir));
        duplex.server_task.abort();
    }

    #[test]
    fn session_cancel_params_omits_user_id_for_strict_node_cli_schema() {
        let params = session_cancel_params("sess-1", "assistant:t1", "cancel-1", true);
        let obj = params.as_object().expect("object");
        assert!(!obj.contains_key("userId"));
        assert!(!obj.contains_key("workspaceId"));
        assert_eq!(obj["sessionId"], "sess-1");
        assert_eq!(obj["turnId"], "assistant:t1");
        assert_eq!(obj["cancelId"], "cancel-1");
        assert_eq!(obj["pauseInbox"], true);
    }

    #[test]
    fn parse_queue_enqueue_reply_reads_nested_receipt_envelope() {
        let accepted = json!({
            "type": "session/queue-operation_response",
            "sessionId": "sess-1",
            "receipt": { "state": "accepted", "revisionId": "qr1:abc" }
        });
        assert!(matches!(
            parse_queue_enqueue_reply("sess-1", "in-1", &accepted),
            SendTurnResult::Queued { ref id, ref revision_id }
                if id == "in-1" && revision_id.as_deref() == Some("qr1:abc")
        ));
        let rejected = json!({
            "type": "session/queue-operation_response",
            "sessionId": "sess-1",
            "receipt": { "state": "rejected", "outcome": "archived" }
        });
        assert!(matches!(
            parse_queue_enqueue_reply("sess-1", "in-1", &rejected),
            SendTurnResult::NotSent { ref id, ref reason }
                if id.as_deref() == Some("in-1") && reason == "archived"
        ));
        // Wrong session or missing envelope stays Unknown.
        assert!(matches!(
            parse_queue_enqueue_reply("sess-2", "in-1", &accepted),
            SendTurnResult::Unknown { .. }
        ));
        let bare = json!({ "state": "accepted", "revisionId": "qr1:abc" });
        assert!(matches!(
            parse_queue_enqueue_reply("sess-1", "in-1", &bare),
            SendTurnResult::Unknown { .. }
        ));
    }

    #[test]
    fn rust_plaintext_rpc_samples_match_shared_contract_fixture() {
        let rev = format!("qr1:{}", "0".repeat(64));
        let mut actual = json!({
            "streams": [
                {
                    "method": "session/cancel",
                    "params": session_cancel_params(
                        "sess-1",
                        "turn-1",
                        "11111111-1111-4111-8111-111111111111",
                        true,
                    ),
                },
                {
                    "method": "session/queue-operation",
                    "params": serde_json::to_value(&QueueRequest {
                        session_id: "sess-1".to_owned(),
                        machine_id: "m-1".to_owned(),
                        user_id: "u-1".to_owned(),
                        operation_id: "enqueue:in-1".to_owned(),
                        command: QueueCommand::Enqueue {
                            input_id: "in-1".to_owned(),
                            body: QueueBody {
                                task: "hello".to_owned(),
                                acp_session_config: json!({ "prompt": "hello" }),
                                user_name: None,
                            },
                        },
                    })
                    .expect("serialize enqueue"),
                },
                {
                    "method": "session/queue-operation",
                    "params": serde_json::to_value(&QueueRequest {
                        session_id: "sess-1".to_owned(),
                        machine_id: "m-1".to_owned(),
                        user_id: "u-1".to_owned(),
                        operation_id: "rm-1".to_owned(),
                        command: QueueCommand::Remove {
                            revision_id: rev.clone(),
                            lease_id: None,
                        },
                    })
                    .expect("serialize remove without lease"),
                },
                {
                    "method": "session/queue-operation",
                    "params": serde_json::to_value(&QueueRequest {
                        session_id: "sess-1".to_owned(),
                        machine_id: "m-1".to_owned(),
                        user_id: "u-1".to_owned(),
                        operation_id: "rm-2".to_owned(),
                        command: QueueCommand::Remove {
                            revision_id: rev,
                            lease_id: Some("lease-1".to_owned()),
                        },
                    })
                    .expect("serialize remove with lease"),
                },
                {
                    "method": "session/steer",
                    "params": {
                        "sessionId": "sess-1",
                        "expectedTurnId": "assistant-1",
                        "userTurnId": "turn-2",
                        "userId": "u-1",
                        "timestamp": "2027-01-01T00:00:00.000Z",
                        "inputConfig": { "prompt": "guide" },
                    },
                },
                {
                    "method": "session/dispatch-turn",
                    "params": {
                        "sessionId": "sess-1",
                        "userTurnId": "turn-1",
                        "userId": "u-1",
                        "timestamp": "2027-01-01T00:00:00.000Z",
                        "inputConfig": { "prompt": "hello" },
                    },
                },
            ],
            "local": [
                {
                    "method": "session/list-interactions",
                    "params": { "sessionId": "sess-1" },
                },
                {
                    "method": "session/respond-interaction",
                    "params": respond_interaction_payload(
                        "sess-1",
                        "22222222-2222-4222-8222-222222222222",
                        "44444444-4444-4444-8444-444444444444",
                        "turn-1",
                        "req-1",
                        json!({ "outcome": "selected", "optionId": "allow-once" }),
                    ),
                },
                {
                    "method": "session/hold-interaction",
                    "params": hold_interaction_payload(
                        "sess-1",
                        "44444444-4444-4444-8444-444444444444",
                        "turn-1",
                        "req-1",
                    ),
                },
            ],
        });
        let raw_fixture = include_str!(
            "../../../../../../packages/loro-streams-rpc/tests/fixtures/rust-plaintext-rpc-samples.json"
        );
        let mut expected: Value = serde_json::from_str(raw_fixture).expect("parse fixture");
        actual.sort_all_objects();
        expected.sort_all_objects();
        assert_eq!(actual, expected);
    }

    #[test]
    fn owned_queue_enqueue_matches_stable_queue_owner_rules() {
        let empty_doc = json!({ "mq": [], "inputQueue": [] });
        let mq_doc = json!({ "mq": [{ "userTurnId": "m1" }], "inputQueue": [] });
        let rev = format!("qr1:{}", "0".repeat(64));
        let owned_doc = json!({
            "mq": [],
            "inputQueue": [{
                "inputId": "q1",
                "revisionId": rev,
                "sessionId": "s1",
                "machineId": "m1",
                "userId": "u1",
                "workspaceId": "ws1",
                "timestamp": "2027-01-01T00:00:00.000Z",
                "paused": false,
                "body": { "task": "hi", "acpSessionConfig": { "prompt": "hi" } }
            }]
        });
        let plain_cfg = json!({ "prompt": "hi" });
        let local_att_cfg = json!({
            "prompt": "hi",
            "inputBlocks": [{ "type": "local_attachment", "id": "a1" }]
        });
        // Bug #4: empty mq + sessionQueueOperations + owner -> use Enqueue (avoid legacy_queue race).
        assert!(should_use_owned_queue_enqueue(
            Some(&empty_doc),
            &plain_cfg,
            true,
            true
        ));
        // Non-empty mq stays on legacy mq unless inputQueue is already populated.
        assert!(!should_use_owned_queue_enqueue(
            Some(&mq_doc),
            &plain_cfg,
            true,
            true
        ));
        // Existing inputQueue always uses Enqueue.
        assert!(should_use_owned_queue_enqueue(
            Some(&owned_doc),
            &plain_cfg,
            false,
            false
        ));
        // Missing capability (e.g. Stable Node CLI) or non-owner or local attachment stays on mq.
        assert!(!should_use_owned_queue_enqueue(
            Some(&empty_doc),
            &plain_cfg,
            true,
            false
        ));
        assert!(!should_use_owned_queue_enqueue(
            Some(&empty_doc),
            &plain_cfg,
            false,
            true
        ));
        assert!(!should_use_owned_queue_enqueue(
            Some(&empty_doc),
            &local_att_cfg,
            true,
            true
        ));
    }

    #[test]
    fn stop_matches_user_and_assistant_turn_ids_only_for_the_active_turn() {
        for requested in ["turn-1", "assistant-turn-1", "assistant:turn-1"] {
            assert!(is_active_turn("turn-1", requested), "{requested}");
        }
        for requested in [
            "turn-2",
            "assistant-turn-2",
            "assistant-",
            "xassistant-turn-1",
        ] {
            assert!(!is_active_turn("turn-1", requested), "{requested}");
        }
    }

    #[test]
    fn maps_cloud_input_refusal_reasons_to_user_facing_messages() {
        assert!(
            user_facing_cloud_input_error(&PortError::new(
                PortErrorKind::Forbidden,
                "workspace entitlement does not allow send",
            ))
            .is_some_and(|m| m.contains("plan or billing"))
        );
        assert!(
            user_facing_cloud_input_error(&PortError::new(
                PortErrorKind::Forbidden,
                "cloud workspace read only",
            ))
            .is_some_and(|m| m.contains("read-only"))
        );
        assert!(
            user_facing_cloud_input_error(&PortError::new(
                PortErrorKind::InvalidInput,
                "session archived",
            ))
            .is_some_and(|m| m.contains("archived"))
        );
        assert!(
            user_facing_cloud_input_error(&PortError::new(
                PortErrorKind::NotFound,
                "session deleted",
            ))
            .is_some_and(|m| m.contains("deleted"))
        );
        assert_eq!(
            user_facing_cloud_input_error(&PortError::new(
                PortErrorKind::Internal,
                "/secret/path/sql error",
            )),
            None
        );
    }

    #[tokio::test]
    async fn machine_supports_session_queue_operations_avoids_full_meta_scan_at_2000_sessions() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let ws = WorkspaceId("ws-scan-bench".to_owned());
        let mut meta_entries: Vec<FlockStateEntry> = Vec::with_capacity(20_010);
        for i in 0..2_000 {
            let sid = format!("session-{i:04}");
            let e_key = crate::rooms::flock_key(&["e", &sid]);
            meta_entries.push(FlockStateEntry {
                key: e_key,
                value: wire_value_from_json(&json!(true)).unwrap(),
                deleted: false,
            });
            for (field, val) in [
                ("title", json!(format!("Session title {i}"))),
                ("machineId", json!("m1")),
                ("userId", json!("user-1")),
                ("historyBackend", json!("roost")),
                ("createdAt", json!(1_760_000_000_000u64 + i as u64)),
                ("updatedAt", json!(1_760_000_000_000u64 + i as u64)),
                ("lastActivityAt", json!(1_760_000_000_000u64 + i as u64)),
                ("isArchived", json!(false)),
                ("isPinned", json!(false)),
            ] {
                meta_entries.push(FlockStateEntry {
                    key: crate::rooms::flock_key(&["m", &sid, field]),
                    value: wire_value_from_json(&val).unwrap(),
                    deleted: false,
                });
            }
        }
        meta_entries.push(FlockStateEntry {
            key: crate::rooms::flock_key(&["e", "machine-m1"]),
            value: wire_value_from_json(&json!(true)).unwrap(),
            deleted: false,
        });
        meta_entries.push(FlockStateEntry {
            key: crate::rooms::flock_key(&["m", "machine-m1", "protocolCapabilities"]),
            value: wire_value_from_json(&json!({ "sessionQueueOperations": 1 })).unwrap(),
            deleted: false,
        });
        let meta_entries = Arc::new(meta_entries);
        let full_meta_scans = Arc::new(AtomicUsize::new(0));
        let prefix_meta_scans = Arc::new(AtomicUsize::new(0));
        let rows_scanned = Arc::new(AtomicUsize::new(0));

        let entries_srv = Arc::clone(&meta_entries);
        let full_srv = Arc::clone(&full_meta_scans);
        let pref_srv = Arc::clone(&prefix_meta_scans);
        let rows_srv = Arc::clone(&rows_scanned);
        let duplex = spawn_duplex_repo_server(4 * 1024 * 1024, move |env, out_tx| {
            let req_id = env.req_id;
            let reply = match env.request {
                ClientRequest::FlockScanPage { room, query, .. } if room == RoomKey::meta() => {
                    let matched: Vec<FlockStateEntry> = if let Some(prefix) = query.prefix.as_ref()
                    {
                        pref_srv.fetch_add(1, Ordering::SeqCst);
                        entries_srv
                            .iter()
                            .filter(|e| {
                                e.key.len() >= prefix.len() && e.key[..prefix.len()] == prefix[..]
                            })
                            .cloned()
                            .collect()
                    } else {
                        full_srv.fetch_add(1, Ordering::SeqCst);
                        entries_srv.iter().cloned().collect()
                    };
                    rows_srv.fetch_add(matched.len(), Ordering::SeqCst);
                    ServerMessage::Ok {
                        req_id,
                        data: RpcResult::FlockPage {
                            tx_id: TxId(10),
                            room_tx_id: TxId(10),
                            page: FlockReadPage {
                                examined_rows: matched.len(),
                                examined_bytes: 0,
                                entries: matched,
                                cursor: None,
                                eof: true,
                            },
                        },
                    }
                }
                ClientRequest::FlockScanPage { .. } => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
                            examined_rows: 0,
                            examined_bytes: 0,
                            entries: Vec::new(),
                            cursor: None,
                            eof: true,
                        },
                    },
                },
                _ => ServerMessage::Ok {
                    req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                },
            };
            drop(out_tx.send(reply));
        });

        let e2ee = Arc::new(PlaintextStubE2eeEngine::new());
        let profile = test_server_profile("inst-scan-bench", Some("http://127.0.0.1:19999"));
        let runtime = Arc::new(LodyClientRuntime::new(
            duplex.repo_client,
            Arc::new(StubControlBackend::new(profile, "user-1")),
            Arc::new(CancelTestBridge {
                rpc: Arc::new(CancelTestRpc {
                    reply_success: Mutex::new(true),
                    calls: Mutex::new(Vec::new()),
                }),
            }),
            e2ee,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));

        let supports = super::machine_supports_session_queue_operations(&runtime, &ws, "m1").await;
        let full = full_meta_scans.load(Ordering::SeqCst);
        let pref = prefix_meta_scans.load(Ordering::SeqCst);
        let rows = rows_scanned.load(Ordering::SeqCst);
        eprintln!(
            "[bench:2000-sessions-meta-fallback] supports={supports} full_meta_scans={full} prefix_meta_scans={pref} rows_scanned={rows}"
        );

        assert!(supports);
        assert_eq!(full, 0, "must not fall back to full :meta scan");
        assert!(
            rows < 50,
            "expected O(1) machine doc read, scanned {rows} rows"
        );
    }

    #[test]
    fn queue_enqueue_rpc_error_retries_only_pre_send_and_rejects_forbidden() {
        // Pre-send failures (`append_started == false`) map to Unavailable -> Error::Busy (-32001).
        for err in [
            PortError::new(PortErrorKind::Timeout, "rpc_pre_send_timeout"),
            PortError::new(PortErrorKind::Unavailable, "rpc_unavailable"),
            PortError::new(PortErrorKind::Unavailable, "machine_unavailable"),
            PortError::new(PortErrorKind::Unavailable, "machine_offline"),
        ] {
            let mapped = super::map_queue_enqueue_rpc_error("in-1", err.clone())
                .expect_err("pre-send failure must be retryable");
            assert_eq!(mapped.kind, PortErrorKind::Unavailable, "for {err:?}");
            assert_eq!(mapped.message, err.message);
        }

        // Permission/auth refusals fail closed and are never retried.
        for err in [
            PortError::new(PortErrorKind::Forbidden, "permission_denied"),
            PortError::new(PortErrorKind::Forbidden, "e2ee_workspace_locked"),
            PortError::new(PortErrorKind::InvalidInput, "invalid_request"),
        ] {
            let mapped = super::map_queue_enqueue_rpc_error("in-1", err.clone())
                .expect_err("refusal must propagate");
            assert_eq!(mapped.kind, err.kind);
            assert_eq!(mapped.message, err.message);
        }

        // Post-send timeouts / unconfirmed errors stay Unknown.
        for err in [
            PortError::new(PortErrorKind::Timeout, "rpc_timeout"),
            PortError::new(PortErrorKind::Unavailable, "remote_rpc_failed"),
        ] {
            let mapped = super::map_queue_enqueue_rpc_error("in-1", err)
                .expect("post-send error must become Unknown");
            assert_eq!(
                mapped,
                SendTurnResult::Unknown {
                    id: "in-1".to_owned(),
                    reason: Some("queue_operation_unconfirmed".to_owned()),
                }
            );
        }
    }
}
