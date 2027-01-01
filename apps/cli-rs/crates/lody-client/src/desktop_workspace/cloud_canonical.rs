//! Plaintext cloud canonical workspace lifecycle and turn control on [`DesktopWindow`].
//!
//! Keeps encrypted cloud workspaces fenced behind `CapabilityUnavailable` (`Unsupported`)
//! until dedicated E2EE canonical cutover is verified, while reusing the existing
//! `DesktopWindow` workspace access, entitlement, Roost write/guide, receipt, and cancel paths.

use super::{
    DesktopWindow,
    access::{SessionAccess, WorkspaceAccessMode},
};
use crate::rooms::session_doc;
use crate::rpc::{
    best_effort_feature_rpc,
    guide_steer::send_roost_guide_turn,
    load_session_meta_fields_cas, now_epoch_ms, now_iso,
    roost_access::{assert_roost_write_allowed, is_roost_session},
    roost_ops::{RoostUserTurnLookup, lookup_roost_user_turn},
    roost_write::{
        RoostSendTurnContext, meta_fields_mark_turn_retired, send_roost_direct_turn,
        send_roost_direct_turn_interrupting,
    },
};
use lody_mobile_projection::{SendTurnResult, validate_uuid_like};
use lody_ports::{
    EntitlementStatus, PlatformCapability, PortError, PortErrorKind, PortResult, SessionId, UserId,
    WorkspaceId, WorkspaceSecurityMode, names_local_workspace,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

/// Canonical submit mode supported on plaintext cloud Roost conversations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlaintextCloudSubmitMode {
    Send,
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
    fields.get("processingUserMsgId")?.as_str().filter(|id| {
        !id.is_empty()
            && id.len() <= 256
            && id.trim() == *id
            && *id != "cancel-active"
            && !id.chars().any(char::is_control)
            && !meta_fields_mark_turn_retired(fields, id)
    })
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
        if !validate_uuid_like(input_id) || composed_text.trim().is_empty() {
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
        let runtime = self.runtime();
        if runtime.workspace_read_only_for(ws) {
            return Err(forbidden("cloud workspace read only"));
        }
        self.authorize_workspace_write(ws).await?;
        self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Write)
            .await?;
        self.check_cloud_entitlement(ws, user).await?;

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
            PlaintextCloudSubmitMode::Steer { expected_turn_id } => {
                Box::pin(send_roost_guide_turn(ctx, &expected_turn_id)).await
            }
            PlaintextCloudSubmitMode::InterruptAndSend { expected_turn_id } => {
                if active_processing_turn(&fields) != Some(expected_turn_id.as_str()) {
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
        if active_processing_turn(&fields) != Some(expected_turn_id) {
            return Ok(false);
        }
        let request = json!({
            "sessionId": sid.0,
            "turnId": expected_turn_id,
            "userId": user.0,
            "cancelId": crate::util::random_uuid_v4()?,
            "pauseInbox": true,
        });
        let result =
            best_effort_feature_rpc(runtime, ws, &target_machine_id, "session/cancel", request)
                .await;
        match result {
            Ok(reply) => Ok(reply["type"] == "session/cancel_response"
                && reply["sessionId"] == sid.0
                && reply["success"] == true),
            Err(err) if err.kind == PortErrorKind::Timeout => Err(PortError::new(
                PortErrorKind::Unavailable,
                "cloud stop unconfirmed",
            )),
            Err(err) => Err(err),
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
        self.authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Read)
            .await?;
        let runtime = self.runtime();
        let (_, fields) = load_session_meta_fields_cas(runtime, ws, sid).await?;
        let _ = ensure_target_machine(&fields, expected_machine_id)?;
        let ns = runtime.open_namespace(ws).await?;
        let remote_configured = runtime.workspace_remote_attached(ws);
        match lookup_roost_user_turn(
            runtime,
            &ns,
            ws,
            sid,
            input_id,
            remote_configured,
            true,
            false,
        )
        .await?
        {
            RoostUserTurnLookup::Confirmed { entry, .. } => {
                if matches!(
                    entry.get("status").and_then(Value::as_str),
                    Some("delivery_unknown" | "pending_apply")
                ) {
                    Ok(PlaintextCloudReceipt::Unknown)
                } else {
                    Ok(PlaintextCloudReceipt::Accepted)
                }
            }
            RoostUserTurnLookup::PendingUpload { .. }
            | RoostUserTurnLookup::UnverifiedPullFailed
            | RoostUserTurnLookup::Superseded
            | RoostUserTurnLookup::NotFound => Ok(PlaintextCloudReceipt::Unknown),
        }
    }
}
