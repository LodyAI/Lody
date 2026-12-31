import { availableParallelism } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { SessionRef } from 'huihua';
import { sessions } from 'huihua';
import { millisOf } from 'huihua/observe';
import {
  CACHE_SETTLE_MS,
  type CacheEntry,
  cacheFilePath,
  defaultCacheDir,
  loadCache,
  saveCache,
  statWithWal,
} from './cache';
import type { Tally } from './report';
import { SessionReader, TallyBuilder } from './tally';

export interface ScanProgress {
  stage: 'scan' | 'read';
  done: number;
  total: number;
  cached?: number;
  missed?: number;
}
export interface ScanResult {
  tally: Tally;
  unreadable: number;
  found: number;
  cached: number;
  read: number;
}
export interface ScanOptions {
  year: number;
  timeZone: string;
  providers?: string[];
  homeDir?: string;
  cache?: boolean;
  cacheDir?: string;
  onProgress?: (progress: ScanProgress) => void;
}
export interface WorkerTask {
  cacheKey: string;
  refs: SessionRef[];
  weight: number;
}
export interface WorkerTaskResult {
  cacheKey: string;
  tally: Tally;
  unreadable: number;
}
export interface WorkerJob {
  tasks: WorkerTask[];
  year: number;
  timeZone: string;
}
export type WorkerMessage = { done: number } | { results: WorkerTaskResult[] };

export async function readAll(
  refs: readonly SessionRef[],
  builder: TallyBuilder,
  onDone: () => void
): Promise<number> {
  let unreadable = 0;
  for (const ref of refs) {
    const model =
      typeof ref.metadata.current_model_id === 'string'
        ? ref.metadata.current_model_id
        : typeof ref.metadata.model_id === 'string'
          ? ref.metadata.model_id
          : undefined;
    const reader = new SessionReader(builder, {
      ref,
      provider: ref.provider,
      subagent: isSubagent(ref),
      ...(ref.workspace?.path ? { project: projectOf(ref.workspace.path) } : {}),
      ...(model !== undefined ? { model } : {}),
    });
    try {
      const open = await sessions.open(ref);
      // Codex usage comes from event/providerMetadata alone; Claude and UsageLedger providers need record frames.
      const selection = {
        events: ['user_message', 'assistant_message', 'tool_call', 'usage'] as const,
        records: ref.provider !== 'codex',
        metadata: false,
      };
      if (open.consume) await open.consume(selection, (frame) => reader.add(frame));
      else for await (const frame of open.select?.(selection) ?? open.stream()) reader.add(frame);
    } catch {
      // A live or damaged file still contributes what was read before it broke.
      unreadable++;
    }
    reader.end();
    onDone();
  }
  return unreadable;
}

function isSubagent(ref: SessionRef): boolean {
  return (
    ref.source.path.includes(`${sep}subagents${sep}`) ||
    typeof ref.metadata.agentId === 'string' ||
    typeof ref.metadata.parent_id === 'string'
  );
}
/** Worktrees of one repository are one project; only the count is ever reported. */
function projectOf(path: string): string {
  return path.replace(/[\\/](?:\.?worktrees)[\\/].*$/, '');
}

function cacheKeyOf(ref: SessionRef): string {
  // Resumed Claude sessions share message ids with their original in the same folder: cache and read folders whole.
  return ref.provider === 'claude'
    ? `claude:${dirname(ref.source.path.split(`${sep}subagents${sep}`)[0]!)}`
    : `${ref.provider}:${ref.source.path}`;
}
function isSqliteRef(ref: SessionRef): boolean {
  return ref.source.format.endsWith('sqlite') || /\.(?:sqlite3?|db)$/i.test(ref.source.path);
}

export async function scanYear(options: ScanOptions): Promise<ScanResult> {
  const { year, timeZone, onProgress } = options;
  onProgress?.({ stage: 'scan', done: 0, total: 0 });
  const { refs, failures } = await sessions.scan({
    ...(options.providers ? { providers: options.providers } : {}),
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
  });
  const start = Date.UTC(year, 0, 1) - 86_400_000;
  const end = Date.UTC(year + 1, 0, 1) + 86_400_000;
  // Stat each unique source file once so shared SQLite DBs do not multiply their size by session count.
  const refsPerPath = new Map<string, number>();
  const sizeByPath = new Map<string, number>();
  const mtimeByPath = new Map<string, number>();
  const walByPath = new Map<string, string>();
  const statOkByPath = new Map<string, boolean>();
  for (const ref of refs) {
    const { path } = ref.source;
    refsPerPath.set(path, (refsPerPath.get(path) ?? 0) + 1);
    if (!sizeByPath.has(path)) {
      const info = statWithWal(path, isSqliteRef(ref));
      sizeByPath.set(path, info?.size ?? 0);
      mtimeByPath.set(path, info?.mtimeMs ?? Infinity);
      walByPath.set(path, info?.wal ?? '');
      statOkByPath.set(path, info !== null);
    }
  }
  const jobs = refs.flatMap((ref) => {
    const { path } = ref.source;
    const last = Math.max(millisOf(ref.updatedAt) ?? 0, mtimeByPath.get(path)!);
    if (last < start || (millisOf(ref.createdAt) ?? start) > end) return [];
    const share = (sizeByPath.get(path) ?? 0) / (refsPerPath.get(path) ?? 1);
    // Compressed rollouts do more CPU work per byte on disk than uncompressed JSONL or SQLite.
    const weight = ref.source.format === 'jsonl_zstd' ? share * 2 : share;
    return [{ ref, weight, cacheKey: cacheKeyOf(ref) }];
  });

  // Skip the global cache when scanning an explicit custom homeDir unless a cacheDir is also supplied.
  const useCache =
    options.cache !== false && (options.cacheDir !== undefined || options.homeDir === undefined);
  const cacheFile = useCache
    ? cacheFilePath(options.cacheDir ?? defaultCacheDir(), year, timeZone)
    : undefined;
  const existingCache = cacheFile
    ? loadCache(cacheFile, year, timeZone)
    : new Map<string, CacheEntry>();
  const nextCache = new Map(existingCache);
  let cacheDirty = false;

  // Group jobs by cache unit to compute stable fingerprints and match incremental hits.
  interface CacheGroup {
    refs: SessionRef[];
    weight: number;
    fingerprint: string;
    cacheable: boolean;
    isClaude: boolean;
  }
  const cacheGroups = new Map<string, CacheGroup>();
  for (const job of jobs) {
    let group = cacheGroups.get(job.cacheKey);
    if (!group) {
      group = {
        refs: [],
        weight: 0,
        fingerprint: '',
        cacheable: true,
        isClaude: job.ref.provider === 'claude',
      };
      cacheGroups.set(job.cacheKey, group);
    }
    group.refs.push(job.ref);
    group.weight += job.weight;
  }
  const now = Date.now();
  for (const group of cacheGroups.values()) {
    const paths = [...new Set(group.refs.map((ref) => ref.source.path))].sort();
    let maxMtime = 0;
    let ok = true;
    const fileParts = paths.map((path) => {
      if (!statOkByPath.get(path)) {
        ok = false;
        return '';
      }
      const mtime = mtimeByPath.get(path)!;
      if (mtime > maxMtime) maxMtime = mtime;
      return `${path}:${sizeByPath.get(path)}:${mtime}${walByPath.get(path)}`;
    });
    const ids = group.refs
      .map((ref) => ref.id)
      .sort()
      .join(',');
    group.fingerprint = ok ? `${fileParts.join('\n')}\n#${ids}` : '';
    group.cacheable = ok && now - maxMtime >= CACHE_SETTLE_MS;
  }

  // Prune stale cache entries only for providers included in this scan.
  if (useCache) {
    const scoped = options.providers ? new Set(options.providers) : undefined;
    for (const key of existingCache.keys()) {
      const provider = key.slice(0, key.indexOf(':'));
      if ((!scoped || scoped.has(provider)) && !cacheGroups.has(key)) {
        nextCache.delete(key);
        cacheDirty = true;
      }
    }
  }

  const builder = new TallyBuilder(year, timeZone);
  let done = 0;
  let cachedCount = 0;
  let unreadable = failures.length;
  const missedCount = () => Math.max(0, jobs.length - cachedCount);
  const step = (by: number) =>
    onProgress?.({
      stage: 'read',
      done: (done += by),
      total: jobs.length,
      cached: cachedCount,
      missed: missedCount(),
    });

  const missedGroups = new Map<string, CacheGroup>();
  for (const [cacheKey, group] of cacheGroups) {
    const cached = useCache && group.fingerprint !== '' ? existingCache.get(cacheKey) : undefined;
    if (cached && cached.fingerprint === group.fingerprint) {
      builder.merge(cached.tally);
      cachedCount += group.refs.length;
      done += group.refs.length;
      continue;
    }
    missedGroups.set(cacheKey, group);
  }
  step(0);

  if (missedGroups.size > 0) {
    let missedBytes = 0;
    const missedPaths = new Set<string>();
    for (const group of missedGroups.values()) {
      for (const ref of group.refs) {
        if (!missedPaths.has(ref.source.path)) {
          missedPaths.add(ref.source.path);
          missedBytes += sizeByPath.get(ref.source.path) ?? 0;
        }
      }
    }

    // Claude folders stay whole; non-Claude providers split per session so shared SQLite DBs balance across workers.
    const tasks: WorkerTask[] = [];
    for (const [cacheKey, group] of missedGroups) {
      if (group.isClaude) {
        tasks.push({ cacheKey, refs: group.refs, weight: group.weight });
      } else {
        const share = group.weight / group.refs.length;
        for (const ref of group.refs) tasks.push({ cacheKey, refs: [ref], weight: share });
      }
    }

    const record = (results: WorkerTaskResult[]) => {
      const combined = new Map<string, { builder: TallyBuilder; unreadable: number }>();
      for (const result of results) {
        builder.merge(result.tally);
        unreadable += result.unreadable;
        let acc = combined.get(result.cacheKey);
        if (!acc) {
          acc = { builder: new TallyBuilder(year, timeZone), unreadable: 0 };
          combined.set(result.cacheKey, acc);
        }
        acc.builder.merge(result.tally);
        acc.unreadable += result.unreadable;
      }
      if (useCache) {
        for (const [cacheKey, acc] of combined) {
          const group = missedGroups.get(cacheKey)!;
          if (acc.unreadable === 0 && group.cacheable) {
            nextCache.set(cacheKey, {
              fingerprint: group.fingerprint,
              tally: acc.builder.finish(),
            });
            cacheDirty = true;
          } else if (nextCache.delete(cacheKey)) {
            cacheDirty = true;
          }
        }
      }
    };

    const count =
      missedBytes < 50e6 ? 1 : Math.min(8, Math.max(1, availableParallelism() - 1), tasks.length);
    if (count === 1) {
      const results: WorkerTaskResult[] = [];
      for (const [cacheKey, group] of missedGroups) {
        const groupBuilder = new TallyBuilder(year, timeZone);
        const groupUnreadable = await readAll(group.refs, groupBuilder, () => step(1));
        results.push({ cacheKey, tally: groupBuilder.finish(), unreadable: groupUnreadable });
      }
      record(results);
    } else {
      const bins = Array.from({ length: count }, () => ({ tasks: [] as WorkerTask[], weight: 0 }));
      for (const task of [...tasks].sort((a, b) => b.weight - a.weight)) {
        const bin = bins.reduce((a, b) => (b.weight < a.weight ? b : a));
        bin.tasks.push(task);
        bin.weight += task.weight;
      }
      const allResults: WorkerTaskResult[] = [];
      await Promise.all(
        bins
          .filter((bin) => bin.tasks.length > 0)
          .map(
            (bin) =>
              new Promise<void>((resolve, reject) => {
                // Under direct TS execution this file is still .ts; bundled dev/prod builds emit a sibling wrapped-worker.js.
                const workerPath = join(
                  dirname(fileURLToPath(import.meta.url)),
                  import.meta.url.endsWith('.ts') ? 'worker.ts' : 'wrapped-worker.js'
                );
                const worker = new Worker(workerPath, {
                  workerData: { tasks: bin.tasks, year, timeZone } satisfies WorkerJob,
                });
                worker.on('message', (message: WorkerMessage) => {
                  if ('results' in message) {
                    allResults.push(...message.results);
                    resolve();
                  } else {
                    step(message.done);
                  }
                });
                worker.on('error', reject);
                worker.on('exit', (code) => reject(new Error(`读取线程意外退出（${code}）`)));
              })
          )
      );
      record(allResults);
    }
  }

  if (cacheFile && cacheDirty) saveCache(cacheFile, year, timeZone, nextCache);
  return {
    tally: builder.finish(),
    unreadable,
    found: refs.length,
    cached: cachedCount,
    read: missedCount(),
  };
}
