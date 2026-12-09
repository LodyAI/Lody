import { z } from 'zod';
import type { AgentRole, ScheduleDefinition, ScheduleTrigger } from '@lody/shared';
import type { PromptShortcut } from '@lody/shared/prompt-shortcuts';

/**
 * Deterministic JSON: object keys are sorted at every depth so two equal
 * values produce the same text, and therefore the same hash.
 */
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
 * What identifies a shared workflow across revisions. The sharing format v1
 * carries no entry id or version, so Lody uses the only stable things a recipe
 * has: the upstream URL it declares, or the author list and title. A folder
 * name changes whenever the person unpacks the download somewhere else, so it
 * is a display hint, never an identity.
 */
export type RecipeOrigin =
  | { kind: 'declared-source'; url: string }
  | { kind: 'folder-entry'; folder: string; title: string; authors: string[] }
  /** A receipt written before origins were recorded; matched once, then upgraded. */
  | { kind: 'legacy'; title: string; source: string };

export function originKey(origin: RecipeOrigin): Promise<string> {
  return digest(origin);
}

/**
 * The part of an installed resource that comes from the shared workflow.
 *
 * Local objects also carry ids, owners, revisions and timestamps. Those are
 * ours, change on every write, and must never make an unchanged resource look
 * edited. Everything here is authored by the recipe (or by the bindings the
 * person chose), so a hash of it answers both questions an update needs: "did
 * the person edit this?" and "did upstream change this?".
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

export function promptContent(
  value: Pick<PromptShortcut, 'name' | 'description' | 'slug' | 'prompt' | 'mentions'>
): unknown {
  return {
    kind: 'prompt',
    name: value.name,
    description: value.description ?? '',
    slug: value.slug,
    prompt: value.prompt,
    // Mention objects are local references, but a recipe cannot carry them:
    // their presence is the person's own addition and stays content.
    mentions: value.mentions,
  };
}

/**
 * An imported Schedule's anchor and its enabled state are local decisions: the
 * recipe says how often, the person says from when and whether it runs. Keeping
 * them out of the content hash means an update does not look like a change
 * merely because it was imported at a different time.
 */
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

/**
 * `created` wrote the object from this workflow; `adopted` recognized an
 * identical object that was already here; the rest record why a row is not
 * simply its installed self.
 */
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
  /**
   * Content hash of what this workflow last wrote, or of what it adopted. Used
   * to tell "the person edited this" from "upstream changed this".
   */
  baseline: z.string().optional(),
  /**
   * Content this row was authorized to replace when a write started. A retry
   * may overwrite only that exact content, never a later edit.
   */
  pendingFrom: z.string().optional(),
  /** Prompt slug this row installed under, when a local clash changed it. */
  slug: z.string().optional(),
  rolePath: z.string().optional(),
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
 * Read an older receipt without inventing anything it did not record.
 *
 * Its baselines hashed the whole local object, so they can never match a
 * content hash. Dropping them marks every row as unknown: the first update
 * reports the difference instead of overwriting on a guess, and the next
 * successful write records a comparable baseline.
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
  /** Nothing here yet; installing writes it. */
  | 'add'
  /** An identical local object exists; record it instead of writing a duplicate. */
  | 'adopt'
  /** The person did not touch it and upstream changed it. */
  | 'update'
  /** The person edited it and upstream did not change it. */
  | 'keep'
  /** Both changed: the person decides. */
  | 'conflict'
  /** Same content as the installed revision. */
  | 'unchanged'
  /** This workflow installed it, but the object is gone now. */
  | 'restore'
  /** Upstream no longer includes it. */
  | 'upstream-removed'
  /** A Prompt Shortcut already uses this slug with different content. */
  | 'slug-taken'
  /** A Role or Schedule with this name exists with different content. */
  | 'name-taken';

export type ThreeWay = { exists: boolean; baseline?: string; local?: string; remote: string };

/**
 * The comparison behind every row decision. Equality of hashes is enough: no
 * prompt prose is merged, so the only questions are whether each side still
 * looks like the installed revision.
 */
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
