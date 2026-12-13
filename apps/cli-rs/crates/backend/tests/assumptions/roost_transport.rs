use super::wait_watch_at_least;
use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use lody_backend::cloud_config::CloudSessionConfig;
use lody_backend::cloud_link::{SecretString, TokenSnapshot, WorkspaceCloudLink};
use lody_backend::convex_client::ConvexAsyncClient;
use lody_backend::loro_streams::{StreamsHttpClient, decode_items, encode_items};
use lody_backend::roost_transport::{
    DEFAULT_ROOST_IDLE_UNSUBSCRIBE_MS, DEFAULT_ROOST_MAX_CONCURRENT_JOINS,
    DEFAULT_ROOST_MAX_HOLE_REPAIRS, DEFAULT_ROOST_MAX_RESIDENT_ROOMS,
    ROOST_INBOUND_OFFSET_INDEX_TABLE, ROOST_OUTBOUND_CURSOR_INDEX_TABLE, RoostSubscriptionPolicy,
    RoostTransportCoordinator, RoostWatcherDemand, roost_history_stream_id,
    roost_history_stream_url, roost_inbound_offset_key, roost_outbound_cursor_key,
};
use lody_backend::{CloudEnvConfig, CloudSyncBridge};
use lody_ports::{
    ClockPort, DataPlaneDelta, DataPlanePushSink, DataPlaneRoom, DataPlaneSyncPort,
    DataPlaneSyncResult, LoroMetaSessionInfo, PortError, PortResult, RemoteSyncBridge,
    RemoteSyncContext, RoostExportFramesBatch, RoostImportFramesOutcome, SequentialIdGenerator,
    VirtualClock, WorkspaceId,
};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{Notify, watch};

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
        DEFAULT_ROOST_IDLE_UNSUBSCRIBE_MS,
        5 * 60 * 1000,
        "must match TS DEFAULT_IDLE_UNSUBSCRIBE_MS"
    );
    assert_eq!(
        DEFAULT_ROOST_MAX_RESIDENT_ROOMS, 64,
        "must match TS DEFAULT_MAX_RESIDENT_ROOMS"
    );
    assert_eq!(
        DEFAULT_ROOST_MAX_CONCURRENT_JOINS, 4,
        "must match TS MAX_CONCURRENT_JOINS"
    );
    assert_eq!(
        DEFAULT_ROOST_MAX_HOLE_REPAIRS, 2,
        "must match TS DEFAULT_MAX_HOLE_REPAIRS"
    );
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
async fn cloud_bridge_roost_avoids_startup_fanout_pushes_over_http_and_syncs_on_demand() {
    struct RoostServerState {
        origin: String,
        sh_bootstrap_calls: AtomicU32,
        sh_410_sent: AtomicBool,
        sh_sse_streams_seen: Mutex<BTreeSet<String>>,
        sh_pending_sse_offsets: Mutex<Vec<String>>,
        sh_pending_sse_tx: watch::Sender<u32>,
        sh_post_payloads: Mutex<Vec<(String, Vec<Vec<u8>>)>>,
        sh_post_count_tx: watch::Sender<u32>,
        sh_write_only_post_tx: watch::Sender<u32>,
        sh_offline_post_tx: watch::Sender<u32>,
        doc_sse_count_tx: watch::Sender<u32>,
        encrypted_sh_requests: AtomicU32,
        idle_sh_sse_requests: AtomicU32,
        initial_ts_items: Vec<Vec<u8>>,
        after_410_ts_items: Vec<Vec<u8>>,
        live_sse_item: Vec<u8>,
        reconnect_extra_item: Vec<u8>,
    }

    struct RoostStubSyncPort {
        indexes: Mutex<BTreeMap<(String, String, String, Vec<u8>), Vec<u8>>>,
        local_outbound: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
        imported_unique: Mutex<BTreeMap<String, BTreeSet<Vec<u8>>>>,
        imported_order: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
        imported_tx: watch::Sender<u32>,
        live_imported_tx: watch::Sender<bool>,
        reconnect_imported_tx: watch::Sender<bool>,
        ondemand_imported_tx: watch::Sender<bool>,
        pending_needs_dispatch: AtomicBool,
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
            if ws.0 != "ws_interop" && ws.0 != "ws_encrypted" {
                return Ok(Vec::new());
            }
            // Seed 100 idle/completed non-archived Roost sessions in Meta: startup must NEVER
            // open 100 :sh: SSE connections for them.
            let mut rows = Vec::with_capacity(101);
            let mut active = serde_json::Map::new();
            active.insert("id".to_string(), json!("sess-roost-pending"));
            active.insert("machineId".to_string(), json!("m_roost_1"));
            active.insert("isArchived".to_string(), json!(false));
            active.insert("historyBackend".to_string(), json!("roost"));
            rows.push(("sess-roost-pending".to_string(), active));
            for i in 0..100 {
                let sid = format!("sess-roost-idle-{i}");
                let mut m = serde_json::Map::new();
                m.insert("id".to_string(), json!(sid));
                m.insert("machineId".to_string(), json!("m_roost_1"));
                m.insert("isArchived".to_string(), json!(false));
                m.insert("historyBackend".to_string(), json!("roost"));
                rows.push((sid, m));
            }
            Ok(rows)
        }

        fn list_machine_sessions_needing_dispatch(
            &self,
            ws: &WorkspaceId,
            mid: &str,
        ) -> PortResult<Vec<LoroMetaSessionInfo>> {
            if ws.0 != "ws_interop" || !self.pending_needs_dispatch.load(Ordering::SeqCst) {
                return Ok(Vec::new());
            }
            Ok(vec![LoroMetaSessionInfo {
                session_id: "sess-roost-pending".to_string(),
                machine_id: mid.to_string(),
                owner_user_id: Some("user_roost_1".to_string()),
                agent_config_id: Some("codex".to_string()),
                cli_type: "codex".to_string(),
                agent_type: "codex".to_string(),
                project_kind: None,
                local_project_id: None,
                local_project_path: None,
                use_worktree: false,
                is_worktree: false,
                project_branch: None,
                base_branch: None,
                branch_name: None,
                parent_session_id: None,
                repo_full_name: None,
                acp_session_id: None,
                history_backend: Some("roost".to_string()),
                message_queue_updated_at: None,
                latest_user_msg_id: Some("t-pending-1".to_string()),
                last_handled_user_msg_id: None,
                processing_user_msg_id: None,
                last_canceled_turn: None,
                is_archived: false,
                is_deleted: false,
            }])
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
            let guard = self.local_outbound.lock();
            let items = guard.get(session_id).cloned().unwrap_or_default();
            let start = usize::try_from(after_cursor).unwrap_or(items.len());
            if start >= items.len() {
                return Ok(RoostExportFramesBatch {
                    frames: Vec::new(),
                    next_cursor: items.len() as u64,
                    has_more: false,
                });
            }
            Ok(RoostExportFramesBatch {
                frames: items[start..].to_vec(),
                next_cursor: items.len() as u64,
                has_more: false,
            })
        }

        fn roost_import_remote_frames(
            &self,
            workspace_id: &WorkspaceId,
            session_id: &str,
            frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            if workspace_id.0 != "ws_interop" {
                return Err(PortError::capability_unavailable("encrypted workspace"));
            }
            let mut applied = false;
            let mut unique_map = self.imported_unique.lock();
            let mut order_map = self.imported_order.lock();
            let unique = unique_map.entry(session_id.to_string()).or_default();
            let order = order_map.entry(session_id.to_string()).or_default();
            for f in frames {
                if unique.insert(f.clone()) {
                    applied = true;
                    order.push(f.clone());
                    if f == b"ts-turn-live" {
                        drop(self.live_imported_tx.send(true));
                    }
                    if f == b"ts-turn-reconnect" {
                        drop(self.reconnect_imported_tx.send(true));
                    }
                    if f == b"ts-ondemand-turn" {
                        drop(self.ondemand_imported_tx.send(true));
                    }
                }
            }
            if applied {
                let next = self.imported_tx.borrow().saturating_add(1);
                drop(self.imported_tx.send(next));
            }
            Ok(RoostImportFramesOutcome {
                changed: applied,
                remote_changes_applied: applied,
                has_pending_dependencies: false,
                latest_cursor: order.len() as u64,
            })
        }
    }

    struct RecordingSink;
    impl DataPlanePushSink for RecordingSink {
        fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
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
        if stream_id == "ws_interop:s:sess-roost-pending" {
            if q.live.as_deref() == Some("sse") {
                let next = st.doc_sse_count_tx.borrow().saturating_add(1);
                drop(st.doc_sse_count_tx.send(next));
            }
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":control-doc-ok\n\n".to_vec()));
        }
        if stream_id.starts_with("ws_interop:sh:") {
            if stream_id.contains("sess-roost-idle-") && q.live.as_deref() == Some("sse") {
                st.idle_sh_sse_requests.fetch_add(1, Ordering::SeqCst);
            }
            if q.live.as_deref() == Some("sse") {
                st.sh_sse_streams_seen.lock().insert(stream_id.clone());
            }
        }
        if stream_id == "ws_interop:sh:sess-roost-ondemand" {
            if q.live.as_deref() == Some("sse") {
                let mut h = HeaderMap::new();
                h.insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("text/event-stream"),
                );
                return Ok((h, b":keepalive\n\n".to_vec()));
            }
            let mut h = HeaderMap::new();
            h.insert(
                "stream-next-offset",
                axum::http::HeaderValue::from_static("00000000000000000001"),
            );
            h.insert(
                "stream-up-to-date",
                axum::http::HeaderValue::from_static("true"),
            );
            return Ok((h, encode_items(&[b"ts-ondemand-turn".to_vec()])));
        }
        if stream_id == "ws_interop:sh:sess-roost-pending" {
            let off = q.offset.unwrap_or_else(|| "-1".to_string());
            if q.live.as_deref() == Some("sse") {
                st.sh_pending_sse_offsets.lock().push(off.clone());
                let n = st.sh_pending_sse_tx.borrow().saturating_add(1);
                drop(st.sh_pending_sse_tx.send(n));

                if off == "00000000000000000002" && !st.sh_410_sent.swap(true, Ordering::SeqCst) {
                    return Err(StatusCode::GONE);
                }
                let mut h = HeaderMap::new();
                h.insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("text/event-stream"),
                );
                if off == "00000000000000000003" {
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
        if !body.is_empty() && stream_id.starts_with("ws_interop:sh:") {
            let items = decode_items(&body);
            st.sh_post_payloads.lock().push((stream_id.clone(), items));
            if stream_id.ends_with("sess-roost-pending") {
                let n = st.sh_post_count_tx.borrow().saturating_add(1);
                drop(st.sh_post_count_tx.send(n));
            } else if stream_id.ends_with("sess-roost-write-only") {
                let n = st.sh_write_only_post_tx.borrow().saturating_add(1);
                drop(st.sh_write_only_post_tx.send(n));
            } else if stream_id.ends_with("sess-roost-offline") {
                let n = st.sh_offline_post_tx.borrow().saturating_add(1);
                drop(st.sh_offline_post_tx.send(n));
            }
        }
        StatusCode::OK
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());

    let (sh_pending_sse_tx, mut sh_pending_sse_rx) = watch::channel(0u32);
    let (sh_post_count_tx, mut sh_post_count_rx) = watch::channel(0u32);
    let (sh_write_only_post_tx, mut sh_write_only_post_rx) = watch::channel(0u32);
    let (sh_offline_post_tx, mut sh_offline_post_rx) = watch::channel(0u32);
    let (doc_sse_count_tx, mut doc_sse_count_rx) = watch::channel(0u32);
    let (imported_tx, mut imported_rx) = watch::channel(0u32);
    let (live_imported_tx, mut live_imported_rx) = watch::channel(false);
    let (reconnect_imported_tx, mut reconnect_imported_rx) = watch::channel(false);
    let (ondemand_imported_tx, mut ondemand_imported_rx) = watch::channel(false);

    let state = Arc::new(RoostServerState {
        origin: origin.clone(),
        sh_bootstrap_calls: AtomicU32::new(0),
        sh_410_sent: AtomicBool::new(false),
        sh_sse_streams_seen: Mutex::new(BTreeSet::new()),
        sh_pending_sse_offsets: Mutex::new(Vec::new()),
        sh_pending_sse_tx,
        sh_post_payloads: Mutex::new(Vec::new()),
        sh_post_count_tx,
        sh_write_only_post_tx,
        sh_offline_post_tx,
        doc_sse_count_tx,
        encrypted_sh_requests: AtomicU32::new(0),
        idle_sh_sse_requests: AtomicU32::new(0),
        initial_ts_items: vec![b"ts-turn-0".to_vec(), b"ts-turn-1".to_vec()],
        after_410_ts_items: vec![
            b"ts-turn-0".to_vec(),
            b"ts-turn-1".to_vec(),
            b"ts-turn-2".to_vec(),
        ],
        live_sse_item: b"ts-turn-live".to_vec(),
        reconnect_extra_item: b"ts-turn-reconnect".to_vec(),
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

    let mut local_outbound = BTreeMap::new();
    local_outbound.insert(
        "sess-roost-offline".to_string(),
        vec![b"rust-offline-frame".to_vec()],
    );
    local_outbound.insert(
        "sess-roost-write-only".to_string(),
        vec![b"rust-http-push-no-sse".to_vec()],
    );

    let sync_port = Arc::new(RoostStubSyncPort {
        indexes: Mutex::new(BTreeMap::new()),
        local_outbound: Mutex::new(local_outbound),
        imported_unique: Mutex::new(BTreeMap::new()),
        imported_order: Mutex::new(BTreeMap::new()),
        imported_tx,
        live_imported_tx,
        reconnect_imported_tx,
        ondemand_imported_tx,
        pending_needs_dispatch: AtomicBool::new(true),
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
            local_push_sink: Arc::new(RecordingSink),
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

    // Queue offline plaintext push + attempted encrypted push before bootstrap finishes.
    handle.notify_room_updated(
        "ws_interop",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-offline".to_string(),
        },
    );
    handle.notify_room_updated(
        "ws_encrypted",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-pending".to_string(),
        },
    );

    wait_watch_at_least(&mut doc_sse_count_rx, 1, 30).await;
    wait_watch_at_least(&mut imported_rx, 3, 30).await;
    wait_watch_at_least(&mut sh_offline_post_rx, 1, 30).await;
    live_imported_rx.wait_for(|v| *v).await.unwrap();

    assert_eq!(state.sh_bootstrap_calls.load(Ordering::SeqCst), 0);
    assert_eq!(state.encrypted_sh_requests.load(Ordering::SeqCst), 0);
    assert_eq!(
        state.idle_sh_sse_requests.load(Ordering::SeqCst),
        0,
        "100 idle non-pending roost sessions must NOT open SSE on startup"
    );
    assert_eq!(
        sync_port
            .imported_order
            .lock()
            .get("sess-roost-pending")
            .cloned(),
        Some(vec![
            b"ts-turn-0".to_vec(),
            b"ts-turn-1".to_vec(),
            b"ts-turn-2".to_vec(),
            b"ts-turn-live".to_vec(),
        ])
    );

    // Local write pushes over HTTP POST without opening an idle SSE connection.
    handle.notify_room_updated(
        "ws_interop",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-write-only".to_string(),
        },
    );
    wait_watch_at_least(&mut sh_write_only_post_rx, 1, 30).await;
    assert!(
        !state
            .sh_sse_streams_seen
            .lock()
            .contains("ws_interop:sh:sess-roost-write-only"),
        "local write must push over HTTP without spawning SSE"
    );

    // On-demand read pulls remote history synchronously on DataPlaneRoom::RoostStream.
    let h_ondemand = Arc::clone(&handle);
    tokio::task::spawn_blocking(move || {
        h_ondemand
            .sync_room_for_read_blocking(
                "ws_interop",
                DataPlaneRoom::RoostStream {
                    session_id: "sess-roost-ondemand".to_string(),
                },
                5_000,
                30_000,
            )
            .unwrap();
    })
    .await
    .unwrap();
    ondemand_imported_rx.wait_for(|v| *v).await.unwrap();

    // Push outbound turn on pending session -> durable outbound cursor advances to 1.
    sync_port
        .local_outbound
        .lock()
        .entry("sess-roost-pending".to_string())
        .or_default()
        .push(b"rust-turn-1".to_vec());
    handle.notify_room_updated(
        "ws_interop",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-pending".to_string(),
        },
    );
    wait_watch_at_least(&mut sh_post_count_rx, 1, 30).await;
    let outbound_key = roost_outbound_cursor_key("ws_interop:sh:sess-roost-pending");
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                &WorkspaceId("ws_interop".to_string()),
                "sess-roost-pending",
                ROOST_OUTBOUND_CURSOR_INDEX_TABLE,
                &outbound_key,
            )
            .unwrap(),
        Some(b"1".to_vec())
    );

    // Reconnect with persisted cursors resumes at 00000000000000000004 without duplicate push.
    handle.shutdown();
    state.sh_pending_sse_offsets.lock().clear();
    let sse_before = *sh_pending_sse_rx.borrow();
    let post_before = *sh_post_count_rx.borrow();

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
            local_push_sink: Arc::new(RecordingSink),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock,
            ids: Arc::new(SequentialIdGenerator::new(10)),
        })
        .unwrap();

    wait_watch_at_least(&mut sh_pending_sse_rx, sse_before + 1, 30).await;
    reconnect_imported_rx.wait_for(|v| *v).await.unwrap();
    assert_eq!(
        state.sh_pending_sse_offsets.lock().first().cloned(),
        Some("00000000000000000004".to_string())
    );
    assert_eq!(*sh_post_count_rx.borrow(), post_before);

    handle2.shutdown();
    server.abort();
}

#[tokio::test(flavor = "current_thread", start_paused = true)]
async fn roost_transport_coordinator_bounds_resident_sse_idle_expiry_concurrency_and_hole_repair() {
    struct CoordinatorServerState {
        origin: String,
        in_flight_catchups: AtomicU32,
        peak_concurrent_catchups: AtomicU32,
        hold_catchups: AtomicBool,
        release_catchups: Notify,
        catchups_arrived_tx: watch::Sender<u32>,
        catchup_offsets: Mutex<BTreeMap<String, Vec<String>>>,
        imports_seen_per_stream: Mutex<BTreeMap<String, u32>>,
        hole_repaired: AtomicBool,
        always_pending_hole: Mutex<BTreeSet<String>>,
    }

    struct BoundedStubSyncPort {
        indexes: Mutex<BTreeMap<(String, String, String, Vec<u8>), Vec<u8>>>,
        imported_counts: Mutex<BTreeMap<String, u32>>,
        hole_streams: Mutex<BTreeSet<String>>,
    }

    impl DataPlaneSyncPort for BoundedStubSyncPort {
        fn import_room_delta(
            &self,
            _ws: &WorkspaceId,
            _room: &DataPlaneRoom,
            _payload: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn merge_imported_delta_versions(
            &self,
            _room: &DataPlaneRoom,
            _have_version: Option<&str>,
            _payloads: &[DataPlaneDelta],
        ) -> PortResult<Option<String>> {
            Ok(None)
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
        fn roost_is_plaintext_sync_allowed(&self, workspace_id: &WorkspaceId) -> PortResult<bool> {
            Ok(workspace_id.0 == "ws_bound")
        }
        fn roost_read_sync_index(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            table: &str,
            key: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            Ok(self
                .indexes
                .lock()
                .get(&(
                    ws.0.clone(),
                    sid.to_string(),
                    table.to_string(),
                    key.to_vec(),
                ))
                .cloned())
        }
        fn roost_cas_sync_index(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            table: &str,
            key: &[u8],
            expected: Option<&[u8]>,
            new_value: &[u8],
        ) -> PortResult<bool> {
            let mut g = self.indexes.lock();
            let k = (
                ws.0.clone(),
                sid.to_string(),
                table.to_string(),
                key.to_vec(),
            );
            if g.get(&k).map(Vec::as_slice) != expected {
                return Ok(false);
            }
            g.insert(k, new_value.to_vec());
            Ok(true)
        }
        fn roost_export_local_frames(
            &self,
            _ws: &WorkspaceId,
            _sid: &str,
            after: u64,
            _max_bytes: usize,
        ) -> PortResult<RoostExportFramesBatch> {
            Ok(RoostExportFramesBatch {
                frames: Vec::new(),
                next_cursor: after,
                has_more: false,
            })
        }
        fn roost_import_remote_frames(
            &self,
            _ws: &WorkspaceId,
            sid: &str,
            frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            let cnt = {
                let mut g = self.imported_counts.lock();
                let c = g.entry(sid.to_string()).or_insert(0);
                *c += frames.len() as u32;
                *c
            };
            let has_parent = frames.iter().any(|f| f == b"hole-parent");
            let has_pending_dependencies = if self.hole_streams.lock().contains(sid) {
                !has_parent
            } else {
                false
            };
            Ok(RoostImportFramesOutcome {
                changed: !frames.is_empty(),
                remote_changes_applied: !frames.is_empty(),
                has_pending_dependencies,
                latest_cursor: u64::from(cnt),
            })
        }
    }

    struct DummySink;
    impl DataPlanePushSink for DummySink {
        fn notify_room_updated(&self, _ws: &str, _room: DataPlaneRoom) {}
        fn push_session_presence(&self, _ws: &str, _sid: &str, _status: Option<Value>) {}
    }

    async fn b_mint(State(st): State<Arc<CoordinatorServerState>>) -> Response {
        Json(json!({
            "token": "tok_bound",
            "gatewayBaseUrl": format!("{}/gw", st.origin),
            "expiresIn": 3600
        }))
        .into_response()
    }

    async fn b_stream_get(
        State(st): State<Arc<CoordinatorServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<RoostTestStreamQuery>,
    ) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        if q.live.as_deref() == Some("sse") {
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":sse-open\n\n".to_vec()));
        }

        let off = q.offset.unwrap_or_else(|| "-1".to_string());
        st.catchup_offsets
            .lock()
            .entry(stream_id.clone())
            .or_default()
            .push(off.clone());

        let cur_in_flight = st.in_flight_catchups.fetch_add(1, Ordering::SeqCst) + 1;
        let _ = st
            .peak_concurrent_catchups
            .fetch_max(cur_in_flight, Ordering::SeqCst);
        let arrived = st.catchups_arrived_tx.borrow().saturating_add(1);
        drop(st.catchups_arrived_tx.send(arrived));

        while st.hold_catchups.load(Ordering::SeqCst) {
            st.release_catchups.notified().await;
        }
        st.in_flight_catchups.fetch_sub(1, Ordering::SeqCst);

        let mut h = HeaderMap::new();
        h.insert(
            "stream-up-to-date",
            axum::http::HeaderValue::from_static("true"),
        );

        let sid = stream_id.rsplit(':').next().unwrap_or("");
        if sid == "sess-hole-fix" {
            let seen = {
                let mut g = st.imports_seen_per_stream.lock();
                let c = g.entry(sid.to_string()).or_insert(0);
                *c += 1;
                *c
            };
            h.insert(
                "stream-next-offset",
                axum::http::HeaderValue::from_static("00000000000000000002"),
            );
            if seen == 1 {
                return Ok((h, encode_items(&[b"hole-child".to_vec()])));
            }
            st.hole_repaired.store(true, Ordering::SeqCst);
            return Ok((
                h,
                encode_items(&[b"hole-parent".to_vec(), b"hole-child".to_vec()]),
            ));
        }

        if st.always_pending_hole.lock().contains(sid) {
            h.insert(
                "stream-next-offset",
                axum::http::HeaderValue::from_static("00000000000000000001"),
            );
            return Ok((h, encode_items(&[b"hole-stuck-child".to_vec()])));
        }

        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        Ok((h, encode_items(&[format!("frame-{sid}").into_bytes()])))
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (catchups_arrived_tx, mut catchups_arrived_rx) = watch::channel(0u32);
    let state = Arc::new(CoordinatorServerState {
        origin: origin.clone(),
        in_flight_catchups: AtomicU32::new(0),
        peak_concurrent_catchups: AtomicU32::new(0),
        hold_catchups: AtomicBool::new(true),
        release_catchups: Notify::new(),
        catchups_arrived_tx,
        catchup_offsets: Mutex::new(BTreeMap::new()),
        imports_seen_per_stream: Mutex::new(BTreeMap::new()),
        hole_repaired: AtomicBool::new(false),
        always_pending_hole: Mutex::new(BTreeSet::from(["sess-hole-stuck".to_string()])),
    });

    let app = Router::new()
        .route("/api/loro-streams/token", post(b_mint))
        .route("/gw/ds/lody/{stream_id}", get(b_stream_get))
        .with_state(Arc::clone(&state));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok_bound", "user": { "id": "user_bound" } }).to_string(),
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
    let cfg = CloudSessionConfig::resolve(&env, temp.path()).expect("cloud config");
    let convex = Arc::new(ConvexAsyncClient::new(cfg.clone()).unwrap());
    let streams = StreamsHttpClient::new(&cfg.network).unwrap();
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let clock_port: Arc<dyn ClockPort> = clock.clone();

    let sync_port = Arc::new(BoundedStubSyncPort {
        indexes: Mutex::new(BTreeMap::new()),
        imported_counts: Mutex::new(BTreeMap::new()),
        hole_streams: Mutex::new(BTreeSet::from([
            "sess-hole-fix".to_string(),
            "sess-hole-stuck".to_string(),
        ])),
    });
    let coordinator = Arc::new(
        RoostTransportCoordinator::new_with_policy(
            sync_port.clone(),
            Arc::clone(&clock_port),
            Arc::new(|_, _| {}),
            Arc::new(DummySink),
            streams,
            &cfg.network,
            convex,
            "m_bound_1".to_string(),
            RoostSubscriptionPolicy {
                idle_unsubscribe_ms: 5_000,
                max_resident_rooms: 3,
                max_concurrent_joins: 2,
                max_hole_repairs: 2,
            },
        )
        .unwrap(),
    );

    let cancel = tokio_util::sync::CancellationToken::new();
    let gw = format!("{origin}/gw");
    let link = WorkspaceCloudLink::new(
        "ws_bound",
        TokenSnapshot {
            token: SecretString::new("tok_bound".to_string()),
            gateway_base_url: gw.clone(),
            generation: 1,
            exp_ms: u64::MAX,
        },
        clock_port,
        &cancel,
    );

    // 1. Concurrent join bound (<= 2) + resident cap & LRU eviction (<= 3, pinned observer preserved):
    assert!(
        coordinator
            .request_session_watcher(
                Arc::clone(&link),
                &gw,
                "sess-pinned".to_string(),
                RoostWatcherDemand::RetainObserver,
            )
            .is_some()
    );
    for (idx, sid) in ["sess-a", "sess-b", "sess-c", "sess-d"]
        .into_iter()
        .enumerate()
    {
        clock.advance_ms(10 * (idx as u64 + 1));
        drop(coordinator.request_session_watcher(
            Arc::clone(&link),
            &gw,
            sid.to_string(),
            RoostWatcherDemand::TransientRead { retain_ms: 5_000 },
        ));
    }
    wait_watch_at_least(&mut catchups_arrived_rx, 2, 10).await;
    tokio::task::yield_now().await;
    assert!(
        state.peak_concurrent_catchups.load(Ordering::SeqCst) <= 2,
        "concurrent catch-up joins exceeded max_concurrent_joins=2"
    );
    assert!(
        coordinator.stats().resident_watchers <= 3,
        "resident watchers exceeded max_resident_rooms=3: {:?}",
        coordinator.stats()
    );

    state.hold_catchups.store(false, Ordering::SeqCst);
    state.release_catchups.notify_waiters();
    tokio::task::yield_now().await;

    // 2. Idle expiry: advance VirtualClock + Tokio time past 5_000ms -> unpinned transient rooms exit,
    //    while pinned observer stays resident.
    clock.advance_ms(6_000);
    tokio::time::advance(Duration::from_millis(6_000)).await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        coordinator.stats().resident_watchers,
        1,
        "unpinned idle watchers must unsubscribe on expiry while pinned observer remains"
    );

    // Re-access evicted session -> triggers fresh catch-up cleanly.
    let coord_re = Arc::clone(&coordinator);
    let link_re = Arc::clone(&link);
    let gw_re = gw.clone();
    tokio::task::spawn_blocking(move || {
        coord_re
            .sync_session_for_read_blocking(link_re, &gw_re, "sess-a", 5_000, 5_000)
            .unwrap();
    })
    .await
    .unwrap();
    assert!(
        state
            .catchup_offsets
            .lock()
            .get("ws_bound:sh:sess-a")
            .is_some_and(|v| !v.is_empty()),
        "re-touching evicted room must trigger fresh catch-up"
    );

    // 3. Hole repair resolves missing parent via cursor reset to -1, and bounds stuck holes at max 2.
    let coord_h1 = Arc::clone(&coordinator);
    let link_h1 = Arc::clone(&link);
    let gw_h1 = gw.clone();
    tokio::task::spawn_blocking(move || {
        coord_h1
            .sync_session_for_read_blocking(link_h1, &gw_h1, "sess-hole-fix", 5_000, 5_000)
            .unwrap();
    })
    .await
    .unwrap();
    assert!(state.hole_repaired.load(Ordering::SeqCst));
    assert!(
        coordinator.stats().hole_repairs_triggered >= 1,
        "hole repair must increment counter and reset cursor"
    );

    let repairs_before_stuck = coordinator.stats().hole_repairs_triggered;
    let coord_h2 = Arc::clone(&coordinator);
    let link_h2 = Arc::clone(&link);
    let gw_h2 = gw.clone();
    tokio::task::spawn_blocking(move || {
        coord_h2
            .sync_session_for_read_blocking(link_h2, &gw_h2, "sess-hole-stuck", 5_000, 5_000)
            .unwrap();
    })
    .await
    .unwrap();
    assert_eq!(
        coordinator.stats().hole_repairs_triggered - repairs_before_stuck,
        2,
        "hole repair attempts must be capped at max_hole_repairs=2"
    );

    link.shutdown();
    server.abort();
}
