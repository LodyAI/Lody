import { z } from 'zod';
import { escapeXmlTagNames, parseKvTagHeader, sanitizeEnvelopeHeaderLine } from './bot-envelope';
import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
  selectPrunableIds,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';

const BOT_COLLAB_REQUEST_VERSION = 1 as const;
const BOT_COLLAB_REQUEST_ID_MAX_CHARS = 128;
const BOT_COLLAB_REQUEST_NAME_MAX_CHARS = 160;
export const BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS = 8_000;
export const BOT_COLLAB_REQUEST_REPLY_MAX_CHARS = 16_000;
export const BOT_COLLAB_REQUEST_REASON_MAX_CHARS = 500;
const BOT_COLLAB_REQUEST_ERROR_MAX_CHARS = 500;

/** Max settled requests kept per target Bot in `{workspaceId}:br` so the collab Flock stays bounded. */
export const BOT_COLLAB_REQUEST_RETENTION_LIMIT = 20;
/** Max age for settled collaboration requests before automatic pruning (7 days). */
export const BOT_COLLAB_REQUEST_SETTLED_TTL_MS = 7 * 24 * 60 * 60_000;

export const BOT_COLLAB_REQUEST_KINDS = ['request', 'notify'] as const;

export type BotCollabRequestKind = (typeof BOT_COLLAB_REQUEST_KINDS)[number];

export const resolveBotCollabRequestKind = (
  req?: { readonly kind?: BotCollabRequestKind } | null
): BotCollabRequestKind => (req?.kind === 'notify' ? 'notify' : 'request');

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

export const toRequesterVisibleCollabStatus = (
  status: BotCollabRequestStatus
): Exclude<BotCollabRequestStatus, 'draft_ready'> =>
  status === 'draft_ready' ? 'running' : status;

/**
 * Cross-member Bot collaboration request stored in the dedicated Bot Requests
 * Flock (`{workspaceId}:br`, key `['request', toBotId, requestId]`).
 *
 * Security invariants:
 * - While `status === 'pending'`, the target Bot's owner model is NEVER woken and
 *   no owner data is read.
 * - When `reviewBeforeSend` is true, the generated draft text stays private to the
 *   owner's isolated execution session until the owner confirms sending (`send_draft`),
 *   at which point `replyText` is published and `status` becomes `'completed'`.
 */
export type BotCollabRequestBase = {
  readonly v: 1;
  readonly id: string;
  /** `'notify'` delivers a message/FYI without approval or starting an agent session; omitted/`'request'` asks for approval before running. */
  readonly kind?: BotCollabRequestKind;
  readonly toBotId: BotId;
  readonly toOwnerUserId: string;
  readonly toBotName: string;
  readonly toOwnerName?: string;
  readonly fromUserId: string;
  readonly fromUserName?: string;
  readonly fromSessionId: SessionId;
  readonly fromBotId?: BotId;
  readonly prompt: string;
  readonly reviewBeforeSend?: boolean;
  /**
   * When true, the requester's Primary Bot daemon automatically enqueues one
   * idempotent factual wake turn on the Bot's current `activeSessionId` (surviving
   * Bot machine switches) once the request settles (`completed`, `rejected`, or
   * `failed`). Set for agent-initiated `lody_bot_request(action: "send")`; omitted
   * for direct user `@` mentions.
   */
  readonly wakeOnSettle?: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type BotCollabRequestDoc = BotCollabRequestBase &
  (
    | { readonly status: 'pending' }
    | {
        readonly status: 'running';
        /** Isolated one-shot execution session ID on the owner's machine (never owner's private chat). */
        readonly executionSessionId: SessionId;
        readonly decidedAt: number;
      }
    | {
        readonly status: 'draft_ready';
        /** Isolated one-shot execution session ID holding the owner-private draft reply. */
        readonly executionSessionId: SessionId;
        readonly decidedAt: number;
      }
    | {
        readonly status: 'completed';
        /** Final owner-approved reply returned to the requester (optional for acknowledged notifications). */
        readonly replyText?: string;
        readonly completedAt: number;
        readonly decidedAt?: number;
        readonly executionSessionId?: SessionId;
      }
    | {
        readonly status: 'rejected';
        readonly rejectionReason?: string;
        readonly decidedAt?: number;
        readonly completedAt?: number;
        readonly executionSessionId?: SessionId;
      }
    | {
        readonly status: 'failed';
        readonly error: string;
        readonly completedAt: number;
        readonly decidedAt?: number;
        readonly executionSessionId?: SessionId;
      }
    | {
        readonly status: 'cancelled';
        readonly rejectionReason?: string;
        readonly decidedAt?: number;
        readonly completedAt?: number;
      }
  );

/** Picks the status-independent base fields from a collaboration request for clean state transitions. */
export const pickBotCollabRequestBase = (req: BotCollabRequestDoc): BotCollabRequestBase => ({
  v: req.v,
  id: req.id,
  ...(req.kind === 'notify' ? { kind: 'notify' as const } : {}),
  toBotId: req.toBotId,
  toOwnerUserId: req.toOwnerUserId,
  toBotName: req.toBotName,
  ...(req.toOwnerName !== undefined ? { toOwnerName: req.toOwnerName } : {}),
  fromUserId: req.fromUserId,
  ...(req.fromUserName !== undefined ? { fromUserName: req.fromUserName } : {}),
  fromSessionId: req.fromSessionId,
  ...(req.fromBotId !== undefined ? { fromBotId: req.fromBotId } : {}),
  prompt: req.prompt,
  ...(req.reviewBeforeSend !== undefined ? { reviewBeforeSend: req.reviewBeforeSend } : {}),
  ...(req.wakeOnSettle !== undefined ? { wakeOnSettle: req.wakeOnSettle } : {}),
  createdAt: req.createdAt,
  updatedAt: req.updatedAt,
});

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
      kind: z.literal('acknowledge'),
      toBotId: BotIdFieldSchema,
      requestId: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_ID_MAX_CHARS),
      replyText: z.string().max(BOT_COLLAB_REQUEST_REPLY_MAX_CHARS).optional(),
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

export type BotCollabRequestAction = Readonly<z.infer<typeof BotCollabRequestActionSchema>>;

const VALID_STATUSES = new Set<string>(BOT_COLLAB_REQUEST_STATUSES);

const isTerminalBotCollabRequestStatus = (status: BotCollabRequestStatus): boolean =>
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
  if (!isPlainRecord(raw)) return undefined;
  if (raw.v !== BOT_COLLAB_REQUEST_VERSION) return undefined;

  const id = normalizeBotCollabRequestId(raw.id ?? fallbackId);
  const toBotId = normalizeBoundedText(raw.toBotId, 200);
  const toOwnerUserId = normalizeBoundedText(raw.toOwnerUserId, 200);
  const toBotName = normalizeBoundedText(raw.toBotName, BOT_COLLAB_REQUEST_NAME_MAX_CHARS);
  const fromUserId = normalizeBoundedText(raw.fromUserId, 200);
  const fromSessionId = normalizeBoundedText(raw.fromSessionId, 200);
  const prompt = normalizeBoundedText(raw.prompt, BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS);
  const status =
    typeof raw.status === 'string' && VALID_STATUSES.has(raw.status)
      ? (raw.status as BotCollabRequestStatus)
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

  const toOwnerName = normalizeBoundedText(raw.toOwnerName, BOT_COLLAB_REQUEST_NAME_MAX_CHARS);
  const fromUserName = normalizeBoundedText(raw.fromUserName, BOT_COLLAB_REQUEST_NAME_MAX_CHARS);
  const fromBotId = normalizeBoundedText(raw.fromBotId, 200);
  const executionSessionId = normalizeBoundedText(raw.executionSessionId, 200);
  const replyText = normalizeBoundedText(raw.replyText, BOT_COLLAB_REQUEST_REPLY_MAX_CHARS);
  const rejectionReason = normalizeBoundedText(
    raw.rejectionReason,
    BOT_COLLAB_REQUEST_REASON_MAX_CHARS
  );
  const error = normalizeBoundedText(raw.error, BOT_COLLAB_REQUEST_ERROR_MAX_CHARS);
  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);
  const decidedAt = normalizeNonNegativeTimestamp(raw.decidedAt);
  const completedAt = normalizeNonNegativeTimestamp(raw.completedAt);

  const kind: BotCollabRequestKind | undefined = raw.kind === 'notify' ? 'notify' : undefined;
  const base: BotCollabRequestBase = {
    v: 1,
    id,
    ...(kind ? { kind } : {}),
    toBotId: toBotId as BotId,
    toOwnerUserId,
    toBotName,
    ...(toOwnerName ? { toOwnerName } : {}),
    fromUserId,
    ...(fromUserName ? { fromUserName } : {}),
    fromSessionId: fromSessionId as SessionId,
    ...(fromBotId ? { fromBotId: fromBotId as BotId } : {}),
    prompt,
    ...(raw.reviewBeforeSend === true ? { reviewBeforeSend: true } : {}),
    ...(raw.wakeOnSettle === true ? { wakeOnSettle: true } : {}),
    createdAt,
    updatedAt,
  };

  switch (status) {
    case 'pending':
      return { ...base, status };
    case 'running':
    case 'draft_ready':
      if (!executionSessionId || decidedAt === undefined) return undefined;
      return {
        ...base,
        status,
        executionSessionId: executionSessionId as SessionId,
        decidedAt,
      };
    case 'completed':
      if (completedAt === undefined || (kind !== 'notify' && !replyText)) return undefined;
      return {
        ...base,
        status,
        ...(replyText ? { replyText } : {}),
        completedAt,
        ...(decidedAt !== undefined ? { decidedAt } : {}),
        ...(executionSessionId ? { executionSessionId: executionSessionId as SessionId } : {}),
      };
    case 'rejected':
      return {
        ...base,
        status,
        ...(rejectionReason ? { rejectionReason } : {}),
        ...(decidedAt !== undefined ? { decidedAt } : {}),
        ...(completedAt !== undefined ? { completedAt } : {}),
        ...(executionSessionId ? { executionSessionId: executionSessionId as SessionId } : {}),
      };
    case 'failed':
      if (!error || completedAt === undefined) return undefined;
      return {
        ...base,
        status,
        error,
        completedAt,
        ...(decidedAt !== undefined ? { decidedAt } : {}),
        ...(executionSessionId ? { executionSessionId: executionSessionId as SessionId } : {}),
      };
    case 'cancelled':
      return {
        ...base,
        status,
        ...(rejectionReason ? { rejectionReason } : {}),
        ...(decidedAt !== undefined ? { decidedAt } : {}),
        ...(completedAt !== undefined ? { completedAt } : {}),
      };
  }
};

/**
 * Selects settled collaboration requests that either expired past `ttlMs` (when
 * `now` is provided) or exceed `maxRetained`, ordered oldest first. Active
 * (`pending`, `running`, `draft_ready`) requests are never pruned.
 */
export const selectPrunableCollabRequestIds = (
  requests: Readonly<Record<string, BotCollabRequestDoc>>,
  maxRetained: number = BOT_COLLAB_REQUEST_RETENTION_LIMIT,
  now?: number,
  ttlMs: number = BOT_COLLAB_REQUEST_SETTLED_TTL_MS
): string[] => {
  const values = Object.values(requests);
  const expiredIds = new Set<string>();
  const retainedCandidates: BotCollabRequestDoc[] = [];
  for (const item of values) {
    if (!isTerminalBotCollabRequestStatus(item.status)) continue;
    const settledAt =
      ('completedAt' in item && typeof item.completedAt === 'number' ? item.completedAt : undefined) ??
      item.updatedAt ??
      item.createdAt;
    if (typeof now === 'number' && Number.isFinite(now) && ttlMs > 0 && now - settledAt > ttlMs) {
      expiredIds.add(item.id);
    } else {
      retainedCandidates.push(item);
    }
  }
  const overLimitIds = selectPrunableIds(
    retainedCandidates,
    () => true,
    maxRetained,
    'keep-newest'
  );
  return [...expiredIds, ...overLimitIds];
};

export type BotCollabResultWakeStatus = 'completed' | 'rejected' | 'failed';

type BotCollabResultWakePayload = {
  readonly requestId: string;
  readonly toBotId: BotId;
  readonly toBotName: string;
  readonly toOwnerUserId: string;
  readonly toOwnerName?: string;
  readonly prompt: string;
} & (
  | { readonly status: 'completed'; readonly replyText?: string }
  | { readonly status: 'rejected'; readonly rejectionReason?: string }
  | { readonly status: 'failed'; readonly error: string }
);

type ParsedBotCollabResultWake = {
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

/**
 * Formats a strictly factual synthetic wake message delivered to the requester's
 * Primary Bot once an agent-initiated colleague collaboration request settles.
 * Hidden from the human chat stream via `parseBotCollabResultWakePrompt`.
 */
export function buildBotCollabResultWakePrompt(payload: BotCollabResultWakePayload): string {
  const toBotName = sanitizeEnvelopeHeaderLine(
    payload.toBotName,
    BOT_COLLAB_REQUEST_NAME_MAX_CHARS
  );
  const toOwnerName = sanitizeEnvelopeHeaderLine(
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
    escapeXmlTagNames(payload.prompt, COLLAB_WAKE_TAG_RE),
    '</original_prompt>',
  ];
  if (payload.status === 'completed' && payload.replyText?.trim()) {
    lines.push(
      '<colleague_reply>',
      escapeXmlTagNames(payload.replyText, COLLAB_WAKE_TAG_RE),
      '</colleague_reply>'
    );
  } else if (payload.status === 'rejected' && payload.rejectionReason?.trim()) {
    lines.push(
      '<rejection_reason>',
      escapeXmlTagNames(payload.rejectionReason, COLLAB_WAKE_TAG_RE),
      '</rejection_reason>'
    );
  } else if (payload.status === 'failed' && payload.error.trim()) {
    lines.push('<error>', escapeXmlTagNames(payload.error, COLLAB_WAKE_TAG_RE), '</error>');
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
  const fields = parseKvTagHeader(headerBlock);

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
