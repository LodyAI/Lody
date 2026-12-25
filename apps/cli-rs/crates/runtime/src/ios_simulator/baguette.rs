use crate::app_service::mcp_simulator_runtime::device_preview::flow::H264Packet;
use base64::Engine as _;
use flate2::read::GzDecoder;
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

pub const BAGUETTE_VERSION: &str = "0.2.15";
pub const BAGUETTE_PLATFORM: &str = "darwin-arm64";
pub const BAGUETTE_FILE_NAME: &str = "baguette_v0.2.15_macOS_arm64.tar.gz";
pub const BAGUETTE_ARCHIVE_SIZE: u64 = 36_387_179;
pub const BAGUETTE_ARCHIVE_SHA256: &str =
    "b8f8e6a1fda09f3cf8580a84e48961472ad444dd528530f099258649af594fb5";
pub const BAGUETTE_EXECUTABLE_SHA256: &str =
    "1396a1bbe2e130b697f86eb212825e9c3a2cedc6a5adf3e9b176999e348318d7";

pub const BEZEL_MAX_BYTES: usize = 4 * 1024 * 1024;
pub const IDLE_BEZEL_MAX_BYTES: usize = 256 * 1024;
const TWO_MB: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExteriorScreen {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub radius: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExteriorButton {
    pub button: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExteriorGeometry {
    pub width: f64,
    pub height: f64,
    pub screen: ExteriorScreen,
    pub buttons: Vec<ExteriorButton>,
}

#[derive(Debug, Clone)]
pub struct ExteriorAsset {
    pub geometry: ExteriorGeometry,
    pub png: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IdleExteriorAsset {
    pub geometry: ExteriorGeometry,
    pub png_base64: String,
}

#[derive(Debug, Clone)]
pub struct AvcDescription {
    pub bytes: Vec<u8>,
    pub frame_bits: u32,
    pub pps_id: u32,
}

struct Bits {
    buf: Vec<u8>,
    offset: usize,
}

impl Bits {
    fn from_nal(nal: &[u8]) -> Self {
        let mut rbsp = Vec::with_capacity(nal.len());
        for i in 1..nal.len() {
            if !(nal[i] == 3 && i >= 2 && nal[i - 1] == 0 && nal[i - 2] == 0) {
                rbsp.push(nal[i]);
            }
        }
        Self {
            buf: rbsp,
            offset: 0,
        }
    }

    fn read(&mut self, n: u32) -> Result<u32, &'static str> {
        if n > 32 || self.offset + n as usize > self.buf.len() * 8 {
            return Err("AVC bits");
        }
        let mut v = 0u32;
        for _ in 0..n {
            let byte = self.buf[self.offset >> 3];
            let bit = (byte >> (7 - (self.offset & 7))) & 1;
            self.offset += 1;
            v = (v << 1) | u32::from(bit);
        }
        Ok(v)
    }

    fn ue(&mut self) -> Result<u32, &'static str> {
        let mut zeros = 0u32;
        while self.read(1)? == 0 {
            zeros += 1;
            if zeros > 24 {
                return Err("AVC exp-golomb");
            }
        }
        Ok(((1u32 << zeros) - 1) + self.read(zeros)?)
    }

    fn se(&mut self) -> Result<i32, &'static str> {
        let n = self.ue()?;
        Ok(if (n & 1) != 0 {
            n.div_ceil(2) as i32
        } else {
            -((n / 2) as i32)
        })
    }
}

pub fn parse_avc_description(bytes: &[u8]) -> Result<AvcDescription, &'static str> {
    if bytes.len() < 12 || bytes.len() > 4096 || bytes[0] != 1 || bytes[4] != 255 || bytes[5] != 225
    {
        return Err("AVC description");
    }
    let sps_len = u16::from_be_bytes([bytes[6], bytes[7]]) as usize;
    let end = 8 + sps_len;
    if sps_len < 5 || end + 3 > bytes.len() || (bytes[8] % 32) != 7 || bytes[end] != 1 {
        return Err("AVC SPS");
    }
    let pps_len = u16::from_be_bytes([bytes[end + 1], bytes[end + 2]]) as usize;
    if end + 3 + pps_len > bytes.len() || (bytes[end + 3] % 32) != 8 {
        return Err("AVC PPS");
    }
    let mut s = Bits::from_nal(&bytes[8..end]);
    let profile = s.read(8)?;
    s.read(16)?;
    let sps_id = s.ue()?;
    let is_high = matches!(
        profile,
        100 | 110 | 122 | 244 | 44 | 83 | 86 | 118 | 128 | 138 | 139 | 134 | 135
    );
    if is_high {
        if s.ue()? != 1 || s.ue()? != 0 || s.ue()? != 0 {
            return Err("AVC chroma");
        }
        s.read(1)?;
        if s.read(1)? != 0 {
            for i in 0..8 {
                if s.read(1)? != 0 {
                    let count = if i < 6 { 16 } else { 64 };
                    let (mut last, mut next) = (8i32, 8i32);
                    for _ in 0..count {
                        if next != 0 {
                            next = (last + s.se()? + 256) % 256;
                        }
                        if next != 0 {
                            last = next;
                        }
                    }
                }
            }
        }
    } else if !matches!(profile, 66 | 77 | 88) {
        return Err("AVC profile");
    }
    let frame_bits = s.ue()? + 4;
    if frame_bits > 16 {
        return Err("AVC frame number");
    }
    let poc = s.ue()?;
    if poc == 0 {
        s.ue()?;
    } else if poc == 1 {
        s.read(1)?;
        s.se()?;
        s.se()?;
        let n = s.ue()?;
        if n > 255 {
            return Err("AVC cycle");
        }
        for _ in 0..n {
            s.se()?;
        }
    } else if poc != 2 {
        return Err("AVC POC");
    }
    s.ue()?;
    s.read(1)?;
    s.ue()?;
    s.ue()?;
    if s.read(1)? != 1 {
        return Err("AVC interlaced");
    }
    let mut p = Bits::from_nal(&bytes[end + 3..end + 3 + pps_len]);
    let pps_id = p.ue()?;
    if p.ue()? != sps_id {
        return Err("AVC parameter set");
    }
    Ok(AvcDescription {
        bytes: bytes.to_vec(),
        frame_bits,
        pps_id,
    })
}

fn avc_frame_info(
    payload: &[u8],
    desc: &AvcDescription,
) -> Result<(u32, bool, bool), &'static str> {
    let mut offset = 0usize;
    let mut res: Option<(u32, bool, bool)> = None;
    while offset < payload.len() {
        if offset + 4 > payload.len() {
            return Err("AVC NAL");
        }
        let size = u32::from_be_bytes([
            payload[offset],
            payload[offset + 1],
            payload[offset + 2],
            payload[offset + 3],
        ]) as usize;
        offset += 4;
        if size < 1 || size > payload.len() - offset {
            return Err("AVC NAL length");
        }
        let nal = &payload[offset..offset + size];
        offset += size;
        let hdr = nal[0];
        let nal_type = hdr & 31;
        if (hdr & 128) != 0 {
            return Err("AVC forbidden bit");
        }
        if nal_type != 1 && nal_type != 5 {
            if !matches!(nal_type, 6 | 9 | 12) {
                return Err("AVC unexpected NAL");
            }
            continue;
        }
        let mut b = Bits::from_nal(&nal[..nal.len().min(128)]);
        b.ue()?;
        let st = b.ue()? % 5;
        if (st != 0 && st != 2) || b.ue()? != desc.pps_id {
            return Err("AVC slice");
        }
        let frame_num = b.read(desc.frame_bits)?;
        let key = nal_type == 5;
        let reference = (hdr & 96) != 0;
        let cur = (frame_num, key, reference);
        if let Some(prev) = res
            && prev != cur
        {
            return Err("AVC mixed picture");
        }
        res = Some(cur);
    }
    let Some(info) = res else {
        return Err("AVC picture");
    };
    if info.1 && info.0 != 0 {
        return Err("AVC picture");
    }
    Ok(info)
}

#[derive(Default)]
pub struct BaguetteH264Parser {
    desc: Option<AvcDescription>,
    last_ref: Option<u32>,
}

impl BaguetteH264Parser {
    pub fn parse(&mut self, message: &[u8]) -> Result<Vec<H264Packet>, &'static str> {
        let Some((&tag, payload)) = message.split_first() else {
            return Err("AVC packet");
        };
        if tag == 4 {
            return Ok(Vec::new());
        }
        if tag == 1 {
            let desc = parse_avc_description(payload)?;
            let out = desc.bytes.clone();
            self.desc = Some(desc);
            self.last_ref = None;
            return Ok(vec![H264Packet::Configuration(out)]);
        }
        if (tag != 2 && tag != 3) || payload.len() > TWO_MB {
            return Err("AVC packet");
        }
        let Some(desc) = self.desc.as_ref() else {
            return Err("AVC packet");
        };
        let (frame_num, key, reference) = avc_frame_info(payload, desc)?;
        if key != (tag == 2) {
            return Err("AVC key tag");
        }
        let modulus = 1u32 << desc.frame_bits;
        let gap = !key
            && self
                .last_ref
                .is_none_or(|prev| frame_num != (prev + 1) % modulus);
        if reference {
            self.last_ref = Some(frame_num);
        }
        let frame = H264Packet::Frame {
            key,
            data: payload.to_vec(),
        };
        if gap {
            Ok(vec![H264Packet::Discontinuity, frame])
        } else {
            Ok(vec![frame])
        }
    }
}

pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65536];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn extract_tar_gz_safe(archive_path: &Path, dest: &Path) -> PortResult<()> {
    let file = File::open(archive_path)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("open archive: {e}")))?;
    let mut gz = GzDecoder::new(file);
    let mut hdr = [0u8; 512];
    loop {
        match gz.read_exact(&mut hdr) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(e) => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("tar header read failed: {e}"),
                ));
            }
        }
        if hdr.iter().all(|&b| b == 0) {
            break;
        }
        let name_end = hdr[..100].iter().position(|&b| b == 0).unwrap_or(100);
        let name = std::str::from_utf8(&hdr[..name_end])
            .map_err(|_| PortError::new(PortErrorKind::Internal, "invalid tar entry name"))?;
        let prefix_end = hdr[345..500].iter().position(|&b| b == 0).unwrap_or(155);
        let prefix = std::str::from_utf8(&hdr[345..345 + prefix_end]).unwrap_or("");
        let full_name = if prefix.is_empty() {
            name.to_string()
        } else {
            format!("{prefix}/{name}")
        };
        let size_str = std::str::from_utf8(&hdr[124..136])
            .unwrap_or("0")
            .trim_matches(|c: char| c == '\0' || c.is_ascii_whitespace());
        let size = u64::from_str_radix(size_str, 8).unwrap_or(0);
        let typeflag = hdr[156];
        let padded = size.div_ceil(512) * 512;

        // Strip 1 leading path component to match `tar.x({ strip: 1 })`.
        let stripped = full_name
            .trim_start_matches("./")
            .split_once('/')
            .map(|(_, rest)| rest)
            .unwrap_or("");
        let mut safe_rel = PathBuf::new();
        let mut bad = stripped.is_empty();
        for comp in Path::new(stripped).components() {
            match comp {
                Component::Normal(c) => safe_rel.push(c),
                _ => {
                    bad = true;
                    break;
                }
            }
        }

        let is_file = typeflag == 0 || typeflag == b'0';
        let is_dir = typeflag == b'5';
        if !bad && is_dir {
            fs::create_dir_all(dest.join(&safe_rel)).map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("tar mkdir failed: {e}"))
            })?;
        } else if !bad && is_file {
            let out_path = dest.join(&safe_rel);
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent).map_err(|e| {
                    PortError::new(PortErrorKind::Internal, format!("tar mkdir failed: {e}"))
                })?;
            }
            let mut out = File::create(&out_path).map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("tar create failed: {e}"))
            })?;
            let mut remaining = size;
            let mut buf = [0u8; 32768];
            while remaining > 0 {
                let to_read = (remaining as usize).min(buf.len());
                gz.read_exact(&mut buf[..to_read]).map_err(|e| {
                    PortError::new(PortErrorKind::Internal, format!("tar read failed: {e}"))
                })?;
                out.write_all(&buf[..to_read]).map_err(|e| {
                    PortError::new(PortErrorKind::Internal, format!("tar write failed: {e}"))
                })?;
                remaining -= to_read as u64;
            }
            let pad = (padded - size) as usize;
            if pad > 0 {
                let mut skip = [0u8; 512];
                gz.read_exact(&mut skip[..pad]).map_err(|e| {
                    PortError::new(PortErrorKind::Internal, format!("tar pad failed: {e}"))
                })?;
            }
            continue;
        }
        // Skip payload for ignored/non-file entries.
        let mut remaining = padded;
        let mut buf = [0u8; 32768];
        while remaining > 0 {
            let to_read = (remaining as usize).min(buf.len());
            gz.read_exact(&mut buf[..to_read]).map_err(|e| {
                PortError::new(PortErrorKind::Internal, format!("tar skip failed: {e}"))
            })?;
            remaining -= to_read as u64;
        }
    }
    Ok(())
}

/// Ensures the pinned Baguette binary is installed and SHA-256 verified in `<data_dir>/runtimes/baguette/<version>/darwin-arm64/Baguette`.
pub async fn ensure_baguette_binary(
    data_dir: &Path,
    runtime_base_url: &str,
) -> PortResult<PathBuf> {
    if !(cfg!(target_os = "macos") && cfg!(target_arch = "aarch64")) {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Baguette requires Apple Silicon macOS 15 or newer.",
        ));
    }
    let root = data_dir
        .join("runtimes")
        .join("baguette")
        .join(BAGUETTE_VERSION);
    let installed = root.join(BAGUETTE_PLATFORM);
    let binary = installed.join("Baguette");
    if binary.is_file() {
        let digest = sha256_file(&binary).map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("Baguette integrity check failed: {e}"),
            )
        })?;
        if digest != BAGUETTE_EXECUTABLE_SHA256 {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "Baguette integrity check failed. Remove its versioned runtime cache and retry.",
            ));
        }
        return Ok(binary);
    }

    fs::create_dir_all(&root)
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("create runtime dir: {e}")))?;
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
            "/api/runtimes/baguette/{BAGUETTE_VERSION}/{BAGUETTE_PLATFORM}/{BAGUETTE_FILE_NAME}"
        ))
        .map_err(|_| {
            PortError::new(PortErrorKind::InvalidInput, "Invalid runtime artifact URL.")
        })?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(300))
        .build()
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let mut resp = client.get(url).send().await.map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("baguette download failed: {e}"),
        )
    })?;
    if !resp.status().is_success() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!(
                "baguette download failed (HTTP {}).",
                resp.status().as_u16()
            ),
        ));
    }

    let scratch = tempfile::tempdir_in(&root)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let archive_path = scratch.path().join("download.tar.gz");
    let mut out = File::create(&archive_path)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    while let Some(chunk) = resp.chunk().await.map_err(|e| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("baguette download: {e}"),
        )
    })? {
        total = total.saturating_add(chunk.len() as u64);
        if total > BAGUETTE_ARCHIVE_SIZE {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "baguette download exceeds pinned size.",
            ));
        }
        hasher.update(&chunk);
        out.write_all(&chunk)
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    }
    drop(out);
    if total != BAGUETTE_ARCHIVE_SIZE || hex::encode(hasher.finalize()) != BAGUETTE_ARCHIVE_SHA256 {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "baguette integrity check failed.",
        ));
    }

    let unpacked = scratch.path().join("unpacked");
    fs::create_dir_all(&unpacked)
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    extract_tar_gz_safe(&archive_path, &unpacked)?;
    let staged_bin = unpacked.join("Baguette");
    let exec_digest = sha256_file(&staged_bin).map_err(|_| {
        PortError::new(
            PortErrorKind::Unavailable,
            "Baguette integrity check failed. Remove its versioned runtime cache and retry.",
        )
    })?;
    if exec_digest != BAGUETTE_EXECUTABLE_SHA256 {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Baguette integrity check failed. Remove its versioned runtime cache and retry.",
        ));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&staged_bin, fs::Permissions::from_mode(0o700))
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    }
    if !installed.exists() {
        drop(fs::rename(&unpacked, &installed));
    }
    Ok(binary)
}

pub struct BaguetteProcess {
    pub port: u16,
    child: Option<Child>,
}

impl BaguetteProcess {
    pub async fn start(binary: &Path) -> PortResult<Self> {
        let port = {
            let listener = TcpListener::bind("127.0.0.1:0")
                .map_err(|e| PortError::new(PortErrorKind::Internal, format!("port bind: {e}")))?;
            listener
                .local_addr()
                .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?
                .port()
        };

        let mut cmd = Command::new(binary);
        cmd.args([
            "serve",
            "--host",
            "127.0.0.1",
            "--port",
            &port.to_string(),
            "--no-plugins",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let child = cmd.spawn().map_err(|e| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("Failed to start Baguette server: {e}"),
            )
        })?;
        let mut proc = Self {
            port,
            child: Some(child),
        };

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(1))
            .build()
            .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        let url = format!("http://127.0.0.1:{port}/simulators");
        let polls = [20u64, 30, 50, 100];
        let mut idx = 0usize;
        let mut waited_ms = 0u64;
        loop {
            if let Some(c) = proc.child.as_mut()
                && let Ok(Some(_)) = c.try_wait()
            {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "Simulator capture process stopped before ready.",
                ));
            }
            if let Ok(res) = client.get(&url).send().await
                && res.status().is_success()
            {
                return Ok(proc);
            }
            if waited_ms >= 30_000 {
                proc.stop_sync();
                return Err(PortError::new(
                    PortErrorKind::Timeout,
                    "Timed out waiting for Baguette server.",
                ));
            }
            let delay_ms = polls[idx.min(polls.len() - 1)];
            idx += 1;
            waited_ms = waited_ms.saturating_add(delay_ms);
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
    }

    #[cfg(test)]
    pub fn fake_on_port(port: u16) -> Self {
        Self { port, child: None }
    }

    pub fn has_exited(&mut self) -> bool {
        match self.child.as_mut() {
            Some(c) => matches!(c.try_wait(), Ok(Some(_))),
            None => !cfg!(test),
        }
    }

    pub fn stop_sync(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        terminate_child_group(&mut child, Duration::from_secs(3));
    }
}

impl Drop for BaguetteProcess {
    fn drop(&mut self) {
        self.stop_sync();
    }
}

pub fn terminate_child_group(child: &mut Child, grace: Duration) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(unix)]
    {
        let pid = child.id() as i32;
        if let Some(pgid) = rustix::process::Pid::from_raw(pid)
            && rustix::process::kill_process_group(pgid, rustix::process::Signal::TERM).is_err()
        {
        }
    }
    #[cfg(not(unix))]
    {
        drop(child.kill());
    }
    let steps = (grace.as_millis() as u64 / 25).max(1);
    for _ in 0..steps {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    #[cfg(unix)]
    {
        let pid = child.id() as i32;
        if let Some(pgid) = rustix::process::Pid::from_raw(pid)
            && rustix::process::kill_process_group(pgid, rustix::process::Signal::KILL).is_err()
        {
        }
    }
    drop(child.kill());
    drop(child.wait());
}

pub fn validate_exterior_geometry(g: &ExteriorGeometry) -> bool {
    let valid_size = |v: f64| v.is_finite() && v > 0.0 && v <= 16384.0;
    let valid_pos = |v: f64| v.is_finite() && (0.0..=16384.0).contains(&v);
    let inside = |x: f64, y: f64, w: f64, h: f64| {
        valid_pos(x)
            && valid_pos(y)
            && valid_size(w)
            && valid_size(h)
            && x + w <= g.width
            && y + h <= g.height
    };
    if !valid_size(g.width) || !valid_size(g.height) || g.buttons.len() > 16 {
        return false;
    }
    if !inside(g.screen.x, g.screen.y, g.screen.width, g.screen.height)
        || !valid_pos(g.screen.radius)
        || g.screen.radius > g.screen.width.min(g.screen.height) / 2.0
    {
        return false;
    }
    g.buttons.iter().all(|b| {
        matches!(
            b.button.as_str(),
            "home" | "lock" | "volume-up" | "volume-down" | "action"
        ) && inside(b.x, b.y, b.width, b.height)
    })
}

pub fn is_bezel_png(bytes: &[u8], g: &ExteriorGeometry, max_bytes: usize) -> bool {
    if bytes.len() < 24 || bytes.len() > max_bytes {
        return false;
    }
    if &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return false;
    }
    let ihdr = u32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]);
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) as f64;
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]) as f64;
    ihdr == 0x4948_4452
        && (w - g.width).abs() < 0.001
        && (h - g.height).abs() < 0.001
        && (g.width * g.height) <= (16 * 1024 * 1024) as f64
}

pub fn parse_idle_exterior(layout_json: &str, png: &[u8]) -> PortResult<IdleExteriorAsset> {
    let v: Value = serde_json::from_str(layout_json)
        .map_err(|_| PortError::new(PortErrorKind::Internal, "Invalid device exterior."))?;
    let geometry = ExteriorGeometry {
        width: v["composite"]["width"].as_f64().unwrap_or(0.0),
        height: v["composite"]["height"].as_f64().unwrap_or(0.0),
        screen: ExteriorScreen {
            x: v["screen"]["x"].as_f64().unwrap_or(-1.0),
            y: v["screen"]["y"].as_f64().unwrap_or(-1.0),
            width: v["screen"]["width"].as_f64().unwrap_or(0.0),
            height: v["screen"]["height"].as_f64().unwrap_or(0.0),
            radius: v["innerCornerRadius"].as_f64().unwrap_or(-1.0),
        },
        buttons: Vec::new(),
    };
    if !validate_exterior_geometry(&geometry) || !is_bezel_png(png, &geometry, IDLE_BEZEL_MAX_BYTES)
    {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Invalid device exterior.",
        ));
    }
    Ok(IdleExteriorAsset {
        geometry,
        png_base64: base64::engine::general_purpose::STANDARD.encode(png),
    })
}

pub async fn read_idle_exterior(binary: &Path, udid: &str) -> PortResult<IdleExteriorAsset> {
    let bin1 = binary.to_path_buf();
    let bin2 = binary.to_path_buf();
    let u1 = udid.to_string();
    let u2 = udid.to_string();
    let (layout_out, png_out) = tokio::try_join!(
        tokio::task::spawn_blocking(move || {
            Command::new(bin1)
                .args(["chrome", "layout", "--udid", &u1])
                .stdin(Stdio::null())
                .output()
        }),
        tokio::task::spawn_blocking(move || {
            Command::new(bin2)
                .args(["chrome", "composite", "--udid", &u2])
                .stdin(Stdio::null())
                .output()
        })
    )
    .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;

    let layout = layout_out
        .map_err(|_| PortError::new(PortErrorKind::Internal, "Invalid device exterior."))?;
    let png =
        png_out.map_err(|_| PortError::new(PortErrorKind::Internal, "Invalid device exterior."))?;
    if !layout.status.success()
        || !png.status.success()
        || layout.stdout.len() > 65536
        || png.stdout.len() > IDLE_BEZEL_MAX_BYTES
    {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Invalid device exterior.",
        ));
    }
    let layout_str = std::str::from_utf8(&layout.stdout)
        .map_err(|_| PortError::new(PortErrorKind::Internal, "Invalid device exterior."))?;
    parse_idle_exterior(layout_str, &png.stdout)
}

pub async fn read_live_exterior(port: u16, udid: &str) -> PortResult<ExteriorAsset> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
    let base = format!("http://127.0.0.1:{port}/simulators/{udid}/");
    let (def_res, png_res) = tokio::try_join!(
        client.get(format!("{base}definition.json")).send(),
        client.get(format!("{base}bezel.png")).send(),
    )
    .map_err(|_| PortError::new(PortErrorKind::Unavailable, "Simulator exterior failed."))?;
    if !def_res.status().is_success() || !png_res.status().is_success() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "Simulator exterior failed.",
        ));
    }
    let def_bytes = def_res
        .bytes()
        .await
        .map_err(|_| PortError::new(PortErrorKind::Unavailable, "Simulator exterior failed."))?;
    let png_bytes = png_res
        .bytes()
        .await
        .map_err(|_| PortError::new(PortErrorKind::Unavailable, "Simulator exterior failed."))?;
    if def_bytes.len() > 65536 || png_bytes.len() > BEZEL_MAX_BYTES {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Invalid device exterior.",
        ));
    }
    let def: Value = serde_json::from_slice(&def_bytes)
        .map_err(|_| PortError::new(PortErrorKind::Internal, "Invalid device exterior."))?;
    let screen = &def["screen"];
    let vp_w = screen["viewport"]["width"].as_f64().unwrap_or(0.0);
    let vp_h = screen["viewport"]["height"].as_f64().unwrap_or(0.0);
    let m = &screen["buttonMargins"];
    let (ml, mr, mt, mb) = (
        m["left"].as_f64().unwrap_or(-1.0),
        m["right"].as_f64().unwrap_or(-1.0),
        m["top"].as_f64().unwrap_or(-1.0),
        m["bottom"].as_f64().unwrap_or(-1.0),
    );
    let radius = screen["clipRadius"].as_f64().unwrap_or(-1.0);
    if [ml, mr, mt, mb, radius]
        .iter()
        .any(|&v| !v.is_finite() || v < 0.0)
    {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Invalid device exterior.",
        ));
    }
    let raw_buttons = def["buttons"]
        .as_array()
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, "Invalid device exterior."))?;
    let mut buttons = Vec::new();
    for item in raw_buttons {
        let env = &item["envelope"];
        if env["type"].as_str() != Some("button") {
            continue;
        }
        let raw_btn = env["button"].as_str().unwrap_or("");
        let btn = if raw_btn == "power" { "lock" } else { raw_btn };
        if !matches!(
            btn,
            "home" | "lock" | "volume-up" | "volume-down" | "action"
        ) {
            continue;
        }
        let b = &item["box"];
        let (Some(lp), Some(tp), Some(wp), Some(hp)) = (
            b["leftPct"].as_f64(),
            b["topPct"].as_f64(),
            b["widthPct"].as_f64(),
            b["heightPct"].as_f64(),
        ) else {
            continue;
        };
        buttons.push(ExteriorButton {
            button: btn.to_string(),
            x: (lp * vp_w) / 100.0 + ml,
            y: (tp * vp_h) / 100.0 + mt,
            width: (wp * vp_w) / 100.0,
            height: (hp * vp_h) / 100.0,
        });
    }
    let geometry = ExteriorGeometry {
        width: vp_w + ml + mr,
        height: vp_h + mt + mb,
        screen: ExteriorScreen {
            x: screen["rect"]["x"].as_f64().unwrap_or(-1.0) + ml,
            y: screen["rect"]["y"].as_f64().unwrap_or(-1.0) + mt,
            width: screen["rect"]["width"].as_f64().unwrap_or(0.0),
            height: screen["rect"]["height"].as_f64().unwrap_or(0.0),
            radius,
        },
        buttons,
    };
    if !validate_exterior_geometry(&geometry)
        || !is_bezel_png(&png_bytes, &geometry, BEZEL_MAX_BYTES)
    {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "Invalid device exterior.",
        ));
    }
    Ok(ExteriorAsset {
        geometry,
        png: png_bytes.to_vec(),
    })
}
