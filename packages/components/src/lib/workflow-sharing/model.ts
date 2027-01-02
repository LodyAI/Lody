import { z } from 'zod';
import type { AgentRole, ScheduleDefinition, ScheduleTrigger } from '@lody/shared';
import type { PromptShortcut } from '@lody/shared/prompt-shortcuts';

/** Deterministic JSON: keys sorted at every depth, so equal values hash equal. */
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item))
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
    return item;
  });
}

export async function digest(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * What makes a folder "the same shared workflow" across revisions. v1 carries
 * no entry id or version, so this is the declared upstream URL, else the picked
 * folder with the entry's title and authors.
 */
export type RecipeOrigin =
  | { kind: 'declared-source'; url: string }
  | { kind: 'folder-entry'; folder: string; title: string; authors: string[] }
  | { kind: 'legacy'; title: string; source: string };

export function originKey(origin: RecipeOrigin): Promise<string> {
  return digest(origin);
}

/**
 * Only what the workflow authored. Ids, owners, revisions and timestamps change
 * on every write, and hashing them would make an untouched resource look edited.
 */
export function roleContent(
  role: Pick<
    AgentRole,
    'name' | 'description' | 'machineId' | 'agentConfigId' | 'runConfig' | 'promptPrefix'
  >
): unknown {
  return {
    kind: 'role',
    name: role.name,
    description: role.description ?? '',
    machineId: role.machineId,
    agentConfigId: role.agentConfigId,
    runConfig: role.runConfig ?? {},
    prompt: role.promptPrefix ?? '',
  };
}

/** A recipe cannot carry mention objects, so their presence is the person's own edit. */
export function promptContent(
  value: Pick<PromptShortcut, 'name' | 'description' | 'slug' | 'prompt' | 'mentions'>
): unknown {
  return {
    kind: 'prompt',
    name: value.name,
    description: value.description ?? '',
    slug: value.slug,
    prompt: value.prompt,
    mentions: value.mentions,
  };
}

/** The anchor and enabled state are local decisions, so they are not content. */
export function triggerContent(trigger: ScheduleTrigger): unknown {
  if (trigger.kind === 'cron')
    return { kind: 'cron', expression: trigger.expression, timeZone: trigger.timeZone };
  if (trigger.kind === 'interval') return { kind: 'interval', everyMs: trigger.everyMs };
  return trigger;
}

export function scheduleContent(value: {
  definition: ScheduleDefinition;
  prompt: string;
}): unknown {
  const definition = value.definition;
  return {
    kind: 'schedule',
    title: definition.title,
    prompt: value.prompt,
    machineId: definition.machineId,
    trigger: triggerContent(definition.trigger),
    agent: {
      agentConfigId: definition.agent.agentConfigId,
      modelId: definition.agent.modelId ?? '',
      modeId: definition.agent.modeId ?? '',
      configOptionValues: definition.agent.configOptionValues ?? {},
    },
    project: definition.project ?? null,
    destination: definition.destination,
    misfirePolicy: definition.misfirePolicy,
    overlapPolicy: definition.overlapPolicy,
    retryPolicy: definition.retryPolicy,
    mcpServerIds: definition.mcpServerIds ?? [],
    messageVersion: definition.messageVersion ?? null,
  };
}

export type RowKind = 'role' | 'prompt' | 'schedule';

export function rowContent(kind: RowKind, value: unknown): unknown {
  if (kind === 'role') return roleContent(value as AgentRole);
  if (kind === 'prompt') return promptContent(value as PromptShortcut);
  return scheduleContent(value as { definition: ScheduleDefinition; prompt: string });
}

/** `created` wrote it; `adopted` recognized an identical object already here. */
export const rowStateSchema = z.enum([
  'pending',
  'created',
  'adopted',
  'removed',
  'preserved',
  'upstream-removed',
]);
export type RowState = z.infer<typeof rowStateSchema>;

export const rowSchema = z.object({
  path: z.string(),
  id: z.string(),
  kind: z.enum(['role', 'prompt', 'schedule']),
  /** Content hash this workflow last wrote or adopted. */
  baseline: z.string().optional(),
  /** Content a started write may still replace; a later edit is not. */
  pendingFrom: z.string().optional(),
  /** Prompt slug this row installed under, when a local clash changed it. */
  slug: z.string().optional(),
  rolePath: z.string().optional(),
  /** Pre-existing workspace resource recognized rather than created by this workflow. */
  adopted: z.boolean().optional(),
  state: rowStateSchema,
});
export type ReceiptRow = z.infer<typeof rowSchema>;

export const originSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('declared-source'), url: z.string() }).strict(),
  z
    .object({
      kind: z.literal('folder-entry'),
      folder: z.string(),
      title: z.string(),
      authors: z.array(z.string()),
    })
    .strict(),
  z.object({ kind: z.literal('legacy'), title: z.string(), source: z.string() }).strict(),
]);

export const receiptSchema = z.object({
  v: z.literal(2),
  id: z.string(),
  title: z.string(),
  /** The selected folder, for display only. */
  source: z.string(),
  originKey: z.string(),
  origin: originSchema,
  machineId: z.string(),
  agentConfigId: z.string(),
  settings: z.object({ timeZone: z.string(), applyRecommendations: z.boolean() }),
  /** Fingerprint of the recipe resources last written by this receipt. */
  revision: z.string(),
  /** Revisions this workflow has been at, newest last. */
  history: z.array(z.object({ revision: z.string(), at: z.number().int().nonnegative() })),
  rows: z.array(rowSchema),
});
export type Receipt = z.infer<typeof receiptSchema>;

/** The shape stored by releases before origins and content hashes existed. */
export const legacyReceiptSchema = z.object({
  id: z.string(),
  title: z.string(),
  source: z.string(),
  fingerprint: z.string(),
  machineId: z.string(),
  agentConfigId: z.string(),
  timeZone: z.string(),
  applyRecommendations: z.boolean().default(false),
  rows: z.array(
    z.object({
      path: z.string(),
      id: z.string(),
      kind: z.enum(['role', 'prompt', 'schedule']),
      baseline: z.string().optional(),
      rolePath: z.string().optional(),
      state: z.enum(['pending', 'created', 'removed', 'preserved']),
    })
  ),
});

/**
 * An older receipt hashed the whole local object, so its baselines can never
 * match a content hash. Dropping them makes the first update report differences
 * instead of overwriting on a guess.
 */
export function migrateReceipt(value: unknown): Receipt {
  const parsed = receiptSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const legacy = legacyReceiptSchema.parse(value);
  return {
    v: 2,
    id: legacy.id,
    title: legacy.title,
    source: legacy.source,
    originKey: `legacy:${legacy.fingerprint}`,
    origin: { kind: 'legacy', title: legacy.title, source: legacy.source },
    machineId: legacy.machineId,
    agentConfigId: legacy.agentConfigId,
    settings: {
      timeZone: legacy.timeZone,
      applyRecommendations: legacy.applyRecommendations,
    },
    revision: legacy.fingerprint,
    history: [],
    rows: legacy.rows.map(({ baseline: _baseline, ...row }) => ({ ...row })),
  };
}

export type RowAction =
  | 'add'
  | 'adopt'
  | 'update'
  | 'keep'
  | 'conflict'
  | 'unchanged'
  | 'restore'
  | 'upstream-removed'
  | 'slug-taken'
  | 'name-taken';

export type ThreeWay = { exists: boolean; baseline?: string; local?: string; remote: string };

/** Hash equality is enough: no prose is merged, only "did each side change?". */
export function classify(input: ThreeWay): RowAction {
  if (input.local !== undefined && input.local === input.remote) return 'unchanged';
  if (!input.exists) return 'add';
  if (input.local === undefined) return 'restore';
  if (input.baseline === undefined) return 'keep';
  if (input.local === input.baseline)
    return input.remote === input.baseline ? 'unchanged' : 'update';
  return input.remote === input.baseline ? 'keep' : 'conflict';
}

export type RowDecision = {
  /** Conflict: take upstream's content instead of keeping the local edit. */
  takeUpstream?: boolean;
  /** Name clash: install a second object under the same name instead of skipping. */
  createNew?: boolean;
  /** New resource: install it (default true). */
  install?: boolean;
  /** Upstream removed it: delete our unchanged copy (default false). */
  remove?: boolean;
  /** Slug clash: install under this slug instead. */
  slug?: string;
};
export type Decisions = Readonly<Record<string, RowDecision>>;

/** One line of the review the person reads before confirming. */
export type PlanRow = {
  path: string;
  kind: RowKind;
  name: string;
  action: RowAction;
  id?: string;
  slug?: string;
  /** Content hash this row would write; becomes the new baseline. */
  remote: string;
};

export type InstallPlan = {
  mode: 'install' | 'update' | 'current';
  title: string;
  originKey: string;
  receiptId?: string;
  rows: PlanRow[];
  /** Installed workflows this folder may be a new revision of. */
  candidates: Receipt[];
};

export type InspectedRow = {
  path: string;
  kind: RowKind;
  name: string;
  state: 'unchanged' | 'edited' | 'missing';
};

/** Prompt Shortcut slugs the sharing format accepts. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

export type ResolvedRow = {
  row: PlanRow;
  writes: boolean;
  /** Recognized, not created: nothing is written. */
  adopt: boolean;
  removes: boolean;
  slug?: string;
};

/**
 * What one row will do once the person's choices apply. The dialog counts from
 * it and the service executes it, so the review cannot promise a different
 * default than the write. A clashing shortcut name stays skipped until the
 * person supplies a free one; a name clash replaces or adds only on request.
 */
export function resolveRow(
  row: PlanRow,
  decision: RowDecision = {},
  slugDraft?: string
): ResolvedRow {
  const slug = slugDraft?.trim();
  switch (row.action) {
    case 'add':
    case 'restore':
      return { row, writes: decision.install !== false, adopt: false, removes: false, slug };
    case 'adopt':
      return {
        row,
        writes: false,
        adopt: decision.install !== false,
        removes: false,
      };
    case 'update':
      return { row, writes: true, adopt: false, removes: false };
    case 'conflict':
      return { row, writes: Boolean(decision.takeUpstream), adopt: false, removes: false };
    case 'slug-taken': {
      const usable = Boolean(slug && SLUG_PATTERN.test(slug));
      return {
        row,
        writes: usable,
        adopt: false,
        removes: false,
        ...(usable ? { slug } : {}),
      };
    }
    case 'name-taken':
      return {
        row,
        writes: Boolean(decision.takeUpstream || decision.createNew),
        adopt: false,
        removes: false,
      };
    case 'upstream-removed':
      return { row, writes: false, adopt: false, removes: Boolean(decision.remove) };
    default:
      return { row, writes: false, adopt: false, removes: false };
  }
}
