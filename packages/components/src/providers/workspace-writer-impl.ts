import { sameQueueInput } from '@/lib/session-send-status';
import { commitSessionState } from '@/lib/session-store-commit';
import type { SignPermissionResponseInput } from '@lody/platform';
import { RemoteWriteRejectedError } from '@lody/shared/session-data';
import {
  applyPreviewVisualCommentMutation,
  canonicalizePermissionResponsePrompt,
  findPermissionResponsePromptInEntries,
  getServerNow,
  getSessionRoomId,
  permissionResponsePromptKey,
  stripPermissionOutcomeE2eeIntent,
  type MessageQueueItem,
  type PermissionOutcome,
  type PermissionResponsePromptBinding,
  type PreviewVisualCommentDocInput,
  type SessionMeta,
} from '@lody/shared';
import type { SessionId } from '@lody/shared/ids';
import type { SessionTurn } from '@lody/shared/session-data';
import type { LoroRepo } from 'loro-repo';
import type {
  PreviewVisualCommentDocStore,
  SessionDocDraft,
  SessionDocStore,
} from '../atoms/runtime';
import { QueueSignalError } from '../lib/session-accepted-inputs';
import type { WorkspaceWriter } from './workspace-writer';

const QUEUE_SIGNAL_RETRY_DELAYS_MS = [250, 1_000];
const QUEUE_SIGNAL_FAILURE = 'Queued input was written but its signal failed';

// Remote patches strip $cid. Until the engine supplies one, give each optimistic
// row an identity that a removal can still resolve after the enqueue commits.
const pendingQueueId = (turnId: string) => `pending:${turnId}`;

// # WorkspaceWriter implementation
//
// Dual-author: every client authors the mutation against its own repo / session
// stores (identical for Web, Mobile, and Electron; see `workspace-writer.ts`).
// A pure factory with injected deps so hooks stay agnostic to the runtime.

/** Deps the writer needs from the runtime (repo + session stores). */
export type DirectWorkspaceWriterDeps = {
  repo: LoroRepo;
  protectedContent?: boolean;
  signPermissionResponse?: (input: SignPermissionResponseInput) => Promise<string>;
  acquireSessionStore: (sessionId: SessionId) => Promise<SessionDocStore>;
  releaseSessionStoreRef: (sessionId: SessionId) => void;
  acquirePreviewVisualCommentStore: (sessionId: SessionId) => Promise<PreviewVisualCommentDocStore>;
  releasePreviewVisualCommentStoreRef: (sessionId: SessionId) => void;
};

type ResolvedPermissionPrompt = {
  readonly prompt: PermissionResponsePromptBinding;
  readonly turnId?: string;
};

function matchPermissionPromptInTurns(
  entries: readonly SessionTurn[],
  requestId: string
): ResolvedPermissionPrompt | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    const prompt = findPermissionResponsePromptInEntries([entry], requestId);
    if (prompt) return { prompt, turnId: entry.id };
  }
  return undefined;
}

async function resolvePermissionPrompt(
  history: SessionDocStore['sessionData']['history'],
  requestId: string,
  turnId?: string
): Promise<ResolvedPermissionPrompt | undefined> {
  if (turnId) {
    const read = await history.readTurn(turnId);
    return read.state === 'ready'
      ? matchPermissionPromptInTurns([read.turn], requestId)
      : undefined;
  }
  const pageSize = 40;
  if (history.readLatestDirectoryPage) {
    let page = await history.readLatestDirectoryPage(pageSize);
    for (;;) {
      const candidateIds = page.rows
        .filter((row) => row.turnId && (!row.scalars || row.scalars.role === 'assistant'))
        .map((row) => row.turnId!);
      if (candidateIds.length > 0) {
        const reads = history.readTurns
          ? await history.readTurns(candidateIds)
          : await Promise.all(candidateIds.map((id) => history.readTurn(id)));
        const readyTurns = reads.flatMap((read) => (read.state === 'ready' ? [read.turn] : []));
        const found = matchPermissionPromptInTurns(readyTurns, requestId);
        if (found) return found;
      }
      if (!page.hasMoreOlder || !page.cursor || !history.readOlderDirectoryPage) {
        return undefined;
      }
      page = await history.readOlderDirectoryPage(page.cursor, pageSize);
    }
  }
  const total = await history.count();
  if (total <= 0) return undefined;
  for (let end = total; end > 0; end -= pageSize) {
    const start = Math.max(0, end - pageSize);
    const reads = await history.readRange(start, end);
    const readyTurns = reads.flatMap((read) => (read.state === 'ready' ? [read.turn] : []));
    const found = matchPermissionPromptInTurns(readyTurns, requestId);
    if (found) return found;
  }
  return undefined;
}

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
    frontiers: unknown
  ): Promise<void> => {
    // An idempotent edit or reorder did not advance the document. Preserve
    // the previous receipt instead of publishing a version without frontiers.
    if (!Array.isArray(frontiers)) return;
    const updatedAt = getServerNow();
    await deps.repo.upsertDocMeta(getSessionRoomId(sessionId as SessionId), {
      messageQueueUpdatedAt: updatedAt,
      messageQueueUpdateVersion: { updatedAt, frontiers },
    });
  };

  // The row is already committed, so a transient metadata failure must not strand it:
  // an idle Session is not watched, and this signal is what brings its machine back.
  const signalQueuedRow = async (sessionId: string, frontiers: unknown): Promise<void> => {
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

  const flushFlock = async (): Promise<void> => {
    if (typeof deps.repo.flush === 'function') {
      await deps.repo.flush();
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
      await flushFlock();
    },

    async flockRowUpdate(flockDocId, key, update) {
      const handle = await deps.repo.openFlockDoc(flockDocId);
      const changed = handle.flock.txn(() => {
        const next = update(handle.flock.get([...key]));
        if (next === undefined) return false;
        handle.flock.set([...key], next as Parameters<typeof handle.flock.set>[1]);
        return true;
      });
      if (changed) await flushFlock();
      return changed;
    },

    async flockRowPutIfAbsent(
      flockDocId: string,
      key: readonly string[],
      value: unknown
    ): Promise<{ inserted: boolean; value: unknown }> {
      const handle = await deps.repo.openFlockDoc(flockDocId);
      const result = handle.flock.txn(() => {
        const existing = handle.flock.get([...key]);
        if (existing !== undefined) {
          return { inserted: false, value: existing };
        }

        handle.flock.put([...key], value as Parameters<typeof handle.flock.put>[1]);
        return { inserted: true, value };
      });
      if (result.inserted) await flushFlock();
      return result;
    },

    async flockRowDelete(flockDocId, key) {
      const handle = await deps.repo.openFlockDoc(flockDocId);
      handle.flock.delete([...key]);
      handle.flock.commit();
      await flushFlock();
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
      let targetMachineId: string | undefined;
      if (deps.protectedContent) {
        if (!deps.signPermissionResponse) {
          throw new Error('Encrypted permission response signing is unavailable');
        }
        const metaDoc = await deps.repo.getDocMeta(getSessionRoomId(sessionId as SessionId));
        const machineId = (metaDoc?.meta as SessionMeta | undefined)?.machineId;
        if (typeof machineId !== 'string' || !machineId.trim()) {
          throw new Error('Session execution machine is unavailable for permission response');
        }
        targetMachineId = machineId;
      }
      await withSessionStore(sessionId, async (store) => {
        let respondOptions: { turnId?: string } | undefined =
          options?.turnId !== undefined ? { turnId: options.turnId } : undefined;
        if (deps.protectedContent) {
          const hasExplicitPrompt = options !== undefined && 'prompt' in options;
          const renderedPrompt = hasExplicitPrompt
            ? canonicalizePermissionResponsePrompt(options.prompt)
            : undefined;
          const renderedPromptKey = renderedPrompt
            ? permissionResponsePromptKey(renderedPrompt)
            : undefined;
          if (hasExplicitPrompt && (!renderedPrompt || !renderedPromptKey)) {
            throw new Error('Permission prompt is invalid');
          }
          const matched = store.sessionData?.history
            ? await resolvePermissionPrompt(store.sessionData.history, requestId, options?.turnId)
            : undefined;
          if (!matched) {
            throw new Error('Permission request not found');
          }
          if (
            renderedPromptKey &&
            permissionResponsePromptKey(matched.prompt) !== renderedPromptKey
          ) {
            throw new Error('Permission prompt changed before response');
          }
          const promptToSign = renderedPrompt ?? matched.prompt;
          const e2eeIntent = await deps.signPermissionResponse!({
            targetMachineId: targetMachineId!,
            sessionId,
            requestId,
            outcome: nextOutcome,
            prompt: promptToSign,
          });
          nextOutcome = Object.assign({}, nextOutcome, { e2eeIntent }) as PermissionOutcome;
          if (!respondOptions?.turnId && matched.turnId) {
            respondOptions = { ...respondOptions, turnId: matched.turnId };
          }
        }
        if (
          !(await store.sessionData.commands.respondPermission(
            requestId,
            nextOutcome,
            respondOptions
          ))
        )
          throw new Error('Permission request not found');
      });
    },

    async enqueueSessionMessage(sessionId, item) {
      let written = false;
      const row = withSessionStore(sessionId, (store) => {
        const commit = commitSessionState(store, (draft: SessionDocDraft) => {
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
              ...(store.commitState && typeof userTurnId === 'string' && userTurnId
                ? { $cid: pendingQueueId(userTurnId) }
                : {}),
            } as MessageQueueItem,
          ];
        });
        written = true;
        return commit;
      });
      let frontiers: unknown;
      try {
        ({ frontiers } = await row);
      } catch (cause) {
        if (written && !(cause instanceof RemoteWriteRejectedError))
          throw new QueueSignalError(QUEUE_SIGNAL_FAILURE, { cause });
        throw cause;
      }
      await signalQueuedRow(sessionId, frontiers);
    },

    async removeSessionMessage(sessionId, target) {
      const itemId = typeof target === 'string' ? target : target.$cid;
      const { frontiers } = await withSessionStore(sessionId, (store) => {
        const remove = (draft: SessionDocDraft) => {
          const mq = (draft.mq ?? []) as MessageQueueItem[];
          const index = mq.findIndex(
            (item) =>
              item.$cid === itemId ||
              (store.commitState && item.userTurnId && pendingQueueId(item.userTurnId) === itemId)
          );
          const current = mq[index];
          if (!current) {
            if (store.commitState && typeof target === 'string')
              throw new Error('Queued message is no longer available.');
            return;
          }
          // A legacy edit keeps both IDs. Recheck inside the mutation on every
          // native retry. A different input must neither disappear nor auto-run.
          if (typeof target !== 'string' && !sameQueueInput(current, target)) {
            if (!current.paused)
              draft.mq = mq.map((item, i) =>
                i === index ? { ...item, $cid: item.$cid, paused: true } : item
              );
            return;
          }
          draft.mq = mq.filter((_, i) => i !== index);
        };
        // Natural completion can promote the head without a Stop RPC. Keep it
        // visible until the engine has actually applied the removal.
        return commitSessionState(store, remove, { optimistic: false });
      });
      await bumpMessageQueueWatermark(sessionId, frontiers);
    },

    async updateSessionMessage(sessionId, itemId, patch) {
      const { frontiers } = await withSessionStore(sessionId, (store) => {
        return commitSessionState(store, (draft: SessionDocDraft) => {
          const mq = (draft.mq ?? []) as MessageQueueItem[];
          draft.mq = mq.map((item) =>
            item.$cid === itemId
              ? ({ ...item, ...patch, $cid: item.$cid } as MessageQueueItem)
              : item
          );
        });
      });
      await bumpMessageQueueWatermark(sessionId, frontiers);
    },

    async reorderSessionMessages(sessionId, orderedItemIds) {
      const { frontiers } = await withSessionStore(sessionId, (store) => {
        return commitSessionState(store, (draft: SessionDocDraft) => {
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
