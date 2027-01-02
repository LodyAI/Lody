//! Short-lived cache of searchable Session IDs per `(data_dir, workspace_id)`.
//!
//! Caches ONLY Session IDs, their Roost/legacy split, activity timestamps, and the
//! pre-formatted sorted legacy room list. NEVER caches titles, snippets, message bodies,
//! or final hit-session authorization decisions — `search.rs` always re-runs fresh
//! `authorize_session` on every candidate hit before returning.

use super::access::SplitSearchSessions;
use crate::rooms::SESSION_DOC_PREFIX;
use lody_ports::WorkspaceId;
use loro_repo_client::RepoClient;
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockReadBudget, FlockReadSelector, RoomKey, RpcResult, WireValue,
};
use parking_lot::Mutex;
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

pub(super) const SEARCHABLE_SESSIONS_CACHE_TTL_MS: u64 = 30_000;

/// Access-mode fingerprint bounding a cached searchable-session set.
/// Any change (account switch, mode switch, membership change, or E2EE ledger advance)
/// forces an immediate cache miss.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum SearchModeKey {
    LocalOnly,
    PlaintextCloud {
        account_id: String,
    },
    Encrypted {
        account_id: String,
        membership_id: Option<String>,
        ledger_head_hex: Option<String>,
    },
}

#[derive(Clone)]
pub(super) struct CachedSearchSessions {
    pub(super) split: Arc<SplitSearchSessions>,
    pub(super) legacy_rooms_sorted: Arc<Vec<String>>,
}

struct CacheEntry {
    sessions: CachedSearchSessions,
    meta_room_tx_id: u64,
    access_gen: u64,
    mode_key: SearchModeKey,
    cached_at_ms: u64,
    epoch: u64,
}

#[derive(Default)]
struct CacheState {
    next_epoch: u64,
    epochs: HashMap<(PathBuf, String), u64>,
    entries: HashMap<(PathBuf, String), CacheEntry>,
}

fn cache_state() -> &'static Mutex<CacheState> {
    static STATE: OnceLock<Mutex<CacheState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(CacheState::default()))
}

fn cache_key(data_dir: &Path, workspace_id: &str) -> (PathBuf, String) {
    (data_dir.to_path_buf(), workspace_id.to_owned())
}

pub(super) fn build_cached_sessions(split: SplitSearchSessions) -> CachedSearchSessions {
    let mut legacy_rooms: Vec<String> = split
        .legacy
        .iter()
        .map(|sid| format!("{SESSION_DOC_PREFIX}{sid}"))
        .collect();
    legacy_rooms.sort();
    CachedSearchSessions {
        split: Arc::new(split),
        legacy_rooms_sorted: Arc::new(legacy_rooms),
    }
}

/// Captures the invalidation epoch for `(data_dir, workspace_id)` before starting a
/// `:meta` scan so a scan that raced with lock/revocation/delete cannot repopulate.
pub(super) fn current_epoch(data_dir: &Path, workspace_id: &str) -> u64 {
    let key = cache_key(data_dir, workspace_id);
    let st = cache_state().lock();
    st.epochs.get(&key).copied().unwrap_or(0)
}

/// Returns a cached entry only when mode, access generation, TTL, and `:meta`
/// `room_tx_id` all match.
pub(super) fn lookup(
    data_dir: &Path,
    workspace_id: &str,
    mode_key: &SearchModeKey,
    access_gen: u64,
    meta_room_tx_id: u64,
    now_ms: u64,
) -> Option<CachedSearchSessions> {
    let key = cache_key(data_dir, workspace_id);
    let st = cache_state().lock();
    let entry = st.entries.get(&key)?;
    if entry.mode_key != *mode_key
        || entry.access_gen != access_gen
        || entry.meta_room_tx_id != meta_room_tx_id
        || now_ms.saturating_sub(entry.cached_at_ms) >= SEARCHABLE_SESSIONS_CACHE_TTL_MS
    {
        return None;
    }
    let current_ep = st.epochs.get(&key).copied().unwrap_or(0);
    if entry.epoch != current_ep {
        return None;
    }
    Some(entry.sessions.clone())
}

/// Validation metadata stored alongside a cached searchable-session set.
#[derive(Clone, Debug)]
pub(super) struct CacheStamp {
    pub(super) expected_epoch: u64,
    pub(super) mode_key: SearchModeKey,
    pub(super) access_gen: u64,
    pub(super) meta_room_tx_id: u64,
    pub(super) now_ms: u64,
}

/// Stores a newly scanned entry only if no invalidation bumped the epoch in flight.
/// Returns `true` if stored, `false` if rejected as stale.
pub(super) fn store_if_current(
    data_dir: &Path,
    workspace_id: &str,
    stamp: CacheStamp,
    sessions: CachedSearchSessions,
) -> bool {
    let key = cache_key(data_dir, workspace_id);
    let mut st = cache_state().lock();
    let current_ep = st.epochs.get(&key).copied().unwrap_or(0);
    if current_ep != stamp.expected_epoch {
        return false;
    }
    st.entries.insert(
        key,
        CacheEntry {
            sessions,
            meta_room_tx_id: stamp.meta_room_tx_id,
            access_gen: stamp.access_gen,
            mode_key: stamp.mode_key,
            cached_at_ms: stamp.now_ms,
            epoch: stamp.expected_epoch,
        },
    );
    true
}

/// Immediately drops cached searchable-session IDs for `(data_dir, workspace_id)` and
/// bumps its epoch so concurrent in-flight scans cannot write stale results back.
pub(crate) fn clear_searchable_sessions_cache(data_dir: &Path, workspace_id: &str) {
    let key = cache_key(data_dir, workspace_id);
    let mut st = cache_state().lock();
    st.next_epoch = st.next_epoch.saturating_add(1);
    let ep = st.next_epoch;
    st.epochs.insert(key.clone(), ep);
    st.entries.remove(&key);
}

/// Immediately drops cached searchable-session IDs for every workspace under `data_dir`.
pub(super) fn clear_all_searchable_sessions_caches(data_dir: &Path) {
    let mut st = cache_state().lock();
    let keys: Vec<(PathBuf, String)> = st
        .entries
        .keys()
        .chain(st.epochs.keys())
        .filter(|(dir, _)| dir == data_dir)
        .cloned()
        .collect();
    for key in keys {
        st.next_epoch = st.next_epoch.saturating_add(1);
        let ep = st.next_epoch;
        st.epochs.insert(key.clone(), ep);
        st.entries.remove(&key);
    }
}

/// Cheap single-RPC `:meta` revision probe using a nonexistent key selector so
/// we never scan rows when checking whether the cached session list is still fresh.
pub(super) async fn read_meta_room_tx_id(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
) -> Option<u64> {
    let probe_key: WireValue = serde_json::from_value(json!("__lody_search_tx_probe__")).ok()?;
    let res = repo_client
        .raw_call(ClientRequest::FlockReadMany {
            namespace: workspace_id.0.clone(),
            room: RoomKey::meta(),
            selectors: vec![FlockReadSelector::Key {
                key: vec![probe_key],
            }],
            budget: FlockReadBudget {
                max_rows: 1,
                max_bytes: 1024,
            },
        })
        .await
        .ok()?;
    match res {
        RpcResult::FlockReadMany { room_tx_id, .. } => Some(room_tx_id.0),
        _ => None,
    }
}

#[cfg(test)]
pub(super) fn has_cached_entry(data_dir: &Path, workspace_id: &str) -> bool {
    let key = cache_key(data_dir, workspace_id);
    cache_state().lock().entries.contains_key(&key)
}
