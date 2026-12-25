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
 * Closes a persisted side chat without holding the UI on remote agent
 * termination. For a used side chat, `onOptimisticClose` runs synchronously,
 * `isTabClosed: true` is persisted first, and agent termination runs only
 * afterwards if the side chat is still closed. An unused side chat that can be
 * deleted keeps the safe stop-before-delete order so an active start is not
 * deleted out from under a running agent, falling back to `markClosed` if stop
 * fails.
 */
export async function closeSideChatSession(options: {
  fallbackMeta: TabUsageMeta | undefined;
  canDelete?: boolean;
  onOptimisticClose: () => void;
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
    return 'already-deleted';
  }
  const initialMeta = initial?.meta ?? options.fallbackMeta;

  if (initialMeta && isUnusedSessionTab(initialMeta) && options.canDelete !== false) {
    const stopped = await tryTerminate();
    const afterStop = await tryReadMeta();
    if (afterStop?.deleted) {
      return 'already-deleted';
    }
    if (!stopped) {
      try {
        await options.markClosed();
      } catch (error) {
        const afterFailure = await tryReadMeta();
        if (afterFailure?.deleted) {
          return 'already-deleted';
        }
        options.onRollback();
        options.onCloseFailed(error);
        return 'failed';
      }
      options.onStopMayStillRun();
      return 'closed';
    }

    const latestMeta = afterStop?.meta ?? initialMeta;
    if (latestMeta && isUnusedSessionTab(latestMeta)) {
      try {
        await options.deleteSession();
        return 'deleted';
      } catch (error) {
        const afterFailure = await tryReadMeta();
        if (afterFailure?.deleted) {
          return 'already-deleted';
        }
        options.onRollback();
        options.onCloseFailed(error);
        return 'failed';
      }
    }

    try {
      await options.markClosed();
      return 'closed';
    } catch (error) {
      const afterFailure = await tryReadMeta();
      if (afterFailure?.deleted) {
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
      return 'already-deleted';
    }
    options.onRollback();
    options.onCloseFailed(error);
    return 'failed';
  }

  // Never write `isTabClosed` again after the first write. Before asking the
  // remote agent to stop, verify the side chat was not deleted or reopened
  // meanwhile on this or another device.
  const beforeStop = await tryReadMeta();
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
