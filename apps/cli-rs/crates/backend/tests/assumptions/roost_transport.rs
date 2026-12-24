use super::{advance_virtual, wait_watch_at_least};
use crate::NoopPushSink;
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

type TestIndexMap = Mutex<BTreeMap<(String, String, Vec<u8>), Vec<u8>>>;
type WorkspaceTestIndexMap = Mutex<BTreeMap<(String, String, String, Vec<u8>), Vec<u8>>>;

fn test_read_sync_index(
    map: &TestIndexMap,
    sid: &str,
    table: &str,
    key: &[u8],
) -> PortResult<Option<Vec<u8>>> {
    Ok(map
        .lock()
        .get(&(sid.to_string(), table.to_string(), key.to_vec()))
        .cloned())
}

fn test_cas_sync_index(
    map: &TestIndexMap,
    sid: &str,
    table: &str,
    key: &[u8],
    expected: Option<&[u8]>,
    new_value: &[u8],
) -> PortResult<bool> {
    let mut g = map.lock();
    let k = (sid.to_string(), table.to_string(), key.to_vec());
    if g.get(&k).map(Vec::as_slice) != expected {
        return Ok(false);
    }
    g.insert(k, new_value.to_vec());
    Ok(true)
}

macro_rules! test_roost_port_base {
    ($ws:literal) => {
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn merge_imported_delta_versions(
            &self,
            _: &DataPlaneRoom,
            _: Option<&str>,
            _: &[DataPlaneDelta],
        ) -> PortResult<Option<String>> {
            Ok(None)
        }
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }
        fn roost_is_plaintext_sync_allowed(&self, ws: &WorkspaceId) -> PortResult<bool> {
            Ok(ws.0 == $ws)
        }
        fn roost_read_sync_index(
            &self,
            _: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            table: &str,
            key: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            test_read_sync_index(&self.indexes, sid, table, key)
        }
        fn roost_cas_sync_index(
            &self,
            _: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            table: &str,
            key: &[u8],
            expected: Option<&[u8]>,
            new_value: &[u8],
        ) -> PortResult<bool> {
            test_cas_sync_index(&self.indexes, sid, table, key, expected, new_value)
        }
    };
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

#[tokio::test(flavor = "current_thread")]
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
        meta_sse_count_tx: watch::Sender<u32>,
        encrypted_sh_requests: AtomicU32,
        initial_ts_items: Vec<Vec<u8>>,
        after_410_ts_items: Vec<Vec<u8>>,
        live_sse_item: Vec<u8>,
        reconnect_extra_item: Vec<u8>,
        send_live_sse_item: AtomicBool,
        phase2_started: AtomicBool,
        allow_reconnect_sse_tx: watch::Sender<bool>,
    }

    struct RoostStubSyncPort {
        indexes: WorkspaceTestIndexMap,
        local_outbound_frames: Mutex<Vec<Vec<u8>>>,
        imported_unique_frames: Mutex<BTreeSet<Vec<u8>>>,
        imported_frame_order: Mutex<Vec<Vec<u8>>>,
        imported_tx: watch::Sender<u32>,
        live_imported_tx: watch::Sender<bool>,
        reconnect_imported_tx: watch::Sender<bool>,
        inbound_offset_tx: watch::Sender<Option<Vec<u8>>>,
        outbound_cursor_tx: watch::Sender<Option<Vec<u8>>>,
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
            workspace_id: lody_ports::RoostSyncScope<'_>,
            session_id: &str,
            index_name: &str,
            key: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            let lody_ports::RoostSyncScope::Plaintext(workspace_id) = workspace_id else {
                return Err(PortError::capability_unavailable("plaintext fixture"));
            };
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
            workspace_id: lody_ports::RoostSyncScope<'_>,
            session_id: &str,
            index_name: &str,
            key: &[u8],
            expected: Option<&[u8]>,
            new_value: &[u8],
        ) -> PortResult<bool> {
            let lody_ports::RoostSyncScope::Plaintext(workspace_id) = workspace_id else {
                return Err(PortError::capability_unavailable("plaintext fixture"));
            };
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
            if workspace_id.0 == "ws_interop" && session_id == "sess-roost-1" {
                if index_name == ROOST_INBOUND_OFFSET_INDEX_TABLE {
                    let _ok = self
                        .inbound_offset_tx
                        .send(Some(new_value.to_vec()))
                        .is_ok();
                } else if index_name == ROOST_OUTBOUND_CURSOR_INDEX_TABLE
                    && key == roost_outbound_cursor_key("ws_interop:sh:sess-roost-1")
                {
                    let _ok = self
                        .outbound_cursor_tx
                        .send(Some(new_value.to_vec()))
                        .is_ok();
                }
            }
            Ok(true)
        }

        fn roost_export_local_frames(
            &self,
            workspace_id: lody_ports::RoostSyncScope<'_>,
            session_id: &str,
            after_cursor: u64,
            _max_bytes: usize,
        ) -> PortResult<RoostExportFramesBatch> {
            let lody_ports::RoostSyncScope::Plaintext(workspace_id) = workspace_id else {
                return Err(PortError::capability_unavailable("plaintext fixture"));
            };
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
            workspace_id: lody_ports::RoostSyncScope<'_>,
            _session_id: &str,
            frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            let lody_ports::RoostSyncScope::Plaintext(workspace_id) = workspace_id else {
                return Err(PortError::capability_unavailable("plaintext fixture"));
            };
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
                has_pending_dependencies: false,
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
        Json(json!({
            "status": "success",
            "value": { "success": true, "existing": true, "sharedWithTeam": false }
        }))
    }

    async fn h_time() -> Json<Value> {
        Json(json!({ "serverTimeMs": 1_760_000_000_000u64 }))
    }

    async fn h_mint(State(st): State<Arc<RoostServerState>>) -> Response {
        let token = if st.phase2_started.load(Ordering::SeqCst) {
            "tok_roost_2"
        } else {
            "tok_roost_1"
        };
        Json(json!({
            "token": token,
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
        headers: HeaderMap,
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
        if stream_id == "ws_interop:meta" {
            if q.live.as_deref() == Some("sse") {
                let next = st.meta_sse_count_tx.borrow().saturating_add(1);
                let _ok = st.meta_sse_count_tx.send(next).is_ok();
            }
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":meta-ok\n\n".to_vec()));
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
                let is_handle1_req = headers
                    .get(axum::http::header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    == Some("Bearer tok_roost_1");
                let mut allow_reconnect_rx = st.allow_reconnect_sse_tx.subscribe();
                if is_handle1_req && off == "00000000000000000004" {
                    let _ok = allow_reconnect_rx
                        .wait_for(|allowed| *allowed)
                        .await
                        .is_ok();
                    let mut h = HeaderMap::new();
                    h.insert(
                        axum::http::header::CONTENT_TYPE,
                        axum::http::HeaderValue::from_static("text/event-stream"),
                    );
                    return Ok((h, b":keepalive\n\n".to_vec()));
                }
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
                    let b64 =
                        STANDARD.encode(encode_items(std::slice::from_ref(&st.live_sse_item)));
                    return Ok((
                        h,
                        format!(
                            "event: data\ndata: {b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000004\"}}\n\n"
                        )
                        .into_bytes(),
                    ));
                }
                if off == "00000000000000000004" {
                    let _ok = allow_reconnect_rx
                        .wait_for(|allowed| *allowed)
                        .await
                        .is_ok();
                    let b64 = STANDARD
                        .encode(encode_items(std::slice::from_ref(&st.reconnect_extra_item)));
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
    let (meta_sse_count_tx, mut meta_sse_count_rx) = watch::channel(0u32);
    let (imported_tx, mut imported_rx) = watch::channel(0u32);
    let (live_imported_tx, mut live_imported_rx) = watch::channel(false);
    let (reconnect_imported_tx, mut reconnect_imported_rx) = watch::channel(false);
    let (inbound_offset_tx, mut inbound_offset_rx) = watch::channel(None::<Vec<u8>>);
    let (outbound_cursor_tx, mut outbound_cursor_rx) = watch::channel(None::<Vec<u8>>);
    let (allow_reconnect_sse_tx, _) = watch::channel(false);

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
        meta_sse_count_tx,
        encrypted_sh_requests: AtomicU32::new(0),
        initial_ts_items,
        after_410_ts_items,
        live_sse_item: b"ts-turn-live".to_vec(),
        reconnect_extra_item: b"ts-turn-reconnect".to_vec(),
        send_live_sse_item: AtomicBool::new(true),
        phase2_started: AtomicBool::new(false),
        allow_reconnect_sse_tx,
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
        inbound_offset_tx,
        outbound_cursor_tx,
    });
    let room_notifications = Arc::new(Mutex::new(Vec::<(String, DataPlaneRoom)>::new()));
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));

    let handle = bridge
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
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

    // Wait for workspace connection (:meta SSE + offline HTTP push) WITHOUT triggering idle session SSE.
    wait_watch_at_least(&mut meta_sse_count_rx, 1, 30).await;
    wait_watch_at_least(&mut sh_offline_post_rx, 1, 30).await;
    assert_eq!(
        *doc_sse_count_rx.borrow(),
        0,
        "idle historical session must not auto-subscribe :s: SSE on startup"
    );
    assert!(
        state.sh_sse_offsets.lock().is_empty(),
        "idle historical session and HTTP offline flush must not open :sh: SSE on startup"
    );

    // Demand observation on sess-roost-1 -> catches up + 410 reset + live SSE; encrypted ws remains blocked.
    handle.retain_room_observer(
        "ws_interop",
        DataPlaneRoom::Doc {
            doc_id: "session-sess-roost-1".to_string(),
        },
    );
    handle.retain_room_observer(
        "ws_interop",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-1".to_string(),
        },
    );
    handle.retain_room_observer(
        "ws_encrypted",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-1".to_string(),
        },
    );

    wait_watch_at_least(&mut doc_sse_count_rx, 1, 30).await;
    let inbound_key = roost_inbound_offset_key("ws_interop:sh:sess-roost-1");
    let phase1_diag = |stage: &str, imported_count: u32, live_imported: bool| {
        let sse_offsets = state.sh_sse_offsets.lock().clone();
        let frames: Vec<String> = sync_port
            .imported_frame_order
            .lock()
            .iter()
            .map(|f| String::from_utf8_lossy(f).into_owned())
            .collect();
        let inbound_off = sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_interop".to_string())),
                "sess-roost-1",
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &inbound_key,
            )
            .ok()
            .flatten()
            .map(|b| String::from_utf8_lossy(&b).into_owned());
        let sh_sse_count = *sh_sse_count_rx.borrow();
        let doc_sse_count = *doc_sse_count_rx.borrow();
        let meta_sse_count = *meta_sse_count_rx.borrow();
        format!(
            "{stage}: sh_sse_offsets={sse_offsets:?} sh_410_sent={} imported_frame_order={frames:?} inbound_offset={inbound_off:?} imported_count={imported_count} live_imported={live_imported} sh_sse_count={sh_sse_count} doc_sse_count={doc_sse_count} meta_sse_count={meta_sse_count}",
            state.sh_410_sent.load(Ordering::SeqCst),
        )
    };
    let imported_ready = matches!(
        tokio::time::timeout(
            Duration::from_secs(30),
            imported_rx.wait_for(|count| *count >= 3),
        )
        .await,
        Ok(Ok(_))
    );
    if !imported_ready {
        let imported_count = *imported_rx.borrow();
        let live_imported = *live_imported_rx.borrow();
        panic!(
            "{}",
            phase1_diag(
                "phase1 timed out waiting for imported_rx >= 3",
                imported_count,
                live_imported,
            )
        );
    }
    let live_ready = matches!(
        tokio::time::timeout(Duration::from_secs(30), live_imported_rx.wait_for(|v| *v)).await,
        Ok(Ok(_))
    );
    if !live_ready {
        let imported_count = *imported_rx.borrow();
        let live_imported = *live_imported_rx.borrow();
        panic!(
            "{}",
            phase1_diag(
                "phase1 timed out waiting for live_imported_rx",
                imported_count,
                live_imported,
            )
        );
    }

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

    // Wait explicitly for durable inbound offset `...004` persisted by the `event: control`
    // handler following `ts-turn-live` (`event: data` signals `live_imported_rx` earlier).
    tokio::time::timeout(
        Duration::from_secs(30),
        inbound_offset_rx.wait_for(|v| v.as_deref() == Some(b"00000000000000000004".as_slice())),
    )
    .await
    .expect("timeout waiting for durable inbound offset 00000000000000000004")
    .unwrap();

    // Durable offset persisted to 00000000000000000004 after live SSE control frame.
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_interop".to_string())),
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
    tokio::time::timeout(
        Duration::from_secs(30),
        outbound_cursor_rx.wait_for(|v| v.as_deref() == Some(b"1".as_slice())),
    )
    .await
    .expect("timeout waiting for durable outbound cursor 1")
    .unwrap();
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_interop".to_string())),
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
    let post_count_before_reconnect = *sh_post_count_rx.borrow();
    state.phase2_started.store(true, Ordering::SeqCst);

    let meta_before_reconnect = *meta_sse_count_rx.borrow();
    let handle2 = bridge
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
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

    wait_watch_at_least(&mut meta_sse_count_rx, meta_before_reconnect + 1, 30).await;
    assert!(
        state.sh_sse_offsets.lock().is_empty(),
        "reconnect must not bulk-subscribe idle :sh: streams before demand"
    );
    assert!(
        !*reconnect_imported_rx.borrow(),
        "reconnect frame must not be imported before handle2 subscribes"
    );
    let sse_before_reconnect = *sh_sse_count_rx.borrow();
    state.allow_reconnect_sse_tx.send_replace(true);
    handle2.retain_room_observer(
        "ws_interop",
        DataPlaneRoom::RoostStream {
            session_id: "sess-roost-1".to_string(),
        },
    );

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

#[tokio::test(flavor = "current_thread")]
async fn roost_transport_bounds_resident_sse_concurrent_joins_expires_idle_and_recatches_up() {
    use lody_backend::cloud_config::CloudSessionConfig;
    use lody_backend::cloud_link::{SecretString, TokenSnapshot, WorkspaceCloudLink};
    use lody_backend::convex_client::ConvexAsyncClient;
    use lody_backend::loro_streams::StreamsHttpClient;
    use lody_backend::roost_transport::{
        RoostReadSyncTarget, RoostSessionDemand, RoostTransportCoordinator,
    };
    use lody_ports::BackendNetworkPolicy;
    use std::sync::atomic::AtomicUsize;
    use tokio_util::sync::CancellationToken;

    struct BoundedServerState {
        streams: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
        posted: Mutex<Vec<(String, Vec<Vec<u8>>)>>,
        post_tx: watch::Sender<u32>,
        in_flight_joins: AtomicUsize,
        peak_in_flight_joins: AtomicUsize,
        joins_entered_tx: watch::Sender<u32>,
        hold_joins_tx: watch::Sender<bool>,
    }

    struct BoundedSyncPort {
        indexes: TestIndexMap,
        outbound: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
        imported: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
    }

    impl DataPlaneSyncPort for BoundedSyncPort {
        test_roost_port_base!("ws_bound");
        fn roost_export_local_frames(
            &self,
            _ws: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            after_cursor: u64,
            _max_bytes: usize,
        ) -> PortResult<RoostExportFramesBatch> {
            let g = self.outbound.lock();
            let items = g.get(sid).cloned().unwrap_or_default();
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
            _ws: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            let mut g = self.imported.lock();
            let entry = g.entry(sid.to_string()).or_default();
            let mut changed = false;
            for f in frames {
                if !entry.contains(f) {
                    entry.push(f.clone());
                    changed = true;
                }
            }
            Ok(RoostImportFramesOutcome {
                changed,
                remote_changes_applied: changed,
                has_pending_dependencies: false,
                latest_cursor: entry.len() as u64,
            })
        }
    }

    struct InFlightJoinGuard(Arc<BoundedServerState>);
    impl Drop for InFlightJoinGuard {
        fn drop(&mut self) {
            self.0.in_flight_joins.fetch_sub(1, Ordering::SeqCst);
        }
    }

    async fn h_get(
        State(st): State<Arc<BoundedServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<RoostTestStreamQuery>,
    ) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        if q.live.as_deref() == Some("sse") {
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":keepalive\n\n".to_vec()));
        }
        let cur = st.in_flight_joins.fetch_add(1, Ordering::SeqCst) + 1;
        let _guard = InFlightJoinGuard(Arc::clone(&st));
        st.peak_in_flight_joins.fetch_max(cur, Ordering::SeqCst);
        let next_n = st.joins_entered_tx.borrow().saturating_add(1);
        let _ok = st.joins_entered_tx.send(next_n).is_ok();
        let mut hold_rx = st.hold_joins_tx.subscribe();
        let _ok = hold_rx.wait_for(|holding| !*holding).await.is_ok();
        let items = st
            .streams
            .lock()
            .get(&stream_id)
            .cloned()
            .unwrap_or_default();
        let off = q
            .offset
            .as_deref()
            .and_then(|s| s.parse::<isize>().ok())
            .unwrap_or(-1);
        let start = if off < 0 { 0 } else { off as usize };
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_str(&items.len().to_string()).unwrap(),
        );
        h.insert(
            "stream-up-to-date",
            axum::http::HeaderValue::from_static("true"),
        );
        if start >= items.len() {
            return Ok((h, Vec::new()));
        }
        Ok((h, encode_items(&items[start..])))
    }

    async fn h_post(
        State(st): State<Arc<BoundedServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        body: Bytes,
    ) -> StatusCode {
        if !body.is_empty() {
            let items = decode_items(&body);
            st.posted.lock().push((stream_id, items));
            let next_n = st.post_tx.borrow().saturating_add(1);
            let _ok = st.post_tx.send(next_n).is_ok();
        }
        StatusCode::OK
    }

    let (post_tx, mut post_rx) = watch::channel(0u32);
    let (joins_entered_tx, mut joins_entered_rx) = watch::channel(0u32);
    let (hold_joins_tx, _) = watch::channel(true);
    let mut initial_streams = BTreeMap::new();
    for idx in 0..6 {
        initial_streams.insert(
            format!("ws_bound:sh:s-{idx}"),
            vec![format!("init-{idx}").into_bytes()],
        );
    }
    let st = Arc::new(BoundedServerState {
        streams: Mutex::new(initial_streams),
        posted: Mutex::new(Vec::new()),
        post_tx,
        in_flight_joins: AtomicUsize::new(0),
        peak_in_flight_joins: AtomicUsize::new(0),
        joins_entered_tx,
        hold_joins_tx,
    });
    let app = Router::new()
        .route(
            "/gw/ds/lody/{stream_id}",
            get(h_get).post(h_post).put(h_post),
        )
        .with_state(Arc::clone(&st));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok", "user": { "id": "u_1" } }).to_string(),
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
    let sync_port = Arc::new(BoundedSyncPort {
        indexes: Mutex::new(BTreeMap::new()),
        outbound: Mutex::new(BTreeMap::from([(
            "s-write-only".to_string(),
            vec![b"local-post-no-sse".to_vec()],
        )])),
        imported: Mutex::new(BTreeMap::new()),
    });
    let virtual_clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let clock: Arc<dyn ClockPort> = Arc::clone(&virtual_clock) as Arc<dyn ClockPort>;
    let coord = Arc::new(
        RoostTransportCoordinator::with_limits(
            Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
            clock,
            Arc::new(|_, _| {}),
            Arc::new(NoopPushSink),
            streams_http,
            &network,
            convex,
            "m_bound".to_string(),
            5_000,
            3,
            2,
        )
        .unwrap(),
    );
    let root_cancel = CancellationToken::new();
    let link = WorkspaceCloudLink::new(
        "ws_bound",
        TokenSnapshot {
            token: SecretString::new("tok_roost"),
            gateway_base_url: format!("{origin}/gw"),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
        Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );

    // 1. Outbound HTTP write works independently without spawning any resident SSE watcher.
    coord.notify_session_dirty("ws_bound", "s-write-only", Some(Arc::clone(&link)));
    wait_watch_at_least(&mut post_rx, 1, 30).await;
    assert_eq!(coord.active_sse_count(), 0);
    assert_eq!(
        st.posted.lock().as_slice(),
        &[(
            "ws_bound:sh:s-write-only".to_string(),
            vec![b"local-post-no-sse".to_vec()]
        )]
    );

    st.hold_joins_tx.send_replace(false);
    let rt = tokio::runtime::Handle::current();

    // 2. LRU resident SSE cap = 3 across N = 6 sessions.
    for idx in 0..6 {
        virtual_clock.advance_ms(10);
        let coord_c = Arc::clone(&coord);
        let rt_c = rt.clone();
        let link_c = Arc::clone(&link);
        let gw_c = format!("{origin}/gw");
        tokio::task::spawn_blocking(move || {
            let sid_c = format!("s-{idx}");
            coord_c.sync_session_for_read_blocking(
                &rt_c,
                RoostReadSyncTarget {
                    workspace_id: "ws_bound",
                    session_id: &sid_c,
                    link: link_c,
                    gateway_base_url: &gw_c,
                },
                5_000,
                5_000,
            )
        })
        .await
        .unwrap()
        .unwrap();
        assert!(
            coord.active_sse_count() <= 3,
            "resident SSE count exceeded cap=3 after session s-{idx}: {}",
            coord.active_sse_count()
        );
    }
    assert_eq!(coord.active_sse_count(), 3);

    // 3. Advancing past idle_unsubscribe_ms (5_000ms) reaps all unpinned idle watchers.
    virtual_clock.advance_ms(5_050);
    advance_virtual(Duration::from_millis(5_050)).await;
    for _ in 0..32 {
        if coord.active_sse_count() == 0 {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(
        coord.active_sse_count(),
        0,
        "all idle SSE rooms must unsubscribe after idle timeout"
    );

    // 4. Re-accessing an evicted/unsubscribed session (`s-0`) catches up new remote updates.
    st.streams
        .lock()
        .get_mut("ws_bound:sh:s-0")
        .unwrap()
        .push(b"missed-while-idle".to_vec());
    let coord_r = Arc::clone(&coord);
    let rt_r = rt.clone();
    let link_r = Arc::clone(&link);
    let gw_r = format!("{origin}/gw");
    tokio::task::spawn_blocking(move || {
        coord_r.sync_session_for_read_blocking(
            &rt_r,
            RoostReadSyncTarget {
                workspace_id: "ws_bound",
                session_id: "s-0",
                link: link_r,
                gateway_base_url: &gw_r,
            },
            5_000,
            5_000,
        )
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        sync_port.imported.lock().get("s-0").cloned(),
        Some(vec![b"init-0".to_vec(), b"missed-while-idle".to_vec()])
    );

    // 5. Concurrent join setup bound (`max_concurrent_joins = 2`) with cap=10 so LRU does not cancel in-flight joins.
    let cfg_conc = CloudSessionConfig::resolve(&env, temp.path()).unwrap();
    let convex_conc = Arc::new(ConvexAsyncClient::new(cfg_conc).unwrap());
    let streams_conc = StreamsHttpClient::new(&network).unwrap();
    let coord_conc = Arc::new(
        RoostTransportCoordinator::with_limits(
            Arc::clone(&sync_port) as Arc<dyn DataPlaneSyncPort>,
            Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
            Arc::new(|_, _| {}),
            Arc::new(NoopPushSink),
            streams_conc,
            &network,
            convex_conc,
            "m_bound_conc".to_string(),
            5_000,
            10,
            2,
        )
        .unwrap(),
    );
    let joins_before = *joins_entered_rx.borrow();
    st.peak_in_flight_joins.store(0, Ordering::SeqCst);
    st.hold_joins_tx.send_replace(true);
    for idx in 0..5 {
        assert!(coord_conc.request_session_sync(
            Arc::clone(&link),
            &format!("{origin}/gw"),
            format!("s-{idx}"),
            RoostSessionDemand::TransientRead { retain_ms: 5_000 },
        ));
    }
    wait_watch_at_least(&mut joins_entered_rx, joins_before + 2, 30).await;
    for _ in 0..10 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        st.peak_in_flight_joins.load(Ordering::SeqCst),
        2,
        "at most max_concurrent_joins=2 catchup joins may enter simultaneously"
    );
    assert_eq!(
        *joins_entered_rx.borrow(),
        joins_before + 2,
        "remaining joins must queue behind semaphore until a slot finishes"
    );
    st.hold_joins_tx.send_replace(false);
    wait_watch_at_least(&mut joins_entered_rx, joins_before + 5, 30).await;
    assert_eq!(st.peak_in_flight_joins.load(Ordering::SeqCst), 2);

    root_cancel.cancel();
    link.shutdown();
    server.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn roost_transport_enforces_hard_cap_64_defers_without_busy_retry_and_promotes_on_release() {
    use lody_backend::cloud_config::CloudSessionConfig;
    use lody_backend::cloud_link::{SecretString, TokenSnapshot, WorkspaceCloudLink};
    use lody_backend::convex_client::ConvexAsyncClient;
    use lody_backend::loro_streams::StreamsHttpClient;
    use lody_backend::roost_transport::{
        ROOST_MAX_CONCURRENT_JOINS, ROOST_MAX_RESIDENT_ROOMS, RoostSessionDemand,
        RoostTransportCoordinator,
    };
    use lody_ports::BackendNetworkPolicy;
    use std::sync::atomic::AtomicUsize;
    use tokio_util::sync::CancellationToken;

    struct HardCapServerState {
        streams: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
        catchup_counts: Mutex<BTreeMap<String, usize>>,
        sse_sessions: Mutex<BTreeSet<String>>,
        sse_distinct_tx: watch::Sender<u32>,
        in_flight_joins: AtomicUsize,
        peak_in_flight_joins: AtomicUsize,
    }

    struct HardCapSyncPort {
        indexes: TestIndexMap,
        imported: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
        imported_sessions_tx: watch::Sender<u32>,
    }

    impl DataPlaneSyncPort for HardCapSyncPort {
        test_roost_port_base!("ws_hardcap");
        fn roost_import_remote_frames(
            &self,
            _ws: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            let mut map = self.imported.lock();
            let is_new = !map.contains_key(sid) && !frames.is_empty();
            map.entry(sid.to_string())
                .or_default()
                .extend(frames.iter().cloned());
            let len = map.len() as u32;
            drop(map);
            if is_new {
                let _ok = self.imported_sessions_tx.send(len).is_ok();
            }
            Ok(RoostImportFramesOutcome {
                changed: !frames.is_empty(),
                remote_changes_applied: !frames.is_empty(),
                has_pending_dependencies: false,
                latest_cursor: 1,
            })
        }
    }

    struct JoinGuard(Arc<HardCapServerState>);
    impl Drop for JoinGuard {
        fn drop(&mut self) {
            self.0.in_flight_joins.fetch_sub(1, Ordering::SeqCst);
        }
    }

    async fn h_get(
        State(st): State<Arc<HardCapServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<RoostTestStreamQuery>,
    ) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        let sid = stream_id
            .strip_prefix("ws_hardcap:sh:")
            .unwrap_or(&stream_id)
            .to_string();
        if q.live.as_deref() == Some("sse") {
            let mut set = st.sse_sessions.lock();
            if set.insert(sid) {
                let len = set.len() as u32;
                let _ok = st.sse_distinct_tx.send(len).is_ok();
            }
            drop(set);
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":keepalive\n\n".to_vec()));
        }
        let cur = st.in_flight_joins.fetch_add(1, Ordering::SeqCst) + 1;
        let _guard = JoinGuard(Arc::clone(&st));
        st.peak_in_flight_joins.fetch_max(cur, Ordering::SeqCst);
        *st.catchup_counts.lock().entry(sid).or_default() += 1;
        let items = st
            .streams
            .lock()
            .get(&stream_id)
            .cloned()
            .unwrap_or_default();
        let off = q
            .offset
            .as_deref()
            .and_then(|s| s.parse::<isize>().ok())
            .unwrap_or(-1);
        let start = if off < 0 { 0 } else { off as usize };
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_str(&items.len().to_string()).unwrap(),
        );
        h.insert(
            "stream-up-to-date",
            axum::http::HeaderValue::from_static("true"),
        );
        if start >= items.len() {
            return Ok((h, Vec::new()));
        }
        Ok((h, encode_items(&items[start..])))
    }

    let (sse_distinct_tx, mut sse_distinct_rx) = watch::channel(0u32);
    let (imported_sessions_tx, mut imported_sessions_rx) = watch::channel(0u32);
    let mut initial_streams = BTreeMap::new();
    for idx in 0..70 {
        initial_streams.insert(
            format!("ws_hardcap:sh:s-{idx:02}"),
            vec![format!("frame-s-{idx:02}").into_bytes()],
        );
    }
    let st = Arc::new(HardCapServerState {
        streams: Mutex::new(initial_streams),
        catchup_counts: Mutex::new(BTreeMap::new()),
        sse_sessions: Mutex::new(BTreeSet::new()),
        sse_distinct_tx,
        in_flight_joins: AtomicUsize::new(0),
        peak_in_flight_joins: AtomicUsize::new(0),
    });
    let app = Router::new()
        .route("/gw/ds/lody/{stream_id}", get(h_get))
        .with_state(Arc::clone(&st));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok", "user": { "id": "u_1" } }).to_string(),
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
    let sync_port = Arc::new(HardCapSyncPort {
        indexes: Mutex::new(BTreeMap::new()),
        imported: Mutex::new(BTreeMap::new()),
        imported_sessions_tx,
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
            "m_hardcap".to_string(),
            5_000,
            ROOST_MAX_RESIDENT_ROOMS,
            ROOST_MAX_CONCURRENT_JOINS,
        )
        .unwrap(),
    );
    let root_cancel = CancellationToken::new();
    let link = WorkspaceCloudLink::new(
        "ws_hardcap",
        TokenSnapshot {
            token: SecretString::new("tok_roost"),
            gateway_base_url: format!("{origin}/gw"),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
        Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );

    // Enqueue 70 simultaneous OwnerPending(true) sessions with hard cap = 64.
    let gw = format!("{origin}/gw");
    for idx in 0..70 {
        let admitted = coord.request_session_sync(
            Arc::clone(&link),
            &gw,
            format!("s-{idx:02}"),
            RoostSessionDemand::OwnerPending(true),
        );
        if idx < ROOST_MAX_RESIDENT_ROOMS {
            assert!(admitted, "session s-{idx:02} must fit within cap 64");
        } else {
            assert!(
                !admitted,
                "session s-{idx:02} must defer instead of exceeding cap 64"
            );
        }
        assert!(
            coord.active_sse_count() <= ROOST_MAX_RESIDENT_ROOMS,
            "resident SSE count must never exceed ROOST_MAX_RESIDENT_ROOMS=64"
        );
    }
    assert_eq!(coord.active_sse_count(), 64);
    assert_eq!(coord.deferred_sync_count(), 6);

    wait_watch_at_least(&mut sse_distinct_rx, 64, 30).await;
    wait_watch_at_least(&mut imported_sessions_rx, 64, 30).await;
    assert!(
        st.peak_in_flight_joins.load(Ordering::SeqCst) <= ROOST_MAX_CONCURRENT_JOINS,
        "startup catchup joins must remain bounded by ROOST_MAX_CONCURRENT_JOINS=4"
    );

    // Yield and advance 1s virtually: deferred sessions s-64..s-69 must not busy-retry or leak into SSE.
    virtual_clock.advance_ms(1_000);
    advance_virtual(Duration::from_millis(1_000)).await;
    assert_eq!(coord.active_sse_count(), 64);
    assert_eq!(coord.deferred_sync_count(), 6);
    for idx in 64..70 {
        let sid = format!("s-{idx:02}");
        assert!(
            !st.sse_sessions.lock().contains(&sid),
            "deferred session {sid} must not open SSE while all 64 slots are pinned"
        );
        assert_eq!(
            st.catchup_counts.lock().get(&sid).copied().unwrap_or(0),
            0,
            "deferred session {sid} must not spin catchup retries while waiting for capacity"
        );
    }

    // Cancel a still-deferred session (`s-65`): it must drop out of the waitlist cleanly.
    assert!(!coord.request_session_sync(
        Arc::clone(&link),
        &gw,
        "s-65".to_string(),
        RoostSessionDemand::OwnerPending(false),
    ));
    assert_eq!(coord.deferred_sync_count(), 5);
    assert!(
        !coord
            .owner_pending_session_ids("ws_hardcap")
            .contains(&"s-65".to_string())
    );

    // Release 1 active slot (`s-00`): waiting `s-64` promotes immediately into slot #64.
    coord.request_session_sync(
        Arc::clone(&link),
        &gw,
        "s-00".to_string(),
        RoostSessionDemand::OwnerPending(false),
    );
    wait_watch_at_least(&mut sse_distinct_rx, 65, 30).await;
    wait_watch_at_least(&mut imported_sessions_rx, 65, 30).await;
    assert_eq!(coord.active_sse_count(), 64);
    assert_eq!(coord.deferred_sync_count(), 4);
    assert!(st.sse_sessions.lock().contains("s-64"));
    assert_eq!(
        sync_port.imported.lock().get("s-64").cloned(),
        Some(vec![b"frame-s-64".to_vec()])
    );

    // Release `s-01`: canceled `s-65` stays skipped, next FIFO `s-66` promotes.
    coord.request_session_sync(
        Arc::clone(&link),
        &gw,
        "s-01".to_string(),
        RoostSessionDemand::OwnerPending(false),
    );
    wait_watch_at_least(&mut sse_distinct_rx, 66, 30).await;
    wait_watch_at_least(&mut imported_sessions_rx, 66, 30).await;
    assert_eq!(coord.active_sse_count(), 64);
    assert_eq!(coord.deferred_sync_count(), 3);
    assert!(st.sse_sessions.lock().contains("s-66"));
    assert!(!st.sse_sessions.lock().contains("s-65"));

    // Release all remaining sessions and verify deferred queue drains and idle watchers reap to 0.
    for idx in 2..70 {
        coord.request_session_sync(
            Arc::clone(&link),
            &gw,
            format!("s-{idx:02}"),
            RoostSessionDemand::OwnerPending(false),
        );
    }
    wait_watch_at_least(&mut sse_distinct_rx, 69, 30).await;
    assert_eq!(coord.deferred_sync_count(), 0);
    assert!(coord.active_sse_count() <= 64);
    virtual_clock.advance_ms(5_050);
    advance_virtual(Duration::from_millis(5_050)).await;
    for _ in 0..32 {
        if coord.active_sse_count() == 0 {
            break;
        }
        tokio::task::yield_now().await;
    }
    assert_eq!(
        coord.active_sse_count(),
        0,
        "all unpinned rooms must unsubscribe after idle timeout"
    );

    root_cancel.cancel();
    link.shutdown();
    server.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn roost_cloud_bridge_ignores_stale_message_queue_watermark_and_bounds_70_owner_pending() {
    use lody_ports::{LoroMetaSessionInfo, LoroSessionControlSnapshot};
    use std::sync::atomic::AtomicUsize;

    struct BridgeCapServerState {
        origin: String,
        sh_streams: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
        sh_sse_sessions: Mutex<BTreeSet<String>>,
        sh_sse_counts: Mutex<BTreeMap<String, u32>>,
        sh_distinct_sse_tx: watch::Sender<u32>,
        in_flight_joins: AtomicUsize,
        peak_in_flight_joins: AtomicUsize,
        meta_pending_updates: AtomicU32,
        meta_update_seq: AtomicU32,
        meta_sse_tx: watch::Sender<u32>,
    }

    struct BridgeCapSyncPort {
        sessions: Mutex<Vec<LoroMetaSessionInfo>>,
        ready_mq_sessions: Mutex<BTreeSet<String>>,
        indexes: TestIndexMap,
        imported: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
        scan_count_tx: watch::Sender<u32>,
        stale_mq_reads_tx: watch::Sender<u32>,
    }

    impl DataPlaneSyncPort for BridgeCapSyncPort {
        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(Some("v_meta".to_string()))
        }
        fn merge_imported_delta_versions(
            &self,
            _: &DataPlaneRoom,
            _: Option<&str>,
            _: &[DataPlaneDelta],
        ) -> PortResult<Option<String>> {
            Ok(Some("v_meta".to_string()))
        }
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<DataPlaneSyncResult> {
            Ok(DataPlaneSyncResult {
                server_version: Some("v_meta".to_string()),
                payload: None,
            })
        }
        fn list_machine_sessions_needing_dispatch(
            &self,
            ws: &WorkspaceId,
            mid: &str,
        ) -> PortResult<Vec<LoroMetaSessionInfo>> {
            let next = self.scan_count_tx.borrow().saturating_add(1);
            let _ok = self.scan_count_tx.send(next).is_ok();
            Ok(self
                .sessions
                .lock()
                .iter()
                .filter(|info| ws.0 == "ws_cap" && info.machine_id == mid)
                .cloned()
                .collect())
        }
        fn read_loro_session_control(
            &self,
            _: &WorkspaceId,
            sid: &str,
        ) -> PortResult<LoroSessionControlSnapshot> {
            let has_q = self.ready_mq_sessions.lock().contains(sid);
            Ok(LoroSessionControlSnapshot {
                has_queued_drafts: has_q,
                queued_count: usize::from(has_q),
                ..Default::default()
            })
        }
        fn has_ready_loro_mq_entry(&self, _: &WorkspaceId, sid: &str) -> PortResult<bool> {
            Ok(self.ready_mq_sessions.lock().contains(sid))
        }
        fn roost_is_plaintext_sync_allowed(&self, ws: &WorkspaceId) -> PortResult<bool> {
            Ok(ws.0 == "ws_cap")
        }
        fn roost_read_sync_index(
            &self,
            _: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            table: &str,
            key: &[u8],
        ) -> PortResult<Option<Vec<u8>>> {
            test_read_sync_index(&self.indexes, sid, table, key)
        }
        fn roost_cas_sync_index(
            &self,
            _: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            table: &str,
            key: &[u8],
            expected: Option<&[u8]>,
            new_value: &[u8],
        ) -> PortResult<bool> {
            test_cas_sync_index(&self.indexes, sid, table, key, expected, new_value)
        }
        fn roost_import_remote_frames(
            &self,
            _: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            self.imported
                .lock()
                .entry(sid.to_string())
                .or_default()
                .extend(frames.iter().cloned());
            if sid == "s-stale-mq" && !frames.is_empty() {
                let count = self.imported.lock().get("s-stale-mq").map_or(0, Vec::len) as u32;
                let _ok = self.stale_mq_reads_tx.send(count).is_ok();
            }
            Ok(RoostImportFramesOutcome {
                changed: !frames.is_empty(),
                remote_changes_applied: !frames.is_empty(),
                has_pending_dependencies: false,
                latest_cursor: 1,
            })
        }
    }

    struct BridgeJoinGuard(Arc<BridgeCapServerState>);
    impl Drop for BridgeJoinGuard {
        fn drop(&mut self) {
            self.0.in_flight_joins.fetch_sub(1, Ordering::SeqCst);
        }
    }

    async fn h_query(Json(body): Json<RoostConvexReq>) -> Json<Value> {
        let val = match body.path.as_str() {
            "deviceAuth:listMyWorkspacesForCliToken" => json!({
                "valid": true,
                "userId": "u_cap",
                "workspaces": [
                    { "id": "ws_cap", "name": "Cap WS", "slug": "cap", "role": "owner", "contentMode": "plaintext" }
                ]
            }),
            _ => json!(null),
        };
        Json(json!({ "status": "success", "value": val }))
    }

    async fn h_mutation() -> Json<Value> {
        Json(json!({
            "status": "success",
            "value": { "success": true, "existing": true, "sharedWithTeam": false }
        }))
    }

    async fn h_time() -> Json<Value> {
        Json(json!({ "serverTimeMs": 1_760_000_000_000u64 }))
    }

    async fn h_mint(State(st): State<Arc<BridgeCapServerState>>) -> Response {
        Json(json!({
            "token": "tok_cap",
            "gatewayBaseUrl": format!("{}/gw", st.origin),
            "expiresIn": 3600
        }))
        .into_response()
    }

    async fn h_bootstrap() -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        Ok((h, Vec::new()))
    }

    async fn h_get(
        State(st): State<Arc<BridgeCapServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<RoostTestStreamQuery>,
    ) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        if q.ephemeral.is_some() {
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            return Ok((h, b":ok\n\n".to_vec()));
        }
        if stream_id == "ws_cap:meta" {
            if q.live.as_deref() == Some("sse") {
                let mut h = HeaderMap::new();
                h.insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("text/event-stream"),
                );
                let next_sse = st.meta_sse_tx.borrow().saturating_add(1);
                let _ok = st.meta_sse_tx.send(next_sse).is_ok();
                let decremented = {
                    let mut cur = st.meta_pending_updates.load(Ordering::SeqCst);
                    loop {
                        let Some(next) = cur.checked_sub(1) else {
                            break false;
                        };
                        match st.meta_pending_updates.compare_exchange_weak(
                            cur,
                            next,
                            Ordering::SeqCst,
                            Ordering::SeqCst,
                        ) {
                            Ok(_) => break true,
                            Err(actual) => cur = actual,
                        }
                    }
                };
                if decremented {
                    let seq = st.meta_update_seq.fetch_add(1, Ordering::SeqCst) + 2;
                    let item = serde_json::to_vec(&json!({ "entries": {} })).unwrap();
                    let mut framed = Vec::new();
                    framed.extend_from_slice(&(item.len() as u32).to_be_bytes());
                    framed.extend_from_slice(&item);
                    let b64 = STANDARD.encode(&framed);
                    return Ok((
                        h,
                        format!(
                            "event: data\ndata: {b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"{seq:020}\"}}\n\n"
                        )
                        .into_bytes(),
                    ));
                }
                return Ok((h, b":meta-ok\n\n".to_vec()));
            }
            let mut h = HeaderMap::new();
            h.insert(
                "stream-next-offset",
                axum::http::HeaderValue::from_static("00000000000000000001"),
            );
            return Ok((h, Vec::new()));
        }
        if let Some(sid) = stream_id.strip_prefix("ws_cap:sh:") {
            if q.live.as_deref() == Some("sse") {
                {
                    let mut counts = st.sh_sse_counts.lock();
                    *counts.entry(sid.to_string()).or_default() += 1;
                }
                {
                    let mut set = st.sh_sse_sessions.lock();
                    if set.insert(sid.to_string()) {
                        let len = set.len() as u32;
                        let _ok = st.sh_distinct_sse_tx.send(len).is_ok();
                    }
                }
                let mut h = HeaderMap::new();
                h.insert(
                    axum::http::header::CONTENT_TYPE,
                    axum::http::HeaderValue::from_static("text/event-stream"),
                );
                return Ok((h, b":sh-ok\n\n".to_vec()));
            }
            let cur = st.in_flight_joins.fetch_add(1, Ordering::SeqCst) + 1;
            let _guard = BridgeJoinGuard(Arc::clone(&st));
            st.peak_in_flight_joins.fetch_max(cur, Ordering::SeqCst);
            let items = st
                .sh_streams
                .lock()
                .get(&stream_id)
                .cloned()
                .unwrap_or_default();
            let off = q
                .offset
                .as_deref()
                .and_then(|s| s.parse::<isize>().ok())
                .unwrap_or(-1);
            let start = if off < 0 { 0 } else { off as usize };
            let mut h = HeaderMap::new();
            h.insert(
                "stream-next-offset",
                axum::http::HeaderValue::from_str(&items.len().to_string()).unwrap(),
            );
            h.insert(
                "stream-up-to-date",
                axum::http::HeaderValue::from_static("true"),
            );
            if start >= items.len() {
                return Ok((h, Vec::new()));
            }
            return Ok((h, encode_items(&items[start..])));
        }
        let mut h = HeaderMap::new();
        h.insert(
            "stream-next-offset",
            axum::http::HeaderValue::from_static("00000000000000000001"),
        );
        Ok((h, Vec::new()))
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let (sh_distinct_sse_tx, mut sh_distinct_sse_rx) = watch::channel(0u32);
    let (meta_sse_tx, _meta_sse_rx) = watch::channel(0u32);
    let (scan_count_tx, mut scan_count_rx) = watch::channel(0u32);
    let (stale_mq_reads_tx, mut stale_mq_reads_rx) = watch::channel(0u32);

    let make_info = |sid: &str, latest: Option<&str>, handled: Option<&str>, mq_ts: Option<u64>| {
        LoroMetaSessionInfo {
            session_id: sid.to_string(),
            machine_id: "m_cap".to_string(),
            owner_user_id: Some("u_cap".to_string()),
            agent_config_id: None,
            cli_type: "builtin".to_string(),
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
            gitlab_base_url: None,
            gitlab_repo_path: None,
            acp_session_id: None,
            history_backend: Some("roost".to_string()),
            message_queue_updated_at: mq_ts,
            latest_user_msg_id: latest.map(ToOwned::to_owned),
            last_handled_user_msg_id: handled.map(ToOwned::to_owned),
            processing_user_msg_id: None,
            last_canceled_turn: None,
            is_archived: false,
            is_deleted: false,
        }
    };

    let mut sessions = Vec::new();
    let mut sh_streams = BTreeMap::new();
    // 1 real queued session (same handled id, non-empty mq) + 1 stale-mq session + 69 user-pending = 70 owner_pending total.
    sessions.push(make_info(
        "s-real-mq",
        Some("u1"),
        Some("u1"),
        Some(1_760_000_000_000),
    ));
    sessions.push(make_info(
        "s-stale-mq",
        Some("u1"),
        Some("u1"),
        Some(1_760_000_000_000),
    ));
    sh_streams.insert(
        "ws_cap:sh:s-stale-mq".to_string(),
        vec![b"initial-stale-mq".to_vec()],
    );
    for idx in 0..69 {
        let sid = format!("p-{idx:02}");
        sessions.push(make_info(&sid, Some("u1"), None, None));
        sh_streams.insert(
            format!("ws_cap:sh:{sid}"),
            vec![format!("msg-{sid}").into_bytes()],
        );
    }

    let st = Arc::new(BridgeCapServerState {
        origin: origin.clone(),
        sh_streams: Mutex::new(sh_streams),
        sh_sse_sessions: Mutex::new(BTreeSet::new()),
        sh_sse_counts: Mutex::new(BTreeMap::new()),
        sh_distinct_sse_tx,
        in_flight_joins: AtomicUsize::new(0),
        peak_in_flight_joins: AtomicUsize::new(0),
        meta_pending_updates: AtomicU32::new(0),
        meta_update_seq: AtomicU32::new(0),
        meta_sse_tx,
    });
    let app = Router::new()
        .route("/api/query", post(h_query))
        .route("/api/mutation", post(h_mutation))
        .route("/api/time", get(h_time))
        .route("/api/loro-streams/token", post(h_mint))
        .route("/gw/ds/lody/{stream_id}/bootstrap", get(h_bootstrap))
        .route("/gw/ds/lody/{stream_id}", get(h_get))
        .with_state(Arc::clone(&st));
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok_cap", "user": { "id": "u_cap" } }).to_string(),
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
        move || b.bootstrap_catalog(&p, "m_cap").unwrap().unwrap()
    })
    .await
    .unwrap();

    let sync_port = Arc::new(BridgeCapSyncPort {
        sessions: Mutex::new(sessions),
        ready_mq_sessions: Mutex::new(BTreeSet::from(["s-real-mq".to_string()])),
        indexes: Mutex::new(BTreeMap::new()),
        imported: Mutex::new(BTreeMap::new()),
        scan_count_tx,
        stale_mq_reads_tx,
    });
    let virtual_clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let handle = bridge
        .start(RemoteSyncContext {
            host_type: lody_ports::MachineHostType::User,
            session_control: None,
            on_workspace_access_revoked: None,
            preview_control: None,
            provider_check: None,
            code_collab_rpc: None,
            code_collab_streams_auth: None,
            data_dir: temp.path().to_path_buf(),
            machine_id: "m_cap".to_string(),
            default_machine_name: "m_cap".to_string(),
            cli_version: "1.0.0-test".to_string(),
            os: "macos".to_string(),
            bootstrap,
            sync_port: sync_port.clone(),
            local_push_sink: Arc::new(NoopPushSink),
            room_changed_notifier: Arc::new(|_, _| {}),
            machine_monitor_sampler: None,
            clock: Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
            ids: Arc::new(SequentialIdGenerator::new(1)),
        })
        .unwrap();

    // 1. 70 genuine owner_pending sessions must cap at 64 SSE subscriptions, ignoring s-stale-mq.
    wait_watch_at_least(&mut sh_distinct_sse_rx, 64, 30).await;
    {
        let sse = st.sh_sse_sessions.lock();
        assert_eq!(
            sse.len(),
            64,
            "resident :sh: SSE connections must cap at 64"
        );
        assert!(
            sse.contains("s-real-mq"),
            "session with non-empty mq must be marked owner_pending"
        );
        assert!(
            !sse.contains("s-stale-mq"),
            "session with only messageQueueUpdatedAt and empty mq must not pin SSE"
        );
    }
    assert!(st.peak_in_flight_joins.load(Ordering::SeqCst) <= 4);

    // 2. Mark p-00 and p-01 handled and nudge :meta: freed slots promote waiting sessions.
    {
        let mut sess = sync_port.sessions.lock();
        for info in sess.iter_mut() {
            if info.session_id == "p-00" || info.session_id == "p-01" {
                info.last_handled_user_msg_id = Some("u1".to_string());
            }
        }
    }
    let scans_before_release = *scan_count_rx.borrow();
    st.meta_pending_updates.store(1, Ordering::SeqCst);
    wait_watch_at_least(&mut scan_count_rx, scans_before_release + 1, 30).await;
    wait_watch_at_least(&mut sh_distinct_sse_rx, 66, 30).await;

    // 3. Complete all pending sessions, verify s-stale-mq is not pinned by :meta and expires after idle.
    {
        sync_port.ready_mq_sessions.lock().clear();
        let mut sess = sync_port.sessions.lock();
        for info in sess.iter_mut() {
            info.last_handled_user_msg_id = info.latest_user_msg_id.clone();
        }
    }
    let scans_before_clear = *scan_count_rx.borrow();
    st.meta_pending_updates.store(1, Ordering::SeqCst);
    wait_watch_at_least(&mut scan_count_rx, scans_before_clear + 1, 30).await;

    // Open transient read lease (1_500ms) on s-stale-mq, trigger another :meta refresh, then advance past idle.
    let h_read1 = Arc::clone(&handle);
    tokio::task::spawn_blocking(move || {
        h_read1.sync_room_for_read_blocking(
            "ws_cap",
            DataPlaneRoom::RoostStream {
                session_id: "s-stale-mq".to_string(),
            },
            5_000,
            1_500,
        )
    })
    .await
    .unwrap()
    .unwrap();
    wait_watch_at_least(&mut stale_mq_reads_rx, 1, 30).await;

    let scans_before_recheck = *scan_count_rx.borrow();
    st.meta_pending_updates.store(1, Ordering::SeqCst);
    wait_watch_at_least(&mut scan_count_rx, scans_before_recheck + 1, 30).await;

    virtual_clock.advance_ms(2_000);
    advance_virtual(Duration::from_millis(2_000)).await;
    for _ in 0..32 {
        tokio::task::yield_now().await;
    }

    let sse_after_idle = st
        .sh_sse_counts
        .lock()
        .get("s-stale-mq")
        .copied()
        .unwrap_or(0);
    virtual_clock.advance_ms(1_500);
    advance_virtual(Duration::from_millis(1_500)).await;
    assert_eq!(
        st.sh_sse_counts
            .lock()
            .get("s-stale-mq")
            .copied()
            .unwrap_or(0),
        sse_after_idle,
        "s-stale-mq must unsubscribe once idle lease expires instead of reconnecting"
    );

    st.sh_streams
        .lock()
        .get_mut("ws_cap:sh:s-stale-mq")
        .unwrap()
        .push(b"missed-after-idle-stale-mq".to_vec());
    let h_read2 = Arc::clone(&handle);
    tokio::task::spawn_blocking(move || {
        h_read2.sync_room_for_read_blocking(
            "ws_cap",
            DataPlaneRoom::RoostStream {
                session_id: "s-stale-mq".to_string(),
            },
            5_000,
            1_500,
        )
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        sync_port.imported.lock().get("s-stale-mq").cloned(),
        Some(vec![
            b"initial-stale-mq".to_vec(),
            b"missed-after-idle-stale-mq".to_vec()
        ])
    );

    handle.shutdown();
    server.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn roost_transport_repairs_catchup_and_sse_holes_with_bounded_retries_and_preserved_cursor() {
    use lody_backend::cloud_config::CloudSessionConfig;
    use lody_backend::cloud_link::{SecretString, TokenSnapshot, WorkspaceCloudLink};
    use lody_backend::convex_client::ConvexAsyncClient;
    use lody_backend::loro_streams::StreamsHttpClient;
    use lody_backend::roost_transport::{
        ROOST_MAX_CONCURRENT_JOINS, ROOST_MAX_HOLE_REPAIRS, ROOST_MAX_RESIDENT_ROOMS,
        RoostReadSyncTarget, RoostTransportCoordinator,
    };
    use lody_ports::BackendNetworkPolicy;
    use tokio_util::sync::CancellationToken;

    struct HoleServerState {
        catchup_offsets: Mutex<BTreeMap<String, Vec<String>>>,
        catchup_calls: Mutex<BTreeMap<String, u32>>,
        sse_sent_hole: AtomicBool,
        sse_offsets_after_heal: Mutex<Vec<String>>,
        sse_healed_tx: watch::Sender<bool>,
        stuck_parent_available: AtomicBool,
    }

    struct HoleSyncPort {
        indexes: TestIndexMap,
        imported: Mutex<BTreeMap<String, Vec<Vec<u8>>>>,
    }

    impl DataPlaneSyncPort for HoleSyncPort {
        test_roost_port_base!("ws_hole");
        fn roost_import_remote_frames(
            &self,
            _: lody_ports::RoostSyncScope<'_>,
            sid: &str,
            frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            let mut map = self.imported.lock();
            let entry = map.entry(sid.to_string()).or_default();
            let before = entry.len();
            for f in frames {
                if !entry.contains(f) {
                    entry.push(f.clone());
                }
            }
            let changed = entry.len() > before;
            let has_pending_dependencies = match sid {
                "s-hole-catchup" => {
                    entry.iter().any(|f| f == b"hole-child")
                        && !entry.iter().any(|f| f == b"hole-parent")
                }
                "s-hole-stuck" => {
                    entry.iter().any(|f| f == b"hole-stuck-child")
                        && !entry.iter().any(|f| f == b"hole-stuck-parent")
                }
                "s-hole-sse" => {
                    entry.iter().any(|f| f == b"sse-child")
                        && !entry.iter().any(|f| f == b"sse-parent")
                }
                _ => false,
            };
            Ok(RoostImportFramesOutcome {
                changed,
                remote_changes_applied: changed,
                has_pending_dependencies,
                latest_cursor: entry.len() as u64,
            })
        }
    }

    async fn h_get(
        State(st): State<Arc<HoleServerState>>,
        axum::extract::Path(stream_id): axum::extract::Path<String>,
        Query(q): Query<RoostTestStreamQuery>,
    ) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
        let sid = stream_id
            .strip_prefix("ws_hole:sh:")
            .unwrap_or(&stream_id)
            .to_string();
        let off = q.offset.unwrap_or_else(|| "-1".to_string());
        if q.live.as_deref() == Some("sse") {
            let mut h = HeaderMap::new();
            h.insert(
                axum::http::header::CONTENT_TYPE,
                axum::http::HeaderValue::from_static("text/event-stream"),
            );
            if sid == "s-hole-sse" {
                if !st.sse_sent_hole.swap(true, Ordering::SeqCst) {
                    let b64 = STANDARD.encode(encode_items(&[b"sse-child".to_vec()]));
                    return Ok((
                        h,
                        format!(
                            "event: data\ndata: {b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000003\"}}\n\n"
                        )
                        .into_bytes(),
                    ));
                }
                st.sse_offsets_after_heal.lock().push(off.clone());
                if off == "00000000000000000003" {
                    let _ok = st.sse_healed_tx.send(true).is_ok();
                }
            }
            return Ok((h, b":keepalive\n\n".to_vec()));
        }

        st.catchup_offsets
            .lock()
            .entry(sid.clone())
            .or_default()
            .push(off.clone());
        let call = {
            let mut map = st.catchup_calls.lock();
            let c = map.entry(sid.clone()).or_insert(0);
            *c += 1;
            *c
        };
        let mut h = HeaderMap::new();
        h.insert(
            "stream-up-to-date",
            axum::http::HeaderValue::from_static("true"),
        );

        match sid.as_str() {
            "s-hole-catchup" => {
                h.insert(
                    "stream-next-offset",
                    axum::http::HeaderValue::from_static("00000000000000000002"),
                );
                if call == 1 {
                    return Ok((h, encode_items(&[b"hole-child".to_vec()])));
                }
                Ok((
                    h,
                    encode_items(&[b"hole-parent".to_vec(), b"hole-child".to_vec()]),
                ))
            }
            "s-hole-stuck" => {
                if st.stuck_parent_available.load(Ordering::SeqCst) {
                    h.insert(
                        "stream-next-offset",
                        axum::http::HeaderValue::from_static("00000000000000000002"),
                    );
                    Ok((
                        h,
                        encode_items(&[
                            b"hole-stuck-parent".to_vec(),
                            b"hole-stuck-child".to_vec(),
                        ]),
                    ))
                } else {
                    h.insert(
                        "stream-next-offset",
                        axum::http::HeaderValue::from_static("00000000000000000001"),
                    );
                    Ok((h, encode_items(&[b"hole-stuck-child".to_vec()])))
                }
            }
            "s-hole-sse" => {
                if st.sse_sent_hole.load(Ordering::SeqCst) {
                    h.insert(
                        "stream-next-offset",
                        axum::http::HeaderValue::from_static("00000000000000000003"),
                    );
                    Ok((
                        h,
                        encode_items(&[
                            b"init-sse".to_vec(),
                            b"sse-parent".to_vec(),
                            b"sse-child".to_vec(),
                        ]),
                    ))
                } else {
                    h.insert(
                        "stream-next-offset",
                        axum::http::HeaderValue::from_static("00000000000000000001"),
                    );
                    Ok((h, encode_items(&[b"init-sse".to_vec()])))
                }
            }
            _ => {
                h.insert(
                    "stream-next-offset",
                    axum::http::HeaderValue::from_static("00000000000000000001"),
                );
                Ok((h, Vec::new()))
            }
        }
    }

    let (sse_healed_tx, mut sse_healed_rx) = watch::channel(false);
    let st = Arc::new(HoleServerState {
        catchup_offsets: Mutex::new(BTreeMap::new()),
        catchup_calls: Mutex::new(BTreeMap::new()),
        sse_sent_hole: AtomicBool::new(false),
        sse_offsets_after_heal: Mutex::new(Vec::new()),
        sse_healed_tx,
        stuck_parent_available: AtomicBool::new(false),
    });
    let app = Router::new()
        .route("/gw/ds/lody/{stream_id}", get(h_get))
        .with_state(Arc::clone(&st));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok", "user": { "id": "u_hole" } }).to_string(),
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
    let sync_port = Arc::new(HoleSyncPort {
        indexes: Mutex::new(BTreeMap::new()),
        imported: Mutex::new(BTreeMap::new()),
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
            "m_hole".to_string(),
            5_000,
            ROOST_MAX_RESIDENT_ROOMS,
            ROOST_MAX_CONCURRENT_JOINS,
        )
        .unwrap()
        .with_hole_repair_limit(ROOST_MAX_HOLE_REPAIRS),
    );
    let root_cancel = CancellationToken::new();
    let gw = format!("{origin}/gw");
    let link = WorkspaceCloudLink::new(
        "ws_hole",
        TokenSnapshot {
            token: SecretString::new("tok_hole"),
            gateway_base_url: gw.clone(),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
        Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );
    let rt = tokio::runtime::Handle::current();

    // 1. Catchup hole repair: first pass gets hole-child -> resets to -1 -> re-pulls parent + child.
    let c1 = Arc::clone(&coord);
    let rt1 = rt.clone();
    let l1 = Arc::clone(&link);
    let gw1 = gw.clone();
    tokio::task::spawn_blocking(move || {
        c1.sync_session_for_read_blocking(
            &rt1,
            RoostReadSyncTarget {
                workspace_id: "ws_hole",
                session_id: "s-hole-catchup",
                link: l1,
                gateway_base_url: &gw1,
            },
            5_000,
            5_000,
        )
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(coord.hole_repairs_triggered(), 1);
    assert_eq!(
        st.catchup_offsets.lock().get("s-hole-catchup").cloned(),
        Some(vec!["-1".to_string(), "-1".to_string()])
    );
    assert_eq!(
        sync_port.imported.lock().get("s-hole-catchup").cloned(),
        Some(vec![b"hole-child".to_vec(), b"hole-parent".to_vec()])
    );
    let key_catchup = roost_inbound_offset_key("ws_hole:sh:s-hole-catchup");
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_hole".to_string())),
                "s-hole-catchup",
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &key_catchup,
            )
            .unwrap(),
        Some(b"00000000000000000002".to_vec())
    );

    // 2. Bounded hole repair exhaustion: stuck hole fails explicitly (retryable) after max=2 resets
    //    and preserves inbound cursor at -1 so a later retry heals cleanly once parent arrives.
    let c2 = Arc::clone(&coord);
    let rt2 = rt.clone();
    let l2 = Arc::clone(&link);
    let gw2 = gw.clone();
    let stuck_res = tokio::task::spawn_blocking(move || {
        c2.sync_session_for_read_blocking(
            &rt2,
            RoostReadSyncTarget {
                workspace_id: "ws_hole",
                session_id: "s-hole-stuck",
                link: l2,
                gateway_base_url: &gw2,
            },
            5_000,
            5_000,
        )
    })
    .await
    .unwrap();
    let stuck_err = stuck_res.expect_err("exhausted hole repair must fail explicitly");
    assert!(
        stuck_err.disposition.is_retryable(),
        "exhausted hole error must remain retryable: {stuck_err:?}"
    );
    assert_eq!(
        coord.hole_repairs_triggered(),
        1 + u64::from(ROOST_MAX_HOLE_REPAIRS)
    );
    assert_eq!(
        st.catchup_offsets.lock().get("s-hole-stuck").cloned(),
        Some(vec!["-1".to_string(), "-1".to_string(), "-1".to_string()])
    );
    let key_stuck = roost_inbound_offset_key("ws_hole:sh:s-hole-stuck");
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_hole".to_string())),
                "s-hole-stuck",
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &key_stuck,
            )
            .unwrap(),
        None,
        "exhausted hole must not advance durable cursor past incomplete turn"
    );

    // Repeating read while exhausted must pull incrementally from tip instead of resetting to -1.
    let c2_again = Arc::clone(&coord);
    let rt2_again = rt.clone();
    let l2_again = Arc::clone(&link);
    let gw2_again = gw.clone();
    let stuck_again = tokio::task::spawn_blocking(move || {
        c2_again.sync_session_for_read_blocking(
            &rt2_again,
            RoostReadSyncTarget {
                workspace_id: "ws_hole",
                session_id: "s-hole-stuck",
                link: l2_again,
                gateway_base_url: &gw2_again,
            },
            5_000,
            5_000,
        )
    })
    .await
    .unwrap();
    assert!(
        stuck_again
            .expect_err("repeated read with unresolved hole must stay retryable error")
            .disposition
            .is_retryable()
    );
    assert_eq!(
        coord.hole_repairs_triggered(),
        1 + u64::from(ROOST_MAX_HOLE_REPAIRS),
        "wakeup after exhaustion must not re-run hole repair resets"
    );
    assert_eq!(
        st.catchup_offsets.lock().get("s-hole-stuck").cloned(),
        Some(vec![
            "-1".to_string(),
            "-1".to_string(),
            "-1".to_string(),
            "00000000000000000001".to_string(),
        ]),
        "wakeup after exhaustion must pull incrementally instead of full -1 download"
    );

    // Once parent arrives at the tail, a subsequent retry heals and advances durable cursor.
    st.stuck_parent_available.store(true, Ordering::SeqCst);
    let c2_heal = Arc::clone(&coord);
    let rt2_heal = rt.clone();
    let l2_heal = Arc::clone(&link);
    let gw2_heal = gw.clone();
    tokio::task::spawn_blocking(move || {
        c2_heal.sync_session_for_read_blocking(
            &rt2_heal,
            RoostReadSyncTarget {
                workspace_id: "ws_hole",
                session_id: "s-hole-stuck",
                link: l2_heal,
                gateway_base_url: &gw2_heal,
            },
            5_000,
            5_000,
        )
    })
    .await
    .unwrap()
    .unwrap();
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_hole".to_string())),
                "s-hole-stuck",
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &key_stuck,
            )
            .unwrap(),
        Some(b"00000000000000000002".to_vec())
    );

    // 3. Live SSE gap detection: SSE delivers sse-child without sse-parent -> triggers -1 reset & catchup.
    let c3 = Arc::clone(&coord);
    let rt3 = rt.clone();
    let l3 = Arc::clone(&link);
    let gw3 = gw.clone();
    tokio::task::spawn_blocking(move || {
        c3.sync_session_for_read_blocking(
            &rt3,
            RoostReadSyncTarget {
                workspace_id: "ws_hole",
                session_id: "s-hole-sse",
                link: l3,
                gateway_base_url: &gw3,
            },
            5_000,
            5_000,
        )
    })
    .await
    .unwrap()
    .unwrap();
    sse_healed_rx.wait_for(|v| *v).await.unwrap();
    assert!(
        coord.hole_repairs_triggered() >= 2 + u64::from(ROOST_MAX_HOLE_REPAIRS),
        "live SSE hole must increment hole_repairs_triggered"
    );
    assert_eq!(
        sync_port.imported.lock().get("s-hole-sse").cloned(),
        Some(vec![
            b"init-sse".to_vec(),
            b"sse-child".to_vec(),
            b"sse-parent".to_vec(),
        ])
    );
    let key_sse = roost_inbound_offset_key("ws_hole:sh:s-hole-sse");
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_hole".to_string())),
                "s-hole-sse",
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &key_sse,
            )
            .unwrap(),
        Some(b"00000000000000000003".to_vec())
    );

    root_cancel.cancel();
    link.shutdown();
    server.abort();
}

#[tokio::test(flavor = "current_thread")]
async fn roost_transport_keeps_sse_alive_and_delivers_new_messages_after_hole_repair_exhausted() {
    use lody_backend::cloud_config::CloudSessionConfig;
    use lody_backend::cloud_link::{SecretString, TokenSnapshot, WorkspaceCloudLink};
    use lody_backend::convex_client::ConvexAsyncClient;
    use lody_backend::loro_streams::StreamsHttpClient;
    use lody_backend::roost_transport::{
        ROOST_MAX_CONCURRENT_JOINS, ROOST_MAX_HOLE_REPAIRS, ROOST_MAX_RESIDENT_ROOMS,
        RoostReadSyncTarget, RoostTransportCoordinator,
    };
    use lody_ports::BackendNetworkPolicy;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::sync::broadcast;
    use tokio_util::sync::CancellationToken;

    struct LiveSseSyncPort {
        indexes: TestIndexMap,
        imported: Mutex<Vec<Vec<u8>>>,
        msg_imported_tx: watch::Sender<u32>,
        import_calls_tx: watch::Sender<u32>,
    }
    impl DataPlaneSyncPort for LiveSseSyncPort {
        test_roost_port_base!("ws_live");
        fn roost_import_remote_frames(
            &self,
            _: lody_ports::RoostSyncScope<'_>,
            _sid: &str,
            frames: &[Vec<u8>],
        ) -> PortResult<RoostImportFramesOutcome> {
            let mut list = self.imported.lock();
            let before = list.len();
            for f in frames {
                if !list.contains(f) {
                    list.push(f.clone());
                }
            }
            let changed = list.len() > before;
            // Missing Create for `broken-child` never arrives, keeping pending deps true.
            let has_pending_dependencies = list.iter().any(|f| f == b"broken-child");
            let count = list.len() as u32;
            drop(list);
            let next_call = self.import_calls_tx.borrow().saturating_add(1);
            let _ok = self.import_calls_tx.send(next_call).is_ok();
            if changed {
                let _ok = self.msg_imported_tx.send(count).is_ok();
            }
            Ok(RoostImportFramesOutcome {
                changed,
                remote_changes_applied: changed,
                has_pending_dependencies,
                latest_cursor: u64::from(count),
            })
        }
    }

    let (sse_connect_tx, mut sse_connect_rx) = watch::channel(0u32);
    let (msg_imported_tx, mut msg_imported_rx) = watch::channel(0u32);
    let (import_calls_tx, mut import_calls_rx) = watch::channel(0u32);
    let (sse_push_tx, _) = broadcast::channel::<String>(32);
    let items = Arc::new(Mutex::new(vec![b"init-msg".to_vec()]));
    let catchup_offsets = Arc::new(Mutex::new(Vec::<String>::new()));
    let sse_offsets = Arc::new(Mutex::new(Vec::<String>::new()));

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server_cancel = CancellationToken::new();
    let srv = {
        let items = Arc::clone(&items);
        let catchup_offsets = Arc::clone(&catchup_offsets);
        let sse_offsets = Arc::clone(&sse_offsets);
        let sse_push_tx = sse_push_tx.clone();
        let sse_connect_tx = sse_connect_tx.clone();
        let cancel = server_cancel.clone();
        tokio::spawn(async move {
            loop {
                let (mut sock, _) = tokio::select! {
                    _ = cancel.cancelled() => return,
                    res = listener.accept() => match res {
                        Ok(p) => p,
                        Err(_) => return,
                    }
                };
                let (items, catchup_offsets, sse_offsets, sse_push_tx, sse_connect_tx, cancel) = (
                    Arc::clone(&items),
                    Arc::clone(&catchup_offsets),
                    Arc::clone(&sse_offsets),
                    sse_push_tx.clone(),
                    sse_connect_tx.clone(),
                    cancel.clone(),
                );
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 2048];
                    while let Ok(n) = sock.read(&mut tmp).await {
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 16384 {
                            break;
                        }
                    }
                    let req = String::from_utf8_lossy(&buf);
                    let query = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .and_then(|t| t.split_once('?').map(|(_, q)| q))
                        .unwrap_or("");
                    let (mut is_sse, mut offset) = (false, "-1".to_string());
                    for pair in query.split('&') {
                        if let Some((k, v)) = pair.split_once('=') {
                            if k == "live" && v == "sse" {
                                is_sse = true;
                            } else if k == "offset" {
                                offset = v.to_string();
                            }
                        }
                    }
                    if is_sse {
                        let mut rx = sse_push_tx.subscribe();
                        sse_offsets.lock().push(offset);
                        let next_c = sse_connect_tx.borrow().saturating_add(1);
                        let _ok = sse_connect_tx.send(next_c).is_ok();
                        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\r\n:open\n\n";
                        if sock.write_all(head.as_bytes()).await.is_err()
                            || sock.flush().await.is_err()
                        {
                            return;
                        }
                        loop {
                            tokio::select! {
                                _ = cancel.cancelled() => return,
                                ev = rx.recv() => match ev {
                                    Ok(chunk) => {
                                        if sock.write_all(chunk.as_bytes()).await.is_err()
                                            || sock.flush().await.is_err()
                                        {
                                            return;
                                        }
                                    }
                                    Err(_) => return,
                                }
                            }
                        }
                    } else {
                        catchup_offsets.lock().push(offset.clone());
                        let snap = items.lock().clone();
                        let start = offset
                            .parse::<isize>()
                            .ok()
                            .map_or(0, |v| if v < 0 { 0 } else { v as usize });
                        let body = if start >= snap.len() {
                            Vec::new()
                        } else {
                            encode_items(&snap[start..])
                        };
                        let head = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nStream-Next-Offset: {:020}\r\nStream-Up-To-Date: true\r\nConnection: close\r\n\r\n",
                            body.len(),
                            snap.len()
                        );
                        if sock.write_all(head.as_bytes()).await.is_ok() && !body.is_empty() {
                            drop(sock.write_all(&body).await);
                        }
                        drop(sock.shutdown().await);
                    }
                });
            }
        })
    };

    let temp = tempfile::tempdir().unwrap();
    std::fs::write(
        temp.path().join("credentials.json"),
        json!({ "token": "cli_tok", "user": { "id": "u_live" } }).to_string(),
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
    let sync_port = Arc::new(LiveSseSyncPort {
        indexes: Mutex::new(BTreeMap::new()),
        imported: Mutex::new(Vec::new()),
        msg_imported_tx,
        import_calls_tx,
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
            "m_live".to_string(),
            30_000,
            ROOST_MAX_RESIDENT_ROOMS,
            ROOST_MAX_CONCURRENT_JOINS,
        )
        .unwrap()
        .with_hole_repair_limit(ROOST_MAX_HOLE_REPAIRS),
    );
    let root_cancel = CancellationToken::new();
    let gw = format!("{origin}/gw");
    let link = WorkspaceCloudLink::new(
        "ws_live",
        TokenSnapshot {
            token: SecretString::new("tok_live"),
            gateway_base_url: gw.clone(),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
        Arc::clone(&virtual_clock) as Arc<dyn ClockPort>,
        &root_cancel,
    );
    let rt = tokio::runtime::Handle::current();

    // 1. Clean initial boot checkpoints offset 00000000000000000001 and opens SSE #1.
    let (c1, rt1, l1, gw1) = (
        Arc::clone(&coord),
        rt.clone(),
        Arc::clone(&link),
        gw.clone(),
    );
    tokio::task::spawn_blocking(move || {
        c1.sync_session_for_read_blocking(
            &rt1,
            RoostReadSyncTarget {
                workspace_id: "ws_live",
                session_id: "s-sse-live",
                link: l1,
                gateway_base_url: &gw1,
            },
            5_000,
            30_000,
        )
    })
    .await
    .unwrap()
    .unwrap();
    wait_watch_at_least(&mut sse_connect_rx, 1, 30).await;
    wait_watch_at_least(&mut msg_imported_rx, 1, 30).await;

    // 2. Push unrepairable broken frame over SSE #1 -> triggers max=2 repairs, then keeps SSE #2 alive.
    items.lock().push(b"broken-child".to_vec());
    let broken_b64 = STANDARD.encode(encode_items(&[b"broken-child".to_vec()]));
    drop(sse_push_tx.send(format!(
        "event: data\ndata: {broken_b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"00000000000000000002\"}}\n\n"
    )));
    wait_watch_at_least(&mut sse_connect_rx, 2, 30).await;
    assert_eq!(
        coord.hole_repairs_triggered(),
        u64::from(ROOST_MAX_HOLE_REPAIRS)
    );
    assert_eq!(
        *catchup_offsets.lock(),
        vec!["-1".to_string(), "-1".to_string(), "-1".to_string()]
    );

    // 3. New healthy messages delivered immediately over open SSE #2 (0 reconnects, durable cursor kept clean).
    for (seq, raw) in [
        (3u32, b"normal-after-hole-1".to_vec()),
        (4u32, b"normal-after-hole-2".to_vec()),
    ] {
        items.lock().push(raw.clone());
        let b64 = STANDARD.encode(encode_items(&[raw]));
        drop(sse_push_tx.send(format!(
            "event: data\ndata: {b64}\n\nevent: control\ndata: {{\"streamNextOffset\":\"{seq:020}\"}}\n\n"
        )));
        wait_watch_at_least(&mut msg_imported_rx, seq, 30).await;
    }
    // Fence so control event `00000000000000000004` is strictly processed before step 4.
    let calls_before = *import_calls_rx.borrow();
    let init_b64 = STANDARD.encode(encode_items(&[b"init-msg".to_vec()]));
    drop(sse_push_tx.send(format!("event: data\ndata: {init_b64}\n\n")));
    wait_watch_at_least(&mut import_calls_rx, calls_before + 1, 30).await;

    assert_eq!(*sse_connect_rx.borrow(), 2);
    assert_eq!(
        *sse_offsets.lock(),
        vec![
            "00000000000000000001".to_string(),
            "00000000000000000002".to_string(),
        ]
    );
    assert_eq!(
        coord.hole_repairs_triggered(),
        u64::from(ROOST_MAX_HOLE_REPAIRS)
    );
    assert_eq!(
        *sync_port.imported.lock(),
        vec![
            b"init-msg".to_vec(),
            b"broken-child".to_vec(),
            b"normal-after-hole-1".to_vec(),
            b"normal-after-hole-2".to_vec(),
        ]
    );
    let key_live = roost_inbound_offset_key("ws_live:sh:s-sse-live");
    assert_eq!(
        sync_port
            .roost_read_sync_index(
                lody_ports::RoostSyncScope::Plaintext(&WorkspaceId("ws_live".to_string())),
                "s-sse-live",
                ROOST_INBOUND_OFFSET_INDEX_TABLE,
                &key_live,
            )
            .unwrap(),
        Some(b"00000000000000000001".to_vec())
    );

    // 4. Subsequent wakeup catchup pulls incrementally from offset 4 instead of full -1 replay.
    let (cw, rtw, lw, gww) = (coord, rt, link.clone(), gw);
    let wakeup_res = tokio::task::spawn_blocking(move || {
        cw.sync_session_for_read_blocking(
            &rtw,
            RoostReadSyncTarget {
                workspace_id: "ws_live",
                session_id: "s-sse-live",
                link: lw,
                gateway_base_url: &gww,
            },
            5_000,
            30_000,
        )
    })
    .await
    .unwrap();
    assert!(
        wakeup_res
            .expect_err("unresolved hole stays retryable")
            .disposition
            .is_retryable()
    );
    assert_eq!(
        catchup_offsets.lock().last().map(String::as_str),
        Some("00000000000000000004")
    );

    server_cancel.cancel();
    root_cancel.cancel();
    link.shutdown();
    srv.abort();
}

#[path = "roost_transport/wire_v2_upgrade.rs"]
mod wire_v2_upgrade;
