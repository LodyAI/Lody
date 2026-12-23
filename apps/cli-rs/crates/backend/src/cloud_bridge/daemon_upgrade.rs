use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

pub const DEFAULT_RUNTIME_ARTIFACTS_BASE_URL: &str = "https://api.lody.ai";
pub const RUST_DAEMON_DISTRIBUTION: &str = "lody-rs-daemon";
const MAX_MANIFEST_BYTES: usize = 131_072;
const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_CONTENT_BYTES: u64 = 1024 * 1024 * 1024;
const MANIFEST_TIMEOUT: Duration = Duration::from_secs(15);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

/// Payload passed from `CloudCoordinator` to the daemon's runner-queue hook once a remote
/// upgrade release has been downloaded, verified, extracted, and `--version` probed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedManagedUpgrade {
    pub operation_id: String,
    pub version: String,
    pub executable_path: PathBuf,
    pub sha256_hex: String,
    pub switch_policy: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RustDaemonBinary {
    pub file: String,
    pub sha256: String,
    pub size: u64,
    pub content_sha256: String,
    pub content_size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RustDaemonRelease {
    pub format: u32,
    pub product: String,
    pub distribution: String,
    pub version: String,
    pub channel: String,
    pub platform: String,
    pub source: String,
    pub binary: RustDaemonBinary,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StagedRustDaemonRelease {
    pub version: String,
    pub executable_path: PathBuf,
    pub sha256_hex: String,
}

/// Returns the published `lody-rs-daemon` platform identifier for this host, or `None` when
/// the current OS/architecture has no published Rust daemon artifact (e.g. Windows).
pub fn current_rust_daemon_platform() -> Option<&'static str> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some("darwin-arm64"),
        ("macos", "x86_64") => Some("darwin-x64"),
        ("linux", "aarch64") => Some("linux-arm64"),
        ("linux", "x86_64") => Some("linux-x64"),
        _ => None,
    }
}

fn is_lower_hex(value: &str, expected_len: usize) -> bool {
    value.len() == expected_len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_valid_semver(value: &str) -> bool {
    if value.is_empty() || value.len() > 128 || value.contains("..") {
        return false;
    }
    let core_and_rest = value.split_once('+').map_or(value, |(c, _)| c);
    let (core, pre) = match core_and_rest.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (core_and_rest, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3
        || !parts
            .iter()
            .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return false;
    }
    if let Some(pre) = pre
        && (pre.is_empty()
            || !pre
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-'))
    {
        return false;
    }
    if let Some((_, build)) = value.split_once('+')
        && (build.is_empty()
            || !build
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-'))
    {
        return false;
    }
    true
}

/// Validates and normalizes `machine/upgrade`'s `targetVersion` field.
pub fn normalize_upgrade_target_version(target_version: Option<&str>) -> Result<String, String> {
    let target = target_version.map(str::trim).unwrap_or("");
    let target = if target.is_empty() { "latest" } else { target };
    if matches!(target, "latest" | "next" | "nightly") || is_valid_semver(target) {
        return Ok(target.to_string());
    }
    Err(
        "Upgrade target must be \"latest\", \"next\", \"nightly\", or an exact semver version."
            .to_string(),
    )
}

/// Validates a strict `lody-rs-daemon` release manifest against host platform and requested target.
pub fn validate_rust_daemon_release(
    raw: &str,
    expected_platform: &str,
    target: &str,
    expected_channel: Option<&str>,
) -> Result<RustDaemonRelease, String> {
    let release: RustDaemonRelease =
        serde_json::from_str(raw).map_err(|e| format!("Invalid daemon release manifest: {e}"))?;
    if release.format != 1
        || release.product != "lody-cloud"
        || release.distribution != RUST_DAEMON_DISTRIBUTION
        || release.platform != expected_platform
        || release.binary.file != "lody.gz"
    {
        return Err("Daemon release identity mismatch.".to_string());
    }
    if !matches!(release.channel.as_str(), "stable" | "next" | "nightly") {
        return Err("Invalid daemon release channel.".to_string());
    }
    if !is_valid_semver(&release.version) {
        return Err("Invalid daemon release version.".to_string());
    }
    if !is_lower_hex(&release.source, 40)
        || !is_lower_hex(&release.binary.sha256, 64)
        || !is_lower_hex(&release.binary.content_sha256, 64)
    {
        return Err("Invalid daemon release digest.".to_string());
    }
    if release.binary.size == 0
        || release.binary.size > MAX_ARCHIVE_BYTES
        || release.binary.content_size == 0
        || release.binary.content_size > MAX_CONTENT_BYTES
    {
        return Err("Daemon release size outside limits.".to_string());
    }
    let floating_channel = match target {
        "latest" => Some(expected_channel.unwrap_or("stable")),
        "next" | "nightly" | "stable" => Some(target),
        _ => None,
    };
    if let Some(ch) = floating_channel {
        if release.channel != ch {
            return Err("Daemon target channel mismatch.".to_string());
        }
    } else if release.version != target {
        return Err("Daemon target version mismatch.".to_string());
    }
    Ok(release)
}

fn require_allowed_url(url: &str, allow_insecure_loopback: bool) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("Invalid release URL: {e}"))?;
    if parsed.scheme() == "https" {
        return Ok(());
    }
    if allow_insecure_loopback
        && parsed.scheme() == "http"
        && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "::1"))
    {
        return Ok(());
    }
    Err("Daemon release downloads require HTTPS.".to_string())
}

fn build_no_redirect_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {e}"))
}

fn sha256_file_and_size(path: &Path) -> Result<(u64, String), String> {
    let mut file = File::open(path).map_err(|e| format!("open file: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("read file: {e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        hasher.update(&buf[..n]);
    }
    Ok((total, hex::encode(hasher.finalize())))
}

fn probe_staged_executable(path: &Path) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static PROBE_SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = PROBE_SEQ.fetch_add(1, Ordering::Relaxed);
    let probe_dir =
        std::env::temp_dir().join(format!("lody-rs-probe-{}-{seq}", std::process::id(),));
    fs::create_dir_all(&probe_dir).map_err(|e| format!("create probe dir: {e}"))?;
    // `lody-backend` has no `lody-env` dependency; read `PATH` solely to run the isolated
    // `<staged> --version` probe.
    #[allow(clippy::disallowed_methods)]
    let path_env = std::env::var_os("PATH").unwrap_or_default();
    let status = Command::new(path)
        .arg("--version")
        .env_clear()
        .env("PATH", path_env)
        .env("HOME", &probe_dir)
        .env("LODY_DATA_DIR", &probe_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .status();
    lody_telemetry::ResultObserveExt::log_debug_if_err(
        fs::remove_dir_all(&probe_dir),
        "daemon_upgrade.cleanup_probe_dir",
    );
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(format!("Staged daemon --version probe exited with {s}")),
        Err(e) => Err(format!("Failed to run staged daemon --version probe: {e}")),
    }
}

/// Fetches the strict `lody-rs-daemon` manifest, downloads `lody.gz` over HTTPS with no
/// redirects, verifies compressed and decompressed SHA-256 and exact byte sizes, atomically
/// stages `<releases_dir>/<contentSha256>/lody`, and runs `<staged> --version`.
pub async fn resolve_and_stage_rust_daemon_release(
    base_url: &str,
    releases_dir: &Path,
    expected_platform: &str,
    target: &str,
    expected_channel: Option<&str>,
) -> Result<StagedRustDaemonRelease, String> {
    resolve_and_stage_rust_daemon_release_inner(
        base_url,
        releases_dir,
        expected_platform,
        target,
        expected_channel,
        false,
    )
    .await
}

pub(super) async fn resolve_and_stage_rust_daemon_release_inner(
    base_url: &str,
    releases_dir: &Path,
    expected_platform: &str,
    target: &str,
    expected_channel: Option<&str>,
    allow_insecure_loopback: bool,
) -> Result<StagedRustDaemonRelease, String> {
    let base = base_url.trim_end_matches('/');
    let prefix = format!("{base}/api/runtimes/{RUST_DAEMON_DISTRIBUTION}");
    let floating_channel = match target {
        "latest" => Some(expected_channel.unwrap_or("stable")),
        "next" | "nightly" | "stable" => Some(target),
        _ => None,
    };
    let manifest_url = match floating_channel {
        Some(ch) => format!("{prefix}/channels/{expected_platform}/{ch}.json"),
        None => format!("{prefix}/{target}/{expected_platform}/manifest.json"),
    };
    require_allowed_url(&manifest_url, allow_insecure_loopback)?;

    let client = build_no_redirect_client()?;
    let manifest_resp = client
        .get(&manifest_url)
        .timeout(MANIFEST_TIMEOUT)
        .send()
        .await
        .map_err(|e| format!("Daemon manifest request failed: {e}"))?;
    if !manifest_resp.status().is_success() {
        return Err(format!(
            "Daemon manifest unavailable: {}",
            manifest_resp.status().as_u16()
        ));
    }
    let mut manifest_bytes = Vec::new();
    let mut resp = manifest_resp;
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Daemon manifest read failed: {e}"))?
    {
        if manifest_bytes.len().saturating_add(chunk.len()) > MAX_MANIFEST_BYTES {
            return Err("Oversized daemon manifest.".to_string());
        }
        manifest_bytes.extend_from_slice(&chunk);
    }
    let manifest_raw = String::from_utf8(manifest_bytes)
        .map_err(|_| "Daemon manifest is not UTF-8.".to_string())?;
    let release =
        validate_rust_daemon_release(&manifest_raw, expected_platform, target, expected_channel)?;

    let release_dir = releases_dir.join(&release.binary.content_sha256);
    let destination = release_dir.join("lody");
    if destination.exists() {
        let (size, sha) = sha256_file_and_size(&destination)?;
        if size == release.binary.content_size && sha == release.binary.content_sha256 {
            probe_staged_executable(&destination)?;
            return Ok(StagedRustDaemonRelease {
                version: release.version,
                executable_path: destination,
                sha256_hex: release.binary.content_sha256,
            });
        }
        return Err("Existing staged daemon artifact is corrupt.".to_string());
    }

    let archive_url = format!(
        "{prefix}/{}/{}/{}",
        release.version, release.platform, release.binary.file
    );
    require_allowed_url(&archive_url, allow_insecure_loopback)?;

    fs::create_dir_all(&release_dir).map_err(|e| format!("create release dir: {e}"))?;
    let partial_path = release_dir.join("lody.gz.partial");
    let tmp_bin_path = release_dir.join(format!("lody.tmp.{}", std::process::id()));

    let download_res = async {
        let mut archive_resp = client
            .get(&archive_url)
            .timeout(DOWNLOAD_TIMEOUT)
            .send()
            .await
            .map_err(|e| format!("Daemon download failed: {e}"))?;
        if !archive_resp.status().is_success() {
            return Err(format!(
                "Daemon download failed: {}",
                archive_resp.status().as_u16()
            ));
        }
        let mut partial =
            File::create(&partial_path).map_err(|e| format!("create partial: {e}"))?;
        let mut hasher = Sha256::new();
        let mut total = 0u64;
        while let Some(chunk) = archive_resp
            .chunk()
            .await
            .map_err(|e| format!("Daemon download stream failed: {e}"))?
        {
            total = total.saturating_add(chunk.len() as u64);
            if total > release.binary.size {
                return Err("Oversized daemon artifact.".to_string());
            }
            partial
                .write_all(&chunk)
                .map_err(|e| format!("write partial: {e}"))?;
            hasher.update(&chunk);
        }
        partial
            .sync_all()
            .map_err(|e| format!("sync partial: {e}"))?;
        drop(partial);
        let actual_sha = hex::encode(hasher.finalize());
        if total != release.binary.size || actual_sha != release.binary.sha256 {
            return Err("Downloaded archive failed SHA-256/size verification.".to_string());
        }

        // Decompress with a strict output cap matching `contentSize` + 1 to detect trailing bytes.
        let compressed_file =
            File::open(&partial_path).map_err(|e| format!("open partial for gunzip: {e}"))?;
        let mut decoder = GzDecoder::new(compressed_file).take(release.binary.content_size + 1);
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o755);
        }
        let mut out = opts
            .open(&tmp_bin_path)
            .map_err(|e| format!("create staged binary: {e}"))?;
        let mut out_hasher = Sha256::new();
        let mut out_total = 0u64;
        let mut buf = [0u8; 32 * 1024];
        loop {
            let n = decoder
                .read(&mut buf)
                .map_err(|e| format!("decompress daemon archive: {e}"))?;
            if n == 0 {
                break;
            }
            out_total = out_total.saturating_add(n as u64);
            if out_total > release.binary.content_size {
                return Err("Decompressed daemon binary exceeded declared contentSize.".to_string());
            }
            out.write_all(&buf[..n])
                .map_err(|e| format!("write staged binary: {e}"))?;
            out_hasher.update(&buf[..n]);
        }
        out.sync_all()
            .map_err(|e| format!("sync staged binary: {e}"))?;
        drop(out);
        let content_sha = hex::encode(out_hasher.finalize());
        if out_total != release.binary.content_size || content_sha != release.binary.content_sha256
        {
            return Err("Executable failed SHA-256/size verification.".to_string());
        }

        probe_staged_executable(&tmp_bin_path)?;
        fs::rename(&tmp_bin_path, &destination)
            .map_err(|e| format!("rename staged binary: {e}"))?;
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            fs::remove_file(&partial_path),
            "daemon_upgrade.cleanup_partial",
        );
        Ok(StagedRustDaemonRelease {
            version: release.version,
            executable_path: destination,
            sha256_hex: release.binary.content_sha256,
        })
    }
    .await;

    if download_res.is_err() {
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            fs::remove_file(&partial_path),
            "daemon_upgrade.cleanup_partial_on_err",
        );
        lody_telemetry::ResultObserveExt::log_debug_if_err(
            fs::remove_file(&tmp_bin_path),
            "daemon_upgrade.cleanup_tmp_on_err",
        );
    }
    download_res
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::http::StatusCode;
    use axum::response::Redirect;
    use axum::routing::get;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use serde_json::json;
    use tokio::net::TcpListener;

    fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw).unwrap();
        enc.finish().unwrap()
    }

    fn sha256_hex(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    #[test]
    fn manifest_validation_rejects_extra_fields_bad_digest_and_wrong_channel() {
        let ok = json!({
            "format": 1,
            "product": "lody-cloud",
            "distribution": "lody-rs-daemon",
            "version": "0.125.0-nightly.1",
            "channel": "nightly",
            "platform": "linux-x64",
            "source": "a".repeat(40),
            "binary": {
                "file": "lody.gz",
                "sha256": "b".repeat(64),
                "size": 100,
                "contentSha256": "c".repeat(64),
                "contentSize": 200
            }
        });
        assert!(
            validate_rust_daemon_release(&ok.to_string(), "linux-x64", "nightly", None).is_ok()
        );
        assert!(
            validate_rust_daemon_release(&ok.to_string(), "linux-x64", "latest", Some("nightly"))
                .is_ok()
        );
        assert!(
            validate_rust_daemon_release(&ok.to_string(), "linux-x64", "next", None).is_err(),
            "channel mismatch must fail"
        );
        assert!(
            validate_rust_daemon_release(&ok.to_string(), "darwin-arm64", "nightly", None).is_err(),
            "platform mismatch must fail"
        );
        let mut extra = ok.clone();
        extra["unexpected"] = json!(true);
        assert!(
            validate_rust_daemon_release(&extra.to_string(), "linux-x64", "nightly", None).is_err(),
            "unknown manifest field must fail"
        );
        assert!(
            require_allowed_url("http://api.lody.ai/manifest.json", false).is_err(),
            "non-HTTPS production URL must fail"
        );
    }

    #[tokio::test]
    async fn download_verifies_hashes_sizes_redirects_and_version_probe() {
        let tmp = tempfile::tempdir().unwrap();
        let good_script = b"#!/bin/sh\nexit 0\n";
        let good_gz = gzip_bytes(good_script);
        let good_manifest = json!({
            "format": 1,
            "product": "lody-cloud",
            "distribution": "lody-rs-daemon",
            "version": "0.125.0-nightly.1",
            "channel": "nightly",
            "platform": "linux-x64",
            "source": "a".repeat(40),
            "binary": {
                "file": "lody.gz",
                "sha256": sha256_hex(&good_gz),
                "size": good_gz.len(),
                "contentSha256": sha256_hex(good_script),
                "contentSize": good_script.len()
            }
        });
        let bad_hash_script = b"#!/bin/sh\n# bad archive hash\nexit 0\n";
        let bad_hash_gz = gzip_bytes(bad_hash_script);
        let bad_hash_manifest = json!({
            "format": 1,
            "product": "lody-cloud",
            "distribution": "lody-rs-daemon",
            "version": "0.125.0-nightly.2",
            "channel": "nightly",
            "platform": "linux-x64",
            "source": "a".repeat(40),
            "binary": {
                "file": "lody.gz",
                "sha256": "0".repeat(64),
                "size": bad_hash_gz.len(),
                "contentSha256": sha256_hex(bad_hash_script),
                "contentSize": bad_hash_script.len()
            }
        });
        let bad_probe_script = b"#!/bin/sh\nexit 1\n";
        let bad_probe_gz = gzip_bytes(bad_probe_script);
        let bad_probe_manifest = json!({
            "format": 1,
            "product": "lody-cloud",
            "distribution": "lody-rs-daemon",
            "version": "0.125.0-nightly.3",
            "channel": "nightly",
            "platform": "linux-x64",
            "source": "a".repeat(40),
            "binary": {
                "file": "lody.gz",
                "sha256": sha256_hex(&bad_probe_gz),
                "size": bad_probe_gz.len(),
                "contentSha256": sha256_hex(bad_probe_script),
                "contentSize": bad_probe_script.len()
            }
        });

        let truncated_script = b"#!/bin/sh\n# truncated archive\nexit 0\n";
        let truncated_gz = gzip_bytes(truncated_script);
        let truncated_manifest = json!({
            "format": 1,
            "product": "lody-cloud",
            "distribution": "lody-rs-daemon",
            "version": "0.125.0-nightly.5",
            "channel": "nightly",
            "platform": "linux-x64",
            "source": "a".repeat(40),
            "binary": {
                "file": "lody.gz",
                "sha256": sha256_hex(&truncated_gz),
                "size": truncated_gz.len(),
                "contentSha256": sha256_hex(truncated_script),
                "contentSize": truncated_script.len()
            }
        });
        let truncated_half = truncated_gz[..truncated_gz.len() / 2].to_vec();
        let good_gz_srv = good_gz.clone();
        let bad_gz_srv = bad_hash_gz.clone();
        let bad_probe_gz_srv = bad_probe_gz.clone();
        let app = Router::new()
            .route(
                "/api/runtimes/lody-rs-daemon/0.125.0-nightly.5/linux-x64/manifest.json",
                get(move || {
                    let m = truncated_manifest.to_string();
                    async move { m }
                }),
            )
            .route(
                "/api/runtimes/lody-rs-daemon/0.125.0-nightly.5/linux-x64/lody.gz",
                get(move || {
                    let b = truncated_half.clone();
                    async move { b }
                }),
            )
            .route(
                "/api/runtimes/lody-rs-daemon/channels/linux-x64/nightly.json",
                get(move || {
                    let m = good_manifest.to_string();
                    async move { m }
                }),
            )
            .route(
                "/api/runtimes/lody-rs-daemon/0.125.0-nightly.1/linux-x64/lody.gz",
                get(move || {
                    let b = good_gz_srv.clone();
                    async move { b }
                }),
            )
            .route(
                "/api/runtimes/lody-rs-daemon/0.125.0-nightly.2/linux-x64/manifest.json",
                get(move || {
                    let m = bad_hash_manifest.to_string();
                    async move { m }
                }),
            )
            .route(
                "/api/runtimes/lody-rs-daemon/0.125.0-nightly.2/linux-x64/lody.gz",
                get(move || {
                    let b = bad_gz_srv.clone();
                    async move { b }
                }),
            )
            .route(
                "/api/runtimes/lody-rs-daemon/0.125.0-nightly.3/linux-x64/manifest.json",
                get(move || {
                    let m = bad_probe_manifest.to_string();
                    async move { m }
                }),
            )
            .route(
                "/api/runtimes/lody-rs-daemon/0.125.0-nightly.3/linux-x64/lody.gz",
                get(move || {
                    let b = bad_probe_gz_srv.clone();
                    async move { b }
                }),
            )
            .route(
                "/api/runtimes/lody-rs-daemon/channels/linux-x64/next.json",
                get(|| async { Redirect::temporary("http://127.0.0.1/evil") }),
            )
            .route(
                "/api/runtimes/lody-rs-daemon/0.125.0-nightly.4/linux-x64/manifest.json",
                get(|| async { (StatusCode::NOT_FOUND, "missing") }),
            );

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let origin = format!("http://{addr}");
        let srv = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let releases_dir = tmp.path().join("rust/releases");
        // Production helper refuses HTTP.
        assert!(
            resolve_and_stage_rust_daemon_release(
                &origin,
                &releases_dir,
                "linux-x64",
                "nightly",
                None
            )
            .await
            .is_err()
        );
        // Valid download stages and passes --version probe.
        let staged = resolve_and_stage_rust_daemon_release_inner(
            &origin,
            &releases_dir,
            "linux-x64",
            "nightly",
            None,
            true,
        )
        .await
        .expect("valid release should stage");
        assert_eq!(staged.version, "0.125.0-nightly.1");
        assert_eq!(staged.sha256_hex, sha256_hex(good_script));
        assert!(staged.executable_path.is_file());

        // Redirects are refused.
        assert!(
            resolve_and_stage_rust_daemon_release_inner(
                &origin,
                &releases_dir,
                "linux-x64",
                "next",
                None,
                true
            )
            .await
            .is_err()
        );
        // Bad archive SHA-256 is refused.
        assert!(
            resolve_and_stage_rust_daemon_release_inner(
                &origin,
                &releases_dir,
                "linux-x64",
                "0.125.0-nightly.2",
                None,
                true
            )
            .await
            .is_err()
        );
        // Non-zero --version probe is refused.
        assert!(
            resolve_and_stage_rust_daemon_release_inner(
                &origin,
                &releases_dir,
                "linux-x64",
                "0.125.0-nightly.3",
                None,
                true
            )
            .await
            .is_err()
        );
        // Cut-off / truncated download is refused and cleans up its .partial file.
        assert!(
            resolve_and_stage_rust_daemon_release_inner(
                &origin,
                &releases_dir,
                "linux-x64",
                "0.125.0-nightly.5",
                None,
                true
            )
            .await
            .is_err()
        );
        let truncated_dir = releases_dir.join(sha256_hex(truncated_script));
        assert!(!truncated_dir.join("lody").exists());
        assert!(!truncated_dir.join("lody.gz.partial").exists());

        srv.abort();
    }
}
