use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// `sockaddr_un.sun_path` is 104 bytes on macOS and 108 on Linux including the
/// trailing NUL byte, so keep all Unix domain socket paths within 103 bytes.
pub(crate) const MAX_UNIX_SOCKET_PATH_BYTES: usize = 103;

pub(crate) fn path_byte_len(path: &Path) -> usize {
    path.as_os_str().as_encoded_bytes().len()
}

pub(crate) fn short_data_dir_hash(data_dir: &Path) -> String {
    let digest = Sha256::digest(data_dir.as_os_str().as_encoded_bytes());
    hex::encode(&digest[..6])
}

#[cfg(windows)]
pub(crate) fn full_data_dir_hash(data_dir: &Path) -> String {
    let digest = Sha256::digest(data_dir.as_os_str().as_encoded_bytes());
    hex::encode(digest)
}

#[cfg(unix)]
fn normalize_no_trailing_slash(path: &Path) -> PathBuf {
    path.components().collect()
}

#[cfg(unix)]
fn current_uid() -> u32 {
    rustix::process::geteuid().as_raw()
}

#[cfg(unix)]
pub(crate) fn ensure_private_dir_entry(dir: &Path) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    let normalized = normalize_no_trailing_slash(dir);
    if fs::symlink_metadata(&normalized).is_err() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&normalized)?;
    }
    let meta = fs::symlink_metadata(&normalized)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "private directory path is not a regular directory: {}",
                normalized.display()
            ),
        ));
    }
    let expected_uid = current_uid();
    if meta.uid() != expected_uid {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!(
                "private directory not owned by current user (uid={}, expected={}): {}",
                meta.uid(),
                expected_uid,
                normalized.display()
            ),
        ));
    }
    if meta.permissions().mode() & 0o777 != 0o700 {
        fs::set_permissions(&normalized, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Checks whether `root` is an existing, non-symlink directory owned by the
/// current user. When `strict_private` is true, requires `0700` (no group/other
/// access — rejects shared world-writable `/tmp`); otherwise rejects group or
/// world writability (`mode & 0o022 == 0`, suitable for `$HOME`).
#[cfg(unix)]
fn is_safe_user_owned_root(root: &Path, strict_private: bool) -> bool {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    if !root.is_absolute() {
        return false;
    }
    let normalized = normalize_no_trailing_slash(root);
    let Ok(meta) = fs::symlink_metadata(&normalized) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return false;
    }
    if meta.uid() != current_uid() {
        return false;
    }
    let mode = meta.permissions().mode() & 0o777;
    if strict_private {
        mode & 0o077 == 0
    } else {
        mode & 0o022 == 0
    }
}

/// Resolves a short, user-private (`0700`) directory for Unix domain sockets
/// when `<data_dir>/run/<socket_filename>` exceeds the `sun_path` limit (S1).
///
/// Never falls back to a world-writable shared `/tmp` directory:
/// 1. `$XDG_RUNTIME_DIR/ld-<hash>` when strictly user-private (`0700`, owned by current UID)
/// 2. Per-user private temp dir (e.g. macOS `/var/folders/.../T/ld-<hash>`) ONLY when strictly `0700` and owned by current UID
/// 3. `$HOME/.lody-run/ld-<hash>` when `$HOME` is owned by current UID and not group/world-writable (`0700` parent + subdir)
/// 4. Fails closed with `local_ipc_socket_path_too_long` if no private root fits within 103 bytes.
#[cfg(unix)]
pub(crate) fn resolve_private_short_socket_dir(
    data_dir: &Path,
    socket_filename: &str,
    runtime_dir: Option<&Path>,
    temp_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> io::Result<PathBuf> {
    let hash = short_data_dir_hash(data_dir);
    let leaf = format!("ld-{hash}");

    for root in [runtime_dir, temp_dir].into_iter().flatten() {
        if !is_safe_user_owned_root(root, true) {
            continue;
        }
        let dir = normalize_no_trailing_slash(root).join(&leaf);
        if path_byte_len(&dir.join(socket_filename)) > MAX_UNIX_SOCKET_PATH_BYTES {
            continue;
        }
        if ensure_private_dir_entry(&dir).is_ok() {
            return Ok(dir);
        }
    }

    if let Some(home) = home_dir
        && is_safe_user_owned_root(home, false)
    {
        let base = normalize_no_trailing_slash(home).join(".lody-run");
        let dir = base.join(&leaf);
        if path_byte_len(&dir.join(socket_filename)) <= MAX_UNIX_SOCKET_PATH_BYTES
            && ensure_private_dir_entry(&base).is_ok()
            && ensure_private_dir_entry(&dir).is_ok()
        {
            return Ok(dir);
        }
    }

    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        format!(
            "local_ipc_socket_path_too_long:{}",
            data_dir.join("run").join(socket_filename).display()
        ),
    ))
}

#[cfg(not(unix))]
pub(crate) fn resolve_private_short_socket_dir(
    data_dir: &Path,
    _socket_filename: &str,
    _runtime_dir: Option<&Path>,
    _temp_dir: Option<&Path>,
    _home_dir: Option<&Path>,
) -> io::Result<PathBuf> {
    let run_dir = data_dir.join("run");
    fs::create_dir_all(&run_dir)?;
    Ok(run_dir)
}
