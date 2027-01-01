//! Bounded paging and change watching for local plaintext Roost conversations.

#[path = "cloud_roost.rs"]
mod cloud;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use lody_mobile_projection::roost_history::{ProjectedRoostEntry, RoostProjectionOptions};
use lody_ports::{
    PlatformCapability, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
    is_local_workspace_id,
};
use loro_repo_client::loro_repo_types::RoostQuery;
use loro_repo_client::{Observed, RoostHandle};
use serde_json::Value;
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use super::cold::{cold_page, read_cold_turn_by_key};
use super::projection::{
    SESSION_HISTORY_READ_MAX_PAGE, invalid_input, validate_roost_session_id, validate_workspace_id,
};
use super::{
    AuthorizedSession, DesktopWindow, OpenRoost, RoostPrimary, SessionAccess, check_not_halted,
    map_read_err, open_roost, workspace_encrypted,
};
use crate::rooms::session_doc_id;
use crate::roost_index_client::{
    McTurnIndex, McTurnKind, NEXT_CATCH_UP_MAX_EVENTS, StepOutcome, advance_next_index,
    advance_next_index_tail_step, next_suppressed, read_biz_entries_batch, read_index_header,
    read_roost_event_cursor, read_valid_index_cursor, reset_derived_tables_and_cursor,
    scan_turn_entries,
};
use crate::roost_turns::{
    LinkedTurnIds, linked_turn_ids, project_entries, read_linked_entry_turns,
};
use crate::rpc::roost_write::{is_hex_bytes, load_roost_writer_identity};
use crate::session_sync_roost::RoostReadError;

// An edit has its own physical key. Scan more cheap index keys than
// message bodies, but let an all-hidden range return a continuation too.
const NEXT_MAX_BATCHES: usize = 8;
const NEXT_INDEX_LIMIT: usize = 1024;
const NEXT_BODY_LIMIT: usize = 512;
const NEXT_SCAN_MIN: usize = 32;
const NEXT_SCAN_MAX: usize = 128;
const NEXT_MAX_READ_ATTEMPTS: usize = 5;
// Match cloud_roost.rs segmented catch-up budget so local non-tail paging and
// explicit repair yield writer locks, honor close/auth revocation, and never
// run an unbounded UpdateMode::Full rebuild.
const NEXT_CATCH_UP_MAX_STEPS: usize = 8;
const NEXT_CATCH_UP_STEP_BUDGET: Duration = Duration::from_millis(5_750);
const NEXT_CATCH_UP_TOTAL_BUDGET: Duration = Duration::from_millis(6_000);

enum CatchUpExit {
    Closed,
    Cancelled,
    AccessChanged,
    RevisionChanged,
    CatchingUp,
    Busy,
}

enum CatchUpErr {
    Exit(CatchUpExit),
    Read(RoostReadError),
}

fn revision_changed() -> PortError {
    PortError::new(PortErrorKind::Conflict, "next_roost_revision_changed")
}

fn has_durable_progress(
    last_cursor: Option<u64>,
    start_cursor: Option<u64>,
    current_cursor: Option<u64>,
) -> bool {
    let baseline = start_cursor.unwrap_or(0);
    current_cursor.is_some_and(|now| {
        now > baseline
            && match last_cursor {
                Some(committed) => committed > baseline && now >= committed,
                None => true,
            }
    })
}

async fn catch_up_core<F, Fut>(
    open: &OpenRoost<'_>,
    target: u64,
    closed: &CancellationToken,
    stop: &CancellationToken,
    authority: &watch::Receiver<u64>,
    attempted_repair: &mut bool,
    mut before_step: F,
) -> Result<(), CatchUpErr>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<(), RoostReadError>>,
{
    let child = stop.child_token();
    let mut auth_rx = authority.clone();
    let work = async {
        let mut start_cursor = read_valid_index_cursor(&open.roost, open.encrypted)
            .await
            .map_err(CatchUpErr::Read)?;
        let mut last_cursor = None;
        let step_loop = async {
            for _ in 0..NEXT_CATCH_UP_MAX_STEPS {
                before_step().await.map_err(CatchUpErr::Read)?;
                if read_roost_event_cursor(&open.roost)
                    .await
                    .map_err(CatchUpErr::Read)?
                    != target
                {
                    return Err(CatchUpErr::Exit(CatchUpExit::RevisionChanged));
                }
                let allow_reset = !*attempted_repair;
                match open
                    .catch_up_step(target, NEXT_CATCH_UP_MAX_EVENTS, allow_reset, &child)
                    .await
                    .map_err(CatchUpErr::Read)?
                {
                    StepOutcome::Ready => return Ok(true),
                    StepOutcome::Progressed { cursor, reset } => {
                        if !reset && last_cursor.is_some_and(|prev| cursor <= prev) {
                            return Err(CatchUpErr::Exit(CatchUpExit::RevisionChanged));
                        }
                        if reset {
                            if *attempted_repair {
                                return Err(CatchUpErr::Exit(CatchUpExit::RevisionChanged));
                            }
                            *attempted_repair = true;
                            // A committed reset restarts from 0; clear the pre-reset baseline.
                            start_cursor = None;
                        }
                        last_cursor = Some(cursor);
                    }
                }
                tokio::task::yield_now().await;
            }
            Ok(false)
        };
        // Inner 5750ms timeout reserves 250ms inside the outer 6000ms budget
        // for durable cursor and room-revision checks without Instant::now().
        match tokio::time::timeout(NEXT_CATCH_UP_STEP_BUDGET, step_loop).await {
            Ok(Ok(true)) => return Ok(()),
            Ok(Ok(false)) => {}
            Ok(Err(err)) => {
                if closed.is_cancelled() {
                    return Err(CatchUpErr::Exit(CatchUpExit::Closed));
                }
                if child.is_cancelled() {
                    return Err(CatchUpErr::Exit(CatchUpExit::Cancelled));
                }
                if authority.has_changed().unwrap_or(true) {
                    return Err(CatchUpErr::Exit(CatchUpExit::AccessChanged));
                }
                return Err(err);
            }
            Err(_) => lody_telemetry::tracing::debug!(
                "Next history catch-up reached its time budget; checking durable progress"
            ),
        }
        if closed.is_cancelled() {
            return Err(CatchUpErr::Exit(CatchUpExit::Closed));
        }
        if child.is_cancelled() {
            return Err(CatchUpErr::Exit(CatchUpExit::Cancelled));
        }
        if authority.has_changed().unwrap_or(true) {
            return Err(CatchUpErr::Exit(CatchUpExit::AccessChanged));
        }
        let now_cursor = read_valid_index_cursor(&open.roost, open.encrypted)
            .await
            .map_err(CatchUpErr::Read)?;
        if read_roost_event_cursor(&open.roost)
            .await
            .map_err(CatchUpErr::Read)?
            != target
            || now_cursor.is_some_and(|cursor| cursor > target)
        {
            return Err(CatchUpErr::Exit(CatchUpExit::RevisionChanged));
        }
        Err(CatchUpErr::Exit(
            if has_durable_progress(last_cursor, start_cursor, now_cursor) {
                CatchUpExit::CatchingUp
            } else {
                CatchUpExit::Busy
            },
        ))
    };
    let outcome = tokio::select! {
        biased;
        () = child.cancelled() => Err(CatchUpErr::Exit(CatchUpExit::Cancelled)),
        () = closed.cancelled() => Err(CatchUpErr::Exit(CatchUpExit::Closed)),
        _ = auth_rx.changed() => Err(CatchUpErr::Exit(CatchUpExit::AccessChanged)),
        result = tokio::time::timeout(NEXT_CATCH_UP_TOTAL_BUDGET, work) => {
            result.unwrap_or(Err(CatchUpErr::Exit(CatchUpExit::Busy)))
        }
    };
    if outcome.is_err() {
        child.cancel();
    }
    outcome
}

async fn catch_up_local_bounded(
    window: &Arc<DesktopWindow>,
    open: &OpenRoost<'_>,
    ws: &WorkspaceId,
    sid: &SessionId,
    target: u64,
    attempted_repair: &mut bool,
) -> Result<(), RoostReadError> {
    let closed = window.closed_token();
    let authority = window.subscribe_access_changes();
    let stop = CancellationToken::new();
    catch_up_core(
        open,
        target,
        &closed,
        &stop,
        &authority,
        attempted_repair,
        || async {
            authorize_local_plaintext_check(window, ws, sid)
                .await
                .map_err(Into::into)
        },
    )
    .await
    .map_err(|err| match err {
        CatchUpErr::Read(read) => read,
        CatchUpErr::Exit(CatchUpExit::Closed) => {
            PortError::new(PortErrorKind::Unavailable, "desktop window closed").into()
        }
        CatchUpErr::Exit(CatchUpExit::CatchingUp) => {
            PortError::new(PortErrorKind::Unavailable, "next_roost_catching_up").into()
        }
        CatchUpErr::Exit(CatchUpExit::Busy) => {
            PortError::new(PortErrorKind::Unavailable, "next_roost_index_busy").into()
        }
        CatchUpErr::Exit(CatchUpExit::AccessChanged) => {
            PortError::new(PortErrorKind::Forbidden, "next_roost_access_changed").into()
        }
        CatchUpErr::Exit(CatchUpExit::Cancelled | CatchUpExit::RevisionChanged) => {
            revision_changed().into()
        }
    })
}

/// One visible Roost entry keyed by its 32-char lowercase hex physical `TurnId`.
#[derive(Debug, Clone, PartialEq)]
pub struct NextPrimary {
    pub key: String,
    /// None preserves the position of a primary whose current text could
    /// not be verified within the state-read budget. Never a stored value.
    pub entry: Option<Value>,
}

/// One bounded read page over a local plaintext Roost conversation.
/// `entries` follows scan order (newest-to-oldest when `reverse` is true).
#[derive(Debug, Clone, PartialEq)]
pub struct NextRoostPage {
    pub entries: Vec<NextPrimary>,
    pub scanned: usize,
    pub more: bool,
    pub continuation: Option<String>,
    pub partial: bool,
    pub revision: u64,
}

fn validate_page_args(
    ws: &WorkspaceId,
    sid: &SessionId,
    boundary: Option<&str>,
    limit: usize,
) -> PortResult<Option<String>> {
    validate_workspace_id(&ws.0)?;
    validate_roost_session_id(&sid.0)?;
    if limit == 0 || limit > SESSION_HISTORY_READ_MAX_PAGE {
        return Err(invalid_input("next roost page limit out of range"));
    }
    match boundary {
        None => Ok(None),
        Some(raw) if is_hex_bytes(raw, 16) => Ok(Some(raw.to_ascii_lowercase())),
        Some(_) => Err(invalid_input("invalid next roost boundary")),
    }
}

pub(super) async fn authorize_local_plaintext_check(
    window: &DesktopWindow,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<()> {
    window
        .authorize_session(ws, &session_doc_id(sid), SessionAccess::Read)
        .await?;
    window.require_attached(ws)?;
    let runtime = window.runtime();
    check_not_halted(runtime, ws)?;
    if workspace_encrypted(runtime, ws)? {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "next_roost_plaintext_only",
        ));
    }
    let cloud_sync = runtime
        .control_backend()
        .profile()
        .supports(PlatformCapability::CloudSync);
    if is_local_workspace_id(&ws.0) {
        if cloud_sync {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "next_roost_local_only",
            ));
        }
        return Ok(());
    }
    if !cloud_sync
        || runtime.read_only_offline()
        || !runtime.verified_plain_workspace(ws)
        || !runtime.is_workspace_connected(ws)
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "next_roost_cloud_plaintext_unavailable",
        ));
    }
    Ok(())
}

pub(super) async fn authorize_local_session(
    window: &DesktopWindow,
    ws: &WorkspaceId,
    sid: &SessionId,
) -> PortResult<AuthorizedSession> {
    validate_workspace_id(&ws.0)?;
    validate_roost_session_id(&sid.0)?;
    let session = window
        .authorize_roost_session(ws.clone(), sid.clone(), SessionAccess::Read)
        .await?;
    authorize_local_plaintext_check(window, ws, sid).await?;
    Ok(session)
}

// The shared index admits only validated primaries, ordered by physical key.
// For local plaintext the latest live candidate wins (pick_authoritative_primary_index).
// Encrypted histories have different selection rules and cannot use this shortcut.
#[derive(Default)]
struct PrimarySelection {
    winners: HashMap<String, Option<String>>,
    extra_probes: usize,
}

impl PrimarySelection {
    async fn select(
        &mut self,
        roost: &RoostHandle,
        rows: &mut Vec<(String, McTurnIndex)>,
    ) -> Result<Option<String>, RoostReadError> {
        rows.retain(|(_, info)| info.kind == McTurnKind::Primary && !info.superseded);
        let ids: Vec<_> = rows
            .iter()
            .filter_map(|(_, info)| info.business_id.as_ref())
            .filter(|id| !self.winners.contains_key(*id))
            .cloned()
            .collect();
        let mut groups = read_biz_entries_batch(roost, &ids).await?;
        let mut check: HashSet<_> = rows.iter().map(|(key, _)| key.clone()).collect();
        for group in groups.values_mut() {
            group
                .primary_turn_ids
                .retain(|key| group.superseded_turn_ids.binary_search(key).is_err());
            check.extend(group.primary_turn_ids.last().cloned());
        }
        let mut suppressed =
            next_suppressed(roost, &check.iter().cloned().collect::<Vec<_>>()).await?;
        let mut fallback = Vec::new();
        // Spend extra probes only if the newest is hidden. Keys on
        // this scan page are already known even if another group consumed
        // the budget for probes outside the page.
        let mut extra = Vec::new();
        for id in ids {
            let Some(group) = groups.remove(&id) else {
                continue;
            };
            let mut candidates = Vec::new();
            for key in group.primary_turn_ids.into_iter().rev() {
                if check.contains(&key) {
                    if !suppressed.contains(&key) {
                        candidates.push(key);
                        break;
                    }
                } else {
                    if self.extra_probes == NEXT_INDEX_LIMIT {
                        break;
                    }
                    self.extra_probes += 1;
                    extra.push(key.clone());
                    candidates.push(key);
                }
            }
            fallback.push((id, candidates));
        }
        if !extra.is_empty() {
            suppressed.extend(next_suppressed(roost, &extra).await?);
        }
        for (id, candidates) in fallback {
            let winner = candidates.into_iter().find(|key| !suppressed.contains(key));
            self.winners.insert(id, winner);
        }
        let mut gap = None;
        rows.retain(|(tid, info)| {
            if gap.is_some() || suppressed.contains(tid) {
                return false;
            }
            let Some(id) = &info.business_id else {
                return true;
            };
            match self.winners.get(id).and_then(Option::as_ref) {
                Some(winner) => winner == tid,
                // A visible physical key without a verified winner means a
                // missing index row or more hidden candidates than the probe
                // budget permits. Preserve a cursor and never expose a loser.
                None => {
                    gap = Some(tid.clone());
                    false
                }
            }
        });
        Ok(gap)
    }
}

async fn project_batch(
    roost: &RoostHandle,
    primaries: Vec<RoostPrimary>,
    mut linked: Vec<LinkedTurnIds>,
    local_owner_hex: Option<String>,
    encrypted: bool,
) -> Result<Vec<ProjectedRoostEntry>, RoostReadError> {
    let mut linked_ids = Vec::new();
    let mut linked_seen = HashSet::new();
    for item in &linked {
        for id in &item.visible {
            if linked_seen.insert(id.clone()) {
                linked_ids.push(id.clone());
            }
        }
    }
    let linked_suppressed = if linked_ids.is_empty() {
        HashSet::new()
    } else {
        next_suppressed(roost, &linked_ids).await?
    };
    for item in &mut linked {
        item.visible.retain(|tid| !linked_suppressed.contains(tid));
    }
    let raw_entries = read_linked_entry_turns(roost, primaries, linked).await?;
    let opts = RoostProjectionOptions {
        encrypted,
        local_owner_hex,
        suppressed_turn_ids: linked_suppressed,
        authoritative_primary_by_business_id: None,
    };
    Ok(project_entries(raw_entries, &opts))
}

async fn hot_page(
    window: &DesktopWindow,
    roost: &RoostHandle,
    reverse: bool,
    boundary: Option<&str>,
    limit: usize,
    revision: u64,
    encrypted: bool,
) -> Result<NextRoostPage, RoostReadError> {
    let local_owner_hex = if encrypted {
        // The read-only encrypted view never creates a writer identity or
        // overlays an unverified local draft.
        None
    } else {
        load_roost_writer_identity(window.runtime())
            .await
            .ok()
            .map(|(_, hex)| hex)
    };
    let mut selection = PrimarySelection::default();
    let mut scan_cursor = boundary.map(str::to_owned);
    let mut selected: Vec<(String, McTurnIndex)> = Vec::with_capacity(limit);
    let mut scanned = 0usize;
    let mut more = false;
    let mut partial = false;
    let mut continuation = None;
    let mut gap = None;

    'batches: for batch_idx in 0..NEXT_MAX_BATCHES {
        let remaining_budget = NEXT_INDEX_LIMIT.saturating_sub(scanned);
        if remaining_budget == 0 {
            more = true;
            partial = true;
            break;
        }
        let target = if batch_idx == 0 {
            limit.saturating_mul(2)
        } else {
            NEXT_SCAN_MAX
        };
        let batch_limit = target
            .clamp(NEXT_SCAN_MIN, NEXT_SCAN_MAX)
            .min(remaining_budget);
        let (mut rows, used_limit) =
            scan_turn_entries(roost, reverse, batch_limit, scan_cursor.as_deref()).await?;
        if rows.is_empty() {
            more = false;
            continuation = None;
            break;
        }
        let batch_exhausted = rows.len() < used_limit;
        scanned = scanned.saturating_add(rows.len());
        let last_raw = rows.last().map(|(tid, _)| tid.to_ascii_lowercase());
        if last_raw.as_deref() == scan_cursor.as_deref() {
            more = false;
            continuation = None;
            break;
        }

        let unavailable = selection.select(roost, &mut rows).await?;
        for row in rows {
            if selected.len() == limit {
                more = true;
                continuation = selected.last().map(|(k, _)| k.clone());
                break 'batches;
            }
            selected.push(row);
        }

        if let Some(key) = unavailable {
            partial = true;
            more = true;
            if selected.len() < limit {
                continuation = Some(key.clone());
                gap = Some(NextPrimary { key, entry: None });
            } else {
                continuation = selected.last().map(|(k, _)| k.clone());
            }
            break;
        }
        if batch_exhausted {
            more = false;
            continuation = None;
            break;
        }
        if selected.len() == limit {
            more = true;
            continuation = last_raw;
            break;
        }
        if batch_idx + 1 == NEXT_MAX_BATCHES || scanned >= NEXT_INDEX_LIMIT {
            more = true;
            partial = true;
            continuation = last_raw;
            break;
        }
        scan_cursor = last_raw;
    }

    if selected.is_empty() {
        return Ok(NextRoostPage {
            entries: gap.into_iter().collect(),
            scanned,
            more,
            continuation,
            partial,
            revision,
        });
    }

    // T1 exposes text, not permission outcomes. Fetch only state turns for
    // each primary. Every state is relative to the original primary, so the
    // latest valid state wins independently of all older states.
    let mut primaries: Vec<_> = selected
        .iter()
        .map(|(key, info)| RoostPrimary::new(key.clone(), info.business_id.clone()))
        .collect();
    let mut linked = linked_turn_ids(roost, &primaries, &HashSet::new()).await?;
    let mut remaining = NEXT_BODY_LIMIT;
    let mut probe = None;
    let mut truncated = None;
    if let (Some(primary), Some(links)) = (primaries.first(), linked.first_mut())
        && links.visible.len() >= remaining
        && let Some(newest) = links.visible.pop()
    {
        // A long edit history can consume the entire body budget. Try the
        // newest state first through the same suppression and owner checks.
        // A corrupt or invisible edit falls back within the original budget.
        let recent = project_batch(
            roost,
            vec![primary.clone()],
            vec![LinkedTurnIds::single_state(newest)],
            local_owner_hex.clone(),
            encrypted,
        )
        .await?;
        if recent.iter().any(|p| p.latest_state_turn_id.is_some()) {
            probe = Some(recent);
        }
        remaining -= 2;
        let skip = links.visible.len() - (remaining - 1);
        links.visible.drain(..skip);
        truncated = Some(primary.turn_id.clone());
        partial = true;
    }
    let mut keep = 0;
    for item in &linked {
        let Some(left) = remaining.checked_sub(1 + item.visible.len()) else {
            break;
        };
        remaining = left;
        keep += 1;
    }
    if keep < primaries.len() {
        primaries.truncate(keep);
        linked.truncate(keep);
        more = true;
        partial = true;
        gap = None;
        continuation = primaries.last().map(|p| p.turn_id.clone());
    }
    let mut projected = match probe {
        Some(recent) => recent,
        None => project_batch(roost, primaries, linked, local_owner_hex, encrypted).await?,
    };
    if reverse {
        projected.reverse();
    }
    // Keep the expected physical positions even if a body is missing or
    // no longer validates. A compact legacy turn may have two logical rows.
    let mut entries = Vec::with_capacity(keep);
    let mut projected = projected.into_iter().peekable();
    for (key, info) in selected.into_iter().take(keep) {
        let start = entries.len();
        while let Some(row) = projected.next_if(|row| row.primary_turn_id == key) {
            if row.business_id == info.business_id
                && (truncated.as_ref() != Some(&key) || row.latest_state_turn_id.is_some())
            {
                entries.push(NextPrimary {
                    key: row.primary_turn_id,
                    entry: Some(row.entry),
                });
            }
        }
        if entries.len() == start {
            partial = true;
            lody_telemetry::tracing::warn!(
                scanned,
                "Next Roost primary not confirmed within page budget"
            );
            entries.push(NextPrimary { key, entry: None });
        }
    }
    entries.extend(gap);
    Ok(NextRoostPage {
        entries,
        scanned,
        more,
        continuation,
        partial,
        revision,
    })
}

// Only malformed derived data can use the bounded raw fallback. Access,
// receive-halt and storage errors must escape intact.
fn corrupt_index(err: &RoostReadError) -> bool {
    matches!(err, RoostReadError::Port(e) if e.source.as_deref()
        .is_some_and(|s| s.is::<crate::roost_index_client::CorruptIndex>()))
}

impl DesktopWindow {
    /// Reads the latest page via the derived index when ready or incrementally
    /// caught up within a small budget, falling back to `cold_page` on fresh,
    /// corrupt, or far-behind tails. Explicit non-tail requests still catch up.
    pub async fn next_roost_page(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
    ) -> PortResult<NextRoostPage> {
        let boundary = validate_page_args(ws, sid, boundary, limit)?;
        let session = authorize_local_session(self, ws, sid).await?;
        let open = open_roost(self, &session).await?;
        let is_tail = reverse && boundary.is_none();
        let mut repair_guard = None;
        let mut attempted_repair = false;

        for attempt in 0..NEXT_MAX_READ_ATTEMPTS {
            if attempt > 0 {
                // The stream may change between the index and content reads.
                // Coalesce a burst without restarting unrelated observations,
                // and re-verify access before advancing any index state.
                tokio::time::sleep(std::time::Duration::from_millis(10 << attempt)).await;
                authorize_local_plaintext_check(self, ws, sid).await?;
            }
            let rev_before = read_roost_event_cursor(&open.roost)
                .await
                .map_err(map_read_err)?;
            let indexed: Result<_, RoostReadError> = async {
                let ready = if !is_tail {
                    advance_next_index(&open.roost, rev_before).await?
                } else if attempt == 0 {
                    advance_next_index_tail_step(&open.roost, rev_before).await?
                } else {
                    // A moving tail may require a fresh read, but the first
                    // attempt already spent this request's one-page budget.
                    read_valid_index_cursor(&open.roost, false).await? == Some(rev_before)
                };
                if ready {
                    return hot_page(
                        self,
                        &open.roost,
                        reverse,
                        boundary.as_deref(),
                        limit,
                        rev_before,
                        false,
                    )
                    .await
                    .map(Some);
                }
                if !is_tail {
                    if !reverse && boundary.is_none() {
                        return Err(invalid_input("forward paging requires a cursor").into());
                    }
                    catch_up_local_bounded(self, &open, ws, sid, rev_before, &mut attempted_repair)
                        .await?;
                    return hot_page(
                        self,
                        &open.roost,
                        reverse,
                        boundary.as_deref(),
                        limit,
                        rev_before,
                        false,
                    )
                    .await
                    .map(Some);
                }
                Ok(None)
            }
            .await;
            let mut page = match indexed {
                Ok(Some(page)) => page,
                Ok(None) if !is_tail => continue,
                Err(err) if !corrupt_index(&err) || attempted_repair => {
                    return Err(map_read_err(err));
                }
                Err(_) if !is_tail => {
                    // Only explicit pagination may recover a corrupt secondary
                    // row. Confirm it on another read and guard the reset by
                    // the exact header so a concurrent repair always wins.
                    authorize_local_plaintext_check(self, ws, sid).await?;
                    if let Some(expected) = repair_guard.take() {
                        attempted_repair = true;
                        let reset = reset_derived_tables_and_cursor(&open.roost, false, expected)
                            .await
                            .map_err(map_read_err)?;
                        lody_telemetry::tracing::warn!(
                            committed = reset.is_some(),
                            "Next history repairing damaged derived index"
                        );
                        if reset.is_some() {
                            let target = read_roost_event_cursor(&open.roost)
                                .await
                                .map_err(map_read_err)?;
                            catch_up_local_bounded(
                                self,
                                &open,
                                ws,
                                sid,
                                target,
                                &mut attempted_repair,
                            )
                            .await
                            .map_err(map_read_err)?;
                        }
                    } else {
                        repair_guard =
                            Some(read_index_header(&open.roost).await.map_err(map_read_err)?);
                    }
                    continue;
                }
                Err(_) | Ok(None) => {
                    if indexed.is_err() {
                        lody_telemetry::tracing::warn!("Next history index corrupt on tail seek");
                    }
                    cold_page(&open.roost, reverse, boundary.as_deref(), limit, false)
                        .await
                        .map_err(map_read_err)?
                }
            };
            authorize_local_plaintext_check(self, ws, sid).await?;
            let rev_after = read_roost_event_cursor(&open.roost)
                .await
                .map_err(map_read_err)?;
            if rev_after == rev_before {
                page.revision = rev_after;
                return Ok(page);
            }
        }
        Err(PortError::new(
            PortErrorKind::Conflict,
            "next_roost_revision_changed",
        ))
    }

    /// Point-reads one local plaintext Roost turn by its 32-hex storage key
    /// without triggering any index catch-up. Uses the ready index when hot
    /// (preserving `state:*` patches) and direct `ReadMode::LocalOnly` key
    /// lookup when cold.
    pub async fn next_roost_read_key(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        key: &str,
    ) -> PortResult<Option<Value>> {
        validate_workspace_id(&ws.0)?;
        validate_roost_session_id(&sid.0)?;
        if !is_hex_bytes(key, 16) {
            return Err(invalid_input("invalid roost key"));
        }
        let tid = key.to_ascii_lowercase();
        let inclusive = u128::from_str_radix(&tid, 16)
            .ok()
            .and_then(|n| n.checked_add(1))
            .map(|n| format!("{n:032x}"));
        let session = authorize_local_session(self, ws, sid).await?;
        let open = open_roost(self, &session).await?;

        for attempt in 0..NEXT_MAX_READ_ATTEMPTS {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(10 << attempt)).await;
                authorize_local_plaintext_check(self, ws, sid).await?;
            }
            let rev_before = read_roost_event_cursor(&open.roost)
                .await
                .map_err(map_read_err)?;
            let hot_ready = matches!(
                read_valid_index_cursor(&open.roost, false).await,
                Ok(Some(cur)) if cur == rev_before
            );
            let entry = if hot_ready && let Some(boundary) = inclusive.as_deref() {
                match hot_page(
                    self,
                    &open.roost,
                    true,
                    Some(boundary),
                    1,
                    rev_before,
                    false,
                )
                .await
                {
                    Ok(page) => page
                        .entries
                        .into_iter()
                        .find(|row| row.key == tid)
                        .and_then(|row| row.entry),
                    Err(err) if corrupt_index(&err) => {
                        read_cold_turn_by_key(&open.roost, &tid, false)
                            .await
                            .map_err(map_read_err)?
                    }
                    Err(err) => return Err(map_read_err(err)),
                }
            } else {
                read_cold_turn_by_key(&open.roost, &tid, false)
                    .await
                    .map_err(map_read_err)?
            };
            authorize_local_plaintext_check(self, ws, sid).await?;
            let rev_after = read_roost_event_cursor(&open.roost)
                .await
                .map_err(map_read_err)?;
            if rev_after == rev_before {
                return Ok(entry);
            }
        }
        Err(PortError::new(
            PortErrorKind::Conflict,
            "next_roost_revision_changed",
        ))
    }

    /// Registers a local Roost change watch, waits for its initial ready event, and then
    /// notifies `changed.send_replace(())` from a detached task holding only a weak window ref.
    pub async fn next_roost_watch(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        changed: watch::Sender<()>,
        stop: CancellationToken,
    ) -> PortResult<()> {
        let session = authorize_local_session(self, ws, sid).await?;
        let open = open_roost(self, &session).await?;
        let roost = open.roost;
        let closed = self.closed_token();
        let mut obs = roost.observe(RoostQuery::Changes, true);

        let first = tokio::select! {
            biased;
            () = stop.cancelled() => {
                return Err(PortError::new(PortErrorKind::Unavailable, "next_roost_watch_stopped"));
            }
            () = closed.cancelled() => {
                return Err(PortError::new(PortErrorKind::Unavailable, "desktop window closed"));
            }
            ev = obs.next() => ev,
        };
        match first {
            Some(Observed::Snapshot(_)) | Some(Observed::Delta(_)) => {}
            Some(Observed::Invalidated) | None => {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "next_roost_watch_invalidated",
                ));
            }
        }
        authorize_local_plaintext_check(self, ws, sid).await?;
        if stop.is_cancelled() || closed.is_cancelled() {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "desktop window closed",
            ));
        }

        let weak_win = Arc::downgrade(self);
        let ws = ws.clone();
        let sid = sid.clone();
        let mut access_rx = self.subscribe_access_changes();
        // Background step-wise prewarm for the derived MC index so the first
        // post-open send/refresh doesn't stall on a cold full scan. Single task
        // per room, cancelled immediately on close/switch/access-change, and
        // retains no cache after exit.
        let prewarm_key = (
            Arc::as_ptr(self.runtime().repo_client()) as usize,
            ws.0.clone(),
            sid.0.clone(),
        );
        let prewarm_guard = PrewarmGuard::try_acquire(prewarm_key);
        if let Some(guard) = prewarm_guard {
            let pw_win = weak_win.clone();
            let pw_ws = ws.clone();
            let pw_sid = sid.clone();
            let pw_stop = stop.clone();
            let pw_closed = closed.clone();
            let pw_changed = changed.clone();
            let mut pw_access = self.subscribe_access_changes();
            drop(tokio::spawn(async move {
                let _guard = guard;
                let step_cancel = pw_stop.child_token();
                loop {
                    if step_cancel.is_cancelled()
                        || pw_closed.is_cancelled()
                        || pw_changed.is_closed()
                        || pw_access.has_changed().unwrap_or(true)
                    {
                        return;
                    }
                    let Some(win) = pw_win.upgrade() else {
                        return;
                    };
                    if !win.runtime().is_workspace_connected(&pw_ws)
                        || win.runtime().is_workspace_receive_halted(&pw_ws)
                    {
                        return;
                    }
                    let Ok(session) = authorize_local_session(&win, &pw_ws, &pw_sid).await else {
                        return;
                    };
                    let Ok(open) = open_roost(&win, &session).await else {
                        return;
                    };
                    let Ok(target) = read_roost_event_cursor(&open.roost).await else {
                        return;
                    };
                    let outcome = tokio::select! {
                        biased;
                        () = pw_stop.cancelled() => return,
                        () = pw_closed.cancelled() => return,
                        () = pw_changed.closed() => return,
                        _ = pw_access.changed() => return,
                        res = open.catch_up_step(target, NEXT_CATCH_UP_MAX_EVENTS, false, &step_cancel) => res,
                    };
                    match outcome {
                        Ok(StepOutcome::Ready) | Err(_) => return,
                        Ok(StepOutcome::Progressed { .. }) => {
                            tokio::task::yield_now().await;
                        }
                    }
                }
            }));
        }
        drop(tokio::spawn(async move {
            let _roost = roost;
            loop {
                tokio::select! {
                    biased;
                    () = stop.cancelled() => return,
                    () = closed.cancelled() => return,
                    () = changed.closed() => return,
                    res = access_rx.changed() => {
                        if res.is_err() {
                            return;
                        }
                        let Some(win) = weak_win.upgrade() else {
                            return;
                        };
                        if authorize_local_plaintext_check(&win, &ws, &sid).await.is_err() {
                            changed.send_replace(());
                            return;
                        }
                    }
                    ev = obs.next() => {
                        let Some(win) = weak_win.upgrade() else {
                            return;
                        };
                        if !win.runtime().is_workspace_connected(&ws)
                            || win.runtime().is_workspace_receive_halted(&ws)
                        {
                            changed.send_replace(());
                            return;
                        }
                        match ev {
                            Some(Observed::Snapshot(_)) | Some(Observed::Delta(_)) => {
                                changed.send_replace(());
                            }
                            Some(Observed::Invalidated) | None => {
                                changed.send_replace(());
                                return;
                            }
                        }
                    }
                }
            }
        }));
        Ok(())
    }

    /// Explicitly catches up the derived MC index for a local plaintext Roost conversation.
    /// The normal live tail never invokes this path.
    pub async fn next_roost_repair(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
    ) -> PortResult<()> {
        let session = authorize_local_session(self, ws, sid).await?;
        let open = open_roost(self, &session).await?;
        open.catch_up().await.map_err(map_read_err)?;
        authorize_local_plaintext_check(self, ws, sid).await
    }
}

type PrewarmKey = (usize, String, String);

struct PrewarmGuard(PrewarmKey);

impl PrewarmGuard {
    fn registry() -> &'static parking_lot::Mutex<HashSet<PrewarmKey>> {
        static ACTIVE: std::sync::OnceLock<parking_lot::Mutex<HashSet<PrewarmKey>>> =
            std::sync::OnceLock::new();
        ACTIVE.get_or_init(Default::default)
    }

    fn try_acquire(key: PrewarmKey) -> Option<Self> {
        Self::registry()
            .lock()
            .insert(key.clone())
            .then_some(Self(key))
    }
}

impl Drop for PrewarmGuard {
    fn drop(&mut self) {
        Self::registry().lock().remove(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_page_args_enforces_bounds_and_normalizes_hex_boundary() {
        let ws = WorkspaceId("lw_test".to_string());
        let sid = SessionId("sess-1".to_string());
        let upper = "ABCDEF0123456789ABCDEF0123456789";
        assert_eq!(
            validate_page_args(&ws, &sid, Some(upper), 1).expect("valid"),
            Some(upper.to_ascii_lowercase())
        );
        assert_eq!(
            validate_page_args(&ws, &sid, None, SESSION_HISTORY_READ_MAX_PAGE).expect("max"),
            None
        );
        assert!(validate_page_args(&ws, &sid, None, 0).is_err());
        assert!(validate_page_args(&ws, &sid, None, SESSION_HISTORY_READ_MAX_PAGE + 1).is_err());
        assert!(validate_page_args(&ws, &sid, Some("not-hex"), 1).is_err());
        assert!(validate_page_args(&ws, &sid, Some("abcd"), 1).is_err());
    }

    #[test]
    fn has_durable_progress_requires_monotonic_valid_cursor() {
        assert!(has_durable_progress(Some(512), Some(0), Some(512)));
        assert!(has_durable_progress(Some(512), Some(0), Some(600)));
        assert!(!has_durable_progress(Some(512), Some(0), Some(100)));
        assert!(!has_durable_progress(Some(0), Some(0), Some(0)));
        assert!(!has_durable_progress(Some(512), Some(0), None));
        assert!(has_durable_progress(None, Some(10), Some(20)));
        assert!(!has_durable_progress(None, Some(10), Some(10)));
        // Resetting below or matching start_cursor must not trigger automatic UI retries.
        assert!(!has_durable_progress(Some(100), Some(500), Some(100)));
        assert!(!has_durable_progress(Some(500), Some(500), Some(500)));
        assert!(!has_durable_progress(Some(100), Some(500), Some(600)));
        // Missing/invalid start_cursor treats baseline as 0 and requires positive advance.
        assert!(has_durable_progress(Some(100), None, Some(100)));
        assert!(!has_durable_progress(Some(0), None, Some(0)));
        // Non-regression strictly past start_cursor qualifies for CatchingUp retry.
        assert!(has_durable_progress(Some(600), Some(500), Some(600)));
        assert!(has_durable_progress(Some(600), Some(500), Some(650)));
        assert!(!has_durable_progress(Some(600), Some(500), Some(550)));
        // After a committed reset clears `start_cursor` to `None`, positive advance counts.
        assert!(has_durable_progress(Some(4_096), None, Some(4_096)));
        assert!(!has_durable_progress(Some(512), None, Some(256)));
        assert!(!has_durable_progress(Some(512), None, None));
    }
}
