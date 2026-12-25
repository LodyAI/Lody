//! Bounded local room purging for permanently deleted sessions (`["e", "session-<id>"] = false`).
//!
//! Purges only on an explicit `false` deletion tombstone in `RoomKey::meta()` — never on an
//! absent row, an unready catalog baseline, an archived session, or a Meta read failure.
//! Sibling room deletions run independently so one transient failure does not skip the rest,
//! and failed purges are never cached as completed.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;
use std::time::Duration;

use lody_ports::{SessionId, WorkspaceId};
use lody_telemetry::tracing;
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockOp, RepoError, RoomKey, RoomKind, RpcResult,
};
use loro_repo_client::{ClientError, FlockStateDelta, Namespace, RepoClient};
use parking_lot::Mutex;
use serde_json::Value;
use tokio::sync::Notify;

use crate::catalog_sync::{FlockRowMap, canonical_flock_key};
use crate::rooms::{flock_key, parse_session_id_from_doc_id, session_doc_id, session_roost_id};
use crate::session_sync::WorkspaceSessionCoordinator;

/// Maximum deleted sessions purged per pass before yielding a bounded interval so
/// startup catch-up over a large backlog does not starve app opening or foreground RPCs.
pub(crate) const MAX_DELETED_SESSIONS_PER_PASS: usize = 50;
const PURGE_BATCH_YIELD_MS: u64 = 250;
const MAX_PURGED_CACHE_ENTRIES: usize = 4_096;

/// Canonical Code Collab file-index Flock room id (`{workspaceId}:fi:{sessionId}`).
pub(crate) fn session_file_index_flock_id(
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) -> String {
    format!("{}:fi:{}", workspace_id.0, session_id.0)
}

/// Canonical Code Collab file-index signal Flock room id (`{workspaceId}:fis:{sessionId}`).
pub(crate) fn session_file_index_signal_flock_id(
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) -> String {
    format!("{}:fis:{}", workspace_id.0, session_id.0)
}

/// Returns `true` iff `rows` contains an explicit `["e", "session-<session_id>"] = false` tombstone.
pub(crate) fn is_session_explicitly_deleted_in_rows(rows: &FlockRowMap, session_id: &str) -> bool {
    let doc_id = session_doc_id(&SessionId(session_id.to_string()));
    let key = [Value::String("e".to_string()), Value::String(doc_id)];
    let Ok(canon) = canonical_flock_key(&key) else {
        return false;
    };
    rows.get(&canon)
        .is_some_and(|(_, val)| val == &Value::Bool(false))
}

/// Collects every `SessionId` explicitly marked `["e", "session-<id>"] = false` in `rows`.
pub(crate) fn collect_explicitly_deleted_sessions(rows: &FlockRowMap) -> Vec<SessionId> {
    let mut deleted = Vec::new();
    for (key, value) in rows.values() {
        if key.len() == 2
            && key[0].as_str() == Some("e")
            && value == &Value::Bool(false)
            && let Some(sid) = key[1].as_str().and_then(parse_session_id_from_doc_id)
        {
            deleted.push(SessionId(sid.to_string()));
        }
    }
    deleted
}

/// Splits `["e", "session-<id>"]` changes in a Meta delta into `(deleted, active_or_cleared)`.
pub(crate) fn extract_meta_delta_session_existence(
    delta: &FlockStateDelta,
) -> (Vec<SessionId>, Vec<SessionId>) {
    let mut deleted = Vec::new();
    let mut active_or_cleared = Vec::new();
    for entry in &delta.entries {
        if entry.key.len() != 2 || entry.key[0].0.as_str() != Some("e") {
            continue;
        }
        let Some(sid) = entry.key[1]
            .0
            .as_str()
            .and_then(parse_session_id_from_doc_id)
        else {
            continue;
        };
        let sid = SessionId(sid.to_string());
        if !entry.deleted && entry.value.0.as_bool() == Some(false) {
            deleted.push(sid);
        } else {
            active_or_cleared.push(sid);
        }
    }
    (deleted, active_or_cleared)
}

/// Splits `["e", "session-<id>"]` mutations in local Meta ops into `(deleted, active_or_cleared)`.
pub(crate) fn extract_meta_ops_session_existence(
    ops: &[FlockOp],
) -> (Vec<SessionId>, Vec<SessionId>) {
    let mut deleted = Vec::new();
    let mut active_or_cleared = Vec::new();
    for op in ops {
        match op {
            FlockOp::Put { key, value } => {
                if key.len() != 2 || key[0].0.as_str() != Some("e") {
                    continue;
                }
                let Some(sid) = key[1].0.as_str().and_then(parse_session_id_from_doc_id) else {
                    continue;
                };
                let sid = SessionId(sid.to_string());
                if value.0.as_bool() == Some(false) {
                    deleted.push(sid);
                } else {
                    active_or_cleared.push(sid);
                }
            }
            FlockOp::Delete { key } => {
                if key.len() != 2 || key[0].0.as_str() != Some("e") {
                    continue;
                }
                if let Some(sid) = key[1].0.as_str().and_then(parse_session_id_from_doc_id) {
                    active_or_cleared.push(SessionId(sid.to_string()));
                }
            }
        }
    }
    (deleted, active_or_cleared)
}

#[derive(Default)]
struct PurgerState {
    pending: VecDeque<(SessionId, u64)>,
    queued: HashSet<SessionId>,
    gen_by_session: HashMap<SessionId, u64>,
    purged: HashSet<SessionId>,
}

/// Per-workspace bounded background purger for permanently deleted session rooms.
pub(crate) struct DeletedSessionPurger {
    state: Mutex<PurgerState>,
    notify: Arc<Notify>,
}

impl DeletedSessionPurger {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(PurgerState::default()),
            notify: Arc::new(Notify::new()),
        })
    }

    /// Cancels pending purges and clears completion cache for sessions that returned to active
    /// or whose `["e", "session-<id>"]` row was removed.
    pub(crate) fn cancel_resurrected(&self, sessions: impl IntoIterator<Item = SessionId>) {
        let mut st = self.state.lock();
        for sid in sessions {
            let next_gen = st
                .gen_by_session
                .get(&sid)
                .copied()
                .unwrap_or(0)
                .wrapping_add(1)
                .max(1);
            st.gen_by_session.insert(sid.clone(), next_gen);
            st.queued.remove(&sid);
            st.purged.remove(&sid);
        }
    }

    /// Enqueues explicitly deleted sessions for background local room purge.
    pub(crate) fn enqueue_deleted(&self, sessions: impl IntoIterator<Item = SessionId>) {
        let mut woke = false;
        {
            let mut st = self.state.lock();
            for sid in sessions {
                if st.purged.contains(&sid) || st.queued.contains(&sid) {
                    continue;
                }
                let purge_gen = st
                    .gen_by_session
                    .get(&sid)
                    .copied()
                    .unwrap_or(0)
                    .wrapping_add(1)
                    .max(1);
                st.gen_by_session.insert(sid.clone(), purge_gen);
                st.queued.insert(sid.clone());
                st.pending.push_back((sid, purge_gen));
                woke = true;
            }
        }
        if woke {
            self.notify.notify_one();
        }
    }

    /// Reconciles the purge queue against a completed `Ready` Meta baseline scan.
    pub(crate) fn reconcile_baseline(&self, rows: &FlockRowMap) {
        let deleted_list = collect_explicitly_deleted_sessions(rows);
        let deleted_set: HashSet<&SessionId> = deleted_list.iter().collect();

        let mut woke = false;
        {
            let mut st = self.state.lock();
            let resurrected: Vec<SessionId> = st
                .queued
                .iter()
                .chain(st.purged.iter())
                .filter(|sid| !deleted_set.contains(sid))
                .cloned()
                .collect();
            for sid in resurrected {
                let next_gen = st
                    .gen_by_session
                    .get(&sid)
                    .copied()
                    .unwrap_or(0)
                    .wrapping_add(1)
                    .max(1);
                st.gen_by_session.insert(sid.clone(), next_gen);
                st.queued.remove(&sid);
                st.purged.remove(&sid);
            }

            for sid in deleted_list {
                if st.purged.contains(&sid) || st.queued.contains(&sid) {
                    continue;
                }
                let purge_gen = st
                    .gen_by_session
                    .get(&sid)
                    .copied()
                    .unwrap_or(0)
                    .wrapping_add(1)
                    .max(1);
                st.gen_by_session.insert(sid.clone(), purge_gen);
                st.queued.insert(sid.clone());
                st.pending.push_back((sid, purge_gen));
                woke = true;
            }
        }
        if woke {
            self.notify.notify_one();
        }
    }

    fn generation_matches(&self, sid: &SessionId, expected_gen: u64) -> bool {
        self.state.lock().gen_by_session.get(sid).copied() == Some(expected_gen)
    }

    fn pop_next(&self) -> Option<(SessionId, u64)> {
        let mut st = self.state.lock();
        while let Some((sid, purge_gen)) = st.pending.pop_front() {
            if st.gen_by_session.get(&sid).copied() != Some(purge_gen) {
                continue;
            }
            st.queued.remove(&sid);
            return Some((sid, purge_gen));
        }
        None
    }

    fn has_pending(&self) -> bool {
        !self.state.lock().pending.is_empty()
    }

    fn mark_purged(&self, sid: &SessionId, expected_gen: u64) {
        let mut st = self.state.lock();
        if st.gen_by_session.get(sid).copied() != Some(expected_gen) {
            return;
        }
        if st.purged.len() >= MAX_PURGED_CACHE_ENTRIES {
            st.purged.clear();
        }
        st.purged.insert(sid.clone());
    }

    /// Background worker loop owned by `WorkspaceCatalogCoordinator` (aborted on detach/stop).
    pub(crate) async fn run_worker<FNs, FSess>(
        self: Arc<Self>,
        workspace_id: WorkspaceId,
        repo_client: Arc<RepoClient>,
        get_ns: FNs,
        get_session_coord: FSess,
    ) where
        FNs: Fn() -> Namespace + Send + Sync + 'static,
        FSess: Fn() -> Option<Arc<WorkspaceSessionCoordinator>> + Send + Sync + 'static,
    {
        loop {
            if !self.has_pending() {
                self.notify.notified().await;
            }

            let mut processed = 0usize;
            while processed < MAX_DELETED_SESSIONS_PER_PASS {
                let Some((sid, expected_gen)) = self.pop_next() else {
                    break;
                };
                processed += 1;

                if !self.generation_matches(&sid, expected_gen) {
                    continue;
                }

                // Re-verify directly against RoomKey::meta() before evicting or deleting rooms.
                // Any read error (including locked E2EE storage) or non-`false` value skips purge.
                match verify_meta_explicitly_deleted(&repo_client, &workspace_id, &sid).await {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(err) => {
                        tracing::debug!(
                            workspace_id = %workspace_id.0,
                            session_id = %sid.0,
                            error = %err,
                            "skipping deleted-session purge: Meta verification failed"
                        );
                        continue;
                    }
                }

                if !self.generation_matches(&sid, expected_gen) {
                    continue;
                }

                let ns = get_ns();
                let sess_coord = get_session_coord();
                let all_ok = if let Some(coord) = sess_coord {
                    let ws_ref = &workspace_id;
                    let repo_ref = &repo_client;
                    let purger_ref = &self;
                    let sid_ref = &sid;
                    coord
                        .evict_and_run_for_deleted_session(sid_ref, || async move {
                            if !purger_ref.generation_matches(sid_ref, expected_gen) {
                                return false;
                            }
                            match verify_meta_explicitly_deleted(repo_ref, ws_ref, sid_ref).await {
                                Ok(true) => {}
                                Ok(false) | Err(_) => return false,
                            }
                            purge_session_rooms_once(
                                repo_ref,
                                &ns,
                                ws_ref,
                                sid_ref,
                                purger_ref,
                                expected_gen,
                            )
                            .await
                        })
                        .await
                } else {
                    purge_session_rooms_once(
                        &repo_client,
                        &ns,
                        &workspace_id,
                        &sid,
                        &self,
                        expected_gen,
                    )
                    .await
                };

                if all_ok {
                    self.mark_purged(&sid, expected_gen);
                }

                tokio::task::yield_now().await;
            }

            if self.has_pending() {
                tokio::time::sleep(Duration::from_millis(PURGE_BATCH_YIELD_MS)).await;
            }
        }
    }
}

/// Authoritatively checks `RoomKey::meta()` for `["e", "session-<sid>"] == Value::Bool(false)`.
///
/// Returns `Ok(true)` ONLY when the key exists and is explicitly `false`. Missing rows, `true`,
/// and any other value return `Ok(false)`. Read failures return `Err`.
async fn verify_meta_explicitly_deleted(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
) -> Result<bool, ClientError> {
    let doc_id = session_doc_id(session_id);
    let res = repo_client
        .raw_call(ClientRequest::FlockGet {
            namespace: workspace_id.0.clone(),
            room: RoomKey::meta(),
            key: flock_key(&["e", &doc_id]),
        })
        .await?;
    match res {
        RpcResult::FlockValue { found, value, .. } => Ok(found && value.0.as_bool() == Some(false)),
        _ => Ok(false),
    }
}

fn is_room_not_found(err: &ClientError) -> bool {
    matches!(err, ClientError::Rpc(RepoError::RoomNotFound(_)))
}

/// Deletes every local content room of `session_id` independently without touching `RoomKey::meta()`.
///
/// Returns `true` iff every room was deleted (or already absent) and the session was not
/// resurrected mid-purge.
async fn purge_session_rooms_once(
    repo_client: &RepoClient,
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    purger: &DeletedSessionPurger,
    expected_gen: u64,
) -> bool {
    let mut all_ok = true;

    // 1. Session LoroDoc (`session-<sid>`) — also clears its ephemeral presence room.
    if !purger.generation_matches(session_id, expected_gen) {
        return false;
    }
    if let Err(err) = ns.doc(session_doc_id(session_id), None).delete().await
        && !is_room_not_found(&err)
    {
        all_ok = false;
        tracing::debug!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            error = %err,
            "failed to delete session doc room during deleted-session purge"
        );
    }

    // 2. Session Roost history stream (`<ws>:sh:<sid>`) — also scrubs `v2_roost_kv`.
    if !purger.generation_matches(session_id, expected_gen) {
        return false;
    }
    let roost_room = RoomKey::new(
        RoomKind::RoostStream,
        session_roost_id(workspace_id, session_id),
    );
    if let Err(err) = repo_client
        .raw_call(ClientRequest::DeleteRoom {
            namespace: workspace_id.0.clone(),
            room: roost_room,
        })
        .await
        && !is_room_not_found(&err)
    {
        all_ok = false;
        tracing::debug!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            error = %err,
            "failed to delete session roost stream during deleted-session purge"
        );
    }

    // 3. Per-session Code Collab file-index Flock (`<ws>:fi:<sid>`).
    if !purger.generation_matches(session_id, expected_gen) {
        return false;
    }
    if let Err(err) = ns
        .flock(session_file_index_flock_id(workspace_id, session_id))
        .delete()
        .await
        && !is_room_not_found(&err)
    {
        all_ok = false;
        tracing::debug!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            error = %err,
            "failed to delete session fi flock during deleted-session purge"
        );
    }

    // 4. Per-session Code Collab file-index signal Flock (`<ws>:fis:<sid>`).
    if !purger.generation_matches(session_id, expected_gen) {
        return false;
    }
    if let Err(err) = ns
        .flock(session_file_index_signal_flock_id(workspace_id, session_id))
        .delete()
        .await
        && !is_room_not_found(&err)
    {
        all_ok = false;
        tracing::debug!(
            workspace_id = %workspace_id.0,
            session_id = %session_id.0,
            error = %err,
            "failed to delete session fis flock during deleted-session purge"
        );
    }

    all_ok
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog_sync::canonical_flock_key;
    use serde_json::json;

    fn insert_row(rows: &mut FlockRowMap, key: Vec<Value>, val: Value) {
        let canon = canonical_flock_key(&key).expect("canon");
        rows.insert(canon, (key, val));
    }

    #[test]
    fn explicit_delete_detection_ignores_missing_active_archived_and_non_session_docs() {
        let mut rows = FlockRowMap::new();
        insert_row(
            &mut rows,
            vec![json!("e"), json!("session-del")],
            json!(false),
        );
        insert_row(
            &mut rows,
            vec![json!("e"), json!("session-active")],
            json!(true),
        );
        insert_row(
            &mut rows,
            vec![json!("e"), json!("session-arch")],
            json!(true),
        );
        insert_row(
            &mut rows,
            vec![json!("m"), json!("session-arch"), json!("archived")],
            json!(true),
        );
        insert_row(
            &mut rows,
            vec![json!("m"), json!("session-missing-e"), json!("title")],
            json!("No e row"),
        );
        insert_row(
            &mut rows,
            vec![json!("e"), json!("session-comment-legacy")],
            json!(false),
        );
        insert_row(
            &mut rows,
            vec![json!("e"), json!("machine-m1")],
            json!(false),
        );

        let deleted = collect_explicitly_deleted_sessions(&rows);
        assert_eq!(deleted, vec![SessionId("del".to_string())]);
        assert!(is_session_explicitly_deleted_in_rows(&rows, "del"));
        assert!(!is_session_explicitly_deleted_in_rows(&rows, "active"));
        assert!(!is_session_explicitly_deleted_in_rows(&rows, "arch"));
        assert!(!is_session_explicitly_deleted_in_rows(&rows, "missing-e"));
        assert!(!is_session_explicitly_deleted_in_rows(&rows, "absent"));
    }

    #[test]
    fn resurrection_cancels_pending_purge_before_worker_pops() {
        let purger = DeletedSessionPurger::new();
        let s1 = SessionId("s-revive".to_string());
        let s2 = SessionId("s-stay-deleted".to_string());

        purger.enqueue_deleted([s1.clone(), s2.clone()]);
        purger.cancel_resurrected([s1.clone()]);

        let popped = purger.pop_next().map(|(sid, _)| sid);
        assert_eq!(popped, Some(s2));
        assert!(purger.pop_next().is_none());

        // Re-deleting a previously resurrected session re-enqueues cleanly.
        purger.enqueue_deleted([s1.clone()]);
        assert_eq!(purger.pop_next().map(|(sid, _)| sid), Some(s1));
    }
}
