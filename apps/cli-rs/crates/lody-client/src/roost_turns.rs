//! The one reader for stored Roost chat entries.
//!
//! A visible chat entry is stored as several turns: one primary turn, the `state:*` patches of that
//! primary, and the permission responses that answer it. This module picks the primary that counts
//! for each entry, loads the turns that belong to it, and projects them.
//!
//! - It reads local data only. The caller pulls from the remote if it needs to, and catches up the
//!   index (`ensure_client_roost_index_caught_up`), before it reads here.
//! - Suppressed turns are local writes whose upload is not confirmed. Every function leaves out the
//!   ones its caller names. A caller that must see an unconfirmed primary passes a set without it.
//! - Several primaries can claim one business id. Only the authoritative one is an entry, so entries
//!   are always projected against the primaries they were read for.

use std::collections::{HashMap, HashSet};

use lody_mobile_projection::roost_history::{
    ProjectedRoostEntry, RawRoostTurn, RoostProjectionOptions,
    reconstruct_roost_entries_detailed_with_options,
};
use loro_repo_client::{ReadMode, RoostHandle};

use crate::roost_index_client::{
    McTurnIndex, McTurnKind, read_perm_turn_ids_for_assistants, read_reply_turn_ids_for_users,
    read_state_turn_ids_for_primaries, read_turn_entries_batch,
    resolve_authoritative_primary_turn_ids,
};
use crate::session_sync_roost::{RoostReadError, fetch_roost_turns_batch};

/// The primary turn of one entry to read.
#[derive(Clone, Debug)]
pub(crate) struct RoostPrimary {
    /// Lowercase physical turn id, as the index stores it.
    pub turn_id: String,
    pub business_id: Option<String>,
    permissions: bool,
}

impl RoostPrimary {
    /// An entry read with its state patches only.
    pub(crate) fn new(turn_id: String, business_id: Option<String>) -> Self {
        Self {
            turn_id,
            business_id,
            permissions: false,
        }
    }

    /// Sets whether the permission responses to this entry are read too.
    pub(crate) fn with_permissions(mut self, permissions: bool) -> Self {
        self.permissions = permissions;
        self
    }
}

/// The stored turns of one entry.
pub(crate) struct RoostEntryTurns {
    primary: RoostPrimary,
    /// Every state patch the index knows, oldest first, including suppressed ones.
    pub state_turn_ids: Vec<String>,
    /// The primary, its state patches and its permission responses, oldest first.
    pub turns: Vec<RawRoostTurn>,
}

impl RoostEntryTurns {
    pub(crate) fn business_id(&self) -> Option<&str> {
        self.primary.business_id.as_deref()
    }

    /// `opts` for projecting this entry alone.
    pub(crate) fn projection_options(
        &self,
        opts: &RoostProjectionOptions,
    ) -> RoostProjectionOptions {
        options_for([&self.primary], opts)
    }
}

fn options_for<'a>(
    primaries: impl IntoIterator<Item = &'a RoostPrimary>,
    opts: &RoostProjectionOptions,
) -> RoostProjectionOptions {
    let authoritative = primaries
        .into_iter()
        .filter_map(|p| Some((p.business_id.clone()?, p.turn_id.clone())))
        .collect();
    RoostProjectionOptions {
        authoritative_primary_by_business_id: Some(authoritative),
        ..opts.clone()
    }
}

/// The turn id of the primary that counts for `business_id`.
pub(crate) async fn authoritative_turn_id(
    roost: &RoostHandle,
    business_id: &str,
    opts: &RoostProjectionOptions,
) -> Result<Option<String>, RoostReadError> {
    let wanted = HashSet::from([business_id.to_string()]);
    let mut resolved =
        resolve_authoritative_primary_turn_ids(roost, &wanted, &HashMap::new(), opts).await?;
    Ok(resolved.authoritative.remove(business_id))
}

/// Keeps the index rows that are visible entries: primaries that are neither superseded nor
/// suppressed and that count for their business id. The order stays the same.
pub(crate) async fn authoritative_primaries(
    roost: &RoostHandle,
    mut rows: Vec<(String, McTurnIndex)>,
    opts: &RoostProjectionOptions,
) -> Result<Vec<(String, McTurnIndex)>, RoostReadError> {
    rows.retain(|(turn_id, info)| {
        info.kind == McTurnKind::Primary
            && !info.superseded
            && !opts.suppressed_turn_ids.contains(turn_id)
    });
    let business_ids: HashSet<String> = rows
        .iter()
        .filter_map(|(_, info)| info.business_id.clone())
        .collect();
    let resolved =
        resolve_authoritative_primary_turn_ids(roost, &business_ids, &HashMap::new(), opts).await?;
    rows.retain(|(turn_id, info)| match &info.business_id {
        Some(business_id) => resolved.authoritative.get(business_id) == Some(turn_id),
        None => true,
    });
    Ok(rows)
}

/// The assistant entries that answer the user turn `user_business_id`.
pub(crate) async fn authoritative_replies(
    roost: &RoostHandle,
    user_business_id: &str,
    opts: &RoostProjectionOptions,
) -> Result<Vec<(String, McTurnIndex)>, RoostReadError> {
    let reply_ids = read_reply_turn_ids_for_users(roost, &[user_business_id.to_string()])
        .await?
        .remove(user_business_id)
        .unwrap_or_default();
    let rows = read_turn_entries_batch(roost, &reply_ids)
        .await?
        .into_iter()
        .filter(|(_, info)| {
            info.role.as_deref() == Some("assistant")
                && info.user_turn_id.as_deref() == Some(user_business_id)
        })
        .collect();
    authoritative_primaries(roost, rows, opts).await
}

/// The turns that belong to one primary.
pub(crate) struct LinkedTurnIds {
    /// See [`RoostEntryTurns::state_turn_ids`].
    states: Vec<String>,
    /// State patches and permission responses, without suppressed ones.
    pub visible: Vec<String>,
}

impl LinkedTurnIds {
    /// A state already resolved from the primary's sorted state index.
    pub(crate) fn single_state(id: String) -> Self {
        Self {
            states: vec![id.clone()],
            visible: vec![id],
        }
    }
}

/// Looks up, for each primary in order, the turns that belong to it, without their bodies.
pub(crate) async fn linked_turn_ids(
    roost: &RoostHandle,
    primaries: &[RoostPrimary],
    suppressed: &HashSet<String>,
) -> Result<Vec<LinkedTurnIds>, RoostReadError> {
    let turn_ids: Vec<String> = primaries.iter().map(|p| p.turn_id.clone()).collect();
    let answered: Vec<String> = primaries
        .iter()
        .filter(|p| p.permissions)
        .filter_map(|p| p.business_id.clone())
        .collect();
    let mut states = read_state_turn_ids_for_primaries(roost, &turn_ids).await?;
    let mut responses = read_perm_turn_ids_for_assistants(roost, &answered).await?;
    Ok(primaries
        .iter()
        .map(|primary| {
            let states = states.remove(&primary.turn_id).unwrap_or_default();
            let responses = primary
                .business_id
                .as_ref()
                .and_then(|business_id| responses.remove(business_id))
                .unwrap_or_default();
            let visible = states
                .iter()
                .chain(&responses)
                .map(|id| id.to_ascii_lowercase())
                .filter(|id| !suppressed.contains(id))
                .collect();
            LinkedTurnIds { states, visible }
        })
        .collect())
}

/// Loads the turns of each entry, in the order of `primaries`. `suppressed` applies to the state
/// patches and permission responses, never to the primaries themselves. An entry whose primary has
/// no local body is left out.
pub(crate) async fn read_entry_turns(
    roost: &RoostHandle,
    primaries: Vec<RoostPrimary>,
    suppressed: &HashSet<String>,
) -> Result<Vec<RoostEntryTurns>, RoostReadError> {
    let linked = linked_turn_ids(roost, &primaries, suppressed).await?;
    read_linked_entry_turns(roost, primaries, linked).await
}

/// Load an already resolved page without querying the links a second time.
pub(crate) async fn read_linked_entry_turns(
    roost: &RoostHandle,
    primaries: Vec<RoostPrimary>,
    linked: Vec<LinkedTurnIds>,
) -> Result<Vec<RoostEntryTurns>, RoostReadError> {
    let fetch_ids: Vec<String> = primaries
        .iter()
        .zip(&linked)
        .flat_map(|(primary, linked)| std::iter::once(&primary.turn_id).chain(&linked.visible))
        .cloned()
        .collect();
    let mut bodies = fetch_roost_turns_batch(roost, fetch_ids, ReadMode::LocalOnly).await?;
    Ok(primaries
        .into_iter()
        .zip(linked)
        .filter_map(|(primary, linked)| {
            let mut turns = vec![bodies.remove(&primary.turn_id)?];
            turns.extend(linked.visible.iter().filter_map(|id| bodies.remove(id)));
            turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
            Some(RoostEntryTurns {
                primary,
                state_turn_ids: linked.states,
                turns,
            })
        })
        .collect())
}

/// Projects entries together, oldest first.
pub(crate) fn project_entries(
    entries: Vec<RoostEntryTurns>,
    opts: &RoostProjectionOptions,
) -> Vec<ProjectedRoostEntry> {
    let opts = options_for(entries.iter().map(|entry| &entry.primary), opts);
    let mut turns: Vec<RawRoostTurn> = entries.into_iter().flat_map(|entry| entry.turns).collect();
    turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    reconstruct_roost_entries_detailed_with_options(&turns, &opts).0
}

/// Loads and projects entries, oldest first, with one set of suppressed turns for both.
pub(crate) async fn read_entries(
    roost: &RoostHandle,
    primaries: Vec<RoostPrimary>,
    opts: &RoostProjectionOptions,
) -> Result<Vec<ProjectedRoostEntry>, RoostReadError> {
    let entries = read_entry_turns(roost, primaries, &opts.suppressed_turn_ids).await?;
    Ok(project_entries(entries, opts))
}
