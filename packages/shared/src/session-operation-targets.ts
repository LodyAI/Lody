import type { LoroRepo } from 'loro-repo';
import { getSessionIdFromRoomId, SESSION_DOC_PREFIX } from './loro-streams-routing';
import { isLoroRepoDocDeleted } from './repo-doc-meta';
import {
  resolveSessionTreeParentId,
  selectSessionOperationTargetIds,
  type SessionOperationKind,
} from './session-relations';
import type { SessionId } from './ids';
import type { SessionMeta } from './schema';

/** `archive-tree` also archives opened Sessions; only an explicit user choice selects it. */
export type SessionOperation = SessionOperationKind;

type MetaFlockTargetScanner = {
  get: (key: unknown[]) => unknown;
  getEntry?: (key: unknown[]) => { data?: unknown } | undefined;
  scanValues: (options: {
    prefix?: unknown[];
    start?: { kind: 'inclusive'; key: unknown[] };
    end?: { kind: 'exclusive'; key: unknown[] };
  }) => Array<{ key: unknown[]; value?: unknown }>;
};

type OperationTargetRepo = Pick<LoroRepo, 'listDoc'> & {
  metadataMode?: LoroRepo['metadataMode'];
  getMeta?: () => unknown;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads one metadata field from a Meta Flock doc, honoring direct-key tombstones
 * before falling back to the legacy `['m', docId]` record. Preserves `null`
 * distinct from `undefined` (required by `parentConversationId`).
 */
function readMetaField(
  scanner: MetaFlockTargetScanner,
  docId: string,
  field: string,
  legacy: Record<string, unknown> | null | undefined
): unknown {
  const direct = scanner.get(['m', docId, field]);
  if (direct !== undefined) return direct;
  if (!legacy || !(field in legacy)) return undefined;
  const entry = scanner.getEntry?.(['m', docId, field]);
  if (entry && entry.data === undefined) return undefined;
  return legacy[field];
}

function asNonEmptySessionId(value: unknown): SessionId | undefined {
  return typeof value === 'string' && value.length > 0 ? (value as SessionId) : undefined;
}

function asNullableSessionId(value: unknown): SessionId | null | undefined {
  if (value === null) return null;
  return asNonEmptySessionId(value);
}

function readRelationStubFromFlock(
  scanner: MetaFlockTargetScanner,
  id: SessionId,
  docId: string,
  legacy: Record<string, unknown> | null,
  needsLogicalParent: boolean
): SessionMeta {
  const parentSessionId = asNonEmptySessionId(
    readMetaField(scanner, docId, 'parentSessionId', legacy)
  );
  const parentConversationId = needsLogicalParent
    ? asNullableSessionId(readMetaField(scanner, docId, 'parentConversationId', legacy))
    : undefined;
  const openedBySessionId = needsLogicalParent
    ? asNonEmptySessionId(readMetaField(scanner, docId, 'openedBySessionId', legacy))
    : undefined;
  return {
    id,
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(parentConversationId !== undefined ? { parentConversationId } : {}),
    ...(openedBySessionId ? { openedBySessionId } : {}),
  } as SessionMeta;
}

function readFullSessionMetaFromFlock(
  scanner: MetaFlockTargetScanner,
  id: SessionId
): SessionMeta | undefined {
  const docId = `${SESSION_DOC_PREFIX}${id}`;
  if (scanner.get(['e', docId]) !== true) return undefined;
  const rows = scanner.scanValues({ prefix: ['m', docId] });
  const meta: Record<string, unknown> = {};
  let sawRow = false;
  for (const row of rows) {
    if (!Array.isArray(row.key) || row.key.length < 2) continue;
    sawRow = true;
    if (row.key.length === 2) {
      if (!isPlainRecord(row.value)) continue;
      for (const [field, value] of Object.entries(row.value)) {
        if (value !== undefined) meta[field] = structuredClone(value);
      }
      continue;
    }
    const field = row.key[2];
    if (typeof field !== 'string') continue;
    if (row.value === undefined) delete meta[field];
    else meta[field] = structuredClone(row.value);
  }
  if (!sawRow) return { id } as SessionMeta;
  return { ...meta, id } as SessionMeta;
}

/**
 * Resolves operation targets from an already-materialized `SessionMeta` snapshot
 * (shared by `listDoc` fallback and warm renderer UI-cache confirmation paths).
 */
export function resolveSessionOperationTargetsFromMetas(
  metas: Iterable<SessionMeta>,
  sessionId: SessionId,
  operation: SessionOperation
): [SessionMeta, ...SessionMeta[]] {
  const byId = new Map<SessionId, SessionMeta>();
  for (const meta of metas) {
    byId.set(meta.id, meta);
  }
  if (!byId.has(sessionId)) throw new Error(`Session metadata missing for ${sessionId}`);

  const sessions = Array.from(byId.values());
  const { rootId, descendantIds } = selectSessionOperationTargetIds({
    sessionId,
    operation,
    sessions,
  });
  const root = byId.get(rootId);
  if (!root) throw new Error(`Session metadata missing for ${rootId}`);
  const descendants: SessionMeta[] = [];
  for (const id of descendantIds) {
    const meta = byId.get(id);
    if (meta) descendants.push(meta);
  }
  return [root, ...descendants];
}

async function tryReadSessionOperationTargetsFromFlock(
  repo: OperationTargetRepo,
  sessionId: SessionId,
  operation: SessionOperation
): Promise<[SessionMeta, ...SessionMeta[]] | null> {
  if (repo.metadataMode === 'external') return null;
  const rawMeta = repo.getMeta?.() as Partial<MetaFlockTargetScanner> | null | undefined;
  if (!rawMeta || typeof rawMeta.get !== 'function' || typeof rawMeta.scanValues !== 'function') {
    return null;
  }
  const scanner = rawMeta as MetaFlockTargetScanner;
  const selected = readFullSessionMetaFromFlock(scanner, sessionId);
  if (!selected) throw new Error(`Session metadata missing for ${sessionId}`);

  const needsLogicalParent = operation === 'archive-tree' || operation === 'collaboration';
  const existenceRows = scanner.scanValues({
    prefix: ['e'],
    start: { kind: 'inclusive', key: ['e', SESSION_DOC_PREFIX] },
    end: { kind: 'exclusive', key: ['e', 'session.'] },
  });

  const relationStubs: SessionMeta[] = [];
  const legacyById = new Map<SessionId, Record<string, unknown> | null>();
  for (const row of existenceRows) {
    if (row.value !== true || !Array.isArray(row.key) || typeof row.key[1] !== 'string') continue;
    const docId = row.key[1];
    const id = getSessionIdFromRoomId(docId);
    if (id === null) continue;
    const rawLegacy = scanner.get(['m', docId]);
    const legacy = isPlainRecord(rawLegacy) ? rawLegacy : null;
    if (operation === 'collaboration') legacyById.set(id, legacy);
    relationStubs.push(readRelationStubFromFlock(scanner, id, docId, legacy, needsLogicalParent));
  }

  const { rootId, descendantIds } = selectSessionOperationTargetIds({
    sessionId,
    operation,
    sessions: relationStubs,
    resolveArchived: (stub) =>
      readMetaField(
        scanner,
        `${SESSION_DOC_PREFIX}${stub.id}`,
        'isArchived',
        legacyById.get(stub.id)
      ) === true,
  });

  const hydrate = (id: SessionId): SessionMeta | undefined =>
    id === sessionId ? selected : readFullSessionMetaFromFlock(scanner, id);

  const root = hydrate(rootId);
  if (!root) throw new Error(`Session metadata missing for ${rootId}`);
  const descendants: SessionMeta[] = [];
  for (const id of descendantIds) {
    const hydrated = hydrate(id);
    if (hydrated) descendants.push(hydrated);
  }
  return [root, ...descendants];
}

function normalizeContainmentParent(value: unknown): SessionId | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? (trimmed as SessionId) : undefined;
}

function readContainmentParentFromFlock(
  scanner: MetaFlockTargetScanner,
  docId: string
): SessionId | undefined {
  const direct = scanner.get(['m', docId, 'parentSessionId']);
  if (direct !== undefined) return normalizeContainmentParent(direct);
  const rawLegacy = scanner.get(['m', docId]);
  if (!isPlainRecord(rawLegacy) || !('parentSessionId' in rawLegacy)) return undefined;
  const entry = scanner.getEntry?.(['m', docId, 'parentSessionId']);
  if (entry && entry.data === undefined) return undefined;
  return normalizeContainmentParent(rawLegacy.parentSessionId);
}

type OperationTargetBatchRepo = OperationTargetRepo &
  Pick<LoroRepo, 'getDocMeta'> & {
    getDocMetaMany?: LoroRepo['getDocMetaMany'];
    watch?: LoroRepo['watch'];
  };

export type SessionArchiveTargetBatchResult = {
  readonly targetsByRoot: Map<SessionId, [SessionMeta, ...SessionMeta[]]>;
  readonly errorsByRoot: Map<SessionId, Error>;
};

/**
 * Live containment-target index for chunked bulk archiving.
 *
 * Scans the Repo's session containment edges once and keeps them current via
 * `repo.watch` across chunk yields, so each chunk only reads fresh metadata
 * for its own roots and contained Tabs (`O(B)` per chunk instead of `O(N)` per
 * session). Always call `close()` in `finally` to release the watch handle.
 */
export type SessionArchiveTargetIndex = {
  readTargetsForRoots(rootIds: readonly SessionId[]): Promise<SessionArchiveTargetBatchResult>;
  close(): void;
};

const INDEX_SCAN_SLICE_ROWS = 512;
const INDEX_SCAN_SLICE_BUDGET_MS = 4;

async function readFreshSessionMetas(
  repo: OperationTargetBatchRepo,
  scanner: MetaFlockTargetScanner | null,
  ids: readonly SessionId[]
): Promise<Map<SessionId, SessionMeta>> {
  const out = new Map<SessionId, SessionMeta>();
  if (ids.length === 0) return out;
  if (scanner) {
    for (const id of ids) {
      const meta = readFullSessionMetaFromFlock(scanner, id);
      if (meta) out.set(id, meta);
    }
    return out;
  }
  const roomIdBySessionId = ids.map((id) => ({ id, roomId: `${SESSION_DOC_PREFIX}${id}` }));
  if (typeof repo.getDocMetaMany === 'function') {
    const snapshots = await repo.getDocMetaMany(roomIdBySessionId.map((entry) => entry.roomId));
    for (const { id, roomId } of roomIdBySessionId) {
      const snapshot = snapshots.get(roomId);
      if (!snapshot || isLoroRepoDocDeleted(snapshot)) continue;
      out.set(id, { ...snapshot.meta, id } as SessionMeta);
    }
    return out;
  }
  const entries = await Promise.all(
    roomIdBySessionId.map(async ({ id, roomId }) => ({
      id,
      snapshot: await repo.getDocMeta(roomId),
    }))
  );
  for (const { id, snapshot } of entries) {
    if (!snapshot || isLoroRepoDocDeleted(snapshot)) continue;
    out.set(id, { ...snapshot.meta, id } as SessionMeta);
  }
  return out;
}

function getFlockTargetScanner(repo: OperationTargetRepo): MetaFlockTargetScanner | null {
  if (repo.metadataMode === 'external') return null;
  const rawMeta = repo.getMeta?.() as Partial<MetaFlockTargetScanner> | null | undefined;
  if (!rawMeta || typeof rawMeta.get !== 'function' || typeof rawMeta.scanValues !== 'function') {
    return null;
  }
  return rawMeta as MetaFlockTargetScanner;
}

/**
 * Opens a live containment index over `repo` for chunked bulk archive operations.
 * Caller establishes source readiness before opening and before mutating.
 */
export async function openSessionArchiveTargetIndex(
  repo: OperationTargetBatchRepo,
  options?: {
    yieldSlice?: () => Promise<void>;
  }
): Promise<SessionArchiveTargetIndex> {
  const parentByChild = new Map<SessionId, SessionId>();
  const childrenByParent = new Map<SessionId, Set<SessionId>>();
  const pendingLookupIds = new Set<SessionId>();
  const watchedDuringScan = new Set<SessionId>();
  let scanning = true;
  let closed = false;

  const setParentEdge = (childId: SessionId, nextParent: SessionId | undefined) => {
    const previousParent = parentByChild.get(childId);
    if (previousParent === nextParent) return;
    if (previousParent !== undefined) {
      const siblings = childrenByParent.get(previousParent);
      if (siblings) {
        siblings.delete(childId);
        if (siblings.size === 0) childrenByParent.delete(previousParent);
      }
    }
    if (nextParent !== undefined) {
      parentByChild.set(childId, nextParent);
      let siblings = childrenByParent.get(nextParent);
      if (!siblings) {
        siblings = new Set<SessionId>();
        childrenByParent.set(nextParent, siblings);
      }
      siblings.add(childId);
    } else {
      parentByChild.delete(childId);
    }
  };

  const removeSessionNode = (sessionId: SessionId) => {
    setParentEdge(sessionId, undefined);
    pendingLookupIds.delete(sessionId);
  };

  const watchHandle =
    typeof repo.watch === 'function'
      ? repo.watch(
          (event) => {
            if (closed) return;
            if (event.kind === 'doc-metadata') {
              const id = getSessionIdFromRoomId(event.docId);
              if (!id) return;
              const patch = event.patch as Record<string, unknown>;
              if (!Object.prototype.hasOwnProperty.call(patch, 'parentSessionId')) return;
              if (scanning) watchedDuringScan.add(id);
              pendingLookupIds.delete(id);
              setParentEdge(id, normalizeContainmentParent(patch.parentSessionId));
              return;
            }
            if ((event as { kind: string }).kind === 'doc-existence-changed') {
              const existence = event as unknown as { docId: string; to: string };
              const id = getSessionIdFromRoomId(existence.docId);
              if (!id) return;
              if (scanning) watchedDuringScan.add(id);
              if (existence.to === 'deleted' || existence.to === 'missing') {
                removeSessionNode(id);
              } else if (existence.to === 'active') {
                pendingLookupIds.add(id);
              }
            }
          },
          { kinds: ['doc-metadata', 'doc-existence-changed'] as string[] as never }
        )
      : undefined;

  const close = () => {
    if (closed) return;
    closed = true;
    watchHandle?.unsubscribe();
    parentByChild.clear();
    childrenByParent.clear();
    pendingLookupIds.clear();
  };

  const scanner = getFlockTargetScanner(repo);
  try {
    const yieldSlice = options?.yieldSlice;
    if (scanner) {
      const existenceRows = scanner.scanValues({
        prefix: ['e'],
        start: { kind: 'inclusive', key: ['e', SESSION_DOC_PREFIX] },
        end: { kind: 'exclusive', key: ['e', 'session.'] },
      });
      let sliceStarted = performance.now();
      for (let i = 0; i < existenceRows.length; i++) {
        if (
          yieldSlice &&
          i > 0 &&
          i % INDEX_SCAN_SLICE_ROWS === 0 &&
          performance.now() - sliceStarted >= INDEX_SCAN_SLICE_BUDGET_MS
        ) {
          await yieldSlice();
          if (closed)
            return {
              readTargetsForRoots: async () => ({
                targetsByRoot: new Map(),
                errorsByRoot: new Map(),
              }),
              close,
            };
          sliceStarted = performance.now();
        }
        const row = existenceRows[i]!;
        if (row.value !== true || !Array.isArray(row.key) || typeof row.key[1] !== 'string') {
          continue;
        }
        const docId = row.key[1];
        const id = getSessionIdFromRoomId(docId);
        if (id === null || watchedDuringScan.has(id)) continue;
        const parent = readContainmentParentFromFlock(scanner, docId);
        if (parent) setParentEdge(id, parent);
      }
    } else {
      const entries = await repo.listDoc({ prefix: SESSION_DOC_PREFIX });
      let sliceStarted = performance.now();
      for (let i = 0; i < entries.length; i++) {
        if (
          yieldSlice &&
          i > 0 &&
          i % INDEX_SCAN_SLICE_ROWS === 0 &&
          performance.now() - sliceStarted >= INDEX_SCAN_SLICE_BUDGET_MS
        ) {
          await yieldSlice();
          if (closed)
            return {
              readTargetsForRoots: async () => ({
                targetsByRoot: new Map(),
                errorsByRoot: new Map(),
              }),
              close,
            };
          sliceStarted = performance.now();
        }
        const entry = entries[i]!;
        if (isLoroRepoDocDeleted(entry)) continue;
        const id = getSessionIdFromRoomId(entry.docId);
        if (id === null || watchedDuringScan.has(id)) continue;
        const parent = normalizeContainmentParent(
          (entry.meta as Partial<SessionMeta> | undefined)?.parentSessionId
        );
        if (parent) setParentEdge(id, parent);
      }
    }
    scanning = false;
    watchedDuringScan.clear();
  } catch (error) {
    close();
    throw error;
  }

  const drainPendingLookups = async () => {
    if (pendingLookupIds.size === 0) return;
    const ids = [...pendingLookupIds];
    pendingLookupIds.clear();
    const metas = await readFreshSessionMetas(repo, scanner, ids);
    for (const id of ids) {
      const meta = metas.get(id);
      if (!meta) {
        removeSessionNode(id);
        continue;
      }
      setParentEdge(id, normalizeContainmentParent(meta.parentSessionId));
    }
  };

  return {
    async readTargetsForRoots(rootIds) {
      if (closed) throw new Error('Session archive target index is closed');
      await drainPendingLookups();

      const uniqueRootIds = [...new Set(rootIds)];
      const candidateIdsByRoot = new Map<SessionId, SessionId[]>();
      const neededIds = new Set<SessionId>();

      for (const rootId of uniqueRootIds) {
        const visited = new Set<SessionId>([rootId]);
        for (const parentId of visited) {
          for (const childId of childrenByParent.get(parentId) ?? []) {
            if (!visited.has(childId)) visited.add(childId);
          }
        }
        const groupIds = [...visited];
        candidateIdsByRoot.set(rootId, groupIds);
        for (const id of groupIds) neededIds.add(id);
      }

      const freshMetas = await readFreshSessionMetas(repo, scanner, [...neededIds]);
      const targetsByRoot = new Map<SessionId, [SessionMeta, ...SessionMeta[]]>();
      const errorsByRoot = new Map<SessionId, Error>();

      for (const rootId of uniqueRootIds) {
        const rootMeta = freshMetas.get(rootId);
        if (!rootMeta) {
          errorsByRoot.set(rootId, new Error(`Session metadata missing for ${rootId}`));
          continue;
        }
        const groupIds = candidateIdsByRoot.get(rootId) ?? [rootId];
        const groupMetas: SessionMeta[] = [];
        for (const id of groupIds) {
          const meta = freshMetas.get(id);
          if (meta) groupMetas.push(meta);
        }
        try {
          targetsByRoot.set(
            rootId,
            resolveSessionOperationTargetsFromMetas(groupMetas, rootId, 'archive')
          );
        } catch (error) {
          errorsByRoot.set(rootId, error instanceof Error ? error : new Error(String(error)));
        }
      }

      return { targetsByRoot, errorsByRoot };
    },
    close,
  };
}

/**
 * Caller establishes source readiness before this read. Root and descendants
 * come from one Repo snapshot; later creations and UI projections are excluded.
 * A missing/deleted root or failed query rejects before the caller can mutate.
 */
export async function readSessionOperationTargets(
  repo: OperationTargetRepo,
  sessionId: SessionId,
  operation: SessionOperation
): Promise<[SessionMeta, ...SessionMeta[]]> {
  const flockTargets = await tryReadSessionOperationTargetsFromFlock(repo, sessionId, operation);
  if (flockTargets) return flockTargets;
  const entries = await repo.listDoc({ prefix: SESSION_DOC_PREFIX });
  const sessions: SessionMeta[] = [];
  for (const entry of entries) {
    if (isLoroRepoDocDeleted(entry)) continue;
    const id = getSessionIdFromRoomId(entry.docId);
    if (id === null) continue;
    sessions.push({ ...entry.meta, id } as SessionMeta);
  }
  return resolveSessionOperationTargetsFromMetas(sessions, sessionId, operation);
}

/** Read the live ancestry, including ancestors that became archived after a stop. */
export async function isSessionCollaborationStopped(
  repo: Pick<LoroRepo, 'getDocMeta'>,
  sessionId: SessionId
): Promise<boolean> {
  const visited = new Set<SessionId>();
  let current: SessionId | undefined = sessionId;
  while (current && !visited.has(current)) {
    visited.add(current);
    const record = await repo.getDocMeta(`${SESSION_DOC_PREFIX}${current}`);
    if (!record || isLoroRepoDocDeleted(record) || !record.meta) return false;
    const meta = record.meta as SessionMeta;
    if (meta.collaborationStopped === true) return true;
    current = resolveSessionTreeParentId(meta);
  }
  return false;
}
