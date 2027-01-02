#![expect(clippy::disallowed_methods, reason = "test helper task")]
use super::backend::BaguetteGatewayBackend;
use super::baguette::{
    BaguetteH264Parser, BaguetteProcess, ExteriorButton, ExteriorGeometry, ExteriorScreen,
    IdleExteriorAsset, is_bezel_png, parse_idle_exterior,
};
use super::controls::{IosDeviceControl, parse_device_control};
use super::{IosDeviceInfo, IosSimulatorHostOps, IosSimulatorManager, parse_simctl_devices_json};
use crate::app_service::mcp_simulator_runtime::device_preview::flow::{
    DeviceH264Flow, H264Packet, SIMULATOR_AVC_MAGIC, SIMULATOR_FRAME_MAGIC, SimulatorFrameFlow,
};
use crate::app_service::mcp_simulator_runtime::device_preview::gateway::DevicePreviewGateway;
use crate::app_service::mcp_simulator_runtime::device_preview::tunnel::{
    DeviceTunnelHandle, DeviceTunnelOpener,
};
use futures_util::{SinkExt, StreamExt};
use lody_ports::{PortError, PortErrorKind, PortResult, VirtualClock};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as WsMessage;

const TEST_UDID: &str = "11111111-2222-3333-4444-555555555555";

fn minimal_png(width: u32, height: u32) -> Vec<u8> {
    let mut out = Vec::from(&b"\x89PNG\r\n\x1a\n"[..]);
    out.extend_from_slice(&13u32.to_be_bytes());
    out.extend_from_slice(b"IHDR");
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&[8, 2, 0, 0, 0, 0, 0, 0, 0]);
    out
}

struct FakeTunnelHandle {
    url: String,
    closed: AtomicBool,
}

#[async_trait::async_trait]
impl DeviceTunnelHandle for FakeTunnelHandle {
    fn viewer_url(&self) -> &str {
        &self.url
    }

    fn renew(&self) {}

    async fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

struct FakeTunnelOpener {
    next_id: AtomicUsize,
    on_closed_cbs: Mutex<Vec<Box<dyn FnOnce() + Send>>>,
}

impl FakeTunnelOpener {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            next_id: AtomicUsize::new(1),
            on_closed_cbs: Mutex::new(Vec::new()),
        })
    }

    fn simulate_tunnel_crash(&self) {
        let cbs = std::mem::take(&mut *self.on_closed_cbs.lock());
        for cb in cbs {
            cb();
        }
    }
}

#[async_trait::async_trait]
impl DeviceTunnelOpener for FakeTunnelOpener {
    async fn open_tunnel(
        &self,
        _session_id: &str,
        _port: u16,
        path: &str,
        _runtime_base_url: &str,
        on_closed: Box<dyn FnOnce() + Send>,
    ) -> PortResult<Arc<dyn DeviceTunnelHandle>> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        self.on_closed_cbs.lock().push(on_closed);
        Ok(Arc::new(FakeTunnelHandle {
            url: format!("https://fake-tunnel-{id}.trycloudflare.com{path}"),
            closed: AtomicBool::new(false),
        }))
    }
}

struct FakeHostOps {
    supported: bool,
    devices: Mutex<Vec<IosDeviceInfo>>,
    boot_calls: AtomicUsize,
    shutdown_calls: AtomicUsize,
    baguette_port: Mutex<Option<u16>>,
}

impl FakeHostOps {
    fn new(state: &str) -> Self {
        Self {
            supported: true,
            devices: Mutex::new(vec![IosDeviceInfo {
                udid: TEST_UDID.to_string(),
                name: "iPhone 17 Pro".to_string(),
                runtime: "iOS 27.0".to_string(),
                device_type: "iPhone 17 Pro".to_string(),
                state: state.to_string(),
                available: true,
                unavailable_reason: None,
            }]),
            boot_calls: AtomicUsize::new(0),
            shutdown_calls: AtomicUsize::new(0),
            baguette_port: Mutex::new(None),
        }
    }
}

#[async_trait::async_trait]
impl IosSimulatorHostOps for FakeHostOps {
    fn is_supported_host(&self) -> bool {
        self.supported
    }

    async fn list_devices(&self) -> PortResult<Vec<IosDeviceInfo>> {
        Ok(self.devices.lock().clone())
    }

    async fn boot_device(&self, _udid: &str) -> PortResult<()> {
        self.boot_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(d) = self.devices.lock().first_mut() {
            d.state = "Booted".to_string();
        }
        Ok(())
    }

    async fn shutdown_device(&self, _udid: &str) -> PortResult<()> {
        self.shutdown_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn ensure_binary(
        &self,
        _data_dir: &Path,
        _runtime_base_url: &str,
    ) -> PortResult<PathBuf> {
        Ok(PathBuf::from("/fake/Baguette"))
    }

    async fn read_idle_exterior(
        &self,
        _binary: &Path,
        _udid: &str,
    ) -> PortResult<IdleExteriorAsset> {
        let layout = json!({
            "composite": { "width": 100, "height": 200 },
            "screen": { "x": 10, "y": 10, "width": 80, "height": 180 },
            "innerCornerRadius": 8
        })
        .to_string();
        parse_idle_exterior(&layout, &minimal_png(100, 200))
    }

    async fn start_baguette(&self, _binary: &Path) -> PortResult<BaguetteProcess> {
        let Some(port) = *self.baguette_port.lock() else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "fake baguette not configured",
            ));
        };
        Ok(BaguetteProcess::fake_on_port(port))
    }
}

#[test]
fn parse_simctl_devices_filters_ios_runtimes_and_formats_labels() {
    let raw = json!({
        "devices": {
            "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
                {
                    "udid": TEST_UDID,
                    "name": "iPhone Test",
                    "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
                    "state": "Shutdown",
                    "isAvailable": true
                }
            ],
            "com.apple.CoreSimulator.SimRuntime.watchOS-11-0": [
                {
                    "udid": "22222222-2222-3333-4444-555555555555",
                    "name": "Apple Watch",
                    "state": "Shutdown",
                    "isAvailable": true
                }
            ]
        }
    })
    .to_string();
    let devs = parse_simctl_devices_json(&raw).expect("parse simctl");
    assert_eq!(devs.len(), 1);
    assert_eq!(devs[0].udid, TEST_UDID);
    assert_eq!(devs[0].runtime, "iOS 27.0");
    assert_eq!(devs[0].device_type, "iPhone 17 Pro");
}

#[test]
fn parse_device_control_rejects_disallowed_url_schemes_and_accepts_valid_controls() {
    for bad in [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "data:text/html,hi",
        "vbscript:foo",
        "blob:https://example.com/1",
        "about:blank",
        "https://example.com/bad\nline",
    ] {
        assert!(parse_device_control(&json!({ "kind": "open-url", "url": bad })).is_err());
    }
    assert_eq!(
        parse_device_control(&json!({ "kind": "open-url", "url": "myapp://open?x=1" })).unwrap(),
        IosDeviceControl::OpenUrl("myapp://open?x=1".into())
    );
    assert_eq!(
        parse_device_control(&json!({ "kind": "button", "button": "software-keyboard" })).unwrap(),
        IosDeviceControl::Button("software-keyboard".into())
    );
    assert!(parse_device_control(&json!({ "kind": "button", "button": "unknown" })).is_err());
}

#[test]
fn bezel_png_validation_enforces_header_and_dimensions() {
    let geom = ExteriorGeometry {
        width: 100.0,
        height: 200.0,
        screen: ExteriorScreen {
            x: 10.0,
            y: 10.0,
            width: 80.0,
            height: 180.0,
            radius: 12.0,
        },
        buttons: vec![ExteriorButton {
            button: "lock".into(),
            x: 90.0,
            y: 40.0,
            width: 5.0,
            height: 20.0,
        }],
    };
    assert!(is_bezel_png(&minimal_png(100, 200), &geom, 256 * 1024));
    assert!(!is_bezel_png(&minimal_png(99, 200), &geom, 256 * 1024));
    assert!(!is_bezel_png(b"not a png", &geom, 256 * 1024));
}

#[test]
fn frame_flow_enforces_credit_window_and_ack() {
    let mut flow = SimulatorFrameFlow::new(true);
    let now_ms = 1_000u64;
    flow.offer(vec![1, 2, 3, 4]);
    let pkt = flow.take(now_ms).expect("first frame");
    assert_eq!(
        u32::from_be_bytes([pkt[0], pkt[1], pkt[2], pkt[3]]),
        SIMULATOR_FRAME_MAGIC
    );
    let seq = u32::from_be_bytes([pkt[4], pkt[5], pkt[6], pkt[7]]);
    assert_eq!(seq, 1);
    assert!(flow.acknowledge(1));
    assert!(!flow.acknowledge(99));
}

#[test]
fn h264_flow_rejects_delta_before_keyframe_and_recovers() {
    let mut flow = DeviceH264Flow::new(false);
    let now_ms = 1_000u64;
    let cfg = vec![
        1, 0x42, 0x00, 0x1e, 0xff, 0xe1, 0, 5, 0x67, 0x42, 0, 0x1e, 0, 1, 0, 2, 0x68, 0,
    ];
    assert!(!flow.offer(H264Packet::Configuration(cfg), now_ms).unwrap());
    // Delta while waiting triggers IDR recovery.
    assert!(
        flow.offer(
            H264Packet::Frame {
                key: false,
                data: vec![0, 0, 0, 2, 0x41, 0x01]
            },
            now_ms
        )
        .unwrap()
    );
    // Keyframe unblocks and emits AVC framed packet.
    assert!(
        !flow
            .offer(
                H264Packet::Frame {
                    key: true,
                    data: vec![0, 0, 0, 2, 0x65, 0x88]
                },
                now_ms
            )
            .unwrap()
    );
    let (pkt, _) = flow.take(now_ms);
    let bin = pkt.expect("keyframe packet");
    assert_eq!(bin[8], 2);
}

#[test]
fn h264_parser_ignores_tag4_metadata_and_rejects_empty() {
    let mut parser = BaguetteH264Parser::default();
    assert!(parser.parse(&[]).is_err());
    assert!(parser.parse(&[4, 0xff, 0xd8]).unwrap().is_empty());
}

#[tokio::test]
async fn manager_enforces_lease_exclusion_and_agent_shutdown_denial() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Arc::new(FakeHostOps::new("Booted"));
    let mgr = IosSimulatorManager::new(
        dir.path().to_path_buf(),
        "https://api.lody.ai".to_string(),
        fake.clone(),
        Arc::new(VirtualClock::new(1_000)),
        FakeTunnelOpener::new(),
    );

    // Agent start acquires lease and waits for viewer without starting Baguette.
    let start = mgr
        .control(
            "ws-1",
            "sess-a",
            &json!({ "action": "start", "udid": TEST_UDID }),
            false,
            true,
        )
        .await
        .unwrap();
    assert_eq!(start["success"], true);
    let op_id = start["preview"]["operationId"]
        .as_str()
        .unwrap()
        .to_string();

    // Another session sees occupancy=other-session and gets error=occupied on start.
    let list_b = mgr
        .control("ws-1", "sess-b", &json!({ "action": "list" }), false, false)
        .await
        .unwrap();
    assert_eq!(list_b["devices"][0]["occupancy"], "other-session");

    let start_b = mgr
        .control(
            "ws-1",
            "sess-b",
            &json!({ "action": "start", "udid": TEST_UDID }),
            false,
            false,
        )
        .await
        .unwrap();
    assert_eq!(start_b["success"], false);
    assert_eq!(start_b["error"], "occupied");

    // Agent cannot request exterior or shutdownDevice.
    let ext_agent = mgr
        .control(
            "ws-1",
            "sess-a",
            &json!({ "action": "exterior", "udid": TEST_UDID }),
            false,
            true,
        )
        .await
        .unwrap();
    assert_eq!(ext_agent["success"], false);
    assert_eq!(ext_agent["error"], "unsupported");

    let stop_agent_shutdown = mgr
        .control(
            "ws-1",
            "sess-a",
            &json!({ "action": "stop", "operationId": op_id, "shutdownDevice": true }),
            false,
            true,
        )
        .await
        .unwrap();
    assert_eq!(stop_agent_shutdown["success"], false);
    assert_eq!(stop_agent_shutdown["error"], "denied");
    assert_eq!(fake.shutdown_calls.load(Ordering::SeqCst), 0);

    // User can read idle exterior.
    let ext_user = mgr
        .control(
            "ws-1",
            "sess-a",
            &json!({ "action": "exterior", "udid": TEST_UDID }),
            false,
            false,
        )
        .await
        .unwrap();
    assert_eq!(ext_user["success"], true);
    assert_eq!(ext_user["exterior"]["geometry"]["width"], 100.0);

    // User stop with shutdownDevice shuts down the simulator and releases the lease.
    let stop_user = mgr
        .control(
            "ws-1",
            "sess-a",
            &json!({ "action": "stop", "operationId": op_id, "shutdownDevice": true }),
            false,
            false,
        )
        .await
        .unwrap();
    assert_eq!(stop_user["success"], true);
    assert_eq!(stop_user["preview"]["phase"], "closed");
    assert_eq!(fake.shutdown_calls.load(Ordering::SeqCst), 1);

    // Lease is now available again.
    let list_after = mgr
        .control("ws-1", "sess-b", &json!({ "action": "list" }), false, false)
        .await
        .unwrap();
    assert_eq!(list_after["devices"][0]["occupancy"], "available");
}

#[tokio::test]
async fn remote_tunnel_crash_reports_failed_and_recovers_on_restart() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let b_port = listener.local_addr().unwrap().port();
    let _srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 2048];
                drop(sock.read(&mut buf).await);
                let body = r#"{"ok":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                drop(sock.write_all(resp.as_bytes()).await);
            });
        }
    });

    let fake = Arc::new(FakeHostOps::new("Booted"));
    *fake.baguette_port.lock() = Some(b_port);
    let tunnels = FakeTunnelOpener::new();
    let mgr = IosSimulatorManager::new(
        std::env::temp_dir(),
        "http://127.0.0.1:0".to_string(),
        fake,
        Arc::new(crate::SystemClock::new()),
        tunnels.clone(),
    );

    let start = mgr
        .control(
            "ws-rem",
            "sess-rem",
            &json!({ "action": "start", "udid": TEST_UDID }),
            true,
            false,
        )
        .await
        .unwrap();
    assert_eq!(start["success"], true);
    let op_id = start["preview"]["operationId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut first_url = None;
    let mut last_st = Value::Null;
    for _ in 0..100 {
        let st = mgr
            .control(
                "ws-rem",
                "sess-rem",
                &json!({ "action": "status", "operationId": op_id }),
                true,
                false,
            )
            .await
            .unwrap();
        if st["preview"]["phase"] == "ready" {
            first_url = st["preview"]["viewerUrl"].as_str().map(ToOwned::to_owned);
            break;
        }
        last_st = st;
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let first_url = first_url.unwrap_or_else(|| panic!("first remote tunnel ready: {last_st}"));
    assert!(first_url.starts_with("https://fake-tunnel-1.trycloudflare.com/"));

    // Simulate cloudflared exit -> remote status reports failed.
    tunnels.simulate_tunnel_crash();
    let failed = mgr
        .control(
            "ws-rem",
            "sess-rem",
            &json!({ "action": "status", "operationId": op_id }),
            true,
            false,
        )
        .await
        .unwrap();
    assert_eq!(failed["preview"]["phase"], "failed");
    assert!(failed["preview"]["viewerUrl"].is_null());

    // A new remote start recovers cleanly with a fresh tunnel URL.
    let restart = mgr
        .control(
            "ws-rem",
            "sess-rem",
            &json!({ "action": "start", "udid": TEST_UDID }),
            true,
            false,
        )
        .await
        .unwrap();
    assert_eq!(restart["success"], true);

    let mut second_url = None;
    for _ in 0..100 {
        let st = mgr
            .control(
                "ws-rem",
                "sess-rem",
                &json!({ "action": "status", "operationId": op_id }),
                true,
                false,
            )
            .await
            .unwrap();
        if st["preview"]["phase"] == "ready" {
            second_url = st["preview"]["viewerUrl"].as_str().map(ToOwned::to_owned);
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let second_url = second_url.expect("second remote tunnel ready");
    assert!(second_url.starts_with("https://fake-tunnel-2.trycloudflare.com/"));

    let stop = mgr
        .control(
            "ws-rem",
            "sess-rem",
            &json!({ "action": "stop", "operationId": op_id }),
            true,
            false,
        )
        .await
        .unwrap();
    assert_eq!(stop["success"], true);
}

#[tokio::test]
async fn closing_during_in_flight_remote_tunnel_open_closes_tunnel_without_leak() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let b_port = listener.local_addr().unwrap().port();
    let _srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 2048];
                drop(sock.read(&mut buf).await);
                let body = r#"{"ok":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                drop(sock.write_all(resp.as_bytes()).await);
            });
        }
    });

    struct GatedTunnelOpener {
        open_started: tokio_util::sync::CancellationToken,
        allow_finish: tokio_util::sync::CancellationToken,
        handle_closed: Arc<AtomicBool>,
    }

    #[async_trait::async_trait]
    impl DeviceTunnelOpener for GatedTunnelOpener {
        async fn open_tunnel(
            &self,
            _session_id: &str,
            _port: u16,
            path: &str,
            _runtime_base_url: &str,
            _on_closed: Box<dyn FnOnce() + Send>,
        ) -> PortResult<Arc<dyn DeviceTunnelHandle>> {
            self.open_started.cancel();
            self.allow_finish.cancelled().await;
            struct TrackedHandle {
                url: String,
                closed: Arc<AtomicBool>,
            }
            #[async_trait::async_trait]
            impl DeviceTunnelHandle for TrackedHandle {
                fn viewer_url(&self) -> &str {
                    &self.url
                }
                fn renew(&self) {}
                async fn close(&self) {
                    self.closed.store(true, Ordering::SeqCst);
                }
            }
            Ok(Arc::new(TrackedHandle {
                url: format!("https://delayed.trycloudflare.com{path}"),
                closed: Arc::clone(&self.handle_closed),
            }))
        }
    }

    let open_started = tokio_util::sync::CancellationToken::new();
    let allow_finish = tokio_util::sync::CancellationToken::new();
    let handle_closed = Arc::new(AtomicBool::new(false));
    let opener = Arc::new(GatedTunnelOpener {
        open_started: open_started.clone(),
        allow_finish: allow_finish.clone(),
        handle_closed: Arc::clone(&handle_closed),
    });

    let fake = Arc::new(FakeHostOps::new("Booted"));
    *fake.baguette_port.lock() = Some(b_port);
    let mgr = IosSimulatorManager::new(
        std::env::temp_dir(),
        "http://127.0.0.1:0".to_string(),
        fake,
        Arc::new(crate::SystemClock::new()),
        opener,
    );

    let start = mgr
        .control(
            "ws-race",
            "sess-race",
            &json!({ "action": "start", "udid": TEST_UDID }),
            true,
            false,
        )
        .await
        .unwrap();
    let op_id = start["preview"]["operationId"]
        .as_str()
        .unwrap()
        .to_string();

    // Wait until open_tunnel is actively in flight, then stop the preview before it resolves.
    tokio::time::timeout(std::time::Duration::from_secs(5), open_started.cancelled())
        .await
        .expect("open_tunnel started");
    let stop = mgr
        .control(
            "ws-race",
            "sess-race",
            &json!({ "action": "stop", "operationId": op_id }),
            true,
            false,
        )
        .await
        .unwrap();
    assert_eq!(stop["success"], true);

    // Now let the in-flight open_tunnel finish: it must immediately close the stale tunnel!
    allow_finish.cancel();
    for _ in 0..100 {
        if handle_closed.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        handle_closed.load(Ordering::SeqCst),
        "stale tunnel opened after stop must be closed immediately"
    );
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn guest_buttons_timeout_and_close_terminate_hung_helper_without_deadlock() {
    use super::controls::{IosDeviceControl, SimulatorControls};
    use std::os::unix::fs::PermissionsExt;

    let dir = tempfile::tempdir().unwrap();
    let pid_file = dir.path().join("helper.pid");
    let helper = dir.path().join("hung-buttons.sh");
    let script = format!(
        "#!/bin/sh\necho $$ > {}\necho ready\nexec sleep 60\n",
        pid_file.display()
    );
    std::fs::write(&helper, script).unwrap();
    std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();

    let controls = Arc::new(SimulatorControls::new_with_guest_buttons_for_test(
        helper,
        std::time::Duration::from_millis(150),
    ));
    let prep_ctrl = Arc::clone(&controls);
    tokio::task::spawn_blocking(move || prep_ctrl.prepare_guest_buttons_for_test())
        .await
        .unwrap()
        .expect("helper printed ready");

    // Press must time out promptly instead of deadlocking inside close().
    let press_res = tokio::time::timeout(
        std::time::Duration::from_secs(3),
        controls.execute(IosDeviceControl::Button("home".to_string())),
    )
    .await
    .expect("press timed out waiting for timeout recovery (possible close deadlock)");
    assert!(press_res.is_err(), "hung helper press must fail at timeout");

    // Subsequent close() must also return promptly.
    let close_ctrl = Arc::clone(&controls);
    tokio::time::timeout(
        std::time::Duration::from_secs(2),
        tokio::task::spawn_blocking(move || close_ctrl.close()),
    )
    .await
    .expect("close() hung")
    .unwrap();

    // Child process must be gone (no leaked sleep process).
    let pid: i32 = std::fs::read_to_string(&pid_file)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    let mut gone = false;
    for _ in 0..40 {
        let alive = rustix::process::Pid::from_raw(pid)
            .and_then(|p| rustix::process::test_kill_process(p).ok())
            .is_some();
        if !alive {
            gone = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(
        gone,
        "hung guest-buttons helper pid {pid} was not terminated"
    );
}

#[tokio::test]
async fn gateway_streams_mjpeg_forwards_controls_and_releases_touch_on_disconnect() {
    // Fake Baguette server accepting POST /orientation, POST /input, and WS /stream.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let b_port = listener.local_addr().unwrap().port();
    let received_up = Arc::new(AtomicBool::new(false));
    let received_up_srv = Arc::clone(&received_up);

    let srv_task = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let up_flag = Arc::clone(&received_up_srv);
            tokio::spawn(async move {
                let mut peek = [0u8; 2048];
                let Ok(n) = sock.peek(&mut peek).await else {
                    return;
                };
                let head = String::from_utf8_lossy(&peek[..n]);
                if head.to_ascii_lowercase().contains("upgrade: websocket") {
                    let Ok(mut ws) = tokio_tungstenite::accept_async(sock).await else {
                        return;
                    };
                    // Send one minimal JPEG frame (SOI + SOF0 100x200 + EOI).
                    let jpeg = vec![
                        0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0xc8, 0x00, 0x64, 0x01,
                        0x01, 0x11, 0x00, 0xff, 0xd9,
                    ];
                    drop(ws.send(WsMessage::Binary(jpeg.into())).await);
                    while let Some(Ok(msg)) = ws.next().await {
                        if let WsMessage::Text(t) = msg
                            && t.contains("touch1-up")
                        {
                            up_flag.store(true, Ordering::SeqCst);
                            break;
                        }
                    }
                } else {
                    use tokio::io::{AsyncReadExt, AsyncWriteExt};
                    let mut buf = [0u8; 4096];
                    drop(sock.read(&mut buf).await);
                    let body = r#"{"ok":true}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(sock.write_all(resp.as_bytes()).await);
                }
            });
        }
    });

    let renewed = Arc::new(AtomicUsize::new(0));
    let renewed_cb = Arc::clone(&renewed);
    let backend = Arc::new(BaguetteGatewayBackend::new(TEST_UDID.into(), b_port, false));
    let gw = DevicePreviewGateway::start(
        "op-gw-1".into(),
        backend,
        Arc::new(|| true),
        Arc::new(move || {
            renewed_cb.fetch_add(1, Ordering::SeqCst);
        }),
        Arc::new(VirtualClock::new(1_000)),
    )
    .await
    .expect("start gateway");

    let base = format!("http://127.0.0.1:{}{}", gw.port, gw.path);
    let origin = format!("http://127.0.0.1:{}", gw.port);
    let client = reqwest::Client::new();

    // Viewer HTML served with CSP.
    let html_res = client.get(&base).send().await.unwrap();
    assert_eq!(html_res.status(), 200);
    assert!(html_res.headers().contains_key("content-security-policy"));
    let html = html_res.text().await.unwrap();
    assert!(html.contains("op-gw-1"));

    // Control POST rotates simulator and renews lease.
    let ctrl_res = client
        .post(format!("{base}control"))
        .header("Origin", &origin)
        .json(&json!({
            "operationId": "op-gw-1",
            "requestId": "req-1",
            "control": { "kind": "rotate", "direction": "right" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ctrl_res.status(), 200);
    let ctrl_json: Value = ctrl_res.json().await.unwrap();
    assert_eq!(ctrl_json["success"], true);
    assert_eq!(ctrl_json["rotation"], 90);
    assert!(renewed.load(Ordering::SeqCst) >= 1);

    // WebSocket stream receives framed MJPEG and releases touch on disconnect.
    let ws_url = format!(
        "ws://127.0.0.1:{}{}stream?w=100&h=200&dpr=1",
        gw.port, gw.path
    );
    let ws_req =
        tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(ws_url)
            .unwrap();
    let mut ws_req = ws_req;
    ws_req
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();

    let first_msg = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
        .await
        .expect("frame timeout")
        .unwrap()
        .unwrap();
    let WsMessage::Binary(bin) = first_msg else {
        panic!("expected binary JPEG frame");
    };
    assert_eq!(
        u32::from_be_bytes([bin[0], bin[1], bin[2], bin[3]]),
        SIMULATOR_FRAME_MAGIC
    );

    ws.send(WsMessage::Text(
        json!({ "type": "touch1-down", "x": 50, "y": 50, "width": 100, "height": 200 })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    // Drop client WS without sending touch1-up -> gateway must release touch1-up upstream.
    drop(ws.close(None).await);
    drop(ws);

    for _ in 0..100 {
        if received_up.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        received_up.load(Ordering::SeqCst),
        "gateway must release held touch on disconnect"
    );

    gw.close().await;
    srv_task.abort();
}

#[tokio::test]
#[ignore = "live macOS iOS Simulator + Baguette 0.2.15 verification"]
async fn live_ios_simulator_end_to_end_boot_stream_control_and_shutdown() {
    use std::process::{Command, Stdio};

    // Find an available iOS runtime and iPhone device type without touching existing simulators.
    let rt_out = Command::new("/usr/bin/xcrun")
        .args(["simctl", "list", "runtimes", "--json"])
        .stdin(Stdio::null())
        .output()
        .expect("simctl list runtimes");
    assert!(rt_out.status.success());
    let rt_json: Value = serde_json::from_slice(&rt_out.stdout).unwrap();
    let runtime = rt_json["runtimes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| {
            r["isAvailable"].as_bool() == Some(true)
                && r["identifier"]
                    .as_str()
                    .is_some_and(|s| s.contains(".iOS-"))
        })
        .expect("installed iOS runtime");
    let runtime_id = runtime["identifier"].as_str().unwrap().to_string();
    let dev_type_id = runtime["supportedDeviceTypes"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| {
            d["identifier"]
                .as_str()
                .is_some_and(|s| s.contains("iPhone-"))
        })
        .and_then(|d| d["identifier"].as_str())
        .expect("supported iPhone devicetype")
        .to_string();

    let create_out = Command::new("/usr/bin/xcrun")
        .args([
            "simctl",
            "create",
            "LodyRustIosVerify-Temp",
            &dev_type_id,
            &runtime_id,
        ])
        .stdin(Stdio::null())
        .output()
        .expect("simctl create");
    assert!(
        create_out.status.success(),
        "simctl create failed: {}",
        String::from_utf8_lossy(&create_out.stderr)
    );
    let temp_udid = String::from_utf8_lossy(&create_out.stdout)
        .trim()
        .to_string();

    struct DeleteGuard(String);
    impl Drop for DeleteGuard {
        fn drop(&mut self) {
            drop(
                Command::new("/usr/bin/xcrun")
                    .args(["simctl", "shutdown", &self.0])
                    .status(),
            );
            drop(
                Command::new("/usr/bin/xcrun")
                    .args(["simctl", "delete", &self.0])
                    .status(),
            );
        }
    }
    let _guard = DeleteGuard(temp_udid.clone());

    let data_dir = lody_env::home_dir().expect("home dir").join(".lody");
    let mgr = IosSimulatorManager::new_real(
        data_dir,
        "https://api.lody.ai".to_string(),
        Arc::new(crate::SystemClock::new()),
        FakeTunnelOpener::new(),
    );

    // 1. list
    let list = mgr
        .control(
            "ws-live",
            "sess-live",
            &json!({ "action": "list" }),
            false,
            false,
        )
        .await
        .unwrap();
    assert_eq!(list["success"], true);
    assert!(
        list["devices"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["udid"] == temp_udid)
    );

    // 2. start (boots temp simulator + launches Baguette + opens gateway)
    let start = mgr
        .control(
            "ws-live",
            "sess-live",
            &json!({ "action": "start", "udid": temp_udid }),
            false,
            false,
        )
        .await
        .unwrap();
    assert_eq!(start["success"], true);
    let op_id = start["preview"]["operationId"]
        .as_str()
        .unwrap()
        .to_string();

    let mut viewer_url = None;
    for _ in 0..180 {
        let st = mgr
            .control(
                "ws-live",
                "sess-live",
                &json!({ "action": "status", "operationId": op_id }),
                false,
                false,
            )
            .await
            .unwrap();
        let phase = st["preview"]["phase"].as_str().unwrap_or("");
        if phase == "ready" {
            viewer_url = st["preview"]["viewerUrl"].as_str().map(ToOwned::to_owned);
            break;
        }
        assert_ne!(phase, "failed", "preview failed: {st}");
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    let viewer_url = viewer_url.expect("viewerUrl became ready");

    // 3. HTTP viewer + control POST
    let parsed = url::Url::parse(&viewer_url).unwrap();
    let origin = parsed.origin().ascii_serialization();
    let client = reqwest::Client::new();
    let html_res = client.get(&viewer_url).send().await.unwrap();
    assert_eq!(html_res.status(), 200);

    let ctrl_res = client
        .post(format!("{viewer_url}control"))
        .header("Origin", &origin)
        .json(&json!({
            "operationId": op_id,
            "requestId": "live-req-1",
            "control": { "kind": "rotate", "direction": "right" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ctrl_res.status(), 200);
    let ctrl_json: Value = ctrl_res.json().await.unwrap();
    assert_eq!(ctrl_json["success"], true);
    assert_eq!(ctrl_json["rotation"], 90);

    // 3b. Press Home button (exercises spawn_blocking + guest-buttons helper with 10s timeout)
    let home_res = client
        .post(format!("{viewer_url}control"))
        .header("Origin", &origin)
        .json(&json!({
            "operationId": op_id,
            "requestId": "live-req-home",
            "control": { "kind": "button", "button": "home" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(home_res.status(), 200);
    let home_json: Value = home_res.json().await.unwrap();
    assert_eq!(home_json["success"], true);

    // 4. WebSocket H.264 stream receives a real live keyframe!
    let ws_url = format!(
        "ws://{}:{}{}stream?codec=h264&w=390&h=844&dpr=2",
        parsed.host_str().unwrap(),
        parsed.port().unwrap(),
        parsed.path()
    );
    let mut ws_req =
        tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(ws_url)
            .unwrap();
    ws_req
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();
    let msg = tokio::time::timeout(std::time::Duration::from_secs(15), ws.next())
        .await
        .expect("live H.264 frame timeout")
        .unwrap()
        .unwrap();
    let WsMessage::Binary(bin) = msg else {
        panic!("expected binary H.264 frame");
    };
    assert_eq!(
        u32::from_be_bytes([bin[0], bin[1], bin[2], bin[3]]),
        SIMULATOR_AVC_MAGIC
    );
    drop(ws.close(None).await);

    // 5. stop with shutdownDevice=true
    let stop = mgr
        .control(
            "ws-live",
            "sess-live",
            &json!({ "action": "stop", "operationId": op_id, "shutdownDevice": true }),
            false,
            false,
        )
        .await
        .unwrap();
    assert_eq!(stop["success"], true);
    assert_eq!(stop["preview"]["phase"], "closed");
}
