import { atom, type Atom, type createStore } from 'jotai';
import {
  getSessionRoomId,
  type LocalProjectId,
  type MachineId,
  type ProjectRef,
  type SessionHistoryBackendKind,
  type SessionId,
  type SessionMeta,
  type SessionStatus,
  type WorkspaceId,
} from '@lody/shared';
import { jsonValueEqual } from '@/lib/json-value-equal';
import { updateSessionMetasAtom } from './session-meta-cache';

type JotaiStore = ReturnType<typeof createStore>;

/** Connection-unique generation assigned to a verified delivery scope (`lody-app-protocol::next::ScopeId`). */
export type NextScopeId = number;
/** Monotonic version within one view projection (`lody-app-protocol::next::Revision`). */
export type NextRevision = number;

/**
 * Canonical `lody-app-protocol::next::RowDetail::Session` wire payload plus
 * optional Stage B fields so upgrades from Stage A to Stage B stay source-compatible.
 */
export interface NextSessionRowDetail {
  readonly kind: 'session';
  readonly machineId: string;
  readonly projectId?: string | null;
  readonly projectName?: string | null;
  readonly updatedAt: number;
  readonly createdAt: number;
  readonly status: string;
  readonly archived: boolean;
  readonly activeTurnId?: string | null;
  readonly isPinned?: boolean;
  readonly unread?: boolean;
  readonly failedUserMsgId?: string | null;
  readonly readOnly?: boolean;
  // Optional Stage B fields
  readonly parentSessionId?: string | null;
  readonly openedBySessionId?: string | null;
  readonly pinSectionId?: string | null;
  readonly orderKey?: string | null;
  readonly snoozedUntil?: number | null;
  readonly settledAt?: number | null;
  readonly lastReadAt?: number | null;
  readonly awaitingUserSince?: number | null;
  readonly repoFullName?: string | null;
  readonly branchName?: string | null;
  readonly historyBackend?: SessionHistoryBackendKind | null;
}

/** Canonical `lody-app-protocol::next::RowDetail::Badge` wire payload. */
export interface NextBadgeRowDetail {
  readonly kind: 'badge';
  readonly unread: number;
  readonly waiting: number;
}

/** Canonical `lody-app-protocol::next::RowDetail::Message` wire payload. */
export interface NextMessageRowDetail {
  readonly kind: 'message';
  readonly role: string;
  readonly turnId?: string | null;
  readonly truncated: boolean;
}

/** Canonical `lody-app-protocol::next::RowDetail::Unavailable` wire payload. */
export interface NextUnavailableRowDetail {
  readonly kind: 'unavailable';
}

export type NextRowDetail =
  | NextSessionRowDetail
  | NextBadgeRowDetail
  | NextMessageRowDetail
  | NextUnavailableRowDetail;

export interface NextViewRow {
  readonly id: string;
  readonly version: NextRevision;
  readonly body: string;
  readonly detail?: NextRowDetail;
}

export interface NextSessionRow extends NextViewRow {
  readonly detail: NextSessionRowDetail;
}

export interface NextBadgeRow extends NextViewRow {
  readonly detail: NextBadgeRowDetail;
}

export interface NextSessionsPage {
  readonly scopeId?: NextScopeId;
  readonly workspaceId?: WorkspaceId;
  readonly revision: NextRevision;
  readonly items: readonly NextViewRow[];
  readonly before: string | null;
  readonly after: string | null;
  readonly consistency?: 'snapshot';
  readonly coverage: 'complete' | 'partial';
  readonly sync?: 'local' | 'catchingUp' | 'pendingUpload' | 'failed';
}

export interface NextRowReplaceOptions {
  readonly scopeId?: NextScopeId;
  readonly workspaceId?: WorkspaceId;
  readonly revision?: NextRevision;
}

export interface NextBadgeSnapshot {
  readonly unread: number;
  readonly waiting: number;
  readonly revision: NextRevision;
}

export type NextBadgeInput =
  | {
      readonly unread: number;
      readonly waiting: number;
      readonly revision?: NextRevision;
      readonly scopeId?: NextScopeId;
      readonly workspaceId?: WorkspaceId;
    }
  | (NextBadgeRow & {
      readonly scopeId?: NextScopeId;
      readonly workspaceId?: WorkspaceId;
    });

export interface NextSessionsCacheAdapterOptions {
  readonly store: JotaiStore;
  readonly workspaceId: WorkspaceId;
  readonly scopeId: NextScopeId;
}

export interface NextSessionsCacheAdapter {
  readonly workspaceId: WorkspaceId;
  readonly scopeId: NextScopeId;
  /** Atom carrying the latest `Query::Badge` snapshot for this scope, or `null` when absent/cleared. */
  readonly badgeAtom: Atom<NextBadgeSnapshot | null>;
  /**
   * Projects a bounded `Sessions` page into `sessionMetaCacheAtom` in a single batched write.
   * Returns `false` if ignored due to stale revision, mismatched scope/workspace, disposal, or invalidation.
   */
  applyPage(page: NextSessionsPage): boolean;
  /**
   * Applies a single canonical `Change::ReplaceRow` session row in O(1) without touching other rows.
   * Returns `false` if ignored due to stale revision, mismatched scope/workspace, disposal, invalidation, or non-session detail.
   */
  applyRowReplace(row: NextViewRow, options?: NextRowReplaceOptions): boolean;
  /**
   * Updates unread/waiting badge counts from `Query::Badge` without requiring offscreen session rows.
   * Returns `false` if ignored due to stale revision, mismatched scope/workspace, disposal, invalidation, or invalid counts.
   */
  applyBadge(badge: NextBadgeInput): boolean;
  /** Returns the current badge snapshot for this scope, or `null` when absent/cleared. */
  getBadge(): NextBadgeSnapshot | null;
  /** Returns a copy of the session IDs currently owned by this adapter. */
  getWatchedIds(): ReadonlySet<string>;
  /** Returns `true` until this adapter is disposed or its own scope is invalidated. */
  isActive(): boolean;
  /**
   * Protocol §6.5 display scope invalidation: when `scopeId` matches this adapter's scope,
   * clears only owned `watchedIds` and badge state (leaving unrelated cache entries and
   * `pendingSendSessionMetasAtom` untouched) and poisons the adapter against late deliveries.
   */
  invalidateScope(scopeId: NextScopeId): boolean;
  /** Clears only owned `watchedIds` and badge state and poisons the adapter against late deliveries. */
  dispose(): void;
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

function keepEqualSessionMeta(
  _roomId: string,
  previous: SessionMeta | undefined,
  meta: Record<string, unknown> | undefined
): SessionMeta | undefined {
  if (!meta) return undefined;
  return metaRecordEqual(previous, meta) ? previous : (meta as SessionMeta);
}

function nonEmptyString(value: string | null | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function finiteNumber(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function toIsoTimestamp(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs < 0) {
    return new Date(0).toISOString();
  }
  return new Date(epochMs).toISOString();
}

function mapWireStatusToSessionStatus(rawStatus: string): SessionStatus {
  switch (rawStatus.toLowerCase()) {
    case 'running':
    case 'busy':
    case 'processing':
      return { type: 'running' };
    case 'waiting_permission':
    case 'waiting':
    case 'requestpermission':
      return { type: 'requestPermission' };
    case 'initializing':
      return { type: 'initializing' };
    default:
      return { type: 'idle' };
  }
}

function deriveProjectRef(detail: NextSessionRowDetail): ProjectRef | undefined {
  const projectId = nonEmptyString(detail.projectId);
  if (!projectId) return undefined;
  const branch = nonEmptyString(detail.branchName);
  const explicitRepo = nonEmptyString(detail.repoFullName);
  if (projectId.includes('/')) {
    return {
      kind: 'github',
      repoFullName: explicitRepo ?? projectId,
      branch: branch ?? '',
    };
  }
  return {
    kind: 'local',
    localProjectId: projectId as LocalProjectId,
    ...(branch ? { branch } : {}),
    ...(explicitRepo ? { githubRepoFullName: explicitRepo } : {}),
  };
}

/**
 * Projects a canonical `lody-app-protocol::next` `Sessions` row into `SessionMeta`
 * with deterministic field defaults and sparse optional properties so structural
 * comparisons against cached entries remain exact.
 */
export function projectNextSessionRowToMeta(row: NextSessionRow): SessionMeta {
  const { detail } = row;
  const createdAt = toIsoTimestamp(detail.createdAt);
  const updatedAt = finiteNumber(detail.updatedAt);
  const lastReadAt = finiteNumber(detail.lastReadAt);
  const title = nonEmptyString(row.body);
  const activeTurnId = nonEmptyString(detail.activeTurnId);
  const failedUserMsgId = nonEmptyString(detail.failedUserMsgId);
  const parentSessionId = nonEmptyString(detail.parentSessionId);
  const openedBySessionId = nonEmptyString(detail.openedBySessionId);
  const pinSectionId = nonEmptyString(detail.pinSectionId);
  const orderKey = nonEmptyString(detail.orderKey);
  const snoozedUntil = finiteNumber(detail.snoozedUntil);
  const settledAt = finiteNumber(detail.settledAt);
  const awaitingUserSince = finiteNumber(detail.awaitingUserSince);
  const explicitRepo = nonEmptyString(detail.repoFullName);
  const projectId = nonEmptyString(detail.projectId);
  const repoFullName = explicitRepo ?? (projectId?.includes('/') ? projectId : undefined);
  const branchName = nonEmptyString(detail.branchName);
  const project = deriveProjectRef(detail);
  const historyBackend: SessionHistoryBackendKind | undefined =
    detail.historyBackend === 'loro' || detail.historyBackend === 'roost'
      ? detail.historyBackend
      : detail.readOnly === true
        ? 'loro'
        : undefined;

  const meta: SessionMeta = {
    id: row.id as SessionId,
    machineId: detail.machineId as MachineId,
    createdAt,
    userId: '',
    cliType: 'builtin',
    agentType: '',
    status: mapWireStatusToSessionStatus(detail.status),
    isArchived: detail.archived,
  };

  if (title !== undefined) meta.title = title;
  if (updatedAt !== undefined && updatedAt > 0) meta.lastMessageAt = updatedAt;
  if (lastReadAt !== undefined) meta.lastReadAt = lastReadAt;
  if (detail.unread === true) {
    if (lastReadAt !== undefined) {
      meta.unreadMessageAt =
        updatedAt !== undefined && updatedAt > lastReadAt ? updatedAt : lastReadAt + 1;
    } else {
      meta.unreadMessageAt = updatedAt !== undefined && updatedAt > 0 ? updatedAt : 1;
    }
  } else if (detail.unread === false) {
    meta.unreadMessageAt = null;
  }
  if (detail.isPinned === true) meta.isPinned = true;
  if (activeTurnId !== undefined) meta.processingUserMsgId = activeTurnId;
  if (failedUserMsgId !== undefined) {
    meta.lastFailedUserMsgId = failedUserMsgId;
    meta.lastHandledUserMsgId = failedUserMsgId;
  }
  if (parentSessionId !== undefined) meta.parentSessionId = parentSessionId as SessionId;
  if (openedBySessionId !== undefined) meta.openedBySessionId = openedBySessionId as SessionId;
  if (pinSectionId !== undefined) meta.pinSectionId = pinSectionId;
  if (orderKey !== undefined) meta.orderKey = orderKey;
  if (snoozedUntil !== undefined) meta.snoozedUntil = snoozedUntil;
  if (settledAt !== undefined) meta.settledAt = settledAt;
  if (awaitingUserSince !== undefined) meta.awaitingUserSince = awaitingUserSince;
  if (repoFullName !== undefined) meta.repoFullName = repoFullName;
  if (branchName !== undefined) meta.branchName = branchName;
  if (project !== undefined) meta.project = project;
  if (historyBackend !== undefined) meta.historyBackend = historyBackend;

  return meta;
}

function isSessionRow(row: NextViewRow): row is NextSessionRow {
  return row.id.length > 0 && row.detail?.kind === 'session';
}

function normalizeBadgeInput(input: NextBadgeInput): {
  unread: number;
  waiting: number;
  revision: NextRevision | undefined;
  scopeId: NextScopeId | undefined;
  workspaceId: WorkspaceId | undefined;
} | null {
  if ('detail' in input) {
    if (input.detail.kind !== 'badge') return null;
    return {
      unread: input.detail.unread,
      waiting: input.detail.waiting,
      revision: input.version,
      scopeId: input.scopeId,
      workspaceId: input.workspaceId,
    };
  }
  return {
    unread: input.unread,
    waiting: input.waiting,
    revision: input.revision,
    scopeId: input.scopeId,
    workspaceId: input.workspaceId,
  };
}

export function createNextSessionsCacheAdapter(
  options: NextSessionsCacheAdapterOptions
): NextSessionsCacheAdapter {
  const { store, workspaceId, scopeId } = options;
  const badgeStateAtom = atom<NextBadgeSnapshot | null>(null);
  let watchedIds = new Set<string>();
  let latestRevision: NextRevision | null = null;
  let latestBadgeRevision: NextRevision | null = null;
  let invalidated = false;
  let disposed = false;

  const isActive = (): boolean => !disposed && !invalidated;

  const matchesEnvelope = (
    envelopeScopeId: NextScopeId | undefined,
    envelopeWorkspaceId: WorkspaceId | undefined
  ): boolean => {
    if (envelopeScopeId !== undefined && envelopeScopeId !== scopeId) return false;
    if (envelopeWorkspaceId !== undefined && envelopeWorkspaceId !== workspaceId) return false;
    return true;
  };

  const clearOwnedState = (): void => {
    if (watchedIds.size > 0) {
      const removals: Array<readonly [string, undefined]> = [];
      for (const id of watchedIds) {
        removals.push([getSessionRoomId(id as SessionId), undefined]);
      }
      watchedIds.clear();
      store.set(updateSessionMetasAtom, removals, keepEqualSessionMeta);
    }
    if (store.get(badgeStateAtom) !== null) {
      store.set(badgeStateAtom, null);
    }
  };

  return {
    workspaceId,
    scopeId,
    badgeAtom: badgeStateAtom,

    applyPage(page: NextSessionsPage): boolean {
      if (!isActive() || !matchesEnvelope(page.scopeId, page.workspaceId)) {
        return false;
      }
      if (!Number.isFinite(page.revision)) {
        return false;
      }
      if (latestRevision !== null && page.revision < latestRevision) {
        return false;
      }

      const nextWatchedIds = new Set<string>();
      const updates: Array<readonly [string, Record<string, unknown> | undefined]> = [];

      for (const row of page.items) {
        if (!isSessionRow(row)) continue;
        nextWatchedIds.add(row.id);
        updates.push([getSessionRoomId(row.id as SessionId), projectNextSessionRowToMeta(row)]);
      }

      for (const previousId of watchedIds) {
        if (!nextWatchedIds.has(previousId)) {
          updates.push([getSessionRoomId(previousId as SessionId), undefined]);
        }
      }

      if (updates.length > 0) {
        store.set(updateSessionMetasAtom, updates, keepEqualSessionMeta);
      }

      watchedIds = nextWatchedIds;
      latestRevision = page.revision;
      return true;
    },

    applyRowReplace(row: NextViewRow, replaceOptions?: NextRowReplaceOptions): boolean {
      if (
        !isActive() ||
        !matchesEnvelope(replaceOptions?.scopeId, replaceOptions?.workspaceId) ||
        !isSessionRow(row)
      ) {
        return false;
      }
      const revision = replaceOptions?.revision;
      if (revision !== undefined) {
        if (!Number.isFinite(revision)) return false;
        if (latestRevision !== null && revision < latestRevision) return false;
      }

      const meta = projectNextSessionRowToMeta(row);
      watchedIds.add(row.id);
      if (revision !== undefined) {
        latestRevision = revision;
      }
      store.set(
        updateSessionMetasAtom,
        [[getSessionRoomId(row.id as SessionId), meta]],
        keepEqualSessionMeta
      );
      return true;
    },

    applyBadge(input: NextBadgeInput): boolean {
      if (!isActive()) return false;
      const badge = normalizeBadgeInput(input);
      if (!badge || !matchesEnvelope(badge.scopeId, badge.workspaceId)) {
        return false;
      }
      if (
        !Number.isFinite(badge.unread) ||
        badge.unread < 0 ||
        !Number.isFinite(badge.waiting) ||
        badge.waiting < 0
      ) {
        return false;
      }
      if (badge.revision !== undefined) {
        if (!Number.isFinite(badge.revision)) return false;
        if (latestBadgeRevision !== null && badge.revision < latestBadgeRevision) return false;
      }

      const nextRevision =
        badge.revision ?? (latestBadgeRevision !== null ? latestBadgeRevision + 1 : 1);
      const current = store.get(badgeStateAtom);
      latestBadgeRevision = nextRevision;

      if (
        current &&
        current.unread === badge.unread &&
        current.waiting === badge.waiting &&
        current.revision === nextRevision
      ) {
        return true;
      }

      store.set(badgeStateAtom, {
        unread: badge.unread,
        waiting: badge.waiting,
        revision: nextRevision,
      });
      return true;
    },

    getBadge(): NextBadgeSnapshot | null {
      return store.get(badgeStateAtom);
    },

    getWatchedIds(): ReadonlySet<string> {
      return new Set(watchedIds);
    },

    isActive,

    invalidateScope(targetScopeId: NextScopeId): boolean {
      if (targetScopeId !== scopeId || !isActive()) {
        return false;
      }
      invalidated = true;
      clearOwnedState();
      return true;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearOwnedState();
    },
  };
}
