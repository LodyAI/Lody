import { existsSync } from 'node:fs';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { StoredLodyOperation } from '@lody/shared';
import {
  formatUnreadInboxNotice,
  indexUnreadOperationsByTarget,
  type InboxScope,
  type UnreadCompletedOperationSummary,
} from '@/orchestration/inbox/model';
import {
  getLodyOperationStorePath,
  LodyOperationStore,
  LodyOperationStoreError,
} from '@/orchestration/operation-store';
import type { SessionHistoryPageResponse } from './session-history-page';
import type { SessionHistoryTurnRead } from './session-history-handler';

export type McpInboxStoreAccess = {
  readonly machineId: string;
  readonly assertOperationInboxAvailable?: () => void;
  readonly getOpenStore: () => LodyOperationStore;
  readonly hasOpenStore: (storePath: string) => boolean;
};

const isExpectedInboxReadSkip = (error: unknown): boolean => {
  if (error instanceof LodyOperationStoreError) {
    return error.code === 'INBOX_UNAVAILABLE' || error.code === 'STORE_BUSY';
  }
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.startsWith('SQLITE_BUSY');
};

/**
 * Single non-retrying read against an already-initialized Operation store.
 * Advisory daemon hooks must never add multi-second busy-retry stalls or create
 * a SQLite file on a machine that has never stored an Operation.
 */
const tryReadExistingOperationStore = <T>(
  access: McpInboxStoreAccess,
  fn: (store: LodyOperationStore) => T
): T | undefined => {
  try {
    access.assertOperationInboxAvailable?.();
    const storePath = getLodyOperationStorePath(access.machineId);
    if (!access.hasOpenStore(storePath) && !existsSync(storePath)) return undefined;
    return fn(access.getOpenStore());
  } catch (error) {
    if (isExpectedInboxReadSkip(error)) return undefined;
    throw error;
  }
};

const extractCompletelyReadAssistantTurnIds = (
  result: SessionHistoryPageResponse | SessionHistoryTurnRead
): string[] => {
  if ('item' in result) {
    const { item } = result;
    // Reaching `nextOffset === undefined` (even from a preview-continuation offset)
    // means the requester finished reading the assistant turn.
    return item.role === 'assistant' && item.nextOffset === undefined ? [item.id] : [];
  }
  return result.items
    .filter(
      (item) =>
        item.role === 'assistant' && item.truncated !== true && item.omittedBytes === undefined
    )
    .map((item) => item.id);
};

export const readUnreadOperationsByTarget = (
  access: McpInboxStoreAccess,
  scope: InboxScope
): Map<string, UnreadCompletedOperationSummary[]> => {
  const unread = tryReadExistingOperationStore(access, (store) =>
    store.inbox.unreadCompleted(scope, 50)
  );
  return unread?.members.length ? indexUnreadOperationsByTarget(unread.members) : new Map();
};

export const acknowledgeOnHistoryRead = (
  access: McpInboxStoreAccess,
  scope: InboxScope,
  targetSessionId: string,
  result: SessionHistoryPageResponse | SessionHistoryTurnRead
): void => {
  const turnIds = extractCompletelyReadAssistantTurnIds(result);
  if (turnIds.length === 0) return;
  tryReadExistingOperationStore(access, (store) =>
    store.inbox.acknowledgeReadAssistantTurns(scope, targetSessionId, turnIds)
  );
};

export const acknowledgeFinishedOperation = (
  store: LodyOperationStore,
  operation: StoredLodyOperation,
  invokingUserId?: string
): void => {
  if (operation.state !== 'finished') return;
  store.inbox.acknowledgeOperation(
    {
      workspaceId: operation.workspaceId,
      sessionId: operation.requesterSessionId,
      userId: invokingUserId ?? operation.requesterUserId,
    },
    operation.operationId
  );
};

export const attachUnreadInboxNotice = (
  access: McpInboxStoreAccess,
  scope: InboxScope,
  result: CallToolResult
): CallToolResult => {
  if (result.isError) return result;
  const unread = tryReadExistingOperationStore(access, (store) =>
    store.inbox.unreadCompleted(scope, 5)
  );
  if (!unread || unread.total === 0) return result;
  return {
    ...result,
    content: [...result.content, { type: 'text' as const, text: formatUnreadInboxNotice(unread) }],
  };
};
