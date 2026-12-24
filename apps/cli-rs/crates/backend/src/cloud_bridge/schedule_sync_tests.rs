use super::*;
use crate::cloud_config::{CloudCredentials, CloudSessionConfig};
use crate::cloud_link::{SecretString, TokenSnapshot};
use crate::cloud_monitor::CloudMachineMonitor;
use crate::convex_client::ConvexAsyncClient;
use crate::loro_streams::StreamsHttpClient;
use crate::roost_transport::RoostTransportCoordinator;
use lody_ports::{
    BackendNetworkPolicy, ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneSyncPort,
    DataPlaneSyncResult, RemoteCatalogBootstrap, RemoteRoomConnectionSyncStatus, RemoteSyncContext,
    RoomChangedNotifier, SequentialIdGenerator, VirtualClock,
};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::CancellationToken;

const TEST_TIMEOUT: Duration = Duration::from_secs(5);

struct GenTrackSyncPort {
    next_gen: AtomicU64,
    begin_calls: AtomicU32,
    generations: Mutex<BTreeMap<(String, DataPlaneRoom), (u64, bool)>>,
    stream_chunks: Mutex<Option<(String, Vec<Vec<u8>>)>>,
}

impl GenTrackSyncPort {
    fn new() -> Self {
        Self {
            next_gen: AtomicU64::new(1),
            begin_calls: AtomicU32::new(0),
            generations: Mutex::new(BTreeMap::new()),
            stream_chunks: Mutex::new(None),
        }
    }
}

impl DataPlaneSyncPort for GenTrackSyncPort {
    fn stream_room_delta_wire_chunks(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        have_version: Option<&str>,
        _: usize,
        on_chunk: &mut dyn FnMut(Vec<u8>) -> PortResult<()>,
    ) -> PortResult<lody_ports::WireChunkExportOutcome> {
        let Some((ver, chunks)) = self.stream_chunks.lock().clone() else {
            return Ok(lody_ports::WireChunkExportOutcome::Unsupported);
        };
        if have_version == Some(ver.as_str()) {
            return Ok(lody_ports::WireChunkExportOutcome::Streamed {
                server_version: Some(ver),
                chunk_count: 0,
            });
        }
        let mut count = 0usize;
        for chunk in chunks {
            on_chunk(chunk)?;
            count += 1;
        }
        Ok(lody_ports::WireChunkExportOutcome::Streamed {
            server_version: Some(ver),
            chunk_count: count,
        })
    }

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
            Some((generation, false)) => Ok(RemoteRoomConnectionSyncStatus::Syncing { generation }),
            Some((generation, true)) => Ok(RemoteRoomConnectionSyncStatus::Synced { generation }),
        }
    }
}

struct NoopSink;
impl DataPlanePushSink for NoopSink {
    fn notify_room_updated(&self, _: &str, _: DataPlaneRoom) {}
    fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
}

struct TestHarness {
    coord: Arc<CloudCoordinator>,
    sync_port: Arc<GenTrackSyncPort>,
    room_ev_rx:
        tokio::sync::mpsc::UnboundedReceiver<(DataPlaneRoom, RemoteRoomConnectionSyncStatus)>,
    root_cancel: CancellationToken,
    clock: Arc<VirtualClock>,
}

fn synth_snap(gen_num: u64, gw_origin: &str) -> TokenSnapshot {
    TokenSnapshot {
        token: SecretString::new(format!("tok_synth_{gen_num}")),
        gateway_base_url: format!("{gw_origin}/gw"),
        generation: gen_num,
        exp_ms: 9_999_999_999,
    }
}

fn setup_coordinator(gw_origin: &str) -> TestHarness {
    let cfg = CloudSessionConfig {
        auth_base_url: gw_origin.to_string(),
        convex_base_url: gw_origin.to_string(),
        api_base_url: gw_origin.to_string(),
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
    let (room_ev_tx, room_ev_rx) =
        tokio::sync::mpsc::unbounded_channel::<(DataPlaneRoom, RemoteRoomConnectionSyncStatus)>();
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
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            notifier.clone(),
            Arc::new(NoopSink),
            streams.clone(),
            &cfg.network,
            Arc::clone(&convex),
            "m_synth".to_string(),
        )
        .unwrap(),
    );
    let (registration_wakeup_tx, _registration_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (catalog_wakeup_tx, _catalog_wakeup_rx) = tokio::sync::watch::channel(0_u64);
    let (link_ready_tx, _link_ready_rx) = tokio::sync::watch::channel(0_u64);
    let coord = Arc::new(CloudCoordinator {
        ctx: RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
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
            clock: Arc::clone(&clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        },
        session: super::super::CloudSessionRuntime::new(
            convex,
            cfg.clone(),
            None,
            None,
            PathBuf::from("/nonexistent-synth-dir"),
        ),
        streams,
        roost,
        monitor: CloudMachineMonitor::new(
            "m_synth".to_string(),
            None,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            StreamsHttpClient::new(&cfg.network).unwrap(),
        ),
        presence_instance_id: "inst_synth".to_string(),
        root_cancel: root_cancel.clone(),
        auth_revoked: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        e2ee_provider: Arc::new(parking_lot::RwLock::new(None)),
        cloud_user_id: Mutex::new("u_synth".to_string()),
        workspace_links: Mutex::new(BTreeMap::new()),
        sync_machines: Mutex::new(BTreeMap::new()),
        rooms: Mutex::new(BTreeMap::new()),
        synced_schedules: Mutex::new(BTreeSet::new()),
        room_sync_generations: Mutex::new(BTreeMap::new()),
        synced_remote_flocks: Mutex::new(BTreeSet::new()),
        session_watchers: Mutex::new(BTreeMap::new()),
        pending_offline_rooms: Mutex::new(BTreeMap::new()),
        retained_observers: Mutex::new(BTreeMap::new()),
        bootstrap_inflight: Mutex::new(BTreeSet::new()),
        known_cloud_workspaces: Mutex::new(BTreeMap::new()),
        e2ee_workspace_roles: Arc::new(parking_lot::RwLock::new(BTreeMap::new())),
        active_session_presence: Mutex::new(BTreeMap::new()),
        on_working_presence_heartbeat: Arc::new(parking_lot::RwLock::new(None)),
        presence_states: Mutex::new(BTreeMap::new()),
        registration: super::super::registration::CloudRegistrationTracker::default(),
        registration_wakeup_tx,
        _registration_wakeup_rx,
        catalog_wakeup_tx,
        _catalog_wakeup_rx,
        link_ready_tx,
        _link_ready_rx,
    });
    TestHarness {
        coord,
        sync_port,
        room_ev_rx,
        root_cancel,
        clock,
    }
}

async fn read_http_target(stream: TcpStream) -> Option<(TcpStream, String)> {
    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    let Ok(n) = reader.read_line(&mut req_line).await else {
        return None;
    };
    if n == 0 {
        return None;
    }
    let target = req_line.split_whitespace().nth(1)?.to_string();
    let mut line = String::new();
    loop {
        line.clear();
        let Ok(read_n) = reader.read_line(&mut line).await else {
            break;
        };
        if read_n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
    }
    Some((reader.into_inner(), target))
}

async fn send_sse_control_frame(
    sock: &mut TcpStream,
    frame: &str,
    opened_tx: Option<&tokio::sync::watch::Sender<bool>>,
    hold_rx: Option<&mut tokio::sync::watch::Receiver<bool>>,
) {
    if sock
        .write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n",
        )
        .await
        .is_err()
    {
        return;
    }
    let chunk_hdr = format!("{:x}\r\n", frame.len());
    if sock.write_all(chunk_hdr.as_bytes()).await.is_err()
        || sock.write_all(frame.as_bytes()).await.is_err()
        || sock.write_all(b"\r\n").await.is_err()
        || sock.flush().await.is_err()
    {
        return;
    }
    if let Some(tx) = opened_tx
        && tx.send(true).is_err()
    {
        return;
    }
    if let Some(hold) = hold_rx {
        drop(hold.wait_for(|v| *v).await);
    }
    drop(sock.write_all(b"0\r\n\r\n").await);
    drop(sock.flush().await);
}

async fn wait_flag(rx: &mut tokio::sync::watch::Receiver<bool>, label: &str) {
    tokio::time::timeout(TEST_TIMEOUT, rx.wait_for(|v| *v))
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {label}"))
        .expect("watch channel open");
}

async fn recv_room_status(
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<(DataPlaneRoom, RemoteRoomConnectionSyncStatus)>,
    target_room: &DataPlaneRoom,
    pred: impl Fn(&RemoteRoomConnectionSyncStatus) -> bool,
) -> RemoteRoomConnectionSyncStatus {
    tokio::time::timeout(TEST_TIMEOUT, async {
        loop {
            let (room, status) = rx.recv().await.expect("room event channel open");
            if &room == target_room && pred(&status) {
                return status;
            }
        }
    })
    .await
    .expect("timed out waiting for room status event")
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
                let Some((mut sock, target)) = read_http_target(stream).await else {
                    return;
                };
                if target.contains("/bootstrap") {
                    if boot_hit_tx.send(true).is_err() {
                        return;
                    }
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
                    let (opened, hold) = if n == 1 {
                        (Some(&sse_1_tx), Some(&mut hold_1))
                    } else {
                        (None, None)
                    };
                    send_sse_control_frame(&mut sock, frame, opened, hold).await;
                }
            });
        }
    });

    let mut h = setup_coordinator(&gw_origin);
    let ws = WorkspaceId("ws_s".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: "ws_s:sr".to_string(),
    };
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "schedule-sched-1".to_string(),
    };

    // 1. Verify schedule stream URLs imported into cloud_bridge::mark_room_dirty work.
    let link1 = h
        .coord
        .get_or_create_workspace_link("ws_s", synth_snap(1, &gw_origin));
    let (_, sr_entry) = h
        .coord
        .mark_room_dirty("ws_s", &sr_room)
        .expect(":sr dirty");
    assert!(sr_entry.stream_url.contains("ws_s%3Asr"));
    let (_, doc_entry) = h
        .coord
        .mark_room_dirty("ws_s", &doc_room)
        .expect("schedule doc dirty");
    assert!(doc_entry.stream_url.contains("ws_s%3Aschedule%3Asched-1"));
    drop(doc_entry);

    // 2. Old SSE 1 syncs g1 and stays open while link2 takes over the workspace.
    let g1 = h
        .coord
        .start_remote_room_sync_generation(&link1, "ws_s", &sr_room)
        .unwrap();
    let stream_cancel_1 = CancellationToken::new();
    h.coord.spawn_crdt_sse_loop_with_sync_gate(
        Arc::clone(&link1),
        stream_cancel_1,
        sr_room.clone(),
        sr_entry,
        "00000000000000000000".to_string(),
        Some(g1),
    );
    wait_flag(&mut sse_1_opened_rx, "sse_1 open").await;
    let synced_1 = recv_room_status(&mut h.room_ev_rx, &sr_room, |s| {
        matches!(s, RemoteRoomConnectionSyncStatus::Synced { .. })
    })
    .await;
    assert_eq!(
        synced_1,
        RemoteRoomConnectionSyncStatus::Synced { generation: g1 }
    );

    // 3. Install newer link2 with g2 Synced while link1 is still finishing late.
    let link2 = WorkspaceCloudLink::new(
        "ws_s",
        synth_snap(2, &gw_origin),
        Arc::clone(&h.clock) as Arc<dyn ClockPort>,
        &h.root_cancel,
    );
    h.coord
        .workspace_links
        .lock()
        .insert("ws_s".to_string(), Arc::clone(&link2));
    let sr_entry_2 = h.coord.register_room_entry(
        "ws_s",
        sr_room.clone(),
        crate::loro_streams::schedule_registry_stream_url(&format!("{gw_origin}/gw"), "ws_s"),
        true,
        false,
    );
    let g2 = h
        .coord
        .start_remote_room_sync_generation(&link2, "ws_s", &sr_room)
        .unwrap();
    assert!(g2 > g1);
    assert!(
        h.sync_port
            .mark_remote_room_connection_synced(&ws, &sr_room, g2)
            .unwrap()
    );

    // Stale generation g1 on link2 and late EOF/Drop on link1 must not overwrite g2.
    let uncancelled = CancellationToken::new();
    assert!(
        h.coord
            .advance_remote_room_sync_generation(&link2, &uncancelled, "ws_s", &sr_room, g1)
            .is_none()
    );
    let begins_before_late_exit = h.sync_port.begin_calls.load(Ordering::SeqCst);
    assert!(hold_sse_1_tx.send(true).is_ok());
    tokio::time::timeout(TEST_TIMEOUT, link1.wait_closed())
        .await
        .expect("link1 wait_closed timeout");
    assert_eq!(
        h.sync_port.begin_calls.load(Ordering::SeqCst),
        begins_before_late_exit
    );
    assert_eq!(
        h.sync_port
            .remote_room_connection_sync_status(&ws, &sr_room),
        Ok(RemoteRoomConnectionSyncStatus::Synced { generation: g2 })
    );

    // 4. Active link2 hits 410 StreamGone -> transitions Syncing { g3 }, re-bootstraps, then Synced { g3 }.
    h.coord.spawn_crdt_sse_loop_with_sync_gate(
        Arc::clone(&link2),
        link2.cancel.clone(),
        sr_room.clone(),
        sr_entry_2,
        "00000000000000000001".to_string(),
        Some(g2),
    );
    wait_flag(&mut rebootstrap_hit_rx, "410 rebootstrap").await;
    let g3 = match h
        .sync_port
        .remote_room_connection_sync_status(&ws, &sr_room)
    {
        Ok(RemoteRoomConnectionSyncStatus::Syncing { generation }) => {
            assert!(generation > g2);
            generation
        }
        other => panic!("expected Syncing after 410 reset, got {other:?}"),
    };

    assert!(allow_rebootstrap_tx.send(true).is_ok());
    let synced_3 = recv_room_status(
        &mut h.room_ev_rx,
        &sr_room,
        |s| matches!(s, RemoteRoomConnectionSyncStatus::Synced { generation } if *generation == g3),
    )
    .await;
    assert_eq!(
        synced_3,
        RemoteRoomConnectionSyncStatus::Synced { generation: g3 }
    );

    // 5. Offline/workspace removal invalidates readiness cleanly.
    h.coord.remove_workspace("ws_s");
    tokio::time::timeout(TEST_TIMEOUT, link2.wait_closed())
        .await
        .expect("link2 wait_closed timeout");
    assert_eq!(
        h.sync_port
            .remote_room_connection_sync_status(&ws, &sr_room),
        Ok(RemoteRoomConnectionSyncStatus::Unmanaged)
    );

    h.root_cancel.cancel();
    gw_task.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn auth_revocation_invalidates_active_room_sync_status_without_remove_workspace() {
    let gw_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw_addr = gw_listener.local_addr().unwrap();
    let gw_origin = format!("http://{gw_addr}");

    let (close_sr_tx, close_sr_rx) = tokio::sync::watch::channel(false);
    let gw_task = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = gw_listener.accept().await else {
                break;
            };
            let mut hold_sr = close_sr_rx.clone();
            tokio::spawn(async move {
                let Some((mut sock, target)) = read_http_target(stream).await else {
                    return;
                };
                if target.contains("/api/loro-streams/token") || target.contains("sched-rev") {
                    drop(
                        sock.write_all(
                            b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        )
                        .await,
                    );
                    drop(sock.flush().await);
                    return;
                }
                if target.contains("ws_rev%3Asr") && target.contains("live=sse") {
                    let frame = "event: control\ndata: {\"streamNextOffset\":\"00000000000000000001\",\"upToDate\":true}\n\n";
                    send_sse_control_frame(&mut sock, frame, None, Some(&mut hold_sr)).await;
                }
            });
        }
    });

    let mut h = setup_coordinator(&gw_origin);
    let ws = WorkspaceId("ws_rev".to_string());
    let sr_room = DataPlaneRoom::FlockDoc {
        flock_doc_id: "ws_rev:sr".to_string(),
    };
    let doc_room = DataPlaneRoom::Doc {
        doc_id: "schedule-sched-rev".to_string(),
    };

    let link_rev = h
        .coord
        .get_or_create_workspace_link("ws_rev", synth_snap(1, &gw_origin));
    let (_, sr_entry) = h
        .coord
        .mark_room_dirty("ws_rev", &sr_room)
        .expect(":sr dirty");
    let (_, doc_entry) = h
        .coord
        .mark_room_dirty("ws_rev", &doc_room)
        .expect("sched-rev dirty");

    let g_sr = h
        .coord
        .start_remote_room_sync_generation(&link_rev, "ws_rev", &sr_room)
        .unwrap();
    h.coord.spawn_crdt_sse_loop_with_sync_gate(
        Arc::clone(&link_rev),
        link_rev.cancel.clone(),
        sr_room.clone(),
        sr_entry,
        "00000000000000000000".to_string(),
        Some(g_sr),
    );
    let sr_synced = recv_room_status(&mut h.room_ev_rx, &sr_room, |s| {
        matches!(s, RemoteRoomConnectionSyncStatus::Synced { .. })
    })
    .await;
    assert_eq!(
        sr_synced,
        RemoteRoomConnectionSyncStatus::Synced { generation: g_sr }
    );

    // Trigger HTTP 401 revocation on sibling room without calling remove_workspace.
    let g_doc = h
        .coord
        .start_remote_room_sync_generation(&link_rev, "ws_rev", &doc_room)
        .unwrap();
    h.coord.spawn_crdt_sse_loop_with_sync_gate(
        Arc::clone(&link_rev),
        link_rev.cancel.clone(),
        doc_room.clone(),
        doc_entry,
        "00000000000000000000".to_string(),
        Some(g_doc),
    );

    tokio::time::timeout(TEST_TIMEOUT, link_rev.wait_closed())
        .await
        .expect("revoked link wait_closed timeout");
    assert!(close_sr_tx.send(true).is_ok());
    assert!(link_rev.auth.is_revoked());

    let sr_invalidated = recv_room_status(&mut h.room_ev_rx, &sr_room, |s| {
        matches!(s, RemoteRoomConnectionSyncStatus::Syncing { generation } if *generation > g_sr)
    })
    .await;
    assert_eq!(
        h.sync_port
            .remote_room_connection_sync_status(&ws, &sr_room),
        Ok(sr_invalidated)
    );
    assert!(
        !h.sync_port
            .mark_remote_room_connection_synced(&ws, &sr_room, g_sr)
            .unwrap()
    );
    assert!(matches!(
        h.sync_port.remote_room_connection_sync_status(&ws, &doc_room),
        Ok(RemoteRoomConnectionSyncStatus::Syncing { generation }) if generation > g_doc
    ));

    h.root_cancel.cancel();
    gw_task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chunked_push_partial_failure_preserves_version_watermark_until_all_chunks_succeed() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let origin = format!("http://{}", listener.local_addr().expect("addr"));
    let post_count = Arc::new(AtomicU32::new(0));
    let post_count_srv = Arc::clone(&post_count);
    let srv_task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let ctr = Arc::clone(&post_count_srv);
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req_no = ctr.fetch_add(1, Ordering::SeqCst) + 1;
                let resp = if req_no == 2 {
                    b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .as_slice()
                } else {
                    b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".as_slice()
                };
                drop(sock.write_all(resp).await);
                drop(sock.flush().await);
            });
        }
    });

    let h = setup_coordinator(&origin);
    let expected_ver = r#"{"peer-a":{"physicalTime":2000,"logicalCounter":0}}"#.to_string();
    *h.sync_port.stream_chunks.lock() = Some((
        expected_ver.clone(),
        vec![
            br#"{"version":0,"entries":{"[\"k1\"]":{"c":"1000,0,peer-a","d":1}}}"#.to_vec(),
            br#"{"version":0,"entries":{"[\"k2\"]":{"c":"1500,0,peer-a","d":2}}}"#.to_vec(),
            br#"{"version":0,"entries":{"[\"k3\"]":{"c":"2000,0,peer-a","d":3}}}"#.to_vec(),
        ],
    ));

    let link = h
        .coord
        .get_or_create_workspace_link("ws_chunk", synth_snap(1, &origin));
    let meta_url = h.coord.meta_url_for_workspace(&origin, "ws_chunk");
    let entry = h
        .coord
        .register_room_entry("ws_chunk", DataPlaneRoom::Meta, meta_url, true, false);
    entry.dirty.store(true, Ordering::SeqCst);

    // Attempt 1: chunk #1 succeeds, chunk #2 fails with 500 -> watermark must NOT advance.
    let first_err = h
        .coord
        .push_room_delta_locked("ws_chunk", &DataPlaneRoom::Meta, &entry, &link)
        .await
        .expect_err("partial chunk failure must return Err");
    assert!(!first_err.disposition.is_auth_revoked());
    assert!(
        entry.dirty.load(Ordering::SeqCst),
        "partial chunk failure must leave dirty=true for retry"
    );
    assert_eq!(
        *entry.last_pushed_version.lock(),
        None,
        "partial chunk failure must never advance last_pushed_version"
    );

    // Attempt 2 (reconnect/retry): all 3 chunks succeed -> watermark advances cleanly.
    h.coord
        .push_room_delta_locked("ws_chunk", &DataPlaneRoom::Meta, &entry, &link)
        .await
        .expect("retry after reconnect must succeed");
    assert!(!entry.dirty.load(Ordering::SeqCst));
    assert_eq!(
        *entry.last_pushed_version.lock(),
        Some(expected_ver),
        "watermark advances only after all chunks succeed"
    );
    assert_eq!(
        post_count.load(Ordering::SeqCst),
        5,
        "expected 2 posts on failed attempt + 3 posts on retry"
    );

    h.root_cancel.cancel();
    srv_task.abort();
}

/// Fails its first push, like a workspace whose remote is not reachable yet.
struct EngineRoomsFailingOnce(std::sync::atomic::AtomicBool);

#[async_trait::async_trait]
impl crate::EngineRoomSync for EngineRoomsFailingOnce {
    async fn pull(&self, _: &WorkspaceId, _: &DataPlaneRoom) -> PortResult<()> {
        Ok(())
    }

    async fn push(&self, _: &WorkspaceId, _: &DataPlaneRoom) -> PortResult<()> {
        if self.0.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        Err(lody_ports::PortError::retryable(
            "remote not reachable",
            None,
        ))
    }

    async fn watch(
        &self,
        _: &WorkspaceId,
        _: &DataPlaneRoom,
        _: &(dyn Fn() + Send + Sync),
    ) -> PortResult<()> {
        Ok(())
    }
}

#[tokio::test]
async fn a_room_pushed_through_the_engine_is_retried_until_it_succeeds_and_no_longer() {
    let origin = "http://127.0.0.1:1".to_string();
    let h = setup_coordinator(&origin);
    h.coord
        .roost
        .set_engine_rooms(Some(Arc::new(EngineRoomsFailingOnce(Default::default()))));
    let link = h
        .coord
        .get_or_create_workspace_link("ws_engine", synth_snap(1, &origin));
    let meta_url = h.coord.meta_url_for_workspace(&origin, "ws_engine");
    let entry =
        h.coord
            .register_room_entry("ws_engine", DataPlaneRoom::Meta, meta_url, true, false);
    entry.dirty.store(true, Ordering::SeqCst);

    let push = || {
        h.coord
            .push_room_delta_locked("ws_engine", &DataPlaneRoom::Meta, &entry, &link)
    };
    push().await.expect_err("first push fails");
    assert!(entry.dirty.load(Ordering::SeqCst), "still has to be sent");
    push().await.expect("second push succeeds");
    assert!(!entry.dirty.load(Ordering::SeqCst), "nothing left to retry");
}
