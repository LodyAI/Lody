import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export const LOCAL_WRITER_LOCK_FILENAME = 'local-writer.sqlite3';

export type LocalWriterLock = {
  readonly path: string;
  readonly close: () => void;
};

export class LocalWriterLockConflictError extends Error {
  readonly code = 'LOCAL_WRITER_LOCK_CONFLICT' as const;

  constructor(
    readonly lockPath: string,
    cause?: unknown
  ) {
    super(
      `Local data directory is currently owned by a Rust Lody engine (lock: ${lockPath}).`,
      cause === undefined ? undefined : { cause }
    );
    this.name = 'LocalWriterLockConflictError';
  }
}

export function getLocalWriterLockPath(dataDir: string): string {
  return path.join(dataDir, 'locks', LOCAL_WRITER_LOCK_FILENAME);
}

function isSqliteBusyError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const { code } = error;
  return (
    typeof code === 'string' &&
    (code === 'SQLITE_BUSY' ||
      code.startsWith('SQLITE_BUSY_') ||
      code === 'SQLITE_LOCKED' ||
      code.startsWith('SQLITE_LOCKED_'))
  );
}

/**
 * Acquires a SQLite SHARED read transaction (`BEGIN; SELECT COUNT(*) FROM sqlite_schema;`)
 * on `<dataDir>/locks/local-writer.sqlite3` without creating tables, enabling WAL,
 * persisting business data, or ever unlinking the lock file.
 *
 * Multiple Node instances may hold this shared lock concurrently, while a Rust
 * `LoroEngineHub` holding `BEGIN EXCLUSIVE` excludes Node (and vice versa).
 * On process exit or crash, the OS releases the SQLite file lock automatically.
 */
export function acquireLocalWriterSharedLock(dataDir: string): LocalWriterLock {
  const lockPath = getLocalWriterLockPath(dataDir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  const db = new Database(lockPath, { timeout: 0 });
  try {
    db.pragma('busy_timeout = 0');
    db.exec('BEGIN');
    db.prepare('SELECT COUNT(*) FROM sqlite_schema').get();
  } catch (error) {
    try {
      if (db.inTransaction) {
        db.exec('ROLLBACK');
      }
    } catch {
      // Closing the connection below releases any remaining lock state.
    }
    db.close();
    if (isSqliteBusyError(error)) {
      throw new LocalWriterLockConflictError(lockPath, error);
    }
    throw error;
  }

  let closed = false;
  return {
    path: lockPath,
    close: () => {
      if (closed) return;
      closed = true;
      try {
        if (db.inTransaction) {
          db.exec('ROLLBACK');
        }
      } finally {
        db.close();
      }
    },
  };
}
