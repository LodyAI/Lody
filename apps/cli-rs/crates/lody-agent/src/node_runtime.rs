use lody_ports::{ManagedArtifactSource, PortError, PortErrorKind, PortResult};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};

pub const EMBEDDED: bool = cfg!(feature = "embedded-js");
pub(crate) const VERSION: &str = "26.13.0";
const READY_MARKER: &str = ".lody-ready";
static INSTALL: Mutex<()> = Mutex::new(());
static BUNDLE: Mutex<()> = Mutex::new(());

struct DistSpec<'a> {
    version: &'a str,
    archive_name: String,
    sha256: &'a str,
}

fn failure(message: impl ToString) -> PortError {
    PortError::new(PortErrorKind::Unavailable, message.to_string())
}

fn remove_path(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

fn distribution() -> PortResult<(String, &'static str)> {
    let (platform, sha) = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "aarch64") => (
            "linux-arm64.tar.gz",
            "439e9c438acdf6a6ffe47418da709153d66c4bed812e30a473faacb107dd2791",
        ),
        ("linux", "x86_64") => (
            "linux-x64.tar.gz",
            "5848553868b402d3fabb5b09270649977780a390f832155721025a08b5104455",
        ),
        ("macos", "aarch64") => (
            "darwin-arm64.tar.gz",
            "d38bd5e5a2ddce6bbb5ce45e46e208337da4d51fffe611e567fd32073d6439f6",
        ),
        ("macos", "x86_64") => (
            "darwin-x64.tar.gz",
            "525c9b29bb0263d687de60a4cec0e2a6db876a8eb032369e5795eca71e7c358e",
        ),
        ("windows", "aarch64") => (
            "win-arm64.zip",
            "a9427139595156ef484e1fb08957676e09d4232368dd1743a2a9f93f3d241b14",
        ),
        ("windows", "x86_64") => (
            "win-x64.zip",
            "dcc60d59a0746999f99064a01c020445d54d84228c691cdbf25b49ac3b59150a",
        ),
        _ => return Err(failure("Unsupported Node platform")),
    };
    Ok((format!("node-v{VERSION}-{platform}"), sha))
}

fn runtime_root(install: &Path) -> PathBuf {
    install.parent().unwrap_or(install).join("runtimes")
}

fn executable(dir: &Path) -> PathBuf {
    dir.join(if cfg!(windows) {
        "node.exe"
    } else {
        "bin/node"
    })
}

pub(crate) fn npx_script(node: &Path) -> PathBuf {
    node.with_file_name(if cfg!(windows) {
        "node_modules/npm/bin/npx-cli.js"
    } else {
        "../lib/node_modules/npm/bin/npx-cli.js"
    })
}

fn is_executable_file(meta: &fs::Metadata) -> bool {
    let basic = meta.is_file() && meta.len() > 0;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        basic && meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        basic
    }
}

fn ready_marker_matches(dir: &Path, sha: &str, node_len: u64, npx_len: u64) -> bool {
    let Ok(raw) = fs::read_to_string(dir.join(READY_MARKER)) else {
        return false;
    };
    let mut lines = raw.lines().map(str::trim).filter(|s| !s.is_empty());
    let Some(marker_sha) = lines.next() else {
        return false;
    };
    if !marker_sha.eq_ignore_ascii_case(sha) {
        return false;
    }
    if let Some(expected_node_len) = lines.next()
        && expected_node_len.parse::<u64>().ok() != Some(node_len)
    {
        return false;
    }
    if let Some(expected_npx_len) = lines.next()
        && expected_npx_len.parse::<u64>().ok() != Some(npx_len)
    {
        return false;
    }
    lines.next().is_none()
}

fn ready(dir: &Path, sha: &str) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let node = executable(dir);
    let Ok(node_meta) = fs::metadata(&node) else {
        return false;
    };
    if !is_executable_file(&node_meta) {
        return false;
    }
    let Ok(npx_meta) = fs::metadata(npx_script(&node)) else {
        return false;
    };
    if !npx_meta.is_file() || npx_meta.len() == 0 {
        return false;
    }
    ready_marker_matches(dir, sha, node_meta.len(), npx_meta.len())
}

fn download(url: &str, proxy: Option<&str>, archive: &Path, sha: &str) -> PortResult<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(failure)?;
    runtime.block_on(async {
        let mut builder = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(180));
        if let Some(proxy) = proxy {
            builder =
                builder.proxy(reqwest::Proxy::all(proxy).map_err(|_| failure("Invalid proxy"))?)
        }
        let mut res = builder
            .build()
            .map_err(failure)?
            .get(url)
            .send()
            .await
            .map_err(|_| failure("Node download failed"))?;
        if !res.status().is_success() {
            return Err(failure(format!("Node download HTTP {}", res.status())));
        }
        let mut hash = Sha256::new();
        let mut file = fs::File::create(archive).map_err(failure)?;
        let mut total = 0;
        while let Some(chunk) = res
            .chunk()
            .await
            .map_err(|_| failure("Interrupted Node download"))?
        {
            total += chunk.len();
            if total > 128 * 1024 * 1024 {
                return Err(failure("Oversized Node archive"));
            }
            hash.update(&chunk);
            file.write_all(&chunk).map_err(failure)?;
        }
        if !hex::encode(hash.finalize()).eq_ignore_ascii_case(sha) {
            return Err(failure("Node archive SHA-256 mismatch"));
        }
        Ok(())
    })
}

/// Returns the verified already-installed embedded Node executable without performing network I/O.
pub fn find_installed(install: &Path) -> Option<PathBuf> {
    let (_, sha256) = distribution().ok()?;
    let base = std::path::absolute(runtime_root(install).join("node")).ok()?;
    let dest = base.join(sha256);
    ready(&dest, sha256).then(|| executable(&dest))
}

pub fn ensure(
    install: &Path,
    source: &ManagedArtifactSource,
    proxy: Option<&str>,
) -> PortResult<PathBuf> {
    let (archive_name, sha256) = distribution()?;
    ensure_with_dist(
        install,
        source,
        proxy,
        &DistSpec {
            version: VERSION,
            archive_name,
            sha256,
        },
    )
}

fn ensure_with_dist(
    install: &Path,
    source: &ManagedArtifactSource,
    proxy: Option<&str>,
    spec: &DistSpec<'_>,
) -> PortResult<PathBuf> {
    let base = std::path::absolute(runtime_root(install).join("node")).map_err(failure)?;
    let dest = base.join(spec.sha256);
    if ready(&dest, spec.sha256) {
        return Ok(executable(&dest));
    }
    let _guard = INSTALL
        .lock()
        .map_err(|_| failure("Node installer interrupted"))?;
    fs::create_dir_all(&base).map_err(failure)?;
    let lock_file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(base.join(".lody-install.lock"))
        .map_err(failure)?;
    let mut file_lock = fd_lock::RwLock::new(lock_file);
    let _file_guard = file_lock.write().map_err(failure)?;
    if ready(&dest, spec.sha256) {
        return Ok(executable(&dest));
    }
    let tmp = tempfile::tempdir_in(&base).map_err(failure)?;
    let archive = tmp.path().join(&spec.archive_name);
    match source {
        ManagedArtifactSource::Disabled => return Err(failure("Node downloads disabled")),
        ManagedArtifactSource::OfflineBundle { bundle_dir } => {
            let flat = bundle_dir.join(&spec.archive_name);
            let nested = bundle_dir
                .join("node")
                .join(spec.version)
                .join(&spec.archive_name);
            let input = if flat.is_file() {
                flat
            } else if nested.is_file() {
                nested
            } else {
                flat
            };
            let (actual_sha, _) = crate::managed_runtime::sha256_file_hex_and_size(&input)?;
            if !actual_sha.eq_ignore_ascii_case(spec.sha256) {
                return Err(failure("Offline Node archive mismatch"));
            }
            fs::copy(input, &archive).map_err(failure)?;
        }
        ManagedArtifactSource::PublicDefault { base_url }
        | ManagedArtifactSource::Mirror { base_url } => {
            let url = format!(
                "{}/api/runtimes/node/{}/{}",
                base_url.trim_end_matches('/'),
                spec.version,
                spec.archive_name
            );
            std::thread::scope(|s| {
                s.spawn(|| match download(&url, proxy, &archive, spec.sha256) {
                    Err(_) if matches!(source, ManagedArtifactSource::PublicDefault { .. }) => {
                        download(
                            &format!(
                                "https://nodejs.org/dist/v{}/{}",
                                spec.version, spec.archive_name
                            ),
                            proxy,
                            &archive,
                            spec.sha256,
                        )
                    }
                    result => result,
                })
                .join()
            })
            .map_err(|_| failure("Node download interrupted"))??;
        }
    }
    let tar_output = Command::new("tar")
        .env_remove("TAR_OPTIONS")
        .arg("-xf")
        .arg(&archive)
        .arg("-C")
        .arg(tmp.path())
        .output()
        .map_err(failure)?;
    if !tar_output.status.success() {
        return Err(failure("Node extraction failed"));
    }
    let unpacked = tmp.path().join(
        spec.archive_name
            .trim_end_matches(".tar.gz")
            .trim_end_matches(".zip"),
    );
    let node = executable(&unpacked);
    let probe = Command::new(&node)
        .env_remove("NODE_OPTIONS")
        .arg("--version")
        .output()
        .map_err(failure)?;
    let npx_path = npx_script(&node);
    let node_meta = fs::metadata(&node).map_err(failure)?;
    let npx_meta = fs::metadata(&npx_path).map_err(failure)?;
    if !probe.status.success()
        || String::from_utf8_lossy(&probe.stdout).trim() != format!("v{}", spec.version)
        || !is_executable_file(&node_meta)
        || !npx_meta.is_file()
        || npx_meta.len() == 0
    {
        return Err(failure("Node runtime failed startup check"));
    }
    fs::write(
        unpacked.join(READY_MARKER),
        format!("{}\n{}\n{}\n", spec.sha256, node_meta.len(), npx_meta.len()),
    )
    .map_err(failure)?;
    // A partial or corrupt cache directory cannot be overwritten in-place by rename.
    remove_path(&dest).map_err(failure)?;
    if let Err(e) = fs::rename(&unpacked, &dest)
        && !ready(&dest, spec.sha256)
    {
        return Err(failure(e));
    }
    Ok(executable(&dest))
}

#[cfg(feature = "embedded-js")]
fn assets() -> &'static [(&'static str, &'static [u8])] {
    macro_rules! embedded {
        ($($name:literal),*) => {
            &[$(($name, include_bytes!(concat!("../../../target/node-assets/", $name, ".zst")) as &[u8])),*]
        };
    }
    embedded!(
        "lody-preview-worker.mjs",
        "lody-plugin-worker.mjs",
        "cloudflared-worker.js",
        "codex-acp.js",
        "claude-acp.js",
        "devin-acp.js",
        "grok-acp.js",
        "deepseek-acp.js",
        "deepseek-agent-presets/standard.yml",
        "deepseek-agent-presets/ptc.yml",
        "deepseek-agent-presets/minimal.yml",
        "deepseek-agent-presets/cordis.yml",
        "minimax-acp.js",
        "omp-acp.js",
        "sorbet-control.js"
    )
}
#[cfg(not(feature = "embedded-js"))]
fn assets() -> &'static [(&'static str, &'static [u8])] {
    &[]
}

fn bundle_ready(dir: &Path, digest: &str) -> bool {
    if !dir.is_dir() {
        return false;
    }
    let Ok(marker) = fs::read_to_string(dir.join(READY_MARKER)) else {
        return false;
    };
    if marker.trim() != digest {
        return false;
    }
    if !fs::metadata(dir.join("package.json")).is_ok_and(|m| m.is_file() && m.len() > 0) {
        return false;
    }
    assets()
        .iter()
        .all(|(name, _)| fs::metadata(dir.join(name)).is_ok_and(|m| m.is_file() && m.len() > 0))
}

pub fn bundle(install: &Path) -> PortResult<PathBuf> {
    static DIGEST: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    let digest = DIGEST.get_or_init(|| {
        let mut h = Sha256::new();
        for (name, bytes) in assets() {
            h.update(name);
            h.update(bytes)
        }
        hex::encode(h.finalize())
    });
    let base = std::path::absolute(runtime_root(install).join("js")).map_err(failure)?;
    let dir = base.join(digest);
    if bundle_ready(&dir, digest) {
        return Ok(dir);
    }
    let _guard = BUNDLE
        .lock()
        .map_err(|_| failure("JS bundle installer interrupted"))?;
    fs::create_dir_all(&base).map_err(failure)?;
    let lock_file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(base.join(".lody-bundle.lock"))
        .map_err(failure)?;
    let mut file_lock = fd_lock::RwLock::new(lock_file);
    let _file_guard = file_lock.write().map_err(failure)?;
    if bundle_ready(&dir, digest) {
        return Ok(dir);
    }
    let tmp = tempfile::tempdir_in(&base).map_err(failure)?;
    for (name, bytes) in assets() {
        let out_path = tmp.path().join(name);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(failure)?;
        }
        let mut file = fs::File::create(&out_path).map_err(failure)?;
        zstd::stream::copy_decode(*bytes, &mut file).map_err(failure)?;
    }
    fs::write(tmp.path().join("package.json"), r#"{"type":"module"}"#).map_err(failure)?;
    fs::write(tmp.path().join(READY_MARKER), digest).map_err(failure)?;
    remove_path(&dir).map_err(failure)?;
    if let Err(e) = fs::rename(tmp.path(), &dir) {
        if !bundle_ready(&dir, digest) {
            return Err(failure(e));
        }
    } else {
        let _kept = tmp.keep();
    }
    Ok(dir)
}

#[cfg(test)]
pub(crate) fn seed_cached_node(install: &Path) -> PathBuf {
    let (_, sha) = distribution().unwrap();
    let dir = runtime_root(install).join("node").join(sha);
    let node = executable(&dir);
    fs::create_dir_all(node.parent().unwrap()).unwrap();
    fs::create_dir_all(npx_script(&node).parent().unwrap()).unwrap();
    fs::write(&node, b"fixture").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = fs::metadata(&node).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&node, perms).unwrap();
    }
    fs::write(npx_script(&node), b"fixture").unwrap();
    fs::write(dir.join(READY_MARKER), sha).unwrap();
    node
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::io::Read as _;
    use std::net::TcpListener;
    #[cfg(unix)]
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    #[cfg(unix)]
    fn build_synthetic_node_tarball(
        bundle_dir: &Path,
        archive_name: &str,
        version: &str,
    ) -> String {
        let staging = tempfile::tempdir().unwrap();
        let stem = archive_name.trim_end_matches(".tar.gz");
        let root = staging.path().join(stem);
        let node = executable(&root);
        let npx = npx_script(&node);
        fs::create_dir_all(node.parent().unwrap()).unwrap();
        fs::create_dir_all(npx.parent().unwrap()).unwrap();
        fs::write(&node, format!("#!/bin/sh\necho \"v{version}\"\n")).unwrap();
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&node).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&node, perms).unwrap();
        }
        fs::write(&npx, "console.log('npx-fixture');\n").unwrap();

        let archive_path = bundle_dir.join(archive_name);
        if let Some(parent) = archive_path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        let status = Command::new("tar")
            .arg("-czf")
            .arg(&archive_path)
            .arg("-C")
            .arg(staging.path())
            .arg(stem)
            .status()
            .unwrap();
        assert!(status.success());
        crate::managed_runtime::sha256_file_hex_and_size(&archive_path)
            .unwrap()
            .0
    }

    #[cfg(feature = "embedded-js")]
    #[test]
    fn deepseek_has_its_presets_beside_the_adapter() {
        let temp = tempfile::tempdir().unwrap();
        let install = temp.path().join("agent-binaries");
        let dir = bundle(&install).unwrap();
        assert!(dir.join("deepseek-acp.js").is_file());
        for id in ["standard", "ptc", "minimal", "cordis"] {
            let preset = dir.join(format!("deepseek-agent-presets/{id}.yml"));
            assert!(fs::metadata(preset).unwrap().len() > 0);
        }
    }

    #[cfg(feature = "embedded-js")]
    #[test]
    fn bundle_recovers_from_corrupt_cache_and_handles_concurrency() {
        let temp = tempfile::tempdir().unwrap();
        let install = temp.path().join("agent-binaries");
        let expected_dir = bundle(&install).unwrap();

        // 1. Corrupt: regular file blocking cache directory.
        fs::remove_dir_all(&expected_dir).unwrap();
        fs::write(&expected_dir, b"corrupt-file").unwrap();
        let recovered = bundle(&install).unwrap();
        assert_eq!(recovered, expected_dir);
        assert!(recovered.join("lody-preview-worker.mjs").is_file());
        assert!(recovered.join("lody-plugin-worker.mjs").is_file());

        // 2. Corrupt: empty directory without marker/assets.
        fs::remove_dir_all(&expected_dir).unwrap();
        fs::create_dir_all(&expected_dir).unwrap();
        let recovered = bundle(&install).unwrap();
        assert_eq!(recovered, expected_dir);
        assert!(recovered.join("package.json").is_file());

        // 3. Corrupt: marker exists, but an embedded asset was truncated to 0 bytes.
        fs::write(expected_dir.join("lody-preview-worker.mjs"), b"").unwrap();
        fs::write(expected_dir.join("lody-plugin-worker.mjs"), b"").unwrap();
        let recovered = bundle(&install).unwrap();
        assert!(
            fs::metadata(recovered.join("lody-preview-worker.mjs"))
                .unwrap()
                .len()
                > 0
        );
        assert!(
            fs::metadata(recovered.join("lody-plugin-worker.mjs"))
                .unwrap()
                .len()
                > 0
        );

        // 4. Concurrent bundle unpacking after partial corruption.
        fs::remove_file(expected_dir.join("codex-acp.js")).unwrap();
        let results: Vec<PathBuf> = std::thread::scope(|s| {
            let handles: Vec<_> = (0..4)
                .map(|_| s.spawn(|| bundle(&install).unwrap()))
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        for path in results {
            assert_eq!(path, expected_dir);
            assert!(fs::metadata(path.join("codex-acp.js")).unwrap().len() > 0);
        }
    }

    #[test]
    fn offline_archive_with_wrong_digest_cannot_replace_a_cached_runtime() {
        let temp = tempfile::tempdir().unwrap();
        let install = temp.path().join("agent-binaries");
        let (name, _) = distribution().unwrap();
        fs::write(temp.path().join(name), b"corrupt").unwrap();
        let source = ManagedArtifactSource::OfflineBundle {
            bundle_dir: temp.path().to_owned(),
        };
        assert!(
            ensure(&install, &source, None)
                .unwrap_err()
                .message
                .contains("mismatch")
        );
        let node = seed_cached_node(&install);
        assert_eq!(ensure(&install, &source, None).unwrap(), node);
        assert_eq!(
            ensure(&install, &ManagedArtifactSource::Disabled, None).unwrap(),
            node
        );
    }

    #[cfg(unix)]
    #[test]
    fn corrupt_node_cache_recovers_and_offline_bundle_reuses_cache() {
        let temp = tempfile::tempdir().unwrap();
        let install = temp.path().join("agent-binaries");
        let bundle_dir = temp.path().join("offline-bundle");
        let archive_name = "node-v26.13.0-test.tar.gz";
        let sha = build_synthetic_node_tarball(&bundle_dir, archive_name, VERSION);
        let archive_bytes = fs::read(bundle_dir.join(archive_name)).unwrap();
        let source = ManagedArtifactSource::OfflineBundle {
            bundle_dir: bundle_dir.clone(),
        };
        let spec = DistSpec {
            version: VERSION,
            archive_name: archive_name.to_owned(),
            sha256: &sha,
        };
        let cache_dir = runtime_root(&install).join("node").join(&sha);

        // 1. Corrupt: regular file blocking cache path.
        fs::create_dir_all(cache_dir.parent().unwrap()).unwrap();
        fs::write(&cache_dir, b"corrupt-file").unwrap();
        let node = ensure_with_dist(&install, &source, None, &spec).unwrap();
        assert_eq!(node, executable(&cache_dir));

        // 2. Offline reuse after deleting the offline bundle directory.
        fs::remove_dir_all(&bundle_dir).unwrap();
        assert_eq!(
            ensure_with_dist(&install, &ManagedArtifactSource::Disabled, None, &spec).unwrap(),
            node
        );

        // Rebuild nested offline bundle layout (`node/<version>/<archive>`).
        let nested_archive = bundle_dir.join("node").join(VERSION).join(archive_name);
        fs::create_dir_all(nested_archive.parent().unwrap()).unwrap();
        fs::write(&nested_archive, &archive_bytes).unwrap();

        // 3. Corrupt: missing .lody-ready marker.
        fs::remove_file(cache_dir.join(READY_MARKER)).unwrap();
        assert!(ensure_with_dist(&install, &ManagedArtifactSource::Disabled, None, &spec).is_err());
        assert_eq!(
            ensure_with_dist(&install, &source, None, &spec).unwrap(),
            node
        );

        // 4. Corrupt: truncated node binary with valid marker.
        fs::write(&node, b"x").unwrap();
        assert!(ensure_with_dist(&install, &ManagedArtifactSource::Disabled, None, &spec).is_err());
        assert_eq!(
            ensure_with_dist(&install, &source, None, &spec).unwrap(),
            node
        );

        // 5. Corrupt: wrong .lody-ready digest and missing npx-cli.js.
        fs::write(cache_dir.join(READY_MARKER), "deadbeef").unwrap();
        fs::remove_file(npx_script(&node)).unwrap();
        assert_eq!(
            ensure_with_dist(&install, &source, None, &spec).unwrap(),
            node
        );

        let probe = Command::new(&node).arg("--version").output().unwrap();
        assert!(probe.status.success());
        assert_eq!(
            String::from_utf8_lossy(&probe.stdout).trim(),
            format!("v{VERSION}")
        );
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_installs_deduplicate_to_a_single_download() {
        use std::net::TcpStream;

        let temp = tempfile::tempdir().unwrap();
        let install = temp.path().join("agent-binaries");
        let bundle_dir = temp.path().join("serve");
        let archive_name = "node-v26.13.0-concurrent.tar.gz";
        let sha = build_synthetic_node_tarball(&bundle_dir, archive_name, VERSION);
        let payload = Arc::new(fs::read(bundle_dir.join(archive_name)).unwrap());

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));

        let req_count = Arc::clone(&requests);
        let stop_flag = Arc::clone(&stop);
        let body = Arc::clone(&payload);
        let server = std::thread::spawn(move || {
            for conn in listener.incoming() {
                let Ok(mut stream) = conn else {
                    break;
                };
                if stop_flag.load(Ordering::Acquire) {
                    break;
                }
                req_count.fetch_add(1, Ordering::AcqRel);
                let mut req_buf = Vec::new();
                let mut chunk = [0_u8; 512];
                while let Ok(n) = stream.read(&mut chunk) {
                    if n == 0 {
                        break;
                    }
                    req_buf.extend_from_slice(&chunk[..n]);
                    if req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        break;
                    }
                }
                let header = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                stream.write_all(header.as_bytes()).unwrap();
                stream.write_all(&body).unwrap();
                stream.flush().unwrap();
            }
        });

        let source = ManagedArtifactSource::Mirror {
            base_url: format!("http://{addr}"),
        };
        let results: Vec<PathBuf> = std::thread::scope(|s| {
            let handles: Vec<_> = (0..4)
                .map(|_| {
                    let src = source.clone();
                    let inst = install.clone();
                    let s_sha = sha.clone();
                    s.spawn(move || {
                        let spec = DistSpec {
                            version: VERSION,
                            archive_name: archive_name.to_owned(),
                            sha256: &s_sha,
                        };
                        ensure_with_dist(&inst, &src, None, &spec).unwrap()
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });

        stop.store(true, Ordering::Release);
        let _wake = TcpStream::connect(addr);
        server.join().unwrap();

        assert_eq!(requests.load(Ordering::Acquire), 1);
        for path in &results {
            assert_eq!(path, &results[0]);
        }
        let spec = DistSpec {
            version: VERSION,
            archive_name: archive_name.to_owned(),
            sha256: &sha,
        };
        assert_eq!(
            ensure_with_dist(&install, &ManagedArtifactSource::Disabled, None, &spec).unwrap(),
            results[0]
        );
    }

    #[test]
    fn file_lock_serializes_concurrent_openers_and_reuses_cached_runtime() {
        let temp = tempfile::tempdir().unwrap();
        let install = temp.path().join("agent-binaries");
        let (_, sha) = distribution().unwrap();
        let base = std::path::absolute(runtime_root(&install).join("node")).unwrap();
        fs::create_dir_all(base.join(sha)).unwrap();

        let lock_file = fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(base.join(".lody-install.lock"))
            .unwrap();
        let mut lock = fd_lock::RwLock::new(lock_file);
        let guard = lock.write().unwrap();

        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let inst_bg = install.clone();
        let handle = std::thread::spawn(move || {
            entered_tx.send(()).unwrap();
            ensure(&inst_bg, &ManagedArtifactSource::Disabled, None)
        });

        entered_rx.recv().unwrap();
        let seeded = seed_cached_node(&install);
        drop(guard);

        let resolved = handle.join().unwrap().unwrap();
        assert_eq!(resolved, seeded);
    }

    #[test]
    fn offline_unreachable_mirror_reuses_ready_cache_and_fails_cleanly_when_missing() {
        let temp = tempfile::tempdir().unwrap();
        let install = temp.path().join("agent-binaries");
        let seeded = seed_cached_node(&install);

        let closed = TcpListener::bind("127.0.0.1:0").unwrap();
        let unreachable_url = format!("http://127.0.0.1:{}", closed.local_addr().unwrap().port());
        drop(closed);
        let offline_mirror = ManagedArtifactSource::Mirror {
            base_url: unreachable_url,
        };

        // Warm ready cache must be reused offline without touching the mirror URL.
        let resolved = ensure(&install, &offline_mirror, None).unwrap();
        assert_eq!(resolved, seeded);

        // Missing cache against an unreachable mirror must fail cleanly without leaving a ready marker.
        let empty_install = temp.path().join("empty").join("agent-binaries");
        let err = ensure(&empty_install, &offline_mirror, None).unwrap_err();
        assert_eq!(err.kind, lody_ports::PortErrorKind::Unavailable);
        let (_, sha) = distribution().unwrap();
        assert!(
            !runtime_root(&empty_install)
                .join("node")
                .join(sha)
                .join(READY_MARKER)
                .exists()
        );
    }
}
