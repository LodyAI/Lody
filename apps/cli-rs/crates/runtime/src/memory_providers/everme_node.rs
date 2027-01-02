//! Managed Node.js provisioning for EverMe (`~/.everme/node`).
//!
//! Mirrors `apps/cli/src/lib/everme-node.ts`: EverCLI and its plugins are
//! distributed via npm, so a machine with no npm or an unwritable global prefix
//! gets a pinned, checksum-verified Node.js build under `~/.everme/node`.

use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub(crate) const EVERME_NODE_VERSION: &str = "v22.23.4";
const NODE_DIST: &str = "https://nodejs.org/dist";
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const PROFILE_MARKER: &str = "# Added by Lody: Node.js for EverMe";

const EVERME_NODE_SHA256: &[(&str, &str)] = &[
    (
        "node-v22.23.4-darwin-arm64.tar.gz",
        "c9e1dbc748b33ed2d14f42445191ecaf14c56259c7a9a26d0042c49ec2b66428",
    ),
    (
        "node-v22.23.4-darwin-x64.tar.gz",
        "efcc2b0db6f94bf53eddb038fe2b370277a042bd29e4f19b8f8e23598795b819",
    ),
    (
        "node-v22.23.4-linux-arm64.tar.gz",
        "f7a1e486dbc8b286847815b477d4fb5e9fb963ed4489c3e1588853d685f589f9",
    ),
    (
        "node-v22.23.4-linux-x64.tar.gz",
        "b8492284c76a54baf58d61668dd0e41ee0fc98adabf9503d30f05d08f55b4406",
    ),
    (
        "node-v22.23.4-win-arm64.zip",
        "a8b8cd79cbbb3062435f449591d98dd63730bbbf30ce2d7cc3a6376c236cb111",
    ),
    (
        "node-v22.23.4-win-x64.zip",
        "cbc74b5e0982c9dbb41525fd8fb5dcd32fbee237863f7829072f4639a1ce5f20",
    ),
];

pub(crate) fn everme_node_dir(home: &Path) -> PathBuf {
    home.join(".everme").join("node")
}

pub(crate) fn everme_node_bin_dir(home: &Path) -> PathBuf {
    if cfg!(windows) {
        everme_node_dir(home)
    } else {
        everme_node_dir(home).join("bin")
    }
}

fn path_delimiter() -> char {
    if cfg!(windows) { ';' } else { ':' }
}

fn path_key(env: &BTreeMap<String, String>) -> String {
    if cfg!(windows) {
        env.keys()
            .find(|k| k.eq_ignore_ascii_case("path"))
            .cloned()
            .unwrap_or_else(|| "Path".to_string())
    } else {
        "PATH".to_string()
    }
}

/// Prepends `~/.everme/node/bin` and sets `npm_config_prefix` for commands Lody
/// runs on EverMe's behalf when Lody's Node exists.
pub(crate) fn with_everme_node(env: &mut BTreeMap<String, String>, home: &Path) {
    let bin = everme_node_bin_dir(home);
    if !bin.exists() {
        return;
    }
    let key = path_key(env);
    let bin_str = bin.to_string_lossy().into_owned();
    let next_path = match env.get(&key).filter(|v| !v.is_empty()) {
        Some(existing) => format!("{bin_str}{}{existing}", path_delimiter()),
        None => bin_str,
    };
    env.insert(key, next_path);
    env.insert(
        "npm_config_prefix".to_string(),
        everme_node_dir(home).to_string_lossy().into_owned(),
    );
}

/// Appends `~/.everme/node/bin` to `PATH` for spawned agent processes when it
/// exists, so a user's own Node keeps winning while EverMe hooks still find node.
pub(crate) fn append_everme_node_to_path(env: &mut BTreeMap<String, String>, home: &Path) {
    let bin = everme_node_bin_dir(home);
    if !bin.exists() {
        return;
    }
    let key = path_key(env);
    let bin_str = bin.to_string_lossy().into_owned();
    let delim = path_delimiter();
    let existing = env.get(&key).cloned().unwrap_or_default();
    if existing.split(delim).any(|part| part == bin_str) {
        return;
    }
    let next = if existing.is_empty() {
        bin_str
    } else {
        format!("{existing}{delim}{bin_str}")
    };
    env.insert(key, next);
}

pub(crate) struct NodeBuild {
    pub(crate) name: String,
    pub(crate) archive: String,
}

pub(crate) fn current_node_build() -> Option<NodeBuild> {
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return None,
    };
    match std::env::consts::OS {
        "macos" => {
            let name = format!("node-{EVERME_NODE_VERSION}-darwin-{arch}");
            Some(NodeBuild {
                archive: format!("{name}.tar.gz"),
                name,
            })
        }
        "linux" => {
            let name = format!("node-{EVERME_NODE_VERSION}-linux-{arch}");
            Some(NodeBuild {
                archive: format!("{name}.tar.gz"),
                name,
            })
        }
        "windows" => {
            let name = format!("node-{EVERME_NODE_VERSION}-win-{arch}");
            Some(NodeBuild {
                archive: format!("{name}.zip"),
                name,
            })
        }
        _ => None,
    }
}

fn pinned_sha256(archive: &str) -> Option<&'static str> {
    EVERME_NODE_SHA256
        .iter()
        .find(|(name, _)| *name == archive)
        .map(|(_, hash)| *hash)
}

fn node_runs(home: &Path) -> bool {
    let exe = everme_node_bin_dir(home).join(if cfg!(windows) { "node.exe" } else { "node" });
    if !exe.exists() {
        return false;
    }
    Command::new(&exe)
        .arg("--version")
        .output()
        .ok()
        .is_some_and(|out| {
            out.status.success() && String::from_utf8_lossy(&out.stdout).trim().starts_with('v')
        })
}

fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("open archive failed: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read archive failed: {e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

fn extract_archive(archive: &Path, unpack_dir: &Path) -> Result<(), String> {
    if archive
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.ends_with(".zip"))
    {
        let file = File::open(archive).map_err(|e| format!("open zip failed: {e}"))?;
        let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("invalid zip: {e}"))?;
        zip.extract(unpack_dir)
            .map_err(|e| format!("extract zip failed: {e}"))?;
        return Ok(());
    }
    let output = Command::new("tar")
        .arg("-xzf")
        .arg(archive)
        .arg("-C")
        .arg(unpack_dir)
        .output()
        .map_err(|e| format!("spawn tar failed: {e}"))?;
    if !output.status.success() {
        return Err(format!("tar extraction failed with {}", output.status));
    }
    Ok(())
}

fn node_dist_sources(extra_mirrors: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in extra_mirrors {
        let trimmed = raw.trim().trim_end_matches('/');
        if (trimmed.starts_with("https://") || trimmed.starts_with("http://"))
            && !out.iter().any(|existing| existing == trimmed)
        {
            out.push(trimmed.to_string());
        }
    }
    if !out.iter().any(|existing| existing == NODE_DIST) {
        out.push(NODE_DIST.to_string());
    }
    out
}

pub(crate) async fn download_and_install_node(
    home: &Path,
    build: &NodeBuild,
    expected_sha256: &str,
    mirrors: &[String],
) -> Result<(), String> {
    let node_dir = everme_node_dir(home);
    let root = node_dir
        .parent()
        .ok_or_else(|| "invalid everme node dir".to_string())?;
    fs::create_dir_all(root).map_err(|e| format!("create .everme dir failed: {e}"))?;
    let scratch = root.join(format!(".node-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&scratch).map_err(|e| format!("create scratch dir failed: {e}"))?;

    let result = async {
        let archive_path = scratch.join(&build.archive);
        let client = reqwest::Client::builder()
            .timeout(DOWNLOAD_TIMEOUT)
            .build()
            .map_err(|e| format!("build http client failed: {e}"))?;

        let mut downloaded = false;
        let mut last_error: Option<String> = None;
        for mirror in mirrors {
            let url = format!("{mirror}/{EVERME_NODE_VERSION}/{}", build.archive);
            let attempt = async {
                let resp = client
                    .get(&url)
                    .send()
                    .await
                    .map_err(|e| format!("request {url} failed: {e}"))?;
                if !resp.status().is_success() {
                    return Err(format!("{url} answered HTTP {}", resp.status()));
                }
                let bytes = resp
                    .bytes()
                    .await
                    .map_err(|e| format!("read {url} body failed: {e}"))?;
                let archive_for_io = archive_path.clone();
                let actual = tokio::task::spawn_blocking(move || {
                    fs::write(&archive_for_io, &bytes)
                        .map_err(|e| format!("write archive failed: {e}"))?;
                    sha256_file(&archive_for_io)
                })
                .await
                .map_err(|e| format!("archive write join failed: {e}"))??;
                if actual != expected_sha256 {
                    return Err(format!(
                        "{} from {mirror} does not match the pinned checksum",
                        build.archive
                    ));
                }
                Ok::<(), String>(())
            }
            .await;

            match attempt {
                Ok(()) => {
                    downloaded = true;
                    break;
                }
                Err(err) => {
                    last_error = Some(err);
                    drop(fs::remove_file(&archive_path));
                }
            }
        }
        if !downloaded {
            return Err(last_error.unwrap_or_else(|| "Node.js could not be downloaded".to_string()));
        }

        let unpack = scratch.join("unpack");
        fs::create_dir_all(&unpack).map_err(|e| format!("create unpack dir failed: {e}"))?;
        let archive_clone = archive_path.clone();
        let unpack_clone = unpack.clone();
        tokio::task::spawn_blocking(move || extract_archive(&archive_clone, &unpack_clone))
            .await
            .map_err(|e| format!("extract join failed: {e}"))??;

        drop(fs::remove_dir_all(&node_dir));
        fs::rename(unpack.join(&build.name), &node_dir)
            .map_err(|e| format!("move unpacked node failed: {e}"))?;
        Ok(())
    }
    .await;

    drop(fs::remove_dir_all(&scratch));
    result
}

fn profile_targets(home: &Path, shell: &str) -> Vec<(PathBuf, &'static str)> {
    let posix = r#"export PATH="$PATH:$HOME/.everme/node/bin""#;
    let shell_name = Path::new(shell)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    match shell_name {
        "zsh" => vec![(home.join(".zshenv"), posix)],
        "bash" => {
            let login = if home.join(".bash_profile").exists() {
                ".bash_profile"
            } else {
                ".profile"
            };
            vec![(home.join(login), posix), (home.join(".bashrc"), posix)]
        }
        "fish" => vec![(
            home.join(".config")
                .join("fish")
                .join("conf.d")
                .join("everme-node.fish"),
            "contains $HOME/.everme/node/bin $PATH; or set -gx PATH $PATH $HOME/.everme/node/bin",
        )],
        _ => vec![(home.join(".profile"), posix)],
    }
}

fn persist_on_path(home: &Path, shell: &str) -> Result<(), String> {
    if cfg!(windows) {
        let script = [
            "$dir = $env:LODY_EVERME_NODE_DIR",
            "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)",
            "$current = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)",
            "if (-not (($current -split ';') -contains $dir)) {",
            "  $next = if ($current) { \"$current;$dir\" } else { $dir }",
            "  $key.SetValue('Path', $next, [Microsoft.Win32.RegistryValueKind]::ExpandString)",
            "}",
            "$key.Close()",
        ]
        .join("\n");
        let output = Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .env("LODY_EVERME_NODE_DIR", everme_node_bin_dir(home))
            .output()
            .map_err(|e| format!("spawn powershell failed: {e}"))?;
        if !output.status.success() {
            return Err("Could not add Node.js to the user Path".to_string());
        }
        return Ok(());
    }
    for (file, line) in profile_targets(home, shell) {
        let current = fs::read_to_string(&file).unwrap_or_default();
        if current.contains(".everme/node/bin") {
            continue;
        }
        if let Some(parent) = file.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create profile parent failed: {e}"))?;
        }
        let sep = if current.is_empty() || current.ends_with('\n') {
            ""
        } else {
            "\n"
        };
        let mut handle = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&file)
            .map_err(|e| format!("open profile failed: {e}"))?;
        write!(handle, "{sep}\n{PROFILE_MARKER}\n{line}\n")
            .map_err(|e| format!("write profile failed: {e}"))?;
    }
    Ok(())
}

/// Ensures Lody's managed Node.js for EverMe is installed, runs, and is added
/// to shell profiles for future shells.
pub(crate) async fn ensure_everme_node(
    home: &Path,
    extra_mirrors: &[String],
    shell: &str,
) -> Result<(), String> {
    let home_check = home.to_path_buf();
    let runs = tokio::task::spawn_blocking(move || node_runs(&home_check))
        .await
        .unwrap_or(false);
    if !runs {
        let build = current_node_build().ok_or_else(|| {
            format!(
                "No Node.js build for {}-{}",
                std::env::consts::OS,
                std::env::consts::ARCH
            )
        })?;
        let expected = pinned_sha256(&build.archive)
            .ok_or_else(|| format!("No pinned checksum for {}", build.archive))?;
        let sources = node_dist_sources(extra_mirrors);
        download_and_install_node(home, &build, expected, &sources).await?;
        let home_recheck = home.to_path_buf();
        let runs_after = tokio::task::spawn_blocking(move || node_runs(&home_recheck))
            .await
            .unwrap_or(false);
        if !runs_after {
            return Err("The downloaded Node.js does not run on this machine".to_string());
        }
    }
    let home_persist = home.to_path_buf();
    let shell_owned = shell.to_string();
    if let Ok(Err(err)) =
        tokio::task::spawn_blocking(move || persist_on_path(&home_persist, &shell_owned)).await
    {
        lody_telemetry::tracing::warn!(
            op = "memory_providers.everme_node.persist_path",
            error = %err,
            "Could not add Lody's Node.js to PATH for new shells"
        );
    }
    Ok(())
}
