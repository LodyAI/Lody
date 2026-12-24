use crate::DaemonRuntime;
use crate::mcp_session_orchestration::{has_collaboration_stopped, sha256_hex};
use crate::mcp_session_read_helpers::normalize_meta_from_fields;
use lody_app::{
    SessionInboxDeliverMetadata, SessionInboxDeliverOutcome, SessionInboxDeliverRequest,
};
use lody_ports::{
    DataPlaneRoom, LocalProjectId, LoroSessionDocMutation, MachineAccessCheck,
    MachineAccessDecision, PortError, PortErrorKind, PortResult, RemoteRoomConnectionSyncStatus,
    TurnId, UserId, VerifiedPrincipal, WorkspaceId, WorkspaceSecurityMode,
};
use lody_telemetry::ResultObserveExt as _;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

fn is_local_workspace(ws: &WorkspaceId) -> bool {
    ws.0 == "local" || ws.0.starts_with("lw_")
}

fn format_iso_utc(epoch_ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(epoch_ms)
        .unwrap_or(chrono::DateTime::<chrono::Utc>::UNIX_EPOCH)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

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

enum EditAccessOutcome {
    Allowed,
    Denied,
    Unknown,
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

    fn has_unattached_active_catalog_workspace(&self) -> bool {
        let Some(dir) = self.project_catalog_data_dir.as_deref() else {
            return false;
        };
        let Ok(raw) = std::fs::read_to_string(dir.join("workspace-catalog.json")) else {
            return false;
        };
        let Ok(catalog) = serde_json::from_str::<Value>(&raw) else {
            return false;
        };
        let Some(rows) = catalog["workspaces"].as_array() else {
            return false;
        };
        let attached: std::collections::BTreeSet<String> = self
            .workspaces
            .read()
            .list_views()
            .into_iter()
            .map(|v| v.workspace_id.0)
            .collect();
        rows.iter().any(|row| {
            let Some(id) = row["workspaceId"].as_str().filter(|s| !s.is_empty()) else {
                return false;
            };
            if is_local_workspace(&WorkspaceId(id.to_string())) {
                return false;
            }
            let active = row["state"].as_str().is_none_or(|s| s == "active");
            active && !attached.contains(id)
        })
    }

    /// A Session missing here may simply not have arrived while a mount is still syncing its list.
    fn has_mount_waiting_for_first_sync(&self) -> bool {
        let syncs = self.remote_sync_handle.read().is_some();
        self.workspaces.read().list_views().iter().any(|mount| {
            matches!(mount.security_mode, WorkspaceSecurityMode::Unknown)
                || (syncs
                    && !is_local_workspace(&mount.workspace_id)
                    && self.data_plane.as_ref().is_some_and(|dp| {
                        matches!(
                            dp.remote_room_connection_sync_status(
                                &mount.workspace_id,
                                &DataPlaneRoom::Meta,
                            ),
                            Ok(RemoteRoomConnectionSyncStatus::Syncing { .. })
                        )
                    }))
        })
    }

    fn is_inbox_startup_sync_pending(&self) -> bool {
        if self.has_mount_waiting_for_first_sync() {
            return true;
        }
        if self.has_unattached_active_catalog_workspace() {
            return true;
        }
        if let Some(backend) = self.deps.backend.as_ref()
            && backend.control_plane().has_authenticated_session() == Some(true)
        {
            let has_cloud_mount = self
                .workspaces
                .read()
                .list_views()
                .iter()
                .any(|v| !is_local_workspace(&v.workspace_id));
            if !has_cloud_mount {
                return true;
            }
        }
        false
    }

    fn verify_inbox_edit_access(
        &self,
        ws: &WorkspaceId,
        owner_user_id: &str,
        local_project_id: Option<LocalProjectId>,
    ) -> EditAccessOutcome {
        if is_local_workspace(ws) {
            return EditAccessOutcome::Allowed;
        }
        let Some(backend) = self.deps.backend.as_ref() else {
            return EditAccessOutcome::Unknown;
        };
        if backend.control_plane().has_authenticated_session() == Some(false) {
            return EditAccessOutcome::Unknown;
        }
        let check = MachineAccessCheck {
            workspace_id: ws.clone(),
            requester_user_id: UserId(owner_user_id.to_string()),
            machine_id: Some(self.deps.machine_id.clone()),
            local_project_id,
        };
        match backend.control_plane().verify_machine_access(&check) {
            Ok(MachineAccessDecision::Allowed) => EditAccessOutcome::Allowed,
            Ok(MachineAccessDecision::Denied { .. }) => EditAccessOutcome::Denied,
            Err(_) => EditAccessOutcome::Unknown,
        }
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
        let mut had_read_error = false;
        for ws in candidate_workspaces(self) {
            match dp.read_session_meta_entry(&ws, &sid) {
                Ok(Some(meta)) => {
                    let Ok(all_fields) = dp.list_workspace_session_meta_fields(&ws) else {
                        return Ok(SessionInboxDeliverOutcome::Retry {
                            reason: "session_inbox_deliver_failed".to_string(),
                        });
                    };
                    let Some((_, raw_fields)) = all_fields.into_iter().find(|(id, _)| id == &sid)
                    else {
                        return Ok(SessionInboxDeliverOutcome::Retry {
                            reason: "session_inbox_deliver_failed".to_string(),
                        });
                    };
                    matched = Some((ws, meta, raw_fields));
                    break;
                }
                Ok(None) => {}
                Err(_) => {
                    had_read_error = true;
                }
            }
        }

        let Some((ws, meta, raw_fields)) = matched else {
            if had_read_error {
                return Ok(SessionInboxDeliverOutcome::Retry {
                    reason: "session_inbox_deliver_failed".to_string(),
                });
            }
            if self.is_inbox_startup_sync_pending() {
                return Ok(SessionInboxDeliverOutcome::Retry {
                    reason: "workspace_syncing".to_string(),
                });
            }
            return Ok(SessionInboxDeliverOutcome::Unsubscribe {
                reason: "session_not_found".to_string(),
            });
        };
        if crate::cloud_mounts::is_cloud_workspace_removed(self, &ws) {
            return Ok(SessionInboxDeliverOutcome::Unsubscribe {
                reason: "workspace_unavailable".to_string(),
            });
        }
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

        let effective_user_id = if !owner_user_id.trim().is_empty() && !is_local_workspace(&ws) {
            owner_user_id.to_string()
        } else {
            meta.owner_user_id.clone().unwrap_or_default()
        };
        let local_project_id = raw_fields
            .get("project")
            .and_then(|p| p.get("localProjectId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| LocalProjectId(s.to_string()));
        match self.verify_inbox_edit_access(&ws, &effective_user_id, local_project_id) {
            EditAccessOutcome::Allowed => {}
            EditAccessOutcome::Denied => {
                return Ok(SessionInboxDeliverOutcome::Unsubscribe {
                    reason: "permission_denied".to_string(),
                });
            }
            EditAccessOutcome::Unknown => {
                return Ok(SessionInboxDeliverOutcome::Retry {
                    reason: "permission_unconfirmed".to_string(),
                });
            }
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

        let mut e2ee_intent = None;
        if !matches!(
            self.resolve_workspace_mode(&ws)?,
            WorkspaceSecurityMode::Plaintext
        ) {
            let trust = self.e2ee_gateway.trust_port();
            e2ee_intent = crate::machine_input_intent::maybe_sign_machine_turn_input(
                self.deps.engine.as_ref(),
                trust.as_ref(),
                &ws,
                &self.deps.machine_id,
                &meta.machine_id,
                &sid,
                &user_turn_id,
                &config,
                None,
                None,
                None,
            )
            .warn_on_err("session_inbox.sign_machine_input")
            .flatten();
            if e2ee_intent.is_none() {
                return Ok(SessionInboxDeliverOutcome::Retry {
                    reason: "encrypted_signing_unavailable".to_string(),
                });
            }
        }

        let author = build_external_author(&req.source, req.metadata.as_ref());
        let now_iso = format_iso_utc(now);
        let mut item_map = Map::new();
        item_map.insert("task".to_string(), json!(req.message));
        item_map.insert("userTurnId".to_string(), json!(user_turn_id));
        item_map.insert("operationId".to_string(), json!(operation_id));
        item_map.insert("userId".to_string(), json!(effective_user_id));
        item_map.insert("author".to_string(), author);
        item_map.insert("acpSessionConfig".to_string(), config);
        item_map.insert("isEditing".to_string(), json!(false));
        item_map.insert("paused".to_string(), json!(false));
        item_map.insert("timestamp".to_string(), json!(now_iso));
        item_map.insert("createdAt".to_string(), json!(now));
        if let Some(intent) = e2ee_intent {
            item_map.insert("e2eeIntent".to_string(), json!(intent));
        }
        if let Some(project) = raw_fields.get("project").filter(|v| !v.is_null()) {
            item_map.insert("project".to_string(), project.clone());
        }

        dp.mutate_loro_session_doc(
            &ws,
            &sid,
            is_roost,
            &LoroSessionDocMutation::EnqueueMqMessage {
                item: Value::Object(item_map),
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
