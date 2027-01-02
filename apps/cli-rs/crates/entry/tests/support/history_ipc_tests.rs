#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use axum::Router;
use axum::extract::State;
use axum::http::HeaderValue;
use axum::routing::post;
use lody_app::{SessionHistoryReadResult, SessionHistoryWriteResult};
use parking_lot::Mutex;
use serde_json::json;
use std::collections::BTreeMap;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

struct StubHistoryRpc {
    subs: Mutex<BTreeMap<String, (String, SessionHistorySubscriptionSink)>>,
    initial_frames: usize,
}

impl StubHistoryRpc {
    fn new(initial_frames: usize) -> Self {
        Self {
            subs: Mutex::new(BTreeMap::new()),
            initial_frames,
        }
    }

    fn publish(&self, session_id: &str, revision: u64) {
        let targets: Vec<(String, SessionHistorySubscriptionSink)> = {
            let subs = self.subs.lock();
            subs.iter()
                .filter(|(_, (sid, _))| sid == session_id)
                .map(|(id, (_, sink))| (id.clone(), Arc::clone(sink)))
                .collect()
        };
        for (sub_id, sink) in targets {
            sink(json!({
                "type": "session/history-subscription_response",
                "sessionId": session_id,
                "subscriptionId": sub_id,
                "event": "publication",
                "publication": {
                    "checkpoint": format!("gen:test:rev:{revision}"),
                    "revision": revision,
                },
            }));
        }
    }
}

impl SessionHistoryRpcPort for StubHistoryRpc {
    fn read_history(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        _query: &Value,
    ) -> lody_app::PortResult<SessionHistoryReadResult> {
        Ok(SessionHistoryReadResult {
            result: json!({}),
            history_revision: 0,
            history_count: 0,
            history_change: None,
            page_turns: None,
        })
    }

    fn write_history(
        &self,
        _workspace_id: &WorkspaceId,
        _session_id: &SessionId,
        operation: &str,
        _payload: &Value,
    ) -> lody_app::PortResult<SessionHistoryWriteResult> {
        Ok(SessionHistoryWriteResult {
            operation: operation.to_string(),
            result: Some(json!(true)),
            history_revision: 1,
            history_count: 1,
            history_change: json!({ "kind": "changed", "ids": [] }),
        })
    }

    fn open_subscription(
        &self,
        _workspace_id: &WorkspaceId,
        session_id: &SessionId,
        subscription_id: &str,
        sink: SessionHistorySubscriptionSink,
    ) -> lody_app::PortResult<()> {
        self.subs.lock().insert(
            subscription_id.to_string(),
            (session_id.0.clone(), Arc::clone(&sink)),
        );
        for rev in 1..=self.initial_frames {
            sink(json!({
                "type": "session/history-subscription_response",
                "sessionId": session_id.0,
                "subscriptionId": subscription_id,
                "event": "publication",
                "publication": {
                    "checkpoint": format!("gen:test:rev:{rev}"),
                    "revision": rev,
                },
            }));
        }
        Ok(())
    }

    fn close_subscription(
        &self,
        session_id: &SessionId,
        subscription_id: &str,
    ) -> lody_app::PortResult<bool> {
        let removed = self.subs.lock().remove(subscription_id);
        if let Some((_, sink)) = removed {
            sink(json!({
                "type": "session/history-subscription_response",
                "sessionId": session_id.0,
                "subscriptionId": subscription_id,
                "event": "closed",
            }));
            return Ok(true);
        }
        Ok(false)
    }

    fn unregister_subscription_if_sink_matches(
        &self,
        _session_id: &SessionId,
        subscription_id: &str,
        sink: &SessionHistorySubscriptionSink,
    ) -> lody_app::PortResult<bool> {
        let mut subs = self.subs.lock();
        if subs
            .get(subscription_id)
            .is_some_and(|(_, existing)| Arc::ptr_eq(existing, sink))
        {
            subs.remove(subscription_id);
            return Ok(true);
        }
        Ok(false)
    }

    fn active_subscription_count(&self) -> usize {
        self.subs.lock().len()
    }
}

fn ndjson_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::ACCEPT,
        HeaderValue::from_static("application/x-ndjson"),
    );
    headers
}

async fn next_body_text(
    stream: &mut (impl futures_core::Stream<Item = Result<axum::body::Bytes, axum::Error>> + Unpin),
) -> Option<String> {
    let item = std::future::poll_fn(|cx| Pin::new(&mut *stream).poll_next(cx)).await?;
    let bytes = item.expect("body chunk ok");
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test]
async fn repeated_open_close_and_abrupt_stream_drop_leave_zero_subs() {
    let rpc = Arc::new(StubHistoryRpc::new(1));
    let rpc_port: Arc<dyn SessionHistoryRpcPort> =
        Arc::clone(&rpc) as Arc<dyn SessionHistoryRpcPort>;
    let shutdown = CancellationToken::new();
    let headers = ndjson_headers();
    let ws = WorkspaceId("ws-1".to_string());
    let sid = SessionId("sess-1".to_string());

    // 1. Repeated open + explicit close leaves 0 active subscriptions.
    for idx in 0..8 {
        let sub_id = format!("sub-close-{idx}");
        let resp = handle_session_history_subscription_with_rpc(
            Some(Arc::clone(&rpc_port)),
            &shutdown,
            &headers,
            ws.clone(),
            sid.clone(),
            &json!({ "subscription": { "action": "open", "id": sub_id } }),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(rpc.active_subscription_count(), 1);

        let mut stream = resp.into_body().into_data_stream();
        let first = next_body_text(&mut stream)
            .await
            .expect("initial publication");
        assert!(first.contains("\"event\":\"publication\""));

        let close_resp = handle_session_history_subscription_with_rpc(
            Some(Arc::clone(&rpc_port)),
            &shutdown,
            &headers,
            ws.clone(),
            sid.clone(),
            &json!({ "subscription": { "action": "close", "id": sub_id } }),
        )
        .await;
        assert_eq!(close_resp.status(), StatusCode::OK);
        assert_eq!(rpc.active_subscription_count(), 0);

        let mut collected = String::new();
        while let Some(chunk) = next_body_text(&mut stream).await {
            collected.push_str(&chunk);
        }
        assert!(collected.contains("\"event\":\"closed\""));
        assert!(collected.contains("\"kind\":\"complete\""));
        drop(stream);
        assert_eq!(rpc.active_subscription_count(), 0);
    }

    // 2. Abruptly dropping the HTTP response stream without calling close unregisters immediately.
    for idx in 0..8 {
        let sub_id = format!("sub-drop-{idx}");
        let resp = handle_session_history_subscription_with_rpc(
            Some(Arc::clone(&rpc_port)),
            &shutdown,
            &headers,
            ws.clone(),
            sid.clone(),
            &json!({ "subscription": { "action": "open", "id": sub_id } }),
        )
        .await;
        assert_eq!(rpc.active_subscription_count(), 1);

        let mut stream = resp.into_body().into_data_stream();
        let _ = next_body_text(&mut stream)
            .await
            .expect("initial publication");
        drop(stream);

        assert_eq!(
            rpc.active_subscription_count(),
            0,
            "dropping stream must immediately unregister subscription"
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn real_uds_http_disconnect_immediately_unregisters_subscription() {
    #[derive(Clone)]
    struct TestRouterState {
        rpc: Arc<StubHistoryRpc>,
        shutdown: CancellationToken,
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let sock_path = dir.path().join("hist.sock");
    let listener = UnixListener::bind(&sock_path).expect("bind uds");
    let rpc = Arc::new(StubHistoryRpc::new(1));
    let shutdown = CancellationToken::new();
    let state = TestRouterState {
        rpc: Arc::clone(&rpc),
        shutdown: shutdown.clone(),
    };

    let app = Router::new()
        .route(
            "/sub",
            post(
                |State(st): State<TestRouterState>,
                 headers: HeaderMap,
                 axum::Json(body): axum::Json<Value>| async move {
                    handle_session_history_subscription_with_rpc(
                        Some(Arc::clone(&st.rpc) as Arc<dyn SessionHistoryRpcPort>),
                        &st.shutdown,
                        &headers,
                        WorkspaceId("ws-uds".to_string()),
                        SessionId("sess-uds".to_string()),
                        &body,
                    )
                    .await
                },
            ),
        )
        .with_state(state);

    let server_shutdown = shutdown.clone();
    let server_task = tokio::spawn(async move {
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                server_shutdown.cancelled().await;
            })
            .await
            .expect("serve uds");
    });

    let mut client = UnixStream::connect(&sock_path).await.expect("connect uds");
    let body = r#"{"subscription":{"action":"open","id":"sub-uds-1"}}"#;
    let req = format!(
        "POST /sub HTTP/1.1\r\nHost: localhost\r\nAccept: application/x-ndjson\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
        body.len(),
        body
    );
    client.write_all(req.as_bytes()).await.expect("write req");

    let mut reader = BufReader::new(client);
    let mut line = String::new();
    loop {
        line.clear();
        let n = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            reader.read_line(&mut line),
        )
        .await
        .expect("read header/body timeout")
        .expect("read line ok");
        assert!(n > 0, "unexpected EOF before initial publication");
        if line.contains("\"event\":\"publication\"") {
            break;
        }
    }
    assert_eq!(rpc.active_subscription_count(), 1);

    // Crash / abruptly drop client socket without sending close.
    drop(reader);

    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while rpc.active_subscription_count() > 0 {
            tokio::task::yield_now().await;
            rpc.publish("sess-uds", 99);
        }
    })
    .await
    .expect("subscription remained registered after UDS client disconnect");
    assert_eq!(rpc.active_subscription_count(), 0);

    shutdown.cancel();
    tokio::time::timeout(std::time::Duration::from_secs(2), server_task)
        .await
        .expect("server shutdown timeout")
        .expect("server join");
}

#[tokio::test]
async fn large_initial_snapshot_batch_opens_without_self_deadlock() {
    let initial_count = HISTORY_SUB_CHANNEL_CAPACITY * 4;
    let rpc = Arc::new(StubHistoryRpc::new(initial_count));
    let rpc_port: Arc<dyn SessionHistoryRpcPort> =
        Arc::clone(&rpc) as Arc<dyn SessionHistoryRpcPort>;
    let shutdown = CancellationToken::new();
    let headers = ndjson_headers();
    let ws = WorkspaceId("ws-init".to_string());
    let sid = SessionId("sess-init".to_string());

    let resp = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        handle_session_history_subscription_with_rpc(
            Some(rpc_port),
            &shutdown,
            &headers,
            ws,
            sid.clone(),
            &json!({ "subscription": { "action": "open", "id": "sub-large-init" } }),
        ),
    )
    .await
    .expect("open_subscription with large initial batch must not self-deadlock");
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(rpc.active_subscription_count(), 1);

    rpc.publish("sess-init", 5000);
    let _ = rpc
        .close_subscription(&sid, "sub-large-init")
        .expect("close sub");

    let mut stream = resp.into_body().into_data_stream();
    let mut all = String::new();
    while let Some(chunk) = next_body_text(&mut stream).await {
        all.push_str(&chunk);
    }
    let pub_count = all
        .lines()
        .filter(|l| l.contains("\"event\":\"publication\""))
        .count();
    assert_eq!(pub_count, initial_count + 1);
    assert!(all.contains("\"revision\":5000"));
    assert!(all.contains("\"event\":\"closed\""));
    assert_eq!(rpc.active_subscription_count(), 0);
}

#[tokio::test]
async fn slow_consumer_on_incremental_stream_triggers_observable_disconnect_and_cleanup() {
    let rpc = Arc::new(StubHistoryRpc::new(1));
    let rpc_port: Arc<dyn SessionHistoryRpcPort> =
        Arc::clone(&rpc) as Arc<dyn SessionHistoryRpcPort>;
    let shutdown = CancellationToken::new();
    let headers = ndjson_headers();
    let ws = WorkspaceId("ws-slow".to_string());
    let sid = SessionId("sess-slow".to_string());

    let resp = handle_session_history_subscription_with_rpc(
        Some(rpc_port),
        &shutdown,
        &headers,
        ws,
        sid,
        &json!({ "subscription": { "action": "open", "id": "sub-slow" } }),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let mut stream = resp.into_body().into_data_stream();

    let initial = next_body_text(&mut stream).await.expect("initial frame");
    assert!(initial.contains("\"revision\":1"));

    for rev in 2..=(HISTORY_SUB_CHANNEL_CAPACITY as u64 + 32) {
        rpc.publish("sess-slow", rev);
    }

    assert_eq!(
        rpc.active_subscription_count(),
        0,
        "slow consumer overflow must unregister subscription from global map"
    );

    let mut tail = String::new();
    while let Some(chunk) = next_body_text(&mut stream).await {
        tail.push_str(&chunk);
    }
    assert!(
        tail.contains("history_subscription_slow_consumer"),
        "slow consumer must receive explicit closed error frame before stream ends: {tail}"
    );
    assert!(tail.contains("\"kind\":\"complete\""));
}

#[tokio::test]
async fn daemon_shutdown_cancels_child_token_and_closes_active_stream_cleanly() {
    let rpc = Arc::new(StubHistoryRpc::new(1));
    let rpc_port: Arc<dyn SessionHistoryRpcPort> =
        Arc::clone(&rpc) as Arc<dyn SessionHistoryRpcPort>;
    let shutdown = CancellationToken::new();
    let headers = ndjson_headers();

    let resp = handle_session_history_subscription_with_rpc(
        Some(rpc_port),
        &shutdown,
        &headers,
        WorkspaceId("ws-sd".to_string()),
        SessionId("sess-sd".to_string()),
        &json!({ "subscription": { "action": "open", "id": "sub-sd" } }),
    )
    .await;
    let mut stream = resp.into_body().into_data_stream();
    let _ = next_body_text(&mut stream)
        .await
        .expect("initial publication");
    assert_eq!(rpc.active_subscription_count(), 1);

    shutdown.cancel();
    let mut tail = String::new();
    while let Some(chunk) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        next_body_text(&mut stream),
    )
    .await
    .expect("shutdown stream close timeout")
    {
        tail.push_str(&chunk);
    }
    assert!(tail.contains("\"event\":\"closed\""));
    assert!(tail.contains("\"kind\":\"complete\""));
    assert_eq!(rpc.active_subscription_count(), 0);
}
