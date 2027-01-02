//! Code Collab v3 Diff Details (`code-collab/v3-diff` with `path`/`paths`/`focusPath`)
//! and Chunked Batch Read (`code-collab/v3-diff-read`).
//!
//! Reuses `DiffV3Registry` snapshots from `diff_list_v3` and LTD1 evidence without
//! ever resolving arbitrary caller-supplied digests or reconstructing non-member paths.

use super::diff_list_v3::{self, SnapshotKind};
use super::{ResolvedV3Session, RuntimeCodeCollabRpc};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use flate2::Compression;
use flate2::write::GzEncoder;
use lody_app::{
    CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES, CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE,
    CODE_COLLAB_V3_MAX_LIMIT, CODE_COLLAB_V3_MAX_READ_RAW_BYTES, CodeCollabTextFormat,
    CodeCollabV3BlockEncoding, CodeCollabV3DiffBlobDescriptor, CodeCollabV3DiffDetail,
    CodeCollabV3DiffDetailStatus, CodeCollabV3DiffDetailsOk, CodeCollabV3DiffInlineBlocks,
    CodeCollabV3DiffInlinePatch, CodeCollabV3DiffPatchDescriptor, CodeCollabV3DiffReadItemErr,
    CodeCollabV3DiffReadItemError, CodeCollabV3DiffReadItemOk, CodeCollabV3DiffReadItemResult,
    CodeCollabV3DiffReadRequest, CodeCollabV3DiffReadResponse, CodeCollabV3DiffRequest,
    CodeCollabV3DiffResponse, CodeCollabV3DiffSide, CodeCollabV3DiffSource, CodeCollabV3ErrorCode,
    CodeCollabV3MessageBudget, CodeCollabV3OkStatus, CodeCollabV3PatchSegmentDescriptor,
    CodeCollabV3PatchStatus, CodeCollabV3ReadBlock, CodeCollabV3VerifiedFileRead, PortResult,
    SessionId, TurnId,
};
use lody_ports::{
    CODE_COLLAB_DIFF_MAX_RAW_BYTES, CodeCollabFilesPort, CodeCollabV3GitChangeCandidate,
    DiffStoreOldRawBytes, DiffStorePort, NonGitCurrentDiffDescriptor, TurnDiffFileDescriptor,
    TurnFileRawBytes,
};
use parking_lot::{Condvar, Mutex};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock};
use uuid::Uuid;

const GRANT_TTL_MS: i64 = 600_000;
const MAX_HANDLES: usize = 4_096;
const MAX_CURSORS: usize = 256;
const MAX_CACHED_BYTES: usize = 32 * 1024 * 1024;
const PATCH_MAX_INPUT_BYTES: usize = 512 * 1024;
const PATCH_MAX_LINES: usize = 4_000;
const PATCH_MAX_EDIT_DISTANCE: usize = 2_000;
const PATCH_SEGMENT_TARGET_BYTES: usize = 32 * 1024;
const DEFAULT_PATCH_SEGMENT_LIMIT: usize = 16;
const MEMBER_FILE_KEY_PREFIX: &str = "/lody-roots/";

// --- Same-version reconstruction coalescing ---

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct ReconstructKey {
    principal_key: String,
    workspace_id: String,
    session_id: String,
    owner_session_id: String,
    root_id: String,
    comparison_id: String,
    path: String,
    side_tag: u8,
    version: String,
}

#[derive(Clone)]
enum ReconstructOutcome {
    Ok(Arc<Vec<u8>>),
    Err(CodeCollabV3ErrorCode),
}

struct ReconstructSlot {
    outcome: Mutex<Option<ReconstructOutcome>>,
    ready: Condvar,
}

impl ReconstructSlot {
    fn new() -> Self {
        Self {
            outcome: Mutex::new(None),
            ready: Condvar::new(),
        }
    }

    fn complete(&self, res: ReconstructOutcome) {
        let mut guard = self.outcome.lock();
        *guard = Some(res);
        self.ready.notify_all();
    }

    fn wait(&self) -> ReconstructOutcome {
        let mut guard = self.outcome.lock();
        while guard.is_none() {
            self.ready.wait(&mut guard);
        }
        guard
            .clone()
            .unwrap_or(ReconstructOutcome::Err(CodeCollabV3ErrorCode::Unavailable))
    }
}

static RECONSTRUCT_FLIGHTS: LazyLock<Mutex<HashMap<ReconstructKey, Arc<ReconstructSlot>>>> =
    LazyLock::new(Mutex::default);

struct ReconstructLeader {
    key: ReconstructKey,
    slot: Arc<ReconstructSlot>,
    completed: bool,
}

impl ReconstructLeader {
    fn finish(mut self, outcome: ReconstructOutcome) {
        RECONSTRUCT_FLIGHTS.lock().remove(&self.key);
        self.slot.complete(outcome);
        self.completed = true;
    }
}

impl Drop for ReconstructLeader {
    fn drop(&mut self) {
        if !self.completed {
            RECONSTRUCT_FLIGHTS.lock().remove(&self.key);
            self.slot
                .complete(ReconstructOutcome::Err(CodeCollabV3ErrorCode::Unavailable));
        }
    }
}

enum ReconstructRole {
    Leader(Box<ReconstructLeader>),
    Follower(Arc<ReconstructSlot>),
}

fn acquire_reconstruct_flight(key: ReconstructKey) -> ReconstructRole {
    let mut flights = RECONSTRUCT_FLIGHTS.lock();
    if let Some(existing) = flights.get(&key) {
        return ReconstructRole::Follower(Arc::clone(existing));
    }
    let slot = Arc::new(ReconstructSlot::new());
    flights.insert(key.clone(), Arc::clone(&slot));
    ReconstructRole::Leader(Box::new(ReconstructLeader {
        key,
        slot,
        completed: false,
    }))
}

// --- Handle, byte cache & continuation registry ---

#[derive(Clone, PartialEq, Eq)]
struct HandleDomain {
    principal_key: String,
    host_instance: String,
    capability_generation: u64,
    workspace_id: String,
    session_id: String,
    owner_session_id: String,
    root_id: String,
    root_path: PathBuf,
    comparison_id: String,
}

impl HandleDomain {
    fn from_resolved(
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        comparison_id: &str,
    ) -> Self {
        Self {
            principal_key: resolved.principal_key.clone(),
            host_instance: host_instance.to_string(),
            capability_generation,
            workspace_id: resolved.workspace_id.0.clone(),
            session_id: resolved.session_id.0.clone(),
            owner_session_id: resolved.owner_session_id.clone(),
            root_id: resolved.root_id.clone(),
            root_path: resolved.root.clone(),
            comparison_id: comparison_id.to_string(),
        }
    }
}

#[derive(Clone)]
enum DiffHandleSource {
    GitBlob {
        oid: String,
    },
    Disk {
        rel_path: String,
        disk_version: String,
    },
    TurnSnapshot {
        turn_id: String,
        store_session: SessionId,
        store_path: String,
        is_new: bool,
    },
    NonGitBase {
        owner_session: SessionId,
        store_path: String,
    },
    PatchBytes(Arc<Vec<u8>>),
}

#[derive(Clone)]
struct DiffHandleEntry {
    domain: HandleDomain,
    path: String,
    previous_path: Option<String>,
    is_current_source: bool,
    side_tag: u8,
    version: String,
    raw_bytes: u64,
    digest: String,
    source: DiffHandleSource,
    retained_bytes: usize,
    last_accessed_ms: i64,
    access_seq: u64,
}

#[derive(Clone)]
struct CachedBytesEntry {
    bytes: Arc<Vec<u8>>,
    last_accessed_ms: i64,
    access_seq: u64,
}

#[derive(Clone)]
struct BatchCursorEntry {
    domain: HandleDomain,
    source_key: String,
    paths: Vec<String>,
    limit: usize,
    next_offset: usize,
    cached_page: Option<CodeCollabV3DiffResponse>,
    last_accessed_ms: i64,
}

#[derive(Clone)]
struct PatchCursorEntry {
    domain: HandleDomain,
    source_key: String,
    path: String,
    limit: usize,
    previous_path: Option<String>,
    base_desc: Option<CodeCollabV3DiffBlobDescriptor>,
    head_desc: Option<CodeCollabV3DiffBlobDescriptor>,
    segments: Vec<CodeCollabV3PatchSegmentDescriptor>,
    next_index: usize,
    cached_page: Option<CodeCollabV3DiffResponse>,
    last_accessed_ms: i64,
}

#[derive(Default)]
pub(crate) struct DiffDetailV3Registry {
    seq: u64,
    handles: HashMap<String, DiffHandleEntry>,
    handle_order: VecDeque<(String, u64)>,
    handle_patch_bytes: usize,
    byte_cache: HashMap<ReconstructKey, CachedBytesEntry>,
    byte_cache_order: VecDeque<(ReconstructKey, u64)>,
    cached_bytes: usize,
    batch_cursors: HashMap<String, BatchCursorEntry>,
    batch_cursor_order: VecDeque<String>,
    patch_cursors: HashMap<String, PatchCursorEntry>,
    patch_cursor_order: VecDeque<String>,
}

impl DiffDetailV3Registry {
    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    fn recompute_retained_bytes(&mut self) {
        self.handle_patch_bytes = self.handles.values().map(|h| h.retained_bytes).sum();
        self.cached_bytes = self.byte_cache.values().map(|e| e.bytes.len()).sum();
    }

    fn compact_handle_order(&mut self) {
        if self.handle_order.len() > self.handles.len().saturating_mul(2).max(64) {
            self.handle_order
                .retain(|(id, seq)| self.handles.get(id).is_some_and(|h| h.access_seq == *seq));
        }
    }

    fn compact_byte_cache_order(&mut self) {
        if self.byte_cache_order.len() > self.byte_cache.len().saturating_mul(2).max(64) {
            self.byte_cache_order.retain(|(key, seq)| {
                self.byte_cache
                    .get(key)
                    .is_some_and(|e| e.access_seq == *seq)
            });
        }
    }

    fn enforce_memory_limits(&mut self, max_handles: usize, max_bytes: usize) {
        while self.handles.len() > max_handles {
            let Some((oldest, seq)) = self.handle_order.pop_front() else {
                break;
            };
            if self
                .handles
                .get(&oldest)
                .is_some_and(|h| h.access_seq == seq)
                && let Some(removed) = self.handles.remove(&oldest)
            {
                self.handle_patch_bytes = self
                    .handle_patch_bytes
                    .saturating_sub(removed.retained_bytes);
            }
        }

        // First evict byte_cache entries to satisfy combined byte cap.
        while self.cached_bytes.saturating_add(self.handle_patch_bytes) > max_bytes {
            let Some((oldest_key, seq)) = self.byte_cache_order.pop_front() else {
                break;
            };
            if self
                .byte_cache
                .get(&oldest_key)
                .is_some_and(|e| e.access_seq == seq)
                && let Some(removed) = self.byte_cache.remove(&oldest_key)
            {
                self.cached_bytes = self.cached_bytes.saturating_sub(removed.bytes.len());
            }
        }

        // If PatchBytes handles alone still exceed the combined cap, evict oldest handles.
        while self.cached_bytes.saturating_add(self.handle_patch_bytes) > max_bytes {
            let Some((oldest, seq)) = self.handle_order.pop_front() else {
                break;
            };
            if self
                .handles
                .get(&oldest)
                .is_some_and(|h| h.access_seq == seq)
                && let Some(removed) = self.handles.remove(&oldest)
            {
                self.handle_patch_bytes = self
                    .handle_patch_bytes
                    .saturating_sub(removed.retained_bytes);
            }
        }

        self.compact_handle_order();
        self.compact_byte_cache_order();
    }

    pub(super) fn purge_session(&mut self, workspace: &str, session: &str) {
        self.handles
            .retain(|_, h| h.domain.workspace_id != workspace || h.domain.session_id != session);
        self.handle_order
            .retain(|(id, seq)| self.handles.get(id).is_some_and(|h| h.access_seq == *seq));

        self.byte_cache
            .retain(|k, _| k.workspace_id != workspace || k.session_id != session);
        self.byte_cache_order
            .retain(|(k, seq)| self.byte_cache.get(k).is_some_and(|e| e.access_seq == *seq));
        self.recompute_retained_bytes();

        self.batch_cursors
            .retain(|_, c| c.domain.workspace_id != workspace || c.domain.session_id != session);
        self.batch_cursor_order
            .retain(|id| self.batch_cursors.contains_key(id));

        self.patch_cursors
            .retain(|_, c| c.domain.workspace_id != workspace || c.domain.session_id != session);
        self.patch_cursor_order
            .retain(|id| self.patch_cursors.contains_key(id));
    }

    pub(super) fn purge_principal(&mut self, workspace: &str, session: &str, principal_key: &str) {
        self.handles.retain(|_, h| {
            !(h.domain.workspace_id == workspace
                && h.domain.session_id == session
                && h.domain.principal_key == principal_key)
        });
        self.handle_order
            .retain(|(id, seq)| self.handles.get(id).is_some_and(|h| h.access_seq == *seq));

        self.byte_cache.retain(|k, _| {
            !(k.workspace_id == workspace
                && k.session_id == session
                && k.principal_key == principal_key)
        });
        self.byte_cache_order
            .retain(|(k, seq)| self.byte_cache.get(k).is_some_and(|e| e.access_seq == *seq));
        self.recompute_retained_bytes();

        self.batch_cursors.retain(|_, c| {
            !(c.domain.workspace_id == workspace
                && c.domain.session_id == session
                && c.domain.principal_key == principal_key)
        });
        self.batch_cursor_order
            .retain(|id| self.batch_cursors.contains_key(id));

        self.patch_cursors.retain(|_, c| {
            !(c.domain.workspace_id == workspace
                && c.domain.session_id == session
                && c.domain.principal_key == principal_key)
        });
        self.patch_cursor_order
            .retain(|id| self.patch_cursors.contains_key(id));
    }

    pub(super) fn purge_comparison(&mut self, comparison_id: &str) {
        self.handles
            .retain(|_, h| h.domain.comparison_id != comparison_id);
        self.handle_order
            .retain(|(id, seq)| self.handles.get(id).is_some_and(|h| h.access_seq == *seq));
        self.byte_cache
            .retain(|k, _| k.comparison_id != comparison_id);
        self.byte_cache_order
            .retain(|(k, seq)| self.byte_cache.get(k).is_some_and(|e| e.access_seq == *seq));
        self.recompute_retained_bytes();
        self.batch_cursors
            .retain(|_, c| c.domain.comparison_id != comparison_id);
        self.batch_cursor_order
            .retain(|id| self.batch_cursors.contains_key(id));
        self.patch_cursors
            .retain(|_, c| c.domain.comparison_id != comparison_id);
        self.patch_cursor_order
            .retain(|id| self.patch_cursors.contains_key(id));
    }

    fn purge_expired(&mut self, host_instance: &str, now_ms: i64) {
        self.handles.retain(|_, h| {
            h.domain.host_instance != host_instance || now_ms - h.last_accessed_ms < GRANT_TTL_MS
        });
        self.handle_order
            .retain(|(id, seq)| self.handles.get(id).is_some_and(|h| h.access_seq == *seq));

        self.byte_cache
            .retain(|_, e| now_ms - e.last_accessed_ms < GRANT_TTL_MS);
        self.byte_cache_order
            .retain(|(k, seq)| self.byte_cache.get(k).is_some_and(|e| e.access_seq == *seq));
        self.recompute_retained_bytes();

        self.batch_cursors.retain(|_, c| {
            c.domain.host_instance != host_instance || now_ms - c.last_accessed_ms < GRANT_TTL_MS
        });
        self.batch_cursor_order
            .retain(|id| self.batch_cursors.contains_key(id));

        self.patch_cursors.retain(|_, c| {
            c.domain.host_instance != host_instance || now_ms - c.last_accessed_ms < GRANT_TTL_MS
        });
        self.patch_cursor_order
            .retain(|id| self.patch_cursors.contains_key(id));
    }

    fn issue_handle(&mut self, mut entry: DiffHandleEntry) -> String {
        let id = format!("dh_{}", Uuid::new_v4().simple());
        let seq = self.next_seq();
        let retained = match &entry.source {
            DiffHandleSource::PatchBytes(arc) => arc.len(),
            _ => 0,
        };
        entry.retained_bytes = retained;
        entry.access_seq = seq;
        self.handle_patch_bytes = self.handle_patch_bytes.saturating_add(retained);
        self.handles.insert(id.clone(), entry);
        self.handle_order.push_back((id.clone(), seq));
        self.enforce_memory_limits(MAX_HANDLES, MAX_CACHED_BYTES);
        id
    }

    fn touch_handle(&mut self, handle_id: &str, now_ms: i64) -> Option<DiffHandleEntry> {
        let seq = self.next_seq();
        let entry = self.handles.get_mut(handle_id)?;
        entry.last_accessed_ms = now_ms;
        entry.access_seq = seq;
        let cloned = entry.clone();
        self.handle_order.push_back((handle_id.to_string(), seq));
        self.compact_handle_order();
        Some(cloned)
    }

    fn cache_bytes(&mut self, key: ReconstructKey, bytes: Arc<Vec<u8>>, now_ms: i64) {
        if bytes.len() > MAX_CACHED_BYTES / 2 {
            return;
        }
        if let Some(old) = self.byte_cache.remove(&key) {
            self.cached_bytes = self.cached_bytes.saturating_sub(old.bytes.len());
        }
        let seq = self.next_seq();
        self.cached_bytes = self.cached_bytes.saturating_add(bytes.len());
        self.byte_cache.insert(
            key.clone(),
            CachedBytesEntry {
                bytes,
                last_accessed_ms: now_ms,
                access_seq: seq,
            },
        );
        self.byte_cache_order.push_back((key, seq));
        self.enforce_memory_limits(MAX_HANDLES, MAX_CACHED_BYTES);
    }

    fn get_cached_bytes(&mut self, key: &ReconstructKey, now_ms: i64) -> Option<Arc<Vec<u8>>> {
        let expired = self
            .byte_cache
            .get(key)
            .is_some_and(|e| now_ms - e.last_accessed_ms >= GRANT_TTL_MS);
        if expired {
            if let Some(removed) = self.byte_cache.remove(key) {
                self.cached_bytes = self.cached_bytes.saturating_sub(removed.bytes.len());
            }
            self.compact_byte_cache_order();
            return None;
        }
        let seq = self.next_seq();
        let entry = self.byte_cache.get_mut(key)?;
        entry.last_accessed_ms = now_ms;
        entry.access_seq = seq;
        let bytes = Arc::clone(&entry.bytes);
        self.byte_cache_order.push_back((key.clone(), seq));
        self.compact_byte_cache_order();
        Some(bytes)
    }

    fn insert_batch_cursor(&mut self, entry: BatchCursorEntry) -> String {
        let id = format!("dbc_{}", Uuid::new_v4().simple());
        self.batch_cursors.insert(id.clone(), entry);
        self.batch_cursor_order.push_back(id.clone());
        while self.batch_cursors.len() > MAX_CURSORS {
            let Some(oldest) = self.batch_cursor_order.pop_front() else {
                break;
            };
            self.batch_cursors.remove(&oldest);
        }
        id
    }

    fn insert_patch_cursor(&mut self, entry: PatchCursorEntry) -> String {
        let id = format!("dpc_{}", Uuid::new_v4().simple());
        self.patch_cursors.insert(id.clone(), entry);
        self.patch_cursor_order.push_back(id.clone());
        while self.patch_cursors.len() > MAX_CURSORS {
            let Some(oldest) = self.patch_cursor_order.pop_front() else {
                break;
            };
            self.patch_cursors.remove(&oldest);
        }
        id
    }
}

// --- Snapshot member descriptor ---

#[derive(Clone)]
enum MemberRecord {
    Git {
        candidate: CodeCollabV3GitChangeCandidate,
    },
    NonGit {
        descriptor: NonGitCurrentDiffDescriptor,
        owner_session: SessionId,
    },
    Turn {
        turn_id: String,
        store_session: SessionId,
        descriptor: TurnDiffFileDescriptor,
    },
}

struct ResolvedComparison {
    comparison_id: String,
    base: Option<String>,
    is_current_source: bool,
    member_lookup: HashMap<String, MemberRecord>,
}

fn is_path_sensitive_for_remote(
    resolved: &ResolvedV3Session,
    path: &str,
    previous_path: Option<&str>,
) -> bool {
    if !resolved.is_remote {
        return false;
    }
    let sensitive = super::remote_sensitive_path::RemoteSensitiveMatcher::for_root(&resolved.root);
    sensitive.is_sensitive_rel(&resolved.root, path)
        || previous_path.is_some_and(|prev| sensitive.is_sensitive_rel(&resolved.root, prev))
}

fn is_member_sensitive_for_remote(resolved: &ResolvedV3Session, member: &MemberRecord) -> bool {
    match member {
        MemberRecord::Git { candidate } => is_path_sensitive_for_remote(
            resolved,
            &candidate.path,
            candidate.previous_path.as_deref(),
        ),
        MemberRecord::NonGit { descriptor, .. } => {
            is_path_sensitive_for_remote(resolved, &descriptor.relative_path, None)
        }
        MemberRecord::Turn { descriptor, .. } => {
            is_path_sensitive_for_remote(resolved, &descriptor.relative_path, None)
        }
    }
}

fn is_handle_sensitive_for_remote(resolved: &ResolvedV3Session, entry: &DiffHandleEntry) -> bool {
    if !resolved.is_remote {
        return false;
    }
    let sensitive = super::remote_sensitive_path::RemoteSensitiveMatcher::for_root(&resolved.root);
    if sensitive.is_sensitive_rel(&resolved.root, &entry.path)
        || entry
            .previous_path
            .as_deref()
            .is_some_and(|prev| sensitive.is_sensitive_rel(&resolved.root, prev))
    {
        return true;
    }
    if let DiffHandleSource::Disk { rel_path, .. } = &entry.source
        && sensitive.is_sensitive_rel(&resolved.root, rel_path)
    {
        return true;
    }
    false
}

fn store_path_for_root(root_id: &str, rel_path: &str) -> String {
    if root_id == "main" {
        rel_path.to_string()
    } else {
        format!("{MEMBER_FILE_KEY_PREFIX}{root_id}/{rel_path}")
    }
}

fn sha256_digest(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

fn detect_format(bytes: &[u8], text: &str) -> CodeCollabTextFormat {
    let has_crlf = text.contains("\r\n");
    let stripped = if has_crlf {
        text.replace("\r\n", "")
    } else {
        String::new()
    };
    let check = if has_crlf { stripped.as_str() } else { text };
    let bare_lf = check.contains('\n');
    let bare_cr = check.contains('\r');
    let eol = match (has_crlf, bare_lf, bare_cr) {
        (_, _, true) | (true, true, _) => "mixed",
        (true, false, false) => "crlf",
        (false, true, false) => "lf",
        (false, false, false) => "unknown",
    };
    CodeCollabTextFormat {
        encoding: "utf8".to_string(),
        bom: Some(bytes.starts_with(&[0xEF, 0xBB, 0xBF])),
        eol: Some(eol.to_string()),
    }
}

fn accepts_gzip(req_encodings: Option<&[CodeCollabV3BlockEncoding]>) -> bool {
    req_encodings.is_some_and(|list| list.contains(&CodeCollabV3BlockEncoding::Gzip))
}

fn encode_single_block(
    raw: &[u8],
    offset: u64,
    total_bytes: u64,
    version: &str,
    allow_gzip: bool,
) -> CodeCollabV3ReadBlock {
    debug_assert!(!raw.is_empty() && raw.len() <= CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES);
    let block_digest = sha256_digest(raw);
    if allow_gzip {
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        if encoder.write_all(raw).is_ok()
            && let Ok(compressed) = encoder.finish()
            && !compressed.is_empty()
            && compressed.len() < raw.len()
            && compressed.len() <= CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES
        {
            return CodeCollabV3ReadBlock {
                version: version.to_string(),
                offset,
                raw_length: raw.len(),
                total_bytes,
                encoding: CodeCollabV3BlockEncoding::Gzip,
                encoded_length: compressed.len(),
                block_digest,
                data: BASE64_STANDARD.encode(&compressed),
            };
        }
    }
    CodeCollabV3ReadBlock {
        version: version.to_string(),
        offset,
        raw_length: raw.len(),
        total_bytes,
        encoding: CodeCollabV3BlockEncoding::Raw,
        encoded_length: raw.len(),
        block_digest,
        data: BASE64_STANDARD.encode(raw),
    }
}

fn encode_all_blocks(
    raw: &[u8],
    base_offset: u64,
    total_bytes: u64,
    version: &str,
    allow_gzip: bool,
) -> Option<Vec<CodeCollabV3ReadBlock>> {
    if raw.len() > CODE_COLLAB_V3_MAX_READ_RAW_BYTES {
        return None;
    }
    if raw.is_empty() {
        return Some(Vec::new());
    }
    let mut blocks = Vec::new();
    let mut pos = 0usize;
    while pos < raw.len() {
        if blocks.len() >= CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE {
            return None;
        }
        let end = (pos + CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES).min(raw.len());
        blocks.push(encode_single_block(
            &raw[pos..end],
            base_offset + pos as u64,
            total_bytes,
            version,
            allow_gzip,
        ));
        pos = end;
    }
    Some(blocks)
}

#[path = "diff_detail_v3/patch.rs"]
mod patch;

use patch::{PatchBuildOutcome, RawPatchSegment, build_patch_segments};

// --- Side evaluation & detail construction ---

enum SideEval {
    Missing,
    Binary,
    TooLarge,
    Unavailable,
    Stale,
    Text {
        bytes: Arc<Vec<u8>>,
        format: CodeCollabTextFormat,
        digest: String,
        version: String,
        source: DiffHandleSource,
    },
}

struct BuiltMemberDetail {
    detail: CodeCollabV3DiffDetail,
    all_patch_segments: Vec<CodeCollabV3PatchSegmentDescriptor>,
    raw_segments: Option<Vec<RawPatchSegment>>,
    single_side: Option<(Arc<Vec<u8>>, CodeCollabV3DiffSide)>,
}

struct InlineAttachOptions<'a> {
    inline_budget_bytes: usize,
    known_keys: &'a HashSet<&'a str>,
    allow_gzip: bool,
    budget: CodeCollabV3MessageBudget,
}

pub(super) struct FocusDetailInput<'a> {
    pub(super) rpc: &'a RuntimeCodeCollabRpc,
    pub(super) files: &'a dyn CodeCollabFilesPort,
    pub(super) resolved: &'a ResolvedV3Session,
    pub(super) req: &'a CodeCollabV3DiffRequest,
    pub(super) comparison_id: &'a str,
    pub(super) focus_path: &'a str,
    pub(super) base_page: &'a lody_app::CodeCollabV3DiffPage,
    pub(super) budget: CodeCollabV3MessageBudget,
    pub(super) now_ms: i64,
}

struct DetailBuildContext<'a> {
    rpc: &'a RuntimeCodeCollabRpc,
    files: &'a dyn CodeCollabFilesPort,
    diff_store: &'a dyn DiffStorePort,
    resolved: &'a ResolvedV3Session,
    host_instance: &'a str,
    capability_generation: u64,
    now_ms: i64,
}

impl DetailBuildContext<'_> {
    fn resolve_or_create_comparison(
        &self,
        req: &CodeCollabV3DiffRequest,
        requested_paths: &[&str],
    ) -> PortResult<Result<ResolvedComparison, CodeCollabV3ErrorCode>> {
        if let Some(cid) = req.comparison_id.as_deref() {
            return self.lookup_existing_comparison(cid, Some(&req.source), Some(requested_paths));
        }

        // Single-file detail without `comparisonId`: fix a new comparison snapshot and register it.
        match diff_list_v3::create_and_register_snapshot_for_detail(
            self.rpc,
            self.files,
            self.resolved,
            req,
            self.now_ms,
        )? {
            Ok(cid) => {
                self.lookup_existing_comparison(&cid, Some(&req.source), Some(requested_paths))
            }
            Err(code) => Ok(Err(code)),
        }
    }

    fn lookup_existing_comparison(
        &self,
        comparison_id: &str,
        expected_source: Option<&CodeCollabV3DiffSource>,
        requested_paths: Option<&[&str]>,
    ) -> PortResult<Result<ResolvedComparison, CodeCollabV3ErrorCode>> {
        let lookup = {
            let mut reg = self.rpc.runtime.code_collab_v3_diff.lock();
            reg.purge_expired(self.host_instance, self.now_ms);
            let Some(snap) = reg.snapshots.get_mut(comparison_id) else {
                return Ok(Err(CodeCollabV3ErrorCode::Stale));
            };
            let domain_matches = snap.binding.principal_key == self.resolved.principal_key
                && snap.binding.root_path == self.resolved.root
                && snap.binding.host_instance == self.host_instance
                && snap.binding.capability_generation == self.capability_generation
                && snap.binding.workspace_id == self.resolved.workspace_id.0
                && snap.binding.session_id == self.resolved.session_id.0
                && snap.binding.owner_session_id == self.resolved.owner_session_id
                && snap.binding.root_id == self.resolved.root_id;
            if !domain_matches {
                return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
            }
            if let Some(src) = expected_source
                && snap.binding.base_source_key() != diff_list_v3::base_source_key(src)
            {
                return Ok(Err(CodeCollabV3ErrorCode::Stale));
            }
            snap.last_accessed_ms = self.now_ms;

            // O(1) lookup ONLY for explicitly requested paths (zero item cloning for `v3-diff-read`).
            let mut member_lookup =
                HashMap::with_capacity(requested_paths.map_or(0, <[&str]>::len));
            let turn_info = match &snap.kind {
                SnapshotKind::Turn {
                    turn_id,
                    store_session,
                    ..
                } => Some((turn_id.clone(), store_session.clone())),
                _ => None,
            };
            if let Some(paths) = requested_paths {
                for &req_path in paths {
                    let Some(idx) = snap.find_path_index(req_path) else {
                        continue;
                    };
                    match &snap.kind {
                        SnapshotKind::GitCurrent { items } => {
                            if let Some(item) = items.get(idx) {
                                member_lookup.insert(
                                    item.path.clone(),
                                    MemberRecord::Git {
                                        candidate: item.clone(),
                                    },
                                );
                            }
                        }
                        SnapshotKind::NonGitCurrent { items } => {
                            if let Some(item) = items.get(idx) {
                                member_lookup.insert(
                                    item.relative_path.clone(),
                                    MemberRecord::NonGit {
                                        descriptor: item.clone(),
                                        owner_session: SessionId(
                                            self.resolved.owner_session_id.clone(),
                                        ),
                                    },
                                );
                            }
                        }
                        SnapshotKind::Turn {
                            turn_id,
                            store_session,
                            items,
                        } => {
                            if let Some(item) = items.get(idx) {
                                member_lookup.insert(
                                    item.relative_path.clone(),
                                    MemberRecord::Turn {
                                        turn_id: turn_id.clone(),
                                        store_session: store_session.clone(),
                                        descriptor: item.clone(),
                                    },
                                );
                            }
                        }
                    }
                }
            }

            (
                snap.base.clone(),
                snap.head_oid.clone(),
                snap.explicit_scope,
                turn_info,
                member_lookup,
            )
        };

        let (base, head_oid, stored_scope, turn_info, member_lookup) = lookup;

        // Re-verify live baseline or Turn retention before using the snapshot.
        if let Some((turn_id, store_session)) = &turn_info {
            let tid = TurnId(turn_id.clone());
            let exists = self.diff_store.turn_exists(
                &self.resolved.workspace_id,
                store_session,
                &tid,
                self.now_ms,
            )?;
            if !exists {
                self.rpc
                    .runtime
                    .code_collab_v3_diff
                    .lock()
                    .snapshots
                    .remove(comparison_id);
                self.rpc
                    .runtime
                    .code_collab_v3_diff_detail
                    .lock()
                    .purge_comparison(comparison_id);
                return Ok(Err(CodeCollabV3ErrorCode::TurnUnavailable));
            }
        } else {
            let explicit_scope = match expected_source {
                Some(CodeCollabV3DiffSource::Current { scope }) => *scope,
                _ => stored_scope,
            };
            let unchanged = diff_list_v3::check_current_baseline_unchanged(
                self.files,
                self.resolved,
                explicit_scope,
                base.as_deref(),
                head_oid.as_deref(),
            )?;
            if !unchanged {
                return Ok(Err(CodeCollabV3ErrorCode::Stale));
            }
        }

        Ok(Ok(ResolvedComparison {
            comparison_id: comparison_id.to_string(),
            base: base.map(|b| super::project_group::display_base(&b).to_owned()),
            is_current_source: turn_info.is_none(),
            member_lookup,
        }))
    }

    fn reconstruct_coalesced(
        &self,
        key: ReconstructKey,
        loader: impl FnOnce() -> Result<Vec<u8>, CodeCollabV3ErrorCode>,
    ) -> Result<Arc<Vec<u8>>, CodeCollabV3ErrorCode> {
        {
            let mut reg = self.rpc.runtime.code_collab_v3_diff_detail.lock();
            if let Some(hit) = reg.get_cached_bytes(&key, self.now_ms) {
                return Ok(hit);
            }
        }

        match acquire_reconstruct_flight(key.clone()) {
            ReconstructRole::Follower(slot) => match slot.wait() {
                ReconstructOutcome::Ok(bytes) => Ok(bytes),
                ReconstructOutcome::Err(code) => Err(code),
            },
            ReconstructRole::Leader(guard) => match loader() {
                Ok(raw) => {
                    let arc = Arc::new(raw);
                    self.rpc
                        .runtime
                        .code_collab_v3_diff_detail
                        .lock()
                        .cache_bytes(key, Arc::clone(&arc), self.now_ms);
                    guard.finish(ReconstructOutcome::Ok(Arc::clone(&arc)));
                    Ok(arc)
                }
                Err(code) => {
                    guard.finish(ReconstructOutcome::Err(code));
                    Err(code)
                }
            },
        }
    }

    fn classify_bytes(
        &self,
        bytes: Arc<Vec<u8>>,
        version: String,
        source: DiffHandleSource,
    ) -> SideEval {
        if bytes.len() > CODE_COLLAB_DIFF_MAX_RAW_BYTES {
            return SideEval::TooLarge;
        }
        if bytes.contains(&0) {
            return SideEval::Binary;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            return SideEval::Binary;
        };
        let format = detect_format(&bytes, text);
        let digest = sha256_digest(&bytes);
        SideEval::Text {
            bytes,
            format,
            digest,
            version,
            source,
        }
    }

    fn build_member_detail(
        &self,
        comparison_id: &str,
        member: &MemberRecord,
        want_patch: bool,
    ) -> PortResult<BuiltMemberDetail> {
        let is_current_source = matches!(
            member,
            MemberRecord::Git { .. } | MemberRecord::NonGit { .. }
        );
        let domain = HandleDomain::from_resolved(
            self.resolved,
            self.host_instance,
            self.capability_generation,
            comparison_id,
        );

        let (path, previous_path, mode_changed, base_eval, head_eval) = match member {
            MemberRecord::Git { candidate } => {
                if candidate.is_non_utf8 {
                    return Ok(BuiltMemberDetail {
                        detail: unavailable_detail(
                            candidate.path.clone(),
                            candidate.previous_path.clone(),
                        ),
                        all_patch_segments: Vec::new(),
                        raw_segments: None,
                        single_side: None,
                    });
                }
                let mode_changed = !candidate.is_untracked
                    && !candidate.old_mode.is_empty()
                    && !candidate.new_mode.is_empty()
                    && candidate.old_mode != candidate.new_mode;

                let base_eval = if candidate.is_untracked
                    || candidate.old_oid.is_empty()
                    || candidate.old_oid.bytes().all(|b| b == b'0')
                {
                    SideEval::Missing
                } else {
                    let version = format!("git:{}", candidate.old_oid);
                    let key = ReconstructKey {
                        principal_key: self.resolved.principal_key.clone(),
                        workspace_id: self.resolved.workspace_id.0.clone(),
                        session_id: self.resolved.session_id.0.clone(),
                        owner_session_id: self.resolved.owner_session_id.clone(),
                        root_id: self.resolved.root_id.clone(),
                        comparison_id: comparison_id.to_string(),
                        path: candidate.path.clone(),
                        side_tag: 0,
                        version: version.clone(),
                    };
                    let mut special = None;
                    let res = self.reconstruct_coalesced(key, || {
                        match self
                            .resolved
                            .diff_root()
                            .read_v3_blob(self.files, &candidate.old_oid)
                        {
                            Ok(CodeCollabV3VerifiedFileRead::Bytes { bytes, .. }) => Ok(bytes),
                            Ok(CodeCollabV3VerifiedFileRead::Missing) => {
                                special = Some(SideEval::Missing);
                                Err(CodeCollabV3ErrorCode::Unavailable)
                            }
                            Ok(CodeCollabV3VerifiedFileRead::Unsupported) => {
                                special = Some(SideEval::Binary);
                                Err(CodeCollabV3ErrorCode::Unavailable)
                            }
                            Ok(CodeCollabV3VerifiedFileRead::TooLarge) => {
                                special = Some(SideEval::TooLarge);
                                Err(CodeCollabV3ErrorCode::Unavailable)
                            }
                            Ok(CodeCollabV3VerifiedFileRead::Stale) => {
                                special = Some(SideEval::Stale);
                                Err(CodeCollabV3ErrorCode::Stale)
                            }
                            Err(_) => Err(CodeCollabV3ErrorCode::Unavailable),
                        }
                    });
                    match (res, special) {
                        (Ok(bytes), _) => self.classify_bytes(
                            bytes,
                            version,
                            DiffHandleSource::GitBlob {
                                oid: candidate.old_oid.clone(),
                            },
                        ),
                        (Err(_), Some(s)) => s,
                        (Err(CodeCollabV3ErrorCode::Stale), None) => SideEval::Stale,
                        (Err(_), None) => SideEval::Unavailable,
                    }
                };

                let head_eval = if candidate.disk_version == "missing" {
                    SideEval::Missing
                } else {
                    let version = format!("disk:{}", candidate.disk_version);
                    let key = ReconstructKey {
                        principal_key: self.resolved.principal_key.clone(),
                        workspace_id: self.resolved.workspace_id.0.clone(),
                        session_id: self.resolved.session_id.0.clone(),
                        owner_session_id: self.resolved.owner_session_id.clone(),
                        root_id: self.resolved.root_id.clone(),
                        comparison_id: comparison_id.to_string(),
                        path: candidate.path.clone(),
                        side_tag: 1,
                        version: version.clone(),
                    };
                    let mut special = None;
                    let res = self.reconstruct_coalesced(key, || {
                        match self.files.read_v3_disk_file_verified(
                            &self.resolved.root,
                            &candidate.path,
                            Some(&candidate.disk_version),
                            CODE_COLLAB_DIFF_MAX_RAW_BYTES,
                        ) {
                            Ok(CodeCollabV3VerifiedFileRead::Bytes { bytes, .. }) => Ok(bytes),
                            Ok(CodeCollabV3VerifiedFileRead::Missing) => {
                                special = Some(SideEval::Missing);
                                Err(CodeCollabV3ErrorCode::Unavailable)
                            }
                            Ok(CodeCollabV3VerifiedFileRead::Unsupported) => {
                                special = Some(SideEval::Binary);
                                Err(CodeCollabV3ErrorCode::Unavailable)
                            }
                            Ok(CodeCollabV3VerifiedFileRead::TooLarge) => {
                                special = Some(SideEval::TooLarge);
                                Err(CodeCollabV3ErrorCode::Unavailable)
                            }
                            Ok(CodeCollabV3VerifiedFileRead::Stale) => {
                                special = Some(SideEval::Stale);
                                Err(CodeCollabV3ErrorCode::Stale)
                            }
                            Err(_) => Err(CodeCollabV3ErrorCode::Unavailable),
                        }
                    });
                    match (res, special) {
                        (Ok(bytes), _) => self.classify_bytes(
                            bytes,
                            version,
                            DiffHandleSource::Disk {
                                rel_path: candidate.path.clone(),
                                disk_version: candidate.disk_version.clone(),
                            },
                        ),
                        (Err(_), Some(s)) => s,
                        (Err(CodeCollabV3ErrorCode::Stale), None) => SideEval::Stale,
                        (Err(_), None) => SideEval::Unavailable,
                    }
                };

                (
                    candidate.path.clone(),
                    candidate.previous_path.clone(),
                    mode_changed,
                    base_eval,
                    head_eval,
                )
            }
            MemberRecord::NonGit {
                descriptor,
                owner_session,
            } => {
                let store_path =
                    store_path_for_root(&self.resolved.root_id, &descriptor.relative_path);
                let base_eval = if descriptor.old_hash_hex.is_none() {
                    SideEval::Missing
                } else {
                    let version = format!(
                        "ltd1:{}",
                        descriptor.old_hash_hex.as_deref().unwrap_or("unknown")
                    );
                    let key = ReconstructKey {
                        principal_key: self.resolved.principal_key.clone(),
                        workspace_id: self.resolved.workspace_id.0.clone(),
                        session_id: self.resolved.session_id.0.clone(),
                        owner_session_id: self.resolved.owner_session_id.clone(),
                        root_id: self.resolved.root_id.clone(),
                        comparison_id: comparison_id.to_string(),
                        path: descriptor.relative_path.clone(),
                        side_tag: 0,
                        version: version.clone(),
                    };
                    let mut special = None;
                    let res = self.reconstruct_coalesced(key, || {
                        match self.diff_store.read_earliest_old_raw_bytes(
                            &self.resolved.workspace_id,
                            std::slice::from_ref(owner_session),
                            &store_path,
                            self.now_ms,
                            CODE_COLLAB_DIFF_MAX_RAW_BYTES,
                        ) {
                            Ok(DiffStoreOldRawBytes::Bytes(b)) => Ok(b),
                            Ok(DiffStoreOldRawBytes::Missing) => {
                                special = Some(SideEval::Missing);
                                Err(CodeCollabV3ErrorCode::Unavailable)
                            }
                            Ok(DiffStoreOldRawBytes::TooLarge) => {
                                special = Some(SideEval::TooLarge);
                                Err(CodeCollabV3ErrorCode::Unavailable)
                            }
                            Ok(DiffStoreOldRawBytes::Unavailable) | Err(_) => {
                                Err(CodeCollabV3ErrorCode::Unavailable)
                            }
                        }
                    });
                    match (res, special) {
                        (Ok(bytes), _) => self.classify_bytes(
                            bytes,
                            version,
                            DiffHandleSource::NonGitBase {
                                owner_session: owner_session.clone(),
                                store_path: store_path.clone(),
                            },
                        ),
                        (Err(_), Some(s)) => s,
                        (Err(_), None) => SideEval::Unavailable,
                    }
                };

                let head_eval = match self.files.read_v3_disk_file_verified(
                    &self.resolved.root,
                    &descriptor.relative_path,
                    None,
                    CODE_COLLAB_DIFF_MAX_RAW_BYTES,
                ) {
                    Ok(CodeCollabV3VerifiedFileRead::Bytes {
                        bytes,
                        disk_version,
                    }) => {
                        let dv = disk_version.unwrap_or_default();
                        let version = format!("disk:{dv}");
                        self.classify_bytes(
                            Arc::new(bytes),
                            version,
                            DiffHandleSource::Disk {
                                rel_path: descriptor.relative_path.clone(),
                                disk_version: dv,
                            },
                        )
                    }
                    Ok(CodeCollabV3VerifiedFileRead::Missing) => SideEval::Missing,
                    Ok(CodeCollabV3VerifiedFileRead::Unsupported) => SideEval::Binary,
                    Ok(CodeCollabV3VerifiedFileRead::TooLarge) => SideEval::TooLarge,
                    Ok(CodeCollabV3VerifiedFileRead::Stale) => SideEval::Stale,
                    Err(_) => SideEval::Unavailable,
                };

                (
                    descriptor.relative_path.clone(),
                    None,
                    false,
                    base_eval,
                    head_eval,
                )
            }
            MemberRecord::Turn {
                turn_id,
                store_session,
                descriptor,
            } => {
                let store_path =
                    store_path_for_root(&self.resolved.root_id, &descriptor.relative_path);
                let tid = TurnId(turn_id.clone());
                let (base_eval, head_eval) = match self.diff_store.read_turn_file_raw_bytes(
                    &self.resolved.workspace_id,
                    store_session,
                    &tid,
                    &store_path,
                    self.now_ms,
                    CODE_COLLAB_DIFF_MAX_RAW_BYTES,
                )? {
                    TurnFileRawBytes::Ready {
                        old_bytes,
                        new_bytes,
                    } => {
                        let b = match old_bytes {
                            None => SideEval::Missing,
                            Some(raw) => {
                                let arc = Arc::new(raw);
                                let ver = format!(
                                    "turn:{turn_id}:old:{}",
                                    descriptor.old_hash_hex.as_deref().unwrap_or("0")
                                );
                                self.rpc
                                    .runtime
                                    .code_collab_v3_diff_detail
                                    .lock()
                                    .cache_bytes(
                                        ReconstructKey {
                                            principal_key: self.resolved.principal_key.clone(),
                                            workspace_id: self.resolved.workspace_id.0.clone(),
                                            session_id: self.resolved.session_id.0.clone(),
                                            owner_session_id: self
                                                .resolved
                                                .owner_session_id
                                                .clone(),
                                            root_id: self.resolved.root_id.clone(),
                                            comparison_id: comparison_id.to_string(),
                                            path: descriptor.relative_path.clone(),
                                            side_tag: 0,
                                            version: ver.clone(),
                                        },
                                        Arc::clone(&arc),
                                        self.now_ms,
                                    );
                                self.classify_bytes(
                                    arc,
                                    ver,
                                    DiffHandleSource::TurnSnapshot {
                                        turn_id: turn_id.clone(),
                                        store_session: store_session.clone(),
                                        store_path: store_path.clone(),
                                        is_new: false,
                                    },
                                )
                            }
                        };
                        let h = match new_bytes {
                            None => SideEval::Missing,
                            Some(raw) => {
                                let arc = Arc::new(raw);
                                let ver = format!(
                                    "turn:{turn_id}:new:{}",
                                    descriptor.new_hash_hex.as_deref().unwrap_or("0")
                                );
                                self.rpc
                                    .runtime
                                    .code_collab_v3_diff_detail
                                    .lock()
                                    .cache_bytes(
                                        ReconstructKey {
                                            principal_key: self.resolved.principal_key.clone(),
                                            workspace_id: self.resolved.workspace_id.0.clone(),
                                            session_id: self.resolved.session_id.0.clone(),
                                            owner_session_id: self
                                                .resolved
                                                .owner_session_id
                                                .clone(),
                                            root_id: self.resolved.root_id.clone(),
                                            comparison_id: comparison_id.to_string(),
                                            path: descriptor.relative_path.clone(),
                                            side_tag: 1,
                                            version: ver.clone(),
                                        },
                                        Arc::clone(&arc),
                                        self.now_ms,
                                    );
                                self.classify_bytes(
                                    arc,
                                    ver,
                                    DiffHandleSource::TurnSnapshot {
                                        turn_id: turn_id.clone(),
                                        store_session: store_session.clone(),
                                        store_path: store_path.clone(),
                                        is_new: true,
                                    },
                                )
                            }
                        };
                        (b, h)
                    }
                    TurnFileRawBytes::TooLarge => (SideEval::TooLarge, SideEval::TooLarge),
                    TurnFileRawBytes::Unavailable => (SideEval::Unavailable, SideEval::Unavailable),
                };
                (
                    descriptor.relative_path.clone(),
                    None,
                    false,
                    base_eval,
                    head_eval,
                )
            }
        };

        let status = match (&base_eval, &head_eval) {
            (SideEval::Stale, _) | (_, SideEval::Stale) => {
                CodeCollabV3DiffDetailStatus::Unavailable
            }
            (SideEval::Unavailable, _) | (_, SideEval::Unavailable) => {
                CodeCollabV3DiffDetailStatus::Unavailable
            }
            (SideEval::TooLarge, _) | (_, SideEval::TooLarge) => {
                CodeCollabV3DiffDetailStatus::TooLarge
            }
            (SideEval::Binary, _) | (_, SideEval::Binary) => CodeCollabV3DiffDetailStatus::Binary,
            (SideEval::Missing, SideEval::Missing) => CodeCollabV3DiffDetailStatus::Missing,
            (SideEval::Text { digest: a, .. }, SideEval::Text { digest: b, .. })
                if a == b && !mode_changed && previous_path.is_none() =>
            {
                CodeCollabV3DiffDetailStatus::NotChanged
            }
            _ => CodeCollabV3DiffDetailStatus::Ok,
        };

        if !matches!(
            status,
            CodeCollabV3DiffDetailStatus::Ok | CodeCollabV3DiffDetailStatus::NotChanged
        ) {
            return Ok(BuiltMemberDetail {
                detail: CodeCollabV3DiffDetail {
                    path,
                    previous_path,
                    status,
                    base: None,
                    head: None,
                    patch: None,
                    inline_blocks: None,
                    inline_patch: None,
                },
                all_patch_segments: Vec::new(),
                raw_segments: None,
                single_side: None,
            });
        }

        let mut detail_reg = self.rpc.runtime.code_collab_v3_diff_detail.lock();
        detail_reg.purge_expired(self.host_instance, self.now_ms);

        let mut base_bytes_opt = None;
        let base_desc = if let SideEval::Text {
            bytes,
            format,
            digest,
            version,
            source,
        } = base_eval
        {
            let raw_bytes = bytes.len() as u64;
            let handle = detail_reg.issue_handle(DiffHandleEntry {
                domain: domain.clone(),
                path: path.clone(),
                previous_path: previous_path.clone(),
                is_current_source,
                side_tag: 0,
                version: version.clone(),
                raw_bytes,
                digest: digest.clone(),
                source,
                retained_bytes: 0,
                last_accessed_ms: self.now_ms,
                access_seq: 0,
            });
            base_bytes_opt = Some(bytes);
            Some(CodeCollabV3DiffBlobDescriptor {
                handle,
                version,
                raw_bytes,
                digest,
                block_bytes: CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES,
                format: Some(format),
            })
        } else {
            None
        };

        let mut head_bytes_opt = None;
        let head_desc = if let SideEval::Text {
            bytes,
            format,
            digest,
            version,
            source,
        } = head_eval
        {
            let raw_bytes = bytes.len() as u64;
            let handle = detail_reg.issue_handle(DiffHandleEntry {
                domain: domain.clone(),
                path: path.clone(),
                previous_path: previous_path.clone(),
                is_current_source,
                side_tag: 1,
                version: version.clone(),
                raw_bytes,
                digest: digest.clone(),
                source,
                retained_bytes: 0,
                last_accessed_ms: self.now_ms,
                access_seq: 0,
            });
            head_bytes_opt = Some(bytes);
            Some(CodeCollabV3DiffBlobDescriptor {
                handle,
                version,
                raw_bytes,
                digest,
                block_bytes: CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES,
                format: Some(format),
            })
        } else {
            None
        };

        drop(detail_reg);

        let single_side_candidate = match (&base_bytes_opt, &head_bytes_opt) {
            (None, Some(h)) => Some((Arc::clone(h), CodeCollabV3DiffSide::Head)),
            (Some(b), None) => Some((Arc::clone(b), CodeCollabV3DiffSide::Base)),
            _ => None,
        };

        let (patch_desc, all_patch_segments, raw_segments) = if !want_patch {
            (None, Vec::new(), None)
        } else if status == CodeCollabV3DiffDetailStatus::NotChanged {
            (
                Some(CodeCollabV3DiffPatchDescriptor {
                    status: CodeCollabV3PatchStatus::NotChanged,
                    segments: Vec::new(),
                    next_cursor: None,
                }),
                Vec::new(),
                None,
            )
        } else {
            let old_str = base_bytes_opt
                .as_deref()
                .and_then(|b| std::str::from_utf8(b).ok());
            let new_str = head_bytes_opt
                .as_deref()
                .and_then(|b| std::str::from_utf8(b).ok());
            match build_patch_segments(old_str, new_str) {
                PatchBuildOutcome::NotChanged => (
                    Some(CodeCollabV3DiffPatchDescriptor {
                        status: CodeCollabV3PatchStatus::NotChanged,
                        segments: Vec::new(),
                        next_cursor: None,
                    }),
                    Vec::new(),
                    None,
                ),
                PatchBuildOutcome::Deferred => (
                    Some(CodeCollabV3DiffPatchDescriptor {
                        status: CodeCollabV3PatchStatus::Deferred,
                        segments: Vec::new(),
                        next_cursor: None,
                    }),
                    Vec::new(),
                    None,
                ),
                PatchBuildOutcome::TooLarge => (
                    Some(CodeCollabV3DiffPatchDescriptor {
                        status: CodeCollabV3PatchStatus::TooLarge,
                        segments: Vec::new(),
                        next_cursor: None,
                    }),
                    Vec::new(),
                    None,
                ),
                PatchBuildOutcome::Segments(raw_segs) => {
                    let mut detail_reg = self.rpc.runtime.code_collab_v3_diff_detail.lock();
                    let mut seg_descs = Vec::with_capacity(raw_segs.len());
                    for (seg_idx, seg) in raw_segs.iter().enumerate() {
                        let seg_digest = sha256_digest(&seg.bytes);
                        let seg_version =
                            format!("patch:{comparison_id}:{seg_idx}:{}", &seg_digest[7..19]);
                        let seg_arc = Arc::new(seg.bytes.clone());
                        let handle = detail_reg.issue_handle(DiffHandleEntry {
                            domain: domain.clone(),
                            path: path.clone(),
                            previous_path: previous_path.clone(),
                            is_current_source,
                            side_tag: 2,
                            version: seg_version.clone(),
                            raw_bytes: seg.bytes.len() as u64,
                            digest: seg_digest.clone(),
                            source: DiffHandleSource::PatchBytes(seg_arc),
                            retained_bytes: 0,
                            last_accessed_ms: self.now_ms,
                            access_seq: 0,
                        });
                        seg_descs.push(CodeCollabV3PatchSegmentDescriptor {
                            comparison_id: comparison_id.to_string(),
                            path: path.clone(),
                            segment_index: seg_idx,
                            handle,
                            version: seg_version,
                            raw_bytes: seg.bytes.len() as u64,
                            digest: seg_digest,
                            block_bytes: CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES,
                            old_start_line: seg.old_start_line,
                            old_line_count: seg.old_line_count,
                            new_start_line: seg.new_start_line,
                            new_line_count: seg.new_line_count,
                            skipped_lines: seg.skipped_lines,
                            continued: seg.continued,
                        });
                    }
                    drop(detail_reg);
                    (
                        Some(CodeCollabV3DiffPatchDescriptor {
                            status: CodeCollabV3PatchStatus::Available,
                            segments: Vec::new(),
                            next_cursor: None,
                        }),
                        seg_descs,
                        Some(raw_segs),
                    )
                }
            }
        };

        Ok(BuiltMemberDetail {
            detail: CodeCollabV3DiffDetail {
                path,
                previous_path,
                status,
                base: base_desc,
                head: head_desc,
                patch: patch_desc,
                inline_blocks: None,
                inline_patch: None,
            },
            all_patch_segments,
            raw_segments,
            single_side: single_side_candidate,
        })
    }
}

fn unavailable_detail(path: String, previous_path: Option<String>) -> CodeCollabV3DiffDetail {
    CodeCollabV3DiffDetail {
        path,
        previous_path,
        status: CodeCollabV3DiffDetailStatus::Unavailable,
        base: None,
        head: None,
        patch: None,
        inline_blocks: None,
        inline_patch: None,
    }
}

fn blocks_within_limits(blocks: &[CodeCollabV3ReadBlock]) -> bool {
    if blocks.len() > CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE {
        return false;
    }
    let mut total_raw = 0usize;
    for b in blocks {
        let Some(next) = total_raw.checked_add(b.raw_length) else {
            return false;
        };
        if next > CODE_COLLAB_V3_MAX_READ_RAW_BYTES {
            return false;
        }
        total_raw = next;
    }
    true
}

fn try_attach_inline(
    detail: &mut CodeCollabV3DiffDetail,
    raw_segments: Option<&[RawPatchSegment]>,
    single_side: Option<&(Arc<Vec<u8>>, CodeCollabV3DiffSide)>,
    opts: InlineAttachOptions<'_>,
    measure_without_inline: impl Fn(&CodeCollabV3DiffDetail) -> Option<usize>,
) {
    let InlineAttachOptions {
        inline_budget_bytes,
        known_keys,
        allow_gzip,
        budget,
    } = opts;
    if inline_budget_bytes == 0 || detail.status != CodeCollabV3DiffDetailStatus::Ok {
        return;
    }
    let Some(base_bytes) = measure_without_inline(detail) else {
        return;
    };

    // 1. Prefer a single self-contained patch segment (`inlinePatch`).
    if let Some(patch) = &detail.patch
        && patch.status == CodeCollabV3PatchStatus::Available
        && let Some(seg0_desc) = patch.segments.first().cloned()
        && let Some(raw_seg0) = raw_segments.and_then(|s| s.first())
        && !known_keys.contains(seg0_desc.digest.as_str())
        && let Some(blocks) = encode_all_blocks(
            &raw_seg0.bytes,
            0,
            raw_seg0.bytes.len() as u64,
            &seg0_desc.version,
            allow_gzip,
        )
        && blocks_within_limits(&blocks)
    {
        detail.inline_patch = Some(CodeCollabV3DiffInlinePatch {
            segment: seg0_desc,
            blocks,
        });
        if let Some(with_bytes) = measure_without_inline(detail)
            && with_bytes <= budget.max_message_bytes
            && with_bytes.saturating_sub(base_bytes) <= inline_budget_bytes
        {
            return;
        }
        detail.inline_patch = None;
    }

    // 2. Fallback when no patch was inlined: if one side is missing and the present side is small.
    if let Some((side_bytes, side)) = single_side {
        let side_desc = match side {
            CodeCollabV3DiffSide::Base => detail.base.as_ref(),
            CodeCollabV3DiffSide::Head => detail.head.as_ref(),
        };
        if let Some(desc) = side_desc
            && !known_keys.contains(desc.digest.as_str())
            && !side_bytes.is_empty()
            && let Some(blocks) = encode_all_blocks(
                side_bytes,
                0,
                side_bytes.len() as u64,
                &desc.version,
                allow_gzip,
            )
            && blocks_within_limits(&blocks)
        {
            detail.inline_blocks = Some(CodeCollabV3DiffInlineBlocks {
                side: *side,
                blocks,
                next_offset: None,
            });
            if let Some(with_bytes) = measure_without_inline(detail)
                && with_bytes <= budget.max_message_bytes
                && with_bytes.saturating_sub(base_bytes) <= inline_budget_bytes
            {
                return;
            }
            detail.inline_blocks = None;
        }
    }
}

// --- Public entrypoints called from `diff_list_v3` and `RuntimeCodeCollabRpc` ---

/// Attempts to build `focusDetail` for list-mode page 0 without altering page 0 boundaries.
pub(super) fn try_build_focus_detail(
    input: FocusDetailInput<'_>,
) -> PortResult<Option<CodeCollabV3DiffDetail>> {
    let FocusDetailInput {
        rpc,
        files,
        resolved,
        req,
        comparison_id,
        focus_path,
        base_page,
        budget,
        now_ms,
    } = input;
    let inline_budget = req.inline_budget_bytes.unwrap_or(0);
    if inline_budget == 0 {
        return Ok(None);
    }
    let Some(base_total) = budget.total_bytes_if_fits(base_page) else {
        return Ok(None);
    };

    let ctx = DetailBuildContext {
        rpc,
        files,
        diff_store: rpc.runtime.deps.diff_store.as_ref(),
        resolved,
        host_instance: &req.host_instance,
        capability_generation: req.capability_generation,
        now_ms,
    };
    let comp = match ctx.lookup_existing_comparison(
        comparison_id,
        Some(&req.source),
        Some(&[focus_path]),
    )? {
        Ok(c) => c,
        Err(_) => return Ok(None),
    };
    let Some(member) = comp.member_lookup.get(focus_path) else {
        return Ok(None);
    };
    if is_path_sensitive_for_remote(resolved, focus_path, None)
        || is_member_sensitive_for_remote(resolved, member)
    {
        return Ok(None);
    }

    let src_key = diff_list_v3::base_source_key(&req.source);
    let domain = HandleDomain::from_resolved(
        resolved,
        &req.host_instance,
        req.capability_generation,
        comparison_id,
    );
    let BuiltMemberDetail {
        mut detail,
        all_patch_segments,
        raw_segments: raw_segs,
        single_side,
    } = ctx.build_member_detail(comparison_id, member, true)?;

    // Fit leading patch segments into the remaining `inlineBudgetBytes` and `budget`.
    if !all_patch_segments.is_empty() {
        let max_segs = DEFAULT_PATCH_SEGMENT_LIMIT.min(all_patch_segments.len());
        let mut fitted = 0usize;
        for count in 1..=max_segs {
            let mut probe = detail.clone();
            if let Some(patch) = &mut probe.patch {
                patch.segments = all_patch_segments[..count].to_vec();
                patch.next_cursor = (count < all_patch_segments.len())
                    .then(|| "dpc_00000000000000000000000000000000".to_string());
            }
            let mut probe_page = base_page.clone();
            probe_page.focus_detail = Some(Box::new(probe));
            if let Some(total) = budget.total_bytes_if_fits(&probe_page)
                && total.saturating_sub(base_total) <= inline_budget
            {
                fitted = count;
            } else {
                break;
            }
        }
        if fitted == 0 {
            return Ok(None);
        }
        let next_cursor = if fitted < all_patch_segments.len() {
            let mut reg = rpc.runtime.code_collab_v3_diff_detail.lock();
            Some(reg.insert_patch_cursor(PatchCursorEntry {
                domain,
                source_key: src_key,
                path: detail.path.clone(),
                limit: DEFAULT_PATCH_SEGMENT_LIMIT,
                previous_path: detail.previous_path.clone(),
                base_desc: detail.base.clone(),
                head_desc: detail.head.clone(),
                segments: all_patch_segments.clone(),
                next_index: fitted,
                cached_page: None,
                last_accessed_ms: now_ms,
            }))
        } else {
            None
        };
        if let Some(patch) = &mut detail.patch {
            patch.segments = all_patch_segments[..fitted].to_vec();
            patch.next_cursor = next_cursor;
        }
    }

    let known: HashSet<&str> = req
        .known_keys
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();
    let allow_gzip = accepts_gzip(req.accept_encodings.as_deref());

    // First check if the descriptor-only focusDetail itself fits inside `inlineBudgetBytes` and `B`.
    let mut probe_page = base_page.clone();
    probe_page.focus_detail = Some(Box::new(detail.clone()));
    let Some(with_desc_total) = budget.total_bytes_if_fits(&probe_page) else {
        return Ok(None);
    };
    if with_desc_total.saturating_sub(base_total) > inline_budget {
        return Ok(None);
    }

    let remaining_inline_budget =
        inline_budget.saturating_sub(with_desc_total.saturating_sub(base_total));
    try_attach_inline(
        &mut detail,
        raw_segs.as_deref(),
        single_side.as_ref(),
        InlineAttachOptions {
            inline_budget_bytes: remaining_inline_budget,
            known_keys: &known,
            allow_gzip,
            budget,
        },
        |cand| {
            let mut p = base_page.clone();
            p.focus_detail = Some(Box::new(cand.clone()));
            budget.total_bytes_if_fits(&p)
        },
    );

    Ok(Some(detail))
}

/// Executes `code-collab/v3-diff` when `path` or `paths` is specified.
pub(super) fn execute_details(
    rpc: &RuntimeCodeCollabRpc,
    resolved: &ResolvedV3Session,
    req: &CodeCollabV3DiffRequest,
    budget: CodeCollabV3MessageBudget,
) -> PortResult<CodeCollabV3DiffResponse> {
    let Ok(files) = rpc.files() else {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::Unavailable,
        ));
    };
    let now_ms = rpc.runtime.deps.clock.now_epoch_ms().as_i64();
    let ctx = DetailBuildContext {
        rpc,
        files,
        diff_store: rpc.runtime.deps.diff_store.as_ref(),
        resolved,
        host_instance: &req.host_instance,
        capability_generation: req.capability_generation,
        now_ms,
    };

    if let Some(path) = req.path.as_deref() {
        return execute_single_path_detail(&ctx, req, path, budget);
    }
    if let Some(paths) = req.paths.as_deref() {
        return execute_batch_paths_detail(&ctx, req, paths, budget);
    }
    Ok(CodeCollabV3DiffResponse::error(
        CodeCollabV3ErrorCode::InvalidRequest,
    ))
}

fn execute_single_path_detail(
    ctx: &DetailBuildContext<'_>,
    req: &CodeCollabV3DiffRequest,
    path: &str,
    budget: CodeCollabV3MessageBudget,
) -> PortResult<CodeCollabV3DiffResponse> {
    if is_path_sensitive_for_remote(ctx.resolved, path, None) {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::PermissionDenied,
        ));
    }
    let src_key = diff_list_v3::base_source_key(&req.source);
    let patch_limit = req
        .limit
        .unwrap_or(DEFAULT_PATCH_SEGMENT_LIMIT)
        .clamp(1, CODE_COLLAB_V3_MAX_LIMIT);

    // Handle patch segment pagination continuation (`cursor` on single-file detail).
    if let Some(cursor) = req.cursor.as_deref() {
        let Some(cid) = req.comparison_id.as_deref() else {
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::Stale,
            ));
        };
        let comp = match ctx.lookup_existing_comparison(cid, Some(&req.source), None)? {
            Ok(c) => c,
            Err(code) => return Ok(CodeCollabV3DiffResponse::error(code)),
        };
        let domain = HandleDomain::from_resolved(
            ctx.resolved,
            ctx.host_instance,
            ctx.capability_generation,
            &comp.comparison_id,
        );
        let entry = {
            let mut reg = ctx.rpc.runtime.code_collab_v3_diff_detail.lock();
            reg.purge_expired(ctx.host_instance, ctx.now_ms);
            let Some(e) = reg.patch_cursors.get_mut(cursor) else {
                return Ok(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::Stale,
                ));
            };
            if e.domain != domain
                || e.source_key != src_key
                || e.path != path
                || e.limit != patch_limit
            {
                return Ok(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::Stale,
                ));
            }
            e.last_accessed_ms = ctx.now_ms;
            e.clone()
        };
        if is_path_sensitive_for_remote(ctx.resolved, &entry.path, entry.previous_path.as_deref()) {
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::PermissionDenied,
            ));
        }

        // Replay the exact cached logical page if this cursor was already evaluated.
        // If the outer budget shrunk and can no longer fit the original page, return `stale`.
        if let Some(cached) = entry.cached_page {
            if budget.fits(&cached) {
                return Ok(cached);
            }
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::Stale,
            ));
        }

        let start = entry.next_index;
        if start >= entry.segments.len() {
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::Stale,
            ));
        }
        let max_end = start.saturating_add(entry.limit).min(entry.segments.len());
        let mut chosen = Vec::new();
        let mut final_next = None;

        for idx in start..max_end {
            chosen.push(entry.segments[idx].clone());
            let next_pos = idx + 1;
            let next_cur_placeholder = (next_pos < entry.segments.len())
                .then(|| "dpc_00000000000000000000000000000000".to_string());
            let candidate = CodeCollabV3DiffResponse::Details(CodeCollabV3DiffDetailsOk {
                status: CodeCollabV3OkStatus::Ok,
                comparison_id: comp.comparison_id.clone(),
                base: comp.base.clone(),
                details: vec![CodeCollabV3DiffDetail {
                    path: entry.path.clone(),
                    previous_path: entry.previous_path.clone(),
                    status: CodeCollabV3DiffDetailStatus::Ok,
                    base: entry.base_desc.clone(),
                    head: entry.head_desc.clone(),
                    patch: Some(CodeCollabV3DiffPatchDescriptor {
                        status: CodeCollabV3PatchStatus::Available,
                        segments: chosen.clone(),
                        next_cursor: next_cur_placeholder.clone(),
                    }),
                    inline_blocks: None,
                    inline_patch: None,
                }],
                next_cursor: next_cur_placeholder,
            });
            if budget.fits(&candidate) {
                final_next = (next_pos < entry.segments.len()).then_some(next_pos);
            } else {
                chosen.pop();
                if chosen.is_empty() {
                    return Ok(CodeCollabV3DiffResponse::error(
                        CodeCollabV3ErrorCode::BudgetTooSmall,
                    ));
                }
                final_next = Some(idx);
                break;
            }
        }

        let next_cursor = final_next.map(|next_idx| {
            let mut reg = ctx.rpc.runtime.code_collab_v3_diff_detail.lock();
            reg.insert_patch_cursor(PatchCursorEntry {
                next_index: next_idx,
                cached_page: None,
                last_accessed_ms: ctx.now_ms,
                ..entry.clone()
            })
        });

        let resp = CodeCollabV3DiffResponse::Details(CodeCollabV3DiffDetailsOk {
            status: CodeCollabV3OkStatus::Ok,
            comparison_id: comp.comparison_id,
            base: comp.base,
            details: vec![CodeCollabV3DiffDetail {
                path: entry.path,
                previous_path: entry.previous_path,
                status: CodeCollabV3DiffDetailStatus::Ok,
                base: entry.base_desc,
                head: entry.head_desc,
                patch: Some(CodeCollabV3DiffPatchDescriptor {
                    status: CodeCollabV3PatchStatus::Available,
                    segments: chosen,
                    next_cursor: next_cursor.clone(),
                }),
                inline_blocks: None,
                inline_patch: None,
            }],
            next_cursor,
        });
        if !budget.fits(&resp) {
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::BudgetTooSmall,
            ));
        }
        // Cache the built logical page on this cursor so replays return the identical page.
        {
            let mut reg = ctx.rpc.runtime.code_collab_v3_diff_detail.lock();
            if let Some(cur_entry) = reg.patch_cursors.get_mut(cursor)
                && cur_entry.cached_page.is_none()
            {
                cur_entry.cached_page = Some(resp.clone());
            }
        }
        return Ok(resp);
    }

    let comp = match ctx.resolve_or_create_comparison(req, &[path])? {
        Ok(c) => c,
        Err(code) => return Ok(CodeCollabV3DiffResponse::error(code)),
    };

    // Single-file diff MUST verify `path` is a member of the comparison's change set!
    let Some(member) = comp.member_lookup.get(path) else {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::Unavailable,
        ));
    };
    if is_member_sensitive_for_remote(ctx.resolved, member) {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::PermissionDenied,
        ));
    }

    let BuiltMemberDetail {
        mut detail,
        all_patch_segments,
        raw_segments: raw_segs,
        single_side,
    } = ctx.build_member_detail(&comp.comparison_id, member, true)?;

    let make_resp = |d: &CodeCollabV3DiffDetail| {
        let next_cur = d.patch.as_ref().and_then(|p| p.next_cursor.clone());
        CodeCollabV3DiffResponse::Details(CodeCollabV3DiffDetailsOk {
            status: CodeCollabV3OkStatus::Ok,
            comparison_id: comp.comparison_id.clone(),
            base: comp.base.clone(),
            details: vec![d.clone()],
            next_cursor: next_cur,
        })
    };

    // Strictly paginate `all_patch_segments` under `budget` without silently dropping segments.
    if !all_patch_segments.is_empty() {
        let max_end = patch_limit.min(all_patch_segments.len());
        let mut chosen = Vec::new();
        let mut final_next = None;

        for idx in 0..max_end {
            chosen.push(all_patch_segments[idx].clone());
            let next_pos = idx + 1;
            let next_cur_placeholder = (next_pos < all_patch_segments.len())
                .then(|| "dpc_00000000000000000000000000000000".to_string());
            let mut probe = detail.clone();
            if let Some(patch) = &mut probe.patch {
                patch.segments = chosen.clone();
                patch.next_cursor = next_cur_placeholder;
            }
            if budget.fits(&make_resp(&probe)) {
                final_next = (next_pos < all_patch_segments.len()).then_some(next_pos);
            } else {
                chosen.pop();
                if chosen.is_empty() {
                    return Ok(CodeCollabV3DiffResponse::error(
                        CodeCollabV3ErrorCode::BudgetTooSmall,
                    ));
                }
                final_next = Some(idx);
                break;
            }
        }

        let domain = HandleDomain::from_resolved(
            ctx.resolved,
            ctx.host_instance,
            ctx.capability_generation,
            &comp.comparison_id,
        );
        let next_cursor = final_next.map(|next_idx| {
            let mut reg = ctx.rpc.runtime.code_collab_v3_diff_detail.lock();
            reg.insert_patch_cursor(PatchCursorEntry {
                domain,
                source_key: src_key,
                path: detail.path.clone(),
                limit: patch_limit,
                previous_path: detail.previous_path.clone(),
                base_desc: detail.base.clone(),
                head_desc: detail.head.clone(),
                segments: all_patch_segments,
                next_index: next_idx,
                cached_page: None,
                last_accessed_ms: ctx.now_ms,
            })
        });
        if let Some(patch) = &mut detail.patch {
            patch.segments = chosen;
            patch.next_cursor = next_cursor;
        }
    }

    if !budget.fits(&make_resp(&detail)) {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::BudgetTooSmall,
        ));
    }

    let known: HashSet<&str> = req
        .known_keys
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();
    let allow_gzip = accepts_gzip(req.accept_encodings.as_deref());
    let inline_budget = req.inline_budget_bytes.unwrap_or(0);

    try_attach_inline(
        &mut detail,
        raw_segs.as_deref(),
        single_side.as_ref(),
        InlineAttachOptions {
            inline_budget_bytes: inline_budget,
            known_keys: &known,
            allow_gzip,
            budget,
        },
        |cand| budget.total_bytes_if_fits(&make_resp(cand)),
    );

    Ok(make_resp(&detail))
}

fn execute_batch_paths_detail(
    ctx: &DetailBuildContext<'_>,
    req: &CodeCollabV3DiffRequest,
    paths: &[String],
    budget: CodeCollabV3MessageBudget,
) -> PortResult<CodeCollabV3DiffResponse> {
    if paths
        .iter()
        .any(|p| is_path_sensitive_for_remote(ctx.resolved, p, None))
    {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::PermissionDenied,
        ));
    }
    let Some(cid) = req.comparison_id.as_deref() else {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::InvalidRequest,
        ));
    };
    let path_refs: Vec<&str> = paths.iter().map(String::as_str).collect();
    let comp = match ctx.lookup_existing_comparison(cid, Some(&req.source), Some(&path_refs))? {
        Ok(c) => c,
        Err(code) => return Ok(CodeCollabV3DiffResponse::error(code)),
    };

    let src_key = diff_list_v3::base_source_key(&req.source);
    let domain = HandleDomain::from_resolved(
        ctx.resolved,
        ctx.host_instance,
        ctx.capability_generation,
        &comp.comparison_id,
    );
    let max_items = req.limit.unwrap_or(paths.len()).clamp(1, paths.len());

    let start_offset = if let Some(cursor) = req.cursor.as_deref() {
        let mut reg = ctx.rpc.runtime.code_collab_v3_diff_detail.lock();
        reg.purge_expired(ctx.host_instance, ctx.now_ms);
        let Some(entry) = reg.batch_cursors.get_mut(cursor) else {
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::Stale,
            ));
        };
        if entry.domain != domain
            || entry.source_key != src_key
            || entry.paths != paths
            || entry.limit != max_items
        {
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::Stale,
            ));
        }
        entry.last_accessed_ms = ctx.now_ms;
        if let Some(cached) = &entry.cached_page {
            if budget.fits(cached) {
                return Ok(cached.clone());
            }
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::Stale,
            ));
        }
        entry.next_offset
    } else {
        0
    };

    if start_offset >= paths.len() {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::Stale,
        ));
    }

    let slice_end = start_offset.saturating_add(max_items).min(paths.len());

    let mut details: Vec<CodeCollabV3DiffDetail> = Vec::new();
    let mut consumed = 0usize;

    for (idx, path) in paths[start_offset..slice_end].iter().enumerate() {
        let next_pos = start_offset + idx + 1;
        let next_cursor_placeholder =
            (next_pos < paths.len()).then(|| "dbc_00000000000000000000000000000000".to_string());

        let fitted_detail = if let Some(member) = comp.member_lookup.get(path.as_str()) {
            if is_member_sensitive_for_remote(ctx.resolved, member) {
                return Ok(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::PermissionDenied,
                ));
            }
            let BuiltMemberDetail {
                mut detail,
                all_patch_segments,
                ..
            } = ctx.build_member_detail(&comp.comparison_id, member, true)?;

            if !all_patch_segments.is_empty() {
                let seg_cap = DEFAULT_PATCH_SEGMENT_LIMIT.min(all_patch_segments.len());
                let mut seg_fitted = 0usize;
                for count in 1..=seg_cap {
                    let mut probe_detail = detail.clone();
                    if let Some(patch) = &mut probe_detail.patch {
                        patch.segments = all_patch_segments[..count].to_vec();
                        patch.next_cursor = (count < all_patch_segments.len())
                            .then(|| "dpc_00000000000000000000000000000000".to_string());
                    }
                    let mut probe_details = details.clone();
                    probe_details.push(probe_detail);
                    let cand = CodeCollabV3DiffResponse::Details(CodeCollabV3DiffDetailsOk {
                        status: CodeCollabV3OkStatus::Ok,
                        comparison_id: comp.comparison_id.clone(),
                        base: comp.base.clone(),
                        details: probe_details,
                        next_cursor: next_cursor_placeholder.clone(),
                    });
                    if budget.fits(&cand) {
                        seg_fitted = count;
                    } else {
                        break;
                    }
                }
                if seg_fitted == 0 {
                    None
                } else {
                    let item_next_cursor = if seg_fitted < all_patch_segments.len() {
                        let mut reg = ctx.rpc.runtime.code_collab_v3_diff_detail.lock();
                        Some(reg.insert_patch_cursor(PatchCursorEntry {
                            domain: domain.clone(),
                            source_key: src_key.clone(),
                            path: detail.path.clone(),
                            limit: DEFAULT_PATCH_SEGMENT_LIMIT,
                            previous_path: detail.previous_path.clone(),
                            base_desc: detail.base.clone(),
                            head_desc: detail.head.clone(),
                            segments: all_patch_segments.clone(),
                            next_index: seg_fitted,
                            cached_page: None,
                            last_accessed_ms: ctx.now_ms,
                        }))
                    } else {
                        None
                    };
                    if let Some(patch) = &mut detail.patch {
                        patch.segments = all_patch_segments[..seg_fitted].to_vec();
                        patch.next_cursor = item_next_cursor;
                    }
                    Some(detail)
                }
            } else {
                let mut probe_details = details.clone();
                probe_details.push(detail.clone());
                let cand = CodeCollabV3DiffResponse::Details(CodeCollabV3DiffDetailsOk {
                    status: CodeCollabV3OkStatus::Ok,
                    comparison_id: comp.comparison_id.clone(),
                    base: comp.base.clone(),
                    details: probe_details,
                    next_cursor: next_cursor_placeholder.clone(),
                });
                budget.fits(&cand).then_some(detail)
            }
        } else {
            let unavail = unavailable_detail(path.clone(), None);
            let mut probe_details = details.clone();
            probe_details.push(unavail.clone());
            let cand = CodeCollabV3DiffResponse::Details(CodeCollabV3DiffDetailsOk {
                status: CodeCollabV3OkStatus::Ok,
                comparison_id: comp.comparison_id.clone(),
                base: comp.base.clone(),
                details: probe_details,
                next_cursor: next_cursor_placeholder.clone(),
            });
            budget.fits(&cand).then_some(unavail)
        };

        if let Some(detail) = fitted_detail {
            details.push(detail);
            consumed = idx + 1;
        } else {
            if details.is_empty() {
                return Ok(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::BudgetTooSmall,
                ));
            }
            break;
        }
    }

    let next_offset = start_offset + consumed;
    let next_cursor = if next_offset < paths.len() {
        let mut reg = ctx.rpc.runtime.code_collab_v3_diff_detail.lock();
        Some(reg.insert_batch_cursor(BatchCursorEntry {
            domain,
            source_key: src_key,
            paths: paths.to_vec(),
            limit: max_items,
            next_offset,
            cached_page: None,
            last_accessed_ms: ctx.now_ms,
        }))
    } else {
        None
    };

    let resp = CodeCollabV3DiffResponse::Details(CodeCollabV3DiffDetailsOk {
        status: CodeCollabV3OkStatus::Ok,
        comparison_id: comp.comparison_id,
        base: comp.base,
        details,
        next_cursor,
    });
    if !budget.fits(&resp) {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::BudgetTooSmall,
        ));
    }
    if let Some(cursor) = req.cursor.as_deref() {
        let mut reg = ctx.rpc.runtime.code_collab_v3_diff_detail.lock();
        if let Some(entry) = reg.batch_cursors.get_mut(cursor)
            && entry.cached_page.is_none()
        {
            entry.cached_page = Some(resp.clone());
        }
    }
    Ok(resp)
}

/// Executes `code-collab/v3-diff-read` (chunked batch read of authorized diff handles).
pub(super) fn execute_diff_read(
    rpc: &RuntimeCodeCollabRpc,
    resolved: &ResolvedV3Session,
    req: &CodeCollabV3DiffReadRequest,
    budget: CodeCollabV3MessageBudget,
) -> PortResult<CodeCollabV3DiffReadResponse> {
    let Ok(files) = rpc.files() else {
        return Ok(CodeCollabV3DiffReadResponse::error(
            CodeCollabV3ErrorCode::Unavailable,
        ));
    };
    let now_ms = rpc.runtime.deps.clock.now_epoch_ms().as_i64();
    let ctx = DetailBuildContext {
        rpc,
        files,
        diff_store: rpc.runtime.deps.diff_store.as_ref(),
        resolved,
        host_instance: &req.host_instance,
        capability_generation: req.capability_generation,
        now_ms,
    };

    // 1. Verify comparison exists, belongs to this domain, and its baseline/Turn is still valid.
    // Passes `requested_paths = None` so ZERO snapshot items are cloned.
    let comp = match ctx.lookup_existing_comparison(&req.comparison_id, None, None)? {
        Ok(c) => c,
        Err(code) => return Ok(CodeCollabV3DiffReadResponse::error(code)),
    };

    // 1b. E2EE non-machine-owner `current` diff reads require a provably session-exclusive root.
    if resolved.e2ee_requires_exclusive_current
        && comp.is_current_source
        && !rpc.is_resolved_v3_root_exclusive(resolved)?
    {
        rpc.purge_v3_principal(
            &resolved.workspace_id.0,
            &resolved.session_id.0,
            &resolved.principal_key,
        );
        return Ok(CodeCollabV3DiffReadResponse::error(
            CodeCollabV3ErrorCode::PermissionDenied,
        ));
    }

    let expected_domain = HandleDomain::from_resolved(
        resolved,
        &req.host_instance,
        req.capability_generation,
        &req.comparison_id,
    );

    // 2. Pre-check ALL handles in the batch before reading any bytes.
    // Any cross-domain, source-mismatched, or remote-sensitive handle rejects the ENTIRE batch immediately.
    let resolved_handles: Vec<Option<DiffHandleEntry>> = {
        let mut reg = rpc.runtime.code_collab_v3_diff_detail.lock();
        reg.purge_expired(&req.host_instance, now_ms);
        for item in &req.reads {
            if let Some(entry) = reg.handles.get(&item.handle)
                && (entry.domain != expected_domain
                    || entry.is_current_source != comp.is_current_source
                    || is_handle_sensitive_for_remote(resolved, entry))
            {
                return Ok(CodeCollabV3DiffReadResponse::error(
                    CodeCollabV3ErrorCode::PermissionDenied,
                ));
            }
        }
        let mut out = Vec::with_capacity(req.reads.len());
        for item in &req.reads {
            out.push(reg.touch_handle(&item.handle, now_ms));
        }
        out
    };

    let allow_gzip = accepts_gzip(req.accept_encodings.as_deref());
    let mut results: Vec<CodeCollabV3DiffReadItemResult> = Vec::with_capacity(req.reads.len());
    let mut total_blocks = 0usize;
    let mut total_raw_bytes = 0usize;
    let mut next_index: Option<usize> = None;

    for (idx, (item, handle_opt)) in req.reads.iter().zip(resolved_handles.iter()).enumerate() {
        let Some(handle) = handle_opt else {
            let err_item = CodeCollabV3DiffReadItemResult::Error(CodeCollabV3DiffReadItemErr {
                index: idx,
                error: CodeCollabV3DiffReadItemError {
                    code: CodeCollabV3ErrorCode::HandleExpired,
                    retryable: Some(false),
                },
            });
            if !try_push_result(&mut results, err_item, idx + 1 < req.reads.len(), budget) {
                if results.is_empty() {
                    return Ok(CodeCollabV3DiffReadResponse::error(
                        CodeCollabV3ErrorCode::BudgetTooSmall,
                    ));
                }
                next_index = Some(idx);
                break;
            }
            continue;
        };

        if item.offset > handle.raw_bytes {
            let err_item = CodeCollabV3DiffReadItemResult::Error(CodeCollabV3DiffReadItemErr {
                index: idx,
                error: CodeCollabV3DiffReadItemError {
                    code: CodeCollabV3ErrorCode::InvalidRequest,
                    retryable: Some(false),
                },
            });
            if !try_push_result(&mut results, err_item, idx + 1 < req.reads.len(), budget) {
                if results.is_empty() {
                    return Ok(CodeCollabV3DiffReadResponse::error(
                        CodeCollabV3ErrorCode::BudgetTooSmall,
                    ));
                }
                next_index = Some(idx);
                break;
            }
            continue;
        }

        if item.offset == handle.raw_bytes {
            let empty_item = CodeCollabV3DiffReadItemResult::Ok(CodeCollabV3DiffReadItemOk {
                index: idx,
                blocks: Vec::new(),
                next_offset: None,
            });
            if !try_push_result(&mut results, empty_item, idx + 1 < req.reads.len(), budget) {
                if results.is_empty() {
                    return Ok(CodeCollabV3DiffReadResponse::error(
                        CodeCollabV3ErrorCode::BudgetTooSmall,
                    ));
                }
                next_index = Some(idx);
                break;
            }
            continue;
        }

        // Re-verify source and obtain ONLY the requested range (true range read for Disk;
        // coalesced version-scoped cache for Git/Turn/Patch).
        let wanted_len = (handle.raw_bytes - item.offset).min(item.length as u64) as usize;
        let range_bytes =
            match load_verified_handle_range(&ctx, &comp, handle, item.offset, wanted_len)? {
                HandleLoadOutcome::Ok(bytes) => bytes,
                HandleLoadOutcome::BatchAbort(code) => {
                    return Ok(CodeCollabV3DiffReadResponse::error(code));
                }
                HandleLoadOutcome::ItemError(code, retryable) => {
                    let err_item =
                        CodeCollabV3DiffReadItemResult::Error(CodeCollabV3DiffReadItemErr {
                            index: idx,
                            error: CodeCollabV3DiffReadItemError {
                                code,
                                retryable: Some(retryable),
                            },
                        });
                    if !try_push_result(&mut results, err_item, idx + 1 < req.reads.len(), budget) {
                        if results.is_empty() {
                            return Ok(CodeCollabV3DiffReadResponse::error(
                                CodeCollabV3ErrorCode::BudgetTooSmall,
                            ));
                        }
                        next_index = Some(idx);
                        break;
                    }
                    continue;
                }
            };

        let mut rel_pos = 0usize;
        let end = range_bytes.len();
        let mut item_blocks: Vec<CodeCollabV3ReadBlock> = Vec::new();
        let mut item_stopped_early = false;

        while rel_pos < end {
            if total_blocks >= CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE
                || total_raw_bytes >= CODE_COLLAB_V3_MAX_READ_RAW_BYTES
            {
                item_stopped_early = true;
                break;
            }
            let remaining_raw_cap = CODE_COLLAB_V3_MAX_READ_RAW_BYTES - total_raw_bytes;
            let max_chunk = (end - rel_pos)
                .min(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES)
                .min(remaining_raw_cap);
            if max_chunk == 0 {
                item_stopped_early = true;
                break;
            }

            let abs_offset = item.offset + rel_pos as u64;
            let full_block = encode_single_block(
                &range_bytes[rel_pos..rel_pos + max_chunk],
                abs_offset,
                handle.raw_bytes,
                &handle.version,
                allow_gzip,
            );
            let next_rel = rel_pos + max_chunk;
            let is_item_done = next_rel >= end;
            let has_more_overall = !is_item_done || idx + 1 < req.reads.len();

            if fits_with_candidate_block(
                &results,
                idx,
                &item_blocks,
                &full_block,
                (!is_item_done).then_some(item.offset + next_rel as u64),
                has_more_overall.then_some(if is_item_done { idx + 1 } else { idx }),
                budget,
            ) {
                item_blocks.push(full_block);
                total_blocks += 1;
                total_raw_bytes += max_chunk;
                rel_pos = next_rel;
                continue;
            }

            // Full block didn't fit in remaining message budget: binary-search largest prefix.
            let mut lo = 1usize;
            let mut hi = max_chunk - 1;
            let mut best: Option<(CodeCollabV3ReadBlock, usize)> = None;
            while lo <= hi {
                let mid = lo + (hi - lo) / 2;
                let cand = encode_single_block(
                    &range_bytes[rel_pos..rel_pos + mid],
                    abs_offset,
                    handle.raw_bytes,
                    &handle.version,
                    allow_gzip,
                );
                if fits_with_candidate_block(
                    &results,
                    idx,
                    &item_blocks,
                    &cand,
                    Some(abs_offset + mid as u64),
                    Some(idx),
                    budget,
                ) {
                    best = Some((cand, mid));
                    lo = mid + 1;
                } else if mid == 1 {
                    break;
                } else {
                    hi = mid - 1;
                }
            }

            if let Some((shrunk_block, len)) = best {
                item_blocks.push(shrunk_block);
                total_blocks += 1;
                total_raw_bytes += len;
                rel_pos += len;
            }
            item_stopped_early = true;
            break;
        }

        if item_blocks.is_empty() && rel_pos < end {
            if results.is_empty() {
                return Ok(CodeCollabV3DiffReadResponse::error(
                    CodeCollabV3ErrorCode::BudgetTooSmall,
                ));
            }
            next_index = Some(idx);
            break;
        }

        let item_next_offset = (rel_pos < end).then_some(item.offset + rel_pos as u64);
        results.push(CodeCollabV3DiffReadItemResult::Ok(
            CodeCollabV3DiffReadItemOk {
                index: idx,
                blocks: item_blocks,
                next_offset: item_next_offset,
            },
        ));

        if item_next_offset.is_some() {
            next_index = Some(idx);
            break;
        }
        if item_stopped_early && idx + 1 < req.reads.len() {
            next_index = Some(idx + 1);
            break;
        }
    }

    if resolved.e2ee_requires_exclusive_current
        && comp.is_current_source
        && !rpc.is_resolved_v3_root_exclusive(resolved)?
    {
        rpc.purge_v3_principal(
            &resolved.workspace_id.0,
            &resolved.session_id.0,
            &resolved.principal_key,
        );
        return Ok(CodeCollabV3DiffReadResponse::error(
            CodeCollabV3ErrorCode::PermissionDenied,
        ));
    }

    let resp = CodeCollabV3DiffReadResponse::ok(results, next_index);
    if !budget.fits(&resp) {
        return Ok(CodeCollabV3DiffReadResponse::error(
            CodeCollabV3ErrorCode::BudgetTooSmall,
        ));
    }
    Ok(resp)
}

fn try_push_result(
    results: &mut Vec<CodeCollabV3DiffReadItemResult>,
    item: CodeCollabV3DiffReadItemResult,
    has_more_items: bool,
    budget: CodeCollabV3MessageBudget,
) -> bool {
    results.push(item);
    let cand =
        CodeCollabV3DiffReadResponse::ok(results.clone(), has_more_items.then_some(results.len()));
    if budget.fits(&cand) {
        true
    } else {
        results.pop();
        false
    }
}

fn fits_with_candidate_block(
    existing_results: &[CodeCollabV3DiffReadItemResult],
    index: usize,
    existing_blocks: &[CodeCollabV3ReadBlock],
    candidate_block: &CodeCollabV3ReadBlock,
    next_offset: Option<u64>,
    next_index: Option<usize>,
    budget: CodeCollabV3MessageBudget,
) -> bool {
    let mut blocks = Vec::with_capacity(existing_blocks.len() + 1);
    blocks.extend_from_slice(existing_blocks);
    blocks.push(candidate_block.clone());
    let mut results = Vec::with_capacity(existing_results.len() + 1);
    results.extend_from_slice(existing_results);
    results.push(CodeCollabV3DiffReadItemResult::Ok(
        CodeCollabV3DiffReadItemOk {
            index,
            blocks,
            next_offset,
        },
    ));
    let cand = CodeCollabV3DiffReadResponse::ok(results, next_index);
    budget.fits(&cand)
}

enum HandleLoadOutcome {
    Ok(Vec<u8>),
    ItemError(CodeCollabV3ErrorCode, bool),
    BatchAbort(CodeCollabV3ErrorCode),
}

fn load_verified_handle_range(
    ctx: &DetailBuildContext<'_>,
    comp: &ResolvedComparison,
    handle: &DiffHandleEntry,
    offset: u64,
    length: usize,
) -> PortResult<HandleLoadOutcome> {
    if let DiffHandleSource::Disk {
        rel_path,
        disk_version,
    } = &handle.source
    {
        // True bounded disk range read with before/after stat-signature verification.
        return match ctx.files.read_v3_disk_range_verified(
            &ctx.resolved.root,
            rel_path,
            disk_version,
            offset,
            length,
        ) {
            Ok(CodeCollabV3VerifiedFileRead::Bytes { bytes, .. }) if bytes.len() == length => {
                Ok(HandleLoadOutcome::Ok(bytes))
            }
            Ok(
                CodeCollabV3VerifiedFileRead::Bytes { .. }
                | CodeCollabV3VerifiedFileRead::Stale
                | CodeCollabV3VerifiedFileRead::Missing
                | CodeCollabV3VerifiedFileRead::Unsupported
                | CodeCollabV3VerifiedFileRead::TooLarge,
            ) => Ok(HandleLoadOutcome::ItemError(
                CodeCollabV3ErrorCode::Stale,
                false,
            )),
            Err(_) => Ok(HandleLoadOutcome::ItemError(
                CodeCollabV3ErrorCode::Unavailable,
                true,
            )),
        };
    }

    let key = ReconstructKey {
        principal_key: ctx.resolved.principal_key.clone(),
        workspace_id: ctx.resolved.workspace_id.0.clone(),
        session_id: ctx.resolved.session_id.0.clone(),
        owner_session_id: ctx.resolved.owner_session_id.clone(),
        root_id: ctx.resolved.root_id.clone(),
        comparison_id: comp.comparison_id.clone(),
        path: handle.path.clone(),
        side_tag: handle.side_tag,
        version: handle.version.clone(),
    };

    let bytes = match &handle.source {
        DiffHandleSource::Disk { .. } => {
            lody_telemetry::tracing::error!("disk diff handle reached blob reconstruction path");
            return Ok(HandleLoadOutcome::ItemError(CodeCollabV3ErrorCode::Unavailable, false));
        }
        DiffHandleSource::PatchBytes(arc) => Arc::clone(arc),
        DiffHandleSource::GitBlob { oid } => {
            match ctx.reconstruct_coalesced(key, || {
                match ctx.resolved.diff_root().read_v3_blob(ctx.files, oid) {
                    Ok(CodeCollabV3VerifiedFileRead::Bytes { bytes, .. }) => Ok(bytes),
                    Ok(CodeCollabV3VerifiedFileRead::Stale) => Err(CodeCollabV3ErrorCode::Stale),
                    _ => Err(CodeCollabV3ErrorCode::Unavailable),
                }
            }) {
                Ok(b) => b,
                Err(CodeCollabV3ErrorCode::Stale) => {
                    return Ok(HandleLoadOutcome::ItemError(
                        CodeCollabV3ErrorCode::Stale,
                        false,
                    ));
                }
                Err(code) => return Ok(HandleLoadOutcome::ItemError(code, true)),
            }
        }
        DiffHandleSource::TurnSnapshot {
            turn_id,
            store_session,
            store_path,
            is_new,
        } => {
            let tid = TurnId(turn_id.clone());
            if !ctx.diff_store.turn_exists(
                &ctx.resolved.workspace_id,
                store_session,
                &tid,
                ctx.now_ms,
            )? {
                ctx.rpc
                    .runtime
                    .code_collab_v3_diff
                    .lock()
                    .snapshots
                    .remove(&comp.comparison_id);
                ctx.rpc
                    .runtime
                    .code_collab_v3_diff_detail
                    .lock()
                    .purge_comparison(&comp.comparison_id);
                return Ok(HandleLoadOutcome::BatchAbort(
                    CodeCollabV3ErrorCode::TurnUnavailable,
                ));
            }
            match ctx.reconstruct_coalesced(key, || {
                match ctx.diff_store.read_turn_file_raw_bytes(
                    &ctx.resolved.workspace_id,
                    store_session,
                    &tid,
                    store_path,
                    ctx.now_ms,
                    CODE_COLLAB_DIFF_MAX_RAW_BYTES,
                ) {
                    Ok(TurnFileRawBytes::Ready {
                        old_bytes,
                        new_bytes,
                    }) => {
                        let chosen = if *is_new { new_bytes } else { old_bytes };
                        chosen.ok_or(CodeCollabV3ErrorCode::Stale)
                    }
                    Ok(TurnFileRawBytes::Unavailable) => {
                        Err(CodeCollabV3ErrorCode::TurnUnavailable)
                    }
                    _ => Err(CodeCollabV3ErrorCode::Unavailable),
                }
            }) {
                Ok(b) => b,
                Err(CodeCollabV3ErrorCode::TurnUnavailable) => {
                    return Ok(HandleLoadOutcome::BatchAbort(
                        CodeCollabV3ErrorCode::TurnUnavailable,
                    ));
                }
                Err(code) => return Ok(HandleLoadOutcome::ItemError(code, false)),
            }
        }
        DiffHandleSource::NonGitBase {
            owner_session,
            store_path,
        } => {
            match ctx.reconstruct_coalesced(key, || {
                match ctx.diff_store.read_earliest_old_raw_bytes(
                    &ctx.resolved.workspace_id,
                    std::slice::from_ref(owner_session),
                    store_path,
                    ctx.now_ms,
                    CODE_COLLAB_DIFF_MAX_RAW_BYTES,
                ) {
                    Ok(DiffStoreOldRawBytes::Bytes(b)) => Ok(b),
                    Ok(DiffStoreOldRawBytes::Missing) => Err(CodeCollabV3ErrorCode::Stale),
                    _ => Err(CodeCollabV3ErrorCode::Unavailable),
                }
            }) {
                Ok(b) => b,
                Err(code) => return Ok(HandleLoadOutcome::ItemError(code, false)),
            }
        }
    };

    if bytes.len() as u64 != handle.raw_bytes || sha256_digest(&bytes) != handle.digest {
        return Ok(HandleLoadOutcome::ItemError(
            CodeCollabV3ErrorCode::Stale,
            false,
        ));
    }
    let start = offset as usize;
    let end = start.saturating_add(length).min(bytes.len());
    Ok(HandleLoadOutcome::Ok(bytes[start..end].to_vec()))
}

#[cfg(test)]
#[path = "diff_detail_v3/tests.rs"]
mod tests;

#[cfg(test)]
#[path = "diff_detail_v3/remote_tests.rs"]
mod remote_tests;
