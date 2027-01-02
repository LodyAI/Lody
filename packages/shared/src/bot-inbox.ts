import { z } from 'zod';
import {
  BOT_ACTION_DEDUP_KEY_MAX_CHARS,
  BOT_ACTION_DESCRIPTION_MAX_CHARS,
  BOT_ACTION_ID_MAX_CHARS,
  BOT_ACTION_LABEL_MAX_CHARS,
  BotActionIntentSchema,
  BotActionToneSchema,
  type BotActionSpec,
} from './bot-actions';
import { isGenericInboxSettleAllowed } from './bot-inbox-domain';
import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';

export const BOT_INBOX_CARD_VERSION = 1 as const;
export const BOT_INBOX_CARD_STATUSES = ['active', 'snoozed', 'resolved', 'closed'] as const;
export const BOT_INBOX_CARD_KINDS = [
  'decision',
  'approval',
  'freeform',
  'fyi',
  'permission',
  'secret',
  'pr_gate',
  'review_ready',
  'handoff',
  'next_step',
  'question',
] as const;
export const BOT_INBOX_URGENCIES = ['blocking', 'important', 'low'] as const;
export const BOT_INBOX_EFFORTS = ['quick', 'short', 'deep'] as const;
export const BOT_INBOX_ENGAGEMENT_SOURCES = ['human', 'auto'] as const;
export const BOT_INBOX_PRIORITY_MIN = -50;
export const BOT_INBOX_PRIORITY_MAX = 50;
export const BOT_INBOX_RETENTION_LIMIT = 200;
export const BOT_INBOX_OPTIONS_MAX_COUNT = 6;
export const BOT_INBOX_ATTACHMENTS_MAX_COUNT = 8;
export const BOT_INBOX_OPTION_ID_MAX_CHARS = 128;
export const BOT_INBOX_OPTION_LABEL_MAX_CHARS = 80;
export const BOT_INBOX_OPTION_DESCRIPTION_MAX_CHARS = 240;
export const BOT_INBOX_TITLE_MAX_CHARS = 140;
export const BOT_INBOX_SUMMARY_MAX_CHARS = 600;
export const BOT_INBOX_DETAILS_MAX_CHARS = 8000;
export const BOT_INBOX_SUBJECT_REF_MAX_CHARS = 512;
export const BOT_INBOX_RESOLUTION_NOTE_MAX_CHARS = 2000;

export type BotInboxCardStatus = (typeof BOT_INBOX_CARD_STATUSES)[number];
export type BotInboxCardKind = (typeof BOT_INBOX_CARD_KINDS)[number];
export type BotInboxUrgency = (typeof BOT_INBOX_URGENCIES)[number];
export type BotInboxEffort = (typeof BOT_INBOX_EFFORTS)[number];
export type BotInboxEngagementSource = (typeof BOT_INBOX_ENGAGEMENT_SOURCES)[number];

export const BOT_INBOX_DOMAIN_KINDS: ReadonlySet<BotInboxCardKind> = new Set([
  'permission',
  'secret',
  'pr_gate',
  'question',
]);

export const isBotInboxDomainKind = (kind: BotInboxCardKind): boolean =>
  BOT_INBOX_DOMAIN_KINDS.has(kind);

export const isBotInboxCardOpen = (card: Pick<BotInboxCardDoc, 'status'>): boolean =>
  card.status === 'active' || card.status === 'snoozed';

export const isBotInboxCardSettled = (card: Pick<BotInboxCardDoc, 'status'>): boolean =>
  card.status === 'resolved' || card.status === 'closed';

const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
      );
    } catch {
      return false;
    }
  }, 'Expected an http or https URL without credentials');

const inboxAttachmentRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => {
    if (value.startsWith('image:') || value.startsWith('file:')) {
      const rest = value.slice(value.indexOf(':') + 1);
      return /^[A-Za-z0-9_.:-]{1,256}$/.test(rest);
    }
    try {
      const url = new URL(value);
      return (
        (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
      );
    } catch {
      return false;
    }
  }, 'Expected an image:/file: session attachment ref or a safe http(s) URL');

export const BotInboxOptionActionSchema: z.ZodType<BotActionSpec> = z
  .object({
    id: z.string().trim().min(1).max(BOT_ACTION_ID_MAX_CHARS),
    label: z.string().trim().min(1).max(BOT_ACTION_LABEL_MAX_CHARS),
    description: z.string().trim().max(BOT_ACTION_DESCRIPTION_MAX_CHARS).optional(),
    tone: BotActionToneSchema.optional(),
    icon: z.string().trim().min(1).max(64).optional(),
    dedupKey: z.string().trim().min(1).max(BOT_ACTION_DEDUP_KEY_MAX_CHARS).optional(),
    source: z.enum(['agent', 'rule']).optional(),
    intent: BotActionIntentSchema,
  })
  .strict();

export const BotInboxOptionSchema = z
  .object({
    id: z.string().trim().min(1).max(BOT_INBOX_OPTION_ID_MAX_CHARS),
    label: z.string().trim().min(1).max(BOT_INBOX_OPTION_LABEL_MAX_CHARS),
    description: z.string().trim().max(BOT_INBOX_OPTION_DESCRIPTION_MAX_CHARS).optional(),
    recommended: z.boolean().optional(),
    tone: BotActionToneSchema.optional(),
    action: BotInboxOptionActionSchema.optional(),
  })
  .strict();

export type BotInboxOption = z.infer<typeof BotInboxOptionSchema>;

export const BotInboxSubjectSchema = z
  .object({
    kind: z
      .enum(['pr', 'doc', 'change', 'preview'])
      .describe(
        '"pr" for a pull request (one card per PR; for a stacked PR series, file a single card on the lowest open PR), "doc" for a document the user explicitly asked for (keep background links in details), "change" for a permission/config change request, or "preview" for a live Web Preview or iOS Simulator in a child session.'
      ),
    url: httpUrlSchema
      .optional()
      .describe('PR URL, document URL, or live preview URL (http/https without credentials).'),
    actions: z
      .array(z.enum(['approve_pr', 'merge']))
      .max(8)
      .optional()
      .describe('Requested PR actions shown as badges on the PR card.'),
    filename: z.string().trim().min(1).max(240).optional().describe('Document filename.'),
    lineCount: z.number().int().nonnegative().optional(),
    pageCount: z.number().int().nonnegative().optional(),
    changeKind: z.string().trim().min(1).max(80).optional(),
    requestId: z.string().trim().min(1).max(128).optional(),
    approvalLabel: z.string().trim().min(1).max(80).optional(),
    headSha: z.string().trim().min(1).max(128).optional(),
    base: z.string().trim().min(1).max(128).optional(),
    mergeMethod: z.enum(['squash', 'merge', 'rebase']).optional(),
    conflictWithheldMerge: z.boolean().optional(),
    previewKind: z
      .enum(['web', 'ios_simulator'])
      .optional()
      .describe(
        'For kind "preview" (or PR cards with a live preview): "web" for a live Web Preview or "ios_simulator" for an iOS Simulator.'
      ),
    targetSessionId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe('Child session ID owning the live Web Preview or iOS Simulator.'),
    deviceLabel: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .optional()
      .describe(
        'Short device or server label on a preview card (e.g. "iPhone 16 Pro", "localhost:3000").'
      ),
    previewSessionId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'Optional child session ID whose live Web Preview or iOS Simulator can be opened from a PR card.'
      ),
  })
  .strict();

export type BotInboxSubject = z.infer<typeof BotInboxSubjectSchema>;

export const BOT_INBOX_ATTACHMENT_KINDS = ['image', 'recording', 'file', 'link'] as const;
export type BotInboxAttachmentKind = (typeof BOT_INBOX_ATTACHMENT_KINDS)[number];

export const BotInboxAttachmentSchema = z
  .object({
    label: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .describe(
        'Short label, 3 words or fewer (e.g. "Test recording", "Screenshot", "Updated header").'
      ),
    ref: inboxAttachmentRefSchema.describe(
      'Persisted session attachment ref ("image:<id>" or "file:<id>") or safe http(s) URL.'
    ),
    kind: z
      .enum(BOT_INBOX_ATTACHMENT_KINDS)
      .optional()
      .describe(
        '"image" for screenshots, "recording" for screen/browser video recordings (.mp4/.webm/.mov), "file" for downloads, or "link" for web URLs.'
      ),
  })
  .strict();

export type BotInboxAttachment = z.infer<typeof BotInboxAttachmentSchema>;

/**
 * MCP input schema for inbox attachments: accepts persisted refs (`image:<id>`,
 * `file:<id>`), safe http(s) URLs, OR local workspace file paths which the
 * daemon uploads and normalizes into `image:<id>` / `file:<id>` before saving.
 */
export const BotInboxAttachmentInputSchema = z
  .object({
    label: BotInboxAttachmentSchema.shape.label,
    ref: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .describe(
        'Session attachment ref ("image:<id>" or "file:<id>"), workspace file path (auto-uploaded into an image:/file: ref), or safe http(s) URL.'
      ),
    kind: BotInboxAttachmentSchema.shape.kind,
  })
  .strict();

export type BotInboxAttachmentInput = z.infer<typeof BotInboxAttachmentInputSchema>;

export const BotInboxResolutionSchema = z
  .object({
    optionId: z.string().trim().min(1).max(BOT_INBOX_OPTION_ID_MAX_CHARS).optional(),
    note: z.string().trim().max(BOT_INBOX_RESOLUTION_NOTE_MAX_CHARS).optional(),
    settledBy: z.enum(['human', 'agent', 'github', 'host', 'system']),
    outcome: z.enum(['succeeded', 'failed', 'unknown']).optional(),
    url: httpUrlSchema.optional(),
    botId: z.string().trim().min(1).max(200).optional(),
    prState: z.string().trim().min(1).max(64).optional(),
    status: z.string().trim().min(1).max(64).optional(),
    notifyAgent: z.boolean().optional(),
    resolvedAt: z.number().finite().nonnegative(),
  })
  .strict();

export type BotInboxResolution = z.infer<typeof BotInboxResolutionSchema>;

const idSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/);

export const BotInboxCardDocSchema = z
  .object({
    v: z.literal(1),
    id: idSchema,
    forUserId: z.string().trim().min(1).max(200),
    botId: z.string().trim().min(1).max(200),
    sourceSessionId: z.string().trim().min(1).max(200),
    sourceTurnId: z.string().trim().min(1).max(200).optional(),
    sourceMessageId: z.string().trim().min(1).max(200).optional(),
    subjectRef: z.string().trim().min(1).max(BOT_INBOX_SUBJECT_REF_MAX_CHARS).optional(),
    kind: z.enum(BOT_INBOX_CARD_KINDS),
    status: z.enum(BOT_INBOX_CARD_STATUSES),
    priority: z.number().finite().min(BOT_INBOX_PRIORITY_MIN).max(BOT_INBOX_PRIORITY_MAX),
    isBlocking: z.boolean(),
    urgency: z.enum(BOT_INBOX_URGENCIES),
    effort: z.enum(BOT_INBOX_EFFORTS).optional(),
    engagementSource: z.enum(BOT_INBOX_ENGAGEMENT_SOURCES),
    engagedAt: z.number().finite().nonnegative(),
    priorityChangedAt: z.number().finite().nonnegative().optional(),
    snoozeUntil: z.number().finite().positive().optional(),
    automaticallyHeld: z.boolean().optional(),
    title: z.string().trim().min(1).max(BOT_INBOX_TITLE_MAX_CHARS),
    summary: z.string().trim().max(BOT_INBOX_SUMMARY_MAX_CHARS).optional(),
    details: z.string().trim().max(BOT_INBOX_DETAILS_MAX_CHARS).optional(),
    options: z.array(BotInboxOptionSchema).max(BOT_INBOX_OPTIONS_MAX_COUNT).optional(),
    subject: BotInboxSubjectSchema.optional(),
    attachments: z.array(BotInboxAttachmentSchema).max(BOT_INBOX_ATTACHMENTS_MAX_COUNT).optional(),
    tickets: z.array(z.string().trim().min(1).max(240)).max(8).optional(),
    connections: z.array(z.string().trim().min(1).max(240)).max(8).optional(),
    resolution: BotInboxResolutionSchema.optional(),
    createdAt: z.number().finite().nonnegative(),
    updatedAt: z.number().finite().nonnegative(),
    resolvedAt: z.number().finite().nonnegative().optional(),
  })
  .strict();

export type BotInboxCardDoc = z.infer<typeof BotInboxCardDocSchema>;

export type CreateAgentInboxCardInput = {
  id: string;
  forUserId: string;
  botId: BotId | string;
  sourceSessionId: SessionId | string;
  sourceTurnId?: string;
  sourceMessageId?: string;
  subjectRef?: string;
  kind: BotInboxCardKind;
  title: string;
  summary?: string;
  details?: string;
  status?: 'active' | 'snoozed';
  priority?: number;
  isBlocking?: boolean;
  urgency?: BotInboxUrgency;
  effort?: BotInboxEffort;
  options?: readonly BotInboxOption[];
  subject?: BotInboxSubject;
  attachments?: readonly BotInboxAttachment[];
  tickets?: readonly string[];
  connections?: readonly string[];
  snoozeUntil?: number;
  automaticallyHeld?: boolean;
  engagedAt?: number;
  createdAt: number;
};

export type BotInboxAgentPatch = {
  title?: string;
  summary?: string | null;
  details?: string | null;
  options?: readonly BotInboxOption[] | null;
  subject?: BotInboxSubject | null;
  attachments?: readonly BotInboxAttachment[] | null;
  tickets?: readonly string[] | null;
  connections?: readonly string[] | null;
  priority?: number;
  isBlocking?: boolean;
  urgency?: BotInboxUrgency;
  effort?: BotInboxEffort | null;
  engagedAt?: number;
  status?: 'active' | 'snoozed';
  snoozeUntil?: number | null;
  automaticallyHeld?: boolean | null;
  close?: { readonly reason: string };
};

export type BotInboxHumanAction =
  | {
      readonly kind: 'resolve';
      readonly optionId?: string;
      readonly note?: string;
      readonly outcome?: 'succeeded' | 'failed' | 'unknown';
      readonly notifyAgent?: boolean;
    }
  | { readonly kind: 'dismiss'; readonly reason?: string; readonly notifyAgent?: boolean }
  | { readonly kind: 'snooze'; readonly until: number }
  | { readonly kind: 'unsnooze' }
  | { readonly kind: 'approve_merge'; readonly mergeMethod?: 'merge' | 'squash' | 'rebase' }
  | { readonly kind: 'submit_secret'; readonly secretValue: string }
  | { readonly kind: 'decline_secret'; readonly reason?: string };

export const BotInboxHumanActionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('resolve'),
      cardId: z.string().trim().min(1).max(128),
      optionId: z.string().trim().min(1).max(BOT_INBOX_OPTION_ID_MAX_CHARS).optional(),
      note: z.string().trim().max(BOT_INBOX_RESOLUTION_NOTE_MAX_CHARS).optional(),
      outcome: z.enum(['succeeded', 'failed', 'unknown']).optional(),
      notifyAgent: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('dismiss'),
      cardId: z.string().trim().min(1).max(128),
      reason: z.string().trim().max(500).optional(),
      notifyAgent: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('snooze'),
      cardId: z.string().trim().min(1).max(128),
      until: z.number().finite().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('unsnooze'),
      cardId: z.string().trim().min(1).max(128),
    })
    .strict(),
  z
    .object({
      kind: z.literal('approve_merge'),
      cardId: z.string().trim().min(1).max(128),
      mergeMethod: z.enum(['merge', 'squash', 'rebase']).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('submit_secret'),
      cardId: z.string().trim().min(1).max(128),
      secretValue: z.string().min(1).max(8192),
    })
    .strict(),
  z
    .object({
      kind: z.literal('decline_secret'),
      cardId: z.string().trim().min(1).max(128),
      reason: z.string().trim().max(500).optional(),
    })
    .strict(),
]);

export type BotInboxHumanActionRequest = z.infer<typeof BotInboxHumanActionSchema>;

function assertValid(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const normalizePriority = (raw: unknown, fallback = 0): number => {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.min(BOT_INBOX_PRIORITY_MAX, Math.max(BOT_INBOX_PRIORITY_MIN, raw));
};

const assertPriority = (value: number): void => {
  assertValid(
    Number.isFinite(value) && value >= BOT_INBOX_PRIORITY_MIN && value <= BOT_INBOX_PRIORITY_MAX,
    `priority must be between ${BOT_INBOX_PRIORITY_MIN} and ${BOT_INBOX_PRIORITY_MAX}`
  );
};

const normalizeOptionalTimestamp = (raw: unknown): number | undefined => {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return raw;
};

const normalizeOptionalPositiveTimestamp = (raw: unknown): number | undefined => {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw;
};

const normalizeStringList = (
  raw: unknown,
  maxItems: number,
  maxChars: number,
  strict: boolean,
  fieldName: string
): string[] | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    if (strict) throw new Error(`${fieldName} must be an array`);
    return undefined;
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const value = normalizeBoundedText(item, maxChars, { collapseWhitespace: true });
    if (!value) {
      if (strict) throw new Error(`${fieldName} contains an empty item`);
      continue;
    }
    if (seen.has(value)) continue;
    if (out.length >= maxItems) {
      if (strict) throw new Error(`${fieldName} exceeds ${maxItems} items`);
      break;
    }
    seen.add(value);
    out.push(value);
  }
  return out.length > 0 ? out : undefined;
};

const normalizeOptions = (
  raw: unknown,
  kind: BotInboxCardKind,
  strict: boolean
): BotInboxOption[] | undefined => {
  if (raw === undefined || raw === null) {
    if (strict && kind === 'decision') {
      throw new Error('decision cards require 2-4 options');
    }
    return undefined;
  }
  if (!Array.isArray(raw)) {
    if (strict) throw new Error('options must be an array');
    return undefined;
  }
  if (raw.length > BOT_INBOX_OPTIONS_MAX_COUNT) {
    if (strict) throw new Error(`options exceeds ${BOT_INBOX_OPTIONS_MAX_COUNT} items`);
    return undefined;
  }
  const out: BotInboxOption[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    const parsed = BotInboxOptionSchema.safeParse(item);
    if (!parsed.success) {
      if (strict) throw new Error('invalid inbox option');
      continue;
    }
    if (seenIds.has(parsed.data.id)) {
      if (strict) throw new Error(`duplicate inbox option id: ${parsed.data.id}`);
      continue;
    }
    seenIds.add(parsed.data.id);
    out.push(parsed.data);
  }
  if (kind === 'decision') {
    const recommendedCount = out.filter((option) => option.recommended === true).length;
    if (out.length < 2 || out.length > 4 || recommendedCount !== 1) {
      if (strict) {
        throw new Error('decision cards require 2-4 options with exactly one recommended');
      }
      return undefined;
    }
  } else if (kind === 'freeform') {
    if (out.length > 3) {
      if (strict) throw new Error('freeform cards allow at most 3 options');
      return undefined;
    }
  } else {
    const recommendedCount = out.filter((option) => option.recommended === true).length;
    if (recommendedCount > 1) {
      if (strict) throw new Error('at most one option may be recommended');
      return undefined;
    }
  }
  return out.length > 0 ? out : undefined;
};

const normalizeSubject = (raw: unknown, strict: boolean): BotInboxSubject | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    if (strict) throw new Error('subject must be an object');
    return undefined;
  }
  const parsed = BotInboxSubjectSchema.safeParse(raw);
  if (!parsed.success) {
    if (strict) throw new Error('invalid inbox subject');
    return undefined;
  }
  return parsed.data;
};

const normalizeAttachments = (raw: unknown, strict: boolean): BotInboxAttachment[] | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    if (strict) throw new Error('attachments must be an array');
    return undefined;
  }
  if (raw.length > BOT_INBOX_ATTACHMENTS_MAX_COUNT) {
    if (strict) throw new Error(`attachments exceeds ${BOT_INBOX_ATTACHMENTS_MAX_COUNT} items`);
    return undefined;
  }
  const out: BotInboxAttachment[] = [];
  const seenRefs = new Set<string>();
  for (const item of raw) {
    const parsed = BotInboxAttachmentSchema.safeParse(item);
    if (!parsed.success) {
      if (strict) throw new Error('invalid inbox attachment');
      continue;
    }
    if (seenRefs.has(parsed.data.ref)) continue;
    seenRefs.add(parsed.data.ref);
    out.push(parsed.data);
  }
  return out.length > 0 ? out : undefined;
};

const normalizeResolution = (raw: unknown, strict: boolean): BotInboxResolution | undefined => {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainRecord(raw)) {
    if (strict) throw new Error('resolution must be an object');
    return undefined;
  }
  const parsed = BotInboxResolutionSchema.safeParse(raw);
  if (!parsed.success) {
    if (strict) throw new Error('invalid inbox resolution');
    return undefined;
  }
  return parsed.data;
};

const validateOptionAnswer = (
  card: Pick<BotInboxCardDoc, 'kind' | 'options'>,
  optionId: string | undefined
): void => {
  if (!optionId) return;
  assertValid(
    card.kind === 'decision' ||
      card.kind === 'approval' ||
      card.kind === 'freeform' ||
      card.kind === 'next_step' ||
      card.kind === 'review_ready' ||
      card.kind === 'handoff',
    'optionId is only valid for decision, approval, freeform, or legacy action cards'
  );
  assertValid(
    (card.options ?? []).some((option) => option.id === optionId),
    `unknown inbox option: ${optionId}`
  );
};

export const normalizeBotInboxAttachments = (
  raw: unknown,
  strict = false
): BotInboxAttachment[] | undefined => normalizeAttachments(raw, strict);

export function normalizeBotInboxCardDoc(
  raw: unknown,
  fallbackId?: string
): BotInboxCardDoc | undefined {
  if (!isPlainRecord(raw) || raw.v !== BOT_INBOX_CARD_VERSION) return undefined;
  const rawId = raw.id ?? fallbackId;
  if (typeof rawId !== 'string') return undefined;
  const rawKind = raw.kind;
  const kindResult = z.enum(BOT_INBOX_CARD_KINDS).safeParse(rawKind);
  if (!kindResult.success) return undefined;
  const kind = kindResult.data;
  const statusResult = z.enum(BOT_INBOX_CARD_STATUSES).safeParse(raw.status);
  if (!statusResult.success) return undefined;
  const status = statusResult.data;
  const urgencyResult = z.enum(BOT_INBOX_URGENCIES).safeParse(raw.urgency ?? 'important');
  if (!urgencyResult.success) return undefined;
  const urgency = urgencyResult.data;
  const engagementResult = z
    .enum(BOT_INBOX_ENGAGEMENT_SOURCES)
    .safeParse(raw.engagementSource ?? 'auto');
  if (!engagementResult.success) return undefined;
  const engagementSource = engagementResult.data;
  const effortResult =
    raw.effort === undefined ? undefined : z.enum(BOT_INBOX_EFFORTS).safeParse(raw.effort);
  if (effortResult && !effortResult.success) return undefined;
  const effort = effortResult?.success ? effortResult.data : undefined;

  const id = normalizeBoundedText(rawId, 128, { collapseWhitespace: true });
  if (!id || !/^[A-Za-z0-9_.:-]+$/.test(id)) return undefined;
  const forUserId = normalizeBoundedText(raw.forUserId, 200, { collapseWhitespace: true });
  const botId = normalizeBoundedText(raw.botId, 200, { collapseWhitespace: true });
  const sourceSessionId = normalizeBoundedText(raw.sourceSessionId, 200, {
    collapseWhitespace: true,
  });
  if (!forUserId || !botId || !sourceSessionId) return undefined;
  const title = normalizeBoundedText(raw.title, BOT_INBOX_TITLE_MAX_CHARS, {
    collapseWhitespace: true,
  });
  if (!title) return undefined;
  const summary = normalizeBoundedText(raw.summary, BOT_INBOX_SUMMARY_MAX_CHARS);
  const details = normalizeBoundedText(raw.details, BOT_INBOX_DETAILS_MAX_CHARS);
  const sourceTurnId = normalizeBoundedText(raw.sourceTurnId, 200, { collapseWhitespace: true });
  const sourceMessageId = normalizeBoundedText(raw.sourceMessageId, 200, {
    collapseWhitespace: true,
  });
  const subjectRef = normalizeBoundedText(raw.subjectRef, BOT_INBOX_SUBJECT_REF_MAX_CHARS, {
    collapseWhitespace: true,
  });

  const options = normalizeOptions(raw.options, kind, false);
  if (kind === 'decision' && !options) return undefined;
  const subject = normalizeSubject(raw.subject, false);
  const attachments = normalizeAttachments(raw.attachments, false);
  const tickets = normalizeStringList(raw.tickets, 8, 240, false, 'tickets');
  const connections = normalizeStringList(raw.connections, 8, 240, false, 'connections');

  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);
  const engagedAt = normalizeNonNegativeTimestamp(raw.engagedAt, createdAt);
  const priorityChangedAt = normalizeOptionalTimestamp(raw.priorityChangedAt);
  const snoozeUntil = normalizeOptionalPositiveTimestamp(raw.snoozeUntil);
  const automaticallyHeld = raw.automaticallyHeld === true ? true : undefined;
  if (status === 'snoozed') {
    const hasUntil = snoozeUntil !== undefined;
    const held = automaticallyHeld === true;
    if (hasUntil === held) return undefined;
  } else if (snoozeUntil !== undefined || automaticallyHeld === true) {
    return undefined;
  }

  const rawResolution = normalizeResolution(raw.resolution, false);
  let resolution = rawResolution;
  let resolvedAt = normalizeOptionalTimestamp(raw.resolvedAt);
  if (status === 'resolved' || status === 'closed') {
    resolvedAt ??= rawResolution?.resolvedAt ?? updatedAt;
  } else {
    resolution = undefined;
    resolvedAt = undefined;
  }

  const candidate: BotInboxCardDoc = {
    v: BOT_INBOX_CARD_VERSION,
    id,
    forUserId,
    botId,
    sourceSessionId,
    ...(sourceTurnId ? { sourceTurnId } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
    ...(subjectRef ? { subjectRef } : {}),
    kind,
    status,
    priority: normalizePriority(raw.priority, 0),
    isBlocking: raw.isBlocking === true,
    urgency,
    ...(effort ? { effort } : {}),
    engagementSource,
    engagedAt,
    ...(priorityChangedAt !== undefined ? { priorityChangedAt } : {}),
    ...(snoozeUntil !== undefined ? { snoozeUntil } : {}),
    ...(automaticallyHeld ? { automaticallyHeld } : {}),
    title,
    ...(summary ? { summary } : {}),
    ...(details ? { details } : {}),
    ...(options ? { options } : {}),
    ...(subject ? { subject } : {}),
    ...(attachments ? { attachments } : {}),
    ...(tickets ? { tickets } : {}),
    ...(connections ? { connections } : {}),
    ...(resolution ? { resolution } : {}),
    createdAt,
    updatedAt,
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
  };
  const parsed = BotInboxCardDocSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

export function createAgentInboxCardDoc(input: CreateAgentInboxCardInput): BotInboxCardDoc {
  assertValid(!isBotInboxDomainKind(input.kind), `agent cannot create ${input.kind} inbox cards`);
  const createdAt = input.createdAt;
  assertValid(
    typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt >= 0,
    'createdAt must be a non-negative finite timestamp'
  );
  const engagedAt = input.engagedAt === undefined ? createdAt : input.engagedAt;
  assertValid(
    typeof engagedAt === 'number' && Number.isFinite(engagedAt) && engagedAt >= 0,
    'engagedAt must be a non-negative finite timestamp'
  );
  assertValid(engagedAt <= createdAt, 'engagedAt cannot be in the future');
  const priority = input.priority ?? 0;
  assertPriority(priority);
  const urgency = input.urgency ?? 'important';
  if (input.kind === 'fyi') {
    assertValid(
      urgency !== 'low',
      'fyi cards must never use low urgency; omit routine status updates'
    );
  }
  const status = input.status ?? 'active';
  const options = normalizeOptions(input.options, input.kind, true);
  if (input.kind === 'decision') {
    assertValid(
      options !== undefined,
      'decision cards require 2-4 options with exactly one recommended'
    );
  }
  const subject = normalizeSubject(input.subject, true);
  const attachments = normalizeAttachments(input.attachments, true);
  const tickets = normalizeStringList(input.tickets, 8, 240, true, 'tickets');
  const connections = normalizeStringList(input.connections, 8, 240, true, 'connections');

  const snoozeUntil =
    input.snoozeUntil === undefined
      ? undefined
      : normalizeOptionalPositiveTimestamp(input.snoozeUntil);
  if (input.snoozeUntil !== undefined) {
    assertValid(
      snoozeUntil !== undefined && snoozeUntil > createdAt,
      'snoozeUntil must be in the future'
    );
  }
  const automaticallyHeld = input.automaticallyHeld === true ? true : undefined;
  if (status === 'snoozed') {
    const hasUntil = snoozeUntil !== undefined;
    const held = automaticallyHeld === true;
    assertValid(
      hasUntil !== held,
      'snoozed cards require exactly one of snoozeUntil or automaticallyHeld'
    );
  } else {
    assertValid(
      snoozeUntil === undefined && automaticallyHeld === undefined,
      'active cards cannot carry snooze fields'
    );
  }

  const candidate = {
    v: BOT_INBOX_CARD_VERSION,
    id: input.id,
    forUserId: input.forUserId,
    botId: input.botId,
    sourceSessionId: input.sourceSessionId,
    ...(input.sourceTurnId ? { sourceTurnId: input.sourceTurnId } : {}),
    ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    ...(input.subjectRef ? { subjectRef: input.subjectRef } : {}),
    kind: input.kind,
    status,
    priority,
    isBlocking: input.isBlocking === true,
    urgency: input.urgency ?? 'important',
    ...(input.effort ? { effort: input.effort } : {}),
    engagementSource: 'auto' as const,
    engagedAt,
    ...(priority !== 0 ? { priorityChangedAt: createdAt } : {}),
    ...(snoozeUntil !== undefined ? { snoozeUntil } : {}),
    ...(automaticallyHeld ? { automaticallyHeld } : {}),
    title: input.title,
    ...(input.summary ? { summary: input.summary } : {}),
    ...(input.details ? { details: input.details } : {}),
    ...(options ? { options } : {}),
    ...(subject ? { subject } : {}),
    ...(attachments ? { attachments } : {}),
    ...(tickets ? { tickets } : {}),
    ...(connections ? { connections } : {}),
    createdAt,
    updatedAt: createdAt,
  };
  const normalized = normalizeBotInboxCardDoc(candidate, input.id);
  assertValid(normalized !== undefined, 'invalid Bot inbox card');
  return normalized;
}

export function applyAgentInboxMutation(
  existing: BotInboxCardDoc,
  patch: BotInboxAgentPatch,
  now: number
): BotInboxCardDoc {
  assertValid(
    existing.status !== 'resolved' && existing.status !== 'closed',
    'settled inbox cards are immutable'
  );
  assertValid(
    isGenericInboxSettleAllowed(existing),
    'domain inbox cards cannot be mutated by agent'
  );
  assertValid(
    !patch.close ||
      (patch.status === undefined &&
        patch.snoozeUntil === undefined &&
        patch.automaticallyHeld === undefined),
    'cannot combine close with status or snooze mutation'
  );
  assertValid(Number.isFinite(now) && now >= 0, 'now must be a finite timestamp');
  const next: BotInboxCardDoc = { ...existing };

  if (patch.title !== undefined) {
    const title = normalizeBoundedText(patch.title, BOT_INBOX_TITLE_MAX_CHARS, {
      collapseWhitespace: true,
    });
    assertValid(title !== undefined, 'title must be non-empty');
    next.title = title;
  }
  if (patch.summary !== undefined) {
    const summary =
      patch.summary === null
        ? undefined
        : normalizeBoundedText(patch.summary, BOT_INBOX_SUMMARY_MAX_CHARS);
    if (summary) next.summary = summary;
    else delete next.summary;
  }
  if (patch.details !== undefined) {
    const details =
      patch.details === null
        ? undefined
        : normalizeBoundedText(patch.details, BOT_INBOX_DETAILS_MAX_CHARS);
    if (details) next.details = details;
    else delete next.details;
  }
  if (patch.options !== undefined) {
    const options =
      patch.options === null ? undefined : normalizeOptions(patch.options, existing.kind, true);
    if (existing.kind === 'decision') {
      assertValid(
        options !== undefined,
        'decision cards require 2-4 options with exactly one recommended'
      );
    }
    if (options) next.options = options;
    else delete next.options;
  }
  if (patch.subject !== undefined) {
    const subject = patch.subject === null ? undefined : normalizeSubject(patch.subject, true);
    if (subject) next.subject = subject;
    else delete next.subject;
  }
  if (patch.attachments !== undefined) {
    const attachments =
      patch.attachments === null ? undefined : normalizeAttachments(patch.attachments, true);
    if (attachments) next.attachments = attachments;
    else delete next.attachments;
  }
  if (patch.tickets !== undefined) {
    const tickets =
      patch.tickets === null
        ? undefined
        : normalizeStringList(patch.tickets, 8, 240, true, 'tickets');
    if (tickets) next.tickets = tickets;
    else delete next.tickets;
  }
  if (patch.connections !== undefined) {
    const connections =
      patch.connections === null
        ? undefined
        : normalizeStringList(patch.connections, 8, 240, true, 'connections');
    if (connections) next.connections = connections;
    else delete next.connections;
  }
  if (patch.priority !== undefined) {
    assertPriority(patch.priority);
    if (patch.priority !== next.priority) next.priorityChangedAt = now;
    next.priority = patch.priority;
  }
  if (patch.isBlocking !== undefined) next.isBlocking = patch.isBlocking;
  if (patch.urgency !== undefined) {
    if (existing.kind === 'fyi') {
      assertValid(
        patch.urgency !== 'low',
        'fyi cards must never use low urgency; omit routine status updates'
      );
    }
    next.urgency = patch.urgency;
  }
  if (patch.effort !== undefined) {
    if (patch.effort === null) delete next.effort;
    else next.effort = patch.effort;
  }
  if (patch.engagedAt !== undefined) {
    assertValid(
      existing.engagementSource !== 'human',
      'human-engaged timestamp is sticky and cannot be overridden by agent'
    );
    assertValid(
      typeof patch.engagedAt === 'number' &&
        Number.isFinite(patch.engagedAt) &&
        patch.engagedAt >= 0 &&
        patch.engagedAt <= now,
      'engagedAt must be a non-negative timestamp not in the future'
    );
    next.engagedAt = patch.engagedAt;
  }
  if (patch.close) {
    assertValid(
      !isBotInboxDomainKind(existing.kind),
      'domain inbox cards cannot be closed by agent'
    );
    assertValid(
      !(existing.engagementSource === 'human' && existing.status === 'snoozed'),
      'agent cannot close a human-snoozed inbox card'
    );
    const reason = normalizeBoundedText(patch.close.reason, BOT_INBOX_RESOLUTION_NOTE_MAX_CHARS);
    assertValid(reason !== undefined, 'close reason is required');
    next.status = 'closed';
    next.resolution = {
      settledBy: 'agent',
      note: reason,
      resolvedAt: now,
    };
    next.resolvedAt = now;
    delete next.snoozeUntil;
    delete next.automaticallyHeld;
  }
  if (
    patch.status !== undefined ||
    patch.snoozeUntil !== undefined ||
    patch.automaticallyHeld !== undefined
  ) {
    assertValid(
      isGenericInboxSettleAllowed(existing),
      'domain inbox cards cannot be snoozed or rescheduled by agent'
    );
    assertValid(
      !(existing.engagementSource === 'human' && existing.status === 'snoozed'),
      'agent cannot modify a human-snoozed inbox card'
    );
    const status = patch.status ?? next.status;
    assertValid(
      status === 'active' || status === 'snoozed',
      'agent can only set active or snoozed'
    );
    if (status === 'active') {
      next.status = 'active';
      delete next.snoozeUntil;
      delete next.automaticallyHeld;
    } else {
      let snoozeUntil =
        patch.snoozeUntil === undefined
          ? next.snoozeUntil
          : patch.snoozeUntil === null
            ? undefined
            : normalizeOptionalPositiveTimestamp(patch.snoozeUntil);
      if (patch.snoozeUntil !== undefined && patch.snoozeUntil !== null) {
        assertValid(
          snoozeUntil !== undefined && snoozeUntil > now,
          'snoozeUntil must be in the future'
        );
      }
      let automaticallyHeld =
        patch.automaticallyHeld === undefined
          ? next.automaticallyHeld === true
          : patch.automaticallyHeld === true;
      if (patch.snoozeUntil !== undefined && patch.snoozeUntil !== null) {
        automaticallyHeld = false;
      }
      if (patch.automaticallyHeld === true) {
        snoozeUntil = undefined;
      }
      assertValid(
        (snoozeUntil !== undefined) !== automaticallyHeld,
        'snoozed cards require exactly one of snoozeUntil or automaticallyHeld'
      );
      next.status = 'snoozed';
      if (snoozeUntil !== undefined) next.snoozeUntil = snoozeUntil;
      else delete next.snoozeUntil;
      if (automaticallyHeld) next.automaticallyHeld = true;
      else delete next.automaticallyHeld;
    }
  }
  next.updatedAt = now;
  const normalized = normalizeBotInboxCardDoc(next, existing.id);
  assertValid(normalized !== undefined, 'invalid Bot inbox card mutation');
  assertValid(
    normalized.id === existing.id &&
      normalized.forUserId === existing.forUserId &&
      normalized.botId === existing.botId &&
      normalized.sourceSessionId === existing.sourceSessionId &&
      normalized.createdAt === existing.createdAt &&
      normalized.engagementSource === existing.engagementSource &&
      (normalized.engagedAt === existing.engagedAt ||
        (patch.engagedAt !== undefined && existing.engagementSource !== 'human')),
    'agent mutation changed an immutable inbox card field'
  );
  return normalized;
}

export function applyHumanInboxAction(
  existing: BotInboxCardDoc,
  action: BotInboxHumanAction,
  now: number
): BotInboxCardDoc {
  assertValid(Number.isFinite(now) && now >= 0, 'now must be a finite timestamp');
  assertValid(
    action.kind !== 'approve_merge',
    'approve_merge requires GitHub execution via BotInboxService'
  );
  assertValid(
    action.kind !== 'submit_secret' && action.kind !== 'decline_secret',
    'secret actions require BotInboxService'
  );
  const prGateAllowed =
    (existing.kind === 'pr_gate' || existing.subject?.kind === 'pr') &&
    (action.kind === 'dismiss' || action.kind === 'snooze' || action.kind === 'unsnooze');
  const secretAllowed =
    existing.kind === 'secret' &&
    (action.kind === 'dismiss' || action.kind === 'snooze' || action.kind === 'unsnooze');
  assertValid(
    isGenericInboxSettleAllowed(existing) || prGateAllowed || secretAllowed,
    'domain inbox cards require their own settlement path'
  );
  const next: BotInboxCardDoc = { ...existing };

  if (action.kind === 'resolve') {
    assertValid(
      existing.status === 'active' || existing.status === 'snoozed',
      'only active or snoozed cards can be resolved'
    );
    validateOptionAnswer(existing, action.optionId);
    const note =
      action.note === undefined
        ? undefined
        : normalizeBoundedText(action.note, BOT_INBOX_RESOLUTION_NOTE_MAX_CHARS);
    next.status = 'resolved';
    next.resolution = {
      ...(action.optionId ? { optionId: action.optionId } : {}),
      ...(note ? { note } : {}),
      ...(action.outcome ? { outcome: action.outcome } : {}),
      ...(action.notifyAgent !== undefined ? { notifyAgent: action.notifyAgent } : {}),
      settledBy: 'human',
      resolvedAt: now,
    };
    next.resolvedAt = now;
    delete next.snoozeUntil;
    delete next.automaticallyHeld;
  } else if (action.kind === 'dismiss') {
    assertValid(
      existing.status === 'active' || existing.status === 'snoozed',
      'only active or snoozed cards can be dismissed'
    );
    const note =
      action.reason === undefined
        ? undefined
        : normalizeBoundedText(action.reason, BOT_INBOX_RESOLUTION_NOTE_MAX_CHARS);
    next.status = 'closed';
    next.resolution = {
      ...(note ? { note } : {}),
      settledBy: 'human',
      resolvedAt: now,
    };
    next.resolvedAt = now;
    delete next.snoozeUntil;
    delete next.automaticallyHeld;
  } else if (action.kind === 'snooze') {
    assertValid(existing.status === 'active', 'only active cards can be snoozed');
    assertValid(
      Number.isFinite(action.until) && action.until > now,
      'snooze time must be in the future'
    );
    next.status = 'snoozed';
    next.snoozeUntil = action.until;
    delete next.automaticallyHeld;
  } else {
    assertValid(existing.status === 'snoozed', 'only snoozed cards can be unsnoozed');
    next.status = 'active';
    delete next.snoozeUntil;
    delete next.automaticallyHeld;
  }

  next.engagementSource = 'human';
  next.engagedAt = now;
  next.updatedAt = now;
  const normalized = normalizeBotInboxCardDoc(next, existing.id);
  assertValid(normalized !== undefined, 'invalid Bot inbox card human action');
  assertValid(
    normalized.id === existing.id &&
      normalized.forUserId === existing.forUserId &&
      normalized.botId === existing.botId &&
      normalized.sourceSessionId === existing.sourceSessionId &&
      normalized.createdAt === existing.createdAt,
    'human action changed an immutable inbox card field'
  );
  return normalized;
}

export function sortBotInboxCards(cards: readonly BotInboxCardDoc[]): BotInboxCardDoc[] {
  return [...cards].sort((left, right) => {
    if (left.priority !== right.priority) return right.priority - left.priority;
    if (left.isBlocking !== right.isBlocking) return left.isBlocking ? -1 : 1;
    if (left.engagedAt !== right.engagedAt) return right.engagedAt - left.engagedAt;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
}

export function selectOpenBotInboxCards(cards: readonly BotInboxCardDoc[]): BotInboxCardDoc[] {
  return sortBotInboxCards(cards.filter(isBotInboxCardOpen));
}

export function selectPrunableBotInboxCardIds(
  cards: Readonly<Record<string, BotInboxCardDoc>>,
  limit: number = BOT_INBOX_RETENTION_LIMIT
): string[] {
  const maxRetained = Math.max(0, Math.floor(limit));
  const settled = Object.values(cards).filter(isBotInboxCardSettled);
  if (settled.length <= maxRetained) return [];
  settled.sort((left, right) => {
    const leftAt = left.resolvedAt ?? left.updatedAt;
    const rightAt = right.resolvedAt ?? right.updatedAt;
    return leftAt - rightAt || left.id.localeCompare(right.id);
  });
  return settled.slice(0, settled.length - maxRetained).map((card) => card.id);
}
