import type { LoroRepo } from 'loro-repo';
import { getSessionIdFromRoomId, SESSION_DOC_PREFIX } from './loro-streams-routing';
import { isLoroRepoDocDeleted } from './repo-doc-meta';
import { collectSessionArchiveTargets, collectSessionTreeTargets } from './session-archive-targets';
import { resolveSessionLogicalParentId } from './session-relations';
import type { SessionId } from './ids';
import type { SessionMeta } from './schema';

/** `archive-tree` also archives opened Sessions; only an explicit user choice selects it. */
export type SessionOperation = 'archive' | 'archive-tree' | 'restore' | 'delete' | 'collaboration';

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

function readMetaStringField(
  scanner: MetaFlockTargetScanner,
  docId: string,
  field: string,
  legacy: Record<string, unknown> | null | undefined
): SessionId | undefined {
  const direct = scanner.get(['m', docId, field]);
  if (typeof direct === 'string' && direct.length > 0) return direct as SessionId;
  if (direct !== undefined) return undefined;
  if (!legacy || !(field in legacy)) return undefined;
  const entry = scanner.getEntry?.(['m', docId, field]);
  if (entry && entry.data === undefined) return undefined;
  const fallback = legacy[field];
  return typeof fallback === 'string' && fallback.length > 0 ? (fallback as SessionId) : undefined;
}

function readMetaNullableSessionIdField(
  scanner: MetaFlockTargetScanner,
  docId: string,
  field: string,
  legacy: Record<string, unknown> | null | undefined
): SessionId | null | undefined {
  const direct = scanner.get(['m', docId, field]);
  if (direct === null) return null;
  if (typeof direct === 'string' && direct.length > 0) return direct as SessionId;
  if (direct !== undefined) return undefined;
  if (!legacy || !(field in legacy)) return undefined;
  const entry = scanner.getEntry?.(['m', docId, field]);
  if (entry && entry.data === undefined) return undefined;
  const fallback = legacy[field];
  if (fallback === null) return null;
  return typeof fallback === 'string' && fallback.length > 0 ? (fallback as SessionId) : undefined;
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

  const needsOpenedBy = operation === 'archive-tree' || operation === 'collaboration';
  const existenceRows = scanner.scanValues({
    prefix: ['e'],
    start: { kind: 'inclusive', key: ['e', SESSION_DOC_PREFIX] },
    end: { kind: 'exclusive', key: ['e', 'session.'] },
  });

  const relationStubs: SessionMeta[] = [];
  for (const row of existenceRows) {
    if (row.value !== true || !Array.isArray(row.key) || typeof row.key[1] !== 'string') continue;
    const docId = row.key[1];
    const id = getSessionIdFromRoomId(docId);
    if (id === null) continue;
    const rawLegacy = scanner.get(['m', docId]);
    const legacy = isPlainRecord(rawLegacy) ? rawLegacy : null;
    const parentSessionId = readMetaStringField(scanner, docId, 'parentSessionId', legacy);
    const parentConversationId = needsOpenedBy
      ? readMetaNullableSessionIdField(scanner, docId, 'parentConversationId', legacy)
      : undefined;
    const openedBySessionId = needsOpenedBy
      ? readMetaStringField(scanner, docId, 'openedBySessionId', legacy)
      : undefined;
    const logicalParentId = resolveSessionLogicalParentId({
      parentConversationId,
      openedBySessionId,
    });
    let isArchived: boolean | undefined;
    if (operation === 'collaboration' && (parentSessionId || logicalParentId || id === sessionId)) {
      const directArchived = scanner.get(['m', docId, 'isArchived']);
      isArchived =
        typeof directArchived === 'boolean'
          ? directArchived
          : legacy && typeof legacy.isArchived === 'boolean'
            ? legacy.isArchived
            : undefined;
    }
    relationStubs.push({
      id,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(parentConversationId !== undefined ? { parentConversationId } : {}),
      ...(openedBySessionId ? { openedBySessionId } : {}),
      ...(isArchived !== undefined ? { isArchived } : {}),
    } as SessionMeta);
  }

  let rootId: SessionId = sessionId;
  if (operation === 'collaboration') {
    const byId = new Map(relationStubs.map((stub) => [stub.id, stub]));
    let current = byId.get(sessionId) ?? selected;
    const visited = new Set<SessionId>();
    while (!visited.has(current.id)) {
      visited.add(current.id);
      const parentId: SessionId | undefined =
        current.parentSessionId ?? resolveSessionLogicalParentId(current);
      const parent = parentId ? byId.get(parentId) : undefined;
      if (!parent) break;
      const archived =
        parent.isArchived ??
        scanner.get(['m', `${SESSION_DOC_PREFIX}${parent.id}`, 'isArchived']) === true;
      if (archived || visited.has(parent.id)) break;
      current = parent;
    }
    rootId = current.id;
  }

  const descendantStubs =
    operation === 'collaboration' || operation === 'archive-tree'
      ? collectSessionTreeTargets(rootId, relationStubs)
      : operation === 'archive'
        ? collectSessionArchiveTargets(rootId, relationStubs)
        : relationStubs.filter((stub) => stub.id !== rootId && stub.parentSessionId === rootId);

  const hydrate = (id: SessionId): SessionMeta | undefined =>
    id === sessionId ? selected : readFullSessionMetaFromFlock(scanner, id);

  const root = hydrate(rootId);
  if (!root) throw new Error(`Session metadata missing for ${rootId}`);
  const descendants: SessionMeta[] = [];
  for (const stub of descendantStubs) {
    const hydrated = hydrate(stub.id);
    if (hydrated) descendants.push(hydrated);
  }
  return [root, ...descendants];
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
  const selected = sessions.find((session) => session.id === sessionId);
  if (!selected) throw new Error(`Session metadata missing for ${sessionId}`);

  let root: SessionMeta = selected;
  if (operation === 'collaboration') {
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const visited = new Set<SessionId>();
    while (!visited.has(root.id)) {
      visited.add(root.id);
      const parentId: SessionId | undefined =
        root.parentSessionId ?? resolveSessionLogicalParentId(root);
      const parent: SessionMeta | undefined = parentId ? byId.get(parentId) : undefined;
      if (!parent || parent.isArchived || visited.has(parent.id)) break;
      root = parent;
    }
    sessionId = root.id;
  }

  const descendants =
    operation === 'collaboration' || operation === 'archive-tree'
      ? collectSessionTreeTargets(sessionId, sessions)
      : operation === 'archive'
        ? collectSessionArchiveTargets(sessionId, sessions)
        : sessions.filter(
            (session) => session.id !== sessionId && session.parentSessionId === sessionId
          );
  return [root, ...descendants];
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
    current = meta.parentSessionId ?? resolveSessionLogicalParentId(meta);
  }
  return false;
}
