import { z } from 'zod';
import { escapeXmlTagNames, parseKvTagHeader, sanitizeEnvelopeHeaderLine } from './bot-envelope';
import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
  selectPrunableIds,
} from './bot-normalize';
import type { BotCollabRequestNoticeMeta, SessionInputBlock } from './ai';
import type { BotId, SessionId } from './ids';

const BOT_COLLAB_REQUEST_VERSION = 1 as const;
const BOT_COLLAB_REQUEST_ID_MAX_CHARS = 128;
const BOT_COLLAB_REQUEST_NAME_MAX_CHARS = 160;
/** Longest text kept inline in `:br`; anything longer travels in full as a text attachment. */
export const BOT_COLLAB_REQUEST_PROMPT_MAX_CHARS = 8_000;
export const BOT_COLLAB_REQUEST_REPLY_MAX_CHARS = 16_000;
/** Opening shown inline when the full text travels as an attachment. */
export const BOT_COLLAB_REQUEST_EXCERPT_CHARS = 2_000;
/** Longest draft a client may read or send back through machine control. */
export const BOT_COLLAB_REQUEST_DRAFT_MAX_CHARS = 60_000;
/** Existing chat limits (8 images + 8 files) plus one full-text file. */
export const BOT_COLLAB_REQUEST_ATTACHMENTS_MAX = 17;
export const BOT_COLLAB_REQUEST_REASON_MAX_CHARS = 500;
/** Longest private note an owner may hand their Bot together with an approval. */
export const BOT_COLLAB_REQUEST_OWNER_NOTE_MAX_CHARS = 2_000;
const BOT_COLLAB_REQUEST_ERROR_MAX_CHARS = 500;

/**
 * Settled requests stay in `{workspaceId}:br` only long enough for both sides to
 * save their own copy (`['collab', requestId]` in their Primary Bot's state Flock).
 */
export const BOT_COLLAB_REQUEST_RETENTION_LIMIT = 200;
export const BOT_COLLAB_REQUEST_SETTLED_TTL_MS = 30 * 24 * 60 * 60_000;
/** Settled requests each side keeps in its own Primary Bot state Flock. */
export const BOT_COLLAB_HISTORY_LIMIT = 500;
/** Earlier messages of the same two-person conversation handed to an approved run. */
export const BOT_COLLAB_CONTEXT_MAX_MESSAGES = 6;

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

/** A request as its sender may see it; the type leaves no private draft state to leak. */
export type RequesterVisibleCollabRequest = Exclude<BotCollabRequestDoc, { status: 'draft_ready' }>;

export const toRequesterView = (request: BotCollabRequestDoc): RequesterVisibleCollabRequest =>
  request.status === 'draft_ready' ? { ...request, status: 'running' } : request;

/** Why a run failed; `error` keeps the diagnostic text. */
export const BOT_COLLAB_FAILURE_CODES = [
  'cancelled',
  'generation_failed',
  'empty_reply',
  'attachment_unavailable',
] as const;
export type BotCollabFailureCode = (typeof BOT_COLLAB_FAILURE_CODES)[number];

/** Stable reasons an owner decision was refused, localized by clients. */
export const BOT_COLLAB_ACTION_ERROR_CODES = [
  'already_handled',
  'withdrawn',
  'not_found',
  'not_owner',
  'sync_failed',
  'wrong_host',
  'runtime_unavailable',
  'attachment_unavailable',
  'draft_unavailable',
  'reply_too_long',
  'machine_offline',
  'machine_outdated',
  'unconfirmed',
] as const;
export type BotCollabActionErrorCode = (typeof BOT_COLLAB_ACTION_ERROR_CODES)[number];

const AttachmentTextSchema = z.string().trim().min(1).max(1_024);

/**
 * An attachment both people can read: bytes live in the relay store under the
 * sender's Session. Machine-local references are refused because the other person's
 * machine cannot open them. Encrypted ones are not supported yet: a request row has no
 * place for the key that opens the file.
 */
export const BotCollabAttachmentSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('image'),
      imageId: AttachmentTextSchema,
      transport: z.literal('r2').optional(),
      mimeType: AttachmentTextSchema,
      fileName: z.string().max(1_024).optional(),
      sizeBytes: z.number().int().positive(),
      width: z.number().positive().optional(),
      height: z.number().positive().optional(),
      storageSessionId: AttachmentTextSchema.transform((value) => value as SessionId),
    })
    .strict(),
  z
    .object({
      type: z.literal('file'),
      fileId: AttachmentTextSchema,
      fileName: AttachmentTextSchema,
      mimeType: z.string().max(1_024),
      sizeBytes: z.number().int().nonnegative(),
      sha256: AttachmentTextSchema,
      textPreview: z.boolean(),
      transport: z.literal('r2'),
      uploadedAt: z.number(),
      storageSessionId: AttachmentTextSchema.transform((value) => value as SessionId),
    })
    .strict(),
]);
export type BotCollabAttachment = Readonly<z.infer<typeof BotCollabAttachmentSchema>>;
export type BotCollabFileAttachment = Extract<BotCollabAttachment, { type: 'file' }>;

/** Turns an uploaded input block into a shareable reference, or `null` when it is not shareable. */
export const toBotCollabAttachment = (
  block: SessionInputBlock,
  ownerSessionId: SessionId
): BotCollabAttachment | null => {
  if (block.type !== 'image' && block.type !== 'file') return null;
  if (block.transport === 'local' || block.encryption) return null;
  const storageSessionId = block.storageSessionId ?? ownerSessionId;
  const candidate =
    block.type === 'image'
      ? {
          type: 'image',
          imageId: block.imageId,
          mimeType: block.mimeType,
          ...(block.fileName ? { fileName: block.fileName } : {}),
          sizeBytes: block.sizeBytes,
          ...(block.width ? { width: block.width } : {}),
          ...(block.height ? { height: block.height } : {}),
          storageSessionId,
        }
      : {
          type: 'file',
          fileId: block.fileId,
          fileName: block.fileName,
          mimeType: block.mimeType,
          sizeBytes: block.sizeBytes,
          sha256: block.sha256,
          textPreview: block.textPreview,
          transport: 'r2',
          uploadedAt: block.uploadedAt,
          storageSessionId,
        };
  const parsed = BotCollabAttachmentSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
};

export const botCollabAttachmentId = (attachment: BotCollabAttachment): string =>
  attachment.type === 'image' ? attachment.imageId : attachment.fileId;

/** Opening of a text whose full version travels as an attachment. */
export const excerptBotCollabText = (text: string): string => {
  const points = Array.from(text.trim());
  return points.length <= BOT_COLLAB_REQUEST_EXCERPT_CHARS
    ? points.join('')
    : `${points.slice(0, BOT_COLLAB_REQUEST_EXCERPT_CHARS).join('').trimEnd()}…`;
};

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
  /** The message, or its opening when `promptFileId` names the attachment holding all of it. */
  readonly prompt: string;
  readonly attachments?: readonly BotCollabAttachment[];
  readonly promptFileId?: string;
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
        /** Full reply when `replyText` is only its opening. */
        readonly replyFile?: BotCollabFileAttachment;
        /** The owner answered a request by hand, so no assistant wrote the reply. */
        readonly repliedByOwner?: true;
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
        readonly errorCode?: BotCollabFailureCode;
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
  ...(req.attachments ? { attachments: req.attachments } : {}),
  ...(req.promptFileId ? { promptFileId: req.promptFileId } : {}),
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
      /** Private to the owner and their Bot; never written to the shared request. */
      ownerNote: z.string().trim().max(BOT_COLLAB_REQUEST_OWNER_NOTE_MAX_CHARS).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('reply'),
      toBotId: BotIdFieldSchema,
      requestId: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_ID_MAX_CHARS),
      replyText: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_REPLY_MAX_CHARS),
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
      /** Omitted when the owner sends the draft unchanged. */
      replyText: z.string().trim().min(1).max(BOT_COLLAB_REQUEST_DRAFT_MAX_CHARS).optional(),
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

type WithoutTarget<T> = T extends unknown ? Omit<T, 'toBotId' | 'requestId'> : never;
/** What the owner decided, before it is addressed to one request. */
export type BotCollabDecision = WithoutTarget<BotCollabRequestAction>;

const VALID_STATUSES = new Set<string>(BOT_COLLAB_REQUEST_STATUSES);

export const isTerminalBotCollabRequestStatus = (status: BotCollabRequestStatus): boolean =>
  status === 'completed' || status === 'rejected' || status === 'failed' || status === 'cancelled';

export const normalizeBotCollabRequestId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > BOT_COLLAB_REQUEST_ID_MAX_CHARS) return undefined;
  return trimmed;
};

const trimmedText = (raw: unknown): string => (typeof raw === 'string' ? raw.trim() : '');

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
  // Message text is never shortened here: senders move long text into an attachment.
  const prompt = trimmedText(raw.prompt);
  const attachments =
    raw.attachments === undefined
      ? []
      : z
          .array(BotCollabAttachmentSchema)
          .max(BOT_COLLAB_REQUEST_ATTACHMENTS_MAX)
          .safeParse(raw.attachments).data;
  // A row whose attachments cannot be read is refused whole, never run without them.
  if (!attachments) return undefined;
  const promptFileId = normalizeBoundedText(raw.promptFileId, 1_024);
  if (
    promptFileId &&
    !attachments.some((item) => item.type === 'file' && item.fileId === promptFileId)
  ) {
    return undefined;
  }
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
    (!prompt && attachments.length === 0) ||
    !status
  ) {
    return undefined;
  }

  const toOwnerName = normalizeBoundedText(raw.toOwnerName, BOT_COLLAB_REQUEST_NAME_MAX_CHARS);
  const fromUserName = normalizeBoundedText(raw.fromUserName, BOT_COLLAB_REQUEST_NAME_MAX_CHARS);
  const fromBotId = normalizeBoundedText(raw.fromBotId, 200);
  const executionSessionId = normalizeBoundedText(raw.executionSessionId, 200);
  const replyText = trimmedText(raw.replyText);
  const parsedReplyFile = BotCollabAttachmentSchema.safeParse(raw.replyFile).data;
  const replyFile = parsedReplyFile?.type === 'file' ? parsedReplyFile : undefined;
  const rejectionReason = normalizeBoundedText(
    raw.rejectionReason,
    BOT_COLLAB_REQUEST_REASON_MAX_CHARS
  );
  const error = normalizeBoundedText(raw.error, BOT_COLLAB_REQUEST_ERROR_MAX_CHARS);
  const errorCode = BOT_COLLAB_FAILURE_CODES.find((code) => code === raw.errorCode);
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
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(promptFileId ? { promptFileId } : {}),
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
        ...(replyText && replyFile ? { replyFile } : {}),
        ...(replyText && raw.repliedByOwner === true ? { repliedByOwner: true as const } : {}),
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
        ...(errorCode ? { errorCode } : {}),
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
      ('completedAt' in item && typeof item.completedAt === 'number'
        ? item.completedAt
        : undefined) ??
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

/** The conversation card for a request, as its sender (`outgoing`) or receiver keeps it. */
export const buildBotCollabNoticeMeta = (
  req: BotCollabRequestDoc,
  direction: 'outgoing' | 'incoming',
  createdAt: number = req.createdAt
): BotCollabRequestNoticeMeta => ({
  direction,
  requestId: req.id,
  ...(req.kind === 'notify' ? { kind: 'notify' as const } : {}),
  toBotId: req.toBotId,
  toBotName: req.toBotName,
  toOwnerUserId: req.toOwnerUserId,
  ...(req.toOwnerName ? { toOwnerName: req.toOwnerName } : {}),
  fromUserId: req.fromUserId,
  ...(req.fromUserName ? { fromUserName: req.fromUserName } : {}),
  prompt: req.prompt,
  ...(req.attachments ? { attachments: [...req.attachments] } : {}),
  ...(req.promptFileId ? { promptFileId: req.promptFileId } : {}),
  ...(isTerminalBotCollabRequestStatus(req.status) ? { status: req.status } : {}),
  ...(req.status === 'completed' && req.replyText ? { replyText: req.replyText } : {}),
  ...(req.status === 'completed' && req.replyFile ? { replyFile: req.replyFile } : {}),
  ...(req.status === 'completed' && req.repliedByOwner ? { repliedByOwner: true as const } : {}),
  ...(req.status === 'rejected' && req.rejectionReason
    ? { rejectionReason: req.rejectionReason }
    : {}),
  ...(req.status === 'failed' ? { error: req.error } : {}),
  ...(req.status === 'failed' && req.errorCode ? { errorCode: req.errorCode } : {}),
  createdAt,
});

/** Live rows win; a saved copy fills in only what the shared table no longer has. */
export const mergeBotCollabRequests = (
  live: Iterable<BotCollabRequestDoc>,
  saved: Iterable<BotCollabRequestDoc>
): BotCollabRequestDoc[] => {
  const byId = new Map<string, BotCollabRequestDoc>();
  for (const row of saved) byId.set(row.id, row);
  for (const row of live) byId.set(row.id, row);
  return [...byId.values()];
};

/** Everything two people sent each other through their Primary Bots, oldest first. */
export const selectBotCollabConversation = (
  requests: Iterable<BotCollabRequestDoc>,
  self: { readonly userId: string; readonly botId?: BotId },
  other: { readonly userId: string; readonly botId?: BotId }
): BotCollabRequestDoc[] => {
  const goesTo = (
    req: BotCollabRequestDoc,
    from: { readonly userId: string },
    to: { readonly userId: string; readonly botId?: BotId }
  ): boolean =>
    req.fromUserId === from.userId &&
    req.toOwnerUserId === to.userId &&
    (to.botId === undefined || req.toBotId === to.botId);
  return [...requests]
    .filter((req) => goesTo(req, self, other) || goesTo(req, other, self))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
};

export type BotCollabContextMessage = {
  readonly userId: string;
  readonly name?: string;
  /** Whether the person's assistant wrote it (after their approval). */
  readonly byAssistant: boolean;
  readonly text: string;
  readonly at: number;
};

/** A person answers a notification, or a request they took over; an assistant answers the rest. */
export const isAssistantAuthoredCollabReply = (request: BotCollabRequestDoc): boolean =>
  resolveBotCollabRequestKind(request) === 'request' &&
  !(request.status === 'completed' && request.repliedByOwner === true);

/**
 * Earlier messages both people already see in this conversation, handed to the
 * approved run so a follow-up makes sense. Drafts, declined, failed, withdrawn
 * and unanswered requests are left out, as is anything from a private chat.
 */
export const listBotCollabContextMessages = (
  requests: Iterable<BotCollabRequestDoc>,
  request: BotCollabRequestDoc,
  maxMessages: number = BOT_COLLAB_CONTEXT_MAX_MESSAGES
): BotCollabContextMessage[] => {
  const messages: BotCollabContextMessage[] = [];
  const conversation = selectBotCollabConversation(
    requests,
    { userId: request.fromUserId, ...(request.fromBotId ? { botId: request.fromBotId } : {}) },
    { userId: request.toOwnerUserId, botId: request.toBotId }
  );
  for (const row of conversation) {
    if (row.id === request.id || row.createdAt > request.createdAt) continue;
    const isNotify = resolveBotCollabRequestKind(row) === 'notify';
    if (row.status !== 'completed' && !(isNotify && row.status === 'pending')) continue;
    if (row.prompt) {
      messages.push({
        userId: row.fromUserId,
        ...(row.fromUserName ? { name: row.fromUserName } : {}),
        byAssistant: row.wakeOnSettle === true,
        text: row.prompt,
        at: row.createdAt,
      });
    }
    if (row.status === 'completed' && row.replyText) {
      messages.push({
        userId: row.toOwnerUserId,
        ...(row.toOwnerName ? { name: row.toOwnerName } : {}),
        byAssistant: isAssistantAuthoredCollabReply(row),
        text: row.replyText,
        at: row.completedAt,
      });
    }
  }
  return messages.sort((a, b) => a.at - b.at).slice(-Math.max(0, maxMessages));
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
