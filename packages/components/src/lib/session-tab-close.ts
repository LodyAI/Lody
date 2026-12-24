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
 * Closes a persisted conversation tab. A tab nobody ever used is deleted,
 * because `isTabClosed` would leave an invisible durable doc; every other tab
 * only changes its shared visibility.
 */
export async function closePersistedSessionTab(
  meta: TabUsageMeta | undefined,
  actions: { deleteSession: () => Promise<unknown>; markClosed: () => Promise<unknown> }
): Promise<'deleted' | 'closed'> {
  if (meta && isUnusedSessionTab(meta)) {
    await actions.deleteSession();
    return 'deleted';
  }
  await actions.markClosed();
  return 'closed';
}
