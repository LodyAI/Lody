//! Read-only Roost `Storage` adapter and stream scanner.
//! Works over both `file://...?mode=ro&immutable=1` SQLite connections and
//! `WalOverlayDb` when `roost-history.sqlite3-wal` is non-empty.

use super::*;
enum RoostBackend {
    Sqlite(Connection),
    Wal(WalOverlayDb),
}

struct ReadOnlyRoostStorage {
    backend: Mutex<RoostBackend>,
    cancel: Option<Arc<AtomicBool>>,
    bytes_read_out: Arc<std::sync::atomic::AtomicU64>,
}

impl Drop for ReadOnlyRoostStorage {
    fn drop(&mut self) {
        if let RoostBackend::Wal(ref db) = *self.backend.lock() {
            self.bytes_read_out.store(db.bytes_read, Ordering::Relaxed);
        }
    }
}

impl ReadOnlyRoostStorage {
    fn new_sqlite(conn: Connection, cancel: Option<Arc<AtomicBool>>) -> Self {
        Self {
            backend: Mutex::new(RoostBackend::Sqlite(conn)),
            cancel,
            bytes_read_out: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        }
    }

    fn new_wal(db: WalOverlayDb, cancel: Option<Arc<AtomicBool>>) -> Self {
        Self {
            backend: Mutex::new(RoostBackend::Wal(db)),
            cancel,
            bytes_read_out: Arc::new(std::sync::atomic::AtomicU64::new(0)),
        }
    }

    pub(crate) fn bytes_read(&self) -> u64 {
        match *self.backend.lock() {
            RoostBackend::Wal(ref db) => db.bytes_read,
            RoostBackend::Sqlite(_) => 0,
        }
    }
}

fn roost_err(msg: impl Into<String>) -> loro_roost::Error {
    loro_roost::Error::Storage(msg.into())
}

struct ReadOnlyRoostTx<'a> {
    backend: &'a mut RoostBackend,
    cancel: Option<&'a AtomicBool>,
    spaces: HashMap<String, (i64, bool)>,
    block_cache: HashMap<(i64, Vec<u8>), Arc<RoostPage>>,
}

impl ReadOnlyRoostTx<'_> {
    fn space_lookup(&mut self, space: &str) -> loro_roost::Result<Option<(i64, bool)>> {
        if let Some(&info) = self.spaces.get(space) {
            return Ok(Some(info));
        }
        let found = match self.backend {
            RoostBackend::Sqlite(conn) => conn
                .prepare_cached("SELECT id, packed FROM roost_spaces WHERE name = ?1")
                .and_then(|mut s| {
                    s.query_row([space], |r| {
                        Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)? != 0))
                    })
                    .optional()
                })
                .map_err(|e| roost_err(e.to_string()))?,
            RoostBackend::Wal(db) => db
                .roost_space_lookup(space, self.cancel)
                .map_err(roost_err)?,
        };
        if let Some(info) = found {
            self.spaces.insert(space.to_owned(), info);
        }
        Ok(found)
    }

    fn parse_block(
        &mut self,
        space_id: i64,
        first: Vec<u8>,
        body: Vec<u8>,
    ) -> loro_roost::Result<Arc<RoostPage>> {
        let key = (space_id, first.clone());
        if let Some(p) = self.block_cache.get(&key) {
            return Ok(Arc::clone(p));
        }
        let decoded = roost_decode_value(&body).map_err(roost_err)?;
        let page = Arc::new(RoostPage::parse(decoded).map_err(roost_err)?);
        if page.count > 0 && page.key(0) != first {
            return Err(roost_err("invalid log block fence"));
        }
        if self.block_cache.len() >= roost_page_cache_limit()
            && let Some(evict) = self.block_cache.keys().next().cloned()
        {
            self.block_cache.remove(&evict);
        }
        self.block_cache.insert(key, Arc::clone(&page));
        Ok(page)
    }

    fn log_get(&mut self, space_id: i64, key: &[u8]) -> loro_roost::Result<Option<Vec<u8>>> {
        let found = match self.backend {
            RoostBackend::Sqlite(conn) => conn
                .prepare_cached(
                    "SELECT first, body FROM roost_log_blocks WHERE space_id = ?1 AND first <= ?2 ORDER BY first DESC LIMIT 1",
                )
                .and_then(|mut s| {
                    s.query_row(params![space_id, key], |r| {
                        Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?))
                    })
                    .optional()
                })
                .map_err(|e| roost_err(e.to_string()))?,
            RoostBackend::Wal(db) => db
                .roost_log_find_block(space_id, key, self.cancel)
                .map_err(roost_err)?,
        };
        let Some((first, body)) = found else {
            return Ok(None);
        };
        Ok(self.parse_block(space_id, first, body)?.get(key))
    }

    fn log_scan(
        &mut self,
        space_id: i64,
        start: &[u8],
        end: Option<&[u8]>,
        limit: usize,
        reverse: bool,
    ) -> loro_roost::Result<Vec<RoostRow>> {
        if limit == 0 || end.is_some_and(|e| start >= e) {
            return Ok(Vec::new());
        }
        let blocks = match self.backend {
            RoostBackend::Sqlite(conn) => {
                let floor = if reverse {
                    Vec::new()
                } else {
                    conn.prepare_cached(
                        "SELECT first FROM roost_log_blocks WHERE space_id = ?1 AND first <= ?2 ORDER BY first DESC LIMIT 1",
                    )
                    .and_then(|mut s| s.query_row(params![space_id, start], |r| r.get::<_, Vec<u8>>(0)).optional())
                    .map_err(|e| roost_err(e.to_string()))?
                    .unwrap_or_default()
                };
                let sql = match (reverse, end.is_some()) {
                    (false, true) => {
                        "SELECT first, body FROM roost_log_blocks WHERE space_id = ?1 AND first >= ?2 AND first < ?3 ORDER BY first"
                    }
                    (false, false) => {
                        "SELECT first, body FROM roost_log_blocks WHERE space_id = ?1 AND first >= ?2 ORDER BY first"
                    }
                    (true, true) => {
                        "SELECT first, body FROM roost_log_blocks WHERE space_id = ?1 AND first < ?2 ORDER BY first DESC"
                    }
                    (true, false) => {
                        "SELECT first, body FROM roost_log_blocks WHERE space_id = ?1 ORDER BY first DESC"
                    }
                };
                let mut stmt = conn
                    .prepare_cached(sql)
                    .map_err(|e| roost_err(e.to_string()))?;
                let map_row =
                    |r: &rusqlite::Row<'_>| Ok((r.get::<_, Vec<u8>>(0)?, r.get::<_, Vec<u8>>(1)?));
                match (reverse, end) {
                    (false, Some(end)) => stmt.query_map(params![space_id, &floor, end], map_row),
                    (false, None) => stmt.query_map(params![space_id, &floor], map_row),
                    (true, Some(end)) => stmt.query_map(params![space_id, end], map_row),
                    (true, None) => stmt.query_map([space_id], map_row),
                }
                .map_err(|e| roost_err(e.to_string()))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| roost_err(e.to_string()))?
            }
            RoostBackend::Wal(db) => {
                let floor = if reverse {
                    Vec::new()
                } else {
                    db.roost_log_find_block(space_id, start, self.cancel)
                        .map_err(roost_err)?
                        .map(|(f, _)| f)
                        .unwrap_or_default()
                };
                db.roost_log_scan_blocks(space_id, &floor, end, reverse, self.cancel)
                    .map_err(roost_err)?
            }
        };
        let mut out = Vec::new();
        for (first, body) in blocks {
            if is_cancelled(self.cancel) {
                return Err(roost_err("cancelled"));
            }
            let page = self.parse_block(space_id, first, body)?;
            let lo = page.lower_bound(start);
            let hi = end.map_or(page.count, |e| page.lower_bound(e));
            for offset in 0..hi.saturating_sub(lo) {
                let i = if reverse {
                    hi - 1 - offset
                } else {
                    lo + offset
                };
                out.push((page.key(i), page.value(i).to_vec()));
                if out.len() == limit {
                    return Ok(out);
                }
            }
        }
        Ok(out)
    }
}

struct SharedReadOnlyRoostTx<'a> {
    inner: std::cell::RefCell<ReadOnlyRoostTx<'a>>,
}

impl RoostTransaction for SharedReadOnlyRoostTx<'_> {
    fn get(&self, space: &str, key: &[u8]) -> loro_roost::Result<Option<Vec<u8>>> {
        let mut tx = self.inner.borrow_mut();
        let Some((space_id, packed)) = tx.space_lookup(space)? else {
            return Ok(None);
        };
        if packed {
            return tx.log_get(space_id, key);
        }
        let cancel = tx.cancel;
        match &mut tx.backend {
            RoostBackend::Sqlite(conn) => {
                let raw: Option<Vec<u8>> = conn
                    .prepare_cached("SELECT value FROM roost_kv WHERE space_id = ?1 AND key = ?2")
                    .and_then(|mut s| s.query_row(params![space_id, key], |r| r.get(0)).optional())
                    .map_err(|e| roost_err(e.to_string()))?;
                raw.map(|b| roost_decode_value(&b).map_err(roost_err))
                    .transpose()
            }
            RoostBackend::Wal(db) => db.roost_kv_get(space_id, key, cancel).map_err(roost_err),
        }
    }

    fn put(&mut self, space: &str, key: &[u8], _value: &[u8]) -> loro_roost::Result<()> {
        if space == "roost_store_config" && key == b"retain_outbox" {
            return Ok(());
        }
        Err(roost_err("read-only recovery storage"))
    }

    fn delete(&mut self, _space: &str, _key: &[u8]) -> loro_roost::Result<()> {
        Err(roost_err("read-only recovery storage"))
    }

    fn scan(
        &self,
        space: &str,
        start: &[u8],
        end: Option<&[u8]>,
        limit: usize,
    ) -> loro_roost::Result<Vec<RoostRow>> {
        let mut tx = self.inner.borrow_mut();
        let Some((space_id, packed)) = tx.space_lookup(space)? else {
            return Ok(Vec::new());
        };
        if packed {
            return tx.log_scan(space_id, start, end, limit, false);
        }
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
        let cancel = tx.cancel;
        match &mut tx.backend {
            RoostBackend::Sqlite(conn) => {
                let raw_rows: Vec<RoostRow> = match end {
                    Some(end) => conn
                        .prepare_cached(
                            "SELECT key, value FROM roost_kv WHERE space_id = ?1 AND key >= ?2 AND key < ?3 ORDER BY key LIMIT ?4",
                        )
                        .and_then(|mut s| {
                            s.query_map(params![space_id, start, end, limit_i64], |r| {
                                Ok((r.get(0)?, r.get(1)?))
                            })?
                            .collect::<Result<Vec<_>, _>>()
                        })
                        .map_err(|e| roost_err(e.to_string()))?,
                    None => conn
                        .prepare_cached(
                            "SELECT key, value FROM roost_kv WHERE space_id = ?1 AND key >= ?2 ORDER BY key LIMIT ?3",
                        )
                        .and_then(|mut s| {
                            s.query_map(params![space_id, start, limit_i64], |r| {
                                Ok((r.get(0)?, r.get(1)?))
                            })?
                            .collect::<Result<Vec<_>, _>>()
                        })
                        .map_err(|e| roost_err(e.to_string()))?,
                };
                raw_rows
                    .into_iter()
                    .map(|(k, v)| Ok((k, roost_decode_value(&v).map_err(roost_err)?)))
                    .collect()
            }
            RoostBackend::Wal(db) => db
                .roost_kv_scan(space_id, start, end, limit, false, cancel)
                .map_err(roost_err),
        }
    }

    fn scan_reverse(
        &self,
        space: &str,
        end: Option<&[u8]>,
        limit: usize,
    ) -> loro_roost::Result<Vec<RoostRow>> {
        let mut tx = self.inner.borrow_mut();
        let Some((space_id, packed)) = tx.space_lookup(space)? else {
            return Ok(Vec::new());
        };
        if packed {
            return tx.log_scan(space_id, &[], end, limit, true);
        }
        let limit_i64 = i64::try_from(limit).unwrap_or(i64::MAX);
        let cancel = tx.cancel;
        match &mut tx.backend {
            RoostBackend::Sqlite(conn) => {
                let raw_rows: Vec<RoostRow> = match end {
                    Some(end) => conn
                        .prepare_cached(
                            "SELECT key, value FROM roost_kv WHERE space_id = ?1 AND key < ?2 ORDER BY key DESC LIMIT ?3",
                        )
                        .and_then(|mut s| {
                            s.query_map(params![space_id, end, limit_i64], |r| {
                                Ok((r.get(0)?, r.get(1)?))
                            })?
                            .collect::<Result<Vec<_>, _>>()
                        })
                        .map_err(|e| roost_err(e.to_string()))?,
                    None => conn
                        .prepare_cached(
                            "SELECT key, value FROM roost_kv WHERE space_id = ?1 ORDER BY key DESC LIMIT ?2",
                        )
                        .and_then(|mut s| {
                            s.query_map(params![space_id, limit_i64], |r| {
                                Ok((r.get(0)?, r.get(1)?))
                            })?
                            .collect::<Result<Vec<_>, _>>()
                        })
                        .map_err(|e| roost_err(e.to_string()))?,
                };
                raw_rows
                    .into_iter()
                    .map(|(k, v)| Ok((k, roost_decode_value(&v).map_err(roost_err)?)))
                    .collect()
            }
            RoostBackend::Wal(db) => db
                .roost_kv_scan(space_id, &[], end, limit, true, cancel)
                .map_err(roost_err),
        }
    }

    fn space_names(&self, prefix: &str) -> loro_roost::Result<Vec<String>> {
        let mut tx = self.inner.borrow_mut();
        let cancel = tx.cancel;
        match &mut tx.backend {
            RoostBackend::Sqlite(conn) => {
                let mut stmt = conn
                    .prepare_cached("SELECT name FROM roost_spaces WHERE name >= ?1 ORDER BY name")
                    .map_err(|e| roost_err(e.to_string()))?;
                let mut rows = stmt.query([prefix]).map_err(|e| roost_err(e.to_string()))?;
                let mut out = Vec::new();
                while let Some(row) = rows.next().map_err(|e| roost_err(e.to_string()))? {
                    let name: String = row.get(0).map_err(|e| roost_err(e.to_string()))?;
                    if !name.as_bytes().starts_with(prefix.as_bytes()) {
                        break;
                    }
                    out.push(name);
                }
                Ok(out)
            }
            RoostBackend::Wal(db) => db.roost_space_names(prefix, cancel).map_err(roost_err),
        }
    }
}

impl Storage for ReadOnlyRoostStorage {
    fn transact(
        &self,
        _write: bool,
        f: &mut dyn FnMut(&mut dyn RoostTransaction) -> loro_roost::Result<()>,
    ) -> loro_roost::Result<()> {
        let mut guard = self.backend.lock();
        let cancel = self.cancel.as_deref();
        if is_cancelled(cancel) {
            return Err(roost_err("cancelled"));
        }
        let mut tx = SharedReadOnlyRoostTx {
            inner: std::cell::RefCell::new(ReadOnlyRoostTx {
                backend: &mut guard,
                cancel,
                spaces: HashMap::new(),
                block_cache: HashMap::new(),
            }),
        };
        f(&mut tx)
    }
}

fn parse_roost_space_session(name: &str, prefix: &str) -> Option<String> {
    let (length, rest) = name.split_once(':')?;
    let len: usize = length.parse().ok()?;
    if rest.as_bytes().get(len) != Some(&b':') {
        return None;
    }
    let session = rest.get(..len)?.strip_prefix(prefix)?;
    (!session.is_empty() && !session.contains(':')).then(|| session.to_owned())
}

fn retains_outbox(storage: &Arc<dyn Storage>) -> Result<bool, String> {
    let mut retain = StoreOptions::default().retain_outbox;
    storage
        .transact(false, &mut |tx| {
            match tx.get("roost_store_config", b"retain_outbox")? {
                Some(value) if value == [0] => retain = false,
                Some(value) if value == [1] => retain = true,
                Some(_) => {
                    return Err(loro_roost::Error::Storage(
                        "corrupt outbox retention configuration".into(),
                    ));
                }
                None => {}
            }
            Ok(())
        })
        .map_err(err_text)?;
    Ok(retain)
}

fn resolve_active_roost_stream(store: &Store, root: &str) -> Result<String, String> {
    let mut current = root.to_owned();
    let mut seen = BTreeSet::new();
    let next_prefix = format!("{root}:generation:");
    loop {
        if !seen.insert(current.clone()) {
            return Err("generation cycle".to_owned());
        }
        let stream = store.stream(&current).map_err(err_text)?;
        let next_key = IndexKey {
            table: "lody_history_generation_v1".into(),
            key: b"next".to_vec(),
        };
        let pointer = stream.read_index(&[next_key]).map_err(err_text)?.remove(0);
        let Some(pointer) = pointer else {
            return Ok(current);
        };
        let turn_id = TurnId::from_slice(&pointer).map_err(err_text)?;
        let TurnReadResult::Found(turn) = stream.read_turn(turn_id).map_err(err_text)? else {
            return Err("incomplete generation pointer".to_owned());
        };
        if turn.sealed.is_none() || !turn.body_verified || !turn.hash_verified {
            return Err("unverified generation pointer".to_owned());
        }
        let Some(next) = turn.content["next"]
            .as_str()
            .filter(|n| n.starts_with(&next_prefix))
        else {
            return Err("invalid generation pointer".to_owned());
        };
        current = next.to_owned();
    }
}

fn is_roost_turn_closed(
    storage: &Arc<dyn Storage>,
    remotes: &[RemoteRecord],
    stream_id: &str,
    turn_id: TurnId,
) -> Result<bool, String> {
    let mut closed = false;
    storage
        .transact(false, &mut |tx| {
            for remote in remotes {
                let scope = loro_roost::sync::coverage::CoverageScope {
                    remote: remote.id,
                    generation: remote.generation.clone(),
                    stream: stream_id.to_owned(),
                };
                if let Ok(ck) = closed_key(&scope, turn_id)
                    && tx.get(COVERAGE_SPACE, &ck)?.is_some()
                {
                    closed = true;
                    return Ok(());
                }
            }
            Ok(())
        })
        .map_err(err_text)?;
    Ok(closed)
}

fn is_roost_turn_covered(
    storage: &Arc<dyn Storage>,
    remotes: &[RemoteRecord],
    stream_id: &str,
    turn_id: TurnId,
    next_seq: u64,
) -> Result<bool, String> {
    let mut covered = false;
    storage
        .transact(false, &mut |tx| {
            for remote in remotes {
                let scope = loro_roost::sync::coverage::CoverageScope {
                    remote: remote.id,
                    generation: remote.generation.clone(),
                    stream: stream_id.to_owned(),
                };
                if let Ok(ck) = closed_key(&scope, turn_id)
                    && tx.get(COVERAGE_SPACE, &ck)?.is_some()
                {
                    covered = true;
                    return Ok(());
                }
                if let Ok(cov_k) = coverage_key(&scope, turn_id)
                    && let Some(bytes) = tx.get(COVERAGE_SPACE, &cov_k)?
                    && bytes.len() > 1
                    && let Some(&tag) = bytes.first()
                    && matches!(tag, 1..=3)
                    && let Ok(val) = serde_json::from_slice::<Value>(&bytes[1..])
                    && let Some(prefix_len) = val.get("prefix_len").and_then(Value::as_u64)
                    && prefix_len >= next_seq
                {
                    covered = true;
                    return Ok(());
                }
            }
            Ok(())
        })
        .map_err(err_text)?;
    Ok(covered)
}

fn scan_roost_once(
    source_db: &Path,
    wal_path: &Path,
    wal_dirty: bool,
    workspace_id: &str,
    current_user_id: &str,
    meta_map: &HashMap<String, SessionMetaInfo>,
    cancel_arc: Option<Arc<AtomicBool>>,
    stats: &mut ScanStats,
) -> Result<StableSourceResult, (&'static str, String)> {
    let cancel_owned = cancel_arc.clone();
    let cancel = cancel_owned.as_deref();
    let prefix = format!("{workspace_id}:sh:");

    let (ro_storage, sessions): (Arc<ReadOnlyRoostStorage>, BTreeSet<String>) = if wal_dirty {
        stats.roost_used_wal_overlay = true;
        let mut db = WalOverlayDb::open(source_db, wal_path, cancel).map_err(|e| {
            if e == "cancelled" {
                stats.cancelled = true;
                ("cancelled", e)
            } else {
                ("corrupt", e)
            }
        })?;
        if db.user_version != 10 {
            stats.wal_overlay_bytes_read += db.bytes_read;
            return Err((
                "corrupt",
                format!("unsupported database version: {}", db.user_version),
            ));
        }
        if !db.table_exists("roost_spaces") {
            stats.wal_overlay_bytes_read += db.bytes_read;
            return Err(("corrupt", "Missing roost_spaces table".to_owned()));
        }
        let names = db.roost_all_space_names(cancel).map_err(|e| {
            stats.wal_overlay_bytes_read += db.bytes_read;
            if e == "cancelled" {
                stats.cancelled = true;
                ("cancelled", e)
            } else {
                ("corrupt", e)
            }
        })?;
        let sessions = names
            .iter()
            .filter_map(|name| parse_roost_space_session(name, &prefix))
            .collect();
        (
            Arc::new(ReadOnlyRoostStorage::new_wal(db, cancel_arc)),
            sessions,
        )
    } else {
        let conn = open_immutable_sqlite(source_db).map_err(|e| ("corrupt", e))?;
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .map_err(|e| ("corrupt", e.to_string()))?;
        if version != 10 {
            return Err((
                "corrupt",
                format!("unsupported database version: {version}"),
            ));
        }
        if !table_exists(&conn, "roost_spaces") {
            return Err(("corrupt", "Missing roost_spaces table".to_owned()));
        }
        let names = conn
            .prepare("SELECT name FROM roost_spaces")
            .and_then(|mut s| {
                s.query_map([], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()
            })
            .map_err(|e| ("corrupt", e.to_string()))?;
        let sessions = names
            .iter()
            .filter_map(|name| parse_roost_space_session(name, &prefix))
            .collect();
        (
            Arc::new(ReadOnlyRoostStorage::new_sqlite(conn, cancel_arc)),
            sessions,
        )
    };

    if sessions.is_empty() {
        stats.wal_overlay_bytes_read += ro_storage.bytes_read();
        return Ok(StableSourceResult::absent().finalize());
    }

    let storage: Arc<dyn Storage> = ro_storage.clone();
    let retain_outbox = match retains_outbox(&storage) {
        Ok(r) => r,
        Err(err) => {
            stats.wal_overlay_bytes_read += ro_storage.bytes_read();
            return Err(("corrupt", err));
        }
    };
    let options = StoreOptions {
        retain_outbox,
        ..StoreOptions::default()
    };
    let store = match Store::open_with_options(
        Arc::clone(&storage),
        Arc::new(|_: &str, _: &OwnerId| true),
        Arc::new(SystemClock),
        1,
        options,
    ) {
        Ok(s) => s,
        Err(err) => {
            stats.wal_overlay_bytes_read += ro_storage.bytes_read();
            return Err(("corrupt", err.to_string()));
        }
    };

    let all_remotes = RemoteRegistry::new(Arc::clone(&storage))
        .list()
        .unwrap_or_default();
    let has_any_remote = !all_remotes.is_empty();
    let mut result = StableSourceResult::absent();

    for session_id in sessions {
        if is_cancelled(cancel) {
            stats.cancelled = true;
            drop(store);
            stats.wal_overlay_bytes_read += ro_storage.bytes_read();
            return Err(("cancelled", "Scan cancelled".to_owned()));
        }
        let root_stream = format!("{workspace_id}:sh:{session_id}");
        let active_stream_id = match resolve_active_roost_stream(&store, &root_stream) {
            Ok(id) => id,
            Err(detail) => {
                result.warnings.push(StableSourceWarning {
                    code: "corrupt_stream".to_owned(),
                    session_id: Some(session_id),
                    detail,
                });
                continue;
            }
        };
        let stream = match store.stream(&active_stream_id) {
            Ok(s) => s,
            Err(err) => {
                result.warnings.push(StableSourceWarning {
                    code: "corrupt_stream".to_owned(),
                    session_id: Some(session_id),
                    detail: err.to_string(),
                });
                continue;
            }
        };

        let matching_remotes: Vec<RemoteRecord> = all_remotes
            .iter()
            .filter(|r| r.endpoint.stream == active_stream_id || r.endpoint.stream == root_stream)
            .cloned()
            .collect();

        let mut cursor = 0u64;
        let mut seen_turns = HashSet::new();
        let mut local_turns = Vec::new();
        let mut scan_err: Option<String> = None;
        loop {
            if is_cancelled(cancel) {
                stats.cancelled = true;
                drop(store);
                stats.wal_overlay_bytes_read += ro_storage.bytes_read();
                return Err(("cancelled", "Scan cancelled".to_owned()));
            }
            match stream.events_after(cursor, ROOST_EVENT_PAGE) {
                Ok(events) => {
                    if events.is_empty() {
                        break;
                    }
                    let count = events.len();
                    for record in events {
                        cursor = record.cursor;
                        if let Event::Changed {
                            update,
                            origin: Origin::Local,
                        } = record.event
                            && seen_turns.insert(update.turn_id)
                        {
                            local_turns.push(update.turn_id);
                        }
                    }
                    if count < ROOST_EVENT_PAGE {
                        break;
                    }
                }
                Err(err) => {
                    scan_err = Some(err.to_string());
                    break;
                }
            }
        }
        if let Some(detail) = scan_err {
            result.warnings.push(StableSourceWarning {
                code: "corrupt_stream".to_owned(),
                session_id: Some(session_id.clone()),
                detail,
            });
            continue;
        }

        let session_meta = meta_map.get(&session_id);
        for turn_id in local_turns {
            if is_cancelled(cancel) {
                stats.cancelled = true;
                drop(store);
                stats.wal_overlay_bytes_read += ro_storage.bytes_read();
                return Err(("cancelled", "Scan cancelled".to_owned()));
            }
            stats.roost_turns_seen += 1;

            // Fast coverage check before reading/decoding turn body:
            // 1) Closed marker does not need next_seq at all.
            if !matching_remotes.is_empty()
                && matches!(
                    is_roost_turn_closed(&storage, &matching_remotes, &active_stream_id, turn_id),
                    Ok(true)
                )
            {
                stats.roost_turns_skipped_covered += 1;
                continue;
            }
            // 2) Non-closed turns check prefix coverage using header next_seq (skips body decode).
            if !matching_remotes.is_empty()
                && let Ok(TurnHeaderResult::Found(hdr)) = stream.read_turn_header(turn_id)
                && matches!(
                    is_roost_turn_covered(
                        &storage,
                        &matching_remotes,
                        &active_stream_id,
                        turn_id,
                        hdr.next_seq,
                    ),
                    Ok(true)
                )
            {
                stats.roost_turns_skipped_covered += 1;
                continue;
            }

            stats.roost_turns_decoded += 1;
            let turn = match stream.read_turn(turn_id) {
                Ok(TurnReadResult::Found(t)) => t,
                Ok(_) => continue,
                Err(err) => {
                    result.warnings.push(StableSourceWarning {
                        code: "corrupt_turn".to_owned(),
                        session_id: Some(session_id.clone()),
                        detail: err.to_string(),
                    });
                    continue;
                }
            };

            let sync_state = if !matching_remotes.is_empty() {
                match is_roost_turn_covered(
                    &storage,
                    &matching_remotes,
                    &active_stream_id,
                    turn_id,
                    turn.next_seq,
                ) {
                    Ok(true) => continue,
                    Ok(false) => SYNC_STATE_UNSYNCED,
                    Err(detail) => {
                        result.warnings.push(StableSourceWarning {
                            code: "corrupt_coverage".to_owned(),
                            session_id: Some(session_id.clone()),
                            detail,
                        });
                        SYNC_STATE_UNKNOWN
                    }
                }
            } else if has_any_remote {
                SYNC_STATE_UNSYNCED
            } else {
                SYNC_STATE_UNKNOWN
            };

            let Some(meta_obj) = turn.content.get("lodyHistory").and_then(Value::as_object) else {
                continue;
            };
            if meta_obj.get("kind").and_then(Value::as_str) != Some("message") {
                continue;
            }
            let Some(content) = turn.content.get("content") else {
                continue;
            };
            if entry_is_encrypted(content) {
                continue;
            }
            if !check_entry_account(
                content,
                session_meta,
                current_user_id,
                &mut result.skipped_other_account,
                &mut result.skipped_unverified_account,
            ) {
                continue;
            }
            let text = extract_entry_text(content);
            if text.trim().is_empty() {
                continue;
            }
            let entry_id = content
                .get("id")
                .or_else(|| meta_obj.get("businessId"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned)
                .unwrap_or_else(|| hex::encode(turn_id.as_bytes()));

            result.items.push(StableUnsyncedItem {
                source: SOURCE_ROOST.to_owned(),
                session_id: session_id.clone(),
                session_title: session_meta.and_then(|m| m.title.clone()),
                entry_id,
                role: content
                    .get("role")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                timestamp_ms: parse_timestamp_ms(
                    content
                        .get("timestamp")
                        .or_else(|| content.get("createdAt")),
                ),
                text,
                sync_state: sync_state.to_owned(),
            });
        }
    }

    drop(store);
    stats.wal_overlay_bytes_read += ro_storage.bytes_read();
    Ok(result.finalize())
}

pub(super) fn scan_roost_source(
    data_dir: &Path,
    workspace_id: &str,
    current_user_id: &str,
    meta_map: &HashMap<String, SessionMetaInfo>,
    cached: Option<&CachedSourceEntry>,
    cancel_arc: Option<Arc<AtomicBool>>,
    stats: &mut ScanStats,
) -> (StableSourceResult, Option<CachedSourceEntry>) {
    let cancel = cancel_arc.as_deref();
    let source_db = data_dir.join(ROOST_FILE);
    let wal_path = match validate_source_paths(data_dir, &source_db) {
        SourceOpenOutcome::Absent => return (StableSourceResult::absent(), None),
        SourceOpenOutcome::Failed { code, detail } => {
            return (StableSourceResult::error(code, detail), None);
        }
        SourceOpenOutcome::Ready(p) => p,
    };

    for _attempt in 0..MAX_SNAPSHOT_RETRIES {
        if is_cancelled(cancel) {
            stats.cancelled = true;
            return (StableSourceResult::cancelled(), None);
        }
        let Some(before_stamp) = read_source_stamp(&source_db) else {
            return (StableSourceResult::absent(), None);
        };

        if let Some(prev) = cached
            && prev.stamp == before_stamp
            && prev.result.error.is_none()
        {
            stats.roost_cache_hit = true;
            return (prev.result.clone(), Some(prev.clone()));
        }

        let wal_dirty = before_stamp.wal.as_ref().is_some_and(|w| w.len > 0);
        let outcome = scan_roost_once(
            &source_db,
            &wal_path,
            wal_dirty,
            workspace_id,
            current_user_id,
            meta_map,
            cancel_arc.clone(),
            stats,
        );

        let after_stamp = read_source_stamp(&source_db);
        if after_stamp.as_ref() != Some(&before_stamp) {
            continue;
        }

        return match outcome {
            Ok(result) => {
                let entry = CachedSourceEntry {
                    stamp: before_stamp,
                    result: result.clone(),
                    loro_docs: BTreeMap::new(),
                };
                (result, Some(entry))
            }
            Err((code, detail)) => (StableSourceResult::error(code, detail), None),
        };
    }

    (
        StableSourceResult::error(
            "in_use",
            "Database changed continuously during read scan".to_owned(),
        ),
        None,
    )
}
