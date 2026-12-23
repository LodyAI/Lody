//! Daemons that read only Roost wire v1 skipped every v2 frame and still advanced their
//! inbound offset. The first start that reads v2 must download each stream again, once.

use super::*;
use lody_backend::cloud_config::CloudSessionConfig;
use lody_backend::cloud_link::{SecretString, TokenSnapshot, WorkspaceCloudLink};
use lody_backend::convex_client::ConvexAsyncClient;
use lody_backend::loro_streams::StreamsHttpClient;
use lody_backend::roost_transport::{RoostReadSyncTarget, RoostTransportCoordinator};
use lody_ports::BackendNetworkPolicy;
use sha2::{Digest as _, Sha256};
use tokio_util::sync::CancellationToken;

const WS: &str = "ws_wire_v2";
const SID: &str = "s-upgraded";
const STREAM_ID: &str = "ws_wire_v2:sh:s-upgraded";
const OFFSET_AFTER_V1: &str = "00000000000000000001";
const OFFSET_TAIL: &str = "00000000000000000002";

struct StreamState {
    catchup_offsets: Mutex<Vec<String>>,
    posted: Mutex<Vec<Vec<u8>>>,
    /// The page holding the v2 frame fails, so the process stops halfway through the download.
    tail_unavailable: AtomicBool,
}

struct UpgradeSyncPort {
    indexes: TestIndexMap,
    imported: Mutex<Vec<Vec<u8>>>,
    local_frames: Vec<Vec<u8>>,
}

impl DataPlaneSyncPort for UpgradeSyncPort {
    test_roost_port_base!("ws_wire_v2");

    fn roost_export_local_frames(
        &self,
        _: lody_ports::RoostSyncScope<'_>,
        _: &str,
        after_cursor: u64,
        _: usize,
    ) -> PortResult<RoostExportFramesBatch> {
        let start = usize::try_from(after_cursor).expect("cursor fits usize");
        Ok(RoostExportFramesBatch {
            frames: self.local_frames[start..].to_vec(),
            next_cursor: self.local_frames.len() as u64,
            has_more: false,
        })
    }

    fn roost_import_remote_frames(
        &self,
        _: lody_ports::RoostSyncScope<'_>,
        _: &str,
        frames: &[Vec<u8>],
    ) -> PortResult<RoostImportFramesOutcome> {
        let mut imported = self.imported.lock();
        let before = imported.len();
        for frame in frames {
            if !imported.contains(frame) {
                imported.push(frame.clone());
            }
        }
        let changed = imported.len() > before;
        Ok(RoostImportFramesOutcome {
            changed,
            remote_changes_applied: changed,
            has_pending_dependencies: false,
            latest_cursor: imported.len() as u64,
        })
    }
}

async fn stream_get(
    State(st): State<Arc<StreamState>>,
    Query(q): Query<RoostTestStreamQuery>,
) -> Result<(HeaderMap, Vec<u8>), StatusCode> {
    if q.live.as_deref() == Some("sse") {
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::CONTENT_TYPE,
            axum::http::HeaderValue::from_static("text/event-stream"),
        );
        return Ok((headers, b":keepalive\n\n".to_vec()));
    }
    let offset = q.offset.unwrap_or_else(|| "-1".to_string());
    st.catchup_offsets.lock().push(offset.clone());
    let (frames, next, up_to_date) = match offset.as_str() {
        "-1" => (vec![b"v1-frame".to_vec()], OFFSET_AFTER_V1, false),
        OFFSET_AFTER_V1 if st.tail_unavailable.load(Ordering::SeqCst) => {
            return Err(StatusCode::INTERNAL_SERVER_ERROR);
        }
        OFFSET_AFTER_V1 => (vec![b"v2-frame".to_vec()], OFFSET_TAIL, true),
        _ => (Vec::new(), OFFSET_TAIL, true),
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        "stream-next-offset",
        axum::http::HeaderValue::from_static(next),
    );
    if up_to_date {
        headers.insert(
            "stream-up-to-date",
            axum::http::HeaderValue::from_static("true"),
        );
    }
    Ok((headers, encode_items(&frames)))
}

async fn stream_post(State(st): State<Arc<StreamState>>, body: Bytes) -> StatusCode {
    st.posted.lock().extend(decode_items(&body));
    StatusCode::OK
}

/// One daemon lifetime: a fresh coordinator over the same persisted indexes.
async fn run_daemon_once(
    origin: &str,
    state_dir: &std::path::Path,
    port: &Arc<UpgradeSyncPort>,
    push_local: bool,
) -> PortResult<()> {
    let env = CloudEnvConfig {
        is_cloud_platform: true,
        auth_url: Some(origin.to_string()),
        auth_site_url: Some(origin.to_string()),
        server_url: Some(origin.to_string()),
        loro_streams_ws_enabled: false,
        https_proxy: None,
        no_proxy: Vec::new(),
    };
    let network = BackendNetworkPolicy::default();
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000)) as Arc<dyn ClockPort>;
    let coord = Arc::new(
        RoostTransportCoordinator::with_limits(
            Arc::clone(port) as Arc<dyn DataPlaneSyncPort>,
            Arc::clone(&clock),
            Arc::new(|_, _| {}),
            Arc::new(NoopPushSink),
            StreamsHttpClient::new(&network).unwrap(),
            &network,
            Arc::new(
                ConvexAsyncClient::new(CloudSessionConfig::resolve(&env, state_dir).unwrap())
                    .unwrap(),
            ),
            "m_wire_v2".to_string(),
            5_000,
            4,
            2,
        )
        .unwrap(),
    );
    let root_cancel = CancellationToken::new();
    let gateway = format!("{origin}/gw");
    let link = WorkspaceCloudLink::new(
        WS,
        TokenSnapshot {
            token: SecretString::new("tok_wire_v2"),
            gateway_base_url: gateway.clone(),
            generation: 1,
            exp_ms: 1_760_003_600_000,
        },
        clock,
        &root_cancel,
    );
    let rt = tokio::runtime::Handle::current();
    let sync_coord = Arc::clone(&coord);
    let sync_link = Arc::clone(&link);
    let result = tokio::task::spawn_blocking(move || {
        sync_coord.sync_session_for_read_blocking(
            &rt,
            RoostReadSyncTarget {
                workspace_id: WS,
                session_id: SID,
                link: sync_link,
                gateway_base_url: &gateway,
            },
            5_000,
            5_000,
        )
    })
    .await
    .unwrap();
    if push_local {
        coord
            .push_session_now(WS, SID, Some(Arc::clone(&link)))
            .await;
    }
    root_cancel.cancel();
    link.shutdown();
    result
}

#[tokio::test(flavor = "current_thread")]
async fn upgraded_daemon_downloads_a_stream_once_more_and_survives_a_crash_halfway() {
    let state = Arc::new(StreamState {
        catchup_offsets: Mutex::new(Vec::new()),
        posted: Mutex::new(Vec::new()),
        tail_unavailable: AtomicBool::new(true),
    });
    let app = Router::new()
        .route("/gw/ds/lody/{stream_id}", get(stream_get).post(stream_post))
        .with_state(Arc::clone(&state));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        drop(axum::serve(listener, app).await);
    });
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("credentials.json"),
        json!({ "token": "cli_tok", "user": { "id": "u_wire_v2" } }).to_string(),
    )
    .unwrap();

    // What a v1-only daemon left behind: it consumed the stream to its tail, stored only the
    // v1 frame, and still has one local frame to upload.
    let v1_reader_key =
        Sha256::digest(format!("lody-streams-explicit-v1\0lody\0{STREAM_ID}"))[..16].to_vec();
    let v1_reader_slot = (
        SID.to_string(),
        ROOST_INBOUND_OFFSET_INDEX_TABLE.to_string(),
        v1_reader_key,
    );
    let outbound_slot = (
        SID.to_string(),
        ROOST_OUTBOUND_CURSOR_INDEX_TABLE.to_string(),
        roost_outbound_cursor_key(STREAM_ID).to_vec(),
    );
    let port = Arc::new(UpgradeSyncPort {
        indexes: Mutex::new(BTreeMap::from([
            (v1_reader_slot.clone(), OFFSET_TAIL.as_bytes().to_vec()),
            (outbound_slot.clone(), b"1".to_vec()),
        ])),
        imported: Mutex::new(vec![b"v1-frame".to_vec()]),
        local_frames: vec![b"local-sent".to_vec(), b"local-unsent".to_vec()],
    });
    let inbound_offset = || {
        port.roost_read_sync_index(
            lody_ports::RoostSyncScope::Plaintext(&WorkspaceId(WS.to_string())),
            SID,
            ROOST_INBOUND_OFFSET_INDEX_TABLE,
            &roost_inbound_offset_key(STREAM_ID),
        )
        .unwrap()
    };

    // First start after the upgrade: the download restarts, then stops halfway.
    // The read reports success once its wait runs out, so the requests and the offset decide.
    drop(run_daemon_once(&origin, dir.path(), &port, false).await);
    let first_start = std::mem::take(&mut *state.catchup_offsets.lock());
    assert_eq!(
        first_start.first().map(String::as_str),
        Some("-1"),
        "an offset written by a v1-only daemon does not prove that the history arrived"
    );
    assert_eq!(
        first_start.get(1).map(String::as_str),
        Some(OFFSET_AFTER_V1)
    );
    assert_eq!(inbound_offset(), Some(OFFSET_AFTER_V1.as_bytes().to_vec()));

    // Second start: continues where it stopped, recovers the skipped frame, and uploads only
    // the local frame that was still unsent.
    state.tail_unavailable.store(false, Ordering::SeqCst);
    run_daemon_once(&origin, dir.path(), &port, true)
        .await
        .unwrap();
    let second_start = std::mem::take(&mut *state.catchup_offsets.lock());
    assert_eq!(
        second_start.first().map(String::as_str),
        Some(OFFSET_AFTER_V1)
    );
    assert!(!second_start.iter().any(|offset| offset == "-1"));
    assert_eq!(
        *port.imported.lock(),
        vec![b"v1-frame".to_vec(), b"v2-frame".to_vec()]
    );
    assert_eq!(inbound_offset(), Some(OFFSET_TAIL.as_bytes().to_vec()));
    assert_eq!(*state.posted.lock(), vec![b"local-unsent".to_vec()]);
    assert_eq!(
        port.indexes.lock().get(&outbound_slot).cloned(),
        Some(b"2".to_vec())
    );

    // Later starts do not download the stream again.
    run_daemon_once(&origin, dir.path(), &port, false)
        .await
        .unwrap();
    let third_start = std::mem::take(&mut *state.catchup_offsets.lock());
    assert_eq!(third_start.first().map(String::as_str), Some(OFFSET_TAIL));
    assert!(!third_start.iter().any(|offset| offset == "-1"));

    // A v1-only daemon started again on this directory resumes from its own offset, so what it
    // skips stays below the tail this version recorded.
    assert_eq!(
        port.indexes.lock().get(&v1_reader_slot).cloned(),
        Some(OFFSET_TAIL.as_bytes().to_vec())
    );
    server.abort();
}
