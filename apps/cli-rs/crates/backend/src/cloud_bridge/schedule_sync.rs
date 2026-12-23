use super::{CloudCoordinator, DataPlaneRoom, WorkspaceCloudLink, WorkspaceId};
use crate::cloud_link::StreamBackoff;
use lody_ports::{ErrorDisposition, PortErrorKind, PortResult};
use lody_telemetry::ResultObserveExt as _;
use serde_json::Value;
use std::collections::BTreeSet;
use std::sync::Arc;

impl CloudCoordinator {
    pub(super) fn spawn_schedule_registry_sync(
        self: &Arc<Self>,
        link: Arc<WorkspaceCloudLink>,
        gateway_base_url: String,
    ) {
        let workspace_id = link.workspace_id.clone();
        self.synced_schedules
            .lock()
            .retain(|(ws, _)| ws != &workspace_id);
        let flock_doc_id = format!("{workspace_id}:sr");
        let room = DataPlaneRoom::FlockDoc {
            flock_doc_id: flock_doc_id.clone(),
        };
        let stream_url = self.schedule_registry_url_for_workspace(&gateway_base_url, &workspace_id);
        let entry = self.register_room_entry(&workspace_id, room.clone(), stream_url, true, false);
        let Some(initial_gen) = self.start_remote_room_sync_generation(&link, &workspace_id, &room)
        else {
            return;
        };
        self.ctx
            .sync_port
            .mark_remote_room_sync_pending(&WorkspaceId(workspace_id.clone()), &room)
            .log_debug_if_err("cloud_bridge.mark_sr_sync_pending");

        let coord = Arc::clone(self);
        let link_spawn = Arc::clone(&link);
        let link_task = Arc::clone(&link);
        let boot_gen_guard = super::RoomSyncGenerationGuard::new(
            Arc::clone(self),
            Arc::clone(&link),
            workspace_id.clone(),
            room.clone(),
            initial_gen,
        );
        link_spawn.spawn(async move {
            let mut boot_gen_guard = boot_gen_guard;
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x5352_5245_4749_5354,
                &[&coord.ctx.machine_id, &workspace_id],
            ));
            let mut slow_backoff = super::recovery::SlowRecoveryBackoff::new();
            loop {
                if link_task.cancel.is_cancelled() || link_task.auth.is_revoked() {
                    return;
                }
                match coord
                    .bootstrap_room_from_remote(&workspace_id, &room, &entry, &link_task)
                    .await
                {
                    Ok(offset) => {
                        if let Err(err) = coord.ctx.sync_port.mark_remote_room_bootstrapped(
                            &WorkspaceId(workspace_id.clone()),
                            &room,
                        ) {
                            Err::<(), _>(err).log_warn_if_err("cloud_bridge.mark_sr_bootstrapped");
                        }
                        coord.ensure_workspace_schedules_synced(&workspace_id).await;
                        coord
                            .ctx
                            .local_push_sink
                            .notify_room_updated(&workspace_id, room.clone());
                        (coord.ctx.room_changed_notifier)(
                            &WorkspaceId(workspace_id.clone()),
                            &room,
                        );
                        let handed_gen = boot_gen_guard.disarm();
                        coord.spawn_crdt_sse_loop_with_sync_gate(
                            Arc::clone(&link_task),
                            link_task.cancel.clone(),
                            room.clone(),
                            entry,
                            offset,
                            handed_gen,
                        );
                        return;
                    }
                    Err(err) if err.disposition.is_auth_revoked() => {
                        Err::<(), _>(err).log_warn_if_err("cloud_bridge.schedule_registry_auth");
                        return;
                    }
                    Err(err)
                        if err.kind == PortErrorKind::NotFound
                            || Self::is_transient_session_bootstrap_error(&err)
                            || (err.kind == PortErrorKind::CapabilityUnavailable
                                && coord.workspace_stream_mode(&workspace_id)
                                    == crate::cloud_link::WorkspaceStreamMode::Encrypted) =>
                    {
                        let retry_after = if err.kind == PortErrorKind::NotFound {
                            Some(30_000)
                        } else {
                            match err.disposition {
                                ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                                _ => err.retry_after_ms(),
                            }
                        };
                        let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                        let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                        lody_telemetry::tracing::debug!(
                            workspace_id = %workspace_id,
                            delay_ms = delay.as_millis() as u64,
                            error_code = err.code.as_str(),
                            error = %err,
                            "schedule registry bootstrap failed; retrying independently"
                        );
                        tokio::select! {
                            _ = link_task.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                    }
                    Err(err) => {
                        let delay = slow_backoff.next_delay();
                        lody_telemetry::tracing::warn!(
                            workspace_id = %workspace_id,
                            delay_ms = delay.as_millis() as u64,
                            error_code = err.code.as_str(),
                            error = %err,
                            "schedule registry bootstrap rejected or failed; retrying with slow backoff"
                        );
                        tokio::select! {
                            _ = link_task.cancel.cancelled() => return,
                            _ = tokio::time::sleep(delay) => {}
                        }
                    }
                }
            }
        });
    }

    pub(super) async fn ensure_workspace_schedules_synced(self: &Arc<Self>, workspace_id: &str) {
        let Some(link) = self.workspace_link_for(workspace_id) else {
            return;
        };
        let Ok(snap) = link.auth.current() else {
            return;
        };
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let sr_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{workspace_id}:sr"),
        };
        let mid = self.ctx.machine_id.clone();
        let scan_res = tokio::task::spawn_blocking(move || -> PortResult<Vec<String>> {
            let tombstones = sync_port
                .flock_scan_prefix(&ws, &sr_room, &["tombstone"])?
                .into_iter()
                .filter_map(|(key, _)| (key.len() == 2).then(|| key[1].clone()))
                .collect::<BTreeSet<String>>();
            let rows = sync_port.flock_scan_prefix(&ws, &sr_room, &["schedule"])?;
            let mut ids = BTreeSet::new();
            for (key, val) in rows {
                if key.len() != 2 || key[0] != "schedule" || key[1].is_empty() {
                    continue;
                }
                if tombstones.contains(&key[1]) {
                    continue;
                }
                let row_mid = val
                    .get("machineId")
                    .or_else(|| val.get("machine_id"))
                    .and_then(Value::as_str);
                if row_mid == Some(mid.as_str()) {
                    ids.insert(key[1].clone());
                }
            }
            Ok(ids.into_iter().collect())
        })
        .await;
        let schedule_ids = match scan_res {
            Ok(Ok(ids)) => ids,
            _ => return,
        };

        for schedule_id in schedule_ids {
            let key = (workspace_id.to_string(), schedule_id.clone());
            if !self.synced_schedules.lock().insert(key.clone()) {
                continue;
            }
            let room = DataPlaneRoom::Doc {
                doc_id: format!("schedule-{schedule_id}"),
            };
            let url = self.schedule_doc_url_for_workspace(
                &snap.gateway_base_url,
                workspace_id,
                &schedule_id,
            );
            let entry = self.register_room_entry(workspace_id, room.clone(), url, false, false);
            let Some(initial_gen) =
                self.start_remote_room_sync_generation(&link, workspace_id, &room)
            else {
                self.synced_schedules.lock().remove(&key);
                continue;
            };
            let coord = Arc::clone(self);
            let ws_owned = workspace_id.to_string();
            let sched_owned = schedule_id.clone();
            let link_spawn = Arc::clone(&link);
            let link_task = Arc::clone(&link);
            let boot_gen_guard = super::RoomSyncGenerationGuard::new(
                Arc::clone(self),
                Arc::clone(&link),
                ws_owned.clone(),
                room.clone(),
                initial_gen,
            );
            link_spawn.spawn(async move {
                let mut boot_gen_guard = boot_gen_guard;
                let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                    0x5343_4844_424F_4F54,
                    &[&coord.ctx.machine_id, &ws_owned, &sched_owned],
                ));
                let next_offset = loop {
                    if link_task.cancel.is_cancelled() || link_task.auth.is_revoked() {
                        coord.synced_schedules.lock().remove(&key);
                        return;
                    }
                    match coord
                        .bootstrap_room_from_remote(&ws_owned, &room, &entry, &link_task)
                        .await
                    {
                        Ok(offset) => break offset,
                        Err(err)
                            if Self::is_transient_session_bootstrap_error(&err)
                                || (err.kind == PortErrorKind::CapabilityUnavailable
                                    && coord.workspace_stream_mode(&ws_owned)
                                        == crate::cloud_link::WorkspaceStreamMode::Encrypted) =>
                        {
                            let retry_after = match err.disposition {
                                ErrorDisposition::Retryable { retry_after_ms } => retry_after_ms,
                                _ => err.retry_after_ms(),
                            };
                            let now_mono = coord.ctx.clock.now_monotonic_ms().as_u64();
                            let delay = backoff.on_connection_closed(None, now_mono, retry_after);
                            lody_telemetry::tracing::debug!(
                                workspace_id = %ws_owned,
                                schedule_id = %sched_owned,
                                delay_ms = delay.as_millis() as u64,
                                error_code = err.code.as_str(),
                                error = %err,
                                "schedule document bootstrap failed transiently; retrying"
                            );
                            tokio::select! {
                                _ = link_task.cancel.cancelled() => {
                                    coord.synced_schedules.lock().remove(&key);
                                    return;
                                }
                                _ = tokio::time::sleep(delay) => {}
                            }
                        }
                        Err(err) => {
                            coord.synced_schedules.lock().remove(&key);
                            Err::<(), _>(err)
                                .log_warn_if_err("cloud_bridge.schedule_doc_bootstrap");
                            return;
                        }
                    }
                };
                coord
                    .ctx
                    .local_push_sink
                    .notify_room_updated(&ws_owned, room.clone());
                (coord.ctx.room_changed_notifier)(&WorkspaceId(ws_owned.clone()), &room);
                let handed_gen = boot_gen_guard.disarm();
                coord.spawn_crdt_sse_loop_with_sync_gate(
                    Arc::clone(&link_task),
                    link_task.cancel.clone(),
                    room,
                    entry,
                    next_offset,
                    handed_gen,
                );
            });
        }
    }
}

#[cfg(test)]
#[path = "schedule_sync_tests.rs"]
mod tests;
