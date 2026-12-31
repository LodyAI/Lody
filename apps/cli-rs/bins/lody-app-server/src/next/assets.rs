//! Read-only authorized metadata and bounded chunk reader for existing message
//! attachments (`nextAssets`).
//!
//! Resolves attachments exclusively from an authorized stored turn fetched via
//! `Host::turn` and verified against `message::project`'s version. Never accepts
//! arbitrary paths, storage keys, session IDs, machine IDs, or URLs from the UI.
//! Never follows symlinks, never hits the network, and rejects cross-session
//! references. v1 serves only magic-byte verified local raster images (PNG,
//! JPEG, GIF, WebP) and allowlisted valid UTF-8 plain-text files.

#[cfg(test)]
#[path = "assets_tests.rs"]
mod tests;

use std::fs::{self, File, Metadata};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::SystemTime;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use lody_app::ApplicationService as _;
use lody_app::history_query::entry_business_id;
use lody_app_protocol::next::{Error, Revision, SessionId, WorkspaceId};
use lody_ports::attachments::is_safe_session_file_segment;
use lody_ports::{
    ImageSniffOutcome, SESSION_FILE_PREVIEW_SNIFF_BYTES, SESSION_IMAGE_MAX_SIZE_BYTES,
    SessionAttachmentPort, SessionImageMime,
};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use super::{Host, message, parse, wire};

const ASSET_ID_PREFIX: &str = "a1:";
const MAX_ID_BYTES: usize = 256;
const MAX_ASSET_NAME_BYTES: usize = 128;
const MAX_ASSETS_PER_MESSAGE: usize = 64;
const MAX_TEXT_ASSET_BYTES: u64 = 1024 * 1024;
const DEFAULT_CHUNK_BYTES: usize = 32 * 1024;
const MAX_CHUNK_BYTES: usize = 32 * 1024;
const MAX_CONCURRENT_ASSET_READS: usize = 4;
const IMAGE_SNIFF_BYTES: usize = 64;
/// Matches renderer `MAX_IMAGE_PIXELS` (~64 MiB RGBA) so bombs fail before decode.
const MAX_IMAGE_PIXELS: u64 = 4096 * 4096;
const MAX_JPEG_HEADER_SCAN_BYTES: usize = 64 * 1024;
const READ_BUF_BYTES: usize = 16 * 1024;
const MAX_TEXT_LEASES: usize = 4;
const TEXT_LEASE_TTL_MS: u64 = 30_000;

/// Narrow injectable backing store for authorized local session files.
/// Implementations must never follow symlinks or escape the caller's session dir.
pub(super) trait LocalAssetStore: Send + Sync {
    fn session_files_dir(&self, workspace_id: &WorkspaceId) -> PathBuf;
    fn machine_id(&self) -> &str;
}

struct SessionFilesStore {
    media: Arc<dyn SessionAttachmentPort>,
    data_dir: PathBuf,
    machine_id: String,
}

impl LocalAssetStore for SessionFilesStore {
    fn session_files_dir(&self, workspace_id: &WorkspaceId) -> PathBuf {
        self.media
            .workspace_folder(workspace_id)
            .unwrap_or_else(|| self.data_dir.clone())
            .join("session-files")
    }

    fn machine_id(&self) -> &str {
        &self.machine_id
    }
}

/// Bounded concurrency gate for blocking local asset reads.
struct AssetLimiter(Arc<Semaphore>);

impl AssetLimiter {
    fn new(max_concurrent: usize) -> Self {
        Self(Arc::new(Semaphore::new(max_concurrent)))
    }

    fn try_acquire(&self) -> Result<OwnedSemaphorePermit, Error> {
        Arc::clone(&self.0)
            .try_acquire_owned()
            .map_err(|_| Error::Busy)
    }
}

fn global_limiter() -> &'static AssetLimiter {
    static LIMITER: OnceLock<AssetLimiter> = OnceLock::new();
    LIMITER.get_or_init(|| AssetLimiter::new(MAX_CONCURRENT_ASSET_READS))
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum AssetRequest {
    List {
        session_id: SessionId,
        id: String,
        version: Revision,
    },
    Chunk {
        session_id: SessionId,
        id: String,
        version: Revision,
        asset_id: String,
        index: usize,
        offset: u64,
        #[serde(default)]
        length: Option<usize>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetItem {
    pub(super) asset_id: String,
    pub(super) index: usize,
    pub(super) kind: String,
    pub(super) name: Option<String>,
    pub(super) mime_type: Option<String>,
    pub(super) size_bytes: Option<u64>,
    pub(super) readable: bool,
    pub(super) reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetListResponse {
    pub(super) id: String,
    pub(super) version: Revision,
    pub(super) items: Vec<AssetItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AssetChunkResponse {
    pub(super) id: String,
    pub(super) version: Revision,
    pub(super) asset_id: String,
    pub(super) index: usize,
    pub(super) kind: String,
    pub(super) mime_type: String,
    pub(super) offset: u64,
    pub(super) length: usize,
    pub(super) total_bytes: u64,
    pub(super) base64: String,
    pub(super) more: bool,
}

#[derive(Clone, Copy)]
enum AssetSubdir {
    Images,
    Files,
    Attachments,
}

impl AssetSubdir {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Images => "images",
            Self::Files => "files",
            Self::Attachments => "attachments",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CandidateKind {
    Image,
    File,
}

impl CandidateKind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::File => "file",
        }
    }
}

enum CandidateSource {
    LocalImage {
        image_id: String,
    },
    LocalSentFile {
        file_id: String,
        declared_mime: Option<String>,
        expected_sha256: Option<String>,
    },
    LocalAttachment {
        file_name: String,
        declared_mime: Option<String>,
    },
    Rejected(&'static str),
}

struct AssetCandidate {
    kind: CandidateKind,
    name: Option<String>,
    source: CandidateSource,
}

struct VerifiedFile {
    file: File,
    stamp: FileStamp,
    kind: &'static str,
    mime_type: String,
    size_bytes: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct FileStamp {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    len: u64,
    modified: Option<SystemTime>,
}

fn file_stamp(meta: &Metadata) -> FileStamp {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        FileStamp {
            dev: meta.dev(),
            ino: meta.ino(),
            len: meta.len(),
            modified: meta.modified().ok(),
        }
    }
    #[cfg(not(unix))]
    {
        FileStamp {
            len: meta.len(),
            modified: meta.modified().ok(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct TextLeaseKey {
    connection_id: String,
    scope_id: u32,
    workspace_id: WorkspaceId,
    session_id: SessionId,
    turn_id: String,
    version: Revision,
    asset_id: String,
    index: usize,
}

struct TextLease {
    key: TextLeaseKey,
    stamp: FileStamp,
    mime_type: String,
    bytes: Arc<[u8]>,
    last_used_ms: u64,
}

/// Bounded, connection/scope-bound immutable verified text snapshots for a single
/// multi-chunk preview. Avoids O(N^2) re-reading and re-hashing on every 32 KiB
/// chunk without trusting metadata to skip validating unread disk bytes.
#[derive(Default)]
pub(super) struct VerifiedTextLeases {
    entries: Vec<TextLease>,
}

impl VerifiedTextLeases {
    fn prune(&mut self, now_ms: u64) {
        self.entries
            .retain(|entry| now_ms.saturating_sub(entry.last_used_ms) < TEXT_LEASE_TTL_MS);
    }

    fn get(
        &mut self,
        key: &TextLeaseKey,
        stamp: FileStamp,
        now_ms: u64,
    ) -> Option<(String, Arc<[u8]>)> {
        self.prune(now_ms);
        let entry = self.entries.iter_mut().find(|entry| &entry.key == key)?;
        if entry.stamp != stamp {
            return None;
        }
        entry.last_used_ms = now_ms;
        Some((entry.mime_type.clone(), Arc::clone(&entry.bytes)))
    }

    fn insert(
        &mut self,
        key: TextLeaseKey,
        stamp: FileStamp,
        mime_type: String,
        bytes: Arc<[u8]>,
        now_ms: u64,
    ) {
        self.prune(now_ms);
        self.entries.retain(|entry| entry.key != key);
        if self.entries.len() >= MAX_TEXT_LEASES
            && let Some((oldest_idx, _)) = self
                .entries
                .iter()
                .enumerate()
                .min_by_key(|(_, entry)| entry.last_used_ms)
        {
            self.entries.remove(oldest_idx);
        }
        self.entries.push(TextLease {
            key,
            stamp,
            mime_type,
            bytes,
            last_used_ms: now_ms,
        });
    }

    fn remove(&mut self, key: &TextLeaseKey) {
        self.entries.retain(|entry| &entry.key != key);
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

fn global_text_leases() -> &'static Mutex<VerifiedTextLeases> {
    static LEASES: OnceLock<Mutex<VerifiedTextLeases>> = OnceLock::new();
    LEASES.get_or_init(|| Mutex::new(VerifiedTextLeases::default()))
}

fn compute_asset_id(sid: &SessionId, id: &str, version: Revision, index: usize) -> String {
    let mut hasher = Sha256::new();
    hasher.update(sid.0.as_bytes());
    hasher.update([0]);
    hasher.update(id.as_bytes());
    hasher.update([0]);
    hasher.update(version.0.to_le_bytes());
    hasher.update([0]);
    hasher.update((index as u64).to_le_bytes());
    let digest = hasher.finalize();
    format!("{ASSET_ID_PREFIX}{}", hex::encode(&digest[..8]))
}

fn validate_turn_id(id: &str) -> Result<(), Error> {
    if id.is_empty() || id.trim() != id || id.len() > MAX_ID_BYTES || id.contains('\0') {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn sanitize_name(raw: Option<&Value>) -> Option<String> {
    sanitize_asset_name(raw, MAX_ASSET_NAME_BYTES)
}

pub(super) fn sanitize_asset_name(raw: Option<&Value>, max_bytes: usize) -> Option<String> {
    let s = raw.and_then(Value::as_str)?.trim();
    if s.is_empty() {
        return None;
    }
    let normalized = s.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or(&normalized);
    let mut out = String::with_capacity(base.len().min(max_bytes));
    for ch in base.chars() {
        if ch.is_control() || matches!(ch, '/' | '\\' | ':' | '\0') {
            continue;
        }
        if out.len().saturating_add(ch.len_utf8()) > max_bytes {
            break;
        }
        out.push(ch);
    }
    let trimmed = out.trim().trim_start_matches('.');
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

pub(super) fn non_empty_trimmed(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn has_remote_fields(block: &Value) -> bool {
    ["url", "downloadUrl", "storageId", "encryption"]
        .iter()
        .any(|key| match block.get(*key) {
            Some(Value::String(s)) => !s.trim().is_empty(),
            Some(Value::Object(_)) => true,
            _ => false,
        })
}

fn normalize_text_mime(raw: Option<&str>) -> Option<&'static str> {
    let base = raw?
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    match base.as_str() {
        "text/plain" | "text/x-log" => Some("text/plain"),
        "text/markdown" | "text/x-markdown" => Some("text/markdown"),
        "text/csv" => Some("text/csv"),
        "text/tab-separated-values" => Some("text/tab-separated-values"),
        "application/json" => Some("application/json"),
        "application/yaml" | "application/x-yaml" | "text/yaml" | "text/x-yaml" => {
            Some("text/yaml")
        }
        "application/toml" | "application/x-toml" | "text/toml" | "text/x-toml" => {
            Some("text/toml")
        }
        _ => None,
    }
}

fn is_valid_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) fn extract_local_attachment_filename<'a>(
    raw_path: &'a str,
    expected_sid: &str,
) -> Result<&'a str, &'static str> {
    if raw_path.is_empty()
        || raw_path.contains('\0')
        || raw_path.ends_with(['/', '\\'])
        || raw_path.starts_with("http://")
        || raw_path.starts_with("https://")
        || raw_path.starts_with("file://")
    {
        return Err("unauthorized_source");
    }
    let normalized = raw_path.replace('\\', "/");
    let parts: Vec<&str> = normalized.split('/').filter(|s| !s.is_empty()).collect();
    if parts.contains(&"..") || parts.len() < 4 {
        return Err("unauthorized_source");
    }
    let len = parts.len();
    let (root, sid, dir, file) = (
        parts[len - 4],
        parts[len - 3],
        parts[len - 2],
        parts[len - 1],
    );
    if root != "session-files" || dir != "attachments" {
        return Err("unauthorized_source");
    }
    if sid != expected_sid {
        return Err("cross_session");
    }
    if !is_safe_session_file_segment(file) {
        return Err("unauthorized_source");
    }
    let sep = raw_path.rfind(['/', '\\']).map(|i| i + 1).unwrap_or(0);
    Ok(&raw_path[sep..])
}

fn extract_image_candidate(
    block: &Value,
    expected_sid: &str,
    local_machine_id: &str,
) -> AssetCandidate {
    let name = sanitize_name(block.get("fileName").or_else(|| block.get("name")));
    let transport = non_empty_trimmed(block.get("transport")).unwrap_or("");
    let storage_sid = non_empty_trimmed(block.get("storageSessionId"));
    let machine_id = non_empty_trimmed(block.get("machineId"));
    let remote = has_remote_fields(block);

    let source = if let Some(ssid) = storage_sid
        && ssid != expected_sid
    {
        CandidateSource::Rejected("cross_session")
    } else if transport != "local" && (!transport.is_empty() || remote) {
        CandidateSource::Rejected("unsupported_remote")
    } else if let Some(mid) = machine_id
        && mid != local_machine_id
    {
        CandidateSource::Rejected("unauthorized_source")
    } else if transport != "local" && machine_id.is_none() {
        CandidateSource::Rejected("unauthorized_source")
    } else {
        let local_id = non_empty_trimmed(block.get("localImageId")).or_else(|| {
            (transport == "local")
                .then(|| non_empty_trimmed(block.get("imageId")))
                .flatten()
        });
        match local_id {
            Some(id) if is_safe_session_file_segment(id) => CandidateSource::LocalImage {
                image_id: id.to_owned(),
            },
            Some(_) => CandidateSource::Rejected("invalid_metadata"),
            None => CandidateSource::Rejected(if remote {
                "unsupported_remote"
            } else {
                "invalid_metadata"
            }),
        }
    };

    AssetCandidate {
        kind: CandidateKind::Image,
        name,
        source,
    }
}

fn extract_file_candidate(
    block: &Value,
    expected_sid: &str,
    local_machine_id: &str,
) -> AssetCandidate {
    let name = sanitize_name(block.get("fileName").or_else(|| block.get("name")));
    let transport = non_empty_trimmed(block.get("transport")).unwrap_or("");
    let storage_sid = non_empty_trimmed(block.get("storageSessionId"));
    let machine_id = non_empty_trimmed(block.get("machineId"));
    let remote = has_remote_fields(block);

    let source = if let Some(ssid) = storage_sid
        && ssid != expected_sid
    {
        CandidateSource::Rejected("cross_session")
    } else if transport != "local" && (!transport.is_empty() || remote) {
        CandidateSource::Rejected("unsupported_remote")
    } else if let Some(mid) = machine_id
        && mid != local_machine_id
    {
        CandidateSource::Rejected("unauthorized_source")
    } else if transport != "local" && machine_id.is_none() {
        CandidateSource::Rejected("unauthorized_source")
    } else {
        let file_id = non_empty_trimmed(block.get("fileId"));
        let sha_raw = non_empty_trimmed(block.get("sha256"));
        match (file_id, sha_raw) {
            (Some(fid), Some(sha))
                if !is_safe_session_file_segment(fid) || !is_valid_sha256_hex(sha) =>
            {
                CandidateSource::Rejected("invalid_metadata")
            }
            (Some(fid), sha) if is_safe_session_file_segment(fid) => {
                CandidateSource::LocalSentFile {
                    file_id: fid.to_owned(),
                    declared_mime: non_empty_trimmed(block.get("mimeType")).map(ToOwned::to_owned),
                    expected_sha256: sha.map(|s| s.to_ascii_lowercase()),
                }
            }
            _ => CandidateSource::Rejected(if remote {
                "unsupported_remote"
            } else {
                "invalid_metadata"
            }),
        }
    };

    AssetCandidate {
        kind: CandidateKind::File,
        name,
        source,
    }
}

fn extract_local_attachment_candidate(
    block: &Value,
    expected_sid: &str,
    local_machine_id: &str,
) -> AssetCandidate {
    let kind = match non_empty_trimmed(block.get("kind")) {
        Some("image") => CandidateKind::Image,
        _ => CandidateKind::File,
    };
    let name = sanitize_name(block.get("fileName").or_else(|| block.get("name")));
    let machine_id = non_empty_trimmed(block.get("machineId"));
    let raw_path = non_empty_trimmed(block.get("path"));

    let source = if has_remote_fields(block) {
        CandidateSource::Rejected("unsupported_remote")
    } else if machine_id != Some(local_machine_id) {
        CandidateSource::Rejected("unauthorized_source")
    } else {
        match raw_path.map(|p| extract_local_attachment_filename(p, expected_sid)) {
            Some(Ok(file_name)) => CandidateSource::LocalAttachment {
                file_name: file_name.to_owned(),
                declared_mime: non_empty_trimmed(block.get("mimeType")).map(ToOwned::to_owned),
            },
            Some(Err(reason)) => CandidateSource::Rejected(reason),
            None => CandidateSource::Rejected("invalid_metadata"),
        }
    };

    AssetCandidate { kind, name, source }
}

fn extract_candidates(
    entry: &Value,
    expected_sid: &str,
    turn_id: &str,
    version: Revision,
    local_machine_id: &str,
) -> Result<Vec<AssetCandidate>, Error> {
    let projected = message::project(entry)
        .into_iter()
        .find(|row| row.id.0 == turn_id)
        .ok_or(Error::InvalidRequest)?;
    if projected.version != version {
        return Err(Error::Stale);
    }
    let Some(base_id) = entry_business_id(entry) else {
        return Err(Error::InvalidRequest);
    };
    let role = entry.get("role").and_then(Value::as_str);
    match role {
        Some("user" | "assistant") if turn_id == base_id => {}
        Some("system") if turn_id == base_id => return Ok(Vec::new()),
        None if turn_id == base_id || turn_id == format!("assistant:{base_id}") => {
            return Ok(Vec::new());
        }
        _ => return Err(Error::InvalidRequest),
    }

    let Some(items) = entry.get("items").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for item in items {
        if out.len() >= MAX_ASSETS_PER_MESSAGE {
            break;
        }
        match item.get("type").and_then(Value::as_str) {
            Some("image") => out.push(extract_image_candidate(
                item,
                expected_sid,
                local_machine_id,
            )),
            Some("image_group") => {
                if let Some(images) = item.get("images").and_then(Value::as_array) {
                    for img in images {
                        if out.len() >= MAX_ASSETS_PER_MESSAGE {
                            break;
                        }
                        out.push(extract_image_candidate(img, expected_sid, local_machine_id));
                    }
                }
            }
            Some("file") => out.push(extract_file_candidate(item, expected_sid, local_machine_id)),
            Some("local_attachment") => out.push(extract_local_attachment_candidate(
                item,
                expected_sid,
                local_machine_id,
            )),
            _ => {}
        }
    }
    Ok(out)
}

fn ensure_real_dir(path: &Path) -> Result<(), &'static str> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err("missing"),
        Err(_) => return Err("unauthorized_source"),
    };
    if meta.file_type().is_symlink() {
        return Err("symlink_rejected");
    }
    if !meta.file_type().is_dir() {
        return Err("unauthorized_source");
    }
    Ok(())
}

#[cfg(unix)]
fn same_file_identity(a: &Metadata, b: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file_identity(a: &Metadata, b: &Metadata) -> bool {
    a.len() == b.len()
}

fn open_verified_file(
    session_files_dir: &Path,
    sid: &str,
    subdir: AssetSubdir,
    file_name: &str,
) -> Result<(File, FileStamp), &'static str> {
    if !is_safe_session_file_segment(sid) || !is_safe_session_file_segment(file_name) {
        return Err("unauthorized_source");
    }
    ensure_real_dir(session_files_dir)?;
    let sid_dir = session_files_dir.join(sid);
    ensure_real_dir(&sid_dir)?;
    let sub_dir = sid_dir.join(subdir.as_str());
    ensure_real_dir(&sub_dir)?;
    let target = sub_dir.join(file_name);

    let lmeta = match fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Err("missing"),
        Err(_) => return Err("unauthorized_source"),
    };
    if lmeta.file_type().is_symlink() {
        return Err("symlink_rejected");
    }
    if !lmeta.file_type().is_file() {
        return Err("unauthorized_source");
    }
    let file = File::open(&target).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            "missing"
        } else {
            "unauthorized_source"
        }
    })?;
    let fmeta = file.metadata().map_err(|_| "unauthorized_source")?;
    if !fmeta.file_type().is_file() || !same_file_identity(&lmeta, &fmeta) {
        return Err("symlink_rejected");
    }
    Ok((file, file_stamp(&fmeta)))
}

fn read_prefix(file: &mut File, max_bytes: usize) -> Result<Vec<u8>, &'static str> {
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "unauthorized_source")?;
    let mut buf = vec![0u8; max_bytes];
    let mut filled = 0usize;
    while filled < max_bytes {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(_) => return Err("unauthorized_source"),
        }
    }
    buf.truncate(filled);
    Ok(buf)
}

fn has_disallowed_text_control(bytes: &[u8]) -> bool {
    bytes
        .iter()
        .any(|&b| b == 0 || (b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x08 | 0x0c)))
}

fn trimmed_utf8_prefix(bytes: &[u8]) -> &[u8] {
    if bytes.is_empty() {
        return bytes;
    }
    for trim in 0..=3usize.min(bytes.len()) {
        let candidate = &bytes[..bytes.len() - trim];
        if std::str::from_utf8(candidate).is_ok() {
            return candidate;
        }
    }
    bytes
}

fn read_jpeg_byte(file: &mut File, scanned: &mut usize) -> Result<u8, &'static str> {
    if *scanned >= MAX_JPEG_HEADER_SCAN_BYTES {
        return Err("unsupported_type");
    }
    let mut byte = [0u8; 1];
    file.read_exact(&mut byte).map_err(|_| "unsupported_type")?;
    *scanned += 1;
    Ok(byte[0])
}

fn parse_jpeg_dimensions(file: &mut File) -> Result<(u32, u32), &'static str> {
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "unsupported_type")?;
    let mut soi = [0u8; 2];
    file.read_exact(&mut soi).map_err(|_| "unsupported_type")?;
    if soi != [0xff, 0xd8] {
        return Err("unsupported_type");
    }
    let mut scanned = 2usize;
    while scanned < MAX_JPEG_HEADER_SCAN_BYTES {
        let mut marker = read_jpeg_byte(file, &mut scanned)?;
        if marker != 0xff {
            return Err("unsupported_type");
        }
        while marker == 0xff {
            marker = read_jpeg_byte(file, &mut scanned)?;
        }
        match marker {
            0x00 | 0xd9 | 0xda => return Err("unsupported_type"),
            0x01 | 0xd0..=0xd8 => continue,
            _ => {
                let len_hi = read_jpeg_byte(file, &mut scanned)?;
                let len_lo = read_jpeg_byte(file, &mut scanned)?;
                let seg_len = u16::from_be_bytes([len_hi, len_lo]) as usize;
                if seg_len < 2 {
                    return Err("unsupported_type");
                }
                let payload_len = seg_len - 2;
                if matches!(
                    marker,
                    0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
                ) {
                    if payload_len < 5 {
                        return Err("unsupported_type");
                    }
                    let mut sof = [0u8; 5];
                    file.read_exact(&mut sof).map_err(|_| "unsupported_type")?;
                    let height = u16::from_be_bytes([sof[1], sof[2]]) as u32;
                    let width = u16::from_be_bytes([sof[3], sof[4]]) as u32;
                    return Ok((width, height));
                }
                if scanned.saturating_add(payload_len) > MAX_JPEG_HEADER_SCAN_BYTES {
                    return Err("unsupported_type");
                }
                file.seek(SeekFrom::Current(payload_len as i64))
                    .map_err(|_| "unsupported_type")?;
                scanned += payload_len;
            }
        }
    }
    Err("unsupported_type")
}

fn parse_image_dimensions(
    file: &mut File,
    mime: SessionImageMime,
    prefix: &[u8],
) -> Result<(u32, u32), &'static str> {
    match mime {
        SessionImageMime::Png => {
            if prefix.len() < 24
                || &prefix[..8] != b"\x89PNG\r\n\x1a\n"
                || u32::from_be_bytes([prefix[8], prefix[9], prefix[10], prefix[11]]) != 13
                || &prefix[12..16] != b"IHDR"
            {
                return Err("unsupported_type");
            }
            let width = u32::from_be_bytes([prefix[16], prefix[17], prefix[18], prefix[19]]);
            let height = u32::from_be_bytes([prefix[20], prefix[21], prefix[22], prefix[23]]);
            Ok((width, height))
        }
        SessionImageMime::Gif => {
            if prefix.len() < 10 || !matches!(&prefix[..6], b"GIF87a" | b"GIF89a") {
                return Err("unsupported_type");
            }
            let width = u16::from_le_bytes([prefix[6], prefix[7]]) as u32;
            let height = u16::from_le_bytes([prefix[8], prefix[9]]) as u32;
            Ok((width, height))
        }
        SessionImageMime::Webp => {
            if prefix.len() < 25 || &prefix[..4] != b"RIFF" || &prefix[8..12] != b"WEBP" {
                return Err("unsupported_type");
            }
            match &prefix[12..16] {
                b"VP8X"
                    if prefix.len() >= 30
                        && u32::from_le_bytes([prefix[16], prefix[17], prefix[18], prefix[19]])
                            >= 10 =>
                {
                    let width = 1
                        + (prefix[24] as u32
                            | (prefix[25] as u32) << 8
                            | (prefix[26] as u32) << 16);
                    let height = 1
                        + (prefix[27] as u32
                            | (prefix[28] as u32) << 8
                            | (prefix[29] as u32) << 16);
                    Ok((width, height))
                }
                b"VP8L" if prefix[20] == 0x2f => {
                    let bits = u32::from_le_bytes([prefix[21], prefix[22], prefix[23], prefix[24]]);
                    let width = (bits & 0x3fff) + 1;
                    let height = ((bits >> 14) & 0x3fff) + 1;
                    Ok((width, height))
                }
                b"VP8 " if prefix.len() >= 30 && prefix[23..26] == [0x9d, 0x01, 0x2a] => {
                    let width = (u16::from_le_bytes([prefix[26], prefix[27]]) & 0x3fff) as u32;
                    let height = (u16::from_le_bytes([prefix[28], prefix[29]]) & 0x3fff) as u32;
                    Ok((width, height))
                }
                _ => Err("unsupported_type"),
            }
        }
        SessionImageMime::Jpeg => parse_jpeg_dimensions(file),
    }
}

fn read_and_validate_text_file(
    file: &mut File,
    size_bytes: u64,
    expected_sha256: Option<&str>,
) -> Result<Arc<[u8]>, &'static str> {
    file.seek(SeekFrom::Start(0))
        .map_err(|_| "unauthorized_source")?;
    let mut hasher = expected_sha256.map(|_| Sha256::new());
    let mut buf = [0u8; READ_BUF_BYTES];
    let mut combined = [0u8; READ_BUF_BYTES + 3];
    let mut carry = [0u8; 3];
    let mut carry_len = 0usize;
    let mut out = Vec::with_capacity(size_bytes as usize);
    let mut total = 0u64;

    loop {
        let n = file.read(&mut buf).map_err(|_| "unauthorized_source")?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > size_bytes || total > MAX_TEXT_ASSET_BYTES {
            return Err("too_large");
        }
        let chunk = &buf[..n];
        if has_disallowed_text_control(chunk) {
            return Err("unsupported_type");
        }
        if let Some(ref mut h) = hasher {
            h.update(chunk);
        }
        let slice = if carry_len == 0 {
            chunk
        } else {
            combined[..carry_len].copy_from_slice(&carry[..carry_len]);
            combined[carry_len..carry_len + n].copy_from_slice(chunk);
            &combined[..carry_len + n]
        };
        match std::str::from_utf8(slice) {
            Ok(_) => {
                carry_len = 0;
            }
            Err(err) => {
                let valid = err.valid_up_to();
                if err.error_len().is_some() {
                    return Err("unsupported_type");
                }
                let rem = slice.len() - valid;
                if rem > carry.len() {
                    return Err("unsupported_type");
                }
                let tail = &slice[valid..];
                carry[..rem].copy_from_slice(tail);
                carry_len = rem;
            }
        }
        out.extend_from_slice(chunk);
    }

    if carry_len != 0 || total != size_bytes {
        return Err(if carry_len != 0 {
            "unsupported_type"
        } else {
            "invalid_metadata"
        });
    }
    if let (Some(h), Some(expected)) = (hasher, expected_sha256) {
        let actual = hex::encode(h.finalize());
        let matches: bool = actual.as_bytes().ct_eq(expected.as_bytes()).into();
        if !matches {
            return Err("invalid_metadata");
        }
    }
    Ok(Arc::from(out))
}

fn verify_image_file(mut file: File, stamp: FileStamp) -> Result<VerifiedFile, &'static str> {
    let size_bytes = stamp.len;
    if size_bytes == 0 || size_bytes > SESSION_IMAGE_MAX_SIZE_BYTES {
        return Err("too_large");
    }
    let prefix = read_prefix(&mut file, IMAGE_SNIFF_BYTES)?;
    let mime = match SessionImageMime::sniff_bytes(&prefix) {
        ImageSniffOutcome::Allowed(mime) => mime,
        ImageSniffOutcome::Disallowed(_) | ImageSniffOutcome::Unknown => {
            return Err("unsupported_type");
        }
    };
    let (width, height) = parse_image_dimensions(&mut file, mime, &prefix)?;
    if width == 0 || height == 0 {
        return Err("unsupported_type");
    }
    if (width as u64).saturating_mul(height as u64) > MAX_IMAGE_PIXELS {
        return Err("too_large");
    }
    Ok(VerifiedFile {
        file,
        stamp,
        kind: "image",
        mime_type: mime.as_str().to_owned(),
        size_bytes,
    })
}

fn verify_text_file(
    mut file: File,
    stamp: FileStamp,
    declared_mime: Option<&str>,
) -> Result<VerifiedFile, &'static str> {
    let size_bytes = stamp.len;
    let Some(mime) = normalize_text_mime(declared_mime) else {
        return Err("unsupported_type");
    };
    if size_bytes > MAX_TEXT_ASSET_BYTES {
        return Err("too_large");
    }
    let sample = read_prefix(&mut file, SESSION_FILE_PREVIEW_SNIFF_BYTES)?;
    let prefix = trimmed_utf8_prefix(&sample);
    if has_disallowed_text_control(prefix) || std::str::from_utf8(prefix).is_err() {
        return Err("unsupported_type");
    }
    Ok(VerifiedFile {
        file,
        stamp,
        kind: "text",
        mime_type: mime.to_owned(),
        size_bytes,
    })
}

fn resolve_candidate(
    store: &dyn LocalAssetStore,
    workspace_id: &WorkspaceId,
    sid: &str,
    candidate: &AssetCandidate,
) -> Result<(VerifiedFile, Option<String>), &'static str> {
    let base = store.session_files_dir(workspace_id);
    match &candidate.source {
        CandidateSource::Rejected(reason) => Err(*reason),
        CandidateSource::LocalImage { image_id } => {
            let mut last_err = "missing";
            for mime in SessionImageMime::ALL {
                let file_name = format!("{image_id}.{}", mime.canonical_ext());
                match open_verified_file(&base, sid, AssetSubdir::Images, &file_name) {
                    Ok((file, stamp)) => {
                        return verify_image_file(file, stamp).map(|v| (v, None));
                    }
                    Err("missing") => continue,
                    Err(err) => {
                        last_err = err;
                        break;
                    }
                }
            }
            Err(last_err)
        }
        CandidateSource::LocalSentFile {
            file_id,
            declared_mime,
            expected_sha256,
        } => {
            let (file, stamp) = open_verified_file(&base, sid, AssetSubdir::Files, file_id)?;
            verify_text_file(file, stamp, declared_mime.as_deref())
                .map(|v| (v, expected_sha256.clone()))
        }
        CandidateSource::LocalAttachment {
            file_name,
            declared_mime,
        } => {
            let (file, stamp) =
                open_verified_file(&base, sid, AssetSubdir::Attachments, file_name)?;
            match candidate.kind {
                CandidateKind::Image => verify_image_file(file, stamp).map(|v| (v, None)),
                CandidateKind::File => {
                    verify_text_file(file, stamp, declared_mime.as_deref()).map(|v| (v, None))
                }
            }
        }
    }
}

/// Reopen only the exact files represented in the original user turn.
/// Unlike preview, a resend passes the stored path back to the prompt
/// resolver. Matching just the tail of that path would not be sufficient.
pub(super) fn rewrite_asset_digests(
    media: Arc<dyn SessionAttachmentPort>,
    data_dir: PathBuf,
    ws: &WorkspaceId,
    machine_id: &str,
    sid: &str,
    blocks: &[Value],
) -> Result<Vec<[u8; 32]>, Error> {
    let _permit = global_limiter().try_acquire()?;
    let store = SessionFilesStore {
        media,
        data_dir,
        machine_id: machine_id.to_owned(),
    };
    let mut digests = Vec::with_capacity(blocks.len());
    for block in blocks {
        let candidate = match block.get("type").and_then(Value::as_str) {
            Some("image") => extract_image_candidate(block, sid, machine_id),
            Some("local_attachment") => extract_local_attachment_candidate(block, sid, machine_id),
            _ => return Err(Error::Unsupported),
        };
        let (mut verified, expected_sha256) =
            resolve_candidate(&store, ws, sid, &candidate).map_err(|_| Error::Unsupported)?;
        if let CandidateSource::LocalAttachment { file_name, .. } = &candidate.source {
            let base =
                fs::canonicalize(store.session_files_dir(ws)).map_err(|_| Error::Unsupported)?;
            let expected = base.join(sid).join("attachments").join(file_name);
            let raw = block
                .get("path")
                .and_then(Value::as_str)
                .ok_or(Error::Unsupported)?;
            if expected.as_os_str() != std::ffi::OsStr::new(raw) {
                return Err(Error::Unsupported);
            }
        }
        if block.get("sizeBytes").and_then(Value::as_u64) != Some(verified.size_bytes) {
            return Err(Error::Stale);
        }
        let digest = if verified.kind == "text" {
            let bytes = read_and_validate_text_file(
                &mut verified.file,
                verified.size_bytes,
                expected_sha256.as_deref(),
            )
            .map_err(|_| Error::Unsupported)?;
            Sha256::digest(&*bytes)
        } else {
            let mut hash = Sha256::new();
            let mut buffer = [0; READ_BUF_BYTES];
            verified.file.rewind().map_err(|_| Error::Unsupported)?;
            let mut remaining = verified.size_bytes;
            while remaining > 0 {
                let count = remaining.min(READ_BUF_BYTES as u64) as usize;
                verified
                    .file
                    .read_exact(&mut buffer[..count])
                    .map_err(|_| Error::Stale)?;
                hash.update(&buffer[..count]);
                remaining -= count as u64;
            }
            hash.finalize()
        };
        let after = verified.file.metadata().map_err(|_| Error::Stale)?;
        if file_stamp(&after) != verified.stamp {
            return Err(Error::Stale);
        }
        if block.get("sha256").is_some_and(|v| {
            !v.is_null()
                && v.as_str()
                    .is_none_or(|declared| !declared.eq_ignore_ascii_case(&hex::encode(digest)))
        }) {
            return Err(Error::Stale);
        }
        digests.push(digest.into());
    }
    Ok(digests)
}

pub(super) fn list_assets_with(
    store: &dyn LocalAssetStore,
    workspace_id: &WorkspaceId,
    sid: &SessionId,
    turn_id: &str,
    version: Revision,
    entry: &Value,
) -> Result<AssetListResponse, Error> {
    validate_turn_id(turn_id)?;
    let candidates = extract_candidates(entry, &sid.0, turn_id, version, store.machine_id())?;
    let mut items = Vec::with_capacity(candidates.len());
    for (index, candidate) in candidates.into_iter().enumerate() {
        let asset_id = compute_asset_id(sid, turn_id, version, index);
        match resolve_candidate(store, workspace_id, &sid.0, &candidate) {
            Ok((verified, _)) => items.push(AssetItem {
                asset_id,
                index,
                kind: verified.kind.to_owned(),
                name: candidate.name,
                mime_type: Some(verified.mime_type),
                size_bytes: Some(verified.size_bytes),
                readable: true,
                reason: None,
            }),
            Err(reason) => items.push(AssetItem {
                asset_id,
                index,
                kind: candidate.kind.as_str().to_owned(),
                name: candidate.name,
                mime_type: None,
                size_bytes: None,
                readable: false,
                reason: Some(reason.to_owned()),
            }),
        }
    }
    Ok(AssetListResponse {
        id: turn_id.to_owned(),
        version,
        items,
    })
}

fn map_resolve_error(reason: &'static str) -> Error {
    match reason {
        "symlink_rejected" | "cross_session" | "unauthorized_source" => Error::Unauthorized,
        "missing" => Error::Stale,
        "invalid_metadata" => Error::Unconfirmed,
        "too_large" | "unsupported_type" | "unsupported_remote" => Error::Unsupported,
        _ => Error::Unconfirmed,
    }
}

pub(super) struct ChunkParams<'a> {
    pub(super) turn_id: &'a str,
    pub(super) version: Revision,
    pub(super) asset_id: &'a str,
    pub(super) index: usize,
    pub(super) offset: u64,
    pub(super) length: usize,
}

#[cfg(test)]
fn read_asset_chunk_with(
    store: &dyn LocalAssetStore,
    workspace_id: &WorkspaceId,
    sid: &SessionId,
    entry: &Value,
    params: ChunkParams<'_>,
) -> Result<AssetChunkResponse, Error> {
    read_asset_chunk_leased_with(store, workspace_id, sid, entry, params, None)
}

pub(super) fn read_asset_chunk_leased_with(
    store: &dyn LocalAssetStore,
    workspace_id: &WorkspaceId,
    sid: &SessionId,
    entry: &Value,
    params: ChunkParams<'_>,
    lease: Option<(&TextLeaseKey, &Mutex<VerifiedTextLeases>, u64)>,
) -> Result<AssetChunkResponse, Error> {
    validate_turn_id(params.turn_id)?;
    if !(1..=MAX_CHUNK_BYTES).contains(&params.length) {
        return Err(Error::InvalidRequest);
    }
    let expected_id = compute_asset_id(sid, params.turn_id, params.version, params.index);
    if params.asset_id != expected_id {
        return Err(Error::Stale);
    }

    let candidates = extract_candidates(
        entry,
        &sid.0,
        params.turn_id,
        params.version,
        store.machine_id(),
    )?;
    let candidate = candidates.get(params.index).ok_or(Error::Stale)?;
    let (mut verified, expected_sha256) =
        match resolve_candidate(store, workspace_id, &sid.0, candidate) {
            Ok(resolved) => resolved,
            Err(reason) => {
                if let Some((key, table, _)) = lease {
                    table.lock().remove(key);
                }
                return Err(map_resolve_error(reason));
            }
        };

    if verified.kind == "text" {
        let cached = match lease {
            Some((key, table, now_ms)) if params.offset > 0 => {
                table.lock().get(key, verified.stamp, now_ms)
            }
            Some((key, table, _)) => {
                table.lock().remove(key);
                None
            }
            None => None,
        };
        let (mime_type, snapshot) = match cached {
            Some(hit) => hit,
            None => {
                let bytes = read_and_validate_text_file(
                    &mut verified.file,
                    verified.size_bytes,
                    expected_sha256.as_deref(),
                )
                .map_err(map_resolve_error)?;
                (verified.mime_type, bytes)
            }
        };
        let total_bytes = snapshot.len() as u64;
        if params.offset > total_bytes {
            return Err(Error::InvalidRequest);
        }
        let start = params.offset as usize;
        let to_read = (total_bytes - params.offset).min(params.length as u64) as usize;
        let end = start + to_read;
        let more = (end as u64) < total_bytes;
        if let Some((key, table, now_ms)) = lease {
            let mut guard = table.lock();
            if more {
                guard.insert(
                    key.clone(),
                    verified.stamp,
                    mime_type.clone(),
                    Arc::clone(&snapshot),
                    now_ms,
                );
            } else {
                guard.remove(key);
            }
        }
        return Ok(AssetChunkResponse {
            id: params.turn_id.to_owned(),
            version: params.version,
            asset_id: expected_id,
            index: params.index,
            kind: "text".to_owned(),
            mime_type,
            offset: params.offset,
            length: to_read,
            total_bytes,
            base64: STANDARD.encode(&snapshot[start..end]),
            more,
        });
    }

    if params.offset > verified.size_bytes {
        return Err(Error::InvalidRequest);
    }
    let remaining = verified.size_bytes - params.offset;
    let to_read = (remaining.min(params.length as u64)) as usize;
    let mut bytes = vec![0u8; to_read];
    if to_read > 0 {
        verified
            .file
            .seek(SeekFrom::Start(params.offset))
            .map_err(|_| Error::Unconfirmed)?;
        verified
            .file
            .read_exact(&mut bytes)
            .map_err(|_| Error::Unconfirmed)?;
    }
    let more = params.offset.saturating_add(to_read as u64) < verified.size_bytes;

    Ok(AssetChunkResponse {
        id: params.turn_id.to_owned(),
        version: params.version,
        asset_id: expected_id,
        index: params.index,
        kind: verified.kind.to_owned(),
        mime_type: verified.mime_type,
        offset: params.offset,
        length: to_read,
        total_bytes: verified.size_bytes,
        base64: STANDARD.encode(&bytes),
        more,
    })
}

impl Host {
    /// Authorized read-only metadata and bounded chunk access for `nextAssets`.
    pub(super) async fn assets(&self, data: Value) -> Result<Value, Error> {
        let req: AssetRequest = parse(data)?;
        let session_id = match &req {
            AssetRequest::List { session_id, id, .. } => {
                validate_turn_id(id)?;
                session_id.clone()
            }
            AssetRequest::Chunk {
                session_id,
                id,
                length,
                ..
            } => {
                validate_turn_id(id)?;
                let len = length.unwrap_or(DEFAULT_CHUNK_BYTES);
                if !(1..=MAX_CHUNK_BYTES).contains(&len) {
                    return Err(Error::InvalidRequest);
                }
                session_id.clone()
            }
        };

        self.verify().await?;
        self.session(&session_id)?;
        let permit = global_limiter().try_acquire()?;

        let turn_id = match &req {
            AssetRequest::List { id, .. } | AssetRequest::Chunk { id, .. } => id.clone(),
        };
        let entry = self
            .turn(&session_id, &turn_id)
            .await?
            .ok_or(Error::Stale)?;
        let runtime = self
            .server
            .agent_subsystem
            .active_runtime()
            .ok_or(Error::Busy)?;
        let media = runtime.session_attachments().ok_or(Error::Unsupported)?;
        let store = SessionFilesStore {
            media,
            data_dir: self.server.data_dir.clone(),
            machine_id: self.owner.machine.0.clone(),
        };
        let ws = self.owner.ws.clone();
        let conn_id = self.connection_id.clone();
        let scope_id = self.scope.0;
        let lease_key = match &req {
            AssetRequest::Chunk {
                session_id,
                id,
                version,
                asset_id,
                index,
                ..
            } => Some(TextLeaseKey {
                connection_id: conn_id,
                scope_id,
                workspace_id: ws.clone(),
                session_id: session_id.clone(),
                turn_id: id.clone(),
                version: *version,
                asset_id: asset_id.clone(),
                index: *index,
            }),
            AssetRequest::List { .. } => None,
        };
        let post_lease_key = lease_key.clone();
        let clock = Arc::clone(&self.server.ports.clock);

        let response = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            match req {
                AssetRequest::List {
                    session_id,
                    id,
                    version,
                } => wire(list_assets_with(
                    &store,
                    &ws,
                    &session_id,
                    &id,
                    version,
                    &entry,
                )?),
                AssetRequest::Chunk {
                    session_id,
                    id,
                    version,
                    asset_id,
                    index,
                    offset,
                    length,
                } => {
                    let now_ms = clock.now_monotonic_ms().as_u64();
                    wire(read_asset_chunk_leased_with(
                        &store,
                        &ws,
                        &session_id,
                        &entry,
                        ChunkParams {
                            turn_id: &id,
                            version,
                            asset_id: &asset_id,
                            index,
                            offset,
                            length: length.unwrap_or(DEFAULT_CHUNK_BYTES),
                        },
                        lease_key
                            .as_ref()
                            .map(|key| (key, global_text_leases(), now_ms)),
                    )?)
                }
            }
        })
        .await
        .map_err(|_| Error::Unconfirmed)??;

        if let Err(err) = self.verify().await {
            if let Some(key) = &post_lease_key {
                global_text_leases().lock().remove(key);
            }
            return Err(err);
        }
        if let Err(err) = self.session(&session_id) {
            if let Some(key) = &post_lease_key {
                global_text_leases().lock().remove(key);
            }
            return Err(err);
        }
        Ok(response)
    }
}
