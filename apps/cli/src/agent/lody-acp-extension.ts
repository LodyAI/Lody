import { parseLodyMessagePhase } from '@lody/shared';
import { readLodyExtensionMeta } from '@lody/shared/agent-domain';
import {
  LODY_EXTENSION_METHODS,
  LODY_SUBAGENT_EVENT_METHOD,
  isLodySubagentEvent,
  isLodyPromptSuggestion,
  type LodyPromptSuggestion,
  type LodySubagentEvent,
  MAX_USAGE_SCOPE_ID_LENGTH,
  normalizeLodyExtensionMethod,
  type LodyExtensionCapabilities,
  type LodySessionActivityUpdate,
  type RateLimitsSnapshot,
  type SessionUsageUpdate,
} from 'acp-extension-core';
import { z } from 'zod';

const VersionOneSchema = z.object({ version: z.literal(1) });
const GoalActionSchema = z.enum(['set', 'pause', 'resume', 'clear']);
const LodyCapabilitiesSchema = z
  .object({
    sessionTitle: VersionOneSchema.optional().catch(undefined),
    subagentEvents: VersionOneSchema.optional().catch(undefined),
    usage: VersionOneSchema.optional(),
    rateLimits: VersionOneSchema.extend({ query: z.literal(true).optional() }).optional(),
    forkAtTurn: VersionOneSchema.optional(),
    steering: VersionOneSchema.extend({
      transport: z.enum(['request', 'prompt']),
      upstreamTurn: z.enum(['same', 'handoff']),
      configPolicy: z.enum(['active', 'apply']),
    }).optional(),
    tasks: VersionOneSchema.extend({
      background: z.literal(true).optional(),
      scheduled: z.literal(true).optional(),
    }).optional(),
    subagents: VersionOneSchema.extend({
      lifecycle: z.literal(true),
      list: z.literal(true).optional(),
      cancel: z.literal(true).optional(),
      output: z.literal(true).optional(),
    }).optional(),
    goal: VersionOneSchema.extend({
      actions: z.array(GoalActionSchema),
      // Which transport carries which action. `actions` alone cannot say, and
      // sending a work-starting action out-of-band would produce turns Lody has
      // nowhere to attribute.
      controlActions: z.array(GoalActionSchema).optional(),
      promptActions: z.array(GoalActionSchema).optional(),
    }).optional(),
    compaction: VersionOneSchema.optional(),
    sessionHistory: VersionOneSchema.optional(),
    sessionArchive: VersionOneSchema.extend({ mode: z.enum(['native', 'title-marker']) })
      .optional()
      .catch(undefined),
    worktreeProject: VersionOneSchema.optional(),
    sessionActivity: VersionOneSchema.optional().catch(undefined),
    promptSuggestions: VersionOneSchema.optional().catch(undefined),
  })
  .partial();

/** Exhaustive mapping from V2 reverse-DNS `ai.lody/*` capability keys to legacy `lody.*` keys. */
const V2_TO_LEGACY_CAPABILITY_KEYS: readonly (readonly [string, string])[] = [
  ['ai.lody/session_title', 'sessionTitle'],
  ['ai.lody/subagent_events', 'subagentEvents'],
  ['ai.lody/usage', 'usage'],
  ['ai.lody/rate_limits', 'rateLimits'],
  ['ai.lody/fork_at_turn', 'forkAtTurn'],
  ['ai.lody/steering', 'steering'],
  ['ai.lody/tasks', 'tasks'],
  ['ai.lody/subagents', 'subagents'],
  ['ai.lody/goal', 'goal'],
  ['ai.lody/compaction', 'compaction'],
  ['ai.lody/session_history', 'sessionHistory'],
  ['ai.lody/session_archive', 'sessionArchive'],
  ['ai.lody/worktree_project', 'worktreeProject'],
  ['ai.lody/session_activity', 'sessionActivity'],
  ['ai.lody/prompt_suggestions', 'promptSuggestions'],
];

const SessionActivityUpdateSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  state: z.enum(['idle', 'running', 'requires_action']),
  backgroundTaskCount: z.number().int().nonnegative(),
});

const ModelUsageSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadInputTokens: z.number().nonnegative(),
  cacheCreationInputTokens: z.number().nonnegative().optional(),
  reasoningOutputTokens: z.number().nonnegative().optional(),
  webSearchRequests: z.number().nonnegative().optional(),
  costUSD: z.number().nonnegative().optional(),
  contextWindow: z.number().positive().optional(),
});

const SessionUsageUpdateSchema = z.object({
  sessionId: z.string().min(1),
  usage: ModelUsageSchema,
  modelUsage: z.record(z.string(), ModelUsageSchema).optional(),
  delta: z
    .object({
      usage: ModelUsageSchema,
      modelUsage: z.record(z.string(), ModelUsageSchema),
    })
    .optional(),
});

const RateLimitWindowSchema = z.object({
  label: z.string().optional(),
  usedPercent: z.number().min(0).max(100),
  windowDurationSeconds: z.number().nonnegative().nullable(),
  resetsAtEpochSeconds: z.number().int().positive().nullable(),
});

const RateLimitWalletSchema = z.object({
  balanceCents: z.number(),
  totalCents: z.number(),
  monthlyChargeLimitEnabled: z.boolean(),
  monthlyChargeLimitCents: z.number(),
  monthlyUsedCents: z.number(),
  currency: z.string().min(1),
});

const RateLimitSchema = z.object({
  limitId: z.string().min(1),
  scope: z.object({
    providerId: z.string().min(1),
    accountId: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
  }),
  limitName: z.string().nullable().optional(),
  planName: z.string().nullable().optional(),
  windows: z.array(RateLimitWindowSchema),
  wallet: RateLimitWalletSchema.nullable().optional(),
});

const RateLimitsSnapshotSchema = z.object({
  rateLimits: z.array(RateLimitSchema),
  fetchedAtEpochSeconds: z.number().nonnegative().optional(),
});

export type LodyExtensionEvent =
  | { readonly type: 'subagent'; readonly event: LodySubagentEvent }
  | { readonly type: 'usage'; readonly update: SessionUsageUpdate; readonly accountingId?: string }
  | { readonly type: 'rateLimits'; readonly snapshot: RateLimitsSnapshot }
  | { readonly type: 'sessionActivity'; readonly update: LodySessionActivityUpdate }
  | { readonly type: 'promptSuggestion'; readonly update: LodyPromptSuggestion };

export function parseLodyExtensionCapabilities(
  meta: Record<string, unknown> | null | undefined
): LodyExtensionCapabilities {
  if (!meta) return {};
  const legacyLody =
    typeof meta.lody === 'object' && meta.lody !== null && !Array.isArray(meta.lody)
      ? (meta.lody as Record<string, unknown>)
      : {};
  const merged: Record<string, unknown> = { ...legacyLody };
  for (const [v2Key, legacyKey] of V2_TO_LEGACY_CAPABILITY_KEYS) {
    if (meta[v2Key] !== undefined) {
      merged[legacyKey] = meta[v2Key];
    }
  }
  const parsed = LodyCapabilitiesSchema.safeParse(merged);
  return parsed.success ? parsed.data : {};
}

export function parseRateLimitsSnapshot(value: unknown): RateLimitsSnapshot {
  return RateLimitsSnapshotSchema.parse(value);
}

export { parseLodyMessagePhase };

const UsageScopeIdSchema = z.string().min(1).max(MAX_USAGE_SCOPE_ID_LENGTH);

// A scoped update is cumulative only within its scope, so each scope gets its own
// accounting identity. Unscoped adapters retain their session-lifetime identity.
function parseUsageScopeId(params: Record<string, unknown>): string | null {
  const meta =
    typeof params._meta === 'object' && params._meta !== null && !Array.isArray(params._meta)
      ? (params._meta as Record<string, unknown>)
      : undefined;
  const raw = readLodyExtensionMeta(meta, 'usage_scope_id', 'usageScopeId');
  const parsed = UsageScopeIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function parseLodyExtensionMessage(args: {
  method: string;
  params: Record<string, unknown>;
  sessionId: string;
}): LodyExtensionEvent | null {
  const method = normalizeLodyExtensionMethod(args.method);
  if (method === LODY_SUBAGENT_EVENT_METHOD) {
    return isLodySubagentEvent(args.params) && args.params.sessionId === args.sessionId
      ? { type: 'subagent', event: args.params }
      : null;
  }
  if (method === LODY_EXTENSION_METHODS.sessionUsageUpdate) {
    const update = SessionUsageUpdateSchema.parse(args.params);
    const scopeId = parseUsageScopeId(args.params);
    return {
      type: 'usage',
      update,
      ...(scopeId
        ? { accountingId: `${update.sessionId}:scope:${encodeURIComponent(scopeId)}` }
        : {}),
    };
  }
  if (method === LODY_EXTENSION_METHODS.rateLimitsUpdate) {
    return { type: 'rateLimits', snapshot: parseRateLimitsSnapshot(args.params) };
  }
  if (method === LODY_EXTENSION_METHODS.sessionPromptSuggestion) {
    return isLodyPromptSuggestion(args.params)
      ? { type: 'promptSuggestion', update: args.params }
      : null;
  }
  if (method === LODY_EXTENSION_METHODS.sessionActivityUpdate) {
    return { type: 'sessionActivity', update: SessionActivityUpdateSchema.parse(args.params) };
  }

  return null;
}
