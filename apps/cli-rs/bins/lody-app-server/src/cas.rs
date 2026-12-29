use lody_app_protocol::CasBlobRef;
use lody_ports::{PortError, PortErrorKind, PortResult};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

/// Hard safety ceiling on a single CAS blob read into memory (64 MiB).
pub const MAX_CAS_BLOB_BYTES: u64 = 64 * 1024 * 1024;

/// RAII lease owning a temporary `0600` CAS blob file until consumed, acknowledged, or dropped.
#[derive(Debug)]
pub struct CasLease {
    path: PathBuf,
    disarmed: bool,
}

impl CasLease {
    /// Wraps an already-verified CAS file path in an RAII deletion lease.
    pub fn from_path(path: PathBuf) -> Self {
        Self {
            path,
            disarmed: false,
        }
    }

    /// Returns the owned CAS file path.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Immediately deletes the leased CAS file and disarms the drop guard.
    pub fn consume(mut self) {
        remove_cas_file_if_exists(&self.path);
        self.disarmed = true;
    }

    /// Releases ownership without deleting the underlying file.
    pub fn disarm(&mut self) {
        self.disarmed = true;
    }
}

impl Drop for CasLease {
    fn drop(&mut self) {
        if !self.disarmed {
            remove_cas_file_if_exists(&self.path);
        }
    }
}

fn remove_cas_file_if_exists(path: &Path) {
    if let Err(err) = fs::remove_file(path)
        && err.kind() != std::io::ErrorKind::NotFound
    {
        lody_telemetry::tracing::debug!(
            path = %path.display(),
            error = %err,
            "failed to remove leased CAS blob file"
        );
    }
}

fn sweep_orphan_cas_files(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_file() || meta.file_type().is_symlink() {
            remove_cas_file_if_exists(&path);
        }
    }
}

/// Owner-only (`0600`) local Content-Addressed Storage (CAS) for bulk payloads (`> 1-4 MiB`).
///
/// Enforces strict directory containment, symlink rejection, `0600` mode verification on Unix,
/// exact `byteLength` matching, and SHA-256 integrity checks.
pub struct CasStore {
    root_dir: PathBuf,
    canonical_root: PathBuf,
    write_seq: AtomicU64,
}

impl CasStore {
    /// Initializes an owner-only (`0700`) CAS directory under `root_dir`.
    pub fn new(root_dir: PathBuf) -> PortResult<Self> {
        fs::create_dir_all(&root_dir).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to create CAS dir {}: {e}", root_dir.display()),
                e,
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&root_dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
                PortError::from_source(
                    PortErrorKind::Internal,
                    format!("failed to chmod 0700 CAS dir {}: {e}", root_dir.display()),
                    e,
                )
            })?;
        }
        let canonical_root = fs::canonicalize(&root_dir).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to canonicalize CAS dir {}: {e}", root_dir.display()),
                e,
            )
        })?;
        // Remove any orphaned CAS temp/blob files left behind by a previous crash.
        sweep_orphan_cas_files(&canonical_root);
        Ok(Self {
            root_dir,
            canonical_root,
            write_seq: AtomicU64::new(1),
        })
    }

    /// Returns the canonicalized authorized CAS root directory.
    pub fn canonical_root(&self) -> &Path {
        &self.canonical_root
    }

    /// Atomically writes `bytes` into an owner-only (`0600`) CAS blob file and returns its reference.
    pub fn write_blob(&self, bytes: &[u8]) -> PortResult<CasBlobRef> {
        let (cas_ref, mut lease) = self.write_blob_leased(bytes)?;
        lease.disarm();
        Ok(cas_ref)
    }

    /// Atomically writes `bytes` into a unique `0600` CAS blob file owned by an RAII [`CasLease`].
    pub fn write_blob_leased(&self, bytes: &[u8]) -> PortResult<(CasBlobRef, CasLease)> {
        let byte_length = u64::try_from(bytes.len())
            .map_err(|_| PortError::new(PortErrorKind::InvalidInput, "CAS blob length overflow"))?;
        if byte_length > MAX_CAS_BLOB_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!("CAS blob size {byte_length} exceeds limit {MAX_CAS_BLOB_BYTES}"),
            ));
        }

        let sha256 = hex::encode(Sha256::digest(bytes));
        let seq = self.write_seq.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let dest = self
            .canonical_root
            .join(format!("{sha256}-{pid}-{seq}.blob"));

        // Ensure parent dir permissions are intact even if created earlier.
        if !self.root_dir.exists() {
            fs::create_dir_all(&self.root_dir).map_err(|e| {
                PortError::from_source(PortErrorKind::Internal, format!("CAS mkdir: {e}"), e)
            })?;
        }

        let tmp_path = self
            .canonical_root
            .join(format!(".tmp-{sha256}-{pid}-{seq}"));

        let write_res = write_atomic_private_file(&tmp_path, bytes);
        if let Err(err) = write_res {
            if tmp_path.exists()
                && let Err(rm_err) = fs::remove_file(&tmp_path)
            {
                lody_telemetry::tracing::debug!(error = %rm_err, "CAS tmp cleanup failed");
            }
            return Err(err);
        }

        fs::rename(&tmp_path, &dest).map_err(|e| {
            if tmp_path.exists()
                && let Err(rm_err) = fs::remove_file(&tmp_path)
            {
                lody_telemetry::tracing::debug!(error = %rm_err, "CAS tmp cleanup failed");
            }
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to rename CAS blob {}: {e}", dest.display()),
                e,
            )
        })?;

        let lease = CasLease::from_path(dest.clone());
        Ok((
            CasBlobRef {
                path: dest.to_string_lossy().into_owned(),
                sha256,
                byte_length,
            },
            lease,
        ))
    }

    /// Writes and fsyncs a leased CAS blob off the tokio async worker via `spawn_blocking`.
    pub async fn write_blob_leased_async(
        self: &Arc<Self>,
        bytes: Vec<u8>,
    ) -> PortResult<(CasBlobRef, Arc<CasLease>)> {
        let store = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let (cas_ref, lease) = store.write_blob_leased(&bytes)?;
            Ok((cas_ref, Arc::new(lease)))
        })
        .await
        .map_err(|e| {
            PortError::new(
                PortErrorKind::Internal,
                format!("CAS write join error: {e}"),
            )
        })?
    }

    /// Reads, verifies, and deletes an authorized CAS blob off the tokio async worker via `spawn_blocking`.
    pub async fn consume_verified_blob_async(
        self: &Arc<Self>,
        cas_ref: CasBlobRef,
    ) -> PortResult<Vec<u8>> {
        let store = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let (bytes, lease) = store.read_verified_blob_with_lease(&cas_ref)?;
            lease.consume();
            Ok(bytes)
        })
        .await
        .map_err(|e| PortError::new(PortErrorKind::Internal, format!("CAS read join error: {e}")))?
    }

    /// Strictly validates that `cas_ref` points inside the authorized CAS directory,
    /// is an owner-only regular file, matches `byteLength`, and passes SHA-256 verification.
    pub fn read_verified_blob(&self, cas_ref: &CasBlobRef) -> PortResult<Vec<u8>> {
        let (bytes, mut lease) = self.read_verified_blob_with_lease(cas_ref)?;
        lease.disarm();
        Ok(bytes)
    }

    fn read_verified_blob_with_lease(
        &self,
        cas_ref: &CasBlobRef,
    ) -> PortResult<(Vec<u8>, CasLease)> {
        validate_sha256_hex(&cas_ref.sha256)?;
        if cas_ref.byte_length > MAX_CAS_BLOB_BYTES {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "CAS blob byteLength {} exceeds limit {MAX_CAS_BLOB_BYTES}",
                    cas_ref.byte_length
                ),
            ));
        }

        let raw_path = cas_ref.path.trim();
        if raw_path.is_empty() || raw_path.contains('\0') {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "invalid CAS path",
            ));
        }

        let candidate = Path::new(raw_path);
        if !candidate.is_absolute()
            || candidate
                .components()
                .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "CAS path must be an absolute normalized path without '..' traversal",
            ));
        }

        let sym_meta = fs::symlink_metadata(candidate).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("CAS blob missing or unreadable: {e}"),
            )
        })?;
        if sym_meta.file_type().is_symlink() || !sym_meta.file_type().is_file() {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "CAS blob path must reference a regular file (symlinks rejected)",
            ));
        }

        let canonical = fs::canonicalize(candidate).map_err(|e| {
            PortError::new(
                PortErrorKind::InvalidInput,
                format!("CAS path canonicalization failed: {e}"),
            )
        })?;
        if !canonical.starts_with(&self.canonical_root) {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "CAS blob path escapes authorized CAS directory",
            ));
        }

        let meta = fs::metadata(&canonical).map_err(|e| {
            PortError::new(PortErrorKind::InvalidInput, format!("CAS stat failed: {e}"))
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = meta.permissions().mode() & 0o777;
            if (mode & 0o077) != 0 {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    format!("CAS blob permissions 0{mode:03o} violate owner-only 0600 requirement"),
                ));
            }
        }

        if meta.len() != cas_ref.byte_length {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                format!(
                    "CAS blob byteLength mismatch: expected {}, actual {}",
                    cas_ref.byte_length,
                    meta.len()
                ),
            ));
        }

        let bytes = fs::read(&canonical).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to read CAS blob: {e}"),
                e,
            )
        })?;
        if u64::try_from(bytes.len()).ok() != Some(cas_ref.byte_length) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "CAS blob length changed during read",
            ));
        }

        let actual_sha = hex::encode(Sha256::digest(&bytes));
        if !actual_sha.eq_ignore_ascii_case(&cas_ref.sha256) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "CAS blob sha256 verification failed",
            ));
        }

        Ok((bytes, CasLease::from_path(canonical)))
    }
}

fn validate_sha256_hex(sha: &str) -> PortResult<()> {
    let trimmed = sha.trim();
    if trimmed.len() != 64 || !trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "CAS sha256 must be a 64-character hex digest",
        ));
    }
    Ok(())
}

fn write_atomic_private_file(tmp_path: &Path, bytes: &[u8]) -> PortResult<()> {
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(tmp_path).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("failed to create CAS tmp file {}: {e}", tmp_path.display()),
            e,
        )
    })?;
    file.write_all(bytes).map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("failed to write CAS tmp file: {e}"),
            e,
        )
    })?;
    file.sync_all().map_err(|e| {
        PortError::from_source(
            PortErrorKind::Internal,
            format!("failed to sync CAS tmp file: {e}"),
            e,
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(tmp_path, fs::Permissions::from_mode(0o600)).map_err(|e| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!("failed to enforce 0600 on CAS tmp file: {e}"),
                e,
            )
        })?;
    }
    Ok(())
}
