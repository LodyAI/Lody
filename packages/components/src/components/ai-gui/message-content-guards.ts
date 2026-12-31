import { displayItemHints } from '@lody/shared';
import { SessionLocalAttachmentSchema } from '@lody/shared/message-schemas';
import {
  LOCAL_WORKTREE_BASE_WARNING_SOURCES,
  SESSION_IMAGE_MAX_COUNT,
  type LocalWorktreeBaseWarningSource,
  type MessageContent,
} from '@lody/shared';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const readStringLike = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return null;
  const toString = (value as { toString?: unknown }).toString;
  if (typeof toString !== 'function' || toString === Object.prototype.toString) {
    return null;
  }
  const text = toString.call(value);
  return typeof text === 'string' && text !== '[object Object]' ? text : null;
};

const LOCAL_WORKTREE_BASE_WARNING_SOURCE_VALUES = new Set<string>(
  Object.values(LOCAL_WORKTREE_BASE_WARNING_SOURCES)
);

export type LocalWorktreeBaseWarningMeta = {
  source: LocalWorktreeBaseWarningSource;
  message: string;
  branch?: string;
};

/**
 * Reads the `agent_warning` meta that records how a fresh local worktree picked its
 * base. Those notices render as the conversation's origin line, so both the stream
 * projection and the notice row need the same recognition rule.
 */
export function readLocalWorktreeBaseWarningMeta(
  meta: unknown
): LocalWorktreeBaseWarningMeta | null {
  if (!isRecord(meta)) return null;
  const source = meta.source;
  if (typeof source !== 'string' || !LOCAL_WORKTREE_BASE_WARNING_SOURCE_VALUES.has(source)) {
    return null;
  }
  const message = readStringLike(meta.message) ?? '';
  const branch = readStringLike(meta.branch);
  return {
    source: source as LocalWorktreeBaseWarningSource,
    message,
    ...(branch ? { branch } : {}),
  };
}

const normalizeProposedPlanContent = (
  value: Record<string, unknown>
): Extract<MessageContent, { type: 'proposed_plan' }> | null => {
  if (value.type !== 'proposed_plan') return null;
  const turnId = readStringLike(value.turnId);
  const markdown = readStringLike(value.markdown);
  const status = readStringLike(value.status);
  if (!turnId || markdown === null || !status || typeof value.isLatest !== 'boolean') {
    return null;
  }
  if (status !== 'delta' && status !== 'completed' && status !== 'cleared') {
    return null;
  }
  return {
    type: 'proposed_plan',
    turnId,
    markdown,
    status,
    isLatest: value.isLatest,
  };
};

const isWorktreeScriptStep = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.command === 'string' &&
  (value.status === 'in_progress' || value.status === 'completed' || value.status === 'failed') &&
  typeof value.output === 'string';

const isLodyError = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value.code === 'string' &&
  typeof value.message === 'string' &&
  typeof value.retryable === 'boolean';

const isOperationItem = (value: unknown): boolean => {
  if (!isRecord(value) || typeof value.status !== 'string') return false;
  const targetValid =
    value.target === undefined ||
    (isRecord(value.target) &&
      typeof value.target.sessionId === 'string' &&
      typeof value.target.userTurnId === 'string');
  if (!targetValid) return false;
  if (value.status === 'active') {
    return value.target !== undefined && typeof value.inputDurable === 'boolean';
  }
  if (value.status === 'succeeded') {
    if (value.target === undefined) return false;
    if (value.standalone === true) {
      return value.assistantTurnId === undefined && value.output === undefined;
    }
    return value.standalone === undefined && typeof value.assistantTurnId === 'string';
  }
  if (value.status === 'failed') return isLodyError(value.error);
  return value.status === 'cancelled';
};

const isOperationResult = (value: unknown): boolean =>
  isRecord(value) && Array.isArray(value.items) && value.items.every(isOperationItem);

const isOperationCompletion = (value: unknown): boolean => {
  if (!isRecord(value)) return false;
  if (value.type === 'result') return isOperationResult(value.value);
  if (value.type === 'error') return isLodyError(value.error);
  return (
    value.type === 'cancelled' && (value.partial === undefined || isOperationResult(value.partial))
  );
};

export const isMessageContent = (value: unknown): value is MessageContent => {
  if (!isRecord(value)) return false;
  const type = value.type;
  if (typeof type !== 'string') return false;

  switch (type) {
    case 'text':
    case 'thought':
      return displayItemHints(value)?.proseLength !== undefined || typeof value.text === 'string';
    case 'image':
      return (
        typeof value.imageId === 'string' &&
        typeof value.mimeType === 'string' &&
        typeof value.sizeBytes === 'number'
      );
    case 'image_group':
      return (
        Array.isArray(value.images) &&
        value.images.length > 0 &&
        value.images.length <= SESSION_IMAGE_MAX_COUNT &&
        value.images.every(
          (item) =>
            isRecord(item) &&
            typeof item.imageId === 'string' &&
            typeof item.mimeType === 'string' &&
            typeof item.sizeBytes === 'number'
        )
      );
    case 'local_attachment':
      return SessionLocalAttachmentSchema.safeParse(value).success;
    case 'file':
      return (
        typeof value.fileId === 'string' &&
        typeof value.fileName === 'string' &&
        typeof value.mimeType === 'string' &&
        typeof value.sizeBytes === 'number' &&
        typeof value.sha256 === 'string' &&
        typeof value.textPreview === 'boolean' &&
        (value.transport === 'r2' || value.transport === 'local') &&
        typeof value.uploadedAt === 'number'
      );
    case 'plan':
      return Array.isArray(value.entries);
    case 'proposed_plan':
      return (
        typeof value.turnId === 'string' &&
        (displayItemHints(value)?.proseLength !== undefined ||
          typeof value.markdown === 'string') &&
        typeof value.status === 'string' &&
        typeof value.isLatest === 'boolean'
      );
    case 'goal':
      return (
        typeof value.threadId === 'string' &&
        typeof value.objective === 'string' &&
        typeof value.status === 'string' &&
        (value.tokensUsed === undefined || typeof value.tokensUsed === 'number') &&
        (value.timeUsedSeconds === undefined || typeof value.timeUsedSeconds === 'number') &&
        (value.createdAt === undefined || typeof value.createdAt === 'number') &&
        (value.updatedAt === undefined || typeof value.updatedAt === 'number')
      );
    case 'tool_call':
      return typeof value.toolCallId === 'string' && typeof value.status === 'string';
    case 'subagent_task':
      return typeof value.taskId === 'string' && typeof value.status === 'string';
    case 'available_commands':
      return Array.isArray(value.commands);
    case 'system_notice':
      return typeof value.name === 'string';
    case 'operation_progress':
      return (
        typeof value.operationId === 'string' &&
        (value.operationKind === 'session_create' ||
          value.operationKind === 'session_create_many' ||
          value.operationKind === 'session_chat' ||
          value.operationKind === 'session_chat_many') &&
        Array.isArray(value.items) &&
        value.items.every(
          (item) =>
            isRecord(item) &&
            isRecord(item.target) &&
            typeof item.target.sessionId === 'string' &&
            typeof item.target.userTurnId === 'string' &&
            (item.label === undefined || typeof item.label === 'string') &&
            typeof item.status === 'string' &&
            ['created', 'running', 'succeeded', 'failed', 'cancelled'].includes(item.status)
        )
      );
    case 'operation_completion_batch':
      return (
        typeof value.batchId === 'string' &&
        typeof value.memberCount === 'number' &&
        value.memberCount > 0 &&
        (value.members === undefined ||
          (Array.isArray(value.members) &&
            value.members.every(
              (member) =>
                isRecord(member) &&
                member.type === 'operation_completion' &&
                isOperationCompletion(member.completion)
            )))
      );
    case 'operation_completion':
      return (
        typeof value.deliveryId === 'string' &&
        typeof value.operationId === 'string' &&
        typeof value.operationKind === 'string' &&
        isOperationCompletion(value.completion)
      );
    case 'worktree_script':
      return (
        (value.phase === 'setup' || value.phase === 'cleanup') &&
        (value.status === 'in_progress' ||
          value.status === 'completed' ||
          value.status === 'failed') &&
        Array.isArray(value.steps) &&
        value.steps.every(isWorktreeScriptStep)
      );
    case 'comment_reference':
      return (
        (value.source === 'lody' || value.source === 'github') &&
        typeof value.path === 'string' &&
        typeof value.lineNumber === 'number' &&
        (value.side === 'additions' || value.side === 'deletions') &&
        typeof value.commentBody === 'string' &&
        typeof value.authorName === 'string'
      );
    case 'visual_annotation_reference':
      return (
        value.source === 'visual_annotation' &&
        typeof value.commentId === 'string' &&
        typeof value.body === 'string' &&
        isRecord(value.anchor)
      );
    case 'bot_message':
      return (
        typeof value.id === 'string' &&
        value.id.length > 0 &&
        typeof value.body === 'string' &&
        (value.images === undefined || Array.isArray(value.images)) &&
        (value.files === undefined || Array.isArray(value.files)) &&
        (value.replyTo === undefined || isRecord(value.replyTo)) &&
        (value.linkedSessionIds === undefined || Array.isArray(value.linkedSessionIds)) &&
        (value.inboxCardId === undefined || typeof value.inboxCardId === 'string') &&
        (value.inboxItemIds === undefined || Array.isArray(value.inboxItemIds)) &&
        (value.replaces === undefined || Array.isArray(value.replaces)) &&
        (value.edited === undefined || typeof value.edited === 'boolean') &&
        (value.card === undefined || isRecord(value.card)) &&
        (value.actionResolutions === undefined || isRecord(value.actionResolutions)) &&
        (value.createdAt === undefined || typeof value.createdAt === 'number')
      );
    case 'bot_question':
      return (
        typeof value.id === 'string' &&
        value.id.length > 0 &&
        Array.isArray(value.questions) &&
        (value.body === undefined || typeof value.body === 'string') &&
        (value.attachments === undefined || Array.isArray(value.attachments)) &&
        (value.createdAt === undefined || typeof value.createdAt === 'number')
      );
    case 'bot_question_settled':
      return (
        typeof value.questionId === 'string' &&
        value.questionId.length > 0 &&
        (value.status === 'answered' ||
          value.status === 'skipped' ||
          value.status === 'withdrawn') &&
        typeof value.settledAt === 'number' &&
        (value.answers === undefined || isRecord(value.answers)) &&
        (value.note === undefined || typeof value.note === 'string')
      );
    case 'bot_status':
      return (
        typeof value.status === 'string' &&
        (value.updatedAt === undefined || typeof value.updatedAt === 'number')
      );
    case 'bot_reaction':
      return (
        typeof value.emoji === 'string' &&
        value.emoji.trim().length > 0 &&
        (value.targetTurnId === undefined || typeof value.targetTurnId === 'string') &&
        (value.createdAt === undefined || typeof value.createdAt === 'number')
      );
    default:
      return false;
  }
};

export const normalizeMessageContent = (value: unknown): MessageContent | null => {
  if (isMessageContent(value)) return value;
  if (!isRecord(value)) return null;
  return normalizeProposedPlanContent(value);
};

/**
 * Whether a history item renders as a row in the system-message group.
 *
 * Four item types render as system rows. Agent task proposals are dropped
 * entirely: the Tasks product is gone, so a leftover notice must not fall
 * through to the generic renderer.
 *
 * Kept here, named and pure, because the call site expresses it as a filter
 * predicate where a mis-inverted boolean would silently stop rendering
 * worktree-script and operation-completion notices for every user — a failure
 * nothing else would catch.
 */
export const shouldRenderSystemRowItem = <T extends { type: string }>(
  item: T
): item is Extract<
  T,
  {
    type:
      | 'system_notice'
      | 'worktree_script'
      | 'operation_completion'
      | 'operation_completion_batch'
      | 'operation_progress';
  }
> => {
  if (item.type === 'system_notice' && 'name' in item && item.name === 'task_proposal') {
    return false;
  }
  return (
    item.type === 'system_notice' ||
    item.type === 'worktree_script' ||
    item.type === 'operation_completion_batch' ||
    item.type === 'operation_completion' ||
    item.type === 'operation_progress'
  );
};

/**
 * Operation rows paint bordered cards (reply cards, created Sessions, the
 * batch result list) rather than prose, so the row takes surface spacing
 * instead of the plain message pad.
 */
export const isOperationSurfaceItem = <T extends { type: string }>(item: T): boolean =>
  item.type === 'operation_completion' ||
  item.type === 'operation_completion_batch' ||
  item.type === 'operation_progress';
