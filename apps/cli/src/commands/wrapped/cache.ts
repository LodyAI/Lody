import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Tally } from './report';

export const CACHE_VERSION = 2;
/** Files modified more recently than this may still be flushing to disk, so avoid freezing them. */
export const CACHE_SETTLE_MS = 2000;

export interface CacheEntry {
  fingerprint: string;
  tally: Tally;
}

interface CacheFile {
  version: number;
  year: number;
  timeZone: string;
  entries: Record<string, CacheEntry>;
}

export function defaultCacheDir(): string {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'suiyin');
  if (process.platform === 'win32')
    return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'suiyin');
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'suiyin');
}

export function cacheFilePath(dir: string, year: number, timeZone: string): string {
  const hash = createHash('sha256').update(timeZone).digest('hex').slice(0, 12);
  return join(dir, `scan-v${CACHE_VERSION}-${year}-${hash}.json`);
}

export function loadCache(file: string, year: number, timeZone: string): Map<string, CacheEntry> {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<CacheFile>;
    if (
      raw.version !== CACHE_VERSION ||
      raw.year !== year ||
      raw.timeZone !== timeZone ||
      typeof raw.entries !== 'object' ||
      raw.entries === null
    )
      return new Map();
    const entries = new Map<string, CacheEntry>();
    for (const [key, entry] of Object.entries(raw.entries)) {
      if (
        entry &&
        typeof entry.fingerprint === 'string' &&
        entry.fingerprint !== '' &&
        entry.tally &&
        typeof entry.tally === 'object'
      )
        entries.set(key, entry);
    }
    return entries;
  } catch {
    return new Map();
  }
}

export function saveCache(
  file: string,
  year: number,
  timeZone: string,
  entries: Map<string, CacheEntry>
): void {
  const payload: CacheFile = {
    version: CACHE_VERSION,
    year,
    timeZone,
    entries: Object.fromEntries(entries),
  };
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(payload));
    renameSync(tmp, file);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {}
  }
}

/** Stats a source file and its optional SQLite `-wal` sibling. Returns null when unreadable. */
export function statWithWal(
  path: string,
  isSqlite: boolean
): { size: number; mtimeMs: number; wal: string } | null {
  try {
    const stat = statSync(path);
    let wal = '';
    let mtimeMs = stat.mtimeMs;
    if (isSqlite) {
      try {
        const walStat = statSync(`${path}-wal`);
        wal = `|wal:${walStat.size}:${walStat.mtimeMs}`;
        if (walStat.mtimeMs > mtimeMs) mtimeMs = walStat.mtimeMs;
      } catch {}
    }
    return { size: stat.size, mtimeMs, wal };
  } catch {
    return null;
  }
}
