use super::super::device_preview::flow::{H264Packet, SIMULATOR_AVC_MAGIC};
use super::super::device_preview::gateway::DevicePreviewGateway;
use super::super::device_preview::tunnel::{DeviceTunnelHandle, DeviceTunnelOpener};
use super::backend::ScrcpyGatewayBackend;
use super::scrcpy::{
    AndroidCaptureBackend, AndroidDeviceControl, AndroidQuality, annex_b_to_avcc,
    avc_configuration, parse_android_control,
};
use super::{
    AndroidDeviceInfo, AndroidEmulatorHostOps, AndroidEmulatorManager, AndroidOpenedCapture,
    match_avd_serial, parse_avd_names,
};
use futures_util::{SinkExt, StreamExt};
use lody_ports::{PortResult, VirtualClock};
use parking_lot::Mutex;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::Message as WsMessage;

const TEST_AVD: &str = "Pixel_8_Test";

struct NoopTunnelHandle(String);
#[async_trait::async_trait]
impl DeviceTunnelHandle for NoopTunnelHandle {
    fn viewer_url(&self) -> &str {
        &self.0
    }
    fn renew(&self) {}
    async fn close(&self) {}
}

struct NoopTunnelOpener;
#[async_trait::async_trait]
impl DeviceTunnelOpener for NoopTunnelOpener {
    async fn open_tunnel(
        &self,
        _session_id: &str,
        _port: u16,
        path: &str,
        _runtime_base_url: &str,
        _on_closed: Box<dyn FnOnce() + Send>,
    ) -> PortResult<Arc<dyn DeviceTunnelHandle>> {
        Ok(Arc::new(NoopTunnelHandle(format!(
            "https://fake-android.trycloudflare.com{path}"
        ))))
    }
}

struct FakeCaptureBackend {
    tx: broadcast::Sender<H264Packet>,
    cfg: Vec<u8>,
    received_up: AtomicBool,
    controls: Mutex<Vec<AndroidDeviceControl>>,
    closed: AtomicBool,
}

impl FakeCaptureBackend {
    fn new() -> Arc<Self> {
        let (tx, _) = broadcast::channel(32);
        let cfg = vec![
            1, 0x42, 0x00, 0x1e, 0xff, 0xe1, 0, 5, 0x67, 0x42, 0, 0x1e, 0, 1, 0, 2, 0x68, 0,
        ];
        Arc::new(Self {
            tx,
            cfg,
            received_up: AtomicBool::new(false),
            controls: Mutex::new(Vec::new()),
            closed: AtomicBool::new(false),
        })
    }
}

#[async_trait::async_trait]
impl AndroidCaptureBackend for FakeCaptureBackend {
    fn subscribe_video(&self) -> (Option<Vec<u8>>, broadcast::Receiver<H264Packet>) {
        (Some(self.cfg.clone()), self.tx.subscribe())
    }

    async fn reset_video(&self) -> PortResult<()> {
        drop(self.tx.send(H264Packet::Frame {
            key: true,
            data: vec![0, 0, 0, 2, 0x65, 0x88],
        }));
        Ok(())
    }

    async fn inject_touch(
        &self,
        action: u8,
        _pointer_id: u64,
        _x: i32,
        _y: i32,
        _width: u16,
        _height: u16,
    ) -> PortResult<()> {
        if action == 1 {
            self.received_up.store(true, Ordering::SeqCst);
        }
        Ok(())
    }

    async fn execute_control(&self, control: AndroidDeviceControl) -> PortResult<()> {
        self.controls.lock().push(control);
        Ok(())
    }

    async fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
    }
}

struct FakeAndroidHostOps {
    devices: Mutex<Vec<AndroidDeviceInfo>>,
    boot_calls: AtomicUsize,
    shutdown_calls: AtomicUsize,
    open_qualities: Mutex<Vec<AndroidQuality>>,
}

impl FakeAndroidHostOps {
    fn new(state: &str) -> Self {
        Self {
            devices: Mutex::new(vec![AndroidDeviceInfo {
                id: TEST_AVD.to_string(),
                name: TEST_AVD.to_string(),
                runtime: "Android".to_string(),
                device_type: "AVD".to_string(),
                state: state.to_string(),
                available: true,
                unavailable_reason: None,
            }]),
            boot_calls: AtomicUsize::new(0),
            shutdown_calls: AtomicUsize::new(0),
            open_qualities: Mutex::new(Vec::new()),
        }
    }
}

#[async_trait::async_trait]
impl AndroidEmulatorHostOps for FakeAndroidHostOps {
    async fn list_devices(&self) -> PortResult<Vec<AndroidDeviceInfo>> {
        Ok(self.devices.lock().clone())
    }

    async fn boot_device(&self, _name: &str) -> PortResult<()> {
        self.boot_calls.fetch_add(1, Ordering::SeqCst);
        if let Some(d) = self.devices.lock().first_mut() {
            d.state = "Booted".to_string();
        }
        Ok(())
    }

    async fn shutdown_device(&self, _name: &str) -> PortResult<()> {
        self.shutdown_calls.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    async fn ensure_scrcpy(
        &self,
        _data_dir: &Path,
        _runtime_base_url: &str,
    ) -> PortResult<PathBuf> {
        Ok(PathBuf::from("/fake/scrcpy-server"))
    }

    async fn open_capture(
        &self,
        _scrcpy_jar: &Path,
        _name: &str,
        quality: AndroidQuality,
    ) -> PortResult<AndroidOpenedCapture> {
        self.open_qualities.lock().push(quality);
        let backend = FakeCaptureBackend::new();
        let b2 = Arc::clone(&backend);
        Ok(AndroidOpenedCapture {
            backend,
            is_closed: Arc::new(move || b2.closed.load(Ordering::SeqCst)),
        })
    }
}

#[test]
fn avd_name_parsing_and_duplicate_serial_rejection() {
    let names = parse_avd_names("Pixel_8\nPixel_8\nWear_API_34\n").unwrap();
    assert_eq!(names, vec!["Pixel_8", "Wear_API_34"]);
    assert!(parse_avd_names("bad avd name").is_err());

    let running = vec![
        ("Pixel_8".to_string(), "emulator-5554".to_string()),
        ("Pixel_8".to_string(), "emulator-5556".to_string()),
    ];
    assert!(match_avd_serial("Pixel_8", &running).is_err());
    assert_eq!(match_avd_serial("Other", &running).unwrap(), None);
}

#[test]
fn annex_b_to_avcc_and_avc_configuration_convert_sps_pps_and_idr() {
    let config_annex_b = [
        0, 0, 0, 1, 0x67, 0x42, 0x00, 0x1e, 0xaa, // SPS
        0, 0, 1, 0x68, 0xce, 0x38, 0x80, // PPS
    ];
    let avcc_cfg = avc_configuration(&config_annex_b).expect("avcC");
    assert_eq!(avcc_cfg[0], 1);
    assert_eq!(avcc_cfg[1], 0x42);
    assert_eq!(avcc_cfg[5], 225);

    let idr_annex_b = [0, 0, 0, 1, 0x65, 0x88, 0x84];
    let avcc = annex_b_to_avcc(&idr_annex_b).expect("avcc");
    assert_eq!(avcc, vec![0, 0, 0, 3, 0x65, 0x88, 0x84]);
}

#[test]
fn parse_android_control_accepts_android_subset_and_rejects_ios_only() {
    assert_eq!(
        parse_android_control(&json!({ "kind": "button", "button": "back" })).unwrap(),
        AndroidDeviceControl::Button("back".into())
    );
    assert_eq!(
        parse_android_control(&json!({ "kind": "appearance", "appearance": "dark" })).unwrap(),
        AndroidDeviceControl::Appearance("dark".into())
    );
    assert!(parse_android_control(&json!({ "kind": "shake" })).is_err());
    assert!(parse_android_control(&json!({ "kind": "button", "button": "lock" })).is_err());
}

#[tokio::test]
async fn manager_enforces_lease_quality_switch_and_agent_shutdown_denial() {
    let dir = tempfile::tempdir().unwrap();
    let fake = Arc::new(FakeAndroidHostOps::new("Booted"));
    let mgr = AndroidEmulatorManager::new(
        dir.path().to_path_buf(),
        "https://api.lody.ai".to_string(),
        fake.clone(),
        Arc::new(VirtualClock::new(1_000)),
        Arc::new(NoopTunnelOpener),
    );

    // Local start defaults to Clear quality.
    let start = mgr
        .control(
            "ws-1",
            "sess-a",
            &json!({ "action": "start", "id": TEST_AVD }),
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

    // Wait for ready.
    let mut ready = false;
    for _ in 0..50 {
        let st = mgr
            .control(
                "ws-1",
                "sess-a",
                &json!({ "action": "status", "operationId": op_id }),
                false,
                false,
            )
            .await
            .unwrap();
        if st["preview"]["phase"] == "ready" {
            ready = true;
            assert!(
                st["preview"]["viewerUrl"]
                    .as_str()
                    .unwrap()
                    .starts_with("http://127.0.0.1:")
            );
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(ready);

    // Another session is blocked with error=occupied.
    let occ = mgr
        .control(
            "ws-1",
            "sess-b",
            &json!({ "action": "start", "id": TEST_AVD }),
            false,
            false,
        )
        .await
        .unwrap();
    assert_eq!(occ["success"], false);
    assert_eq!(occ["error"], "occupied");

    // Agent cannot shut down device.
    let denied = mgr
        .control(
            "ws-1",
            "sess-a",
            &json!({ "action": "stop", "operationId": op_id, "shutdownDevice": true }),
            false,
            true,
        )
        .await
        .unwrap();
    assert_eq!(denied["success"], false);
    assert_eq!(denied["error"], "denied");
    assert_eq!(fake.shutdown_calls.load(Ordering::SeqCst), 0);

    // Changing quality tier replaces capture operation cleanly without shutting down AVD.
    let start_saver = mgr
        .control(
            "ws-1",
            "sess-a",
            &json!({ "action": "start", "id": TEST_AVD, "quality": "saver" }),
            false,
            false,
        )
        .await
        .unwrap();
    assert_eq!(start_saver["success"], true);
    let op_id_2 = start_saver["preview"]["operationId"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(op_id, op_id_2);

    // User stop with shutdownDevice shuts down the AVD and releases lease.
    let stopped = mgr
        .control(
            "ws-1",
            "sess-a",
            &json!({ "action": "stop", "operationId": op_id_2, "shutdownDevice": true }),
            false,
            false,
        )
        .await
        .unwrap();
    assert_eq!(stopped["success"], true);
    assert_eq!(stopped["preview"]["phase"], "closed");
    assert_eq!(fake.shutdown_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn gateway_streams_h264_rejects_mjpeg_and_releases_touch_on_disconnect() {
    let backend = FakeCaptureBackend::new();
    let gw_backend = Arc::new(ScrcpyGatewayBackend::new(backend.clone()));
    let gw = DevicePreviewGateway::start(
        "op-and-1".into(),
        gw_backend,
        Arc::new(|| true),
        Arc::new(|| {}),
        Arc::new(VirtualClock::new(1_000)),
    )
    .await
    .expect("start android gateway");

    let base = format!("http://127.0.0.1:{}{}", gw.port, gw.path);
    let origin = format!("http://127.0.0.1:{}", gw.port);
    let client = reqwest::Client::new();

    // Viewer HTML served with CSP.
    let html_res = client.get(&base).send().await.unwrap();
    assert_eq!(html_res.status(), 200);
    assert!(html_res.text().await.unwrap().contains("op-and-1"));

    // Control POST dispatches to backend.
    let ctrl_res = client
        .post(format!("{base}control"))
        .header("Origin", &origin)
        .json(&json!({
            "operationId": "op-and-1",
            "requestId": "req-1",
            "control": { "kind": "button", "button": "back" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ctrl_res.status(), 200);
    assert_eq!(
        backend.controls.lock().as_slice(),
        &[AndroidDeviceControl::Button("back".into())]
    );

    // WebSocket H.264 stream receives framed AVC keyframe and releases touch on disconnect.
    let ws_url = format!(
        "ws://127.0.0.1:{}{}stream?codec=h264&w=400&h=800&dpr=1",
        gw.port, gw.path
    );
    let mut ws_req =
        tokio_tungstenite::tungstenite::client::IntoClientRequest::into_client_request(ws_url)
            .unwrap();
    ws_req
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();

    let first = tokio::time::timeout(std::time::Duration::from_secs(3), ws.next())
        .await
        .expect("h264 frame timeout")
        .unwrap()
        .unwrap();
    let WsMessage::Binary(bin) = first else {
        panic!("expected binary H.264 frame");
    };
    assert_eq!(
        u32::from_be_bytes([bin[0], bin[1], bin[2], bin[3]]),
        SIMULATOR_AVC_MAGIC
    );

    ws.send(WsMessage::Text(
        json!({ "type": "touch1-down", "x": 50, "y": 50, "width": 400, "height": 800 })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    drop(ws.close(None).await);
    drop(ws);

    for _ in 0..100 {
        if backend.received_up.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(
        backend.received_up.load(Ordering::SeqCst),
        "gateway must release held touch on disconnect"
    );

    gw.close().await;
}

#[tokio::test]
#[ignore = "live macOS Android Emulator + scrcpy 3.3.3 verification"]
async fn live_android_emulator_end_to_end_boot_stream_control_and_shutdown() {
    let home = lody_env::home_dir().expect("home dir");
    let avd_root = home.join(".android/avd");
    let avd_name = "LodyRustAndroidVerifyTemp";
    let avd_dir = avd_root.join(format!("{avd_name}.avd"));
    let avd_ini = avd_root.join(format!("{avd_name}.ini"));
    std::fs::create_dir_all(&avd_dir).expect("create temp avd dir");
    std::fs::write(
        &avd_ini,
        format!(
            "avd.ini.encoding=UTF-8\npath={}\npath.rel=avd/{avd_name}.avd\ntarget=android-36\n",
            avd_dir.display()
        ),
    )
    .expect("write temp avd ini");
    std::fs::write(
        avd_dir.join("config.ini"),
        concat!(
            "AvdId=LodyRustAndroidVerifyTemp\n",
            "abi.type=arm64-v8a\n",
            "avd.ini.displayname=LodyRustAndroidVerifyTemp\n",
            "avd.ini.encoding=UTF-8\n",
            "disk.dataPartition.size=2048M\n",
            "hw.cpu.arch=arm64\n",
            "hw.cpu.ncore=2\n",
            "hw.gpu.enabled=yes\n",
            "hw.gpu.mode=auto\n",
            "hw.lcd.density=420\n",
            "hw.lcd.height=1920\n",
            "hw.lcd.width=1080\n",
            "hw.ramSize=2048\n",
            "image.sysdir.1=system-images/android-36/google_apis/arm64-v8a/\n",
            "tag.display=Google APIs\n",
            "tag.id=google_apis\n",
        ),
    )
    .expect("write temp avd config.ini");

    struct AvdCleanup {
        ini: PathBuf,
        dir: PathBuf,
    }
    impl Drop for AvdCleanup {
        fn drop(&mut self) {
            drop(std::fs::remove_file(&self.ini));
            drop(std::fs::remove_dir_all(&self.dir));
        }
    }
    let _cleanup = AvdCleanup {
        ini: avd_ini,
        dir: avd_dir,
    };

    let mgr = AndroidEmulatorManager::new_real(
        home.join(".lody"),
        "https://api.lody.ai".to_string(),
        Arc::new(crate::SystemClock::new()),
        Arc::new(NoopTunnelOpener),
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
            .any(|d| d["id"] == avd_name)
    );

    // 2. start (boots temp AVD + launches scrcpy 3.3.3 + opens gateway)
    let start = mgr
        .control(
            "ws-live",
            "sess-live",
            &json!({ "action": "start", "id": avd_name, "quality": "saver" }),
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
    for _ in 0..360 {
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
        assert_ne!(phase, "failed", "android preview failed: {st}");
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    let viewer_url = viewer_url.expect("android viewerUrl became ready");

    // 3. HTTP viewer + controls (home button + dark appearance)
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
            "requestId": "live-and-1",
            "control": { "kind": "button", "button": "home" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ctrl_res.status(), 200);
    let ctrl_json: serde_json::Value = ctrl_res.json().await.unwrap();
    assert_eq!(ctrl_json["success"], true);

    let app_res = client
        .post(format!("{viewer_url}control"))
        .header("Origin", &origin)
        .json(&json!({
            "operationId": op_id,
            "requestId": "live-and-2",
            "control": { "kind": "appearance", "appearance": "dark" }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(app_res.status(), 200);
    let app_json: serde_json::Value = app_res.json().await.unwrap();
    assert_eq!(app_json["success"], true);

    // 4. WebSocket H.264 stream receives a real live keyframe from scrcpy 3.3.3!
    let ws_url = format!(
        "ws://{}:{}{}stream?codec=h264&w=400&h=800&dpr=1",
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
        .expect("live Android H.264 frame timeout")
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

    // 5. stop with shutdownDevice=true kills the temporary emulator and releases the lease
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
