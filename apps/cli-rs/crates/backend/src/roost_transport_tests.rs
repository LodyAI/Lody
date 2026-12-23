use super::*;
use crate::CloudEnvConfig;
use crate::cloud_config::CloudSessionConfig;
use crate::cloud_link::{SecretString, TokenSnapshot};
use lody_ports::{DataPlaneDelta, DataPlaneSyncResult, RoostExportFramesBatch, VirtualClock};
use serde_json::json;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::TcpListener;
use tokio::sync::watch;

struct NoopPushSink;
impl DataPlanePushSink for NoopPushSink {
    fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
    fn push_session_presence(&self, _ws: &str, _session_id: &str, _presence: Option<Value>) {}
}

type TestIndexMap = Mutex<BTreeMap<(String, String, Vec<u8>), Vec<u8>>>;

struct FailingOffsetSyncPort {
    indexes: TestIndexMap,
    fail_remaining: AtomicU32,
    failed_writes_tx: watch::Sender<u32>,
    persisted_v2_tx: watch::Sender<bool>,
}

impl DataPlaneSyncPort for FailingOffsetSyncPort {
    fn roost_is_plaintext_sync_allowed(&self, _ws: &WorkspaceId) -> PortResult<bool> {
        Ok(true)
    }

    fn export_room_delta(
        &self,
        _ws: &WorkspaceId,
        _room: &DataPlaneRoom,
        _have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
            server_version: None,
            payload: None,
        })
    }

    fn import_room_delta(
        &self,
        _ws: &WorkspaceId,
        _room: &DataPlaneRoom,
        _payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }

    fn roost_export_local_frames(
        &self,
        _ws: lody_ports::RoostSyncScope<'_>,
        _sid: &str,
        after_cursor: u64,
        _max_bytes: usize,
    ) -> PortResult<RoostExportFramesBatch> {
        Ok(RoostExportFramesBatch {
            frames: Vec::new(),
            next_cursor: after_cursor,
            has_more: false,
        })
    }

    fn roost_import_remote_frames(
        &self,
        _ws: lody_ports::RoostSyncScope<'_>,
        _sid: &str,
        _frames: &[Vec<u8>],
    ) -> PortResult<RoostImportFramesOutcome> {
        Ok(RoostImportFramesOutcome {
            changed: false,
            remote_changes_applied: false,
            has_pending_dependencies: false,
            latest_cursor: 0,
        })
    }

    fn roost_read_sync_index(
        &self,
        _ws: lody_ports::RoostSyncScope<'_>,
        sid: &str,
        table: &str,
        key: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        Ok(self
            .indexes
            .lock()
            .get(&(sid.to_string(), table.to_string(), key.to_vec()))
            .cloned())
    }

    fn roost_cas_sync_index(
        &self,
        _ws: lody_ports::RoostSyncScope<'_>,
        sid: &str,
        table: &str,
        key: &[u8],
        expected: Option<&[u8]>,
        new_value: &[u8],
    ) -> PortResult<bool> {
        if new_value == b"00000000000000000002" {
            let prev = self.fail_remaining.load(Ordering::SeqCst);
            if prev > 0
                && self
                    .fail_remaining
                    .compare_exchange(prev, prev - 1, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
            {
                self.failed_writes_tx.send_modify(|n| *n += 1);
                return Err(PortError::retryable(
                    "injected offset persistence failure",
                    None,
                ));
            }
        }
        let mut g = self.indexes.lock();
        let k = (sid.to_string(), table.to_string(), key.to_vec());
        if g.get(&k).map(Vec::as_slice) != expected {
            return Ok(false);
        }
        g.insert(k, new_value.to_vec());
        if new_value == b"00000000000000000002" {
            self.persisted_v2_tx.send_replace(true);
        }
        Ok(true)
    }
}

async fn advance_virtual(dur: Duration) {
    tokio::time::pause();
    tokio::time::advance(dur).await;
    tokio::time::resume();
}

#[tokio::test(flavor = "current_thread")]
async fn sse_control_offset_persist_failure_sets_failure_flag_and_preserves_unconfirmed_offset() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());

    let sse_offsets = Arc::new(Mutex::new(Vec::<String>::new()));
    let (sse_conn_tx, mut sse_conn_rx) = watch::channel(0u32);
    let (sse_closed_tx, mut sse_closed_rx) = watch::channel(0u32);
    let (send_control_tx, send_control_rx) = watch::channel(0u32);
    let (failed_writes_tx, mut failed_writes_rx) = watch::channel(0u32);
    let (persisted_v2_tx, mut persisted_v2_rx) = watch::channel(false);

    let server = {
        let sse_offsets = Arc::clone(&sse_offsets);
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let sse_offsets = Arc::clone(&sse_offsets);
                let sse_conn_tx = sse_conn_tx.clone();
                let sse_closed_tx = sse_closed_tx.clone();
                let mut send_control_rx = send_control_rx.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let path_and_query = first_line.split_whitespace().nth(1).unwrap_or("");
                    if path_and_query.contains("live=sse") {
                        let req_offset = path_and_query
                            .split("offset=")
                            .nth(1)
                            .unwrap_or("")
                            .split('&')
                            .next()
                            .unwrap_or("")
                            .to_string();
                        sse_offsets.lock().push(req_offset);
                        let mut conn_num = 0u32;
                        sse_conn_tx.send_modify(|n| {
                            *n += 1;
                            conn_num = *n;
                        });
                        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                        if sock.write_all(head.as_bytes()).await.is_err() {
                            return;
                        }
                        drop(send_control_rx.wait_for(|v| *v >= conn_num).await);
                        let ev = "event: control\ndata: {\"streamNextOffset\":\"00000000000000000002\"}\n\n";
                        drop(sock.write_all(ev.as_bytes()).await);
                        let mut sink = [0u8; 16];
                        drop(sock.read(&mut sink).await);
                        sse_closed_tx.send_modify(|n| *n += 1);
                    } else {
                        let head = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nStream-Next-Offset: 00000000000000000001\r\nStream-Up-To-Date: true\r\nConnection: close\r\n\r\n";
                        drop(sock.write_all(head.as_bytes()).await);
                        drop(sock.shutdown().await);
                    }
                });
            }
        })
    };

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok", "user": { "id": "u_persist" } }).to_string(),
    )
    .unwrap();
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(origin.clone()),
        auth_site_url: Some(origin.clone()),
        server_url: Some(origin.clone()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let cfg = CloudSessionConfig::resolve(&env, temp.path()).unwrap();
    let convex = Arc::new(ConvexAsyncClient::new(cfg).unwrap());
    let network = BackendNetworkPolicy::default();
    let streams_http = StreamsHttpClient::new(&network).unwrap();
    let sync_port = Arc::new(FailingOffsetSyncPort {
        indexes: Mutex::new(BTreeMap::new()),
        fail_remaining: AtomicU32::new(3),
        failed_writes_tx,
        persisted_v2_tx,
    });
    let virtual_clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let coord = Arc::new(
        RoostTransportCoordinator::with_limits(
            Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
            Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
            Arc::new(|_, _| {}),
            Arc::new(NoopPushSink),
            streams_http,
            &network,
            convex,
            "m_persist".to_string(),
            30_000,
            ROOST_MAX_RESIDENT_ROOMS,
            ROOST_MAX_CONCURRENT_JOINS,
        )
        .unwrap(),
    );

    let root_cancel = CancellationToken::new();
    let gw = format!("{origin}/gw");
    let link = WorkspaceCloudLink::new(
        "ws_persist",
        TokenSnapshot {
            token: SecretString::new("tok_persist"),
            gateway_base_url: gw.clone(),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
        Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );

    let _ = coord.request_session_sync_inner(
        Arc::clone(&link),
        &gw,
        "s_persist".to_string(),
        RoostSessionDemand::RetainObserver,
    );

    // Compute the expected deterministic backoff delays when `est = None` (import_failed = true)
    // across three consecutive persist failures even though each stream stayed open 35s (>30s).
    let mut expected_backoff = StreamBackoff::new(StreamBackoff::seed_for(
        0x524F_4F53_5453_5345,
        &["m_persist", "ws_persist", "s_persist"],
    ));
    let mut expected_delays = Vec::new();
    for i in 1..=3u64 {
        expected_delays.push(expected_backoff.on_connection_closed(None, i * 35_000, None));
    }
    assert!(
        expected_delays
            .iter()
            .any(|d| *d > Duration::from_millis(1_000)),
        "expected escalated failure backoff > 1s across 3 attempts, got {expected_delays:?}"
    );

    let stream_id = roost_history_stream_id("ws_persist", "s_persist").unwrap();
    let offset_key = roost_inbound_offset_key(&stream_id);

    for attempt in 1..=3u32 {
        let _ = sse_conn_rx.wait_for(|v| *v >= attempt).await.unwrap();
        assert_eq!(
            sse_offsets.lock().last().map(String::as_str),
            Some("00000000000000000001"),
            "SSE attempt {attempt} must reconnect from confirmed offset 1 without skipping"
        );
        // Advance virtual clock beyond STREAM_STABLE_CONNECTION_MS (30s) before failing persist.
        virtual_clock.advance_ms(35_000);
        send_control_tx.send_replace(attempt);
        let _ = failed_writes_rx.wait_for(|v| *v >= attempt).await.unwrap();
        let _ = sse_closed_rx.wait_for(|v| *v >= attempt).await.unwrap();
        // Let the SSE watcher enter its backoff sleep after dropping the response stream.
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }

        // Durable offset must remain at confirmed offset 1.
        let stored = sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_persist".to_string())),
                "s_persist",
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &offset_key,
            )
            .unwrap();
        assert_eq!(stored.as_deref(), Some(b"00000000000000000001".as_slice()));

        let expected_delay = expected_delays[(attempt - 1) as usize];
        if expected_delay > Duration::from_millis(1_000) {
            // If `import_failed` had NOT been set, `est = Some(...)` after 35s would have
            // reset `attempt = 0` and reconnected within <= 1s. Advancing 1.05s must NOT
            // trigger reconnect yet when backoff escalated above 1s.
            advance_virtual(Duration::from_millis(1_050)).await;
            for _ in 0..8 {
                tokio::task::yield_now().await;
            }
            assert_eq!(
                *sse_conn_rx.borrow(),
                attempt,
                "backoff must not reset as healthy connection after persist_index_value failure"
            );
        }
        // Advance past the full failure backoff so the next reconnect proceeds cleanly.
        advance_virtual(expected_delay + Duration::from_millis(50)).await;
    }

    // Attempt 4: storage has recovered; SSE still replays from offset 1 and now commits offset 2.
    let _ = sse_conn_rx.wait_for(|v| *v >= 4).await.unwrap();
    assert_eq!(
        sse_offsets.lock().as_slice(),
        [
            "00000000000000000001",
            "00000000000000000001",
            "00000000000000000001",
            "00000000000000000001",
        ]
    );
    send_control_tx.send_replace(4);
    let _ = persisted_v2_rx.wait_for(|v| *v).await.unwrap();
    let final_stored = sync_port
        .roost_read_sync_index(
            lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_persist".to_string())),
            "s_persist",
            ROOST_INBOUND_OFFSET_INDEX_TABLE,
            &offset_key,
        )
        .unwrap();
    assert_eq!(
        final_stored.as_deref(),
        Some(b"00000000000000000002".as_slice())
    );

    root_cancel.cancel();
    server.abort();
}

struct StubE2eeProvider {
    encrypted_ws: String,
}

#[async_trait::async_trait]
impl crate::cloud_link::E2eeWorkspaceAccessProvider for StubE2eeProvider {
    fn workspace_stream_mode(&self, workspace_id: &str) -> WorkspaceStreamMode {
        if workspace_id == self.encrypted_ws {
            WorkspaceStreamMode::Encrypted
        } else {
            WorkspaceStreamMode::Plaintext
        }
    }

    async fn fetch_e2ee_content_streams_token(
        &self,
        _workspace_id: &str,
    ) -> PortResult<crate::convex_client::LoroStreamsAuthToken> {
        Ok(crate::convex_client::LoroStreamsAuthToken {
            token: "e2ee-tok".to_string(),
            gateway_base_url: "http://127.0.0.1:1".to_string(),
            expires_in_secs: 3600,
        })
    }

    fn allows_remote_pulls(&self, _workspace_id: &str) -> PortResult<bool> {
        Ok(true)
    }

    fn allows_remote_writes(&self, _workspace_id: &str) -> PortResult<bool> {
        Ok(true)
    }

    fn seal_streams_payload(
        &self,
        _workspace_id: &str,
        _target: &E2eeStreamsTarget,
        items: &[Vec<u8>],
    ) -> PortResult<Vec<u8>> {
        Ok(items.first().cloned().unwrap_or_default())
    }

    fn open_streams_payload(
        &self,
        _workspace_id: &str,
        _target: &E2eeStreamsTarget,
        _kind: E2eeStreamsPayloadKind,
        _snapshot_offset: Option<&str>,
        wire: &[u8],
    ) -> PortResult<Vec<Vec<u8>>> {
        Ok(vec![wire.to_vec()])
    }
}

struct OfflineScanSyncPort {
    sessions: BTreeMap<String, Vec<Vec<u8>>>,
    indexes: TestIndexMap,
}

impl DataPlaneSyncPort for OfflineScanSyncPort {
    fn roost_is_plaintext_sync_allowed(&self, _ws: &WorkspaceId) -> PortResult<bool> {
        Ok(true)
    }

    fn export_room_delta(
        &self,
        _ws: &WorkspaceId,
        _room: &DataPlaneRoom,
        _have_version: Option<&str>,
    ) -> PortResult<DataPlaneSyncResult> {
        Ok(DataPlaneSyncResult {
            server_version: None,
            payload: None,
        })
    }

    fn import_room_delta(
        &self,
        _ws: &WorkspaceId,
        _room: &DataPlaneRoom,
        _payload: DataPlaneDelta,
    ) -> PortResult<Option<String>> {
        Ok(None)
    }

    fn list_workspace_session_meta_fields(
        &self,
        _ws: &WorkspaceId,
    ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
        Ok(self
            .sessions
            .keys()
            .map(|sid| {
                let mut fields = serde_json::Map::new();
                fields.insert("historyBackend".to_string(), json!("roost"));
                (sid.clone(), fields)
            })
            .collect())
    }

    fn roost_export_local_frames(
        &self,
        _ws: lody_ports::RoostSyncScope<'_>,
        sid: &str,
        after_cursor: u64,
        _max_bytes: usize,
    ) -> PortResult<RoostExportFramesBatch> {
        let frames = self.sessions.get(sid).cloned().unwrap_or_default();
        let start = usize::try_from(after_cursor).unwrap_or(frames.len());
        if start >= frames.len() {
            return Ok(RoostExportFramesBatch {
                frames: Vec::new(),
                next_cursor: frames.len() as u64,
                has_more: false,
            });
        }
        Ok(RoostExportFramesBatch {
            frames: frames[start..].to_vec(),
            next_cursor: frames.len() as u64,
            has_more: false,
        })
    }

    fn roost_import_remote_frames(
        &self,
        _ws: lody_ports::RoostSyncScope<'_>,
        _sid: &str,
        _frames: &[Vec<u8>],
    ) -> PortResult<RoostImportFramesOutcome> {
        Ok(RoostImportFramesOutcome {
            changed: false,
            remote_changes_applied: false,
            has_pending_dependencies: false,
            latest_cursor: 0,
        })
    }

    fn roost_read_sync_index(
        &self,
        _ws: lody_ports::RoostSyncScope<'_>,
        sid: &str,
        table: &str,
        key: &[u8],
    ) -> PortResult<Option<Vec<u8>>> {
        Ok(self
            .indexes
            .lock()
            .get(&(sid.to_string(), table.to_string(), key.to_vec()))
            .cloned())
    }

    fn roost_cas_sync_index(
        &self,
        _ws: lody_ports::RoostSyncScope<'_>,
        sid: &str,
        table: &str,
        key: &[u8],
        expected: Option<&[u8]>,
        new_value: &[u8],
    ) -> PortResult<bool> {
        let mut g = self.indexes.lock();
        let k = (sid.to_string(), table.to_string(), key.to_vec());
        if g.get(&k).map(Vec::as_slice) != expected {
            return Ok(false);
        }
        g.insert(k, new_value.to_vec());
        Ok(true)
    }
}

fn build_test_roost_coordinator(
    origin: &str,
    data_dir: &std::path::Path,
    sync_port: Arc<dyn DataPlaneSyncPort>,
) -> (Arc<RoostTransportCoordinator>, Arc<VirtualClock>) {
    std::fs::write(
        data_dir.join("credentials.json"),
        json!({ "token": "cli_tok", "user": { "id": "u_test" } }).to_string(),
    )
    .unwrap();
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(origin.to_string()),
        auth_site_url: Some(origin.to_string()),
        server_url: Some(origin.to_string()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let cfg = CloudSessionConfig::resolve(&env, data_dir).unwrap();
    let convex = Arc::new(ConvexAsyncClient::new(cfg).unwrap());
    let network = BackendNetworkPolicy::default();
    let streams_http = StreamsHttpClient::new(&network).unwrap();
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let coord = Arc::new(
        RoostTransportCoordinator::with_limits(
            sync_port,
            Arc::clone(&clock) as Arc<dyn ClockPort>,
            Arc::new(|_, _| {}),
            Arc::new(NoopPushSink),
            streams_http,
            &network,
            convex,
            "m_test".to_string(),
            4,
            60_000,
            4,
        )
        .unwrap(),
    );
    (coord, clock)
}

#[tokio::test]
async fn push_session_now_queues_offline_when_link_cancelled_or_revoked() {
    let temp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(OfflineScanSyncPort {
        sessions: BTreeMap::new(),
        indexes: Mutex::new(BTreeMap::new()),
    });
    let (coord, clock) = build_test_roost_coordinator("http://127.0.0.1:1", temp.path(), sync_port);

    let root_cancel = CancellationToken::new();
    let snap = TokenSnapshot {
        token: SecretString::new("tok"),
        gateway_base_url: "http://127.0.0.1:1".to_string(),
        generation: 1,
        exp_ms: clock.now_epoch_ms().as_u64() + 600_000,
    };

    let cancelled_link = WorkspaceCloudLink::new(
        "ws_off",
        snap.clone(),
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );
    cancelled_link.cancel.cancel();
    coord
        .push_session_now("ws_off", "s_cancelled", Some(cancelled_link))
        .await;

    let revoked_link = WorkspaceCloudLink::new(
        "ws_off",
        snap,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );
    revoked_link.auth.revoke("test revoke");
    coord
        .push_session_now("ws_off", "s_revoked", Some(revoked_link))
        .await;

    let queued = coord.take_offline_sessions("ws_off");
    assert_eq!(
        queued,
        vec!["s_cancelled".to_string(), "s_revoked".to_string()],
        "push_session_now must queue offline when link is cancelled or auth is revoked"
    );
    root_cancel.cancel();
}

#[tokio::test]
async fn flush_offline_workspace_discovers_and_pushes_persisted_unpushed_roost_sessions_after_restart()
 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let (pushed_tx, mut pushed_rx) = watch::channel(Vec::<String>::new());
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let pushed_tx = pushed_tx.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first_line = req.lines().next().unwrap_or("");
                let method = first_line.split_whitespace().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("");
                if method == "POST" {
                    pushed_tx.send_modify(|v| v.push(path.to_string()));
                    let resp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nStream-Next-Offset: 00000000000000000001\r\nConnection: close\r\n\r\n";
                    drop(sock.write_all(resp.as_bytes()).await);
                } else {
                    let resp = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nStream-Next-Offset: 00000000000000000000\r\nStream-Up-To-Date: true\r\nConnection: close\r\n\r\n";
                    drop(sock.write_all(resp.as_bytes()).await);
                }
                drop(sock.shutdown().await);
            });
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let mut sessions = BTreeMap::new();
    sessions.insert("s_dirty".to_string(), vec![b"frame-1".to_vec()]);
    sessions.insert("s_clean".to_string(), vec![b"frame-0".to_vec()]);
    let indexes: TestIndexMap = Mutex::new(BTreeMap::new());
    // s_clean is already pushed up to cursor 1; s_dirty has cursor 0 (absent) with 1 frame ahead.
    indexes.lock().insert(
        (
            "s_clean".to_string(),
            ROOST_OUTBOUND_CURSOR_INDEX_TABLE.to_string(),
            roost_outbound_cursor_key("ws_boot:sh:s_clean").to_vec(),
        ),
        b"1".to_vec(),
    );
    let sync_port = Arc::new(OfflineScanSyncPort { sessions, indexes });
    // Fresh coordinator with empty in-memory `pending_offline_sessions` (simulates daemon restart).
    let (coord, clock) = build_test_roost_coordinator(
        &origin,
        temp.path(),
        Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
    );

    let root_cancel = CancellationToken::new();
    let snap = TokenSnapshot {
        token: SecretString::new("tok"),
        gateway_base_url: origin.clone(),
        generation: 1,
        exp_ms: clock.now_epoch_ms().as_u64() + 600_000,
    };
    let link = WorkspaceCloudLink::new(
        "ws_boot",
        snap,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );
    coord.flush_offline_workspace(Arc::clone(&link));

    tokio::time::timeout(
        Duration::from_secs(3),
        pushed_rx.wait_for(|v| v.iter().any(|p| p.contains("s_dirty"))),
    )
    .await
    .expect("s_dirty must be discovered and pushed on workspace bootstrap after restart")
    .unwrap();

    assert!(
        !pushed_rx.borrow().iter().any(|p| p.contains("s_clean")),
        "already caught-up session s_clean must not be re-pushed"
    );

    root_cancel.cancel();
    server.abort();
}

#[tokio::test]
async fn set_e2ee_provider_stops_old_encrypted_watchers_and_preserves_plaintext() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let (sse_count_tx, mut sse_count_rx) = watch::channel(0u32);
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let sse_count_tx = sse_count_tx.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("");
                if path.contains("live=sse") {
                    sse_count_tx.send_modify(|c| *c += 1);
                    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                    if sock.write_all(head.as_bytes()).await.is_ok() {
                        let mut sink = [0u8; 16];
                        drop(sock.read(&mut sink).await);
                    }
                } else {
                    let head = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nStream-Next-Offset: 00000000000000000001\r\nStream-Up-To-Date: true\r\nConnection: close\r\n\r\n";
                    drop(sock.write_all(head.as_bytes()).await);
                    drop(sock.shutdown().await);
                }
            });
        }
    });

    let temp = tempfile::tempdir().unwrap();
    let sync_port = Arc::new(OfflineScanSyncPort {
        sessions: BTreeMap::new(),
        indexes: Mutex::new(BTreeMap::new()),
    });
    let (coord, clock) = build_test_roost_coordinator(&origin, temp.path(), sync_port);
    coord.set_e2ee_provider(Some(Arc::new(StubE2eeProvider {
        encrypted_ws: "ws_enc".to_string(),
    })));

    let root_cancel = CancellationToken::new();
    let snap = TokenSnapshot {
        token: SecretString::new("tok"),
        gateway_base_url: origin.clone(),
        generation: 1,
        exp_ms: clock.now_epoch_ms().as_u64() + 600_000,
    };
    let link_enc = WorkspaceCloudLink::new(
        "ws_enc",
        snap.clone(),
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );
    let link_plain = WorkspaceCloudLink::new(
        "ws_plain",
        snap,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );

    coord.request_session_sync(
        Arc::clone(&link_enc),
        &origin,
        "s_enc".to_string(),
        RoostSessionDemand::OwnerPending(true),
    );
    coord.request_session_sync(
        Arc::clone(&link_plain),
        &origin,
        "s_plain".to_string(),
        RoostSessionDemand::OwnerPending(true),
    );
    tokio::time::timeout(Duration::from_secs(3), sse_count_rx.wait_for(|c| *c >= 2))
        .await
        .expect("both encrypted and plaintext SSE watchers should start")
        .unwrap();
    assert_eq!(coord.active_sse_count(), 2);

    // Clearing the E2EE provider (logout / account switch) must stop encrypted watchers while
    // keeping plaintext watchers alive.
    coord.set_e2ee_provider(None);
    assert_eq!(
        coord.active_sse_count(),
        1,
        "old encrypted watcher must be stopped on set_e2ee_provider(None)"
    );
    assert!(coord.owner_pending_session_ids("ws_enc").is_empty());
    assert_eq!(
        coord.owner_pending_session_ids("ws_plain"),
        vec!["s_plain".to_string()]
    );

    root_cancel.cancel();
    server.abort();
}

#[tokio::test]
async fn cloud_sync_bridge_set_e2ee_provider_forwards_to_active_roost_and_stops_encrypted_watchers()
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let origin = format!("http://{addr}");

    let (sse_count_tx, mut sse_count_rx) = watch::channel(0u32);
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let sse_count_tx = sse_count_tx.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("");
                if path.contains("live=sse") {
                    sse_count_tx.send_modify(|c| *c += 1);
                    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n";
                    if sock.write_all(head.as_bytes()).await.is_ok() {
                        let mut sink = [0u8; 16];
                        drop(sock.read(&mut sink).await);
                    }
                } else {
                    let head = "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nStream-Next-Offset: 00000000000000000001\r\nStream-Up-To-Date: true\r\nConnection: close\r\n\r\n";
                    drop(sock.write_all(head.as_bytes()).await);
                    drop(sock.shutdown().await);
                }
            });
        }
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok", "user": { "id": "u_bridge" } }).to_string(),
    )
    .unwrap();
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(origin.clone()),
        auth_site_url: Some(origin.clone()),
        server_url: Some(origin.clone()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let bridge = crate::CloudSyncBridge::from_env_and_data_dir(env, temp.path()).unwrap();
    bridge.set_e2ee_provider(Some(Arc::new(StubE2eeProvider {
        encrypted_ws: "ws_enc_bridge".to_string(),
    })));
    let sync_port = Arc::new(OfflineScanSyncPort {
        sessions: BTreeMap::new(),
        indexes: Mutex::new(BTreeMap::new()),
    });
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (roost, _) = build_test_roost_coordinator(&origin, temp.path(), sync_port);
    bridge.attach_active_roost_for_test(&roost);
    roost.set_e2ee_provider(Some(Arc::new(StubE2eeProvider {
        encrypted_ws: "ws_enc_bridge".to_string(),
    })));

    let root_cancel = CancellationToken::new();
    let snap = TokenSnapshot {
        token: SecretString::new("tok"),
        gateway_base_url: origin.clone(),
        generation: 1,
        exp_ms: clock.now_epoch_ms().as_u64() + 600_000,
    };
    let link_enc = WorkspaceCloudLink::new(
        "ws_enc_bridge",
        snap,
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );
    roost.request_session_sync(
        Arc::clone(&link_enc),
        &origin,
        "s_enc_bridge".to_string(),
        RoostSessionDemand::OwnerPending(true),
    );
    tokio::time::timeout(Duration::from_secs(3), sse_count_rx.wait_for(|c| *c >= 1))
        .await
        .expect("encrypted watcher should start")
        .unwrap();
    assert_eq!(roost.active_sse_count(), 1);

    // Calling set_e2ee_provider on CloudSyncBridge must forward to the active Roost coordinator.
    bridge.set_e2ee_provider(None);
    assert_eq!(
        roost.active_sse_count(),
        0,
        "CloudSyncBridge::set_e2ee_provider(None) must stop active encrypted roost watchers"
    );

    root_cancel.cancel();
    server.abort();
}
