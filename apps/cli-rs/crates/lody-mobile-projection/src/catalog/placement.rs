//! Where the Status view places each conversation: a sub-conversation follows its
//! parent. Mirrors `packages/shared/src/status-view/layout.ts`.

use super::{
    RawTier, StatusViewRow, StatusViewSessionInput, compare_fractional_indices, is_pin_order_key,
    status_view_woken_at, sv_tier,
};
use std::collections::{HashMap, HashSet};

/// Where a conversation is placed. `owner` is the input whose own fields decide
/// it: itself, or the ancestor it follows.
#[derive(Debug, Clone)]
pub(super) struct Placement<'a> {
    pub(super) owner: &'a StatusViewSessionInput,
    pub(super) tier: RawTier,
    pub(super) follows_parent: bool,
    /// Its own order key, else the nearest ancestor's.
    pub(super) order_key: Option<&'a str>,
}

pub(super) type Placements<'a> = HashMap<&'a str, Placement<'a>>;

/// Mirrors `resolvePlacements` in `packages/shared/src/status-view/layout.ts`: a
/// sub-conversation is placed by its parent unless either is settled, and stands
/// in Focus while it waits for an approval under a parent in Later.
pub(super) fn resolve_placements(
    sessions: &[StatusViewSessionInput],
    now_ms: f64,
) -> Placements<'_> {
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
pub(super) fn sv_woken(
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
pub(super) fn placed_input(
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

pub(super) fn compare_manual_order(
    left: (Option<&str>, &str),
    right: (Option<&str>, &str),
) -> std::cmp::Ordering {
    match (left.0, right.0) {
        (Some(l), Some(r)) => compare_fractional_indices(l, r).then_with(|| left.1.cmp(right.1)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => left.1.cmp(right.1),
    }
}

/// Settled rows with the ones of one unsettled parent together, at the newest of
/// them. Mirrors `groupByPlaceholder` in the shared layout.
pub(super) fn group_by_placeholder(
    rows: Vec<StatusViewRow>,
    sessions: &[StatusViewSessionInput],
    placements: &Placements<'_>,
) -> Vec<StatusViewRow> {
    let opened_by: HashMap<&str, Option<&str>> = sessions
        .iter()
        .map(|s| (s.id.as_str(), s.opened_by_id.as_deref()))
        .collect();
    let mut groups: Vec<Vec<StatusViewRow>> = Vec::new();
    let mut group_by_key: HashMap<String, usize> = HashMap::new();
    for mut row in rows {
        // The row an unsettled parent is listed under, or is.
        let mut parent = None;
        let mut cursor = row.id.as_str();
        while placements.get(cursor).is_some_and(|p| p.follows_parent) {
            let Some(next) = opened_by.get(cursor).copied().flatten() else {
                break;
            };
            parent = Some(next.to_string());
            cursor = next;
        }
        let key = parent.clone().unwrap_or_else(|| row.id.clone());
        row.placeholder_parent_id = parent;
        let index = *group_by_key.entry(key).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[index].push(row);
    }
    groups.into_iter().flatten().collect()
}

/// Pinned rows in order, each with the rows that follow it nested behind.
pub(super) fn with_followers<'a>(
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
