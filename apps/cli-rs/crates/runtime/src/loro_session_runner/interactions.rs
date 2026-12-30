//! Execution is the only authority for outstanding requests. No history or
//! presence reads are needed to enumerate them, including after a reconnect.
use super::*;
use lody_ports::{PermissionDecision, PortError, PortErrorKind};
use sha2::{Digest, Sha256};

fn current(slot: &SessionSlot) -> impl Iterator<Item = (&String, &PendingPermMeta)> {
    slot.pending_perm_meta.iter().filter(|(id, meta)| {
        matches!(&slot.state.phase, SessionPhase::Running(running)
            if !running.cancelling && running.generation == meta.owner.generation
                && running.pending_permissions.get(*id).is_some_and(|p| p.tool_call_id == meta.tool_call_id))
    })
}

impl LoroSessionRunner {
    pub(crate) async fn session_interactions(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        reply: Option<&Value>,
    ) -> PortResult<Value> {
        if ws.0.is_empty() || ws.0 == "*" || sid.trim().is_empty() {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Missing interaction target",
            ));
        }
        let slot = self
            .slots
            .lock()
            .get(&(ws.0.clone(), sid.to_owned()))
            .cloned();
        let Some(reply) = reply else {
            let mut pending = slot
                .map(|slot| {
                    current(&slot.lock())
                        .map(|(_, m)| m.interaction.clone())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            pending.sort_by_key(|p| p.created_at);
            return Ok(
                json!({"type":"session/list-interactions_response","sessionId":sid,"pending":pending}),
            );
        };
        let response_id = reply["responseId"].as_str().unwrap_or_default();
        let result = |disposition: &str| {
            Ok(json!({
                "type":"session/respond-interaction_response","sessionId":sid,
                "responseId":response_id,"disposition":disposition
            }))
        };
        if uuid::Uuid::parse_str(response_id).is_err() {
            return result("rejected");
        }
        let Some(slot) = slot else {
            return result("stale");
        };
        let gate = Arc::clone(&slot.lock().interaction_gate);
        let _claim = gate.lock().await;
        let request_id = reply["requestId"].as_str().unwrap_or_default();
        let digest: [u8; 32] = Sha256::digest(reply.to_string().as_bytes()).into();
        let meta = {
            let guard = slot.lock();
            if guard.interaction_receipts.contains(&digest) {
                return result("accepted");
            }
            let Some((_, meta)) = current(&guard).find(|(id, m)| {
                id.as_str() == request_id
                    && reply["interactionId"] == m.interaction.interaction_id
                    && reply["turnId"] == m.interaction.turn_id
            }) else {
                return result("stale");
            };
            meta.clone()
        };
        let outcome = &reply["outcome"];
        let selected_option_id = match outcome["outcome"].as_str() {
            Some("cancelled") => None,
            Some("selected") => {
                let Some(id) = outcome["optionId"].as_str().filter(|id| {
                    !id.is_empty() && meta.options.iter().any(|o| o["optionId"] == *id)
                }) else {
                    return result("rejected");
                };
                Some(id.to_owned())
            }
            _ => return result("rejected"),
        };
        match self.deps.engine.read_workspace_security_mode(ws)? {
            WorkspaceSecurityMode::Encrypted { .. } => {
                let Some(gw) = self
                    .e2ee_gateway
                    .as_ref()
                    .and_then(std::sync::Weak::upgrade)
                else {
                    return result("rejected");
                };
                let dp = Arc::clone(&self.data_plane);
                let workspace = ws.clone();
                let session = sid.to_string();
                let fields = tokio::task::spawn_blocking(move || {
                    dp.read_session_meta_fields_map(&workspace, &session)
                })
                .await
                .ok()
                .and_then(Result::ok)
                .flatten();
                if !crate::machine_input_intent::verify_synced_permission_response(
                    gw.as_ref(),
                    ws,
                    &self.deps.machine_id,
                    sid,
                    request_id,
                    outcome,
                    &meta.interaction.tool_call,
                    fields.as_ref(),
                )
                .await
                {
                    return result("rejected");
                }
            }
            WorkspaceSecurityMode::Unknown => return result("rejected"),
            WorkspaceSecurityMode::Plaintext => {}
        }
        let decision = PermissionDecision {
            request_id: request_id.into(),
            cancelled: selected_option_id.is_none(),
            selected_option_id,
            notes: None,
            meta: outcome.get("_meta").cloned(),
        };
        if !self
            .apply_permission_reply(
                ws,
                sid,
                &decision,
                None,
                Some((&meta.interaction.interaction_id, outcome)),
            )
            .await
        {
            return result("stale");
        }
        let mut guard = slot.lock();
        guard.interaction_receipts.push_back(digest);
        if guard.interaction_receipts.len() > 256 {
            guard.interaction_receipts.pop_front();
        }
        result("accepted")
    }
}
