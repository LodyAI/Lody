import {
  getSessionIdFromRoomId,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isSessionDocRoomId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { createScanYielder, parseDocMetaActivityMs } from './doc-meta-batch';
import { withDerivedDocMetaId } from './doc-meta-room';

export const ARCHIVE_SESSION_INDEX_PREFIX = 'lody:archive-session-index:v1:';
export const ARCHIVE_SESSION_PAGE_SIZE = 50;
const MAX_PERSISTED_CANDIDATES = 200;

type FlockGetter = {
  get: (key: unknown[]) => unknown;
};

export type ArchiveTargetIndexEntry = {
  id: SessionId;
  roomId: string;
  activityAt: number;
  userId: string | null;
  machineId: string | null;
  openedBySessionId: SessionId | null;
  openedByRootSessionId: SessionId | null;
  searchHydrated: boolean;
  title: string;
  repoFullName: string;
  branchName: string;
  localProjectId: string | null;
};

type CachedArchiveIndex = {
  entriesByRoomId: Map<string, ArchiveTargetIndexEntry>;
  inFlightScan: Promise<void> | null;
  inFlightSearchHydrate: Promise<void> | null;
};

const runtimeArchiveIndexes = new WeakMap<WorkspaceRuntime, CachedArchiveIndex>();

function indexKey(runtime: WorkspaceRuntime): string | null {
  return runtime.contentMode === 'plaintext' && runtime.accountId
    ? ARCHIVE_SESSION_INDEX_PREFIX + JSON.stringify([runtime.accountId, runtime.workspaceId])
    : null;
}

export function readArchiveSessionIndex(runtime: WorkspaceRuntime): SessionId[] {
  const key = indexKey(runtime);
  if (!key) return [];
  try {
    const value = localStorage.getItem(key);
    if (!value || value.length > MAX_PERSISTED_CANDIDATES * 132) return [];
    const cached = JSON.parse(value) as unknown;
    if (!Array.isArray(cached)) return [];
    const ids = new Set<SessionId>();
    for (const id of cached.slice(0, MAX_PERSISTED_CANDIDATES)) {
      if (typeof id === 'string' && id.length > 0 && id.length <= 128) ids.add(id as SessionId);
    }
    return [...ids];
  } catch {
    return [];
  }
}

export function saveArchiveSessionIndex(
  runtime: WorkspaceRuntime,
  sessions: readonly Pick<SessionMeta, 'id' | 'isArchived' | 'parentSessionId' | 'lastMessageAt' | 'createdAt'>[]
): void {
  const key = indexKey(runtime);
  if (!key) return;
  const candidates = sessions
    .filter(
      (session) =>
        Boolean(session.isArchived) &&
        !session.parentSessionId &&
        session.id?.length > 0 &&
        session.id.length <= 128
    )
    .map((session) => ({
      id: session.id,
      activityAt: parseDocMetaActivityMs(session.lastMessageAt, session.createdAt),
    }));
  candidates.sort((a, b) => b.activityAt - a.activityAt || a.id.localeCompare(b.id));
  const ids = candidates.slice(0, MAX_PERSISTED_CANDIDATES).map(({ id }) => id);
  try {
    const value = JSON.stringify(ids);
    if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
  } catch {
    // Rebuildable local hint only.
  }
}

/** Validate-then-count read: re-verifies existence and archived root invariants from Repo. */
export async function readArchivedSession(
  runtime: WorkspaceRuntime,
  id: SessionId
): Promise<SessionMeta | undefined> {
  const roomId = getSessionRoomId(id);
  if (!isSessionDocRoomId(roomId)) return undefined;
  const entry = await runtime.repo.getDocMeta(roomId);
  if (!entry || isLoroRepoDocDeleted(entry) || Object.keys(entry.meta).length === 0) {
    return undefined;
  }
  const meta = withDerivedDocMetaId(roomId, entry.meta) as SessionMeta;
  if (meta.id === id && meta.isArchived === true && !meta.parentSessionId) return meta;
  return undefined;
}

function getFlockGetter(runtime: WorkspaceRuntime): FlockGetter | null {
  const raw = (runtime.repo as { getMeta?: () => Partial<FlockGetter> | null | undefined }).getMeta?.();
  return raw && typeof raw.get === 'function' ? (raw as FlockGetter) : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readScalarIndexEntry(
  flock: FlockGetter,
  roomId: string,
  includeSearchFields: boolean
): ArchiveTargetIndexEntry | null {
  const id = getSessionIdFromRoomId(roomId);
  if (!id) return null;
  if (flock.get(['e', roomId]) !== true) return null;

  let isArchived = flock.get(['m', roomId, 'isArchived']);
  let parent = flock.get(['m', roomId, 'parentSessionId']);
  let lastMessageAt = flock.get(['m', roomId, 'lastMessageAt']);
  let createdAt = flock.get(['m', roomId, 'createdAt']);
  let userId = flock.get(['m', roomId, 'userId']);
  let machineId = flock.get(['m', roomId, 'machineId']);
  let openedBy = flock.get(['m', roomId, 'openedBySessionId']);
  let openedByRoot = flock.get(['m', roomId, 'openedByRootSessionId']);
  let legacy: Record<string, unknown> | null | undefined;

  const ensureLegacy = () => {
    if (legacy !== undefined) return legacy;
    const raw = flock.get(['m', roomId]);
    legacy = isPlainRecord(raw) ? raw : null;
    return legacy;
  };

  if (isArchived === undefined) isArchived = ensureLegacy()?.isArchived;
  if (isArchived !== true) return null;
  if (parent === undefined) parent = ensureLegacy()?.parentSessionId;
  if (typeof parent === 'string' && parent.length > 0) return null;

  if (lastMessageAt === undefined) lastMessageAt = ensureLegacy()?.lastMessageAt;
  if (createdAt === undefined) createdAt = ensureLegacy()?.createdAt;
  if (userId === undefined) userId = ensureLegacy()?.userId;
  if (machineId === undefined) machineId = ensureLegacy()?.machineId;
  if (openedBy === undefined) openedBy = ensureLegacy()?.openedBySessionId;
  if (openedByRoot === undefined) openedByRoot = ensureLegacy()?.openedByRootSessionId;

  const entry: ArchiveTargetIndexEntry = {
    id,
    roomId,
    activityAt: parseDocMetaActivityMs(lastMessageAt, createdAt),
    userId: typeof userId === 'string' && userId.length > 0 ? userId : null,
    machineId: typeof machineId === 'string' && machineId.length > 0 ? machineId : null,
    openedBySessionId:
      typeof openedBy === 'string' && openedBy.length > 0 ? (openedBy as SessionId) : null,
    openedByRootSessionId:
      typeof openedByRoot === 'string' && openedByRoot.length > 0
        ? (openedByRoot as SessionId)
        : null,
    searchHydrated: false,
    title: '',
    repoFullName: '',
    branchName: '',
    localProjectId: null,
  };
  if (includeSearchFields) populateSearchFields(flock, entry, legacy);
  return entry;
}

function populateSearchFields(
  flock: FlockGetter,
  entry: ArchiveTargetIndexEntry,
  knownLegacy?: Record<string, unknown> | null
): void {
  if (entry.searchHydrated) return;
  const { roomId } = entry;
  let title = flock.get(['m', roomId, 'title']);
  let repoFullName = flock.get(['m', roomId, 'repoFullName']);
  let branchName = flock.get(['m', roomId, 'branchName']);
  let project = flock.get(['m', roomId, 'project']);
  let legacy = knownLegacy;
  const ensureLegacy = () => {
    if (legacy !== undefined) return legacy;
    const raw = flock.get(['m', roomId]);
    legacy = isPlainRecord(raw) ? raw : null;
    return legacy;
  };
  if (title === undefined) title = ensureLegacy()?.title;
  if (repoFullName === undefined) repoFullName = ensureLegacy()?.repoFullName;
  if (branchName === undefined) branchName = ensureLegacy()?.branchName;
  if (project === undefined) project = ensureLegacy()?.project;

  entry.title = typeof title === 'string' && title.trim() ? title.trim() : 'Untitled session';
  entry.repoFullName = typeof repoFullName === 'string' ? repoFullName.trim() : '';
  entry.branchName = typeof branchName === 'string' ? branchName.trim() : '';
  entry.localProjectId =
    isPlainRecord(project) &&
    project.kind === 'local' &&
    typeof project.localProjectId === 'string' &&
    project.localProjectId.length > 0
      ? project.localProjectId
      : null;
  entry.searchHydrated = true;
}

export function entryFromArchivedSessionMeta(session: SessionMeta): ArchiveTargetIndexEntry {
  const roomId = getSessionRoomId(session.id);
  const project = session.project;
  return {
    id: session.id,
    roomId,
    activityAt: parseDocMetaActivityMs(session.lastMessageAt, session.createdAt),
    userId: typeof session.userId === 'string' && session.userId.length > 0 ? session.userId : null,
    machineId:
      typeof session.machineId === 'string' && session.machineId.length > 0
        ? session.machineId
        : null,
    openedBySessionId: session.openedBySessionId ?? null,
    openedByRootSessionId: session.openedByRootSessionId ?? null,
    searchHydrated: true,
    title: session.title?.trim() || 'Untitled session',
    repoFullName: session.repoFullName?.trim() || '',
    branchName: session.branchName?.trim() || '',
    localProjectId:
      project?.kind === 'local' && typeof project.localProjectId === 'string'
        ? project.localProjectId
        : null,
  };
}

function getOrCreateRuntimeArchiveIndex(runtime: WorkspaceRuntime): CachedArchiveIndex {
  let cached = runtimeArchiveIndexes.get(runtime);
  if (!cached) {
    cached = { entriesByRoomId: new Map(), inFlightScan: null, inFlightSearchHydrate: null };
    runtimeArchiveIndexes.set(runtime, cached);
  }
  return cached;
}

export async function ensureArchiveTargetIndex(
  runtime: WorkspaceRuntime,
  unhydratedRoomIds: Iterable<string>,
  options: { includeSearchFields: boolean; signal?: AbortSignal }
): Promise<ReadonlyMap<string, ArchiveTargetIndexEntry>> {
  const { includeSearchFields, signal } = options;
  signal?.throwIfAborted();
  const flock = getFlockGetter(runtime);
  const cache = getOrCreateRuntimeArchiveIndex(runtime);
  if (!flock) return cache.entriesByRoomId;

  const missingRoomIds: string[] = [];
  for (const roomId of unhydratedRoomIds) {
    if (!cache.entriesByRoomId.has(roomId)) missingRoomIds.push(roomId);
  }

  if (missingRoomIds.length > 0) {
    const yielder = createScanYielder();
    try {
      let lastYield = performance.now();
      for (const roomId of missingRoomIds) {
        signal?.throwIfAborted();
        const entry = readScalarIndexEntry(flock, roomId, includeSearchFields);
        if (entry) cache.entriesByRoomId.set(roomId, entry);
        if (performance.now() - lastYield >= 8) {
          await yielder.yield();
          lastYield = performance.now();
        }
      }
    } finally {
      yielder.close();
    }
  }

  if (includeSearchFields) {
    const unhydratedSearch: ArchiveTargetIndexEntry[] = [];
    for (const entry of cache.entriesByRoomId.values()) {
      if (!entry.searchHydrated) unhydratedSearch.push(entry);
    }
    if (unhydratedSearch.length > 0) {
      const yielder = createScanYielder();
      try {
        let lastYield = performance.now();
        for (const entry of unhydratedSearch) {
          signal?.throwIfAborted();
          populateSearchFields(flock, entry);
          if (performance.now() - lastYield >= 8) {
            await yielder.yield();
            lastYield = performance.now();
          }
        }
      } finally {
        yielder.close();
      }
    }
  }

  return cache.entriesByRoomId;
}

export function refreshArchiveIndexRoom(
  runtime: WorkspaceRuntime,
  roomId: string,
  includeSearchFields: boolean
): void {
  const cache = runtimeArchiveIndexes.get(runtime);
  if (!cache) return;
  const flock = getFlockGetter(runtime);
  if (!flock) {
    cache.entriesByRoomId.delete(roomId);
    return;
  }
  const entry = readScalarIndexEntry(flock, roomId, includeSearchFields);
  if (entry) cache.entriesByRoomId.set(roomId, entry);
  else cache.entriesByRoomId.delete(roomId);
}
