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
