//! Remote machine presence, flock synchronization, and session dispatch helpers
//! for [`super::CloudCoordinator`] and [`super::CloudSyncHandle`].
use super::{CloudCoordinator, DataPlaneRoom, WorkspaceCloudLink};
use crate::loro_streams::SseEvent;
use lody_ports::{
    PortError, PortErrorKind, PortResult, RemoteMachinePresence, RemoteSyncHandle, WorkspaceId,
};
use loro::LoroValue;
use loro::awareness::EphemeralStore;
use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

pub(super) const LODY_PRESENCE_TTL_MS: i128 = 90_000;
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

pub(super) fn loro_value_as_i128(val: &LoroValue) -> Option<i128> {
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

fn has_fresh_desktop_foreground_presence(
    map: &std::collections::BTreeMap<String, WorkspacePresenceState>,
    user_id: &str,
    now_ms: i128,
) -> bool {
    for state in map.values() {
        if !state.synced {
            continue;
        }
        for val in state.store.get_all_states().values() {
            let LoroValue::Map(fields) = val else {
                continue;
            };
            let is_desktop = matches!(
                fields.get("kind"),
                Some(LoroValue::String(k)) if k.as_str() == "desktop-foreground"
            );
            let matches_user = matches!(
                fields.get("userId"),
                Some(LoroValue::String(uid)) if uid.as_str() == user_id
            );
            if !is_desktop || !matches_user {
                continue;
            }
            let Some(updated_at) = fields.get("updatedAt").and_then(loro_value_as_i128) else {
                continue;
            };
            if now_ms - updated_at < LODY_PRESENCE_TTL_MS {
                return true;
            }
        }
    }
    false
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
        if machine_id == self.ctx.machine_id {
            let active_link = self
                .workspace_link_for(workspace_id)
                .is_some_and(|link| !link.cancel.is_cancelled() && !link.auth.is_revoked());
            let online = self.registration.is_workspace_online(workspace_id);
            return if active_link && online {
                RemoteMachinePresence::Online
            } else {
                RemoteMachinePresence::Offline
            };
        }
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

    pub(super) fn is_recipient_desktop_open(&self, user_id: &str) -> bool {
        let now_ms = i128::from(self.ctx.clock.now_epoch_ms().as_u64());
        let map = self.presence_states.lock();
        has_fresh_desktop_foreground_presence(&map, user_id, now_ms)
    }

    pub(super) async fn wait_for_workspace_link(
        &self,
        workspace_id: &str,
    ) -> PortResult<Arc<WorkspaceCloudLink>> {
        // Subscribe before reading `workspace_links` so updates right after a check
        // keep this receiver dirty (`observed_version < current_version`) with zero lost wakeups.
        let mut ready_rx = self.link_ready_tx.subscribe();
        if let Some(link) = self.workspace_link_for(workspace_id) {
            if !link.cancel.is_cancelled() && !link.auth.is_revoked() {
                return Ok(link);
            }
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("workspace '{workspace_id}' cloud link is closed"),
            ));
        }

        tokio::time::timeout(LINK_READY_WAIT, async {
            loop {
                if self.root_cancel.is_cancelled() {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "cloud sync coordinator is shutting down",
                    ));
                }
                if let Some(link) = self.workspace_link_for(workspace_id) {
                    if !link.cancel.is_cancelled() && !link.auth.is_revoked() {
                        return Ok(link);
                    }
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        format!("workspace '{workspace_id}' cloud link is closed"),
                    ));
                }
                tokio::select! {
                    _ = self.root_cancel.cancelled() => {
                        return Err(PortError::new(
                            PortErrorKind::Unavailable,
                            "cloud sync coordinator is shutting down",
                        ));
                    }
                    changed = ready_rx.changed() => {
                        if changed.is_err() {
                            return Err(PortError::new(
                                PortErrorKind::Unavailable,
                                "cloud sync coordinator is shutting down",
                            ));
                        }
                    }
                }
            }
        })
        .await
        .unwrap_or_else(|_| {
            Err(PortError::retryable(
                format!("workspace '{workspace_id}' cloud link is not ready yet"),
                None,
            ))
        })
    }

    pub(super) fn authorize_today_write(&self, ws: &str) -> PortResult<()> {
        let is_writable_role = |role: &str| {
            !matches!(
                role.trim().to_ascii_lowercase().as_str(),
                "" | "guest" | "viewer" | "read_only" | "readonly"
            )
        };
        let known_role = self.known_cloud_workspaces.lock().get(ws).cloned();
        let allowed = match known_role.as_deref() {
            Some(role) if !role.trim().is_empty() => is_writable_role(role),
            _ if self.workspace_stream_mode(ws)
                == crate::cloud_link::WorkspaceStreamMode::Encrypted =>
            {
                self.e2ee_workspace_roles
                    .read()
                    .get(ws)
                    .is_some_and(|role| is_writable_role(role))
            }
            _ => false,
        };
        if !allowed {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "Workspace does not allow Today edits",
            ));
        }
        Ok(())
    }

    pub(super) async fn refresh_workspace_meta(&self, workspace_id: &str) -> PortResult<()> {
        self.refresh_room(workspace_id, DataPlaneRoom::Meta).await
    }

    async fn refresh_room(&self, workspace_id: &str, room: DataPlaneRoom) -> PortResult<()> {
        let link = self.wait_for_workspace_link(workspace_id).await?;
        self.pull_room(&link, &room).await?;
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, room);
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
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{workspace_id}:mf:{machine_id}"),
        };
        self.pull_room(&link, &room).await?;
        let key = (workspace_id.to_string(), machine_id.to_string());
        if self.synced_remote_flocks.lock().insert(key) {
            self.spawn_room_watch(Arc::clone(&link), link.cancel.clone(), room.clone(), None);
        }
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, room);
        Ok(())
    }

    pub(super) async fn dispatch_remote_session_rooms(
        self: &Arc<Self>,
        workspace_id: &str,
        session_id: &str,
    ) -> PortResult<()> {
        let link = self.wait_for_workspace_link(workspace_id).await?;
        let doc_room = DataPlaneRoom::Doc {
            doc_id: format!("session-{session_id}"),
        };
        // INVARIANT: the session document is remote before Meta points at it. The other machine
        // starts on the Meta change and must find the message; on any failure Meta stays as it was.
        for room in [&doc_room, &DataPlaneRoom::Meta] {
            tokio::time::timeout(REMOTE_DISPATCH_FLUSH_WAIT, self.push_room(&link, room))
                .await
                .unwrap_or_else(|_| {
                    Err(PortError::new(
                        PortErrorKind::Timeout,
                        format!("Timed out sending session '{session_id}' to its machine"),
                    ))
                })?;
        }
        // Follow the answer for a while. Longer retention comes from RetainObserver while
        // delegated operations are active.
        drop(self.request_session_watcher(
            link,
            session_id.to_string(),
            super::SessionWatcherDemand::TransientLease {
                retain_ms: super::TRANSIENT_SESSION_RETAIN_MS,
            },
        ));
        for room in [doc_room, DataPlaneRoom::Meta] {
            self.ctx
                .local_push_sink
                .notify_room_updated(workspace_id, room);
        }
        Ok(())
    }
}

impl Drop for super::CloudSyncHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

impl RemoteSyncHandle for super::CloudSyncHandle {
    fn shutdown(&self) {
        self.root_cancel.cancel();
        self.coordinator.notify_link_state_changed();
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

    fn cloud_diagnostics(&self) -> Option<lody_ports::RemoteCloudDiagnostics> {
        Some(self.coordinator.registration.snapshot(&self.coordinator))
    }

    fn trigger_cloud_recheck(&self) -> bool {
        if !self.coordinator.trigger_cloud_recheck_internal() {
            return false;
        }
        let coord = Arc::clone(&self.coordinator);
        self.rt.spawn(async move {
            coord.spawn_missing_workspace_bootstraps();
        });
        true
    }

    fn reconnect_cloud_now(&self) -> bool {
        if !self.coordinator.reconnect_cloud_now_internal() {
            return false;
        }
        let coord = Arc::clone(&self.coordinator);
        let _enter = self.rt.enter();
        lody_task_scope::spawn_named("backend.reconnect_cloud_bootstraps", async move {
            coord.spawn_missing_workspace_bootstraps();
        });
        true
    }

    fn machine_presence(&self, workspace_id: &str, machine_id: &str) -> RemoteMachinePresence {
        self.coordinator
            .read_machine_presence(workspace_id, machine_id)
    }

    fn is_recipient_desktop_open(&self, user_id: &str) -> bool {
        self.coordinator.is_recipient_desktop_open(user_id)
    }

    fn proxy_remote_machine_rpc(
        &self,
        input: lody_ports::RemoteMachineRpcProxyInput,
    ) -> PortResult<Value> {
        let coord = Arc::clone(&self.coordinator);
        self.rt
            .block_on(async move { coord.proxy_remote_machine_rpc(input).await })
    }

    fn authorize_today_write(&self, ws: &str) -> PortResult<()> {
        self.coordinator.authorize_today_write(ws)
    }

    fn refresh_today_doc(&self, ws: &str, doc_id: &str) -> PortResult<()> {
        let room = DataPlaneRoom::Doc {
            doc_id: doc_id.to_owned(),
        };
        self.rt.block_on(self.coordinator.refresh_room(ws, room))
    }

    fn flush_today_doc(&self, ws: &str, doc_id: &str) -> PortResult<()> {
        let coord = &self.coordinator;
        let doc = DataPlaneRoom::Doc {
            doc_id: doc_id.to_owned(),
        };
        self.rt
            .block_on(tokio::time::timeout(
                REMOTE_DISPATCH_FLUSH_WAIT,
                async move {
                    let link = coord.wait_for_workspace_link(ws).await?;
                    coord.push_room(&link, &doc).await?;
                    coord.push_room(&link, &DataPlaneRoom::Meta).await
                },
            ))
            .unwrap_or_else(|_| Err(PortError::retryable("Today sync timed out", None)))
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
        lody_ports::DataPlanePushSink::sync_room_for_read_blocking(
            self,
            workspace_id,
            DataPlaneRoom::Doc {
                doc_id: format!("session-{session_id}"),
            },
            8_000,
            super::TRANSIENT_SESSION_RETAIN_MS,
        )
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

impl CloudCoordinator {
    pub(super) async fn session_belongs_to_local_machine(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> bool {
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sid = session_id.to_string();
        let mid = self.ctx.machine_id.clone();
        tokio::task::spawn_blocking(move || {
            if let Ok(Some(fields)) = sync_port.read_session_meta_fields_map(&ws, &sid) {
                return fields
                    .get("machineId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    == Some(mid.as_str());
            }
            sync_port
                .list_machine_sessions_needing_dispatch(&ws, &mid)
                .map(|list| list.into_iter().any(|info| info.session_id == sid))
                .unwrap_or(false)
        })
        .await
        .unwrap_or(false)
    }
}

#[cfg(test)]
#[path = "remote_dispatch_tests.rs"]
mod tests;

impl CloudCoordinator {
    /// An idle owner can have an empty local queue even after a phone has
    /// uploaded a new draft. Pull the control document once for each unseen
    /// marker. Only the normal dispatch path can promote a validated draft.
    pub(super) fn owner_sync_demand(
        sync: &dyn lody_ports::DataPlaneSyncPort,
        ws: &WorkspaceId,
        link: &WorkspaceCloudLink,
        info: lody_ports::LoroMetaSessionInfo,
    ) -> Option<(String, bool, Option<u64>)> {
        if info.is_deleted || info.is_archived {
            return None;
        }
        let roost = info.history_backend.as_deref() == Some("roost");
        if Self::session_needs_owner_sync(sync, ws, &info) {
            return Some((info.session_id, roost, None));
        }
        let stamp = info.message_queue_updated_at?;
        if !roost || link.queue_bootstraps.read().get(&info.session_id) == Some(&stamp) {
            return None;
        }
        Some((info.session_id, roost, Some(stamp)))
    }
}

impl super::SessionWatcherState {
    pub(super) fn retain_transient(&self, now: u64, retain_ms: u64, follow: bool) {
        if follow {
            self.sse_after_boot.store(true, Ordering::SeqCst);
        }
        let deadline = now.saturating_add(retain_ms.max(1));
        let mut until = self.transient_until_mono_ms.lock();
        *until = Some(until.map_or(deadline, |prev| prev.max(deadline)));
        self.transient_wake.notify_one();
    }
}
