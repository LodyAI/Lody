//! Retained E2EE workspace binding (`binding.json`) persistence and anti-downgrade classifier.
//!
//! Strictly aligned with `apps/cli/src/lib/e2ee/retained-binding.ts` and
//! `apps/cli/src/lib/e2ee/workspace-legacy.ts`:
//! - Layout: `<data_dir>/e2ee/<sha256(account_id)>/<workspace_id>/binding.json`
//! - Safe read-only open (`O_NOFOLLOW` on Unix, symlink rejection, 18,000-byte cap, 64-hex `genesisHash`)
//! - A readable `binding.json` always outranks cloud catalog listings and prevents plaintext downgrade
//! - Atomic write (`0700` dirs, `0600` temp file + `sync_all` + `rename`) and symlink-safe deletion.

use super::decode_hex_array;
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

/// Maximum permitted byte length of `binding.json` (`retained-binding.ts:79`).
pub const RETAINED_BINDING_MAX_BYTES: usize = 18_000;

/// Maximum raw byte length of optional `genesisRecordHex` in v1-retained bindings.
pub const RETAINED_BINDING_MAX_GENESIS_RECORD_BYTES: usize = 8_192;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

#[cfg(all(
    unix,
    any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    )
))]
const UNIX_O_NOFOLLOW: i32 = 0x0100;

#[cfg(all(
    unix,
    any(target_os = "linux", target_os = "android"),
    any(
        target_arch = "aarch64",
        target_arch = "m68k",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    )
))]
// Linux aarch64/m68k/powerpc `O_NOFOLLOW` is octal 0o100000 (0x8000), not hex 0x10000 (which is O_DIRECT).
const UNIX_O_NOFOLLOW: i32 = 0o100000;

#[cfg(all(
    unix,
    any(target_os = "linux", target_os = "android"),
    not(any(
        target_arch = "aarch64",
        target_arch = "m68k",
        target_arch = "powerpc",
        target_arch = "powerpc64"
    ))
))]
const UNIX_O_NOFOLLOW: i32 = 0x20000;

/// Persisted workspace binding stored in `binding.json` (`workspace-legacy.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetainedBinding {
    pub workspace_id: String,
    pub genesis_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub genesis_record_hex: Option<String>,
}

impl RetainedBinding {
    /// Validates `workspace_id`, 64-lowercase-hex `genesis_hash`, and optional `genesis_record_hex`.
    pub fn validate(&self) -> PortResult<()> {
        validate_workspace_id_component(&self.workspace_id)?;
        let _genesis: [u8; 32] = decode_hex_array(&self.genesis_hash)?;
        if let Some(ref record_hex) = self.genesis_record_hex {
            validate_genesis_record_hex(record_hex)?;
        }
        Ok(())
    }
}

/// Anti-downgrade verdict comparing local retained `binding.json` against cloud workspace metadata.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RetainedModeVerdict {
    /// Local `binding.json` matches the cloud `e2ee` listing and genesis hash.
    Consistent,
    /// Local `binding.json` exists and contradicts cloud mode or genesis (never downgrade!).
    Conflict {
        retained_genesis: String,
        listed_mode: Option<String>,
        listed_genesis: Option<String>,
    },
    /// `binding.json` exists (or cannot be safely inspected) and could not be read/parsed.
    Unreadable { reason: String },
    /// No `binding.json` exists for this `(account_id, workspace_id)` pair.
    NoBinding,
}

fn validate_account_id(account_id: &str) -> PortResult<()> {
    if account_id.is_empty() {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid_input: accountId must not be empty",
        ));
    }
    Ok(())
}

/// Validates a `workspace_id` path component (`^[A-Za-z0-9_-]{1,128}$`) against path traversal.
pub fn validate_workspace_id_component(workspace_id: &str) -> PortResult<()> {
    if workspace_id.is_empty()
        || workspace_id.len() > 128
        || !workspace_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "e2ee_invalid_input: workspaceId must match ^[A-Za-z0-9_-]{1,128}$",
        ));
    }
    Ok(())
}

fn validate_genesis_record_hex(raw: &str) -> PortResult<()> {
    if raw.is_empty()
        || !raw.len().is_multiple_of(2)
        || raw.len() > RETAINED_BINDING_MAX_GENESIS_RECORD_BYTES * 2
        || !raw
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "genesisRecordHex must be 1..=8192 bytes as lowercase hex",
        ));
    }
    Ok(())
}

/// Computes the `<data_dir>/e2ee/<sha256(account_id)>/<workspace_id>` directory path.
pub fn identity_directory(
    data_dir: &Path,
    account_id: &str,
    workspace_id: &str,
) -> PortResult<PathBuf> {
    validate_account_id(account_id)?;
    validate_workspace_id_component(workspace_id)?;
    let account_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
    Ok(data_dir.join("e2ee").join(account_hash).join(workspace_id))
}

/// Computes `<data_dir>/e2ee/<sha256(account_id)>/<workspace_id>/binding.json`.
pub fn binding_path(data_dir: &Path, account_id: &str, workspace_id: &str) -> PortResult<PathBuf> {
    Ok(identity_directory(data_dir, account_id, workspace_id)?.join("binding.json"))
}

fn is_not_found_or_not_dir(err: &std::io::Error) -> bool {
    let base = err.kind() == ErrorKind::NotFound || err.kind() == ErrorKind::NotADirectory;
    #[cfg(unix)]
    {
        base || err.raw_os_error() == Some(20)
    }
    #[cfg(not(unix))]
    {
        base
    }
}

fn check_no_symlink_components(
    data_dir: &Path,
    account_hash: &str,
    workspace_id: &str,
) -> Result<(), String> {
    let e2ee_dir = data_dir.join("e2ee");
    let account_dir = e2ee_dir.join(account_hash);
    let ws_dir = account_dir.join(workspace_id);
    let file_path = ws_dir.join("binding.json");

    for dir in [&e2ee_dir, &account_dir, &ws_dir] {
        match fs::symlink_metadata(dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err("symlinked e2ee directory component is forbidden".to_string());
                }
                if !meta.is_dir() {
                    return Err("expected directory in e2ee binding path".to_string());
                }
            }
            Err(err) if is_not_found_or_not_dir(&err) => {}
            Err(err) => return Err(format!("failed to inspect binding directory: {err}")),
        }
    }

    match fs::symlink_metadata(&file_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err("binding.json must not be a symbolic link".to_string());
            }
            if !meta.is_file() {
                return Err("binding.json must be a regular file".to_string());
            }
        }
        Err(err) if is_not_found_or_not_dir(&err) => {}
        Err(err) => return Err(format!("failed to inspect binding.json: {err}")),
    }
    Ok(())
}

fn open_readonly_nofollow(path: &Path) -> Result<File, std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        opts.custom_flags(UNIX_O_NOFOLLOW);
    }
    opts.open(path)
}

fn read_binding_genesis_from_disk(
    data_dir: &Path,
    account_id: &str,
    workspace_id: &str,
) -> Result<Option<String>, String> {
    let account_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
    check_no_symlink_components(data_dir, &account_hash, workspace_id)?;
    let path = data_dir
        .join("e2ee")
        .join(&account_hash)
        .join(workspace_id)
        .join("binding.json");

    let file = match open_readonly_nofollow(&path) {
        Ok(file) => file,
        Err(err) if is_not_found_or_not_dir(&err) => return Ok(None),
        Err(err) => return Err(format!("failed to open binding.json: {err}")),
    };

    let meta = file
        .metadata()
        .map_err(|err| format!("failed to stat binding.json: {err}"))?;
    if !meta.is_file() {
        return Err("binding.json is not a regular file".to_string());
    }
    if meta.len() > RETAINED_BINDING_MAX_BYTES as u64 {
        return Err(format!(
            "binding.json exceeds {RETAINED_BINDING_MAX_BYTES} byte limit"
        ));
    }

    let mut raw = Vec::new();
    let read_len = file
        .take(RETAINED_BINDING_MAX_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(|err| format!("failed to read binding.json: {err}"))?;
    if read_len > RETAINED_BINDING_MAX_BYTES {
        return Err(format!(
            "binding.json exceeds {RETAINED_BINDING_MAX_BYTES} byte limit"
        ));
    }

    let value: Value = serde_json::from_slice(&raw)
        .map_err(|err| format!("binding.json is not valid JSON: {err}"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| "binding.json must be a JSON object".to_string())?;
    if let Some(ws_val) = obj.get("workspaceId") {
        let Some(ws_str) = ws_val.as_str() else {
            return Err("binding.json workspaceId must be a string".to_string());
        };
        if ws_str != workspace_id {
            return Err("binding.json workspaceId does not match directory".to_string());
        }
    }
    if let Some(rec_val) = obj.get("genesisRecordHex") {
        let Some(rec_str) = rec_val.as_str() else {
            return Err("binding.json genesisRecordHex must be a string".to_string());
        };
        validate_genesis_record_hex(rec_str)
            .map_err(|err| format!("binding.json invalid genesisRecordHex: {err}"))?;
    }
    let genesis_str = obj
        .get("genesisHash")
        .and_then(Value::as_str)
        .ok_or_else(|| "binding.json is missing string genesisHash".to_string())?;
    let _decoded: [u8; 32] = decode_hex_array(genesis_str)
        .map_err(|_| "binding.json genesisHash must be 64 lowercase hex characters".to_string())?;
    Ok(Some(genesis_str.to_string()))
}

/// Classifies local retained `binding.json` state against a cloud workspace listing.
///
/// A readable `binding.json` always outranks the cloud catalog listing and refuses
/// plaintext downgrades or mismatched genesis hashes. An unreadable `binding.json`
/// never grants plaintext permission.
pub fn classify_retained_e2ee_mode(
    data_dir: &Path,
    account_id: &str,
    workspace_id: &str,
    cloud_content_mode: Option<&str>,
    cloud_genesis_hash: Option<&str>,
) -> RetainedModeVerdict {
    if validate_account_id(account_id).is_err()
        || validate_workspace_id_component(workspace_id).is_err()
    {
        return RetainedModeVerdict::NoBinding;
    }

    match read_binding_genesis_from_disk(data_dir, account_id, workspace_id) {
        Ok(None) => RetainedModeVerdict::NoBinding,
        Err(reason) => RetainedModeVerdict::Unreadable { reason },
        Ok(Some(retained_genesis)) => {
            if cloud_content_mode == Some("e2ee")
                && cloud_genesis_hash == Some(retained_genesis.as_str())
            {
                RetainedModeVerdict::Consistent
            } else {
                RetainedModeVerdict::Conflict {
                    retained_genesis,
                    listed_mode: cloud_content_mode.map(ToOwned::to_owned),
                    listed_genesis: cloud_genesis_hash.map(ToOwned::to_owned),
                }
            }
        }
    }
}

/// Fail-closed gate invoked before opening a workspace data plane.
pub fn assert_retained_e2ee_mode_allows_open(
    data_dir: &Path,
    account_id: &str,
    workspace_id: &str,
    cloud_content_mode: Option<&str>,
    cloud_genesis_hash: Option<&str>,
) -> PortResult<()> {
    match classify_retained_e2ee_mode(
        data_dir,
        account_id,
        workspace_id,
        cloud_content_mode,
        cloud_genesis_hash,
    ) {
        RetainedModeVerdict::Consistent | RetainedModeVerdict::NoBinding => Ok(()),
        RetainedModeVerdict::Conflict { .. } => Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_binding_conflict",
        )),
        RetainedModeVerdict::Unreadable { reason } => Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("e2ee_binding_unreadable: {reason}"),
        )),
    }
}

/// Reads and strictly validates `binding.json` if present (`Ok(None)` when missing).
pub fn read_retained_binding(
    data_dir: &Path,
    account_id: &str,
    workspace_id: &str,
) -> PortResult<Option<RetainedBinding>> {
    validate_account_id(account_id)?;
    validate_workspace_id_component(workspace_id)?;
    let account_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
    check_no_symlink_components(data_dir, &account_hash, workspace_id)
        .map_err(|reason| PortError::new(PortErrorKind::Conflict, reason))?;

    let path = data_dir
        .join("e2ee")
        .join(&account_hash)
        .join(workspace_id)
        .join("binding.json");
    let file = match open_readonly_nofollow(&path) {
        Ok(file) => file,
        Err(err) if is_not_found_or_not_dir(&err) => return Ok(None),
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("failed to open binding.json: {err}"),
            ));
        }
    };
    let meta = file.metadata().map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("failed to stat binding.json: {err}"),
        )
    })?;
    if !meta.is_file() || meta.len() > RETAINED_BINDING_MAX_BYTES as u64 {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_binding_conflict: invalid or oversized binding.json",
        ));
    }
    let mut raw = Vec::new();
    let read_len = file
        .take(RETAINED_BINDING_MAX_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(|err| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("failed to read binding.json: {err}"),
            )
        })?;
    if read_len > RETAINED_BINDING_MAX_BYTES {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_binding_conflict: binding.json exceeds size limit",
        ));
    }
    let binding: RetainedBinding = serde_json::from_slice(&raw).map_err(|err| {
        PortError::new(
            PortErrorKind::Conflict,
            format!("e2ee_binding_conflict: invalid binding.json JSON: {err}"),
        )
    })?;
    binding.validate()?;
    if binding.workspace_id != workspace_id {
        return Err(PortError::new(
            PortErrorKind::Conflict,
            "e2ee_binding_conflict: workspaceId mismatch",
        ));
    }
    Ok(Some(binding))
}

fn ensure_owner_dir(dir: &Path) -> PortResult<()> {
    match fs::symlink_metadata(dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "e2ee binding directory must be a non-symlink directory",
                ));
            }
            Ok(())
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true);
            #[cfg(unix)]
            {
                builder.mode(0o700);
            }
            builder.create(dir).map_err(|create_err| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("failed to create e2ee directory: {create_err}"),
                )
            })?;
            #[cfg(unix)]
            {
                fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(
                    |perm_err| {
                        PortError::new(
                            PortErrorKind::Unavailable,
                            format!("failed to set 0700 permissions on e2ee directory: {perm_err}"),
                        )
                    },
                )?;
            }
            Ok(())
        }
        Err(err) => Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("failed to inspect e2ee directory: {err}"),
        )),
    }
}

/// Atomically writes `binding.json` (`0700` dirs, `0600` temp file + `sync_all` + `rename`).
pub fn write_retained_binding(
    data_dir: &Path,
    account_id: &str,
    binding: &RetainedBinding,
) -> PortResult<()> {
    validate_account_id(account_id)?;
    binding.validate()?;
    let encoded = serde_json::to_vec(binding).map_err(|err| {
        PortError::new(
            PortErrorKind::Internal,
            format!("failed to serialize retained binding: {err}"),
        )
    })?;
    if encoded.len() > RETAINED_BINDING_MAX_BYTES {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "encoded retained binding exceeds 18,000 byte limit",
        ));
    }

    let e2ee_dir = data_dir.join("e2ee");
    let account_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
    let account_dir = e2ee_dir.join(&account_hash);
    let ws_dir = account_dir.join(&binding.workspace_id);

    ensure_owner_dir(&e2ee_dir)?;
    ensure_owner_dir(&account_dir)?;
    ensure_owner_dir(&ws_dir)?;

    let dest = ws_dir.join("binding.json");
    match fs::symlink_metadata(&dest) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "refusing to overwrite symlink or non-file binding.json",
            ));
        }
        Ok(_) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("failed to inspect binding.json target: {err}"),
            ));
        }
    }

    let mut suffix = [0u8; 16];
    getrandom::fill(&mut suffix).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("CSPRNG failed creating binding temp file: {err}"),
        )
    })?;
    let tmp_path = ws_dir.join(format!("binding.{}.tmp", hex::encode(suffix)));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp_path).map_err(|err| {
        PortError::new(
            PortErrorKind::Unavailable,
            format!("failed to open binding temp file: {err}"),
        )
    })?;

    if let Err(err) = file.write_all(&encoded).and_then(|()| file.sync_all()) {
        drop(file);
        if let Err(cleanup_err) = fs::remove_file(&tmp_path)
            && cleanup_err.kind() != ErrorKind::NotFound
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("failed to write binding ({err}) and clean temp file ({cleanup_err})"),
            ));
        }
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("failed to persist binding temp file: {err}"),
        ));
    }
    drop(file);

    if let Err(err) = fs::rename(&tmp_path, &dest) {
        if let Err(cleanup_err) = fs::remove_file(&tmp_path)
            && cleanup_err.kind() != ErrorKind::NotFound
        {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                format!("failed to rename binding ({err}) and clean temp file ({cleanup_err})"),
            ));
        }
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("failed to publish binding.json: {err}"),
        ));
    }
    Ok(())
}

/// Safely deletes `binding.json`, refusing symlinks or directories (`Ok(false)` if absent).
pub fn delete_retained_binding(
    data_dir: &Path,
    account_id: &str,
    workspace_id: &str,
) -> PortResult<bool> {
    validate_account_id(account_id)?;
    validate_workspace_id_component(workspace_id)?;
    let account_hash = hex::encode(Sha256::digest(account_id.as_bytes()));
    check_no_symlink_components(data_dir, &account_hash, workspace_id)
        .map_err(|reason| PortError::new(PortErrorKind::Conflict, reason))?;

    let dest = data_dir
        .join("e2ee")
        .join(&account_hash)
        .join(workspace_id)
        .join("binding.json");
    match fs::symlink_metadata(&dest) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(PortError::new(
                    PortErrorKind::Conflict,
                    "refusing to delete symlink or non-file binding.json",
                ));
            }
            fs::remove_file(&dest).map_err(|err| {
                PortError::new(
                    PortErrorKind::Unavailable,
                    format!("failed to delete binding.json: {err}"),
                )
            })?;
            Ok(true)
        }
        Err(err) if is_not_found_or_not_dir(&err) => Ok(false),
        Err(err) => Err(PortError::new(
            PortErrorKind::Unavailable,
            format!("failed to inspect binding.json for deletion: {err}"),
        )),
    }
}
