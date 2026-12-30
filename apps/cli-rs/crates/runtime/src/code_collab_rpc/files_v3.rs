use super::{ResolvedV3Session, RuntimeCodeCollabRpc};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_app::{
    CODE_COLLAB_V3_CAPABILITY_GENERATION, CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
    CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES, CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE,
    CODE_COLLAB_V3_MAX_FILE_READ_BYTES, CODE_COLLAB_V3_MAX_READ_RAW_BYTES,
    CODE_COLLAB_V3_MAX_SAVE_BLOCKS, CodeCollabCallContext, CodeCollabTextFormat,
    CodeCollabV3BlockEncoding, CodeCollabV3Capabilities, CodeCollabV3DataBlock,
    CodeCollabV3DiskState, CodeCollabV3ErrorCode, CodeCollabV3ErrorResponse,
    CodeCollabV3FileDescriptor, CodeCollabV3FileIdentity, CodeCollabV3FileInspection,
    CodeCollabV3FileKind, CodeCollabV3FileOk, CodeCollabV3FileUnchanged, CodeCollabV3InlineRange,
    CodeCollabV3LocateLineFound, CodeCollabV3LocateLineSeeking, CodeCollabV3LocateStepResult,
    CodeCollabV3MessageBudget, CodeCollabV3OkStatus, CodeCollabV3QueryFileParams,
    CodeCollabV3QueryResponse, CodeCollabV3ReadOk, CodeCollabV3ReadRequest,
    CodeCollabV3ReadResponse, CodeCollabV3RichErrorResponse, CodeCollabV3SaveClaimOutcome,
    CodeCollabV3SaveConflict, CodeCollabV3SaveFaultMode, CodeCollabV3SaveLedgerRecord,
    CodeCollabV3SaveLedgerState, CodeCollabV3SaveRequest, CodeCollabV3SaveResponse,
    CodeCollabV3SaveWriteOutcome, CodeCollabV3UnchangedStatus, PortResult, VerifiedPrincipal,
    validate_v3_query_file_params, validate_v3_read_request, validate_v3_save_request,
};
use lody_ports::{CodeCollabFilesPort, CodeCollabSaveConflictReason};
use parking_lot::Mutex;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use uuid::Uuid;

mod streams_save;

const HANDLE_TTL_MS: i64 = 600_000; // 10 minutes idle TTL
const MAX_HANDLES: usize = 512;
const MAX_SEEK_CURSORS: usize = 128;
const MAX_LINE_INDEX_FILES: usize = 128;
const LOCATE_STEP_MAX_SCAN_BYTES: usize = 256 * 1024;
const UPLOAD_TTL_MS: i64 = 600_000; // 10 minutes idle TTL
const MAX_UPLOADS_PER_PRINCIPAL: usize = 2;
const MAX_STAGING_BYTES_PER_HOST: usize = 64 * 1024 * 1024; // 64 MiB
const SAVE_RECEIPT_TTL_MS: i64 = 86_400_000; // 24 hours
const MAX_EXPIRED_SAVE_TOMBSTONES: usize = 512;

fn new_token(prefix: &str) -> String {
    format!("{prefix}-{}", Uuid::new_v4().simple())
}

fn sha256_prefixed(bytes: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(bytes)))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HandleSource {
    File,
    ConflictDisk,
}

enum FileReadAuthority<'a> {
    Host(&'a VerifiedPrincipal),
    Streams { expires_at_ms: u64 },
}

#[derive(Debug, Clone)]
struct FileHandleRecord {
    principal_key: String,
    host_instance: String,
    capability_generation: u64,
    workspace_id: String,
    session_id: String,
    owner_session_id: String,
    root_id: String,
    resolved_root: PathBuf,
    rel_path: String,
    identity: CodeCollabV3FileIdentity,
    version: String,
    raw_bytes: u64,
    #[allow(dead_code)]
    kind: CodeCollabV3FileKind,
    source: HandleSource,
    last_used_ms: i64,
}

#[derive(Debug, Clone)]
struct SeekCursorRecord {
    principal_key: String,
    host_instance: String,
    capability_generation: u64,
    workspace_id: String,
    session_id: String,
    owner_session_id: String,
    root_id: String,
    resolved_root: PathBuf,
    rel_path: String,
    identity: CodeCollabV3FileIdentity,
    version: String,
    target_line: u64,
    next_offset: u64,
    next_line: u64,
    prev_was_cr: bool,
    last_used_ms: i64,
}

struct StagedUpload {
    upload_id: String,
    principal_key: String,
    workspace_id: String,
    session_id: String,
    owner_session_id: String,
    root_id: String,
    resolved_root: PathBuf,
    rel_path: String,
    intent_hash: String,
    base_version: String,
    base_digest: String,
    new_digest: String,
    raw_bytes: u64,
    format: Option<CodeCollabTextFormat>,
    max_block_bytes: usize,
    block_bytes: usize,
    total_blocks: usize,
    chunks: BTreeMap<u32, Vec<u8>>,
    staged_bytes: usize,
    last_used_ms: i64,
    expires_at_ms: i64,
}

impl StagedUpload {
    fn expected_chunk_len(&self, index: u32) -> Option<usize> {
        let idx = index as usize;
        if idx >= self.total_blocks {
            return None;
        }
        let start = (idx as u64).checked_mul(self.block_bytes as u64)?;
        let remaining = self.raw_bytes.checked_sub(start)?;
        usize::try_from(remaining.min(self.block_bytes as u64)).ok()
    }

    fn received_bitmap_base64(&self) -> String {
        let bitmap_len = self.total_blocks.div_ceil(8);
        let mut bitmap = vec![0u8; bitmap_len];
        for &idx in self.chunks.keys() {
            let i = idx as usize;
            if i < self.total_blocks {
                bitmap[i / 8] |= 1u8 << (i % 8);
            }
        }
        BASE64_STANDARD.encode(&bitmap)
    }

    fn all_chunks_present(&self) -> bool {
        self.chunks.len() == self.total_blocks
    }

    fn assemble_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(usize::try_from(self.raw_bytes).unwrap_or(0));
        for idx in 0..self.total_blocks as u32 {
            if let Some(chunk) = self.chunks.get(&idx) {
                out.extend_from_slice(chunk);
            }
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct LineIndexKey {
    principal_key: String,
    capability_generation: u64,
    workspace_id: String,
    session_id: String,
    owner_session_id: String,
    root_id: String,
    resolved_root: PathBuf,
    rel_path: String,
    version: String,
}

impl LineIndexKey {
    fn from_resolved(
        resolved: &ResolvedV3Session,
        capability_generation: u64,
        rel_path: &str,
        version: &str,
    ) -> Self {
        Self {
            principal_key: resolved.principal_key.clone(),
            capability_generation,
            workspace_id: resolved.workspace_id.0.clone(),
            session_id: resolved.session_id.0.clone(),
            owner_session_id: resolved.owner_session_id.clone(),
            root_id: resolved.root_id.clone(),
            resolved_root: resolved.root.clone(),
            rel_path: rel_path.to_string(),
            version: version.to_string(),
        }
    }
}

#[derive(Default)]
struct FilesV3State {
    handles: HashMap<String, FileHandleRecord>,
    handle_order: VecDeque<String>,
    seek_cursors: HashMap<String, SeekCursorRecord>,
    seek_order: VecDeque<String>,
    /// Sparse `(line -> byte_offset)` index partitioned by `(principal, generation, workspace, session, root, path, version)`.
    line_indexes: HashMap<LineIndexKey, BTreeMap<u64, u64>>,
    line_index_order: VecDeque<LineIndexKey>,
    /// Active multipart uploads keyed by `save_id`.
    uploads: HashMap<String, StagedUpload>,
    upload_id_to_save_id: HashMap<String, String>,
    total_staged_bytes: usize,
    /// `save_id`s currently executing `commit` so cleanup/abort/put cannot race.
    in_commit: HashSet<String>,
    /// Evicted or expired `save_id`s that must return `upload_expired` and never resurrect.
    expired_uploads: HashMap<String, i64>,
    expired_upload_order: VecDeque<String>,
    /// Deterministic fault-injection mode for testing crash/sync/receipt boundaries.
    fault_mode: CodeCollabV3SaveFaultMode,
    /// Set only after ledger initialization succeeds. Readiness probes never create the ledger.
    save_ledger_path: Option<PathBuf>,
}

impl FilesV3State {
    fn purge_expired(&mut self, now_ms: i64) {
        while let Some(front) = self.handle_order.front().cloned() {
            let expired = self
                .handles
                .get(&front)
                .is_none_or(|h| now_ms - h.last_used_ms >= HANDLE_TTL_MS);
            if !expired {
                break;
            }
            self.handle_order.pop_front();
            self.handles.remove(&front);
        }
        while let Some(front) = self.seek_order.front().cloned() {
            let expired = self
                .seek_cursors
                .get(&front)
                .is_none_or(|c| now_ms - c.last_used_ms >= HANDLE_TTL_MS);
            if !expired {
                break;
            }
            self.seek_order.pop_front();
            self.seek_cursors.remove(&front);
        }
        let expired_save_ids: Vec<String> = self
            .uploads
            .iter()
            .filter(|(save_id, up)| {
                !self.in_commit.contains(*save_id) && now_ms >= up.expires_at_ms
            })
            .map(|(save_id, _)| save_id.clone())
            .collect();
        for save_id in expired_save_ids {
            self.remove_upload(&save_id, Some(now_ms));
        }
        while let Some(front) = self.expired_upload_order.front().cloned() {
            let too_old = self
                .expired_uploads
                .get(&front)
                .is_none_or(|ts| now_ms - *ts >= SAVE_RECEIPT_TTL_MS);
            if !too_old && self.expired_uploads.len() <= MAX_EXPIRED_SAVE_TOMBSTONES {
                break;
            }
            self.expired_upload_order.pop_front();
            self.expired_uploads.remove(&front);
        }
    }

    fn insert_handle(&mut self, token: String, rec: FileHandleRecord) {
        self.handle_order.push_back(token.clone());
        self.handles.insert(token, rec);
        while self.handles.len() > MAX_HANDLES {
            let Some(oldest) = self.handle_order.pop_front() else {
                break;
            };
            self.handles.remove(&oldest);
        }
    }

    fn insert_seek_cursor(&mut self, token: String, rec: SeekCursorRecord) {
        self.seek_order.push_back(token.clone());
        self.seek_cursors.insert(token, rec);
        while self.seek_cursors.len() > MAX_SEEK_CURSORS {
            let Some(oldest) = self.seek_order.pop_front() else {
                break;
            };
            self.seek_cursors.remove(&oldest);
        }
    }

    fn record_line_checkpoints(&mut self, key: LineIndexKey, checkpoints: &[(u64, u64)]) {
        if checkpoints.is_empty() {
            return;
        }
        if !self.line_indexes.contains_key(&key) {
            self.line_index_order.push_back(key.clone());
        }
        let map = self.line_indexes.entry(key).or_default();
        for &(line, offset) in checkpoints {
            map.insert(line, offset);
        }
        while self.line_indexes.len() > MAX_LINE_INDEX_FILES {
            let Some(oldest) = self.line_index_order.pop_front() else {
                break;
            };
            self.line_indexes.remove(&oldest);
        }
    }

    fn best_line_checkpoint(&self, key: &LineIndexKey, target_line: u64) -> Option<(u64, u64)> {
        let map = self.line_indexes.get(key)?;
        map.range(..=target_line)
            .next_back()
            .map(|(&line, &off)| (line, off))
    }

    fn remove_upload(&mut self, save_id: &str, record_expired_at: Option<i64>) {
        if let Some(removed) = self.uploads.remove(save_id) {
            self.total_staged_bytes = self.total_staged_bytes.saturating_sub(removed.staged_bytes);
            self.upload_id_to_save_id.remove(&removed.upload_id);
        }
        if let Some(ts) = record_expired_at {
            self.expired_uploads.insert(save_id.to_string(), ts);
            self.expired_upload_order.push_back(save_id.to_string());
        }
    }

    fn purge_session(&mut self, workspace_id: &str, session_id: &str) {
        self.handles.retain(|_, h| {
            !(h.workspace_id == workspace_id
                && (h.session_id == session_id || h.owner_session_id == session_id))
        });
        self.seek_cursors.retain(|_, c| {
            !(c.workspace_id == workspace_id
                && (c.session_id == session_id || c.owner_session_id == session_id))
        });
        self.line_indexes.retain(|k, _| {
            !(k.workspace_id == workspace_id
                && (k.session_id == session_id || k.owner_session_id == session_id))
        });
        let uploads_to_remove: Vec<String> = self
            .uploads
            .iter()
            .filter(|(save_id, up)| {
                !self.in_commit.contains(*save_id)
                    && up.workspace_id == workspace_id
                    && (up.session_id == session_id || up.owner_session_id == session_id)
            })
            .map(|(save_id, _)| save_id.clone())
            .collect();
        for save_id in uploads_to_remove {
            self.remove_upload(&save_id, None);
        }
    }

    fn purge_principal(&mut self, workspace_id: &str, session_id: &str, principal_key: &str) {
        self.handles.retain(|_, h| {
            !(h.principal_key == principal_key
                && h.workspace_id == workspace_id
                && (h.session_id == session_id || h.owner_session_id == session_id))
        });
        self.seek_cursors.retain(|_, c| {
            !(c.principal_key == principal_key
                && c.workspace_id == workspace_id
                && (c.session_id == session_id || c.owner_session_id == session_id))
        });
        self.line_indexes.retain(|k, _| {
            !(k.principal_key == principal_key
                && k.workspace_id == workspace_id
                && (k.session_id == session_id || k.owner_session_id == session_id))
        });
        let uploads_to_remove: Vec<String> = self
            .uploads
            .iter()
            .filter(|(save_id, up)| {
                !self.in_commit.contains(*save_id)
                    && up.principal_key == principal_key
                    && up.workspace_id == workspace_id
                    && (up.session_id == session_id || up.owner_session_id == session_id)
            })
            .map(|(save_id, _)| save_id.clone())
            .collect();
        for save_id in uploads_to_remove {
            self.remove_upload(&save_id, None);
        }
    }

    fn invalidate_path(&mut self, resolved_root: &Path, rel_path: &str) {
        self.handles
            .retain(|_, h| !(h.resolved_root == resolved_root && h.rel_path == rel_path));
        self.seek_cursors
            .retain(|_, c| !(c.resolved_root == resolved_root && c.rel_path == rel_path));
        self.line_indexes
            .retain(|k, _| !(k.resolved_root == resolved_root && k.rel_path == rel_path));
    }
}

/// Bounded per-runtime state for `code-collab/v3-query(file)`, `v3-read`, and `v3-save`.
#[derive(Default)]
pub(crate) struct FilesV3Registry {
    /// Bound lock storage independent of caller-chosen IDs. Serializes remote
    /// begin/replay and abort/commit without holding the registry across I/O.
    streams_save_locks: [Mutex<()>; 32],
    state: Mutex<FilesV3State>,
}

impl FilesV3Registry {
    pub(crate) fn init_save_ledger(
        &self,
        files: Option<&dyn CodeCollabFilesPort>,
        data_dir: &Path,
    ) {
        let ledger_path = data_dir.join("code-collab-v3-save-ledger.sqlite");
        let initialized = files.is_some_and(|f| f.v3_save_ledger_init(&ledger_path));
        self.state.lock().save_ledger_path = initialized.then_some(ledger_path);
    }

    pub(crate) fn purge_session(&self, workspace_id: &str, session_id: &str) {
        self.state.lock().purge_session(workspace_id, session_id);
    }

    pub(crate) fn purge_principal(
        &self,
        workspace_id: &str,
        session_id: &str,
        principal_key: &str,
    ) {
        self.state
            .lock()
            .purge_principal(workspace_id, session_id, principal_key);
    }

    #[cfg(test)]
    pub(crate) fn set_fault_mode(&self, mode: CodeCollabV3SaveFaultMode) {
        self.state.lock().fault_mode = mode;
    }

    fn fault_mode(&self) -> CodeCollabV3SaveFaultMode {
        self.state.lock().fault_mode
    }
}

struct InCommitGuard<'a> {
    registry: &'a FilesV3Registry,
    save_id: String,
    remove_upload_on_drop: bool,
}

impl Drop for InCommitGuard<'_> {
    fn drop(&mut self) {
        let mut state = self.registry.state.lock();
        state.in_commit.remove(&self.save_id);
        if self.remove_upload_on_drop {
            state.remove_upload(&self.save_id, None);
        }
    }
}

fn allows_gzip(encodings: Option<&[CodeCollabV3BlockEncoding]>) -> bool {
    encodings.is_some_and(|list| list.contains(&CodeCollabV3BlockEncoding::Gzip))
}

fn compute_intent_hash(
    resolved: &ResolvedV3Session,
    rel_path: &str,
    base_version: &str,
    base_digest: &str,
    new_digest: &str,
    raw_bytes: u64,
    format: Option<&CodeCollabTextFormat>,
) -> String {
    let canonical = json!([
        resolved.principal_key,
        resolved.workspace_id.0,
        resolved.session_id.0,
        resolved.owner_session_id,
        resolved.root_id,
        resolved.root.to_string_lossy(),
        rel_path,
        base_version,
        base_digest,
        new_digest,
        raw_bytes,
        format,
    ])
    .to_string();
    sha256_prefixed(canonical.as_bytes())
}

fn negotiate_put_block_bytes(
    resolved: &ResolvedV3Session,
    save_id: &str,
    host_instance: &str,
    capability_generation: u64,
    raw_bytes: u64,
    max_block_bytes: usize,
    budget: CodeCollabV3MessageBudget,
) -> Result<(usize, usize), CodeCollabV3ErrorCode> {
    // Measure exact worst-case `put` JSON overhead (empty `data`), including outer envelope.
    let template = json!({
        "op": "put",
        "sessionId": resolved.session_id.0,
        "rootId": resolved.root_id,
        "hostInstance": host_instance,
        "capabilityGeneration": capability_generation,
        "saveId": save_id,
        "uploadId": "up-00000000000000000000000000000000",
        "index": 639,
        "blockDigest": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        "data": "",
    });
    // Account for outer local machine RPC request envelope (~256 bytes conservative margin).
    let template_bytes = serde_json::to_vec(&template)
        .map(|v| v.len())
        .unwrap_or(512);
    let outer_req_overhead = budget.envelope_overhead_bytes.max(256);
    let fixed_overhead = template_bytes.saturating_add(outer_req_overhead);
    if fixed_overhead >= budget.max_message_bytes {
        return Err(CodeCollabV3ErrorCode::BudgetTooSmall);
    }
    let available_b64 = budget.max_message_bytes - fixed_overhead;
    let max_raw_for_budget = (available_b64 / 4) * 3;
    let block_bytes = max_block_bytes
        .min(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES)
        .min(max_raw_for_budget);
    if block_bytes == 0 {
        return Err(CodeCollabV3ErrorCode::BudgetTooSmall);
    }
    let total_blocks = if raw_bytes == 0 {
        0usize
    } else {
        usize::try_from(raw_bytes.div_ceil(block_bytes as u64))
            .map_err(|_| CodeCollabV3ErrorCode::BudgetTooSmall)?
    };
    if total_blocks > CODE_COLLAB_V3_MAX_SAVE_BLOCKS {
        return Err(CodeCollabV3ErrorCode::BudgetTooSmall);
    }
    Ok((block_bytes, total_blocks))
}

impl super::DaemonRuntime {
    /// Capability discovery and writes both probe the initialized ledger without creating it.
    pub(super) fn ready_save_ledger(&self) -> Option<(&dyn CodeCollabFilesPort, PathBuf)> {
        let files = self.deps.worktree.code_collab_files()?;
        let path = self
            .code_collab_v3_files
            .state
            .lock()
            .save_ledger_path
            .clone()?;
        files.v3_save_ledger_probe(&path).then_some((files, path))
    }
}

impl RuntimeCodeCollabRpc {
    pub(crate) fn v3_local_capabilities(&self) -> CodeCollabV3Capabilities {
        let files_ready = self.files().is_ok();
        let save_ready = self.runtime.ready_save_ledger().is_some();
        CodeCollabV3Capabilities {
            code_collab_v3_local_browse: files_ready.then_some(1),
            code_collab_v3_local_diff_list: files_ready.then_some(1),
            code_collab_v3_local_diff: files_ready.then_some(1),
            code_collab_v3_local_files: files_ready.then_some(1),
            code_collab_v3_local_save: save_ready.then_some(1),
            ..Default::default()
        }
    }

    fn make_v3_error(&self, code: CodeCollabV3ErrorCode) -> CodeCollabV3RichErrorResponse {
        if code == CodeCollabV3ErrorCode::ContextMismatch {
            CodeCollabV3RichErrorResponse::context_mismatch(
                self.host_instance(),
                CODE_COLLAB_V3_CAPABILITY_GENERATION,
                self.v3_local_capabilities(),
            )
        } else {
            CodeCollabV3RichErrorResponse::new(code)
        }
    }

    pub(super) fn make_v3_error_for_caller(
        &self,
        caller: &VerifiedPrincipal,
        code: CodeCollabV3ErrorCode,
    ) -> CodeCollabV3RichErrorResponse {
        if code == CodeCollabV3ErrorCode::ContextMismatch {
            let caps = match caller {
                VerifiedPrincipal::LocalHost { .. } => self.v3_local_capabilities(),
                VerifiedPrincipal::EncryptedMember { .. } => {
                    self.runtime
                        .e2ee_code_collab_v3_context_snapshot()
                        .capabilities
                }
                _ => return CodeCollabV3RichErrorResponse::new(code),
            };
            CodeCollabV3RichErrorResponse::context_mismatch(
                self.host_instance(),
                CODE_COLLAB_V3_CAPABILITY_GENERATION,
                caps,
            )
        } else {
            CodeCollabV3RichErrorResponse::new(code)
        }
    }

    fn make_v3_streams_error(&self, code: CodeCollabV3ErrorCode) -> CodeCollabV3RichErrorResponse {
        if code == CodeCollabV3ErrorCode::ContextMismatch {
            CodeCollabV3RichErrorResponse::context_mismatch(
                self.host_instance(),
                CODE_COLLAB_V3_CAPABILITY_GENERATION,
                CodeCollabV3Capabilities::streams_read_only(),
            )
        } else {
            CodeCollabV3RichErrorResponse::new(code)
        }
    }

    fn reverify_v3_access_with_expiry(
        &self,
        resolved: &ResolvedV3Session,
        streams_expiry_ms: Option<u64>,
    ) -> PortResult<Result<(), CodeCollabV3ErrorCode>> {
        if let Some(exp) = streams_expiry_ms {
            let now_ms =
                u64::try_from(self.runtime.deps.clock.now_epoch_ms().as_i64()).unwrap_or(0);
            if exp <= now_ms {
                self.purge_v3_principal(
                    &resolved.workspace_id.0,
                    &resolved.session_id.0,
                    &resolved.principal_key,
                );
                return Ok(Err(CodeCollabV3ErrorCode::PermissionDenied));
            }
        }
        self.reverify_v3_access(resolved)
    }

    fn make_v3_query_error(&self, code: CodeCollabV3ErrorCode) -> CodeCollabV3ErrorResponse {
        CodeCollabV3ErrorResponse::new(code)
    }

    fn issue_file_handle(
        &self,
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        inspection: &CodeCollabV3FileInspection,
        source: HandleSource,
        now_ms: i64,
    ) -> CodeCollabV3FileDescriptor {
        let handle = new_token("fh");
        let rec = FileHandleRecord {
            principal_key: resolved.principal_key.clone(),
            host_instance: host_instance.to_string(),
            capability_generation,
            workspace_id: resolved.workspace_id.0.clone(),
            session_id: resolved.session_id.0.clone(),
            owner_session_id: resolved.owner_session_id.clone(),
            root_id: resolved.root_id.clone(),
            resolved_root: resolved.root.clone(),
            rel_path: inspection.rel_path.clone(),
            identity: inspection.identity.clone(),
            version: inspection.version.clone(),
            raw_bytes: inspection.raw_bytes,
            kind: inspection.kind,
            source,
            last_used_ms: now_ms,
        };
        {
            let mut state = self.runtime.code_collab_v3_files.state.lock();
            state.purge_expired(now_ms);
            state.insert_handle(handle.clone(), rec);
        }
        CodeCollabV3FileDescriptor {
            handle,
            version: inspection.version.clone(),
            raw_bytes: inspection.raw_bytes,
            kind: inspection.kind,
            format: inspection.format.clone(),
            digest: inspection.digest.clone(),
            block_bytes: CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES,
        }
    }

    /// Executes `code-collab/v3-query` with `kind: "file"` for LocalHost or verified E2EE `machineRead`.
    pub(crate) fn execute_v3_query_file(
        &self,
        caller: &VerifiedPrincipal,
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        params: &CodeCollabV3QueryFileParams,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        // Only LocalHost and verified E2EE EncryptedMember (machineRead) are allowed on this path.
        // Never purge other principals' caches on an unauthorized attempt.
        if !caller_has_files_read_permission(caller) {
            return Ok(CodeCollabV3QueryResponse::Error(
                self.make_v3_query_error(CodeCollabV3ErrorCode::PermissionDenied),
            ));
        }
        self.execute_v3_query_file_resolved(
            resolved,
            host_instance,
            capability_generation,
            params,
            budget,
            None,
        )
    }

    /// Executes `code-collab/v3-query` with `kind: "file"` for a verified plain-Streams `sessionRead` caller (including Guest).
    pub(crate) fn execute_v3_streams_query_file(
        &self,
        caller: &lody_app::CodeCollabV3VerifiedStreamsCaller,
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        params: &CodeCollabV3QueryFileParams,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        self.execute_v3_query_file_resolved(
            resolved,
            host_instance,
            capability_generation,
            params,
            budget,
            Some(caller.expires_at_ms),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_v3_query_file_resolved(
        &self,
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        params: &CodeCollabV3QueryFileParams,
        budget: CodeCollabV3MessageBudget,
        streams_expiry_ms: Option<u64>,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        if !validate_v3_query_file_params(params) {
            return Ok(CodeCollabV3QueryResponse::Error(
                self.make_v3_query_error(CodeCollabV3ErrorCode::InvalidRequest),
            ));
        }
        // Remote sensitive-path check MUST run before any disk existence probe or locateLine scan.
        if resolved.is_remote
            && super::remote_sensitive_path::is_remote_sensitive_path(&resolved.root, &params.path)
        {
            return Ok(CodeCollabV3QueryResponse::Error(
                self.make_v3_query_error(CodeCollabV3ErrorCode::PermissionDenied),
            ));
        }
        let Ok(files) = self.files() else {
            return Ok(CodeCollabV3QueryResponse::Error(
                self.make_v3_query_error(CodeCollabV3ErrorCode::Unavailable),
            ));
        };

        if let Some(target_line) = params.locate_line {
            return self.execute_v3_locate_line(
                files,
                resolved,
                host_instance,
                capability_generation,
                params,
                target_line,
                budget,
                streams_expiry_ms,
            );
        }

        let need_digest = params.require_digest == Some(true)
            || params.known_digest.is_some()
            || params.known_keys.as_ref().is_some_and(|k| !k.is_empty());

        let inspection = match files.v3_inspect_file(
            &resolved.root,
            &params.path,
            need_digest,
            CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
        ) {
            Ok(insp) => insp,
            Err(CodeCollabV3ErrorCode::TooLarge)
                if params.require_digest == Some(false) && !need_digest =>
            {
                let large_allowed = if !resolved.is_remote {
                    Ok(true)
                } else {
                    match self
                        .runtime
                        .deps
                        .backend
                        .as_deref()
                        .and_then(|backend| backend.entitlement())
                    {
                        Some(port) => port
                            .allows_large_file_download(&resolved.workspace_id)
                            .map_err(|_| CodeCollabV3ErrorCode::Unavailable),
                        None => Ok(false),
                    }
                };
                match large_allowed {
                    Ok(true) => match files.v3_inspect_file(
                        &resolved.root,
                        &params.path,
                        false,
                        CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
                    ) {
                        Ok(insp) => insp,
                        Err(code) => {
                            return Ok(CodeCollabV3QueryResponse::Error(
                                self.make_v3_query_error(code),
                            ));
                        }
                    },
                    Ok(false) => {
                        return Ok(CodeCollabV3QueryResponse::Error(
                            self.make_v3_query_error(CodeCollabV3ErrorCode::TooLarge),
                        ));
                    }
                    Err(code) => {
                        return Ok(CodeCollabV3QueryResponse::Error(
                            self.make_v3_query_error(code),
                        ));
                    }
                }
            }
            Err(code) => {
                return Ok(CodeCollabV3QueryResponse::Error(
                    self.make_v3_query_error(code),
                ));
            }
        };

        if let Some(known_digest) = params.known_digest.as_deref()
            && inspection.digest.as_deref() == Some(known_digest)
        {
            if let Err(code) = self.reverify_v3_access_with_expiry(resolved, streams_expiry_ms)? {
                return Ok(CodeCollabV3QueryResponse::Error(
                    self.make_v3_query_error(code),
                ));
            }
            let resp = CodeCollabV3QueryResponse::FileUnchanged(CodeCollabV3FileUnchanged {
                status: CodeCollabV3UnchangedStatus::Unchanged,
                version: inspection.version,
            });
            return Ok(if budget.fits(&resp) {
                resp
            } else {
                CodeCollabV3QueryResponse::Error(
                    self.make_v3_query_error(CodeCollabV3ErrorCode::BudgetTooSmall),
                )
            });
        }

        let now_ms = self.runtime.deps.clock.now_epoch_ms().as_i64();
        let descriptor = self.issue_file_handle(
            resolved,
            host_instance,
            capability_generation,
            &inspection,
            HandleSource::File,
            now_ms,
        );

        let base_ok = CodeCollabV3FileOk {
            status: CodeCollabV3OkStatus::Ok,
            file: descriptor.clone(),
            inline_blocks: None,
            next_offset: None,
        };
        let Some(base_total_bytes) = budget.total_bytes_if_fits(&base_ok) else {
            return Ok(CodeCollabV3QueryResponse::Error(
                self.make_v3_query_error(CodeCollabV3ErrorCode::BudgetTooSmall),
            ));
        };
        let base_json_bytes = base_total_bytes - budget.envelope_overhead_bytes;

        // Check `knownKeys` suppression ONLY after authorization and file verification.
        let suppressed_by_known_keys = params
            .known_keys
            .as_ref()
            .zip(inspection.digest.as_deref())
            .is_some_and(|(keys, digest)| keys.iter().any(|k| k == digest));

        let inline_budget = params.inline_budget_bytes.unwrap_or(0);
        let mut final_ok = base_ok;

        if inline_budget > 0 && !suppressed_by_known_keys && inspection.raw_bytes > 0 {
            let range = params
                .inline_range
                .clone()
                .unwrap_or(CodeCollabV3InlineRange {
                    offset: 0,
                    length: CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES
                        .min(usize::try_from(inspection.raw_bytes).unwrap_or(usize::MAX)),
                });
            if range.offset < inspection.raw_bytes {
                let effective_len =
                    usize::try_from((range.length as u64).min(inspection.raw_bytes - range.offset))
                        .unwrap_or(0)
                        .min(CODE_COLLAB_V3_MAX_READ_RAW_BYTES);
                if effective_len > 0 {
                    let allow_gzip = allows_gzip(params.accept_encodings.as_deref());
                    if let Ok((blocks, next_offset)) = pack_inline_blocks(
                        files,
                        &resolved.root,
                        &inspection,
                        &descriptor,
                        range.offset,
                        effective_len,
                        allow_gzip,
                        budget,
                        base_json_bytes,
                        inline_budget,
                    ) && !blocks.is_empty()
                    {
                        final_ok.inline_blocks = Some(blocks);
                        final_ok.next_offset = next_offset;
                    }
                }
            }
        }

        if let Err(code) = self.reverify_v3_access_with_expiry(resolved, streams_expiry_ms)? {
            return Ok(CodeCollabV3QueryResponse::Error(
                self.make_v3_query_error(code),
            ));
        }

        Ok(CodeCollabV3QueryResponse::FileOk(final_ok))
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_v3_locate_line(
        &self,
        files: &dyn CodeCollabFilesPort,
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        params: &CodeCollabV3QueryFileParams,
        target_line: u64,
        budget: CodeCollabV3MessageBudget,
        streams_expiry_ms: Option<u64>,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        let now_ms = self.runtime.deps.clock.now_epoch_ms().as_i64();
        let (rel_path, identity, version, start_offset, start_line, prev_was_cr) =
            if let Some(cursor_tok) = params.seek_cursor.as_deref() {
                let cursor_rec = {
                    let mut state = self.runtime.code_collab_v3_files.state.lock();
                    state.purge_expired(now_ms);
                    state.seek_cursors.get_mut(cursor_tok).map(|c| {
                        c.last_used_ms = now_ms;
                        c.clone()
                    })
                };
                let Some(rec) = cursor_rec else {
                    return Ok(CodeCollabV3QueryResponse::Error(
                        self.make_v3_query_error(CodeCollabV3ErrorCode::Stale),
                    ));
                };
                if rec.principal_key != resolved.principal_key
                    || rec.host_instance != host_instance
                    || rec.capability_generation != capability_generation
                    || rec.workspace_id != resolved.workspace_id.0
                    || rec.session_id != resolved.session_id.0
                    || rec.owner_session_id != resolved.owner_session_id
                    || rec.root_id != resolved.root_id
                {
                    return Ok(CodeCollabV3QueryResponse::Error(
                        self.make_v3_query_error(CodeCollabV3ErrorCode::PermissionDenied),
                    ));
                }
                if rec.resolved_root != resolved.root {
                    self.runtime
                        .code_collab_v3_files
                        .state
                        .lock()
                        .seek_cursors
                        .remove(cursor_tok);
                    return Ok(CodeCollabV3QueryResponse::Error(
                        self.make_v3_query_error(CodeCollabV3ErrorCode::Stale),
                    ));
                }
                if resolved.is_remote
                    && super::remote_sensitive_path::is_remote_sensitive_path(
                        &resolved.root,
                        &rec.rel_path,
                    )
                {
                    self.runtime
                        .code_collab_v3_files
                        .state
                        .lock()
                        .seek_cursors
                        .remove(cursor_tok);
                    return Ok(CodeCollabV3QueryResponse::Error(
                        self.make_v3_query_error(CodeCollabV3ErrorCode::PermissionDenied),
                    ));
                }
                if rec.target_line != target_line || rec.rel_path != params.path {
                    return Ok(CodeCollabV3QueryResponse::Error(
                        self.make_v3_query_error(CodeCollabV3ErrorCode::InvalidRequest),
                    ));
                }
                (
                    rec.rel_path,
                    rec.identity,
                    rec.version,
                    rec.next_offset,
                    rec.next_line,
                    rec.prev_was_cr,
                )
            } else {
                let inspection = match files.v3_inspect_file(
                    &resolved.root,
                    &params.path,
                    false,
                    CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
                ) {
                    Ok(i) => i,
                    Err(code) => {
                        return Ok(CodeCollabV3QueryResponse::Error(
                            self.make_v3_query_error(code),
                        ));
                    }
                };
                if inspection.kind != CodeCollabV3FileKind::Text {
                    return Ok(CodeCollabV3QueryResponse::Error(
                        self.make_v3_query_error(CodeCollabV3ErrorCode::UnsupportedBinary),
                    ));
                }
                let index_key = LineIndexKey::from_resolved(
                    resolved,
                    capability_generation,
                    &inspection.rel_path,
                    &inspection.version,
                );
                let (s_line, s_off) = {
                    let state = self.runtime.code_collab_v3_files.state.lock();
                    state
                        .best_line_checkpoint(&index_key, target_line)
                        .unwrap_or((1, 0))
                };
                (
                    inspection.rel_path,
                    inspection.identity,
                    inspection.version,
                    s_off,
                    s_line,
                    false,
                )
            };

        let step = match files.v3_locate_line_step(
            &resolved.root,
            &rel_path,
            &identity,
            target_line,
            start_offset,
            start_line,
            prev_was_cr,
            LOCATE_STEP_MAX_SCAN_BYTES,
        ) {
            Ok(step) => step,
            Err(code) => {
                if matches!(
                    code,
                    CodeCollabV3ErrorCode::Stale | CodeCollabV3ErrorCode::PermissionDenied
                ) && let Some(cursor_tok) = params.seek_cursor.as_deref()
                {
                    self.runtime
                        .code_collab_v3_files
                        .state
                        .lock()
                        .seek_cursors
                        .remove(cursor_tok);
                }
                return Ok(CodeCollabV3QueryResponse::Error(
                    self.make_v3_query_error(code),
                ));
            }
        };

        if let Err(code) = self.reverify_v3_access_with_expiry(resolved, streams_expiry_ms)? {
            return Ok(CodeCollabV3QueryResponse::Error(
                self.make_v3_query_error(code),
            ));
        }

        let index_key =
            LineIndexKey::from_resolved(resolved, capability_generation, &rel_path, &version);
        match step {
            CodeCollabV3LocateStepResult::Found {
                line,
                offset,
                checkpoints,
            } => {
                self.runtime
                    .code_collab_v3_files
                    .state
                    .lock()
                    .record_line_checkpoints(index_key, &checkpoints);
                let resp =
                    CodeCollabV3QueryResponse::LocateLineFound(CodeCollabV3LocateLineFound {
                        status: CodeCollabV3OkStatus::Ok,
                        version,
                        line,
                        offset,
                    });
                Ok(if budget.fits(&resp) {
                    resp
                } else {
                    CodeCollabV3QueryResponse::Error(
                        self.make_v3_query_error(CodeCollabV3ErrorCode::BudgetTooSmall),
                    )
                })
            }
            CodeCollabV3LocateStepResult::Continue {
                next_offset,
                next_line,
                prev_was_cr,
                checkpoints,
            } => {
                let next_tok = new_token("seek");
                {
                    let mut state = self.runtime.code_collab_v3_files.state.lock();
                    state.record_line_checkpoints(index_key, &checkpoints);
                    state.insert_seek_cursor(
                        next_tok.clone(),
                        SeekCursorRecord {
                            principal_key: resolved.principal_key.clone(),
                            host_instance: host_instance.to_string(),
                            capability_generation,
                            workspace_id: resolved.workspace_id.0.clone(),
                            session_id: resolved.session_id.0.clone(),
                            owner_session_id: resolved.owner_session_id.clone(),
                            root_id: resolved.root_id.clone(),
                            resolved_root: resolved.root.clone(),
                            rel_path,
                            identity,
                            version: version.clone(),
                            target_line,
                            next_offset,
                            next_line,
                            prev_was_cr,
                            last_used_ms: now_ms,
                        },
                    );
                }
                let resp =
                    CodeCollabV3QueryResponse::LocateLineSeeking(CodeCollabV3LocateLineSeeking {
                        status: CodeCollabV3OkStatus::Ok,
                        version,
                        seek_cursor: next_tok,
                    });
                Ok(if budget.fits(&resp) {
                    resp
                } else {
                    CodeCollabV3QueryResponse::Error(
                        self.make_v3_query_error(CodeCollabV3ErrorCode::BudgetTooSmall),
                    )
                })
            }
            CodeCollabV3LocateStepResult::OutOfRange => Ok(CodeCollabV3QueryResponse::Error(
                self.make_v3_query_error(CodeCollabV3ErrorCode::LineOutOfRange),
            )),
        }
    }

    /// Executes `code-collab/v3-read` for LocalHost or verified E2EE `machineRead`.
    pub(crate) fn v3_read_impl(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3ReadRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3ReadResponse> {
        if !validate_v3_read_request(req) {
            return Ok(CodeCollabV3ReadResponse::Error(
                self.make_v3_error_for_caller(ctx.caller, CodeCollabV3ErrorCode::InvalidRequest),
            ));
        }
        if !caller_has_files_read_permission(ctx.caller) {
            return Ok(CodeCollabV3ReadResponse::Error(
                self.make_v3_error_for_caller(ctx.caller, CodeCollabV3ErrorCode::PermissionDenied),
            ));
        }

        let resolved = match self.authorize_and_resolve_v3(
            ctx,
            &req.session_id,
            &req.root_id,
            &req.host_instance,
            req.capability_generation,
        )? {
            Ok(resolved) => resolved,
            Err(code) => {
                return Ok(CodeCollabV3ReadResponse::Error(
                    self.make_v3_error_for_caller(ctx.caller, code),
                ));
            }
        };

        self.execute_v3_read_resolved(resolved, req, budget, FileReadAuthority::Host(ctx.caller))
    }

    /// Executes `code-collab/v3-read` for a verified plain-Streams `sessionRead` caller (including Guest).
    pub(crate) fn v3_streams_read_impl(
        &self,
        caller: &lody_app::CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3ReadRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3ReadResponse> {
        if !validate_v3_read_request(req) {
            return Ok(CodeCollabV3ReadResponse::Error(
                self.make_v3_streams_error(CodeCollabV3ErrorCode::InvalidRequest),
            ));
        }

        let resolved = match self.authorize_and_resolve_v3_streams(
            caller,
            &req.session_id,
            &req.root_id,
            &req.host_instance,
            req.capability_generation,
        )? {
            Ok(resolved) => resolved,
            Err(code) => {
                return Ok(CodeCollabV3ReadResponse::Error(
                    self.make_v3_streams_error(code),
                ));
            }
        };

        self.execute_v3_read_resolved(
            resolved,
            req,
            budget,
            FileReadAuthority::Streams {
                expires_at_ms: caller.expires_at_ms,
            },
        )
    }

    fn execute_v3_read_resolved(
        &self,
        mut resolved: ResolvedV3Session,
        req: &CodeCollabV3ReadRequest,
        budget: CodeCollabV3MessageBudget,
        authority: FileReadAuthority<'_>,
    ) -> PortResult<CodeCollabV3ReadResponse> {
        let make_err = |code| match authority {
            FileReadAuthority::Host(caller) => self.make_v3_error_for_caller(caller, code),
            FileReadAuthority::Streams { .. } => self.make_v3_streams_error(code),
        };
        let Ok(files) = self.files() else {
            return Ok(CodeCollabV3ReadResponse::Error(make_err(
                CodeCollabV3ErrorCode::Unavailable,
            )));
        };

        let now_ms = self.runtime.deps.clock.now_epoch_ms().as_i64();
        let handle_rec = {
            let mut state = self.runtime.code_collab_v3_files.state.lock();
            state.purge_expired(now_ms);
            state.handles.get_mut(&req.handle).map(|h| {
                h.last_used_ms = now_ms;
                h.clone()
            })
        };
        let Some(handle) = handle_rec else {
            return Ok(CodeCollabV3ReadResponse::Error(make_err(
                CodeCollabV3ErrorCode::HandleExpired,
            )));
        };

        let streams_expiry_ms = match authority {
            FileReadAuthority::Streams { expires_at_ms } => Some(expires_at_ms),
            FileReadAuthority::Host(VerifiedPrincipal::EncryptedMember { .. })
                if handle.source == HandleSource::ConflictDisk =>
            {
                let trust = self.runtime.e2ee_gateway().trust_port();
                let Some(state) = trust.workspace_trust(&resolved.workspace_id)? else {
                    return Ok(CodeCollabV3ReadResponse::Error(make_err(
                        CodeCollabV3ErrorCode::PermissionDenied,
                    )));
                };
                resolved.bind_e2ee_save_authority(&state.genesis, &state.generation);
                None
            }
            FileReadAuthority::Host(_) => None,
        };
        let resolved = &resolved;
        if handle.principal_key != resolved.principal_key
            || handle.host_instance != req.host_instance
            || handle.capability_generation != req.capability_generation
            || handle.workspace_id != resolved.workspace_id.0
            || handle.session_id != resolved.session_id.0
            || handle.owner_session_id != resolved.owner_session_id
            || handle.root_id != resolved.root_id
        {
            return Ok(CodeCollabV3ReadResponse::Error(make_err(
                CodeCollabV3ErrorCode::PermissionDenied,
            )));
        }
        if handle.resolved_root != resolved.root {
            self.runtime
                .code_collab_v3_files
                .state
                .lock()
                .handles
                .remove(&req.handle);
            return Ok(CodeCollabV3ReadResponse::Error(make_err(
                CodeCollabV3ErrorCode::Stale,
            )));
        }
        if resolved.is_remote
            && super::remote_sensitive_path::is_remote_sensitive_path(
                &resolved.root,
                &handle.rel_path,
            )
        {
            self.runtime
                .code_collab_v3_files
                .state
                .lock()
                .handles
                .remove(&req.handle);
            return Ok(CodeCollabV3ReadResponse::Error(make_err(
                CodeCollabV3ErrorCode::PermissionDenied,
            )));
        }

        if req.offset > handle.raw_bytes {
            return Ok(CodeCollabV3ReadResponse::Error(make_err(
                CodeCollabV3ErrorCode::RangeOutOfBounds,
            )));
        }
        if req.offset == handle.raw_bytes {
            // Verify the file is still unchanged on disk even for an empty EOF range read.
            if let Err(code) = files.v3_read_file_range(
                &resolved.root,
                &handle.rel_path,
                &handle.identity,
                req.offset,
                0,
            ) {
                if matches!(
                    code,
                    CodeCollabV3ErrorCode::Stale | CodeCollabV3ErrorCode::PermissionDenied
                ) {
                    self.runtime
                        .code_collab_v3_files
                        .state
                        .lock()
                        .handles
                        .remove(&req.handle);
                }
                return Ok(CodeCollabV3ReadResponse::Error(make_err(code)));
            }
            if let Err(code) = self.reverify_v3_access_with_expiry(resolved, streams_expiry_ms)? {
                return Ok(CodeCollabV3ReadResponse::Error(make_err(code)));
            }
            let resp = CodeCollabV3ReadResponse::ok(Vec::new(), None);
            return Ok(if budget.fits(&resp) {
                resp
            } else {
                CodeCollabV3ReadResponse::Error(make_err(CodeCollabV3ErrorCode::BudgetTooSmall))
            });
        }

        let range_end = req
            .offset
            .saturating_add(req.length as u64)
            .min(handle.raw_bytes);
        let allow_gzip = allows_gzip(req.accept_encodings.as_deref());

        let packed = pack_read_blocks(
            files,
            &resolved.root,
            &handle.rel_path,
            &handle.identity,
            &handle.version,
            handle.raw_bytes,
            req.offset,
            range_end,
            allow_gzip,
            budget,
        );

        let (blocks, next_offset) = match packed {
            Ok(v) => v,
            Err(code) => {
                if matches!(
                    code,
                    CodeCollabV3ErrorCode::Stale | CodeCollabV3ErrorCode::PermissionDenied
                ) {
                    self.runtime
                        .code_collab_v3_files
                        .state
                        .lock()
                        .handles
                        .remove(&req.handle);
                }
                return Ok(CodeCollabV3ReadResponse::Error(make_err(code)));
            }
        };

        if let Err(code) = self.reverify_v3_access_with_expiry(resolved, streams_expiry_ms)? {
            return Ok(CodeCollabV3ReadResponse::Error(make_err(code)));
        }

        Ok(CodeCollabV3ReadResponse::ok(blocks, next_offset))
    }

    /// Executes `code-collab/v3-save` (`single | begin | put | status | commit | abort`).
    pub(crate) fn v3_save_impl(
        &self,
        ctx: CodeCollabCallContext<'_>,
        req: &CodeCollabV3SaveRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        if !validate_v3_save_request(req) {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::InvalidRequest),
            ));
        }

        // This entry is local only. Streams must use the separately authenticated write port.
        if !caller_has_save_permission(ctx.caller) {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error_for_caller(ctx.caller, CodeCollabV3ErrorCode::PermissionDenied),
            ));
        }

        let (session_id, root_id, host_instance, capability_generation, save_id) = req.routing();
        let resolved = match self.authorize_and_resolve_v3(
            ctx,
            session_id,
            root_id,
            host_instance,
            capability_generation,
        )? {
            Ok(resolved) => resolved,
            Err(code) => {
                return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
            }
        };

        self.execute_v3_save(&resolved, req, save_id, budget, &|| true)
    }

    fn execute_v3_save(
        &self,
        resolved: &ResolvedV3Session,
        req: &CodeCollabV3SaveRequest,
        save_id: &str,
        budget: CodeCollabV3MessageBudget,
        write_authorized: &(dyn Fn() -> bool + Sync),
    ) -> PortResult<CodeCollabV3SaveResponse> {
        let (_, _, host_instance, capability_generation, _) = req.routing();
        // The lifecycle-initialized durable ledger MUST be readable on either plane.
        let Some((files, ledger_path)) = self.runtime.ready_save_ledger() else {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::Unavailable),
            ));
        };

        let now_ms = self.runtime.deps.clock.now_epoch_ms().as_i64();
        self.runtime
            .code_collab_v3_files
            .state
            .lock()
            .purge_expired(now_ms);

        match req {
            CodeCollabV3SaveRequest::Status { .. } => {
                self.handle_v3_save_status(files, &ledger_path, resolved, save_id, now_ms)
            }
            CodeCollabV3SaveRequest::Single {
                path,
                base_version,
                base_digest,
                new_digest,
                raw_bytes,
                format,
                data,
                ..
            } => self.handle_v3_save_single(
                write_authorized,
                files,
                &ledger_path,
                resolved,
                host_instance,
                capability_generation,
                save_id,
                path,
                base_version,
                base_digest,
                new_digest,
                *raw_bytes,
                format.as_ref(),
                data,
                now_ms,
                budget,
            ),
            CodeCollabV3SaveRequest::Begin {
                path,
                base_version,
                base_digest,
                new_digest,
                raw_bytes,
                format,
                max_block_bytes,
                ..
            } => self.handle_v3_save_begin(
                files,
                &ledger_path,
                resolved,
                host_instance,
                capability_generation,
                save_id,
                path,
                base_version,
                base_digest,
                new_digest,
                *raw_bytes,
                format.as_ref(),
                *max_block_bytes,
                now_ms,
                budget,
            ),
            CodeCollabV3SaveRequest::Put {
                upload_id,
                index,
                data,
                block_digest,
                ..
            } => self.handle_v3_save_put(
                files,
                &ledger_path,
                resolved,
                save_id,
                upload_id,
                *index,
                data,
                block_digest,
                now_ms,
            ),
            CodeCollabV3SaveRequest::Commit { upload_id, .. } => self.handle_v3_save_commit(
                write_authorized,
                files,
                &ledger_path,
                resolved,
                host_instance,
                capability_generation,
                save_id,
                upload_id,
                now_ms,
                budget,
            ),
            CodeCollabV3SaveRequest::Abort { upload_id, .. } => {
                self.handle_v3_save_abort(files, &ledger_path, resolved, save_id, upload_id, now_ms)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn replay_ledger_record(
        &self,
        files: &dyn CodeCollabFilesPort,
        resolved: &ResolvedV3Session,
        record: &CodeCollabV3SaveLedgerRecord,
        expected_intent: Option<&str>,
        expected_upload_id: Option<&str>,
        is_status_query: bool,
        now_ms: i64,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        if record.principal_key != resolved.principal_key
            || record.workspace_id != resolved.workspace_id.0
            || record.session_id != resolved.session_id.0
            || record.owner_session_id != resolved.owner_session_id
            || record.root_id != resolved.root_id
        {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::PermissionDenied),
            ));
        }
        if record.resolved_root != resolved.root.to_string_lossy() {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::Stale),
            ));
        }
        if resolved.is_remote
            && super::remote_sensitive_path::is_remote_sensitive_path(
                &resolved.root,
                &record.rel_path,
            )
        {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::PermissionDenied),
            ));
        }
        if let Some(intent) = expected_intent
            && record.intent_hash != intent
        {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::IntentMismatch),
            ));
        }
        if let Some(up_id) = expected_upload_id
            && record.upload_id.as_deref() != Some(up_id)
        {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::IntentMismatch),
            ));
        }
        if now_ms >= record.expires_at_ms {
            return Ok(if is_status_query {
                CodeCollabV3SaveResponse::unknown()
            } else {
                CodeCollabV3SaveResponse::Error(self.make_v3_error(CodeCollabV3ErrorCode::Stale))
            });
        }

        // Re-verify live authorization before delivering any persisted receipt.
        if let Err(code) = self.reverify_v3_access(resolved)? {
            return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
        }

        let resp = match record.state {
            CodeCollabV3SaveLedgerState::Ok
            | CodeCollabV3SaveLedgerState::Conflict
            | CodeCollabV3SaveLedgerState::Aborted => {
                if let Some(json_str) = &record.receipt_json
                    && let Ok(mut resp) = serde_json::from_str::<CodeCollabV3SaveResponse>(json_str)
                {
                    // Strip stale `diskRef` handles from previous host instances.
                    if record.host_instance != self.host_instance()
                        && let CodeCollabV3SaveResponse::Conflict(ref mut conflict) = resp
                    {
                        conflict.disk_ref = None;
                    }
                    resp
                } else {
                    CodeCollabV3SaveResponse::unknown()
                }
            }
            CodeCollabV3SaveLedgerState::Unknown => CodeCollabV3SaveResponse::unknown(),
            CodeCollabV3SaveLedgerState::Committing => {
                if record.host_instance == self.host_instance() {
                    let still_in_commit = self
                        .runtime
                        .code_collab_v3_files
                        .state
                        .lock()
                        .in_commit
                        .contains(&record.save_id);
                    if still_in_commit {
                        return Ok(CodeCollabV3SaveResponse::committing());
                    }
                }
                // Crash / post-rename receipt failure recovery: check if disk bytes equal target.
                if let Ok(insp) = files.v3_inspect_file(
                    &resolved.root,
                    &record.rel_path,
                    true,
                    CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
                ) && insp.digest.as_deref() == Some(record.new_digest.as_str())
                    && insp.raw_bytes == record.raw_bytes
                {
                    CodeCollabV3SaveResponse::content_matches(
                        record.new_digest.clone(),
                        record.raw_bytes,
                    )
                } else {
                    CodeCollabV3SaveResponse::unknown()
                }
            }
        };
        Ok(resp)
    }

    fn handle_v3_save_status(
        &self,
        files: &dyn CodeCollabFilesPort,
        ledger_path: &Path,
        resolved: &ResolvedV3Session,
        save_id: &str,
        now_ms: i64,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        let existing = match files.v3_save_ledger_get(ledger_path, save_id) {
            Ok(v) => v,
            Err(code) => return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code))),
        };
        if let Some(record) = existing {
            return self.replay_ledger_record(files, resolved, &record, None, None, true, now_ms);
        }

        let staged_status = {
            let mut state = self.runtime.code_collab_v3_files.state.lock();
            state.purge_expired(now_ms);
            if state.in_commit.contains(save_id) {
                Some(CodeCollabV3SaveResponse::committing())
            } else if let Some(up) = state.uploads.get(save_id) {
                if up.principal_key != resolved.principal_key
                    || up.workspace_id != resolved.workspace_id.0
                    || up.session_id != resolved.session_id.0
                    || up.owner_session_id != resolved.owner_session_id
                    || up.root_id != resolved.root_id
                {
                    Some(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error(CodeCollabV3ErrorCode::PermissionDenied),
                    ))
                } else if up.resolved_root != resolved.root {
                    Some(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error(CodeCollabV3ErrorCode::Stale),
                    ))
                } else {
                    Some(CodeCollabV3SaveResponse::uploading(
                        up.upload_id.clone(),
                        up.block_bytes,
                        up.expires_at_ms,
                        up.received_bitmap_base64(),
                    ))
                }
            } else if state.expired_uploads.contains_key(save_id) {
                Some(CodeCollabV3SaveResponse::upload_expired())
            } else {
                None
            }
        };

        if let Err(code) = self.reverify_v3_access(resolved)? {
            return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
        }
        Ok(staged_status.unwrap_or_else(CodeCollabV3SaveResponse::unknown))
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_v3_save_single(
        &self,
        write_authorized: &(dyn Fn() -> bool + Sync),
        files: &dyn CodeCollabFilesPort,
        ledger_path: &Path,
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        save_id: &str,
        path: &str,
        base_version: &str,
        base_digest: &str,
        new_digest: &str,
        raw_bytes: u64,
        format: Option<&CodeCollabTextFormat>,
        data_b64: &str,
        now_ms: i64,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        let intent_hash = compute_intent_hash(
            resolved,
            path,
            base_version,
            base_digest,
            new_digest,
            raw_bytes,
            format,
        );

        let existing = match files.v3_save_ledger_get(ledger_path, save_id) {
            Ok(v) => v,
            Err(code) => return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code))),
        };
        if let Some(record) = existing {
            return self.replay_ledger_record(
                files,
                resolved,
                &record,
                Some(&intent_hash),
                None,
                false,
                now_ms,
            );
        }

        // Atomically acquire in-memory commit slot so concurrent `single` with same `saveId`
        // cannot double-pass precheck or race with multipart staging.
        let _commit_guard = {
            let mut state = self.runtime.code_collab_v3_files.state.lock();
            state.purge_expired(now_ms);
            if state.in_commit.contains(save_id) {
                return Ok(CodeCollabV3SaveResponse::committing());
            }
            if state.uploads.contains_key(save_id) || state.expired_uploads.contains_key(save_id) {
                return Ok(CodeCollabV3SaveResponse::Error(
                    self.make_v3_error(CodeCollabV3ErrorCode::IntentMismatch),
                ));
            }
            state.in_commit.insert(save_id.to_string());
            InCommitGuard {
                registry: &self.runtime.code_collab_v3_files,
                save_id: save_id.to_string(),
                remove_upload_on_drop: false,
            }
        };

        // Re-check durable ledger under `in_commit` in case a concurrent caller just finished.
        let existing_after_lock = match files.v3_save_ledger_get(ledger_path, save_id) {
            Ok(v) => v,
            Err(code) => return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code))),
        };
        if let Some(record) = existing_after_lock {
            return self.replay_ledger_record(
                files,
                resolved,
                &record,
                Some(&intent_hash),
                None,
                false,
                now_ms,
            );
        }

        let Ok(bytes) = BASE64_STANDARD.decode(data_b64) else {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::InvalidRequest),
            ));
        };
        if bytes.len() as u64 != raw_bytes {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::InvalidRequest),
            ));
        }

        self.execute_v3_save_commit_bytes(
            write_authorized,
            files,
            ledger_path,
            resolved,
            host_instance,
            capability_generation,
            save_id,
            None,
            path,
            &intent_hash,
            base_version,
            base_digest,
            new_digest,
            format,
            &bytes,
            now_ms,
            budget,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_v3_save_begin(
        &self,
        files: &dyn CodeCollabFilesPort,
        ledger_path: &Path,
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        save_id: &str,
        path: &str,
        base_version: &str,
        base_digest: &str,
        new_digest: &str,
        raw_bytes: u64,
        format: Option<&CodeCollabTextFormat>,
        max_block_bytes: usize,
        now_ms: i64,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        let intent_hash = compute_intent_hash(
            resolved,
            path,
            base_version,
            base_digest,
            new_digest,
            raw_bytes,
            format,
        );

        let existing = match files.v3_save_ledger_get(ledger_path, save_id) {
            Ok(v) => v,
            Err(code) => return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code))),
        };
        if let Some(record) = existing {
            return self.replay_ledger_record(
                files,
                resolved,
                &record,
                Some(&intent_hash),
                None,
                false,
                now_ms,
            );
        }

        // Check existing active upload, in-commit, or expired tombstone for `save_id`.
        {
            let mut state = self.runtime.code_collab_v3_files.state.lock();
            state.purge_expired(now_ms);
            if state.in_commit.contains(save_id) {
                return Ok(CodeCollabV3SaveResponse::committing());
            }
            if let Some(existing) = state.uploads.get(save_id) {
                if existing.principal_key != resolved.principal_key
                    || existing.workspace_id != resolved.workspace_id.0
                    || existing.session_id != resolved.session_id.0
                    || existing.owner_session_id != resolved.owner_session_id
                    || existing.root_id != resolved.root_id
                {
                    return Ok(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error(CodeCollabV3ErrorCode::PermissionDenied),
                    ));
                }
                if existing.resolved_root != resolved.root {
                    return Ok(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error(CodeCollabV3ErrorCode::Stale),
                    ));
                }
                if existing.intent_hash != intent_hash
                    || existing.max_block_bytes != max_block_bytes
                {
                    return Ok(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error(CodeCollabV3ErrorCode::IntentMismatch),
                    ));
                }
                return Ok(CodeCollabV3SaveResponse::begin_ok(
                    existing.upload_id.clone(),
                    existing.block_bytes,
                    existing.expires_at_ms,
                ));
            }
            if state.expired_uploads.contains_key(save_id) {
                return Ok(CodeCollabV3SaveResponse::upload_expired());
            }
        }

        let (block_bytes, total_blocks) = match negotiate_put_block_bytes(
            resolved,
            save_id,
            host_instance,
            capability_generation,
            raw_bytes,
            max_block_bytes,
            budget,
        ) {
            Ok(v) => v,
            Err(code) => {
                return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
            }
        };

        // Verify disk preconditions before allocating staging (§5.2).
        match files.v3_inspect_file(
            &resolved.root,
            path,
            true,
            CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
        ) {
            Ok(insp) => {
                let is_text = insp.kind == CodeCollabV3FileKind::Text;
                let disk_state = if is_text {
                    CodeCollabV3DiskState::ReadableText
                } else {
                    CodeCollabV3DiskState::Binary
                };
                if !is_text
                    || insp.digest.as_deref() != Some(base_digest)
                    || insp.version != base_version
                {
                    let reason = if insp.digest.as_deref() != Some(base_digest) {
                        CodeCollabSaveConflictReason::DigestMismatch
                    } else {
                        CodeCollabSaveConflictReason::PathChanged
                    };
                    let disk_ref = is_text.then(|| {
                        self.issue_file_handle(
                            resolved,
                            host_instance,
                            capability_generation,
                            &insp,
                            HandleSource::ConflictDisk,
                            now_ms,
                        )
                    });
                    return Ok(CodeCollabV3SaveResponse::conflict(
                        reason,
                        base_digest.to_string(),
                        insp.digest,
                        disk_state,
                        disk_ref,
                    ));
                }
            }
            Err(CodeCollabV3ErrorCode::FileNotFound) => {
                return Ok(CodeCollabV3SaveResponse::conflict(
                    CodeCollabSaveConflictReason::FileDeleted,
                    base_digest.to_string(),
                    None,
                    CodeCollabV3DiskState::Deleted,
                    None,
                ));
            }
            Err(CodeCollabV3ErrorCode::PathConflict) => {
                return Ok(CodeCollabV3SaveResponse::conflict(
                    CodeCollabSaveConflictReason::PathConflict,
                    base_digest.to_string(),
                    None,
                    CodeCollabV3DiskState::PathConflict,
                    None,
                ));
            }
            Err(CodeCollabV3ErrorCode::TooLarge) => {
                return Ok(CodeCollabV3SaveResponse::conflict(
                    CodeCollabSaveConflictReason::DigestMismatch,
                    base_digest.to_string(),
                    None,
                    CodeCollabV3DiskState::TooLarge,
                    None,
                ));
            }
            Err(CodeCollabV3ErrorCode::InvalidEncoding) => {
                return Ok(CodeCollabV3SaveResponse::conflict(
                    CodeCollabSaveConflictReason::DigestMismatch,
                    base_digest.to_string(),
                    None,
                    CodeCollabV3DiskState::InvalidEncoding,
                    None,
                ));
            }
            Err(code) => {
                return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
            }
        }

        let upload_id = new_token("up");
        let expires_at_ms = now_ms + UPLOAD_TTL_MS;
        let expected_size = usize::try_from(raw_bytes).unwrap_or(usize::MAX);

        {
            let mut state = self.runtime.code_collab_v3_files.state.lock();
            state.purge_expired(now_ms);
            let principal_uploads = state
                .uploads
                .values()
                .filter(|u| u.principal_key == resolved.principal_key)
                .count();
            if principal_uploads >= MAX_UPLOADS_PER_PRINCIPAL
                || state.total_staged_bytes.saturating_add(expected_size)
                    > MAX_STAGING_BYTES_PER_HOST
            {
                return Ok(CodeCollabV3SaveResponse::Error(
                    self.make_v3_error(CodeCollabV3ErrorCode::QuotaExceeded),
                ));
            }
            state
                .upload_id_to_save_id
                .insert(upload_id.clone(), save_id.to_string());
            state.uploads.insert(
                save_id.to_string(),
                StagedUpload {
                    upload_id: upload_id.clone(),
                    principal_key: resolved.principal_key.clone(),
                    workspace_id: resolved.workspace_id.0.clone(),
                    session_id: resolved.session_id.0.clone(),
                    owner_session_id: resolved.owner_session_id.clone(),
                    root_id: resolved.root_id.clone(),
                    resolved_root: resolved.root.clone(),
                    rel_path: path.to_string(),
                    intent_hash,
                    base_version: base_version.to_string(),
                    base_digest: base_digest.to_string(),
                    new_digest: new_digest.to_string(),
                    raw_bytes,
                    format: format.cloned(),
                    max_block_bytes,
                    block_bytes,
                    total_blocks,
                    chunks: BTreeMap::new(),
                    staged_bytes: 0,
                    last_used_ms: now_ms,
                    expires_at_ms,
                },
            );
        }

        Ok(CodeCollabV3SaveResponse::begin_ok(
            upload_id,
            block_bytes,
            expires_at_ms,
        ))
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_v3_save_put(
        &self,
        files: &dyn CodeCollabFilesPort,
        ledger_path: &Path,
        resolved: &ResolvedV3Session,
        save_id: &str,
        upload_id: &str,
        index: u32,
        data_b64: &str,
        block_digest: &str,
        now_ms: i64,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        let existing = match files.v3_save_ledger_get(ledger_path, save_id) {
            Ok(v) => v,
            Err(code) => return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code))),
        };
        if let Some(record) = existing {
            return self.replay_ledger_record(
                files,
                resolved,
                &record,
                None,
                Some(upload_id),
                false,
                now_ms,
            );
        }

        let Ok(raw) = BASE64_STANDARD.decode(data_b64) else {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::InvalidRequest),
            ));
        };
        if raw.len() > CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::InvalidRequest),
            ));
        }
        if sha256_prefixed(&raw) != block_digest {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::DigestMismatch),
            ));
        }

        let mut state = self.runtime.code_collab_v3_files.state.lock();
        state.purge_expired(now_ms);
        if state.in_commit.contains(save_id) {
            return Ok(CodeCollabV3SaveResponse::committing());
        }
        if state.expired_uploads.contains_key(save_id) {
            return Ok(CodeCollabV3SaveResponse::upload_expired());
        }
        let next_total = state.total_staged_bytes.saturating_add(raw.len());
        let Some(up) = state.uploads.get_mut(save_id) else {
            return Ok(CodeCollabV3SaveResponse::upload_expired());
        };
        if up.principal_key != resolved.principal_key
            || up.workspace_id != resolved.workspace_id.0
            || up.session_id != resolved.session_id.0
            || up.owner_session_id != resolved.owner_session_id
            || up.root_id != resolved.root_id
            || up.resolved_root != resolved.root
        {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::PermissionDenied),
            ));
        }
        if up.upload_id != upload_id {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::IntentMismatch),
            ));
        }
        let Some(expected_len) = up.expected_chunk_len(index) else {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::InvalidRequest),
            ));
        };
        if raw.len() != expected_len {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::InvalidRequest),
            ));
        }
        if let Some(existing) = up.chunks.get(&index) {
            return if existing == &raw {
                // Idempotent duplicate chunk.
                up.last_used_ms = now_ms;
                up.expires_at_ms = now_ms + UPLOAD_TTL_MS;
                Ok(CodeCollabV3SaveResponse::put_ok(index))
            } else {
                Ok(CodeCollabV3SaveResponse::Error(
                    self.make_v3_error(CodeCollabV3ErrorCode::IntentMismatch),
                ))
            };
        }

        if next_total > MAX_STAGING_BYTES_PER_HOST {
            return Ok(CodeCollabV3SaveResponse::Error(
                self.make_v3_error(CodeCollabV3ErrorCode::QuotaExceeded),
            ));
        }
        let added = raw.len();
        up.staged_bytes = up.staged_bytes.saturating_add(added);
        up.last_used_ms = now_ms;
        up.expires_at_ms = now_ms + UPLOAD_TTL_MS;
        up.chunks.insert(index, raw);
        state.total_staged_bytes = next_total;

        Ok(CodeCollabV3SaveResponse::put_ok(index))
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_v3_save_commit(
        &self,
        write_authorized: &(dyn Fn() -> bool + Sync),
        files: &dyn CodeCollabFilesPort,
        ledger_path: &Path,
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        save_id: &str,
        upload_id: &str,
        now_ms: i64,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        let existing = match files.v3_save_ledger_get(ledger_path, save_id) {
            Ok(v) => v,
            Err(code) => return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code))),
        };
        if let Some(record) = existing {
            return self.replay_ledger_record(
                files,
                resolved,
                &record,
                None,
                Some(upload_id),
                false,
                now_ms,
            );
        }

        // Atomically mark `in_commit` (RAII guard) and extract staged upload so cleanup/abort cannot race.
        let (extracted, _commit_guard) = {
            let mut state = self.runtime.code_collab_v3_files.state.lock();
            state.purge_expired(now_ms);
            if state.in_commit.contains(save_id) {
                return Ok(CodeCollabV3SaveResponse::committing());
            }
            if state.expired_uploads.contains_key(save_id) {
                return Ok(CodeCollabV3SaveResponse::upload_expired());
            }
            let Some(up) = state.uploads.get(save_id) else {
                return Ok(CodeCollabV3SaveResponse::upload_expired());
            };
            if up.principal_key != resolved.principal_key
                || up.workspace_id != resolved.workspace_id.0
                || up.session_id != resolved.session_id.0
                || up.owner_session_id != resolved.owner_session_id
                || up.root_id != resolved.root_id
            {
                return Ok(CodeCollabV3SaveResponse::Error(
                    self.make_v3_error(CodeCollabV3ErrorCode::PermissionDenied),
                ));
            }
            if up.resolved_root != resolved.root {
                return Ok(CodeCollabV3SaveResponse::Error(
                    self.make_v3_error(CodeCollabV3ErrorCode::Stale),
                ));
            }
            if up.upload_id != upload_id {
                return Ok(CodeCollabV3SaveResponse::Error(
                    self.make_v3_error(CodeCollabV3ErrorCode::IntentMismatch),
                ));
            }
            if !up.all_chunks_present() {
                return Ok(CodeCollabV3SaveResponse::Error(
                    self.make_v3_error(CodeCollabV3ErrorCode::MissingBlocks),
                ));
            }
            let bytes = up.assemble_bytes();
            let snapshot = (
                up.rel_path.clone(),
                up.intent_hash.clone(),
                up.base_version.clone(),
                up.base_digest.clone(),
                up.new_digest.clone(),
                up.format.clone(),
                bytes,
            );
            state.in_commit.insert(save_id.to_string());
            (
                snapshot,
                InCommitGuard {
                    registry: &self.runtime.code_collab_v3_files,
                    save_id: save_id.to_string(),
                    remove_upload_on_drop: true,
                },
            )
        };

        // Re-check durable ledger under `in_commit` in case `abort` just claimed `save_id`.
        let existing_after_lock = match files.v3_save_ledger_get(ledger_path, save_id) {
            Ok(v) => v,
            Err(code) => return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code))),
        };
        if let Some(record) = existing_after_lock {
            return self.replay_ledger_record(
                files,
                resolved,
                &record,
                None,
                Some(upload_id),
                false,
                now_ms,
            );
        }

        let (rel_path, intent_hash, base_version, base_digest, new_digest, format, bytes) =
            extracted;
        self.execute_v3_save_commit_bytes(
            write_authorized,
            files,
            ledger_path,
            resolved,
            host_instance,
            capability_generation,
            save_id,
            Some(upload_id),
            &rel_path,
            &intent_hash,
            &base_version,
            &base_digest,
            &new_digest,
            format.as_ref(),
            &bytes,
            now_ms,
            budget,
        )
    }

    fn handle_v3_save_abort(
        &self,
        files: &dyn CodeCollabFilesPort,
        ledger_path: &Path,
        resolved: &ResolvedV3Session,
        save_id: &str,
        upload_id: &str,
        now_ms: i64,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        // Already committed/terminal cannot be rolled back: fail-closed ledger check first.
        let existing = match files.v3_save_ledger_get(ledger_path, save_id) {
            Ok(v) => v,
            Err(code) => return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code))),
        };
        if let Some(record) = existing {
            return self.replay_ledger_record(
                files,
                resolved,
                &record,
                None,
                Some(upload_id),
                false,
                now_ms,
            );
        }

        let abort_record = {
            let mut state = self.runtime.code_collab_v3_files.state.lock();
            state.purge_expired(now_ms);
            if state.in_commit.contains(save_id) {
                return Ok(CodeCollabV3SaveResponse::committing());
            }
            if let Some(up) = state.uploads.get(save_id) {
                if up.principal_key != resolved.principal_key
                    || up.workspace_id != resolved.workspace_id.0
                    || up.session_id != resolved.session_id.0
                    || up.owner_session_id != resolved.owner_session_id
                    || up.root_id != resolved.root_id
                {
                    return Ok(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error(CodeCollabV3ErrorCode::PermissionDenied),
                    ));
                }
                if up.resolved_root != resolved.root {
                    return Ok(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error(CodeCollabV3ErrorCode::Stale),
                    ));
                }
                if up.upload_id != upload_id {
                    return Ok(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error(CodeCollabV3ErrorCode::IntentMismatch),
                    ));
                }
                let record = CodeCollabV3SaveLedgerRecord {
                    save_id: save_id.to_string(),
                    host_instance: self.host_instance().to_string(),
                    principal_key: resolved.principal_key.clone(),
                    workspace_id: resolved.workspace_id.0.clone(),
                    session_id: resolved.session_id.0.clone(),
                    owner_session_id: resolved.owner_session_id.clone(),
                    root_id: resolved.root_id.clone(),
                    resolved_root: resolved.root.to_string_lossy().into_owned(),
                    rel_path: up.rel_path.clone(),
                    upload_id: Some(upload_id.to_string()),
                    intent_hash: up.intent_hash.clone(),
                    base_version: up.base_version.clone(),
                    base_digest: up.base_digest.clone(),
                    new_digest: up.new_digest.clone(),
                    raw_bytes: up.raw_bytes,
                    state: CodeCollabV3SaveLedgerState::Aborted,
                    receipt_json: serde_json::to_string(&CodeCollabV3SaveResponse::aborted(
                        upload_id.to_string(),
                    ))
                    .ok(),
                    created_at_ms: now_ms,
                    updated_at_ms: now_ms,
                    expires_at_ms: now_ms + SAVE_RECEIPT_TTL_MS,
                };
                state.remove_upload(save_id, None);
                Some(record)
            } else if state.expired_uploads.contains_key(save_id) {
                return Ok(CodeCollabV3SaveResponse::upload_expired());
            } else {
                None
            }
        };

        if let Some(record) = abort_record {
            match files.v3_save_ledger_claim(ledger_path, &record, now_ms) {
                Ok(CodeCollabV3SaveClaimOutcome::Claimed) => {}
                Ok(CodeCollabV3SaveClaimOutcome::AlreadyExists(existing)) => {
                    return self.replay_ledger_record(
                        files,
                        resolved,
                        &existing,
                        None,
                        Some(upload_id),
                        false,
                        now_ms,
                    );
                }
                Err(code) => {
                    return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
                }
            }
        }

        if let Err(code) = self.reverify_v3_access(resolved)? {
            return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
        }
        Ok(CodeCollabV3SaveResponse::aborted(upload_id.to_string()))
    }

    #[allow(clippy::too_many_arguments)]
    fn execute_v3_save_commit_bytes(
        &self,
        write_authorized: &(dyn Fn() -> bool + Sync),
        files: &dyn CodeCollabFilesPort,
        ledger_path: &Path,
        resolved: &ResolvedV3Session,
        host_instance: &str,
        capability_generation: u64,
        save_id: &str,
        upload_id: Option<&str>,
        rel_path: &str,
        intent_hash: &str,
        base_version: &str,
        base_digest: &str,
        new_digest: &str,
        format: Option<&CodeCollabTextFormat>,
        bytes: &[u8],
        now_ms: i64,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3SaveResponse> {
        // Re-verify live authorization and root mapping right before entering replacement.
        if let Err(code) = self.reverify_v3_access(resolved)? {
            return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
        }

        let committing_record = CodeCollabV3SaveLedgerRecord {
            save_id: save_id.to_string(),
            host_instance: self.host_instance().to_string(),
            principal_key: resolved.principal_key.clone(),
            workspace_id: resolved.workspace_id.0.clone(),
            session_id: resolved.session_id.0.clone(),
            owner_session_id: resolved.owner_session_id.clone(),
            root_id: resolved.root_id.clone(),
            resolved_root: resolved.root.to_string_lossy().into_owned(),
            rel_path: rel_path.to_string(),
            upload_id: upload_id.map(str::to_owned),
            intent_hash: intent_hash.to_string(),
            base_version: base_version.to_string(),
            base_digest: base_digest.to_string(),
            new_digest: new_digest.to_string(),
            raw_bytes: bytes.len() as u64,
            state: CodeCollabV3SaveLedgerState::Committing,
            receipt_json: None,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
            expires_at_ms: now_ms + SAVE_RECEIPT_TTL_MS,
        };

        let temp_nonce = Uuid::new_v4().simple().to_string();
        let fault_mode = self.runtime.code_collab_v3_files.fault_mode();
        let reverify_in_lock = || match self.reverify_v3_access(resolved) {
            Ok(Ok(())) if write_authorized() => Ok(()),
            Ok(Ok(())) => Err(CodeCollabV3ErrorCode::PermissionDenied),
            Ok(Err(code)) => Err(code),
            Err(_) => Err(CodeCollabV3ErrorCode::Unavailable),
        };
        let outcome = files.v3_save_replace_file(
            &resolved.root,
            rel_path,
            base_version,
            base_digest,
            new_digest,
            format,
            bytes,
            &temp_nonce,
            ledger_path,
            &committing_record,
            now_ms,
            fault_mode,
            &reverify_in_lock,
        );

        match outcome {
            CodeCollabV3SaveWriteOutcome::AlreadyClaimed(existing) => self.replay_ledger_record(
                files,
                resolved,
                &existing,
                Some(intent_hash),
                upload_id,
                false,
                now_ms,
            ),
            CodeCollabV3SaveWriteOutcome::Committed {
                version,
                digest,
                raw_bytes,
            } => {
                let resp = CodeCollabV3SaveResponse::ok(version, digest, raw_bytes);
                let Ok(receipt_json) = serde_json::to_string(&resp) else {
                    // The write committed. Keep the pending ledger for recovery.
                    return Ok(CodeCollabV3SaveResponse::unknown());
                };
                let updated_at = self.runtime.deps.clock.now_epoch_ms().as_i64();

                match files.v3_save_ledger_finalize(
                    ledger_path,
                    save_id,
                    &committing_record.host_instance,
                    intent_hash,
                    CodeCollabV3SaveLedgerState::Ok,
                    Some(&receipt_json),
                    updated_at,
                ) {
                    Ok(true) => {}
                    Ok(false) | Err(_) => {
                        return Ok(CodeCollabV3SaveResponse::unknown());
                    }
                }

                // Invalidate cached handles/cursors for this path after successful replacement.
                self.runtime
                    .code_collab_v3_files
                    .state
                    .lock()
                    .invalidate_path(&resolved.root, rel_path);

                // Re-verify auth before delivering receipt (do NOT roll back already committed write).
                if let Err(code) = self.reverify_v3_access(resolved)? {
                    return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
                }
                Ok(if budget.fits(&resp) {
                    resp
                } else {
                    CodeCollabV3SaveResponse::unknown()
                })
            }
            CodeCollabV3SaveWriteOutcome::Conflict {
                reason,
                disk_digest,
                disk_state,
                disk_inspection,
            } => {
                let disk_ref = disk_inspection.as_ref().map(|insp| {
                    self.issue_file_handle(
                        resolved,
                        host_instance,
                        capability_generation,
                        insp,
                        HandleSource::ConflictDisk,
                        now_ms,
                    )
                });
                let resp = CodeCollabV3SaveResponse::Conflict(CodeCollabV3SaveConflict {
                    status: lody_app::CodeCollabV3ConflictStatus::Conflict,
                    reason,
                    base_digest: base_digest.to_string(),
                    disk_digest,
                    disk_state,
                    disk_ref,
                });
                let mut terminal_rec = committing_record;
                terminal_rec.state = CodeCollabV3SaveLedgerState::Conflict;
                let Ok(receipt_json) = serde_json::to_string(&resp) else {
                    return Ok(CodeCollabV3SaveResponse::Error(
                        self.make_v3_error(CodeCollabV3ErrorCode::Unavailable),
                    ));
                };
                terminal_rec.receipt_json = Some(receipt_json);
                terminal_rec.updated_at_ms = self.runtime.deps.clock.now_epoch_ms().as_i64();
                match files.v3_save_ledger_claim(ledger_path, &terminal_rec, now_ms) {
                    Ok(CodeCollabV3SaveClaimOutcome::Claimed) => {}
                    Ok(CodeCollabV3SaveClaimOutcome::AlreadyExists(existing)) => {
                        return self.replay_ledger_record(
                            files,
                            resolved,
                            &existing,
                            Some(intent_hash),
                            upload_id,
                            false,
                            now_ms,
                        );
                    }
                    Err(code) => {
                        return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
                    }
                }

                if let Err(code) = self.reverify_v3_access(resolved)? {
                    return Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)));
                }
                Ok(if budget.fits(&resp) {
                    resp
                } else {
                    // Drop optional diskRef if response ever exceeded budget.
                    let CodeCollabV3SaveResponse::Conflict(mut c) = resp else {
                        return Ok(CodeCollabV3SaveResponse::Error(
                            self.make_v3_error(CodeCollabV3ErrorCode::BudgetTooSmall),
                        ));
                    };
                    c.disk_ref = None;
                    let trimmed = CodeCollabV3SaveResponse::Conflict(c);
                    if budget.fits(&trimmed) {
                        trimmed
                    } else {
                        CodeCollabV3SaveResponse::Error(
                            self.make_v3_error(CodeCollabV3ErrorCode::BudgetTooSmall),
                        )
                    }
                })
            }
            CodeCollabV3SaveWriteOutcome::UnknownAfterRename => {
                self.runtime
                    .code_collab_v3_files
                    .state
                    .lock()
                    .invalidate_path(&resolved.root, rel_path);
                Ok(CodeCollabV3SaveResponse::unknown())
            }
            CodeCollabV3SaveWriteOutcome::Error(code) => {
                Ok(CodeCollabV3SaveResponse::Error(self.make_v3_error(code)))
            }
        }
    }
}

fn caller_has_files_read_permission(caller: &VerifiedPrincipal) -> bool {
    matches!(
        caller,
        VerifiedPrincipal::LocalHost { .. } | VerifiedPrincipal::EncryptedMember { .. }
    )
}

fn caller_has_save_permission(caller: &VerifiedPrincipal) -> bool {
    matches!(caller, VerifiedPrincipal::LocalHost { .. })
}

#[allow(clippy::too_many_arguments)]
fn pack_read_blocks(
    files: &dyn CodeCollabFilesPort,
    root: &Path,
    rel_path: &str,
    identity: &CodeCollabV3FileIdentity,
    version: &str,
    total_bytes: u64,
    start_offset: u64,
    range_end: u64,
    allow_gzip: bool,
    budget: CodeCollabV3MessageBudget,
) -> Result<(Vec<CodeCollabV3DataBlock>, Option<u64>), CodeCollabV3ErrorCode> {
    let mut blocks = Vec::new();
    let mut cursor = start_offset;
    let mut total_raw = 0usize;

    while blocks.len() < CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE
        && cursor < range_end
        && total_raw < CODE_COLLAB_V3_MAX_READ_RAW_BYTES
    {
        let remaining_range = usize::try_from(range_end - cursor).unwrap_or(usize::MAX);
        let max_this = remaining_range
            .min(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES)
            .min(CODE_COLLAB_V3_MAX_READ_RAW_BYTES - total_raw);
        if max_this == 0 {
            break;
        }

        let raw = files.v3_read_file_range(root, rel_path, identity, cursor, max_this)?;
        if raw.is_empty() {
            break;
        }

        let encoded = files.v3_encode_block(&raw, allow_gzip)?;
        let candidate_block = CodeCollabV3DataBlock {
            version: version.to_string(),
            offset: cursor,
            raw_length: encoded.raw_length,
            total_bytes,
            encoding: encoded.encoding,
            encoded_length: encoded.encoded_length,
            block_digest: encoded.block_digest,
            data: encoded.data_base64,
        };

        let next_pos = cursor + raw.len() as u64;
        let next_off = (next_pos < range_end).then_some(next_pos);
        blocks.push(candidate_block);
        let candidate_resp = CodeCollabV3ReadOk {
            status: CodeCollabV3OkStatus::Ok,
            blocks: blocks.clone(),
            next_offset: next_off,
        };

        if budget.fits(&candidate_resp) {
            cursor = next_pos;
            total_raw += raw.len();
            continue;
        }

        // Did not fit: pop and either stop (if we already have >= 1 block) or shrink first block.
        blocks.pop();
        if !blocks.is_empty() {
            break;
        }

        // Shrink first block via binary search so a tight budget still makes positive progress.
        let mut lo = 1usize;
        let mut hi = raw.len().saturating_sub(1);
        let mut best: Option<(CodeCollabV3DataBlock, usize)> = None;
        while lo <= hi {
            let mid = lo + (hi - lo) / 2;
            let enc = files.v3_encode_block(&raw[..mid], allow_gzip)?;
            let blk = CodeCollabV3DataBlock {
                version: version.to_string(),
                offset: cursor,
                raw_length: enc.raw_length,
                total_bytes,
                encoding: enc.encoding,
                encoded_length: enc.encoded_length,
                block_digest: enc.block_digest,
                data: enc.data_base64,
            };
            let cand_next = cursor + mid as u64;
            let resp = CodeCollabV3ReadOk {
                status: CodeCollabV3OkStatus::Ok,
                blocks: vec![blk.clone()],
                next_offset: (cand_next < range_end).then_some(cand_next),
            };
            if budget.fits(&resp) {
                best = Some((blk, mid));
                lo = mid + 1;
            } else if mid == 1 {
                break;
            } else {
                hi = mid - 1;
            }
        }

        let Some((blk, len)) = best else {
            return Err(CodeCollabV3ErrorCode::BudgetTooSmall);
        };
        blocks.push(blk);
        cursor += len as u64;
        break;
    }

    let next_offset = (cursor < range_end).then_some(cursor);
    Ok((blocks, next_offset))
}

#[allow(clippy::too_many_arguments)]
fn pack_inline_blocks(
    files: &dyn CodeCollabFilesPort,
    root: &Path,
    inspection: &CodeCollabV3FileInspection,
    descriptor: &CodeCollabV3FileDescriptor,
    start_offset: u64,
    length: usize,
    allow_gzip: bool,
    budget: CodeCollabV3MessageBudget,
    base_json_bytes: usize,
    inline_budget_bytes: usize,
) -> Result<(Vec<CodeCollabV3DataBlock>, Option<u64>), CodeCollabV3ErrorCode> {
    let range_end = start_offset
        .saturating_add(length as u64)
        .min(inspection.raw_bytes);
    let mut blocks = Vec::new();
    let mut cursor = start_offset;
    let mut total_raw = 0usize;

    while blocks.len() < CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE
        && cursor < range_end
        && total_raw < CODE_COLLAB_V3_MAX_READ_RAW_BYTES
    {
        let remaining = usize::try_from(range_end - cursor).unwrap_or(usize::MAX);
        let max_this = remaining
            .min(CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES)
            .min(CODE_COLLAB_V3_MAX_READ_RAW_BYTES - total_raw);
        if max_this == 0 {
            break;
        }
        let raw = files.v3_read_file_range(
            root,
            &inspection.rel_path,
            &inspection.identity,
            cursor,
            max_this,
        )?;
        if raw.is_empty() {
            break;
        }
        let encoded = files.v3_encode_block(&raw, allow_gzip)?;
        let blk = CodeCollabV3DataBlock {
            version: inspection.version.clone(),
            offset: cursor,
            raw_length: encoded.raw_length,
            total_bytes: inspection.raw_bytes,
            encoding: encoded.encoding,
            encoded_length: encoded.encoded_length,
            block_digest: encoded.block_digest,
            data: encoded.data_base64,
        };
        let next_pos = cursor + raw.len() as u64;
        let next_off = (next_pos < range_end).then_some(next_pos);

        blocks.push(blk);
        let candidate = CodeCollabV3FileOk {
            status: CodeCollabV3OkStatus::Ok,
            file: descriptor.clone(),
            inline_blocks: Some(blocks.clone()),
            next_offset: next_off,
        };
        let fits_both = budget.total_bytes_if_fits(&candidate).is_some_and(|total| {
            let json_bytes = total - budget.envelope_overhead_bytes;
            json_bytes.saturating_sub(base_json_bytes) <= inline_budget_bytes
        });
        if fits_both {
            cursor = next_pos;
            total_raw += raw.len();
        } else {
            blocks.pop();
            break;
        }
    }

    let next_offset = if blocks.is_empty() {
        None
    } else {
        (cursor < range_end).then_some(cursor)
    };
    Ok((blocks, next_offset))
}
