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
use crate::rooms::{
    flock_key, is_path_not_found_client_error, parse_session_id_from_doc_id, session_doc_id,
    session_roost_id, wire_path_from_segments,
};
use crate::session_sync::WorkspaceSessionCoordinator;

/// Maximum deleted sessions purged per pass before yielding a bounded interval so
/// startup catch-up over a large backlog does not starve app opening or foreground RPCs.
pub(crate) const MAX_DELETED_SESSIONS_PER_PASS: usize = 50;
const PURGE_BATCH_YIELD_MS: u64 = 250;
const PROBE_KEY: &str = "__lody_purge_probe";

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
        if let [k0, k1] = key.as_slice()
            && k0.as_str() == Some("e")
            && value == &Value::Bool(false)
            && let Some(sid) = k1.as_str().and_then(parse_session_id_from_doc_id)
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
        let [k0, k1] = entry.key.as_slice() else {
            continue;
        };
        if k0.0.as_str() != Some("e") {
            continue;
        }
        let Some(sid) = k1.0.as_str().and_then(parse_session_id_from_doc_id) else {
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
                let [k0, k1] = key.as_slice() else {
                    continue;
                };
                if k0.0.as_str() != Some("e") {
                    continue;
                }
                let Some(sid) = k1.0.as_str().and_then(parse_session_id_from_doc_id) else {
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
                let [k0, k1] = key.as_slice() else {
                    continue;
                };
                if k0.0.as_str() != Some("e") {
                    continue;
                }
                if let Some(sid) = k1.0.as_str().and_then(parse_session_id_from_doc_id) {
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
    /// Settled deleted sessions for the lifetime of this attached workspace (pruned whenever
    /// a session returns to active or leaves Meta, so its size stays bounded by Meta itself
    /// and never resets mid-run).
    purged: HashSet<SessionId>,
    /// Sessions whose Roost `DeleteRoom` previously failed in this run (after `v2_rooms` may
    /// already have been removed before `purge_stream`), so retries bypass the `RoostReadTurns`
    /// probe and re-issue `DeleteRoom` directly.
    roost_purge_unconfirmed: HashSet<SessionId>,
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
            st.roost_purge_unconfirmed.remove(&sid);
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
                st.roost_purge_unconfirmed.remove(&sid);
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
        st.purged.insert(sid.clone());
    }

    fn is_roost_purge_unconfirmed(&self, sid: &SessionId) -> bool {
        self.state.lock().roost_purge_unconfirmed.contains(sid)
    }

    fn mark_roost_purge_unconfirmed(&self, sid: &SessionId) {
        self.state
            .lock()
            .roost_purge_unconfirmed
            .insert(sid.clone());
    }

    fn clear_roost_purge_unconfirmed(&self, sid: &SessionId) {
        self.state.lock().roost_purge_unconfirmed.remove(sid);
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

                // Cheap local-only read probes (0 write transactions, 0 room creation, 0 network)
                // so already-purged or never-opened deletions cost zero storage writes on restart.
                let probe = probe_session_rooms_locally(
                    &repo_client,
                    &workspace_id,
                    &sid,
                    self.is_roost_purge_unconfirmed(&sid),
                )
                .await;

                if !self.generation_matches(&sid, expected_gen) {
                    continue;
                }

                if probe.all_absent() {
                    if let Some(coord) = get_session_coord() {
                        coord.evict_deleted_session(&sid);
                    }
                    self.mark_purged(&sid, expected_gen);
                    tokio::task::yield_now().await;
                    continue;
                }

                if !probe.any_present() {
                    // At least one room probe failed (e.g. locked E2EE or transient storage error)
                    // and none confirmed present: skip without caching completion.
                    tokio::task::yield_now().await;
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
                            purge_present_session_rooms(
                                repo_ref,
                                &ns,
                                ws_ref,
                                sid_ref,
                                purger_ref,
                                expected_gen,
                                probe,
                            )
                            .await
                        })
                        .await
                } else {
                    purge_present_session_rooms(
                        &repo_client,
                        &ns,
                        &workspace_id,
                        &sid,
                        &self,
                        expected_gen,
                        probe,
                    )
                    .await
                };

                if all_ok && !probe.any_unknown() {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LocalRoomPresence {
    Present,
    Absent,
    Unknown,
}

#[derive(Debug, Clone, Copy)]
struct SessionRoomsProbe {
    doc: LocalRoomPresence,
    roost: LocalRoomPresence,
    fi: LocalRoomPresence,
    fis: LocalRoomPresence,
}

impl SessionRoomsProbe {
    fn all_absent(self) -> bool {
        self.doc == LocalRoomPresence::Absent
            && self.roost == LocalRoomPresence::Absent
            && self.fi == LocalRoomPresence::Absent
            && self.fis == LocalRoomPresence::Absent
    }

    fn any_present(self) -> bool {
        self.doc == LocalRoomPresence::Present
            || self.roost == LocalRoomPresence::Present
            || self.fi == LocalRoomPresence::Present
            || self.fis == LocalRoomPresence::Present
    }

    fn any_unknown(self) -> bool {
        self.doc == LocalRoomPresence::Unknown
            || self.roost == LocalRoomPresence::Unknown
            || self.fi == LocalRoomPresence::Unknown
            || self.fis == LocalRoomPresence::Unknown
    }
}

/// Read-only local presence probe for a single room.
///
/// Uses `DocRead`, `RoostReadTurns { limit: 0 }`, and `FlockGet` which go through
/// `existing_or_loaded_room_handle` -> `storage.load_room` -> read-only primary-key lookup on
/// `v2_rooms`. For an absent room this returns `RoomNotFound` immediately with zero write
/// transactions, zero `tx_id` bumps, zero checkpoints, zero room creation, and zero network I/O.
async fn probe_room_exists_locally(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    room: RoomKey,
) -> LocalRoomPresence {
    match room.kind {
        RoomKind::LoroDoc => {
            let Ok(path) = wire_path_from_segments(&[Value::String(PROBE_KEY.to_string())]) else {
                return LocalRoomPresence::Unknown;
            };
            match repo_client
                .raw_call(ClientRequest::DocRead {
                    namespace: workspace_id.0.clone(),
                    room,
                    path,
                })
                .await
            {
                Ok(_) => LocalRoomPresence::Present,
                Err(err) if is_room_not_found(&err) => LocalRoomPresence::Absent,
                Err(err) if is_path_not_found_client_error(&err) => LocalRoomPresence::Present,
                Err(_) => LocalRoomPresence::Unknown,
            }
        }
        RoomKind::RoostStream => {
            match repo_client
                .raw_call(ClientRequest::RoostReadTurns {
                    namespace: workspace_id.0.clone(),
                    room,
                    limit: 0,
                })
                .await
            {
                Ok(_) => LocalRoomPresence::Present,
                Err(err) if is_room_not_found(&err) => LocalRoomPresence::Absent,
                Err(_) => LocalRoomPresence::Unknown,
            }
        }
        RoomKind::Flock => {
            match repo_client
                .raw_call(ClientRequest::FlockGet {
                    namespace: workspace_id.0.clone(),
                    room,
                    key: flock_key(&[PROBE_KEY]),
                })
                .await
            {
                Ok(_) => LocalRoomPresence::Present,
                Err(err) if is_room_not_found(&err) => LocalRoomPresence::Absent,
                Err(_) => LocalRoomPresence::Unknown,
            }
        }
        _ => LocalRoomPresence::Absent,
    }
}

async fn probe_session_rooms_locally(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    force_roost_present: bool,
) -> SessionRoomsProbe {
    let doc = probe_room_exists_locally(
        repo_client,
        workspace_id,
        RoomKey::doc(session_doc_id(session_id)),
    )
    .await;
    let roost = if force_roost_present {
        LocalRoomPresence::Present
    } else {
        probe_room_exists_locally(
            repo_client,
            workspace_id,
            RoomKey::new(
                RoomKind::RoostStream,
                session_roost_id(workspace_id, session_id),
            ),
        )
        .await
    };
    let fi = probe_room_exists_locally(
        repo_client,
        workspace_id,
        RoomKey::flock(session_file_index_flock_id(workspace_id, session_id)),
    )
    .await;
    let fis = probe_room_exists_locally(
        repo_client,
        workspace_id,
        RoomKey::flock(session_file_index_signal_flock_id(workspace_id, session_id)),
    )
    .await;
    SessionRoomsProbe {
        doc,
        roost,
        fi,
        fis,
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

/// Deletes only the locally present content rooms of `session_id` independently without touching
/// `RoomKey::meta()`.
///
/// Returns `true` iff every present room was deleted (or already absent) and the session was not
/// resurrected mid-purge.
async fn purge_present_session_rooms(
    repo_client: &RepoClient,
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    session_id: &SessionId,
    purger: &DeletedSessionPurger,
    expected_gen: u64,
    probe: SessionRoomsProbe,
) -> bool {
    let mut all_ok = true;

    // 1. Session LoroDoc (`session-<sid>`) — also clears its ephemeral presence room.
    if probe.doc == LocalRoomPresence::Present {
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
    }

    // 2. Session Roost history stream (`<ws>:sh:<sid>`) — also scrubs `v2_roost_kv`.
    if probe.roost == LocalRoomPresence::Present {
        if !purger.generation_matches(session_id, expected_gen) {
            return false;
        }
        let roost_room = RoomKey::new(
            RoomKind::RoostStream,
            session_roost_id(workspace_id, session_id),
        );
        match repo_client
            .raw_call(ClientRequest::DeleteRoom {
                namespace: workspace_id.0.clone(),
                room: roost_room,
            })
            .await
        {
            Ok(_) => purger.clear_roost_purge_unconfirmed(session_id),
            Err(err) if is_room_not_found(&err) => purger.clear_roost_purge_unconfirmed(session_id),
            Err(err) => {
                // `delete_room` removes `v2_rooms` before calling `purge_stream`; keep this
                // session flagged so a retry in this run re-issues `DeleteRoom` directly.
                purger.mark_roost_purge_unconfirmed(session_id);
                all_ok = false;
                tracing::debug!(
                    workspace_id = %workspace_id.0,
                    session_id = %session_id.0,
                    error = %err,
                    "failed to delete session roost stream during deleted-session purge"
                );
            }
        }
    }

    // 3. Per-session Code Collab file-index Flock (`<ws>:fi:<sid>`).
    if probe.fi == LocalRoomPresence::Present {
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
    }

    // 4. Per-session Code Collab file-index signal Flock (`<ws>:fis:<sid>`).
    if probe.fis == LocalRoomPresence::Present {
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

    #[test]
    fn purger_settles_beyond_4096_deleted_sessions_across_baseline_reconciles() {
        let purger = DeletedSessionPurger::new();
        let mut rows = FlockRowMap::new();
        for i in 0..5_000 {
            insert_row(
                &mut rows,
                vec![json!("e"), json!(format!("session-old-{i}"))],
                json!(false),
            );
        }

        purger.reconcile_baseline(&rows);
        let mut count = 0usize;
        while let Some((sid, purge_gen)) = purger.pop_next() {
            purger.mark_purged(&sid, purge_gen);
            count += 1;
        }
        assert_eq!(count, 5_000);
        assert!(!purger.has_pending());

        // Subsequent baseline reconciles (e.g. from flush_after_mutation / requestCatalog)
        // must not re-enqueue any of the 5,000 already-settled sessions.
        purger.reconcile_baseline(&rows);
        assert!(
            !purger.has_pending(),
            "purger must remain settled beyond 4,096 deleted sessions"
        );
    }
}
