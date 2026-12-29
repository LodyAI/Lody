import type {
  LodyError,
  LodyOperationOutputAttachment,
  LodyOperationOutputPreview,
  MachineId,
  MessageContent,
  SessionFilePayload,
  SessionHistoryInput,
  SessionImagePayload,
  SessionMeta,
  StoredLodyOperation,
} from '@lody/shared';
import {
  LODY_MAX_CHAIN_DEPTH,
  LODY_OPERATION_OUTPUT_MAX_ATTACHMENTS,
  describeChatFailure,
  readChatFailureNotice,
} from '@lody/shared';
import {
  getOperationProgressTargetKey,
  type OperationProgressStatusByTarget,
} from '@lody/shared/session-data';
import type { DepthLimitedIntent } from './inbox/model';
import { previewOutput, type OutputContinuation } from './output-preview';
const TARGET_OUTPUT_PREVIEW_MAX_TOKENS = 8_000;
const TARGET_OUTPUT_PREVIEW_MAX_BYTES = 48 * 1024;

const toOutputImageAttachment = (image: SessionImagePayload): LodyOperationOutputAttachment => ({
  kind: 'image',
  ref: `image:${image.imageId}`,
  ...(image.fileName ? { fileName: image.fileName } : {}),
  mimeType: image.mimeType,
  ...(typeof image.sizeBytes === 'number' ? { sizeBytes: image.sizeBytes } : {}),
  ...(typeof image.width === 'number' && image.width > 0 ? { width: image.width } : {}),
  ...(typeof image.height === 'number' && image.height > 0 ? { height: image.height } : {}),
});

const toOutputFileAttachment = (file: SessionFilePayload): LodyOperationOutputAttachment => ({
  kind: 'file',
  ref: `file:${file.fileId}`,
  ...(file.fileName ? { fileName: file.fileName } : {}),
  mimeType: file.mimeType,
  ...(typeof file.sizeBytes === 'number' ? { sizeBytes: file.sizeBytes } : {}),
});

export type MessageAttachmentPayload =
  | { readonly kind: 'image'; readonly payload: SessionImagePayload }
  | { readonly kind: 'file'; readonly payload: SessionFilePayload };

/** Collects raw image and file payloads from turn items (`image`, `image_group`, `file`, `bot_message`). */
export const collectMessageAttachmentPayloads = (
  items: readonly unknown[]
): MessageAttachmentPayload[] => {
  const out: MessageAttachmentPayload[] = [];
  for (const rawItem of items) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as MessageContent;
    if (item.type === 'image') {
      out.push({ kind: 'image', payload: item });
    } else if (item.type === 'image_group') {
      for (const image of item.images) out.push({ kind: 'image', payload: image });
    } else if (item.type === 'file') {
      out.push({ kind: 'file', payload: item });
    } else if (item.type === 'bot_message') {
      for (const image of item.images ?? []) out.push({ kind: 'image', payload: image });
      for (const file of item.files ?? []) out.push({ kind: 'file', payload: file });
    }
  }
  return out;
};

const assistantOutputAttachments = (
  items: readonly MessageContent[]
): LodyOperationOutputAttachment[] => {
  const attachments: LodyOperationOutputAttachment[] = [];
  const seen = new Set<string>();
  for (const entry of collectMessageAttachmentPayloads(items)) {
    if (attachments.length >= LODY_OPERATION_OUTPUT_MAX_ATTACHMENTS) break;
    const attachment =
      entry.kind === 'image'
        ? toOutputImageAttachment(entry.payload)
        : toOutputFileAttachment(entry.payload);
    if (seen.has(attachment.ref)) continue;
    seen.add(attachment.ref);
    attachments.push(attachment);
  }
  return attachments;
};

/**
 * The assistant output an Operation previews: every visible text item (including
 * coordinator bubbles), joined. A `lody_session_history` read by turnId pages
 * this same text, so preview offsets apply.
 */
export const assistantOutputText = (assistant: {
  readonly items?: readonly unknown[];
}): string | undefined => {
  const parts: string[] = [];
  for (const item of assistant.items ?? []) {
    if (typeof item !== 'object' || item === null) continue;
    const record = item as {
      type?: unknown;
      text?: unknown;
      body?: unknown;
      card?: { title?: unknown; summary?: unknown };
    };
    if (record.type === 'text' && typeof record.text === 'string' && record.text.length > 0) {
      parts.push(record.text);
    } else if (record.type === 'bot_message') {
      if (typeof record.body === 'string' && record.body.length > 0) {
        parts.push(record.body);
      } else if (record.card) {
        const cardParts = [
          typeof record.card.title === 'string' ? record.card.title.trim() : '',
          typeof record.card.summary === 'string' ? record.card.summary.trim() : '',
        ].filter(Boolean);
        if (cardParts.length > 0) {
          parts.push(cardParts.join('\n'));
        }
      }
    }
  }
  const text = parts.join('\n\n');
  return text.length > 0 ? text : undefined;
};

export const assistantOutputPreview = (
  assistant: Pick<SessionHistoryInput, 'items'>,
  continuation: OutputContinuation
): LodyOperationOutputPreview | undefined => {
  const items = assistant.items ?? [];
  const text = assistantOutputText(assistant);
  const attachments = assistantOutputAttachments(items);
  if (text === undefined && attachments.length === 0) return undefined;
  const preview =
    text !== undefined
      ? previewOutput(
          text,
          {
            maxTokens: TARGET_OUTPUT_PREVIEW_MAX_TOKENS,
            maxBytes: TARGET_OUTPUT_PREVIEW_MAX_BYTES,
          },
          continuation
        )
      : { text: '' };
  return attachments.length > 0 ? { ...preview, attachments } : preview;
};

const failureReferenceMs = (output: readonly SessionHistoryInput[], fallbackMs: number): number => {
  const notice = readChatFailureNotice(output);
  if (!notice) return fallbackMs;
  const parsed = notice.at ? Date.parse(notice.at) : Number.NaN;
  if (Number.isFinite(parsed)) return parsed;
  // The notice normally carries its own timestamp. A malformed one degrades to
  // the coordinator clock, never a clock read inside this native model.
  for (let index = output.length - 1; index >= 0; index -= 1) {
    const turnAt = Date.parse(output[index]?.timestamp ?? '');
    if (Number.isFinite(turnAt)) return turnAt;
  }
  return fallbackMs;
};

/**
 * Explains a failed target from the durable `chat_failed` notice recorded after
 * its user turn. The reason and redacted provider text remain in the message for
 * plain-text consumers; readers that validate the strict Operation schema get
 * the normalized cause and quota reset as structured fields. Without a notice
 * the generic text stands; a cause is never guessed.
 */
export const targetFailureError = (
  output: readonly SessionHistoryInput[],
  assistantTurnId?: string,
  referenceMs = 0
): LodyError => {
  const notice = readChatFailureNotice(output);
  if (!notice)
    return {
      code: 'TARGET_FAILED',
      message: 'Target Turn failed.',
      retryable: false,
      reason: 'unknown',
    };
  const failure = describeChatFailure(notice, failureReferenceMs(output, referenceMs));
  const detail = failure.detail ? `: ${failure.detail}` : '';
  return {
    code: 'TARGET_FAILED',
    message: `Target Turn failed (${notice.reason ?? 'unknown'})${detail}`,
    retryable: failure.retryable,
    reason: failure.reason,
    ...(failure.detail ? { detail: failure.detail } : {}),
    ...(failure.resetAt ? { resetAt: failure.resetAt } : {}),
    ...(assistantTurnId ? { assistantTurnId } : {}),
  };
};

export const targetFailureMessage = (
  output: readonly SessionHistoryInput[],
  referenceMs = 0
): string => targetFailureError(output, undefined, referenceMs).message;

export const isTerminalAssistantEntry = (entry: SessionHistoryInput): boolean =>
  entry.role === 'assistant' && (entry.finished === true || typeof entry.endedAt === 'number');
/** Bounds a handoff walk so a malformed steer ledger cannot loop reconciliation. */
export const MAX_STEER_HANDOFF_HOPS = 16;

/**
 * The steered input that took over an assistant turn's work. An applied steer
 * seals the running assistant turn and continues the same work under the steered
 * input, so a delegated target completes with that successor's final reply.
 */
export const findSteerSuccessor = (
  meta: Pick<SessionMeta, 'steerOperationLedger'>,
  assistantTurnId: string
): string | undefined =>
  Object.values(meta.steerOperationLedger ?? {}).find(
    (record) => record.expectedTurnId === assistantTurnId && record.delivery === 'applied'
  )?.userTurnId;

export function progressIsSettled(
  operation: StoredLodyOperation,
  row: SessionHistoryInput | undefined,
  observed: OperationProgressStatusByTarget
): boolean {
  const content = row?.items?.find((item) => item.type === 'operation_progress');
  const published = new Map(
    (content?.items ?? []).map((item) => [getOperationProgressTargetKey(item.target), item.status])
  );
  const expected = new Map(observed);
  const standaloneKeys = new Set<string>();
  for (const item of operation.items) {
    if (!('target' in item) || !item.target) continue;
    const key = getOperationProgressTargetKey(item.target);
    if (expected.has(key)) continue;
    if (item.status === 'succeeded' && item.standalone === true) {
      standaloneKeys.add(key);
      expected.set(key, 'created');
    } else if (
      item.status === 'succeeded' ||
      item.status === 'cancelled' ||
      (item.status === 'failed' &&
        (item.error.code === 'TARGET_FAILED' || item.error.code === 'STEER_DELIVERY_UNKNOWN'))
    ) {
      if (item.status === 'succeeded' || published.has(key)) expected.set(key, item.status);
    } else if (item.status === 'active' && item.inputDurable) expected.set(key, 'created');
  }
  // Previously published targets stay owned even when metadata is temporarily absent.
  if (published.size !== expected.size) return false;
  return [...expected].every(([key, status]) =>
    standaloneKeys.has(key)
      ? published.has(key)
      : status !== 'created' && status !== 'running' && published.get(key) === status
  );
}

function readCreateOperationItemCommand(
  operation: Pick<StoredLodyOperation, 'kind' | 'canonicalCommand'>,
  index: number
): Record<string, unknown> | undefined {
  if (operation.kind !== 'session_create' && operation.kind !== 'session_create_many') {
    return undefined;
  }
  const root = operation.canonicalCommand;
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return undefined;
  }
  const rootRecord = root as Record<string, unknown>;
  const selected =
    operation.kind === 'session_create_many'
      ? Array.isArray(rootRecord.items)
        ? rootRecord.items[index]
        : undefined
      : rootRecord;
  return selected && typeof selected === 'object' && !Array.isArray(selected)
    ? (selected as Record<string, unknown>)
    : undefined;
}

export function isStandaloneCreateOperationItem(
  operation: Pick<StoredLodyOperation, 'kind' | 'canonicalCommand'>,
  index: number
): boolean {
  return readCreateOperationItemCommand(operation, index)?.standalone === true;
}

export function resolveOperationTargetMachineId(args: {
  operation: Pick<StoredLodyOperation, 'kind' | 'canonicalCommand'>;
  index: number;
  targetMeta?: Pick<SessionMeta, 'machineId'>;
  requesterMeta?: Pick<SessionMeta, 'machineId'>;
}): MachineId | undefined {
  if (args.targetMeta?.machineId) return args.targetMeta.machineId;
  if (args.operation.kind !== 'session_create' && args.operation.kind !== 'session_create_many') {
    return undefined;
  }
  const command = readCreateOperationItemCommand(args.operation, args.index);
  if (!command) {
    return args.requesterMeta?.machineId;
  }
  if (typeof command.machineId === 'string' && command.machineId.length > 0) {
    return command.machineId as MachineId;
  }
  if (typeof command.agentRoleMachineId === 'string' && command.agentRoleMachineId.length > 0) {
    return command.agentRoleMachineId as MachineId;
  }
  if (typeof command.agentRoleId === 'string' && command.agentRoleId.length > 0) {
    return undefined;
  }
  return args.requesterMeta?.machineId;
}

export const buildChainDepthNotice = (notice: {
  id: string;
  source: 'delegationChainResultsHeld' | 'delegationChainDispatchRejected';
  message: string;
  timestamp: string;
}): SessionHistoryInput => ({
  id: notice.id,
  role: 'system',
  timestamp: notice.timestamp,
  fileDiff: [],
  items: [
    {
      type: 'system_notice',
      name: 'agent_warning',
      meta: { source: notice.source, message: notice.message },
    },
  ],
});

export const buildHeldResultsNotice = (
  { intentId, pendingResults }: DepthLimitedIntent,
  timestamp: string
): SessionHistoryInput =>
  buildChainDepthNotice({
    id: `chain-depth-limit:${intentId}`,
    source: 'delegationChainResultsHeld',
    timestamp,
    message: `The delegation chain reached its limit of ${LODY_MAX_CHAIN_DEPTH} hops, so ${pendingResults} delegated ${pendingResults === 1 ? 'result was' : 'results were'} not handed to the agent automatically. ${pendingResults === 1 ? 'It' : 'They'} will be included with your next message.`,
  });
