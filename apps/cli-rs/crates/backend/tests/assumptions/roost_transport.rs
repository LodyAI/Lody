use super::wait_watch_at_least;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_backend::loro_streams::{decode_items, encode_items};
use lody_backend::roost_transport::{
    ROOST_INBOUND_OFFSET_INDEX_TABLE, ROOST_OUTBOUND_CURSOR_INDEX_TABLE, roost_history_stream_id,
    roost_history_stream_url, roost_inbound_offset_key, roost_outbound_cursor_key,
};
use lody_backend::{CloudEnvConfig, CloudSyncBridge};
use lody_ports::{
    ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    DataPlaneSyncResult, LoroMetaSessionInfo, PortError, PortErrorKind, PortResult,
    RemoteSyncBridge, RemoteSyncContext, RoostExportFramesBatch, RoostImportFramesOutcome,
    SequentialIdGenerator, VirtualClock, WorkspaceId,
};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use tokio::net::TcpListener;
use tokio::sync::watch;

#[derive(Deserialize)]
struct RoostTestStreamQuery {
    offset: Option<String>,
    live: Option<String>,
    ephemeral: Option<String>,
}

#[derive(Deserialize)]
struct RoostConvexReq {
    path: String,
}

#[test]
fn roost_history_stream_routing_and_ts_vector_framing() {
    assert_eq!(
        roost_history_stream_url("https://gw.example", "ws_01JTEST", "sess-01").unwrap(),
        "https://gw.example/ds/lody/ws_01JTEST%3Ash%3Asess-01"
    );
    assert!(roost_history_stream_id("_leading_underscore", "sess-01").is_err());
    assert!(roost_history_stream_id("ws:colon", "sess-01").is_err());
    assert!(roost_history_stream_id("ws_ok", "bad..sid").is_err());
    assert!(roost_history_stream_id("ws_ok", "bad:sid").is_err());

    // Exact TS clearBatch vector from packages/e2ee-core/test/content-v1-vector.json (3878436b).
    let item1 = hex::decode("01726f6f73742d6974656d2d31").unwrap();
    let item2 = hex::decode("02726f6f73742d6974656d2d32").unwrap();
    let clear_batch =
        hex::decode("0000000d01726f6f73742d6974656d2d310000000d02726f6f73742d6974656d2d32")
            .unwrap();
    assert_eq!(encode_items(&[item1.clone(), item2.clone()]), clear_batch);
    assert_eq!(decode_items(&clear_batch), vec![item1, item2]);
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn cloud_bridge_syncs_plaintext_roost_history_stream_with_catchup_dedup_410_and_isolation() {
    struct RoostServerState {
        origin: String,
        sh_bootstrap_calls: AtomicU32,
        sh_410_sent: AtomicBool,
        sh_sse_offsets: Mutex<Vec<String>>,
        sh_sse_count_tx: watch::Sender<u32>,
        sh_post_payloads: Mutex<Vec<Vec<Vec<u8>>>>,
        sh_post_count_tx: watch::Sender<u32>,
        sh_offline_posts: AtomicU32,
        sh_offline_post_tx: watch::Sender<u32>,
        doc_sse_count_tx: watch::Sender<u32>,
        encrypted_sh_requests: AtomicU32,
        initial_ts_items: Vec<Vec<u8>>,
        after_410_ts_items: Vec<Vec<u8>>,
        live_sse_item: Vec<u8>,
        reconnect_extra_item: Vec<u8>,
        send_live_sse_item: AtomicBool,
    }

    struct RoostStubSyncPort {
        indexes: Mutex<BTreeMap<(String, String, String, Vec<u8>), Vec<u8>>>,
        local_outbound_frames: Mutex<Vec<Vec<u8>>>,
        imported_unique_frames: Mutex<BTreeSet<Vec<u8>>>,
        imported_frame_order: Mutex<Vec<Vec<u8>>>,
        imported_tx: watch::Sender<u32>,
        live_imported_tx: watch::Sender<bool>,
        reconnect_imported_tx: watch::Sender<bool>,
    }

    impl DataPlaneSyncPort for RoostStubSyncPort {
        fn import_room_delta(
            &self,
            _ws: &WorkspaceId,
            _room: &DataPlaneRoom,
            _payload: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(Some("v1".to_string()))
        }

        fn merge_imported_delta_versions(
            &self,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
            _payloads: &[DataPlaneDelta],
        ) -> PortResult<Option<String>> {
            Ok(Some("v1".to_string()))
        }

        fn export_room_delta(
            &self,
            _ws: &WorkspaceId,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: Some("v1".to_string()),
                payload: None,
            })
        }

        fn list_workspace_session_meta_fields(
            &self,
            ws: &WorkspaceId,
        ) -> PortResult<Vec<(String, serde_json::Map<String, Value>)>> {
            if ws.0 == "ws_interop" || ws.0 == "ws_encrypted" {
                let mut m = serde_json::Map::new();
                m.insert("id".to_string(), json!("sess-roost-1"));
                m.insert("machineId".to_string(), json!("peer-ts-machine"));
                m.insert("isArchived".to_string(), json!(false));
                m.insert("historyBackend".to_string(), json!("roost"));
                return Ok(vec![("sess-roost-1".to_string(), m)]);
            }
            Ok(Vec::new())
        }

        fn list_machine_sessions_needing_dispatch(
            &self,
            _ws: &WorkspaceId,
            _mid: &str,
        ) -> PortResult<Vec<LoroMetaSessionInfo>> {
            Ok(Vec::new())
        }

        fn roost_is_plaintext_sync_allowed(&self, workspace_id: &WorkspaceId) -> PortResult<bool> {
            Ok(workspace_id.0 == "ws_interop")
        }

        fn roost_read_sync_index(
            &self,
            workspace_id: &WorkspaceId,
            session_id: &str,
            index_name: &str,
            key: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            if workspace_id.0 != "ws_interop" {
                return Err(PortError::capability_unavailable("encrypted workspace"));
            }
            Ok(self
                .indexes
                .lock()
                .get(&(
                    workspace_id.0.clone(),
                    session_id.to_string(),
                    index_name.to_string(),
                    key.to_vec(),
                ))
                .cloned())
        }

        fn roost_cas_sync_index(
            &self,
            workspace_id: &WorkspaceId,
            session_id: &str,
            index_name: &str,
            key: &[u8],
            expected: Option<&[u8]>,
            new_value: &[u8],
        ) -> PortResult<bool> {
            if workspace_id.0 != "ws_interop" {
                return Err(PortError::capability_unavailable("encrypted workspace"));
            }
            let mut guard = self.indexes.lock();
            let k = (
                workspace_id.0.clone(),
                session_id.to_string(),
                index_name.to_string(),
                key.to_vec(),
            );
            let current = guard.get(&k).map(Vec::as_slice);
            if current != expected {
                return Ok(false);
            }
            guard.insert(k, new_value.to_vec());
            Ok(true)
        }

        fn roost_export_local_frames(
            &self,
            workspace_id: &WorkspaceId,
            session_id: &str,
            after_cursor: u64,
            _max_bytes: usize,
        ) -> PortResult<RoostExportFramesBatch> {
            if workspace_id.0 != "ws_interop" {
                return Err(PortError::capability_unavailable("encrypted workspace"));
            }
            if session_id == "sess-roost-offline" && after_cursor == 0 {
                return Ok(RoostExportFramesBatch {
                    frames: vec![b"rust-offline-frame".to_vec()],
                    next_cursor: 1,
                    has_more: false,
                });
            }
            let local = self.local_outbound_frames.lock();
            let start = usize::try_from(after_cursor).unwrap_or(local.len());
            if start >= local.len() {
                return Ok(RoostExportFramesBatch {
                    frames: Vec::new(),
                    next_cursor: local.len() as u64,
                    has_more: false,
                });
            }
            Ok(RoostExportFramesBatch {
                frames: local[start..].to_vec(),
                next_cursor: local.len() as u64,
                has_more: false,
            })
        }

        fn roost_import_remote_frames(
            &self,
            workspace_id: &WorkspaceId,
            _session_id: &str,
            frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            if workspace_id.0 != "ws_interop" {
                return Err(PortError::capability_unavailable("encrypted workspace"));
            }
            let mut applied = false;
            let mut unique = self.imported_unique_frames.lock();
            let mut order = self.imported_frame_order.lock();
            for f in frames {
                if unique.insert(f.clone()) {
                    applied = true;
                    order.push(f.clone());
                    if f == b"ts-turn-live" {
                        let _ok = self.live_imported_tx.send(true).is_ok();
                    }
                    if f == b"ts-turn-reconnect" {
                        let _ok = self.reconnect_imported_tx.send(true).is_ok();
                    }
                }
            }
            if applied {
                let next = self.imported_tx.borrow().saturating_add(1);
                let _ok = self.imported_tx.send(next).is_ok();
            }
            Ok(RoostImportFramesOutcome {
                changed: applied,
                remote_changes_applied: applied,
                latest_cursor: order.len() as u64,
            })
        }
    }

    struct RecordingSink(Mutex<Vec<(String, DataPlaneRoom)>>);
    impl DataPlanePushSink for RecordingSink {
        fn notify_room_updated(&self, ws: &str, room: DataPlaneRoom) {
            self.0.lock().push((ws.to_string(), room));
        }
        fn push_session_presence(&self, _: &str, _: &str, _: Option<Value>) {}
    }

    async fn h_query(Json(body): Json<RoostConvexReq>) -> Json<Value> {
        let val = match body.path.as_str() {
            "deviceAuth:listMyWorkspacesForCliToken" => json!({
                "valid": true,
                "userId": "user_roost_1",
                "workspaces": [
                    { "id": "ws_interop", "name": "Interop WS", "slug": "interop", "role": "owner", "contentMode": "plaintext" },
                    { "id": "ws_encrypted", "name": "Enc WS", "slug": "enc", "role": "owner", "contentMode": "encrypted" }
                ]
            }),
            _ => json!(null),
        };
        Json(json!({ "status": "success", "value": val }))
    }

    async fn h_mutation() -> Json<Value> {
        Json(json!({ "status": "success", "value": {} }))
    }

    async fn h_time() -> Json<Value> {
        Json(json!({ "serverTimeMs": 1_760_000_000_000u64 }))
    }

    async fn h_mint(State(st): State<Arc<RoostServerState>>) -> Response {
        Json(json!({
            "token": "tok_roost",
            "gatewayBaseUrl": format!("{}/gw", st.origin),
            "expiresIn": 3600
        }))
        .into_response()
    }

    async fn h_stream_bootstrap(
        State(st): State<Arc<RoostServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
    ) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        if stream_id.contains(":sh:") {
            st.sh_bootstrap_calls.fetch_add(1, Ordering::SeqCst);
            return Err(StatusCode::INTERNAL_SERVER_ERROR);
        }
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        Ok((h, Vec::new()))
    }

    async fn h_stream_get(
        State(st): State<Arc<RoostServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<RoostTestStreamQuery>,
    ) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        if stream_id.starts_with("ws_encrypted:sh:") {
            st.encrypted_sh_requests.fetch_add(1, Ordering::SeqCst);
            return Err(StatusCode::FORBIDDEN);
        }
        if q.ephemeral.is_some() {
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":ok\n\n".to_vec()));
        }
        if stream_id == "ws_interop:s:sess-roost-1" {
            if q.live.as_deref() == Some("sse") {
                let next = st.doc_sse_count_tx.borrow().saturating_add(1);
                let _ok = st.doc_sse_count_tx.send(next).is_ok();
            }
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":control-doc-ok\n\n".to_vec()));
        }
        if stream_id == "ws_interop:sh:sess-roost-1" {
            let off = q.offset.unwrap_or_else(|| "-1".to_string());
            if q.live.as_deref() == Some("sse") {
                st.sh_sse_offsets.lock().push(off.clone());
                let n = st.sh_sse_count_tx.borrow().saturating_add(1);
                let _ok = st.sh_sse_count_tx.send(n).is_ok();

                if off == "00000000000000000002" && !st.sh_410_sent.swap(true, Ordering::SeqCst) {
                    return Err(StatusCode::GONE);
                }
                let mut h = HeaderMap::new();
                h.insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("text/event-stream"),
                );
                if off == "00000000000000000003" && st.send_live_sse_item.load(Ordering::SeqCst) {
                    let b64 = STANDARD.encode(encode_items(&[st.live_sse_item.clone()]));
                    return Ok((
                        h,
                        format!(
                            "event: data\ndata: {b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000004\"}}\n\n"
                        )
                        .into_bytes(),
                    ));
                }
                if off == "00000000000000000004" {
                    let b64 = STANDARD.encode(encode_items(&[st.reconnect_extra_item.clone()]));
                    return Ok((
                        h,
                        format!(
                            "event: data\ndata: {b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000005\"}}\n\n"
                        )
                        .into_bytes(),
                    ));
                }
                return Ok((h, b":keepalive\n\n".to_vec()));
            }

            // Catch-up HTTP GET ?offset=...
            if off == "00000000000000000004" {
                let mut h = HeaderMap::new();
                h.insert(
                    "stream-next-offset",
                    axum::http::HeaderValue::from_static("00000000000000000004"),
                );
                h.insert(
                    "stream-up-to-date",
                    axum::http::HeaderValue::from_static("true"),
                );
                return Ok((h, Vec::new()));
            }
            if st.sh_410_sent.load(Ordering::SeqCst) {
                let mut h = HeaderMap::new();
                h.insert(
                    "stream-next-offset",
                    axum::http::HeaderValue::from_static("00000000000000000003"),
                );
                h.insert(
                    "stream-up-to-date",
                    axum::http::HeaderValue::from_static("true"),
                );
                return Ok((h, encode_items(&st.after_410_ts_items)));
            }
            let mut h = HeaderMap::new();
            h.insert(
                "stream-next-offset",
                axum::http::HeaderValue::from_static("00000000000000000002"),
            );
            h.insert(
                "stream-up-to-date",
                axum::http::HeaderValue::from_static("true"),
            );
            return Ok((h, encode_items(&st.initial_ts_items)));
        }

        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000000"),
        );
        h.insert(
            "stream-up-to-date",
            axum::http::HeaderValue::from_static("true"),
        );
        Ok((h, Vec::new()))
    }

    async fn h_stream_post_or_put(
        State(st): State<Arc<RoostServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        body: Bytes,
    ) -> StatusCode {
        if stream_id.starts_with("ws_encrypted:sh:") {
            st.encrypted_sh_requests.fetch_add(1, Ordering::SeqCst);
            return StatusCode::FORBIDDEN;
        }
        if !body.is_empty() && stream_id == "ws_interop:sh:sess-roost-1" {
            let items = decode_items(&body);
            st.sh_post_payloads.lock().push(items);
            let n = st.sh_post_count_tx.borrow().saturating_add(1);
            let _ok = st.sh_post_count_tx.send(n).is_ok();
        } else if !body.is_empty() && stream_id == "ws_interop:sh:sess-roost-offline" {
            let n = st.sh_offline_posts.fetch_add(1, Ordering::SeqCst) + 1;
            let _ok = st.sh_offline_post_tx.send(n).is_ok();
        }
        StatusCode::OK
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());

    let (sh_sse_count_tx, mut sh_sse_count_rx) = watch::channel(0u32);
    let (sh_post_count_tx, mut sh_post_count_rx) = watch::channel(0u32);
    let (sh_offline_post_tx, mut sh_offline_post_rx) = watch::channel(0u32);
    let (doc_sse_count_tx, mut doc_sse_count_rx) = watch::channel(0u32);
    let (imported_tx, mut imported_rx) = watch::channel(0u32);
    let (live_imported_tx, mut live_imported_rx) = watch::channel(false);
    let (reconnect_imported_tx, mut reconnect_imported_rx) = watch::channel(false);

    let initial_ts_items = vec![b"ts-turn-0".to_vec(), b"ts-turn-1".to_vec()];
    let after_410_ts_items = vec![
        b"ts-turn-0".to_vec(),
        b"ts-turn-1".to_vec(),
        b"ts-turn-2".to_vec(),
    ];

    let state = Arc::new(RoostServerState {
        origin: origin.clone(),
        sh_bootstrap_calls: AtomicU32::new(0),
        sh_410_sent: AtomicBool::new(false),
        sh_sse_offsets: Mutex::new(Vec::new()),
        sh_sse_count_tx,
        sh_post_payloads: Mutex::new(Vec::new()),
        sh_post_count_tx,
        sh_offline_posts: AtomicU32::new(0),
        sh_offline_post_tx,
        doc_sse_count_tx,
        encrypted_sh_requests: AtomicU32::new(0),
        initial_ts_items,
        after_410_ts_items,
        live_sse_item: b"ts-turn-live".to_vec(),
        reconnect_extra_item: b"ts-turn-reconnect".to_vec(),
        send_live_sse_item: AtomicBool::new(true),
    });

    let app = Router::new()
        .route("/api/query", post(h_query))
        .route("/api/mutation", post(h_mutation))
        .route("/api/time", get(h_time))
        .route("/api/loro-streams/token", post(h_mint))
        .route("/gw/ds/lody/{stream_id}/bootstrap", get(h_stream_bootstrap))
        .route(
            "/gw/ds/lody/{stream_id}",
            get(h_stream_get)
                .post(h_stream_post_or_put)
                .put(h_stream_post_or_put),
        )
        .with_state(Arc::clone(&state));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok_roost", "user": { "id": "user_roost_1" } }).to_string(),
    )
    .unwrap();
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(origin.clone()),
        auth_site_url: Some(origin.clone()),
        server_url: Some(origin),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let bridge = CloudSyncBridge::from_env_and_data_dir(env, temp.path()).expect("bridge");
    let bootstrap = tokio::task::spawn_blocking({
        let b = Arc::clone(&bridge);
        let p = temp.path().to_path_buf();
        move || b.bootstrap_catalog(&p, "m_roost_1").unwrap().unwrap()
    })
    .await
    .unwrap();

    let sync_port = Arc::new(RoostStubSyncPort {
        indexes: Mutex::new(BTreeMap::new()),
        local_outbound_frames: Mutex::new(Vec::new()),
        imported_unique_frames: Mutex::new(BTreeSet::new()),
        imported_frame_order: Mutex::new(Vec::new()),
        imported_tx,
        live_imported_tx,
        reconnect_imported_tx,
    });
    let room_notifications = Arc::new(Mutex::new(Vec::<(String, DataPlaneRoom)>::new()));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));

    let handle = bridge
        .start(RemoteSyncContext {
            provider_check: None,
            data_dir: temp.path().to_path_buf(),
            machine_id: "m_roost_1".to_string(),
            default_machine_name: "m_roost_1".to_string(),
            cli_version: "1.0.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap: bootstrap.clone(),
            sync_port: sync_port.clone(),
            local_push_sink: Arc::new(RecordingSink(Mutex::new(Vec::new()))),
            room_changed_notifier: {
                let notes = Arc::clone(&room_notifications);
                Arc::new(move |ws, room| {
                    notes.lock().push((ws.0.clone(), room.clone()));
                })
            },
            machine_monitor_sampler: None,
            clock: Arc::clone(&clock),
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .unwrap();

    // Queue offline plaintext roost session + attempt encrypted roost push before bootstrap finishes.
    handle.notify_room_updated(
        "ws_interop",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-offline".to_string(),
        },
    );
    handle.notify_room_updated(
        "ws_encrypted",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-1".to_string(),
        },
    );

    // Wait for control doc (:s:), catch-up + 410 reset + live SSE on :sh:, and offline flush.
    wait_watch_at_least(&mut doc_sse_count_rx, 1, 30).await;
    wait_watch_at_least(&mut imported_rx, 3, 30).await;
    wait_watch_at_least(&mut sh_offline_post_rx, 1, 30).await;
    live_imported_rx.wait_for(|v| *v).await.unwrap();

    assert_eq!(
        state.sh_bootstrap_calls.load(Ordering::SeqCst),
        0,
        "roost :sh: must never use /bootstrap"
    );
    assert_eq!(
        state.encrypted_sh_requests.load(Ordering::SeqCst),
        0,
        "encrypted workspace must never issue :sh: HTTP requests"
    );
    assert_eq!(
        sync_port.imported_frame_order.lock().clone(),
        vec![
            b"ts-turn-0".to_vec(),
            b"ts-turn-1".to_vec(),
            b"ts-turn-2".to_vec(),
            b"ts-turn-live".to_vec(),
        ],
        "re-catchup after 410 must deduplicate already imported frames"
    );

    // Durable offset persisted to 00000000000000000004 after live SSE control frame.
    let inbound_key = roost_inbound_offset_key("ws_interop:sh:sess-roost-1");
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                &WorkspaceId("ws_interop".to_string()),
                "sess-roost-1",
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &inbound_key,
            )
            .unwrap(),
        Some(b"00000000000000000004".to_vec())
    );
    assert!(room_notifications.lock().iter().any(|(ws, room)| {
        ws == "ws_interop"
            && *room
                == DataPlaneRoom::RoostStream {
                    session_id: "sess-roost-1".to_string(),
                }
    }));

    // Push local Rust outbound frame -> HTTP POST + durable outbound cursor updated to 1.
    sync_port
        .local_outbound_frames
        .lock()
        .push(b"rust-turn-1".to_vec());
    handle.notify_room_updated(
        "ws_interop",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-1".to_string(),
        },
    );
    wait_watch_at_least(&mut sh_post_count_rx, 1, 30).await;
    assert_eq!(
        state.sh_post_payloads.lock().clone(),
        vec![vec![b"rust-turn-1".to_vec()]]
    );
    let outbound_key = roost_outbound_cursor_key("ws_interop:sh:sess-roost-1");
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                &WorkspaceId("ws_interop".to_string()),
                "sess-roost-1",
                ROOST_OUTBOUND_CURSOR_INDEX_TABLE,
                &outbound_key,
            )
            .unwrap(),
        Some(b"1".to_vec())
    );

    // Disconnect & reconnect with persisted cursors -> resumes SSE at 00000000000000000004 without duplicate push.
    handle.shutdown();
    state.sh_sse_offsets.lock().clear();
    let sse_before_reconnect = *sh_sse_count_rx.borrow();
    let post_count_before_reconnect = *sh_post_count_rx.borrow();

    let handle2 = bridge
        .start(RemoteSyncContext {
            provider_check: None,
            data_dir: temp.path().to_path_buf(),
            machine_id: "m_roost_1".to_string(),
            default_machine_name: "m_roost_1".to_string(),
            cli_version: "1.0.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap,
            sync_port: sync_port.clone(),
            local_push_sink: Arc::new(RecordingSink(Mutex::new(Vec::new()))),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock,
            ids: Arc::new(SequentialIdGenerator::new(10)),
        })
        .unwrap();

    wait_watch_at_least(&mut sh_sse_count_rx, sse_before_reconnect + 1, 30).await;
    reconnect_imported_rx.wait_for(|v| *v).await.unwrap();
    assert_eq!(
        state.sh_sse_offsets.lock().first().cloned(),
        Some("00000000000000000004".to_string()),
        "reconnect must resume from persisted durable inbound offset"
    );
    assert_eq!(
        *sh_post_count_rx.borrow(),
        post_count_before_reconnect,
        "reconnect must not re-push already acknowledged local outbound frames"
    );

    handle2.shutdown();
    server.abort();
}
