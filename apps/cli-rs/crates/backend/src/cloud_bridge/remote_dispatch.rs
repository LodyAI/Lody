//! Remote machine presence, flock synchronization, and session dispatch helpers
//! for [`super::CloudCoordinator`] and [`super::CloudSyncHandle`].
use super::{CloudCoordinator, DataPlaneRoom, RoomSyncEntry, WorkspaceCloudLink};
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
        let doc_url = session_doc_stream_url(&snap.gateway_base_url, workspace_id, session_id);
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

    #[tokio::test(flavor = "current_thread")]
    async fn wait_for_workspace_link_preserves_preupdate_concurrent_rebuild_and_shutdown() {
        use super::super::CloudSyncHandle;
        use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
        use crate::cloud_link::{SecretString, TokenSnapshot};
        use crate::cloud_monitor::CloudMachineMonitor;
        use crate::convex_client::ConvexAsyncClient;
        use crate::loro_streams::StreamsHttpClient;
        use lody_ports::{
            BackendNetworkPolicy, DataPlaneDelta, DataPlanePushSink, DataPlaneSyncPort,
            DataPlaneSyncResult, RemoteCatalogBootstrap, RemoteSyncContext, SequentialIdGenerator,
            VirtualClock, WorkspaceId,
        };
        use parking_lot::Mutex;
        use serde_json::Value;
        use std::collections::BTreeSet;
        use std::path::PathBuf;
        use std::sync::atomic::AtomicBool;
        use tokio_util::sync::CancellationToken;

        struct NoopSync;
        impl DataPlaneSyncPort for NoopSync {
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
        }

        struct NoopSink;
        impl DataPlanePushSink for NoopSink {
            fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
            fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
        }

        fn snap(gen_num: u64) -> TokenSnapshot {
            TokenSnapshot {
                token: SecretString::new(format!("tok_synth_{gen_num}")),
                gateway_base_url: "http://127.0.0.1:1/gw".to_string(),
                generation: gen_num,
                exp_ms: 9_999_999_999,
            }
        }

        let cfg = CloudSessionConfig {
            auth_base_url: "http://127.0.0.1:1".to_string(),
            convex_base_url: "http://127.0.0.1:1".to_string(),
            api_base_url: "http://127.0.0.1:1".to_string(),
            ws_enabled: false,
            credentials: CloudCredentials {
                token: "tok_synth".to_string(),
                user_id: Some("u_synth".to_string()),
                machine_id: Some("m_synth".to_string()),
                machine_name: None,
            },
            network: BackendNetworkPolicy::default(),
        };
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
        let streams = StreamsHttpClient::new(&cfg.network).unwrap();
        let clock = Arc::new(VirtualClock::new(1_000));
        let root_cancel = CancellationToken::new();
        let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
        let roost = Arc::new(
            crate::roost_transport::RoostTransportCoordinator::new(
                Arc::new(NoopSync),
                Arc::clone(&clock) as Arc<dyn lody_ports::ClockPort>,
                Arc::new(|_, _| {}),
                Arc::new(NoopSink),
                streams.clone(),
                &cfg.network,
                Arc::clone(&convex),
                "m_synth".to_string(),
            )
            .unwrap(),
        );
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
                sync_port: Arc::new(NoopSync),
                local_push_sink: Arc::new(NoopSink),
                room_changed_notifier: Arc::new(|_, _| {}),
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
            auth_revoked: Arc::new(AtomicBool::new(false)),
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
        let handle = CloudSyncHandle {
            coordinator: Arc::clone(&coord),
            root_cancel,
            rt: tokio::runtime::Handle::current(),
        };

        // 1. Pre-existing update before wait resolves immediately.
        let pre_link = coord.get_or_create_workspace_link("ws_pre", snap(1));
        let got_pre = coord.wait_for_workspace_link("ws_pre").await.unwrap();
        assert!(Arc::ptr_eq(&got_pre, &pre_link));

        // 2. Concurrent waiters + non-matching watch bump + link creation wake all waiters.
        let (tx1, rx1) = tokio::sync::oneshot::channel();
        let (tx2, rx2) = tokio::sync::oneshot::channel();
        let h1 = tokio::spawn({
            let c = Arc::clone(&coord);
            async move {
                let _sent = tx1.send(()).is_ok();
                c.wait_for_workspace_link("ws_rebuilt").await
            }
        });
        let h2 = tokio::spawn({
            let c = Arc::clone(&coord);
            async move {
                let _sent = tx2.send(()).is_ok();
                c.wait_for_workspace_link("ws_rebuilt").await
            }
        });
        rx1.await.unwrap();
        rx2.await.unwrap();
        tokio::task::yield_now().await;

        // Unrelated/removal state bump keeps both parked on updated observed version without busy spin.
        coord.remove_workspace("ws_rebuilt");
        tokio::task::yield_now().await;
        assert!(!h1.is_finished());
        assert!(!h2.is_finished());

        let link_v1 = coord.get_or_create_workspace_link("ws_rebuilt", snap(2));
        let (r1, r2) = tokio::join!(h1, h2);
        assert!(Arc::ptr_eq(&r1.unwrap().unwrap(), &link_v1));
        assert!(Arc::ptr_eq(&r2.unwrap().unwrap(), &link_v1));

        // 3. Rebuild replaces old link cleanly for subsequent waiter.
        coord.remove_workspace("ws_rebuilt");
        let (tx3, rx3) = tokio::sync::oneshot::channel();
        let h3 = tokio::spawn({
            let c = Arc::clone(&coord);
            async move {
                let _sent = tx3.send(()).is_ok();
                c.wait_for_workspace_link("ws_rebuilt").await
            }
        });
        rx3.await.unwrap();
        tokio::task::yield_now().await;
        let link_v2 = coord.get_or_create_workspace_link("ws_rebuilt", snap(3));
        assert_ne!(link_v1.link_id, link_v2.link_id);
        assert!(Arc::ptr_eq(&h3.await.unwrap().unwrap(), &link_v2));

        // 4. Subscribe-before-update records dirty state and updates observed version once.
        let mut obs_rx = coord.link_ready_tx.subscribe();
        assert!(!obs_rx.has_changed().unwrap());
        let _direct = coord.get_or_create_workspace_link("ws_direct", snap(4));
        assert!(obs_rx.has_changed().unwrap());
        obs_rx.changed().await.unwrap();
        assert!(!obs_rx.has_changed().unwrap());

        // 5. Shutdown wakes all concurrent waiters with Unavailable.
        let (stx1, srx1) = tokio::sync::oneshot::channel();
        let (stx2, srx2) = tokio::sync::oneshot::channel();
        let s1 = tokio::spawn({
            let c = Arc::clone(&coord);
            async move {
                let _sent = stx1.send(()).is_ok();
                c.wait_for_workspace_link("ws_never").await
            }
        });
        let s2 = tokio::spawn({
            let c = Arc::clone(&coord);
            async move {
                let _sent = stx2.send(()).is_ok();
                c.wait_for_workspace_link("ws_never").await
            }
        });
        srx1.await.unwrap();
        srx2.await.unwrap();
        tokio::task::yield_now().await;

        handle.shutdown();
        let (sr1, sr2) = tokio::join!(s1, s2);
        let Err(e1) = sr1.unwrap() else {
            panic!("waiter 1 should fail with Unavailable on shutdown");
        };
        assert_eq!(e1.kind, PortErrorKind::Unavailable);
        assert_eq!(e1.code, lody_ports::ErrorCode::UpstreamUnavailable);
        let Err(e2) = sr2.unwrap() else {
            panic!("waiter 2 should fail with Unavailable on shutdown");
        };
        assert_eq!(e2.kind, PortErrorKind::Unavailable);
        assert_eq!(e2.code, lody_ports::ErrorCode::UpstreamUnavailable);
    }
}
