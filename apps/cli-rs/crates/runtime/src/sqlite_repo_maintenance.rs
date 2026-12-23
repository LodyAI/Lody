use crate::DaemonRuntime;
use crate::task_scope::TaskScope;
use lody_telemetry::tracing;
use rusqlite::{Connection, ErrorCode, OpenFlags};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

/// Policy mirroring TS `DEFAULT_SQLITE_MAINTENANCE_POLICY`.
///
/// Room oplog compaction is already handled internally by `loro-repo-engine`
/// (`AUTO_COMPACT_OPLOG_LEN = 64`, `AUTO_COMPACT_OPLOG_BYTES = 4 MiB`), so this
/// background pass focuses on reclaiming SQLite freelist pages and checkpointing
/// WAL files without ever dropping room data or unsynced outbox rows.
#[derive(Debug, Clone, Copy)]
pub struct SqliteMaintenancePolicy {
    pub initial_delay: Duration,
    pub interval: Duration,
    pub vacuum_min_freelist_bytes: u64,
    pub vacuum_min_freelist_ratio: f64,
    pub vacuum_headroom_bytes: u64,
    pub pre_open_vacuum_max_live_bytes: u64,
    pub incremental_vacuum_pages_per_step: u32,
    pub incremental_vacuum_max_steps: usize,
    pub wal_checkpoint_min_bytes: u64,
}

pub const DEFAULT_SQLITE_MAINTENANCE_POLICY: SqliteMaintenancePolicy = SqliteMaintenancePolicy {
    initial_delay: Duration::from_secs(30),
    interval: Duration::from_secs(30 * 60),
    vacuum_min_freelist_bytes: 64 * 1024 * 1024,
    vacuum_min_freelist_ratio: 0.25,
    vacuum_headroom_bytes: 256 * 1024 * 1024,
    pre_open_vacuum_max_live_bytes: 512 * 1024 * 1024,
    incremental_vacuum_pages_per_step: 4_096,
    incremental_vacuum_max_steps: 16,
    wal_checkpoint_min_bytes: 64 * 1024 * 1024,
};

#[derive(Debug, Default, PartialEq, Eq)]
pub struct SqliteDbMaintenanceReport {
    pub freelist_pages_reclaimed: u64,
    pub ran_full_vacuum: bool,
    pub ran_wal_checkpoint: bool,
}

#[derive(Debug, Clone, Copy)]
struct SpaceStats {
    page_count: u64,
    page_size: u64,
    freelist_count: u64,
    auto_vacuum: i64,
}

fn is_busy(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(ffi, _)
            if matches!(ffi.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

fn read_pragma_u64(conn: &Connection, pragma: &str) -> rusqlite::Result<u64> {
    let val: i64 = conn.query_row(&format!("PRAGMA {pragma}"), [], |row| row.get(0))?;
    Ok(u64::try_from(val.max(0)).unwrap_or(0))
}

fn read_space_stats(conn: &Connection) -> rusqlite::Result<SpaceStats> {
    Ok(SpaceStats {
        page_count: read_pragma_u64(conn, "page_count")?,
        page_size: read_pragma_u64(conn, "page_size")?,
        freelist_count: read_pragma_u64(conn, "freelist_count")?,
        auto_vacuum: conn.query_row("PRAGMA auto_vacuum", [], |row| row.get(0))?,
    })
}

fn has_loro_repo_schema(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'v2_meta' LIMIT 1",
        [],
        |row| row.get::<_, i64>(0),
    )
    .is_ok()
}

fn wal_file_bytes(db_path: &Path) -> u64 {
    let mut wal_os = db_path.as_os_str().to_os_string();
    wal_os.push("-wal");
    std::fs::metadata(PathBuf::from(wal_os))
        .map(|m| m.len())
        .unwrap_or(0)
}

/// Lists workspace Loro SQLite files (`ns_<hex>.sqlite3`) under `<data_dir>/loro/namespaces`.
pub fn list_workspace_sqlite_dbs(data_dir: &Path) -> Vec<PathBuf> {
    let ns_dir = data_dir.join("loro").join("namespaces");
    let Ok(entries) = std::fs::read_dir(&ns_dir) else {
        return Vec::new();
    };
    let mut dbs = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if name.starts_with("ns_") && name.ends_with(".sqlite3") && path.is_file() {
            dbs.push(path);
        }
    }
    dbs.sort();
    dbs
}

/// Returns available bytes on the volume containing `dir`, matching longest mount point.
pub fn volume_free_bytes(dir: &Path) -> Option<u64> {
    let canonical = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let mut best: Option<(usize, u64)> = None;
    for disk in disks.list() {
        let mount = disk.mount_point();
        if canonical.starts_with(mount) {
            let depth = mount.as_os_str().len();
            if best.is_none_or(|(best_depth, _)| depth >= best_depth) {
                best = Some((depth, disk.available_space()));
            }
        }
    }
    best.map(|(_, bytes)| bytes)
}

/// Runs non-blocking space reclamation and WAL checkpointing on one workspace SQLite DB.
///
/// Uses `busy_timeout = 0` so active writers are never stalled, and never modifies
/// any `v2_*` table rows. Set `allow_full_vacuum = true` only when no `LoroEngineHub`
/// connection is open for `db_path` (e.g. before `open_dir` at daemon startup).
pub fn maintain_sqlite_db(
    db_path: &Path,
    policy: &SqliteMaintenancePolicy,
    allow_full_vacuum: bool,
    get_free_disk_bytes: &dyn Fn(&Path) -> Option<u64>,
    cancel: &CancellationToken,
) -> SqliteDbMaintenanceReport {
    let mut report = SqliteDbMaintenanceReport::default();
    if cancel.is_cancelled() {
        return report;
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = Connection::open_with_flags(db_path, flags) else {
        return report;
    };
    if let Err(err) = conn.busy_timeout(Duration::ZERO) {
        if !is_busy(&err) {
            tracing::debug!(path = %db_path.display(), error = %err, "sqlite maintenance busy_timeout failed");
        }
        return report;
    }
    if !has_loro_repo_schema(&conn) {
        return report;
    }
    let stats = match read_space_stats(&conn) {
        Ok(s) => s,
        Err(err) => {
            if !is_busy(&err) {
                tracing::debug!(path = %db_path.display(), error = %err, "sqlite maintenance stats failed");
            }
            return report;
        }
    };

    let total_bytes = stats.page_count.saturating_mul(stats.page_size);
    let freelist_bytes = stats.freelist_count.saturating_mul(stats.page_size);
    let live_bytes = total_bytes.saturating_sub(freelist_bytes);

    if allow_full_vacuum
        && stats.auto_vacuum == 0
        && stats.freelist_count > 0
        && total_bytes > 0
        && freelist_bytes >= policy.vacuum_min_freelist_bytes
        && (freelist_bytes as f64) / (total_bytes as f64) >= policy.vacuum_min_freelist_ratio
    {
        if live_bytes > policy.pre_open_vacuum_max_live_bytes {
            tracing::warn!(
                path = %db_path.display(),
                live_bytes,
                max_live_bytes = policy.pre_open_vacuum_max_live_bytes,
                "skipping pre-open SQLite VACUUM because live data exceeds startup bound"
            );
        } else {
            let parent = db_path.parent().unwrap_or_else(|| Path::new("."));
            let free_bytes = get_free_disk_bytes(parent);
            let required_bytes = ((live_bytes as f64) * 1.5).ceil() as u64;
            let required_bytes = required_bytes.saturating_add(policy.vacuum_headroom_bytes);
            if !cancel.is_cancelled() && free_bytes.is_some_and(|free| free >= required_bytes) {
                match conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;") {
                    Ok(()) => {
                        let after_freelist = read_pragma_u64(&conn, "freelist_count").unwrap_or(0);
                        report.freelist_pages_reclaimed =
                            stats.freelist_count.saturating_sub(after_freelist);
                        report.ran_full_vacuum = true;
                    }
                    Err(err) if is_busy(&err) => {
                        tracing::trace!(path = %db_path.display(), "sqlite maintenance VACUUM deferred: busy");
                    }
                    Err(err) => {
                        tracing::debug!(path = %db_path.display(), error = %err, "sqlite maintenance VACUUM skipped");
                    }
                }
            }
        }
    } else if stats.auto_vacuum == 2 && stats.freelist_count > 0 {
        let mut prev_freelist = stats.freelist_count;
        for _ in 0..policy.incremental_vacuum_max_steps {
            if cancel.is_cancelled() || prev_freelist == 0 {
                break;
            }
            let step_sql = format!(
                "PRAGMA incremental_vacuum({})",
                policy.incremental_vacuum_pages_per_step
            );
            match conn.execute_batch(&step_sql) {
                Ok(()) => {
                    let next_freelist =
                        read_pragma_u64(&conn, "freelist_count").unwrap_or(prev_freelist);
                    let reclaimed = prev_freelist.saturating_sub(next_freelist);
                    if reclaimed == 0 {
                        break;
                    }
                    report.freelist_pages_reclaimed =
                        report.freelist_pages_reclaimed.saturating_add(reclaimed);
                    prev_freelist = next_freelist;
                }
                Err(err) if !is_busy(&err) => {
                    tracing::debug!(path = %db_path.display(), error = %err, "sqlite maintenance incremental_vacuum skipped");
                    break;
                }
                Err(_) => break,
            }
        }
    }

    if !cancel.is_cancelled() {
        let checkpoint_sql = if report.freelist_pages_reclaimed > 0 || report.ran_full_vacuum {
            Some("PRAGMA wal_checkpoint(TRUNCATE)")
        } else if wal_file_bytes(db_path) >= policy.wal_checkpoint_min_bytes {
            Some("PRAGMA wal_checkpoint(PASSIVE)")
        } else {
            None
        };
        if let Some(sql) = checkpoint_sql {
            match conn.execute_batch(sql) {
                Ok(()) => report.ran_wal_checkpoint = true,
                Err(err) if is_busy(&err) => {
                    tracing::trace!(path = %db_path.display(), "sqlite maintenance wal_checkpoint deferred: busy");
                }
                Err(err) => {
                    tracing::debug!(path = %db_path.display(), error = %err, "sqlite maintenance wal_checkpoint skipped");
                }
            }
        }
    }

    report
}

/// Runs the one-time full `VACUUM` (`auto_vacuum = NONE` -> `INCREMENTAL`) on eligible
/// namespace databases before `LoroEngineHub` opens them, so active commits never hit
/// `loro-repo-storage`'s 5 s `busy_timeout` (which does not retry `SQLITE_BUSY`).
pub fn run_pre_open_sqlite_vacuum(data_dir: &Path, policy: &SqliteMaintenancePolicy) {
    let cancel = CancellationToken::new();
    for db_path in list_workspace_sqlite_dbs(data_dir) {
        let report = maintain_sqlite_db(&db_path, policy, true, &volume_free_bytes, &cancel);
        if report.ran_full_vacuum {
            tracing::info!(
                path = %db_path.display(),
                freelist_pages_reclaimed = report.freelist_pages_reclaimed,
                wal_checkpoint = report.ran_wal_checkpoint,
                "pre-open SQLite VACUUM upgraded database to incremental auto_vacuum"
            );
            // Bound startup latency: upgrade at most one eligible database per launch.
            break;
        }
    }
}

pub fn run_sqlite_repo_maintenance_pass(
    data_dir: &Path,
    policy: &SqliteMaintenancePolicy,
    cancel: &CancellationToken,
) {
    for db_path in list_workspace_sqlite_dbs(data_dir) {
        if cancel.is_cancelled() {
            break;
        }
        // Never run full VACUUM while LoroEngineHub holds open connections.
        let report = maintain_sqlite_db(&db_path, policy, false, &volume_free_bytes, cancel);
        if report.freelist_pages_reclaimed > 0
            || report.ran_full_vacuum
            || report.ran_wal_checkpoint
        {
            tracing::info!(
                path = %db_path.display(),
                freelist_pages_reclaimed = report.freelist_pages_reclaimed,
                full_vacuum = report.ran_full_vacuum,
                wal_checkpoint = report.ran_wal_checkpoint,
                "SQLite repo maintenance completed"
            );
        }
    }
}

impl DaemonRuntime {
    /// Starts periodic non-blocking maintenance for Loro workspace SQLite databases
    /// under `<data_dir>/loro/namespaces`.
    pub fn start_sqlite_repo_maintenance(&self, data_dir: PathBuf) {
        if self.root_cancel.is_cancelled() || tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let Some(spawner) = self.root_scope.lock().as_ref().map(TaskScope::spawner) else {
            return;
        };
        drop(spawner.spawn_cooperative(move |cancel| async move {
            let policy = DEFAULT_SQLITE_MAINTENANCE_POLICY;
            tokio::select! {
                () = cancel.cancelled() => return,
                () = tokio::time::sleep(policy.initial_delay) => {}
            }
            loop {
                let dir = data_dir.clone();
                let cancel_pass = cancel.clone();
                let res = tokio::task::spawn_blocking(move || {
                    run_sqlite_repo_maintenance_pass(&dir, &policy, &cancel_pass);
                })
                .await;
                if let Err(err) = res {
                    tracing::debug!(error = %err, "sqlite repo maintenance pass aborted");
                }
                tokio::select! {
                    () = cancel.cancelled() => return,
                    () = tokio::time::sleep(policy.interval) => {}
                }
            }
        }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_bloated_loro_db(path: &Path, auto_vacuum_incremental: bool) -> u64 {
        let conn = Connection::open(path).unwrap();
        let mode = if auto_vacuum_incremental {
            "INCREMENTAL"
        } else {
            "NONE"
        };
        conn.execute_batch(&format!(
            "PRAGMA auto_vacuum = {mode};
             PRAGMA journal_mode = WAL;
             CREATE TABLE v2_meta (k TEXT PRIMARY KEY, v INTEGER NOT NULL) WITHOUT ROWID;
             INSERT INTO v2_meta (k, v) VALUES ('schema_version', 1), ('tx_id', 7);
             CREATE TABLE v2_rooms (room_id TEXT PRIMARY KEY, payload BLOB NOT NULL);
             INSERT INTO v2_rooms (room_id, payload) VALUES ('keep-me', zeroblob(4096));
             CREATE TABLE bloat (id INTEGER PRIMARY KEY, data BLOB NOT NULL);"
        ))
        .unwrap();
        let chunk = vec![0xABu8; 64 * 1024];
        for i in 0..48 {
            conn.execute("INSERT INTO bloat (id, data) VALUES (?1, ?2)", (i, &chunk))
                .unwrap();
        }
        conn.execute_batch("DELETE FROM bloat; DROP TABLE bloat; PRAGMA wal_checkpoint(TRUNCATE);")
            .unwrap();
        drop(conn);
        std::fs::metadata(path).unwrap().len()
    }

    #[test]
    fn full_vacuum_respects_disk_headroom_reclaims_space_and_preserves_data() {
        let tmp = tempfile::tempdir().unwrap();
        let ns_dir = tmp.path().join("loro").join("namespaces");
        std::fs::create_dir_all(&ns_dir).unwrap();
        let db_path = ns_dir.join("ns_6c6f63616c.sqlite3");
        let size_before = create_bloated_loro_db(&db_path, false);

        let policy = SqliteMaintenancePolicy {
            vacuum_min_freelist_bytes: 512 * 1024,
            vacuum_min_freelist_ratio: 0.25,
            vacuum_headroom_bytes: 1024 * 1024,
            ..DEFAULT_SQLITE_MAINTENANCE_POLICY
        };
        let cancel = CancellationToken::new();

        // Background pass (allow_full_vacuum = false) must never run full VACUUM.
        let bg_skip =
            maintain_sqlite_db(&db_path, &policy, false, &|_| Some(u64::MAX / 2), &cancel);
        assert!(!bg_skip.ran_full_vacuum);
        assert_eq!(bg_skip.freelist_pages_reclaimed, 0);

        // Low free disk space must skip VACUUM safely.
        let skipped = maintain_sqlite_db(&db_path, &policy, true, &|_| Some(1024), &cancel);
        assert!(!skipped.ran_full_vacuum);
        assert_eq!(skipped.freelist_pages_reclaimed, 0);

        // Live data exceeding pre_open_vacuum_max_live_bytes must skip VACUUM safely.
        let over_cap = SqliteMaintenancePolicy {
            pre_open_vacuum_max_live_bytes: 1,
            ..policy
        };
        let capped =
            maintain_sqlite_db(&db_path, &over_cap, true, &|_| Some(u64::MAX / 2), &cancel);
        assert!(!capped.ran_full_vacuum);
        assert_eq!(capped.freelist_pages_reclaimed, 0);

        // Sufficient free disk space upgrades to incremental and reclaims space.
        let reclaimed =
            maintain_sqlite_db(&db_path, &policy, true, &|_| Some(u64::MAX / 2), &cancel);
        assert!(reclaimed.ran_full_vacuum);
        assert!(reclaimed.freelist_pages_reclaimed > 0);
        assert!(reclaimed.ran_wal_checkpoint);

        let size_after = std::fs::metadata(&db_path).unwrap().len();
        assert!(
            size_after < size_before,
            "expected DB to shrink: before={size_before}, after={size_after}"
        );

        let conn = Connection::open(&db_path).unwrap();
        let av: i64 = conn
            .query_row("PRAGMA auto_vacuum", [], |r| r.get(0))
            .unwrap();
        assert_eq!(av, 2, "must upgrade auto_vacuum to INCREMENTAL");
        let tx_id: i64 = conn
            .query_row("SELECT v FROM v2_meta WHERE k = 'tx_id'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tx_id, 7);
        let kept_len: i64 = conn
            .query_row(
                "SELECT length(payload) FROM v2_rooms WHERE room_id = 'keep-me'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kept_len, 4096);
    }

    #[test]
    fn incremental_vacuum_reclaims_freelist_without_full_vacuum() {
        let tmp = tempfile::tempdir().unwrap();
        let db_path = tmp.path().join("ns_inc.sqlite3");
        let size_before = create_bloated_loro_db(&db_path, true);
        let cancel = CancellationToken::new();

        let report = maintain_sqlite_db(
            &db_path,
            &DEFAULT_SQLITE_MAINTENANCE_POLICY,
            false,
            &|_| Some(0),
            &cancel,
        );
        assert!(!report.ran_full_vacuum);
        assert!(report.freelist_pages_reclaimed > 0);
        assert!(report.ran_wal_checkpoint);

        let size_after = std::fs::metadata(&db_path).unwrap().len();
        assert!(
            size_after < size_before,
            "expected incremental vacuum to shrink DB: before={size_before}, after={size_after}"
        );

        let conn = Connection::open(&db_path).unwrap();
        let kept_len: i64 = conn
            .query_row(
                "SELECT length(payload) FROM v2_rooms WHERE room_id = 'keep-me'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(kept_len, 4096);
    }

    #[test]
    fn skips_non_loro_sqlite_db_and_locked_db() {
        let tmp = tempfile::tempdir().unwrap();
        let other = tmp.path().join("ns_other.sqlite3");
        let conn = Connection::open(&other).unwrap();
        conn.execute_batch("CREATE TABLE unrelated (x INTEGER);")
            .unwrap();
        drop(conn);
        let cancel = CancellationToken::new();
        let r = maintain_sqlite_db(
            &other,
            &DEFAULT_SQLITE_MAINTENANCE_POLICY,
            true,
            &|_| Some(u64::MAX / 2),
            &cancel,
        );
        assert_eq!(r, SqliteDbMaintenanceReport::default());

        let locked = tmp.path().join("ns_locked.sqlite3");
        create_bloated_loro_db(&locked, true);
        let writer = Connection::open(&locked).unwrap();
        writer.execute_batch("BEGIN EXCLUSIVE;").unwrap();
        let r_locked = maintain_sqlite_db(
            &locked,
            &DEFAULT_SQLITE_MAINTENANCE_POLICY,
            true,
            &|_| Some(u64::MAX / 2),
            &cancel,
        );
        assert_eq!(r_locked, SqliteDbMaintenanceReport::default());
        writer.execute_batch("ROLLBACK;").unwrap();
    }

    #[test]
    fn pre_open_vacuum_upgrades_at_most_one_database_per_start() {
        let tmp = tempfile::tempdir().unwrap();
        let ns_dir = tmp.path().join("loro").join("namespaces");
        std::fs::create_dir_all(&ns_dir).unwrap();
        let db1 = ns_dir.join("ns_0001.sqlite3");
        let db2 = ns_dir.join("ns_0002.sqlite3");
        create_bloated_loro_db(&db1, false);
        create_bloated_loro_db(&db2, false);

        let policy = SqliteMaintenancePolicy {
            vacuum_min_freelist_bytes: 512 * 1024,
            vacuum_min_freelist_ratio: 0.25,
            vacuum_headroom_bytes: 0,
            ..DEFAULT_SQLITE_MAINTENANCE_POLICY
        };
        run_pre_open_sqlite_vacuum(tmp.path(), &policy);

        let av = |p: &Path| -> i64 {
            Connection::open(p)
                .unwrap()
                .query_row("PRAGMA auto_vacuum", [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(av(&db1), 2, "first eligible DB should be upgraded");
        assert_eq!(av(&db2), 0, "second DB must wait for the next startup");
    }
}
