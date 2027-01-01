import { isContainedSession } from '@/lib/session-visibility';
import { atom, type createStore, type PrimitiveAtom } from 'jotai';

type JotaiStore = ReturnType<typeof createStore>;
import { atomFamily, selectAtom } from 'jotai/utils';
import { atomEffect } from 'jotai-effect';
import type { LoroRepo } from 'loro-repo';
import {
  isLoroRepoDocDeleted,
  resolveSessionLogicalParentId,
  resolveSessionOperationTargetsFromMetas,
  resolveSessionPullRequests,
  getSessionRoomId,
  isAgentConfigDocRoomId,
  isMachineDocRoomId,
  isSessionDocRoomId,
  SESSION_DOC_PREFIX,
  type SessionMeta,
  type MachineMeta,
  type AgentConfigMeta,
  type SessionId,
} from '@lody/shared';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
  type CanonicalSessionMetaRow,
} from '../providers/canonical-app-server-registry';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from './runtime';
import {
  clearSessionRunConfigDraftsAtom,
  sessionRunConfigDraftAccountAtom,
  sessionRunConfigDraftsAtom,
} from './session-run-config-drafts';
import { mergeBootstrapMetaCache } from '@/lib/doc-meta-bootstrap';
import { listDocMetaEntries, type DocMetaCacheSnapshot } from '@/lib/doc-meta-batch';
import { jsonValueEqual } from '@/lib/json-value-equal';
import { getDocMetaRoomKind, withDerivedDocMetaId } from '@/lib/doc-meta-room';
import { describeErrorType } from '@/lib/workspace-data-scope';
import {
  createSessionListAtom,
  getCachedSessionMeta,
  getVisibleSessionMeta,
  listRelatedSessionMetas,
  pendingSendSessionMetasAtom,
  sessionMetaCacheAtom,
  updateSessionMetasAtom,
  visibleSessionCountAtom,
} from './session-meta-cache';

export { pendingSendSessionMetasAtom, sessionMetaCacheAtom };

// Runtime guard for metadata entering the cache.
//
// The CRDT metadata store may not always include the `id` field — it can be
// derived from the roomId (e.g. roomId "session-abc" → id "abc").  Rather
// than rejecting entries without `id`, we ensure `id` is always populated
// before the entry enters the cache.  This guarantees downstream code that
// reads `session.id` never gets undefined.
//
// When the data is not even a valid object, the entry is dropped and an async
// error is reported so it surfaces in monitoring without crashing the render.

function stringifyForReport(data: unknown): string {
  try {
    return JSON.stringify(data) ?? String(data);
  } catch {
    return String(data);
  }
}

function reportInvalidMeta(context: string, roomId: string, data: unknown): void {
  // Async report — surfaces in monitoring/error trackers with a full stack trace
  // without blocking the current render.
  queueMicrotask(() => {
    const err = new Error(
      `[doc-meta] Invalid metadata dropped (${context}): roomId=${roomId}, ` +
        `data=${stringifyForReport(data)}`
    );
    err.name = 'InvalidDocMetaError';
    console.error(err);
  });
}

/** Returns false for non-objects / null — the entry should be dropped entirely. */
function isMetaObject(data: unknown): data is Record<string, unknown> {
  return typeof data === 'object' && data !== null;
}

function normalizeDocMetaForCache(
  roomId: string,
  meta: Record<string, unknown>
): Record<string, unknown> {
  return withDerivedDocMetaId(roomId, meta);
}

function normalizeDocMetaPatchForCache(
  context: string,
  roomId: string,
  patch: unknown
): Record<string, unknown> | null {
  if (!isMetaObject(patch)) {
    reportInvalidMeta(context, roomId, patch);
    return null;
  }
  return patch;
}

function mergeNormalizedDocMetaPatch(
  roomId: string,
  current: Record<string, unknown>,
  normalizedPatch: Record<string, unknown>
): Record<string, unknown> {
  return withDerivedDocMetaId(roomId, {
    ...current,
    ...normalizedPatch,
  });
}

/**
 * Fields on SessionMeta that are relevant to the sidebar task list display.
 * When only non-visible fields change (e.g. lastRunningSeen heartbeat), we
 * skip producing a new array reference to avoid cascading re-renders.
 */
const SESSION_LIST_VISIBLE_KEYS: readonly (keyof SessionMeta)[] = [
  'id',
  'title',
  'repoFullName',
  'branchName',
  'status',
  'lastRunningSeen',
  'lastMessageAt',
  'unreadMessageAt',
  'lastReadAt',
  'createdAt',
  'userId',
  'machineId',
  'isArchived',
  'isTabClosed',
  'isPinned',
  'pinSectionId',
  'orderKey',
  'snoozedUntil',
  'settledAt',
  'focusRestoredAt',
  'diffStats',
  'pullRequests',
  'pullRequestState',
  'project',
  'parentSessionId',
  'childSessionPlacement',
  'parentConversationId',
  'openedBySessionId',
  'openedByRootSessionId',
  'openedByBotId',
  'latestUserMsgId',
  'lastHandledUserMsgId',
  'lastFailedUserMsgId',
  'lastSeenFailedUserMsgId',
  'awaitingUserSince',
  'lastCanceledTurn',
] as const;
const DOC_META_EVENT_FLUSH_BATCH_SIZE = 50;

function sessionListEntryEqual(a: SessionMeta, b: SessionMeta): boolean {
  if (a === b) return true;
  for (const key of SESSION_LIST_VISIBLE_KEYS) {
    const av = key === 'pullRequests' ? resolveSessionPullRequests(a) : a[key];
    const bv = key === 'pullRequests' ? resolveSessionPullRequests(b) : b[key];
    if (av === bv) continue;
    if (!jsonValueEqual(av, bv)) return false;
  }
  return true;
}

function metaRecordEqual(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown>
): boolean {
  if (!a) return false;
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!jsonValueEqual(a[key], b[key])) return false;
  }
  return true;
}

function sessionMetaEqual(a: SessionMeta, b: SessionMeta): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a) as Array<keyof SessionMeta>;
  const bKeys = Object.keys(b) as Array<keyof SessionMeta>;
  if (aKeys.length !== bKeys.length) return false;

  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!jsonValueEqual(a[key], b[key])) return false;
  }

  return true;
}

function keepEqualSessionMeta(
  _roomId: string,
  previous: SessionMeta | undefined,
  meta: Record<string, unknown> | undefined
): SessionMeta | undefined {
  if (!meta) return undefined;
  return metaRecordEqual(previous, meta) ? previous : (meta as SessionMeta);
}

function patchSessionMeta(
  roomId: string,
  previous: SessionMeta | undefined,
  normalizedPatch: Record<string, unknown> | undefined
): SessionMeta | undefined {
  if (!previous || !normalizedPatch) return previous;
  return keepEqualSessionMeta(
    roomId,
    previous,
    mergeNormalizedDocMetaPatch(roomId, previous, normalizedPatch)
  );
}

function sessionMetaArrayEqual(a: readonly SessionMeta[], b: readonly SessionMeta[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const next = b[index];
      return next !== undefined && entry.id === next.id && sessionMetaEqual(entry, next);
    })
  );
}

type SessionListEntry = SessionMeta & { id: SessionId };

type DocExistenceState = 'active' | 'deleted' | 'missing';

function isTrackedMetaDocRoomId(roomId: string): boolean {
  return getDocMetaRoomKind(roomId) !== undefined;
}

/**
 * One list entry per metadata object. Cache updates are copy-on-write, so an
 * unchanged session keeps its meta object — and therefore its entry — and the
 * list atoms below compare it by identity instead of field by field.
 */
const sessionListEntryByMeta = new WeakMap<SessionMeta, SessionListEntry>();

function toSessionListEntry(roomId: string, meta: SessionMeta): SessionListEntry {
  if (meta.id) return meta as SessionListEntry;
  const cached = sessionListEntryByMeta.get(meta);
  if (cached) return cached;
  const entry: SessionListEntry = {
    ...meta,
    id: meta.id ?? (roomId.slice(SESSION_DOC_PREFIX.length) as SessionId),
  };
  sessionListEntryByMeta.set(meta, entry);
  return entry;
}

export const machineMetaCacheAtom = atom<Record<string, MachineMeta>>({});
export const agentConfigMetaCacheAtom = atom<Record<string, AgentConfigMeta>>({});
export const docMetaCacheReadyAtom = atom(false);
const docMetaLeanModeAtom = atom(false);
const docMetaProjectionPendingAtomFamily = atomFamily((_docId: string) => atom(false));
export const docMetaLeanHydratedAtomFamily = atomFamily((_docId: string) => atom(false));
const leanSessionHydrationInFlight = new WeakMap<
  object,
  Map<string, Promise<SessionMeta | null>>
>();

// Absence waits only for this session's projection, never unrelated metadata reads.
export const sessionMetaCacheSettledAtomFamily = atomFamily((sessionId: SessionId) =>
  atom((get) => {
    const roomId = getSessionRoomId(sessionId);
    if (getCachedSessionMeta(get, roomId)) return true;
    if (get(docMetaLeanModeAtom)) {
      return (
        get(docMetaCacheReadyAtom) &&
        get(docMetaLeanHydratedAtomFamily(roomId)) &&
        !get(docMetaProjectionPendingAtomFamily(roomId))
      );
    }
    return get(docMetaCacheReadyAtom) && !get(docMetaProjectionPendingAtomFamily(roomId));
  })
);

export type DocMetaCacheScope = {
  runtime: WorkspaceRuntime;
  workspaceId: WorkspaceRuntime['workspaceId'];
  workspaceSlug: string;
  ready: boolean;
  /**
   * Set when this runtime's first scan rejected. The scope then stays not
   * ready until the runtime is replaced; only diagnostics read this.
   */
  scanFailure?: { errorType: string };
};

/** Identifies which runtime owns the current singleton metadata projection. */
export const docMetaCacheScopeAtom = atom<DocMetaCacheScope | null>(null);

/** Public-ID-only automation projection. This names an expected execution
 * target; it is not a write, persistence or execution receipt. */
export const sessionMetaIdentityAtomFamily = atomFamily((sessionId: SessionId) => {
  let previous: {
    workspaceId: WorkspaceRuntime['workspaceId'];
    sessionId: SessionId;
    machineId: NonNullable<SessionMeta['machineId']>;
  } | null = null;
  return atom((get) => {
    const runtime = get(activeWorkspaceRuntimeAtom);
    const scope = get(docMetaCacheScopeAtom);
    const roomId = getSessionRoomId(sessionId);
    const meta = getCachedSessionMeta(get, roomId);
    if (
      !runtime ||
      !scope?.ready ||
      scope.runtime !== runtime ||
      scope.workspaceId !== runtime.workspaceId ||
      scope.workspaceSlug !== runtime.workspaceSlug ||
      get(docMetaProjectionPendingAtomFamily(roomId)) ||
      !meta ||
      meta.id !== sessionId ||
      typeof meta.machineId !== 'string' ||
      !meta.machineId.trim()
    ) {
      previous = null;
      return null;
    }
    if (
      previous?.workspaceId === scope.workspaceId &&
      previous.sessionId === meta.id &&
      previous.machineId === meta.machineId
    )
      return previous;
    previous = {
      workspaceId: scope.workspaceId,
      sessionId: meta.id,
      machineId: meta.machineId,
    };
    return previous;
  });
});

/**
 * The ready projection for `repo`, or null while it bootstraps or belongs to
 * another runtime. Lets runtime startup readers skip a second full meta scan.
 */
export function readReadyDocMetaCache(store: Pick<JotaiStore, 'get'>, repo: LoroRepo) {
  const scope = store.get(docMetaCacheScopeAtom);
  if (!scope?.ready || scope.runtime.repo !== repo) return null;
  return { sessions: store.get(sessionMetaCacheAtom), machines: store.get(machineMetaCacheAtom) };
}

/**
 * Resolves `archive-tree` targets from the ready `sessionMetaCacheAtom` scoped
 * to `runtime`, falling back to `runtime.readSessionOperationTargets`.
 * Restricted to status-view and undo flows; Archive uses `readRepoArchiveTreeTargets`.
 */
export async function readWarmArchiveTreeTargets(
  store: Pick<JotaiStore, 'get'>,
  runtime: WorkspaceRuntime,
  sessionId: SessionId
): Promise<readonly [SessionMeta, ...SessionMeta[]]> {
  const cached = readReadyDocMetaCache(store, runtime.repo);
  if (cached && cached.sessions[getSessionRoomId(sessionId)]) {
    try {
      return resolveSessionOperationTargetsFromMetas(
        Object.values(cached.sessions),
        sessionId,
        'archive-tree'
      );
    } catch {
      /* Fall back to Repo snapshot if cache lookup fails. */
    }
  }
  return runtime.readSessionOperationTargets(sessionId, 'archive-tree');
}

const repoArchiveTreeTargetsBrand: unique symbol = Symbol('RepoArchiveTreeTargets');

/** Ready Repo `archive-tree` snapshot bound to its runtime and root session. */
export type RepoArchiveTreeTargets = {
  readonly [repoArchiveTreeTargetsBrand]: true;
  readonly runtime: WorkspaceRuntime;
  readonly rootId: SessionId;
  readonly targets: readonly [SessionMeta, ...SessionMeta[]];
};

/** Reads one ready Repo `archive-tree` snapshot for immediate no-dialog archive reuse. */
export async function readRepoArchiveTreeTargets(
  runtime: WorkspaceRuntime,
  sessionId: SessionId
): Promise<RepoArchiveTreeTargets> {
  return {
    [repoArchiveTreeTargetsBrand]: true,
    runtime,
    rootId: sessionId,
    targets: await runtime.readSessionOperationTargets(sessionId, 'archive-tree'),
  };
}

/** Background readers can share an active bootstrap for this same Repo. */
export async function waitForDocMetaCache(
  store: Pick<JotaiStore, 'get' | 'sub'>,
  repo: LoroRepo,
  signal?: AbortSignal
): Promise<DocMetaCacheSnapshot | null> {
  const read = () => {
    const scope = store.get(docMetaCacheScopeAtom);
    if (scope?.runtime.repo !== repo || scope.scanFailure) return null;
    return scope.ready ? readReadyDocMetaCache(store, repo) : undefined;
  };
  signal?.throwIfAborted();
  const current = read();
  if (current !== undefined) return current;

  return new Promise((resolve, reject) => {
    const finish = () => {
      unsubscribe();
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      finish();
      reject(signal?.reason);
    };
    const check = () => {
      const cache = read();
      if (cache === undefined) return;
      finish();
      resolve(cache);
    };
    const unsubscribe = store.sub(docMetaCacheScopeAtom, check);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else check();
  });
}

// 兼容层
// Doc-meta atoms expose durable CRDT state only. Live signals (machine online,
// session working state) come from the presence atoms; the old
// `MachineMeta.lastSeen` presence overlay was removed with the durable
// heartbeat.
export const docMetaCacheAtom = atom<Record<string, unknown>>((get) => {
  return {
    ...get(pendingSendSessionMetasAtom),
    ...get(sessionMetaCacheAtom),
    ...get(machineMetaCacheAtom),
    ...get(agentConfigMetaCacheAtom),
  };
});

/**
 * Billable session count for the workspace quota: the size of the session meta
 * cache, or `null` while that cache has not hydrated (an unhydrated cache cannot
 * report a trustworthy count). Readiness is folded in here so every consumer
 * gets the same fail-open rule. Scalar-valued so subscribers do not re-render on
 * unrelated meta ticks.
 */
export const sessionMetaCountAtom = atom((get) =>
  get(docMetaCacheReadyAtom) ? get(visibleSessionCountAtom) : null
);

export const sessionMetaAtomFamily = atomFamily((roomId: string) =>
  selectAtom(
    atom((get) => getVisibleSessionMeta(get, roomId)),
    (meta) => meta,
    (a, b) => a === b || (!!a && !!b && sessionMetaEqual(a, b))
  )
);
export const machineMetaAtomFamily = atomFamily((roomId: string) =>
  atom((get) => get(machineMetaCacheAtom)[roomId])
);
export const agentConfigMetaAtomFamily = atomFamily((roomId: string) =>
  atom((get) => get(agentConfigMetaCacheAtom)[roomId])
);

export const sessionListAtom = createSessionListAtom(
  (session) => !session.isArchived && !session.parentSessionId,
  toSessionListEntry,
  sessionListEntryEqual
);
export const archivedSessionListAtom = createSessionListAtom(
  (session) => !!session.isArchived && !session.parentSessionId,
  toSessionListEntry,
  sessionListEntryEqual
);
export const allActiveSessionsAtom = createSessionListAtom(
  (session) => !session.isArchived,
  (_roomId, session) => session,
  sessionMetaEqual
);

/**
 * Every visible session, archived ones included. Project mode numbers a
 * coordinator's tasks over this list so accepted (archived) tasks keep theirs.
 */
export const allSessionsIncludingArchivedAtom = createSessionListAtom(
  () => true,
  (_roomId, session) => session,
  sessionMetaEqual
);
function createChildSessionsAtomFamily(
  relationship: 'contained' | 'opened',
  match: (session: SessionMeta, ownerId: SessionId, owner: SessionMeta | undefined) => boolean,
  compare?: (left: SessionMeta, right: SessionMeta) => number
) {
  return atomFamily((ownerId: SessionId) =>
    selectAtom(
      atom((get) => {
        const owner =
          relationship === 'contained'
            ? getVisibleSessionMeta(get, getSessionRoomId(ownerId))
            : undefined;
        const id = relationship === 'contained' ? owner?.id : ownerId;
        const next = listRelatedSessionMetas(get, id, (session) => match(session, ownerId, owner));
        return compare ? next.sort(compare) : next;
      }),
      (rows) => rows,
      sessionMetaArrayEqual
    )
  );
}

const isTopTabChild = (session: SessionMeta, parent: SessionMeta | undefined): boolean =>
  isContainedSession(session, parent) && session.childSessionPlacement !== 'side-panel';

// `createdAt` is an ISO string, so byte order is chronological order; Intl
// collation would only add cost.
const byCreatedAtAscending = (left: SessionMeta, right: SessionMeta): number =>
  left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0;

// Child sessions for a given parent session — used by the multi-tab UI
export const childSessionsAtomFamily = createChildSessionsAtomFamily(
  'contained',
  (session, _parentId, parent) => isTopTabChild(session, parent) && !session.isArchived,
  byCreatedAtAscending
);

// Archived child sessions for a given parent — used by the tab archive popover
export const archivedChildSessionsAtomFamily = createChildSessionsAtomFamily(
  'contained',
  (session, _parentId, parent) => isTopTabChild(session, parent) && !!session.isArchived
);

/**
 * Independent Sessions this Session opened (`openedBySessionId`), e.g. through
 * the `lody_session_create` MCP tool. Unlike `childSessionsAtomFamily` these are
 * NOT semantic children: they keep their own workspace, lifecycle, and sidebar
 * row. Rows already nested as a child tab / side chat (`parentSessionId`) are
 * excluded so a Session is never presented in both relationships at once.
 */
export const openedSessionsAtomFamily = createChildSessionsAtomFamily(
  'opened',
  (session, openerId) =>
    resolveSessionLogicalParentId(session) === openerId &&
    !session.parentSessionId &&
    session.id !== openerId &&
    !session.isArchived,
  byCreatedAtAscending
);

// Durable side-session conversations share the parent workspace like ordinary
// child tabs, but are projected only into the right panel.
export const sideSessionsAtomFamily = createChildSessionsAtomFamily(
  'contained',
  (session, _parentId, parent) =>
    isContainedSession(session, parent) &&
    session.childSessionPlacement === 'side-panel' &&
    !session.isArchived,
  byCreatedAtAscending
);

// Archived side-session conversations for a given parent — surfaced only when
// reviewing an archived workspace so its side chats stay reachable.
export const archivedSideSessionsAtomFamily = createChildSessionsAtomFamily(
  'contained',
  (session, _parentId, parent) =>
    isContainedSession(session, parent) &&
    session.childSessionPlacement === 'side-panel' &&
    !!session.isArchived,
  byCreatedAtAscending
);

export const setDocMetaByRoomIdAtom = atom(null, (_get, set, roomId: string, meta: unknown) => {
  if (!isMetaObject(meta)) {
    reportInvalidMeta('set', roomId, meta);
    return;
  }
  const nextMeta = normalizeDocMetaForCache(roomId, meta);
  if (isSessionDocRoomId(roomId)) {
    console.debug('[doc-meta] setDocMeta:', roomId, 'id=' + String(nextMeta.id));
    set(updateSessionMetasAtom, [[roomId, nextMeta]], keepEqualSessionMeta);
  } else if (isMachineDocRoomId(roomId))
    set(machineMetaCacheAtom, (p) =>
      metaRecordEqual(p[roomId] as Record<string, unknown> | undefined, nextMeta)
        ? p
        : { ...p, [roomId]: nextMeta as MachineMeta }
    );
  else if (isAgentConfigDocRoomId(roomId))
    set(agentConfigMetaCacheAtom, (p) =>
      metaRecordEqual(p[roomId] as Record<string, unknown> | undefined, nextMeta)
        ? p
        : { ...p, [roomId]: nextMeta as AgentConfigMeta }
    );
});

export const patchDocMetaByRoomIdAtom = atom(null, (_get, set, roomId: string, patch: unknown) => {
  // Only merge patches into entries that already exist in the cache.
  // Applying a partial patch to an absent entry would create an incomplete record
  // (e.g. SessionMeta without required fields) that passes truthy guards but
  // crashes downstream code. The subscription layer must fetch full metadata
  // before initializing missing entries.
  const normalizedPatch = normalizeDocMetaPatchForCache('patch', roomId, patch);
  if (!normalizedPatch) return;

  if (isSessionDocRoomId(roomId))
    set(updateSessionMetasAtom, [[roomId, normalizedPatch]], patchSessionMeta);
  else if (isMachineDocRoomId(roomId))
    set(machineMetaCacheAtom, (p) => {
      if (!p[roomId]) return p;
      const merged = mergeNormalizedDocMetaPatch(roomId, p[roomId], normalizedPatch) as MachineMeta;
      if (metaRecordEqual(p[roomId] as Record<string, unknown>, merged)) return p;
      return { ...p, [roomId]: merged };
    });
  else if (isAgentConfigDocRoomId(roomId))
    set(agentConfigMetaCacheAtom, (p) => {
      if (!p[roomId]) return p;
      const merged = mergeNormalizedDocMetaPatch(
        roomId,
        p[roomId],
        normalizedPatch
      ) as AgentConfigMeta;
      if (metaRecordEqual(p[roomId] as Record<string, unknown>, merged)) return p;
      return { ...p, [roomId]: merged };
    });
});

export const clearDocMetaCacheAtom = atom(null, (_get, set) => {
  set(sessionMetaCacheAtom, {});
  set(machineMetaCacheAtom, {});
  set(agentConfigMetaCacheAtom, {});
});

// 初始扫描
async function buildDocMetaCache(repo: LoroRepo, signal: AbortSignal) {
  const sessions: Record<string, SessionMeta> = {};
  const machines: Record<string, MachineMeta> = {};
  const agents: Record<string, AgentConfigMeta> = {};

  const entries = await listDocMetaEntries(repo, signal);
  signal.throwIfAborted();
  let sliceStarted = performance.now();
  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && i % 1024 === 0 && performance.now() - sliceStarted >= 8) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      signal.throwIfAborted();
      sliceStarted = performance.now();
    }
    const entry = entries[i]!;
    const { docId, meta } = entry;
    if (isLoroRepoDocDeleted(entry) || Object.keys(meta).length === 0) continue;
    if (!isMetaObject(meta)) {
      reportInvalidMeta('buildCache', docId, meta);
      continue;
    }
    const normalizedMeta = normalizeDocMetaForCache(docId, meta as Record<string, unknown>);
    if (isSessionDocRoomId(docId)) sessions[docId] = normalizedMeta as SessionMeta;
    else if (isMachineDocRoomId(docId)) machines[docId] = normalizedMeta as MachineMeta;
    else if (isAgentConfigDocRoomId(docId)) agents[docId] = normalizedMeta as AgentConfigMeta;
  }

  return { sessions, machines, agents };
}

function canonicalSessionRowToMeta(row: CanonicalSessionMetaRow): SessionMeta {
  const updatedIso = new Date(row.updatedAt || Date.now()).toISOString();
  const createdIso = new Date(row.createdAt || row.updatedAt || Date.now()).toISOString();
  return {
    id: row.id as SessionId,
    title: row.title,
    machineId: row.machineId,
    status: row.status,
    isArchived: row.archived,
    isPinned: row.isPinned,
    createdAt: createdIso,
    lastMessageAt: updatedIso,
    ...(row.projectId
      ? {
          project: {
            kind: 'local' as const,
            localProjectId: row.projectId,
            ...(row.projectName ? { name: row.projectName } : {}),
          },
        }
      : {}),
    ...(row.activeTurnId ? { activeTurnId: row.activeTurnId } : {}),
    ...(row.failedUserMsgId ? { lastFailedUserMsgId: row.failedUserMsgId } : {}),
  } as unknown as SessionMeta;
}

function createAbortError(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Hydrates a single session's metadata into `sessionMetaCacheAtom` on demand
 * without cancelling a shared in-flight fetch when one caller aborts.
 */
export async function ensureSessionMetaLoaded(
  store: Pick<JotaiStore, 'get' | 'set'>,
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  signal?: AbortSignal
): Promise<SessionMeta | null> {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
  const roomId = getSessionRoomId(sessionId);
  const existing = store.get(sessionMetaCacheAtom)[roomId];
  if (existing) {
    store.set(docMetaLeanHydratedAtomFamily(roomId), true);
    return existing;
  }

  let perRuntime = leanSessionHydrationInFlight.get(runtime);
  if (!perRuntime) {
    perRuntime = new Map();
    leanSessionHydrationInFlight.set(runtime, perRuntime);
  }
  const active = perRuntime.get(roomId);
  if (active) {
    return await raceWithSignal(active, signal);
  }

  const run = (async (): Promise<SessionMeta | null> => {
    store.set(docMetaProjectionPendingAtomFamily(roomId), true);
    try {
      const localMeta = await fetchDocMeta(runtime.repo, roomId).catch(() => null);
      if (localMeta && isMetaObject(localMeta)) {
        const normalized = normalizeDocMetaForCache(roomId, localMeta) as SessionMeta;
        store.set(setDocMetaByRoomIdAtom, roomId, normalized);
        store.set(docMetaLeanHydratedAtomFamily(roomId), true);
        return normalized;
      }

      const dataTransport =
        getCanonicalWorkspaceTransportProvider()?.createWorkspaceDataTransport?.(
          runtime.workspaceId
        );
      if (dataTransport) {
        try {
          const row = await dataTransport.readSessionMeta(sessionId);
          if (row) {
            const projected = canonicalSessionRowToMeta(row);
            store.set(setDocMetaByRoomIdAtom, roomId, projected);
            store.set(docMetaLeanHydratedAtomFamily(roomId), true);
            return projected;
          }
        } catch (error) {
          if (!isCanonicalUnsupportedError(error)) {
            throw error;
          }
        }
      }

      store.set(docMetaLeanHydratedAtomFamily(roomId), true);
      return null;
    } finally {
      store.set(docMetaProjectionPendingAtomFamily(roomId), false);
      perRuntime.delete(roomId);
    }
  })();

  perRuntime.set(roomId, run);
  return await raceWithSignal(run, signal);
}

// Helper to fetch metadata for a single doc through loro-repo's public API.
async function fetchDocMeta(
  repo: LoroRepo,
  docId: string
): Promise<Record<string, unknown> | null> {
  const entry = await repo.getDocMeta(docId);
  if (!entry || isLoroRepoDocDeleted(entry)) return null;
  return Object.keys(entry.meta).length > 0 ? entry.meta : null;
}

export const DOC_META_SCAN_RETRY_DELAYS_MS = [1_000, 3_000] as const;
export const docMetaRescanNonceAtom = atom(0);
export const triggerDocMetaRescanAtom = atom(null, (_get, set) => {
  set(docMetaRescanNonceAtom, (nonce) => nonce + 1);
});

type LocalDocMetaBatchState = {
  depth: number;
  flushers: Set<() => void>;
};
const localDocMetaBatchByRepo = new WeakMap<LoroRepo, LocalDocMetaBatchState>();

function getLocalDocMetaBatchState(repo: LoroRepo): LocalDocMetaBatchState {
  let state = localDocMetaBatchByRepo.get(repo);
  if (!state) {
    state = { depth: 0, flushers: new Set() };
    localDocMetaBatchByRepo.set(repo, state);
  }
  return state;
}

/**
 * Coalesces local `doc-metadata` watch projections for `repo` across an async
 * batch (including multi-IPC external-metadata commits) into one Jotai update
 * when `fn` settles, instead of re-sorting session lists on every document.
 */
export async function withBatchedLocalDocMetaEvents<T>(
  repo: LoroRepo,
  fn: () => Promise<T>
): Promise<T> {
  const state = getLocalDocMetaBatchState(repo);
  state.depth += 1;
  try {
    return await fn();
  } finally {
    state.depth -= 1;
    if (state.depth === 0) {
      for (const flush of [...state.flushers]) {
        flush();
      }
    }
  }
}

export const docMetaSubscriptionAtom = atomEffect((get, set) => {
  get(docMetaRescanNonceAtom);
  const runtime = get(activeWorkspaceRuntimeAtom);
  if (!runtime) {
    set(clearDocMetaCacheAtom);
    set(docMetaCacheReadyAtom, false);
    set(docMetaCacheScopeAtom, null);
    return undefined;
  }

  let cancelled = false;
  const initialScan = new AbortController();
  const draftOwner = get.peek(sessionRunConfigDraftAccountAtom);
  const clearDeletedSessionDraft = (
    sessionId: string,
    lifetime = get.peek(sessionRunConfigDraftAccountAtom).lifetime
  ) => {
    if (!runtime.accountId) return;
    set(clearSessionRunConfigDraftsAtom, {
      accountId: runtime.accountId,
      lifetime,
      workspaceId: runtime.workspaceId,
      sessionIds: [sessionId],
    });
  };
  const pendingReadEpochByDocId = new Map<string, number>();
  const pendingExistenceCounts = new Map<string, number>();
  const markedPendingDocIds = new Set<string>();

  function setProjectionPending(docId: string, pending: boolean) {
    if (!isSessionDocRoomId(docId) || markedPendingDocIds.has(docId) === pending) return;
    if (pending) markedPendingDocIds.add(docId);
    else markedPendingDocIds.delete(docId);
    set(docMetaProjectionPendingAtomFamily(docId), pending);
  }
  set(docMetaCacheReadyAtom, false);
  set(docMetaCacheScopeAtom, {
    runtime,
    workspaceId: runtime.workspaceId,
    workspaceSlug: runtime.workspaceSlug,
    ready: false,
  });

  // Track active docs whose initial fetchDocMeta returned null (metadata not
  // yet synced).  When a subsequent doc-metadata patch event arrives for one of
  // these docs, we do a full fetchDocMeta instead of a partial patch merge so
  // the cache entry is properly initialized.
  const pendingMetaDocIds = new Set<string>();

  const existenceEpochByDocId = new Map<string, number>();
  const existenceStateByDocId = new Map<string, DocExistenceState>();
  const fullMetaFetchEpochByDocId = new Map<string, number>();

  /**
   * Full metadata reads resolve one document at a time; opening a session or a
   * reconnect resolves many in the same turn. Reads that resolve together are
   * written together, once per microtask — before any later task, so a patch
   * flushed by the timer below still lands after the read it follows.
   */
  const pendingFullMetas = new Map<string, Record<string, unknown>>();
  let fullMetaFlushQueued = false;
  const flushFullMetas = () => {
    fullMetaFlushQueued = false;
    if (cancelled) {
      pendingFullMetas.clear();
      return;
    }
    const sessions: Array<[string, Record<string, unknown>]> = [];
    const machines: Array<[string, Record<string, unknown>]> = [];
    const agents: Array<[string, Record<string, unknown>]> = [];
    for (const entry of pendingFullMetas) {
      if (isSessionDocRoomId(entry[0])) sessions.push(entry);
      else if (isMachineDocRoomId(entry[0])) machines.push(entry);
      else if (isAgentConfigDocRoomId(entry[0])) agents.push(entry);
    }
    pendingFullMetas.clear();
    const write = <T>(
      cacheAtom: PrimitiveAtom<Record<string, T>>,
      entries: Array<[string, Record<string, unknown>]>
    ) => {
      if (entries.length === 0) return;
      set(cacheAtom, (prev) => {
        let next = prev;
        for (const [docId, meta] of entries) {
          if (metaRecordEqual(prev[docId] as Record<string, unknown> | undefined, meta)) continue;
          if (next === prev) next = { ...prev };
          next[docId] = meta as T;
        }
        return next;
      });
    };
    if (sessions.length) set(updateSessionMetasAtom, sessions, keepEqualSessionMeta);
    write(machineMetaCacheAtom, machines);
    write(agentConfigMetaCacheAtom, agents);
  };

  const clearCachedDocMeta = (docId: string) => {
    pendingFullMetas.delete(docId);
    pendingLocalPatches.delete(docId);
    if (isSessionDocRoomId(docId)) {
      set(updateSessionMetasAtom, [[docId, undefined]], keepEqualSessionMeta);
    } else if (isMachineDocRoomId(docId)) {
      set(machineMetaCacheAtom, (p) => {
        if (!(docId in p)) return p;
        const n = { ...p };
        delete n[docId];
        return n;
      });
    } else if (isAgentConfigDocRoomId(docId)) {
      set(agentConfigMetaCacheAtom, (p) => {
        if (!(docId in p)) return p;
        const n = { ...p };
        delete n[docId];
        return n;
      });
    }
  };

  const setCachedDocMeta = (docId: string, meta: Record<string, unknown>) => {
    if (!isMetaObject(meta)) {
      reportInvalidMeta('setCached', docId, meta);
      return;
    }
    pendingFullMetas.set(docId, normalizeDocMetaForCache(docId, meta));
    if (!fullMetaFlushQueued) {
      fullMetaFlushQueued = true;
      queueMicrotask(flushFullMetas);
    }
  };

  const hasCachedDocMeta = (docId: string): boolean => {
    // A watch callback needs the current projection, not a dependency that restarts the workspace scan on publication.
    if (isSessionDocRoomId(docId)) return !!getCachedSessionMeta(get.peek, docId);
    if (isMachineDocRoomId(docId)) return !!get.peek(machineMetaCacheAtom)[docId];
    if (isAgentConfigDocRoomId(docId)) return !!get.peek(agentConfigMetaCacheAtom)[docId];
    return false;
  };

  const fetchAndSetCachedDocMeta = (
    docId: string,
    expectedExistence?: { state: DocExistenceState | undefined; epoch: number }
  ) => {
    if (!isTrackedMetaDocRoomId(docId)) return;
    if (existenceStateByDocId.get(docId) === 'deleted') return;

    const fetchEpoch = (fullMetaFetchEpochByDocId.get(docId) ?? 0) + 1;
    fullMetaFetchEpochByDocId.set(docId, fetchEpoch);

    pendingReadEpochByDocId.set(docId, fetchEpoch);
    setProjectionPending(docId, true);
    void fetchDocMeta(runtime.repo, docId)
      .then((meta) => {
        if (cancelled) return;
        if (fullMetaFetchEpochByDocId.get(docId) !== fetchEpoch) return;
        if (existenceStateByDocId.get(docId) === 'deleted') return;
        if (expectedExistence) {
          if (existenceStateByDocId.get(docId) !== expectedExistence.state) return;
          if ((existenceEpochByDocId.get(docId) ?? 0) !== expectedExistence.epoch) return;
        }
        if (!meta) {
          if (expectedExistence?.state === 'missing') {
            pendingMetaDocIds.delete(docId);
            clearCachedDocMeta(docId);
          } else {
            pendingMetaDocIds.add(docId);
          }
          return;
        }
        pendingMetaDocIds.delete(docId);
        setCachedDocMeta(docId, meta);
      })
      .catch((error) => {
        if (
          !cancelled &&
          fullMetaFetchEpochByDocId.get(docId) === fetchEpoch &&
          existenceStateByDocId.get(docId) !== 'deleted'
        ) {
          pendingMetaDocIds.add(docId);
        }
        console.warn('[doc-meta] Failed to refresh metadata', error);
      })
      .finally(() => {
        if (pendingReadEpochByDocId.get(docId) === fetchEpoch) {
          pendingReadEpochByDocId.delete(docId);
        }
        if (!cancelled) updateProjectionPending(docId);
      });
  };

  const handleDocumentExistence = (docId: string, state: DocExistenceState) => {
    if (isSessionDocRoomId(docId)) {
      console.debug('[doc-meta] handleDocumentExistence:', docId, state);
    }
    const prevEpoch = existenceEpochByDocId.get(docId) ?? 0;
    const epoch = prevEpoch + 1;
    existenceEpochByDocId.set(docId, epoch);
    existenceStateByDocId.set(docId, state);

    if (state === 'deleted') {
      pendingReadEpochByDocId.delete(docId);
      pendingMetaDocIds.delete(docId);
      clearCachedDocMeta(docId);
      return;
    }

    // Active and missing states need a metadata refresh to restore the latest fields.
    // However, if fetchDocMeta returns null (transient — e.g. metadata not yet synced
    // for a freshly created doc), preserve any cache entry already present.  Only clear
    // the cache when the state is 'missing' AND fetch confirms no metadata exists.
    fetchAndSetCachedDocMeta(docId, { state, epoch });
  };

  // Apply a whole batch of patches to one cache atom in a single copy-on-write
  // `set` (one re-render per atom per flush), instead of per-doc dispatch via
  // patchDocMetaByRoomIdAtom — which would re-render once per doc and reintroduce
  // the reconnect-burst cascade this batching exists to avoid.
  const applyPatchesToCacheAtom = <T extends MachineMeta | AgentConfigMeta>(
    cacheAtom: PrimitiveAtom<Record<string, T>>,
    patches: Array<[string, Record<string, unknown>]>
  ) => {
    if (patches.length === 0) return;
    set(cacheAtom, (prev) => {
      let next = prev;
      for (const [docId, patch] of patches) {
        const current = next[docId];
        if (!current) continue;
        const normalizedPatch = normalizeDocMetaPatchForCache('livePatch', docId, patch);
        if (!normalizedPatch) continue;
        const merged = mergeNormalizedDocMetaPatch(docId, current, normalizedPatch) as T;
        if (
          metaRecordEqual(current as Record<string, unknown>, merged as Record<string, unknown>)
        ) {
          continue;
        }
        if (next === prev) next = { ...prev };
        next[docId] = merged;
      }
      return next;
    });
  };

  const applyPatchBatchToCache = (entries: Array<[string, Record<string, unknown>]>) => {
    const sessionPatches: Array<[string, Record<string, unknown>]> = [];
    const machinePatches: Array<[string, Record<string, unknown>]> = [];
    const agentPatches: Array<[string, Record<string, unknown>]> = [];

    for (const entry of entries) {
      const [docId] = entry;
      if (isSessionDocRoomId(docId)) sessionPatches.push(entry);
      else if (isMachineDocRoomId(docId)) machinePatches.push(entry);
      else if (isAgentConfigDocRoomId(docId)) agentPatches.push(entry);
    }

    if (sessionPatches.length) {
      set(updateSessionMetasAtom, sessionPatches, (docId, current, patch) => {
        if (!current) return undefined;
        const normalized = normalizeDocMetaPatchForCache('livePatch', docId, patch);
        return normalized ? patchSessionMeta(docId, current, normalized) : current;
      });
    }
    applyPatchesToCacheAtom(machineMetaCacheAtom, machinePatches);
    applyPatchesToCacheAtom(agentConfigMetaCacheAtom, agentPatches);
  };

  // Bound each projection turn so reconnect catch-up cannot monopolize the
  // mobile main thread. Rejected: microtask-only batching, which still blocks
  // paint until a large CRDT metadata burst is fully projected into Jotai.
  const pendingPatches = new Map<string, Record<string, unknown>>();
  const pendingLocalPatches = new Map<string, Record<string, unknown>>();
  let localPatchFlushQueued = false;
  const localBatchState = getLocalDocMetaBatchState(runtime.repo);
  type ExistenceEvent = { docId: string; state: DocExistenceState };
  const pendingExistenceUpdates: ExistenceEvent[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const takePendingPatchBatch = (maxEntries: number): Array<[string, Record<string, unknown>]> => {
    const entries: Array<[string, Record<string, unknown>]> = [];
    if (maxEntries <= 0) return entries;
    for (const entry of pendingPatches) {
      entries.push(entry);
      pendingPatches.delete(entry[0]);
      if (entries.length >= maxEntries) {
        break;
      }
    }
    return entries;
  };

  function updateProjectionPending(docId: string) {
    setProjectionPending(
      docId,
      pendingReadEpochByDocId.has(docId) ||
        pendingMetaDocIds.has(docId) ||
        (pendingExistenceCounts.get(docId) ?? 0) > 0 ||
        pendingPatches.has(docId) ||
        pendingLocalPatches.has(docId)
    );
  }

  const flushLocalPatches = () => {
    localPatchFlushQueued = false;
    if (cancelled || pendingLocalPatches.size === 0) {
      pendingLocalPatches.clear();
      return;
    }
    const entries = [...pendingLocalPatches.entries()];
    pendingLocalPatches.clear();
    applyPatchBatchToCache(entries);
    for (const [docId] of entries) updateProjectionPending(docId);
  };
  localBatchState.flushers.add(flushLocalPatches);

  const flushPending = () => {
    flushTimer = null;
    if (cancelled) {
      pendingPatches.clear();
      pendingLocalPatches.clear();
      pendingExistenceUpdates.length = 0;
      return;
    }
    // Flush existence updates FIRST so that deleted docs are cleared before
    // metadata patches are applied — prevents ghost-doc resurrection during
    // purge batches where flock emits both ['e', docId] and ['m', docId, ...].
    const existenceBatch = pendingExistenceUpdates.splice(0, DOC_META_EVENT_FLUSH_BATCH_SIZE);
    for (const { docId, state } of existenceBatch) {
      const remaining = (pendingExistenceCounts.get(docId) ?? 1) - 1;
      if (remaining === 0) pendingExistenceCounts.delete(docId);
      else pendingExistenceCounts.set(docId, remaining);
      handleDocumentExistence(docId, state);
      // Drop accumulated metadata patches for docs that are no longer active
      if (state !== 'active') {
        pendingPatches.delete(docId);
        pendingLocalPatches.delete(docId);
      }
    }
    if (localBatchState.depth === 0 && pendingLocalPatches.size > 0) {
      flushLocalPatches();
    }

    const remainingBudget = DOC_META_EVENT_FLUSH_BATCH_SIZE - existenceBatch.length;
    const patchesToApply: Array<[string, Record<string, unknown>]> = [];
    // Flush remaining metadata patches (merged per docId), skipping deleted docs.
    // If existence updates remain, defer patches so delete/restore state still wins.
    const patchBatch =
      pendingExistenceUpdates.length === 0 ? takePendingPatchBatch(remainingBudget) : [];
    for (const [docId, patch] of patchBatch) {
      if (!isTrackedMetaDocRoomId(docId)) continue;
      if (existenceStateByDocId.get(docId) === 'deleted') continue;
      if (pendingMetaDocIds.has(docId) || !hasCachedDocMeta(docId)) {
        // This doc is not initialized in the local projection yet. Fetch the
        // source-of-truth metadata instead of creating an incomplete cache entry
        // from a partial patch.
        pendingMetaDocIds.delete(docId);
        const epoch = existenceEpochByDocId.get(docId) ?? 0;
        const state = existenceStateByDocId.get(docId);
        fetchAndSetCachedDocMeta(docId, state ? { state, epoch } : undefined);
        continue;
      }
      patchesToApply.push([docId, patch]);
    }
    applyPatchBatchToCache(patchesToApply);
    for (const { docId } of existenceBatch) updateProjectionPending(docId);
    for (const [docId] of patchBatch) updateProjectionPending(docId);

    if (pendingExistenceUpdates.length > 0 || pendingPatches.size > 0) {
      scheduleFlush();
    }
  };

  function scheduleFlush() {
    if (flushTimer === null) {
      flushTimer = setTimeout(flushPending, 0);
    }
  }

  const handle = runtime.repo.watch(
    (event) => {
      if (cancelled) return;
      if (event.kind === 'doc-metadata') {
        let patch = event.patch as Record<string, unknown>;
        // A sync batch can deliver the legacy whole row after its individual
        // fields. The watch patch then carries the old archive flag even though
        // the Repo has the right value. Repeating archive emits no change.
        if (
          event.by !== 'local' &&
          'isArchived' in patch &&
          isSessionDocRoomId(event.docId) &&
          runtime.repo.metadataMode === 'legacy'
        ) {
          const field = runtime.repo.getMeta().getEntry(['m', event.docId, 'isArchived']);
          if (field && field.data !== patch.isArchived) {
            patch = { ...patch, isArchived: field.data ?? null };
          }
        }
        // Local writes have already been accepted by Meta Flock. Coalesce
        // same-turn (or explicit batch) writes into one Jotai update ahead of
        // any delayed reconnect/catch-up timer batch.
        if (event.by === 'local' && hasCachedDocMeta(event.docId)) {
          const pendingPatch = pendingPatches.get(event.docId);
          pendingPatches.delete(event.docId);
          const existingLocal = pendingLocalPatches.get(event.docId);
          if (existingLocal) {
            if (pendingPatch) Object.assign(existingLocal, pendingPatch);
            Object.assign(existingLocal, patch);
          } else {
            pendingLocalPatches.set(
              event.docId,
              pendingPatch ? { ...pendingPatch, ...patch } : { ...patch }
            );
          }
          if (localBatchState.depth === 0 && !localPatchFlushQueued) {
            localPatchFlushQueued = true;
            queueMicrotask(flushLocalPatches);
          }
          return;
        }

        // Merge remote/live patches for the same docId in arrival order. If a
        // local patch for this docId is still buffered (e.g. inside an active
        // local batch), fold the newer remote patch onto it so the later local
        // batch flush cannot overwrite newer remote state.
        const bufferedLocal = pendingLocalPatches.get(event.docId);
        if (bufferedLocal) {
          Object.assign(bufferedLocal, patch);
          return;
        }
        const existing = pendingPatches.get(event.docId);
        if (existing) {
          Object.assign(existing, patch);
        } else {
          pendingPatches.set(event.docId, { ...patch });
        }
        setProjectionPending(event.docId, true);
        scheduleFlush();
      } else if ((event as { kind: string }).kind === 'doc-existence-changed') {
        const e = event as unknown as { kind: string; docId: string; from: string; to: string };
        if (e.to !== 'deleted' && e.to !== 'active' && e.to !== 'missing') return;
        if (e.to === 'deleted' && isSessionDocRoomId(e.docId)) {
          // Invalidate edit leases immediately, not after the metadata batch.
          clearDeletedSessionDraft(e.docId.slice(SESSION_DOC_PREFIX.length));
        }
        // Any existence transition supersedes an earlier buffered local patch:
        // deletion/missing clears the doc and activation triggers a full fetch.
        pendingLocalPatches.delete(e.docId);
        pendingExistenceCounts.set(e.docId, (pendingExistenceCounts.get(e.docId) ?? 0) + 1);
        setProjectionPending(e.docId, true);
        if (e.to === 'deleted') {
          pendingExistenceUpdates.push({ docId: e.docId, state: 'deleted' });
        } else if (e.to === 'active') {
          pendingExistenceUpdates.push({ docId: e.docId, state: 'active' });
        } else if (e.to === 'missing') {
          pendingExistenceUpdates.push({ docId: e.docId, state: 'missing' });
        }
        scheduleFlush();
      }
    },
    { kinds: ['doc-metadata', 'doc-existence-changed'] as string[] as never }
  );

  // A session may have been deleted while this workspace was not open. Probe
  // only actual drafts, and require a deletion marker: missing metadata during
  // bootstrap is not proof of deletion. Reads do not acquire Session stores.
  const workspaceDrafts = [...get.peek(sessionRunConfigDraftsAtom).values()].filter(
    ({ scope }) =>
      scope.accountId === runtime.accountId && scope.workspaceId === runtime.workspaceId
  );
  const draftSessionIds = new Set(workspaceDrafts.map(({ scope }) => scope.sessionId));
  for (const sessionId of draftSessionIds) {
    const docId = getSessionRoomId(sessionId as SessionId);
    void runtime.repo.getDocMeta(docId).then(
      (entry) => {
        if (cancelled) return;
        if (isLoroRepoDocDeleted(entry)) {
          clearDeletedSessionDraft(sessionId, draftOwner.lifetime);
        }
      },
      (error: unknown) => {
        if (!cancelled) console.warn('[doc-meta] Failed to check draft session existence', error);
      }
    );
  }

  // Started after the watch above so the live subscription covers the whole scan
  // window. The scan and live events overlap regardless, so merge per field: a
  // later partial live patch must not clobber complete metadata already present in
  // the flock snapshot, and a resolving snapshot must not undo an archive/restore
  // already observed live.
  // Always load full session metadata so secondary surfaces (Schedules, Share
  // Management, Machine/Agent Settings, Local Projects Admin, Session Actions,
  // and Pin Sections) have complete workspace metadata.
  set(docMetaLeanModeAtom, false);
  let scanRetryTimer: ReturnType<typeof setTimeout> | null = null;
  const runInitialScan = (attempt: number) => {
    void buildDocMetaCache(runtime.repo, initialScan.signal).then(
      (cache) => {
        if (cancelled) return;
        set(sessionMetaCacheAtom, (prev) =>
          mergeBootstrapMetaCache(cache.sessions, prev, existenceStateByDocId)
        );
        set(machineMetaCacheAtom, (prev) =>
          mergeBootstrapMetaCache(cache.machines, prev, existenceStateByDocId)
        );
        set(agentConfigMetaCacheAtom, (prev) =>
          mergeBootstrapMetaCache(cache.agents, prev, existenceStateByDocId)
        );
        set(docMetaCacheReadyAtom, true);
        set(docMetaCacheScopeAtom, {
          runtime,
          workspaceId: runtime.workspaceId,
          workspaceSlug: runtime.workspaceSlug,
          ready: true,
        });
      },
      (error: unknown) => {
        if (cancelled) return;
        const retryDelayMs = DOC_META_SCAN_RETRY_DELAYS_MS[attempt];
        if (retryDelayMs !== undefined) {
          console.warn('[doc-meta] initial metadata scan failed; scheduling retry', {
            workspaceId: runtime.workspaceId,
            attempt: attempt + 1,
            retryDelayMs,
            error,
          });
          scanRetryTimer = setTimeout(() => {
            scanRetryTimer = null;
            if (!cancelled) runInitialScan(attempt + 1);
          }, retryDelayMs);
          return;
        }
        // Exhausted bounded automatic retries; record the failure for manual rescan/diagnostics.
        console.warn('[doc-meta] initial metadata scan failed', {
          workspaceId: runtime.workspaceId,
          error,
        });
        set(docMetaCacheScopeAtom, {
          runtime,
          workspaceId: runtime.workspaceId,
          workspaceSlug: runtime.workspaceSlug,
          ready: false,
          scanFailure: { errorType: describeErrorType(error) },
        });
      }
    );
  };
  runInitialScan(0);

  return () => {
    cancelled = true;
    initialScan.abort();
    set(docMetaLeanModeAtom, false);
    if (scanRetryTimer) {
      clearTimeout(scanRetryTimer);
      scanRetryTimer = null;
    }
    for (const docId of markedPendingDocIds) set(docMetaProjectionPendingAtomFamily(docId), false);
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    localBatchState.flushers.delete(flushLocalPatches);
    pendingLocalPatches.clear();
    handle.unsubscribe();
  };
});
