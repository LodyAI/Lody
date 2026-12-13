//! Remote machine presence, flock synchronization, and session dispatch helpers
//! for [`super::CloudCoordinator`] and [`super::CloudSyncHandle`].
use super::{CloudCoordinator, DataPlaneRoom, WorkspaceCloudLink};
use crate::loro_streams::{
    SseEvent, machine_flock_stream_url, meta_stream_url, session_doc_stream_url,
};
use lody_ports::{PortError, PortErrorKind, PortResult, RemoteMachinePresence, RemoteSyncHandle};
use loro::LoroValue;
use loro::awareness::EphemeralStore;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

const LODY_PRESENCE_TTL_MS: i128 = 90_000;
const LINK_READY_WAIT: Duration = Duration::from_secs(5);
const REMOTE_DISPATCH_FLUSH_WAIT: Duration = Duration::from_secs(8);

pub(super) struct WorkspacePresenceState {
    pub(super) store: EphemeralStore,
    pub(super) synced: bool,
}

impl Default for WorkspacePresenceState {
    fn default() -> Self {
        Self {
            store: EphemeralStore::new(LODY_PRESENCE_TTL_MS as i64),
            synced: false,
        }
    }
}

fn loro_value_as_i128(val: &LoroValue) -> Option<i128> {
    match val {
        LoroValue::I64(i) => Some(i128::from(*i)),
        LoroValue::Double(f) if f.is_finite() => Some(*f as i128),
        _ => None,
    }
}

fn apply_presence_sse_event(
    map: &mut std::collections::BTreeMap<String, WorkspacePresenceState>,
    workspace_id: &str,
    ev: &SseEvent,
) {
    if ev.event_type != "bootstrap" && ev.event_type != "data" {
        return;
    }
    let Some(bytes) = ev.decode_base64() else {
        return;
    };
    let entry = map.entry(workspace_id.to_string()).or_default();
    if !bytes.is_empty() && entry.store.apply(&bytes).is_err() {
        return;
    }
    entry.synced = true;
}

fn read_machine_presence_from_states(
    map: &std::collections::BTreeMap<String, WorkspacePresenceState>,
    workspace_id: &str,
    local_machine_id: &str,
    machine_id: &str,
    now_ms: i128,
) -> RemoteMachinePresence {
    if machine_id == local_machine_id {
        return RemoteMachinePresence::Online;
    }
    let Some(state) = map.get(workspace_id) else {
        return RemoteMachinePresence::Unknown;
    };
    if !state.synced {
        return RemoteMachinePresence::Unknown;
    }
    for val in state.store.get_all_states().values() {
        let LoroValue::Map(fields) = val else {
            continue;
        };
        let is_machine = matches!(
            fields.get("kind"),
            Some(LoroValue::String(k)) if k.as_str() == "machine"
        );
        let matches_id = matches!(
            fields.get("machineId"),
            Some(LoroValue::String(mid)) if mid.as_str() == machine_id
        );
        if !is_machine || !matches_id {
            continue;
        }
        let Some(updated_at) = fields.get("updatedAt").and_then(loro_value_as_i128) else {
            continue;
        };
        if now_ms - updated_at < LODY_PRESENCE_TTL_MS {
            return RemoteMachinePresence::Online;
        }
    }
    RemoteMachinePresence::Offline
}

impl CloudCoordinator {
    pub(super) fn handle_presence_sse_event(&self, workspace_id: &str, ev: &SseEvent) {
        let mut map = self.presence_states.lock();
        apply_presence_sse_event(&mut map, workspace_id, ev);
    }

    pub(super) fn read_machine_presence(
        &self,
        workspace_id: &str,
        machine_id: &str,
    ) -> RemoteMachinePresence {
        let now_ms = i128::from(self.ctx.clock.now_epoch_ms().as_u64());
        let map = self.presence_states.lock();
        read_machine_presence_from_states(
            &map,
            workspace_id,
            &self.ctx.machine_id,
            machine_id,
            now_ms,
        )
    }

    async fn wait_for_workspace_link(
        &self,
        workspace_id: &str,
    ) -> PortResult<Arc<WorkspaceCloudLink>> {
        if let Some(link) = self.workspace_link_for(workspace_id) {
            if !link.cancel.is_cancelled() && !link.auth.is_revoked() {
                return Ok(link);
            }
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("workspace '{workspace_id}' cloud link is closed"),
            ));
        }

        let deadline = tokio::time::Instant::now() + LINK_READY_WAIT;
        loop {
            if self.root_cancel.is_cancelled() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "cloud sync coordinator is shutting down",
                ));
            }
            let notified = self.link_ready_notify.notified();
            if let Some(link) = self.workspace_link_for(workspace_id) {
                if !link.cancel.is_cancelled() && !link.auth.is_revoked() {
                    return Ok(link);
                }
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    format!("workspace '{workspace_id}' cloud link is closed"),
                ));
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(PortError::retryable(
                    format!("workspace '{workspace_id}' cloud link is not ready yet"),
                    None,
                ));
            }
            tokio::select! {
                _ = self.root_cancel.cancelled() => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "cloud sync coordinator is shutting down",
                    ));
                }
                _ = tokio::time::sleep(remaining) => {}
                _ = notified => {}
            }
        }
    }

    pub(super) async fn refresh_workspace_meta(
        self: &Arc<Self>,
        workspace_id: &str,
    ) -> PortResult<()> {
        let link = self.wait_for_workspace_link(workspace_id).await?;
        let snap = link
            .auth
            .current_or_proactive_refresh(self.as_ref())
            .await?;
        let meta_entry = match self.get_room_entry(workspace_id, &DataPlaneRoom::Meta) {
            Some(entry) => entry,
            None => {
                let url = meta_stream_url(&snap.gateway_base_url, workspace_id);
                self.register_room_entry(workspace_id, DataPlaneRoom::Meta, url, true, false)
            }
        };
        drop(
            self.bootstrap_room_from_remote(workspace_id, &DataPlaneRoom::Meta, &meta_entry, &link)
                .await?,
        );
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, DataPlaneRoom::Meta);
        Ok(())
    }

    pub(super) async fn ensure_remote_machine_flock_synced(
        self: &Arc<Self>,
        workspace_id: &str,
        machine_id: &str,
    ) -> PortResult<()> {
        if machine_id == self.ctx.machine_id {
            return Ok(());
        }
        let link = self.wait_for_workspace_link(workspace_id).await?;
        let snap = link
            .auth
            .current_or_proactive_refresh(self.as_ref())
            .await?;
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{workspace_id}:mf:{machine_id}"),
        };
        let url = machine_flock_stream_url(&snap.gateway_base_url, workspace_id, machine_id);
        let entry = self.register_room_entry(workspace_id, room.clone(), url, true, true);
        let key = (workspace_id.to_string(), machine_id.to_string());
        let first_subscribe = self.synced_remote_flocks.lock().insert(key.clone());
        let next_offset = match self
            .bootstrap_room_from_remote(workspace_id, &room, &entry, &link)
            .await
        {
            Ok(offset) => offset,
            Err(err) => {
                if first_subscribe {
                    self.synced_remote_flocks.lock().remove(&key);
                }
                return Err(err);
            }
        };
        if first_subscribe {
            self.spawn_crdt_sse_loop(Arc::clone(&link), room.clone(), entry, next_offset);
        }
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, room);
        Ok(())
    }

    pub(super) async fn ensure_remote_session_synced(
        self: &Arc<Self>,
        workspace_id: &str,
        session_id: &str,
    ) -> PortResult<()> {
        let link = self.wait_for_workspace_link(workspace_id).await?;
        let snap = link
            .auth
            .current_or_proactive_refresh(self.as_ref())
            .await?;
        let room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };
        let url = session_doc_stream_url(&snap.gateway_base_url, workspace_id, session_id);
        let entry = self.register_room_entry(workspace_id, room.clone(), url, false, false);
        let key = (workspace_id.to_string(), session_id.to_string());
        let first_subscribe = self.synced_sessions.lock().insert(key.clone());
        let next_offset = match self
            .bootstrap_room_from_remote(workspace_id, &room, &entry, &link)
            .await
        {
            Ok(offset) => offset,
            Err(err) => {
                if first_subscribe {
                    self.synced_sessions.lock().remove(&key);
                }
                return Err(err);
            }
        };
        if first_subscribe {
            self.spawn_crdt_sse_loop(Arc::clone(&link), room.clone(), entry, next_offset);
        }
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, room);
        Ok(())
    }

    async fn flush_room_push_result(
        self: &Arc<Self>,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &Arc<RoomSyncEntry>,
        link: &Arc<WorkspaceCloudLink>,
    ) -> PortResult<()> {
        let res = {
            let _guard = entry.lock.lock().await;
            if link.cancel.is_cancelled() || link.auth.is_revoked() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "cloud sync link closed",
                ));
            }
            if !entry.dirty.load(Ordering::SeqCst) {
                return Ok(());
            }
            self.push_room_delta_locked(workspace_id, room, entry, link)
                .await
        };
        if let Err(ref err) = res {
            self.maybe_schedule_room_push_retry(workspace_id, room, entry, link, err);
        }
        res
    }

    pub(super) async fn dispatch_remote_session_rooms(
        self: &Arc<Self>,
        workspace_id: &str,
        session_id: &str,
    ) -> PortResult<()> {
        let link = self.wait_for_workspace_link(workspace_id).await?;
        let snap = link
            .auth
            .current_or_proactive_refresh(self.as_ref())
            .await?;
        let doc_room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };
        let doc_url = session_doc_stream_url(&snap.gateway_base_url, workspace_id, session_id);
        let doc_entry =
            self.register_room_entry(workspace_id, doc_room.clone(), doc_url, false, false);
        let key = (workspace_id.to_string(), session_id.to_string());
        let first_subscribe = self.synced_sessions.lock().insert(key.clone());

        if first_subscribe {
            match tokio::time::timeout(
                REMOTE_DISPATCH_FLUSH_WAIT,
                self.bootstrap_room_from_remote(workspace_id, &doc_room, &doc_entry, &link),
            )
            .await
            {
                Ok(Ok(next_offset)) => {
                    self.spawn_crdt_sse_loop(
                        Arc::clone(&link),
                        doc_room.clone(),
                        Arc::clone(&doc_entry),
                        next_offset,
                    );
                }
                Ok(Err(_)) | Err(_) => {
                    self.synced_sessions.lock().remove(&key);
                }
            }
        }

        // Push the session document before Meta so the remote executor finds the doc ready as
        // soon as Meta updates `latestUserMsgId`. Return errors before pushing Meta so failed
        // or timed-out doc pushes never publish an orphaned Meta pointer.
        doc_entry.dirty.store(true, Ordering::SeqCst);
        let doc_flush = tokio::time::timeout(
            REMOTE_DISPATCH_FLUSH_WAIT,
            self.flush_room_push_result(workspace_id, &doc_room, &doc_entry, &link),
        )
        .await;
        match doc_flush {
            Ok(Ok(())) => {}
            Ok(Err(err)) => return Err(err),
            Err(_) => {
                return Err(PortError::new(
                    PortErrorKind::Timeout,
                    format!("Timed out flushing remote session doc '{session_id}'"),
                ));
            }
        }

        let Some((meta_link, meta_entry)) =
            self.mark_room_dirty(workspace_id, &DataPlaneRoom::Meta)
        else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("Workspace Meta sync link unavailable for '{workspace_id}'"),
            ));
        };
        let meta_flush = tokio::time::timeout(
            REMOTE_DISPATCH_FLUSH_WAIT,
            self.flush_room_push_result(
                workspace_id,
                &DataPlaneRoom::Meta,
                &meta_entry,
                &meta_link,
            ),
        )
        .await;
        match meta_flush {
            Ok(Ok(())) => {}
            Ok(Err(err)) => return Err(err),
            Err(_) => {
                return Err(PortError::new(
                    PortErrorKind::Timeout,
                    format!("Timed out flushing workspace Meta for remote session '{session_id}'"),
                ));
            }
        }

        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, doc_room);
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, DataPlaneRoom::Meta);
        Ok(())
    }
}

impl RemoteSyncHandle for super::CloudSyncHandle {
    fn shutdown(&self) {
        self.root_cancel.cancel();
        self.coordinator.link_ready_notify.notify_waiters();
        let links: Vec<Arc<WorkspaceCloudLink>> = self
            .coordinator
            .workspace_links
            .lock()
            .values()
            .cloned()
            .collect();
        for link in links {
            link.shutdown();
        }
    }

    fn machine_presence(&self, workspace_id: &str, machine_id: &str) -> RemoteMachinePresence {
        self.coordinator
            .read_machine_presence(workspace_id, machine_id)
    }

    fn refresh_workspace_meta(&self, workspace_id: &str) -> PortResult<()> {
        let coord = Arc::clone(&self.coordinator);
        let ws = workspace_id.to_string();
        self.rt
            .block_on(async move { coord.refresh_workspace_meta(&ws).await })
    }

    fn ensure_remote_machine_flock_synced(
        &self,
        workspace_id: &str,
        machine_id: &str,
    ) -> PortResult<()> {
        let coord = Arc::clone(&self.coordinator);
        let ws = workspace_id.to_string();
        let mid = machine_id.to_string();
        self.rt
            .block_on(async move { coord.ensure_remote_machine_flock_synced(&ws, &mid).await })
    }

    fn ensure_remote_session_synced(&self, workspace_id: &str, session_id: &str) -> PortResult<()> {
        let coord = Arc::clone(&self.coordinator);
        let ws = workspace_id.to_string();
        let sid = session_id.to_string();
        self.rt
            .block_on(async move { coord.ensure_remote_session_synced(&ws, &sid).await })
    }

    fn dispatch_remote_session_rooms(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> PortResult<()> {
        let coord = Arc::clone(&self.coordinator);
        let ws = workspace_id.to_string();
        let sid = session_id.to_string();
        self.rt
            .block_on(async move { coord.dispatch_remote_session_rooms(&ws, &sid).await })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use std::collections::{BTreeMap, HashMap};

    fn encode_machine_presence(machine_id: &str, updated_at_ms: i64) -> String {
        let store = EphemeralStore::new(LODY_PRESENCE_TTL_MS as i64);
        let mut entry = HashMap::new();
        entry.insert("kind", LoroValue::String("machine".into()));
        entry.insert("machineId", LoroValue::String(machine_id.into()));
        entry.insert("instanceId", LoroValue::String("inst-1".into()));
        entry.insert("updatedAt", LoroValue::I64(updated_at_ms));
        store.set(
            &format!("machine:{machine_id}:inst-1"),
            LoroValue::from(entry),
        );
        STANDARD.encode(store.encode_all())
    }

    #[test]
    fn presence_transitions_between_unknown_offline_online_and_ttl_expired() {
        let mut states = BTreeMap::new();
        assert_eq!(
            read_machine_presence_from_states(&states, "ws_1", "m_local", "m_remote", 10_000),
            RemoteMachinePresence::Unknown
        );
        assert_eq!(
            read_machine_presence_from_states(&states, "ws_1", "m_local", "m_local", 10_000),
            RemoteMachinePresence::Online
        );

        apply_presence_sse_event(
            &mut states,
            "ws_1",
            &SseEvent {
                event_type: "bootstrap".to_string(),
                data: String::new(),
            },
        );
        assert_eq!(
            read_machine_presence_from_states(&states, "ws_1", "m_local", "m_remote", 10_000),
            RemoteMachinePresence::Offline
        );

        apply_presence_sse_event(
            &mut states,
            "ws_1",
            &SseEvent {
                event_type: "data".to_string(),
                data: encode_machine_presence("m_remote", 10_000),
            },
        );
        assert_eq!(
            read_machine_presence_from_states(&states, "ws_1", "m_local", "m_remote", 99_999),
            RemoteMachinePresence::Online
        );
        assert_eq!(
            read_machine_presence_from_states(&states, "ws_1", "m_local", "m_remote", 100_000),
            RemoteMachinePresence::Offline
        );
    }
}
