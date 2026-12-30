import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LocalWriterLockConflictError,
  acquireLocalWriterSharedLock,
  getLocalWriterLockPath,
} from './local-writer-lock';

const require = createRequire(import.meta.url);
const betterSqlite3Path = require.resolve('better-sqlite3');
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lody-local-writer-lock-'));
  tempDirs.push(dir);
  return dir;
}

type HolderProcess = {
  ready: Promise<string>;
  release: () => Promise<number | null>;
  kill: () => Promise<NodeJS.Signals | number | null>;
};

function spawnSqliteHolder(lockPath: string, mode: 'shared' | 'exclusive'): HolderProcess {
  const script = `
    const Database = require(process.argv[1]);
    const lockPath = process.argv[2];
    const mode = process.argv[3];
    const db = new Database(lockPath, { timeout: 0 });
    db.pragma('busy_timeout = 0');
    try {
      if (mode === 'exclusive') {
        db.exec('BEGIN EXCLUSIVE');
      } else {
        db.exec('BEGIN');
        db.prepare('SELECT COUNT(*) FROM sqlite_schema').get();
      }
      process.stdout.write('READY\\n');
      process.stdin.resume();
      process.stdin.once('end', () => {
        try {
          if (db.inTransaction) db.exec('ROLLBACK');
        } finally {
          db.close();
        }
        process.exit(0);
      });
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : 'ERROR';
      process.stdout.write('ERR:' + code + '\\n');
      try {
        if (db.inTransaction) db.exec('ROLLBACK');
      } finally {
        db.close();
      }
      process.exit(2);
    }
  `;

  const child = spawn(process.execPath, ['-e', script, betterSqlite3Path, lockPath, mode], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const ready = new Promise<string>((resolve, reject) => {
    let buffer = '';
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      child.stdout.off('data', onData);
      resolve(buffer.slice(0, newline).trim());
    };
    child.stdout.on('data', onData);
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (!buffer.includes('\n')) {
        reject(new Error(`holder exited early code=${String(code)} signal=${String(signal)}`));
      }
    });
  });

  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });

  return {
    ready,
    release: async () => {
      child.stdin.end();
      return (await exited).code;
    },
    kill: async () => {
      child.kill('SIGKILL');
      const outcome = await exited;
      return outcome.signal ?? outcome.code;
    },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('acquireLocalWriterSharedLock', () => {
  it('allows multiple Node shared holders simultaneously and blocks Rust-style exclusive holder until released', async () => {
    const dataDir = makeTempDir();
    const lockPath = getLocalWriterLockPath(dataDir);

    const first = acquireLocalWriterSharedLock(dataDir);
    const second = acquireLocalWriterSharedLock(dataDir);
    expect(first.path).toBe(lockPath);
    expect(second.path).toBe(lockPath);
    expect(fs.existsSync(lockPath)).toBe(true);

    const contended = spawnSqliteHolder(lockPath, 'exclusive');
    expect(await contended.ready).toMatch(/^ERR:SQLITE_(?:BUSY|LOCKED)/);
    expect(await contended.release()).toBe(2);

    // Releasing only one shared holder still blocks exclusive.
    first.close();
    const stillContended = spawnSqliteHolder(lockPath, 'exclusive');
    expect(await stillContended.ready).toMatch(/^ERR:SQLITE_(?:BUSY|LOCKED)/);
    expect(await stillContended.release()).toBe(2);

    // Releasing the last shared holder allows exclusive immediately and leaves the file intact.
    second.close();
    expect(fs.existsSync(lockPath)).toBe(true);

    const exclusive = spawnSqliteHolder(lockPath, 'exclusive');
    expect(await exclusive.ready).toBe('READY');
    expect(await exclusive.release()).toBe(0);
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it('rejects Node shared acquisition while an exclusive holder is active and recovers after normal release or SIGKILL', async () => {
    const dataDir = makeTempDir();
    const lockPath = getLocalWriterLockPath(dataDir);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

    const exclusive = spawnSqliteHolder(lockPath, 'exclusive');
    expect(await exclusive.ready).toBe('READY');
    expect(() => acquireLocalWriterSharedLock(dataDir)).toThrow(LocalWriterLockConflictError);

    expect(await exclusive.release()).toBe(0);
    const acquiredAfterRelease = acquireLocalWriterSharedLock(dataDir);
    acquiredAfterRelease.close();

    const crashedHolder = spawnSqliteHolder(lockPath, 'exclusive');
    expect(await crashedHolder.ready).toBe('READY');
    expect(() => acquireLocalWriterSharedLock(dataDir)).toThrow(LocalWriterLockConflictError);

    await crashedHolder.kill();
    const acquiredAfterCrash = acquireLocalWriterSharedLock(dataDir);
    acquiredAfterCrash.close();
    expect(fs.existsSync(lockPath)).toBe(true);
  });

  it('keeps the lock database empty and non-WAL without unlinking the file', () => {
    const dataDir = makeTempDir();
    const lock = acquireLocalWriterSharedLock(dataDir);
    lock.close();

    expect(fs.existsSync(lock.path)).toBe(true);
    const db = new Database(lock.path, { readonly: true });
    try {
      const tables = db
        .prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE type = 'table'")
        .get() as { count: number };
      const journalMode = db.pragma('journal_mode', { simple: true });
      expect(tables.count).toBe(0);
      expect(String(journalMode).toLowerCase()).not.toBe('wal');
    } finally {
      db.close();
    }
  });
});
