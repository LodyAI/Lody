//! Code Collab v3 Diff List (`code-collab/v3-diff` metadata paging subset).
//!
//! Pure-read metadata listing for `current` and `turn` sources:
//! - Never reads both sides' full contents, never starts watchers, never publishes FI,
//!   and never initializes or migrates SQLite evidence stores.
//! - Enforces caller, session, parent-owner, host context (`hostInstance` /
//!   `capabilityGeneration`), and `rootId` (`main` / `member:<id>`) authorization before
//!   issuing or replaying snapshot pages.
//! - Coalesces concurrent identical first-page and cursor requests, revalidates retained turn
//!   metadata before reuse, and enforces `CodeCollabV3MessageBudget`.

use super::{ResolvedV3Session, RuntimeCodeCollabRpc};
use lody_app::{
    CODE_COLLAB_V3_DEFAULT_LIMIT, CODE_COLLAB_V3_MAX_LIMIT, CODE_COLLAB_V3_MAX_PATH_BYTES,
    CodeCollabV3Consistency, CodeCollabV3Coverage, CodeCollabV3DiffEntry,
    CodeCollabV3DiffEntryStatus, CodeCollabV3DiffPage, CodeCollabV3DiffRequest,
    CodeCollabV3DiffResponse, CodeCollabV3DiffSource, CodeCollabV3EntryOrTooLarge,
    CodeCollabV3ErrorCode, CodeCollabV3ItemTooLarge, CodeCollabV3MessageBudget,
    CodeCollabV3OkStatus, PortError, PortResult, SessionId, TurnId, WorkspaceId,
};
use lody_ports::{
    CODE_COLLAB_DIFF_MAX_RAW_BYTES, CodeCollabAllChangesScope, CodeCollabDiffUnavailableReason,
    CodeCollabFilesPort, CodeCollabV3GitChangeCandidate, CodeCollabV3GitDiffError, DiffStorePort,
    NonGitCurrentDiffDescriptor, TurnDiffFileDescriptor,
};
use parking_lot::{Condvar, Mutex};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Component, Path};
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock};

const GRANT_TTL_MS: i64 = 600_000;
const MAX_SNAPSHOTS: usize = 256;
const MAX_CACHED_PAGES_PER_SNAPSHOT: usize = 32;
const MAX_DIFF_ENTRIES: usize = 10_000;
const MAX_RETAINED_BYTES: usize = 96 * 1024 * 1024;
const MEMBER_FILE_KEY_PREFIX: &str = "/lody-roots/";

static FLIGHTS: LazyLock<Mutex<HashMap<FlightKey, Arc<FlightSlot>>>> =
    LazyLock::new(Mutex::default);
#[derive(Clone, PartialEq, Eq, Hash)]
enum FlightKey {
    FirstPage(SnapshotBinding, CodeCollabV3MessageBudget),
    CursorPage {
        binding: SnapshotBinding,
        comparison_id: String,
        offset: usize,
        budget: CodeCollabV3MessageBudget,
    },
}

type FlightOutcome = Result<CodeCollabV3DiffResponse, (lody_ports::PortErrorKind, String)>;

#[derive(Default)]
struct FlightState {
    result: Option<FlightOutcome>,
    #[cfg(test)]
    waiters: usize,
}

struct FlightSlot {
    state: Mutex<FlightState>,
    ready: Condvar,
    #[cfg(test)]
    waiter_joined: Condvar,
}

impl FlightSlot {
    fn new() -> Self {
        Self {
            state: Mutex::new(FlightState::default()),
            ready: Condvar::new(),
            #[cfg(test)]
            waiter_joined: Condvar::new(),
        }
    }

    fn complete(&self, outcome: FlightOutcome) {
        let mut guard = self.state.lock();
        guard.result = Some(outcome);
        self.ready.notify_all();
    }

    fn wait_outcome(&self) -> PortResult<CodeCollabV3DiffResponse> {
        let mut guard = self.state.lock();
        #[cfg(test)]
        {
            guard.waiters += 1;
            self.waiter_joined.notify_all();
        }
        while guard.result.is_none() {
            self.ready.wait(&mut guard);
        }
        match guard.result.as_ref() {
            Some(Ok(resp)) => Ok(resp.clone()),
            Some(Err((kind, msg))) => Err(PortError::new(*kind, msg.clone())),
            None => Ok(CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::Busy)),
        }
    }
}

struct LeaderFlightGuard {
    key: FlightKey,
    slot: Arc<FlightSlot>,
    completed: bool,
}

impl LeaderFlightGuard {
    fn finish(mut self, res: &PortResult<CodeCollabV3DiffResponse>) {
        let outcome = match res {
            Ok(resp) => Ok(resp.clone()),
            Err(err) => Err((err.kind, err.to_string())),
        };
        FLIGHTS.lock().remove(&self.key);
        self.slot.complete(outcome);
        self.completed = true;
    }
}

impl Drop for LeaderFlightGuard {
    fn drop(&mut self) {
        if !self.completed {
            FLIGHTS.lock().remove(&self.key);
            self.slot.complete(Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::Unavailable,
            )));
        }
    }
}

enum FlightRole {
    Leader(Box<LeaderFlightGuard>),
    Follower(Arc<FlightSlot>),
}

fn acquire_flight(key: FlightKey) -> FlightRole {
    let mut flights = FLIGHTS.lock();
    if let Some(existing) = flights.get(&key) {
        return FlightRole::Follower(Arc::clone(existing));
    }
    let slot = Arc::new(FlightSlot::new());
    flights.insert(key.clone(), Arc::clone(&slot));
    FlightRole::Leader(Box::new(LeaderFlightGuard {
        key,
        slot,
        completed: false,
    }))
}

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct SnapshotBinding {
    pub(super) principal_key: String,
    pub(super) root_path: std::path::PathBuf,
    pub(super) host_instance: String,
    pub(super) capability_generation: u64,
    pub(super) workspace_id: String,
    pub(super) session_id: String,
    pub(super) owner_session_id: String,
    pub(super) root_id: String,
    pub(super) source_key: String,
    pub(super) limit: usize,
}

impl SnapshotBinding {
    pub(super) fn base_source_key(&self) -> &str {
        self.source_key
            .split_once("|focus:")
            .map_or(self.source_key.as_str(), |(base, _)| base)
    }
}

pub(super) enum SnapshotKind {
    GitCurrent {
        items: Vec<CodeCollabV3GitChangeCandidate>,
    },
    NonGitCurrent {
        items: Vec<NonGitCurrentDiffDescriptor>,
    },
    Turn {
        turn_id: String,
        store_session: SessionId,
        items: Vec<TurnDiffFileDescriptor>,
    },
}

impl SnapshotKind {
    fn prioritize_focus_path(&mut self, focus: &str) {
        match self {
            Self::GitCurrent { items } => {
                if let Some(pos) = items.iter().position(|i| i.path == focus)
                    && pos > 0
                {
                    let item = items.remove(pos);
                    items.insert(0, item);
                }
            }
            Self::NonGitCurrent { items } => {
                if let Some(pos) = items.iter().position(|i| i.relative_path == focus)
                    && pos > 0
                {
                    let item = items.remove(pos);
                    items.insert(0, item);
                }
            }
            Self::Turn { items, .. } => {
                if let Some(pos) = items.iter().position(|i| i.relative_path == focus)
                    && pos > 0
                {
                    let item = items.remove(pos);
                    items.insert(0, item);
                }
            }
        }
    }
}

#[derive(Clone)]
struct CachedDiffPage {
    entries: Vec<CodeCollabV3EntryOrTooLarge<CodeCollabV3DiffEntry>>,
    next_cursor: Option<String>,
    coverage: CodeCollabV3Coverage,
    limited_reason: Option<String>,
    base: Option<String>,
    revision: String,
    comparison_id: String,
}

impl CachedDiffPage {
    fn to_page(&self) -> CodeCollabV3DiffPage {
        CodeCollabV3DiffPage {
            status: CodeCollabV3OkStatus::Ok,
            revision: self.revision.clone(),
            comparison_id: self.comparison_id.clone(),
            base: self.base.clone(),
            entries: self.entries.clone(),
            next_cursor: self.next_cursor.clone(),
            coverage: self.coverage,
            limited_reason: self.limited_reason.clone(),
            consistency: CodeCollabV3Consistency::Snapshot,
            focus_detail: None,
        }
    }

    fn to_response(&self) -> CodeCollabV3DiffResponse {
        CodeCollabV3DiffResponse::Ok(self.to_page())
    }
}

impl SnapshotKind {
    fn retained_bytes(&self) -> usize {
        match self {
            Self::GitCurrent { items } => {
                items.capacity() * size_of::<CodeCollabV3GitChangeCandidate>()
                    + items
                        .iter()
                        .map(|i| {
                            i.raw_path.capacity()
                                + i.raw_previous_path.as_ref().map_or(0, Vec::capacity)
                                + i.path.capacity()
                                + i.previous_path.as_ref().map_or(0, String::capacity)
                                + i.git_status.capacity()
                                + i.old_mode.capacity()
                                + i.new_mode.capacity()
                                + i.old_oid.capacity()
                                + i.disk_version.capacity()
                        })
                        .sum::<usize>()
            }
            Self::Turn { items, .. } => {
                items.capacity() * size_of::<TurnDiffFileDescriptor>()
                    + items
                        .iter()
                        .map(|i| {
                            i.relative_path.capacity()
                                + i.old_hash_hex.as_ref().map_or(0, String::capacity)
                                + i.new_hash_hex.as_ref().map_or(0, String::capacity)
                        })
                        .sum::<usize>()
            }
            Self::NonGitCurrent { items } => {
                items.capacity() * size_of::<NonGitCurrentDiffDescriptor>()
                    + items
                        .iter()
                        .map(|i| {
                            i.relative_path.capacity()
                                + i.old_hash_hex.as_ref().map_or(0, String::capacity)
                        })
                        .sum::<usize>()
            }
        }
    }
}

pub(super) struct SnapshotEntry {
    descriptor_bytes: usize,
    comparison_id: String,
    revision: String,
    pub(super) binding: SnapshotBinding,
    pub(super) explicit_scope: Option<CodeCollabAllChangesScope>,
    pub(super) base: Option<String>,
    pub(super) head_oid: Option<String>,
    fingerprint: String,
    pub(super) kind: SnapshotKind,
    path_index: HashMap<String, usize>,
    pub(super) last_accessed_ms: i64,
    limited_reason: Option<String>,
    issued_offsets: HashSet<usize>,
    pages: HashMap<usize, CachedDiffPage>,
    page_order: VecDeque<usize>,
}

impl SnapshotEntry {
    fn build_path_index(kind: &SnapshotKind) -> HashMap<String, usize> {
        match kind {
            SnapshotKind::GitCurrent { items } => items
                .iter()
                .enumerate()
                .map(|(idx, item)| (item.path.clone(), idx))
                .collect(),
            SnapshotKind::NonGitCurrent { items } => items
                .iter()
                .enumerate()
                .map(|(idx, item)| (item.relative_path.clone(), idx))
                .collect(),
            SnapshotKind::Turn { items, .. } => items
                .iter()
                .enumerate()
                .map(|(idx, item)| (item.relative_path.clone(), idx))
                .collect(),
        }
    }

    pub(super) fn find_path_index(&self, path: &str) -> Option<usize> {
        self.path_index.get(path).copied()
    }
    fn item_count(&self) -> usize {
        match &self.kind {
            SnapshotKind::GitCurrent { items } => items.len(),
            SnapshotKind::NonGitCurrent { items } => items.len(),
            SnapshotKind::Turn { items, .. } => items.len(),
        }
    }

    fn cache_page(&mut self, offset: usize, page: CachedDiffPage) {
        if let Some(next_cursor) = &page.next_cursor
            && let Some((_, next_raw)) = next_cursor.rsplit_once(':')
            && let Ok(next_offset) = next_raw.parse::<usize>()
        {
            self.issued_offsets.insert(next_offset);
        }
        if !self.pages.contains_key(&offset) {
            self.page_order.push_back(offset);
        }
        self.pages.insert(offset, page);
        while self.pages.len() > MAX_CACHED_PAGES_PER_SNAPSHOT {
            let Some(evict_offset) = self.page_order.pop_front() else {
                break;
            };
            self.pages.remove(&evict_offset);
            self.issued_offsets.remove(&evict_offset);
        }
    }
}

#[derive(Default)]
pub(crate) struct DiffV3Registry {
    pub(super) snapshots: HashMap<String, SnapshotEntry>,
    order: VecDeque<String>,
}

impl DiffV3Registry {
    pub(super) fn purge_session(&mut self, workspace: &str, session: &str) {
        self.snapshots
            .retain(|_, s| s.binding.workspace_id != workspace || s.binding.session_id != session);
        self.order.retain(|id| self.snapshots.contains_key(id));
    }

    pub(super) fn purge_principal(&mut self, workspace: &str, session: &str, principal_key: &str) {
        self.snapshots.retain(|_, s| {
            !(s.binding.workspace_id == workspace
                && s.binding.session_id == session
                && s.binding.principal_key == principal_key)
        });
        self.order.retain(|id| self.snapshots.contains_key(id));
    }

    pub(super) fn purge_expired(&mut self, host_instance: &str, now_ms: i64) {
        self.snapshots.retain(|_, snap| {
            snap.binding.host_instance != host_instance
                || now_ms - snap.last_accessed_ms < GRANT_TTL_MS
        });
        self.order.retain(|id| self.snapshots.contains_key(id));
    }

    fn insert(&mut self, snap: SnapshotEntry) {
        let id = snap.comparison_id.clone();
        self.order.push_back(id.clone());
        self.snapshots.insert(id.clone(), snap);
        self.enforce_limits(&id);
    }

    fn enforce_limits(&mut self, active: &str) {
        // Reserve the full wire allowance plus vector storage for each retained page.
        let weight = |snap: &SnapshotEntry| {
            snap.descriptor_bytes
                + 8192
                + snap.pages.len() * (lody_app::CODE_COLLAB_V3_MAX_MESSAGE_BYTES + 32768)
        };
        let mut total = self.snapshots.values().map(weight).sum::<usize>();
        while self.snapshots.len() > MAX_SNAPSHOTS || total > MAX_RETAINED_BYTES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if oldest == active && !self.order.is_empty() {
                self.order.push_back(oldest);
                continue;
            }
            if let Some(removed) = self.snapshots.remove(&oldest) {
                total -= weight(&removed);
            }
        }
    }

    fn find_by_binding(&self, binding: &SnapshotBinding, now_ms: i64) -> Option<String> {
        self.snapshots
            .iter()
            .filter(|(_, snap)| {
                &snap.binding == binding && now_ms - snap.last_accessed_ms < GRANT_TTL_MS
            })
            .max_by_key(|(_, snap)| snap.last_accessed_ms)
            .map(|(id, _)| id.clone())
    }

    fn find_by_revision(
        &self,
        revision: &str,
        binding: &SnapshotBinding,
        now_ms: i64,
    ) -> Option<String> {
        self.snapshots
            .iter()
            .find(|(_, snap)| {
                snap.revision == revision
                    && &snap.binding == binding
                    && now_ms - snap.last_accessed_ms < GRANT_TTL_MS
            })
            .map(|(id, _)| id.clone())
    }
}

pub(super) fn execute(
    rpc: &RuntimeCodeCollabRpc,
    resolved: &ResolvedV3Session,
    req: &CodeCollabV3DiffRequest,
    budget: CodeCollabV3MessageBudget,
) -> PortResult<CodeCollabV3DiffResponse> {
    let Ok(_permit) = rpc.runtime.code_collab_v3_diff_slots.try_acquire() else {
        return Ok(CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::Busy));
    };
    if req.path.is_some() || req.paths.is_some() {
        return super::diff_detail_v3::execute_details(rpc, resolved, req, budget);
    }

    if resolved.is_remote
        && req.focus_path.as_deref().is_some_and(|focus| {
            super::remote_sensitive_path::is_remote_sensitive_path(&resolved.root, focus)
        })
    {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::PermissionDenied,
        ));
    }

    let Ok(files) = rpc.files() else {
        return Ok(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::Unavailable,
        ));
    };

    let now_ms = rpc.runtime.deps.clock.now_epoch_ms().as_i64();
    let resp = DiffV3Engine {
        registry: &rpc.runtime.code_collab_v3_diff,
        files,
        diff_store: rpc.runtime.deps.diff_store.as_ref(),
        workspace_id: &resolved.workspace_id,
        session_id: &resolved.session_id,
        root: resolved,
        host_instance: &req.host_instance,
        budget,
        now_ms,
    }
    .execute(req)?;

    // For first-page list requests with `focusPath` + `inlineBudgetBytes > 0`, optionally
    // attach `focusDetail` without altering the already-fixed page boundaries.
    if req.cursor.is_none()
        && req.inline_budget_bytes.unwrap_or(0) > 0
        && let Some(focus_path) = req.focus_path.as_deref()
        && let CodeCollabV3DiffResponse::Ok(mut page) = resp
    {
        let focus_on_page = page.entries.iter().any(|entry| {
            matches!(
                entry,
                CodeCollabV3EntryOrTooLarge::Entry(e) if e.path == focus_path
            )
        });
        if focus_on_page {
            let cid = page.comparison_id.clone();
            if let Some(detail) = super::diff_detail_v3::try_build_focus_detail(
                super::diff_detail_v3::FocusDetailInput {
                    rpc,
                    files,
                    resolved,
                    req,
                    comparison_id: &cid,
                    focus_path,
                    base_page: &page,
                    budget,
                    now_ms,
                },
            )? {
                page.focus_detail = Some(Box::new(detail));
            }
        }
        return Ok(CodeCollabV3DiffResponse::Ok(page));
    }

    Ok(resp)
}

pub(super) fn create_and_register_snapshot_for_detail(
    rpc: &RuntimeCodeCollabRpc,
    files: &dyn CodeCollabFilesPort,
    resolved: &ResolvedV3Session,
    req: &CodeCollabV3DiffRequest,
    now_ms: i64,
) -> PortResult<Result<String, CodeCollabV3ErrorCode>> {
    let engine = DiffV3Engine {
        registry: &rpc.runtime.code_collab_v3_diff,
        files,
        diff_store: rpc.runtime.deps.diff_store.as_ref(),
        workspace_id: &resolved.workspace_id,
        session_id: &resolved.session_id,
        root: resolved,
        host_instance: &req.host_instance,
        budget: CodeCollabV3MessageBudget::LOCAL_IPC,
        now_ms,
    };
    let computed = match &req.source {
        CodeCollabV3DiffSource::Current { scope } => engine.compute_current_snapshot(*scope)?,
        CodeCollabV3DiffSource::Turn { turn_id } => {
            engine.compute_turn_snapshot(turn_id.trim(), &req.root_id)?
        }
    };
    let snap_data = match computed {
        Ok(data) => data,
        Err(err_resp) => {
            let code = match *err_resp {
                CodeCollabV3DiffResponse::Error(e) => e.code,
                _ => CodeCollabV3ErrorCode::Unavailable,
            };
            return Ok(Err(code));
        }
    };
    let descriptor_bytes = snap_data.kind.retained_bytes();
    if descriptor_bytes > MAX_RETAINED_BYTES / 2 {
        return Ok(Err(CodeCollabV3ErrorCode::Busy));
    }
    let cid = snap_data.comparison_id.clone();
    let binding = SnapshotBinding {
        principal_key: resolved.principal_key.clone(),
        root_path: resolved.root.clone(),
        host_instance: req.host_instance.clone(),
        capability_generation: req.capability_generation,
        workspace_id: resolved.workspace_id.0.clone(),
        session_id: resolved.session_id.0.clone(),
        owner_session_id: resolved.owner_session_id.clone(),
        root_id: req.root_id.clone(),
        source_key: base_source_key(&req.source),
        limit: CODE_COLLAB_V3_DEFAULT_LIMIT,
    };
    let explicit_scope = match &req.source {
        CodeCollabV3DiffSource::Current { scope } => *scope,
        CodeCollabV3DiffSource::Turn { .. } => None,
    };
    let path_index = SnapshotEntry::build_path_index(&snap_data.kind);
    let mut reg = rpc.runtime.code_collab_v3_diff.lock();
    reg.purge_expired(&req.host_instance, now_ms);
    reg.insert(SnapshotEntry {
        descriptor_bytes,
        comparison_id: snap_data.comparison_id,
        revision: snap_data.revision,
        binding,
        explicit_scope,
        base: snap_data.base,
        head_oid: snap_data.head_oid,
        fingerprint: snap_data.fingerprint,
        kind: snap_data.kind,
        path_index,
        last_accessed_ms: now_ms,
        limited_reason: snap_data.limited_reason,
        issued_offsets: snap_data.issued_offsets,
        pages: snap_data.pages,
        page_order: snap_data.page_order,
    });
    Ok(Ok(cid))
}

pub(super) fn check_current_baseline_unchanged(
    files: &dyn CodeCollabFilesPort,
    resolved: &ResolvedV3Session,
    explicit_scope: Option<CodeCollabAllChangesScope>,
    snap_base: Option<&str>,
    snap_head: Option<&str>,
) -> PortResult<bool> {
    let effective_scope = explicit_scope.unwrap_or(resolved.default_scope);
    let base_res = resolved.diff_root().resolve_v3_base(files, effective_scope);
    match (snap_base, base_res) {
        (Some(expected_base), Ok(current)) => {
            Ok(expected_base == current.base && snap_head == Some(current.head.as_str()))
        }
        (
            None,
            Err(
                CodeCollabDiffUnavailableReason::NotAGitWorktree
                | CodeCollabDiffUnavailableReason::NoCommits,
            ),
        ) => Ok(explicit_scope != Some(CodeCollabAllChangesScope::Uncommitted)),
        _ => Ok(false),
    }
}

struct DiffV3Engine<'a> {
    registry: &'a Mutex<DiffV3Registry>,
    files: &'a dyn CodeCollabFilesPort,
    diff_store: &'a dyn DiffStorePort,
    workspace_id: &'a WorkspaceId,
    session_id: &'a SessionId,
    root: &'a ResolvedV3Session,
    host_instance: &'a str,
    budget: CodeCollabV3MessageBudget,
    now_ms: i64,
}

impl DiffV3Engine<'_> {
    fn execute(&self, req: &CodeCollabV3DiffRequest) -> PortResult<CodeCollabV3DiffResponse> {
        let limit = req
            .limit
            .unwrap_or(CODE_COLLAB_V3_DEFAULT_LIMIT)
            .clamp(1, CODE_COLLAB_V3_MAX_LIMIT);

        let effective_source_key = match req.focus_path.as_deref() {
            Some(focus) => format!("{}|focus:{focus}", source_key(&req.source)),
            None => source_key(&req.source),
        };
        let binding = SnapshotBinding {
            principal_key: self.root.principal_key.clone(),
            root_path: self.root.root.clone(),
            host_instance: self.host_instance.to_owned(),
            capability_generation: req.capability_generation,
            workspace_id: self.workspace_id.0.clone(),
            session_id: self.session_id.0.clone(),
            owner_session_id: self.root.owner_session_id.clone(),
            root_id: req.root_id.clone(),
            source_key: effective_source_key,
            limit,
        };

        if let Some(cursor) = &req.cursor {
            let Some((comparison_id, offset_raw)) = cursor.rsplit_once(':') else {
                return Ok(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::Stale,
                ));
            };
            let Ok(offset) = offset_raw.parse::<usize>() else {
                return Ok(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::Stale,
                ));
            };
            let key = FlightKey::CursorPage {
                binding: binding.clone(),
                comparison_id: comparison_id.to_string(),
                offset,
                budget: self.budget,
            };
            return match acquire_flight(key) {
                FlightRole::Follower(slot) => slot.wait_outcome(),
                FlightRole::Leader(guard) => {
                    let res = self.execute_cursor(comparison_id, offset, &binding, &req.source);
                    guard.finish(&res);
                    res
                }
            };
        }

        if req.if_revision.is_none() {
            let key = FlightKey::FirstPage(binding.clone(), self.budget);
            return match acquire_flight(key) {
                FlightRole::Follower(slot) => slot.wait_outcome(),
                FlightRole::Leader(guard) => {
                    let res = self.execute_first_page(req, binding);
                    guard.finish(&res);
                    res
                }
            };
        }

        self.execute_first_page(req, binding)
    }

    fn execute_cursor(
        &self,
        comparison_id: &str,
        offset: usize,
        binding: &SnapshotBinding,
        source: &CodeCollabV3DiffSource,
    ) -> PortResult<CodeCollabV3DiffResponse> {
        let lookup = {
            let mut reg = self.registry.lock();
            reg.purge_expired(self.host_instance, self.now_ms);
            let Some(snap) = reg.snapshots.get_mut(comparison_id) else {
                return Ok(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::Stale,
                ));
            };
            if &snap.binding != binding || !snap.issued_offsets.contains(&offset) {
                return Ok(CodeCollabV3DiffResponse::error(
                    CodeCollabV3ErrorCode::Stale,
                ));
            }
            snap.last_accessed_ms = self.now_ms;
            let cached = snap.pages.get(&offset).cloned();
            (
                snap.base.clone(),
                snap.head_oid.clone(),
                snap.revision.clone(),
                snap.limited_reason.clone(),
                cached,
                slice_snapshot_for_offset(snap, offset, binding.limit),
            )
        };

        let (snap_base, snap_head, revision, snap_limited_reason, cached_page, slice_job) = lookup;
        let Some(slice_job) = slice_job else {
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::Stale,
            ));
        };

        // Re-verify baseline/turn existence without reloading full file lists.
        match source {
            CodeCollabV3DiffSource::Current { scope } => {
                if !self.is_current_baseline_unchanged(
                    *scope,
                    snap_base.as_deref(),
                    snap_head.as_deref(),
                )? {
                    return Ok(CodeCollabV3DiffResponse::error(
                        CodeCollabV3ErrorCode::Stale,
                    ));
                }
            }
            CodeCollabV3DiffSource::Turn { .. } => {
                if let SliceJob::Turn {
                    turn_id,
                    store_session,
                    ..
                } = &slice_job
                {
                    let tid = TurnId(turn_id.clone());
                    let exists = self.diff_store.turn_exists(
                        self.workspace_id,
                        store_session,
                        &tid,
                        self.now_ms,
                    )?;
                    if !exists {
                        self.registry.lock().snapshots.remove(comparison_id);
                        return Ok(turn_unavailable());
                    }
                }
            }
        }

        if let Some(page) = cached_page {
            let resp = page.to_response();
            if self.budget.fits(&resp) {
                return Ok(resp);
            }
            return Ok(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::Stale,
            ));
        }

        // Hydrate ONLY this slice (`<= 128` items).
        let (hydrated, total_items) = match self.hydrate_slice(&slice_job) {
            Ok(res) => res,
            Err(err_resp) => return Ok(*err_resp),
        };

        let page_result = build_diff_page(PageBuildInput {
            comparison_id,
            revision: &revision,
            base: snap_base.as_deref(),
            offset,
            total_items,
            hydrated: &hydrated,
            prior_limited_reason: snap_limited_reason.as_deref(),
            budget: self.budget,
        });

        match page_result {
            Err(err_resp) => Ok(*err_resp),
            Ok(built) => {
                let mut reg = self.registry.lock();
                if let Some(snap) = reg.snapshots.get_mut(comparison_id) {
                    if let Some(existing) = snap.pages.get(&offset) {
                        let resp = existing.to_response();
                        if self.budget.fits(&resp) {
                            return Ok(resp);
                        }
                        return Ok(CodeCollabV3DiffResponse::error(
                            CodeCollabV3ErrorCode::Stale,
                        ));
                    }
                    if built.limited_reason.is_some() && snap.limited_reason.is_none() {
                        snap.limited_reason = built.limited_reason.clone();
                    }
                    snap.cache_page(offset, built.clone());
                    reg.enforce_limits(comparison_id);
                } else {
                    return Ok(CodeCollabV3DiffResponse::error(
                        CodeCollabV3ErrorCode::Stale,
                    ));
                }
                Ok(built.to_response())
            }
        }
    }

    fn execute_first_page(
        &self,
        req: &CodeCollabV3DiffRequest,
        binding: SnapshotBinding,
    ) -> PortResult<CodeCollabV3DiffResponse> {
        let computed = match &req.source {
            CodeCollabV3DiffSource::Current { scope } => self.compute_current_snapshot(*scope)?,
            CodeCollabV3DiffSource::Turn { turn_id } => {
                self.compute_turn_snapshot(turn_id.trim(), &req.root_id)?
            }
        };
        let mut snap_data = match computed {
            Ok(data) => data,
            Err(err_resp) => return Ok(*err_resp),
        };
        if let Some(focus) = req.focus_path.as_deref() {
            snap_data.kind.prioritize_focus_path(focus);
        }

        // Check `ifRevision` before allocating a new snapshot.
        let candidate_match = (|| {
            let mut reg = self.registry.lock();
            reg.purge_expired(self.host_instance, self.now_ms);
            let id = match req.if_revision.as_deref() {
                Some(rev) => reg.find_by_revision(rev, &binding, self.now_ms)?,
                None if matches!(req.source, CodeCollabV3DiffSource::Turn { .. }) => {
                    reg.find_by_binding(&binding, self.now_ms)?
                }
                None => return None,
            };
            let snap = reg.snapshots.get(&id)?;
            if snap.base == snap_data.base
                && snap.head_oid == snap_data.head_oid
                && snap.fingerprint == snap_data.fingerprint
            {
                let page0 = snap.pages.get(&0).cloned()?;
                if matches!(snap.kind, SnapshotKind::NonGitCurrent { .. })
                    && page0.next_cursor.is_some()
                {
                    return None;
                }
                Some((id, page0))
            } else {
                None
            }
        })();

        let slice_job = slice_snapshot_for_offset_parts(
            &snap_data.kind,
            snap_data.base.as_deref(),
            0,
            binding.limit,
        );
        let (hydrated, total_items) = if let Some(job) = slice_job {
            match self.hydrate_slice(&job) {
                Ok(res) => res,
                Err(err_resp) => return Ok(*err_resp),
            }
        } else {
            (Vec::new(), 0)
        };

        if let Some((matched_id, cached_page0)) = candidate_match {
            let probe_page = build_diff_page(PageBuildInput {
                comparison_id: &matched_id,
                revision: &cached_page0.revision,
                base: snap_data.base.as_deref(),
                offset: 0,
                total_items,
                hydrated: &hydrated,
                prior_limited_reason: snap_data.limited_reason.as_deref(),
                budget: self.budget,
            });
            if let Ok(fresh_page0) = probe_page
                && fresh_page0.entries == cached_page0.entries
                && fresh_page0.next_cursor == cached_page0.next_cursor
                && fresh_page0.limited_reason == cached_page0.limited_reason
            {
                let mut reg = self.registry.lock();
                if let Some(snap) = reg.snapshots.get_mut(&matched_id) {
                    snap.last_accessed_ms = self.now_ms;
                }
                if req.if_revision.is_some() {
                    return Ok(CodeCollabV3DiffResponse::unchanged(cached_page0.revision));
                }
                return Ok(cached_page0.to_response());
            }
        }

        let built = match build_diff_page(PageBuildInput {
            comparison_id: &snap_data.comparison_id,
            revision: &snap_data.revision,
            base: snap_data.base.as_deref(),
            offset: 0,
            total_items,
            hydrated: &hydrated,
            prior_limited_reason: snap_data.limited_reason.as_deref(),
            budget: self.budget,
        }) {
            Ok(page) => page,
            Err(err_resp) => return Ok(*err_resp),
        };

        if built.limited_reason.is_some() && snap_data.limited_reason.is_none() {
            snap_data.limited_reason = built.limited_reason.clone();
        }
        snap_data.cache_page(0, built.clone());

        let descriptor_bytes = snap_data.kind.retained_bytes();
        if descriptor_bytes > MAX_RETAINED_BYTES / 2 {
            return Ok(CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::Busy));
        }
        let explicit_scope = match &req.source {
            CodeCollabV3DiffSource::Current { scope } => *scope,
            CodeCollabV3DiffSource::Turn { .. } => None,
        };
        let path_index = SnapshotEntry::build_path_index(&snap_data.kind);
        let mut reg = self.registry.lock();
        reg.purge_expired(self.host_instance, self.now_ms);
        reg.insert(SnapshotEntry {
            descriptor_bytes,
            comparison_id: snap_data.comparison_id,
            revision: snap_data.revision,
            binding,
            explicit_scope,
            base: snap_data.base,
            head_oid: snap_data.head_oid,
            fingerprint: snap_data.fingerprint,
            kind: snap_data.kind,
            path_index,
            last_accessed_ms: self.now_ms,
            limited_reason: snap_data.limited_reason,
            issued_offsets: snap_data.issued_offsets,
            pages: snap_data.pages,
            page_order: snap_data.page_order,
        });

        Ok(built.to_response())
    }

    fn compute_current_snapshot(
        &self,
        explicit_scope: Option<CodeCollabAllChangesScope>,
    ) -> PortResult<Result<PreparedSnapshot, Box<CodeCollabV3DiffResponse>>> {
        let effective_scope = explicit_scope.unwrap_or(self.root.default_scope);
        let base_res = self
            .root
            .diff_root()
            .resolve_v3_base(self.files, effective_scope);

        match base_res {
            Ok(git_base) => {
                let mut list = match self.root.diff_root().list_v3_changes(
                    self.files,
                    &git_base,
                    MAX_DIFF_ENTRIES,
                ) {
                    Ok(list) => list,
                    Err(CodeCollabV3GitDiffError::Busy) => {
                        return Ok(Err(Box::new(CodeCollabV3DiffResponse::error(
                            CodeCollabV3ErrorCode::Busy,
                        ))));
                    }
                    Err(CodeCollabV3GitDiffError::Unavailable(reason)) => {
                        return Ok(Err(Box::new(map_unavailable_reason(reason))));
                    }
                };
                if self.root.is_remote {
                    list.entries.retain(|item| {
                        !super::remote_sensitive_path::is_remote_sensitive_path(
                            &self.root.root,
                            &item.path,
                        ) && item.previous_path.as_deref().is_none_or(|prev| {
                            !super::remote_sensitive_path::is_remote_sensitive_path(
                                &self.root.root,
                                prev,
                            )
                        })
                    });
                }
                let fingerprint = fingerprint_git_list(
                    &list.base,
                    &list.head,
                    &list.entries,
                    list.limited_reason.as_deref(),
                );
                Ok(Ok(PreparedSnapshot::new(
                    Some(list.base),
                    Some(list.head),
                    fingerprint,
                    SnapshotKind::GitCurrent {
                        items: list.entries,
                    },
                    list.limited_reason,
                )))
            }
            Err(
                CodeCollabDiffUnavailableReason::NotAGitWorktree
                | CodeCollabDiffUnavailableReason::NoCommits,
            ) if explicit_scope != Some(CodeCollabAllChangesScope::Uncommitted) => {
                self.compute_non_git_current_snapshot(&self.root.root_id)
            }
            Err(reason) => Ok(Err(Box::new(map_unavailable_reason(reason)))),
        }
    }

    fn compute_non_git_current_snapshot(
        &self,
        root_id: &str,
    ) -> PortResult<Result<PreparedSnapshot, Box<CodeCollabV3DiffResponse>>> {
        let owner_sid = SessionId(self.root.owner_session_id.clone());
        let raw = self.diff_store.list_non_git_diff_descriptors(
            self.workspace_id,
            &owner_sid,
            self.now_ms,
        )?;
        let had_more = raw.truncated;
        let mut items = filter_non_git_descriptors_for_root(raw.entries, root_id);
        if self.root.is_remote {
            items.retain(|item| {
                !super::remote_sensitive_path::is_remote_sensitive_path(
                    &self.root.root,
                    &item.relative_path,
                )
            });
        }
        items.sort_by(|a, b| a.relative_path.as_bytes().cmp(b.relative_path.as_bytes()));
        let truncated = had_more || items.len() > MAX_DIFF_ENTRIES;
        if truncated {
            items.truncate(MAX_DIFF_ENTRIES);
        }
        let fingerprint = fingerprint_non_git_list(&items, truncated);
        let limited_reason = truncated.then(|| "entry_limit_exceeded".to_string());
        Ok(Ok(PreparedSnapshot::new(
            None,
            None,
            fingerprint,
            SnapshotKind::NonGitCurrent { items },
            limited_reason,
        )))
    }

    fn compute_turn_snapshot(
        &self,
        turn_id: &str,
        root_id: &str,
    ) -> PortResult<Result<PreparedSnapshot, Box<CodeCollabV3DiffResponse>>> {
        let tid = TurnId(turn_id.to_string());
        let mut candidates = vec![self.session_id.clone()];
        if self.root.owner_session_id != self.session_id.0 {
            candidates.push(SessionId(self.root.owner_session_id.clone()));
        }

        let mut found = None;
        for sid in candidates {
            if let Some(files) = self.diff_store.list_turn_file_descriptors(
                self.workspace_id,
                &sid,
                &tid,
                self.now_ms,
            )? {
                found = Some((sid, files));
                break;
            }
        }
        let Some((store_session, raw_files)) = found else {
            return Ok(Err(Box::new(turn_unavailable())));
        };

        let had_more = raw_files.truncated;
        let mut items = filter_turn_descriptors_for_root(raw_files.entries, root_id);
        if self.root.is_remote {
            items.retain(|item| {
                !super::remote_sensitive_path::is_remote_sensitive_path(
                    &self.root.root,
                    &item.relative_path,
                )
            });
        }
        items.sort_by(|a, b| a.relative_path.as_bytes().cmp(b.relative_path.as_bytes()));
        let truncated = had_more || items.len() > MAX_DIFF_ENTRIES;
        if truncated {
            items.truncate(MAX_DIFF_ENTRIES);
        }
        let fingerprint = fingerprint_turn_list(turn_id, &items, truncated);
        let limited_reason = truncated.then(|| "entry_limit_exceeded".to_string());

        Ok(Ok(PreparedSnapshot::new(
            Some(format!("turn:{turn_id}")),
            None,
            fingerprint,
            SnapshotKind::Turn {
                turn_id: turn_id.to_string(),
                store_session,
                items,
            },
            limited_reason,
        )))
    }

    fn is_current_baseline_unchanged(
        &self,
        explicit_scope: Option<CodeCollabAllChangesScope>,
        snap_base: Option<&str>,
        snap_head: Option<&str>,
    ) -> PortResult<bool> {
        let effective_scope = explicit_scope.unwrap_or(self.root.default_scope);
        let base_res = self
            .root
            .diff_root()
            .resolve_v3_base(self.files, effective_scope);
        match (snap_base, base_res) {
            (Some(expected_base), Ok(current)) => {
                Ok(expected_base == current.base && snap_head == Some(current.head.as_str()))
            }
            (
                None,
                Err(
                    CodeCollabDiffUnavailableReason::NotAGitWorktree
                    | CodeCollabDiffUnavailableReason::NoCommits,
                ),
            ) => Ok(explicit_scope != Some(CodeCollabAllChangesScope::Uncommitted)),
            _ => Ok(false),
        }
    }

    fn hydrate_slice(
        &self,
        job: &SliceJob,
    ) -> Result<(Vec<CodeCollabV3DiffEntry>, usize), Box<CodeCollabV3DiffResponse>> {
        match job {
            SliceJob::GitCurrent {
                base,
                items,
                total_items,
            } => {
                let mut entries = self
                    .root
                    .diff_root()
                    .hydrate_v3_entries(self.files, base, items)
                    .map_err(|e| {
                        Box::new(CodeCollabV3DiffResponse::error(
                            if matches!(e.code, lody_ports::CodeCollabErrorCode::Stale) {
                                CodeCollabV3ErrorCode::Stale
                            } else {
                                CodeCollabV3ErrorCode::Unavailable
                            },
                        ))
                    })?;
                for (entry, item) in entries.iter_mut().zip(items) {
                    if item.is_non_utf8 {
                        entry.path.clear();
                    }
                }
                Ok((entries, *total_items))
            }
            SliceJob::NonGitCurrent { items, total_items } => {
                let entries = self
                    .files
                    .probe_v3_non_git_diff_entries(
                        &self.root.root,
                        items,
                        CODE_COLLAB_DIFF_MAX_RAW_BYTES,
                    )
                    .map_err(|_| {
                        Box::new(CodeCollabV3DiffResponse::error(
                            CodeCollabV3ErrorCode::Unavailable,
                        ))
                    })?;
                Ok((entries, *total_items))
            }
            SliceJob::Turn {
                turn_id,
                items,
                total_items,
                ..
            } => {
                let entries = hydrate_turn_slice(turn_id, items, CODE_COLLAB_DIFF_MAX_RAW_BYTES);
                Ok((entries, *total_items))
            }
        }
    }
}

struct PreparedSnapshot {
    comparison_id: String,
    revision: String,
    base: Option<String>,
    head_oid: Option<String>,
    fingerprint: String,
    kind: SnapshotKind,
    limited_reason: Option<String>,
    issued_offsets: HashSet<usize>,
    pages: HashMap<usize, CachedDiffPage>,
    page_order: VecDeque<usize>,
}

impl PreparedSnapshot {
    fn new(
        base: Option<String>,
        head_oid: Option<String>,
        fingerprint: String,
        kind: SnapshotKind,
        limited_reason: Option<String>,
    ) -> Self {
        let comparison_id = format!("cmp_{}", uuid::Uuid::new_v4().simple());
        let revision = format!("rev_{}", uuid::Uuid::new_v4().simple());
        let mut issued_offsets = HashSet::new();
        issued_offsets.insert(0);
        Self {
            comparison_id,
            revision,
            base,
            head_oid,
            fingerprint,
            kind,
            limited_reason,
            issued_offsets,
            pages: HashMap::new(),
            page_order: VecDeque::new(),
        }
    }

    fn cache_page(&mut self, offset: usize, page: CachedDiffPage) {
        if let Some(next_cursor) = &page.next_cursor
            && let Some((_, next_raw)) = next_cursor.rsplit_once(':')
            && let Ok(next_offset) = next_raw.parse::<usize>()
        {
            self.issued_offsets.insert(next_offset);
        }
        if !self.pages.contains_key(&offset) {
            self.page_order.push_back(offset);
        }
        self.pages.insert(offset, page);
    }
}

enum SliceJob {
    GitCurrent {
        base: String,
        items: Vec<CodeCollabV3GitChangeCandidate>,
        total_items: usize,
    },
    NonGitCurrent {
        items: Vec<NonGitCurrentDiffDescriptor>,
        total_items: usize,
    },
    Turn {
        turn_id: String,
        store_session: SessionId,
        items: Vec<TurnDiffFileDescriptor>,
        total_items: usize,
    },
}

fn slice_snapshot_for_offset(
    snap: &SnapshotEntry,
    offset: usize,
    limit: usize,
) -> Option<SliceJob> {
    let total = snap.item_count();
    if offset >= total && !(offset == 0 && total == 0) {
        return None;
    }
    slice_snapshot_for_offset_parts(&snap.kind, snap.base.as_deref(), offset, limit)
}

fn slice_snapshot_for_offset_parts(
    kind: &SnapshotKind,
    base: Option<&str>,
    offset: usize,
    limit: usize,
) -> Option<SliceJob> {
    match kind {
        SnapshotKind::GitCurrent { items } => {
            let base = base.unwrap_or("").to_string();
            if items.is_empty() {
                return (offset == 0).then(|| SliceJob::GitCurrent {
                    base,
                    items: Vec::new(),
                    total_items: 0,
                });
            }
            if offset >= items.len() {
                return None;
            }
            let end = offset.saturating_add(limit).min(items.len());
            Some(SliceJob::GitCurrent {
                base,
                items: items[offset..end].to_vec(),
                total_items: items.len(),
            })
        }
        SnapshotKind::NonGitCurrent { items } => {
            if items.is_empty() {
                return (offset == 0).then(|| SliceJob::NonGitCurrent {
                    items: Vec::new(),
                    total_items: 0,
                });
            }
            if offset >= items.len() {
                return None;
            }
            let end = offset.saturating_add(limit).min(items.len());
            Some(SliceJob::NonGitCurrent {
                items: items[offset..end].to_vec(),
                total_items: items.len(),
            })
        }
        SnapshotKind::Turn {
            turn_id,
            store_session,
            items,
        } => {
            if items.is_empty() {
                return (offset == 0).then(|| SliceJob::Turn {
                    turn_id: turn_id.clone(),
                    store_session: store_session.clone(),
                    items: Vec::new(),
                    total_items: 0,
                });
            }
            if offset >= items.len() {
                return None;
            }
            let end = offset.saturating_add(limit).min(items.len());
            Some(SliceJob::Turn {
                turn_id: turn_id.clone(),
                store_session: store_session.clone(),
                items: items[offset..end].to_vec(),
                total_items: items.len(),
            })
        }
    }
}

struct PageBuildInput<'a> {
    comparison_id: &'a str,
    revision: &'a str,
    base: Option<&'a str>,
    offset: usize,
    total_items: usize,
    hydrated: &'a [CodeCollabV3DiffEntry],
    prior_limited_reason: Option<&'a str>,
    budget: CodeCollabV3MessageBudget,
}

fn build_diff_page(
    input: PageBuildInput<'_>,
) -> Result<CachedDiffPage, Box<CodeCollabV3DiffResponse>> {
    let make_response = |entries: &[CodeCollabV3EntryOrTooLarge<CodeCollabV3DiffEntry>],
                         next_cursor: Option<String>,
                         limited_reason: Option<&str>| {
        let coverage = if limited_reason.is_some() {
            CodeCollabV3Coverage::Limited
        } else if next_cursor.is_some() {
            CodeCollabV3Coverage::Partial
        } else {
            CodeCollabV3Coverage::Complete
        };
        CodeCollabV3DiffResponse::Ok(CodeCollabV3DiffPage {
            status: CodeCollabV3OkStatus::Ok,
            revision: input.revision.to_string(),
            comparison_id: input.comparison_id.to_string(),
            base: input
                .base
                .map(|b| super::project_group::display_base(b).to_owned()),
            entries: entries.to_vec(),
            next_cursor,
            coverage,
            limited_reason: limited_reason.map(ToOwned::to_owned),
            consistency: CodeCollabV3Consistency::Snapshot,
            focus_detail: None,
        })
    };

    if input.hydrated.is_empty() {
        let empty_resp = make_response(&[], None, input.prior_limited_reason);
        if !input.budget.fits(&empty_resp) {
            return Err(Box::new(CodeCollabV3DiffResponse::error(
                CodeCollabV3ErrorCode::BudgetTooSmall,
            )));
        }
        return Ok(CachedDiffPage {
            entries: Vec::new(),
            next_cursor: None,
            coverage: if input.prior_limited_reason.is_some() {
                CodeCollabV3Coverage::Limited
            } else {
                CodeCollabV3Coverage::Complete
            },
            limited_reason: input.prior_limited_reason.map(ToOwned::to_owned),
            base: input
                .base
                .map(|b| super::project_group::display_base(b).to_owned()),
            revision: input.revision.to_string(),
            comparison_id: input.comparison_id.to_string(),
        });
    }

    let mut page_entries: Vec<CodeCollabV3EntryOrTooLarge<CodeCollabV3DiffEntry>> =
        Vec::with_capacity(input.hydrated.len());
    let mut final_next_cursor: Option<String> = None;
    let mut effective_limited_reason: Option<String> =
        input.prior_limited_reason.map(ToOwned::to_owned);

    for (idx, entry) in input.hydrated.iter().enumerate() {
        let next_offset = input.offset + idx + 1;
        let next_cursor = (next_offset < input.total_items)
            .then(|| format!("{}:{next_offset}", input.comparison_id));
        let path_ok = entry_paths_within_limit(entry);

        if path_ok {
            page_entries.push(CodeCollabV3EntryOrTooLarge::Entry(entry.clone()));
            let candidate = make_response(
                &page_entries,
                next_cursor.clone(),
                effective_limited_reason.as_deref(),
            );
            if input.budget.fits(&candidate) {
                final_next_cursor = next_cursor;
                continue;
            }
            page_entries.pop();
        }

        // If at least one item already fits on this page, stop before this item so it starts the next page.
        if !page_entries.is_empty() {
            let stop_offset = input.offset + idx;
            final_next_cursor = Some(format!("{}:{stop_offset}", input.comparison_id));
            break;
        }

        // First item on the page didn't fit: try stripping optional metadata (`add`, `del`, `version`).
        if path_ok {
            let stripped = CodeCollabV3DiffEntry {
                path: entry.path.clone(),
                previous_path: entry.previous_path.clone(),
                status: entry.status,
                add: None,
                del: None,
                version: None,
            };
            page_entries.push(CodeCollabV3EntryOrTooLarge::Entry(stripped));
            let candidate = make_response(
                &page_entries,
                next_cursor.clone(),
                effective_limited_reason.as_deref(),
            );
            if input.budget.fits(&candidate) {
                final_next_cursor = next_cursor;
                break;
            }
            page_entries.pop();
        }

        // Still too large (or path > 4096 UTF-8 bytes): emit bounded `item_too_large` placeholder,
        // mark generation as `limited`, and advance by 1 position.
        let placeholder = CodeCollabV3EntryOrTooLarge::TooLarge(CodeCollabV3ItemTooLarge::new(
            opaque_item_id(input.offset + idx, &entry.path),
        ));
        page_entries.push(placeholder);
        if effective_limited_reason.is_none() {
            effective_limited_reason = Some("item_too_large".to_string());
        }
        let candidate = make_response(
            &page_entries,
            next_cursor.clone(),
            effective_limited_reason.as_deref(),
        );
        if input.budget.fits(&candidate) {
            final_next_cursor = next_cursor;
            break;
        }
        return Err(Box::new(CodeCollabV3DiffResponse::error(
            CodeCollabV3ErrorCode::BudgetTooSmall,
        )));
    }

    let coverage = if effective_limited_reason.is_some() {
        CodeCollabV3Coverage::Limited
    } else if final_next_cursor.is_some() {
        CodeCollabV3Coverage::Partial
    } else {
        CodeCollabV3Coverage::Complete
    };

    Ok(CachedDiffPage {
        entries: page_entries,
        next_cursor: final_next_cursor,
        coverage,
        limited_reason: effective_limited_reason,
        base: input
            .base
            .map(|b| super::project_group::display_base(b).to_owned()),
        revision: input.revision.to_string(),
        comparison_id: input.comparison_id.to_string(),
    })
}

fn entry_paths_within_limit(entry: &CodeCollabV3DiffEntry) -> bool {
    is_safe_rel_path(&entry.path)
        && entry.path.len() <= CODE_COLLAB_V3_MAX_PATH_BYTES
        && entry
            .previous_path
            .as_ref()
            .is_none_or(|p| is_safe_rel_path(p) && p.len() <= CODE_COLLAB_V3_MAX_PATH_BYTES)
}

fn opaque_item_id(index: usize, path: &str) -> String {
    let digest = Sha256::digest(path.as_bytes());
    format!("d:{index}:{}", hex::encode(&digest[..8]))
}

fn hydrate_turn_slice(
    turn_id: &str,
    items: &[TurnDiffFileDescriptor],
    max_raw_bytes: usize,
) -> Vec<CodeCollabV3DiffEntry> {
    items
        .iter()
        .map(|item| {
            if !is_safe_rel_path(&item.relative_path) {
                return CodeCollabV3DiffEntry {
                    path: item.relative_path.clone(),
                    previous_path: None,
                    status: CodeCollabV3DiffEntryStatus::Unavailable,
                    add: None,
                    del: None,
                    version: None,
                };
            }
            let too_large = item
                .old_raw_bytes
                .is_some_and(|sz| sz > max_raw_bytes as u64)
                || item
                    .new_raw_bytes
                    .is_some_and(|sz| sz > max_raw_bytes as u64);
            if too_large {
                return CodeCollabV3DiffEntry {
                    path: item.relative_path.clone(),
                    previous_path: None,
                    status: CodeCollabV3DiffEntryStatus::TooLarge,
                    add: None,
                    del: None,
                    version: None,
                };
            }
            let old_key = item.old_hash_hex.as_deref().unwrap_or("missing");
            let new_key = item.new_hash_hex.as_deref().unwrap_or("missing");
            let version = hash_parts(&[turn_id, &item.relative_path, old_key, new_key]);
            CodeCollabV3DiffEntry {
                path: item.relative_path.clone(),
                previous_path: None,
                status: CodeCollabV3DiffEntryStatus::Ok,
                add: Some(item.additions),
                del: Some(item.deletions),
                version: Some(version),
            }
        })
        .collect()
}

fn decode_store_path_for_root(raw: &str, root_id: &str) -> Option<String> {
    if let Some(rest) = raw.strip_prefix(MEMBER_FILE_KEY_PREFIX) {
        let (encoded_root, rel) = rest.split_once('/')?;
        if encoded_root != root_id || !is_safe_rel_path(rel) {
            return None;
        }
        Some(rel.to_string())
    } else if root_id == "main" && is_safe_rel_path(raw) {
        Some(raw.to_string())
    } else {
        None
    }
}

fn filter_turn_descriptors_for_root(
    raw: Vec<TurnDiffFileDescriptor>,
    root_id: &str,
) -> Vec<TurnDiffFileDescriptor> {
    raw.into_iter()
        .filter_map(|mut item| {
            let rel = decode_store_path_for_root(&item.relative_path, root_id)?;
            item.relative_path = rel;
            Some(item)
        })
        .collect()
}

fn filter_non_git_descriptors_for_root(
    raw: Vec<NonGitCurrentDiffDescriptor>,
    root_id: &str,
) -> Vec<NonGitCurrentDiffDescriptor> {
    raw.into_iter()
        .filter_map(|mut item| {
            let rel = decode_store_path_for_root(&item.relative_path, root_id)?;
            item.relative_path = rel;
            Some(item)
        })
        .collect()
}

fn is_safe_rel_path(path: &str) -> bool {
    if path.is_empty()
        || path.bytes().any(|b| b.is_ascii_control())
        || path.split('/').any(|seg| matches!(seg, "" | "." | ".."))
        || path.contains('\0')
        || path.contains('\\')
        || path.starts_with('/')
        || path
            .replace('\\', "/")
            .split('/')
            .any(|seg| seg.eq_ignore_ascii_case(".git"))
    {
        return false;
    }
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return false;
    }
    Path::new(path)
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
}

fn fingerprint_git_list(
    base: &str,
    head: &str,
    items: &[CodeCollabV3GitChangeCandidate],
    limited_reason: Option<&str>,
) -> String {
    let mut h = Sha256::new();
    h.update(b"git:");
    h.update(base.as_bytes());
    h.update([0]);
    h.update(head.as_bytes());
    h.update([0]);
    if let Some(reason) = limited_reason {
        h.update(reason.as_bytes());
    }
    for item in items {
        h.update([0]);
        h.update(&item.raw_path);
        h.update([0]);
        if let Some(prev) = &item.raw_previous_path {
            h.update(prev);
        }
        h.update([0]);
        h.update(item.disk_version.as_bytes());
        h.update([0]);
        h.update(item.git_status.as_bytes());
        h.update([0]);
        h.update(item.old_mode.as_bytes());
        h.update([0]);
        h.update(item.new_mode.as_bytes());
        h.update([0]);
        h.update(item.old_oid.as_bytes());
        h.update([u8::from(item.is_untracked), u8::from(item.is_non_utf8)]);
    }
    hex::encode(&h.finalize()[..16])
}

fn fingerprint_non_git_list(items: &[NonGitCurrentDiffDescriptor], truncated: bool) -> String {
    let mut h = Sha256::new();
    h.update(b"nongit:");
    h.update([u8::from(truncated)]);
    for item in items {
        h.update([0]);
        h.update(item.relative_path.as_bytes());
        h.update([0]);
        if let Some(hash) = &item.old_hash_hex {
            h.update(hash.as_bytes());
        }
        h.update(item.old_raw_bytes.unwrap_or(u64::MAX).to_le_bytes());
    }
    hex::encode(&h.finalize()[..16])
}

fn fingerprint_turn_list(
    turn_id: &str,
    items: &[TurnDiffFileDescriptor],
    truncated: bool,
) -> String {
    let mut h = Sha256::new();
    h.update(b"turn:");
    h.update(turn_id.as_bytes());
    h.update([u8::from(truncated)]);
    for item in items {
        h.update([0]);
        h.update(item.relative_path.as_bytes());
        h.update([0]);
        if let Some(old_h) = &item.old_hash_hex {
            h.update(old_h.as_bytes());
        }
        h.update([0]);
        if let Some(new_h) = &item.new_hash_hex {
            h.update(new_h.as_bytes());
        }
        h.update(item.old_raw_bytes.unwrap_or(u64::MAX).to_le_bytes());
        h.update(item.new_raw_bytes.unwrap_or(u64::MAX).to_le_bytes());
        h.update(item.additions.to_le_bytes());
        h.update(item.deletions.to_le_bytes());
    }
    hex::encode(&h.finalize()[..16])
}

fn hash_parts(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for (idx, part) in parts.iter().enumerate() {
        if idx > 0 {
            hasher.update([0]);
        }
        hasher.update(part.as_bytes());
    }
    format!("v1:{}", hex::encode(&hasher.finalize()[..12]))
}

pub(super) fn base_source_key(source: &CodeCollabV3DiffSource) -> String {
    source_key(source)
}

fn source_key(source: &CodeCollabV3DiffSource) -> String {
    match source {
        CodeCollabV3DiffSource::Current { scope } => match scope {
            None => "current:default".to_string(),
            Some(CodeCollabAllChangesScope::Branch) => "current:branch".to_string(),
            Some(CodeCollabAllChangesScope::Uncommitted) => "current:uncommitted".to_string(),
        },
        CodeCollabV3DiffSource::Turn { turn_id } => format!("turn:{}", turn_id.trim()),
    }
}

fn turn_unavailable() -> CodeCollabV3DiffResponse {
    CodeCollabV3DiffResponse::error(CodeCollabV3ErrorCode::TurnUnavailable)
}

fn map_unavailable_reason(reason: CodeCollabDiffUnavailableReason) -> CodeCollabV3DiffResponse {
    let code = match reason {
        CodeCollabDiffUnavailableReason::TurnUnavailable => CodeCollabV3ErrorCode::TurnUnavailable,
        CodeCollabDiffUnavailableReason::NotAGitWorktree
        | CodeCollabDiffUnavailableReason::NoCommits
        | CodeCollabDiffUnavailableReason::BaseUnavailable
        | CodeCollabDiffUnavailableReason::TransientIo => CodeCollabV3ErrorCode::Unavailable,
    };
    CodeCollabV3DiffResponse::error(code)
}

#[cfg(test)]
#[path = "diff_list_v3/tests.rs"]
mod tests;
