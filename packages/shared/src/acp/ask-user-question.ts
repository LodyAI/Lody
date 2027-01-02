import type {
  CreateElicitationRequest,
  CreateElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import type {
  LodyElicitationAnswer,
  LodyElicitationMeta,
  LodyElicitationOption,
  LodyElicitationQuestion,
} from 'acp-extension-core';

import type { PermissionOutcome } from '../message';

export type AskUserQuestionOption = LodyElicitationOption;

export type AskUserQuestionSource = 'lody' | 'claude' | 'codex';

export type AskUserQuestion = LodyElicitationQuestion;

export type AskUserQuestionPermissionMeta = {
  source: AskUserQuestionSource;
  version: number;
  allowCustomAnswer: boolean;
  questions: AskUserQuestion[];
  /** Absolute server-aligned time when the provider will continue without an answer. */
  autoResolveAt?: number;
  /** Non-blocking question that remains answerable across normal turn completion. */
  delivery?: 'async';
};

export type AskUserQuestionAnswerValue = LodyElicitationAnswer;
export type AskUserQuestionAnswers = Record<string, AskUserQuestionAnswerValue>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const getBooleanField = (
  value: Record<string, unknown>,
  camelCaseKey: string,
  snakeCaseKey: string
): boolean => value[camelCaseKey] === true || value[snakeCaseKey] === true;

const getClaudeCodeMeta = (meta: unknown): Record<string, unknown> | null => {
  if (!isRecord(meta)) return null;
  const claudeCode = meta.claudeCode;
  return isRecord(claudeCode) ? claudeCode : null;
};

const getCodexMeta = (meta: unknown): Record<string, unknown> | null => {
  if (!isRecord(meta)) return null;
  const codex = meta.codex;
  return isRecord(codex) ? codex : null;
};

const getLodyMeta = (meta: unknown): Record<string, unknown> | null => {
  if (!isRecord(meta)) return null;
  const lody = meta.lody;
  return isRecord(lody) ? lody : null;
};

export const getLodyElicitationMeta = (meta: unknown): Record<string, unknown> | null => {
  const lody = getLodyMeta(meta);
  const elicitation = lody?.elicitation;
  return isRecord(elicitation) && elicitation.version === 1 ? elicitation : null;
};

export function isAsyncAskUserQuestionPermissionMeta(meta: unknown): boolean {
  return getCodexMeta(meta)?.delivery === 'async';
}

export function isAsyncAskUserQuestionPermissionRequest(
  request: RequestPermissionRequest
): boolean {
  return isAsyncAskUserQuestionPermissionMeta((request as { _meta?: unknown })._meta);
}

/**
 * Return a shallow-cloned permission `_meta` with all provider auto-resolve
 * deadline fields removed, or the original reference when none are present.
 */
export function stripAskUserQuestionAutoResolveMeta(
  meta: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  let changed = false;
  let next = meta;
  const ensureCloned = () => {
    if (!changed) {
      next = { ...meta };
      changed = true;
    }
  };
  const stripKeys = (
    container: Record<string, unknown>,
    keys: readonly string[]
  ): Record<string, unknown> => {
    let containerChanged = false;
    let cloned = container;
    for (const key of keys) {
      if (Object.hasOwn(cloned, key)) {
        if (!containerChanged) {
          cloned = { ...container };
          containerChanged = true;
        }
        delete cloned[key];
      }
    }
    return containerChanged ? cloned : container;
  };
  const deadlineKeys = [
    'autoResolveAtEpochSeconds',
    'autoResolveAt',
    'autoResolveAfterSeconds',
  ] as const;

  const lody = getLodyMeta(next);
  if (lody && isRecord(lody.elicitation)) {
    const stripped = stripKeys(lody.elicitation, deadlineKeys);
    if (stripped !== lody.elicitation) {
      ensureCloned();
      next.lody = { ...lody, elicitation: stripped };
    }
  }
  const v2Elic = next['ai.lody/elicitation'];
  if (isRecord(v2Elic)) {
    const stripped = stripKeys(v2Elic, deadlineKeys);
    if (stripped !== v2Elic) {
      ensureCloned();
      next['ai.lody/elicitation'] = stripped;
    }
  }
  const codex = getCodexMeta(next);
  if (codex && isRecord(codex.requestUserInput)) {
    const stripped = stripKeys(codex.requestUserInput, deadlineKeys);
    if (stripped !== codex.requestUserInput) {
      ensureCloned();
      next.codex = { ...codex, requestUserInput: stripped };
    }
  }
  return changed ? next : meta;
}

export function parseAskUserQuestionPermissionMeta(
  meta: unknown
): AskUserQuestionPermissionMeta | null {
  const withDelivery = (
    parsed: AskUserQuestionPermissionMeta | null
  ): AskUserQuestionPermissionMeta | null =>
    parsed && isAsyncAskUserQuestionPermissionMeta(meta)
      ? { ...parsed, delivery: 'async' }
      : parsed;

  const lody = getLodyMeta(meta);
  if (lody) {
    const parsed = parseLodyElicitationPermissionMeta(lody);
    if (parsed) return withDelivery(parsed);
    if (isRecord(lody.elicitation) && lody.elicitation.version === 1) return null;
  }

  const claudeCode = getClaudeCodeMeta(meta);
  if (claudeCode) {
    return withDelivery(parseClaudeAskUserQuestionPermissionMeta(claudeCode));
  }

  const codex = getCodexMeta(meta);
  if (codex) {
    return withDelivery(parseCodexRequestUserInputPermissionMeta(codex));
  }

  return null;
}

function parseLodyElicitationPermissionMeta(
  lody: Record<string, unknown>
): AskUserQuestionPermissionMeta | null {
  const raw = lody.elicitation;
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.questions)) return null;
  const questions = parsePermissionQuestions(raw.questions);
  if (!questions) return null;
  return {
    source: 'lody',
    version: 1,
    allowCustomAnswer: questions.some((question) => question.allowCustomAnswer === true),
    questions,
    ...(typeof raw.autoResolveAtEpochSeconds === 'number' &&
    Number.isFinite(raw.autoResolveAtEpochSeconds)
      ? { autoResolveAt: raw.autoResolveAtEpochSeconds * 1000 }
      : // One-release compatibility for the pre-Core millisecond field.
        typeof raw.autoResolveAt === 'number' && Number.isFinite(raw.autoResolveAt)
        ? { autoResolveAt: raw.autoResolveAt }
        : {}),
  };
}

function parsePermissionQuestions(rawQuestions: unknown[]): AskUserQuestion[] | null {
  if (rawQuestions.length === 0) return null;
  const questions: AskUserQuestion[] = [];
  for (const rawQuestion of rawQuestions) {
    if (!isRecord(rawQuestion)) return null;
    if (typeof rawQuestion.question !== 'string' || typeof rawQuestion.header !== 'string') {
      return null;
    }
    if (!Array.isArray(rawQuestion.options)) return null;
    const note = rawQuestion.note;
    if (
      note !== undefined &&
      (!isRecord(note) ||
        typeof note.fieldId !== 'string' ||
        !note.fieldId.trim() ||
        (note.title !== undefined && typeof note.title !== 'string') ||
        (note.description !== undefined && typeof note.description !== 'string') ||
        (note.isSecret !== undefined && typeof note.isSecret !== 'boolean'))
    )
      return null;
    const options: AskUserQuestionOption[] = [];
    for (const rawOption of rawQuestion.options) {
      if (!isRecord(rawOption) || typeof rawOption.label !== 'string') return null;
      options.push({
        label: rawOption.label,
        ...(typeof rawOption.description === 'string'
          ? { description: rawOption.description }
          : {}),
        ...(typeof rawOption.preview === 'string' ? { preview: rawOption.preview } : {}),
      });
    }
    questions.push({
      ...(typeof rawQuestion.id === 'string' ? { id: rawQuestion.id } : {}),
      question: rawQuestion.question,
      header: rawQuestion.header,
      options,
      multiSelect: rawQuestion.multiSelect === true,
      ...(typeof rawQuestion.allowCustomAnswer === 'boolean'
        ? { allowCustomAnswer: rawQuestion.allowCustomAnswer }
        : {}),
      ...(rawQuestion.isSecret === true ? { isSecret: true } : {}),
      ...(isRecord(note)
        ? {
            note: {
              fieldId: note.fieldId as string,
              ...(typeof note.title === 'string' ? { title: note.title } : {}),
              ...(typeof note.description === 'string' ? { description: note.description } : {}),
              ...(note.isSecret === true ? { isSecret: true } : {}),
            },
          }
        : {}),
    });
  }
  return hasValidNoteKeys(questions) ? questions : null;
}

/** Stored metadata must not let an auxiliary field shadow any question or note. */
function hasValidNoteKeys(questions: readonly AskUserQuestion[]): boolean {
  if (!questions.some((question) => question.note)) return true;
  // Note-bearing records require explicit ids, so legacy answer-key fallback
  // and its repeated uniqueness scans cannot contribute a valid key here.
  const used = new Set(questions.map((question) => question.id));
  if (used.size !== questions.length || questions.some((question) => !question.id?.trim()))
    return false;
  for (const question of questions) {
    if (!question.note) continue;
    if (!question.note.fieldId.trim() || used.has(question.note.fieldId)) return false;
    used.add(question.note.fieldId);
  }
  return true;
}

function parseClaudeAskUserQuestionPermissionMeta(
  claudeCode: Record<string, unknown>
): AskUserQuestionPermissionMeta | null {
  const raw = claudeCode.askUserQuestion;
  if (!isRecord(raw)) return null;

  const rawQuestions = raw.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;

  const questions: AskUserQuestion[] = [];
  for (const rawQuestion of rawQuestions) {
    if (!isRecord(rawQuestion)) return null;
    if (typeof rawQuestion.question !== 'string') return null;
    if (typeof rawQuestion.header !== 'string') return null;
    if (!Array.isArray(rawQuestion.options)) return null;

    const options: AskUserQuestionOption[] = [];
    for (const rawOption of rawQuestion.options) {
      if (!isRecord(rawOption)) return null;
      if (typeof rawOption.label !== 'string') return null;
      options.push({
        label: rawOption.label,
        ...(typeof rawOption.description === 'string'
          ? { description: rawOption.description }
          : {}),
        ...(typeof rawOption.preview === 'string' ? { preview: rawOption.preview } : {}),
      });
    }

    questions.push({
      question: rawQuestion.question,
      header: rawQuestion.header,
      options,
      multiSelect: rawQuestion.multiSelect === true,
    });
  }

  return {
    source: 'claude',
    version: typeof raw.version === 'number' && Number.isFinite(raw.version) ? raw.version : 1,
    allowCustomAnswer: raw.allowCustomAnswer === true,
    questions,
  };
}

function parseCodexRequestUserInputPermissionMeta(
  codex: Record<string, unknown>
): AskUserQuestionPermissionMeta | null {
  const raw = codex.requestUserInput;
  if (!isRecord(raw)) return null;

  const rawQuestions = raw.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null;

  const questions: AskUserQuestion[] = [];
  for (const rawQuestion of rawQuestions) {
    if (!isRecord(rawQuestion)) return null;
    if (typeof rawQuestion.id !== 'string') return null;
    if (typeof rawQuestion.question !== 'string') return null;
    if (typeof rawQuestion.header !== 'string') return null;

    const rawOptions = rawQuestion.options;
    const options: AskUserQuestionOption[] = [];
    if (rawOptions !== undefined) {
      if (!Array.isArray(rawOptions)) return null;
      for (const rawOption of rawOptions) {
        if (!isRecord(rawOption)) return null;
        if (typeof rawOption.label !== 'string') return null;
        options.push({
          label: rawOption.label,
          ...(typeof rawOption.description === 'string'
            ? { description: rawOption.description }
            : {}),
        });
      }
    }

    questions.push({
      id: rawQuestion.id,
      question: rawQuestion.question,
      header: rawQuestion.header,
      options,
      multiSelect: false,
      allowCustomAnswer:
        getBooleanField(rawQuestion, 'isOther', 'is_other') ||
        rawQuestion.allowCustomAnswer === true,
      isSecret: getBooleanField(rawQuestion, 'isSecret', 'is_secret'),
    });
  }

  return {
    source: 'codex',
    version: 1,
    allowCustomAnswer: questions.some((question) => question.allowCustomAnswer === true),
    questions,
    ...(typeof raw.autoResolveAt === 'number' && Number.isFinite(raw.autoResolveAt)
      ? { autoResolveAt: raw.autoResolveAt }
      : {}),
  };
}

export function isAskUserQuestionPermissionMeta(meta: unknown): boolean {
  return parseAskUserQuestionPermissionMeta(meta) !== null;
}

export function isAskUserQuestionPermissionRequest(request: RequestPermissionRequest): boolean {
  return isAskUserQuestionPermissionMeta((request as { _meta?: unknown })._meta);
}

export function getAskUserQuestionDisplayTitle(meta: unknown): string | undefined {
  const parsed = parseAskUserQuestionPermissionMeta(meta);
  if (!parsed) return undefined;

  for (const question of parsed.questions) {
    const title = question.question.trim() || question.header.trim();
    if (title) return title;
  }
  return undefined;
}

export function getAskUserQuestionPermissionDisplayTitle(
  request: RequestPermissionRequest
): string | undefined {
  return getAskUserQuestionDisplayTitle((request as { _meta?: unknown })._meta);
}

const isUniqueNonEmptyQuestionField = (
  questions: readonly AskUserQuestion[],
  value: string,
  getValue: (question: AskUserQuestion) => string
): boolean =>
  value.trim().length > 0 &&
  questions.filter((question) => getValue(question) === value).length === 1;

export function getAskUserQuestionAnswerKey(
  questions: readonly AskUserQuestion[],
  index: number
): string {
  const question = questions[index];
  if (!question) return String(index);

  if (
    question.id &&
    isUniqueNonEmptyQuestionField(questions, question.id, (item) => item.id ?? '')
  ) {
    return question.id;
  }

  if (isUniqueNonEmptyQuestionField(questions, question.question, (item) => item.question)) {
    return question.question;
  }

  if (isUniqueNonEmptyQuestionField(questions, question.header, (item) => item.header)) {
    return question.header;
  }

  return String(index);
}

const getCodexOutcomeAnswers = (outcomeMeta: unknown): Record<string, unknown> | null => {
  const codex = getCodexMeta(outcomeMeta);
  const requestUserInput =
    codex && isRecord(codex.requestUserInput) ? codex.requestUserInput : null;
  return requestUserInput && isRecord(requestUserInput.answers) ? requestUserInput.answers : null;
};

const getClaudeOutcomeAnswers = (outcomeMeta: unknown): Record<string, unknown> | null => {
  const claudeCode = getClaudeCodeMeta(outcomeMeta);
  const askUserQuestion =
    claudeCode && isRecord(claudeCode.askUserQuestion) ? claudeCode.askUserQuestion : null;
  return askUserQuestion && isRecord(askUserQuestion.answers) ? askUserQuestion.answers : null;
};

const getLodyOutcomeAnswers = (outcomeMeta: unknown): Record<string, unknown> | null => {
  const lody = getLodyMeta(outcomeMeta);
  const elicitation = lody && isRecord(lody.elicitation) ? lody.elicitation : null;
  return elicitation && isRecord(elicitation.answers) ? elicitation.answers : null;
};

export function extractAskUserQuestionAnswersFromOutcome(
  meta: AskUserQuestionPermissionMeta,
  outcome: { _meta?: Record<string, unknown> | null } | null | undefined
): AskUserQuestionAnswers | null {
  if (!outcome || !isRecord(outcome._meta) || !hasValidNoteKeys(meta.questions)) return null;

  // Permission requests are durable and may be answered by a renderer from
  // before the Core metadata migration. Prefer the canonical response, then
  // accept either provider-specific compatibility shape regardless of which
  // namespace the request itself used.
  const answerSources = [
    { source: 'lody' as const, answers: getLodyOutcomeAnswers(outcome._meta) },
    { source: 'codex' as const, answers: getCodexOutcomeAnswers(outcome._meta) },
    { source: 'claude' as const, answers: getClaudeOutcomeAnswers(outcome._meta) },
  ];
  const answerSource = answerSources.find(({ answers }) => answers !== null);
  if (!answerSource?.answers) return null;

  const result: AskUserQuestionAnswers = Object.create(null);
  for (const [index, question] of meta.questions.entries()) {
    if (question.note && answerSource.source === 'lody') {
      const note = answerSource.answers[question.note.fieldId];
      if (typeof note === 'string' && note.trim()) result[question.note.fieldId] = note;
    }
    const key = getAskUserQuestionAnswerKey(meta.questions, index);
    // Legacy Claude answers were keyed without the Core field id, normally by
    // question text. Translate that lookup back onto the canonical answer key.
    const sourceKey =
      answerSource.source === 'claude'
        ? getAskUserQuestionAnswerKey(
            meta.questions.map(({ id: _id, ...item }) => item),
            index
          )
        : key;
    const raw = answerSource.answers[sourceKey];
    if (raw === undefined) continue;

    if (answerSource.source === 'codex') {
      if (!isRecord(raw)) continue;
      const inner = raw.answers;
      if (!Array.isArray(inner)) continue;
      const values = inner.filter((value): value is string => typeof value === 'string');
      if (values.length === 0) continue;
      result[key] = question.multiSelect ? values : (values[0] ?? '');
    } else if (typeof raw === 'string') {
      result[key] = raw;
    } else if (Array.isArray(raw)) {
      const values = raw.filter((value): value is string => typeof value === 'string');
      if (values.length === 0) continue;
      result[key] = question.multiSelect ? values : (values[0] ?? '');
    }
  }
  return Object.keys(result).length > 0 ? result : null;
}

export function createAskUserQuestionPermissionOutcome(
  optionId: string,
  answers: AskUserQuestionAnswers,
  metaOrSource: AskUserQuestionPermissionMeta | AskUserQuestionSource = 'claude'
): PermissionOutcome {
  const source = typeof metaOrSource === 'string' ? metaOrSource : metaOrSource.source;
  if (source === 'lody') {
    const elicitation = { version: 1, answers } satisfies LodyElicitationMeta;
    return {
      outcome: 'selected',
      optionId,
      _meta: { lody: { elicitation } },
    };
  }
  if (source === 'codex') {
    const codexAnswers: Record<string, { answers: string[] }> = {};
    for (const [key, value] of Object.entries(answers)) {
      codexAnswers[key] = {
        answers: Array.isArray(value) ? value : [value],
      };
    }
    return {
      outcome: 'selected',
      optionId,
      _meta: {
        codex: {
          requestUserInput: {
            answers: codexAnswers,
          },
        },
      },
    };
  }

  return {
    outcome: 'selected',
    optionId,
    _meta: {
      claudeCode: {
        askUserQuestion: {
          answers,
        },
      },
    },
  };
}

// Elicitation bridge (acp-extension-claude >= 0.44.0)
//
// As of 0.44.0 Claude no longer surfaces AskUserQuestion as a permission
// request with `_meta.claudeCode.askUserQuestion`; it renders the questions as
// an ACP *form elicitation* (`elicitation/create`) instead, and the tool is
// disabled entirely unless the client advertises `elicitation.form`.
//
// Rather than build a parallel elicitation UI/persistence path, we bridge the
// form elicitation onto the existing AskUserQuestion permission flow: parse the
// requested JSON-schema form back into `AskUserQuestionPermissionMeta`, reuse
// the unchanged permission UI, then fold the user's answers back into a
// `CreateElicitationResponse`. Rejected: a native elicitation path would
// duplicate the question card, history persistence, and outcome wiring for no
// behavioral gain.

type ElicitationChoiceField = {
  key: string;
  choices: Array<{ label: string; value: string }>;
  multiSelect: boolean;
};

/**
 * Parsed questions retain their schema keys and private choice mappings so
 * readable permission answers can be translated back into the original form.
 */
export type AskUserQuestionElicitation = {
  meta: AskUserQuestionPermissionMeta;
  fieldKeys: string[];
  customFieldKeys?: Array<string | undefined>;
  /** Droid's wire values are private to the active request, not displayed labels. */
  droidFields?: ElicitationChoiceField[];
  /** Native agy also uses private IDs, but custom answers omit the selected field. */
  antigravityFields?: ElicitationChoiceField[];
  autoResolutionMs?: number | null;
  /** Non-blocking question that remains answerable across normal turn completion. */
  delivery?: 'async';
};

type EnumOptionLike = {
  const: string;
  title?: string;
  description?: string;
  _meta?: unknown;
};

const isEnumOption = (value: unknown): value is EnumOptionLike =>
  isRecord(value) && typeof value.const === 'string';

/**
 * The list of `{ const, title }` enum options for a form property, drawn from a
 * single-select `oneOf`/`enum` or a multi-select `items.anyOf`/`items.enum`.
 * Returns `null` when the property carries no enum (i.e. it is a free-text
 * field, not a question).
 */
const getEnumOptionSource = (prop: Record<string, unknown>): unknown[] | null => {
  if (Array.isArray(prop.oneOf)) return prop.oneOf;
  if (Array.isArray(prop.enum)) return prop.enum;
  const items = prop.items;
  if (isRecord(items)) {
    if (Array.isArray(items.anyOf)) return items.anyOf;
    if (Array.isArray(items.enum)) return items.enum;
  }
  return null;
};

const isQuestionProperty = (prop: unknown): prop is Record<string, unknown> =>
  isRecord(prop) && getEnumOptionSource(prop) !== null;

const isFreeTextProperty = (prop: unknown): boolean =>
  isRecord(prop) &&
  prop.type === 'string' &&
  !Array.isArray(prop.oneOf) &&
  !Array.isArray(prop.enum);

const isMultiSelectProperty = (prop: Record<string, unknown>): boolean =>
  prop.type === 'array' || isRecord(prop.items);

const parseElicitationOptions = (source: unknown[]): AskUserQuestionOption[] => {
  const options: AskUserQuestionOption[] = [];
  for (const entry of source) {
    if (typeof entry === 'string') {
      options.push({ label: entry });
      continue;
    }
    if (!isEnumOption(entry)) continue;
    const label = entry.const;
    const title = typeof entry.title === 'string' ? entry.title : '';
    // The agent encodes an option's description as `${label} — ${description}`
    // in the enum title (and uses the bare label when there is no description).
    const separator = `${label} — `;
    const description =
      typeof entry.description === 'string' && entry.description.trim()
        ? entry.description
        : title && title !== label
          ? title.startsWith(separator)
            ? title.slice(separator.length)
            : title
          : undefined;
    const preview = getLodyElicitationMeta(entry._meta)?.preview;
    options.push({
      label,
      ...(description ? { description } : {}),
      ...(typeof preview === 'string' ? { preview } : {}),
    });
  }
  return options;
};

/**
 * Droid's AskUser form pairs option IDs with visible labels and a companion
 * `question_N_other` field. Recognize only its complete, required form shape;
 * arbitrary ACP forms and Core's explicit note associations stay unchanged.
 */
function parseDroidElicitation(schema: Record<string, unknown>): AskUserQuestionElicitation | null {
  if (!isRecord(schema.properties) || !Array.isArray(schema.required)) return null;
  const properties = schema.properties;
  const required = schema.required;
  const entries = Object.entries(properties).filter(([key]) => /^question_\d+$/.test(key));
  if (entries.length === 0 || schema.required.length !== entries.length) return null;
  if (entries.some(([key]) => !required.includes(key))) return null;
  const consumed = new Set<string>();
  const questions: AskUserQuestion[] = [];
  const fields: NonNullable<AskUserQuestionElicitation['droidFields']> = [];
  for (const [key, prop] of entries) {
    if (
      !isRecord(prop) ||
      typeof prop.title !== 'string' ||
      typeof prop.description !== 'string' ||
      !prop.description.trim()
    )
      return null;
    consumed.add(key);
    const source = getEnumOptionSource(prop);
    const multiSelect = prop.type === 'array';
    if (source === null) {
      if (prop.type !== 'string') return null;
      questions.push({
        id: key,
        header: prop.title,
        question: prop.description,
        options: [],
        multiSelect: false,
        allowCustomAnswer: true,
      });
      fields.push({ key, choices: [], multiSelect: false });
      continue;
    }
    if (
      (multiSelect
        ? !isRecord(prop.items) || !Array.isArray(prop.items.anyOf)
        : prop.type !== 'string' || !Array.isArray(prop.oneOf)) ||
      !isFreeTextProperty(properties[`${key}_other`])
    )
      return null;
    const choices: Array<{ label: string; value: string }> = [];
    let otherCount = 0;
    for (const entry of source) {
      if (!isEnumOption(entry) || typeof entry.title !== 'string' || !entry.title.trim())
        return null;
      if (entry.const === 'other') {
        otherCount++;
        continue;
      }
      if (!/^option_\d+$/.test(entry.const)) return null;
      choices.push({ label: entry.title, value: entry.const });
    }
    if (
      otherCount !== 1 ||
      choices.length === 0 ||
      new Set(choices.map((choice) => choice.label)).size !== choices.length ||
      new Set(choices.map((choice) => choice.value)).size !== choices.length
    )
      return null;
    consumed.add(`${key}_other`);
    questions.push({
      id: key,
      header: prop.title,
      question: prop.description,
      options: choices.map(({ label }) => ({ label })),
      multiSelect,
      allowCustomAnswer: true,
    });
    fields.push({ key, choices, multiSelect });
  }
  if (Object.keys(properties).some((key) => !consumed.has(key))) return null;
  return {
    meta: { source: 'lody', version: 1, allowCustomAnswer: true, questions },
    fieldKeys: fields.map((field) => field.key),
    droidFields: fields,
  };
}

/** Keep private wire IDs out of permission history and map them only on reply. */
function buildMappedElicitationResponse(
  fields: ElicitationChoiceField[],
  answers: AskUserQuestionAnswers,
  includeOtherOption: boolean
): CreateElicitationResponse {
  const content: Record<string, string | string[]> = Object.create(null);
  for (const field of fields) {
    const answer = answers[field.key];
    if (field.choices.length === 0) {
      if (typeof answer !== 'string' || !answer.trim()) return { action: 'cancel' };
      content[field.key] = answer;
      continue;
    }
    if (typeof answer !== 'string' && !Array.isArray(answer)) return { action: 'cancel' };
    const values = Array.isArray(answer) ? answer : [answer];
    if (
      (!field.multiSelect && values.length !== 1) ||
      values.length === 0 ||
      new Set(values).size !== values.length
    )
      return { action: 'cancel' };
    const selected: string[] = [];
    let custom: string | undefined;
    for (const value of values) {
      if (typeof value !== 'string' || !value.trim()) return { action: 'cancel' };
      const choice = field.choices.find((entry) => entry.label === value);
      if (choice) selected.push(choice.value);
      else {
        if (custom !== undefined) return { action: 'cancel' };
        custom = value;
        if (includeOtherOption) selected.push('other');
      }
    }
    if (selected.length > 0) content[field.key] = field.multiSelect ? selected : selected[0]!;
    if (custom !== undefined) content[`${field.key}_other`] = custom;
  }
  return { action: 'accept', content };
}

/** Native agy puts the prompt in title and choices in numbered oneOf/anyOf entries. */
function parseAntigravityElicitation(
  schema: Record<string, unknown>
): AskUserQuestionElicitation | null {
  const properties = schema.properties;
  if (schema.type !== 'object' || !isRecord(properties)) return null;
  const entries = Object.entries(properties).filter(([key]) => /^q[1-9]\d*$/.test(key));
  if (entries.length === 0) return null;
  const consumed = new Set<string>();
  const questions: AskUserQuestion[] = [];
  const fields: ElicitationChoiceField[] = [];
  for (const [key, prop] of entries) {
    if (!isRecord(prop) || typeof prop.title !== 'string' || !prop.title.trim()) return null;
    const multiSelect = prop.type === 'array';
    const source = getEnumOptionSource(prop);
    if (
      !source?.length ||
      (multiSelect
        ? !isRecord(prop.items) || !Array.isArray(prop.items.anyOf)
        : prop.type !== 'string' || !Array.isArray(prop.oneOf)) ||
      !isFreeTextProperty(properties[`${key}_other`])
    )
      return null;
    const choices: ElicitationChoiceField['choices'] = [];
    for (const [index, entry] of source.entries()) {
      if (
        !isEnumOption(entry) ||
        entry.const !== String(index + 1) ||
        typeof entry.title !== 'string' ||
        !entry.title.trim()
      )
        return null;
      choices.push({ label: entry.title, value: entry.const });
    }
    if (new Set(choices.map((choice) => choice.label)).size !== choices.length) return null;
    consumed.add(key);
    consumed.add(`${key}_other`);
    questions.push({
      id: key,
      header: '',
      question: prop.title,
      options: choices.map(({ label }) => ({ label })),
      multiSelect,
      allowCustomAnswer: true,
    });
    fields.push({ key, choices, multiSelect });
  }
  if (Object.keys(properties).some((key) => !consumed.has(key))) return null;
  return {
    meta: { source: 'lody', version: 1, allowCustomAnswer: true, questions },
    fieldKeys: fields.map((field) => field.key),
    antigravityFields: fields,
  };
}

/**
 * Parse supported ACP question forms into shared permission metadata. Native
 * agy requires explicit provider provenance because its numbered values and
 * title-only prompts have different semantics from legacy Claude forms.
 */
export function parseAskUserQuestionElicitationRequest(
  request: CreateElicitationRequest,
  provider?: 'antigravity'
): AskUserQuestionElicitation | null {
  if (!isRecord(request) || request.mode !== 'form') return null;

  const schema = request.requestedSchema;
  if (!isRecord(schema) || !isRecord(schema.properties)) return null;
  if (provider === 'antigravity' && !getLodyElicitationMeta(request._meta))
    return parseAntigravityElicitation(schema);
  if (
    request.message === 'Droid needs your answers to continue.' &&
    !getLodyElicitationMeta(request._meta)
  )
    return parseDroidElicitation(schema);

  const entries = Object.entries(schema.properties);
  const requestMeta = getLodyElicitationMeta(request._meta);
  const customFieldKeyByQuestionId = new Map<string, string>();
  const noteFieldKeyByQuestionId = new Map<string, string>();
  const associatedFields = new Set<string>();
  for (const [key, prop] of entries) {
    if (!isRecord(prop)) continue;
    const rawMeta = getLodyMeta(prop._meta)?.elicitation;
    if (isRecord(rawMeta) && rawMeta.noteFor !== undefined && rawMeta.version !== 1) return null;
    const meta = getLodyElicitationMeta(prop._meta);
    if (!meta || (meta.noteFor === undefined && meta.customAnswerFor === undefined)) continue;
    if (meta.noteFor !== undefined && meta.customAnswerFor !== undefined) return null;
    const target = meta.noteFor ?? meta.customAnswerFor;
    const fields =
      meta.noteFor !== undefined ? noteFieldKeyByQuestionId : customFieldKeyByQuestionId;
    if (
      typeof target !== 'string' ||
      !target.trim() ||
      !key.trim() ||
      key === target ||
      !isFreeTextProperty(prop) ||
      fields.has(target)
    )
      return null;
    if (
      meta.noteFor !== undefined &&
      Array.isArray(schema.required) &&
      schema.required.includes(key)
    )
      return null;
    fields.set(target, key);
    associatedFields.add(key);
  }
  const isLodyForm = requestMeta !== null || associatedFields.size > 0;
  const questionEntries = entries.filter(([key, prop]) => {
    if (!isRecord(prop)) return false;
    if (associatedFields.has(key)) return false;
    return isQuestionProperty(prop) || (isLodyForm && isFreeTextProperty(prop));
  });
  if (questionEntries.length === 0) return null;
  const questionIds = new Set(questionEntries.map(([key]) => key));
  for (const target of [...customFieldKeyByQuestionId.keys(), ...noteFieldKeyByQuestionId.keys()]) {
    if (!questionIds.has(target)) return null;
  }
  if (associatedFields.size > 0 && questionEntries.some(([key]) => !key.trim())) return null;

  const singleQuestion = questionEntries.length === 1;
  const allowCustomAnswer = isLodyForm
    ? questionEntries.some(
        ([key, prop]) =>
          isRecord(prop) &&
          (getEnumOptionSource(prop) === null || customFieldKeyByQuestionId.has(key))
      )
    : entries.some(([, prop]) => isFreeTextProperty(prop));
  const message = typeof request.message === 'string' ? request.message : '';

  const questions: AskUserQuestion[] = [];
  const fieldKeys: string[] = [];
  const customFieldKeys: Array<string | undefined> = [];
  for (const [key, prop] of questionEntries) {
    if (!isRecord(prop)) continue;
    const source = getEnumOptionSource(prop);
    const header = typeof prop.title === 'string' ? prop.title : '';
    const description = typeof prop.description === 'string' ? prop.description : '';
    const noteFieldId = noteFieldKeyByQuestionId.get(key);
    const noteProp = noteFieldId === undefined ? undefined : schema.properties[noteFieldId];
    // Core forms carry each prompt in the field description, even for one
    // question. Legacy Claude single-question forms use the request message.
    const question =
      singleQuestion && !isLodyForm
        ? message || description || header
        : description || message || header;

    questions.push({
      ...(isLodyForm ? { id: key } : {}),
      question,
      header,
      options: source ? parseElicitationOptions(source) : [],
      multiSelect: isMultiSelectProperty(prop),
      ...(isLodyForm
        ? { allowCustomAnswer: source === null || customFieldKeyByQuestionId.has(key) }
        : {}),
      ...(isLodyForm && getLodyElicitationMeta(prop._meta)?.secret === true
        ? { isSecret: true }
        : {}),
      ...(noteFieldId !== undefined && isRecord(noteProp)
        ? {
            note: {
              fieldId: noteFieldId,
              ...(typeof noteProp.title === 'string' ? { title: noteProp.title } : {}),
              ...(typeof noteProp.description === 'string'
                ? { description: noteProp.description }
                : {}),
              ...(getLodyElicitationMeta(noteProp._meta)?.secret === true
                ? { isSecret: true }
                : {}),
            },
          }
        : {}),
    });
    fieldKeys.push(key);
    customFieldKeys.push(customFieldKeyByQuestionId.get(key));
  }

  if (questions.length === 0) return null;

  const isAsync = isAsyncAskUserQuestionPermissionMeta(request._meta);

  return {
    meta: {
      source: isLodyForm ? 'lody' : 'claude',
      version: 1,
      allowCustomAnswer,
      questions,
      ...(isAsync ? { delivery: 'async' as const } : {}),
    },
    fieldKeys,
    ...(isLodyForm ? { customFieldKeys } : {}),
    ...(isAsync ? { delivery: 'async' as const } : {}),
    ...(isLodyForm &&
    (typeof requestMeta?.autoResolveAfterSeconds === 'number' ||
      requestMeta?.autoResolveAfterSeconds === null)
      ? {
          autoResolutionMs:
            requestMeta.autoResolveAfterSeconds === null
              ? null
              : requestMeta.autoResolveAfterSeconds * 1000,
        }
      : {}),
  };
}

/**
 * Fold a permission outcome (from the bridged AskUserQuestion UI) back into a
 * `CreateElicitationResponse`. Cancellation maps to `cancel`; selected answers
 * are written into the form `content` keyed by their original schema field key.
 * A selection with no parsed answers becomes an empty `accept` (the user is
 * treated as having skipped, matching the built-in tool rather than aborting).
 */
export function buildAskUserQuestionElicitationResponse(
  elicitation: AskUserQuestionElicitation,
  response: RequestPermissionResponse | null | undefined
): CreateElicitationResponse {
  const outcome = response?.outcome as PermissionOutcome | undefined;
  if (!outcome || outcome.outcome !== 'selected' || outcome.optionId === 'cancel') {
    return { action: 'cancel' };
  }

  const answers = extractAskUserQuestionAnswersFromOutcome(elicitation.meta, {
    _meta: isRecord(outcome._meta) ? outcome._meta : null,
  });
  if (!answers) {
    return elicitation.droidFields || elicitation.antigravityFields
      ? { action: 'cancel' }
      : { action: 'accept', content: {} };
  }
  if (elicitation.droidFields)
    return buildMappedElicitationResponse(elicitation.droidFields, answers, true);
  if (elicitation.antigravityFields)
    return buildMappedElicitationResponse(elicitation.antigravityFields, answers, false);

  const content: Record<string, AskUserQuestionAnswerValue> = Object.create(null);
  elicitation.meta.questions.forEach((question, index) => {
    if (question.note) {
      const note = answers[question.note.fieldId];
      if (typeof note === 'string') content[question.note.fieldId] = note;
    }
    const fieldKey = elicitation.fieldKeys[index];
    if (!fieldKey) return;
    const value = answers[getAskUserQuestionAnswerKey(elicitation.meta.questions, index)];
    if (value === undefined) return;
    const customFieldKey = elicitation.customFieldKeys?.[index];
    const isCustomValue =
      typeof value === 'string' &&
      question.options.length > 0 &&
      !question.options.some((option) => option.label === value);
    content[isCustomValue && customFieldKey ? customFieldKey : fieldKey] = value;
  });

  return { action: 'accept', content };
}
