import type { SessionHistory, SessionId } from '@lody/shared';
import type { WorkspaceRuntime } from '../atoms/runtime';
import type { ConversationView } from './conversation-view';

const isUnsupportedReadAll = (error: unknown): boolean =>
  error instanceof Error && error.message === 'remote_session_command_unsupported:readAll';

/** Export reads retain the same view as the selected, runtime-owned conversation. */
export async function readConversationCopySource(
  runtime: Pick<WorkspaceRuntime, 'withSessionStore'>,
  sessionId: SessionId,
  view: ConversationView
): Promise<SessionHistory[]> {
  return runtime.withSessionStore(sessionId, async (store) => {
    if (store.history !== view) throw new DOMException('Copy source changed', 'AbortError');
    try {
      return await view.readAll();
    } catch (error) {
      if (!isUnsupportedReadAll(error)) throw error;
      const directory = view.acquireDirectory?.();
      try {
        if (directory) await directory.ready;
        if (store.history !== view) throw new DOMException('Copy source changed', 'AbortError');
        if (view.turnCount <= 0) return [];
        const range = view.acquireRange(0, view.turnCount);
        try {
          await range.ready;
          if (store.history !== view) throw new DOMException('Copy source changed', 'AbortError');
          const turns: SessionHistory[] = [];
          for (let index = 0; index < view.turnCount; index += 1) {
            const turn = view.turn(index);
            if (turn) turns.push(turn);
          }
          return turns;
        } finally {
          range.release();
        }
      } finally {
        directory?.release();
      }
    }
  });
}
