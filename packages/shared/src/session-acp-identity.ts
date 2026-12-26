import type { ACPSessionId } from './ai';
import type { SessionMeta, SessionPendingAcpFork } from './schema';

/**
 * Canonical ACP runtime identity state of a session, in strict precedence order:
 * `owned` > `pending-fork` > `imported` (unless `sync_conflict`) > `none`.
 */
export type SessionAcpIdentity =
  | { kind: 'owned'; acpSessionId: ACPSessionId }
  | { kind: 'pending-fork'; pendingAcpFork: SessionPendingAcpFork }
  | { kind: 'imported'; acpSessionId: ACPSessionId }
  | { kind: 'none' };

export type ForkableAcpOrigin = {
  acpSessionId: ACPSessionId;
  /** Boundary turn id when re-forking an unmaterialized deferred fork. */
  floorTurnId?: string;
};

export function resolveSessionAcpIdentity(meta: SessionMeta | undefined): SessionAcpIdentity {
  const id = meta?.acpSessionId?.trim() as ACPSessionId | undefined;
  if (id) {
    if (!meta?.externalHistory) return { kind: 'owned', acpSessionId: id };
    const source = meta.externalHistory.sourceAcpSessionId?.trim();
    if (source && id !== source) return { kind: 'owned', acpSessionId: id };
  }

  const pending = meta?.pendingAcpFork;
  const pendingSourceId = pending?.sourceAcpSessionId?.trim() as ACPSessionId | undefined;
  const pendingTurnId = pending?.forkSessionTurnId?.trim();
  if (pendingSourceId && pendingTurnId) {
    return {
      kind: 'pending-fork',
      pendingAcpFork: {
        sourceAcpSessionId: pendingSourceId,
        forkSessionTurnId: pendingTurnId,
      },
    };
  }

  if (meta?.externalHistory?.status === 'sync_conflict') {
    return { kind: 'none' };
  }
  const importedSource = meta?.externalHistory?.sourceAcpSessionId?.trim() as
    | ACPSessionId
    | undefined;
  if (importedSource) {
    return { kind: 'imported', acpSessionId: importedSource };
  }

  return { kind: 'none' };
}

/** A Lody-owned runtime supersedes both imported and deferred-fork origins. */
export function resolveResumableAcpSessionId(
  meta: SessionMeta | undefined
): SessionMeta['acpSessionId'] {
  const identity = resolveSessionAcpIdentity(meta);
  return identity.kind === 'owned' ? identity.acpSessionId : undefined;
}

/** Deferred ACP fork origin, active only until an owned `acpSessionId` is established. */
export function resolvePendingAcpFork(
  meta: SessionMeta | undefined
): SessionPendingAcpFork | undefined {
  const identity = resolveSessionAcpIdentity(meta);
  return identity.kind === 'pending-fork' ? identity.pendingAcpFork : undefined;
}

/**
 * Native ACP session id owned by or imported into THIS session.
 * Never returns a parent id from `pendingAcpFork`, so resume and native archive
 * cannot mutate the source session's provider thread.
 */
export function resolveSessionAcpTargetId(
  meta: SessionMeta | undefined
): SessionMeta['acpSessionId'] {
  const identity = resolveSessionAcpIdentity(meta);
  return identity.kind === 'owned' || identity.kind === 'imported'
    ? identity.acpSessionId
    : undefined;
}

/** Provider ACP origin accepted by native `session/fork`, including unmaterialized deferred forks. */
export function resolveForkableAcpOrigin(
  meta: SessionMeta | undefined
): ForkableAcpOrigin | undefined {
  const identity = resolveSessionAcpIdentity(meta);
  switch (identity.kind) {
    case 'owned':
    case 'imported':
      return { acpSessionId: identity.acpSessionId };
    case 'pending-fork':
      return {
        acpSessionId: identity.pendingAcpFork.sourceAcpSessionId,
        floorTurnId: identity.pendingAcpFork.forkSessionTurnId,
      };
    case 'none':
      return undefined;
  }
}

/**
 * Whether a session relies on a root-owned Git worktree or project group,
 * so a standalone `new-session` fork without creating a new worktree must be rejected.
 */
export function isWorktreeBackedForkSource(
  meta: Pick<SessionMeta, 'project' | 'repoFullName' | 'isWorktree' | 'projectRun'> | undefined
): boolean {
  if (!meta) return false;
  if (meta.projectRun) return true;
  if (meta.isWorktree === true) return true;
  if (meta.project?.kind === 'github' || meta.project?.kind === 'gitlab') return true;
  if (meta.project?.kind === 'local' && meta.project.useWorktree === true) return true;
  if (!meta.project && Boolean(meta.repoFullName?.trim())) return true;
  return false;
}
