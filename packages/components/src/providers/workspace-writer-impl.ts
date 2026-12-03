import {
  applyPreviewVisualCommentMutation,
  getServerNow,
  getSessionRoomId,
  stripPermissionOutcomeE2eeIntent,
  type MessageQueueItem,
  type PermissionOutcome,
  type PreviewVisualCommentDocInput,
  type SessionMeta,
} from '@lody/shared';
import type { SessionId } from '@lody/shared/ids';
import type { LoroRepo } from 'loro-repo';
import type { LoroDoc } from 'loro-crdt';
import type {
  PreviewVisualCommentDocStore,
  SessionDocDraft,
  SessionDocStore,
} from '../atoms/runtime';
import { QueueSignalError } from '../lib/session-accepted-inputs';
import type { WorkspaceWriter } from './workspace-writer';

const QUEUE_SIGNAL_RETRY_DELAYS_MS = [250, 1_000];
const QUEUE_SIGNAL_FAILURE = 'Queued input was written but its signal failed';

// # WorkspaceWriter implementation
//
// Dual-author: every client authors the mutation against its own repo / session
// stores (identical for Web, Mobile, and Electron; see `workspace-writer.ts`).
// A pure factory with injected deps so hooks stay agnostic to the runtime.

/** Deps the writer needs from the runtime (repo + session stores). */
export type DirectWorkspaceWriterDeps = {
  repo: LoroRepo;
  protectedContent?: boolean;
  signPermissionResponse?: (input: {
    readonly targetMachineId: string;
    readonly sessionId: string;
    readonly requestId: string;
    readonly outcome: unknown;
  }) => Promise<string>;
  acquireSessionStore: (sessionId: SessionId) => Promise<SessionDocStore>;
  releaseSessionStoreRef: (sessionId: SessionId) => void;
  acquirePreviewVisualCommentStore: (sessionId: SessionId) => Promise<PreviewVisualCommentDocStore>;
  releasePreviewVisualCommentStoreRef: (sessionId: SessionId) => void;
};

/**
 * Direct-mode writer (web/cloud): applies each mutation to the renderer's own
 * repo / session stores. This is exactly what the hooks did before the seam, so
 * there is zero behavior change in cloud mode.
 */
export function createDirectWorkspaceWriter(deps: DirectWorkspaceWriterDeps): WorkspaceWriter {
  const withSessionStore = async <T>(
    sessionId: string,
    fn: (store: SessionDocStore) => T | Promise<T>
  ): Promise<T> => {
    const id = sessionId as SessionId;
    const store = await deps.acquireSessionStore(id);
    try {
      return await fn(store);
    } finally {
      deps.releaseSessionStoreRef(id);
    }
  };

  // Renderer-side, every message-queue mutation also bumps `messageQueueUpdatedAt`
  // so the CLI dispatch watcher re-evaluates.
  const bumpMessageQueueWatermark = async (
    sessionId: string,
    frontiers: ReturnType<LoroDoc['frontiers']>
  ): Promise<void> => {
    const updatedAt = getServerNow();
    await deps.repo.upsertDocMeta(getSessionRoomId(sessionId as SessionId), {
      messageQueueUpdatedAt: updatedAt,
      messageQueueUpdateVersion: { updatedAt, frontiers },
    });
  };

  // The row is already committed, so a transient metadata failure must not strand it:
  // an idle Session is not watched, and this signal is what brings its machine back.
  const signalQueuedRow = async (
    sessionId: string,
    frontiers: ReturnType<LoroDoc['frontiers']>
  ): Promise<void> => {
    for (const delayMs of QUEUE_SIGNAL_RETRY_DELAYS_MS) {
      try {
        await bumpMessageQueueWatermark(sessionId, frontiers);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
    try {
      await bumpMessageQueueWatermark(sessionId, frontiers);
    } catch (cause) {
      throw new QueueSignalError(QUEUE_SIGNAL_FAILURE, { cause });
    }
  };

  const withPreviewVisualCommentStore = async <T>(
    sessionId: SessionId,
    fn: (store: PreviewVisualCommentDocStore) => T | Promise<T>
  ): Promise<T> => {
    const store = await deps.acquirePreviewVisualCommentStore(sessionId);
    try {
      return await fn(store);
    } finally {
      deps.releasePreviewVisualCommentStoreRef(sessionId);
    }
  };

  return {
    async upsertDocMeta(roomId, patch) {
      await deps.repo.upsertDocMeta(roomId, patch as Parameters<LoroRepo['upsertDocMeta']>[1]);
    },

    async startSession(sessionId, meta, entry, dispatch) {
      // Backend selection is part of the session identity. Publish metadata
      // before the first history write so a crash cannot leave an orphaned
      // document that a later opener interprets as legacy Loro.
      await deps.repo.upsertDocMeta(
        getSessionRoomId(sessionId as SessionId),
        meta as Parameters<LoroRepo['upsertDocMeta']>[1]
      );
      await withSessionStore(sessionId, async (store) => {
        await store.sessionData.commands.appendTurn(entry);
      });
      void dispatch;
    },

    async deleteDoc(roomId) {
      await deps.repo.deleteDoc(roomId);
    },

    async flockRowPut(flockDocId, key, value) {
      const handle = await deps.repo.openFlockDoc(flockDocId);
      handle.flock.set([...key], value as Parameters<typeof handle.flock.set>[1]);
      handle.flock.commit();
    },

    async flockRowUpdate(flockDocId, key, update) {
      const handle = await deps.repo.openFlockDoc(flockDocId);
      return handle.flock.txn(() => {
        const next = update(handle.flock.get([...key]));
        if (next === undefined) return false;
        handle.flock.set([...key], next as Parameters<typeof handle.flock.set>[1]);
        return true;
      });
    },

    async flockRowPutIfAbsent(
      flockDocId: string,
      key: readonly string[],
      value: unknown
    ): Promise<{ inserted: boolean; value: unknown }> {
      const handle = await deps.repo.openFlockDoc(flockDocId);
      return handle.flock.txn(() => {
        const existing = handle.flock.get([...key]);
        if (existing !== undefined) {
          return { inserted: false, value: existing };
        }

        handle.flock.put([...key], value as Parameters<typeof handle.flock.put>[1]);
        return { inserted: true, value };
      });
    },

    async flockRowDelete(flockDocId, key) {
      const handle = await deps.repo.openFlockDoc(flockDocId);
      handle.flock.delete([...key]);
      handle.flock.commit();
    },

    async appendSessionTurn(sessionId, entry, dispatch) {
      await withSessionStore(sessionId, async (store) => {
        await store.sessionData.commands.appendTurn(entry);
      });
      // Dispatch stays the caller's sibling side effect (Machine RPC / durable
      // pointer), matching the send hot path.
      void dispatch;
    },

    async appendSessionHistory(sessionId, entry) {
      await withSessionStore(sessionId, async (store) => {
        await store.sessionData.commands.appendTurn(entry);
      });
    },

    async updateSessionHistory(sessionId, entryId, entry) {
      await withSessionStore(sessionId, async (store) => {
        await store.sessionData.commands.replaceTurn(entryId, entry);
      });
    },

    async respondSessionPermission(sessionId, requestId, outcome, options) {
      let nextOutcome = stripPermissionOutcomeE2eeIntent(outcome);
      if (deps.protectedContent) {
        if (!deps.signPermissionResponse) {
          throw new Error('Encrypted permission response signing is unavailable');
        }
        const metaDoc = await deps.repo.getDocMeta(getSessionRoomId(sessionId as SessionId));
        const targetMachineId = (metaDoc?.meta as SessionMeta | undefined)?.machineId;
        if (typeof targetMachineId !== 'string' || !targetMachineId.trim()) {
          throw new Error('Session execution machine is unavailable for permission response');
        }
        const e2eeIntent = await deps.signPermissionResponse({
          targetMachineId,
          sessionId,
          requestId,
          outcome: nextOutcome,
        });
        nextOutcome = Object.assign({}, nextOutcome, { e2eeIntent }) as PermissionOutcome;
      }
      await withSessionStore(sessionId, async (store) => {
        if (!(await store.sessionData.commands.respondPermission(requestId, nextOutcome, options)))
          throw new Error('Permission request not found');
      });
    },

    async enqueueSessionMessage(sessionId, item) {
      let written = false;
      const row = withSessionStore(sessionId, (store) => {
        store.setState((draft: SessionDocDraft) => {
          const mq = (draft.mq ?? []) as MessageQueueItem[];
          const userTurnId = item.userTurnId;
          const operationId =
            item.operationId ??
            (typeof userTurnId === 'string' && userTurnId.length > 0
              ? `queue:${userTurnId}`
              : undefined);
          draft.mq = [
            ...mq,
            {
              ...item,
              ...(operationId ? { operationId } : {}),
            } as MessageQueueItem,
          ];
        });
        written = true;
        // Capture before releasing the store or yielding to another queue edit.
        return store.doc.frontiers();
      });
      let frontiers: ReturnType<LoroDoc['frontiers']>;
      try {
        frontiers = await row;
      } catch (cause) {
        if (written) throw new QueueSignalError(QUEUE_SIGNAL_FAILURE, { cause });
        throw cause;
      }
      await signalQueuedRow(sessionId, frontiers);
    },

    async removeSessionMessage(sessionId, itemId) {
      const frontiers = await withSessionStore(sessionId, (store) => {
        store.setState((draft: SessionDocDraft) => {
          const mq = (draft.mq ?? []) as MessageQueueItem[];
          draft.mq = mq.filter((item) => item.$cid !== itemId);
        });
        // Capture before releasing the store or yielding to another queue edit.
        return store.doc.frontiers();
      });
      await bumpMessageQueueWatermark(sessionId, frontiers);
    },

    async updateSessionMessage(sessionId, itemId, patch) {
      const frontiers = await withSessionStore(sessionId, (store) => {
        store.setState((draft: SessionDocDraft) => {
          const mq = (draft.mq ?? []) as MessageQueueItem[];
          draft.mq = mq.map((item) =>
            item.$cid === itemId
              ? ({ ...item, ...patch, $cid: item.$cid } as MessageQueueItem)
              : item
          );
        });
        // Capture before releasing the store or yielding to another queue edit.
        return store.doc.frontiers();
      });
      await bumpMessageQueueWatermark(sessionId, frontiers);
    },

    async reorderSessionMessages(sessionId, orderedItemIds) {
      const frontiers = await withSessionStore(sessionId, (store) => {
        store.setState((draft: SessionDocDraft) => {
          const mq = (draft.mq ?? []) as MessageQueueItem[];
          const byCid = new Map(mq.map((item) => [item.$cid, item] as const));
          const ordered: MessageQueueItem[] = [];
          for (const cid of orderedItemIds) {
            const item = byCid.get(cid);
            if (item) {
              ordered.push(item);
              byCid.delete(cid);
            }
          }
          for (const item of mq) {
            if (item.$cid !== undefined && byCid.has(item.$cid)) {
              ordered.push(item);
            }
          }
          draft.mq = ordered;
        });
        // Capture before releasing the store or yielding to another queue edit.
        return store.doc.frontiers();
      });
      await bumpMessageQueueWatermark(sessionId, frontiers);
    },

    async mutatePreviewVisualComments(sessionId, mutation) {
      await withPreviewVisualCommentStore(sessionId, (store) => {
        store.setState((draft: PreviewVisualCommentDocInput) => {
          applyPreviewVisualCommentMutation(draft, mutation);
        });
      });
    },
  };
}
