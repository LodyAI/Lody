//! On-disk storage primitives for managed agent account profiles.
//!
//! Strictly matches `apps/cli/src/agent/profile-storage.ts` so TypeScript and Rust
//! daemons share the exact same `<LodyDataDir>/agent-profiles/` and
//! `<LodyDataDir>/codex-profiles/` layouts, owner hashes, binding markers, and
//! canonical `CLAUDE_CONFIG_DIR` paths.

use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProfileOwner {
    pub workspace_id: String,
    pub machine_id: String,
    pub config_id: String,
}

/// Computes `sha256(JSON.stringify([workspaceId, machineId, configId]))` hex,
/// byte-for-byte identical to TS `ownerIdentity()` in `profile-storage.ts`.
pub fn owner_identity(owner: &ProfileOwner) -> String {
    let payload = serde_json::to_string(&[
        owner.workspace_id.as_str(),
        owner.machine_id.as_str(),
        owner.config_id.as_str(),
    ])
    .unwrap_or_default();
    hex::encode(Sha256::digest(payload.as_bytes()))
}

pub fn path_exists_no_follow(target: &Path) -> PortResult<bool> {
    match fs::symlink_metadata(target) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(err) => Err(PortError::new(
            PortErrorKind::Internal,
            format!("stat failed for {}: {err}", target.display()),
        )),
    }
}

fn create_private_dir(path: &Path, recursive: bool) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(recursive);
    #[cfg(unix)]
    builder.mode(0o700);
    builder.create(path)
}

/// Creates `dir_path` (permitting OS-symlinked ancestors like macOS `/var/folders`),
/// rejects a symlink at `dir_path` itself, and returns its canonical `realpath`.
pub fn ensure_private_root(dir_path: &Path, error_message: &str) -> PortResult<PathBuf> {
    create_private_dir(dir_path, true).map_err(|err| {
        PortError::new(PortErrorKind::Internal, format!("{error_message}: {err}"))
    })?;
    let meta = fs::symlink_metadata(dir_path).map_err(|err| {
        PortError::new(PortErrorKind::Internal, format!("{error_message}: {err}"))
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(PortError::new(PortErrorKind::Forbidden, error_message));
    }
    fs::canonicalize(dir_path)
        .map_err(|err| PortError::new(PortErrorKind::Internal, format!("{error_message}: {err}")))
}

/// Creates a real non-symlink `0700` child directory directly inside `canonical_parent`.
pub fn ensure_private_child_dir(
    canonical_parent: &Path,
    child_name: &str,
    error_message: &str,
) -> PortResult<PathBuf> {
    let dir_path = canonical_parent.join(child_name);
    match create_private_dir(&dir_path, false) {
        Ok(()) => {}
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Internal,
                format!("{error_message}: {err}"),
            ));
        }
    }
    let meta = fs::symlink_metadata(&dir_path).map_err(|err| {
        PortError::new(PortErrorKind::Internal, format!("{error_message}: {err}"))
    })?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(PortError::new(PortErrorKind::Forbidden, error_message));
    }
    let resolved = fs::canonicalize(&dir_path).map_err(|err| {
        PortError::new(PortErrorKind::Internal, format!("{error_message}: {err}"))
    })?;
    if resolved != dir_path {
        return Err(PortError::new(PortErrorKind::Forbidden, error_message));
    }
    Ok(dir_path)
}

/// Returns the canonical non-symlink `<profile_dir>/home` path with no trailing separator.
pub fn ensure_private_home(profile_dir: &Path, error_message: &str) -> PortResult<PathBuf> {
    ensure_private_child_dir(profile_dir, "home", error_message)
}

pub fn canonical_home_string(home: &Path) -> String {
    let raw = home.to_string_lossy();
    let trimmed = raw.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        raw.into_owned()
    } else {
        trimmed.to_string()
    }
}

pub fn read_json_record<T: DeserializeOwned>(
    file_path: &Path,
    invalid_message: &str,
) -> PortResult<Option<T>> {
    let meta = match fs::symlink_metadata(file_path) {
        Ok(m) => m,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(PortError::new(PortErrorKind::Internal, invalid_message)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(PortError::new(PortErrorKind::Forbidden, invalid_message));
    }
    let bytes = fs::read(file_path)
        .map_err(|_| PortError::new(PortErrorKind::Internal, invalid_message))?;
    serde_json::from_slice::<T>(&bytes)
        .map(Some)
        .map_err(|_| PortError::new(PortErrorKind::Internal, invalid_message))
}

pub fn write_json_atomic<T: Serialize>(
    directory: &Path,
    file_name: &str,
    payload: &T,
) -> PortResult<()> {
    let bytes = serde_json::to_vec(payload)
        .map_err(|err| PortError::new(PortErrorKind::Internal, format!("encode json: {err}")))?;
    let temp = directory.join(format!("{file_name}-{}.tmp", Uuid::new_v4()));
    let write_res = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        opts.mode(0o600);
        let mut file = opts.open(&temp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&temp, directory.join(file_name))
    })();
    if let Err(err) = write_res {
        drop(fs::remove_file(&temp));
        return Err(PortError::new(
            PortErrorKind::Internal,
            format!("write {file_name} failed: {err}"),
        ));
    }
    Ok(())
}

pub fn claim_or_verify_binding<T, F>(
    root_dir: &Path,
    owner: &ProfileOwner,
    expected: &T,
    matches: F,
    invalid_message: &str,
    mismatch_message: &str,
) -> PortResult<()>
where
    T: Serialize + DeserializeOwned,
    F: FnOnce(&T, &T) -> bool,
{
    let binding_path = root_dir.join(format!("binding-{}.json", owner_identity(owner)));
    let bytes = serde_json::to_vec(expected)
        .map_err(|_| PortError::new(PortErrorKind::Internal, invalid_message))?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    match opts.open(&binding_path) {
        Ok(mut file) => {
            if file.write_all(&bytes).is_err() {
                drop(fs::remove_file(&binding_path));
                return Err(PortError::new(PortErrorKind::Internal, invalid_message));
            }
        }
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
        Err(_) => return Err(PortError::new(PortErrorKind::Internal, invalid_message)),
    }
    let stored: T = read_json_record(&binding_path, invalid_message)?
        .ok_or_else(|| PortError::new(PortErrorKind::Internal, invalid_message))?;
    if !matches(&stored, expected) {
        return Err(PortError::new(PortErrorKind::Conflict, mismatch_message));
    }
    Ok(())
}

pub fn has_binding_marker(root_dir: &Path, owner: &ProfileOwner) -> PortResult<bool> {
    path_exists_no_follow(&root_dir.join(format!("binding-{}.json", owner_identity(owner))))
}

pub fn scan_uuid_directories(dir_path: &Path) -> PortResult<Vec<String>> {
    let entries = match fs::read_dir(dir_path) {
        Ok(rd) => rd,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Internal,
                format!("read_dir {}: {err}", dir_path.display()),
            ));
        }
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_dir() {
            continue;
        }
        if let Some(name) = entry.file_name().to_str()
            && Uuid::parse_str(name).is_ok()
        {
            out.push(name.to_string());
        }
    }
    Ok(out)
}
