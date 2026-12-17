import { z } from 'zod';
import type { BotId, SessionId } from './ids';

export const BOT_COLLAB_REQUEST_VERSION = 1 as const;
export const BOT_COLLAB_REQUEST_ID_MAX_CHARS = 128;
export const BOT_COLLAB_REQUEST_NAME_MAX_CHARS = 160;
export const BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS = 8_000;
export const BOT_COLLAB_REQUEST_REPLY_MAX_CHARS = 16_000;
export const BOT_COLLAB_REQUEST_REASON_MAX_CHARS = 500;
export const BOT_COLLAB_REQUEST_ERROR_MAX_CHARS = 500;

/** Max settled requests kept per target Bot in Workspace Flock so the catalog stays bounded. */
export const BOT_COLLAB_REQUEST_RETENTION_LIMIT = 50;

export const BOT_COLLAB_REQUEST_STATUSES = [
  'pending',
  'running',
  'draft_ready',
  'completed',
  'rejected',
  'failed',
  'cancelled',
] as const;

export type BotCollabRequestStatus = (typeof BOT_COLLAB_REQUEST_STATUSES)[number];

/**
 * Cross-member Bot collaboration request stored in Workspace Flock
 * (`['botRequest', toBotId, requestId]`).
 *
 * Security invariants:
 * - While `status === 'pending'`, the target Bot's owner model is NEVER woken and
 *   no owner data is read.
 * - When `reviewBeforeSend` is true, the generated draft text stays private to the
 *   owner's isolated execution session until the owner confirms sending (`send_draft`),
 *   at which point `replyText` is published and `status` becomes `'completed'`.
 */
export type BotCollabRequestDoc = {
  readonly v: 1;
  readonly id: string;
  readonly toBotId: BotId;
  readonly toOwnerUserId: string;
  readonly toBotName: string;
  readonly toOwnerName?: string;
  readonly fromUserId: string;
  readonly fromUserName?: string;
  readonly fromSessionId: SessionId;
  readonly fromBotId?: BotId;
  readonly prompt: string;
  readonly status: BotCollabRequestStatus;
  readonly reviewBeforeSend?: boolean;
  /**
   * When true, the requester's Primary Bot daemon automatically enqueues one
   * idempotent factual wake turn on `fromSessionId` once the request settles
   * (`completed`, `rejected`, or `failed`). Set for agent-initiated
   * `lody_bot_request(action: "send")`; omitted for direct user `@` mentions.
   */
  readonly wakeOnSettle?: boolean;
  /** Isolated one-shot execution session ID on the owner's machine (never owner's private chat). */
  readonly executionSessionId?: SessionId;
  /** Final owner-approved reply returned to the requester. */
  readonly replyText?: string;
  readonly rejectionReason?: string;
  readonly error?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly decidedAt?: number;
  readonly completedAt?: number;
};

export type BotCollabRequestAction =
  | {
      readonly kind: 'approve';
      readonly toBotId: BotId;
      readonly requestId: string;
      readonly reviewBeforeSend?: boolean;
    }
  | {
      readonly kind: 'reject';
      readonly toBotId: BotId;
      readonly requestId: string;
      readonly reason?: string;
    }
  | {
      readonly kind: 'read_draft';
      readonly toBotId: BotId;
      readonly requestId: string;
    }
  | {
      readonly kind: 'send_draft';
      readonly toBotId: BotId;
      readonly requestId: string;
      readonly replyText: string;
    }
  | {
      readonly kind: 'cancel_draft';
      readonly toBotId: BotId;
      readonly requestId: string;
      readonly reason?: string;
    };

const BotIdFieldSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .transform((value) => value as BotId);

export const BotCollabRequestActionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('approve'),
      toBotId: BotIdFieldSchema,
      requestId: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_ID_MAX_CHARS),
      reviewBeforeSend: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reject'),
      toBotId: BotIdFieldSchema,
      requestId: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_ID_MAX_CHARS),
      reason: z.string().max(BOT_COLLAB_REQUEST_REASON_MAX_CHARS).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('read_draft'),
      toBotId: BotIdFieldSchema,
      requestId: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_ID_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      kind: z.literal('send_draft'),
      toBotId: BotIdFieldSchema,
      requestId: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_ID_MAX_CHARS),
      replyText: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_REPLY_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      kind: z.literal('cancel_draft'),
      toBotId: BotIdFieldSchema,
      requestId: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_ID_MAX_CHARS),
      reason: z.string().max(BOT_COLLAB_REQUEST_REASON_MAX_CHARS).optional(),
    })
    .strict(),
]);

const VALID_STATUSES = new Set<string>(BOT_COLLAB_REQUEST_STATUSES);

const normalizeBounded = (raw: unknown, maxChars: number): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars).trimEnd() : trimmed;
};

const normalizeTimestamp = (raw: unknown, fallback?: number): number | undefined => {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  return fallback;
};

export const isTerminalBotCollabRequestStatus = (status: BotCollabRequestStatus): boolean =>
  status === 'completed' || status === 'rejected' || status === 'failed' || status === 'cancelled';

export const normalizeBotCollabRequestId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > BOT_COLLAB_REQUEST_ID_MAX_CHARS) return undefined;
  return trimmed;
};

export const normalizeBotCollabRequestDoc = (
  raw: unknown,
  fallbackId?: string
): BotCollabRequestDoc | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.v !== BOT_COLLAB_REQUEST_VERSION) return undefined;

  const id = normalizeBotCollabRequestId(r.id ?? fallbackId);
  const toBotId = normalizeBounded(r.toBotId, 200);
  const toOwnerUserId = normalizeBounded(r.toOwnerUserId, 200);
  const toBotName = normalizeBounded(r.toBotName, BOT_COLLAB_REQUEST_NAME_MAX_CHARS);
  const fromUserId = normalizeBounded(r.fromUserId, 200);
  const fromSessionId = normalizeBounded(r.fromSessionId, 200);
  const prompt = normalizeBounded(r.prompt, BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS);
  const status =
    typeof r.status === 'string' && VALID_STATUSES.has(r.status)
      ? (r.status as BotCollabRequestStatus)
      : undefined;

  if (
    !id ||
    !toBotId ||
    !toOwnerUserId ||
    !toBotName ||
    !fromUserId ||
    !fromSessionId ||
    !prompt ||
    !status
  ) {
    return undefined;
  }

  const toOwnerName = normalizeBounded(r.toOwnerName, BOT_COLLAB_REQUEST_NAME_MAX_CHARS);
  const fromUserName = normalizeBounded(r.fromUserName, BOT_COLLAB_REQUEST_NAME_MAX_CHARS);
  const fromBotId = normalizeBounded(r.fromBotId, 200);
  const executionSessionId = normalizeBounded(r.executionSessionId, 200);
  const replyText = normalizeBounded(r.replyText, BOT_COLLAB_REQUEST_REPLY_MAX_CHARS);
  const rejectionReason = normalizeBounded(r.rejectionReason, BOT_COLLAB_REQUEST_REASON_MAX_CHARS);
  const error = normalizeBounded(r.error, BOT_COLLAB_REQUEST_ERROR_MAX_CHARS);
  const createdAt = normalizeTimestamp(r.createdAt, 0) ?? 0;
  const updatedAt = normalizeTimestamp(r.updatedAt, createdAt) ?? createdAt;
  const decidedAt = normalizeTimestamp(r.decidedAt);
  const completedAt = normalizeTimestamp(r.completedAt);

  return {
    v: 1,
    id,
    toBotId: toBotId as BotId,
    toOwnerUserId,
    toBotName,
    ...(toOwnerName ? { toOwnerName } : {}),
    fromUserId,
    ...(fromUserName ? { fromUserName } : {}),
    fromSessionId: fromSessionId as SessionId,
    ...(fromBotId ? { fromBotId: fromBotId as BotId } : {}),
    prompt,
    status,
    ...(r.reviewBeforeSend === true ? { reviewBeforeSend: true } : {}),
    ...(r.wakeOnSettle === true ? { wakeOnSettle: true } : {}),
    ...(executionSessionId ? { executionSessionId: executionSessionId as SessionId } : {}),
    ...(replyText ? { replyText } : {}),
    ...(rejectionReason ? { rejectionReason } : {}),
    ...(error ? { error } : {}),
    createdAt,
    updatedAt,
    ...(decidedAt !== undefined ? { decidedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
  };
};

export const serializeBotCollabRequestRow = (doc: BotCollabRequestDoc): BotCollabRequestDoc => {
  const normalized = normalizeBotCollabRequestDoc(doc, doc.id);
  if (!normalized) {
    throw new Error(`Invalid BotCollabRequestDoc: ${String((doc as { id?: unknown })?.id ?? '')}`);
  }
  return normalized;
};

/**
 * Selects the oldest settled collaboration requests exceeding `maxRetained`
 * for pruning from Workspace Flock. Active (`pending`, `running`, `draft_ready`)
 * requests are never pruned.
 */
export const selectPrunableCollabRequestIds = (
  requests: Readonly<Record<string, BotCollabRequestDoc>>,
  maxRetained: number = BOT_COLLAB_REQUEST_RETENTION_LIMIT
): string[] => {
  const settled = Object.values(requests)
    .filter((item) => isTerminalBotCollabRequestStatus(item.status))
    .sort((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id));
  const limit = Math.max(0, Math.floor(maxRetained));
  if (settled.length <= limit) return [];
  return settled.slice(limit).map((item) => item.id);
};

export type BotCollabResultWakeStatus = 'completed' | 'rejected' | 'failed';

export type BotCollabResultWakePayload = {
  readonly requestId: string;
  readonly toBotId: BotId;
  readonly toBotName: string;
  readonly toOwnerUserId: string;
  readonly toOwnerName?: string;
  readonly status: BotCollabResultWakeStatus;
  readonly prompt: string;
  readonly replyText?: string;
  readonly rejectionReason?: string;
  readonly error?: string;
};

export type ParsedBotCollabResultWake = {
  readonly requestId: string;
  readonly toBotId: BotId;
  readonly toBotName?: string;
  readonly toOwnerUserId?: string;
  readonly toOwnerName?: string;
  readonly status: BotCollabResultWakeStatus;
};

const COLLAB_RESULT_WAKE_OPEN = '<bot_collab_result_wake>';
const COLLAB_RESULT_WAKE_CLOSE = '</bot_collab_result_wake>';
const VALID_WAKE_STATUSES = new Set<string>(['completed', 'rejected', 'failed']);
const COLLAB_WAKE_TAG_RE =
  /<(\/?)(bot_collab_result_wake|original_prompt|colleague_reply|rejection_reason|error)\b/gi;

const sanitizeWakeHeaderLine = (value: string | undefined, maxLen: number): string | undefined => {
  const collapsed = value?.replace(/[<>]/g, '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen - 1)}…` : collapsed;
};

const escapeWakeSectionBody = (value: string): string =>
  value.replace(COLLAB_WAKE_TAG_RE, '&lt;$1$2');

/**
 * Formats a strictly factual synthetic wake message delivered to the requester's
 * Primary Bot once an agent-initiated colleague collaboration request settles.
 * Hidden from the human chat stream via `parseBotCollabResultWakePrompt`.
 */
export function buildBotCollabResultWakePrompt(payload: BotCollabResultWakePayload): string {
  const toBotName = sanitizeWakeHeaderLine(payload.toBotName, BOT_COLLAB_REQUEST_NAME_MAX_CHARS);
  const toOwnerName = sanitizeWakeHeaderLine(
    payload.toOwnerName,
    BOT_COLLAB_REQUEST_NAME_MAX_CHARS
  );
  const lines = [
    COLLAB_RESULT_WAKE_OPEN,
    `request_id: ${payload.requestId}`,
    `to_bot_id: ${payload.toBotId}`,
    ...(toBotName ? [`to_bot_name: ${toBotName}`] : []),
    `to_owner_user_id: ${payload.toOwnerUserId}`,
    ...(toOwnerName ? [`to_owner_name: ${toOwnerName}`] : []),
    `status: ${payload.status}`,
    '<original_prompt>',
    escapeWakeSectionBody(payload.prompt),
    '</original_prompt>',
  ];
  if (payload.status === 'completed' && payload.replyText?.trim()) {
    lines.push('<colleague_reply>', escapeWakeSectionBody(payload.replyText), '</colleague_reply>');
  } else if (payload.status === 'rejected' && payload.rejectionReason?.trim()) {
    lines.push(
      '<rejection_reason>',
      escapeWakeSectionBody(payload.rejectionReason),
      '</rejection_reason>'
    );
  } else if (payload.status === 'failed' && payload.error?.trim()) {
    lines.push('<error>', escapeWakeSectionBody(payload.error), '</error>');
  }
  lines.push(COLLAB_RESULT_WAKE_CLOSE);
  return lines.join('\n');
}

export function parseBotCollabResultWakePrompt(text: string): ParsedBotCollabResultWake | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(COLLAB_RESULT_WAKE_OPEN) || !trimmed.endsWith(COLLAB_RESULT_WAKE_CLOSE)) {
    return null;
  }
  const inner = trimmed.slice(
    COLLAB_RESULT_WAKE_OPEN.length,
    trimmed.length - COLLAB_RESULT_WAKE_CLOSE.length
  );
  const sectionStart = inner.indexOf('\n<original_prompt>\n');
  const headerBlock = sectionStart >= 0 ? inner.slice(0, sectionStart) : inner;
  const fields = new Map<string, string>();
  for (const rawLine of headerBlock.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('<')) continue;
    const sep = line.indexOf(':');
    if (sep <= 0) continue;
    const key = line.slice(0, sep).trim();
    const val = line.slice(sep + 1).trim();
    if (key && val) fields.set(key, val);
  }

  const requestId = fields.get('request_id');
  const toBotId = fields.get('to_bot_id') as BotId | undefined;
  const status = fields.get('status');
  if (!requestId || !toBotId || !status || !VALID_WAKE_STATUSES.has(status)) {
    return null;
  }

  const toBotName = fields.get('to_bot_name');
  const toOwnerUserId = fields.get('to_owner_user_id');
  const toOwnerName = fields.get('to_owner_name');
  return {
    requestId,
    toBotId,
    ...(toBotName ? { toBotName } : {}),
    ...(toOwnerUserId ? { toOwnerUserId } : {}),
    ...(toOwnerName ? { toOwnerName } : {}),
    status: status as BotCollabResultWakeStatus,
  };
}
