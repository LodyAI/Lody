use lody_ports::{AcpFailure, AcpOp, MissingRuntime};
use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

const COMPLETE_MARKER: &str = ".lody-complete";
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryBinaryEntry {
    pub archive: String,
    pub cmd: String,
    #[serde(default)]
    pub args: Option<Vec<String>>,
    #[serde(default)]
    pub env: Option<BTreeMap<String, String>>,
}

#[derive(Debug, Clone)]
pub struct ResolvedBinaryLaunch {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

pub type BinaryDownloader<'a> =
    &'a (dyn Fn(&str, &Path, Option<&str>) -> Result<(), AcpFailure> + Send + Sync);

type InstallWaiterSlot = Arc<(
    Mutex<Option<Result<ResolvedBinaryLaunch, AcpFailure>>>,
    Condvar,
)>;

#[derive(Clone, Default)]
pub struct BinaryInFlightRegistry {
    entries: Arc<Mutex<HashMap<PathBuf, InstallWaiterSlot>>>,
}

pub fn map_platform_arch() -> Option<&'static str> {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "linux" => "linux",
        "windows" => "windows",
        _ => return None,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "aarch64",
        "x86_64" => "x86_64",
        _ => return None,
    };
    match (platform, arch) {
        ("darwin", "aarch64") => Some("darwin-aarch64"),
        ("darwin", "x86_64") => Some("darwin-x86_64"),
        ("linux", "aarch64") => Some("linux-aarch64"),
        ("linux", "x86_64") => Some("linux-x86_64"),
        ("windows", "aarch64") => Some("windows-aarch64"),
        ("windows", "x86_64") => Some("windows-x86_64"),
        _ => None,
    }
}

fn sanitize_segment(segment: &str) -> String {
    segment
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

pub fn binary_target_dir(
    data_dir: &Path,
    agent_id: &str,
    version: &str,
    platform_arch: &str,
) -> PathBuf {
    data_dir
        .join("acp-bin")
        .join(sanitize_segment(agent_id))
        .join(sanitize_segment(version))
        .join(sanitize_segment(platform_arch))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArchiveKind {
    TarGz,
    Zip,
    Raw,
}

fn detect_archive_kind(archive_url: &str) -> ArchiveKind {
    let path = archive_url
        .split('?')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if path.ends_with(".tar.gz") || path.ends_with(".tgz") {
        ArchiveKind::TarGz
    } else if path.ends_with(".zip") {
        ArchiveKind::Zip
    } else {
        ArchiveKind::Raw
    }
}

fn launch_for(dir: &Path, entry: &RegistryBinaryEntry) -> ResolvedBinaryLaunch {
    ResolvedBinaryLaunch {
        command: dir.join(&entry.cmd),
        args: entry.args.clone().unwrap_or_default(),
        env: entry.env.clone().unwrap_or_default(),
    }
}

fn download_with_reqwest(
    url: &str,
    dest: &Path,
    proxy_url: Option<&str>,
) -> Result<(), AcpFailure> {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| AcpFailure::TransportIo {
            operation: "acp_binary_runtime".to_string(),
            detail: e.to_string(),
        })?;
    let url_owned = url.to_string();
    let proxy_owned = proxy_url.map(ToOwned::to_owned);
    let dest_owned = dest.to_path_buf();

    rt.block_on(async move {
        let mut builder = reqwest::Client::builder().timeout(DOWNLOAD_TIMEOUT);
        if let Some(proxy_raw) = proxy_owned
            && let Ok(proxy) = reqwest::Proxy::all(&proxy_raw)
        {
            builder = builder.proxy(proxy);
        }
        let client = builder.build().map_err(|e| AcpFailure::TransportIo {
            operation: "acp_binary_http_client".to_string(),
            detail: e.to_string(),
        })?;
        let resp = client
            .get(&url_owned)
            .send()
            .await
            .map_err(|e| AcpFailure::TransportIo {
                operation: "acp_binary_download".to_string(),
                detail: format!("failed to fetch {url_owned}: {e}"),
            })?;
        if !resp.status().is_success() {
            return Err(AcpFailure::TransportIo {
                operation: "acp_binary_download".to_string(),
                detail: format!("failed to download {url_owned} (HTTP {})", resp.status()),
            });
        }
        let bytes = resp.bytes().await.map_err(|e| AcpFailure::TransportIo {
            operation: "acp_binary_download".to_string(),
            detail: format!("failed to read {url_owned}: {e}"),
        })?;
        let mut file = fs::File::create(&dest_owned).map_err(|e| AcpFailure::TransportIo {
            operation: "acp_binary_write".to_string(),
            detail: e.to_string(),
        })?;
        file.write_all(&bytes)
            .map_err(|e| AcpFailure::TransportIo {
                operation: "acp_binary_write".to_string(),
                detail: e.to_string(),
            })?;
        Ok(())
    })
}

fn unpack_archive(
    agent_id: &str,
    entry: &RegistryBinaryEntry,
    artifact_path: &Path,
    unpack_dir: &Path,
) -> Result<(), AcpFailure> {
    match detect_archive_kind(&entry.archive) {
        ArchiveKind::TarGz => {
            let output = Command::new("tar")
                .arg("-xzf")
                .arg(artifact_path)
                .arg("-C")
                .arg(unpack_dir)
                .output()
                .map_err(|e| AcpFailure::TransportIo {
                    operation: "acp_binary_unpack".to_string(),
                    detail: format!("failed to run tar for {agent_id}: {e}"),
                })?;
            if !output.status.success() {
                let stderr = String::from_utf8_lossy(&output.stderr);
                return Err(AcpFailure::RuntimeMissing(MissingRuntime::RegistryBinary {
                    agent_id: agent_id.to_string(),
                    detail: format!("tar extract failed ({}): {}", output.status, stderr.trim()),
                }));
            }
            Ok(())
        }
        ArchiveKind::Zip => {
            let tar_out = Command::new("tar")
                .arg("-xf")
                .arg(artifact_path)
                .arg("-C")
                .arg(unpack_dir)
                .output();
            if let Ok(out) = tar_out
                && out.status.success()
            {
                return Ok(());
            }
            #[cfg(not(windows))]
            {
                let unzip_out = Command::new("unzip")
                    .arg("-q")
                    .arg(artifact_path)
                    .arg("-d")
                    .arg(unpack_dir)
                    .output()
                    .map_err(|e| AcpFailure::TransportIo {
                        operation: "acp_binary_unpack".to_string(),
                        detail: format!("failed to run unzip for {agent_id}: {e}"),
                    })?;
                if !unzip_out.status.success() {
                    let stderr = String::from_utf8_lossy(&unzip_out.stderr);
                    return Err(AcpFailure::RuntimeMissing(MissingRuntime::RegistryBinary {
                        agent_id: agent_id.to_string(),
                        detail: format!(
                            "zip extract failed ({}): {}",
                            unzip_out.status,
                            stderr.trim()
                        ),
                    }));
                }
                Ok(())
            }
            #[cfg(windows)]
            {
                Err(AcpFailure::RuntimeMissing(MissingRuntime::RegistryBinary {
                    agent_id: agent_id.to_string(),
                    detail: "zip extract via tar.exe failed".to_string(),
                }))
            }
        }
        ArchiveKind::Raw => {
            let cmd_name =
                Path::new(&entry.cmd)
                    .file_name()
                    .ok_or_else(|| AcpFailure::LaunchConfig {
                        agent_type: agent_id.to_string(),
                        detail: format!("invalid binary cmd '{}'", entry.cmd),
                    })?;
            let target = unpack_dir.join(cmd_name);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| AcpFailure::TransportIo {
                    operation: "acp_binary_unpack".to_string(),
                    detail: e.to_string(),
                })?;
            }
            fs::rename(artifact_path, &target).map_err(|e| AcpFailure::TransportIo {
                operation: "acp_binary_unpack".to_string(),
                detail: e.to_string(),
            })?;
            Ok(())
        }
    }
}

fn mark_executable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        drop(fs::set_permissions(path, fs::Permissions::from_mode(0o755)));
    }
    #[cfg(not(unix))]
    {
        drop(path);
    }
}

fn publish_unpacked_dir(unpack_dir: &Path, target_dir: &Path) -> Result<(), AcpFailure> {
    if let Some(parent) = target_dir.parent() {
        fs::create_dir_all(parent).map_err(|e| AcpFailure::TransportIo {
            operation: "acp_binary_publish".to_string(),
            detail: e.to_string(),
        })?;
    }
    if target_dir.exists() && !target_dir.join(COMPLETE_MARKER).exists() {
        drop(fs::remove_dir_all(target_dir));
    }
    if target_dir.join(COMPLETE_MARKER).exists() {
        return Ok(());
    }
    if let Err(err) = fs::rename(unpack_dir, target_dir) {
        if target_dir.join(COMPLETE_MARKER).exists() {
            return Ok(());
        }
        if !target_dir.exists() {
            return Err(AcpFailure::TransportIo {
                operation: "acp_binary_publish".to_string(),
                detail: err.to_string(),
            });
        }
    }
    Ok(())
}

fn download_and_publish(
    agent_id: &str,
    entry: &RegistryBinaryEntry,
    acp_bin_root: &Path,
    target_dir: &Path,
    proxy_url: Option<&str>,
    downloader: Option<BinaryDownloader<'_>>,
) -> Result<ResolvedBinaryLaunch, AcpFailure> {
    fs::create_dir_all(acp_bin_root).map_err(|e| AcpFailure::TransportIo {
        operation: "acp_binary_root".to_string(),
        detail: e.to_string(),
    })?;
    let scratch = tempfile::Builder::new()
        .prefix("tmp-")
        .tempdir_in(acp_bin_root)
        .map_err(|e| AcpFailure::TransportIo {
            operation: "acp_binary_scratch".to_string(),
            detail: e.to_string(),
        })?;
    let artifact_path = scratch.path().join("artifact");
    let unpack_dir = scratch.path().join("unpack");
    fs::create_dir_all(&unpack_dir).map_err(|e| AcpFailure::TransportIo {
        operation: "acp_binary_unpack_dir".to_string(),
        detail: e.to_string(),
    })?;

    match downloader {
        Some(dl) => dl(&entry.archive, &artifact_path, proxy_url)?,
        None => download_with_reqwest(&entry.archive, &artifact_path, proxy_url)?,
    }
    unpack_archive(agent_id, entry, &artifact_path, &unpack_dir)?;

    let cmd_path = unpack_dir.join(&entry.cmd);
    if !cmd_path.exists() {
        return Err(AcpFailure::RuntimeMissing(MissingRuntime::RegistryBinary {
            agent_id: agent_id.to_string(),
            detail: format!(
                "executable '{}' not found after unpacking {}",
                entry.cmd, agent_id
            ),
        }));
    }
    mark_executable(&cmd_path);

    publish_unpacked_dir(&unpack_dir, target_dir)?;
    fs::write(target_dir.join(COMPLETE_MARKER), b"").map_err(|e| AcpFailure::TransportIo {
        operation: "acp_binary_marker".to_string(),
        detail: e.to_string(),
    })?;

    Ok(launch_for(target_dir, entry))
}

pub fn ensure_registry_binary(
    agent_id: &str,
    version: &str,
    binary_map: &BTreeMap<String, RegistryBinaryEntry>,
    data_dir: &Path,
    proxy_url: Option<&str>,
    in_flight: Option<&BinaryInFlightRegistry>,
    downloader: Option<BinaryDownloader<'_>>,
) -> Result<ResolvedBinaryLaunch, AcpFailure> {
    let platform_arch = map_platform_arch().ok_or_else(|| {
        AcpFailure::Unsupported(AcpOp::BinaryPlatform {
            agent_id: agent_id.to_string(),
            platform_arch: format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
        })
    })?;
    let entry = binary_map.get(platform_arch).ok_or_else(|| {
        AcpFailure::Unsupported(AcpOp::BinaryPlatform {
            agent_id: agent_id.to_string(),
            platform_arch: platform_arch.to_string(),
        })
    })?;

    let target_dir = binary_target_dir(data_dir, agent_id, version, platform_arch);
    if target_dir.join(COMPLETE_MARKER).exists() && target_dir.join(&entry.cmd).exists() {
        return Ok(launch_for(&target_dir, entry));
    }

    let acp_bin_root = data_dir.join("acp-bin");
    let Some(registry) = in_flight else {
        return download_and_publish(
            agent_id,
            entry,
            &acp_bin_root,
            &target_dir,
            proxy_url,
            downloader,
        );
    };

    let (slot, is_owner) = {
        let mut guard = registry
            .entries
            .lock()
            .map_err(|_| AcpFailure::TransportIo {
                operation: "acp_binary_lock".to_string(),
                detail: "in-flight binary lock poisoned".to_string(),
            })?;
        if let Some(existing) = guard.get(&target_dir) {
            (Arc::clone(existing), false)
        } else {
            let slot = Arc::new((Mutex::new(None), Condvar::new()));
            guard.insert(target_dir.clone(), Arc::clone(&slot));
            (slot, true)
        }
    };

    if is_owner {
        let outcome = download_and_publish(
            agent_id,
            entry,
            &acp_bin_root,
            &target_dir,
            proxy_url,
            downloader,
        );
        if let Ok(mut guard) = slot.0.lock() {
            *guard = Some(outcome.clone());
            slot.1.notify_all();
        }
        if let Ok(mut map) = registry.entries.lock() {
            map.remove(&target_dir);
        }
        return outcome;
    }

    let mut guard = slot.0.lock().map_err(|_| AcpFailure::TransportIo {
        operation: "acp_binary_wait".to_string(),
        detail: "in-flight binary waiter lock poisoned".to_string(),
    })?;
    loop {
        if let Some(res) = guard.as_ref() {
            return res.clone();
        }
        guard = slot.1.wait(guard).map_err(|_| AcpFailure::TransportIo {
            operation: "acp_binary_wait".to_string(),
            detail: "in-flight binary condvar poisoned".to_string(),
        })?;
    }
}
