import { Immer, enablePatches, type Patch } from 'immer';
import type { AgentHistoryMutationPath } from '../acp/history-apply';
import { markAssistantTurnFinished } from './assistant-finalize';
import { mergeThreadRootsScalar } from '../bot-threads';
import { planOperationProgress, planOperationCompletion } from './operation-progress';
import type { StoredLodyOperation } from '../session-orchestration';
import type { OperationProgressStatus } from '../session-orchestration';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import {
  mergeToolCallWithPermission,
  buildToolCallFromPermissionRequest,
  canAttachPermissionToEntry,
  findFallbackPermissionTargetIndex,
  type PermissionRequestTarget,
} from './permission-request';
import type { MessageContent } from '../ai';
import type { SessionEntry, SessionTurnStatus } from './domain';
import {
  addSessionTurnTokenUsage,
  readSessionTurnTokenUsage,
  type SessionTurnTokenUsage,
} from './token-usage';

export type HistoryAction =
  | {
      kind: 'assistant-file-diff';
      turnId?: string;
      change: { kind: 'set'; value: import('./domain').SessionFileDiff[] } | { kind: 'clear' };
    }
  | {
      kind: 'operation-progress';
      operation: StoredLodyOperation;
      timestamp: string;
      statuses?: readonly (readonly [string, OperationProgressStatus])[];
    }
  | { kind: 'operation-completion'; operation: StoredLodyOperation; turn: SessionEntry }
  | {
      kind: 'operation-batch-status';
      turnId: string;
      batchId: string;
      status: 'prepared' | 'submitted' | 'unknown' | 'settled' | 'not_submitted';
    }
  | {
      kind: 'upsert-goal';
      goal: Extract<MessageContent, { type: 'goal' }>;
      targetTurnId?: string;
      fallback: SessionEntry;
    }
  | { kind: 'clear-goal'; threadId: string; updatedAt: number }
  | {
      kind: 'permission-request';
      requestId: string;
      request: RequestPermissionRequest;
      target?: PermissionRequestTarget;
    }
  | { kind: 'assistant-items'; turnId: string; mode: 'append' | 'replace'; items: MessageContent[] }
  | {
      kind: 'user-status';
      turnId: string;
      status: SessionTurnStatus;
      cancellationReason?: 'user_stop' | 'machine_update';
      requeueUndelivered?: boolean;
      onlyPendingApply?: boolean;
      /** Settle only input no execution has claimed: every copy is still pending or seen. */
      onlyAwaitingStart?: boolean;
      deliveredSteer?: boolean;
      /** Execution-owned steer projection cannot regress a terminal or ordinary input. */
      steerProjection?: boolean;
    }
  | {
      kind: 'finish-assistant';
      turnId?: string;
      endedAt: number;
      permissionWaitMs?: number;
      force?: boolean;
      preserveAsyncQuestions?: boolean;
    }
  | {
      kind: 'assistant-token-usage';
      turnId: string;
      /** Adds to the stored total, so a reopened or late-reporting turn keeps summing. */
      add: SessionTurnTokenUsage;
    }
  | { kind: 'upsert-turn'; turn: SessionEntry; beforeTurnId?: string; beforeLastUser?: boolean }
  | { kind: 'remove-turn'; turnId: string }
  | { kind: 'agent-warning'; turn: SessionEntry; message: string }
  | {
      kind: 'image-backfilled';
      localImageId: string;
      machineId: string;
      image: import('../ai').SessionImagePayload;
    }
  | {
      kind: 'file-backfilled';
      fileId: string;
      relayFileId: string;
      encryption?: import('../encrypted-attachment').EncryptedAttachment;
    }
  | {
      kind: 'bot-output';
      turnId?: string;
      output:
        | {
            kind: 'message';
            id: string;
            body: string;
            images?: import('../ai').SessionImagePayload[];
            files?: import('../ai').SessionFilePayload[];
            replyTo?: import('../bot-threads').BotReplyRef;
            linkedSessionIds?: import('../ids').SessionId[];
            inboxCardId?: string;
            inboxItemIds?: string[];
            replaces?: string[];
            edited?: boolean;
            card?: import('../bot-actions').BotProactiveCardSpec;
            createdAt: number;
          }
        | { kind: 'status'; status: string; updatedAt: number }
        | { kind: 'reaction'; emoji: string; targetTurnId?: string; createdAt: number };
    }
  | {
      kind: 'bot-action-resolved';
      turnId: string;
      bubbleId: string;
      actionId: string;
      resolution: import('../bot-actions').BotActionResolution;
    }
  | {
      kind: 'bot-question-asked';
      turnId?: string;
      question: import('../bot-question').BotQuestionDoc;
      body?: string;
    }
  | {
      kind: 'bot-question-settled';
      questionId: string;
      status: 'answered' | 'skipped' | 'withdrawn';
      answers?: Record<string, import('../bot-question').BotQuestionAnswerValue>;
      note?: string;
      settledAt: number;
    };

/** Which actions can be committed by reading exactly one body. */
export function historyActionTarget(action: HistoryAction): string | undefined {
  return action.kind === 'operation-batch-status' ||
    action.kind === 'assistant-items' ||
    action.kind === 'user-status' ||
    action.kind === 'finish-assistant' ||
    action.kind === 'assistant-file-diff' ||
    action.kind === 'assistant-token-usage' ||
    action.kind === 'bot-output' ||
    action.kind === 'bot-action-resolved'
    ? action.turnId
    : action.kind === 'bot-question-asked'
      ? action.turnId
      : undefined;
}

const REQUEUEABLE_USER_STATUSES: readonly (SessionTurnStatus | undefined)[] = [
  'pending_apply',
  'pending',
  'seen',
];
const STEER_PROJECTABLE_USER_STATUSES: readonly (SessionTurnStatus | undefined)[] = [
  'pending_apply',
  'processing',
];
const userStatusRank = (status: SessionTurnStatus | undefined) =>
  status === 'processing'
    ? 1
    : status === 'handled' ||
        status === 'failed' ||
        status === 'canceled' ||
        status === 'delivery_unknown'
      ? 2
      : 0;

/**
 * Concurrent producers can store one user turn twice. The last copy decides the
 * logical state, matching targeted reads; every eligible copy is kept in step.
 */
function applyUserStatus(
  history: SessionEntry[],
  action: Extract<HistoryAction, { kind: 'user-status' }>
): boolean {
  const copies = history.filter((t) => t.id === action.turnId && t.role === 'user');
  const canonical = copies.at(-1);
  if (!canonical) return action.requeueUndelivered === true;
  const write = (entry: SessionEntry) => {
    entry.status = action.status;
    if (action.status === 'canceled' && action.cancellationReason)
      entry.cancellationReason = action.cancellationReason;
    entry.read = action.status !== 'pending' && action.status !== 'pending_apply';
    if (action.deliveredSteer)
      entry.inputConfig = { ...entry.inputConfig, _lodyDeliveryKind: 'steer' };
  };
  if (action.steerProjection) {
    // A projection records a verdict; it never regresses a terminal or ordinary input.
    if (!STEER_PROJECTABLE_USER_STATUSES.includes(canonical.status)) return false;
    for (const copy of copies)
      if (STEER_PROJECTABLE_USER_STATUSES.includes(copy.status)) write(copy);
    return true;
  }
  if (action.onlyAwaitingStart) {
    if (copies.some((copy) => copy.status !== 'pending' && copy.status !== 'seen')) return false;
    for (const copy of copies) write(copy);
    return true;
  }
  if (action.requeueUndelivered || action.onlyPendingApply) {
    // Requeueing grants execution again: any copy that started or settled vetoes it.
    if (copies.some((copy) => !REQUEUEABLE_USER_STATUSES.includes(copy.status))) return false;
    if (action.onlyPendingApply && canonical.status !== 'pending_apply') return false;
    for (const copy of copies) if (copy.status === 'pending_apply') write(copy);
    return true;
  }
  write(canonical);
  const rank = userStatusRank(action.status);
  for (const copy of copies.slice(0, -1)) if (userStatusRank(copy.status) <= rank) write(copy);
  return true;
}

/** Called on a private writer draft at commit time. */
export function applyHistoryAction(
  history: SessionEntry[],
  action: HistoryAction
): {
  turns: SessionEntry[];
  matched: boolean;
} {
  switch (action.kind) {
    case 'assistant-file-diff': {
      const entry = [...history]
        .reverse()
        .find((t) => t.role === 'assistant' && (!action.turnId || t.id === action.turnId));
      if (!entry) return { turns: history, matched: false };
      if (action.change.kind === 'clear') Reflect.deleteProperty(entry, 'fileDiff');
      else entry.fileDiff = action.change.value;
      return { turns: history, matched: true };
    }

    case 'operation-progress': {
      const turns = planOperationProgress(
        history,
        action.operation,
        action.timestamp,
        action.statuses
      );
      return { turns, matched: turns !== history };
    }
    case 'operation-batch-status': {
      let matched = false;
      const turns = history.map((entry) => {
        if (entry.id !== action.turnId || entry.role !== 'system') return entry;
        const items = entry.items?.map((item) => {
          if (
            item.type !== 'operation_completion_batch' ||
            item.batchId !== action.batchId ||
            item.deliveryStatus === action.status
          )
            return item;
          matched = true;
          return { ...item, deliveryStatus: action.status };
        });
        return items === entry.items ? entry : { ...entry, items };
      });
      return { turns: matched ? turns : history, matched };
    }
    case 'operation-completion': {
      const turns = planOperationCompletion(history, action.operation, action.turn);
      return { turns, matched: turns !== history };
    }
    case 'upsert-goal': {
      let replaced = false;
      for (const entry of history)
        entry.items = entry.items?.flatMap<MessageContent>((item) => {
          if (item.type === 'goal' && item.threadId === action.goal.threadId) {
            replaced = true;
            return [action.goal];
          }
          return item.type === 'goal' && item.status === 'cleared' ? [] : [item];
        });
      if (!replaced) {
        let target =
          history.find((t) => t.id === action.targetTurnId && t.role === 'assistant') ??
          [...history]
            .reverse()
            .find(
              (t) => t.role === 'assistant' && t.finished !== true && typeof t.endedAt !== 'number'
            );
        if (!target) {
          target = action.fallback;
          history.push(target);
        }
        target.items = [...(target.items ?? []), action.goal];
      }
      return { turns: history, matched: true };
    }
    case 'clear-goal': {
      let matched = false;
      for (const entry of history)
        for (const item of entry.items ?? [])
          if (
            item.type === 'goal' &&
            item.threadId === action.threadId &&
            item.status !== 'cleared'
          ) {
            item.status = 'cleared';
            item.updatedAt = action.updatedAt;
            matched = true;
          }
      return { turns: history, matched };
    }
    case 'permission-request': {
      let ownerFound = false;
      let matched = false;
      for (const entry of history) {
        if (!canAttachPermissionToEntry(entry, action.target)) continue;
        entry.items = entry.items?.map((item) => {
          if (item.type !== 'tool_call' || item.toolCallId !== action.request.toolCall.toolCallId)
            return item;
          ownerFound = true;
          matched = true;
          return mergeToolCallWithPermission(item, action.requestId, action.request);
        });
      }
      if (!ownerFound) {
        const targetIndex = findFallbackPermissionTargetIndex(history, action.target);
        const target = targetIndex >= 0 ? history[targetIndex] : undefined;
        if (target) {
          target.items = [
            ...(target.items ?? []),
            buildToolCallFromPermissionRequest(action.requestId, action.request),
          ];
          matched = true;
        }
      }
      return { turns: history, matched };
    }
    case 'assistant-items': {
      const entry = history.find((t) => t.id === action.turnId && t.role === 'assistant');
      if (!entry) return { turns: history, matched: false };
      entry.items =
        action.mode === 'append' ? [...(entry.items ?? []), ...action.items] : action.items;
      return { turns: history, matched: true };
    }
    case 'user-status':
      return { turns: history, matched: applyUserStatus(history, action) };
    case 'finish-assistant': {
      const matched = history.some(
        (t) => t.role === 'assistant' && (!action.turnId || t.id === action.turnId)
      );
      return { turns: markAssistantTurnFinished(history, action), matched };
    }
    case 'assistant-token-usage': {
      const entry = history.find((t) => t.role === 'assistant' && t.id === action.turnId);
      if (!entry) return { turns: history, matched: false };
      entry.tokenUsage = addSessionTurnTokenUsage(
        readSessionTurnTokenUsage(entry.tokenUsage),
        action.add
      );
      return { turns: history, matched: true };
    }
    case 'remove-turn':
      return {
        turns: history.filter((t) => t.id !== action.turnId),
        matched: history.some((t) => t.id === action.turnId),
      };
    case 'upsert-turn': {
      const index = history.findIndex((t) => t.id === action.turn.id);
      if (index >= 0) history[index] = action.turn;
      else {
        const before = action.beforeLastUser
          ? history.map((t) => t.role).lastIndexOf('user')
          : history.findIndex((t) => t.id === action.beforeTurnId);
        history.splice(before >= 0 ? before : history.length, 0, action.turn);
      }
      return { turns: history, matched: true };
    }
    case 'agent-warning': {
      if (
        history.some((t) =>
          t.items?.some(
            (item) =>
              item.type === 'system_notice' &&
              item.name === 'agent_warning' &&
              item.meta?.message === action.message
          )
        )
      )
        return { turns: history, matched: false };
      return { turns: [...history, action.turn], matched: true };
    }
    case 'image-backfilled': {
      let matched = false;
      for (const entry of history)
        for (const item of [...(entry.items ?? []), ...(entry.inputConfig?.inputBlocks ?? [])]) {
          if (
            item.type === 'image' &&
            item.localImageId === action.localImageId &&
            item.machineId === action.machineId &&
            item.storageSessionId === action.image.storageSessionId &&
            item.transport === 'local'
          ) {
            Object.assign(item, action.image);
            matched = true;
          }
        }
      return { turns: history, matched };
    }
    case 'file-backfilled': {
      let matched = false;
      for (const entry of history)
        for (const item of entry.items ?? []) {
          if (item.type === 'file' && item.fileId === action.fileId && item.transport === 'local') {
            item.fileId = action.relayFileId;
            if (action.encryption) item.encryption = action.encryption;
            item.transport = 'r2';
            delete item.machineId;
            matched = true;
          }
        }
      return { turns: history, matched };
    }
    case 'bot-question-asked': {
      let entry: SessionEntry | undefined;
      if (action.turnId) {
        entry = history.find(
          (t) =>
            t.id === action.turnId &&
            t.role === 'assistant' &&
            t.finished !== true &&
            typeof t.endedAt !== 'number'
        );
      } else {
        for (let i = history.length - 1; i >= 0; i -= 1) {
          const candidate = history[i];
          if (
            candidate &&
            candidate.role === 'assistant' &&
            candidate.finished !== true &&
            typeof candidate.endedAt !== 'number'
          ) {
            entry = candidate;
            break;
          }
        }
      }
      if (!entry) return { turns: history, matched: false };
      if (
        (entry.items ?? []).some(
          (item) => item.type === 'bot_question' && item.id === action.question.id
        )
      ) {
        return { turns: history, matched: true };
      }
      entry.items = [
        ...(entry.items ?? []),
        {
          type: 'bot_question',
          id: action.question.id,
          ...(action.body ? { body: action.body } : {}),
          questions: action.question.questions,
          ...(action.question.attachments?.length
            ? { attachments: action.question.attachments }
            : {}),
          createdAt: action.question.createdAt,
        },
      ];
      return { turns: history, matched: true };
    }
    case 'bot-question-settled': {
      const entry = history.find((t) =>
        (t.items ?? []).some(
          (item) => item.type === 'bot_question' && item.id === action.questionId
        )
      );
      if (!entry) return { turns: history, matched: false };
      if (
        (entry.items ?? []).some(
          (item) => item.type === 'bot_question_settled' && item.questionId === action.questionId
        )
      ) {
        return { turns: history, matched: true };
      }
      entry.items = [
        ...(entry.items ?? []),
        {
          type: 'bot_question_settled',
          questionId: action.questionId,
          status: action.status,
          ...(action.answers ? { answers: action.answers } : {}),
          ...(action.note ? { note: action.note } : {}),
          settledAt: action.settledAt,
        },
      ];
      return { turns: history, matched: true };
    }
    case 'bot-output': {
      let entry: SessionEntry | undefined;
      if (action.turnId) {
        entry = history.find(
          (t) =>
            t.id === action.turnId &&
            t.role === 'assistant' &&
            t.finished !== true &&
            typeof t.endedAt !== 'number'
        );
      } else {
        for (let i = history.length - 1; i >= 0; i -= 1) {
          const candidate = history[i];
          if (
            candidate &&
            candidate.role === 'assistant' &&
            candidate.finished !== true &&
            typeof candidate.endedAt !== 'number'
          ) {
            entry = candidate;
            break;
          }
        }
      }
      if (!entry) return { turns: history, matched: false };
      if (action.output.kind === 'message') {
        const replaces = Array.from(
          new Set((action.output.replaces ?? []).map((id) => id.trim()).filter(Boolean))
        );
        if (replaces.length > 0) {
          const knownBotMessageIds = new Set<string>();
          const alreadyReplaced = new Set<string>();
          for (const turn of history) {
            for (const item of turn.items ?? []) {
              if (item.type !== 'bot_message') continue;
              knownBotMessageIds.add(item.id);
              for (const target of item.replaces ?? []) alreadyReplaced.add(target);
            }
          }
          for (const target of replaces) {
            if (target === action.output.id) {
              throw new Error('a message cannot replace itself');
            }
            if (!knownBotMessageIds.has(target)) {
              throw new Error(`unknown replaced message: ${target}`);
            }
            if (alreadyReplaced.has(target)) {
              throw new Error(`message was already replaced: ${target}`);
            }
          }
        }
        entry.items = [
          ...(entry.items ?? []),
          {
            type: 'bot_message',
            id: action.output.id,
            body: action.output.body,
            ...(action.output.images?.length ? { images: action.output.images } : {}),
            ...(action.output.files?.length ? { files: action.output.files } : {}),
            ...(action.output.replyTo ? { replyTo: action.output.replyTo } : {}),
            ...(action.output.linkedSessionIds?.length
              ? { linkedSessionIds: action.output.linkedSessionIds }
              : {}),
            ...(action.output.inboxCardId ? { inboxCardId: action.output.inboxCardId } : {}),
            ...(action.output.inboxItemIds?.length
              ? { inboxItemIds: action.output.inboxItemIds }
              : {}),
            ...(replaces.length > 0 ? { replaces } : {}),
            ...(replaces.length > 0 || action.output.edited ? { edited: true } : {}),
            ...(action.output.card ? { card: action.output.card } : {}),
            createdAt: action.output.createdAt,
          },
        ];
        if (action.output.replyTo?.threadRootId) {
          const nextRoots = mergeThreadRootsScalar(entry.threadRoots, [
            action.output.replyTo.threadRootId,
          ]);
          if (nextRoots) entry.threadRoots = nextRoots;
        }
      } else if (action.output.kind === 'reaction') {
        const emoji = action.output.emoji.trim();
        const targetTurnId = action.output.targetTurnId?.trim() || undefined;
        const withoutSameTarget = (entry.items ?? []).filter(
          (item) =>
            item.type !== 'bot_reaction' ||
            (item.targetTurnId?.trim() || undefined) !== targetTurnId
        );
        entry.items = emoji
          ? [
              ...withoutSameTarget,
              {
                type: 'bot_reaction',
                emoji,
                ...(targetTurnId ? { targetTurnId } : {}),
                createdAt: action.output.createdAt,
              },
            ]
          : withoutSameTarget;
      } else {
        const withoutStatus = (entry.items ?? []).filter((item) => item.type !== 'bot_status');
        const trimmed = action.output.status.trim();
        entry.items = trimmed
          ? [
              ...withoutStatus,
              {
                type: 'bot_status',
                status: trimmed,
                updatedAt: action.output.updatedAt,
              },
            ]
          : withoutStatus;
      }
      return { turns: history, matched: true };
    }
    case 'bot-action-resolved': {
      const entry = history.find(
        (t) => t.id === action.turnId && (t.role === 'assistant' || t.role === 'system')
      );
      if (!entry) return { turns: history, matched: false };
      let matched = false;
      for (const item of entry.items ?? []) {
        if (item.type === 'bot_message' && item.id === action.bubbleId) {
          const current = item.actionResolutions?.[action.actionId];
          if (
            current &&
            current.status === action.resolution.status &&
            current.summary === action.resolution.summary
          ) {
            return { turns: history, matched: true };
          }
          item.actionResolutions = {
            ...(item.actionResolutions ?? {}),
            [action.actionId]: action.resolution,
          };
          matched = true;
          break;
        }
        if (
          item.type === 'system_notice' &&
          item.name === 'bot_trigger_receipt' &&
          item.meta &&
          item.meta.receiptId === action.bubbleId
        ) {
          const current = item.meta.actionResolutions?.[action.actionId];
          if (
            current &&
            current.status === action.resolution.status &&
            current.summary === action.resolution.summary
          ) {
            return { turns: history, matched: true };
          }
          item.meta = {
            ...item.meta,
            actionResolutions: {
              ...(item.meta.actionResolutions ?? {}),
              [action.actionId]: action.resolution,
            },
          };
          matched = true;
          break;
        }
      }
      return { turns: history, matched };
    }
  }
  const unreachable: never = action;
  throw new Error('Unsupported history action', { cause: unreachable });
}

enablePatches();
const actionImmer = new Immer({ autoFreeze: false, useStrictShallowCopy: true });
/** Private write planning; the established mutating action semantics stay shared. */
export function planHistoryAction(
  history: SessionEntry[],
  action: HistoryAction
): {
  turns: SessionEntry[];
  matched: boolean;
  changes: AgentHistoryMutationPath[];
} {
  const owned = structuredClone(action);
  let matched = false,
    patches: Patch[] = [];
  const turns = actionImmer.produce(
    history,
    (draft) => {
      const result = applyHistoryAction(draft as SessionEntry[], owned);
      matched = result.matched;
      if (result.turns === draft) return;
      for (const [index, entry] of result.turns.entries()) {
        const current = draft[index];
        if (!current || current.id !== entry.id) {
          draft[index] = entry;
          continue;
        }
        for (const key of new Set([...Object.keys(current), ...Object.keys(entry)])) {
          if (Reflect.get(current, key) === Reflect.get(entry, key)) continue;
          if (Object.hasOwn(entry, key)) Reflect.set(current, key, Reflect.get(entry, key));
          else Reflect.deleteProperty(current, key);
        }
      }
      draft.length = result.turns.length;
    },
    (recorded) => {
      patches = recorded;
    }
  );
  const changes: AgentHistoryMutationPath[] = [];
  for (const patch of patches) {
    const index = patch.path[0];
    const entry = typeof index === 'number' ? turns[index] : undefined;
    if (entry) changes.push({ turnId: entry.id, path: patch.path.slice(1) });
  }
  return { turns, matched, changes };
}
