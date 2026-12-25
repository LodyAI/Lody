import type { SessionMeta } from '@lody/shared';

type TabUsageMeta = Partial<SessionMeta>;

/**
 * Whether a tab's metadata shows no sent or queued message. `lastMessageAt`
 * alone is not enough: phones publish the first message without it, and the
 * daemon only writes it when that first turn ends.
 */
export function isUnusedSessionTab(meta: TabUsageMeta): boolean {
  return !(
    meta.lastMessageAt ||
    meta.latestUserMsgId ||
    meta.processingUserMsgId ||
    meta.lastHandledUserMsgId ||
    meta.messageQueueUpdatedAt
  );
}

/**
 * Closes a persisted conversation tab or side chat. A conversation nobody ever
 * used is deleted when the caller may permanently delete it, because
 * `isTabClosed` would leave an invisible durable doc; every other conversation
 * only changes its shared visibility.
 */
export async function closePersistedSessionTab(
  meta: TabUsageMeta | undefined,
  actions: {
    canDelete?: boolean;
    deleteSession: () => Promise<unknown>;
    markClosed: () => Promise<unknown>;
  }
): Promise<'deleted' | 'closed'> {
  if (meta && isUnusedSessionTab(meta) && actions.canDelete !== false) {
    await actions.deleteSession();
    return 'deleted';
  }
  await actions.markClosed();
  return 'closed';
}

export type SideChatCloseMetaSnapshot = {
  deleted: boolean;
  meta: TabUsageMeta | undefined;
};

export type CloseSideChatOutcome = 'closed' | 'deleted' | 'already-deleted' | 'failed';

/**
 * Reinserts only the failed side-chat tab on rollback without overwriting tab
 * additions, removals, or reorderings the user made while the close was in flight.
 */
export function reinsertSidePanelTabOnRollback(
  currentOrder: readonly string[],
  tabId: string,
  originalIndex: number
): string[] {
  if (currentOrder.includes(tabId)) return [...currentOrder];
  const next = [...currentOrder];
  const insertAt =
    originalIndex >= 0 ? Math.min(originalIndex, next.length) : next.length;
  next.splice(insertAt, 0, tabId);
  return next;
}

/**
 * Decides whether a settled close snapshot should be synced into the shared
 * metadata cache. Rejects stale close operations, deleted snapshots, missing
 * (already removed) cache entries, matching close states, and snapshots older
 * than the cached metadata.
 */
export function shouldApplyPersistedCloseSnapshot(input: {
  isCurrentOp: boolean;
  snapshot: SideChatCloseMetaSnapshot | null;
  cachedMeta: TabUsageMeta | undefined;
}): boolean {
  if (!input.isCurrentOp) return false;
  if (!input.snapshot || input.snapshot.deleted || !input.snapshot.meta) return false;
  if (!input.cachedMeta) return false;
  if (Boolean(input.cachedMeta.isTabClosed) === Boolean(input.snapshot.meta.isTabClosed)) {
    return false;
  }
  const timestampFields = ['lastMessageAt', 'lastReadAt', 'messageQueueUpdatedAt'] as const;
  for (const field of timestampFields) {
    const cachedVal = input.cachedMeta[field];
    const snapshotVal = input.snapshot.meta[field];
    if (
      typeof cachedVal === 'number' &&
      (typeof snapshotVal !== 'number' || cachedVal > snapshotVal)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Closes a persisted side chat without holding the UI on remote agent
 * termination. For a used side chat, `onOptimisticClose` runs synchronously,
 * `isTabClosed: true` is persisted first, and agent termination runs only
 * afterwards if the side chat is still closed. An unused side chat that can be
 * deleted keeps the safe stop-before-delete order so an active start is not
 * deleted out from under a running agent, falling back to `markClosed` if stop
 * fails or if current metadata cannot be read.
 */
export async function closeSideChatSession(options: {
  fallbackMeta: TabUsageMeta | undefined;
  canDelete?: boolean;
  onOptimisticClose: () => void;
  onClosePersisted?: (snapshot: SideChatCloseMetaSnapshot | null) => void;
  onRollback: () => void;
  onCloseFailed: (error: unknown) => void;
  onStopMayStillRun: () => void;
  readMeta: () => Promise<SideChatCloseMetaSnapshot>;
  markClosed: () => Promise<unknown>;
  deleteSession: () => Promise<unknown>;
  terminateAgent: () => Promise<{ success: boolean; error?: string } | null | undefined>;
}): Promise<CloseSideChatOutcome> {
  options.onOptimisticClose();

  const tryReadMeta = async (): Promise<SideChatCloseMetaSnapshot | null> => {
    try {
      return await options.readMeta();
    } catch {
      return null;
    }
  };

  const tryTerminate = async (): Promise<boolean> => {
    try {
      const result = await options.terminateAgent();
      return result?.success === true;
    } catch {
      return false;
    }
  };

  const initial = await tryReadMeta();
  if (initial?.deleted) {
    options.onClosePersisted?.(initial);
    return 'already-deleted';
  }
  // Never take the permanent-delete path from fallback metadata when the live
  // metadata could not be read: a message may have arrived meanwhile.
  const canTryUnusedDelete =
    initial !== null &&
    initial.meta !== undefined &&
    isUnusedSessionTab(initial.meta) &&
    options.canDelete !== false;

  if (canTryUnusedDelete) {
    const stopped = await tryTerminate();
    const afterStop = await tryReadMeta();
    if (afterStop?.deleted) {
      options.onClosePersisted?.(afterStop);
      return 'already-deleted';
    }
    if (!stopped) {
      try {
        await options.markClosed();
      } catch (error) {
        const afterFailure = await tryReadMeta();
        if (afterFailure?.deleted) {
          options.onClosePersisted?.(afterFailure);
          return 'already-deleted';
        }
        options.onRollback();
        options.onCloseFailed(error);
        return 'failed';
      }
      options.onClosePersisted?.(await tryReadMeta());
      options.onStopMayStillRun();
      return 'closed';
    }

    // If the post-stop read failed (`afterStop === null`), do not fall back to
    // earlier metadata to delete: mark closed instead.
    if (afterStop !== null && afterStop.meta && isUnusedSessionTab(afterStop.meta)) {
      try {
        await options.deleteSession();
        options.onClosePersisted?.({ deleted: true, meta: undefined });
        return 'deleted';
      } catch (error) {
        const afterFailure = await tryReadMeta();
        if (afterFailure?.deleted) {
          options.onClosePersisted?.(afterFailure);
          return 'already-deleted';
        }
        options.onRollback();
        options.onCloseFailed(error);
        return 'failed';
      }
    }

    try {
      await options.markClosed();
      options.onClosePersisted?.(await tryReadMeta());
      return 'closed';
    } catch (error) {
      const afterFailure = await tryReadMeta();
      if (afterFailure?.deleted) {
        options.onClosePersisted?.(afterFailure);
        return 'already-deleted';
      }
      options.onRollback();
      options.onCloseFailed(error);
      return 'failed';
    }
  }

  try {
    await options.markClosed();
  } catch (error) {
    const afterFailure = await tryReadMeta();
    if (afterFailure?.deleted) {
      options.onClosePersisted?.(afterFailure);
      return 'already-deleted';
    }
    options.onRollback();
    options.onCloseFailed(error);
    return 'failed';
  }

  // Never write `isTabClosed` again after the first write. Before asking the
  // remote agent to stop, verify the side chat was not deleted or reopened
  // meanwhile on this or another device, and settle the optimistic mark from
  // the stored snapshot.
  const beforeStop = await tryReadMeta();
  options.onClosePersisted?.(beforeStop);
  if (beforeStop?.deleted) {
    return 'already-deleted';
  }
  if (beforeStop && beforeStop.meta?.isTabClosed !== true) {
    return 'closed';
  }

  const stopped = await tryTerminate();
  if (!stopped) {
    const afterStop = await tryReadMeta();
    if (afterStop?.deleted) {
      return 'already-deleted';
    }
    if (!afterStop || afterStop.meta?.isTabClosed === true) {
      options.onStopMayStillRun();
    }
  }
  return 'closed';
}
