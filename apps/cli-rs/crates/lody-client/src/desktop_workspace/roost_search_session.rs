//! In-session plaintext Roost search query and single-session refresh.

#[cfg(feature = "sqlite-store")]
use super::sqlite_impl::{fts_phrase_quote, internal};
#[cfg(feature = "sqlite-store")]
use super::supplemental::{
    SingleSessionInflightGuard, build_session_supplemental_strict,
    incremental_update_supplemental_strict, match_supplemental_entries,
};
use super::*;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::desktop_workspace) enum RoostSessionSearchState {
    Indexing,
    Stale,
    Ready,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::desktop_workspace) struct RoostSessionSearchHit {
    pub message_id: String,
    pub time_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::desktop_workspace) struct RoostSessionSearchResult {
    pub state: RoostSessionSearchState,
    pub matches: Vec<RoostSessionSearchHit>,
    pub truncated: bool,
    pub indexed_cursor: Option<u64>,
    pub supplemental_cursor: Option<u64>,
}

#[cfg(feature = "sqlite-store")]
pub(super) fn build_session_query_sql(
    fts_terms: &[String],
    short_terms: &[String],
    session_id: &str,
    max_matches: usize,
) -> (String, Vec<rusqlite::types::Value>) {
    let mut sql = String::new();
    let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();
    if !fts_terms.is_empty() {
        bind_values.push(rusqlite::types::Value::Text(fts_terms.join(" ")));
        // CROSS JOIN forces SQLite to drive the join from the FTS5 MATCH
        // index instead of scanning `e` by `session_id` and re-running the
        // virtual table lookup once per row.
        sql.push_str(
            "SELECT e.message_id, MIN(e.time_ms) AS first_time_ms
             FROM roost_fts
             CROSS JOIN roost_entries e ON e.id = roost_fts.rowid
             WHERE roost_fts MATCH ?1",
        );
    } else {
        sql.push_str(
            "SELECT e.message_id, MIN(e.time_ms) AS first_time_ms
             FROM roost_entries e
             WHERE 1=1",
        );
    }
    for term in short_terms {
        bind_values.push(rusqlite::types::Value::Text(term.clone()));
        let idx = bind_values.len();
        sql.push_str(&format!(" AND instr(e.folded_text, ?{idx}) > 0"));
    }
    bind_values.push(rusqlite::types::Value::Text(session_id.to_owned()));
    let sid_idx = bind_values.len();
    bind_values.push(rusqlite::types::Value::Integer(
        max_matches.saturating_add(1) as i64,
    ));
    let limit_idx = bind_values.len();
    sql.push_str(&format!(
        " AND e.session_id = ?{sid_idx}
          GROUP BY e.message_id
          ORDER BY first_time_ms ASC, e.message_id ASC
          LIMIT ?{limit_idx}"
    ));
    (sql, bind_values)
}

#[cfg(feature = "sqlite-store")]
pub(super) fn read_session_event_cursor_sync(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
) -> PortResult<Option<u64>> {
    sqlite_impl::ensure_pending_drop_applied(state, data_dir, workspace_id);
    let Some(conn) = sqlite_impl::open_db_existing_read_only(data_dir, workspace_id)? else {
        return Ok(None);
    };
    match conn.query_row(
        "SELECT event_cursor FROM roost_sessions WHERE session_id = ?1 LIMIT 1",
        params![session_id],
        |r| Ok(r.get::<_, i64>(0)?.max(0) as u64),
    ) {
        Ok(cursor) => Ok(Some(cursor)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(err) => Err(sqlite_impl::internal(err)),
    }
}

#[cfg(feature = "sqlite-store")]
pub(super) fn query_session_sync(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
    query: &str,
    max_matches: usize,
    current_event_cursor: Option<u64>,
) -> PortResult<RoostSessionSearchResult> {
    sqlite_impl::ensure_pending_drop_applied(state, data_dir, workspace_id);
    let terms = split_query_terms(query);
    if terms.is_empty() || session_id.trim().is_empty() {
        return Ok(RoostSessionSearchResult {
            state: RoostSessionSearchState::Ready,
            matches: Vec::new(),
            truncated: false,
            indexed_cursor: None,
            supplemental_cursor: None,
        });
    }
    let Some(conn) = sqlite_impl::open_db_existing_read_only(data_dir, workspace_id)? else {
        return Ok(RoostSessionSearchResult {
            state: RoostSessionSearchState::Indexing,
            matches: Vec::new(),
            truncated: false,
            indexed_cursor: None,
            supplemental_cursor: None,
        });
    };
    let indexed_cursor = match conn.query_row(
        "SELECT event_cursor FROM roost_sessions WHERE session_id = ?1 LIMIT 1",
        params![session_id],
        |r| Ok(r.get::<_, i64>(0)?.max(0) as u64),
    ) {
        Ok(cursor) => cursor,
        Err(rusqlite::Error::QueryReturnedNoRows) => {
            return Ok(RoostSessionSearchResult {
                state: RoostSessionSearchState::Indexing,
                matches: Vec::new(),
                truncated: false,
                indexed_cursor: None,
                supplemental_cursor: None,
            });
        }
        Err(err) => return Err(sqlite_impl::internal(err)),
    };

    let mut fts_terms = Vec::new();
    let mut short_terms = Vec::new();
    for term in &terms {
        if term.chars().count() >= 3 {
            fts_terms.push(fts_phrase_quote(term));
        } else {
            short_terms.push(term.clone());
        }
    }

    let (sql, bind_values) =
        build_session_query_sql(&fts_terms, &short_terms, session_id, max_matches);

    let mut stmt = conn.prepare(&sql).map_err(internal)?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(bind_values), |row| {
            Ok(RoostSessionSearchHit {
                message_id: row.get(0)?,
                time_ms: row.get::<_, i64>(1)? as u64,
            })
        })
        .map_err(internal)?;
    let mut by_msg: HashMap<String, u64> = HashMap::new();
    let mut count = 0usize;
    let mut truncated = false;
    for row in rows {
        let hit = row.map_err(internal)?;
        if count >= max_matches {
            truncated = true;
            break;
        }
        by_msg
            .entry(hit.message_id)
            .and_modify(|t| *t = (*t).min(hit.time_ms))
            .or_insert(hit.time_ms);
        count += 1;
    }

    let index_stale = current_event_cursor.is_some_and(|cur| cur > indexed_cursor);
    let supp_target_cursor = current_event_cursor.unwrap_or(indexed_cursor);
    let mut supplemental_ready = current_event_cursor.is_none() || supp_target_cursor == 0;
    let mut supplemental_cursor: Option<u64> = None;
    {
        let guard = state.supplemental_cache.lock();
        if let Some(cache) = guard.as_ref()
            && cache.session_id == session_id
        {
            supplemental_cursor = Some(cache.event_cursor);
            if cache.event_cursor == supp_target_cursor {
                supplemental_ready = true;
            }
            if !index_stale
                || cache.event_cursor == indexed_cursor
                || cache.event_cursor == supp_target_cursor
                || cache.event_cursor > 0
            {
                let (supp_hits, supp_trunc) =
                    match_supplemental_entries(cache, &terms, max_matches);
                if supp_trunc {
                    truncated = true;
                }
                for hit in supp_hits {
                    by_msg
                        .entry(hit.message_id)
                        .and_modify(|t| *t = (*t).min(hit.time_ms))
                        .or_insert(hit.time_ms);
                }
            }
        }
    }

    let mut matches: Vec<RoostSessionSearchHit> = by_msg
        .into_iter()
        .map(|(message_id, time_ms)| RoostSessionSearchHit {
            message_id,
            time_ms,
        })
        .collect();
    matches.sort_by(|a, b| {
        a.time_ms
            .cmp(&b.time_ms)
            .then_with(|| a.message_id.cmp(&b.message_id))
    });
    if matches.len() > max_matches {
        truncated = true;
        matches.truncate(max_matches);
    }
    let result_state = if index_stale || !supplemental_ready {
        RoostSessionSearchState::Stale
    } else {
        RoostSessionSearchState::Ready
    };
    Ok(RoostSessionSearchResult {
        state: result_state,
        matches,
        truncated,
        indexed_cursor: Some(indexed_cursor),
        supplemental_cursor,
    })
}

#[cfg(feature = "sqlite-store")]
pub(in crate::desktop_workspace) async fn read_session_event_cursor(
    repo_client: &RepoClient,
    workspace_id: &WorkspaceId,
    session_id: &str,
) -> Result<Option<u64>, ClientError> {
    let parsed_sid = SessionId(session_id.to_owned());
    let room_id = session_roost_id(workspace_id, &parsed_sid);
    read_roost_event_cursor_if_exists(repo_client, workspace_id, &room_id).await
}

/// Schedules a single-session background refresh (SQLite incremental sync +
/// ephemeral in-memory `thought`/`bot_message` cache) without scanning the
/// whole workspace. Deduplicated per session id with a `Drop` guard so task
/// cancellation or panics never permanently wedge a session.
#[cfg(feature = "sqlite-store")]
#[allow(clippy::too_many_arguments)]
pub(in crate::desktop_workspace) fn kick_single_session_sync(
    repo_client: &Arc<RepoClient>,
    ns: &Namespace,
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
    target_cursor: u64,
    now_ms: u64,
    local_owner_hex: Option<String>,
) {
    let state = workspace_state(data_dir, workspace_id);
    if !search_enabled_on_disk(data_dir) || pending_drop_path(data_dir, workspace_id).exists() {
        return;
    }
    {
        let mut inflight = state.single_session_inflight.lock();
        if !inflight.insert(session_id.to_owned()) {
            return;
        }
    }
    let inflight_guard = SingleSessionInflightGuard {
        state: Arc::clone(&state),
        session_id: session_id.to_owned(),
    };
    let expected_epoch = state.current_epoch();
    let start_gen = state.capture_session_gen();
    let repo = Arc::clone(repo_client);
    let ns_clone = ns.clone();
    let dir = data_dir.to_owned();
    let ws = WorkspaceId(workspace_id.to_owned());
    let sid = session_id.to_owned();
    tokio::spawn(async move {
        let _inflight_guard = inflight_guard;
        let st_read = Arc::clone(&state);
        let dir_read = dir.clone();
        let ws_read = ws.0.clone();
        let sid_read = sid.clone();
        let known_cursor = match tokio::task::spawn_blocking(move || {
            read_session_event_cursor_sync(&st_read, &dir_read, &ws_read, &sid_read)
        })
        .await
        {
            Ok(Ok(cur)) => cur,
            _ => return,
        };
        let mut supp_applied = false;
        if known_cursor.is_none_or(|cur| cur < target_cursor) {
            let mut supp_update: Option<IncrementalSuppUpdate> = None;
            let outcome = sync_one_session_strict_with_supp(
                &state,
                &repo,
                &ns_clone,
                &dir,
                &ws,
                &sid,
                known_cursor,
                now_ms,
                now_ms,
                expected_epoch,
                false,
                local_owner_hex.clone(),
                Some(&mut supp_update),
            )
            .await;
            if matches!(
                outcome,
                SessionSyncOutcome::FailedRetry | SessionSyncOutcome::Unsynced
            ) {
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws.0,
                    session_id = %sid,
                    ?outcome,
                    "single-session roost search sync did not complete"
                );
            }
            if let Some(update) = supp_update {
                supp_applied = state.apply_supplemental_update_guarded(
                    &dir,
                    &ws.0,
                    &sid,
                    expected_epoch,
                    start_gen,
                    update,
                );
            }
        }
        let cached_cursor = {
            let guard = state.supplemental_cache.lock();
            guard.as_ref().and_then(|cache| {
                (cache.session_id == sid && !cache.truncated).then_some(cache.event_cursor)
            })
        };
        let needs_supp = !supp_applied && cached_cursor != Some(target_cursor);
        if needs_supp && state.can_write(&dir, &ws.0, expected_epoch) {
            let mut need_full = true;
            if let Some(prev_cursor) = cached_cursor.filter(|&c| c > 0 && c < target_cursor) {
                let st_lookup = Arc::clone(&state);
                let sid_lookup = sid.clone();
                let res = incremental_update_supplemental_strict(
                    &ns_clone,
                    &ws,
                    &sid,
                    prev_cursor,
                    target_cursor,
                    local_owner_hex.clone(),
                    &|seed| {
                        let guard = st_lookup.supplemental_cache.lock();
                        match guard.as_ref() {
                            Some(c) if c.session_id == sid_lookup => c.linked_turn_ids(seed),
                            _ => Vec::new(),
                        }
                    },
                )
                .await;
                match res {
                    Some(Ok(update)) => {
                        if state.apply_supplemental_update_guarded(
                            &dir,
                            &ws.0,
                            &sid,
                            expected_epoch,
                            start_gen,
                            update,
                        ) {
                            need_full = false;
                        }
                    }
                    Some(Err(())) => {
                        // Cursor ahead of stream; rebuild once below.
                    }
                    None => {
                        // Transient read failure; retry on next poll instead of full rebuild.
                        need_full = false;
                    }
                }
            }
            if need_full
                && state.can_write(&dir, &ws.0, expected_epoch)
                && let Some(cache) =
                    build_session_supplemental_strict(&repo, &ns_clone, &ws, &sid, local_owner_hex)
                        .await
            {
                if !state.store_supplemental_cache_guarded(
                    &dir,
                    &ws.0,
                    expected_epoch,
                    start_gen,
                    cache,
                ) {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %ws.0,
                        session_id = %sid,
                        "discarded stale supplemental search cache write"
                    );
                }
            }
        }
    });
}

#[cfg(feature = "sqlite-store")]
pub(in crate::desktop_workspace) async fn query_roost_session_messages(
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
    query: &str,
    max_matches: usize,
    current_event_cursor: Option<u64>,
) -> PortResult<RoostSessionSearchResult> {
    let state = workspace_state(data_dir, workspace_id);
    let dir = data_dir.to_owned();
    let ws = workspace_id.to_owned();
    let sid = session_id.to_owned();
    let q = query.to_owned();
    tokio::task::spawn_blocking(move || {
        query_session_sync(
            &state,
            &dir,
            &ws,
            &sid,
            &q,
            max_matches,
            current_event_cursor,
        )
    })
    .await
    .map_err(|err| PortError::new(PortErrorKind::Internal, err.to_string()))?
}

#[cfg(not(feature = "sqlite-store"))]
pub(in crate::desktop_workspace) async fn read_session_event_cursor(
    _repo_client: &RepoClient,
    _workspace_id: &WorkspaceId,
    _session_id: &str,
) -> Result<Option<u64>, ClientError> {
    Ok(None)
}

#[cfg(not(feature = "sqlite-store"))]
#[allow(clippy::too_many_arguments)]
pub(in crate::desktop_workspace) fn kick_single_session_sync(
    _repo_client: &Arc<RepoClient>,
    _ns: &Namespace,
    _data_dir: &Path,
    _workspace_id: &str,
    _session_id: &str,
    _target_cursor: u64,
    _now_ms: u64,
    _local_owner_hex: Option<String>,
) {
}

#[cfg(not(feature = "sqlite-store"))]
pub(in crate::desktop_workspace) async fn query_roost_session_messages(
    _data_dir: &Path,
    _workspace_id: &str,
    _session_id: &str,
    _query: &str,
    _max_matches: usize,
    _current_event_cursor: Option<u64>,
) -> PortResult<RoostSessionSearchResult> {
    Ok(RoostSessionSearchResult {
        state: RoostSessionSearchState::Indexing,
        matches: Vec::new(),
        truncated: false,
        indexed_cursor: None,
        supplemental_cursor: None,
    })
}
