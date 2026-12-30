//! Per-connection staged Code Collab v3 multipart save coordinator for `nextFiles`.
//!
//! The renderer uploads raw base64 content fragments only. Full-file `newDigest`,
//! per-block `blockDigest`, `rawBytes`, `uploadId`, target binding, terminal state,
//! and authorization checks stay strictly inside Rust and the existing `v3_save`
//! runtime ledger (`ready_save_ledger`). Never stores files to disk directly, never
//! expands V3's 10 MiB ceiling, and never blind-retries an unconfirmed commit.

use super::Owner;
use super::files::{NEXT_FILES_BUDGET, NEXT_FILES_MAX_READ_BYTES, resolve_root_id, sha256_digest};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use lody_app::{
    CodeCollabCallContext, CodeCollabRpcPort, CodeCollabTextFormat, CodeCollabV3SaveRequest,
    CodeCollabV3SaveResponse, validate_v3_save_request,
};
use lody_app_protocol::next::{Error, SessionId};
use lody_ports::code_collab::{is_valid_v3_id, is_valid_v3_opaque_token};
use lody_ports::{
    CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES, CODE_COLLAB_V3_MAX_SAFE_JS_INT,
    CODE_COLLAB_V3_MAX_SAVE_BLOCKS, CODE_COLLAB_V3_MAX_TEXT_BYTES, CodeCollabV3ErrorCode,
    VerifiedPrincipal, WorkspaceId, is_valid_v3_rel_file_path, is_valid_v3_save_id,
    is_valid_v3_sha256_digest, is_valid_v3_text_format,
};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

const MAX_ACTIVE_SAVES: usize = 4;
const MAX_CHUNK_BYTES: usize = NEXT_FILES_MAX_READ_BYTES;
const MAX_SAVE_BYTES: usize = CODE_COLLAB_V3_MAX_TEXT_BYTES as usize;
const MAX_TOTAL_STAGE_BYTES: usize = CODE_COLLAB_V3_MAX_TEXT_BYTES as usize;
const MAX_CHUNKS: usize = CODE_COLLAB_V3_MAX_SAVE_BLOCKS;

pub(super) struct SaveBeginParams {
    pub session_id: SessionId,
    pub root_id: Option<String>,
    pub host_instance: String,
    pub capability_generation: u64,
    pub path: String,
    pub expected_version: String,
    pub base_digest: String,
    pub format: Option<CodeCollabTextFormat>,
}

#[derive(Clone)]
pub(super) struct SaveBinding {
    owner_user_id: String,
    workspace_id: String,
    machine_id: String,
    pub session_id: SessionId,
    root_id: String,
    host_instance: String,
    capability_generation: u64,
    path: String,
    base_version: String,
    base_digest: String,
    format: Option<CodeCollabTextFormat>,
}

#[derive(Clone)]
struct ExpectedSave {
    base_digest: String,
    new_digest: String,
    raw_bytes: u64,
}

impl SaveBinding {
    fn matches_owner(&self, owner: &Owner, session_id: &SessionId) -> bool {
        self.owner_user_id == owner.user.0
            && self.workspace_id == owner.ws.0
            && self.machine_id == owner.machine.0
            && &self.session_id == session_id
    }

    fn matches_status_context(
        &self,
        root_id: &str,
        host_instance: &str,
        capability_generation: u64,
    ) -> bool {
        self.root_id == root_id
            && self.host_instance == host_instance
            && self.capability_generation == capability_generation
    }
}

enum SavePhase {
    Staging {
        chunks: BTreeMap<u32, Vec<u8>>,
        bytes: usize,
    },
    Committing {
        upload_id: Option<String>,
        expected: Option<ExpectedSave>,
    },
    Unknown {
        upload_id: Option<String>,
        expected: Option<ExpectedSave>,
    },
}

enum RecordUploadOutcome {
    Proceed,
    AbortedInFlight,
    Cleared,
}

struct SaveRecord {
    binding: SaveBinding,
    phase: SavePhase,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, SaveRecord>,
    total_bytes: usize,
}

pub(super) struct CommitPlan {
    pub save_id: String,
    pub binding: SaveBinding,
    payload: Vec<u8>,
}

pub(super) enum AbortAction {
    /// Local `Staging` buffer was actually removed before any V3 upload started.
    ClearedLocal,
    /// Active/unknown upload has a daemon `upload_id`; caller must run `execute_abort`.
    Remote(Box<AbortTarget>),
    /// In-flight/unknown save has no confirmed `upload_id`; cannot claim aborted.
    Unknown,
    /// Unknown `save_id`; never fabricate an `"aborted"` receipt.
    Missing,
}

pub(super) struct AbortTarget {
    pub save_id: String,
    pub binding: SaveBinding,
    pub upload_id: String,
    expected: Option<ExpectedSave>,
}

/// Private per-connection staging table binding each `saveId` to its verified
/// owner, session, target path, and baseline revision/digest.
#[derive(Clone, Default)]
pub(super) struct SaveSessions {
    inner: Arc<Mutex<Inner>>,
}

impl SaveSessions {
    /// Drops all staged save buffers immediately (called on close/revocation).
    pub(super) fn clear_all(&self) {
        let mut inner = self.inner.lock();
        inner.entries.clear();
        inner.total_bytes = 0;
    }

    /// Removes a completed or aborted entry after a terminal `saveStatus` result.
    pub(super) fn release_if_terminal(&self, owner: &Owner, session_id: &SessionId, save_id: &str) {
        let mut inner = self.inner.lock();
        let Some(rec) = inner.entries.get(save_id) else {
            return;
        };
        if !rec.binding.matches_owner(owner, session_id) {
            return;
        }
        if matches!(rec.phase, SavePhase::Unknown { .. }) {
            inner.entries.remove(save_id);
        }
    }

    /// Rejects cross-owner/session or mismatched-context status probes against
    /// a save tracked on this connection. Unseen `saveId`s pass through so a
    /// reconnected window can still reconcile against the durable daemon ledger.
    pub(super) fn verify_status_binding(
        &self,
        owner: &Owner,
        session_id: &SessionId,
        save_id: &str,
        root_id: &str,
        host_instance: &str,
        capability_generation: u64,
    ) -> Result<(), Error> {
        let inner = self.inner.lock();
        let Some(rec) = inner.entries.get(save_id) else {
            return Ok(());
        };
        if !rec.binding.matches_owner(owner, session_id) {
            return Err(Error::Unauthorized);
        }
        if !rec
            .binding
            .matches_status_context(root_id, host_instance, capability_generation)
        {
            return Err(Error::Stale);
        }
        Ok(())
    }

    /// Prevents a direct `save` call from bypassing an active or unconfirmed
    /// multipart save sharing the same `saveId` on this connection.
    pub(super) fn ensure_not_conflicting(
        &self,
        owner: &Owner,
        session_id: &SessionId,
        save_id: &str,
    ) -> Result<(), Error> {
        let inner = self.inner.lock();
        let Some(rec) = inner.entries.get(save_id) else {
            return Ok(());
        };
        if !rec.binding.matches_owner(owner, session_id) {
            return Err(Error::Unauthorized);
        }
        match rec.phase {
            SavePhase::Staging { .. } | SavePhase::Committing { .. } => Err(Error::Busy),
            SavePhase::Unknown { .. } => Err(Error::Unconfirmed),
        }
    }

    pub(super) fn begin(&self, owner: &Owner, params: SaveBeginParams) -> Result<Value, Error> {
        let root_id = resolve_root_id(params.root_id)?;
        if !is_valid_v3_id(&params.session_id.0)
            || !is_valid_v3_opaque_token(&params.host_instance)
            || params.capability_generation == 0
            || params.capability_generation > CODE_COLLAB_V3_MAX_SAFE_JS_INT
            || !is_valid_v3_rel_file_path(&params.path)
            || !is_valid_v3_opaque_token(&params.expected_version)
            || !is_valid_v3_sha256_digest(&params.base_digest)
            || params
                .format
                .as_ref()
                .is_some_and(|f| !is_valid_v3_text_format(f))
        {
            return Err(Error::InvalidRequest);
        }
        let save_id = uuid::Uuid::new_v4().simple().to_string();
        if !is_valid_v3_save_id(&save_id) {
            return Err(Error::Unconfirmed);
        }
        let mut inner = self.inner.lock();
        if inner.entries.len() >= MAX_ACTIVE_SAVES {
            return Err(Error::BudgetTooSmall);
        }
        inner.entries.insert(
            save_id.clone(),
            SaveRecord {
                binding: SaveBinding {
                    owner_user_id: owner.user.0.clone(),
                    workspace_id: owner.ws.0.clone(),
                    machine_id: owner.machine.0.clone(),
                    session_id: params.session_id,
                    root_id,
                    host_instance: params.host_instance,
                    capability_generation: params.capability_generation,
                    path: params.path,
                    base_version: params.expected_version,
                    base_digest: params.base_digest,
                    format: params.format,
                },
                phase: SavePhase::Staging {
                    chunks: BTreeMap::new(),
                    bytes: 0,
                },
            },
        );
        Ok(json!({ "outcome": "ready", "saveId": save_id }))
    }

    pub(super) fn stage_chunk(
        &self,
        owner: &Owner,
        session_id: &SessionId,
        save_id: &str,
        index: u32,
        data: &str,
    ) -> Result<Value, Error> {
        if !is_valid_v3_save_id(save_id) || (index as usize) >= MAX_CHUNKS {
            return Err(Error::InvalidRequest);
        }
        let decoded = BASE64_STANDARD
            .decode(data)
            .map_err(|_| Error::InvalidRequest)?;
        if decoded.len() > MAX_CHUNK_BYTES {
            return Err(Error::BudgetTooSmall);
        }
        let mut inner = self.inner.lock();
        let total_before = inner.total_bytes;
        let rec = inner.entries.get_mut(save_id).ok_or(Error::Stale)?;
        if !rec.binding.matches_owner(owner, session_id) {
            return Err(Error::Unauthorized);
        }
        let SavePhase::Staging { chunks, bytes } = &mut rec.phase else {
            return Err(Error::Busy);
        };
        if let Some(existing) = chunks.get(&index) {
            if existing.as_slice() == decoded.as_slice() {
                return Ok(json!({
                    "outcome": "staged",
                    "saveId": save_id,
                    "index": index,
                    "receivedBytes": *bytes,
                    "chunkCount": chunks.len(),
                }));
            }
            return Err(Error::InvalidRequest);
        }
        let next_bytes = bytes
            .checked_add(decoded.len())
            .ok_or(Error::BudgetTooSmall)?;
        let next_total = total_before
            .checked_add(decoded.len())
            .ok_or(Error::BudgetTooSmall)?;
        if next_bytes > MAX_SAVE_BYTES || next_total > MAX_TOTAL_STAGE_BYTES {
            return Err(Error::BudgetTooSmall);
        }
        chunks.insert(index, decoded);
        *bytes = next_bytes;
        let received_bytes = *bytes;
        let chunk_count = chunks.len();
        inner.total_bytes = next_total;
        Ok(json!({
            "outcome": "staged",
            "saveId": save_id,
            "index": index,
            "receivedBytes": received_bytes,
            "chunkCount": chunk_count,
        }))
    }

    pub(super) fn take_for_commit(
        &self,
        owner: &Owner,
        session_id: &SessionId,
        save_id: &str,
        chunk_count: usize,
    ) -> Result<CommitPlan, Error> {
        if !is_valid_v3_save_id(save_id) || chunk_count > MAX_CHUNKS {
            return Err(Error::InvalidRequest);
        }
        let mut inner = self.inner.lock();
        let rec = inner.entries.get_mut(save_id).ok_or(Error::Stale)?;
        if !rec.binding.matches_owner(owner, session_id) {
            return Err(Error::Unauthorized);
        }
        let (chunks, bytes) = match &mut rec.phase {
            SavePhase::Staging { chunks, bytes } => {
                // Verify contiguous indices 0..chunk_count before draining so a gap
                // never discards already-staged fragments.
                if chunks.len() != chunk_count
                    || (0..chunk_count).any(|idx| !chunks.contains_key(&(idx as u32)))
                {
                    return Err(Error::InvalidRequest);
                }
                let drained = std::mem::take(chunks);
                let size = *bytes;
                *bytes = 0;
                (drained, size)
            }
            SavePhase::Committing { .. } => return Err(Error::Busy),
            SavePhase::Unknown { .. } => return Err(Error::Unconfirmed),
        };
        rec.phase = SavePhase::Committing {
            upload_id: None,
            expected: None,
        };
        let binding = rec.binding.clone();
        inner.total_bytes = inner.total_bytes.saturating_sub(bytes);

        let mut payload = Vec::with_capacity(bytes);
        for idx in 0..chunk_count {
            let Some(part) = chunks.get(&(idx as u32)) else {
                return Err(Error::InvalidRequest);
            };
            payload.extend_from_slice(part);
        }
        Ok(CommitPlan {
            save_id: save_id.to_string(),
            binding,
            payload,
        })
    }

    pub(super) fn take_for_abort(
        &self,
        owner: &Owner,
        session_id: &SessionId,
        save_id: &str,
    ) -> Result<AbortAction, Error> {
        if !is_valid_v3_save_id(save_id) {
            return Err(Error::InvalidRequest);
        }
        let mut inner = self.inner.lock();
        let Some(rec) = inner.entries.get_mut(save_id) else {
            return Ok(AbortAction::Missing);
        };
        if !rec.binding.matches_owner(owner, session_id) {
            return Err(Error::Unauthorized);
        }
        if let SavePhase::Staging { bytes, .. } = &rec.phase {
            let bytes = *bytes;
            inner.total_bytes = inner.total_bytes.saturating_sub(bytes);
            inner.entries.remove(save_id);
            return Ok(AbortAction::ClearedLocal);
        }
        let (upload_id, expected) = match &rec.phase {
            SavePhase::Committing {
                upload_id,
                expected,
            }
            | SavePhase::Unknown {
                upload_id,
                expected,
            } => (upload_id.clone(), expected.clone()),
            SavePhase::Staging { .. } => unreachable!(),
        };
        let binding = rec.binding.clone();
        // Retain the record in `Unknown` until a terminal abort or status receipt confirms completion.
        rec.phase = SavePhase::Unknown {
            upload_id: upload_id.clone(),
            expected: expected.clone(),
        };
        Ok(match upload_id {
            Some(upload_id) => AbortAction::Remote(Box::new(AbortTarget {
                save_id: save_id.to_string(),
                binding,
                upload_id,
                expected,
            })),
            None => AbortAction::Unknown,
        })
    }

    fn record_expected(&self, save_id: &str, expected: &ExpectedSave) {
        let mut inner = self.inner.lock();
        if let Some(rec) = inner.entries.get_mut(save_id) {
            match &mut rec.phase {
                SavePhase::Committing { expected: slot, .. }
                | SavePhase::Unknown { expected: slot, .. } => {
                    *slot = Some(expected.clone());
                }
                SavePhase::Staging { .. } => {}
            }
        }
    }

    fn record_upload_id_outcome(&self, save_id: &str, upload_id: &str) -> RecordUploadOutcome {
        let mut inner = self.inner.lock();
        let Some(rec) = inner.entries.get_mut(save_id) else {
            return RecordUploadOutcome::Cleared;
        };
        match &mut rec.phase {
            SavePhase::Committing {
                upload_id: slot, ..
            } => {
                *slot = Some(upload_id.to_string());
                RecordUploadOutcome::Proceed
            }
            SavePhase::Unknown {
                upload_id: slot, ..
            } => {
                *slot = Some(upload_id.to_string());
                RecordUploadOutcome::AbortedInFlight
            }
            SavePhase::Staging { .. } => RecordUploadOutcome::Cleared,
        }
    }

    fn mark_unknown(&self, save_id: &str, upload_id: Option<String>) {
        let mut inner = self.inner.lock();
        if let Some(rec) = inner.entries.get_mut(save_id) {
            let (kept_upload, kept_expected) = match &rec.phase {
                SavePhase::Committing {
                    upload_id: existing,
                    expected,
                }
                | SavePhase::Unknown {
                    upload_id: existing,
                    expected,
                } => (upload_id.or_else(|| existing.clone()), expected.clone()),
                SavePhase::Staging { .. } => (upload_id, None),
            };
            rec.phase = SavePhase::Unknown {
                upload_id: kept_upload,
                expected: kept_expected,
            };
        }
    }

    fn finish(&self, save_id: &str) {
        let mut inner = self.inner.lock();
        if let Some(removed) = inner.entries.remove(save_id)
            && let SavePhase::Staging { bytes, .. } = removed.phase
        {
            inner.total_bytes = inner.total_bytes.saturating_sub(bytes);
        }
    }
}

/// Executes a staged save plan against the existing `v3_save` runtime port.
/// Never retries a write RPC; on lost reply or `Committing`/`Unknown` state it
/// records `SavePhase::Unknown` and returns `{ outcome: "unknown", saveId }`.
pub(super) fn execute_commit(
    sessions: &SaveSessions,
    rpc: Arc<dyn CodeCollabRpcPort>,
    caller: VerifiedPrincipal,
    ws: WorkspaceId,
    plan: CommitPlan,
    authorize: impl Fn() -> Result<(), Error>,
) -> Result<Value, Error> {
    let ctx = CodeCollabCallContext {
        caller: &caller,
        workspace_id: &ws,
        owner_session_id_hint: None,
    };
    let raw_bytes = plan.payload.len() as u64;
    if raw_bytes > CODE_COLLAB_V3_MAX_TEXT_BYTES {
        sessions.finish(&plan.save_id);
        return Err(Error::BudgetTooSmall);
    }
    let new_digest = sha256_digest(&plan.payload);
    let expected = ExpectedSave {
        base_digest: plan.binding.base_digest.clone(),
        new_digest: new_digest.clone(),
        raw_bytes,
    };
    sessions.record_expected(&plan.save_id, &expected);

    if let Err(err) = authorize() {
        sessions.finish(&plan.save_id);
        return Err(err);
    }

    if raw_bytes <= MAX_CHUNK_BYTES as u64 {
        let single = CodeCollabV3SaveRequest::Single {
            session_id: plan.binding.session_id.0.clone(),
            root_id: plan.binding.root_id.clone(),
            host_instance: plan.binding.host_instance.clone(),
            capability_generation: plan.binding.capability_generation,
            save_id: plan.save_id.clone(),
            path: plan.binding.path.clone(),
            base_version: plan.binding.base_version.clone(),
            base_digest: plan.binding.base_digest.clone(),
            new_digest,
            raw_bytes,
            format: plan.binding.format.clone(),
            data: BASE64_STANDARD.encode(&plan.payload),
        };
        if !validate_v3_save_request(&single) {
            sessions.finish(&plan.save_id);
            return Err(Error::InvalidRequest);
        }
        return finish_write_call(
            sessions,
            &plan.save_id,
            None,
            &expected,
            rpc.v3_save(ctx, &single, NEXT_FILES_BUDGET),
        );
    }

    let begin = CodeCollabV3SaveRequest::Begin {
        session_id: plan.binding.session_id.0.clone(),
        root_id: plan.binding.root_id.clone(),
        host_instance: plan.binding.host_instance.clone(),
        capability_generation: plan.binding.capability_generation,
        save_id: plan.save_id.clone(),
        path: plan.binding.path.clone(),
        base_version: plan.binding.base_version.clone(),
        base_digest: plan.binding.base_digest.clone(),
        new_digest,
        raw_bytes,
        format: plan.binding.format.clone(),
        max_block_bytes: MAX_CHUNK_BYTES,
    };
    if !validate_v3_save_request(&begin) {
        sessions.finish(&plan.save_id);
        return Err(Error::InvalidRequest);
    }
    let (upload_id, block_bytes) = match rpc.v3_save(ctx, &begin, NEXT_FILES_BUDGET) {
        Ok(CodeCollabV3SaveResponse::BeginOk(ok)) => (ok.upload_id, ok.block_bytes),
        Ok(other) => {
            return map_terminal_or_unknown(sessions, &plan.save_id, None, &expected, other);
        }
        Err(_) => {
            sessions.mark_unknown(&plan.save_id, None);
            return Ok(json!({ "outcome": "unknown", "saveId": plan.save_id }));
        }
    };
    match sessions.record_upload_id_outcome(&plan.save_id, &upload_id) {
        RecordUploadOutcome::Proceed => {}
        RecordUploadOutcome::AbortedInFlight => {
            // `saveAbort` raced with `Begin`: re-verify before sending `Abort` and retain `upload_id`.
            if let Err(err) = authorize() {
                sessions.mark_unknown(&plan.save_id, Some(upload_id));
                return Err(err);
            }
            let target = AbortTarget {
                save_id: plan.save_id,
                binding: plan.binding,
                upload_id,
                expected: Some(expected),
            };
            return Ok(abort_and_map(sessions, &rpc, ctx, &target));
        }
        RecordUploadOutcome::Cleared => {
            // Connection closed/revoked while `Begin` was in flight: never emit a late `Abort`.
            authorize()?;
            return Err(Error::Closed);
        }
    }
    if block_bytes == 0 || block_bytes > CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES {
        sessions.mark_unknown(&plan.save_id, Some(upload_id));
        return Ok(json!({ "outcome": "unknown", "saveId": plan.save_id }));
    }
    let step = block_bytes.min(MAX_CHUNK_BYTES);
    let block_count = plan.payload.chunks(step).len();
    if block_count > CODE_COLLAB_V3_MAX_SAVE_BLOCKS {
        if let Err(err) = authorize() {
            sessions.mark_unknown(&plan.save_id, Some(upload_id));
            return Err(err);
        }
        let abort = build_abort_req(&plan.binding, &plan.save_id, &upload_id);
        let result = rpc.v3_save(ctx, &abort, NEXT_FILES_BUDGET);
        if matches!(result, Ok(CodeCollabV3SaveResponse::Aborted(_))) {
            sessions.finish(&plan.save_id);
            return Err(Error::BudgetTooSmall);
        }
        return finish_write_call(sessions, &plan.save_id, Some(upload_id), &expected, result);
    }

    for (idx, slice) in plan.payload.chunks(step).enumerate() {
        if let Err(err) = authorize() {
            sessions.mark_unknown(&plan.save_id, Some(upload_id));
            return Err(err);
        }
        let put = CodeCollabV3SaveRequest::Put {
            session_id: plan.binding.session_id.0.clone(),
            root_id: plan.binding.root_id.clone(),
            host_instance: plan.binding.host_instance.clone(),
            capability_generation: plan.binding.capability_generation,
            save_id: plan.save_id.clone(),
            upload_id: upload_id.clone(),
            index: idx as u32,
            data: BASE64_STANDARD.encode(slice),
            block_digest: sha256_digest(slice),
        };
        if !validate_v3_save_request(&put) {
            sessions.mark_unknown(&plan.save_id, Some(upload_id));
            return Ok(json!({ "outcome": "unknown", "saveId": plan.save_id }));
        }
        match rpc.v3_save(ctx, &put, NEXT_FILES_BUDGET) {
            Ok(CodeCollabV3SaveResponse::PutOk(ack)) if ack.accepted && ack.index == idx as u32 => {
            }
            Ok(other) => {
                return map_terminal_or_unknown(
                    sessions,
                    &plan.save_id,
                    Some(upload_id),
                    &expected,
                    other,
                );
            }
            Err(_) => {
                sessions.mark_unknown(&plan.save_id, Some(upload_id));
                return Ok(json!({ "outcome": "unknown", "saveId": plan.save_id }));
            }
        }
    }

    if let Err(err) = authorize() {
        sessions.mark_unknown(&plan.save_id, Some(upload_id));
        return Err(err);
    }
    let commit = CodeCollabV3SaveRequest::Commit {
        session_id: plan.binding.session_id.0.clone(),
        root_id: plan.binding.root_id.clone(),
        host_instance: plan.binding.host_instance.clone(),
        capability_generation: plan.binding.capability_generation,
        save_id: plan.save_id.clone(),
        upload_id: upload_id.clone(),
    };
    if !validate_v3_save_request(&commit) {
        sessions.mark_unknown(&plan.save_id, Some(upload_id));
        return Ok(json!({ "outcome": "unknown", "saveId": plan.save_id }));
    }
    finish_write_call(
        sessions,
        &plan.save_id,
        Some(upload_id),
        &expected,
        rpc.v3_save(ctx, &commit, NEXT_FILES_BUDGET),
    )
}

pub(super) fn execute_abort(
    sessions: &SaveSessions,
    rpc: Arc<dyn CodeCollabRpcPort>,
    caller: VerifiedPrincipal,
    ws: WorkspaceId,
    target: AbortTarget,
    authorize: impl Fn() -> Result<(), Error>,
) -> Result<Value, Error> {
    authorize()?;
    let ctx = CodeCollabCallContext {
        caller: &caller,
        workspace_id: &ws,
        owner_session_id_hint: None,
    };
    Ok(abort_and_map(sessions, &rpc, ctx, &target))
}

fn abort_and_map(
    sessions: &SaveSessions,
    rpc: &Arc<dyn CodeCollabRpcPort>,
    ctx: CodeCollabCallContext<'_>,
    target: &AbortTarget,
) -> Value {
    let req = build_abort_req(&target.binding, &target.save_id, &target.upload_id);
    match rpc.v3_save(ctx, &req, NEXT_FILES_BUDGET) {
        Ok(CodeCollabV3SaveResponse::Aborted(_)) => {
            sessions.finish(&target.save_id);
            json!({ "outcome": "aborted", "saveId": target.save_id })
        }
        Ok(CodeCollabV3SaveResponse::Ok(ok)) => {
            if ok_matches(&ok, target.expected.as_ref()) {
                sessions.finish(&target.save_id);
                json!({
                    "outcome": "saved",
                    "version": ok.version,
                    "digest": ok.digest,
                    "rawBytes": ok.raw_bytes,
                })
            } else {
                sessions.mark_unknown(&target.save_id, Some(target.upload_id.clone()));
                json!({ "outcome": "unknown", "saveId": target.save_id })
            }
        }
        Ok(CodeCollabV3SaveResponse::Conflict(c)) => {
            if conflict_matches(&c, target.expected.as_ref())
                && let Ok(val) = conflict_json(&c)
            {
                sessions.finish(&target.save_id);
                val
            } else {
                sessions.mark_unknown(&target.save_id, Some(target.upload_id.clone()));
                json!({ "outcome": "unknown", "saveId": target.save_id })
            }
        }
        Ok(CodeCollabV3SaveResponse::UploadExpired(_)) => {
            sessions.finish(&target.save_id);
            json!({ "outcome": "expired", "saveId": target.save_id })
        }
        Ok(_) => {
            sessions.mark_unknown(&target.save_id, Some(target.upload_id.clone()));
            json!({ "outcome": "unknown", "saveId": target.save_id })
        }
        Err(err) => {
            lody_telemetry::tracing::debug!(
                kind = ?err.kind,
                "Code Collab v3 save abort failed"
            );
            sessions.mark_unknown(&target.save_id, Some(target.upload_id.clone()));
            json!({ "outcome": "unknown", "saveId": target.save_id })
        }
    }
}

fn ok_matches(ok: &lody_ports::CodeCollabV3SaveOk, expected: Option<&ExpectedSave>) -> bool {
    if ok.version.is_empty() || !is_valid_v3_sha256_digest(&ok.digest) {
        return false;
    }
    match expected {
        Some(exp) => ok.digest == exp.new_digest && ok.raw_bytes == exp.raw_bytes,
        None => true,
    }
}

fn conflict_matches(
    conflict: &lody_ports::CodeCollabV3SaveConflict,
    expected: Option<&ExpectedSave>,
) -> bool {
    match expected {
        Some(exp) => conflict.base_digest == exp.base_digest,
        None => true,
    }
}

fn build_abort_req(
    binding: &SaveBinding,
    save_id: &str,
    upload_id: &str,
) -> CodeCollabV3SaveRequest {
    CodeCollabV3SaveRequest::Abort {
        session_id: binding.session_id.0.clone(),
        root_id: binding.root_id.clone(),
        host_instance: binding.host_instance.clone(),
        capability_generation: binding.capability_generation,
        save_id: save_id.to_string(),
        upload_id: upload_id.to_string(),
    }
}

fn finish_write_call(
    sessions: &SaveSessions,
    save_id: &str,
    upload_id: Option<String>,
    expected: &ExpectedSave,
    result: lody_ports::PortResult<CodeCollabV3SaveResponse>,
) -> Result<Value, Error> {
    match result {
        Ok(resp) => map_terminal_or_unknown(sessions, save_id, upload_id, expected, resp),
        Err(_) => {
            sessions.mark_unknown(save_id, upload_id);
            Ok(json!({ "outcome": "unknown", "saveId": save_id }))
        }
    }
}

fn map_terminal_or_unknown(
    sessions: &SaveSessions,
    save_id: &str,
    upload_id: Option<String>,
    expected: &ExpectedSave,
    resp: CodeCollabV3SaveResponse,
) -> Result<Value, Error> {
    match resp {
        CodeCollabV3SaveResponse::Ok(ok) => {
            if !ok_matches(&ok, Some(expected)) {
                sessions.mark_unknown(save_id, upload_id);
                return Ok(json!({ "outcome": "unknown", "saveId": save_id }));
            }
            sessions.finish(save_id);
            Ok(json!({
                "outcome": "saved",
                "version": ok.version,
                "digest": ok.digest,
                "rawBytes": ok.raw_bytes,
            }))
        }
        CodeCollabV3SaveResponse::Conflict(c) => {
            if !conflict_matches(&c, Some(expected)) {
                sessions.mark_unknown(save_id, upload_id);
                return Ok(json!({ "outcome": "unknown", "saveId": save_id }));
            }
            sessions.finish(save_id);
            conflict_json(&c)
        }
        CodeCollabV3SaveResponse::Aborted(_) => {
            sessions.finish(save_id);
            Ok(json!({ "outcome": "aborted", "saveId": save_id }))
        }
        CodeCollabV3SaveResponse::UploadExpired(_) => {
            sessions.finish(save_id);
            Ok(json!({ "outcome": "expired", "saveId": save_id }))
        }
        CodeCollabV3SaveResponse::Error(err) => {
            if upload_id.is_some()
                && matches!(
                    err.code,
                    CodeCollabV3ErrorCode::Unavailable | CodeCollabV3ErrorCode::Busy
                )
            {
                sessions.mark_unknown(save_id, upload_id);
            } else {
                sessions.finish(save_id);
            }
            Err(match err.code {
                CodeCollabV3ErrorCode::PermissionDenied => Error::Unauthorized,
                CodeCollabV3ErrorCode::InvalidRequest
                | CodeCollabV3ErrorCode::InvalidEncoding
                | CodeCollabV3ErrorCode::PathConflict => Error::InvalidRequest,
                CodeCollabV3ErrorCode::BudgetTooSmall
                | CodeCollabV3ErrorCode::TooLarge
                | CodeCollabV3ErrorCode::QuotaExceeded => Error::BudgetTooSmall,
                CodeCollabV3ErrorCode::Busy => Error::Busy,
                CodeCollabV3ErrorCode::Stale | CodeCollabV3ErrorCode::ContextMismatch => {
                    Error::Stale
                }
                _ => Error::Unconfirmed,
            })
        }
        CodeCollabV3SaveResponse::Committing(_)
        | CodeCollabV3SaveResponse::Unknown(_)
        | CodeCollabV3SaveResponse::ContentMatches(_)
        | CodeCollabV3SaveResponse::BeginOk(_)
        | CodeCollabV3SaveResponse::PutOk(_)
        | CodeCollabV3SaveResponse::Uploading(_) => {
            sessions.mark_unknown(save_id, upload_id);
            Ok(json!({ "outcome": "unknown", "saveId": save_id }))
        }
    }
}

fn conflict_json(c: &lody_ports::CodeCollabV3SaveConflict) -> Result<Value, Error> {
    let mut val = serde_json::to_value(c).map_err(|_| Error::Unconfirmed)?;
    if let Some(obj) = val.as_object_mut() {
        obj.remove("status");
        obj.insert("outcome".to_string(), json!("conflict"));
    }
    Ok(val)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app_protocol::next::{MachineId, WorkspaceId as NextWs};
    use lody_ports::{
        CodeCollabFileIndexSnapshot, CodeCollabListDirOk, CodeCollabOpenTextOk,
        CodeCollabRpcResult, CodeCollabSaveConflictReason, CodeCollabSearchFilesOk,
        CodeCollabV3DiskState, PortError, PortErrorKind, PortResult, UserId,
    };

    const HOST_HEX: &str = "0123456789abcdef0123456789abcdef";

    fn owner(user: &str, ws: &str) -> Owner {
        Owner {
            ws: NextWs(ws.to_string()),
            user: UserId(user.to_string()),
            machine: MachineId("m1".to_string()),
        }
    }

    #[derive(Default)]
    struct MockState {
        calls: Vec<CodeCollabV3SaveRequest>,
        fail_commit: bool,
        fail_abort: bool,
        abort_error_code: Option<CodeCollabV3ErrorCode>,
        commit_error_code: Option<CodeCollabV3ErrorCode>,
        commit_override: Option<CodeCollabV3SaveResponse>,
        conflict_on_commit: bool,
        upload_id: String,
        block_bytes: usize,
    }

    struct MockSaveRpc {
        state: Arc<Mutex<MockState>>,
    }

    impl CodeCollabRpcPort for MockSaveRpc {
        fn get_file_index(
            &self,
            _: &VerifiedPrincipal,
            _: &WorkspaceId,
            _: &SessionId,
            _: Option<&str>,
            _: Option<&str>,
        ) -> PortResult<CodeCollabRpcResult<CodeCollabFileIndexSnapshot>> {
            unreachable!()
        }
        fn list_dir(
            &self,
            _: &VerifiedPrincipal,
            _: &WorkspaceId,
            _: &SessionId,
            _: Option<&str>,
            _: Option<&str>,
            _: &str,
            _: Option<usize>,
            _: Option<&str>,
        ) -> PortResult<CodeCollabRpcResult<CodeCollabListDirOk>> {
            unreachable!()
        }
        fn search_files(
            &self,
            _: &VerifiedPrincipal,
            _: &WorkspaceId,
            _: &SessionId,
            _: Option<&str>,
            _: Option<&str>,
            _: &str,
            _: Option<usize>,
        ) -> PortResult<CodeCollabRpcResult<CodeCollabSearchFilesOk>> {
            unreachable!()
        }
        fn open_text(
            &self,
            _: &VerifiedPrincipal,
            _: &WorkspaceId,
            _: &SessionId,
            _: Option<&str>,
            _: Option<&str>,
            _: &str,
        ) -> PortResult<CodeCollabRpcResult<CodeCollabOpenTextOk>> {
            unreachable!()
        }
        fn v3_save(
            &self,
            _ctx: CodeCollabCallContext<'_>,
            req: &CodeCollabV3SaveRequest,
            _budget: lody_app::CodeCollabV3MessageBudget,
        ) -> PortResult<CodeCollabV3SaveResponse> {
            let mut st = self.state.lock();
            st.calls.push(req.clone());
            match req {
                CodeCollabV3SaveRequest::Single {
                    new_digest,
                    raw_bytes,
                    ..
                } => Ok(CodeCollabV3SaveResponse::ok(
                    "v2".to_string(),
                    new_digest.clone(),
                    *raw_bytes,
                )),
                CodeCollabV3SaveRequest::Begin { .. } => Ok(CodeCollabV3SaveResponse::begin_ok(
                    st.upload_id.clone(),
                    st.block_bytes,
                    999_999,
                )),
                CodeCollabV3SaveRequest::Put { index, .. } => {
                    Ok(CodeCollabV3SaveResponse::put_ok(*index))
                }
                CodeCollabV3SaveRequest::Commit { .. } => {
                    if let Some(resp) = st.commit_override.take() {
                        return Ok(resp);
                    }
                    if let Some(code) = st.commit_error_code.take() {
                        return Ok(CodeCollabV3SaveResponse::error(code));
                    }
                    if st.fail_commit {
                        return Err(PortError::new(PortErrorKind::Unavailable, "dropped"));
                    }
                    if st.conflict_on_commit {
                        return Ok(CodeCollabV3SaveResponse::conflict(
                            CodeCollabSaveConflictReason::DigestMismatch,
                            sha256_digest(b"base"),
                            Some(sha256_digest(b"disk")),
                            CodeCollabV3DiskState::ReadableText,
                            None,
                        ));
                    }
                    Ok(CodeCollabV3SaveResponse::ok(
                        "v2".to_string(),
                        sha256_digest(&vec![b'a'; 100 * 1024]),
                        100 * 1024,
                    ))
                }
                CodeCollabV3SaveRequest::Abort { upload_id, .. } => {
                    if st.fail_abort {
                        return Err(PortError::new(PortErrorKind::Unavailable, "dropped"));
                    }
                    if let Some(code) = st.abort_error_code.take() {
                        return Ok(CodeCollabV3SaveResponse::error(code));
                    }
                    Ok(CodeCollabV3SaveResponse::aborted(upload_id.clone()))
                }
                CodeCollabV3SaveRequest::Status { .. } => Ok(CodeCollabV3SaveResponse::unknown()),
            }
        }
    }

    fn begin_params(sid: &str, path: &str, base: &[u8]) -> SaveBeginParams {
        SaveBeginParams {
            session_id: SessionId(sid.to_string()),
            root_id: None,
            host_instance: HOST_HEX.to_string(),
            capability_generation: 1,
            path: path.to_string(),
            expected_version: "v1".to_string(),
            base_digest: sha256_digest(base),
            format: None,
        }
    }

    #[test]
    fn multipart_save_computes_digests_checks_gaps_and_releases_bytes() {
        let sessions = SaveSessions::default();
        let owner = owner("u1", "ws1");
        let sid = SessionId("s1".to_string());
        let save_id = sessions
            .begin(&owner, begin_params("s1", "a.txt", b"base"))
            .expect("begin")["saveId"]
            .as_str()
            .expect("saveId")
            .to_string();

        let full = vec![b'a'; 100 * 1024];
        let parts: Vec<&[u8]> = full.chunks(MAX_CHUNK_BYTES).collect();
        assert_eq!(parts.len(), 4);

        // Stage out of order, leaving index 1 missing.
        for idx in [0usize, 2, 3] {
            sessions
                .stage_chunk(
                    &owner,
                    &sid,
                    &save_id,
                    idx as u32,
                    &BASE64_STANDARD.encode(parts[idx]),
                )
                .expect("stage");
        }
        assert_eq!(
            sessions.take_for_commit(&owner, &sid, &save_id, 4).err(),
            Some(Error::InvalidRequest)
        );
        // Supply missing chunk and commit.
        sessions
            .stage_chunk(&owner, &sid, &save_id, 1, &BASE64_STANDARD.encode(parts[1]))
            .expect("fill gap");
        let plan = sessions
            .take_for_commit(&owner, &sid, &save_id, 4)
            .expect("plan");
        assert_eq!(sessions.inner.lock().total_bytes, 0);

        let st = Arc::new(Mutex::new(MockState {
            upload_id: "upl-1".to_string(),
            block_bytes: MAX_CHUNK_BYTES,
            ..Default::default()
        }));
        let rpc: Arc<dyn CodeCollabRpcPort> = Arc::new(MockSaveRpc {
            state: Arc::clone(&st),
        });
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("u1".to_string())),
        };
        let out = execute_commit(
            &sessions,
            rpc,
            caller,
            WorkspaceId("ws1".to_string()),
            plan,
            || Ok(()),
        )
        .expect("commit");
        assert_eq!(out["outcome"], "saved");
        let calls = st.lock().calls.clone();
        assert!(matches!(calls[0], CodeCollabV3SaveRequest::Begin { .. }));
        if let CodeCollabV3SaveRequest::Begin {
            new_digest,
            raw_bytes,
            ..
        } = &calls[0]
        {
            assert_eq!(*new_digest, sha256_digest(&full));
            assert_eq!(*raw_bytes, full.len() as u64);
        }
        assert!(matches!(
            calls.last(),
            Some(CodeCollabV3SaveRequest::Commit { .. })
        ));
        assert!(sessions.inner.lock().entries.is_empty());
    }

    #[test]
    fn unknown_commit_never_retries_and_blocks_cross_owner_or_revocation() {
        let sessions = SaveSessions::default();
        let owner_a = owner("u1", "ws1");
        let owner_b = owner("u2", "ws1");
        let sid = SessionId("s1".to_string());
        let save_id = sessions
            .begin(&owner_a, begin_params("s1", "a.txt", b"base"))
            .expect("begin")["saveId"]
            .as_str()
            .expect("saveId")
            .to_string();

        // Cross-account access rejected without mutating staging.
        let chunk = BASE64_STANDARD.encode(vec![b'z'; MAX_CHUNK_BYTES]);
        assert_eq!(
            sessions.stage_chunk(&owner_b, &sid, &save_id, 0, &chunk),
            Err(Error::Unauthorized)
        );
        sessions
            .stage_chunk(&owner_a, &sid, &save_id, 0, &chunk)
            .expect("c0");
        sessions
            .stage_chunk(&owner_a, &sid, &save_id, 1, &chunk)
            .expect("c1");
        assert_eq!(
            sessions.take_for_abort(&owner_b, &sid, &save_id).err(),
            Some(Error::Unauthorized)
        );

        let plan = sessions
            .take_for_commit(&owner_a, &sid, &save_id, 2)
            .expect("plan");
        let st = Arc::new(Mutex::new(MockState {
            upload_id: "upl-2".to_string(),
            block_bytes: MAX_CHUNK_BYTES,
            fail_commit: true,
            ..Default::default()
        }));
        let rpc: Arc<dyn CodeCollabRpcPort> = Arc::new(MockSaveRpc {
            state: Arc::clone(&st),
        });
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("u1".to_string())),
        };
        let out = execute_commit(
            &sessions,
            Arc::clone(&rpc),
            caller.clone(),
            WorkspaceId("ws1".to_string()),
            plan,
            || Ok(()),
        )
        .expect("unknown outcome");
        assert_eq!(out["outcome"], "unknown");
        // Second commit is rejected instead of re-sending.
        assert_eq!(
            sessions.take_for_commit(&owner_a, &sid, &save_id, 2).err(),
            Some(Error::Unconfirmed)
        );
        assert_eq!(
            st.lock()
                .calls
                .iter()
                .filter(|c| matches!(c, CodeCollabV3SaveRequest::Commit { .. }))
                .count(),
            1
        );

        // Revocation before Put stops further V3 calls without firing Abort under stale owner.
        let save_id2 = sessions
            .begin(&owner_a, begin_params("s1", "b.txt", b"base"))
            .expect("b")["saveId"]
            .as_str()
            .expect("id2")
            .to_string();
        sessions
            .stage_chunk(&owner_a, &sid, &save_id2, 0, &chunk)
            .expect("c0");
        sessions
            .stage_chunk(&owner_a, &sid, &save_id2, 1, &chunk)
            .expect("c1");
        let plan2 = sessions
            .take_for_commit(&owner_a, &sid, &save_id2, 2)
            .expect("plan2");
        let before_revoked = st.lock().calls.len();
        let checks = std::sync::atomic::AtomicUsize::new(0);
        let revoked = execute_commit(
            &sessions,
            Arc::clone(&rpc),
            caller.clone(),
            WorkspaceId("ws1".to_string()),
            plan2,
            || {
                if checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    Ok(())
                } else {
                    Err(Error::Unauthorized)
                }
            },
        );
        assert_eq!(revoked, Err(Error::Unauthorized));
        let after_calls = st.lock().calls[before_revoked..].to_vec();
        assert_eq!(after_calls.len(), 1);
        assert!(matches!(
            after_calls[0],
            CodeCollabV3SaveRequest::Begin { .. }
        ));
        assert!(matches!(
            sessions
                .inner
                .lock()
                .entries
                .get(&save_id2)
                .map(|r| &r.phase),
            Some(SavePhase::Unknown {
                upload_id: Some(_),
                ..
            })
        ));

        // Closing/revoking while `Begin` is in flight must not send a late `Abort`.
        let save_id3 = sessions
            .begin(&owner_a, begin_params("s1", "c.txt", b"base"))
            .expect("c")["saveId"]
            .as_str()
            .expect("id3")
            .to_string();
        sessions
            .stage_chunk(&owner_a, &sid, &save_id3, 0, &chunk)
            .expect("c0");
        sessions
            .stage_chunk(&owner_a, &sid, &save_id3, 1, &chunk)
            .expect("c1");
        let plan3 = sessions
            .take_for_commit(&owner_a, &sid, &save_id3, 2)
            .expect("plan3");
        let before_cleared = st.lock().calls.len();
        let checks3 = std::sync::atomic::AtomicUsize::new(0);
        let closed_mid_begin = execute_commit(
            &sessions,
            Arc::clone(&rpc),
            caller.clone(),
            WorkspaceId("ws1".to_string()),
            plan3,
            || {
                if checks3.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    sessions.clear_all();
                    Ok(())
                } else {
                    Err(Error::Closed)
                }
            },
        );
        assert_eq!(closed_mid_begin, Err(Error::Closed));
        let mid_calls = st.lock().calls[before_cleared..].to_vec();
        assert_eq!(mid_calls.len(), 1);
        assert!(matches!(
            mid_calls[0],
            CodeCollabV3SaveRequest::Begin { .. }
        ));

        // `take_for_abort` distinguishes missing, local staging, and unconfirmed remote ids.
        assert!(matches!(
            sessions.take_for_abort(&owner_a, &sid, "00000000000000000000000000000000"),
            Ok(AbortAction::Missing)
        ));
        let staged_id = sessions
            .begin(&owner_a, begin_params("s1", "d.txt", b"base"))
            .expect("d")["saveId"]
            .as_str()
            .expect("staged_id")
            .to_string();
        assert!(matches!(
            sessions.take_for_abort(&owner_a, &sid, &staged_id),
            Ok(AbortAction::ClearedLocal)
        ));
        let no_upl_id = sessions
            .begin(&owner_a, begin_params("s1", "e.txt", b"base"))
            .expect("e")["saveId"]
            .as_str()
            .expect("no_upl_id")
            .to_string();
        sessions
            .stage_chunk(&owner_a, &sid, &no_upl_id, 0, &chunk)
            .expect("e0");
        let _ = sessions
            .take_for_commit(&owner_a, &sid, &no_upl_id, 1)
            .expect("e plan");
        assert!(matches!(
            sessions.take_for_abort(&owner_a, &sid, &no_upl_id),
            Ok(AbortAction::Unknown)
        ));

        // `execute_abort` must re-verify auth and send zero RPCs when revoked.
        let before_abort = st.lock().calls.len();
        let abort_target = AbortTarget {
            save_id: "11111111111111111111111111111111".to_string(),
            binding: SaveBinding {
                owner_user_id: owner_a.user.0.clone(),
                workspace_id: owner_a.ws.0.clone(),
                machine_id: owner_a.machine.0.clone(),
                session_id: sid.clone(),
                root_id: "main".to_string(),
                host_instance: HOST_HEX.to_string(),
                capability_generation: 1,
                path: "e.txt".to_string(),
                base_version: "v1".to_string(),
                base_digest: sha256_digest(b"base"),
                format: None,
            },
            upload_id: "upl-revoked".to_string(),
            expected: None,
        };
        assert_eq!(
            execute_abort(
                &sessions,
                rpc,
                caller,
                WorkspaceId("ws1".to_string()),
                abort_target,
                || Err(Error::Unauthorized),
            ),
            Err(Error::Unauthorized)
        );
        assert_eq!(st.lock().calls.len(), before_abort);
        // Unconfirmed abort keeps the entry fenced against replay or missing lookup.
        assert!(matches!(
            sessions.take_for_abort(&owner_a, &sid, &no_upl_id),
            Ok(AbortAction::Unknown)
        ));
    }

    #[test]
    fn v4_reconcile_retains_identity_verifies_receipts_and_blocks_collisions() {
        let sessions = SaveSessions::default();
        let owner_a = owner("u1", "ws1");
        let owner_b = owner("u2", "ws1");
        let sid = SessionId("s1".to_string());
        let other_sid = SessionId("s2".to_string());
        let chunk = BASE64_STANDARD.encode(vec![b'k'; MAX_CHUNK_BYTES]);
        let caller = VerifiedPrincipal::LocalHost {
            caller_pid: None,
            account_id: Some(UserId("u1".to_string())),
        };
        let st = Arc::new(Mutex::new(MockState {
            upload_id: "upl-v4".to_string(),
            block_bytes: MAX_CHUNK_BYTES,
            ..Default::default()
        }));
        let rpc: Arc<dyn CodeCollabRpcPort> = Arc::new(MockSaveRpc {
            state: Arc::clone(&st),
        });

        // 1. Mismatched `Ok` digest/rawBytes downgrades to `unknown` and keeps replay fence.
        let id_bad_ok = sessions
            .begin(&owner_a, begin_params("s1", "bad-ok.txt", b"base"))
            .expect("begin")["saveId"]
            .as_str()
            .expect("id")
            .to_string();
        sessions
            .stage_chunk(&owner_a, &sid, &id_bad_ok, 0, &chunk)
            .expect("c0");
        sessions
            .stage_chunk(&owner_a, &sid, &id_bad_ok, 1, &chunk)
            .expect("c1");
        assert_eq!(
            sessions.ensure_not_conflicting(&owner_a, &sid, &id_bad_ok),
            Err(Error::Busy)
        );
        let plan_bad_ok = sessions
            .take_for_commit(&owner_a, &sid, &id_bad_ok, 2)
            .expect("plan");
        st.lock().commit_override = Some(CodeCollabV3SaveResponse::ok(
            "v2".to_string(),
            sha256_digest(b"wrong-content"),
            2 * MAX_CHUNK_BYTES as u64,
        ));
        let bad_ok = execute_commit(
            &sessions,
            Arc::clone(&rpc),
            caller.clone(),
            WorkspaceId("ws1".to_string()),
            plan_bad_ok,
            || Ok(()),
        )
        .expect("bad ok downgraded");
        assert_eq!(bad_ok["outcome"], "unknown");
        assert_eq!(
            sessions.ensure_not_conflicting(&owner_a, &sid, &id_bad_ok),
            Err(Error::Unconfirmed)
        );

        // 2. Status binding rejects cross-owner/session and host/gen/root mismatch, allows unseen reconnect id.
        assert_eq!(
            sessions.verify_status_binding(&owner_b, &sid, &id_bad_ok, "main", HOST_HEX, 1),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            sessions.verify_status_binding(&owner_a, &other_sid, &id_bad_ok, "main", HOST_HEX, 1),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            sessions.verify_status_binding(&owner_a, &sid, &id_bad_ok, "main", HOST_HEX, 2),
            Err(Error::Stale)
        );
        assert_eq!(
            sessions.verify_status_binding(
                &owner_a,
                &sid,
                "99999999999999999999999999999999",
                "main",
                HOST_HEX,
                1
            ),
            Ok(())
        );

        // 3. Dropped abort keeps record + upload_id; confirmed abort finally clears it.
        let AbortAction::Remote(target) = sessions
            .take_for_abort(&owner_a, &sid, &id_bad_ok)
            .expect("remote abort")
        else {
            panic!("expected remote abort");
        };
        st.lock().fail_abort = true;
        let dropped_abort = execute_abort(
            &sessions,
            Arc::clone(&rpc),
            caller.clone(),
            WorkspaceId("ws1".to_string()),
            *target,
            || Ok(()),
        )
        .expect("dropped abort");
        assert_eq!(dropped_abort["outcome"], "unknown");
        assert!(sessions.inner.lock().entries.contains_key(&id_bad_ok));

        let AbortAction::Remote(target_retry) = sessions
            .take_for_abort(&owner_a, &sid, &id_bad_ok)
            .expect("retry remote abort")
        else {
            panic!("expected retained remote abort");
        };
        st.lock().fail_abort = false;
        let confirmed_abort = execute_abort(
            &sessions,
            Arc::clone(&rpc),
            caller.clone(),
            WorkspaceId("ws1".to_string()),
            *target_retry,
            || Ok(()),
        )
        .expect("confirmed abort");
        assert_eq!(confirmed_abort["outcome"], "aborted");
        assert!(!sessions.inner.lock().entries.contains_key(&id_bad_ok));

        // 4. `Commit` returning ambiguous `Unavailable` preserves `upload_id` for reconciliation.
        let id_unavail = sessions
            .begin(&owner_a, begin_params("s1", "unavail.txt", b"base"))
            .expect("begin")["saveId"]
            .as_str()
            .expect("id")
            .to_string();
        sessions
            .stage_chunk(&owner_a, &sid, &id_unavail, 0, &chunk)
            .expect("c0");
        sessions
            .stage_chunk(&owner_a, &sid, &id_unavail, 1, &chunk)
            .expect("c1");
        let plan_unavail = sessions
            .take_for_commit(&owner_a, &sid, &id_unavail, 2)
            .expect("plan");
        st.lock().commit_error_code = Some(CodeCollabV3ErrorCode::Unavailable);
        let unavail_err = execute_commit(
            &sessions,
            Arc::clone(&rpc),
            caller.clone(),
            WorkspaceId("ws1".to_string()),
            plan_unavail,
            || Ok(()),
        );
        assert_eq!(unavail_err, Err(Error::Unconfirmed));
        assert!(matches!(
            sessions
                .inner
                .lock()
                .entries
                .get(&id_unavail)
                .map(|r| &r.phase),
            Some(SavePhase::Unknown {
                upload_id: Some(_),
                ..
            })
        ));

        // 5. `saveAbort` racing with in-flight `Begin` retains `upload_id` and aborts without `Put`/`Commit`.
        let id_race = sessions
            .begin(&owner_a, begin_params("s1", "race.txt", b"base"))
            .expect("begin")["saveId"]
            .as_str()
            .expect("id")
            .to_string();
        sessions
            .stage_chunk(&owner_a, &sid, &id_race, 0, &chunk)
            .expect("c0");
        sessions
            .stage_chunk(&owner_a, &sid, &id_race, 1, &chunk)
            .expect("c1");
        let plan_race = sessions
            .take_for_commit(&owner_a, &sid, &id_race, 2)
            .expect("plan");
        let before_race = st.lock().calls.len();
        let checks = std::sync::atomic::AtomicUsize::new(0);
        st.lock().fail_abort = true;
        let race_out = execute_commit(
            &sessions,
            rpc,
            caller,
            WorkspaceId("ws1".to_string()),
            plan_race,
            || {
                if checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                    assert!(matches!(
                        sessions.take_for_abort(&owner_a, &sid, &id_race),
                        Ok(AbortAction::Unknown)
                    ));
                }
                Ok(())
            },
        )
        .expect("race outcome");
        assert_eq!(race_out["outcome"], "unknown");
        let race_calls = st.lock().calls[before_race..].to_vec();
        assert_eq!(race_calls.len(), 2);
        assert!(matches!(
            race_calls[0],
            CodeCollabV3SaveRequest::Begin { .. }
        ));
        assert!(matches!(
            race_calls[1],
            CodeCollabV3SaveRequest::Abort { .. }
        ));
        assert!(matches!(
            sessions
                .inner
                .lock()
                .entries
                .get(&id_race)
                .map(|r| &r.phase),
            Some(SavePhase::Unknown {
                upload_id: Some(_),
                ..
            })
        ));
    }
}
