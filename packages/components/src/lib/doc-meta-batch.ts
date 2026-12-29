import type { LoroRepo } from 'loro-repo';
import {
  isLoroRepoDocDeleted,
  isMachineDocRoomId,
  isSessionDocRoomId,
  SESSION_DOC_PREFIX,
} from '@lody/shared';
import {
  collectDocExistenceValues,
  collectDocMetadataPatchesFromEntries,
  type DocExistenceState,
} from './flock-existence';

type FlockScanRow = {
  readonly key: readonly unknown[];
  readonly value?: unknown;
};

type FlockScanOptions = {
  prefix: string[];
  start?: { kind: 'inclusive'; key: string[] };
  end?: { kind: 'exclusive'; key: string[] };
};

type FlockScanner = {
  scan(options: FlockScanOptions): Iterable<FlockScanRow> | Promise<Iterable<FlockScanRow>>;
  scanValues?(options: FlockScanOptions): FlockScanRow[];
};

type RepoWithMetaScanner = {
  getMeta?: () => FlockScanner | null | undefined;
};

export type DocMetaEntry = {
  docId: string;
  meta: Record<string, unknown>;
  exists?: boolean;
};

const META_DOCS_PER_SCAN = 128;
const MAX_TIME_BETWEEN_TIMER_YIELDS_MS = 32;

/**
 * Browser timers clamp nested zero-delay callbacks, which adds seconds when
 * a large workspace needs hundreds of short scans. Still yield through a
 * timer periodically so a busy message port cannot starve other task queues.
 */
export function createScanYielder() {
  const { port1, port2 } = new MessageChannel();
  let resume: (() => void) | undefined;
  let lastTimerYield = performance.now();
  port1.onmessage = () => {
    const pending = resume;
    resume = undefined;
    pending?.();
  };
  return {
    yield: () => {
      if (performance.now() - lastTimerYield >= MAX_TIME_BETWEEN_TIMER_YIELDS_MS) {
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            lastTimerYield = performance.now();
            resolve();
          }, 0);
        });
      }
      return new Promise<void>((resolve) => {
        resume = resolve;
        port2.postMessage(null);
      });
    },
    close: () => {
      port1.close();
      port2.close();
    },
  };
}

let existenceBoundaries: readonly string[] | undefined;

function getExistenceBoundaries(): readonly string[] {
  existenceBoundaries ??= Array.from('0123456789abcdef').flatMap((digit) => [
    SESSION_DOC_PREFIX + digit,
    SESSION_DOC_PREFIX + digit + '8',
  ]);
  return existenceBoundaries;
}

function scanRange(namespace: 'e' | 'm', start?: string, end?: string): FlockScanOptions {
  return {
    prefix: [namespace],
    start: start === undefined ? undefined : { kind: 'inclusive', key: [namespace, start] },
    end: end === undefined ? undefined : { kind: 'exclusive', key: [namespace, end] },
  };
}

async function tryListDocMetaEntriesFromFlock(
  repo: LoroRepo,
  signal?: AbortSignal
): Promise<DocMetaEntry[] | null> {
  const entries: DocMetaEntry[] = [];
  let yielder: ReturnType<typeof createScanYielder> | undefined;
  const addActiveEntries = (
    metadataRows: Iterable<FlockScanRow>,
    existence: ReadonlyMap<string, DocExistenceState>
  ) => {
    for (const [docId, meta] of collectDocMetadataPatchesFromEntries(metadataRows)) {
      if (existence.get(docId) === 'active') entries.push({ docId, meta, exists: true });
    }
  };

  try {
    const scanner = (repo as RepoWithMetaScanner).getMeta?.();
    if (!scanner) return null;
    if (!scanner.scanValues) {
      const [metadataRows, existenceRows] = await Promise.all([
        scanner.scan({ prefix: ['m'] }),
        scanner.scan({ prefix: ['e'] }),
      ]);
      addActiveEntries(
        metadataRows,
        collectDocExistenceValues({ events: Array.from(existenceRows) })
      );
      return entries;
    }

    yielder = createScanYielder();
    const existence = new Map<string, DocExistenceState>();
    let lastYield = performance.now();
    const boundaries = getExistenceBoundaries();
    for (let i = 0; i <= boundaries.length; i++) {
      signal?.throwIfAborted();
      const range = scanRange('e', boundaries[i - 1], boundaries[i]);
      for (const [docId, state] of collectDocExistenceValues({
        events: scanner.scanValues(range),
      })) {
        existence.set(docId, state);
      }
      if (performance.now() - lastYield >= 8) {
        await yielder.yield();
        lastYield = performance.now();
      }
    }

    const docIds = [...existence.keys()];
    for (let i = 0; i < docIds.length; i += META_DOCS_PER_SCAN) {
      signal?.throwIfAborted();
      const start = i === 0 ? undefined : docIds[i];
      const end = docIds[i + META_DOCS_PER_SCAN];
      addActiveEntries(scanner.scanValues(scanRange('m', start, end)), existence);
      if (end !== undefined) await yielder.yield();
    }
    return entries;
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    yielder?.close();
  }
}

export async function listDocMetaEntries(
  repo: LoroRepo,
  signal?: AbortSignal
): Promise<DocMetaEntry[]> {
  signal?.throwIfAborted();
  const batchedEntries =
    repo.metadataMode === 'external' ? null : await tryListDocMetaEntriesFromFlock(repo, signal);
  signal?.throwIfAborted();
  if (batchedEntries) return batchedEntries;
  const entries = await repo.listDoc();
  signal?.throwIfAborted();
  return entries.map((entry) => ({
    ...entry,
    meta: entry.meta as Record<string, unknown>,
  }));
}

/**
 * Session and machine metadata already projected by the doc-meta cache, or null
 * when no ready projection for this repo exists. The projection is kept current
 * by its own watch, so readers need not rescan the meta namespace.
 */
export type DocMetaCacheSnapshot = {
  sessions: Readonly<Record<string, Record<string, unknown>>>;
  machines: Readonly<Record<string, Record<string, unknown>>>;
};

export type ReadDocMetaCache = (
  repo: LoroRepo,
  signal?: AbortSignal
) => DocMetaCacheSnapshot | null | Promise<DocMetaCacheSnapshot | null>;

/**
 * Live session and machine metadata by room id. Prefers the ready doc-meta
 * projection so startup readers can reuse it without decoding metadata again.
 */
export async function readSessionAndMachineMetas(
  repo: LoroRepo,
  readCache: ReadDocMetaCache | undefined,
  signal?: AbortSignal
): Promise<DocMetaCacheSnapshot> {
  signal?.throwIfAborted();
  const cached = await readCache?.(repo, signal);
  signal?.throwIfAborted();
  if (cached) return cached;
  const sessions: Record<string, Record<string, unknown>> = {};
  const machines: Record<string, Record<string, unknown>> = {};
  for (const entry of await listDocMetaEntries(repo, signal)) {
    if (isLoroRepoDocDeleted(entry)) continue;
    if (isSessionDocRoomId(entry.docId)) sessions[entry.docId] = entry.meta;
    else if (isMachineDocRoomId(entry.docId)) machines[entry.docId] = entry.meta;
  }
  return { sessions, machines };
}
