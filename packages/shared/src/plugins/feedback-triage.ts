import { z } from 'zod';
import type { PluginManifest } from './manifest-schema';

/**
 * Shared contract and pure domain rules for the `feedback-triage` internal
 * extension (SQLite card store + injected `lody-plugin-tools` MCP tools +
 * swipeable review deck and settings UI).
 */
export const FEEDBACK_TRIAGE_PLUGIN_ID = 'feedback-triage';

export const FEEDBACK_TRIAGE_MANIFEST: PluginManifest = {
  id: FEEDBACK_TRIAGE_PLUGIN_ID,
  version: '0.1.1',
  title: 'Feedback Triage',
  author: { name: 'Lody', official: true },
  stage: 'internal',
  description:
    'Swipeable triage deck for Agent-analyzed GitHub issues, pull requests, and user feedback, with injected MCP card tools and customizable Agent actions.',
  permissions: ['sessions.write'],
  skills: ['feedback-triage'],
};

export const FEEDBACK_TRIAGE_DESCRIPTOR_IDS = {
  getDeck: 'getDeck',
  getSettings: 'getSettings',
  saveSettings: 'saveSettings',
  applyCardAction: 'applyCardAction',
  deleteCard: 'deleteCard',
} as const;

export const FEEDBACK_TRIAGE_TOOL_IDS = {
  upsertCard: 'upsert_card',
  listCards: 'list_cards',
  updateCard: 'update_card',
} as const;

/** Sentinel `assigneeUserId` filter matching cards with no assignee. */
export const TRIAGE_UNASSIGNED_FILTER = '__unassigned__' as const;

export const MAX_TRIAGE_HISTORY_ENTRIES = 100;

export const TriageSourceKindSchema = z.enum([
  'github_issue',
  'github_pr',
  'lody_feedback',
  'custom',
]);
export type TriageSourceKind = z.infer<typeof TriageSourceKindSchema>;

export const TriagePrioritySchema = z.enum(['p0', 'p1', 'p2', 'p3']);
export type TriagePriority = z.infer<typeof TriagePrioritySchema>;

export const TriageSuggestedActionSchema = z.enum(['left', 'right', 'skip']);
export type TriageSuggestedAction = z.infer<typeof TriageSuggestedActionSchema>;

export const TriageCardStatusSchema = z.enum(['pending', 'skipped', 'dispatched', 'archived']);
export type TriageCardStatus = z.infer<typeof TriageCardStatusSchema>;

export const TriageSortBySchema = z.enum([
  'priority',
  'newest',
  'oldest',
  'source_newest',
  'source_oldest',
  'updated',
]);
export type TriageSortBy = z.infer<typeof TriageSortBySchema>;

export const TriageHistoryKindSchema = z.enum([
  'created',
  'updated',
  'left',
  'right',
  'reply',
  'skip',
  'assign',
  'restore',
  'archive',
]);
export type TriageHistoryKind = z.infer<typeof TriageHistoryKindSchema>;

export const TriageAssigneeSchema = z.object({
  userId: z.string().trim().min(1).max(256),
  name: z.string().trim().min(1).max(256).optional(),
});
export type TriageAssignee = z.infer<typeof TriageAssigneeSchema>;

export const TriageDispatchSchema = z.object({
  actionLabel: z.string().min(1).max(256),
  prompt: z.string().min(1).max(32000),
  sessionId: z.string().min(1).max(256).optional(),
});
export type TriageDispatch = z.infer<typeof TriageDispatchSchema>;

export const TriageHistoryEntrySchema = z.object({
  at: z.number().int(),
  kind: TriageHistoryKindSchema,
  label: z.string().min(1),
  note: z.string().optional(),
  sessionId: z.string().min(1).optional(),
  assignee: TriageAssigneeSchema.optional(),
});
export type TriageHistoryEntry = z.infer<typeof TriageHistoryEntrySchema>;

const TriageCardBaseFields = {
  sourceKey: z.string().min(1).max(512),
  sourceKind: TriageSourceKindSchema,
  sourceId: z.string().min(1).max(256),
  repo: z.string().max(256).optional(),
  url: z.string().max(2048).optional(),
  author: z.string().max(256).optional(),
  labels: z.array(z.string().max(128)).max(32),
  priority: TriagePrioritySchema.optional(),
  sourceCreatedAt: z.string().max(128).optional(),
  title: z.string().min(1).max(512),
  summary: z.string().min(1).max(4000),
  background: z.string().max(24000),
  nextSteps: z.string().max(16000),
  suggestedAction: TriageSuggestedActionSchema.optional(),
  suggestedReason: z.string().max(1000).optional(),
  rawExcerpt: z.string().max(16000).optional(),
  assignee: TriageAssigneeSchema.optional(),
  createdBySessionId: z.string().min(1).max(256).optional(),
  history: z.array(TriageHistoryEntrySchema).max(MAX_TRIAGE_HISTORY_ENTRIES),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
} as const;

export const TriageCardSchema = z
  .discriminatedUnion('status', [
    z.object({
      ...TriageCardBaseFields,
      status: z.literal('pending'),
      lastDispatch: TriageDispatchSchema.optional(),
    }),
    z.object({
      ...TriageCardBaseFields,
      status: z.literal('skipped'),
      skippedAt: z.number().int(),
      lastDispatch: TriageDispatchSchema.optional(),
    }),
    z.object({
      ...TriageCardBaseFields,
      status: z.literal('dispatched'),
      dispatch: TriageDispatchSchema,
    }),
    z.object({
      ...TriageCardBaseFields,
      status: z.literal('archived'),
      lastDispatch: TriageDispatchSchema.optional(),
    }),
  ])
  .refine(
    (card) => !card.suggestedReason || Boolean(card.suggestedAction),
    'suggestedReason requires suggestedAction'
  );
export type TriageCard = z.infer<typeof TriageCardSchema>;

export const TriageActionPresetSchema = z.object({
  id: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(80),
  promptTemplate: z.string().trim().min(1).max(16000),
  roleId: z.string().min(1).max(256).optional(),
});
export type TriageActionPreset = z.infer<typeof TriageActionPresetSchema>;

export const TriageSettingsSchema = z.object({
  defaultRoleId: z.string().min(1).max(256).optional(),
  intakeRoleId: z.string().min(1).max(256).optional(),
  targetProjectId: z.string().min(1).max(256).optional(),
  defaultRepo: z.string().max(256).optional(),
  defaultSortBy: TriageSortBySchema.default('priority'),
  leftAction: TriageActionPresetSchema,
  rightActions: z
    .array(TriageActionPresetSchema)
    .min(1)
    .max(20)
    .refine(
      (actions) => new Set(actions.map((action) => action.id)).size === actions.length,
      'Right action IDs must be unique'
    ),
  defaultRightActionId: z.string().min(1).max(128),
  customReplyTemplate: z.string().trim().min(1).max(16000),
  intakePromptTemplate: z.string().trim().min(1).max(16000),
});
export type TriageSettings = z.infer<typeof TriageSettingsSchema>;

export const DEFAULT_TRIAGE_SETTINGS: TriageSettings = {
  defaultSortBy: 'priority',
  leftAction: {
    id: 'not-planned',
    label: 'Not planned',
    promptTemplate: [
      'Handle this item as Not Planned:',
      '',
      '{{card}}',
      '',
      'Draft a concise, respectful explanation for why this is not planned and close or mark it accordingly on its source platform.',
    ].join('\n'),
  },
  rightActions: [
    {
      id: 'review-it',
      label: 'Review it',
      promptTemplate: [
        'Take a closer look at this item and propose a concrete plan or fix:',
        '',
        '{{card}}',
      ].join('\n'),
    },
    {
      id: 'investigate-fix',
      label: 'Investigate & fix',
      promptTemplate: [
        'Investigate the root cause of this item in the codebase and prepare a fix:',
        '',
        '{{card}}',
      ].join('\n'),
    },
    {
      id: 'draft-reply',
      label: 'Draft reply',
      promptTemplate: [
        'Draft a clear response to the reporter based on the current codebase state:',
        '',
        '{{card}}',
      ].join('\n'),
    },
  ],
  defaultRightActionId: 'review-it',
  customReplyTemplate: ['{{reply}}', '', '---', 'Context:', '{{card}}'].join('\n'),
  intakePromptTemplate: [
    'Pull recent open GitHub issues and pull requests from {{repo}}.',
    'Call `plugin__feedback-triage__list_cards` first to skip items that already have cards.',
    'For each new item, inspect relevant code and context, then call `plugin__feedback-triage__upsert_card` with a crisp summary, full problem background, and concrete next steps.',
  ].join('\n'),
};

const PRIORITY_RANK: Readonly<Record<TriagePriority, number>> = {
  p0: 0,
  p1: 1,
  p2: 2,
  p3: 3,
};

/**
 * Produces the canonical SQLite primary key (`source_key`) for deduplicating an
 * issue, PR, user feedback item, or custom source:
 * - `github_issue` -> `github:issue:<lowerRepo>#<num>` (or `github:issue:<num>`)
 * - `github_pr` -> `github:pr:<lowerRepo>#<num>` (or `github:pr:<num>`)
 * - `lody_feedback` -> `lody:feedback:<id>`
 * - `custom` -> `custom:<id>`
 *
 * Strips `https?://github.com/`, trailing `/`, and leading `#`. Changing this
 * normalization breaks deduplication against existing rows in `triage.sqlite`.
 */
export function buildTriageSourceKey(input: {
  sourceKind: TriageSourceKind;
  sourceId: string;
  repo?: string;
}): string {
  const rawId = input.sourceId.trim();
  const normalizedRepo = input.repo
    ?.trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();

  if (input.sourceKind === 'github_issue' || input.sourceKind === 'github_pr') {
    const numberOnly = rawId.replace(/^#/, '');
    const prefix = input.sourceKind === 'github_issue' ? 'github:issue' : 'github:pr';
    return normalizedRepo ? `${prefix}:${normalizedRepo}#${numberOnly}` : `${prefix}:${numberOnly}`;
  }
  if (input.sourceKind === 'lody_feedback') {
    return `lody:feedback:${rawId}`;
  }
  return `custom:${rawId}`;
}

/**
 * Parses an ISO-8601 string or numeric epoch string (`<= 10` digits = seconds,
 * `> 10` digits = milliseconds) into epoch milliseconds, or `null` if invalid.
 */
export function parseTriageTimestamp(raw: string | undefined): number | null {
  const value = raw?.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const num = Number(value);
    if (Number.isFinite(num)) return value.length <= 10 ? num * 1000 : num;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveTriageSortBy(
  status: 'all' | TriageCardStatus,
  sortBy: TriageSortBy | undefined,
  settings: Pick<TriageSettings, 'defaultSortBy'>
): TriageSortBy {
  return sortBy ?? (status === 'pending' ? settings.defaultSortBy : 'updated');
}

export function compareTriageCards(a: TriageCard, b: TriageCard, sortBy: TriageSortBy): number {
  const sourceTime = (card: TriageCard) => parseTriageTimestamp(card.sourceCreatedAt) ?? card.createdAt;
  switch (sortBy) {
    case 'priority': {
      const rankA = a.priority ? PRIORITY_RANK[a.priority] : 9;
      const rankB = b.priority ? PRIORITY_RANK[b.priority] : 9;
      if (rankA !== rankB) return rankA - rankB;
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      return a.sourceKey.localeCompare(b.sourceKey);
    }
    case 'newest':
      return b.createdAt - a.createdAt || a.sourceKey.localeCompare(b.sourceKey);
    case 'oldest':
      return a.createdAt - b.createdAt || a.sourceKey.localeCompare(b.sourceKey);
    case 'source_newest':
      return (
        sourceTime(b) - sourceTime(a) ||
        b.createdAt - a.createdAt ||
        a.sourceKey.localeCompare(b.sourceKey)
      );
    case 'source_oldest':
      return (
        sourceTime(a) - sourceTime(b) ||
        a.createdAt - b.createdAt ||
        a.sourceKey.localeCompare(b.sourceKey)
      );
    case 'updated':
      return b.updatedAt - a.updatedAt || a.sourceKey.localeCompare(b.sourceKey);
  }
}

export function appendTriageHistory(
  history: readonly TriageHistoryEntry[],
  entry: TriageHistoryEntry
): TriageHistoryEntry[] {
  const next = [...history, entry];
  return next.length > MAX_TRIAGE_HISTORY_ENTRIES
    ? next.slice(-MAX_TRIAGE_HISTORY_ENTRIES)
    : next;
}

/**
 * Validates settings and ensures `defaultRightActionId` refers to an existing
 * preset in `rightActions` and blank `defaultRepo` is omitted.
 */
export function normalizeTriageSettings(raw: z.input<typeof TriageSettingsSchema>): TriageSettings {
  const parsed = TriageSettingsSchema.parse(raw);
  const trimmedRepo = parsed.defaultRepo?.trim();
  const hasDefault = parsed.rightActions.some(
    (action) => action.id === parsed.defaultRightActionId
  );
  const { defaultRepo: _ignored, ...rest } = parsed;
  return {
    ...rest,
    ...(trimmedRepo ? { defaultRepo: trimmedRepo } : {}),
    defaultRightActionId: hasDefault ? parsed.defaultRightActionId : parsed.rightActions[0]!.id,
  };
}

/** Formats a card as structured Markdown context passed into dispatched Agent prompts. */
export function formatTriageCardContext(card: TriageCard): string {
  const sourceLabel =
    card.sourceKind === 'github_issue'
      ? 'GitHub Issue'
      : card.sourceKind === 'github_pr'
        ? 'GitHub PR'
        : card.sourceKind === 'lody_feedback'
          ? 'User Feedback'
          : 'Custom';
  const metaLines = [
    `- Source: ${sourceLabel} (${card.sourceKey})`,
    card.repo ? `- Repo: ${card.repo}` : null,
    card.url ? `- URL: ${card.url}` : null,
    card.author ? `- Author: ${card.author}` : null,
    card.priority ? `- Priority: ${card.priority.toUpperCase()}` : null,
    card.labels.length > 0 ? `- Labels: ${card.labels.join(', ')}` : null,
  ].filter((line): line is string => line !== null);

  const sections = [
    `## ${card.title}`,
    metaLines.join('\n'),
    `### Summary\n${card.summary}`,
    card.background.trim() ? `### Background\n${card.background}` : null,
    card.nextSteps.trim() ? `### Next Steps\n${card.nextSteps}` : null,
    card.rawExcerpt?.trim() ? `### Original Excerpt\n${card.rawExcerpt}` : null,
  ].filter((section): section is string => section !== null);

  return sections.join('\n\n');
}

/**
 * Interpolates `{{card}}`, `{{title}}`, `{{url}}`, `{{sourceKey}}`, `{{repo}}`,
 * `{{reply}}`, etc. Unknown `{{tokens}}` are preserved verbatim. If a non-empty
 * `reply` is supplied and `{{reply}}` is absent from the template, the reply is
 * prepended; if both `{{card}}` and `{{background}}` are absent, formatted card
 * context is appended so dispatched Agents never lose context.
 */
export function renderTriagePrompt(
  template: string,
  card: TriageCard,
  options?: { reply?: string }
): string {
  const cardContext = formatTriageCardContext(card);
  const replacements: Record<string, string> = {
    card: cardContext,
    title: card.title,
    sourceKey: card.sourceKey,
    sourceKind: card.sourceKind,
    sourceId: card.sourceId,
    repo: card.repo ?? '',
    url: card.url ?? '',
    author: card.author ?? '',
    summary: card.summary,
    background: card.background,
    nextSteps: card.nextSteps,
    reply: options?.reply?.trim() ?? '',
  };
  let rendered = template.replace(/\{\{(\w+)\}\}/g, (match, key: string) =>
    Object.hasOwn(replacements, key) ? replacements[key]! : match
  );
  if (options?.reply?.trim() && !template.includes('{{reply}}')) {
    rendered = `${options.reply.trim()}\n\n${rendered}`;
  }
  if (!template.includes('{{card}}') && !template.includes('{{background}}')) {
    rendered = `${rendered}\n\n${cardContext}`;
  }
  return rendered.trim();
}

/**
 * Whether intake has nowhere to look: its prompt asks for a repository, and
 * neither a repository nor a project that could imply one is chosen.
 */
export function triageIntakeNeedsRepo(settings: TriageSettings): boolean {
  return (
    settings.intakePromptTemplate.includes('{{repo}}') &&
    !settings.defaultRepo?.trim() &&
    !settings.targetProjectId
  );
}

/** Interpolates `{{repo}}` into `intakePromptTemplate`, falling back to the project's GitHub repo. */
export function renderIntakePrompt(settings: TriageSettings): string {
  const repo = settings.defaultRepo?.trim() || "the current project's GitHub repository";
  return settings.intakePromptTemplate.replace(/\{\{repo\}\}/g, () => repo).trim();
}

export const TriageUpsertCardInputSchema = z
  .object({
    sourceKind: TriageSourceKindSchema,
    sourceId: z.string().trim().min(1).max(256),
    repo: z.string().trim().max(256).optional(),
    url: z.string().trim().max(2048).optional(),
    author: z.string().trim().max(256).optional(),
    labels: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
    priority: TriagePrioritySchema.optional(),
    sourceCreatedAt: z.string().trim().max(128).optional(),
    title: z.string().trim().min(1).max(512),
    summary: z.string().trim().min(1).max(4000),
    background: z.string().max(24000).default(''),
    nextSteps: z.string().max(16000).default(''),
    suggestedAction: TriageSuggestedActionSchema.optional(),
    suggestedReason: z.string().trim().max(1000).optional(),
    rawExcerpt: z.string().max(16000).optional(),
    assigneeUserId: z.string().trim().min(1).max(256).optional(),
    assigneeName: z.string().trim().min(1).max(256).optional(),
    /**
     * When false/omitted, an existing card with the same canonical `sourceKey`
     * is returned untouched with `deduplicated: true`. When true, analysis
     * fields refresh while workflow state (`status`, `createdAt`, `history`,
     * and existing `assignee` when omitted) is preserved.
     */
    overwrite: z.boolean().optional(),
  })
  .refine((v) => !v.assigneeName || Boolean(v.assigneeUserId), 'assigneeName requires assigneeUserId')
  .refine(
    (v) => !v.suggestedReason || Boolean(v.suggestedAction),
    'suggestedReason requires suggestedAction'
  );
export type TriageUpsertCardInput = z.infer<typeof TriageUpsertCardInputSchema>;

export const TriageUpsertCardOutputSchema = z.object({
  created: z.boolean(),
  deduplicated: z.boolean(),
  sourceKey: z.string(),
  card: TriageCardSchema,
});
export type TriageUpsertCardOutput = z.infer<typeof TriageUpsertCardOutputSchema>;

export const TriageListCardsToolInputSchema = z.object({
  status: TriageCardStatusSchema.optional(),
  sourceKind: TriageSourceKindSchema.optional(),
  assigneeUserId: z.string().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export type TriageListCardsToolInput = z.infer<typeof TriageListCardsToolInputSchema>;

export const TriageListCardsToolOutputSchema = z.object({
  total: z.number().int().nonnegative(),
  sourceKeys: z.array(z.string()),
  items: z.array(
    z.object({
      sourceKey: z.string(),
      sourceKind: TriageSourceKindSchema,
      sourceId: z.string(),
      repo: z.string().optional(),
      title: z.string(),
      status: TriageCardStatusSchema,
      priority: TriagePrioritySchema.optional(),
      assignee: TriageAssigneeSchema.optional(),
      updatedAt: z.number().int(),
    })
  ),
});
export type TriageListCardsToolOutput = z.infer<typeof TriageListCardsToolOutputSchema>;

export const TriageUpdateCardToolInputSchema = z
  .object({
    sourceKey: z.string().trim().min(1).max(512),
    status: z.enum(['pending', 'skipped', 'archived']).optional(),
    assigneeUserId: z.string().trim().min(1).max(256).nullable().optional(),
    assigneeName: z.string().trim().min(1).max(256).nullable().optional(),
    note: z.string().trim().max(4000).optional(),
    summary: z.string().trim().min(1).max(4000).optional(),
    background: z.string().max(24000).optional(),
    nextSteps: z.string().max(16000).optional(),
  })
  .refine(
    (v) => !v.assigneeName || Boolean(v.assigneeUserId),
    'assigneeName requires assigneeUserId'
  );
export type TriageUpdateCardToolInput = z.infer<typeof TriageUpdateCardToolInputSchema>;

export const TriageUpdateCardToolOutputSchema = z.object({
  updated: z.boolean(),
  card: TriageCardSchema.nullable(),
});
export type TriageUpdateCardToolOutput = z.infer<typeof TriageUpdateCardToolOutputSchema>;

export const TriageGetDeckInputSchema = z.object({
  status: z.union([z.literal('all'), TriageCardStatusSchema]).optional(),
  sourceKind: z.union([z.literal('all'), TriageSourceKindSchema]).optional(),
  assigneeUserId: z.string().optional(),
  sortBy: TriageSortBySchema.optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
export type TriageGetDeckInput = z.infer<typeof TriageGetDeckInputSchema>;

export const TriageDeckCountsSchema = z.object({
  pending: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  dispatched: z.number().int().nonnegative(),
  archived: z.number().int().nonnegative(),
  github_issue: z.number().int().nonnegative(),
  github_pr: z.number().int().nonnegative(),
  lody_feedback: z.number().int().nonnegative(),
  custom: z.number().int().nonnegative(),
});
export type TriageDeckCounts = z.infer<typeof TriageDeckCountsSchema>;

export const TriageGetDeckOutputSchema = z.object({
  cards: z.array(TriageCardSchema),
  counts: TriageDeckCountsSchema,
  settings: TriageSettingsSchema,
});
export type TriageGetDeckOutput = z.infer<typeof TriageGetDeckOutputSchema>;

export const TriageEmptyInputSchema = z.object({});

export const TriageApplyActionInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('dispatch'),
    sourceKey: z.string().min(1),
    direction: z.enum(['left', 'right', 'reply']),
    actionLabel: z.string().min(1).max(80),
    prompt: z.string().min(1).max(32000),
    note: z.string().max(4000).optional(),
    sessionId: z.string().min(1).max(256).optional(),
  }),
  z.object({
    kind: z.literal('skip'),
    sourceKey: z.string().min(1),
  }),
  z.object({
    kind: z.literal('assign'),
    sourceKey: z.string().min(1),
    assignee: TriageAssigneeSchema.nullable(),
  }),
  z.object({
    kind: z.literal('restore'),
    sourceKey: z.string().min(1),
  }),
  z.object({
    kind: z.literal('archive'),
    sourceKey: z.string().min(1),
    note: z.string().max(4000).optional(),
  }),
]);
export type TriageApplyActionInput = z.infer<typeof TriageApplyActionInputSchema>;

export const TriageApplyActionOutputSchema = z.object({
  card: TriageCardSchema,
});
export type TriageApplyActionOutput = z.infer<typeof TriageApplyActionOutputSchema>;

export const TriageDeleteCardInputSchema = z.object({
  sourceKey: z.string().min(1),
});

export const TriageDeleteCardOutputSchema = z.object({
  deleted: z.boolean(),
});

/**
 * Plain structural descriptors matching `@lody/plugin-sdk`'s `QueryDescriptor`
 * and `MutationDescriptor` so machine and client share one definition without
 * adding a `@lody/plugin-sdk` dependency to `@lody/shared`.
 */
export const FEEDBACK_TRIAGE_DESCRIPTORS = {
  getDeck: {
    kind: 'query',
    scope: 'machine',
    id: FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getDeck,
    input: TriageGetDeckInputSchema,
    output: TriageGetDeckOutputSchema,
  },
  getSettings: {
    kind: 'query',
    scope: 'machine',
    id: FEEDBACK_TRIAGE_DESCRIPTOR_IDS.getSettings,
    input: TriageEmptyInputSchema,
    output: TriageSettingsSchema,
  },
  saveSettings: {
    kind: 'mutation',
    scope: 'machine',
    id: FEEDBACK_TRIAGE_DESCRIPTOR_IDS.saveSettings,
    input: TriageSettingsSchema,
    output: TriageSettingsSchema,
  },
  applyCardAction: {
    kind: 'mutation',
    scope: 'machine',
    id: FEEDBACK_TRIAGE_DESCRIPTOR_IDS.applyCardAction,
    input: TriageApplyActionInputSchema,
    output: TriageApplyActionOutputSchema,
  },
  deleteCard: {
    kind: 'mutation',
    scope: 'machine',
    id: FEEDBACK_TRIAGE_DESCRIPTOR_IDS.deleteCard,
    input: TriageDeleteCardInputSchema,
    output: TriageDeleteCardOutputSchema,
  },
} as const;

/**
 * Pure deck query used by both `FeedbackTriageStore` and stories.
 * `counts[sourceKind]` counts only active (`pending` + `skipped`) cards while
 * `counts[status]` counts all cards regardless of active filters or limit.
 */
export function queryTriageDeck(
  allCards: readonly TriageCard[],
  input: TriageGetDeckInput,
  settings: TriageSettings
): TriageGetDeckOutput {
  const counts: TriageDeckCounts = {
    pending: 0,
    skipped: 0,
    dispatched: 0,
    archived: 0,
    github_issue: 0,
    github_pr: 0,
    lody_feedback: 0,
    custom: 0,
  };
  for (const card of allCards) {
    counts[card.status] += 1;
    if (card.status === 'pending' || card.status === 'skipped') {
      counts[card.sourceKind] += 1;
    }
  }

  const statusFilter = input.status ?? 'pending';
  const sourceFilter = input.sourceKind ?? 'all';
  const filtered = allCards.filter((card) => {
    if (statusFilter !== 'all' && card.status !== statusFilter) return false;
    if (sourceFilter !== 'all' && card.sourceKind !== sourceFilter) return false;
    if (input.assigneeUserId) {
      if (input.assigneeUserId === TRIAGE_UNASSIGNED_FILTER) {
        if (card.assignee) return false;
      } else if (card.assignee?.userId !== input.assigneeUserId) {
        return false;
      }
    }
    return true;
  });

  const resolvedSort = resolveTriageSortBy(statusFilter, input.sortBy, settings);
  filtered.sort((a, b) => compareTriageCards(a, b, resolvedSort));

  return {
    cards: filtered.slice(0, input.limit ?? 200),
    counts,
    settings,
  };
}

function cardBaseAndLastDispatch(card: TriageCard): {
  base: Omit<Extract<TriageCard, { status: 'pending' }>, 'status' | 'lastDispatch'>;
  lastDispatch?: TriageDispatch;
} {
  if (card.status === 'dispatched') {
    const { status: _s, dispatch, ...base } = card;
    return { base, lastDispatch: dispatch };
  }
  if (card.status === 'skipped') {
    const { status: _s, skippedAt: _k, lastDispatch, ...base } = card;
    return { base, ...(lastDispatch ? { lastDispatch } : {}) };
  }
  const { status: _s, lastDispatch, ...base } = card;
  return { base, ...(lastDispatch ? { lastDispatch } : {}) };
}

/** Pure card workflow state transition shared by SQLite store and stories. */
export function applyTriageCardAction(
  existing: TriageCard,
  input: TriageApplyActionInput,
  now = Date.now()
): TriageCard {
  const { base, lastDispatch } = cardBaseAndLastDispatch(existing);
  switch (input.kind) {
    case 'dispatch':
      return {
        ...base,
        status: 'dispatched',
        dispatch: {
          actionLabel: input.actionLabel,
          prompt: input.prompt,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        },
        updatedAt: now,
        history: appendTriageHistory(existing.history, {
          at: now,
          kind: input.direction,
          label: input.actionLabel,
          ...(input.note ? { note: input.note } : {}),
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        }),
      };
    case 'skip':
      return {
        ...base,
        status: 'skipped',
        skippedAt: now,
        ...(lastDispatch ? { lastDispatch } : {}),
        updatedAt: now,
        history: appendTriageHistory(existing.history, {
          at: now,
          kind: 'skip',
          label: 'Skipped',
        }),
      };
    case 'assign': {
      const nextAssignee = input.assignee ?? undefined;
      return {
        ...existing,
        assignee: nextAssignee,
        updatedAt: now,
        history: appendTriageHistory(existing.history, {
          at: now,
          kind: 'assign',
          label: nextAssignee
            ? `Assigned to ${nextAssignee.name || nextAssignee.userId}`
            : 'Unassigned',
          ...(nextAssignee ? { assignee: nextAssignee } : {}),
        }),
      };
    }
    case 'restore':
      return {
        ...base,
        status: 'pending',
        ...(lastDispatch ? { lastDispatch } : {}),
        updatedAt: now,
        history: appendTriageHistory(existing.history, {
          at: now,
          kind: 'restore',
          label: 'Restored to deck',
        }),
      };
    case 'archive':
      return {
        ...base,
        status: 'archived',
        ...(lastDispatch ? { lastDispatch } : {}),
        updatedAt: now,
        history: appendTriageHistory(existing.history, {
          at: now,
          kind: 'archive',
          label: 'Archived',
          ...(input.note ? { note: input.note } : {}),
        }),
      };
  }
}

/** Returns a card's associated Agent dispatch info, whether currently or previously dispatched. */
export function triageCardDispatch(card: TriageCard): TriageDispatch | undefined {
  return card.status === 'dispatched' ? card.dispatch : card.lastDispatch;
}
