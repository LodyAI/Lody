use crate::cloud_config::{CloudEnvConfig, CloudSessionConfig};
use crate::cloud_monitor::CloudMachineMonitor;
use crate::convex_client::{
    ConvexAsyncClient, LoroStreamsAuthToken, discover_cloud_catalog_blocking,
};
use crate::loro_streams::{
    StreamsHttpClient, decode_items, machine_flock_stream_url, meta_stream_url,
    presence_stream_url, session_doc_stream_url,
};
use crate::sync_fsm::{CloudSyncEffect, CloudSyncMachine};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_ports::{
    DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, LocalMachineRegistration, PortError,
    PortErrorKind, PortResult, RemoteCatalogBootstrap, RemoteSyncBridge, RemoteSyncContext,
    RemoteSyncHandle, WorkspaceId,
};
use lody_telemetry::{
    ParityTraceEvent, ResultObserveExt as _, cloud_sync_span, emit_parity_event,
};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Notify;

const PRESENCE_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
const SSE_RECONNECT_DELAY: Duration = Duration::from_millis(500);

struct RoomSyncEntry {
    stream_url: String,
    is_flock: bool,
    last_pushed_version: Mutex<Option<String>>,
    lock: Arc<tokio::sync::Mutex<()>>,
}

struct WorkspaceRemoteAuth {
    token: String,
    gateway_base_url: String,
}

struct CloudCoordinator {
    ctx: RemoteSyncContext,
    convex: Arc<ConvexAsyncClient>,
    streams: StreamsHttpClient,
    monitor: Arc<CloudMachineMonitor>,
    presence_instance_id: String,
    shutdown: Arc<Notify>,
    workspace_auth: Mutex<BTreeMap<String, WorkspaceRemoteAuth>>,
    sync_machines: Mutex<BTreeMap<String, CloudSyncMachine>>,
    rooms: Mutex<BTreeMap<(String, DataPlaneRoom), Arc<RoomSyncEntry>>>,
    synced_sessions: Mutex<BTreeSet<(String, String)>>,
    active_session_presence: Mutex<BTreeMap<(String, String), Value>>,
}

impl CloudCoordinator {
    fn workspace_auth_for(&self, workspace_id: &str) -> Option<(String, String)> {
        let map = self.workspace_auth.lock();
        map.get(workspace_id)
            .map(|a| (a.token.clone(), a.gateway_base_url.clone()))
    }

    fn register_room_entry(
        &self,
        workspace_id: &str,
        room: DataPlaneRoom,
        stream_url: String,
        is_flock: bool,
    ) -> Arc<RoomSyncEntry> {
        let mut map = self.rooms.lock();
        Arc::clone(
            map.entry((workspace_id.to_string(), room))
                .or_insert_with(|| {
                    Arc::new(RoomSyncEntry {
                        stream_url,
                        is_flock,
                        last_pushed_version: Mutex::new(None),
                        lock: Arc::new(tokio::sync::Mutex::new(())),
                    })
                }),
        )
    }

    fn get_room_entry(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> Option<Arc<RoomSyncEntry>> {
        let map = self.rooms.lock();
        map.get(&(workspace_id.to_string(), room.clone()))
            .cloned()
    }

    async fn import_items_into_local(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        is_flock: bool,
        items: &[Vec<u8>],
    ) -> Option<String> {
        let mut latest_version = None;
        for raw in items {
            if raw.is_empty() {
                continue;
            }
            let delta = if is_flock {
                let Ok(bundle) = serde_json::from_slice::<Value>(raw) else {
                    continue;
                };
                DataPlaneDelta::FlockJson { bundle }
            } else {
                DataPlaneDelta::DocUpdate {
                    data_base64: STANDARD.encode(raw),
                }
            };
            let sync_port = Arc::clone(&self.ctx.sync_port);
            let ws = WorkspaceId(workspace_id.to_string());
            let room_owned = room.clone();
            let res = tokio::task::spawn_blocking(move || {
                sync_port.import_room_delta(&ws, &room_owned, delta)
            })
            .await;
            if let Ok(Ok(ver)) = res
                && ver.is_some()
            {
                latest_version = ver;
            }
        }
        latest_version
    }

    async fn export_local_version(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
    ) -> Option<String> {
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let room_owned = room.clone();
        tokio::task::spawn_blocking(move || sync_port.export_room_delta(&ws, &room_owned, None))
            .await
            .ok()
            .and_then(|r| r.ok())
            .and_then(|res| res.server_version)
    }

    async fn push_room_delta_locked(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &RoomSyncEntry,
        token: &str,
    ) {
        let have_ver = entry.last_pushed_version.lock().clone();
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let room_owned = room.clone();
        let exp = tokio::task::spawn_blocking(move || {
            sync_port.export_room_delta(&ws, &room_owned, have_ver.as_deref())
        })
        .await;
        let Ok(Ok(res)) = exp else {
            return;
        };
        let Some(delta) = res.payload else {
            if res.server_version.is_some() {
                *entry.last_pushed_version.lock() = res.server_version;
            }
            return;
        };
        let raw_opt = match delta {
            DataPlaneDelta::FlockJson { bundle } => serde_json::to_vec(&bundle).ok(),
            DataPlaneDelta::DocUpdate { data_base64 } => STANDARD.decode(&data_base64).ok(),
        };
        let Some(raw) = raw_opt else {
            return;
        };
        if raw.is_empty() {
            return;
        }
        if self
            .streams
            .append_items(&entry.stream_url, token, &[raw])
            .await
            .is_ok()
        {
            *entry.last_pushed_version.lock() = res.server_version;
        }
    }

    async fn push_room_delta(self: &Arc<Self>, workspace_id: &str, room: DataPlaneRoom) {
        let Some((token, gateway)) = self.workspace_auth_for(workspace_id) else {
            return;
        };
        let entry = match self.get_room_entry(workspace_id, &room) {
            Some(e) => e,
            None => match &room {
                DataPlaneRoom::Doc { doc_id } => {
                    let Some(sid) = doc_id.strip_prefix("session-") else {
                        return;
                    };
                    let url = session_doc_stream_url(&gateway, workspace_id, sid);
                    self.register_room_entry(workspace_id, room.clone(), url, false)
                }
                _ => return,
            },
        };
        let _guard = entry.lock.lock().await;
        self.push_room_delta_locked(workspace_id, &room, &entry, &token)
            .await;
    }

    async fn bootstrap_room_from_remote(
        &self,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &RoomSyncEntry,
        token: &str,
    ) -> String {
        let _guard = entry.lock.lock().await;
        match self
            .streams
            .bootstrap_stream(&entry.stream_url, token)
            .await
        {
            Ok(boot) => {
                let mut ver = self
                    .import_items_into_local(workspace_id, room, entry.is_flock, &boot.items)
                    .await;
                if ver.is_none() {
                    ver = self.export_local_version(workspace_id, room).await;
                }
                *entry.last_pushed_version.lock() = ver;
                boot.next_offset
            }
            Err(_) => {
                let ver = self.export_local_version(workspace_id, room).await;
                *entry.last_pushed_version.lock() = ver;
                "00000000000000000000".to_string()
            }
        }
    }

    async fn handle_remote_crdt_items(
        self: &Arc<Self>,
        workspace_id: &str,
        room: &DataPlaneRoom,
        entry: &RoomSyncEntry,
        token: &str,
        items: &[Vec<u8>],
    ) {
        if items.is_empty() {
            return;
        }
        {
            let _guard = entry.lock.lock().await;
            self.push_room_delta_locked(workspace_id, room, entry, token)
                .await;
            if let Some(new_ver) = self
                .import_items_into_local(workspace_id, room, entry.is_flock, items)
                .await
            {
                *entry.last_pushed_version.lock() = Some(new_ver);
            }
        }

        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, room.clone());

        if matches!(room, DataPlaneRoom::Meta) {
            self.ensure_machine_sessions_synced(workspace_id).await;
        }

        (self.ctx.room_changed_notifier)(&WorkspaceId(workspace_id.to_string()), room);
    }

    fn spawn_crdt_sse_loop(
        self: &Arc<Self>,
        workspace_id: String,
        room: DataPlaneRoom,
        entry: Arc<RoomSyncEntry>,
        token: String,
        initial_offset: String,
    ) {
        let coord = Arc::clone(self);
        tokio::spawn(async move {
            let mut offset = initial_offset;
            let mut active_token = token;
            loop {
                let sse_url = format!("{}?live=sse&offset={offset}", entry.stream_url);
                let next_offset_holder = Arc::new(Mutex::new(offset.clone()));
                let offset_cb = Arc::clone(&next_offset_holder);
                let coord_cb = Arc::clone(&coord);
                let ws_cb = workspace_id.clone();
                let room_cb = room.clone();
                let entry_cb = Arc::clone(&entry);
                let token_cb = active_token.clone();
                let res = coord
                    .streams
                    .open_sse_once(&sse_url, &active_token, &coord.shutdown, move |ev| {
                        let offset_cb = Arc::clone(&offset_cb);
                        let coord_cb = Arc::clone(&coord_cb);
                        let ws_cb = ws_cb.clone();
                        let room_cb = room_cb.clone();
                        let entry_cb = Arc::clone(&entry_cb);
                        let token_cb = token_cb.clone();
                        async move {
                            if ev.event_type == "control" {
                                if let Ok(val) = serde_json::from_str::<Value>(&ev.data)
                                    && let Some(next) =
                                        val.get("streamNextOffset").and_then(Value::as_str)
                                {
                                    *offset_cb.lock() = next.to_string();
                                }
                            } else if ev.event_type == "data"
                                && let Some(bytes) = ev.decode_base64()
                                && !bytes.is_empty()
                            {
                                let items = decode_items(&bytes);
                                coord_cb
                                    .handle_remote_crdt_items(
                                        &ws_cb, &room_cb, &entry_cb, &token_cb, &items,
                                    )
                                    .await;
                            }
                        }
                    })
                    .await;
                offset = next_offset_holder.lock().clone();
                let reconnect_delay = match res {
                    Ok(()) => {
                        if let Some(fsm) = coord.sync_machines.lock().get_mut(&workspace_id) {
                            fsm.on_stream_connected();
                        }
                        SSE_RECONNECT_DELAY
                    }
                    Err(err) => {
                        let now = coord.ctx.clock.now_epoch_ms();
                        let effects = coord
                            .sync_machines
                            .lock()
                            .entry(workspace_id.clone())
                            .or_default()
                            .on_stream_error(&err, now);
                        let mut delay = SSE_RECONNECT_DELAY;
                        for fx in effects {
                            match fx {
                                CloudSyncEffect::StopSync { reason } => {
                                    lody_telemetry::tracing::warn!(
                                        workspace_id = %workspace_id,
                                        error_code = err.code.as_str(),
                                        reason = %reason,
                                        "cloud crdt sse auth revoked; stopping loop"
                                    );
                                    return;
                                }
                                CloudSyncEffect::RefreshAuthToken => {
                                    if let Ok(refreshed) = coord
                                        .convex
                                        .fetch_loro_streams_token(
                                            &workspace_id,
                                            &coord.ctx.machine_id,
                                        )
                                        .await
                                    {
                                        let new_exp = coord
                                            .ctx
                                            .clock
                                            .now_epoch_ms()
                                            .as_u64()
                                            .saturating_add(
                                                refreshed.expires_in_secs.saturating_mul(1_000),
                                            );
                                        active_token = refreshed.token.clone();
                                        coord.workspace_auth.lock().insert(
                                            workspace_id.clone(),
                                            WorkspaceRemoteAuth {
                                                token: refreshed.token,
                                                gateway_base_url: refreshed.gateway_base_url,
                                            },
                                        );
                                        if let Some(fsm) =
                                            coord.sync_machines.lock().get_mut(&workspace_id)
                                        {
                                            fsm.on_token_refreshed(new_exp);
                                        }
                                    }
                                }
                                CloudSyncEffect::ScheduleReconnect { delay_ms } => {
                                    lody_telemetry::tracing::debug!(
                                        op = "cloud_bridge.crdt_sse_stream",
                                        error_code = err.code.as_str(),
                                        delay_ms,
                                        error = %err,
                                        "cloud crdt sse ended"
                                    );
                                    delay = Duration::from_millis(delay_ms);
                                }
                                _ => {}
                            }
                        }
                        delay
                    }
                };
                tokio::select! {
                    _ = coord.shutdown.notified() => return,
                    _ = tokio::time::sleep(reconnect_delay) => {}
                }
            }
        });
    }

    async fn ensure_machine_sessions_synced(self: &Arc<Self>, workspace_id: &str) {
        let Some((token, gateway)) = self.workspace_auth_for(workspace_id) else {
            return;
        };
        let sync_port = Arc::clone(&self.ctx.sync_port);
        let ws = WorkspaceId(workspace_id.to_string());
        let mid = self.ctx.machine_id.clone();
        let sessions = tokio::task::spawn_blocking(move || {
            sync_port.list_machine_sessions_needing_dispatch(&ws, &mid)
        })
        .await
        .ok()
        .and_then(|r| r.ok())
        .unwrap_or_default();

        for info in sessions {
            if info.is_archived {
                continue;
            }
            let needs_sync = (info.latest_user_msg_id.is_some()
                && info.latest_user_msg_id != info.last_handled_user_msg_id)
                || info.message_queue_updated_at.is_some();
            if !needs_sync {
                continue;
            }
            let key = (workspace_id.to_string(), info.session_id.clone());
            let inserted = self.synced_sessions.lock().insert(key);
            if !inserted {
                continue;
            }
            let room = DataPlaneRoom::Doc {
                doc_id: format!("session-{}", info.session_id),
            };
            let url = session_doc_stream_url(&gateway, workspace_id, &info.session_id);
            let entry = self.register_room_entry(workspace_id, room.clone(), url, false);
            let coord = Arc::clone(self);
            let ws_owned = workspace_id.to_string();
            let tok_owned = token.clone();
            tokio::spawn(async move {
                let next_offset = coord
                    .bootstrap_room_from_remote(&ws_owned, &room, &entry, &tok_owned)
                    .await;
                coord
                    .ctx
                    .local_push_sink
                    .notify_room_updated(&ws_owned, room.clone());
                coord.spawn_crdt_sse_loop(
                    ws_owned.clone(),
                    room.clone(),
                    entry,
                    tok_owned,
                    next_offset,
                );
                (coord.ctx.room_changed_notifier)(&WorkspaceId(ws_owned), &room);
            });
        }
    }

    async fn post_machine_presence(&self, workspace_id: &str, token: &str, gateway: &str) {
        let presence_url = presence_stream_url(gateway, workspace_id);
        let now_ms = self.ctx.clock.now_epoch_ms().as_u64();
        if let Ok(Some(b64)) = self.ctx.sync_port.encode_local_machine_presence(
            &self.ctx.machine_id,
            &self.presence_instance_id,
            now_ms,
        ) && let Ok(raw) = STANDARD.decode(&b64)
            && self
                .streams
                .post_raw(&presence_url, token, raw)
                .await
                .warn_on_err("cloud_bridge.post_machine_presence")
                .is_some()
        {
            emit_parity_event(&ParityTraceEvent::PresencePublished {
                workspace_id: workspace_id.to_string(),
                machine_id: self.ctx.machine_id.clone(),
                online: true,
            });
        }
        let active_sessions: Vec<(String, Value)> = {
            let map = self.active_session_presence.lock();
            map.iter()
                .filter(|((ws, _), _)| ws == workspace_id)
                .map(|((_, sid), st)| (sid.clone(), st.clone()))
                .collect()
        };
        for (sid, status) in active_sessions {
            if let Ok(Some(b64)) = self.ctx.sync_port.encode_session_presence(
                &self.ctx.machine_id,
                &self.presence_instance_id,
                &sid,
                Some(&status),
                now_ms,
            ) && let Ok(raw) = STANDARD.decode(&b64)
            {
                self.streams
                    .post_raw(&presence_url, token, raw)
                    .await
                    .log_warn_if_err("cloud_bridge.post_session_presence");
            }
        }
    }

    fn spawn_presence_tasks(
        self: &Arc<Self>,
        workspace_id: String,
        token: String,
        gateway: String,
    ) {
        let sse_coord = Arc::clone(self);
        let sse_ws = workspace_id.clone();
        let sse_tok = token.clone();
        let sse_gw = gateway.clone();
        tokio::spawn(async move {
            let sse_url = format!("{}&live=sse", presence_stream_url(&sse_gw, &sse_ws));
            loop {
                let delay = match sse_coord
                    .streams
                    .open_sse_once(&sse_url, &sse_tok, &sse_coord.shutdown, |_| async {})
                    .await
                {
                    Ok(()) => SSE_RECONNECT_DELAY,
                    Err(err) => {
                        let now = sse_coord.ctx.clock.now_epoch_ms();
                        let effects = sse_coord
                            .sync_machines
                            .lock()
                            .entry(sse_ws.clone())
                            .or_default()
                            .on_stream_error(&err, now);
                        let mut chosen = SSE_RECONNECT_DELAY;
                        for fx in effects {
                            match fx {
                                CloudSyncEffect::StopSync { reason } => {
                                    lody_telemetry::tracing::warn!(
                                        workspace_id = %sse_ws,
                                        error_code = err.code.as_str(),
                                        reason = %reason,
                                        "cloud presence sse auth revoked; stopping loop"
                                    );
                                    return;
                                }
                                CloudSyncEffect::ScheduleReconnect { delay_ms } => {
                                    lody_telemetry::tracing::debug!(
                                        op = "cloud_bridge.presence_sse_stream",
                                        error_code = err.code.as_str(),
                                        delay_ms,
                                        error = %err,
                                        "cloud presence sse ended"
                                    );
                                    chosen = Duration::from_millis(delay_ms);
                                }
                                _ => {}
                            }
                        }
                        chosen
                    }
                };
                tokio::select! {
                    _ = sse_coord.shutdown.notified() => return,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        });

        let hb_coord = Arc::clone(self);
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(PRESENCE_HEARTBEAT_INTERVAL);
            ticker.tick().await;
            loop {
                tokio::select! {
                    _ = hb_coord.shutdown.notified() => return,
                    _ = ticker.tick() => {
                        hb_coord.post_machine_presence(&workspace_id, &token, &gateway).await;
                    }
                }
            }
        });
    }

    async fn bootstrap_workspace(self: &Arc<Self>, workspace_id: &str) {
        let span = cloud_sync_span("bootstrap_workspace", &self.ctx.machine_id);
        span.in_scope(|| {
            lody_telemetry::tracing::info!(workspace_id = workspace_id, "bootstrapping cloud workspace");
        });
        let (server_time_ms, token_result) = tokio::join!(
            self.convex.fetch_server_time_ms(),
            self.convex
                .fetch_loro_streams_token(workspace_id, &self.ctx.machine_id),
        );
        if server_time_ms.is_none() {
            lody_telemetry::tracing::debug!(
                op = "cloud_bridge.fetch_server_time",
                "cloud server time probe returned none"
            );
        }
        let LoroStreamsAuthToken {
            token,
            gateway_base_url,
            expires_in_secs,
        } = match token_result {
            Ok(t) => t,
            Err(err) => {
                emit_parity_event(&ParityTraceEvent::CloudStreamError {
                    machine_id: self.ctx.machine_id.clone(),
                    op: "fetch_loro_streams_token".to_string(),
                    message: err.to_string(),
                });
                return;
            }
        };
        let token_expires_at_ms = self
            .ctx
            .clock
            .now_epoch_ms()
            .as_u64()
            .saturating_add(expires_in_secs.saturating_mul(1_000));
        self.convex
            .upsert_machine_registration(
                workspace_id,
                &self.ctx.machine_id,
                &self.ctx.default_machine_name,
                &self.ctx.os,
                &self.ctx.cli_version,
            )
            .await
            .log_warn_if_err("cloud_bridge.upsert_machine_registration");
        self.workspace_auth.lock().insert(
            workspace_id.to_string(),
            WorkspaceRemoteAuth {
                token: token.clone(),
                gateway_base_url: gateway_base_url.clone(),
            },
        );

        let bootstrap_effects = self
            .sync_machines
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .begin_bootstrap()
            .unwrap_or_default();
        if !bootstrap_effects.contains(&CloudSyncEffect::FetchMetaBootstrap) {
            return;
        }

        let meta_url = meta_stream_url(&gateway_base_url, workspace_id);
        let meta_entry =
            self.register_room_entry(workspace_id, DataPlaneRoom::Meta, meta_url, true);
        let meta_offset = self
            .bootstrap_room_from_remote(workspace_id, &DataPlaneRoom::Meta, &meta_entry, &token)
            .await;

        let post_meta_effects = self
            .sync_machines
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .on_meta_bootstrapped(None, meta_offset)
            .unwrap_or_default();
        for fx in post_meta_effects {
            if let CloudSyncEffect::RegisterLocalMachine {
                preserved_remote_name,
            } = fx
            {
                let reg = LocalMachineRegistration {
                    machine_id: self.ctx.machine_id.clone(),
                    machine_name: preserved_remote_name
                        .unwrap_or_else(|| self.ctx.default_machine_name.clone()),
                    owner_user_id: self.ctx.bootstrap.user_id.clone(),
                    cli_version: self.ctx.cli_version.clone(),
                    os: self.ctx.os.clone(),
                };
                let reg_name = reg.machine_name.clone();
                let sync_port = Arc::clone(&self.ctx.sync_port);
                let ws_owned = WorkspaceId(workspace_id.to_string());
                if let Some(res) = tokio::task::spawn_blocking(move || {
                    sync_port.register_local_machine(&ws_owned, &reg)
                })
                .await
                .warn_on_err("cloud_bridge.register_local_machine_join")
                    && res
                        .warn_on_err("cloud_bridge.register_local_machine")
                        .is_some()
                {
                    emit_parity_event(&ParityTraceEvent::MachineRegistered {
                        workspace_id: workspace_id.to_string(),
                        machine_id: self.ctx.machine_id.clone(),
                        machine_name: reg_name,
                    });
                }
            }
        }

        let live_effects = self
            .sync_machines
            .lock()
            .entry(workspace_id.to_string())
            .or_default()
            .on_local_machine_registered(token_expires_at_ms)
            .unwrap_or_default();
        let Some(meta_offset) = live_effects.into_iter().find_map(|fx| match fx {
            CloudSyncEffect::StartLiveStreams { meta_offset } => Some(meta_offset),
            _ => None,
        }) else {
            return;
        };

        {
            let _guard = meta_entry.lock.lock().await;
            self.push_room_delta_locked(workspace_id, &DataPlaneRoom::Meta, &meta_entry, &token)
                .await;
        }
        self.ctx
            .local_push_sink
            .notify_room_updated(workspace_id, DataPlaneRoom::Meta);

        let mf_room = DataPlaneRoom::FlockDoc {
            flock_doc_id: format!("{workspace_id}:mf:{}", self.ctx.machine_id),
        };
        let mf_url = machine_flock_stream_url(&gateway_base_url, workspace_id, &self.ctx.machine_id);
        let mf_entry = self.register_room_entry(workspace_id, mf_room.clone(), mf_url, true);
        let mf_offset = self
            .bootstrap_room_from_remote(workspace_id, &mf_room, &mf_entry, &token)
            .await;

        self.spawn_crdt_sse_loop(
            workspace_id.to_string(),
            DataPlaneRoom::Meta,
            meta_entry,
            token.clone(),
            meta_offset,
        );
        self.spawn_crdt_sse_loop(
            workspace_id.to_string(),
            mf_room,
            mf_entry,
            token.clone(),
            mf_offset,
        );
        self.monitor.spawn_workspace_sse(
            workspace_id.to_string(),
            token.clone(),
            gateway_base_url.clone(),
        );
        self.post_machine_presence(workspace_id, &token, &gateway_base_url)
            .await;
        self.spawn_presence_tasks(workspace_id.to_string(), token, gateway_base_url);
        self.ensure_machine_sessions_synced(workspace_id).await;
    }

    async fn bootstrap_all_workspaces(self: &Arc<Self>) {
        let workspace_ids: Vec<String> = self
            .ctx
            .bootstrap
            .workspaces
            .iter()
            .map(|w| w.workspace_id.clone())
            .collect();
        let workspace_count = workspace_ids.len();
        let mut join_set = tokio::task::JoinSet::new();
        for ws_id in workspace_ids {
            let coord = Arc::clone(self);
            join_set.spawn(async move {
                coord.bootstrap_workspace(&ws_id).await;
            });
        }
        while let Some(res) = join_set.join_next().await {
            res.log_warn_if_err("cloud_bridge.bootstrap_workspace_join");
        }
        emit_parity_event(&ParityTraceEvent::CloudStreamBootstrapped {
            machine_id: self.ctx.machine_id.clone(),
            workspace_count,
        });
    }
}

pub struct CloudSyncHandle {
    coordinator: Arc<CloudCoordinator>,
    shutdown: Arc<Notify>,
    rt: tokio::runtime::Handle,
}

impl DataPlanePushSink for CloudSyncHandle {
    fn notify_room_updated(&self, workspace_id: &str, room: DataPlaneRoom) {
        let coord = Arc::clone(&self.coordinator);
        let ws = workspace_id.to_string();
        self.rt.spawn(async move {
            coord.push_room_delta(&ws, room).await;
        });
    }

    fn push_session_presence(&self, workspace_id: &str, session_id: &str, status: Option<Value>) {
        {
            let mut active = self.coordinator.active_session_presence.lock();
            let key = (workspace_id.to_string(), session_id.to_string());
            match &status {
                Some(v) => {
                    active.insert(key, v.clone());
                }
                None => {
                    active.remove(&key);
                }
            }
        }
        let Some((token, gateway)) = self.coordinator.workspace_auth_for(workspace_id) else {
            return;
        };
        let Ok(Some(b64)) = self.coordinator.ctx.sync_port.encode_session_presence(
            &self.coordinator.ctx.machine_id,
            &self.coordinator.presence_instance_id,
            session_id,
            status.as_ref(),
            self.coordinator.ctx.clock.now_epoch_ms().as_u64(),
        ) else {
            return;
        };
        let Ok(raw) = STANDARD.decode(&b64) else {
            return;
        };
        let url = presence_stream_url(&gateway, workspace_id);
        let streams = self.coordinator.streams.clone();
        self.rt.spawn(async move {
            streams
                .post_raw(&url, &token, raw)
                .await
                .log_warn_if_err("cloud_bridge.push_session_presence");
        });
    }
}

impl RemoteSyncHandle for CloudSyncHandle {
    fn shutdown(&self) {
        self.shutdown.notify_waiters();
    }
}

pub struct CloudSyncBridge {
    env: CloudEnvConfig,
    data_dir: PathBuf,
}

impl CloudSyncBridge {
    pub fn from_env_and_data_dir(env: CloudEnvConfig, data_dir: &Path) -> Option<Arc<Self>> {
        CloudSessionConfig::resolve(&env, data_dir)?;
        Some(Arc::new(Self {
            env,
            data_dir: data_dir.to_path_buf(),
        }))
    }
}

impl RemoteSyncBridge for CloudSyncBridge {
    fn bootstrap_catalog(
        &self,
        data_dir: &Path,
        _machine_id: &str,
    ) -> PortResult<Option<RemoteCatalogBootstrap>> {
        let Some(cfg) = CloudSessionConfig::resolve(&self.env, data_dir) else {
            return Ok(None);
        };
        let bootstrap = discover_cloud_catalog_blocking(&cfg)?;
        Ok(Some(bootstrap))
    }

    fn start(&self, ctx: RemoteSyncContext) -> PortResult<Arc<dyn RemoteSyncHandle>> {
        let cfg = CloudSessionConfig::resolve(&self.env, &self.data_dir).ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "cloud credentials missing when starting cloud sync bridge",
            )
        })?;
        let rt = tokio::runtime::Handle::try_current().map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("cloud bridge requires tokio runtime: {e}"),
            )
        })?;
        let convex = Arc::new(ConvexAsyncClient::new(cfg.clone())?);
        let streams = StreamsHttpClient::new(&cfg.network)?;
        let shutdown = Arc::new(Notify::new());
        let monitor = CloudMachineMonitor::new(
            ctx.machine_id.clone(),
            ctx.machine_monitor_sampler.clone(),
            Arc::clone(&ctx.clock),
            streams.clone(),
            Arc::clone(&shutdown),
        );
        let presence_instance_id = ctx.ids.next_uuid();
        let coordinator = Arc::new(CloudCoordinator {
            ctx,
            convex,
            streams,
            monitor,
            presence_instance_id,
            shutdown: Arc::clone(&shutdown),
            workspace_auth: Mutex::new(BTreeMap::new()),
            sync_machines: Mutex::new(BTreeMap::new()),
            rooms: Mutex::new(BTreeMap::new()),
            synced_sessions: Mutex::new(BTreeSet::new()),
            active_session_presence: Mutex::new(BTreeMap::new()),
        });
        let boot_coord = Arc::clone(&coordinator);
        rt.spawn(async move {
            boot_coord.bootstrap_all_workspaces().await;
        });
        Ok(Arc::new(CloudSyncHandle {
            coordinator,
            shutdown,
            rt,
        }))
    }
}
