use lody_ports::{PortError, PortErrorKind, PortResult};
use parking_lot::Mutex;
use rusqlite::{Connection, ErrorCode, OpenFlags};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub(crate) const LOCAL_WRITER_LOCK_FILENAME: &str = "local-writer.sqlite3";

/// Cross-runtime exclusive writer lock backed by a dedicated empty SQLite database
/// (`<data_dir>/locks/local-writer.sqlite3`, rollback-journal mode, zero tables, never unlinked).
///
/// Node local writers hold a SQLite `SHARED` read transaction so multiple legitimate Node
/// instances coexist. Rust holds `BEGIN EXCLUSIVE` from before opening `RepoEngine` and
/// importing legacy data until successful storage shutdown or drop.
/// On process crash, the OS releases the SQLite advisory lock automatically.
pub(crate) struct LocalWriterLock {
    // Declared last on `LoroEngineHub` so `RepoEngine` closes before this lock drops.
    // A write permit shares only the lifetime of the transaction, never its connection.
    _conn: Mutex<Connection>,
}

pub(crate) type LocalWritePermit<'a> = tokio::sync::RwLockReadGuard<'a, LocalWriterLock>;

impl LocalWriterLock {
    pub(crate) fn path(data_dir: &Path) -> PathBuf {
        data_dir.join("locks").join(LOCAL_WRITER_LOCK_FILENAME)
    }

    pub(crate) fn acquire_exclusive(data_dir: &Path) -> PortResult<Self> {
        let lock_path = Self::path(data_dir);
        if let Some(parent) = lock_path.parent() {
            fs::create_dir_all(parent).map_err(|err| {
                PortError::from_source(
                    PortErrorKind::Internal,
                    format!(
                        "failed to create local writer lock directory {}: {err}",
                        parent.display()
                    ),
                    err,
                )
            })?;
        }
        let conn = Connection::open_with_flags(
            &lock_path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE,
        )
        .map_err(|err| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!(
                    "failed to open local writer lock {}: {err}",
                    lock_path.display()
                ),
                err,
            )
        })?;
        conn.busy_timeout(Duration::ZERO).map_err(|err| {
            PortError::from_source(
                PortErrorKind::Internal,
                format!(
                    "failed to set zero busy_timeout on local writer lock {}: {err}",
                    lock_path.display()
                ),
                err,
            )
        })?;
        conn.execute_batch("BEGIN EXCLUSIVE").map_err(|err| {
            if is_busy_error(&err) {
                PortError::new(
                    PortErrorKind::Conflict,
                    format!(
                        "local data directory is currently in use by another Lody writer (lock: {})",
                        lock_path.display()
                    ),
                )
            } else {
                PortError::from_source(
                    PortErrorKind::Internal,
                    format!(
                        "failed to acquire local writer lock {}: {err}",
                        lock_path.display()
                    ),
                    err,
                )
            }
        })?;
        Ok(Self {
            _conn: Mutex::new(conn),
        })
    }
}

fn is_busy_error(err: &rusqlite::Error) -> bool {
    matches!(
        err,
        rusqlite::Error::SqliteFailure(inner, _)
            if matches!(inner.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}
