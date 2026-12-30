//! Bounded read-only paging and change watching for local plaintext Roost conversations.

use std::collections::HashSet;
use std::sync::Arc;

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

use super::cold::cold_page;
use super::projection::{
    SESSION_HISTORY_READ_MAX_PAGE, invalid_input, validate_roost_session_id, validate_workspace_id,
};
use super::{
    AuthorizedSession, DesktopWindow, RoostPrimary, SessionAccess, check_not_halted, map_read_err,
    open_roost, workspace_encrypted,
};
use crate::rooms::session_doc_id;
use crate::roost_index_client::{
    McTurnIndex, McTurnKind, next_index_ready, next_suppressed, read_biz_entries_batch,
    read_roost_event_cursor, scan_turn_entries,
};
use crate::roost_turns::{
    LinkedTurnIds, authoritative_primaries, linked_turn_ids, project_entries,
    read_linked_entry_turns,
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

async fn authorize_local_plaintext_check(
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
    if !is_local_workspace_id(&ws.0)
        || runtime
            .control_backend()
            .profile()
            .supports(PlatformCapability::CloudSync)
    {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "next_roost_local_only",
        ));
    }
    Ok(())
}

async fn authorize_local_session(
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

async fn collect_batch_authoritative(
    roost: &RoostHandle,
    rows: Vec<(String, McTurnIndex)>,
    local_owner_hex: Option<&str>,
) -> Result<Vec<(String, McTurnIndex)>, RoostReadError> {
    let candidates: Vec<(String, McTurnIndex)> = rows
        .into_iter()
        .filter(|(_, info)| info.kind == McTurnKind::Primary && !info.superseded)
        .collect();
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let mut biz_ids = Vec::new();
    let mut biz_seen = HashSet::new();
    let mut supp_query_ids = Vec::new();
    let mut supp_seen = HashSet::new();
    for (tid, info) in &candidates {
        let lower = tid.to_ascii_lowercase();
        if supp_seen.insert(lower.clone()) {
            supp_query_ids.push(lower);
        }
        if let Some(biz) = info.business_id.as_ref().filter(|b| !b.is_empty())
            && biz_seen.insert(biz.clone())
        {
            biz_ids.push(biz.clone());
        }
    }
    if !biz_ids.is_empty() {
        let biz_map = read_biz_entries_batch(roost, &biz_ids).await?;
        for entry in biz_map.into_values() {
            for tid in entry.primary_turn_ids {
                let lower = tid.to_ascii_lowercase();
                if supp_seen.insert(lower.clone()) {
                    supp_query_ids.push(lower);
                }
            }
        }
    }
    let suppressed = next_suppressed(roost, &supp_query_ids).await?;
    let opts = RoostProjectionOptions {
        encrypted: false,
        local_owner_hex: local_owner_hex.map(ToOwned::to_owned),
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: None,
    };
    authoritative_primaries(roost, candidates, &opts).await
}

async fn project_batch(
    roost: &RoostHandle,
    primaries: Vec<RoostPrimary>,
    mut linked: Vec<LinkedTurnIds>,
    local_owner_hex: Option<String>,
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
        encrypted: false,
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
) -> Result<NextRoostPage, RoostReadError> {
    let local_owner_hex = load_roost_writer_identity(window.runtime())
        .await
        .ok()
        .map(|(_, hex)| hex);
    let mut scan_cursor = boundary.map(str::to_owned);
    let mut selected: Vec<(String, McTurnIndex)> = Vec::with_capacity(limit);
    let mut scanned = 0usize;
    let mut more = false;
    let mut partial = false;
    let mut continuation = None;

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
        let (rows, used_limit) =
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

        let auth_rows =
            collect_batch_authoritative(roost, rows, local_owner_hex.as_deref()).await?;
        for row in auth_rows {
            if selected.len() == limit {
                more = true;
                continuation = selected.last().map(|(k, _)| k.clone());
                break 'batches;
            }
            selected.push(row);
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
            entries: Vec::new(),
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
        .into_iter()
        .map(|(key, info)| RoostPrimary::new(key, info.business_id))
        .collect();
    let mut linked = linked_turn_ids(roost, &primaries, &HashSet::new()).await?;
    let mut remaining = NEXT_BODY_LIMIT;
    let mut probe = None;
    let mut truncated = None;
    if let (Some(primary), Some(links)) = (primaries.first(), linked.first_mut())
        && links.visible.len() >= NEXT_BODY_LIMIT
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
        continuation = primaries.last().map(|p| p.turn_id.clone());
    }
    let mut projected = match probe {
        Some(recent) => recent,
        None => project_batch(roost, primaries, linked, local_owner_hex).await?,
    };
    if let Some(key) = truncated
        && !projected
            .iter()
            .any(|p| p.primary_turn_id == key && p.latest_state_turn_id.is_some())
    {
        // Missing, suppressed, or corrupt recent states cannot prove that
        // the original text is current. Never substitute it for an edit.
        // This primary consumed the entire budget. Keep its position and
        // continuation so a damaged row does not block the conversation.
        lody_telemetry::tracing::warn!(
            scanned,
            "Next Roost state not confirmed within page budget"
        );
        return Ok(NextRoostPage {
            entries: vec![NextPrimary { key, entry: None }],
            scanned,
            more,
            continuation,
            partial: true,
            revision,
        });
    }
    if reverse {
        projected.reverse();
    }
    let entries = projected
        .into_iter()
        .map(|p| NextPrimary {
            key: p.primary_turn_id,
            entry: Some(p.entry),
        })
        .collect();
    Ok(NextRoostPage {
        entries,
        scanned,
        more,
        continuation,
        partial,
        revision,
    })
}

impl DesktopWindow {
    /// Seeks straight to the latest page without building an index. An explicit
    /// non-tail request needs the derived index for cross-page edits, suppression
    /// and deduplication. Only that request may catch up a missing/stale index.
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

        for attempt in 0..NEXT_MAX_READ_ATTEMPTS {
            if attempt > 0 {
                // The stream may change between the index and content reads.
                // Coalesce a burst without restarting unrelated observations.
                tokio::time::sleep(std::time::Duration::from_millis(10 << attempt)).await;
            }
            let rev_before = read_roost_event_cursor(&open.roost)
                .await
                .map_err(map_read_err)?;
            let ready = next_index_ready(&open.roost).await.map_err(map_read_err)?;
            if !ready && (!reverse || boundary.is_some()) {
                if !reverse && boundary.is_none() {
                    return Err(invalid_input("forward paging requires a cursor"));
                }
                open.catch_up().await.map_err(map_read_err)?;
                continue;
            }
            let mut page = if ready {
                hot_page(
                    self,
                    &open.roost,
                    reverse,
                    boundary.as_deref(),
                    limit,
                    rev_before,
                )
                .await
                .map_err(map_read_err)?
            } else {
                cold_page(&open.roost, reverse, boundary.as_deref(), limit)
                    .await
                    .map_err(map_read_err)?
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
}
