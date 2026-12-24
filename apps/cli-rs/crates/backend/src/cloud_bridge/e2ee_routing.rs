use super::CloudCoordinator;
use crate::cloud_link::{E2eeStreamsPayloadKind, E2eeStreamsTarget, WorkspaceStreamMode};
use crate::loro_streams::{
    durable_stream_url, machine_flock_stream_url_in_bucket, meta_stream_url_in_bucket,
    schedule_doc_stream_url_in_bucket, schedule_registry_stream_url_in_bucket,
    session_doc_stream_url_in_bucket,
};
use lody_ports::{DataPlaneRoom, PortError, PortResult};

pub(super) type OpenedRoomBootstrap = (Option<Vec<u8>>, Vec<Vec<u8>>);

impl CloudCoordinator {
    pub(super) fn workspace_stream_mode(&self, workspace_id: &str) -> WorkspaceStreamMode {
        self.e2ee_provider
            .read()
            .as_ref()
            .map_or(WorkspaceStreamMode::Plaintext, |provider| {
                provider.workspace_stream_mode(workspace_id)
            })
    }

    pub(super) fn workspace_bucket_id(&self, workspace_id: &str) -> &'static str {
        self.workspace_stream_mode(workspace_id).bucket_id()
    }

    pub(super) fn check_remote_pulls_allowed(&self, workspace_id: &str) -> PortResult<()> {
        if let Some(provider) = self.e2ee_provider.read().as_ref()
            && provider.workspace_stream_mode(workspace_id) == WorkspaceStreamMode::Encrypted
            && !provider.allows_remote_pulls(workspace_id)?
        {
            return Err(PortError::capability_unavailable(
                "e2ee workspace remote pulls held due to mount state",
            ));
        }
        Ok(())
    }

    pub(super) fn meta_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        meta_stream_url_in_bucket(gateway_base_url, bucket, workspace_id).unwrap_or_else(|_| {
            durable_stream_url(gateway_base_url, &format!("{workspace_id}:meta"))
        })
    }

    pub(super) fn machine_flock_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
        machine_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        machine_flock_stream_url_in_bucket(gateway_base_url, bucket, workspace_id, machine_id)
            .unwrap_or_else(|_| {
                durable_stream_url(gateway_base_url, &format!("{workspace_id}:mf:{machine_id}"))
            })
    }

    pub(super) fn session_doc_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
        session_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        session_doc_stream_url_in_bucket(gateway_base_url, bucket, workspace_id, session_id)
            .unwrap_or_else(|_| {
                durable_stream_url(gateway_base_url, &format!("{workspace_id}:s:{session_id}"))
            })
    }

    pub(super) fn schedule_registry_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        schedule_registry_stream_url_in_bucket(gateway_base_url, bucket, workspace_id)
            .unwrap_or_else(|_| durable_stream_url(gateway_base_url, &format!("{workspace_id}:sr")))
    }

    pub(super) fn schedule_doc_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
        schedule_id: &str,
    ) -> String {
        let bucket = self.workspace_bucket_id(workspace_id);
        schedule_doc_stream_url_in_bucket(gateway_base_url, bucket, workspace_id, schedule_id)
            .unwrap_or_else(|_| {
                durable_stream_url(
                    gateway_base_url,
                    &format!("{workspace_id}:schedule:{schedule_id}"),
                )
            })
    }

    pub(super) fn e2ee_target_for_room(room: &DataPlaneRoom) -> PortResult<E2eeStreamsTarget> {
        match room {
            DataPlaneRoom::Meta => Ok(E2eeStreamsTarget::Meta),
            DataPlaneRoom::Doc { doc_id } => Ok(E2eeStreamsTarget::Doc {
                doc_id: doc_id.clone(),
            }),
            DataPlaneRoom::FlockDoc { flock_doc_id } => Ok(E2eeStreamsTarget::Flock {
                flock_doc_id: flock_doc_id.clone(),
            }),
            DataPlaneRoom::RoostStream { session_id } => Ok(E2eeStreamsTarget::Roost {
                session_id: session_id.clone(),
            }),
        }
    }

    pub(super) async fn seal_outbound_room_delta(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        raw: Vec<u8>,
    ) -> PortResult<Vec<u8>> {
        let Some(provider) = self.e2ee_provider.read().clone() else {
            return Ok(raw);
        };
        if provider.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Encrypted {
            return Ok(raw);
        }
        if !provider.allows_remote_writes(workspace_id)? {
            return Err(PortError::capability_unavailable(
                "e2ee workspace remote writes held due to mount state",
            ));
        }
        let target = Self::e2ee_target_for_room(room)?;
        provider
            .prepare_streams_target(workspace_id, &target)
            .await?;
        provider.seal_streams_payload(workspace_id, &target, &[raw])
    }

    pub(super) async fn open_inbound_room_bootstrap(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        snapshot: Option<Vec<u8>>,
        snapshot_offset: Option<&str>,
        items: Vec<Vec<u8>>,
    ) -> PortResult<OpenedRoomBootstrap> {
        let Some(provider) = self.e2ee_provider.read().clone() else {
            return Ok((snapshot, items));
        };
        if provider.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Encrypted {
            return Ok((snapshot, items));
        }
        if !provider.allows_remote_pulls(workspace_id)? {
            return Err(PortError::capability_unavailable(
                "e2ee workspace remote pulls held due to mount state",
            ));
        }
        let target = Self::e2ee_target_for_room(room)?;
        provider
            .prepare_streams_target(workspace_id, &target)
            .await?;
        let opened_snapshot = match snapshot {
            Some(wire) => {
                let mut parts = provider.open_streams_payload(
                    workspace_id,
                    &target,
                    E2eeStreamsPayloadKind::Snapshot,
                    snapshot_offset,
                    &wire,
                )?;
                parts.pop()
            }
            None => None,
        };
        let mut opened_items = Vec::with_capacity(items.len());
        for wire in &items {
            opened_items.extend(provider.open_streams_payload(
                workspace_id,
                &target,
                E2eeStreamsPayloadKind::UpdateBatch,
                None,
                wire,
            )?);
        }
        Ok((opened_snapshot, opened_items))
    }

    pub(super) async fn open_inbound_room_items(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        items: &[Vec<u8>],
    ) -> PortResult<Vec<Vec<u8>>> {
        let Some(provider) = self.e2ee_provider.read().clone() else {
            return Ok(items.to_vec());
        };
        if provider.workspace_stream_mode(workspace_id) != WorkspaceStreamMode::Encrypted {
            return Ok(items.to_vec());
        }
        if !provider.allows_remote_pulls(workspace_id)? {
            return Err(PortError::capability_unavailable(
                "e2ee workspace remote pulls held due to mount state",
            ));
        }
        let target = Self::e2ee_target_for_room(room)?;
        provider
            .prepare_streams_target(workspace_id, &target)
            .await?;
        let mut opened_items = Vec::with_capacity(items.len());
        for wire in items {
            opened_items.extend(provider.open_streams_payload(
                workspace_id,
                &target,
                E2eeStreamsPayloadKind::UpdateBatch,
                None,
                wire,
            )?);
        }
        Ok(opened_items)
    }

    pub(super) fn record_retained_observer(&self, workspace_id: &str, room: &DataPlaneRoom) {
        self.retained_observers
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .insert(room.clone());
    }

    pub(super) fn remove_retained_observer(&self, workspace_id: &str, room: &DataPlaneRoom) {
        let mut guard = self.retained_observers.lock();
        if let Some(rooms) = guard.get_mut(workspace_id) {
            rooms.remove(room);
            if rooms.is_empty() {
                guard.remove(workspace_id);
            }
        }
    }

    pub(super) fn replay_retained_observers(
        self: &std::sync::Arc<Self>,
        link: &std::sync::Arc<crate::cloud_link::WorkspaceCloudLink>,
        gateway_base_url: &str,
    ) {
        let rooms: Vec<DataPlaneRoom> = self
            .retained_observers
            .lock()
            .get(&link.workspace_id)
            .map(|set| set.iter().cloned().collect())
            .unwrap_or_default();
        for room in rooms {
            match room {
                DataPlaneRoom::Doc { doc_id } => {
                    if let Some(sid) = doc_id.strip_prefix("session-") {
                        self.request_session_watcher(
                            std::sync::Arc::clone(link),
                            gateway_base_url,
                            sid.to_string(),
                            super::SessionWatcherDemand::RetainObserver,
                        );
                    }
                }
                DataPlaneRoom::RoostStream { session_id } => {
                    self.roost.request_session_sync(
                        std::sync::Arc::clone(link),
                        gateway_base_url,
                        session_id,
                        crate::roost_transport::RoostSessionDemand::RetainObserver,
                    );
                }
                _ => {}
            }
        }
    }

    pub(super) fn presence_url_for_workspace(
        &self,
        gateway_base_url: &str,
        workspace_id: &str,
    ) -> String {
        format!(
            "{}?ephemeral=presence",
            self.meta_url_for_workspace(gateway_base_url, workspace_id)
        )
    }

    pub(super) fn active_session_presence_for_heartbeat(
        &self,
        workspace_id: &str,
        mode: WorkspaceStreamMode,
    ) -> Vec<(String, serde_json::Value)> {
        let map = self.active_session_presence.lock();
        map.iter()
            .filter(|((ws, sid), _)| {
                ws == workspace_id
                    && (mode == WorkspaceStreamMode::Plaintext || is_minimal_uuid_session_id(sid))
            })
            .filter_map(|((_, sid), st)| {
                let out = match mode {
                    WorkspaceStreamMode::Plaintext => st.clone(),
                    WorkspaceStreamMode::Encrypted => sanitize_encrypted_session_status(st)?,
                };
                Some((sid.clone(), out))
            })
            .collect()
    }

    pub(super) fn push_session_presence_inner(
        self: &std::sync::Arc<Self>,
        rt: &tokio::runtime::Handle,
        workspace_id: &str,
        session_id: &str,
        status: Option<serde_json::Value>,
    ) {
        use base64::Engine as _;
        use lody_telemetry::ResultObserveExt as _;
        if status
            .as_ref()
            .is_some_and(super::sync_bridge::is_working_session_presence_status)
        {
            self.notify_working_presence_heartbeat();
        }
        let mode = self.workspace_stream_mode(workspace_id);
        if mode == WorkspaceStreamMode::Encrypted && !is_minimal_uuid_session_id(session_id) {
            return;
        }
        let outbound = match (mode, status) {
            (WorkspaceStreamMode::Encrypted, Some(v)) => sanitize_encrypted_session_status(&v),
            (_, other) => other,
        };
        {
            let mut active = self.active_session_presence.lock();
            let key = (workspace_id.to_string(), session_id.to_string());
            match &outbound {
                Some(v) => {
                    active.insert(key, v.clone());
                }
                None => {
                    active.remove(&key);
                }
            }
        }
        let Some(link) = self.workspace_link_for(workspace_id) else {
            return;
        };
        let Ok(snap) = link.auth.current() else {
            return;
        };
        let now_ms = self.ctx.clock.now_epoch_ms().as_u64();
        let Ok(Some(b64)) = self.ctx.sync_port.encode_session_presence(
            &self.ctx.machine_id,
            &self.presence_instance_id,
            session_id,
            outbound.as_ref(),
            now_ms,
        ) else {
            return;
        };
        let Ok(raw) = base64::engine::general_purpose::STANDARD.decode(&b64) else {
            return;
        };
        let url = self.presence_url_for_workspace(&snap.gateway_base_url, workspace_id);
        let coord = std::sync::Arc::clone(self);
        rt.spawn(async move {
            coord
                .post_with_auth_retry(&link, &url, raw)
                .await
                .log_warn_if_err("cloud_bridge.push_session_presence");
        });
    }
}

/// Strict allowlist matching `MinimalUuidIdSchema` in `packages/shared/src/presence.ts`.
pub(super) fn is_minimal_uuid_session_id(session_id: &str) -> bool {
    session_id.len() == 36
        && session_id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// Strict allowlist matching `MinimalActiveSessionStatusSchema` in `packages/shared/src/presence.ts`.
/// Never forwards arbitrary text, tool names, or detail strings on encrypted presence.
pub(super) fn sanitize_encrypted_session_status(
    status: &serde_json::Value,
) -> Option<serde_json::Value> {
    let obj = status.as_object()?;
    match obj.get("type").and_then(serde_json::Value::as_str)? {
        "running" => {
            let mut out = serde_json::Map::new();
            out.insert("type".to_string(), serde_json::json!("running"));
            if obj.get("activity").and_then(serde_json::Value::as_str) == Some("image_generation") {
                out.insert(
                    "activity".to_string(),
                    serde_json::json!("image_generation"),
                );
            }
            if obj.get("phase").and_then(serde_json::Value::as_str) == Some("finalizing") {
                out.insert("phase".to_string(), serde_json::json!("finalizing"));
            }
            Some(serde_json::Value::Object(out))
        }
        "requestPermission" => Some(serde_json::json!({ "type": "requestPermission" })),
        "initializing" => {
            let mut out = serde_json::Map::new();
            out.insert("type".to_string(), serde_json::json!("initializing"));
            if let Some(stage) = obj.get("stage").and_then(serde_json::Value::as_str)
                && matches!(stage, "git-clone" | "managed-runtime" | "acp" | "resuming")
            {
                out.insert("stage".to_string(), serde_json::json!(stage));
            }
            Some(serde_json::Value::Object(out))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn encrypted_session_presence_allowlist_strips_plaintext_and_checks_uuid() {
        assert!(is_minimal_uuid_session_id(
            "12345678-1234-4123-8123-123456789abc"
        ));
        assert!(!is_minimal_uuid_session_id("secret-session-name"));

        let running = sanitize_encrypted_session_status(&json!({
            "type": "running",
            "activity": "image_generation",
            "phase": "finalizing",
            "detail": "MUST NOT LEAK",
            "toolName": "bash"
        }))
        .expect("running allowed");
        assert_eq!(
            running,
            json!({ "type": "running", "activity": "image_generation", "phase": "finalizing" })
        );

        let running_unknown = sanitize_encrypted_session_status(&json!({
            "type": "running",
            "activity": "secret_activity",
            "phase": "secret_phase"
        }))
        .expect("unknown optional enum stripped");
        assert_eq!(running_unknown, json!({ "type": "running" }));

        let init = sanitize_encrypted_session_status(&json!({
            "type": "initializing",
            "stage": "acp",
            "detail": "/Users/alice/private-repo"
        }))
        .expect("initializing allowed");
        assert_eq!(init, json!({ "type": "initializing", "stage": "acp" }));

        assert_eq!(
            sanitize_encrypted_session_status(&json!({
                "type": "requestPermission",
                "command": "rm -rf /secret"
            })),
            Some(json!({ "type": "requestPermission" }))
        );
        assert_eq!(
            sanitize_encrypted_session_status(&json!({ "type": "idle" })),
            None
        );
    }
}
