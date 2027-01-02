import { z } from 'zod';
import type { AskUserQuestionPermissionMeta } from './acp/ask-user-question';
import { normalizeBotInboxAttachments, type BotInboxAttachment } from './bot-inbox';
import { normalizeBoundedText, normalizeNonNegativeTimestamp } from './bot-normalize';
import type { SessionId } from './ids';

export const BOT_QUESTION_VERSION = 1 as const;
export const BOT_QUESTION_MAX_QUESTIONS = 6;
export const BOT_QUESTION_MIN_OPTIONS = 2;
export const BOT_QUESTION_MAX_OPTIONS = 8;
export const BOT_QUESTION_STATUSES = ['open', 'answered', 'skipped', 'withdrawn'] as const;
export type BotQuestionStatus = (typeof BOT_QUESTION_STATUSES)[number];

export const BotQuestionOptionSchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    description: z.string().trim().max(500).optional(),
    preview: z.string().max(4000).optional(),
  })
  .strict();
export type BotQuestionOption = z.infer<typeof BotQuestionOptionSchema>;

export const BotQuestionItemSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    header: z.string().trim().min(1).max(60),
    question: z.string().trim().min(1).max(2000),
    options: z.array(BotQuestionOptionSchema).max(BOT_QUESTION_MAX_OPTIONS),
    multiSelect: z.boolean(),
    allowCustomAnswer: z.boolean().optional(),
    optional: z.boolean().optional(),
  })
  .strict();
export type BotQuestionItem = z.infer<typeof BotQuestionItemSchema>;

export type BotQuestionAnswerValue = string | string[];

export type BotQuestionDoc = {
  v: 1;
  id: string;
  sessionId: SessionId | string;
  status: BotQuestionStatus;
  questions: BotQuestionItem[];
  attachments?: BotInboxAttachment[];
  requestedByTurnId?: string;
  createdAt: number;
  updatedAt: number;
  settledAt?: number;
  answers?: Record<string, BotQuestionAnswerValue>;
  note?: string;
};

const normalizeOptions = (raw: unknown): BotQuestionOption[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  if (
    raw.length > 0 &&
    (raw.length < BOT_QUESTION_MIN_OPTIONS || raw.length > BOT_QUESTION_MAX_OPTIONS)
  ) {
    return undefined;
  }
  const out: BotQuestionOption[] = [];
  for (const item of raw) {
    const parsed = BotQuestionOptionSchema.safeParse(item);
    if (!parsed.success) return undefined;
    out.push(parsed.data);
  }
  return out;
};

export const normalizeBotQuestionItem = (
  raw: unknown,
  fallbackId?: string
): BotQuestionItem | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const id = normalizeBoundedText(record.id ?? fallbackId, 128, { collapseWhitespace: true });
  const header = normalizeBoundedText(record.header, 60, { collapseWhitespace: true });
  const question = normalizeBoundedText(record.question, 2000);
  if (!id || !header || !question) return undefined;
  const options = record.options === undefined ? [] : normalizeOptions(record.options);
  if (!options) return undefined;
  const allowCustomAnswer = record.allowCustomAnswer !== false;
  if (options.length === 0 && !allowCustomAnswer) return undefined;
  return {
    id,
    header,
    question,
    options,
    multiSelect: record.multiSelect === true,
    ...(record.allowCustomAnswer === false ? { allowCustomAnswer: false } : {}),
    ...(record.optional === true ? { optional: true } : {}),
  };
};

export const normalizeBotQuestionDoc = (
  raw: unknown,
  fallbackId?: string
): BotQuestionDoc | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.v !== BOT_QUESTION_VERSION) return undefined;
  const id = normalizeBoundedText(record.id ?? fallbackId, 128, { collapseWhitespace: true });
  const sessionId = normalizeBoundedText(record.sessionId, 200, { collapseWhitespace: true });
  if (!id || !sessionId) return undefined;
  const statusResult = z.enum(BOT_QUESTION_STATUSES).safeParse(record.status);
  if (!statusResult.success) return undefined;
  const status = statusResult.data;
  if (
    !Array.isArray(record.questions) ||
    record.questions.length < 1 ||
    record.questions.length > BOT_QUESTION_MAX_QUESTIONS
  ) {
    return undefined;
  }
  const questions: BotQuestionItem[] = [];
  const ids = new Set<string>();
  for (const rawQuestion of record.questions) {
    const question = normalizeBotQuestionItem(rawQuestion);
    if (!question || ids.has(question.id)) return undefined;
    ids.add(question.id);
    questions.push(question);
  }
  const attachments = normalizeBotInboxAttachments(record.attachments, false);
  const createdAt = normalizeNonNegativeTimestamp(record.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(record.updatedAt, createdAt);
  const settledAt =
    typeof record.settledAt === 'number' &&
    Number.isFinite(record.settledAt) &&
    record.settledAt >= 0
      ? record.settledAt
      : undefined;
  const answers =
    record.answers && typeof record.answers === 'object' && !Array.isArray(record.answers)
      ? Object.fromEntries(
          Object.entries(record.answers as Record<string, unknown>).filter(
            (entry): entry is [string, BotQuestionAnswerValue] => {
              const value = entry[1];
              return (
                typeof value === 'string' ||
                (Array.isArray(value) && value.every((item) => typeof item === 'string'))
              );
            }
          )
        )
      : undefined;
  const note = normalizeBoundedText(record.note, 2000);
  const requestedByTurnId = normalizeBoundedText(record.requestedByTurnId, 200, {
    collapseWhitespace: true,
  });
  if (status === 'open' && settledAt !== undefined) return undefined;
  if (status !== 'open' && settledAt === undefined) return undefined;
  if (status === 'answered' && (!answers || Object.keys(answers).length === 0)) return undefined;
  return {
    v: BOT_QUESTION_VERSION,
    id,
    sessionId,
    status,
    questions,
    ...(attachments ? { attachments } : {}),
    ...(requestedByTurnId ? { requestedByTurnId } : {}),
    createdAt,
    updatedAt,
    ...(settledAt !== undefined ? { settledAt } : {}),
    ...(answers ? { answers } : {}),
    ...(note ? { note } : {}),
  };
};

export const createBotQuestionDoc = (input: {
  id: string;
  sessionId: SessionId | string;
  questions: readonly unknown[];
  attachments?: readonly BotInboxAttachment[];
  requestedByTurnId?: string;
  createdAt: number;
}): BotQuestionDoc => {
  const raw = {
    v: BOT_QUESTION_VERSION,
    id: input.id,
    sessionId: input.sessionId,
    status: 'open',
    questions: input.questions,
    ...(input.attachments ? { attachments: input.attachments } : {}),
    ...(input.requestedByTurnId ? { requestedByTurnId: input.requestedByTurnId } : {}),
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
  };
  const normalized = normalizeBotQuestionDoc(raw);
  if (!normalized) throw new Error('Invalid Bot question');
  return normalized;
};

export const validateBotQuestionAnswers = (
  doc: BotQuestionDoc,
  answers: Record<string, BotQuestionAnswerValue>
): void => {
  for (const question of doc.questions) {
    if (question.optional) continue;
    const value = answers[question.id];
    if (value === undefined) throw new Error(`question ${question.id} requires an answer`);
    if (question.multiSelect) {
      if (!Array.isArray(value))
        throw new Error(`question ${question.id} requires multiple selections`);
    } else if (Array.isArray(value)) {
      throw new Error(`question ${question.id} accepts a single answer`);
    }
    if (Array.isArray(value) && value.some((item) => typeof item !== 'string')) {
      throw new Error(`question ${question.id} has an invalid answer`);
    }
  }
};

export const settleBotQuestionDoc = (
  existing: BotQuestionDoc,
  input: {
    status: Exclude<BotQuestionStatus, 'open'>;
    answers?: Record<string, BotQuestionAnswerValue>;
    note?: string;
  },
  now: number
): BotQuestionDoc => {
  if (existing.status !== 'open') throw new Error('Bot question is already settled');
  if (input.status === 'answered') {
    if (!input.answers) throw new Error('answered question requires answers');
    validateBotQuestionAnswers(existing, input.answers);
  }
  if (input.status === 'skipped' && input.answers && Object.keys(input.answers).length > 0) {
    validateBotQuestionAnswers(existing, input.answers);
  }
  const note = normalizeBoundedText(input.note, 2000);
  const next: BotQuestionDoc = {
    ...existing,
    status: input.status,
    updatedAt: now,
    settledAt: now,
    ...(input.status === 'answered' && input.answers ? { answers: input.answers } : {}),
    ...(input.status === 'skipped' && input.answers ? { answers: input.answers } : {}),
    ...(note ? { note } : {}),
  };
  const normalized = normalizeBotQuestionDoc(next, existing.id);
  if (!normalized) throw new Error('Invalid settled Bot question');
  return normalized;
};

export const toAskUserQuestionMeta = (doc: BotQuestionDoc): AskUserQuestionPermissionMeta => ({
  source: 'lody',
  version: 1,
  allowCustomAnswer: doc.questions.some((question) => question.allowCustomAnswer !== false),
  questions: doc.questions.map((question) => ({
    id: question.id,
    header: question.header,
    question: question.question,
    options: question.options,
    multiSelect: question.multiSelect,
    allowCustomAnswer: question.allowCustomAnswer,
  })),
});

export const BotQuestionHumanActionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('answer'),
      questionId: z.string().trim().min(1).max(128),
      answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
      note: z.string().trim().max(2000).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('skip'),
      questionId: z.string().trim().min(1).max(128),
      note: z.string().trim().max(2000).optional(),
    })
    .strict(),
]);
export type BotQuestionHumanAction = z.infer<typeof BotQuestionHumanActionSchema>;
