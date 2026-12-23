use crate::DaemonRuntime;
use crate::mcp_session_orchestration::{has_collaboration_stopped, sha256_hex};
use crate::mcp_session_read_helpers::normalize_meta_from_fields;
use lody_app::{
    SessionInboxDeliverMetadata, SessionInboxDeliverOutcome, SessionInboxDeliverRequest,
};
use lody_ports::{
    DataPlaneRoom, LoroSessionDocMutation, PortError, PortErrorKind, PortResult, TurnId,
    VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

fn deterministic_turn_id_from_digest(hex_digest: &str) -> String {
    let mut bytes = [0u8; 16];
    for (idx, slot) in bytes.iter_mut().enumerate() {
        let start = idx * 2;
        *slot = u8::from_str_radix(&hex_digest[start..start + 2], 16).unwrap_or(0);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
    )
}

fn build_external_author(source: &str, metadata: Option<&SessionInboxDeliverMetadata>) -> Value {
    let mut author = Map::new();
    author.insert("v".to_string(), json!(1));
    author.insert("kind".to_string(), json!("external"));
    author.insert("source".to_string(), json!(source));
    if let Some(meta) = metadata {
        if let Some(label) = meta
            .label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            author.insert("label".to_string(), json!(label));
        }
        if let Some(artifact) = meta
            .artifact
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            author.insert("artifact".to_string(), json!(artifact));
        }
        if let Some(event_type) = meta
            .event_type
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            author.insert("eventType".to_string(), json!(event_type));
        }
    }
    Value::Object(author)
}

fn candidate_workspaces(rt: &DaemonRuntime) -> Vec<WorkspaceId> {
    let mut out: Vec<WorkspaceId> = rt
        .workspaces
        .read()
        .list_views()
        .into_iter()
        .map(|view| view.workspace_id)
        .collect();
    let local = WorkspaceId("local".to_string());
    if !out.contains(&local) {
        out.push(local);
    }
    out
}

impl DaemonRuntime {
    pub(crate) async fn deliver_session_inbox_async(
        &self,
        caller: &VerifiedPrincipal,
        req: SessionInboxDeliverRequest,
    ) -> PortResult<SessionInboxDeliverOutcome> {
        let rt = self.clone();
        let owner_user_id = caller
            .effective_user_id()
            .map(|u| u.0.clone())
            .unwrap_or_default();
        tokio::task::spawn_blocking(move || rt.deliver_session_inbox_blocking(&owner_user_id, req))
            .await
            .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
    }

    pub(crate) fn deliver_session_inbox_blocking(
        &self,
        owner_user_id: &str,
        req: SessionInboxDeliverRequest,
    ) -> PortResult<SessionInboxDeliverOutcome> {
        let Some(runner) = self.loro_runner.as_ref() else {
            return Ok(SessionInboxDeliverOutcome::Retry {
                reason: "workspace_syncing".to_string(),
            });
        };
        let dp = &runner.data_plane;
        let sid = req.session_id.0.clone();
        let now = self.deps.clock.now_epoch_ms().as_i64();

        let mut matched = None;
        for ws in candidate_workspaces(self) {
            if let Ok(Some(meta)) = dp.read_session_meta_entry(&ws, &sid) {
                let raw_fields = dp
                    .list_workspace_session_meta_fields(&ws)
                    .unwrap_or_default()
                    .into_iter()
                    .find(|(id, _)| id == &sid)
                    .map(|(_, fields)| fields)
                    .unwrap_or_default();
                matched = Some((ws, meta, raw_fields));
                break;
            }
        }

        let Some((ws, meta, raw_fields)) = matched else {
            return Ok(SessionInboxDeliverOutcome::Unsubscribe {
                reason: "session_not_found".to_string(),
            });
        };
        if meta.is_deleted || raw_fields.get("isDeleted").and_then(Value::as_bool) == Some(true) {
            return Ok(SessionInboxDeliverOutcome::Unsubscribe {
                reason: "session_deleted".to_string(),
            });
        }
        if meta.is_archived {
            return Ok(SessionInboxDeliverOutcome::Unsubscribe {
                reason: "session_archived".to_string(),
            });
        }
        if meta.machine_id != self.deps.machine_id.0 {
            return Ok(SessionInboxDeliverOutcome::Unsubscribe {
                reason: "session_not_owned".to_string(),
            });
        }

        let normalized = normalize_meta_from_fields(&sid, &raw_fields, now);
        let metas = BTreeMap::from([(sid.clone(), normalized)]);
        let fields_map = BTreeMap::from([(sid.clone(), raw_fields.clone())]);
        if has_collaboration_stopped(&sid, &metas, &fields_map) {
            return Ok(SessionInboxDeliverOutcome::Unsubscribe {
                reason: "session_stopped".to_string(),
            });
        }

        // Fail closed for encrypted workspaces until machine-signed encrypted inbox
        // delivery lands in the follow-up E2EE inbox PR.
        if !matches!(
            self.resolve_workspace_mode(&ws)?,
            WorkspaceSecurityMode::Plaintext
        ) {
            return Ok(SessionInboxDeliverOutcome::Retry {
                reason: "encrypted_signing_unavailable".to_string(),
            });
        }

        let (operation_id, user_turn_id) = if let Some(dedupe_key) = req.dedupe_key.as_deref() {
            let digest = sha256_hex(&format!("{}:{sid}:{dedupe_key}", req.source));
            let op_id = format!("{}:{}", req.source, &digest[..32]);
            let turn_id = deterministic_turn_id_from_digest(&digest);
            (op_id, turn_id)
        } else {
            let turn_id = uuid::Uuid::new_v4().to_string();
            let op_id = format!("{}:{turn_id}", req.source);
            (op_id, turn_id)
        };

        let turn_id_typed = TurnId(user_turn_id.clone());
        let probe = self.deps.engine.probe_session_doc_automation_turn(
            &ws,
            &req.session_id,
            &operation_id,
            &turn_id_typed,
        )?;
        if probe.as_ref().is_some_and(|p| p.mq_unreadable) {
            return Ok(SessionInboxDeliverOutcome::Retry {
                reason: "session_inbox_deliver_failed".to_string(),
            });
        }
        if let Some(p) = probe {
            if p.in_message_queue {
                if let Some(sink) = self.push_sink_slot.read().clone() {
                    sink.notify_room_updated(
                        &ws.0,
                        DataPlaneRoom::Doc {
                            doc_id: format!("session-{sid}"),
                        },
                    );
                }
                return Ok(SessionInboxDeliverOutcome::Queued {
                    session_id: sid,
                    user_turn_id,
                    deduplicated: Some(true),
                });
            }
            if p.in_doc_history || p.handled_by_meta || p.processing_matches || p.ledger_present {
                return Ok(SessionInboxDeliverOutcome::Queued {
                    session_id: sid,
                    user_turn_id,
                    deduplicated: Some(true),
                });
            }
        }

        let is_roost = meta.history_backend.as_deref() == Some("roost");
        let previous = meta
            .latest_user_msg_id
            .as_deref()
            .map(|id| {
                if is_roost {
                    return Ok(dp
                        .roost_read_raw_entries(&ws, &sid)?
                        .into_iter()
                        .rev()
                        .find(|row| row.get("id").and_then(Value::as_str) == Some(id)));
                }
                dp.read_loro_session_history_entry(&ws, &sid, id)
            })
            .transpose()?
            .flatten();

        let mut config = json!({
            "prompt": req.message,
            "inputBlocks": [{ "type": "text", "text": req.message }],
            "agentConfigId": meta.agent_config_id,
            "cliType": meta.cli_type,
            "agentType": meta.agent_type,
        });
        if let Some(acp_sid) = meta.acp_session_id.as_deref().filter(|s| !s.is_empty()) {
            config["resume"] = json!(acp_sid);
        }
        if let Some(prior) = previous.as_ref().and_then(|v| v.get("inputConfig")) {
            for key in [
                "modeId",
                "modelId",
                "configOptionValues",
                "memory",
                "mcpServerIds",
                "agentRoleId",
                "agentRoleRevision",
                "agentRoleSnapshot",
            ] {
                if let Some(value) = prior.get(key) {
                    config[key] = value.clone();
                }
            }
        }

        let effective_user_id = if !owner_user_id.trim().is_empty() {
            owner_user_id.to_string()
        } else {
            meta.owner_user_id.clone().unwrap_or_default()
        };
        let author = build_external_author(&req.source, req.metadata.as_ref());

        dp.mutate_loro_session_doc(
            &ws,
            &sid,
            is_roost,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: json!({
                    "task": req.message,
                    "userTurnId": user_turn_id,
                    "operationId": operation_id,
                    "userId": effective_user_id,
                    "author": author,
                    "acpSessionConfig": config,
                    "paused": false,
                    "createdAt": now,
                }),
            },
        )?;
        dp.update_loro_session_meta_fields(
            &ws,
            &sid,
            &BTreeMap::from([
                ("lastMessageAt".into(), json!(now)),
                ("lastActivityAt".into(), json!(now)),
                ("messageQueueUpdatedAt".into(), json!(now)),
            ]),
        )?;
        if let Some(sink) = self.push_sink_slot.read().clone() {
            sink.notify_room_updated(
                &ws.0,
                DataPlaneRoom::Doc {
                    doc_id: format!("session-{sid}"),
                },
            );
        }

        Ok(SessionInboxDeliverOutcome::Queued {
            session_id: sid,
            user_turn_id,
            deduplicated: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::deterministic_turn_id_from_digest;
    use crate::mcp_session_orchestration::sha256_hex;

    #[test]
    fn deterministic_turn_id_matches_ts_uuid_v5_bit_layout() {
        let digest = sha256_hex("external:sess-1:key-1");
        let turn_id = deterministic_turn_id_from_digest(&digest);
        assert_eq!(turn_id.len(), 36);
        let parts: Vec<&str> = turn_id.split('-').collect();
        assert_eq!(parts.len(), 5);
        assert!(parts[2].starts_with('5'));
        let variant_nibble = u8::from_str_radix(&parts[3][..1], 16).unwrap();
        assert!((0x8..=0xb).contains(&variant_nibble));
        assert_eq!(turn_id, deterministic_turn_id_from_digest(&digest));
    }
}
