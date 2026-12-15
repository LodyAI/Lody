use lody_ports::{ManagedArtifactSource, PortError, PortErrorKind, PortResult};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
    time::Duration,
};

pub const EMBEDDED: bool = cfg!(feature = "embedded-js");
pub(crate) const VERSION: &str = "26.13.0";
static INSTALL: Mutex<()> = Mutex::new(());

fn failure(message: impl ToString) -> PortError {
    PortError::new(PortErrorKind::Unavailable, message.to_string())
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

fn ready(dir: &Path) -> bool {
    let node = executable(dir);
    node.is_file() && npx_script(&node).is_file() && dir.join(".lody-ready").is_file()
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
        if hex::encode(hash.finalize()) != sha {
            return Err(failure("Node archive SHA-256 mismatch"));
        }
        Ok(())
    })
}

pub fn ensure(
    install: &Path,
    source: &ManagedArtifactSource,
    proxy: Option<&str>,
) -> PortResult<PathBuf> {
    let (name, sha) = distribution()?;
    let base = std::path::absolute(runtime_root(install).join("node")).map_err(failure)?;
    let dest = base.join(sha);
    if ready(&dest) {
        return Ok(executable(&dest));
    }
    let _guard = INSTALL
        .lock()
        .map_err(|_| failure("Node installer interrupted"))?;
    if ready(&dest) {
        return Ok(executable(&dest));
    }
    fs::create_dir_all(&base).map_err(failure)?;
    let tmp = tempfile::tempdir_in(&base).map_err(failure)?;
    let archive = tmp.path().join(&name);
    match source {
        ManagedArtifactSource::Disabled => return Err(failure("Node downloads disabled")),
        ManagedArtifactSource::OfflineBundle { bundle_dir } => {
            let input = bundle_dir.join(&name);
            if crate::managed_runtime::sha256_file_hex_and_size(&input)?.0 != sha {
                return Err(failure("Offline Node archive mismatch"));
            }
            fs::copy(input, &archive).map_err(failure)?;
        }
        ManagedArtifactSource::PublicDefault { base_url }
        | ManagedArtifactSource::Mirror { base_url } => {
            let url = format!(
                "{}/api/runtimes/node/{VERSION}/{name}",
                base_url.trim_end_matches('/')
            );
            std::thread::scope(|s| {
                s.spawn(|| match download(&url, proxy, &archive, sha) {
                    Err(_) if matches!(source, ManagedArtifactSource::PublicDefault { .. }) => {
                        download(
                            &format!("https://nodejs.org/dist/v{VERSION}/{name}"),
                            proxy,
                            &archive,
                            sha,
                        )
                    }
                    result => result,
                })
                .join()
            })
            .map_err(|_| failure("Node download interrupted"))??;
        }
    }
    let status = Command::new("tar")
        .env_remove("TAR_OPTIONS")
        .arg("-xf")
        .arg(&archive)
        .arg("-C")
        .arg(tmp.path())
        .status()
        .map_err(failure)?;
    if !status.success() {
        return Err(failure("Node extraction failed"));
    }
    let unpacked = tmp
        .path()
        .join(name.trim_end_matches(".tar.gz").trim_end_matches(".zip"));
    let node = executable(&unpacked);
    let probe = Command::new(&node)
        .env_remove("NODE_OPTIONS")
        .arg("--version")
        .output()
        .map_err(failure)?;
    if !probe.status.success()
        || String::from_utf8_lossy(&probe.stdout).trim() != format!("v{VERSION}")
        || !npx_script(&node).is_file()
    {
        return Err(failure("Node runtime failed startup check"));
    }
    fs::write(unpacked.join(".lody-ready"), sha).map_err(failure)?;
    if let Err(e) = fs::rename(&unpacked, &dest)
        && !ready(&dest)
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
        "minimax-acp.js"
    )
}
#[cfg(not(feature = "embedded-js"))]
fn assets() -> &'static [(&'static str, &'static [u8])] {
    &[]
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
    if dir.is_dir() {
        return Ok(dir);
    }
    fs::create_dir_all(&base).map_err(failure)?;
    let tmp = tempfile::tempdir_in(&base).map_err(failure)?;
    fs::create_dir_all(tmp.path().join("deepseek-agent-presets")).map_err(failure)?;
    for (name, bytes) in assets() {
        let mut file = fs::File::create(tmp.path().join(name)).map_err(failure)?;
        zstd::stream::copy_decode(*bytes, &mut file).map_err(failure)?;
    }
    fs::write(tmp.path().join("package.json"), r#"{"type":"module"}"#).map_err(failure)?;
    if let Err(e) = fs::rename(tmp.path(), &dir)
        && !dir.is_dir()
    {
        return Err(failure(e));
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
    fs::write(npx_script(&node), b"fixture").unwrap();
    fs::write(dir.join(".lody-ready"), sha).unwrap();
    node
}

#[cfg(test)]
mod tests {
    use super::*;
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
}
