use super::{ResolvedV3Session, RuntimeCodeCollabRpc};
use lody_app::{
    CODE_COLLAB_V3_CAPABILITY_GENERATION, CODE_COLLAB_V3_DEFAULT_LIMIT,
    CODE_COLLAB_V3_MAX_CANDIDATES_PER_STEP, CODE_COLLAB_V3_MAX_LIMIT, CODE_COLLAB_V3_MAX_TOKEN_LEN,
    CodeCollabV3CheckEntry, CodeCollabV3CheckEntryKind, CodeCollabV3CheckPage,
    CodeCollabV3Consistency, CodeCollabV3ContextRequest, CodeCollabV3ContextResponse,
    CodeCollabV3Coverage, CodeCollabV3DirPage, CodeCollabV3EntryOrTooLarge, CodeCollabV3ErrorCode,
    CodeCollabV3ItemTooLarge, CodeCollabV3MessageBudget, CodeCollabV3QueryKind,
    CodeCollabV3QueryRequest, CodeCollabV3QueryResponse, CodeCollabV3ScanError,
    CodeCollabV3SearchEntry, CodeCollabV3SearchOrder, CodeCollabV3SearchPage, PortResult,
};
use lody_ports::{CodeCollabV3DirScanner, CodeCollabV3OkStatus, CodeCollabV3SearchScanner};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use uuid::Uuid;

const BROWSE_V3_TTL_MS: i64 = 600_000;
const MAX_CACHED_PAGES: usize = 128;
const MAX_CHECK_SNAPSHOTS: usize = 64;
const MAX_RESIDENT_BYTES: usize = 32 * 1024 * 1024;
const MAX_GENERATIONS_PER_SESSION: usize = 16;
const SEARCH_RANK_PROFILE: &str = "path-v1";

fn new_token(prefix: &str) -> String {
    format!("{prefix}-{}", Uuid::new_v4().simple())
}

fn map_scan_error(err: CodeCollabV3ScanError) -> CodeCollabV3ErrorCode {
    match err {
        CodeCollabV3ScanError::InvalidRequest => CodeCollabV3ErrorCode::InvalidRequest,
        CodeCollabV3ScanError::PermissionDenied => CodeCollabV3ErrorCode::PermissionDenied,
        CodeCollabV3ScanError::Unavailable => CodeCollabV3ErrorCode::Unavailable,
        CodeCollabV3ScanError::Stale => CodeCollabV3ErrorCode::Stale,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct CursorBinding {
    principal_key: String,
    host_instance: String,
    capability_generation: u64,
    workspace_id: String,
    session_id: String,
    owner_session_id: String,
    root_id: String,
    resolved_root: PathBuf,
    query_signature: String,
}

impl CursorBinding {
    pub(super) fn from_resolved(
        resolved: &ResolvedV3Session,
        req: &CodeCollabV3QueryRequest,
    ) -> Self {
        let limit = req
            .common
            .limit
            .unwrap_or(CODE_COLLAB_V3_DEFAULT_LIMIT)
            .clamp(1, CODE_COLLAB_V3_MAX_LIMIT);
        let query_signature = match &req.kind {
            CodeCollabV3QueryKind::Dir { path } => json!(["dir", path, limit]).to_string(),
            CodeCollabV3QueryKind::Search { q } => json!(["search", q, limit]).to_string(),
            CodeCollabV3QueryKind::Check { paths } => json!(["check", paths, limit]).to_string(),
            CodeCollabV3QueryKind::File(params) => json!(["file", params.path]).to_string(),
        };
        Self {
            principal_key: resolved.principal_key.clone(),
            host_instance: req.common.host_instance.clone(),
            capability_generation: req.common.capability_generation,
            workspace_id: resolved.workspace_id.0.clone(),
            session_id: resolved.session_id.0.clone(),
            owner_session_id: resolved.owner_session_id.clone(),
            root_id: resolved.root_id.clone(),
            resolved_root: resolved.root.clone(),
            query_signature,
        }
    }
}

#[derive(Clone)]
enum CachedQueryPage {
    Dir(CodeCollabV3DirPage),
    Search(CodeCollabV3SearchPage),
    Check(CodeCollabV3CheckPage),
}

impl CachedQueryPage {
    fn into_response(self) -> CodeCollabV3QueryResponse {
        match self {
            Self::Dir(page) => CodeCollabV3QueryResponse::Dir(page),
            Self::Search(page) => CodeCollabV3QueryResponse::Search(page),
            Self::Check(page) => CodeCollabV3QueryResponse::Check(page),
        }
    }

    fn fits_budget(&self, budget: CodeCollabV3MessageBudget) -> bool {
        match self {
            Self::Dir(page) => budget.fits(page),
            Self::Search(page) => budget.fits(page),
            Self::Check(page) => budget.fits(page),
        }
    }

    fn approx_bytes(&self) -> usize {
        match self {
            Self::Dir(page) => serde_json::to_vec(page).map_or(256, |v| v.len()),
            Self::Search(page) => serde_json::to_vec(page).map_or(256, |v| v.len()),
            Self::Check(page) => serde_json::to_vec(page).map_or(256, |v| v.len()),
        }
    }
}

struct DirGeneration {
    revision: String,
    scanner: Box<dyn CodeCollabV3DirScanner>,
    dir_path: String,
    root: PathBuf,
    filter_remote_sensitive: bool,
    limited_reason: Option<String>,
    next_expected_cursor: Option<String>,
    stale: bool,
}

enum SearchGeneration {
    RankedSnapshot {
        revision: String,
        entries: Vec<CodeCollabV3SearchEntry>,
        offset: usize,
        limited_reason: Option<String>,
        next_expected_cursor: Option<String>,
    },
    DiscoveryLive {
        revision: String,
        scanner: Box<dyn CodeCollabV3SearchScanner>,
        pending_matches: VecDeque<CodeCollabV3SearchEntry>,
        scanner_exhausted: bool,
        limited_reason: Option<String>,
        next_expected_cursor: Option<String>,
    },
}

struct CheckGeneration {
    revision: String,
    kinds: Vec<CodeCollabV3CheckEntryKind>,
    offset: usize,
    limited_reason: Option<String>,
    next_expected_cursor: Option<String>,
}

enum CursorAction {
    Dir(Arc<Mutex<DirGeneration>>),
    Search(Arc<Mutex<SearchGeneration>>),
    Check(Arc<Mutex<CheckGeneration>>),
}

struct CursorSlot {
    generation_id: String,
    binding: CursorBinding,
    materialized: Option<CachedQueryPage>,
    action: CursorAction,
}

struct CursorMeta {
    generation_id: String,
    principal_key: String,
    workspace_id: String,
    session_id: String,
    owner_session_id: String,
    last_used_ms: i64,
    approx_bytes: usize,
}

struct CursorRegistryEntry {
    meta: CursorMeta,
    slot: Arc<Mutex<CursorSlot>>,
}

impl CursorRegistryEntry {
    fn new(
        generation_id: String,
        binding: CursorBinding,
        action: CursorAction,
        now_ms: i64,
    ) -> Self {
        let meta = CursorMeta {
            generation_id: generation_id.clone(),
            principal_key: binding.principal_key.clone(),
            workspace_id: binding.workspace_id.clone(),
            session_id: binding.session_id.clone(),
            owner_session_id: binding.owner_session_id.clone(),
            last_used_ms: now_ms,
            approx_bytes: 0,
        };
        let slot = Arc::new(Mutex::new(CursorSlot {
            generation_id,
            binding,
            materialized: None,
            action,
        }));
        Self { meta, slot }
    }
}

struct CheckRevisionSnapshot {
    binding: CursorBinding,
    kinds: Vec<CodeCollabV3CheckEntryKind>,
    first_page_next_cursor: Option<String>,
    created_at_ms: i64,
}

#[derive(Default)]
struct RegistryState {
    cursors: HashMap<String, CursorRegistryEntry>,
    cursor_order: VecDeque<String>,
    resident_bytes: usize,
    check_revisions: HashMap<String, CheckRevisionSnapshot>,
    check_revision_order: VecDeque<String>,
    cold_search_locks: HashMap<PathBuf, Arc<Mutex<()>>>,
}

impl RegistryState {
    fn remove_cursor(&mut self, token: &str) {
        if let Some(removed) = self.cursors.remove(token) {
            self.resident_bytes = self
                .resident_bytes
                .saturating_sub(removed.meta.approx_bytes);
        }
    }

    fn purge_expired(&mut self, now_ms: i64) {
        while let Some(front) = self.cursor_order.front().cloned() {
            let expired = self
                .cursors
                .get(&front)
                .is_none_or(|entry| now_ms - entry.meta.last_used_ms >= BROWSE_V3_TTL_MS);
            if !expired {
                break;
            }
            self.cursor_order.pop_front();
            self.remove_cursor(&front);
        }
        while let Some(front) = self.check_revision_order.front().cloned() {
            let expired = self
                .check_revisions
                .get(&front)
                .is_none_or(|snap| now_ms - snap.created_at_ms >= BROWSE_V3_TTL_MS);
            if !expired {
                break;
            }
            self.check_revision_order.pop_front();
            self.check_revisions.remove(&front);
        }
    }

    fn enforce_quotas(&mut self) {
        while self.cursors.len() > MAX_CACHED_PAGES || self.resident_bytes > MAX_RESIDENT_BYTES {
            let Some(oldest) = self.cursor_order.pop_front() else {
                break;
            };
            self.remove_cursor(&oldest);
        }
        while self.check_revisions.len() > MAX_CHECK_SNAPSHOTS {
            let Some(oldest) = self.check_revision_order.pop_front() else {
                break;
            };
            self.check_revisions.remove(&oldest);
        }
    }

    fn enforce_session_cap(&mut self, workspace_id: &str, session_id: &str) {
        let mut session_cursors: Vec<(i64, String)> = self
            .cursors
            .iter()
            .filter(|(_, entry)| {
                entry.meta.workspace_id == workspace_id && entry.meta.session_id == session_id
            })
            .map(|(token, entry)| (entry.meta.last_used_ms, token.clone()))
            .collect();
        if session_cursors.len() <= MAX_GENERATIONS_PER_SESSION {
            return;
        }
        session_cursors.sort_by_key(|(ts, _)| *ts);
        let to_evict = session_cursors.len() - MAX_GENERATIONS_PER_SESSION;
        for (_, token) in session_cursors.into_iter().take(to_evict) {
            self.remove_cursor(&token);
        }
    }

    fn insert_cursor(&mut self, token: String, entry: CursorRegistryEntry) {
        let approx = entry.meta.approx_bytes;
        let ws = entry.meta.workspace_id.clone();
        let sid = entry.meta.session_id.clone();
        self.resident_bytes = self.resident_bytes.saturating_add(approx);
        self.cursor_order.push_back(token.clone());
        self.cursors.insert(token, entry);
        self.enforce_session_cap(&ws, &sid);
        self.enforce_quotas();
    }

    fn commit_cursor_page(
        &mut self,
        cur_token: &str,
        cur_approx_bytes: usize,
        now_ms: i64,
        next_entry: Option<(String, CursorRegistryEntry)>,
    ) -> bool {
        let Some(cur_entry) = self.cursors.get_mut(cur_token) else {
            return false;
        };
        let prev_bytes = cur_entry.meta.approx_bytes;
        cur_entry.meta.approx_bytes = cur_approx_bytes;
        cur_entry.meta.last_used_ms = now_ms;
        self.resident_bytes = self
            .resident_bytes
            .saturating_sub(prev_bytes)
            .saturating_add(cur_approx_bytes);
        if let Some((next_tok, entry)) = next_entry {
            self.insert_cursor(next_tok, entry);
        } else {
            self.enforce_quotas();
        }
        true
    }

    fn insert_check_revision(&mut self, revision: String, snap: CheckRevisionSnapshot) {
        self.check_revision_order.push_back(revision.clone());
        self.check_revisions.insert(revision, snap);
        self.enforce_quotas();
    }

    fn cold_search_lock(&mut self, canonical_root: PathBuf) -> Arc<Mutex<()>> {
        if self.cold_search_locks.len() > 256 {
            self.cold_search_locks
                .retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        Arc::clone(
            self.cold_search_locks
                .entry(canonical_root)
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    fn purge_session(&mut self, workspace_id: &str, session_id: &str) {
        let tokens_to_remove: Vec<String> = self
            .cursors
            .iter()
            .filter(|(_, entry)| {
                entry.meta.workspace_id == workspace_id
                    && (entry.meta.session_id == session_id
                        || entry.meta.owner_session_id == session_id)
            })
            .map(|(token, _)| token.clone())
            .collect();
        for token in tokens_to_remove {
            self.remove_cursor(&token);
        }
        self.check_revisions.retain(|_, snap| {
            !(snap.binding.workspace_id == workspace_id
                && (snap.binding.session_id == session_id
                    || snap.binding.owner_session_id == session_id))
        });
    }

    fn purge_principal(&mut self, workspace_id: &str, session_id: &str, principal_key: &str) {
        let tokens_to_remove: Vec<String> = self
            .cursors
            .iter()
            .filter(|(_, entry)| {
                entry.meta.workspace_id == workspace_id
                    && entry.meta.principal_key == principal_key
                    && (entry.meta.session_id == session_id
                        || entry.meta.owner_session_id == session_id)
            })
            .map(|(token, _)| token.clone())
            .collect();
        for token in tokens_to_remove {
            self.remove_cursor(&token);
        }
        self.check_revisions.retain(|_, snap| {
            !(snap.binding.workspace_id == workspace_id
                && snap.binding.principal_key == principal_key
                && (snap.binding.session_id == session_id
                    || snap.binding.owner_session_id == session_id))
        });
    }
}

/// Bounded per-runtime state for `code-collab/v3-query` cursors, snapshots, and cold scans.
#[derive(Default)]
pub(crate) struct BrowseV3Registry {
    state: Mutex<RegistryState>,
}

impl BrowseV3Registry {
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

    fn get_cursor(&self, token: &str, now_ms: i64) -> Option<Arc<Mutex<CursorSlot>>> {
        let mut state = self.state.lock();
        state.purge_expired(now_ms);
        let entry = state.cursors.get_mut(token)?;
        if now_ms - entry.meta.last_used_ms < BROWSE_V3_TTL_MS {
            entry.meta.last_used_ms = now_ms;
            Some(Arc::clone(&entry.slot))
        } else {
            state.remove_cursor(token);
            None
        }
    }

    fn invalidate_generation(&self, generation_id: &str) {
        let mut state = self.state.lock();
        let tokens: Vec<String> = state
            .cursors
            .iter()
            .filter(|(_, entry)| entry.meta.generation_id == generation_id)
            .map(|(k, _)| k.clone())
            .collect();
        for token in tokens {
            state.remove_cursor(&token);
        }
    }
}

struct PageBudgetSpec<'a> {
    has_more_after_items: bool,
    prior_limited_reason: Option<&'a str>,
    next_cursor_token: &'a str,
    budget: CodeCollabV3MessageBudget,
}

/// Builds a page of entries that strictly fits within `budget`.
///
/// If even the first item alone exceeds `budget`, emits a single bounded `item_too_large`
/// placeholder, advances by 1 item, and marks `coverage = limited`.
fn build_budgeted_page<T, E, P>(
    items: &[T],
    spec: PageBudgetSpec<'_>,
    make_entry: impl Fn(&T) -> E,
    make_too_large: impl Fn(&T) -> E,
    build_page: impl Fn(Vec<E>, Option<String>, CodeCollabV3Coverage, Option<String>) -> P,
) -> Result<(P, usize, Option<String>), CodeCollabV3ErrorCode>
where
    P: Serialize,
{
    let PageBudgetSpec {
        has_more_after_items,
        prior_limited_reason,
        next_cursor_token,
        budget,
    } = spec;
    let coverage_for = |has_more: bool, reason: Option<&str>| -> CodeCollabV3Coverage {
        if reason.is_some() {
            CodeCollabV3Coverage::Limited
        } else if has_more {
            CodeCollabV3Coverage::Partial
        } else {
            CodeCollabV3Coverage::Complete
        }
    };

    if items.is_empty() {
        let cursor = has_more_after_items.then(|| next_cursor_token.to_string());
        let cov = coverage_for(has_more_after_items, prior_limited_reason);
        let page = build_page(
            Vec::new(),
            cursor,
            cov,
            prior_limited_reason.map(str::to_owned),
        );
        return if budget.fits(&page) {
            Ok((page, 0, prior_limited_reason.map(str::to_owned)))
        } else {
            Err(CodeCollabV3ErrorCode::BudgetTooSmall)
        };
    }

    let full_entries: Vec<E> = items.iter().map(&make_entry).collect();
    let full_cursor = has_more_after_items.then(|| next_cursor_token.to_string());
    let full_cov = coverage_for(has_more_after_items, prior_limited_reason);
    let full_page = build_page(
        full_entries,
        full_cursor,
        full_cov,
        prior_limited_reason.map(str::to_owned),
    );
    if budget.fits(&full_page) {
        return Ok((
            full_page,
            items.len(),
            prior_limited_reason.map(str::to_owned),
        ));
    }

    // Binary-search the largest non-empty prefix that fits when `nextCursor` is present.
    let mut lo = 1usize;
    let mut hi = items.len();
    let mut best_fit: Option<(P, usize)> = None;
    while lo <= hi {
        let mid = lo + (hi - lo) / 2;
        let has_more = mid < items.len() || has_more_after_items;
        let cursor = has_more.then(|| next_cursor_token.to_string());
        let cov = coverage_for(has_more, prior_limited_reason);
        let candidate_entries: Vec<E> = items[..mid].iter().map(&make_entry).collect();
        let candidate = build_page(
            candidate_entries,
            cursor,
            cov,
            prior_limited_reason.map(str::to_owned),
        );
        if budget.fits(&candidate) {
            best_fit = Some((candidate, mid));
            lo = mid + 1;
        } else if mid == 1 {
            break;
        } else {
            hi = mid - 1;
        }
    }

    if let Some((page, consumed)) = best_fit {
        return Ok((page, consumed, prior_limited_reason.map(str::to_owned)));
    }

    // Even a single item does not fit: emit one `item_too_large` placeholder and advance 1 position.
    let has_more = items.len() > 1 || has_more_after_items;
    let reason = prior_limited_reason.unwrap_or("item_too_large").to_string();
    let cursor = has_more.then(|| next_cursor_token.to_string());
    let placeholder = build_page(
        vec![make_too_large(&items[0])],
        cursor,
        CodeCollabV3Coverage::Limited,
        Some(reason.clone()),
    );
    if budget.fits(&placeholder) {
        Ok((placeholder, 1, Some(reason)))
    } else {
        Err(CodeCollabV3ErrorCode::BudgetTooSmall)
    }
}

fn bounded_item_id(prefix: &str, raw: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = hex::encode(Sha256::digest(raw.as_bytes()));
    let id = format!("{prefix}-{}", &digest[..16]);
    debug_assert!(id.len() <= CODE_COLLAB_V3_MAX_TOKEN_LEN);
    id
}

fn merge_reason(prior: Option<&str>, new_reason: Option<&str>) -> Option<String> {
    prior.or(new_reason).map(str::to_owned)
}

impl RuntimeCodeCollabRpc {
    pub(crate) fn v3_context_impl(
        &self,
        ctx: lody_app::CodeCollabCallContext<'_>,
        req: &CodeCollabV3ContextRequest,
    ) -> PortResult<CodeCollabV3ContextResponse> {
        if let Err(code) = self.authorize_v3_context(ctx, &req.session_id)? {
            return Ok(CodeCollabV3ContextResponse::error(code));
        }
        if self.files().is_err() {
            return Ok(CodeCollabV3ContextResponse::error(
                CodeCollabV3ErrorCode::Unavailable,
            ));
        }
        Ok(CodeCollabV3ContextResponse::ok(
            self.host_instance(),
            CODE_COLLAB_V3_CAPABILITY_GENERATION,
            self.v3_local_capabilities(),
        ))
    }

    pub(crate) fn v3_query_impl(
        &self,
        ctx: lody_app::CodeCollabCallContext<'_>,
        req: &CodeCollabV3QueryRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        let resolved = match self.authorize_and_resolve_v3(
            ctx,
            &req.common.session_id,
            &req.common.root_id,
            &req.common.host_instance,
            req.common.capability_generation,
        )? {
            Ok(resolved) => resolved,
            Err(code) => {
                return Ok(CodeCollabV3QueryResponse::Error(
                    self.v3_error_for_caller(ctx.caller, code),
                ));
            }
        };

        if let CodeCollabV3QueryKind::File(params) = &req.kind {
            return self.execute_v3_query_file(
                ctx.caller,
                &resolved,
                &req.common.host_instance,
                req.common.capability_generation,
                params,
                budget,
            );
        }

        self.execute_resolved_v3_query(&resolved, req, budget)
    }

    pub(crate) fn v3_streams_query_impl(
        &self,
        caller: &lody_app::CodeCollabV3VerifiedStreamsCaller,
        req: &CodeCollabV3QueryRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        let resolved = match self.authorize_and_resolve_v3_streams(
            caller,
            &req.common.session_id,
            &req.common.root_id,
            &req.common.host_instance,
            req.common.capability_generation,
        )? {
            Ok(resolved) => resolved,
            Err(CodeCollabV3ErrorCode::ContextMismatch) => {
                return Ok(CodeCollabV3QueryResponse::Error(
                    lody_app::CodeCollabV3ErrorResponse::context_mismatch(
                        self.host_instance(),
                        CODE_COLLAB_V3_CAPABILITY_GENERATION,
                        lody_app::CodeCollabV3Capabilities::streams_read_only(),
                    ),
                ));
            }
            Err(code) => return Ok(CodeCollabV3QueryResponse::error(code)),
        };

        if let CodeCollabV3QueryKind::File(params) = &req.kind {
            return self.execute_v3_streams_query_file(
                caller,
                &resolved,
                &req.common.host_instance,
                req.common.capability_generation,
                params,
                budget,
            );
        }
        self.execute_resolved_v3_query(&resolved, req, budget)
    }

    fn execute_resolved_v3_query(
        &self,
        resolved: &ResolvedV3Session,
        req: &CodeCollabV3QueryRequest,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        let limit = req
            .common
            .limit
            .unwrap_or(CODE_COLLAB_V3_DEFAULT_LIMIT)
            .clamp(1, CODE_COLLAB_V3_MAX_LIMIT);
        let binding = CursorBinding::from_resolved(resolved, req);

        if let Some(cursor) = req.common.cursor.as_deref() {
            return self.execute_v3_cursor_query(resolved, &binding, cursor, limit, budget);
        }

        match &req.kind {
            CodeCollabV3QueryKind::Dir { path } => {
                self.execute_v3_dir_first_page(resolved, binding, path, limit, budget)
            }
            CodeCollabV3QueryKind::Search { q } => {
                self.execute_v3_search_first_page(resolved, binding, q, limit, budget)
            }
            CodeCollabV3QueryKind::Check { paths } => self.execute_v3_check_first_page(
                resolved,
                binding,
                paths,
                limit,
                req.common.if_revision.as_deref(),
                budget,
            ),
            CodeCollabV3QueryKind::File(_) => {
                lody_telemetry::tracing::error!("file query reached non-file v3 handler");
                Err(lody_ports::PortError::new(
                    lody_ports::PortErrorKind::Internal,
                    "unexpected_v3_file_query",
                ))
            }
        }
    }

    pub(super) fn execute_v3_cursor_query(
        &self,
        resolved: &ResolvedV3Session,
        binding: &CursorBinding,
        cursor: &str,
        limit: usize,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        enum CursorExecOutcome {
            CachedReplay(CachedQueryPage),
            InvalidatedStale(String),
            MismatchedBinding,
            ErrorAfterSlot {
                code: CodeCollabV3ErrorCode,
                invalidate_gen: Option<String>,
            },
            Committed {
                resp: CodeCollabV3QueryResponse,
                committed_in_registry: bool,
                generation_id: String,
            },
        }

        let now_ms = self.runtime.deps.clock.now_epoch_ms().as_i64();
        let Some(slot_arc) = self
            .runtime
            .code_collab_v3_browse
            .get_cursor(cursor, now_ms)
        else {
            return Ok(CodeCollabV3QueryResponse::error(
                CodeCollabV3ErrorCode::Stale,
            ));
        };

        // Hold `slot` strictly for generation advancement + leaf `state.lock()` registration.
        // Drop all mutexes before calling `reverify_v3_access` (which may call `purge_session`).
        let exec = {
            let mut slot = slot_arc.lock();
            if &slot.binding != binding {
                let same_caller_root_rebound = slot.binding.principal_key == binding.principal_key
                    && slot.binding.host_instance == binding.host_instance
                    && slot.binding.capability_generation == binding.capability_generation
                    && slot.binding.workspace_id == binding.workspace_id
                    && slot.binding.session_id == binding.session_id
                    && slot.binding.owner_session_id == binding.owner_session_id
                    && slot.binding.root_id == binding.root_id
                    && slot.binding.resolved_root != binding.resolved_root;
                if same_caller_root_rebound {
                    CursorExecOutcome::InvalidatedStale(slot.generation_id.clone())
                } else {
                    CursorExecOutcome::MismatchedBinding
                }
            } else if let Some(cached) = &slot.materialized {
                let dir_stale = match &slot.action {
                    CursorAction::Dir(dir_gen) => {
                        let dir = dir_gen.lock();
                        dir.stale || dir.scanner.verify_unchanged().is_err()
                    }
                    CursorAction::Search(_) | CursorAction::Check(_) => false,
                };
                if dir_stale {
                    CursorExecOutcome::InvalidatedStale(slot.generation_id.clone())
                } else {
                    CursorExecOutcome::CachedReplay(cached.clone())
                }
            } else {
                let generation_id = slot.generation_id.clone();
                let next_cursor_candidate = new_token("cur");
                let outcome = match &slot.action {
                    CursorAction::Dir(dir_gen_arc) => {
                        let mut dir = dir_gen_arc.lock();
                        if dir.stale || dir.next_expected_cursor.as_deref() != Some(cursor) {
                            Err(CodeCollabV3ErrorCode::Stale)
                        } else {
                            match self.advance_dir_generation(
                                &mut dir,
                                limit,
                                &next_cursor_candidate,
                                budget,
                                None,
                            ) {
                                Ok(page) => Ok((
                                    CachedQueryPage::Dir(page),
                                    dir.next_expected_cursor.clone(),
                                )),
                                Err(code) => {
                                    if code == CodeCollabV3ErrorCode::Stale {
                                        dir.stale = true;
                                    }
                                    Err(code)
                                }
                            }
                        }
                    }
                    CursorAction::Search(search_gen_arc) => {
                        let mut search = search_gen_arc.lock();
                        match &mut *search {
                            SearchGeneration::RankedSnapshot {
                                revision,
                                entries,
                                offset,
                                limited_reason,
                                next_expected_cursor,
                            } => {
                                if next_expected_cursor.as_deref() != Some(cursor) {
                                    Err(CodeCollabV3ErrorCode::Stale)
                                } else {
                                    match slice_search_snapshot(
                                        revision,
                                        entries,
                                        *offset,
                                        limit,
                                        limited_reason.as_deref(),
                                        &next_cursor_candidate,
                                        budget,
                                    ) {
                                        Ok((page, consumed, next_reason)) => {
                                            *offset += consumed;
                                            *limited_reason = next_reason;
                                            *next_expected_cursor = page.next_cursor.clone();
                                            Ok((
                                                CachedQueryPage::Search(page),
                                                next_expected_cursor.clone(),
                                            ))
                                        }
                                        Err(code) => Err(code),
                                    }
                                }
                            }
                            SearchGeneration::DiscoveryLive {
                                revision,
                                scanner,
                                pending_matches,
                                scanner_exhausted,
                                limited_reason,
                                next_expected_cursor,
                            } => {
                                if next_expected_cursor.as_deref() != Some(cursor) {
                                    Err(CodeCollabV3ErrorCode::Stale)
                                } else {
                                    match self.advance_discovery_search(
                                        &resolved.root,
                                        resolved.is_remote,
                                        revision,
                                        scanner.as_mut(),
                                        pending_matches,
                                        scanner_exhausted,
                                        limited_reason,
                                        limit,
                                        &next_cursor_candidate,
                                        budget,
                                    ) {
                                        Ok(page) => {
                                            *next_expected_cursor = page.next_cursor.clone();
                                            Ok((
                                                CachedQueryPage::Search(page),
                                                next_expected_cursor.clone(),
                                            ))
                                        }
                                        Err(code) => Err(code),
                                    }
                                }
                            }
                        }
                    }
                    CursorAction::Check(check_gen_arc) => {
                        let mut check = check_gen_arc.lock();
                        if check.next_expected_cursor.as_deref() != Some(cursor) {
                            Err(CodeCollabV3ErrorCode::Stale)
                        } else {
                            match slice_check_snapshot(
                                &check.revision,
                                &check.kinds,
                                check.offset,
                                limit,
                                check.limited_reason.as_deref(),
                                &next_cursor_candidate,
                                budget,
                            ) {
                                Ok((page, consumed, next_reason)) => {
                                    check.offset += consumed;
                                    check.limited_reason = next_reason;
                                    check.next_expected_cursor = page.next_cursor.clone();
                                    Ok((
                                        CachedQueryPage::Check(page),
                                        check.next_expected_cursor.clone(),
                                    ))
                                }
                                Err(code) => Err(code),
                            }
                        }
                    }
                };

                match outcome {
                    Ok((page, next_cursor)) => {
                        let approx = page.approx_bytes();
                        let resp = page.into_response();
                        slot.materialized = page_clone(&resp);
                        let action_clone = match &slot.action {
                            CursorAction::Dir(a) => CursorAction::Dir(Arc::clone(a)),
                            CursorAction::Search(a) => CursorAction::Search(Arc::clone(a)),
                            CursorAction::Check(a) => CursorAction::Check(Arc::clone(a)),
                        };
                        let binding_clone = slot.binding.clone();
                        let next_entry = next_cursor.map(|next_tok| {
                            (
                                next_tok,
                                CursorRegistryEntry::new(
                                    generation_id.clone(),
                                    binding_clone,
                                    action_clone,
                                    now_ms,
                                ),
                            )
                        });
                        let committed_in_registry = self
                            .runtime
                            .code_collab_v3_browse
                            .state
                            .lock()
                            .commit_cursor_page(cursor, approx, now_ms, next_entry);
                        CursorExecOutcome::Committed {
                            resp,
                            committed_in_registry,
                            generation_id,
                        }
                    }
                    Err(code) => CursorExecOutcome::ErrorAfterSlot {
                        invalidate_gen: (code == CodeCollabV3ErrorCode::Stale)
                            .then_some(generation_id),
                        code,
                    },
                }
            }
        };

        match exec {
            CursorExecOutcome::MismatchedBinding => Ok(CodeCollabV3QueryResponse::error(
                CodeCollabV3ErrorCode::Stale,
            )),
            CursorExecOutcome::InvalidatedStale(gen_id) => {
                self.runtime
                    .code_collab_v3_browse
                    .invalidate_generation(&gen_id);
                if let Err(auth_code) = self.reverify_v3_access(resolved)? {
                    return Ok(CodeCollabV3QueryResponse::error(auth_code));
                }
                Ok(CodeCollabV3QueryResponse::error(
                    CodeCollabV3ErrorCode::Stale,
                ))
            }
            CursorExecOutcome::CachedReplay(cached) => {
                if let Err(auth_code) = self.reverify_v3_access(resolved)? {
                    return Ok(CodeCollabV3QueryResponse::error(auth_code));
                }
                if !cached.fits_budget(budget) {
                    return Ok(CodeCollabV3QueryResponse::error(
                        CodeCollabV3ErrorCode::Stale,
                    ));
                }
                Ok(cached.into_response())
            }
            CursorExecOutcome::ErrorAfterSlot {
                code,
                invalidate_gen,
            } => {
                if let Some(gen_id) = invalidate_gen {
                    self.runtime
                        .code_collab_v3_browse
                        .invalidate_generation(&gen_id);
                }
                if let Err(auth_code) = self.reverify_v3_access(resolved)? {
                    return Ok(CodeCollabV3QueryResponse::error(auth_code));
                }
                Ok(CodeCollabV3QueryResponse::error(code))
            }
            CursorExecOutcome::Committed {
                resp,
                committed_in_registry,
                generation_id,
            } => {
                if let Err(auth_code) = self.reverify_v3_access(resolved)? {
                    self.runtime
                        .code_collab_v3_browse
                        .invalidate_generation(&generation_id);
                    return Ok(CodeCollabV3QueryResponse::error(auth_code));
                }
                if !committed_in_registry {
                    return Ok(CodeCollabV3QueryResponse::error(
                        CodeCollabV3ErrorCode::Stale,
                    ));
                }
                Ok(resp)
            }
        }
    }

    fn execute_v3_dir_first_page(
        &self,
        resolved: &ResolvedV3Session,
        binding: CursorBinding,
        path: &str,
        limit: usize,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        let pre_built_sensitive = resolved.is_remote.then(|| {
            super::remote_sensitive_path::RemoteSensitiveMatcher::for_root(&resolved.root)
        });
        if let Some(ref sensitive) = pre_built_sensitive
            && sensitive.is_sensitive_rel(&resolved.root, path)
        {
            return Ok(CodeCollabV3QueryResponse::error(
                CodeCollabV3ErrorCode::PermissionDenied,
            ));
        }
        let Ok(files) = self.files() else {
            return Ok(CodeCollabV3QueryResponse::error(
                CodeCollabV3ErrorCode::Unavailable,
            ));
        };
        let scanner = match files.v3_open_dir_scanner(&resolved.root, path) {
            Ok(scanner) => scanner,
            Err(err) => return Ok(CodeCollabV3QueryResponse::error(map_scan_error(err))),
        };
        let revision = new_token("rev");
        let generation_id = new_token("gen");
        let mut dir_gen = DirGeneration {
            revision,
            scanner,
            dir_path: path.to_string(),
            root: resolved.root.clone(),
            filter_remote_sensitive: resolved.is_remote,
            limited_reason: None,
            next_expected_cursor: None,
            stale: false,
        };
        let next_cursor_token = new_token("cur");
        let page = match self.advance_dir_generation(
            &mut dir_gen,
            limit,
            &next_cursor_token,
            budget,
            pre_built_sensitive.as_ref(),
        ) {
            Ok(page) => page,
            Err(code) => return Ok(CodeCollabV3QueryResponse::error(code)),
        };

        if let Err(code) = self.reverify_v3_access(resolved)? {
            return Ok(CodeCollabV3QueryResponse::error(code));
        }

        if let Some(next_tok) = page.next_cursor.clone() {
            let now_ms = self.runtime.deps.clock.now_epoch_ms().as_i64();
            let dir_arc = Arc::new(Mutex::new(dir_gen));
            let entry = CursorRegistryEntry::new(
                generation_id,
                binding,
                CursorAction::Dir(dir_arc),
                now_ms,
            );
            self.runtime
                .code_collab_v3_browse
                .state
                .lock()
                .insert_cursor(next_tok, entry);
        }

        Ok(CodeCollabV3QueryResponse::Dir(page))
    }

    fn advance_dir_generation(
        &self,
        dir: &mut DirGeneration,
        limit: usize,
        next_cursor_token: &str,
        budget: CodeCollabV3MessageBudget,
        pre_built_sensitive: Option<&super::remote_sensitive_path::RemoteSensitiveMatcher>,
    ) -> Result<CodeCollabV3DirPage, CodeCollabV3ErrorCode> {
        let mut batch = dir
            .scanner
            .next_batch(limit, CODE_COLLAB_V3_MAX_CANDIDATES_PER_STEP)
            .map_err(map_scan_error)?;
        if dir.filter_remote_sensitive {
            let owned;
            let sensitive = match pre_built_sensitive {
                Some(m) => m,
                None => {
                    owned =
                        super::remote_sensitive_path::RemoteSensitiveMatcher::for_root(&dir.root);
                    &owned
                }
            };
            batch.entries.retain(|entry| {
                let rel = if dir.dir_path.is_empty() {
                    entry.name.clone()
                } else {
                    format!("{}/{}", dir.dir_path, entry.name)
                };
                !sensitive.is_sensitive_rel(&dir.root, &rel)
            });
        }
        let merged_reason = merge_reason(dir.limited_reason.as_deref(), batch.limited_reason);
        let has_more_after_batch = !batch.exhausted;
        let revision = dir.revision.clone();

        let (page, consumed, final_reason) = build_budgeted_page(
            &batch.entries,
            PageBudgetSpec {
                has_more_after_items: has_more_after_batch,
                prior_limited_reason: merged_reason.as_deref(),
                next_cursor_token,
                budget,
            },
            |e| CodeCollabV3EntryOrTooLarge::Entry(e.clone()),
            |e| {
                CodeCollabV3EntryOrTooLarge::TooLarge(CodeCollabV3ItemTooLarge::new(
                    bounded_item_id("dir", &e.name),
                ))
            },
            |entries, next_cursor, coverage, limited_reason| CodeCollabV3DirPage {
                status: CodeCollabV3OkStatus::Ok,
                revision: revision.clone(),
                entries,
                next_cursor,
                coverage,
                limited_reason,
                consistency: CodeCollabV3Consistency::Live,
            },
        )?;

        if consumed < batch.entries.len() {
            dir.scanner.push_front(batch.entries[consumed..].to_vec());
        }
        dir.limited_reason = final_reason;
        dir.next_expected_cursor = page.next_cursor.clone();
        Ok(page)
    }

    fn execute_v3_search_first_page(
        &self,
        resolved: &ResolvedV3Session,
        binding: CursorBinding,
        query: &str,
        limit: usize,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        let Ok(files) = self.files() else {
            return Ok(CodeCollabV3QueryResponse::error(
                CodeCollabV3ErrorCode::Unavailable,
            ));
        };
        let cold_lock = self
            .runtime
            .code_collab_v3_browse
            .state
            .lock()
            .cold_search_lock(resolved.root.clone());
        let Some(cold_guard) = cold_lock.try_lock() else {
            return Ok(CodeCollabV3QueryResponse::error(
                CodeCollabV3ErrorCode::Busy,
            ));
        };

        let mut scanner = match files.v3_open_search_scanner(&resolved.root, query) {
            Ok(scanner) => scanner,
            Err(err) => return Ok(CodeCollabV3QueryResponse::error(map_scan_error(err))),
        };
        let mut batch = match scanner.next_batch(CODE_COLLAB_V3_MAX_CANDIDATES_PER_STEP) {
            Ok(batch) => batch,
            Err(err) => return Ok(CodeCollabV3QueryResponse::error(map_scan_error(err))),
        };
        if resolved.is_remote {
            let sensitive =
                super::remote_sensitive_path::RemoteSensitiveMatcher::for_root(&resolved.root);
            batch
                .matches
                .retain(|m| !sensitive.is_sensitive_rel(&resolved.root, &m.path));
        }
        drop(cold_guard);

        if let Err(code) = self.reverify_v3_access(resolved)? {
            return Ok(CodeCollabV3QueryResponse::error(code));
        }

        let revision = new_token("rev");
        let generation_id = new_token("gen");
        let next_cursor_token = new_token("cur");
        let now_ms = self.runtime.deps.clock.now_epoch_ms().as_i64();

        if batch.exhausted {
            batch.matches.sort_by(|a, b| {
                b.score
                    .cmp(&a.score)
                    .then_with(|| a.path.as_bytes().cmp(b.path.as_bytes()))
            });
            let (page, consumed, next_reason) = match slice_search_snapshot(
                &revision,
                &batch.matches,
                0,
                limit,
                batch.limited_reason,
                &next_cursor_token,
                budget,
            ) {
                Ok(res) => res,
                Err(code) => return Ok(CodeCollabV3QueryResponse::error(code)),
            };
            if let Some(next_tok) = page.next_cursor.clone() {
                let gen_arc = Arc::new(Mutex::new(SearchGeneration::RankedSnapshot {
                    revision,
                    entries: batch.matches,
                    offset: consumed,
                    limited_reason: next_reason,
                    next_expected_cursor: Some(next_tok.clone()),
                }));
                let entry = CursorRegistryEntry::new(
                    generation_id,
                    binding,
                    CursorAction::Search(gen_arc),
                    now_ms,
                );
                self.runtime
                    .code_collab_v3_browse
                    .state
                    .lock()
                    .insert_cursor(next_tok, entry);
            }
            return Ok(CodeCollabV3QueryResponse::Search(page));
        }

        let mut pending: VecDeque<CodeCollabV3SearchEntry> = batch.matches.into();
        let mut limited_reason = batch.limited_reason.map(str::to_owned);
        let take_count = limit.min(pending.len());
        let slice: Vec<CodeCollabV3SearchEntry> = pending.drain(..take_count).collect();
        let has_more = true;
        let (page, consumed, next_reason) = match build_budgeted_page(
            &slice,
            PageBudgetSpec {
                has_more_after_items: has_more,
                prior_limited_reason: limited_reason.as_deref(),
                next_cursor_token: &next_cursor_token,
                budget,
            },
            |e| CodeCollabV3EntryOrTooLarge::Entry(e.clone()),
            |e| {
                CodeCollabV3EntryOrTooLarge::TooLarge(CodeCollabV3ItemTooLarge::new(
                    bounded_item_id("search", &e.path),
                ))
            },
            |entries, next_cursor, coverage, lr| CodeCollabV3SearchPage {
                status: CodeCollabV3OkStatus::Ok,
                revision: revision.clone(),
                order: CodeCollabV3SearchOrder::Discovery,
                rank_profile: SEARCH_RANK_PROFILE.to_string(),
                entries,
                next_cursor,
                coverage,
                limited_reason: lr,
                consistency: CodeCollabV3Consistency::Live,
            },
        ) {
            Ok(res) => res,
            Err(code) => return Ok(CodeCollabV3QueryResponse::error(code)),
        };

        if consumed < slice.len() {
            for item in slice[consumed..].iter().rev() {
                pending.push_front(item.clone());
            }
        }
        limited_reason = next_reason;
        if let Some(next_tok) = page.next_cursor.clone() {
            let gen_arc = Arc::new(Mutex::new(SearchGeneration::DiscoveryLive {
                revision,
                scanner,
                pending_matches: pending,
                scanner_exhausted: false,
                limited_reason,
                next_expected_cursor: Some(next_tok.clone()),
            }));
            let entry = CursorRegistryEntry::new(
                generation_id,
                binding,
                CursorAction::Search(gen_arc),
                now_ms,
            );
            self.runtime
                .code_collab_v3_browse
                .state
                .lock()
                .insert_cursor(next_tok, entry);
        }

        Ok(CodeCollabV3QueryResponse::Search(page))
    }

    #[allow(clippy::too_many_arguments)]
    fn advance_discovery_search(
        &self,
        root: &std::path::Path,
        is_remote: bool,
        revision: &str,
        scanner: &mut dyn CodeCollabV3SearchScanner,
        pending_matches: &mut VecDeque<CodeCollabV3SearchEntry>,
        scanner_exhausted: &mut bool,
        limited_reason: &mut Option<String>,
        limit: usize,
        next_cursor_token: &str,
        budget: CodeCollabV3MessageBudget,
    ) -> Result<CodeCollabV3SearchPage, CodeCollabV3ErrorCode> {
        if pending_matches.is_empty() && !*scanner_exhausted {
            let cold_lock = self
                .runtime
                .code_collab_v3_browse
                .state
                .lock()
                .cold_search_lock(root.to_path_buf());
            let Some(_cold_guard) = cold_lock.try_lock() else {
                return Err(CodeCollabV3ErrorCode::Busy);
            };
            let mut batch = scanner
                .next_batch(CODE_COLLAB_V3_MAX_CANDIDATES_PER_STEP)
                .map_err(map_scan_error)?;
            if is_remote {
                let sensitive =
                    super::remote_sensitive_path::RemoteSensitiveMatcher::for_root(root);
                batch
                    .matches
                    .retain(|m| !sensitive.is_sensitive_rel(root, &m.path));
            }
            *scanner_exhausted = batch.exhausted;
            *limited_reason = merge_reason(limited_reason.as_deref(), batch.limited_reason);
            pending_matches.extend(batch.matches);
        }

        let take_count = limit.min(pending_matches.len());
        let slice: Vec<CodeCollabV3SearchEntry> = pending_matches.drain(..take_count).collect();
        let has_more = !pending_matches.is_empty() || !*scanner_exhausted;
        let rev_owned = revision.to_string();
        let (page, consumed, next_reason) = build_budgeted_page(
            &slice,
            PageBudgetSpec {
                has_more_after_items: has_more,
                prior_limited_reason: limited_reason.as_deref(),
                next_cursor_token,
                budget,
            },
            |e| CodeCollabV3EntryOrTooLarge::Entry(e.clone()),
            |e| {
                CodeCollabV3EntryOrTooLarge::TooLarge(CodeCollabV3ItemTooLarge::new(
                    bounded_item_id("search", &e.path),
                ))
            },
            |entries, next_cursor, coverage, lr| CodeCollabV3SearchPage {
                status: CodeCollabV3OkStatus::Ok,
                revision: rev_owned.clone(),
                order: CodeCollabV3SearchOrder::Discovery,
                rank_profile: SEARCH_RANK_PROFILE.to_string(),
                entries,
                next_cursor,
                coverage,
                limited_reason: lr,
                consistency: CodeCollabV3Consistency::Live,
            },
        )?;
        if consumed < slice.len() {
            for item in slice[consumed..].iter().rev() {
                pending_matches.push_front(item.clone());
            }
        }
        *limited_reason = next_reason;
        Ok(page)
    }

    fn execute_v3_check_first_page(
        &self,
        resolved: &ResolvedV3Session,
        binding: CursorBinding,
        paths: &[String],
        limit: usize,
        if_revision: Option<&str>,
        budget: CodeCollabV3MessageBudget,
    ) -> PortResult<CodeCollabV3QueryResponse> {
        let Ok(files) = self.files() else {
            return Ok(CodeCollabV3QueryResponse::error(
                CodeCollabV3ErrorCode::Unavailable,
            ));
        };
        let kinds = if resolved.is_remote {
            let sensitive =
                super::remote_sensitive_path::RemoteSensitiveMatcher::for_root(&resolved.root);
            let mut safe_indices = Vec::with_capacity(paths.len());
            let mut safe_paths = Vec::with_capacity(paths.len());
            let mut merged = vec![CodeCollabV3CheckEntryKind::Unavailable; paths.len()];
            for (idx, p) in paths.iter().enumerate() {
                // Hidden sensitive paths MUST NEVER be probed or reported as ordinary `missing`.
                if !sensitive.is_sensitive_rel(&resolved.root, p) {
                    safe_indices.push(idx);
                    safe_paths.push(p.clone());
                }
            }
            if !safe_paths.is_empty() {
                let checked = match files.v3_check_paths(&resolved.root, &safe_paths) {
                    Ok(kinds) => kinds,
                    Err(err) => return Ok(CodeCollabV3QueryResponse::error(map_scan_error(err))),
                };
                for (orig_idx, kind) in safe_indices.into_iter().zip(checked) {
                    merged[orig_idx] = kind;
                }
            }
            merged
        } else {
            match files.v3_check_paths(&resolved.root, paths) {
                Ok(kinds) => kinds,
                Err(err) => return Ok(CodeCollabV3QueryResponse::error(map_scan_error(err))),
            }
        };
        if let Err(code) = self.reverify_v3_access(resolved)? {
            return Ok(CodeCollabV3QueryResponse::error(code));
        }

        let now_ms = self.runtime.deps.clock.now_epoch_ms().as_i64();
        if let Some(target_rev) = if_revision {
            let mut state = self.runtime.code_collab_v3_browse.state.lock();
            state.purge_expired(now_ms);
            let unchanged = state.check_revisions.get(target_rev).is_some_and(|snap| {
                snap.binding == binding
                    && snap.kinds == kinds
                    && snap
                        .first_page_next_cursor
                        .as_deref()
                        .is_none_or(|tok| state.cursors.contains_key(tok))
            });
            if unchanged {
                return Ok(CodeCollabV3QueryResponse::unchanged(target_rev));
            }
        }

        let revision = new_token("rev");
        let generation_id = new_token("gen");
        let next_cursor_token = new_token("cur");
        let (page, consumed, next_reason) = match slice_check_snapshot(
            &revision,
            &kinds,
            0,
            limit,
            None,
            &next_cursor_token,
            budget,
        ) {
            Ok(res) => res,
            Err(code) => return Ok(CodeCollabV3QueryResponse::error(code)),
        };

        let next_cursor_opt = page.next_cursor.clone();
        let mut state = self.runtime.code_collab_v3_browse.state.lock();
        state.insert_check_revision(
            revision.clone(),
            CheckRevisionSnapshot {
                binding: binding.clone(),
                kinds: kinds.clone(),
                first_page_next_cursor: next_cursor_opt.clone(),
                created_at_ms: now_ms,
            },
        );
        if let Some(next_tok) = next_cursor_opt {
            let gen_arc = Arc::new(Mutex::new(CheckGeneration {
                revision,
                kinds,
                offset: consumed,
                limited_reason: next_reason,
                next_expected_cursor: Some(next_tok.clone()),
            }));
            let entry = CursorRegistryEntry::new(
                generation_id,
                binding,
                CursorAction::Check(gen_arc),
                now_ms,
            );
            state.insert_cursor(next_tok, entry);
        }

        Ok(CodeCollabV3QueryResponse::Check(page))
    }
}

fn slice_search_snapshot(
    revision: &str,
    entries: &[CodeCollabV3SearchEntry],
    offset: usize,
    limit: usize,
    prior_limited_reason: Option<&str>,
    next_cursor_token: &str,
    budget: CodeCollabV3MessageBudget,
) -> Result<(CodeCollabV3SearchPage, usize, Option<String>), CodeCollabV3ErrorCode> {
    let end = offset.saturating_add(limit).min(entries.len());
    let slice = &entries[offset..end];
    let has_more_after = end < entries.len();
    let rev_owned = revision.to_string();
    build_budgeted_page(
        slice,
        PageBudgetSpec {
            has_more_after_items: has_more_after,
            prior_limited_reason,
            next_cursor_token,
            budget,
        },
        |e| CodeCollabV3EntryOrTooLarge::Entry(e.clone()),
        |e| {
            CodeCollabV3EntryOrTooLarge::TooLarge(CodeCollabV3ItemTooLarge::new(bounded_item_id(
                "search", &e.path,
            )))
        },
        |page_entries, next_cursor, coverage, lr| CodeCollabV3SearchPage {
            status: CodeCollabV3OkStatus::Ok,
            revision: rev_owned.clone(),
            order: CodeCollabV3SearchOrder::Ranked,
            rank_profile: SEARCH_RANK_PROFILE.to_string(),
            entries: page_entries,
            next_cursor,
            coverage,
            limited_reason: lr,
            consistency: CodeCollabV3Consistency::Snapshot,
        },
    )
}

fn slice_check_snapshot(
    revision: &str,
    kinds: &[CodeCollabV3CheckEntryKind],
    offset: usize,
    limit: usize,
    prior_limited_reason: Option<&str>,
    next_cursor_token: &str,
    budget: CodeCollabV3MessageBudget,
) -> Result<(CodeCollabV3CheckPage, usize, Option<String>), CodeCollabV3ErrorCode> {
    let end = offset.saturating_add(limit).min(kinds.len());
    let indexed: Vec<CodeCollabV3CheckEntry> = (offset..end)
        .map(|idx| CodeCollabV3CheckEntry {
            index: idx,
            kind: kinds[idx],
        })
        .collect();
    let has_more_after = end < kinds.len();
    let rev_owned = revision.to_string();
    build_budgeted_page(
        &indexed,
        PageBudgetSpec {
            has_more_after_items: has_more_after,
            prior_limited_reason,
            next_cursor_token,
            budget,
        },
        |e| CodeCollabV3EntryOrTooLarge::Entry(e.clone()),
        |e| {
            CodeCollabV3EntryOrTooLarge::TooLarge(CodeCollabV3ItemTooLarge::new(format!(
                "check-{}",
                e.index
            )))
        },
        |entries, next_cursor, coverage, lr| CodeCollabV3CheckPage {
            status: CodeCollabV3OkStatus::Ok,
            revision: rev_owned.clone(),
            entries,
            next_cursor,
            coverage,
            limited_reason: lr,
            consistency: CodeCollabV3Consistency::Snapshot,
        },
    )
}

fn page_clone(resp: &CodeCollabV3QueryResponse) -> Option<CachedQueryPage> {
    match resp {
        CodeCollabV3QueryResponse::Dir(p) => Some(CachedQueryPage::Dir(p.clone())),
        CodeCollabV3QueryResponse::Search(p) => Some(CachedQueryPage::Search(p.clone())),
        CodeCollabV3QueryResponse::Check(p) => Some(CachedQueryPage::Check(p.clone())),
        CodeCollabV3QueryResponse::FileOk(_)
        | CodeCollabV3QueryResponse::FileUnchanged(_)
        | CodeCollabV3QueryResponse::LocateLineFound(_)
        | CodeCollabV3QueryResponse::LocateLineSeeking(_)
        | CodeCollabV3QueryResponse::Unchanged(_)
        | CodeCollabV3QueryResponse::Error(_) => {
            lody_telemetry::tracing::error!("non-list v3 query response passed to page_clone");
            None
        }
    }
}
