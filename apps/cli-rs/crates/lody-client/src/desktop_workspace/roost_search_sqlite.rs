//! Local SQLite FTS5 persistence and global search queries for Roost sessions.

use super::*;

const SCHEMA_SQL: &str = r#"
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA secure_delete = ON;
        PRAGMA foreign_keys = ON;

        CREATE TABLE IF NOT EXISTS roost_sessions (
            session_id    TEXT PRIMARY KEY,
            event_cursor  INTEGER NOT NULL,
            last_time_ms  INTEGER NOT NULL,
            indexed_at_ms INTEGER NOT NULL,
            turn_count    INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS roost_entries (
            id          INTEGER PRIMARY KEY,
            session_id  TEXT NOT NULL,
            message_id  TEXT NOT NULL,
            source      TEXT NOT NULL,
            time_ms     INTEGER NOT NULL,
            raw_text    TEXT NOT NULL,
            folded_text TEXT NOT NULL,
            UNIQUE(session_id, message_id, source)
        );

        CREATE TABLE IF NOT EXISTS roost_turn_links (
            turn_id     TEXT PRIMARY KEY,
            session_id  TEXT NOT NULL,
            primary_id  TEXT NOT NULL,
            message_id  TEXT NOT NULL,
            is_primary  INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_roost_entries_session ON roost_entries(session_id);
        CREATE INDEX IF NOT EXISTS idx_roost_entries_time ON roost_entries(time_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_roost_turn_links_session ON roost_turn_links(session_id);
        CREATE INDEX IF NOT EXISTS idx_roost_turn_links_primary ON roost_turn_links(primary_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS roost_fts USING fts5(
            folded_text,
            content='roost_entries',
            content_rowid='id',
            tokenize='trigram'
        );

        CREATE TRIGGER IF NOT EXISTS roost_entries_ai AFTER INSERT ON roost_entries BEGIN
            INSERT INTO roost_fts(rowid, folded_text) VALUES (new.id, new.folded_text);
        END;
        CREATE TRIGGER IF NOT EXISTS roost_entries_ad AFTER DELETE ON roost_entries BEGIN
            INSERT INTO roost_fts(roost_fts, rowid, folded_text) VALUES ('delete', old.id, old.folded_text);
        END;
        CREATE TRIGGER IF NOT EXISTS roost_entries_au AFTER UPDATE ON roost_entries BEGIN
            INSERT INTO roost_fts(roost_fts, rowid, folded_text) VALUES ('delete', old.id, old.folded_text);
            INSERT INTO roost_fts(rowid, folded_text) VALUES (new.id, new.folded_text);
        END;
    "#;

pub(super) fn internal(err: impl std::fmt::Display) -> PortError {
    PortError::new(PortErrorKind::Internal, err.to_string())
}

pub(super) fn open_db_existing_read_only(
    data_dir: &Path,
    workspace_id: &str,
) -> PortResult<Option<Connection>> {
    let path = db_path(data_dir, workspace_id);
    if !path.exists() {
        return Ok(None);
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(&path, flags).map_err(internal)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(internal)?;
    Ok(Some(conn))
}

fn open_db_existing(data_dir: &Path, workspace_id: &str) -> PortResult<Option<Connection>> {
    let path = db_path(data_dir, workspace_id);
    if !path.exists() {
        return Ok(None);
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(&path, flags).map_err(internal)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(internal)?;
    conn.execute_batch(SCHEMA_SQL).map_err(internal)?;
    drop(conn.execute(
        "INSERT INTO roost_fts(roost_fts, rank) VALUES ('secure-delete', 1)",
        [],
    ));
    Ok(Some(conn))
}

fn open_db_create(data_dir: &Path, workspace_id: &str) -> PortResult<Connection> {
    let path = db_path(data_dir, workspace_id);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(internal)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            drop(std::fs::set_permissions(
                parent,
                std::fs::Permissions::from_mode(0o700),
            ));
        }
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
        | OpenFlags::SQLITE_OPEN_CREATE
        | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(&path, flags).map_err(internal)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        drop(std::fs::set_permissions(
            &path,
            std::fs::Permissions::from_mode(0o600),
        ));
    }
    conn.busy_timeout(std::time::Duration::from_secs(5))
        .map_err(internal)?;
    conn.execute_batch(SCHEMA_SQL).map_err(internal)?;
    drop(conn.execute(
        "INSERT INTO roost_fts(roost_fts, rank) VALUES ('secure-delete', 1)",
        [],
    ));
    atomic_write_json(
        &tracked_workspace_path(data_dir, workspace_id),
        &json!({ "workspaceId": workspace_id }),
    )?;
    Ok(conn)
}

fn secure_truncate_and_remove(path: &Path) {
    if path.exists() {
        if let Ok(conn) = Connection::open(path) {
            drop(conn.execute_batch(
                "PRAGMA secure_delete = ON;
                     INSERT INTO roost_fts(roost_fts, rank) VALUES ('secure-delete', 1);
                     DELETE FROM roost_entries;
                     DELETE FROM roost_turn_links;
                     DELETE FROM roost_sessions;
                     PRAGMA wal_checkpoint(TRUNCATE);",
            ));
        }
        remove_file_if_present(path);
    }
    for suffix in ["-wal", "-shm"] {
        let mut side = path.as_os_str().to_os_string();
        side.push(suffix);
        remove_file_if_present(Path::new(&side));
    }
}

pub(super) fn drop_workspace_sync_locked(data_dir: &Path, workspace_id: &str) {
    let path = db_path(data_dir, workspace_id);
    secure_truncate_and_remove(&path);
    remove_file_if_present(&tracked_workspace_path(data_dir, workspace_id));
    remove_file_if_present(&pending_drop_path(data_dir, workspace_id));
}

pub(super) fn ensure_pending_drop_applied(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
) {
    if pending_drop_path(data_dir, workspace_id).exists() {
        let _gate = state.write_gate.lock();
        if pending_drop_path(data_dir, workspace_id).exists() {
            drop_workspace_sync_locked(data_dir, workspace_id);
        }
    }
}

pub(super) fn load_cursors_and_prune(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    allowed: &HashSet<String>,
    expected_epoch: u64,
) -> PortResult<HashMap<String, u64>> {
    let _gate = state.write_gate.lock();
    if pending_drop_path(data_dir, workspace_id).exists() {
        drop_workspace_sync_locked(data_dir, workspace_id);
        return Ok(HashMap::new());
    }
    if !state.can_write(data_dir, workspace_id, expected_epoch) {
        return Ok(HashMap::new());
    }
    let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
        return Ok(HashMap::new());
    };
    let mut stmt = conn
        .prepare("SELECT session_id, event_cursor FROM roost_sessions")
        .map_err(internal)?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64))
        })
        .map_err(internal)?;
    let mut cursors = HashMap::new();
    let mut stale_ids = Vec::new();
    for row in rows {
        let (sid, cursor) = row.map_err(internal)?;
        if allowed.contains(&sid) {
            cursors.insert(sid, cursor);
        } else {
            stale_ids.push(sid);
        }
    }
    drop(stmt);
    if !stale_ids.is_empty() {
        let tx = conn.unchecked_transaction().map_err(internal)?;
        for sid in stale_ids {
            tx.execute(
                "DELETE FROM roost_entries WHERE session_id = ?1",
                params![sid],
            )
            .map_err(internal)?;
            tx.execute(
                "DELETE FROM roost_turn_links WHERE session_id = ?1",
                params![sid],
            )
            .map_err(internal)?;
            tx.execute(
                "DELETE FROM roost_sessions WHERE session_id = ?1",
                params![sid],
            )
            .map_err(internal)?;
        }
        tx.commit().map_err(internal)?;
        drop(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"));
    }
    Ok(cursors)
}

pub(super) fn lookup_links_for_turns(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
    turn_ids: &[String],
) -> PortResult<(Vec<TurnLinkRow>, Vec<TurnLinkRow>)> {
    let _gate = state.write_gate.lock();
    let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
        return Ok((Vec::new(), Vec::new()));
    };
    let mut direct = Vec::new();
    let mut primary_ids = HashSet::new();
    {
        let mut stmt = conn
            .prepare_cached(
                "SELECT turn_id, primary_id, message_id, is_primary
                     FROM roost_turn_links
                     WHERE session_id = ?1 AND turn_id = ?2",
            )
            .map_err(internal)?;
        for tid in turn_ids {
            let rows = stmt
                .query_map(params![session_id, tid], |row| {
                    Ok(TurnLinkRow {
                        turn_id: row.get(0)?,
                        primary_id: row.get(1)?,
                        message_id: row.get(2)?,
                        is_primary: row.get::<_, i64>(3)? != 0,
                    })
                })
                .map_err(internal)?;
            for r in rows {
                let link = r.map_err(internal)?;
                primary_ids.insert(link.primary_id.clone());
                direct.push(link);
            }
        }
    }
    let mut by_primary = Vec::new();
    {
        let mut stmt = conn
            .prepare_cached(
                "SELECT turn_id, primary_id, message_id, is_primary
                     FROM roost_turn_links
                     WHERE session_id = ?1 AND primary_id = ?2",
            )
            .map_err(internal)?;
        for pid in primary_ids {
            let rows = stmt
                .query_map(params![session_id, pid], |row| {
                    Ok(TurnLinkRow {
                        turn_id: row.get(0)?,
                        primary_id: row.get(1)?,
                        message_id: row.get(2)?,
                        is_primary: row.get::<_, i64>(3)? != 0,
                    })
                })
                .map_err(internal)?;
            for r in rows {
                by_primary.push(r.map_err(internal)?);
            }
        }
    }
    Ok((direct, by_primary))
}

pub(super) fn lookup_all_links_for_session(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
) -> PortResult<(Vec<TurnLinkRow>, Vec<String>)> {
    let _gate = state.write_gate.lock();
    let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
        return Ok((Vec::new(), Vec::new()));
    };
    let mut links = Vec::new();
    {
        let mut stmt = conn
            .prepare_cached(
                "SELECT turn_id, primary_id, message_id, is_primary
                     FROM roost_turn_links
                     WHERE session_id = ?1",
            )
            .map_err(internal)?;
        let rows = stmt
            .query_map(params![session_id], |row| {
                Ok(TurnLinkRow {
                    turn_id: row.get(0)?,
                    primary_id: row.get(1)?,
                    message_id: row.get(2)?,
                    is_primary: row.get::<_, i64>(3)? != 0,
                })
            })
            .map_err(internal)?;
        for r in rows {
            links.push(r.map_err(internal)?);
        }
    }
    let mut message_ids = Vec::new();
    {
        let mut stmt = conn
            .prepare_cached("SELECT DISTINCT message_id FROM roost_entries WHERE session_id = ?1")
            .map_err(internal)?;
        let rows = stmt
            .query_map(params![session_id], |row| row.get::<_, String>(0))
            .map_err(internal)?;
        for r in rows {
            message_ids.push(r.map_err(internal)?);
        }
    }
    Ok((links, message_ids))
}

/// Replaces the entire session index (initial load or cursor reset), fenced by workspace
/// `epoch`, `disabled`, pending-drop marker, and per-session `start_gen`.
#[allow(clippy::too_many_arguments)]
pub(super) fn replace_session_guarded(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
    event_cursor: u64,
    last_time_ms: u64,
    indexed_at_ms: u64,
    entries: &[SearchableEntry],
    links: &[TurnLinkRow],
    expected_epoch: u64,
    start_gen: u64,
) -> PortResult<bool> {
    let _gate = state.write_gate.lock();
    if !state.can_write(data_dir, workspace_id, expected_epoch)
        || state.is_session_deleted_since(session_id, start_gen)
    {
        return Ok(false);
    }
    let mut conn = open_db_create(data_dir, workspace_id)?;
    let tx = conn.transaction().map_err(internal)?;
    let deleted_entries = tx
        .execute(
            "DELETE FROM roost_entries WHERE session_id = ?1",
            params![session_id],
        )
        .map_err(internal)?;
    tx.execute(
        "DELETE FROM roost_turn_links WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(internal)?;
    {
        let mut ins = tx
                .prepare_cached(
                    "INSERT INTO roost_entries (session_id, message_id, source, time_ms, raw_text, folded_text)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .map_err(internal)?;
        for e in entries {
            ins.execute(params![
                session_id,
                e.message_id,
                e.source,
                e.time_ms as i64,
                e.raw_text,
                e.folded_text
            ])
            .map_err(internal)?;
        }
    }
    {
        let mut ins_link = tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO roost_turn_links (turn_id, session_id, primary_id, message_id, is_primary)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .map_err(internal)?;
        for l in links {
            ins_link
                .execute(params![
                    l.turn_id,
                    session_id,
                    l.primary_id,
                    l.message_id,
                    i64::from(l.is_primary)
                ])
                .map_err(internal)?;
        }
    }
    tx.execute(
            "INSERT INTO roost_sessions (session_id, event_cursor, last_time_ms, indexed_at_ms, turn_count)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(session_id) DO UPDATE SET
               event_cursor = excluded.event_cursor,
               last_time_ms = excluded.last_time_ms,
               indexed_at_ms = excluded.indexed_at_ms,
               turn_count = excluded.turn_count",
            params![
                session_id,
                event_cursor as i64,
                last_time_ms as i64,
                indexed_at_ms as i64,
                entries.len() as i64
            ],
        )
        .map_err(internal)?;
    tx.commit().map_err(internal)?;
    if deleted_entries > 0 {
        drop(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"));
    }
    Ok(true)
}

/// Applies an incremental per-turn patch without touching unrelated rows in the session.
#[allow(clippy::too_many_arguments)]
pub(super) fn patch_session_turns_guarded(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
    new_event_cursor: u64,
    indexed_at_ms: u64,
    remove_message_ids: &[String],
    remove_primary_ids: &[String],
    remove_turn_ids: &[String],
    upsert_entries: &[SearchableEntry],
    upsert_links: &[TurnLinkRow],
    expected_epoch: u64,
    start_gen: u64,
) -> PortResult<bool> {
    let _gate = state.write_gate.lock();
    if !state.can_write(data_dir, workspace_id, expected_epoch)
        || state.is_session_deleted_since(session_id, start_gen)
    {
        return Ok(false);
    }
    let mut conn = open_db_create(data_dir, workspace_id)?;
    let tx = conn.transaction().map_err(internal)?;
    let mut had_deletes = false;
    for msg_id in remove_message_ids {
        let n = tx
            .execute(
                "DELETE FROM roost_entries WHERE session_id = ?1 AND message_id = ?2",
                params![session_id, msg_id],
            )
            .map_err(internal)?;
        if n > 0 {
            had_deletes = true;
        }
    }
    for pid in remove_primary_ids {
        tx.execute(
            "DELETE FROM roost_turn_links WHERE session_id = ?1 AND primary_id = ?2",
            params![session_id, pid],
        )
        .map_err(internal)?;
    }
    for tid in remove_turn_ids {
        tx.execute(
            "DELETE FROM roost_turn_links WHERE session_id = ?1 AND turn_id = ?2",
            params![session_id, tid],
        )
        .map_err(internal)?;
    }
    {
        let mut ins = tx
                .prepare_cached(
                    "INSERT INTO roost_entries (session_id, message_id, source, time_ms, raw_text, folded_text)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                     ON CONFLICT(session_id, message_id, source) DO UPDATE SET
                       time_ms = excluded.time_ms,
                       raw_text = excluded.raw_text,
                       folded_text = excluded.folded_text",
                )
                .map_err(internal)?;
        for e in upsert_entries {
            ins.execute(params![
                session_id,
                e.message_id,
                e.source,
                e.time_ms as i64,
                e.raw_text,
                e.folded_text
            ])
            .map_err(internal)?;
        }
    }
    {
        let mut ins_link = tx
                .prepare_cached(
                    "INSERT OR REPLACE INTO roost_turn_links (turn_id, session_id, primary_id, message_id, is_primary)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .map_err(internal)?;
        for l in upsert_links {
            ins_link
                .execute(params![
                    l.turn_id,
                    session_id,
                    l.primary_id,
                    l.message_id,
                    i64::from(l.is_primary)
                ])
                .map_err(internal)?;
        }
    }
    let max_time = upsert_entries.iter().map(|e| e.time_ms).max().unwrap_or(0) as i64;
    let count: i64 = tx
        .query_row(
            "SELECT COUNT(*) FROM roost_entries WHERE session_id = ?1",
            params![session_id],
            |r| r.get(0),
        )
        .map_err(internal)?;
    tx.execute(
            "INSERT INTO roost_sessions (session_id, event_cursor, last_time_ms, indexed_at_ms, turn_count)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(session_id) DO UPDATE SET
               event_cursor = excluded.event_cursor,
               last_time_ms = MAX(roost_sessions.last_time_ms, excluded.last_time_ms),
               indexed_at_ms = excluded.indexed_at_ms,
               turn_count = excluded.turn_count",
            params![
                session_id,
                new_event_cursor as i64,
                max_time,
                indexed_at_ms as i64,
                count
            ],
        )
        .map_err(internal)?;
    tx.commit().map_err(internal)?;
    if had_deletes {
        drop(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"));
    }
    Ok(true)
}

pub(super) fn delete_session_guarded_sync(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    session_id: &str,
) -> PortResult<()> {
    let _gate = state.write_gate.lock();
    state.mark_session_deleted(session_id);
    {
        let mut supp = state.supplemental_cache.lock();
        if supp.as_ref().is_some_and(|c| c.session_id == session_id) {
            *supp = None;
        }
    }
    let Some(conn) = open_db_existing(data_dir, workspace_id)? else {
        return Ok(());
    };
    let tx = conn.unchecked_transaction().map_err(internal)?;
    tx.execute(
        "DELETE FROM roost_entries WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(internal)?;
    tx.execute(
        "DELETE FROM roost_turn_links WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(internal)?;
    tx.execute(
        "DELETE FROM roost_sessions WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(internal)?;
    tx.commit().map_err(internal)?;
    drop(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);"));
    Ok(())
}

pub(super) fn read_status_sync(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    allowed: &HashSet<String>,
) -> PortResult<RoostSearchStatus> {
    ensure_pending_drop_applied(state, data_dir, workspace_id);
    let live = state.progress.lock().clone();
    let total_readable = allowed.len() as u64;
    let Some(conn) = open_db_existing_read_only(data_dir, workspace_id)? else {
        return Ok(RoostSearchStatus {
            indexed_sessions: 0,
            total_local_sessions: total_readable.saturating_sub(live.unsynced_sessions),
            total_readable_sessions: total_readable,
            unsynced_sessions: live.unsynced_sessions,
            pending_sessions: live.pending_sessions,
            covered_since: None,
            building: live.building,
        });
    };
    let mut stmt = conn
        .prepare("SELECT session_id, last_time_ms FROM roost_sessions")
        .map_err(internal)?;
    let rows = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)? as u64))
        })
        .map_err(internal)?;
    let mut indexed = 0u64;
    let mut covered_since: Option<u64> = None;
    for row in rows {
        let (sid, last_time) = row.map_err(internal)?;
        if allowed.contains(&sid) {
            indexed += 1;
            if last_time > 0 {
                covered_since = Some(covered_since.map_or(last_time, |c| c.min(last_time)));
            }
        }
    }
    let total_local = total_readable
        .saturating_sub(live.unsynced_sessions)
        .max(indexed);
    Ok(RoostSearchStatus {
        indexed_sessions: indexed,
        total_local_sessions: total_local,
        total_readable_sessions: total_readable,
        unsynced_sessions: live.unsynced_sessions,
        pending_sessions: live.pending_sessions,
        covered_since,
        building: live.building,
    })
}

pub(super) fn fts_phrase_quote(term: &str) -> String {
    let escaped = term.replace('"', "\"\"");
    format!("\"{escaped}\"")
}

#[allow(clippy::too_many_arguments)]
pub(super) fn query_sync(
    state: &WorkspaceIndexState,
    data_dir: &Path,
    workspace_id: &str,
    allowed: &HashSet<String>,
    query: &str,
    order: RoostSearchOrder,
    snippets_per_session: usize,
    snippet_max_chars: usize,
    now_ms: u64,
    cancel: Option<&CancellationToken>,
) -> PortResult<(Vec<RoostSearchGroup>, bool)> {
    ensure_pending_drop_applied(state, data_dir, workspace_id);
    let terms = split_query_terms(query);
    if terms.is_empty() || allowed.is_empty() {
        return Ok((Vec::new(), false));
    }
    let Some(conn) = open_db_existing_read_only(data_dir, workspace_id)? else {
        return Ok((Vec::new(), false));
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

    let mut allowed_vec: Vec<&str> = allowed.iter().map(String::as_str).collect();
    allowed_vec.sort_unstable();
    let mut sql = String::new();
    let mut bind_values: Vec<rusqlite::types::Value> = Vec::new();

    if !fts_terms.is_empty() {
        bind_values.push(rusqlite::types::Value::Text(fts_terms.join(" ")));
        // CROSS JOIN forces SQLite to drive the join from the FTS5 MATCH
        // index instead of scanning `e` by `session_id` and re-running the
        // virtual table lookup once per row.
        sql.push_str(
            "SELECT e.id, e.session_id, e.message_id, e.source, e.time_ms, -bm25(roost_fts)
                 FROM roost_fts
                 CROSS JOIN roost_entries e ON e.id = roost_fts.rowid
                 WHERE roost_fts MATCH ?1",
        );
    } else {
        sql.push_str(
            "SELECT e.id, e.session_id, e.message_id, e.source, e.time_ms, 1.0
                 FROM roost_entries e
                 WHERE 1=1",
        );
    }

    for term in &short_terms {
        bind_values.push(rusqlite::types::Value::Text(term.clone()));
        let idx = bind_values.len();
        sql.push_str(&format!(" AND instr(e.folded_text, ?{idx}) > 0"));
    }

    let placeholders: Vec<String> = allowed_vec
        .iter()
        .map(|sid| {
            bind_values.push(rusqlite::types::Value::Text((*sid).to_owned()));
            format!("?{}", bind_values.len())
        })
        .collect();
    sql.push_str(&format!(
        " AND e.session_id IN ({})",
        placeholders.join(",")
    ));
    sql.push_str(" ORDER BY e.time_ms DESC");

    let mut stmt = conn.prepare(&sql).map_err(internal)?;
    let rows = stmt
        .query_map(rusqlite::params_from_iter(bind_values), |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)? as u64,
                row.get::<_, f64>(5)?,
            ))
        })
        .map_err(internal)?;

    struct CandidateHit {
        rowid: i64,
        message_id: String,
        source: &'static str,
        time: u64,
        score: f64,
    }

    let mut by_session: BTreeMap<String, (u64, u64, Vec<CandidateHit>)> = BTreeMap::new();
    for row in rows {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Ok((Vec::new(), true));
        }
        let (rowid, session_id, message_id, source_raw, time_ms, raw_bm25) =
            row.map_err(internal)?;
        let source: &'static str = match source_raw.as_str() {
            "user" => "user",
            "plan" => "plan",
            _ => "assistant",
        };
        let score = compute_score(source, time_ms, now_ms, raw_bm25);
        let slot = by_session
            .entry(session_id)
            .or_insert_with(|| (0, 0, Vec::new()));
        slot.0 = slot.0.max(time_ms);
        slot.1 += 1;
        slot.2.push(CandidateHit {
            rowid,
            message_id,
            source,
            time: time_ms,
            score,
        });
    }
    drop(stmt);

    let mut fetch_raw = conn
        .prepare_cached("SELECT raw_text FROM roost_entries WHERE id = ?1")
        .map_err(internal)?;

    let mut groups = Vec::with_capacity(by_session.len());
    for (session_id, (latest_hit_time, hit_count, mut hits)) in by_session {
        if cancel.is_some_and(CancellationToken::is_cancelled) {
            return Ok((Vec::new(), true));
        }
        match order {
            RoostSearchOrder::Recent => {
                hits.sort_by(|a, b| {
                    b.time
                        .cmp(&a.time)
                        .then_with(|| a.message_id.cmp(&b.message_id))
                });
            }
            RoostSearchOrder::Relevant => {
                hits.sort_by(|a, b| {
                    b.score
                        .total_cmp(&a.score)
                        .then_with(|| b.time.cmp(&a.time))
                        .then_with(|| a.message_id.cmp(&b.message_id))
                });
            }
        }
        hits.truncate(snippets_per_session);
        let mut wire_hits = Vec::with_capacity(hits.len());
        for hit in hits {
            let raw_text: String = fetch_raw
                .query_row(params![hit.rowid], |r| r.get(0))
                .map_err(internal)?;
            let snippet = build_snippet(&raw_text, &terms, snippet_max_chars);
            wire_hits.push(RoostSearchHit {
                message_id: hit.message_id,
                source: hit.source,
                time: hit.time,
                score: hit.score,
                snippet: Some(snippet),
            });
        }
        groups.push(RoostSearchGroup {
            session_id,
            latest_hit_time,
            hit_count,
            hit_count_capped: false,
            hits: wire_hits,
        });
    }

    match order {
        RoostSearchOrder::Recent => {
            groups.sort_by(|a, b| {
                b.latest_hit_time
                    .cmp(&a.latest_hit_time)
                    .then_with(|| a.session_id.cmp(&b.session_id))
            });
        }
        RoostSearchOrder::Relevant => {
            groups.sort_by(|a, b| {
                let sa = a.hits.first().map_or(0.0, |h| h.score);
                let sb = b.hits.first().map_or(0.0, |h| h.score);
                sb.total_cmp(&sa)
                    .then_with(|| b.latest_hit_time.cmp(&a.latest_hit_time))
                    .then_with(|| a.session_id.cmp(&b.session_id))
            });
        }
    }
    Ok((groups, false))
}
