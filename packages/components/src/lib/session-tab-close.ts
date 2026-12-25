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
