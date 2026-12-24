//! Remote machine presence, flock synchronization, and session dispatch helpers
//! for [`super::CloudCoordinator`] and [`super::CloudSyncHandle`].
use super::{CloudCoordinator, DataPlaneRoom, RoomSyncEntry, WorkspaceCloudLink};
use crate::loro_streams::SseEvent;
use lody_ports::{
    DataPlaneDelta, PortError, PortErrorKind, PortResult, RemoteMachinePresence, RemoteSyncHandle,
    WorkspaceId,
};
use loro::LoroValue;
use loro::awareness::EphemeralStore;
use serde_json::Value;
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

    pub(super) fn doc_push_url(&self, base: &str, ws: &str, doc_id: &str) -> Option<String> {
        if let Some(sid) = doc_id.strip_prefix("session-") {
            Some(self.session_doc_url_for_workspace(base, ws, sid))
        } else if let Some(id) = doc_id.strip_prefix("schedule-") {
            Some(self.schedule_doc_url_for_workspace(base, ws, id))
        } else {
            self.today_doc_url(base, ws, doc_id).ok()
        }
    }

    pub(super) fn today_doc_url(&self, base: &str, ws: &str, doc_id: &str) -> PortResult<String> {
        let (member, date) = doc_id
            .strip_prefix("today-")
            .and_then(|key| key.split_at_checked(key.len().checked_sub(10)?))
            .and_then(|(prefix, date)| Some((prefix.strip_suffix('-')?, date)))
            .filter(|(member, date)| {
                !member.is_empty()
                    && !member.contains(':')
                    && date.bytes().enumerate().all(|(i, b)| {
                        if matches!(i, 4 | 7) {
                            b == b'-'
                        } else {
                            b.is_ascii_digit()
                        }
                    })
            })
            .ok_or_else(|| {
                PortError::new(PortErrorKind::InvalidInput, "invalid Today document id")
            })?;
        crate::loro_streams::durable_stream_url_in_bucket(
            base,
            self.workspace_bucket_id(ws),
            &format!("{ws}:td:{member}:{date}"),
        )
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
                let url = self.meta_url_for_workspace(&snap.gateway_base_url, workspace_id);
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
        let url =
            self.machine_flock_url_for_workspace(&snap.gateway_base_url, workspace_id, machine_id);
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
            self.spawn_crdt_sse_loop(
                Arc::clone(&link),
                link.cancel.clone(),
                room.clone(),
                entry,
                next_offset,
            );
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
        let doc_url =
            self.session_doc_url_for_workspace(&snap.gateway_base_url, workspace_id, session_id);
        let doc_entry =
            self.register_room_entry(workspace_id, doc_room.clone(), doc_url, false, false);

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

        // Start bounded session watcher after initial doc + Meta push succeeds (long-lived
        // retention is held separately via RetainObserver while delegated ops remain active).
        drop(self.request_session_watcher(
            Arc::clone(&link),
            &snap.gateway_base_url,
            session_id.to_string(),
            super::SessionWatcherDemand::TransientLease {
                retain_ms: super::TRANSIENT_SESSION_RETAIN_MS,
            },
        ));
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, doc_room);
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, DataPlaneRoom::Meta);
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
        let coord = &self.coordinator;
        self.rt.block_on(async {
            let link = coord.wait_for_workspace_link(ws).await?;
            let snap = link
                .auth
                .current_or_proactive_refresh(coord.as_ref())
                .await?;
            let url = coord.today_doc_url(&snap.gateway_base_url, ws, doc_id)?;
            let room = DataPlaneRoom::Doc {
                doc_id: doc_id.to_owned(),
            };
            let entry = coord.register_room_entry(ws, room.clone(), url, false, false);
            coord
                .bootstrap_room_from_remote(ws, &room, &entry, &link)
                .await?;
            coord.ctx.local_push_sink.notify_room_updated(ws, room);
            Ok(())
        })
    }

    fn flush_today_doc(&self, ws: &str, doc_id: &str) -> PortResult<()> {
        let coord = &self.coordinator;
        let doc = DataPlaneRoom::Doc {
            doc_id: doc_id.to_owned(),
        };
        self.rt.block_on(async {
            let res = tokio::time::timeout(REMOTE_DISPATCH_FLUSH_WAIT, async {
                let link = coord.wait_for_workspace_link(ws).await?;
                let snap = link
                    .auth
                    .current_or_proactive_refresh(coord.as_ref())
                    .await?;
                let url = coord.today_doc_url(&snap.gateway_base_url, ws, doc_id)?;
                coord.register_room_entry(ws, doc.clone(), url, false, false);
                let mut first_err: Option<PortError> = None;
                for room in [doc.clone(), DataPlaneRoom::Meta] {
                    let entry = match coord.get_room_entry(ws, &room) {
                        Some(entry) => entry,
                        None => {
                            let err = PortError::new(
                                PortErrorKind::Unavailable,
                                "Today sync room unavailable",
                            );
                            if first_err.is_none() {
                                first_err = Some(err);
                            }
                            continue;
                        }
                    };
                    let push_res = {
                        let _guard = entry.lock.lock().await;
                        if link.cancel.is_cancelled()
                            || link.auth.is_revoked()
                            || entry.read_only.load(Ordering::SeqCst)
                        {
                            Err(PortError::new(
                                PortErrorKind::Unavailable,
                                "Today sync unavailable",
                            ))
                        } else {
                            coord.push_room_delta_locked(ws, &room, &entry, &link).await
                        }
                    };
                    if let Err(err) = push_res
                        && first_err.is_none()
                    {
                        first_err = Some(err);
                    }
                }
                match first_err {
                    Some(err) => Err(err),
                    None => Ok(()),
                }
            })
            .await
            .map_err(|_| PortError::retryable("Today sync timed out", None))
            .and_then(|inner| inner);

            match &res {
                Ok(()) => coord.clear_today_pending(ws, doc_id),
                Err(err)
                    if err.disposition.is_auth_revoked()
                        || err.kind == PortErrorKind::Forbidden =>
                {
                    coord.clear_today_pending(ws, doc_id);
                }
                Err(err) => {
                    // Record durable dirty room BEFORE scheduling background retry so a fast
                    // retry completion can never clear before record.
                    coord.record_today_pending(ws, doc_id);
                    if let Some(link) = coord.workspace_link_for(ws) {
                        for room in [&doc, &DataPlaneRoom::Meta] {
                            if let Some(entry) = coord.get_room_entry(ws, room) {
                                entry.dirty.store(true, Ordering::SeqCst);
                                coord.maybe_schedule_room_push_retry(ws, room, &entry, &link, err);
                            }
                        }
                    } else {
                        coord.queue_offline_room(ws, &doc);
                        coord.queue_offline_room(ws, &DataPlaneRoom::Meta);
                    }
                }
            }
            res
        })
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

fn is_non_dispatch_meta_bundle_key(raw_key: &str) -> bool {
    if !raw_key.starts_with('[') || !raw_key.contains("lastMessageAt") {
        return false;
    }
    let Ok(segs) = serde_json::from_str::<Vec<Value>>(raw_key) else {
        return false;
    };
    segs.len() == 3
        && segs[0].as_str() == Some("m")
        && segs[1]
            .as_str()
            .is_some_and(|s| s.strip_prefix("session-").is_some_and(|id| !id.is_empty()))
        && segs[2].as_str() == Some("lastMessageAt")
}

/// Positively confirms a Meta delta only updates live `["m", "session-<id>", "lastMessageAt"]`
/// fields via Flock JSON `version: 0` so binary deltas, missing/unknown versions, and
/// unknown/control/lifecycle mutations never skip owner sync.
pub(super) fn meta_delta_skips_owner_sync(delta: &DataPlaneDelta) -> bool {
    let DataPlaneDelta::FlockJson { bundle } = delta else {
        return false;
    };
    let Some(bundle_obj) = bundle.as_object() else {
        return false;
    };
    if !bundle_obj
        .keys()
        .all(|k| matches!(k.as_str(), "version" | "entries"))
    {
        return false;
    }
    if bundle_obj.get("version").and_then(Value::as_u64) != Some(0) {
        return false;
    }
    let Some(entries) = bundle_obj.get("entries").and_then(Value::as_object) else {
        return false;
    };
    if entries.is_empty() {
        return false;
    }
    entries.iter().all(|(raw_key, record_val)| {
        is_non_dispatch_meta_bundle_key(raw_key)
            && record_val.as_object().is_some_and(|rec| {
                rec.get("c").is_some_and(Value::is_string)
                    && rec.get("d").is_some_and(|v| !v.is_null())
            })
    })
}

#[cfg(test)]
pub(super) fn meta_deltas_skip_owner_sync(deltas: &[DataPlaneDelta]) -> bool {
    !deltas.is_empty() && deltas.iter().all(meta_delta_skips_owner_sync)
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
