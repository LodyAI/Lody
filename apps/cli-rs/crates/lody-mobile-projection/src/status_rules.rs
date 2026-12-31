//! Shared pure Status-view placement, tiering, woken, idle, unread, and
//! fractional-index ordering rules.
//!
//! Single source of truth consumed by both `catalog` (Mobile) and `navigation`
//! (Desktop + Mobile). Mirrors `packages/shared/src/status-view/{layout,tiers}.ts`.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

pub const FI_TERMINATOR: u8 = 0x80;
pub const FI_DEFAULT: &str = "80";

/// Quiet window after which an active conversation reads as idle (7 days). Display only.
pub const STATUS_VIEW_IDLE_AFTER_MS: f64 = 7.0 * 86_400_000.0;
/// Window during which an expired snooze shows its quiet woken alarm mark (24 hours). Display only.
pub const STATUS_VIEW_WOKEN_DURATION_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;
/// Rows past this many top-level entries fold behind "Show all" in Settled.
pub const STATUS_VIEW_SETTLED_FOLD_THRESHOLD: usize = 20;

fn hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn fi_hex_to_bytes(hex: &str) -> Option<Vec<u8>> {
    if hex.is_empty() || !hex.len().is_multiple_of(2) {
        return None;
    }
    let bytes = hex.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() / 2);
    for &[hi_b, lo_b] in bytes.as_chunks::<2>().0 {
        let hi = hex_digit(hi_b)?;
        let lo = hex_digit(lo_b)?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn fi_bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        if let Some(&hi) = HEX.get(usize::from(b >> 4)) {
            out.push(hi as char);
        }
        if let Some(&lo) = HEX.get(usize::from(b & 0x0F)) {
            out.push(lo as char);
        }
    }
    out
}

/// Returns `true` when `value` is a valid non-zero `@loro-dev/fractional-index` key.
pub fn is_pin_order_key(value: &str) -> bool {
    let Some(bytes) = fi_hex_to_bytes(value) else {
        return false;
    };
    bytes.iter().any(|&b| b != 0)
}

/// Compares two order keys matching `FractionalIndex.compare` (falling back to lexical order).
pub fn compare_fractional_indices(left: &str, right: &str) -> Ordering {
    match (fi_hex_to_bytes(left), fi_hex_to_bytes(right)) {
        (Some(lb), Some(rb)) => lb.cmp(&rb),
        _ => left.cmp(right),
    }
}

fn fi_from_unterminated(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(bytes.len() + 1);
    out.extend_from_slice(bytes);
    out.push(FI_TERMINATOR);
    out
}

fn fi_new_before_unterminated(bytes: &[u8]) -> Option<Vec<u8>> {
    for (i, &byte) in bytes.iter().enumerate() {
        if byte > FI_TERMINATOR {
            return bytes.get(..i).map(<[u8]>::to_vec);
        }
        if byte > 0 {
            let mut out = bytes.get(..=i)?.to_vec();
            if let Some(last) = out.get_mut(i) {
                *last = byte - 1;
            }
            return Some(out);
        }
    }
    None
}

fn fi_new_after_unterminated(bytes: &[u8]) -> Vec<u8> {
    for (i, &byte) in bytes.iter().enumerate() {
        if byte < FI_TERMINATOR {
            return bytes.get(..i).map(<[u8]>::to_vec).unwrap_or_default();
        }
        if byte < 0xFF {
            let mut out = bytes.get(..=i).map(<[u8]>::to_vec).unwrap_or_default();
            if let Some(last) = out.get_mut(i) {
                *last = byte + 1;
            }
            return out;
        }
    }
    bytes.to_vec()
}

fn fi_new_between_at(left: &[u8], right: &[u8], i: usize) -> Vec<u8> {
    let lb = left.get(i).copied().unwrap_or(0);
    let rb = right.get(i).copied().unwrap_or(0);
    let diff = rb.saturating_sub(lb);
    let mut out = left.get(..=i).map(<[u8]>::to_vec).unwrap_or_default();
    if diff > 1 {
        if let Some(last) = out.get_mut(i) {
            *last = lb + (diff / 2);
        }
        return out;
    }
    let tail = left.get(i.saturating_add(1)..).unwrap_or(&[]);
    out.extend_from_slice(&fi_new_after_unterminated(tail));
    out
}

fn fi_new_between_unterminated(left: &[u8], right: &[u8]) -> Option<Vec<u8>> {
    let min_len = left.len().min(right.len());
    if min_len == 0 {
        return None;
    }
    let shorter_len = min_len - 1;
    for i in 0..shorter_len {
        let lb = *left.get(i)?;
        let rb = *right.get(i)?;
        if rb > lb {
            return Some(fi_new_between_at(left, right, i));
        }
        if rb < lb {
            return None;
        }
    }
    let i = shorter_len;
    let split = shorter_len + 1;
    let lb = *left.get(i)?;
    let rb = *right.get(i)?;
    if left.len() < right.len() {
        if rb < lb {
            return None;
        }
        let suffix = right.get(split..)?;
        if suffix.iter().all(|&b| b == 0) {
            return if lb < rb {
                Some(fi_new_between_at(left, right, i))
            } else {
                None
            };
        }
        let mut out = right.get(..split)?.to_vec();
        out.extend_from_slice(&fi_new_before_unterminated(suffix)?);
        return Some(out);
    }
    if left.len() == right.len() {
        return if lb < rb {
            Some(fi_new_between_at(left, right, i))
        } else {
            None
        };
    }
    if lb >= rb {
        return None;
    }
    let mut out = left.get(..split)?.to_vec();
    out.extend_from_slice(&fi_new_after_unterminated(left.get(split..)?));
    Some(out)
}

/// Computes a `@loro-dev/fractional-index` key strictly between optional `lower` and `upper`.
pub fn fractional_index_key_between(lower: Option<&str>, upper: Option<&str>) -> String {
    let lb = lower.filter(|s| !s.is_empty()).and_then(fi_hex_to_bytes);
    let ub = upper.filter(|s| !s.is_empty()).and_then(fi_hex_to_bytes);
    match (lb, ub) {
        (Some(l), Some(u)) => {
            if l >= u {
                fi_bytes_to_hex(&fi_from_unterminated(&fi_new_after_unterminated(&l)))
            } else if let Some(mid) = fi_new_between_unterminated(&l, &u) {
                fi_bytes_to_hex(&fi_from_unterminated(&mid))
            } else {
                fi_bytes_to_hex(&fi_from_unterminated(&fi_new_after_unterminated(&l)))
            }
        }
        (Some(l), None) => fi_bytes_to_hex(&fi_from_unterminated(&fi_new_after_unterminated(&l))),
        (None, Some(u)) => fi_new_before_unterminated(&u)
            .map(|b| fi_bytes_to_hex(&fi_from_unterminated(&b)))
            .unwrap_or_else(|| FI_DEFAULT.to_string()),
        (None, None) => FI_DEFAULT.to_string(),
    }
}

/// Normalized input consumed by shared Status-view classification and layout.
#[derive(Debug, Clone)]
pub struct StatusViewSessionInput {
    pub id: String,
    pub title: String,
    pub last_message_at: Option<f64>,
    pub unread_message_at: Option<Option<f64>>,
    pub activity_at: f64,
    pub last_read_at: Option<f64>,
    pub is_pinned: bool,
    pub pin_section_id: Option<String>,
    pub order_key: Option<String>,
    pub snoozed_until: Option<f64>,
    pub settled_at: Option<f64>,
    pub focus_restored_at: Option<f64>,
    pub opened_by_id: Option<String>,
    pub is_working: bool,
    pub is_waiting_permission: bool,
    pub can_manage: bool,
    pub can_prefer: bool,
}

/// Non-pinned Status-view tier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawTier {
    Focus,
    Later,
    Settled,
}

/// Where a conversation is placed. `owner` is the input whose own fields decide
/// it: itself, or the ancestor it follows.
#[derive(Debug, Clone)]
pub struct Placement<'a> {
    pub owner: &'a StatusViewSessionInput,
    pub tier: RawTier,
    pub follows_parent: bool,
    /// Its own order key, else the nearest ancestor's.
    pub order_key: Option<&'a str>,
}

pub type Placements<'a> = HashMap<&'a str, Placement<'a>>;

/// Mirrors `isStatusTierCollapsedByDefault` in `packages/shared/src/status-view/tiers.ts`.
pub fn is_status_tier_collapsed_by_default(key: &str) -> bool {
    matches!(key, "later" | "settled")
}

/// Mirrors `isAttachedConversation` in `packages/shared/src/status-view/tiers.ts`:
/// logical children report through their parent while internal Tabs keep their own receipts.
pub fn is_attached_conversation(
    has_parent_session_id: bool,
    parent_conversation_id: Option<Option<&str>>,
    opened_by_session_id: Option<&str>,
) -> bool {
    if has_parent_session_id {
        return false;
    }
    match parent_conversation_id {
        Some(None) => false,
        Some(Some(id)) => {
            !id.trim().is_empty()
                || opened_by_session_id.is_some_and(|s| !s.trim().is_empty())
        }
        None => opened_by_session_id.is_some_and(|s| !s.trim().is_empty()),
    }
}

pub fn expired_snooze_ts(snoozed_until: Option<f64>, now_ms: f64) -> Option<f64> {
    snoozed_until.filter(|u| u.is_finite() && *u <= now_ms)
}

pub fn status_view_woken_at(
    snoozed_until: Option<f64>,
    focus_restored_at: Option<f64>,
    now_ms: f64,
    last_read_at: Option<f64>,
) -> Option<f64> {
    let woke = expired_snooze_ts(snoozed_until, now_ms)?;
    if now_ms - woke >= STATUS_VIEW_WOKEN_DURATION_MS {
        return None;
    }
    if woke <= focus_restored_at.unwrap_or(0.0) {
        return None;
    }
    if last_read_at
        .filter(|r| r.is_finite())
        .is_some_and(|r| r >= woke)
    {
        return None;
    }
    Some(woke)
}

pub fn sv_row_activity(session: &StatusViewSessionInput, _now_ms: f64) -> f64 {
    session.activity_at.max(0.0)
}

pub fn sv_unread(session: &StatusViewSessionInput, _now_ms: f64) -> bool {
    if session.opened_by_id.is_some() {
        return false;
    }
    let effective = match session.unread_message_at {
        Some(None) => None,
        Some(Some(ts)) if ts.is_finite() => Some(ts),
        _ => session.last_message_at.filter(|n| n.is_finite()),
    };
    let Some(eff) = effective else {
        return false;
    };
    session
        .last_read_at
        .filter(|n| n.is_finite())
        .is_none_or(|read| eff > read)
}

pub fn sv_tier(session: &StatusViewSessionInput, now_ms: f64) -> RawTier {
    if session.is_waiting_permission {
        return RawTier::Focus;
    }
    if let Some(until) = session.snoozed_until
        && until.is_finite()
        && until > now_ms
    {
        return RawTier::Later;
    }
    let effective_msg = session
        .activity_at
        .max(0.0)
        .max(expired_snooze_ts(session.snoozed_until, now_ms).unwrap_or(0.0));
    if let Some(settled) = session.settled_at
        && settled.is_finite()
        && settled > 0.0
        && effective_msg <= settled
    {
        return RawTier::Settled;
    }
    RawTier::Focus
}

pub fn sv_attention_at(session: &StatusViewSessionInput, now_ms: f64) -> f64 {
    session
        .activity_at
        .max(0.0)
        .max(expired_snooze_ts(session.snoozed_until, now_ms).unwrap_or(0.0))
        .max(session.focus_restored_at.unwrap_or(0.0))
}

pub fn sv_idle(session: &StatusViewSessionInput, now_ms: f64) -> bool {
    if session.is_waiting_permission || session.is_working {
        return false;
    }
    if sv_tier(session, now_ms) != RawTier::Focus {
        return false;
    }
    let at = sv_attention_at(session, now_ms);
    at > 0.0 && (now_ms - at) >= STATUS_VIEW_IDLE_AFTER_MS
}

pub fn sv_tier_change_at(session: &StatusViewSessionInput, now_ms: f64) -> Option<f64> {
    if let Some(until) = session.snoozed_until
        && until.is_finite()
        && until > now_ms
    {
        return Some(until);
    }
    if sv_tier(session, now_ms) != RawTier::Focus {
        return None;
    }
    let mut next: Option<f64> = None;
    let mut consider = |at: f64| {
        if at.is_finite() && at > now_ms && next.is_none_or(|cur| at < cur) {
            next = Some(at);
        }
    };
    if let Some(woke) = status_view_woken_at(
        session.snoozed_until,
        session.focus_restored_at,
        now_ms,
        session.last_read_at,
    ) {
        consider(woke + STATUS_VIEW_WOKEN_DURATION_MS);
    }
    if !session.is_waiting_permission && !session.is_working {
        let at = sv_attention_at(session, now_ms);
        if at > 0.0 {
            consider(at + STATUS_VIEW_IDLE_AFTER_MS);
        }
    }
    next
}

/// Mirrors `resolvePlacements` in `packages/shared/src/status-view/layout.ts`: a
/// sub-conversation is placed by its parent unless either is settled, and stands
/// in Focus while it waits for an approval under a parent in Later.
pub fn resolve_placements(sessions: &[StatusViewSessionInput], now_ms: f64) -> Placements<'_> {
    let by_id: HashMap<&str, &StatusViewSessionInput> =
        sessions.iter().map(|s| (s.id.as_str(), s)).collect();
    let parent_of = |s: &StatusViewSessionInput| {
        s.opened_by_id
            .as_deref()
            .and_then(|id| by_id.get(id).copied())
    };
    let in_cycle = |s: &StatusViewSessionInput| {
        let mut seen = HashSet::new();
        let mut cursor = parent_of(s);
        while let Some(at) = cursor {
            if at.id == s.id {
                return true;
            }
            if !seen.insert(at.id.as_str()) {
                return false;
            }
            cursor = parent_of(at);
        }
        false
    };

    let mut placements: Placements<'_> = HashMap::new();
    for start in sessions {
        let mut chain = Vec::new();
        let mut cursor = Some(start);
        while let Some(at) = cursor.filter(|at| !placements.contains_key(at.id.as_str())) {
            chain.push(at);
            cursor = if in_cycle(at) { None } else { parent_of(at) };
        }
        let mut parent = cursor.and_then(|at| placements.get(at.id.as_str()).cloned());
        for s in chain.into_iter().rev() {
            let own_tier = sv_tier(s, now_ms);
            let own_key = s.order_key.as_deref().filter(|k| is_pin_order_key(k));
            let next = match &parent {
                Some(p) => {
                    let follows_parent = p.tier != RawTier::Settled;
                    let stands_apart = !follows_parent
                        || own_tier == RawTier::Settled
                        || (s.is_waiting_permission && p.tier == RawTier::Later);
                    Placement {
                        owner: if stands_apart { s } else { p.owner },
                        tier: if stands_apart { own_tier } else { p.tier },
                        follows_parent,
                        order_key: own_key.or(p.order_key),
                    }
                }
                None => Placement {
                    owner: s,
                    tier: own_tier,
                    follows_parent: false,
                    order_key: own_key,
                },
            };
            placements.insert(s.id.as_str(), next.clone());
            parent = Some(next);
        }
    }
    placements
}

/// An expired snooze still showing its quiet woken alarm mark (24h, not yet
/// opened or manually placed); only a row that places itself has one.
pub fn sv_woken(
    session: &StatusViewSessionInput,
    placement: &Placement<'_>,
    now_ms: f64,
) -> bool {
    !placement.follows_parent
        && status_view_woken_at(
            session.snoozed_until,
            session.focus_restored_at,
            now_ms,
            session.last_read_at,
        )
        .is_some()
}

/// A followed row ignores the Later its own fields still name.
pub fn placed_input(
    session: &StatusViewSessionInput,
    placement: &Placement<'_>,
    _now_ms: f64,
) -> StatusViewSessionInput {
    let mut input = session.clone();
    if placement.follows_parent {
        input.snoozed_until = None;
    }
    input
}

pub fn compare_manual_order(
    left: (Option<&str>, &str),
    right: (Option<&str>, &str),
) -> Ordering {
    match (left.0, right.0) {
        (Some(l), Some(r)) => compare_fractional_indices(l, r).then_with(|| left.1.cmp(right.1)),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => left.1.cmp(right.1),
    }
}

/// Finds the ancestor row an unsettled parent of a settled `id` is listed under, or is.
pub fn unsettled_parent_id(
    id: &str,
    opened_by: &HashMap<&str, Option<&str>>,
    placements: &Placements<'_>,
) -> Option<String> {
    let mut parent = None;
    let mut cursor = id;
    let mut seen = HashSet::new();
    seen.insert(id);
    while placements.get(cursor).is_some_and(|p| p.follows_parent) {
        let Some(next) = opened_by.get(cursor).copied().flatten() else {
            break;
        };
        if !seen.insert(next) {
            break;
        }
        parent = Some(next.to_string());
        cursor = next;
    }
    parent
}

/// Groups ordered Settled row ids by their unsettled placeholder parent, keeping
/// each group at the position of its newest member.
pub fn group_ids_by_placeholder<'a>(
    ordered_ids: Vec<&'a str>,
    opened_by: &HashMap<&str, Option<&str>>,
    placements: &Placements<'_>,
) -> Vec<(&'a str, Option<String>)> {
    let mut groups: Vec<Vec<(&'a str, Option<String>)>> = Vec::new();
    let mut group_by_key: HashMap<String, usize> = HashMap::new();
    for id in ordered_ids {
        let parent = unsettled_parent_id(id, opened_by, placements);
        let key = parent.clone().unwrap_or_else(|| id.to_string());
        let index = *group_by_key.entry(key).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        if let Some(bucket) = groups.get_mut(index) {
            bucket.push((id, parent));
        }
    }
    groups.into_iter().flatten().collect()
}

/// Settled rows with the ones of one unsettled parent together, at the newest of
/// them. Mirrors `groupByPlaceholder` in the shared layout.
pub fn group_by_placeholder(
    rows: Vec<crate::catalog::StatusViewRow>,
    sessions: &[StatusViewSessionInput],
    placements: &Placements<'_>,
) -> Vec<crate::catalog::StatusViewRow> {
    let opened_by: HashMap<&str, Option<&str>> = sessions
        .iter()
        .map(|s| (s.id.as_str(), s.opened_by_id.as_deref()))
        .collect();
    let mut groups: Vec<Vec<crate::catalog::StatusViewRow>> = Vec::new();
    let mut group_by_key: HashMap<String, usize> = HashMap::new();
    for mut row in rows {
        let parent = unsettled_parent_id(row.id.as_str(), &opened_by, placements);
        let key = parent.clone().unwrap_or_else(|| row.id.clone());
        row.placeholder_parent_id = parent;
        let index = *group_by_key.entry(key).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        if let Some(bucket) = groups.get_mut(index) {
            bucket.push(row);
        }
    }
    groups.into_iter().flatten().collect()
}

/// Pinned rows in order, each with the rows that follow it nested behind.
pub fn with_followers<'a>(
    followers: &HashMap<&str, Vec<&'a StatusViewSessionInput>>,
    placed: Vec<&'a StatusViewSessionInput>,
) -> Vec<&'a StatusViewSessionInput> {
    let mut rows = Vec::with_capacity(placed.len());
    for s in placed {
        rows.push(s);
        rows.extend(followers.get(s.id.as_str()).into_iter().flatten());
    }
    rows
}

/// Sorts pinned owner entries by fractional order key, then recency descending, then id ascending.
pub fn sort_pinned_entries<'a>(
    mut entries: Vec<(&'a StatusViewSessionInput, Option<&str>, Option<&str>, f64)>,
) -> Vec<&'a StatusViewSessionInput> {
    entries.sort_by(|a, b| match (a.2, b.2) {
        (Some(lk), Some(rk)) => {
            compare_fractional_indices(lk, rk).then_with(|| a.0.id.cmp(&b.0.id))
        }
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => b.3.total_cmp(&a.3).then_with(|| a.0.id.cmp(&b.0.id)),
    });
    entries.into_iter().map(|e| e.0).collect()
}

/// Resolves depth-1 opener mapping across an ordered slice of `(id, opened_by_id)` items.
/// Matches `buildOpenedBySessionTree` in `packages/shared/src/status-view/opened-by-tree.ts`.
pub fn resolve_depth1_tree_parents<'a>(
    ordered: &[(&'a str, Option<&'a str>)],
) -> HashMap<&'a str, Option<&'a str>> {
    let mut index_by_id: HashMap<&'a str, usize> = HashMap::with_capacity(ordered.len());
    for (idx, &(id, _)) in ordered.iter().enumerate() {
        index_by_id.entry(id).or_insert(idx);
    }
    let mut candidates: HashMap<&'a str, Option<&'a str>> = HashMap::with_capacity(ordered.len());
    for &(id, opened_by) in ordered {
        let mut cursor = opened_by.map(str::trim).filter(|s| !s.is_empty());
        let mut topmost_visible = None;
        if cursor.is_some() {
            let mut seen = HashSet::new();
            seen.insert(id);
            while let Some(cur) = cursor {
                let Some(&idx) = index_by_id.get(cur) else {
                    break;
                };
                if !seen.insert(cur) {
                    break;
                }
                topmost_visible = Some(cur);
                cursor = ordered
                    .get(idx)
                    .and_then(|(_, next)| *next)
                    .map(str::trim)
                    .filter(|s| !s.is_empty());
            }
        }
        candidates.insert(id, topmost_visible);
    }
    let mut resolved: HashMap<&'a str, Option<&'a str>> = HashMap::with_capacity(ordered.len());
    for (&id, &cand) in &candidates {
        let parent = cand.filter(|cid| candidates.get(cid).is_some_and(Option::is_none));
        resolved.insert(id, parent);
    }
    resolved
}

/// Error returned when planning a `navigation/moveSection` or `navigation/moveSession` order key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MovePlacementError {
    /// Referenced `before` or `after` neighbor does not exist in the target list.
    NeighborNotFound,
    /// `before` and `after` constraints cannot form a valid contiguous placement.
    InvalidOrder,
}

/// Computes the deterministic fractional-index `orderKey` for placing `moving_id`
/// in `ordered_items` (`(id, optional orderKey)` in display order) relative to
/// optional `before_id` / `after_id` neighbors.
///
/// Mirrors `planPinnedSessionMove` / `planManualOrderMove` in
/// `packages/shared/src/status-view/command.ts`: when unkeyed items precede the
/// drop point, deterministic backfill keys are returned for those predecessors
/// so callers can persist them atomically alongside the moved item.
pub fn plan_move_order_key(
    ordered_items: &[(&str, Option<&str>)],
    moving_id: &str,
    before_id: Option<&str>,
    after_id: Option<&str>,
) -> Result<(String, Vec<(String, String)>), MovePlacementError> {
    if before_id == Some(moving_id) || after_id == Some(moving_id) {
        return Err(MovePlacementError::InvalidOrder);
    }
    if before_id.is_some() && before_id == after_id {
        return Err(MovePlacementError::InvalidOrder);
    }
    let others: Vec<(&str, Option<&str>)> = ordered_items
        .iter()
        .copied()
        .filter(|(id, _)| *id != moving_id)
        .collect();
    let to_index = match (before_id, after_id) {
        (Some(before), None) => others
            .iter()
            .position(|(id, _)| *id == before)
            .ok_or(MovePlacementError::NeighborNotFound)?,
        (None, Some(after)) => others
            .iter()
            .position(|(id, _)| *id == after)
            .ok_or(MovePlacementError::NeighborNotFound)?
            .saturating_add(1),
        (Some(before), Some(after)) => {
            let pos_after = others
                .iter()
                .position(|(id, _)| *id == after)
                .ok_or(MovePlacementError::NeighborNotFound)?;
            let pos_before = others
                .iter()
                .position(|(id, _)| *id == before)
                .ok_or(MovePlacementError::NeighborNotFound)?;
            if pos_after.saturating_add(1) != pos_before {
                return Err(MovePlacementError::InvalidOrder);
            }
            pos_before
        }
        (None, None) => others.len(),
    };
    let mut backfills: Vec<(String, String)> = Vec::new();
    let mut lower: Option<String> = None;
    for &(id, raw_key) in others.get(..to_index).unwrap_or(&[]) {
        if let Some(valid) = raw_key.filter(|k| is_pin_order_key(k)) {
            lower = Some(valid.to_owned());
        } else {
            let next = fractional_index_key_between(lower.as_deref(), None);
            backfills.push((id.to_owned(), next.clone()));
            lower = Some(next);
        }
    }
    let upper = others
        .get(to_index)
        .and_then(|(_, raw_key)| raw_key.filter(|k| is_pin_order_key(k)));
    let order_key = fractional_index_key_between(lower.as_deref(), upper);
    Ok((order_key, backfills))
}

/// Computes the deterministic fractional-index `orderKey` for reordering a pin
/// section relative to optional `before_section_id` / `after_section_id`.
pub fn plan_section_move_order_key(
    sections: &[(&str, &str)],
    section_id: &str,
    before_section_id: Option<&str>,
    after_section_id: Option<&str>,
) -> Result<String, MovePlacementError> {
    let mut sorted: Vec<(&str, &str)> = sections.to_vec();
    sorted.sort_by(|a, b| compare_fractional_indices(a.1, b.1).then_with(|| a.0.cmp(b.0)));
    let ordered: Vec<(&str, Option<&str>)> = sorted
        .into_iter()
        .map(|(id, key)| (id, Some(key)))
        .collect();
    let (order_key, _backfills) =
        plan_move_order_key(&ordered, section_id, before_section_id, after_section_id)?;
    Ok(order_key)
}

#[cfg(test)]
mod move_order_tests {
    use super::*;

    #[test]
    fn plan_section_move_orders_before_after_between_and_end() {
        let sections = [("sec-a", "A0"), ("sec-b", "B0"), ("sec-c", "C0")];
        let before_a = plan_section_move_order_key(&sections, "sec-c", Some("sec-a"), None)
            .expect("before sec-a");
        assert_eq!(compare_fractional_indices(&before_a, "A0"), Ordering::Less);

        let between = plan_section_move_order_key(&sections, "sec-c", Some("sec-b"), Some("sec-a"))
            .expect("between a and b");
        assert_eq!(compare_fractional_indices("A0", &between), Ordering::Less);
        assert_eq!(compare_fractional_indices(&between, "B0"), Ordering::Less);

        let after_c = plan_section_move_order_key(&sections, "sec-a", None, Some("sec-c"))
            .expect("after sec-c");
        assert_eq!(compare_fractional_indices("C0", &after_c), Ordering::Less);

        let end = plan_section_move_order_key(&sections, "sec-a", None, None).expect("end");
        assert_eq!(compare_fractional_indices("C0", &end), Ordering::Less);

        assert_eq!(
            plan_section_move_order_key(&sections, "sec-a", Some("missing"), None),
            Err(MovePlacementError::NeighborNotFound)
        );
        assert_eq!(
            plan_section_move_order_key(&sections, "sec-c", Some("sec-a"), Some("sec-b")),
            Err(MovePlacementError::InvalidOrder)
        );
    }

    #[test]
    fn plan_move_order_key_backfills_unkeyed_predecessors() {
        let items = [("s1", None), ("s2", None), ("s3", Some("C0"))];
        let (key, backfills) =
            plan_move_order_key(&items, "moved", Some("s3"), None).expect("before s3");
        assert_eq!(backfills.len(), 2);
        assert_eq!(backfills[0].0, "s1");
        assert_eq!(backfills[1].0, "s2");
        assert_eq!(
            compare_fractional_indices(&backfills[0].1, &backfills[1].1),
            Ordering::Less
        );
        assert_eq!(
            compare_fractional_indices(&backfills[1].1, &key),
            Ordering::Less
        );
        assert_eq!(compare_fractional_indices(&key, "C0"), Ordering::Less);
    }
}
