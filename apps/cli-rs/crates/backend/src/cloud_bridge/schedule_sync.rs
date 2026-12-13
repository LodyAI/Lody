use super::{CloudCoordinator, DataPlaneRoom, WorkspaceCloudLink, WorkspaceId};
use crate::cloud_link::StreamBackoff;
use crate::loro_streams::{schedule_doc_stream_url, schedule_registry_stream_url};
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
        let stream_url = schedule_registry_stream_url(&gateway_base_url, &workspace_id);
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
        link_spawn.spawn(async move {
            let mut backoff = StreamBackoff::new(StreamBackoff::seed_for(
                0x5352_5245_4749_5354,
                &[&coord.ctx.machine_id, &workspace_id],
            ));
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
                        coord.spawn_crdt_sse_loop_with_sync_gate(
                            Arc::clone(&link_task),
                            link_task.cancel.clone(),
                            room.clone(),
                            entry,
                            offset,
                            Some(initial_gen),
                        );
                        return;
                    }
                    Err(err)
                        if err.disposition.is_auth_revoked()
                            || err.kind == PortErrorKind::Forbidden =>
                    {
                        Err::<(), _>(err).log_warn_if_err("cloud_bridge.schedule_registry_auth");
                        return;
                    }
                    Err(err)
                        if err.kind == PortErrorKind::NotFound
                            || Self::is_transient_session_bootstrap_error(&err) =>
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
                        Err::<(), _>(err)
                            .log_warn_if_err("cloud_bridge.schedule_registry_bootstrap");
                        return;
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
            let url = schedule_doc_stream_url(&snap.gateway_base_url, workspace_id, &schedule_id);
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
            link_spawn.spawn(async move {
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
                        Err(err) if Self::is_transient_session_bootstrap_error(&err) => {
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
                coord.spawn_crdt_sse_loop_with_sync_gate(
                    Arc::clone(&link_task),
                    link_task.cancel.clone(),
                    room,
                    entry,
                    next_offset,
                    Some(initial_gen),
                );
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
    use crate::cloud_link::{SecretString, TokenSnapshot};
    use crate::cloud_monitor::CloudMachineMonitor;
    use crate::convex_client::ConvexAsyncClient;
    use crate::loro_streams::StreamsHttpClient;
    use crate::roost_transport::RoostTransportCoordinator;
    use lody_ports::{
        BackendNetworkPolicy, DataPlaneDelta, DataPlanePushSink, DataPlaneSyncPort,
        DataPlaneSyncResult, RemoteCatalogBootstrap, RemoteRoomConnectionSyncStatus,
        RemoteSyncContext, RoomChangedNotifier, SequentialIdGenerator, VirtualClock,
    };
    use parking_lot::Mutex;
    use std::collections::BTreeMap;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
    use tokio::net::TcpListener;
    use tokio_util::sync::CancellationToken;

    struct GenTrackSyncPort {
        next_gen: AtomicU64,
        begin_calls: AtomicU32,
        generations: Mutex<BTreeMap<(String, DataPlaneRoom), (u64, bool)>>,
    }

    impl GenTrackSyncPort {
        fn new() -> Self {
            Self {
                next_gen: AtomicU64::new(1),
                begin_calls: AtomicU32::new(0),
                generations: Mutex::new(BTreeMap::new()),
            }
        }
    }

    impl DataPlaneSyncPort for GenTrackSyncPort {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                payload: None,
                server_version: None,
            })
        }

        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn clear_remote_workspace_bootstrap(&self, workspace_id: &WorkspaceId) -> PortResult<()> {
            self.generations
                .lock()
                .retain(|(ws, _), _| ws != &workspace_id.0);
            Ok(())
        }

        fn begin_remote_room_sync_generation(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
        ) -> PortResult<u64> {
            self.begin_calls.fetch_add(1, Ordering::SeqCst);
            let gen_token = self.next_gen.fetch_add(1, Ordering::SeqCst);
            self.generations
                .lock()
                .insert((workspace_id.0.clone(), room.clone()), (gen_token, false));
            Ok(gen_token)
        }

        fn mark_remote_room_connection_synced(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
            generation: u64,
        ) -> PortResult<bool> {
            if generation == 0 {
                return Ok(false);
            }
            let mut guard = self.generations.lock();
            if let Some(entry) = guard.get_mut(&(workspace_id.0.clone(), room.clone()))
                && entry.0 == generation
            {
                entry.1 = true;
                return Ok(true);
            }
            Ok(false)
        }

        fn remote_room_connection_sync_status(
            &self,
            workspace_id: &WorkspaceId,
            room: &DataPlaneRoom,
        ) -> PortResult<RemoteRoomConnectionSyncStatus> {
            match self
                .generations
                .lock()
                .get(&(workspace_id.0.clone(), room.clone()))
                .copied()
            {
                None => Ok(RemoteRoomConnectionSyncStatus::Unmanaged),
                Some((generation, false)) => {
                    Ok(RemoteRoomConnectionSyncStatus::Syncing { generation })
                }
                Some((generation, true)) => {
                    Ok(RemoteRoomConnectionSyncStatus::Synced { generation })
                }
            }
        }
    }

    struct NoopSink;
    impl DataPlanePushSink for NoopSink {
        fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    fn synth_snap(gen_num: u64, gw_origin: &str) -> TokenSnapshot {
        TokenSnapshot {
            token: SecretString::new(format!("tok_synth_{gen_num}")),
            gateway_base_url: format!("{gw_origin}/gw"),
            generation: gen_num,
            exp_ms: 9_999_999_999,
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn stale_sse_exit_never_clobbers_rebuilt_sync_generation_and_preserves_410_resync() {
        let gw_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gw_addr = gw_listener.local_addr().unwrap();
        let gw_origin = format!("http://{gw_addr}");

        let (hold_sse_1_tx, hold_sse_1_rx) = tokio::sync::watch::channel(false);
        let (sse_1_opened_tx, mut sse_1_opened_rx) = tokio::sync::watch::channel(false);
        let (allow_rebootstrap_tx, allow_rebootstrap_rx) = tokio::sync::watch::channel(false);
        let (rebootstrap_hit_tx, mut rebootstrap_hit_rx) = tokio::sync::watch::channel(false);
        let sse_attempt = Arc::new(AtomicU32::new(0));

        let gw_task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = gw_listener.accept().await else {
                    break;
                };
                let mut hold_1 = hold_sse_1_rx.clone();
                let sse_1_tx = sse_1_opened_tx.clone();
                let mut allow_boot = allow_rebootstrap_rx.clone();
                let boot_hit_tx = rebootstrap_hit_tx.clone();
                let attempt_ctr = Arc::clone(&sse_attempt);
                tokio::spawn(async move {
                    let mut reader = BufReader::new(stream);
                    let mut req_line = String::new();
                    if reader.read_line(&mut req_line).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let target = req_line.split_whitespace().nth(1).unwrap_or("").to_string();
                    let mut line = String::new();
                    loop {
                        line.clear();
                        if reader.read_line(&mut line).await.unwrap_or(0) == 0 {
                            break;
                        }
                        if line == "\r\n" || line == "\n" {
                            break;
                        }
                    }
                    let mut sock = reader.into_inner();
                    if target.contains("/bootstrap") {
                        let _noted = boot_hit_tx.send(true).is_ok();
                        drop(allow_boot.wait_for(|v| *v).await);
                        drop(
                            sock.write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nStream-Next-Offset: 00000000000000000005\r\nConnection: close\r\n\r\n",
                            )
                            .await,
                        );
                        drop(sock.flush().await);
                        return;
                    }
                    if target.contains("live=sse") {
                        let n = attempt_ctr.fetch_add(1, Ordering::SeqCst) + 1;
                        if n == 2 {
                            drop(
                                sock.write_all(
                                    b"HTTP/1.1 410 Gone\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                )
                                .await,
                            );
                            drop(sock.flush().await);
                            return;
                        }
                        let frame = if n == 1 {
                            "event: control\ndata: {\"streamNextOffset\":\"00000000000000000001\",\"upToDate\":true}\n\n"
                        } else {
                            "event: control\ndata: {\"streamNextOffset\":\"00000000000000000006\",\"upToDate\":true}\n\n"
                        };
                        drop(
                            sock.write_all(
                                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
                            )
                            .await,
                        );
                        let chunk_hdr = format!("{:x}\r\n", frame.len());
                        drop(sock.write_all(chunk_hdr.as_bytes()).await);
                        drop(sock.write_all(frame.as_bytes()).await);
                        drop(sock.write_all(b"\r\n").await);
                        drop(sock.flush().await);
                        if n == 1 {
                            let _noted = sse_1_tx.send(true).is_ok();
                            drop(hold_1.wait_for(|v| *v).await);
                        }
                        drop(sock.write_all(b"0\r\n\r\n").await);
                        drop(sock.flush().await);
                    }
                });
            }
        });

        let cfg = CloudSessionConfig {
            auth_base_url: gw_origin.clone(),
            convex_base_url: gw_origin.clone(),
            api_base_url: gw_origin.clone(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_synth".to_string(),
                user_id: Some("u_synth".to_string()),
                machine_id: Some("m_synth".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let sync_port = Arc::new(GenTrackSyncPort::new());
        let (room_ev_tx, mut room_ev_rx) = tokio::sync::mpsc::unbounded_channel::<(
            DataPlaneRoom,
            RemoteRoomConnectionSyncStatus,
        )>();
        let sync_for_cb = Arc::clone(&sync_port);
        let notifier: RoomChangedNotifier = Arc::new(move |ws, room| {
            let status = sync_for_cb
                .remote_room_connection_sync_status(ws, room)
                .unwrap_or(RemoteRoomConnectionSyncStatus::Unmanaged);
            drop(room_ev_tx.send((room.clone(), status)));
        });
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
        let streams = StreamsHttpClient::new(&cfg.network).unwrap();
        let clock = Arc::new(VirtualClock::new(1_000));
        let root_cancel = CancellationToken::new();
        let roost = Arc::new(
            RoostTransportCoordinator::new(
                Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
                Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
                notifier.clone(),
                Arc::new(NoopSink),
                streams.clone(),
                &cfg.network,
                Arc::clone(&convex),
                "m_synth".to_string(),
            )
            .unwrap(),
        );
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
        let coord = Arc::new(CloudCoordinator {
            ctx: RemoteSyncContext {
                provider_check: None,
                data_dir: PathBuf::from("/nonexistent-synth-dir"),
                machine_id: "m_synth".to_string(),
                default_machine_name: "SynthHost".to_string(),
                cli_version: "0.0.0-test".to_string(),
                os: "macos".to_string(),
                bootstrap: RemoteCatalogBootstrap {
                    user_id: "u_synth".to_string(),
                    machine_name: None,
                    workspaces: Vec::new(),
                },
                sync_port: Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: notifier,
                machine_monitor_sampler: None,
                clock: Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
                ids: Arc::new(SequentialIdGenerator::new(1)),
            },
            convex,
            streams,
            roost,
            monitor: CloudMachineMonitor::new(
                "m_synth".to_string(),
                None,
                clock,
                StreamsHttpClient::new(&cfg.network).unwrap(),
            ),
            presence_instance_id: "inst_synth".to_string(),
            root_cancel: root_cancel.clone(),
            auth_revoked: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            cloud_user_id: Mutex::new("u_synth".to_string()),
            workspace_links: Mutex::new(BTreeMap::new()),
            sync_machines: Mutex::new(BTreeMap::new()),
            rooms: Mutex::new(BTreeMap::new()),
            synced_schedules: Mutex::new(BTreeSet::new()),
            room_sync_generations: Mutex::new(BTreeMap::new()),
            synced_remote_flocks: Mutex::new(BTreeSet::new()),
            session_watchers: Mutex::new(BTreeMap::new()),
            pending_offline_rooms: Mutex::new(BTreeMap::new()),
            bootstrap_inflight: Mutex::new(BTreeSet::new()),
            known_cloud_workspaces: Mutex::new(BTreeSet::new()),
            active_session_presence: Mutex::new(BTreeMap::new()),
            presence_states: Mutex::new(BTreeMap::new()),
            link_ready_tx,
            _link_ready_rx,
        });

        let ws = WorkspaceId("ws_s".to_string());
        let sr_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: "ws_s:sr".to_string(),
        };
        let doc_room = DataPlaneRoom::Doc {
            doc_id: "schedule-sched-1".to_string(),
        };

        // 1. Verify schedule stream URLs imported into cloud_bridge::mark_room_dirty work.
        let link1 = coord.get_or_create_workspace_link("ws_s", synth_snap(1, &gw_origin));
        let (_, sr_entry) = coord.mark_room_dirty("ws_s", &sr_room).expect(":sr dirty");
        assert!(sr_entry.stream_url.contains("ws_s%3Asr"));
        let (_, doc_entry) = coord
            .mark_room_dirty("ws_s", &doc_room)
            .expect("schedule doc dirty");
        assert!(doc_entry.stream_url.contains("ws_s%3Aschedule%3Asched-1"));

        // 2. Old SSE 1 syncs g1 and stays open until after rebuild.
        let weak_entry_1 = Arc::downgrade(&sr_entry);
        let g1 = coord
            .start_remote_room_sync_generation(&link1, "ws_s", &sr_room)
            .unwrap();
        let stream_cancel_1 = CancellationToken::new();
        coord.spawn_crdt_sse_loop_with_sync_gate(
            Arc::clone(&link1),
            stream_cancel_1.clone(),
            sr_room.clone(),
            sr_entry,
            "00000000000000000000".to_string(),
            Some(g1),
        );
        drop(doc_entry);
        sse_1_opened_rx.wait_for(|v| *v).await.unwrap();
        let (ev_room, ev_status) = room_ev_rx.recv().await.unwrap();
        assert_eq!(ev_room, sr_room);
        assert_eq!(
            ev_status,
            RemoteRoomConnectionSyncStatus::Synced { generation: g1 }
        );

        // 3. Rebuild workspace -> clears old generation, creates link2 with g2 Synced.
        coord.remove_workspace("ws_s");
        assert_eq!(
            sync_port.remote_room_connection_sync_status(&ws, &sr_room),
            Ok(RemoteRoomConnectionSyncStatus::Unmanaged)
        );
        let link2 = coord.get_or_create_workspace_link("ws_s", synth_snap(2, &gw_origin));
        let sr_entry_2 = coord.register_room_entry(
            "ws_s",
            sr_room.clone(),
            schedule_registry_stream_url(&format!("{gw_origin}/gw"), "ws_s"),
            true,
            false,
        );
        let g2 = coord
            .start_remote_room_sync_generation(&link2, "ws_s", &sr_room)
            .unwrap();
        assert!(
            sync_port
                .mark_remote_room_connection_synced(&ws, &sr_room, g2)
                .unwrap()
        );

        // Even an uncancelled attempt carrying stale g1 cannot replace g2.
        let uncancelled = CancellationToken::new();
        assert!(
            coord
                .advance_remote_room_sync_generation(&link2, &uncancelled, "ws_s", &sr_room, g1)
                .is_none()
        );
        let begins_before_late_exit = sync_port.begin_calls.load(Ordering::SeqCst);

        // Release old SSE 1 EOF late -> must not call begin_remote_room_sync_generation or overwrite g2.
        assert!(hold_sse_1_tx.send(true).is_ok());
        for _ in 0..1024 {
            if weak_entry_1.strong_count() == 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(weak_entry_1.strong_count(), 0);
        assert_eq!(
            sync_port.begin_calls.load(Ordering::SeqCst),
            begins_before_late_exit
        );
        assert_eq!(
            sync_port.remote_room_connection_sync_status(&ws, &sr_room),
            Ok(RemoteRoomConnectionSyncStatus::Synced { generation: g2 })
        );

        // 4. Active link2 hits 410 StreamGone -> advances to Syncing { g3 }, re-bootstraps, then Synced { g3 }.
        let stream_cancel_2 = CancellationToken::new();
        coord.spawn_crdt_sse_loop_with_sync_gate(
            Arc::clone(&link2),
            stream_cancel_2.clone(),
            sr_room.clone(),
            sr_entry_2,
            "00000000000000000001".to_string(),
            Some(g2),
        );
        rebootstrap_hit_rx.wait_for(|v| *v).await.unwrap();
        let g3 = match sync_port.remote_room_connection_sync_status(&ws, &sr_room) {
            Ok(RemoteRoomConnectionSyncStatus::Syncing { generation }) => {
                assert!(generation > g2);
                generation
            }
            other => panic!("expected Syncing after 410 reset, got {other:?}"),
        };

        assert!(allow_rebootstrap_tx.send(true).is_ok());
        loop {
            let (room, status) = room_ev_rx.recv().await.unwrap();
            if room == sr_room
                && matches!(status, RemoteRoomConnectionSyncStatus::Synced { generation } if generation == g3)
            {
                break;
            }
        }

        // 5. Offline/workspace removal invalidates readiness cleanly.
        coord.remove_workspace("ws_s");
        assert_eq!(
            sync_port.remote_room_connection_sync_status(&ws, &sr_room),
            Ok(RemoteRoomConnectionSyncStatus::Unmanaged)
        );

        root_cancel.cancel();
        gw_task.abort();
    }
}
