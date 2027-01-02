#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::*;
use crate::desktop_workspace::DesktopEvent;
use crate::desktop_workspace::test_support::{
    StubControlBackend, TestAccess, spawn_duplex_repo_server, test_server_profile,
};
use crate::e2ee::ClientE2eeEngine;
use crate::host_bridge::ClientHostBridge;
use crate::port::{ClientStartConfig, LodyClientPort};
use async_trait::async_trait;
use lody_core::{LodyControlBackend, ServerId, ServerProfile};
use lody_ports::VirtualClock;
use loro_repo_client::loro_repo_types::{
    ClientRequest, EngineIdentity, RpcResult, ServerMessage, TxId,
};
use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

const OBS_1: &str = "11111111-1111-4111-8111-111111111111";

fn dev_id() -> String {
    "b".repeat(64)
}

#[derive(Default)]
struct FakeHttpState {
    calls: Vec<String>,
    ensure_results: VecDeque<PortResult<()>>,
    tail_results: VecDeque<PortResult<String>>,
    append_results: VecDeque<PortResult<()>>,
    read_results: VecDeque<PortResult<(String, Vec<u8>)>>,
    default_ensure_err: Option<PortError>,
    default_append_err: Option<PortError>,
    default_read_err: Option<PortError>,
}

struct FakeHttp {
    state: Mutex<FakeHttpState>,
    read_wait: Notify,
    read_calls_tx: tokio::sync::watch::Sender<usize>,
    append_calls_tx: tokio::sync::watch::Sender<usize>,
    tail_calls_tx: tokio::sync::watch::Sender<usize>,
    stall_ensure: AtomicBool,
    stall_tail: AtomicBool,
    tail_release_tx: tokio::sync::watch::Sender<bool>,
    stall_append: AtomicBool,
    stall_wait: Notify,
    appended: Mutex<Vec<(String, String, Value)>>,
}

impl FakeHttp {
    fn new() -> Self {
        Self {
            state: Mutex::new(FakeHttpState::default()),
            read_wait: Notify::new(),
            read_calls_tx: tokio::sync::watch::channel(0).0,
            append_calls_tx: tokio::sync::watch::channel(0).0,
            tail_calls_tx: tokio::sync::watch::channel(0).0,
            stall_ensure: AtomicBool::new(false),
            stall_tail: AtomicBool::new(false),
            tail_release_tx: tokio::sync::watch::channel(false).0,
            stall_append: AtomicBool::new(false),
            stall_wait: Notify::new(),
            appended: Mutex::new(Vec::new()),
        }
    }
}

async fn wait_for_count(tx: &tokio::sync::watch::Sender<usize>, target: usize) {
    let mut rx = tx.subscribe();
    drop(rx.wait_for(|&count| count >= target).await);
}

impl RpcStreamsHttp for FakeHttp {
    fn ensure<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
    ) -> lody_ports::RpcStreamsHttpFuture<'a, ()> {
        Box::pin(async move {
            if self.stall_ensure.load(Ordering::Relaxed) {
                self.stall_wait.notified().await;
                return Err(PortError::new(PortErrorKind::Timeout, "stalled"));
            }
            let mut st = self.state.lock();
            st.calls.push(format!("ensure:{token}:{url}"));
            st.ensure_results
                .pop_front()
                .unwrap_or_else(|| st.default_ensure_err.clone().map_or(Ok(()), Err))
        })
    }
    fn tail<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
    ) -> lody_ports::RpcStreamsHttpFuture<'a, String> {
        Box::pin(async move {
            let queued = {
                let mut st = self.state.lock();
                st.calls.push(format!("tail:{token}:{url}"));
                st.tail_results.pop_front()
            };
            self.tail_calls_tx.send_modify(|n| *n += 1);
            if self.stall_tail.load(Ordering::Relaxed) {
                let mut rx = self.tail_release_tx.subscribe();
                drop(rx.wait_for(|&released| released).await);
            }
            queued.unwrap_or_else(|| Ok("0".to_owned()))
        })
    }
    fn append<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
        body: Vec<u8>,
    ) -> lody_ports::RpcStreamsHttpFuture<'a, ()> {
        Box::pin(async move {
            if self.stall_append.load(Ordering::Relaxed) {
                self.stall_wait.notified().await;
                return Err(PortError::new(PortErrorKind::Timeout, "stalled"));
            }
            let res = {
                let mut st = self.state.lock();
                st.calls.push(format!("append:{token}:{url}"));
                st.append_results
                    .pop_front()
                    .unwrap_or_else(|| st.default_append_err.clone().map_or(Ok(()), Err))
            };
            if res.is_ok()
                && let Ok(val) = serde_json::from_slice::<Value>(&body)
            {
                self.appended
                    .lock()
                    .push((url.to_owned(), token.to_owned(), val));
            }
            self.append_calls_tx.send_modify(|n| *n += 1);
            res
        })
    }
    fn read<'a>(
        &'a self,
        url: &'a str,
        token: &'a str,
        offset: &'a str,
    ) -> lody_ports::RpcStreamsHttpFuture<'a, (String, Vec<u8>)> {
        Box::pin(async move {
            let queued = {
                let mut st = self.state.lock();
                st.calls.push(format!("read:{token}:{offset}:{url}"));
                st.read_results
                    .pop_front()
                    .or_else(|| st.default_read_err.clone().map(Err))
            };
            self.read_calls_tx.send_modify(|n| *n += 1);
            match queued {
                Some(res) => res,
                None => {
                    self.read_wait.notified().await;
                    Err(PortError::new(PortErrorKind::Unavailable, "parked"))
                }
            }
        })
    }
}

struct FakeBridge {
    http: Arc<FakeHttp>,
    host_token: Mutex<Option<String>>,
    auth_token_gate_once: AtomicBool,
    auth_token_entered: Arc<Notify>,
    auth_token_release: Arc<Notify>,
}

#[async_trait]
impl ClientHostBridge for FakeBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        let token = self.host_token.lock().clone();
        if self.auth_token_gate_once.swap(false, Ordering::AcqRel) {
            self.auth_token_entered.notify_one();
            self.auth_token_release.notified().await;
        }
        Ok(token)
    }
    fn rpc_streams_http(&self) -> Option<Arc<dyn RpcStreamsHttp>> {
        Some(Arc::clone(&self.http) as Arc<dyn RpcStreamsHttp>)
    }
}

struct FakeBackend {
    inner: StubControlBackend,
    plain_token: Mutex<String>,
    plain_host_calls: Mutex<Vec<String>>,
    plain_direct_calls: AtomicU64,
}

#[async_trait]
impl lody_core::StreamsTokenPort for FakeBackend {
    async fn mint_streams_sync_token(
        &self,
        _ws: &WorkspaceId,
    ) -> PortResult<lody_ports::StreamsSyncToken> {
        self.plain_direct_calls.fetch_add(1, Ordering::Relaxed);
        Ok(lody_ports::StreamsSyncToken {
            token: self.plain_token.lock().clone(),
            sync_url: "https://streams.example".to_owned(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: 1_760_000_600_000,
        })
    }
    async fn mint_streams_sync_token_with_host_auth(
        &self,
        _ws: &WorkspaceId,
        host_auth_token: &str,
    ) -> PortResult<lody_ports::StreamsSyncToken> {
        self.plain_host_calls
            .lock()
            .push(host_auth_token.to_owned());
        let token = if host_auth_token == "acct-1-bearer" {
            "acct-1-stale-token".to_owned()
        } else {
            self.plain_token.lock().clone()
        };
        Ok(lody_ports::StreamsSyncToken {
            token,
            sync_url: String::new(),
            shard_host_suffix: None,
            route_candidates: Vec::new(),
            expires_at_epoch_ms: 1_760_000_600_000,
        })
    }
}

impl LodyControlBackend for FakeBackend {
    fn profile(&self) -> &ServerProfile {
        self.inner.profile()
    }
    fn auth_and_access(&self) -> &dyn lody_core::AuthAndAccessPort {
        self.inner.auth_and_access()
    }
    fn streams_tokens(&self) -> &dyn lody_core::StreamsTokenPort {
        self
    }
}

struct FakeE2ee {
    mode: Mutex<WorkspaceSecurityMode>,
    token_seq: AtomicU64,
    rejected_tokens: Mutex<Vec<Option<String>>>,
    upgrade_halted: AtomicBool,
    halt_after_first_check: AtomicBool,
    halt_checks: AtomicU64,
    feature_pages: Mutex<Vec<String>>,
    accepted_pages: Mutex<Vec<String>>,
    access_lost: AtomicBool,
    content_token_err: Mutex<Option<PortError>>,
    content_token_override: Mutex<Option<Value>>,
    prepare_dispatch_calls: AtomicU64,
    unlocked: AtomicBool,
    has_reader: AtomicBool,
    readers_closed_tx: tokio::sync::broadcast::Sender<WorkspaceId>,
}

impl FakeE2ee {
    fn new(mode: WorkspaceSecurityMode) -> Self {
        Self {
            mode: Mutex::new(mode),
            token_seq: AtomicU64::new(0),
            rejected_tokens: Mutex::new(Vec::new()),
            upgrade_halted: AtomicBool::new(false),
            halt_after_first_check: AtomicBool::new(false),
            halt_checks: AtomicU64::new(0),
            feature_pages: Mutex::new(vec!["aa".to_owned()]),
            accepted_pages: Mutex::new(Vec::new()),
            access_lost: AtomicBool::new(false),
            content_token_err: Mutex::new(None),
            content_token_override: Mutex::new(None),
            prepare_dispatch_calls: AtomicU64::new(0),
            unlocked: AtomicBool::new(true),
            has_reader: AtomicBool::new(true),
            readers_closed_tx: tokio::sync::broadcast::channel(16).0,
        }
    }
}

#[async_trait]
impl ClientE2eeEngine for FakeE2ee {
    fn has_open_desktop_reader(&self, _ws: &WorkspaceId) -> bool {
        self.has_reader.load(Ordering::Relaxed)
    }
    fn subscribe_desktop_readers_closed(
        &self,
    ) -> Option<tokio::sync::broadcast::Receiver<WorkspaceId>> {
        Some(self.readers_closed_tx.subscribe())
    }
    fn is_workspace_unlocked(&self, _ws: &WorkspaceId) -> bool {
        self.unlocked.load(Ordering::Relaxed)
    }
    fn pinned_mode(&self, _ws: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        Some(self.mode.lock().clone())
    }
    fn verify_and_pin_mode(
        &self,
        _ws: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        *self.mode.lock() = next_mode.clone();
        Ok(())
    }
    async fn seal_outbound_bytes(&self, _ws: &WorkspaceId, p: &[u8]) -> PortResult<Vec<u8>> {
        Ok(p.to_vec())
    }
    async fn open_inbound_bytes(&self, _ws: &WorkspaceId, p: &[u8]) -> PortResult<Vec<u8>> {
        Ok(p.to_vec())
    }
    async fn execute_e2ee_command(
        &self,
        _ws: &WorkspaceId,
        action: &str,
        payload: Value,
    ) -> PortResult<ClientReply> {
        let data = match action {
            "desktop_status" => json!({ "deviceId": dev_id() }),
            "desktop_upgrade_halt" => {
                let count = self.halt_checks.fetch_add(1, Ordering::Relaxed);
                let halted = self.upgrade_halted.load(Ordering::Relaxed)
                    || (self.halt_after_first_check.load(Ordering::Relaxed) && count >= 1);
                json!({ "upgradeRequiredAt": if halted { json!(1234) } else { Value::Null } })
            }
            "desktop_content_streams_token" => {
                if self.access_lost.load(Ordering::Relaxed) {
                    return Err(PortError::with_code(
                        lody_ports::ErrorCode::E2eeDeviceRevoked,
                        "e2ee_device_revoked",
                    ));
                }
                if let Some(err) = self.content_token_err.lock().clone() {
                    return Err(err);
                }
                let rejected = payload
                    .get("rejectedToken")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                self.rejected_tokens.lock().push(rejected);
                if let Some(val) = self.content_token_override.lock().clone() {
                    val
                } else {
                    let n = self.token_seq.fetch_add(1, Ordering::Relaxed) + 1;
                    json!({
                        "token": format!("rpc-tok-{n}"),
                        "bucketId": LODY_E2EE_STREAMS_BUCKET_ID,
                        "gatewayBaseUrl": "https://streams.example",
                        "expiresIn": 300
                    })
                }
            }
            "desktop_prepare_dispatch" => {
                self.prepare_dispatch_calls.fetch_add(1, Ordering::Relaxed);
                json!({
                    "requestId": "req-disp-1",
                    "frameHex": "deadbeef",
                    "requesterDeviceId": dev_id(),
                })
            }
            "desktop_accept_dispatch_response" => {
                let frame = payload["frameHex"].as_str().unwrap_or("");
                if frame == "ack-frame" {
                    json!({ "type": "session/dispatch-turn_response", "accepted": true, "disposition": "accepted" })
                } else {
                    Value::Null
                }
            }
            "desktop_prepare_feature_rpc" => {
                let frames = self.feature_pages.lock().clone();
                let req_id = payload["input"]["requestId"].as_str().unwrap_or("");
                let machine_id = payload["input"]["request"]["machineId"]
                    .as_str()
                    .unwrap_or("");
                json!({
                    "requestId": req_id,
                    "targetMachineId": machine_id,
                    "requesterDevice": "c".repeat(64),
                    "requesterDeviceId": dev_id(),
                    "frames": frames,
                })
            }
            "desktop_accept_feature_rpc_response" => {
                let frame = payload["frameHex"].as_str().unwrap_or("").to_owned();
                let mut seen = self.accepted_pages.lock();
                seen.push(frame);
                if seen.len() >= 2 && seen[0] == "page-1" && seen[1] == "page-2" {
                    json!({ "response": { "ok": true, "result": { "pong": true } } })
                } else {
                    json!({ "response": Value::Null })
                }
            }
            other => return Err(PortError::capability_unavailable(other)),
        };
        Ok(ClientReply::Json {
            schema_version: 1,
            data,
        })
    }
}

struct RpcHarness {
    http: Arc<FakeHttp>,
    bridge: Arc<FakeBridge>,
    backend: Arc<FakeBackend>,
    e2ee: Arc<FakeE2ee>,
    runtime: Arc<LodyClientRuntime>,
    profile: ServerProfile,
    dir: std::path::PathBuf,
    ws: WorkspaceId,
    _server: JoinHandle<()>,
}

impl RpcHarness {
    async fn start(ws_id: &str, mode: WorkspaceSecurityMode) -> Self {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("lody-rpc-test-{}-{id}", std::process::id()));
        drop(std::fs::create_dir_all(&dir));

        let duplex_srv = spawn_duplex_repo_server(128 * 1024, |env, out_tx| {
            let data = match env.request {
                ClientRequest::EngineInfo => RpcResult::EngineInfo {
                    identity: EngineIdentity {
                        protocol_version: 1,
                        version: "0.1.0-test".to_owned(),
                        build: "test".to_owned(),
                        capabilities: Vec::new(),
                    },
                },
                _ => RpcResult::ack(TxId::ZERO, TxId::ZERO),
            };
            drop(out_tx.send(ServerMessage::Ok {
                req_id: env.req_id,
                data,
            }));
        });

        let http = Arc::new(FakeHttp::new());
        let bridge = Arc::new(FakeBridge {
            http: Arc::clone(&http),
            host_token: Mutex::new(Some("host-bearer".to_owned())),
            auth_token_gate_once: AtomicBool::new(false),
            auth_token_entered: Arc::new(Notify::new()),
            auth_token_release: Arc::new(Notify::new()),
        });
        let profile =
            test_server_profile("inst-rpc-tests", Some("https://profile-streams.example"));
        let backend = Arc::new(FakeBackend {
            inner: StubControlBackend::new(profile.clone(), "user-1"),
            plain_token: Mutex::new("plain-tok-1".to_owned()),
            plain_host_calls: Mutex::new(Vec::new()),
            plain_direct_calls: AtomicU64::new(0),
        });
        let e2ee = Arc::new(FakeE2ee::new(mode.clone()));
        let ws = WorkspaceId(ws_id.to_owned());
        let runtime = Arc::new(LodyClientRuntime::new(
            duplex_srv.repo_client,
            Arc::clone(&backend) as Arc<dyn LodyControlBackend>,
            Arc::clone(&bridge) as Arc<dyn ClientHostBridge>,
            Arc::clone(&e2ee) as Arc<dyn ClientE2eeEngine>,
            Arc::new(VirtualClock::new(1_760_000_000_000)),
        ));
        runtime
            .start(ClientStartConfig {
                server_profile: profile.clone(),
                base_data_dir: dir.clone(),
                initial_workspace_id: None,
                read_only_offline: false,
            })
            .await
            .expect("start runtime");
        runtime
            .attach_workspace(&ws, Some(mode))
            .await
            .expect("attach workspace");
        Self {
            http,
            bridge,
            backend,
            e2ee,
            runtime,
            profile,
            dir,
            ws,
            _server: duplex_srv.server_task,
        }
    }

    fn window(&self) -> (Arc<DesktopWindow>, mpsc::UnboundedReceiver<DesktopEvent>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let win = Arc::new(DesktopWindow::with_test_access(
            Arc::clone(&self.runtime),
            Arc::new(move |ev| {
                drop(tx.send(ev));
            }),
            Arc::new(TestAccess::allowing("user-1", HashSet::new(), true)),
        ));
        (win, rx)
    }
}

fn encrypted_mode() -> WorkspaceSecurityMode {
    WorkspaceSecurityMode::Encrypted {
        genesis_hash: "a".repeat(64),
    }
}

#[tokio::test]
async fn encrypted_dispatch_ensures_tail_before_append_retries_404_and_401_and_correlates() {
    let h = RpcHarness::start("ws-rpc-disp", encrypted_mode()).await;
    {
        let mut st = h.http.state.lock();
        st.ensure_results.push_back(Ok(()));
        st.tail_results.push_back(Ok("7".to_owned()));
        st.append_results
            .push_back(Err(RpcStreamHttpError::new(404).into_port_error()));
        st.ensure_results.push_back(Ok(()));
        st.append_results
            .push_back(Err(RpcStreamHttpError::new(401).into_port_error()));
        st.append_results.push_back(Ok(()));
        let batch = serde_json::to_vec(&json!([
            { "id": "other", "frame": "ack-frame" },
            { "id": "req-disp-1", "frame": "ack-frame" }
        ]))
        .expect("batch");
        st.read_results.push_back(Ok(("8".to_owned(), batch)));
    }
    let (win, _rx) = h.window();
    let ack = win
        .execute(
            "sendEncryptedDispatch",
            json!({
                "workspaceId": h.ws.0,
                "targetMachineId": "m-1",
                "input": { "sessionId": "s1", "userTurnId": "t1" },
                "requestId": "req-disp-1",
                "timeoutMs": 5000
            }),
        )
        .await
        .expect("dispatch ack");
    assert_eq!(ack["accepted"], json!(true));
    let calls = h.http.state.lock().calls.clone();
    assert!(calls[0].starts_with("ensure:rpc-tok-1:"));
    assert!(calls[1].starts_with("tail:rpc-tok-1:"));
    assert!(calls.iter().any(|c| c.starts_with("append:rpc-tok-2:")));
    assert_eq!(
        h.e2ee.rejected_tokens.lock().as_slice(),
        &[None, Some("rpc-tok-1".to_owned())]
    );
}

#[tokio::test]
async fn encrypted_feature_rpc_reassembles_pages_and_halts_on_upgrade_required() {
    let h = RpcHarness::start("ws-rpc-feat", encrypted_mode()).await;
    {
        let mut st = h.http.state.lock();
        let batch = serde_json::to_vec(&json!([
            { "id": "feat-1", "frame": "page-1" },
            { "id": "feat-1", "frame": "page-2" }
        ]))
        .expect("batch");
        st.read_results.push_back(Ok(("2".to_owned(), batch)));
    }
    let (win, _rx) = h.window();
    let res = win
        .execute(
            "sendEncryptedFeatureRpc",
            json!({
                "workspaceId": h.ws.0,
                "requestId": "feat-1",
                "request": { "machineId": "m-1", "method": "machine/ping" },
                "timeoutMs": 5000
            }),
        )
        .await
        .expect("feature rpc");
    assert_eq!(
        res["response"],
        json!({ "ok": true, "result": { "pong": true } })
    );

    // Upgrade halt between request chunks stops before appending any frame.
    let h2 = RpcHarness::start("ws-rpc-halt", encrypted_mode()).await;
    *h2.e2ee.feature_pages.lock() = vec!["chunk-1".to_owned(), "chunk-2".to_owned()];
    h2.e2ee
        .halt_after_first_check
        .store(true, Ordering::Relaxed);
    let (win2, _rx2) = h2.window();
    let err = win2
        .execute(
            "sendEncryptedFeatureRpc",
            json!({
                "workspaceId": h2.ws.0,
                "requestId": "feat-halt",
                "request": { "machineId": "m-1", "method": "machine/ping" },
                "timeoutMs": 5000
            }),
        )
        .await
        .expect_err("halted");
    assert_eq!(err.message, "e2ee_upgrade-required");
    assert!(h2.http.appended.lock().is_empty());
}

#[tokio::test]
async fn encrypted_rpc_timeouts_and_lifecycle_cancellation() {
    let h = RpcHarness::start("ws-rpc-timeout", encrypted_mode()).await;
    tokio::time::pause();
    let (win, _rx) = h.window();
    let dispatch_timeout = win
        .execute(
            "sendEncryptedDispatch",
            json!({
                "workspaceId": h.ws.0,
                "targetMachineId": "m-1",
                "input": { "sessionId": "s1" },
                "timeoutMs": 30
            }),
        )
        .await
        .expect("dispatch timeout returns null");
    assert_eq!(dispatch_timeout, Value::Null);

    let feat_timeout = win
        .execute(
            "sendEncryptedFeatureRpc",
            json!({
                "workspaceId": h.ws.0,
                "requestId": "feat-to",
                "request": { "machineId": "m-1", "method": "machine/ping" },
                "timeoutMs": 30
            }),
        )
        .await
        .expect("feature timeout returns ok:false");
    assert_eq!(feat_timeout["response"]["ok"], json!(false));

    // Locking the workspace cancels the active channel and unblocks pending callers.
    let appends_before = *h.http.append_calls_tx.borrow();
    let win_clone = Arc::clone(&win);
    let ws_id = h.ws.0.clone();
    let inflight = tokio::spawn(async move {
        win_clone
            .execute(
                "sendEncryptedFeatureRpc",
                json!({
                    "workspaceId": ws_id,
                    "requestId": "feat-cancel",
                    "request": { "machineId": "m-1", "method": "machine/ping" },
                    "timeoutMs": 30000
                }),
            )
            .await
    });
    wait_for_count(&h.http.append_calls_tx, appends_before + 1).await;
    tokio::task::yield_now().await;
    h.runtime
        .event_bus()
        .emit(ClientEventKind::E2ee(E2eeState::Locked {
            workspace_id: h.ws.clone(),
        }));
    let cancelled = tokio::time::timeout(Duration::from_secs(2), inflight)
        .await
        .expect("join")
        .expect("task")
        .expect_err("cancelled by lock");
    assert_eq!(cancelled.message, "e2ee_rpc_closed");
}

#[tokio::test]
async fn plaintext_rpc_enforces_mode_stream_ids_host_auth_ensure_retry_and_errors() {
    let h_enc = RpcHarness::start("ws-plain-deny", encrypted_mode()).await;
    let (win_enc, _rx_enc) = h_enc.window();
    let err = win_enc
        .execute(
            "ensurePlaintextRpcStream",
            json!({ "workspaceId": h_enc.ws.0, "streamId": "ws-plain-deny:rpc:req:m1" }),
        )
        .await
        .expect_err("encrypted workspace rejected");
    assert_eq!(err.message, "plaintext_rpc_forbidden");

    let h = RpcHarness::start("ws-plain-ok", WorkspaceSecurityMode::Plaintext).await;
    let (win, mut rx) = h.window();

    // Stream validation rejects cross-workspace / malformed IDs.
    for bad in [
        "other:rpc:req:m1",
        "ws-plain-ok:rpc:req:m1:extra",
        "ws-plain-ok:rpc:res:..bad",
    ] {
        assert!(
            win.execute(
                "ensurePlaintextRpcStream",
                json!({ "workspaceId": h.ws.0, "streamId": bad }),
            )
            .await
            .is_err()
        );
    }
    // Rejects echoed host auth token.
    let host_calls_before = h.backend.plain_host_calls.lock().len();
    *h.backend.plain_token.lock() = "host-bearer".to_owned();
    let echo_err = win
        .execute(
            "ensurePlaintextRpcStream",
            json!({ "workspaceId": h.ws.0, "streamId": "ws-plain-ok:rpc:req:m1" }),
        )
        .await
        .expect_err("echoed host token rejected");
    assert_eq!(echo_err.message, "plaintext_rpc_token_unavailable");
    assert_eq!(
        h.backend.plain_host_calls.lock().len(),
        host_calls_before + 1
    );
    assert_eq!(h.backend.plain_direct_calls.load(Ordering::Relaxed), 0);

    // Restores distinct token and falls back to profile streams_sync_url.
    *h.backend.plain_token.lock() = "plain-tok-2".to_owned();
    let ws_mismatch = win
        .execute(
            "appendPlaintextRpcRequest",
            json!({
                "workspaceId": h.ws.0,
                "streamId": "ws-plain-ok:rpc:req:m1",
                "payload": { "workspaceId": "other" }
            }),
        )
        .await
        .expect_err("workspace mismatch");
    assert_eq!(ws_mismatch.message, "plaintext_rpc_workspace_mismatch");

    win.execute(
        "appendPlaintextRpcRequest",
        json!({
            "workspaceId": h.ws.0,
            "streamId": "ws-plain-ok:rpc:req:m1",
            "payload": { "workspaceId": h.ws.0, "id": "1" }
        }),
    )
    .await
    .expect("append succeeds");
    assert_eq!(
        h.http.appended.lock()[0].0,
        "https://profile-streams.example/ds/lody/ws-plain-ok%3Arpc%3Areq%3Am1"
    );

    // observePlaintextRpcResponse with offset="-1" retries ensure once on 401, streams batch,
    // and emits terminal error on 410.
    {
        let mut st = h.http.state.lock();
        st.ensure_results
            .push_back(Err(RpcStreamHttpError::new(401).into_port_error()));
        st.ensure_results.push_back(Ok(()));
        let batch = serde_json::to_vec(&json!([{ "id": "r1", "ok": true }])).expect("batch");
        st.read_results.push_back(Ok(("42".to_owned(), batch)));
        st.read_results
            .push_back(Err(RpcStreamHttpError::new(410).into_port_error()));
    }
    *h.bridge.host_token.lock() = Some("host-bearer".to_owned());
    win.execute(
        "observePlaintextRpcResponse",
        json!({
            "workspaceId": h.ws.0,
            "observationId": OBS_1,
            "streamId": "ws-plain-ok:rpc:res:m1.client-1",
            "offset": "-1"
        }),
    )
    .await
    .expect("observe started");

    let batch_ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("batch timeout")
        .expect("batch ev");
    assert_eq!(batch_ev.channel, DesktopChannel::Rpc);
    assert_eq!(batch_ev.payload["event"]["kind"], json!("batch"));
    assert_eq!(batch_ev.payload["event"]["nextOffset"], json!("42"));
    assert_eq!(batch_ev.payload["event"]["messages"][0]["id"], json!("r1"));

    let err_ev = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .expect("err timeout")
        .expect("err ev");
    assert_eq!(err_ev.payload["event"]["kind"], json!("error"));
    assert_eq!(err_ev.payload["event"]["status"], json!(410));
}

#[tokio::test]
async fn encrypted_append_persistent_403_fails_after_single_auth_retry() {
    let h = RpcHarness::start("ws-rpc-403", encrypted_mode()).await;
    h.http.state.lock().default_append_err = Some(RpcStreamHttpError::new(403).into_port_error());
    let (win, _rx) = h.window();
    let err = win
        .execute(
            "sendEncryptedDispatch",
            json!({
                "workspaceId": h.ws.0,
                "targetMachineId": "m-1",
                "input": { "sessionId": "s1", "userTurnId": "t1" },
                "requestId": "req-disp-1",
                "timeoutMs": 5000
            }),
        )
        .await
        .expect_err("persistent 403 must fail");
    assert_eq!(err.message, "rpc_stream_http_403");
    let append_calls = h
        .http
        .state
        .lock()
        .calls
        .iter()
        .filter(|c| c.starts_with("append:"))
        .count();
    assert_eq!(append_calls, 2);
    assert_eq!(
        h.e2ee.rejected_tokens.lock().as_slice(),
        &[None, Some("rpc-tok-1".to_owned())]
    );
}

#[tokio::test]
async fn encrypted_rpc_timeout_covers_ensure_and_append() {
    let h_append = RpcHarness::start("ws-rpc-to-append", encrypted_mode()).await;
    h_append.http.stall_append.store(true, Ordering::Relaxed);
    let (win_append, _rx_append) = h_append.window();
    let dispatch_res = tokio::time::timeout(
        Duration::from_secs(2),
        win_append.execute(
            "sendEncryptedDispatch",
            json!({
                "workspaceId": h_append.ws.0,
                "targetMachineId": "m-1",
                "input": { "sessionId": "s1", "userTurnId": "t1" },
                "requestId": "req-disp-1",
                "timeoutMs": 40
            }),
        ),
    )
    .await
    .expect("dispatch must respect timeoutMs during stalled append")
    .expect("timeout returns null");
    assert_eq!(dispatch_res, Value::Null);

    let h_ensure = RpcHarness::start("ws-rpc-to-ensure", encrypted_mode()).await;
    h_ensure.http.stall_ensure.store(true, Ordering::Relaxed);
    let (win_ensure, _rx_ensure) = h_ensure.window();
    let feat_res = tokio::time::timeout(
        Duration::from_secs(2),
        win_ensure.execute(
            "sendEncryptedFeatureRpc",
            json!({
                "workspaceId": h_ensure.ws.0,
                "requestId": "feat-to-ensure",
                "request": { "machineId": "m-1", "method": "machine/ping" },
                "timeoutMs": 40
            }),
        ),
    )
    .await
    .expect("feature rpc must respect timeoutMs during stalled ensure")
    .expect("timeout returns ok:false");
    assert_eq!(feat_res["response"]["ok"], json!(false));
}

#[tokio::test]
async fn encrypted_reader_backs_off_on_persistent_403_and_404_and_stops_on_lock() {
    for (ws_id, is_404) in [("ws-rpc-rd-403", false), ("ws-rpc-rd-404", true)] {
        let h = RpcHarness::start(ws_id, encrypted_mode()).await;
        if !is_404 {
            tokio::time::pause();
        }
        {
            let mut st = h.http.state.lock();
            if is_404 {
                st.ensure_results.push_back(Ok(()));
                st.default_read_err = Some(RpcStreamHttpError::new(404).into_port_error());
                st.default_ensure_err = Some(RpcStreamHttpError::new(503).into_port_error());
            } else {
                st.default_read_err = Some(RpcStreamHttpError::new(403).into_port_error());
            }
        }
        let (win, _rx) = h.window();
        win.execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
            .await
            .expect("warm");
        let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");
        let expected_initial = if is_404 { 1 } else { 2 };
        wait_for_count(&h.http.read_calls_tx, expected_initial).await;
        // Advance inside the 250ms first backoff window: must not tight-loop.
        tokio::time::advance(Duration::from_millis(120)).await;
        let reads_before_backoff = h
            .http
            .state
            .lock()
            .calls
            .iter()
            .filter(|c| c.starts_with("read:"))
            .count();
        assert_eq!(reads_before_backoff, expected_initial, "ws={ws_id}");

        // Advance past 250ms and inside the 500ms second backoff window -> exactly +1 read.
        tokio::time::advance(Duration::from_millis(130)).await;
        wait_for_count(&h.http.read_calls_tx, expected_initial + 1).await;
        tokio::time::advance(Duration::from_millis(150)).await;
        let reads_after_first_backoff = h
            .http
            .state
            .lock()
            .calls
            .iter()
            .filter(|c| c.starts_with("read:"))
            .count();
        assert_eq!(
            reads_after_first_backoff,
            expected_initial + 1,
            "ws={ws_id}"
        );

        // Locking the workspace stops the reader from making any further reads.
        h.runtime
            .event_bus()
            .emit(ClientEventKind::E2ee(E2eeState::Locked {
                workspace_id: h.ws.clone(),
            }));
        channel.cancel.cancelled().await;
        let reads_at_lock = h
            .http
            .state
            .lock()
            .calls
            .iter()
            .filter(|c| c.starts_with("read:"))
            .count();
        tokio::time::advance(Duration::from_millis(600)).await;
        let reads_after_lock = h
            .http
            .state
            .lock()
            .calls
            .iter()
            .filter(|c| c.starts_with("read:"))
            .count();
        assert_eq!(reads_after_lock, reads_at_lock, "ws={ws_id}");
    }
}

#[tokio::test]
async fn encrypted_rpc_content_token_enforces_lody_ec_bucket() {
    let base_ok = json!({
        "token": "rpc-tok-1",
        "bucketId": LODY_E2EE_STREAMS_BUCKET_ID,
        "gatewayBaseUrl": "https://streams.example",
        "expiresIn": 300
    });
    let ok = parse_encrypted_rpc_token(&base_ok, 1_760_000_000_000).expect("lody-ec must succeed");
    assert_eq!(ok.bucket_id, LODY_E2EE_STREAMS_BUCKET_ID);

    let invalid_cases = vec![
        ("legacy", json!("lody-e2ee-content")),
        ("plaintext", json!("lody")),
        ("empty", json!("")),
        ("null", Value::Null),
        ("number", json!(123)),
    ];
    for (case, bad_bucket) in invalid_cases {
        let mut bad = base_ok.clone();
        bad["bucketId"] = bad_bucket;
        let err = parse_encrypted_rpc_token(&bad, 1_760_000_000_000)
            .expect_err("invalid bucketId must fail closed");
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{case}");
        assert_eq!(err.message, "invalid encrypted content bucket", "{case}");
    }

    let mut missing = base_ok.clone();
    missing.as_object_mut().unwrap().remove("bucketId");
    let err = parse_encrypted_rpc_token(&missing, 1_760_000_000_000)
        .expect_err("missing bucketId must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden, "missing");
    assert_eq!(err.message, "invalid encrypted content bucket", "missing");

    let h = RpcHarness::start("ws-rpc-bad-bucket", encrypted_mode()).await;
    let mut legacy = base_ok;
    legacy["bucketId"] = json!("lody-e2ee-content");
    *h.e2ee.content_token_override.lock() = Some(legacy);
    let (win, _rx) = h.window();
    let err = win
        .execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
        .await
        .expect_err("legacy bucketId must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "invalid encrypted content bucket");
    assert!(h.http.state.lock().calls.is_empty());
}

#[tokio::test]
async fn plaintext_rpc_token_cache_is_runtime_scoped_and_cleared_on_evict_and_stop() {
    let h1 = RpcHarness::start("ws-plain-scope", WorkspaceSecurityMode::Plaintext).await;
    let h2 = RpcHarness::start("ws-plain-scope", WorkspaceSecurityMode::Plaintext).await;
    *h1.backend.plain_token.lock() = "acct1-tok-1".to_owned();
    *h2.backend.plain_token.lock() = "acct2-tok-1".to_owned();

    let (win1, _rx1) = h1.window();
    let (win2, _rx2) = h2.window();
    win1.execute(
        "ensurePlaintextRpcStream",
        json!({ "workspaceId": h1.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
    )
    .await
    .expect("win1 ensure");
    win2.execute(
        "ensurePlaintextRpcStream",
        json!({ "workspaceId": h2.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
    )
    .await
    .expect("win2 ensure");
    assert!(
        h1.http
            .state
            .lock()
            .calls
            .iter()
            .any(|c| c.starts_with("ensure:acct1-tok-1:"))
    );
    assert!(
        h2.http
            .state
            .lock()
            .calls
            .iter()
            .any(|c| c.starts_with("ensure:acct2-tok-1:"))
    );

    // Changing backend token while still attached reuses cached token within TTL,
    // whereas detach (evict_workspace) clears it.
    *h1.backend.plain_token.lock() = "acct1-tok-2".to_owned();
    win1.execute(
        "ensurePlaintextRpcStream",
        json!({ "workspaceId": h1.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
    )
    .await
    .expect("cached ensure");
    assert!(
        !h1.http
            .state
            .lock()
            .calls
            .iter()
            .any(|c| c.starts_with("ensure:acct1-tok-2:"))
    );

    h1.runtime.detach_workspace(&h1.ws).expect("detach");
    assert!(h1.runtime.plaintext_rpc_tokens.lock().is_empty());
    h1.runtime
        .attach_workspace(&h1.ws, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect("reattach");
    win1.execute(
        "ensurePlaintextRpcStream",
        json!({ "workspaceId": h1.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
    )
    .await
    .expect("post-detach ensure");
    assert!(
        h1.http
            .state
            .lock()
            .calls
            .iter()
            .any(|c| c.starts_with("ensure:acct1-tok-2:"))
    );

    // Runtime stop() also clears cached plaintext RPC tokens.
    *h1.backend.plain_token.lock() = "acct1-tok-3".to_owned();
    h1.runtime.stop().await.expect("stop");
    assert!(h1.runtime.plaintext_rpc_tokens.lock().is_empty());
    h1.runtime
        .start(ClientStartConfig {
            server_profile: h1.backend.profile().clone(),
            base_data_dir: std::env::temp_dir().join(format!(
                "lody-rpc-restart-{}-{}",
                std::process::id(),
                h1.ws.0
            )),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("restart");
    h1.runtime
        .attach_workspace(&h1.ws, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect("reattach after stop");
    win1.execute(
        "ensurePlaintextRpcStream",
        json!({ "workspaceId": h1.ws.0, "streamId": "ws-plain-scope:rpc:req:m1" }),
    )
    .await
    .expect("post-stop ensure");
    assert!(
        h1.http
            .state
            .lock()
            .calls
            .iter()
            .any(|c| c.starts_with("ensure:acct1-tok-3:"))
    );
}

#[tokio::test]
async fn encrypted_rpc_channel_survives_watcher_lag_while_live_and_kills_when_not() {
    let h = RpcHarness::start("ws-rpc-lag", encrypted_mode()).await;
    let (win, _rx) = h.window();
    win.execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
        .await
        .expect("warm");
    let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");

    // Overflow the broadcast channel capacity (256) while workspace stays attached,
    // unlocked, and has an open desktop reader -> channel must stay alive.
    for i in 0..300 {
        drop(h.runtime.event_bus().emit(ClientEventKind::Status(
            crate::port::ClientStatus::Ready {
                active_workspace: Some(WorkspaceId(format!("ws-other-{i}"))),
            },
        )));
    }
    tokio::task::yield_now().await;
    tokio::task::yield_now().await;
    assert!(
        !channel.cancel.is_cancelled(),
        "lagged lifecycle watcher must not kill a live channel"
    );
    assert!(channel.dead_error().is_none());

    // Now mark workspace locked and lag the bus again -> watcher kills channel.
    h.e2ee.unlocked.store(false, Ordering::Relaxed);
    for i in 0..300 {
        drop(h.runtime.event_bus().emit(ClientEventKind::Status(
            crate::port::ClientStatus::Ready {
                active_workspace: Some(WorkspaceId(format!("ws-other-locked-{i}"))),
            },
        )));
    }
    tokio::time::timeout(Duration::from_secs(2), channel.cancel.cancelled())
        .await
        .expect("lagged lifecycle watcher must terminate channel when workspace is locked");
    assert_eq!(
        channel.dead_error().map(|e| e.message),
        Some("e2ee_rpc_closed".to_owned())
    );
}

#[tokio::test]
async fn desktop_readers_closed_cancels_idle_channel_and_reopen_creates_fresh_channel() {
    let h = RpcHarness::start("ws-rpc-reader-close", encrypted_mode()).await;
    let (win, _rx) = h.window();
    win.execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
        .await
        .expect("warm");
    let ch1 = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("ch1");
    assert!(!ch1.cancel.is_cancelled());

    // Signal last desktop reader closed while has_open_desktop_reader is false.
    h.e2ee.has_reader.store(false, Ordering::Relaxed);
    drop(h.e2ee.readers_closed_tx.send(h.ws.clone()));
    tokio::time::timeout(Duration::from_secs(2), ch1.cancel.cancelled())
        .await
        .expect("closing last desktop reader must cancel idle channel");
    assert_eq!(
        ch1.dead_error().map(|e| e.message),
        Some("e2ee_rpc_closed".to_owned())
    );

    // Reopen desktop reader and warm again -> creates a fresh live channel.
    h.e2ee.has_reader.store(true, Ordering::Relaxed);
    win.execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
        .await
        .expect("rewarm");
    let ch2 = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("ch2");
    assert!(!Arc::ptr_eq(&ch1, &ch2));
    assert!(!ch2.cancel.is_cancelled());
    assert!(ch2.dead_error().is_none());
}

#[tokio::test]
async fn append_envelope_cancel_aborts_transient_retry_sleep_immediately() {
    let h = RpcHarness::start("ws-rpc-append-cancel", encrypted_mode()).await;
    tokio::time::pause();
    h.http.state.lock().default_append_err = Some(PortError::new(
        PortErrorKind::Unavailable,
        "rpc_stream_http_503",
    ));
    let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");
    let ch_cancel = Arc::clone(&channel);
    let rt = Arc::clone(&h.runtime);
    let append_task = tokio::spawn(async move {
        channel
            .append_envelope(&rt, "ws-rpc-append-cancel:e2ee-rpc:req:m1", b"{}".to_vec())
            .await
    });
    wait_for_count(&h.http.append_calls_tx, 1).await;
    tokio::task::yield_now().await;
    ch_cancel.kill(lody_ports::ErrorCode::E2eeRpcClosed, "e2ee_rpc_closed");
    // Must complete without advancing fake time past the 150ms retry sleep.
    let err = tokio::time::timeout(Duration::from_millis(50), append_task)
        .await
        .expect("cancel must abort retry sleep without waiting for backoff")
        .expect("join")
        .expect_err("must return closed error");
    assert_eq!(err.message, "e2ee_rpc_closed");
}

#[tokio::test]
async fn register_pending_rejects_duplicate_and_drop_only_clears_owned_slot() {
    let h = RpcHarness::start("ws-rpc-dup", encrypted_mode()).await;
    let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");

    let (mut rx1, guard1) = channel
        .register_pending("req-dup")
        .expect("first registration");
    let dup_err = channel
        .register_pending("req-dup")
        .err()
        .expect("duplicate in-flight request_id must return Conflict");
    assert_eq!(dup_err.kind, PortErrorKind::Conflict);

    // Existing waiter still owns the slot and receives frames.
    {
        let pending = channel.pending.lock();
        let (_, tx) = pending.get("req-dup").expect("slot present");
        tx.try_send("frame-1".to_owned()).expect("send");
    }
    assert_eq!(rx1.recv().await.as_deref(), Some("frame-1"));

    // Dropping an older guard after the slot has been replaced by a newer registration
    // must not remove the newer registration.
    let (tx_new, mut rx_new) = mpsc::channel(4);
    channel
        .pending
        .lock()
        .insert("req-dup".to_owned(), (u64::MAX, tx_new));
    drop(guard1);
    assert!(
        channel.pending.lock().contains_key("req-dup"),
        "stale guard drop must not remove newer registration"
    );
    {
        let pending = channel.pending.lock();
        let (_, tx) = pending.get("req-dup").expect("new slot intact");
        tx.try_send("frame-2".to_owned()).expect("send new");
    }
    assert_eq!(rx_new.recv().await.as_deref(), Some("frame-2"));
}

#[tokio::test]
async fn spawn_reader_exits_on_terminal_locked_and_upgrade_required_token_errors() {
    for (ws_id, err_code, err_msg) in [
        (
            "ws-rpc-term-lock",
            lody_ports::ErrorCode::E2eeNotOpen,
            "e2ee_not_open",
        ),
        (
            "ws-rpc-term-upg",
            lody_ports::ErrorCode::E2eeUpgradeRequired,
            "e2ee_upgrade-required",
        ),
    ] {
        let h = RpcHarness::start(ws_id, encrypted_mode()).await;
        if ws_id == "ws-rpc-term-lock" {
            tokio::time::pause();
        }
        {
            let mut st = h.http.state.lock();
            st.read_results
                .push_back(Err(RpcStreamHttpError::new(401).into_port_error()));
        }
        let (win, _rx) = h.window();
        win.execute("warmEncryptedRpc", json!({ "workspaceId": h.ws.0 }))
            .await
            .expect("warm");
        let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");

        // Initial warm succeeds; the 401 read invalidates the cached token, causing
        // spawn_reader's next get_token() call to hit the terminal error.
        *h.e2ee.content_token_err.lock() = Some(PortError::with_code(err_code, err_msg));
        tokio::time::timeout(Duration::from_secs(2), channel.cancel.cancelled())
            .await
            .expect("spawn_reader must terminate channel on terminal get_token error");
        let calls_at_exit = h.e2ee.rejected_tokens.lock().len();
        tokio::time::advance(Duration::from_secs(12)).await;
        assert_eq!(
            h.e2ee.rejected_tokens.lock().len(),
            calls_at_exit,
            "spawn_reader must not retry get_token after terminal error ({err_msg})"
        );
        assert_eq!(
            channel.dead_error().map(|e| e.message),
            Some(err_msg.to_owned())
        );
    }
}

#[tokio::test]
async fn send_encrypted_dispatch_reuses_valid_prepared_and_falls_back_when_absent_or_mismatched() {
    let h = RpcHarness::start("ws-rpc-prep-reuse", encrypted_mode()).await;
    let (win, _rx) = h.window();

    // 1. Valid prepared matching requestId + targetMachineId avoids calling desktop_prepare_dispatch.
    {
        let mut st = h.http.state.lock();
        let batch = serde_json::to_vec(&json!([
            { "id": "req-reused-1", "frame": "ack-frame" }
        ]))
        .expect("batch");
        st.read_results.push_back(Ok(("1".to_owned(), batch)));
    }
    let ack = win
        .execute(
            "sendEncryptedDispatch",
            json!({
                "workspaceId": h.ws.0,
                "targetMachineId": "m-1",
                "input": { "sessionId": "s1", "userTurnId": "t1" },
                "requestId": "req-reused-1",
                "prepared": {
                    "requestId": "req-reused-1",
                    "targetMachineId": "m-1",
                    "frameHex": "cafebabe",
                    "requesterDevice": "c".repeat(64),
                    "requesterDeviceId": dev_id(),
                    "expiresAt": 0,
                },
                "timeoutMs": 5000
            }),
        )
        .await
        .expect("reused prepared dispatch must succeed");
    assert_eq!(ack["accepted"], json!(true));
    assert_eq!(
        h.e2ee.prepare_dispatch_calls.load(Ordering::Relaxed),
        0,
        "desktop_prepare_dispatch must not run when matching prepared envelope is provided"
    );
    assert_eq!(h.http.appended.lock()[0].2["frame"], json!("cafebabe"));

    // 2. Missing or mismatched prepared falls back cleanly to desktop_prepare_dispatch.
    wait_for_count(&h.http.read_calls_tx, 2).await;
    {
        let mut st = h.http.state.lock();
        let batch = serde_json::to_vec(&json!([
            { "id": "req-disp-1", "frame": "ack-frame" }
        ]))
        .expect("batch");
        st.read_results.push_back(Ok(("2".to_owned(), batch)));
    }
    let win_fallback = Arc::clone(&win);
    let fallback_payload = json!({
        "workspaceId": h.ws.0,
        "targetMachineId": "m-1",
        "input": { "sessionId": "s1", "userTurnId": "t2" },
        "requestId": "req-disp-1",
        "prepared": {
            "requestId": "req-other",
            "targetMachineId": "m-1",
            "frameHex": "bad0",
            "requesterDeviceId": dev_id(),
        },
        "timeoutMs": 5000
    });
    let fallback_fut = tokio::spawn(async move {
        win_fallback
            .execute("sendEncryptedDispatch", fallback_payload)
            .await
    });
    wait_for_count(&h.http.append_calls_tx, 2).await;
    h.http.read_wait.notify_one();
    let ack_fallback = fallback_fut
        .await
        .expect("join")
        .expect("mismatched prepared must fall back to desktop_prepare_dispatch");
    assert_eq!(ack_fallback["accepted"], json!(true));
    assert_eq!(h.e2ee.prepare_dispatch_calls.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn plaintext_rpc_token_inflight_generation_fence_drops_stale_writeback() {
    let h = RpcHarness::start("ws-plain-gen-fence", WorkspaceSecurityMode::Plaintext).await;
    *h.bridge.host_token.lock() = Some("acct-1-bearer".to_owned());
    *h.backend.plain_token.lock() = "acct-1-stale-token".to_owned();
    h.bridge.auth_token_gate_once.store(true, Ordering::Release);

    // Start an in-flight get_plaintext_token() for account 1 and pause inside host_bridge.
    let rt_inflight = Arc::clone(&h.runtime);
    let ws_inflight = h.ws.clone();
    let inflight =
        tokio::spawn(async move { get_plaintext_token(&rt_inflight, &ws_inflight, None).await });
    h.bridge.auth_token_entered.notified().await;

    // Account switches rapidly via stop() + start() + attach_workspace() while inflight is pending.
    h.runtime.stop().await.expect("stop");
    *h.bridge.host_token.lock() = Some("acct-2-bearer".to_owned());
    *h.backend.plain_token.lock() = "acct-2-fresh-token".to_owned();
    h.runtime
        .start(ClientStartConfig {
            server_profile: h.profile.clone(),
            base_data_dir: h.dir.clone(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("restart");
    h.runtime
        .attach_workspace(&h.ws, Some(WorkspaceSecurityMode::Plaintext))
        .await
        .expect("reattach");

    // Unblock the stale account-1 request. Its returned token MUST NOT populate the cache.
    h.bridge.auth_token_release.notify_one();
    let stale_res = inflight.await.expect("join").expect("stale request ok");
    assert_eq!(stale_res.token.as_str(), "acct-1-stale-token");
    assert!(
        h.runtime.plaintext_rpc_tokens.lock().is_empty(),
        "stale in-flight plaintext token must not be written back after stop/start generation bump"
    );

    // Next call fetches and caches account 2's fresh token.
    let fresh = get_plaintext_token(&h.runtime, &h.ws, None)
        .await
        .expect("fresh token");
    assert_eq!(fresh.token.as_str(), "acct-2-fresh-token");
}

#[tokio::test]
async fn plaintext_rpc_token_cached_for_connected_only_workspace_and_fenced() {
    let h = RpcHarness::start("ws-plain-primary", WorkspaceSecurityMode::Plaintext).await;
    let ws2 = WorkspaceId("ws-plain-connected-only".to_owned());
    let (win, _rx) = h.window();

    let avail = win
        .execute("available", json!({ "workspaceId": ws2.0 }))
        .await
        .expect("available connects second plaintext workspace");
    assert_eq!(avail, json!(true));
    assert!(h.runtime.is_workspace_connected(&ws2));
    assert!(!h.runtime.is_workspace_attached(&ws2));

    let calls_before = h.backend.plain_direct_calls.load(Ordering::Relaxed)
        + h.backend.plain_host_calls.lock().len() as u64;
    let t1 = get_plaintext_token(&h.runtime, &ws2, None)
        .await
        .expect("first token mint");
    let t2 = get_plaintext_token(&h.runtime, &ws2, None)
        .await
        .expect("second token hit cache");
    assert_eq!(t1.token.as_str(), t2.token.as_str());
    let calls_after = h.backend.plain_direct_calls.load(Ordering::Relaxed)
        + h.backend.plain_host_calls.lock().len() as u64;
    assert_eq!(
        calls_after - calls_before,
        1,
        "connected-only plaintext workspace must cache its minted RPC token"
    );

    h.runtime.detach_workspace(&ws2).expect("detach ws2");
    assert!(
        !h.runtime.plaintext_rpc_tokens.lock().contains_key(&ws2),
        "detach_workspace must clear cached plaintext token"
    );
}

#[tokio::test]
async fn ensure_ready_aborts_without_starting_reader_when_last_reader_closes_during_tail() {
    let h = RpcHarness::start("ws-rpc-tail-close", encrypted_mode()).await;
    h.http.stall_tail.store(true, Ordering::Relaxed);
    let channel = acquire_encrypted_channel(&h.runtime, &h.ws, &dev_id()).expect("channel");
    let ch_task = Arc::clone(&channel);
    let ready_task = tokio::spawn(async move { ch_task.ensure_ready().await });

    // Wait until ensure_ready is suspended inside http.tail.
    wait_for_count(&h.http.tail_calls_tx, 1).await;

    // Close the last desktop reader while http.tail is still in flight.
    h.e2ee.has_reader.store(false, Ordering::Relaxed);
    drop(h.e2ee.readers_closed_tx.send(h.ws.clone()));
    h.http.tail_release_tx.send_replace(true);

    let err = tokio::time::timeout(Duration::from_secs(2), ready_task)
        .await
        .expect("ensure_ready finishes")
        .expect("join")
        .expect_err("ensure_ready must fail when last reader closed during tail");
    assert_eq!(err.message, "e2ee_rpc_closed");
    assert!(channel.cancel.is_cancelled());
    tokio::task::yield_now().await;
    assert_eq!(
        *h.http.read_calls_tx.borrow(),
        0,
        "spawn_reader must not start polling when closed during ensure_ready"
    );
}

#[tokio::test]
async fn encrypted_rpc_succeeds_for_workspace_connected_via_available_without_attach() {
    let h = RpcHarness::start("ws-rpc-primary", encrypted_mode()).await;
    let ws2 = WorkspaceId("ws-rpc-connected-only".to_owned());
    let (win, _rx) = h.window();

    // Open the second encrypted workspace via desktopWorkspace.available (NOT attach_workspace).
    let avail = win
        .execute("available", json!({ "workspaceId": ws2.0 }))
        .await
        .expect("available connects second workspace");
    assert_eq!(avail, json!(true));
    assert!(h.runtime.is_workspace_connected(&ws2));
    assert!(!h.runtime.is_workspace_attached(&ws2));

    // warmEncryptedRpc succeeds and parks spawn_reader on read_wait.
    assert_eq!(
        win.execute("warmEncryptedRpc", json!({ "workspaceId": ws2.0 }))
            .await
            .expect("warmEncryptedRpc must succeed for connected-only workspace"),
        json!(true)
    );
    wait_for_count(&h.http.read_calls_tx, 1).await;

    // sendEncryptedFeatureRpc succeeds on the connected-only workspace.
    let win_feat = Arc::clone(&win);
    let ws2_feat = ws2.0.clone();
    let feat_task = tokio::spawn(async move {
        win_feat
            .execute(
                "sendEncryptedFeatureRpc",
                json!({
                    "workspaceId": ws2_feat,
                    "requestId": "feat-conn-1",
                    "request": { "machineId": "m-1", "method": "machine/ping" },
                    "timeoutMs": 5000
                }),
            )
            .await
    });
    wait_for_count(&h.http.append_calls_tx, 1).await;
    {
        let batch = serde_json::to_vec(&json!([
            { "id": "feat-conn-1", "frame": "page-1" },
            { "id": "feat-conn-1", "frame": "page-2" }
        ]))
        .expect("feature batch");
        h.http
            .state
            .lock()
            .read_results
            .push_back(Ok(("2".to_owned(), batch)));
    }
    h.http.read_wait.notify_one();
    let feat = feat_task
        .await
        .expect("feat join")
        .expect("sendEncryptedFeatureRpc must succeed for connected-only workspace");
    assert_eq!(
        feat["response"],
        json!({ "ok": true, "result": { "pong": true } })
    );

    // sendEncryptedDispatch succeeds on the connected-only workspace.
    let win_disp = Arc::clone(&win);
    let ws2_disp = ws2.0.clone();
    let disp_task = tokio::spawn(async move {
        win_disp
            .execute(
                "sendEncryptedDispatch",
                json!({
                    "workspaceId": ws2_disp,
                    "targetMachineId": "m-1",
                    "input": { "sessionId": "s1", "userTurnId": "t1" },
                    "requestId": "req-disp-1",
                    "timeoutMs": 5000
                }),
            )
            .await
    });
    wait_for_count(&h.http.append_calls_tx, 2).await;
    wait_for_count(&h.http.read_calls_tx, 2).await;
    {
        let batch = serde_json::to_vec(&json!([
            { "id": "req-disp-1", "frame": "ack-frame" }
        ]))
        .expect("dispatch batch");
        h.http
            .state
            .lock()
            .read_results
            .push_back(Ok(("3".to_owned(), batch)));
    }
    h.http.read_wait.notify_one();
    let ack = disp_task
        .await
        .expect("disp join")
        .expect("sendEncryptedDispatch must succeed for connected-only workspace");
    assert_eq!(ack["accepted"], json!(true));
}
