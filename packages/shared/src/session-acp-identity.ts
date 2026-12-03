import type { SessionMeta, SessionPendingAcpFork } from './schema';

/** A Lody-owned runtime supersedes the immutable imported source identity. */
export function resolveResumableAcpSessionId(
  meta: SessionMeta | undefined
): SessionMeta['acpSessionId'] {
  const id = meta?.acpSessionId;
  if (!id) return undefined;
  if (!meta?.externalHistory) return id;
  const source = meta.externalHistory.sourceAcpSessionId;
  return source && id !== source ? id : undefined;
}

/**
 * Deferred ACP fork origin, active only until the target session establishes
 * its own resumable `acpSessionId`.
 */
export function resolvePendingAcpFork(
  meta: SessionMeta | undefined
): SessionPendingAcpFork | undefined {
  if (resolveResumableAcpSessionId(meta)) return undefined;
  const pending = meta?.pendingAcpFork;
  if (!pending?.sourceAcpSessionId?.trim() || !pending?.forkSessionTurnId?.trim()) {
    return undefined;
  }
  return pending;
}

/** Shared by continuation and native fork; a conflicted snapshot cannot name a source. */
export function resolveSessionAcpTargetId(
  meta: SessionMeta | undefined
): SessionMeta['acpSessionId'] {
  const runtime = resolveResumableAcpSessionId(meta);
  if (runtime) return runtime;
  const pendingFork = resolvePendingAcpFork(meta);
  if (pendingFork) return pendingFork.sourceAcpSessionId;
  if (meta?.externalHistory?.status === 'sync_conflict') return undefined;
  return meta?.externalHistory?.sourceAcpSessionId;
}
