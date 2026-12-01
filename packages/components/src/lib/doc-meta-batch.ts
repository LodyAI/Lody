import type { LoroRepo } from 'loro-repo';
import {
  getSessionIdFromRoomId,
  isLoroRepoDocDeleted,
  isMachineDocRoomId,
  isSessionDocRoomId,
  SESSION_DOC_PREFIX,
  type SessionId,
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
  get?(key: unknown[]): unknown;
  getEntry?(key: unknown[]): { data?: unknown } | undefined;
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
const COLD_PREVIEW_MAX_CANDIDATES = 200;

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

// Session room IDs usually have a uniformly distributed UUID prefix. Open
// ranges at both ends also include historical IDs and other room types.
const EXISTENCE_BOUNDARIES = Array.from('0123456789abcdef').flatMap((digit) => [
  SESSION_DOC_PREFIX + digit,
  SESSION_DOC_PREFIX + digit + '8',
]);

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
  const scanner = (repo as RepoWithMetaScanner).getMeta?.();
  if (!scanner) return null;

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
    for (let i = 0; i <= EXISTENCE_BOUNDARIES.length; i++) {
      signal?.throwIfAborted();
      const range = scanRange('e', EXISTENCE_BOUNDARIES[i - 1], EXISTENCE_BOUNDARIES[i]);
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

    // Flock sorts composite keys. Each boundary keeps all fields (and any
    // legacy object-valued row) for the same document in a single scan.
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
  const batchedEntries = await tryListDocMetaEntriesFromFlock(repo, signal);
  signal?.throwIfAborted();
  if (batchedEntries) return batchedEntries;
  const entries = await repo.listDoc();
  signal?.throwIfAborted();
  return entries.map((entry) => ({
    ...entry,
    meta: entry.meta as Record<string, unknown>,
  }));
}

export type ActiveDocMetaBootstrapResult = {
  entries: DocMetaEntry[];
  unhydratedArchivedRooms: Map<string, string | null>;
};

const inFlightColdCandidates = new WeakMap<object, Promise<SessionId[]>>();

export function parseDocMetaActivityMs(lastMessageAt: unknown, createdAt: unknown): number {
  if (typeof lastMessageAt === 'number' && Number.isFinite(lastMessageAt)) return lastMessageAt;
  if (typeof createdAt === 'number' && Number.isFinite(createdAt)) return createdAt;
  if (typeof createdAt === 'string' && createdAt.length > 0) {
    const parsed = Date.parse(createdAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

type ColdIndexPassResult = {
  existence: Map<string, DocExistenceState>;
  nonSessionActiveDocIds: string[];
  hydrateSessionDocIds: string[];
  unhydratedArchivedRooms: Map<string, string | null>;
  coldCandidates: SessionId[];
};

async function scanColdSessionIndexFromFlock(
  scanner: Required<Pick<FlockScanner, 'get' | 'scanValues'>>,
  yielder: ReturnType<typeof createScanYielder>,
  signal?: AbortSignal,
  collectArchivedRooms = true
): Promise<ColdIndexPassResult> {
  const existence = new Map<string, DocExistenceState>();
  let lastYield = performance.now();
  for (let i = 0; i <= EXISTENCE_BOUNDARIES.length; i++) {
    signal?.throwIfAborted();
    const range = scanRange('e', EXISTENCE_BOUNDARIES[i - 1], EXISTENCE_BOUNDARIES[i]);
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

  const nonSessionActiveDocIds: string[] = [];
  const hydrateSessionDocIds: string[] = [];
  const unhydratedArchivedRooms = new Map<string, string | null>();
  const activeRootIds: SessionId[] = [];
  const activeRootPinned: number[] = [];
  const activeRootTs: number[] = [];
  const childMaxTs = new Map<string, number>();

  for (const [docId, state] of existence) {
    if (state !== 'active') continue;
    if (!isSessionDocRoomId(docId)) {
      nonSessionActiveDocIds.push(docId);
      continue;
    }
    signal?.throwIfAborted();
    if (scanner.get(['m', docId, 'isArchived']) === true) {
      if (collectArchivedRooms) {
        let parent = scanner.get(['m', docId, 'parentSessionId']);
        let userId = scanner.get(['m', docId, 'userId']);
        if (parent === undefined || userId === undefined) {
          const legacy = scanner.get(['m', docId]);
          if (typeof legacy === 'object' && legacy !== null && !Array.isArray(legacy)) {
            const record = legacy as Record<string, unknown>;
            if (parent === undefined) parent = record.parentSessionId;
            if (userId === undefined) userId = record.userId;
          }
        }
        if (typeof parent === 'string' && parent.length > 0) {
          hydrateSessionDocIds.push(docId);
        } else {
          unhydratedArchivedRooms.set(docId, typeof userId === 'string' ? userId : null);
        }
      }
    } else {
      hydrateSessionDocIds.push(docId);
      const parent = scanner.get(['m', docId, 'parentSessionId']);
      const ts = parseDocMetaActivityMs(
        scanner.get(['m', docId, 'lastMessageAt']),
        scanner.get(['m', docId, 'createdAt'])
      );
      if (typeof parent === 'string' && parent.length > 0) {
        const prev = childMaxTs.get(parent) ?? 0;
        if (ts > prev) childMaxTs.set(parent, ts);
      } else {
        const sessionId = getSessionIdFromRoomId(docId);
        if (sessionId) {
          activeRootIds.push(sessionId);
          activeRootPinned.push(scanner.get(['m', docId, 'isPinned']) === true ? 1 : 0);
          activeRootTs.push(ts);
        }
      }
    }
    if (performance.now() - lastYield >= 8) {
      await yielder.yield();
      lastYield = performance.now();
    }
  }

  for (let i = 0; i < activeRootIds.length; i++) {
    const childTs = childMaxTs.get(activeRootIds[i]!);
    if (childTs !== undefined && childTs > activeRootTs[i]!) activeRootTs[i] = childTs;
  }
  const order = Int32Array.from({ length: activeRootIds.length }, (_, i) => i);
  order.sort(
    (a, b) =>
      activeRootPinned[b]! - activeRootPinned[a]! ||
      activeRootTs[b]! - activeRootTs[a]! ||
      activeRootIds[a]!.localeCompare(activeRootIds[b]!)
  );
  const count = Math.min(order.length, COLD_PREVIEW_MAX_CANDIDATES);
  const coldCandidates: SessionId[] = new Array(count);
  for (let i = 0; i < count; i++) coldCandidates[i] = activeRootIds[order[i]!]!;

  return {
    existence,
    nonSessionActiveDocIds,
    hydrateSessionDocIds,
    unhydratedArchivedRooms,
    coldCandidates,
  };
}

function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Discovers pinned and most-recently-active root session IDs directly from Flock
 * without hydrating full session metadata or writing to plaintext localStorage.
 * Shares in-flight discovery with `scanActiveDocMetaBootstrap` when both run on `repo`.
 */
export async function readColdSidebarSessionCandidates(
  repo: LoroRepo,
  signal?: AbortSignal
): Promise<SessionId[]> {
  signal?.throwIfAborted();
  const shared = inFlightColdCandidates.get(repo);
  if (shared) {
    return withAbort(shared, signal).catch((error) => {
      signal?.throwIfAborted();
      throw error;
    });
  }
  const scanner = (repo as RepoWithMetaScanner).getMeta?.();
  if (!scanner?.scanValues || typeof scanner.get !== 'function') return [];

  const yielder = createScanYielder();
  const run = scanColdSessionIndexFromFlock(
    scanner as Required<Pick<FlockScanner, 'get' | 'scanValues'>>,
    yielder,
    signal,
    false
  )
    .then(({ coldCandidates }) => coldCandidates)
    .finally(() => {
      yielder.close();
      if (inFlightColdCandidates.get(repo) === run) inFlightColdCandidates.delete(repo);
    });
  inFlightColdCandidates.set(repo, run);
  return run;
}

/**
 * Hydrates active sessions, archived child tabs, machines and agent configs while
 * keeping archived root sessions in a lightweight room->owner map for paged loading.
 */
export async function scanActiveDocMetaBootstrap(
  repo: LoroRepo,
  signal?: AbortSignal
): Promise<ActiveDocMetaBootstrapResult> {
  signal?.throwIfAborted();
  const scanner = (repo as RepoWithMetaScanner).getMeta?.();
  if (scanner?.scanValues && typeof scanner.get === 'function') {
    const yielder = createScanYielder();
    let resolveCandidates!: (ids: SessionId[]) => void;
    let rejectCandidates!: (error: unknown) => void;
    const candidatePromise = new Promise<SessionId[]>((resolve, reject) => {
      resolveCandidates = resolve;
      rejectCandidates = reject;
    });
    void candidatePromise.catch(() => {});
    inFlightColdCandidates.set(repo, candidatePromise);

    try {
      const indexPass = await scanColdSessionIndexFromFlock(
        scanner as Required<Pick<FlockScanner, 'get' | 'scanValues'>>,
        yielder,
        signal,
        true
      );
      resolveCandidates(indexPass.coldCandidates);

      const entries: DocMetaEntry[] = [];
      const { nonSessionActiveDocIds, hydrateSessionDocIds, unhydratedArchivedRooms } = indexPass;
      let lastYield = performance.now();

      for (const docId of nonSessionActiveDocIds) {
        signal?.throwIfAborted();
        const rows = scanner.scanValues({ prefix: ['m', docId] });
        const meta = collectDocMetadataPatchesFromEntries(rows).get(docId);
        if (meta) entries.push({ docId, meta, exists: true });
        if (performance.now() - lastYield >= 8) {
          await yielder.yield();
          lastYield = performance.now();
        }
      }

      for (const docId of hydrateSessionDocIds) {
        signal?.throwIfAborted();
        const rows = scanner.scanValues({ prefix: ['m', docId] });
        const meta = collectDocMetadataPatchesFromEntries(rows).get(docId);
        if (meta) {
          const parent = meta.parentSessionId;
          if (meta.isArchived === true && !(typeof parent === 'string' && parent.length > 0)) {
            unhydratedArchivedRooms.set(docId, typeof meta.userId === 'string' ? meta.userId : null);
          } else {
            entries.push({ docId, meta, exists: true });
          }
        }
        if (performance.now() - lastYield >= 8) {
          await yielder.yield();
          lastYield = performance.now();
        }
      }

      return { entries, unhydratedArchivedRooms };
    } catch (error) {
      rejectCandidates(error);
      if (inFlightColdCandidates.get(repo) === candidatePromise) {
        inFlightColdCandidates.delete(repo);
      }
      signal?.throwIfAborted();
    } finally {
      yielder.close();
    }
  }

  const entries = await listDocMetaEntries(repo, signal);
  return { entries, unhydratedArchivedRooms: new Map() };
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
