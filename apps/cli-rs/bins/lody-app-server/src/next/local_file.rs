//! Private, symlink-free atomic JSON file helpers for local Next stores.

use lody_app_protocol::next::Error;
use parking_lot::Mutex;
use serde::{Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};

pub(super) const MAX_ID_BYTES: usize = 256;

pub(super) fn has_ctl_chars(raw: &str) -> bool {
    raw.bytes().any(|b| b < 0x20 || b == 0x7f)
}

pub(super) fn is_valid_id(raw: &str) -> bool {
    !raw.is_empty() && raw.len() <= MAX_ID_BYTES && raw == raw.trim() && !has_ctl_chars(raw)
}

pub(super) fn scope_digest_hex(parts: &[&str]) -> Result<String, Error> {
    let canonical = serde_json::to_vec(parts).map_err(|_| Error::InvalidRequest)?;
    Ok(hex::encode(Sha256::digest(&canonical)))
}

pub(super) fn json_path(root_dir: &Path, digest: &str) -> PathBuf {
    root_dir.join(format!("{digest}.json"))
}

/// Process-wide per-file lock so unrelated scopes never block each other.
pub(super) fn path_lock(path: &Path) -> Arc<Mutex<()>> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();
    let mut map = LOCKS.get_or_init(|| Mutex::new(HashMap::new())).lock();
    if let Some(existing) = map.get(path).and_then(Weak::upgrade) {
        return existing;
    }
    map.retain(|_, weak| weak.strong_count() > 0);
    let lock = Arc::new(Mutex::new(()));
    map.insert(path.to_path_buf(), Arc::downgrade(&lock));
    lock
}

pub(super) fn read_json<T: DeserializeOwned>(
    root_dir: &Path,
    digest: &str,
    max_bytes: u64,
    label: &str,
) -> Result<Option<T>, Error> {
    verify_dir_chain(root_dir, false)?;
    let path = json_path(root_dir, digest);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Error::Unconfirmed),
    };
    if meta.file_type().is_symlink() {
        return Err(Error::Unauthorized);
    }
    if !meta.file_type().is_file() || meta.len() > max_bytes {
        return Err(Error::Unconfirmed);
    }
    let bytes = fs::read(&path).map_err(|_| Error::Unconfirmed)?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > max_bytes {
        return Err(Error::Unconfirmed);
    }
    let value = serde_json::from_slice(&bytes).map_err(|_| {
        lody_telemetry::tracing::warn!(store = label, "Corrupt Next local file; failing closed");
        Error::Unconfirmed
    })?;
    Ok(Some(value))
}

pub(super) fn write_json<T: Serialize>(
    root_dir: &Path,
    digest: &str,
    value: &T,
    max_bytes: u64,
    label: &str,
) -> Result<(), Error> {
    verify_dir_chain(root_dir, true)?;
    let path = json_path(root_dir, digest);
    reject_symlink_if_present(&path)?;

    let bytes = serde_json::to_vec(value).map_err(|_| Error::InvalidRequest)?;
    if u64::try_from(bytes.len()).unwrap_or(u64::MAX) > max_bytes {
        return Err(Error::Busy);
    }

    let tmp_path = root_dir.join(format!(".{digest}.{}.tmp", uuid::Uuid::new_v4().simple()));
    if let Err(err) = write_private_file(&tmp_path, &bytes) {
        remove_tmp_best_effort(&tmp_path, label);
        return Err(err);
    }
    if fs::rename(&tmp_path, &path).is_err() {
        remove_tmp_best_effort(&tmp_path, label);
        return Err(Error::Unconfirmed);
    }
    sync_dir(root_dir)
}

fn verify_dir_chain(root_dir: &Path, create: bool) -> Result<(), Error> {
    let Some(parent) = root_dir.parent() else {
        return Err(Error::Unauthorized);
    };
    if let Some(data_dir) = parent.parent() {
        ensure_real_dir(data_dir, false)?;
    }
    ensure_real_dir(parent, create)?;
    ensure_real_dir(root_dir, create)
}

fn ensure_real_dir(dir: &Path, create: bool) -> Result<(), Error> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_symlink() => Err(Error::Unauthorized),
        Ok(meta) if !meta.file_type().is_dir() => Err(Error::Unconfirmed),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound && !create => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => match fs::create_dir(dir) {
            Ok(()) => {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
                        .map_err(|_| Error::Unconfirmed)?;
                }
                Ok(())
            }
            // Another scope may win initial directory creation under per-file locks.
            Err(create_err) if create_err.kind() == std::io::ErrorKind::AlreadyExists => {
                let meta = fs::symlink_metadata(dir).map_err(|_| Error::Unconfirmed)?;
                if meta.file_type().is_symlink() {
                    Err(Error::Unauthorized)
                } else if !meta.file_type().is_dir() {
                    Err(Error::Unconfirmed)
                } else {
                    Ok(())
                }
            }
            Err(_) => Err(Error::Unconfirmed),
        },
        Err(_) => Err(Error::Unconfirmed),
    }
}

pub(super) fn reject_symlink_if_present(path: &Path) -> Result<(), Error> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => Err(Error::Unauthorized),
        Ok(meta) if !meta.file_type().is_file() => Err(Error::Unconfirmed),
        Ok(_) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(Error::Unconfirmed),
    }
}

fn write_private_file(tmp_path: &Path, bytes: &[u8]) -> Result<(), Error> {
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(tmp_path).map_err(|_| Error::Unconfirmed)?;
    file.write_all(bytes).map_err(|_| Error::Unconfirmed)?;
    file.sync_all().map_err(|_| Error::Unconfirmed)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(tmp_path, fs::Permissions::from_mode(0o600))
            .map_err(|_| Error::Unconfirmed)?;
    }
    Ok(())
}

fn remove_tmp_best_effort(tmp_path: &Path, label: &str) {
    if let Err(err) = fs::remove_file(tmp_path)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        lody_telemetry::tracing::warn!(
            store = label,
            error = %err,
            "Failed to remove temporary Next local file"
        );
    }
}

#[cfg(unix)]
fn sync_dir(dir: &Path) -> Result<(), Error> {
    let handle = File::open(dir).map_err(|_| Error::Unconfirmed)?;
    handle.sync_all().map_err(|_| Error::Unconfirmed)
}

#[cfg(not(unix))]
fn sync_dir(_dir: &Path) -> Result<(), Error> {
    Ok(())
}
