//! Execution is the only authority for outstanding requests. No history or
//! presence reads are needed to enumerate them, including after a reconnect.
use super::*;
use lody_ports::{PermissionDecision, PortError, PortErrorKind};
use sha2::{Digest, Sha256};

fn current_turn_scoped(slot: &SessionSlot) -> impl Iterator<Item = (&String, &PendingPermMeta)> {
    slot.pending_perm_meta.iter().filter(|(id, meta)| {
        matches!(&slot.state.phase, SessionPhase::Running(running)
            if !running.cancelling && running.generation == meta.owner.generation
                && running.pending_permissions.get(*id).is_some_and(|p| p.tool_call_id == meta.tool_call_id))
    })
}

fn current_async(slot: &SessionSlot) -> impl Iterator<Item = (&String, &PendingPermMeta)> {
    let live_instance = slot
        .warm
        .as_ref()
        .filter(|w| !w.exited.load(Ordering::SeqCst))
        .map(|w| w.instance_id.as_str());
    slot.async_elicitations
        .iter()
        .filter_map(move |(id, entry)| {
            if live_instance == Some(entry.agent_instance_id.as_str()) {
                Some((id, &entry.perm))
            } else {
                None
            }
        })
}

fn strip_auto_resolve_fields(obj: &mut serde_json::Map<String, Value>) {
    obj.remove("autoResolveAtEpochSeconds");
    obj.remove("autoResolveAt");
    obj.remove("autoResolveAfterSeconds");
}

pub(super) fn strip_auto_resolve_meta(tool_call: &mut Value) {
    let Some(meta) = tool_call
        .get_mut("permissionRequest")
        .and_then(|pr| pr.get_mut("_meta"))
        .and_then(Value::as_object_mut)
    else {
        return;
    };
    if let Some(lody_elic) = meta
        .get_mut("lody")
        .and_then(|l| l.get_mut("elicitation"))
        .and_then(Value::as_object_mut)
    {
        strip_auto_resolve_fields(lody_elic);
    }
    if let Some(v2_elic) = meta
        .get_mut("ai.lody/elicitation")
        .and_then(Value::as_object_mut)
    {
        strip_auto_resolve_fields(v2_elic);
    }
    if let Some(codex_req) = meta
        .get_mut("codex")
        .and_then(|c| c.get_mut("requestUserInput"))
        .and_then(Value::as_object_mut)
    {
        strip_auto_resolve_fields(codex_req);
    }
}

impl LoroSessionRunner {
    pub(crate) async fn session_interactions(
        &self,
        ws: &WorkspaceId,
        sid: &str,
        command: &lody_app::SessionInteractionCommand,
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
        let reply = match command {
            lody_app::SessionInteractionCommand::List => {
                let mut pending = slot
                    .map(|slot| {
                        let guard = slot.lock();
                        current_turn_scoped(&guard)
                            .chain(current_async(&guard))
                            .map(|(_, m)| m.interaction.clone())
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                pending.sort_by_key(|p| p.created_at);
                return Ok(
                    json!({"type":"session/list-interactions_response","sessionId":sid,"pending":pending}),
                );
            }
            lody_app::SessionInteractionCommand::Hold(hold) => {
                let interaction_id = hold["interactionId"].as_str().unwrap_or_default();
                let request_id = hold["requestId"].as_str().unwrap_or_default();
                let turn_id = hold["turnId"].as_str().unwrap_or_default();
                let hold_result = |disposition: &str| {
                    Ok(json!({
                        "type":"session/hold-interaction_response",
                        "sessionId":sid,
                        "interactionId":interaction_id,
                        "disposition":disposition
                    }))
                };
                if interaction_id.is_empty() || request_id.is_empty() {
                    return hold_result("stale");
                }
                let Some(slot) = slot else {
                    return hold_result("stale");
                };
                let mut guard = slot.lock();
                let is_turn_scoped = current_turn_scoped(&guard).any(|(id, m)| {
                    id.as_str() == request_id
                        && m.interaction.interaction_id == interaction_id
                        && m.interaction.turn_id == turn_id
                });
                if is_turn_scoped {
                    if let Some(meta) = guard.pending_perm_meta.get_mut(request_id) {
                        strip_auto_resolve_meta(&mut meta.interaction.tool_call);
                    }
                    drop(self.step_locked(
                        &mut guard,
                        sid,
                        KernelEvent::HoldPendingPermission {
                            request_id: request_id.to_owned(),
                        },
                        "hold_pending_permission",
                    ));
                    return hold_result("held");
                }
                let is_async = current_async(&guard).any(|(id, m)| {
                    id.as_str() == request_id
                        && m.interaction.interaction_id == interaction_id
                        && m.interaction.turn_id == turn_id
                });
                if is_async {
                    if let Some(entry) = guard.async_elicitations.get_mut(request_id) {
                        strip_auto_resolve_meta(&mut entry.perm.interaction.tool_call);
                    }
                    return hold_result("held");
                }
                return hold_result("stale");
            }
            lody_app::SessionInteractionCommand::Respond(reply) => reply,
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
            let Some((_, meta)) = current_turn_scoped(&guard)
                .chain(current_async(&guard))
                .find(|(id, m)| {
                    id.as_str() == request_id
                        && reply["interactionId"] == m.interaction.interaction_id
                        && reply["turnId"] == m.interaction.turn_id
                })
            else {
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
