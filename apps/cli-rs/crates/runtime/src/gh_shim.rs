//! Managed GitHub `gh` shim, Git credential helper (`git-credential-lody.cjs`),
//! Git HTTP transport wrappers (`git`, `git-remote-https`, `git-remote-http`),
//! and private credential file helpers reusing the exact TS on-disk paths,
//! formats, permissions, and broker HTTP protocol.

use lody_env::GitHubShellEnv;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use uuid::Uuid;

#[path = "gh_shim_scripts.rs"]
mod gh_shim_scripts;

pub const LODY_GIT_CRED_BROKER_URL_ENV: &str = "LODY_GIT_CRED_BROKER_URL";
pub const LODY_GIT_CRED_BROKER_TOKEN_ENV: &str = "LODY_GIT_CRED_BROKER_TOKEN";
pub const LODY_GIT_CRED_BROKER_STATE_FILE_ENV: &str = "LODY_GIT_CRED_BROKER_STATE_FILE";
pub const LODY_GIT_CRED_CONTEXT_TOKEN_ENV: &str = "LODY_GIT_CRED_CONTEXT_TOKEN";
pub const LODY_GIT_CRED_CONTEXT_FILE_ENV: &str = "LODY_GIT_CRED_CONTEXT_FILE";
pub const LODY_GITHUB_REPO_FULL_NAME_ENV: &str = "LODY_GITHUB_REPO_FULL_NAME";
pub const LODY_GIT_LOCAL_CONFIG_ENV: &str = "LODY_GIT_LOCAL_CONFIG";
pub const LODY_MANAGED_GH_TOKEN_SHA256_ENV: &str = "LODY_MANAGED_GH_TOKEN_SHA256";
pub const TRANSPORT_MARKER_NAME: &str = "lody-git-transport.json";
pub const GITHUB_CREDENTIAL_ENV_KEYS: [&str; 5] = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    LODY_MANAGED_GH_TOKEN_SHA256_ENV,
];
pub const LODY_CREDENTIAL_ENV_KEYS: [&str; 4] = [
    "LODY_TOKEN",
    "LODY_CLI_TOKEN",
    "LODY_API_KEY",
    "LODY_CONFIG_DIR",
];

/// JS `encodeURIComponent` parity so both TS and Rust engines share identical
/// per-workspace broker state filenames (`broker-<encoded>.json`).
pub fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let unescaped = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if unescaped {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(
                char::from_digit(u32::from(byte >> 4), 16)
                    .unwrap_or('0')
                    .to_ascii_uppercase(),
            );
            out.push(
                char::from_digit(u32::from(byte & 0x0f), 16)
                    .unwrap_or('0')
                    .to_ascii_uppercase(),
            );
        }
    }
    out
}

pub fn broker_state_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("broker.json")
}

pub fn broker_state_file_path_for_workspace(data_dir: &Path, workspace_id: &str) -> PathBuf {
    data_dir.join(format!(
        "broker-{}.json",
        encode_uri_component(workspace_id)
    ))
}

pub fn gh_shim_session_bin_root(data_dir: &Path) -> PathBuf {
    data_dir.join("gh-session-bin")
}

pub fn gh_shim_host_bin_dir(data_dir: &Path, state_file_path: &Path) -> PathBuf {
    let resolved = absolute_path(state_file_path);
    let digest = hex::encode(Sha256::digest(resolved.to_string_lossy().as_bytes()));
    gh_shim_session_bin_root(data_dir).join(&digest[..16])
}

pub fn pinned_context_file_path(state_file_path: &Path, context_token: &str) -> PathBuf {
    let mut name = state_file_path.as_os_str().to_os_string();
    name.push(".contexts");
    PathBuf::from(name).join(format!("{context_token}.json"))
}

pub fn credential_helper_path(data_dir: &Path, state_file_path: &Path) -> PathBuf {
    gh_shim_host_bin_dir(data_dir, state_file_path).join("git-credential-lody.cjs")
}

/// Fallback broker state path for non-owner sessions without an enrolled broker.
/// Never falls back to the shared ambient `broker.json`.
pub fn unavailable_broker_state_file_path(data_dir: &Path) -> PathBuf {
    data_dir.join("shell-env").join("unavailable-broker.json")
}

fn absolute_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

pub fn to_single_quoted_shell_string(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn escape_for_js_single_quoted(value: &str) -> String {
    value.replace('\\', "\\\\").replace('\'', "\\'")
}

fn sha256_hex(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

/// Atomically writes a credential file with POSIX mode `0o600` (no symlink following).
pub fn write_private_credential_file(path: &Path, contents: &str) -> std::io::Result<()> {
    write_file_atomic(path, contents, 0o600)
}

pub fn write_file_atomic(path: &Path, contents: &str, mode: u32) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp_name = format!(
        "{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("cred"),
        Uuid::new_v4().simple()
    );
    let tmp_path = path.with_file_name(tmp_name);
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
    }
    let write_res = (|| -> std::io::Result<()> {
        let mut file = opts.open(&tmp_path)?;
        file.write_all(contents.as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, path)
    })();
    if write_res.is_err() {
        drop(fs::remove_file(&tmp_path));
    }
    write_res
}

/// Publishes a pinned lease context file exclusively (`O_CREAT | O_EXCL`, dir `0o700`, file `0o600`).
pub fn write_exclusive_context_file(path: &Path, contents: &str) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("context file missing parent dir"))?;
    fs::create_dir_all(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))?;
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let res = (|| -> std::io::Result<()> {
        let mut file = opts.open(path)?;
        file.write_all(contents.as_bytes())?;
        file.sync_all()
    })();
    if res.is_err() {
        drop(fs::remove_file(path));
    }
    res
}

fn write_if_changed(path: &Path, content: &str, mode: u32) -> std::io::Result<()> {
    if let Ok(existing) = fs::read_to_string(path)
        && existing.replace("\r\n", "\n") == content.replace("\r\n", "\n")
    {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    // Remove stale symlink before replacing wrapper script.
    if let Ok(meta) = fs::symlink_metadata(path)
        && meta.file_type().is_symlink()
    {
        fs::remove_file(path)?;
    }
    write_file_atomic(path, content, mode)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn resolve_executable_in_path(
    name: &str,
    path_env: Option<&str>,
    data_dir: &Path,
    excluded_dir: Option<&Path>,
) -> Option<PathBuf> {
    let raw_path = path_env?;
    let managed_root = canonical_or_abs(&gh_shim_session_bin_root(data_dir));
    let legacy_bin = canonical_or_abs(&data_dir.join("bin"));
    let excluded = excluded_dir.map(canonical_or_abs);
    let delim = if cfg!(windows) { ';' } else { ':' };
    let candidates: &[&str] = if cfg!(windows) {
        &["exe", "cmd", "bat", "com", ""]
    } else {
        &[""]
    };

    for dir in raw_path.split(delim).filter(|s| !s.is_empty()) {
        let dir_path = Path::new(dir);
        let cmp = canonical_or_abs(dir_path);
        if excluded.as_deref() == Some(cmp.as_path())
            || cmp.parent() == Some(managed_root.as_path())
            || cmp == legacy_bin
        {
            continue;
        }
        for ext in candidates {
            let filename = if ext.is_empty() {
                name.to_string()
            } else {
                format!("{name}.{ext}")
            };
            let full = dir_path.join(filename);
            if is_executable_file(&full) {
                return Some(full);
            }
        }
    }
    None
}

fn canonical_or_abs(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| absolute_path(path))
}

fn is_within_directory(candidate: &Path, directory: &Path) -> bool {
    let cand = canonical_or_abs(candidate);
    let dir = canonical_or_abs(directory);
    cand.starts_with(&dir)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubTooling {
    pub node_exe: Option<PathBuf>,
    pub real_gh: Option<PathBuf>,
    pub real_git: Option<PathBuf>,
}

/// Resolves `node`, `gh`, and `git` by checking the daemon's cached login-shell PATH
/// ahead of the bare process PATH (important for Dock/GUI desktop launches), and falls
/// back to the verified bundled Node executable when `node` is not on PATH.
pub fn resolve_github_tooling(
    data_dir: &Path,
    process_path: Option<&str>,
    login_shell_path: Option<&str>,
    bundled_node: Option<&Path>,
) -> GithubTooling {
    let delim = if cfg!(windows) { ";" } else { ":" };
    let combined = match (login_shell_path, process_path) {
        (Some(login), Some(proc_p)) if !login.is_empty() && !proc_p.is_empty() => {
            Some(format!("{login}{delim}{proc_p}"))
        }
        (Some(login), _) if !login.is_empty() => Some(login.to_string()),
        (_, Some(proc_p)) if !proc_p.is_empty() => Some(proc_p.to_string()),
        _ => None,
    };
    let node_exe =
        resolve_executable_in_path("node", combined.as_deref(), data_dir, None).or_else(|| {
            bundled_node
                .filter(|p| is_executable_file(p))
                .map(Path::to_path_buf)
        });
    let real_gh = resolve_executable_in_path("gh", combined.as_deref(), data_dir, None);
    let real_git = resolve_executable_in_path("git", combined.as_deref(), data_dir, None);
    GithubTooling {
        node_exe,
        real_gh,
        real_git,
    }
}

fn node_script_header(node_exe: &Path) -> String {
    let quoted_node = to_single_quoted_shell_string(&node_exe.to_string_lossy());
    format!(
        "#!/bin/sh\n':' //; exec {quoted_node} \"$0\" \"$@\"\n'use strict';\nfor (const key of Object.keys(process.env)) {{\n  if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete process.env[key];\n}}\n"
    )
}

fn build_credential_helper_source() -> String {
    gh_shim_scripts::GIT_CREDENTIAL_HELPER_JS.replace(
        gh_shim_scripts::PLACEHOLDER_CREDENTIAL_RUNTIME,
        gh_shim_scripts::SHARED_CREDENTIAL_RUNTIME_JS,
    )
}

fn build_gh_shim_source(node_exe: &Path, real_gh: Option<&Path>, state_path: &Path) -> String {
    let header = node_script_header(node_exe);
    let real_gh_str = real_gh
        .map(|p| escape_for_js_single_quoted(&p.to_string_lossy()))
        .unwrap_or_default();
    let state_path_str = escape_for_js_single_quoted(&state_path.to_string_lossy());
    let legacy_bin_json = state_path
        .parent()
        .map(|d| d.join("bin"))
        .map(|p| serde_json::to_string(&p.to_string_lossy()).unwrap_or_else(|_| "\"\"".into()))
        .unwrap_or_else(|| "\"\"".into());
    let body = gh_shim_scripts::GH_SHIM_BODY_JS
        .replace(gh_shim_scripts::PLACEHOLDER_REAL_GH, &real_gh_str)
        .replace(gh_shim_scripts::PLACEHOLDER_BROKER_STATE, &state_path_str)
        .replace(
            gh_shim_scripts::PLACEHOLDER_MANAGED_TOKEN_MARKER,
            LODY_MANAGED_GH_TOKEN_SHA256_ENV,
        )
        .replace(
            gh_shim_scripts::PLACEHOLDER_LEGACY_BIN_DIR,
            &legacy_bin_json,
        )
        .replace(
            gh_shim_scripts::PLACEHOLDER_CREDENTIAL_RUNTIME,
            gh_shim_scripts::SHARED_CREDENTIAL_RUNTIME_JS,
        )
        .replace(
            gh_shim_scripts::PLACEHOLDER_PR_CREATE_SCRIPT,
            gh_shim_scripts::GH_PR_CREATE_SCRIPT_JS,
        );
    format!("{header}{body}")
}

fn build_git_remote_https_source(
    node_exe: &Path,
    native_git: &Path,
    exec_path: &Path,
    state_path: &Path,
) -> String {
    let header = node_script_header(node_exe);
    let real_git_json = serde_json::to_string(&native_git.to_string_lossy()).unwrap_or_default();
    let exec_path_json = serde_json::to_string(&exec_path.to_string_lossy()).unwrap_or_default();
    let state_path_json = serde_json::to_string(&state_path.to_string_lossy()).unwrap_or_default();
    let body = gh_shim_scripts::GIT_REMOTE_HTTPS_JS
        .replace(gh_shim_scripts::PLACEHOLDER_REAL_GIT_JSON, &real_git_json)
        .replace(gh_shim_scripts::PLACEHOLDER_EXEC_PATH_JSON, &exec_path_json)
        .replace(
            gh_shim_scripts::PLACEHOLDER_STATE_PATH_JSON,
            &state_path_json,
        )
        .replace(
            gh_shim_scripts::PLACEHOLDER_CREDENTIAL_RUNTIME,
            gh_shim_scripts::SHARED_CREDENTIAL_RUNTIME_JS,
        );
    format!("{header}{body}")
}

fn build_git_wrapper_source(node_exe: &Path, native_git: &Path, exec_path: &Path) -> String {
    let header = node_script_header(node_exe);
    let native_git_json = serde_json::to_string(&native_git.to_string_lossy()).unwrap_or_default();
    let exec_path_json = serde_json::to_string(&exec_path.to_string_lossy()).unwrap_or_default();
    let body = gh_shim_scripts::GIT_WRAPPER_JS
        .replace(gh_shim_scripts::PLACEHOLDER_REAL_GIT_JSON, &native_git_json)
        .replace(gh_shim_scripts::PLACEHOLDER_EXEC_PATH_JSON, &exec_path_json);
    format!("{header}{body}")
}

/// Materializes the TS-compatible `gh` shim, `git-credential-lody.cjs`, and
/// `package.json` under `<data_dir>/gh-session-bin/<hash>/`.
pub fn ensure_gh_shim_script(
    data_dir: &Path,
    state_file_path: &Path,
    node_exe: &Path,
    real_gh: Option<&Path>,
) -> std::io::Result<PathBuf> {
    let resolved_state = absolute_path(state_file_path);
    let shim_dir = gh_shim_host_bin_dir(data_dir, &resolved_state);
    fs::create_dir_all(&shim_dir)?;

    write_if_changed(
        &shim_dir.join("gh"),
        &build_gh_shim_source(node_exe, real_gh, &resolved_state),
        0o755,
    )?;
    write_if_changed(
        &shim_dir.join("git-credential-lody.cjs"),
        &build_credential_helper_source(),
        0o755,
    )?;
    write_if_changed(
        &shim_dir.join("package.json"),
        "{\"type\":\"commonjs\"}\n",
        0o644,
    )?;
    Ok(shim_dir)
}

/// Materializes the TS-compatible `gh` shim, `git-credential-lody.cjs`, and
/// Git HTTP transport wrappers under `<data_dir>/gh-session-bin/<hash>/`.
///
/// Fails closed if `real_git` is missing, `git --exec-path` fails, or the resolved
/// Git exec path is unusable or inside `shim_dir`, so callers never point
/// `GIT_EXEC_PATH` at an incomplete wrapper directory.
pub fn ensure_gh_shim_and_git_transport(
    data_dir: &Path,
    state_file_path: &Path,
    node_exe: &Path,
    real_gh: Option<&Path>,
    real_git: Option<&Path>,
) -> std::io::Result<PathBuf> {
    let git_bin = real_git.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "real git executable is required for GitHub transport wrappers",
        )
    })?;
    let resolved_state = absolute_path(state_file_path);
    let shim_dir = gh_shim_host_bin_dir(data_dir, &resolved_state);
    fs::create_dir_all(&shim_dir)?;

    let out = Command::new(git_bin)
        .arg("--exec-path")
        .env_remove("GIT_EXEC_PATH")
        .env("LODY_GIT_NATIVE", "1")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()?;
    if !out.status.success() {
        return Err(std::io::Error::other(
            "git --exec-path failed while preparing GitHub transport wrappers",
        ));
    }
    let exec_path = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    if !exec_path.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "git --exec-path did not resolve to an existing directory",
        ));
    }
    let core_git = exec_path.join(if cfg!(windows) { "git.exe" } else { "git" });
    let native_git = if core_git.is_file() {
        core_git
    } else {
        git_bin.to_path_buf()
    };
    if is_within_directory(&exec_path, &shim_dir) || is_within_directory(&native_git, &shim_dir) {
        return Err(std::io::Error::other(
            "git --exec-path resolved inside the transport wrapper directory",
        ));
    }

    ensure_gh_shim_script(data_dir, &resolved_state, node_exe, real_gh)?;

    #[cfg(unix)]
    for entry in fs::read_dir(&exec_path)?.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let bare = name_str.strip_suffix(".exe").unwrap_or(&name_str);
        if matches!(bare, "git" | "git-remote-http" | "git-remote-https") {
            continue;
        }
        let target = shim_dir.join(&name);
        if target.exists() {
            continue;
        }
        // `Path::exists()` follows symlinks and returns false for dangling links.
        // Remove stale symlinks (e.g. after `brew upgrade git`) before re-linking.
        match fs::symlink_metadata(&target) {
            Ok(meta) if meta.file_type().is_symlink() => match fs::metadata(&target) {
                Ok(_) => continue,
                Err(err)
                    if matches!(
                        err.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    fs::remove_file(&target)?;
                }
                Err(err) => return Err(err),
            },
            Ok(_) => continue,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err),
        }
        let original = entry.path();
        if std::os::unix::fs::symlink(&original, &target).is_err()
            && fs::symlink_metadata(&original).is_ok_and(|m| m.file_type().is_file())
            && fs::hard_link(&original, &target).is_err()
        {
            fs::copy(&original, &target)?;
        }
    }

    let transport_src =
        build_git_remote_https_source(node_exe, &native_git, &exec_path, &resolved_state);
    write_if_changed(&shim_dir.join("git-remote-https"), &transport_src, 0o755)?;
    write_if_changed(&shim_dir.join("git-remote-http"), &transport_src, 0o755)?;
    write_if_changed(
        &shim_dir.join("git"),
        &build_git_wrapper_source(node_exe, &native_git, &exec_path),
        0o755,
    )?;
    let marker = serde_json::json!({
        "version": 1,
        "realGit": git_bin.to_string_lossy(),
        "statePath": resolved_state.to_string_lossy(),
        "execPath": exec_path.to_string_lossy(),
        "nativeGit": native_git.to_string_lossy(),
    });
    write_if_changed(
        &shim_dir.join(TRANSPORT_MARKER_NAME),
        &format!("{marker}\n"),
        0o644,
    )?;

    Ok(shim_dir)
}

pub fn prepend_shim_dir_to_path(path_env: Option<&str>, shim_dir: &Path) -> String {
    let delim = if cfg!(windows) { ';' } else { ':' };
    let target = canonical_or_abs(shim_dir);
    let mut parts = vec![shim_dir.to_string_lossy().into_owned()];
    if let Some(raw) = path_env {
        for entry in raw.split(delim).filter(|s| !s.is_empty()) {
            if canonical_or_abs(Path::new(entry)) != target {
                parts.push(entry.to_string());
            }
        }
    }
    parts.join(&delim.to_string())
}

#[cfg(unix)]
pub fn ensure_lody_bash_env(
    shim_dir: &Path,
    inherit_bash_env: Option<&str>,
) -> std::io::Result<PathBuf> {
    let bash_env_path = shim_dir.join("bashenv");
    let source_inherited = inherit_bash_env
        .filter(|s| {
            !s.is_empty() && canonical_or_abs(Path::new(s)) != canonical_or_abs(&bash_env_path)
        })
        .map(|s| {
            let q = to_single_quoted_shell_string(s);
            format!("if [ -f {q} ]; then\n  . {q}\nfi\n\n")
        })
        .unwrap_or_default();
    let content = format!(
        "# Auto-generated by Lody for gh wrapper support.\n{source_inherited}export PATH={}:\"$PATH\"\n",
        to_single_quoted_shell_string(&shim_dir.to_string_lossy())
    );
    write_if_changed(&bash_env_path, &content, 0o644)?;
    Ok(bash_env_path)
}

#[cfg(target_os = "macos")]
pub fn ensure_lody_zdotdir(
    shim_dir: &Path,
    inherit_zdotdir: Option<&str>,
) -> std::io::Result<Option<PathBuf>> {
    if !Path::new("/bin/zsh").exists() && !Path::new("/usr/bin/zsh").exists() {
        return Ok(None);
    }
    let zdotdir = shim_dir.join("zdotdir");
    fs::create_dir_all(&zdotdir)?;
    let target_for = |name: &str| match inherit_zdotdir {
        Some(dir)
            if !dir.is_empty()
                && canonical_or_abs(Path::new(dir)) != canonical_or_abs(&zdotdir) =>
        {
            to_single_quoted_shell_string(&Path::new(dir).join(name).to_string_lossy())
        }
        _ => format!("$HOME/{name}"),
    };
    for name in [".zshenv", ".zshrc", ".zlogin", ".zlogout"] {
        let t = target_for(name);
        let content = format!(
            "# Auto-generated by Lody for gh wrapper support.\nif [ -f {t} ]; then\n  . {t}\nfi\n"
        );
        write_if_changed(&zdotdir.join(name), &content, 0o644)?;
    }
    let tp = target_for(".zprofile");
    let zprofile = format!(
        "# Auto-generated by Lody for gh wrapper support.\nif [ -f {tp} ]; then\n  . {tp}\nfi\n\nexport PATH={}:\"$PATH\"\n",
        to_single_quoted_shell_string(&shim_dir.to_string_lossy())
    );
    write_if_changed(&zdotdir.join(".zprofile"), &zprofile, 0o644)?;
    Ok(Some(zdotdir))
}

/// Removes `GH_TOKEN`/`GITHUB_TOKEN` only when matching the Lody-managed SHA-256 marker.
pub fn clear_managed_gh_token_env(env: &mut BTreeMap<String, String>) {
    let Some(marker) = env.get(LODY_MANAGED_GH_TOKEN_SHA256_ENV).cloned() else {
        return;
    };
    let mut cleared = false;
    for key in ["GH_TOKEN", "GITHUB_TOKEN"] {
        if let Some(val) = env.get(key)
            && sha256_hex(val) == marker
        {
            env.remove(key);
            cleared = true;
        }
    }
    if cleared {
        env.remove(LODY_MANAGED_GH_TOKEN_SHA256_ENV);
    }
}

pub fn build_credential_helper_value(node_exe: &Path, helper_path: &Path) -> String {
    let node_q = to_single_quoted_shell_string(&node_exe.to_string_lossy());
    let helper_q = to_single_quoted_shell_string(&helper_path.to_string_lossy());
    format!("!exec {node_q} {helper_q}")
}

/// Removes all GitHub credential environment variables (case-insensitive)
/// before handing an environment to a non-owner process.
pub fn clear_github_token_env(env: &mut BTreeMap<String, String>) {
    env.retain(|key, _| {
        let upper = key.to_ascii_uppercase();
        !GITHUB_CREDENTIAL_ENV_KEYS
            .iter()
            .any(|blocked| *blocked == upper)
    });
}

fn clear_lody_credential_env(env: &mut BTreeMap<String, String>) {
    env.retain(|key, _| {
        let upper = key.to_ascii_uppercase();
        !LODY_CREDENTIAL_ENV_KEYS
            .iter()
            .any(|blocked| *blocked == upper)
    });
}

/// Applies non-owner shell isolation matching TS `apps/cli/src/lib/non-owner-shell-env.ts`.
/// Strips host GitHub and Lody credentials, redirects `LODY_DATA_DIR` to a `0o700`
/// isolated directory, prepends the `gh` shim (or failing stub if Node is unavailable),
/// and installs POSIX shell startup files that never source owner dotfiles.
pub fn apply_non_owner_shell_env(
    env: &mut BTreeMap<String, String>,
    data_dir: &Path,
    broker_state_file_path: Option<&Path>,
    node_exe: Option<&Path>,
    real_gh: Option<&Path>,
    host_shell: &GitHubShellEnv,
) -> std::io::Result<PathBuf> {
    clear_github_token_env(env);
    clear_lody_credential_env(env);

    let state_path = broker_state_file_path
        .map(absolute_path)
        .unwrap_or_else(|| unavailable_broker_state_file_path(data_dir));
    let shim_dir = match node_exe {
        Some(node) => ensure_gh_shim_script(data_dir, &state_path, node, real_gh)?,
        None => {
            let dir = gh_shim_host_bin_dir(data_dir, &state_path);
            fs::create_dir_all(&dir)?;
            let stub = "#!/bin/sh\necho '[Lody GitHub] {\"source\":\"gh\",\"stage\":\"failed\",\"code\":\"machine_identity_not_allowed\"}' >&2\nexit 1\n";
            write_if_changed(&dir.join("gh"), stub, 0o755)?;
            dir
        }
    };

    if cfg!(windows) {
        let existing_path = env
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case("PATH"))
            .map(|(_, v)| v.clone());
        env.retain(|k, _| k == "PATH" || !k.eq_ignore_ascii_case("PATH"));
        if let Some(val) = existing_path {
            env.entry("PATH".to_string()).or_insert(val);
        }
    }
    let current_path = env
        .get("PATH")
        .map(String::as_str)
        .or(host_shell.path.as_deref());
    env.insert(
        "PATH".to_string(),
        prepend_shim_dir_to_path(current_path, &shim_dir),
    );

    let isolated_lody_data_dir = shim_dir.join("non-owner-lody-data");
    fs::create_dir_all(&isolated_lody_data_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&isolated_lody_data_dir, fs::Permissions::from_mode(0o700))?;
    }
    env.insert(
        "LODY_DATA_DIR".to_string(),
        isolated_lody_data_dir.to_string_lossy().into_owned(),
    );

    #[cfg(unix)]
    {
        let startup_dir = shim_dir.join("non-owner-shell");
        fs::create_dir_all(&startup_dir)?;
        let bash_env = startup_dir.join("bashenv");
        let unset_keys = GITHUB_CREDENTIAL_ENV_KEYS
            .iter()
            .chain(LODY_CREDENTIAL_ENV_KEYS.iter())
            .copied()
            .collect::<Vec<_>>()
            .join(" ");
        let source = format!(
            "# Auto-generated by Lody for non-owner sessions.\nunset {unset_keys}\nexport LODY_DATA_DIR={}\nexport BASH_ENV={}\nexport ZDOTDIR={}\nexport PATH={}:\"$PATH\"\n",
            to_single_quoted_shell_string(&isolated_lody_data_dir.to_string_lossy()),
            to_single_quoted_shell_string(&bash_env.to_string_lossy()),
            to_single_quoted_shell_string(&startup_dir.to_string_lossy()),
            to_single_quoted_shell_string(&shim_dir.to_string_lossy()),
        );
        for filename in [
            "bashenv",
            ".zshenv",
            ".zprofile",
            ".zshrc",
            ".zlogin",
            ".zlogout",
        ] {
            write_if_changed(&startup_dir.join(filename), &source, 0o644)?;
        }
        env.insert(
            "BASH_ENV".to_string(),
            bash_env.to_string_lossy().into_owned(),
        );
        env.insert(
            "ZDOTDIR".to_string(),
            startup_dir.to_string_lossy().into_owned(),
        );
    }

    Ok(shim_dir)
}

/// Prepared managed GitHub broker/shim overlay (or non-owner shell isolation)
/// attached to one ACP agent spawn.
#[derive(Clone)]
pub struct GithubSessionEnvLaunch {
    pub data_dir: PathBuf,
    pub node_exe: Option<PathBuf>,
    pub real_gh: Option<PathBuf>,
    pub lease: Option<std::sync::Arc<crate::git_credential_broker::GitCredentialLease>>,
    pub github_repo: Option<String>,
    pub non_owner_isolation: bool,
    pub bound_owner_user_id: Option<String>,
}

impl GithubSessionEnvLaunch {
    pub fn apply(&self, env: &mut BTreeMap<String, String>) -> std::io::Result<()> {
        let host_shell = GitHubShellEnv::from_process();
        if let (Some(node_exe), Some(lease)) = (&self.node_exe, &self.lease) {
            apply_github_session_env(
                env,
                &self.data_dir,
                node_exe,
                &lease.broker_url,
                &lease.broker_token,
                &lease.state_file_path,
                &lease.context_token,
                &lease.context_file_path,
                self.github_repo.as_deref(),
                &host_shell,
            );
        }
        if self.non_owner_isolation {
            let state_path = self.lease.as_ref().map(|l| l.state_file_path.as_path());
            apply_non_owner_shell_env(
                env,
                &self.data_dir,
                state_path,
                self.node_exe.as_deref(),
                self.real_gh.as_deref(),
                &host_shell,
            )?;
        }
        Ok(())
    }
}

/// Applies the managed GitHub broker, `gh` shim, SSH-to-HTTPS normalisation, and LFS
/// credential helper overlay to a session environment map.
#[allow(clippy::too_many_arguments)]
pub fn apply_github_session_env(
    env: &mut BTreeMap<String, String>,
    data_dir: &Path,
    node_exe: &Path,
    broker_url: &str,
    broker_token: &str,
    state_file_path: &Path,
    context_token: &str,
    context_file_path: &Path,
    github_repo: Option<&str>,
    host_shell: &GitHubShellEnv,
) {
    clear_managed_gh_token_env(env);
    let shim_dir = gh_shim_host_bin_dir(data_dir, state_file_path);
    let helper_path = credential_helper_path(data_dir, state_file_path);
    let helper_value = build_credential_helper_value(node_exe, &helper_path);

    let current_path = env
        .get("PATH")
        .map(String::as_str)
        .or(host_shell.path.as_deref());
    env.insert(
        "PATH".to_string(),
        prepend_shim_dir_to_path(current_path, &shim_dir),
    );

    #[cfg(unix)]
    {
        let inherit_bash = env
            .get("BASH_ENV")
            .map(String::as_str)
            .or(host_shell.bash_env.as_deref());
        if let Ok(bash_env) = ensure_lody_bash_env(&shim_dir, inherit_bash) {
            env.insert(
                "BASH_ENV".to_string(),
                bash_env.to_string_lossy().into_owned(),
            );
        }
    }
    #[cfg(target_os = "macos")]
    {
        let inherit_zdot = env
            .get("ZDOTDIR")
            .map(String::as_str)
            .or(host_shell.zdotdir.as_deref());
        if let Ok(Some(zdotdir)) = ensure_lody_zdotdir(&shim_dir, inherit_zdot) {
            env.insert(
                "ZDOTDIR".to_string(),
                zdotdir.to_string_lossy().into_owned(),
            );
        }
    }

    // Preserve only the caller's original GIT_CONFIG_* entries so native adapters
    // can strip Lody's SSH normalisation without losing caller config.
    if !env.contains_key(LODY_GIT_LOCAL_CONFIG_ENV) {
        let mut local_cfg = BTreeMap::new();
        for (k, v) in &host_shell.git_config_entries {
            local_cfg.insert(k.clone(), v.clone());
        }
        for (k, v) in env.iter() {
            if lody_env::is_git_config_env_key(k) {
                local_cfg.insert(k.clone(), v.clone());
            }
        }
        if let Ok(encoded) = serde_json::to_string(&local_cfg) {
            env.insert(LODY_GIT_LOCAL_CONFIG_ENV.to_string(), encoded);
        }
    }
    let saved_local: BTreeMap<String, String> = env
        .get(LODY_GIT_LOCAL_CONFIG_ENV)
        .and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default();
    env.retain(|k, _| !lody_env::is_git_config_env_key(k));
    env.extend(saved_local);

    let entries = vec![
        (
            "url.https://github.com/.insteadOf".to_string(),
            "git@github.com:".to_string(),
        ),
        (
            "url.https://github.com/.insteadOf".to_string(),
            "ssh://git@github.com/".to_string(),
        ),
        (
            "url.https://github.com/.insteadOf".to_string(),
            "ssh://git@github.com:22/".to_string(),
        ),
        (
            "url.https://github.com:443/.insteadOf".to_string(),
            "ssh://git@ssh.github.com:443/".to_string(),
        ),
        (
            "credential.https://github.com.helper".to_string(),
            String::new(),
        ),
        (
            "credential.https://github.com.helper".to_string(),
            helper_value.clone(),
        ),
        (
            "credential.https://github.com.useHttpPath".to_string(),
            "true".to_string(),
        ),
        (
            "credential.https://www.github.com.helper".to_string(),
            String::new(),
        ),
        (
            "credential.https://www.github.com.helper".to_string(),
            helper_value,
        ),
        (
            "credential.https://www.github.com.useHttpPath".to_string(),
            "true".to_string(),
        ),
    ];
    let overlay = lody_env::append_git_config_env_overlay(env, &entries);
    env.extend(overlay);

    env.insert(
        "GIT_EXEC_PATH".to_string(),
        shim_dir.to_string_lossy().into_owned(),
    );
    env.insert(
        LODY_GIT_CRED_BROKER_URL_ENV.to_string(),
        broker_url.to_string(),
    );
    env.insert(
        LODY_GIT_CRED_BROKER_TOKEN_ENV.to_string(),
        broker_token.to_string(),
    );
    env.insert(
        LODY_GIT_CRED_BROKER_STATE_FILE_ENV.to_string(),
        state_file_path.to_string_lossy().into_owned(),
    );
    env.insert(
        LODY_GIT_CRED_CONTEXT_TOKEN_ENV.to_string(),
        context_token.to_string(),
    );
    env.insert(
        LODY_GIT_CRED_CONTEXT_FILE_ENV.to_string(),
        context_file_path.to_string_lossy().into_owned(),
    );
    if let Some(repo) = github_repo.map(str::trim).filter(|s| !s.is_empty()) {
        env.insert(LODY_GITHUB_REPO_FULL_NAME_ENV.to_string(), repo.to_string());
    }
    env.insert("GIT_TERMINAL_PROMPT".to_string(), "0".to_string());
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;

    #[cfg(unix)]
    trait OutputWhenReady {
        fn output_when_ready(&mut self) -> std::process::Output;
    }

    #[cfg(unix)]
    impl OutputWhenReady for Command {
        /// Another test that forks while a script is being written briefly holds it open for writing.
        #[expect(
            clippy::disallowed_methods,
            reason = "bounds a real wait for another process to release the script"
        )]
        fn output_when_ready(&mut self) -> std::process::Output {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
            loop {
                match self.output() {
                    Err(err) if err.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                        assert!(
                            std::time::Instant::now() < deadline,
                            "script stayed ExecutableFileBusy past 2s: {self:?}"
                        );
                        std::thread::yield_now();
                    }
                    result => return result.unwrap(),
                }
            }
        }
    }

    #[cfg(unix)]
    async fn read_test_http_request(stream: &mut tokio::net::TcpStream) -> String {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
        let mut reader = BufReader::new(stream);
        let mut head = String::new();
        while reader.read_line(&mut head).await.unwrap_or(0) > 0 && !head.ends_with("\r\n\r\n") {}
        let content_length = head
            .lines()
            .find_map(|line| {
                let (key, value) = line.split_once(':')?;
                key.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())?
            })
            .unwrap_or(0);
        let mut body = vec![0u8; content_length];
        drop(reader.read_exact(&mut body).await);
        format!("{head}{}", String::from_utf8_lossy(&body))
    }

    #[test]
    fn encode_uri_component_matches_js_and_paths_match_ts_layout() {
        assert_eq!(
            encode_uri_component("ws:a/b c!~*'()"),
            "ws%3Aa%2Fb%20c!~*'()"
        );
        let data = Path::new("/tmp/lody-data");
        assert_eq!(
            broker_state_file_path_for_workspace(data, "ws/1"),
            PathBuf::from("/tmp/lody-data/broker-ws%2F1.json")
        );
        assert_eq!(
            gh_shim_session_bin_root(data),
            PathBuf::from("/tmp/lody-data/gh-session-bin")
        );
        let state = broker_state_file_path_for_workspace(data, "ws_1");
        let shim = gh_shim_host_bin_dir(data, &state);
        assert_eq!(
            shim.parent(),
            Some(gh_shim_session_bin_root(data).as_path())
        );
        assert_eq!(shim.file_name().unwrap().to_string_lossy().len(), 16);
    }

    #[cfg(unix)]
    #[test]
    fn private_credential_and_context_files_enforce_ts_permissions_and_exclusive_create() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let state = tmp.path().join("broker-ws1.json");
        write_private_credential_file(
            &state,
            "{\"url\":\"http://127.0.0.1:1\",\"port\":1,\"token\":\"t\"}",
        )
        .unwrap();
        assert_eq!(
            fs::metadata(&state).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let ctx = pinned_context_file_path(&state, "ctx-abc");
        write_exclusive_context_file(&ctx, "{\"version\":1}").unwrap();
        assert_eq!(
            fs::metadata(&ctx).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(ctx.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert!(write_exclusive_context_file(&ctx, "{\"version\":1}").is_err());
    }

    #[test]
    fn clear_managed_gh_token_env_only_removes_matching_fingerprint() {
        let managed_tok = "synth_managed_token_123";
        let mut env = BTreeMap::from([
            ("GH_TOKEN".to_string(), managed_tok.to_string()),
            ("GITHUB_TOKEN".to_string(), "user_explicit_tok".to_string()),
            (
                LODY_MANAGED_GH_TOKEN_SHA256_ENV.to_string(),
                sha256_hex(managed_tok),
            ),
        ]);
        clear_managed_gh_token_env(&mut env);
        assert!(!env.contains_key("GH_TOKEN"));
        assert_eq!(
            env.get("GITHUB_TOKEN").map(String::as_str),
            Some("user_explicit_tok")
        );
        assert!(!env.contains_key(LODY_MANAGED_GH_TOKEN_SHA256_ENV));
    }

    #[test]
    fn github_session_env_normalises_ssh_and_preserves_caller_git_config() {
        let tmp = tempfile::tempdir().unwrap();
        let state = broker_state_file_path_for_workspace(tmp.path(), "ws1");
        let ctx = pinned_context_file_path(&state, "tok1");
        let mut env = BTreeMap::from([
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("GIT_CONFIG_COUNT".to_string(), "1".to_string()),
            ("GIT_CONFIG_KEY_0".to_string(), "core.autocrlf".to_string()),
            ("GIT_CONFIG_VALUE_0".to_string(), "input".to_string()),
        ]);
        apply_github_session_env(
            &mut env,
            tmp.path(),
            Path::new("/usr/bin/node"),
            "http://127.0.0.1:4321",
            "synth_broker_bearer",
            &state,
            "tok1",
            &ctx,
            Some("org/repo"),
            &GitHubShellEnv::default(),
        );
        let shim_dir = gh_shim_host_bin_dir(tmp.path(), &state);
        assert!(env["PATH"].starts_with(&shim_dir.to_string_lossy().into_owned()));
        assert_eq!(
            env.get("GIT_EXEC_PATH").map(String::as_str),
            Some(shim_dir.to_string_lossy().as_ref())
        );
        assert_eq!(
            env.get("GIT_TERMINAL_PROMPT").map(String::as_str),
            Some("0")
        );
        assert_eq!(
            env.get(LODY_GITHUB_REPO_FULL_NAME_ENV).map(String::as_str),
            Some("org/repo")
        );
        let saved: BTreeMap<String, String> =
            serde_json::from_str(&env[LODY_GIT_LOCAL_CONFIG_ENV]).unwrap();
        assert_eq!(
            saved.get("GIT_CONFIG_KEY_0").map(String::as_str),
            Some("core.autocrlf")
        );
        let count: usize = env["GIT_CONFIG_COUNT"].parse().unwrap();
        assert_eq!(count, 11);
        let keys: Vec<&str> = (0..count)
            .map(|i| env[&format!("GIT_CONFIG_KEY_{i}")].as_str())
            .collect();
        assert!(keys.contains(&"url.https://github.com/.insteadOf"));
        assert!(keys.contains(&"credential.https://github.com.helper"));
        assert!(keys.contains(&"credential.https://github.com.useHttpPath"));
    }

    #[test]
    fn clear_github_token_env_is_case_insensitive_and_keeps_unrelated_vars() {
        let mut env = BTreeMap::from([
            ("GH_TOKEN".to_string(), "tok1".to_string()),
            ("github_token".to_string(), "tok2".to_string()),
            ("Gh_Enterprise_Token".to_string(), "tok3".to_string()),
            ("GITHUB_ENTERPRISE_TOKEN".to_string(), "tok4".to_string()),
            (
                LODY_MANAGED_GH_TOKEN_SHA256_ENV.to_string(),
                "deadbeef".to_string(),
            ),
            ("UNRELATED".to_string(), "keep".to_string()),
        ]);
        clear_github_token_env(&mut env);
        assert_eq!(env.len(), 1);
        assert_eq!(env.get("UNRELATED").map(String::as_str), Some("keep"));
    }

    #[cfg(unix)]
    #[test]
    fn non_owner_shell_env_strips_credentials_isolates_data_dir_and_blocks_owner_dotfiles() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let owner_home = tmp.path().join("owner-home");
        fs::create_dir_all(&owner_home).unwrap();
        fs::write(
            owner_home.join(".zshenv"),
            "export GH_TOKEN=owner_dotfile_secret\n",
        )
        .unwrap();

        let mut env = BTreeMap::from([
            (
                "HOME".to_string(),
                owner_home.to_string_lossy().into_owned(),
            ),
            ("PATH".to_string(), "/usr/bin:/bin".to_string()),
            ("GH_TOKEN".to_string(), "owner_gh_tok".to_string()),
            ("GITHUB_TOKEN".to_string(), "owner_github_tok".to_string()),
            ("LODY_TOKEN".to_string(), "owner_lody_tok".to_string()),
            ("LODY_CLI_TOKEN".to_string(), "owner_cli_tok".to_string()),
            ("LODY_API_KEY".to_string(), "owner_api_key".to_string()),
            ("LODY_CONFIG_DIR".to_string(), "/owner/cfg".to_string()),
        ]);
        let shim_dir = apply_non_owner_shell_env(
            &mut env,
            tmp.path(),
            None,
            None,
            None,
            &GitHubShellEnv::default(),
        )
        .unwrap();

        assert_eq!(
            shim_dir.parent(),
            Some(gh_shim_session_bin_root(tmp.path()).as_path())
        );
        // Never falls back to shared ambient broker.json.
        assert_ne!(
            shim_dir,
            gh_shim_host_bin_dir(tmp.path(), &broker_state_file_path(tmp.path()))
        );
        assert_eq!(
            shim_dir,
            gh_shim_host_bin_dir(tmp.path(), &unavailable_broker_state_file_path(tmp.path()))
        );

        for k in [
            "GH_TOKEN",
            "GITHUB_TOKEN",
            "LODY_TOKEN",
            "LODY_CLI_TOKEN",
            "LODY_API_KEY",
            "LODY_CONFIG_DIR",
        ] {
            assert!(!env.contains_key(k), "{k} must be stripped");
        }
        let isolated_data = PathBuf::from(&env["LODY_DATA_DIR"]);
        assert_eq!(isolated_data, shim_dir.join("non-owner-lody-data"));
        assert_eq!(
            fs::metadata(&isolated_data).unwrap().permissions().mode() & 0o777,
            0o700
        );

        let startup_dir = PathBuf::from(&env["ZDOTDIR"]);
        for name in [
            "bashenv",
            ".zshenv",
            ".zprofile",
            ".zshrc",
            ".zlogin",
            ".zlogout",
        ] {
            let content = fs::read_to_string(startup_dir.join(name)).unwrap();
            assert!(content.contains("unset GH_TOKEN"));
            assert!(content.contains("LODY_TOKEN"));
            assert!(!content.contains("$HOME"));
            assert!(!content.contains("owner-home"));
        }

        // Stub `gh` blocks fallback to any host `gh` login when Node is absent.
        let stub_out = Command::new(shim_dir.join("gh"))
            .arg("auth")
            .arg("token")
            .output_when_ready();
        assert!(!stub_out.status.success());
        assert!(String::from_utf8_lossy(&stub_out.stderr).contains("machine_identity_not_allowed"));

        // Sourcing bashenv clears any token re-injected into the child shell env.
        let sh_out = Command::new("/bin/sh")
            .args([
                "-c",
                ". \"$BASH_ENV\"; printf 'GH=%s|LODY=%s|DATA=%s' \"$GH_TOKEN\" \"$LODY_TOKEN\" \"$LODY_DATA_DIR\"",
            ])
            .env("BASH_ENV", &env["BASH_ENV"])
            .env("GH_TOKEN", "reinjected_gh")
            .env("LODY_TOKEN", "reinjected_lody")
            .output_when_ready();
        assert!(sh_out.status.success());
        let stdout = String::from_utf8_lossy(&sh_out.stdout);
        assert!(stdout.starts_with("GH=|LODY=|DATA="));
        assert!(stdout.contains(&isolated_data.to_string_lossy().into_owned()));
    }

    #[test]
    fn non_owner_launch_apply_fails_closed_on_isolation_io_error() {
        let tmp = tempfile::tempdir().unwrap();
        // Place a regular file where `gh-session-bin` directory must be created so isolation fails.
        fs::write(tmp.path().join("gh-session-bin"), "not-a-directory").unwrap();
        let launch = GithubSessionEnvLaunch {
            data_dir: tmp.path().to_path_buf(),
            node_exe: None,
            real_gh: None,
            lease: None,
            github_repo: None,
            non_owner_isolation: true,
            bound_owner_user_id: Some("other_user".to_string()),
        };
        let mut env = BTreeMap::new();
        assert!(
            launch.apply(&mut env).is_err(),
            "non-owner isolation I/O failure must fail the launch instead of being ignored"
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_transport_fails_when_git_missing_or_exec_path_fails() {
        let path_env = lody_env::GitHubShellEnv::from_process().path;
        let tmp = tempfile::tempdir().unwrap();
        let Some(node_exe) =
            resolve_executable_in_path("node", path_env.as_deref(), tmp.path(), None)
        else {
            return;
        };
        let state = broker_state_file_path_for_workspace(tmp.path(), "ws_no_git");
        assert!(
            ensure_gh_shim_and_git_transport(tmp.path(), &state, &node_exe, None, None).is_err(),
            "missing real_git must return Err instead of pointing GIT_EXEC_PATH at an unusable dir"
        );
        let bad_git = tmp.path().join("bad-git");
        fs::write(&bad_git, "#!/bin/sh\nexit 1\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&bad_git, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(
            ensure_gh_shim_and_git_transport(tmp.path(), &state, &node_exe, None, Some(&bad_git))
                .is_err(),
            "failing `git --exec-path` must return Err"
        );
    }

    #[cfg(unix)]
    #[test]
    fn ensure_transport_replaces_dangling_exec_path_symlinks() {
        let path_env = lody_env::GitHubShellEnv::from_process().path;
        let tmp = tempfile::tempdir().unwrap();
        let Some(node_exe) =
            resolve_executable_in_path("node", path_env.as_deref(), tmp.path(), None)
        else {
            return;
        };
        let exec_dir = tmp.path().join("fake-exec-path");
        fs::create_dir_all(&exec_dir).unwrap();
        let sub = exec_dir.join("git-submodule");
        fs::write(&sub, "#!/bin/sh\nexit 0\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&sub, fs::Permissions::from_mode(0o755)).unwrap();

        let fake_git = tmp.path().join("fake-git");
        fs::write(
            &fake_git,
            format!(
                "#!/bin/sh\nif [ \"$1\" = \"--exec-path\" ]; then echo '{}'; exit 0; fi\nexit 0\n",
                exec_dir.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&fake_git, fs::Permissions::from_mode(0o755)).unwrap();

        let state = broker_state_file_path_for_workspace(tmp.path(), "ws_stale_link");
        let shim_dir = gh_shim_host_bin_dir(tmp.path(), &state);
        fs::create_dir_all(&shim_dir).unwrap();
        let stale_link = shim_dir.join("git-submodule");
        std::os::unix::fs::symlink(
            tmp.path().join("deleted-old-git/git-submodule"),
            &stale_link,
        )
        .unwrap();
        assert!(!stale_link.exists(), "precondition: symlink is dangling");
        assert!(
            Command::new(&fake_git)
                .arg("--exec-path")
                .output_when_ready()
                .status
                .success()
        );

        ensure_gh_shim_and_git_transport(tmp.path(), &state, &node_exe, None, Some(&fake_git))
            .unwrap();
        assert_eq!(
            fs::read_link(&stale_link).unwrap(),
            sub,
            "dangling symlink must be replaced with the current git exec-path target"
        );
    }

    #[cfg(unix)]
    #[test]
    fn git_remote_https_falls_back_to_native_ssh_including_port_443() {
        let path_env = lody_env::GitHubShellEnv::from_process().path;
        let tmp = tempfile::tempdir().unwrap();
        let Some(node_exe) =
            resolve_executable_in_path("node", path_env.as_deref(), tmp.path(), None)
        else {
            return;
        };
        let exec_dir = tmp.path().join("fake-exec-ssh");
        fs::create_dir_all(&exec_dir).unwrap();
        let log_file = tmp.path().join("git-calls.log");
        let fake_git = tmp.path().join("fake-git");
        fs::write(
            &fake_git,
            format!(
                "#!/bin/sh\nif [ \"$1\" = \"--exec-path\" ]; then echo '{}'; exit 0; fi\nif [ \"$1\" = \"config\" ]; then exit 1; fi\nif [ \"$1\" = \"credential\" ]; then cat > /dev/null; exit 0; fi\nprintf '%s\\n' \"$* | SSH=$GIT_SSH_COMMAND\" >> '{}'\nif [ \"$1\" = \"ls-remote\" ]; then exit 0; fi\nif [ \"$1\" = \"remote-ext\" ]; then exit 0; fi\nexit 1\n",
                exec_dir.display(),
                log_file.display()
            ),
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&fake_git, fs::Permissions::from_mode(0o755)).unwrap();
        fs::copy(&fake_git, exec_dir.join("git")).unwrap();
        assert!(
            Command::new(&fake_git)
                .arg("--exec-path")
                .output_when_ready()
                .status
                .success()
        );

        let state = broker_state_file_path_for_workspace(tmp.path(), "ws_ssh");
        write_private_credential_file(
            &state,
            "{\"url\":\"http://127.0.0.1:1\",\"port\":1,\"token\":\"synth_tok\"}",
        )
        .unwrap();
        let ctx = pinned_context_file_path(&state, "ctx_ssh");
        write_exclusive_context_file(
            &ctx,
            "{\"version\":1,\"contextToken\":\"ctx_ssh\",\"allowLocalAuth\":true,\"nativeRepositories\":[]}",
        )
        .unwrap();

        let shim_dir =
            ensure_gh_shim_and_git_transport(tmp.path(), &state, &node_exe, None, Some(&fake_git))
                .unwrap();
        let out = Command::new(shim_dir.join("git-remote-https"))
            .args(["origin", "https://github.com:443/org/repo.git"])
            .env("LODY_GIT_CRED_BROKER_STATE_FILE", &state)
            .env("LODY_GIT_CRED_CONTEXT_FILE", &ctx)
            .env("LODY_GIT_CRED_CONTEXT_TOKEN", "ctx_ssh")
            .env("LODY_GIT_OPERATION", "write")
            .output_when_ready();
        assert!(
            out.status.success(),
            "ssh fallback must succeed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let logged = fs::read_to_string(&log_file).unwrap();
        assert!(logged.contains(
            "ls-remote --upload-pack=git-receive-pack ssh://git@ssh.github.com:443/org/repo.git"
        ));
        assert!(logged.contains("remote-ext origin"));
        assert!(logged.contains("-p 443"));
    }

    #[cfg(unix)]
    #[test]
    fn gh_shim_retries_single_write_with_local_auth_on_integration_permission_denied() {
        let path_env = lody_env::GitHubShellEnv::from_process().path;
        let tmp = tempfile::tempdir().unwrap();
        let Some(node_exe) =
            resolve_executable_in_path("node", path_env.as_deref(), tmp.path(), None)
        else {
            return;
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let (url, server) = rt.block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = tokio::spawn(async move {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                loop {
                    let Ok((mut s, _)) = listener.accept().await else {
                        break;
                    };
                    let mut buf = [0u8; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let body = if req.contains("\"source\":\"personal\"") {
                        "{\"available\":true,\"token\":\"synth_personal_tok\",\"tokenSource\":\"personal\"}"
                    } else {
                        "{\"available\":false,\"reason\":\"unavailable\"}"
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(s.write_all(resp.as_bytes()).await);
                }
            });
            (format!("http://127.0.0.1:{}", addr.port()), handle)
        });

        let fake_gh = tmp.path().join("fake-gh");
        let log_file = tmp.path().join("gh-calls.log");
        write_file_atomic(
            &fake_gh,
            &format!(
                "#!/bin/sh\nif [ \"$1\" = \"auth\" ] && [ \"$2\" = \"token\" ]; then echo 'synth_local_tok'; exit 0; fi\necho \"$1 $2 token=$GH_TOKEN\" >> '{}'\nif [ \"$GH_TOKEN\" = \"synth_personal_tok\" ]; then echo 'HTTP 403: Resource not accessible by integration' >&2; exit 1; fi\nif [ \"$GH_TOKEN\" = \"synth_local_tok\" ]; then echo 'ok-local'; exit 0; fi\nexit 1\n",
                log_file.display()
            ),
            0o755,
        )
        .unwrap();

        let state = broker_state_file_path_for_workspace(tmp.path(), "ws_gh_retry");
        write_private_credential_file(
            &state,
            &format!("{{\"url\":\"{url}\",\"port\":1,\"token\":\"synth_bearer\"}}"),
        )
        .unwrap();
        let ctx = pinned_context_file_path(&state, "ctx_gh_retry");
        write_exclusive_context_file(
            &ctx,
            "{\"version\":1,\"contextToken\":\"ctx_gh_retry\",\"allowLocalAuth\":true,\"nativeRepositories\":[]}",
        )
        .unwrap();

        let shim_dir = gh_shim_host_bin_dir(tmp.path(), &state);
        fs::create_dir_all(&shim_dir).unwrap();
        write_if_changed(
            &shim_dir.join("gh"),
            &build_gh_shim_source(&node_exe, Some(&fake_gh), &state),
            0o755,
        )
        .unwrap();

        let out = Command::new(shim_dir.join("gh"))
            .args([
                "issue", "create", "-R", "org/repo", "--title", "hi", "--body", "b",
            ])
            .env("LODY_GIT_CRED_BROKER_STATE_FILE", &state)
            .env("LODY_GIT_CRED_CONTEXT_FILE", &ctx)
            .env("LODY_GIT_CRED_CONTEXT_TOKEN", "ctx_gh_retry")
            .output_when_ready();
        assert!(
            out.status.success(),
            "single-write command must retry with local gh on integration denial: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let logged = fs::read_to_string(&log_file).unwrap();
        assert!(logged.contains("synth_personal_tok"));
        assert!(logged.contains("synth_local_tok"));
        server.abort();
    }

    #[cfg(unix)]
    #[test]
    fn gh_shim_rejects_cached_personal_token_on_401_and_prints_local_hint() {
        use std::sync::{Arc, Mutex};
        let path_env = lody_env::GitHubShellEnv::from_process().path;
        let tmp = tempfile::tempdir().unwrap();
        let Some(node_exe) =
            resolve_executable_in_path("node", path_env.as_deref(), tmp.path(), None)
        else {
            return;
        };
        let rt = tokio::runtime::Runtime::new().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let server_requests = Arc::clone(&requests);
        let (url, server) = rt.block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let handle = tokio::spawn(async move {
                use tokio::io::AsyncWriteExt;
                loop {
                    let Ok((mut s, _)) = listener.accept().await else {
                        break;
                    };
                    let req = read_test_http_request(&mut s).await;
                    server_requests.lock().unwrap().push(req.clone());
                    let body = if req.contains("/github-token/reject") {
                        "{\"ok\":true}"
                    } else if req.contains("\"source\":\"personal\"") {
                        "{\"available\":true,\"token\":\"synth_personal_tok\",\"tokenSource\":\"personal\"}"
                    } else {
                        "{\"available\":false,\"reason\":\"unavailable\"}"
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    drop(s.write_all(resp.as_bytes()).await);
                }
            });
            (format!("http://127.0.0.1:{}", addr.port()), handle)
        });

        let fake_gh = tmp.path().join("fake-gh");
        write_file_atomic(
            &fake_gh,
            "#!/bin/sh\nif [ \"$1\" = \"auth\" ] && [ \"$2\" = \"token\" ]; then echo 'synth_local_tok'; exit 0; fi\nif [ \"$GH_TOKEN\" = \"synth_personal_tok\" ]; then echo \"$FAKE_GH_401_STDERR\" >&2; exit 1; fi\nif [ \"$GH_TOKEN\" = \"synth_local_tok\" ]; then echo 'ok-local'; exit 0; fi\nexit 1\n",
            0o755,
        )
        .unwrap();

        let state = broker_state_file_path_for_workspace(tmp.path(), "ws_gh_401");
        write_private_credential_file(
            &state,
            &format!("{{\"url\":\"{url}\",\"port\":1,\"token\":\"synth_bearer\"}}"),
        )
        .unwrap();
        let ctx = pinned_context_file_path(&state, "ctx_gh_401");
        write_exclusive_context_file(
            &ctx,
            "{\"version\":1,\"contextToken\":\"ctx_gh_401\",\"allowLocalAuth\":true,\"nativeRepositories\":[]}",
        )
        .unwrap();

        let shim_dir = gh_shim_host_bin_dir(tmp.path(), &state);
        fs::create_dir_all(&shim_dir).unwrap();
        write_if_changed(
            &shim_dir.join("gh"),
            &build_gh_shim_source(&node_exe, Some(&fake_gh), &state),
            0o755,
        )
        .unwrap();

        for stderr in [
            "non-200 OK status code: 401 Unauthorized body: {\"message\":\"Bad credentials\"}",
            "HTTP 401: Bad credentials (https://api.github.com/graphql)",
        ] {
            requests.lock().unwrap().clear();
            let out = Command::new(shim_dir.join("gh"))
                .args(["pr", "merge", "1", "-R", "org/repo"])
                .env("LODY_GIT_CRED_BROKER_STATE_FILE", &state)
                .env("LODY_GIT_CRED_CONTEXT_FILE", &ctx)
                .env("LODY_GIT_CRED_CONTEXT_TOKEN", "ctx_gh_401")
                .env("FAKE_GH_401_STDERR", stderr)
                .output_when_ready();
            assert!(
                !out.status.success(),
                "a failed merge must keep its exit status"
            );
            let stderr_out = String::from_utf8_lossy(&out.stderr);
            assert!(stderr_out.contains("LODY_GITHUB_AUTH=local gh"));
            let recorded = requests.lock().unwrap().clone();
            let reject = recorded
                .iter()
                .find(|req| req.starts_with("POST /github-token/reject "))
                .expect("reject must be called before exiting");
            assert!(reject.contains("\"invalidatedToken\":\"synth_personal_tok\""));
            assert!(reject.contains("\"contextToken\":\"ctx_gh_401\""));
            assert!(!stderr_out.contains("synth_personal_tok"));
        }
        server.abort();
    }

    #[cfg(unix)]
    #[test]
    fn resolve_github_tooling_uses_login_shell_path_and_bundled_node() {
        let tmp = tempfile::tempdir().unwrap();
        let login_bin = tmp.path().join("login-bin");
        fs::create_dir_all(&login_bin).unwrap();
        for name in ["gh", "git"] {
            write_file_atomic(&login_bin.join(name), "#!/bin/sh\nexit 0\n", 0o755).unwrap();
        }
        let bundled = tmp.path().join("bundled-node");
        write_file_atomic(&bundled, "#!/bin/sh\nexit 0\n", 0o755).unwrap();

        let bare_dir = tmp.path().join("bare-bin");
        fs::create_dir_all(&bare_dir).unwrap();
        let tooling = resolve_github_tooling(
            tmp.path(),
            Some(&bare_dir.to_string_lossy()),
            Some(&login_bin.to_string_lossy()),
            Some(&bundled),
        );
        assert_eq!(tooling.node_exe.as_deref(), Some(bundled.as_path()));
        assert_eq!(tooling.real_gh, Some(login_bin.join("gh")));
        assert_eq!(tooling.real_git, Some(login_bin.join("git")));
    }

    #[cfg(unix)]
    #[test]
    fn git_remote_https_reads_local_http_extra_header_token() {
        let path_env = lody_env::GitHubShellEnv::from_process().path;
        let tmp = tempfile::tempdir().unwrap();
        let Some(node_exe) =
            resolve_executable_in_path("node", path_env.as_deref(), tmp.path(), None)
        else {
            return;
        };
        let exec_dir = tmp.path().join("fake-exec-hdr");
        fs::create_dir_all(&exec_dir).unwrap();
        let log_file = tmp.path().join("hdr-calls.log");
        // Basic base64("x-access-token:synth_hdr_tok") == "eC1hY2Nlc3MtdG9rZW46c3ludGhfaGRyX3Rvaw=="
        let fake_git = tmp.path().join("fake-git-hdr");
        write_file_atomic(
            &fake_git,
            &format!(
                "#!/bin/sh\nif [ \"$1\" = \"--exec-path\" ]; then echo '{}'; exit 0; fi\nif [ \"$1\" = \"config\" ] && [ \"$2\" = \"--get-urlmatch\" ]; then echo 'Authorization: Basic eC1hY2Nlc3MtdG9rZW46c3ludGhfaGRyX3Rvaw=='; exit 0; fi\nif [ \"$1\" = \"remote-https\" ]; then echo \"$* PARAMS=$GIT_CONFIG_PARAMETERS\" >> '{}'; cat >/dev/null; exit 0; fi\nexit 1\n",
                exec_dir.display(),
                log_file.display()
            ),
            0o755,
        )
        .unwrap();
        fs::copy(&fake_git, exec_dir.join("git")).unwrap();
        assert!(
            Command::new(&fake_git)
                .arg("--exec-path")
                .output_when_ready()
                .status
                .success()
        );

        let state = broker_state_file_path_for_workspace(tmp.path(), "ws_hdr");
        write_private_credential_file(
            &state,
            "{\"url\":\"http://127.0.0.1:1\",\"port\":1,\"token\":\"synth_tok\"}",
        )
        .unwrap();
        let ctx = pinned_context_file_path(&state, "ctx_hdr");
        write_exclusive_context_file(
            &ctx,
            "{\"version\":1,\"contextToken\":\"ctx_hdr\",\"allowLocalAuth\":true,\"nativeRepositories\":[]}",
        )
        .unwrap();

        let shim_dir =
            ensure_gh_shim_and_git_transport(tmp.path(), &state, &node_exe, None, Some(&fake_git))
                .unwrap();
        let out = Command::new(shim_dir.join("git-remote-https"))
            .args(["origin", "https://github.com/org/repo.git"])
            .env("LODY_GIT_CRED_BROKER_STATE_FILE", &state)
            .env("LODY_GIT_CRED_CONTEXT_FILE", &ctx)
            .env("LODY_GIT_CRED_CONTEXT_TOKEN", "ctx_hdr")
            .env("LODY_GIT_OPERATION", "read")
            .output_when_ready();
        assert!(
            out.status.success(),
            "local extraHeader fallback must succeed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let logged = fs::read_to_string(&log_file).unwrap();
        assert!(logged.contains("eC1hY2Nlc3MtdG9rZW46c3ludGhfaGRyX3Rvaw=="));
    }
}
