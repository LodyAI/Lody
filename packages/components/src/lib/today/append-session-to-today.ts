import { getTodayDocId, type SessionId } from '@lody/shared';
import type { TodayPageStoreCache } from '../../providers/today-page-store-cache';
import { localTodayDate } from '../../components/today/today-stream';

/**
 * Append a session mention node to the bottom of the viewer's Today page.
 * Used by mobile session menus as the touch-native equivalent of dragging a
 * sidebar conversation into Today.
 */
export async function appendSessionToToday(input: {
  todayPages: TodayPageStoreCache;
  userId: string;
  sessionId: SessionId;
  now?: Date;
}): Promise<void> {
  const date = localTodayDate(input.now ?? new Date());
  const docId = getTodayDocId(input.userId, date);
  const store = await input.todayPages.acquire(docId);
  try {
    store.undo.structural(() =>
      store.outline.insertMentionNode(
        { parentId: null, index: Number.MAX_SAFE_INTEGER },
        { kind: 'session', id: input.sessionId }
      )
    );
  } finally {
    input.todayPages.releaseRef(docId);
  }
}
