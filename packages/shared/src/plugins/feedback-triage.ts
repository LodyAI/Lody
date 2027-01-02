import { z } from 'zod';

/**
 * Shared contract between the `feedback-triage` extension's machine half
 * (SQLite card store + injected `lody-plugin-tools` MCP tools) and client half
 * (Tinder-style review deck + Settings customization).
 */
export const FEEDBACK_TRIAGE_PLUGIN_ID = 'feedback-triage';

export const FEEDBACK_TRIAGE_DESCRIPTOR_IDS = {
  getDeck: 'getDeck',
  getSettings: 'getSettings',
  saveSettings: 'saveSettings',
  upsertCard: 'upsertCard',
  applyCardAction: 'applyCardAction',
  deleteCard: 'deleteCard',
} as const;

export const FEEDBACK_TRIAGE_TOOL_IDS = {
  upsertCard: 'upsert_card',
  listCards: 'list_cards',
  updateCard: 'update_card',
} as const;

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

export const TriageHistoryEntrySchema = z.object({
  at: z.number().int(),
  kind: TriageHistoryKindSchema,
  label: z.string().min(1),
  note: z.string().optional(),
  sessionId: z.string().optional(),
  assigneeUserId: z.string().optional(),
  assigneeName: z.string().optional(),
});
export type TriageHistoryEntry = z.infer<typeof TriageHistoryEntrySchema>;

export const TriageCardSchema = z.object({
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
  status: TriageCardStatusSchema,
  assigneeUserId: z.string().max(256).optional(),
  assigneeName: z.string().max(256).optional(),
  createdBySessionId: z.string().max(256).optional(),
  dispatchedActionLabel: z.string().max(256).optional(),
  dispatchedPrompt: z.string().max(32000).optional(),
  dispatchedSessionId: z.string().max(256).optional(),
  history: z.array(TriageHistoryEntrySchema).max(100),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  skippedAt: z.number().int().optional(),
});
export type TriageCard = z.infer<typeof TriageCardSchema>;

export const TriageActionPresetSchema = z.object({
  id: z.string().min(1).max(128),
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
  defaultSortBy: TriageSortBySchema.optional(),
  leftAction: TriageActionPresetSchema,
  rightActions: z.array(TriageActionPresetSchema).min(1).max(20),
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

/**
 * Produces a deterministic deduplication key across the workspace/machine for an
 * issue, PR, user feedback item, or custom source.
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

/** Interpolates `{{card}}`, `{{title}}`, `{{url}}`, `{{sourceKey}}`, `{{repo}}`, `{{reply}}`, etc. */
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

export function renderIntakePrompt(settings: TriageSettings): string {
  const repo = settings.defaultRepo?.trim() || "the current project's GitHub repository";
  return settings.intakePromptTemplate.replace(/\{\{repo\}\}/g, () => repo).trim();
}

export const TriageUpsertCardInputSchema = z.object({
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
  assigneeUserId: z.string().trim().max(256).optional(),
  assigneeName: z.string().trim().max(256).optional(),
  /** When false (default), an existing card with the same sourceKey is returned untouched for deduplication. */
  overwrite: z.boolean().optional(),
});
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
      assigneeUserId: z.string().optional(),
      assigneeName: z.string().optional(),
      updatedAt: z.number().int(),
    })
  ),
});
export type TriageListCardsToolOutput = z.infer<typeof TriageListCardsToolOutputSchema>;

export const TriageUpdateCardToolInputSchema = z.object({
  sourceKey: z.string().trim().min(1).max(512),
  status: TriageCardStatusSchema.optional(),
  assigneeUserId: z.string().trim().max(256).nullable().optional(),
  assigneeName: z.string().trim().max(256).nullable().optional(),
  note: z.string().trim().max(4000).optional(),
  summary: z.string().trim().min(1).max(4000).optional(),
  background: z.string().max(24000).optional(),
  nextSteps: z.string().max(16000).optional(),
});
export type TriageUpdateCardToolInput = z.infer<typeof TriageUpdateCardToolInputSchema>;

export const TriageUpdateCardToolOutputSchema = z.object({
  updated: z.boolean(),
  card: TriageCardSchema.nullable(),
});
export type TriageUpdateCardToolOutput = z.infer<typeof TriageUpdateCardToolOutputSchema>;

export const TriageGetDeckInputSchema = z.object({
  status: z.enum(['all', 'pending', 'skipped', 'dispatched', 'archived']).optional(),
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
    assigneeUserId: z.string().max(256).nullable(),
    assigneeName: z.string().max(256).nullable().optional(),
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
