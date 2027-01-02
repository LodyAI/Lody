import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import type { MessageQueueItem, SessionId } from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import type { PendingSessionSend } from '@/lib/session-pending-sends';
import {
  indexQueuedTurnIds,
  pauseRevisionAliasesKey,
  sessionInputDocument,
} from '@/lib/session-queue-owner';
import { selectPendingQueueEdits, selectPendingQueueSends } from '@/lib/session-send-status';
import { toast } from '@/lib/toast';

const EMPTY: readonly PendingSessionSend[] = [];
const emptySnapshot = () => EMPTY;
const emptySubscribe = () => () => {};

function useQueuedTurnIds(sessionId: SessionId, items: readonly MessageQueueItem[]) {
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const store = runtime?.peekSessionStore?.(sessionId);
  // Subscribe to a primitive string key so token-rate store updates never re-render the sheet.
  const aliasKey = useSyncExternalStore(
    store?.subscribe ?? emptySubscribe,
    () => (store ? pauseRevisionAliasesKey(items, sessionInputDocument(store.getState())) : ''),
    () => ''
  );
  return useMemo(() => {
    const doc = store ? sessionInputDocument(store.getState()) : undefined;
    return indexQueuedTurnIds(items, doc);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- aliasKey tracks relevant pause receipt changes.
  }, [items, store, aliasKey]);
}

/**
 * Queue-bound messages still uploading, for the queue sheet. Re-renders on every
 * upload progress report, so only the sheet itself may call it.
 */
export function usePendingQueueRecords(
  sessionId: SessionId,
  items: readonly MessageQueueItem[]
): PendingSessionSend[] {
  const pending = useAtomValue(activeWorkspaceRuntimeAtom)?.pendingSends;
  const sends = useSyncExternalStore(
    pending?.subscribe ?? emptySubscribe,
    pending?.getSnapshot ?? emptySnapshot,
    emptySnapshot
  );
  const queuedTurnIds = useQueuedTurnIds(sessionId, items);
  return useMemo(
    () => selectPendingQueueSends(sends, sessionId, queuedTurnIds),
    [queuedTurnIds, sends, sessionId]
  );
}

const EMPTY_EDITS: ReadonlyMap<string, PendingSessionSend> = new Map();

/**
 * Saved edits still preparing their new attachments, keyed by the row they
 * replace. The row keeps its place and shows their progress or failure.
 */
export function usePendingQueueEdits(
  sessionId: SessionId
): ReadonlyMap<string, PendingSessionSend> {
  const pending = useAtomValue(activeWorkspaceRuntimeAtom)?.pendingSends;
  const sends = useSyncExternalStore(
    pending?.subscribe ?? emptySubscribe,
    pending?.getSnapshot ?? emptySnapshot,
    emptySnapshot
  );
  return useMemo(() => {
    const edits = selectPendingQueueEdits(sends, sessionId);
    return edits.size > 0 ? edits : EMPTY_EDITS;
  }, [sends, sessionId]);
}

/**
 * Whether the queue sheet has local rows to show. A boolean snapshot, so the
 * page that owns the sheet re-renders when rows appear or leave, never on
 * upload progress.
 */
export function useHasPendingQueueRecords(
  sessionId: SessionId,
  items: readonly MessageQueueItem[]
): boolean {
  const pending = useAtomValue(activeWorkspaceRuntimeAtom)?.pendingSends;
  const queuedTurnIds = useQueuedTurnIds(sessionId, items);
  const getSnapshot = useCallback(
    () =>
      pending
        ? selectPendingQueueSends(pending.getSnapshot(), sessionId, queuedTurnIds).length > 0
        : false,
    [pending, queuedTurnIds, sessionId]
  );
  return useSyncExternalStore(pending?.subscribe ?? emptySubscribe, getSnapshot, () => false);
}

/** Retry or cancel a held queue-bound send; the conversation's FIFO resumes after it. */
export function usePendingQueueActions() {
  const { t } = useTranslation();
  const pending = useAtomValue(activeWorkspaceRuntimeAtom)?.pendingSends;
  const [busyId, setBusyId] = useState<string | null>(null);
  const run = useCallback(
    async (send: PendingSessionSend, kind: 'retry' | 'cancel'): Promise<boolean> => {
      if (!pending) return false;
      setBusyId(send.id);
      try {
        if (kind === 'cancel') await pending.cancel(send.id);
        else pending.retry(send.id);
        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('sessions.sendError'), {
          id: `pending-queue-${send.id}`,
        });
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [pending, t]
  );
  const runAction = useCallback(
    async (id: string, work: () => void | Promise<unknown>): Promise<boolean> => {
      setBusyId(id);
      try {
        await work();
        return true;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : t('sessions.sendError'), {
          id: `pending-queue-${id}`,
        });
        return false;
      } finally {
        setBusyId(null);
      }
    },
    [t]
  );
  return { busyId, run, runAction };
}
