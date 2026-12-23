import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect } from 'vitest';

/** Bookkeeping rows the engine writes when it creates a database. Every other table must be empty. */
const ENGINE_TABLES = new Set(['v2_meta', 'v2_roost_kv']);

/** Table name → row count for every table that still holds namespace data. */
function namespaceRows(file: string): Record<string, number> {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5_000 });
  try {
    const rows: Record<string, number> = {};
    for (const { name } of db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[]) {
      if (ENGINE_TABLES.has(name)) continue;
      const { count } = db.prepare(`SELECT COUNT(*) AS count FROM "${name}"`).get() as {
        count: number;
      };
      if (count > 0) rows[name] = count;
    }
    return rows;
  } finally {
    db.close();
  }
}

/**
 * Take the snapshot before a wipe and call the returned function after it. It passes
 * when the namespace file is gone, or when a file is there but holds none of the
 * namespace's data.
 *
 * The second case is an engine race, not a failed wipe: a background upload retry or
 * watcher that comes due just after the drop opens the namespace again, which creates
 * an empty database. Once the pinned engine no longer does that, go back to asserting
 * that the file is absent.
 *
 * On failure the message shows whether the file is the old one (same inode and birth
 * time) and what it holds.
 */
export function snapshotNativeNamespace(dataDir: string, workspaceId: string) {
  const hex = Buffer.from(workspaceId).toString('hex');
  const file = join(dataDir, 'namespaces', `ns_${hex}.sqlite3`);
  const read = <T>(value: () => T) => {
    try {
      return value();
    } catch (error) {
      return String(error);
    }
  };
  const describe = () =>
    read(() => {
      const { ino, birthtimeMs, size } = statSync(file);
      return { ino, birthtimeMs, size };
    });
  const before = describe();
  const takenAt = new Date().toISOString();
  return () => {
    if (!existsSync(file)) return;
    const rows = read(() => namespaceRows(file));
    const report = JSON.stringify(
      {
        file,
        before,
        takenAt,
        now: describe(),
        failedAt: new Date().toISOString(),
        namespaces: read(() => readdirSync(join(dataDir, 'namespaces'))),
        pendingWipeMarker: existsSync(join(dataDir, 'pending-wipes', `${hex}.json`)),
        hostLog: read(() =>
          readFileSync(join(dataDir, 'host.log'), 'utf8').trimEnd().split('\n').slice(-20)
        ),
      },
      null,
      2
    );
    expect(rows, report).toEqual({});
  };
}
