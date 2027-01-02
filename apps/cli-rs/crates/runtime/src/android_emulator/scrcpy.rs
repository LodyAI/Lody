use super::{ANDROID_COMMAND_TIMEOUT, run_stdout_timeout};
use crate::app_service::mcp_simulator_runtime::device_preview::flow::H264Packet;
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, broadcast};
use tokio_util::sync::CancellationToken;

pub const SCRCPY_VERSION: &str = "3.3.3";
pub const SCRCPY_SIZE: u64 = 90_164;
pub const SCRCPY_SHA256: &str = "7e70323ba7f259649dd4acce97ac4fefbae8102b2c6d91e2e7be613fd5354be0";
pub const ANDROID_VIEWER_GRACE_MS: u64 = 30_000;
const ANDROID_CONTROL_TIMEOUT: Duration = Duration::from_secs(10);
const TWO_MB: usize = 2 * 1024 * 1024;
const DEVICE_JAR_PATH: &str = "/data/local/tmp/lody-scrcpy-3.3.3.jar";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AndroidQuality {
    Saver,
    Balanced,
    Clear,
}

impl AndroidQuality {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "saver" => Some(Self::Saver),
            "balanced" => Some(Self::Balanced),
            "clear" => Some(Self::Clear),
            _ => None,
        }
    }

    pub fn encoder_options(self) -> (u32, u32, u32) {
        // (video_bit_rate, max_size, max_fps)
        match self {
            Self::Saver => (300_000, 640, 15),
            Self::Balanced => (600_000, 960, 24),
            Self::Clear => (1_000_000, 1280, 30),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AndroidDeviceControl {
    Button(String),
    Rotate,
    Text(String),
    Appearance(String),
}

pub fn parse_android_control(raw: &Value) -> Result<AndroidDeviceControl, &'static str> {
    let obj = raw.as_object().ok_or("invalid control")?;
    let kind = obj
        .get("kind")
        .and_then(Value::as_str)
        .ok_or("missing kind")?;
    match kind {
        "button" => {
            if obj.len() != 2 {
                return Err("extra keys");
            }
            let btn = obj
                .get("button")
                .and_then(Value::as_str)
                .ok_or("missing button")?;
            if !matches!(btn, "home" | "back" | "app-switcher") {
                return Err("unsupported button");
            }
            Ok(AndroidDeviceControl::Button(btn.to_string()))
        }
        "rotate" => {
            if obj.len() != 2 {
                return Err("extra keys");
            }
            let dir = obj
                .get("direction")
                .and_then(Value::as_str)
                .ok_or("missing direction")?;
            if !matches!(dir, "left" | "right") {
                return Err("invalid direction");
            }
            Ok(AndroidDeviceControl::Rotate)
        }
        "text" => {
            if obj.len() != 2 {
                return Err("extra keys");
            }
            let text = obj
                .get("text")
                .and_then(Value::as_str)
                .ok_or("missing text")?;
            let len = text.encode_utf16().count();
            if len == 0 || len > 16_000 {
                return Err("invalid text length");
            }
            Ok(AndroidDeviceControl::Text(text.to_string()))
        }
        "appearance" => {
            if obj.len() != 2 {
                return Err("extra keys");
            }
            let app = obj
                .get("appearance")
                .and_then(Value::as_str)
                .ok_or("missing appearance")?;
            if !matches!(app, "light" | "dark") {
                return Err("invalid appearance");
            }
            Ok(AndroidDeviceControl::Appearance(app.to_string()))
        }
        _ => Err("unsupported Android control"),
    }
}

pub fn verify_scrcpy_bytes(bytes: &[u8]) -> PortResult<()> {
    if bytes.len() as u64 != SCRCPY_SIZE {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "scrcpy server integrity check failed",
        ));
    }
    let digest = hex::encode(Sha256::digest(bytes));
    if digest != SCRCPY_SHA256 {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "scrcpy server integrity check failed",
        ));
    }
    Ok(())
}

/// Ensures the pinned scrcpy 3.3.3 server JAR is verified in `<data_dir>/runtimes/scrcpy/3.3.3/server/scrcpy-server`.
pub async fn ensure_scrcpy_server(data_dir: &Path, runtime_base_url: &str) -> PortResult<PathBuf> {
    let root = data_dir
        .join("runtimes")
        .join("scrcpy")
        .join(SCRCPY_VERSION);
    let installed = root.join("server");
    let binary = installed.join("scrcpy-server");
    if binary.is_file() {
        let verify_path = binary.clone();
        tokio::task::spawn_blocking(move || {
            let bytes = fs::read(&verify_path).map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "scrcpy server integrity check failed",
                )
            })?;
            verify_scrcpy_bytes(&bytes)
        })
        .await
        .map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("scrcpy integrity check join failed: {e}"),
            )
        })??;
        return Ok(binary);
    }

    fs::create_dir_all(&installed)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("create scrcpy dir: {e}")))?;
    let base = url::Url::parse(runtime_base_url).map_err(|_| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid runtime artifact channel.",
        )
    })?;
    if !matches!(base.scheme(), "http" | "https")
        || !base.username().is_empty()
        || base.password().is_some()
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid runtime artifact channel.",
        ));
    }
    let url = base
        .join(&format!(
            "/api/runtimes/scrcpy/{SCRCPY_VERSION}/universal/scrcpy-server-v{SCRCPY_VERSION}"
        ))
        .map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "Invalid runtime artifact URL.")
        })?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let mut resp = client.get(url).send().await.map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("scrcpy download failed: {e}"),
        )
    })?;
    if !resp.status().is_success() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("scrcpy download failed (HTTP {}).", resp.status().as_u16()),
        ));
    }
    let mut buf = Vec::with_capacity(SCRCPY_SIZE as usize);
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("scrcpy download: {e}")))?
    {
        if buf.len() + chunk.len() > SCRCPY_SIZE as usize {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "scrcpy download exceeds pinned size.",
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    verify_scrcpy_bytes(&buf)?;
    let tmp = installed.join(format!(
        "scrcpy-server.{}.tmp",
        uuid::Uuid::new_v4().simple()
    ));
    let mut out = File::create(&tmp)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("write scrcpy: {e}")))?;
    out.write_all(&buf)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("write scrcpy: {e}")))?;
    drop(out);
    fs::rename(&tmp, &binary)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("install scrcpy: {e}")))?;
    Ok(binary)
}

fn split_annex_b_nals(b: &[u8]) -> Result<Vec<&[u8]>, &'static str> {
    if b.is_empty() || b.len() > TWO_MB {
        return Err("Invalid H264 packet");
    }
    let mut starts: Vec<(usize, usize)> = Vec::new();
    let mut i = 0usize;
    while i + 2 < b.len() {
        if b[i] == 0 && b[i + 1] == 0 {
            let sz = if b[i + 2] == 1 {
                3
            } else if i + 3 < b.len() && b[i + 2] == 0 && b[i + 3] == 1 {
                4
            } else {
                0
            };
            if sz != 0 {
                starts.push((i, sz));
                i += sz;
                continue;
            }
        }
        i += 1;
    }
    if starts.is_empty() || starts[0].0 != 0 || starts.len() > 4096 {
        return Err("Invalid Annex B");
    }
    let mut out = Vec::with_capacity(starts.len());
    for idx in 0..starts.len() {
        let (at, sz) = starts[idx];
        let end = starts.get(idx + 1).map_or(b.len(), |&(next, _)| next);
        let nal = &b[at + sz..end];
        if nal.is_empty() {
            return Err("Empty NAL");
        }
        out.push(nal);
    }
    Ok(out)
}

pub fn annex_b_to_avcc(b: &[u8]) -> Result<Vec<u8>, &'static str> {
    let units = split_annex_b_nals(b)?;
    let total: usize = units.iter().map(|n| 4 + n.len()).sum();
    let mut out = Vec::with_capacity(total);
    for n in units {
        out.extend_from_slice(&(n.len() as u32).to_be_bytes());
        out.extend_from_slice(n);
    }
    Ok(out)
}

pub fn avc_configuration(b: &[u8]) -> Result<Vec<u8>, &'static str> {
    let units = split_annex_b_nals(b)?;
    let sps = units
        .iter()
        .copied()
        .find(|n| (n[0] % 32) == 7)
        .ok_or("Invalid AVC configuration")?;
    let pps = units
        .iter()
        .copied()
        .find(|n| (n[0] % 32) == 8)
        .ok_or("Invalid AVC configuration")?;
    if sps.len() < 4 || sps.len() + pps.len() > 4000 {
        return Err("Invalid AVC configuration");
    }
    let mut out = Vec::with_capacity(11 + sps.len() + pps.len());
    out.extend_from_slice(&[1, sps[1], sps[2], sps[3], 255, 225]);
    out.extend_from_slice(&(sps.len() as u16).to_be_bytes());
    out.extend_from_slice(sps);
    out.push(1);
    out.extend_from_slice(&(pps.len() as u16).to_be_bytes());
    out.extend_from_slice(pps);
    Ok(out)
}

async fn adb_send_cmd(stream: &mut TcpStream, cmd: &str) -> PortResult<()> {
    let header = format!("{:04x}{cmd}", cmd.len());
    stream
        .write_all(header.as_bytes())
        .await
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("adb write: {e}")))?;
    let mut status = [0u8; 4];
    stream
        .read_exact(&mut status)
        .await
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("adb read: {e}")))?;
    if &status == b"OKAY" {
        return Ok(());
    }
    let mut len_hex = [0u8; 4];
    if stream.read_exact(&mut len_hex).await.is_ok()
        && let Ok(len_str) = std::str::from_utf8(&len_hex)
        && let Ok(len) = usize::from_str_radix(len_str, 16)
    {
        let mut msg = vec![0u8; len.min(4096)];
        drop(stream.read_exact(&mut msg).await);
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("adb failed: {}", String::from_utf8_lossy(&msg)),
        ));
    }
    Err(PortError::new(
        PortErrorKind::Unavailable,
        "adb command failed",
    ))
}

async fn adb_connect_device(serial: &str, service: &str) -> PortResult<TcpStream> {
    let mut stream = TcpStream::connect(("127.0.0.1", 5037))
        .await
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("adb connect: {e}")))?;
    drop(stream.set_nodelay(true));
    adb_send_cmd(&mut stream, &format!("host:transport:{serial}")).await?;
    adb_send_cmd(&mut stream, service).await?;
    Ok(stream)
}

/// Abstract control/stream backend for Android Emulator so gateway tests can substitute fakes.
#[async_trait::async_trait]
pub trait AndroidCaptureBackend: Send + Sync {
    fn subscribe_video(&self) -> (Option<Vec<u8>>, broadcast::Receiver<H264Packet>);
    async fn reset_video(&self) -> PortResult<()>;
    async fn inject_touch(
        &self,
        action: u8,
        pointer_id: u64,
        x: i32,
        y: i32,
        width: u16,
        height: u16,
    ) -> PortResult<()>;
    async fn execute_control(&self, control: AndroidDeviceControl) -> PortResult<()>;
    async fn close(&self);
}

pub struct ScrcpySession {
    adb_bin: PathBuf,
    serial: String,
    cancel: CancellationToken,
    video_tx: broadcast::Sender<H264Packet>,
    latest_cfg: Arc<parking_lot::Mutex<Option<Vec<u8>>>>,
    ctrl_tx: Arc<Mutex<Option<tokio::net::tcp::OwnedWriteHalf>>>,
    clip_seq: AtomicU64,
}

impl ScrcpySession {
    pub async fn start(
        adb_bin: PathBuf,
        scrcpy_jar: &Path,
        serial: String,
        quality: AndroidQuality,
    ) -> PortResult<Arc<Self>> {
        let verify_path = scrcpy_jar.to_path_buf();
        tokio::task::spawn_blocking(move || {
            let bytes = fs::read(&verify_path).map_err(|_| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "scrcpy server integrity check failed",
                )
            })?;
            verify_scrcpy_bytes(&bytes)
        })
        .await
        .map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("scrcpy integrity check join failed: {e}"),
            )
        })??;

        // Ensure adb server is running and push the verified scrcpy-server jar to /data/local/tmp.
        let jar_str = scrcpy_jar.to_str().ok_or_else(|| {
            PortError::new(PortErrorKind::InvalidInput, "Invalid scrcpy server path.")
        })?;
        run_stdout_timeout(
            &adb_bin,
            &["-s", &serial, "push", jar_str, DEVICE_JAR_PATH],
            ANDROID_COMMAND_TIMEOUT,
        )
        .await
        .map_err(|e| {
            if e.kind == PortErrorKind::Timeout {
                e
            } else {
                PortError::new(
                    PortErrorKind::Unavailable,
                    "Failed to push scrcpy server to Android emulator.",
                )
            }
        })?;

        let scid_num = (uuid::Uuid::new_v4().as_u128() as u32) & 0x0fff_ffff;
        let scid_hex = format!("{scid_num:x}");
        let scid_padded = format!("{scid_num:08x}");
        let (bitrate, max_size, max_fps) = quality.encoder_options();
        let shell_cmd = format!(
            "shell:CLASSPATH={DEVICE_JAR_PATH} app_process / com.genymobile.scrcpy.Server {SCRCPY_VERSION} tunnel_forward=true video=true audio=false control=true video_codec=h264 video_bit_rate={bitrate} max_size={max_size} max_fps={max_fps} clipboard_autosync=false scid={scid_hex}"
        );
        let mut server_stream = adb_connect_device(&serial, &shell_cmd).await?;

        // Connect video socket (retry briefly while app_process opens localabstract:scrcpy_<scid>).
        let sock_service = format!("localabstract:scrcpy_{scid_padded}");
        let mut video_stream = None;
        for _ in 0..50 {
            if let Ok(mut s) = adb_connect_device(&serial, &sock_service).await {
                let mut dummy = [0u8; 1];
                if tokio::time::timeout(Duration::from_secs(2), s.read_exact(&mut dummy))
                    .await
                    .is_ok_and(|r| r.is_ok())
                {
                    video_stream = Some(s);
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let mut video_stream = video_stream.ok_or_else(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                "Timed out connecting to scrcpy video socket.",
            )
        })?;

        let ctrl_stream = adb_connect_device(&serial, &sock_service).await?;
        let (mut ctrl_rx, ctrl_tx_half) = ctrl_stream.into_split();

        // Read 64-byte device name + 12-byte codec header from video socket.
        let mut header = [0u8; 76];
        tokio::time::timeout(
            Duration::from_secs(10),
            video_stream.read_exact(&mut header),
        )
        .await
        .map_err(|_| PortError::new(PortErrorKind::Timeout, "scrcpy video header timeout"))?
        .map_err(|e| PortError::new(PortErrorKind::Unavailable, format!("scrcpy header: {e}")))?;

        let (video_tx, _) = broadcast::channel(64);
        let latest_cfg = Arc::new(parking_lot::Mutex::new(None));
        let cancel = CancellationToken::new();

        let session = Arc::new(Self {
            adb_bin,
            serial,
            cancel: cancel.clone(),
            video_tx: video_tx.clone(),
            latest_cfg: Arc::clone(&latest_cfg),
            ctrl_tx: Arc::new(Mutex::new(Some(ctrl_tx_half))),
            clip_seq: AtomicU64::new(1),
        });

        // Drain server shell stdout until cancelled.
        let c_srv = cancel.clone();
        lody_task_scope::spawn_named("runtime.scrcpy_server_stdout", async move {
            let mut buf = [0u8; 1024];
            loop {
                tokio::select! {
                    _ = c_srv.cancelled() => break,
                    res = server_stream.read(&mut buf) => {
                        match res {
                            Ok(0) | Err(_) => {
                                c_srv.cancel();
                                break;
                            }
                            Ok(_) => {}
                        }
                    }
                }
            }
        });

        // Drain device->client control socket messages so TCP window never stalls.
        let c_ctrl = cancel.clone();
        lody_task_scope::spawn_named("runtime.scrcpy_ctrl_drain", async move {
            let mut buf = [0u8; 1024];
            loop {
                tokio::select! {
                    _ = c_ctrl.cancelled() => break,
                    res = ctrl_rx.read(&mut buf) => {
                        if matches!(res, Ok(0) | Err(_)) {
                            break;
                        }
                    }
                }
            }
        });

        // Video pump task: reads framed scrcpy 3.3.3 Annex-B packets and converts to avcC/AVCC.
        let c_vid = cancel.clone();
        lody_task_scope::spawn_named("runtime.scrcpy_video_pump", async move {
            let mut pkt_hdr = [0u8; 12];
            loop {
                let read_hdr = tokio::select! {
                    _ = c_vid.cancelled() => break,
                    r = video_stream.read_exact(&mut pkt_hdr) => r,
                };
                if read_hdr.is_err() {
                    c_vid.cancel();
                    break;
                }
                let pts_flags = u64::from_be_bytes([
                    pkt_hdr[0], pkt_hdr[1], pkt_hdr[2], pkt_hdr[3], pkt_hdr[4], pkt_hdr[5],
                    pkt_hdr[6], pkt_hdr[7],
                ]);
                let size =
                    u32::from_be_bytes([pkt_hdr[8], pkt_hdr[9], pkt_hdr[10], pkt_hdr[11]]) as usize;
                if size == 0 || size > TWO_MB {
                    c_vid.cancel();
                    break;
                }
                let mut payload = vec![0u8; size];
                let read_body = tokio::select! {
                    _ = c_vid.cancelled() => break,
                    r = video_stream.read_exact(&mut payload) => r,
                };
                if read_body.is_err() {
                    c_vid.cancel();
                    break;
                }
                let is_config = (pts_flags & (1u64 << 63)) != 0;
                let is_key = (pts_flags & (1u64 << 62)) != 0;
                if is_config {
                    if let Ok(cfg) = avc_configuration(&payload) {
                        *latest_cfg.lock() = Some(cfg.clone());
                        drop(video_tx.send(H264Packet::Configuration(cfg)));
                    }
                } else if let Ok(avcc) = annex_b_to_avcc(&payload) {
                    drop(video_tx.send(H264Packet::Frame {
                        key: is_key,
                        data: avcc,
                    }));
                }
            }
        });

        Ok(session)
    }

    pub fn is_closed(&self) -> bool {
        self.cancel.is_cancelled()
    }

    async fn send_control_bytes(&self, bytes: &[u8]) -> PortResult<()> {
        let mut guard = self.ctrl_tx.lock().await;
        let Some(tx) = guard.as_mut() else {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Android control channel closed",
            ));
        };
        tokio::time::timeout(ANDROID_CONTROL_TIMEOUT, tx.write_all(bytes))
            .await
            .map_err(|_| PortError::new(PortErrorKind::Timeout, "Android control timed out"))?
            .map_err(|_| PortError::new(PortErrorKind::Unavailable, "Android control write failed"))
    }
}

#[async_trait::async_trait]
impl AndroidCaptureBackend for ScrcpySession {
    fn subscribe_video(&self) -> (Option<Vec<u8>>, broadcast::Receiver<H264Packet>) {
        let cfg = self.latest_cfg.lock().clone();
        (cfg, self.video_tx.subscribe())
    }

    async fn reset_video(&self) -> PortResult<()> {
        // scrcpy 3.3.3 TYPE_RESET_VIDEO = 17
        self.send_control_bytes(&[17u8]).await
    }

    async fn inject_touch(
        &self,
        action: u8,
        pointer_id: u64,
        x: i32,
        y: i32,
        width: u16,
        height: u16,
    ) -> PortResult<()> {
        let mut msg = Vec::with_capacity(32);
        msg.push(2u8); // TYPE_INJECT_TOUCH_EVENT
        msg.push(action);
        msg.extend_from_slice(&pointer_id.to_be_bytes());
        msg.extend_from_slice(&x.to_be_bytes());
        msg.extend_from_slice(&y.to_be_bytes());
        msg.extend_from_slice(&width.to_be_bytes());
        msg.extend_from_slice(&height.to_be_bytes());
        let pressure: u16 = if action == 1 { 0 } else { 0xffff };
        msg.extend_from_slice(&pressure.to_be_bytes());
        msg.extend_from_slice(&0u32.to_be_bytes()); // action_button
        msg.extend_from_slice(&0u32.to_be_bytes()); // buttons
        self.send_control_bytes(&msg).await
    }

    async fn execute_control(&self, control: AndroidDeviceControl) -> PortResult<()> {
        match control {
            AndroidDeviceControl::Button(btn) => {
                let keycode: u32 = match btn.as_str() {
                    "home" => 3,
                    "back" => 4,
                    "app-switcher" => 187,
                    _ => {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "Unsupported Android control",
                        ));
                    }
                };
                for action in [0u8, 1u8] {
                    let mut msg = Vec::with_capacity(14);
                    msg.push(0u8); // TYPE_INJECT_KEYCODE
                    msg.push(action);
                    msg.extend_from_slice(&keycode.to_be_bytes());
                    msg.extend_from_slice(&0u32.to_be_bytes()); // repeat
                    msg.extend_from_slice(&0u32.to_be_bytes()); // metastate
                    self.send_control_bytes(&msg).await?;
                }
                Ok(())
            }
            AndroidDeviceControl::Rotate => self.send_control_bytes(&[11u8]).await,
            AndroidDeviceControl::Text(text) => {
                let seq = self.clip_seq.fetch_add(1, Ordering::Relaxed);
                let utf8 = text.as_bytes();
                let mut msg = Vec::with_capacity(14 + utf8.len());
                msg.push(9u8); // TYPE_SET_CLIPBOARD
                msg.extend_from_slice(&seq.to_be_bytes());
                msg.push(1u8); // paste = true
                msg.extend_from_slice(&(utf8.len() as u32).to_be_bytes());
                msg.extend_from_slice(utf8);
                self.send_control_bytes(&msg).await
            }
            AndroidDeviceControl::Appearance(appearance) => {
                let mode = if appearance == "dark" { "yes" } else { "no" };
                let expected = format!("Night mode: {mode}");
                let out = run_stdout_timeout(
                    &self.adb_bin,
                    &["-s", &self.serial, "shell", "cmd", "uimode", "night", mode],
                    ANDROID_CONTROL_TIMEOUT,
                )
                .await?;
                if out.trim() != expected {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "Android appearance change failed",
                    ));
                }
                Ok(())
            }
        }
    }

    async fn close(&self) {
        self.cancel.cancel();
        let mut guard = self.ctrl_tx.lock().await;
        *guard = None;
    }
}
