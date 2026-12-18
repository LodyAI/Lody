/**
 * Consolidated Lody P3 extension codecs, schemas, ports, and standalone helpers
 * (`drivers/extensions/lody-extensions.ts`).
 *
 * Exclusive home inside `drivers/` for wire-level `acp-extension-core` codecs and
 * `_lody/*` / `ai.lody/*` capability ports. Supports both V2 key-level-patch-safe
 * reverse-DNS top-level keys (`ai.lody/<feature>`) and legacy V1 nested `_meta.lody.*`.
 */

import type * as acp from '@agentclientprotocol/sdk/unstable';
import {
  sanitizeGoalObjective,
  trustsUntaggedAcpSessionTitle,
  type AcpSessionNotification,
  type AgentConfigCliType,
  type SessionGoalAction,
  type SessionGoalContent,
} from '@lody/shared';
import { createAntigravityQuotaReader, isAntigravityRegistryAgent } from '../../antigravity-quota';
import {
  asAgentWireSessionId,
  readLodyExtensionMeta,
  rootSessionScope,
  type AgentProtocolVersion,
  type AgentSessionPorts,
  type AgentWireSessionId,
  type DomainActivityChangedEvent,
  type DomainGoalControlResponse,
  type DomainRateLimitsRequest,
  type DomainWorktreeProject,
} from '@lody/shared/agent-domain';
import {
  LODY_EXTENSION_METHODS,
  LODY_SUBAGENT_EVENT_METHOD,
  MAX_USAGE_SCOPE_ID_LENGTH,
  isLodyPromptSuggestion,
  isLodySubagentEvent,
  normalizeLodyExtensionMethod,
  type LodyExtensionCapabilities,
  type LodyGoalCapability,
  type LodyPromptSuggestion,
  type LodySessionConfig,
  type LodySubagentEvent,
  type RateLimitsGetRequest,
  type RateLimitsSnapshot,
  type SessionUsageUpdate,
} from 'acp-extension-core';
import { z } from 'zod';
import { resolveGoalActionTransport } from '../../goal-control';
import {
  getHandshakeCapabilitiesMeta,
  withStandaloneNegotiatedConnection,
  type ProtocolVersionCacheKey,
  type ProtocolVersionCacheStore,
} from '../negotiate-connection';
import type { WireConnectionHandle } from '../protocol-driver';
import { isPlainRecord, toSendOptions } from '../shared/wire-codecs';

const VersionOneSchema = z.object({ version: z.literal(1) });
const GoalActionSchema = z.enum(['set', 'pause', 'resume', 'clear']);
const EmptyStrictObjectSchema = z.object({}).strict();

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

export const LodyGoalSnapshotSchema = z.object({
  objective: z.string(),
  status: z.enum(['active', 'paused', 'blocked', 'limited', 'complete']),
  tokenBudget: z.number().nullable().optional(),
  tokensUsed: z.number().optional(),
  timeUsedSeconds: z.number().optional(),
  createdAtEpochSeconds: z.number().nonnegative().optional(),
  updatedAtEpochSeconds: z.number().nonnegative().optional(),
});

const GoalControlResponseSchema = z.object({
  goal: LodyGoalSnapshotSchema.nullable().optional(),
});

const LodyNoticeInnerSchema = z.object({
  level: z.enum(['info', 'warning', 'error']),
  message: z.string(),
  source: z.string().optional(),
});

const TitleSourceSchema = z.enum(['explicit', 'generated', 'fallback', 'unset']);
const UsageScopeIdSchema = z.string().min(1).max(MAX_USAGE_SCOPE_ID_LENGTH);

export type LodyExtensionEvent =
  | { readonly type: 'subagent'; readonly event: LodySubagentEvent }
  | {
      readonly type: 'usage';
      readonly update: SessionUsageUpdate;
      readonly accountingId?: string;
      readonly promptCache?: import('@lody/shared').SessionPromptCacheObservation;
    }
  | { readonly type: 'rateLimits'; readonly snapshot: RateLimitsSnapshot }
  | {
      readonly type: 'sessionActivity';
      readonly event: Extract<DomainActivityChangedEvent, { readonly authority: 'advisory' }>;
    }
  | { readonly type: 'promptSuggestion'; readonly update: LodyPromptSuggestion };

export function parseLodyExtensionCapabilities(
  meta: Record<string, unknown> | null | undefined
): LodyExtensionCapabilities {
  if (!meta) return {};
  const legacyLody = isPlainRecord(meta.lody) ? meta.lody : {};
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

function parseUsageScopeId(params: Record<string, unknown>): string | null {
  const meta = isPlainRecord(params._meta) ? params._meta : undefined;
  const raw = readLodyExtensionMeta(meta, 'usage_scope_id', 'usageScopeId');
  const parsed = UsageScopeIdSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/**
 * Sorbet's usage metadata (`_meta.sorbet.promptCache`, versioned by the agent).
 * Lenient: any malformed or missing piece degrades to no observation rather
 * than dropping the usage update itself.
 */
const SorbetPromptCacheSchema = z.object({
  retention: z.enum(['none', 'short', 'long']).optional(),
  ttlMs: z.number().positive().optional(),
  warm: z.boolean(),
  lastSettledAtUnixMs: z.number().positive().optional(),
  expiresAtUnixMs: z.number().positive().optional(),
  compactedSince: z.boolean(),
});

export function parseSorbetPromptCacheMeta(
  params: Record<string, unknown>
): import('@lody/shared').SessionPromptCacheObservation | null {
  const meta = isPlainRecord(params._meta) ? params._meta : undefined;
  const sorbet = meta && isPlainRecord(meta.sorbet) ? meta.sorbet : undefined;
  const raw = sorbet && isPlainRecord(sorbet.promptCache) ? sorbet.promptCache : undefined;
  if (!raw) return null;
  const parsed = SorbetPromptCacheSchema.safeParse(raw);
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
    const promptCache = parseSorbetPromptCacheMeta(args.params);
    return {
      type: 'usage',
      update,
      ...(promptCache ? { promptCache } : {}),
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
    const update = SessionActivityUpdateSchema.parse(args.params);
    const background = Array.from({ length: update.backgroundTaskCount }, (_, idx) => ({
      kind: 'tool_call' as const,
      id: `v1-bg-${idx + 1}`,
    }));
    return {
      type: 'sessionActivity',
      event: {
        kind: 'activity_changed',
        authority: 'advisory',
        scope: rootSessionScope(asAgentWireSessionId(update.sessionId)),
        snapshot:
          update.state === 'idle'
            ? { state: 'idle', background }
            : { state: update.state, background },
      },
    };
  }
  return null;
}

/** Build `_meta` extension payload for `session/new`, `session/load`, `session/resume`, or `session/fork`. */
export const encodeSessionSetupExtensionMeta = (args: {
  readonly protocolVersion: AgentProtocolVersion;
  readonly clientIdentifier?: string;
  readonly worktreeProject?: DomainWorktreeProject;
  readonly forkAtTurnId?: string;
  readonly modelId?: string;
  readonly configOptionValues?: Readonly<Record<string, string | boolean>>;
  readonly includeSessionConfigInMeta: boolean;
}): Record<string, unknown> | undefined => {
  const sessionConfig: LodySessionConfig | undefined =
    args.includeSessionConfigInMeta &&
    (args.modelId || (args.configOptionValues && Object.keys(args.configOptionValues).length > 0))
      ? {
          version: 1,
          ...(args.modelId ? { modelId: args.modelId } : {}),
          configOptionValues: { ...(args.configOptionValues ?? {}) },
        }
      : undefined;

  const lody: Record<string, unknown> = {
    ...(args.worktreeProject ? { worktreeProject: args.worktreeProject } : {}),
    ...(args.forkAtTurnId !== undefined
      ? { forkAtTurn: { version: 1 as const, turnId: args.forkAtTurnId } }
      : {}),
    ...(sessionConfig ? { sessionConfig } : {}),
  };

  if (args.protocolVersion === 2) {
    const v2Meta: Record<string, unknown> = {
      ...(args.worktreeProject ? { 'ai.lody/worktree_project': args.worktreeProject } : {}),
      ...(args.forkAtTurnId !== undefined
        ? { 'ai.lody/fork_at_turn': { version: 1, turnId: args.forkAtTurnId } }
        : {}),
      ...(sessionConfig ? { 'ai.lody/session_config': sessionConfig } : {}),
      ...(Object.keys(lody).length > 0 ? { lody } : {}),
    };
    return Object.keys(v2Meta).length > 0 ? v2Meta : undefined;
  }

  if (args.clientIdentifier === undefined && Object.keys(lody).length === 0) {
    return undefined;
  }

  return {
    ...(args.clientIdentifier !== undefined ? { clientIdentifier: args.clientIdentifier } : {}),
    ...(Object.keys(lody).length > 0 ? { lody } : {}),
  };
};

/** Decode a Goal snapshot or explicit clear (`null`) from `session_info_update._meta`. */
export const decodeGoalFromSessionInfoMeta = (
  threadId: string,
  meta: Record<string, unknown> | null | undefined
):
  | { readonly kind: 'absent' }
  | { readonly kind: 'invalid'; readonly message: string }
  | { readonly kind: 'cleared'; readonly threadId: string }
  | { readonly kind: 'updated'; readonly goal: SessionGoalContent } => {
  if (!meta) return { kind: 'absent' };
  const raw = readLodyExtensionMeta(meta, 'goal', 'goal');
  if (raw === undefined) return { kind: 'absent' };
  if (raw === null) return { kind: 'cleared', threadId };

  const parsed = LodyGoalSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    return { kind: 'invalid', message: parsed.error.message };
  }
  const goal = parsed.data;
  return {
    kind: 'updated',
    goal: {
      type: 'goal',
      threadId,
      objective: sanitizeGoalObjective(goal.objective),
      status: goal.status === 'limited' ? 'blocked' : goal.status,
      tokenBudget: goal.tokenBudget ?? null,
      ...(goal.tokensUsed !== undefined ? { tokensUsed: goal.tokensUsed } : {}),
      ...(goal.timeUsedSeconds !== undefined ? { timeUsedSeconds: goal.timeUsedSeconds } : {}),
      ...(goal.createdAtEpochSeconds !== undefined
        ? { createdAt: goal.createdAtEpochSeconds * 1_000 }
        : {}),
      ...(goal.updatedAtEpochSeconds !== undefined
        ? { updatedAt: goal.updatedAtEpochSeconds * 1_000 }
        : {}),
    },
  };
};

/** Decode a Lody structured notice from `session_info_update._meta`. */
export const decodeNoticeFromSessionInfoMeta = (
  meta: Record<string, unknown> | null | undefined
): {
  readonly level: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly source?: string;
} | null => {
  const raw = readLodyExtensionMeta(meta, 'notice', 'notice');
  if (raw === undefined) return null;
  const parsed = LodyNoticeInnerSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
};

/** Resolve authoritative session title update according to `titleSource` and provider ownership rules. */
export const resolveAuthoritativeSessionTitle = (args: {
  readonly rawTitle: string | null | undefined;
  readonly meta: Record<string, unknown> | null | undefined;
  readonly ownsSessionTitleCapability: boolean;
  readonly cliType?: AgentConfigCliType;
  readonly agentType?: string;
}): string | null => {
  const rawSource = readLodyExtensionMeta(args.meta, 'title_source', 'titleSource');
  const hasTitleSourceTag = rawSource !== undefined;
  const parsed = hasTitleSourceTag ? TitleSourceSchema.safeParse(rawSource) : undefined;
  const parsedSource = parsed?.success ? parsed.data : undefined;

  const trustsUntagged = trustsUntaggedAcpSessionTitle(args.cliType, args.agentType);
  const isAuthoritative = hasTitleSourceTag
    ? parsedSource === 'explicit' ||
      (args.ownsSessionTitleCapability && parsedSource === 'generated')
    : !args.ownsSessionTitleCapability && trustsUntagged;

  if (!isAuthoritative) return null;
  const trimmed = typeof args.rawTitle === 'string' ? args.rawTitle.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
};

const sendLodyArchiveRpc = async (
  connection: WireConnectionHandle,
  sessionId: string,
  archived: boolean,
  signal?: AbortSignal
): Promise<void> => {
  const method = archived
    ? LODY_EXTENSION_METHODS.sessionArchive
    : LODY_EXTENSION_METHODS.sessionUnarchive;
  const raw = await connection.rawRequest(method, { sessionId }, signal ? { signal } : undefined);
  EmptyStrictObjectSchema.parse(raw);
};

/** Create a P3 archive port backed by `_lody/session/archive` and `_lody/session/unarchive`. */
export const makeLodyExtArchivePort = (
  connection: WireConnectionHandle,
  mode: 'native' | 'title-marker'
): NonNullable<AgentSessionPorts['archive']> => ({
  strategy: mode === 'native' ? 'lody-extension-native' : 'lody-extension-title-marker',
  setArchived: ({ sessionId, archived }) => sendLodyArchiveRpc(connection, sessionId, archived),
});

/** Create a typed goal status-action port bound to an active `WireConnectionHandle`. */
export const makeLodyGoalControlPort = (
  connection: WireConnectionHandle,
  capability: LodyGoalCapability
): NonNullable<AgentSessionPorts['goal']> => ({
  supportedActions: capability.actions,
  async sendStatusAction(
    sessionId: AgentWireSessionId,
    action: Extract<SessionGoalAction, 'pause' | 'clear'>
  ): Promise<DomainGoalControlResponse> {
    if (resolveGoalActionTransport(capability, action) !== 'request') {
      throw new Error(
        `[ACP_GOAL_UNSUPPORTED] Agent did not advertise out-of-band goal control for ${action}`
      );
    }
    const response = await connection.rawRequest<unknown, { sessionId: string; action: string }>(
      LODY_EXTENSION_METHODS.sessionGoal,
      { sessionId, action }
    );
    const parsed = GoalControlResponseSchema.safeParse(response);
    if (!parsed.success) {
      throw new Error(
        `[ACP_GOAL_INVALID_RESPONSE] Agent returned an invalid goal control response: ${parsed.error.message}`
      );
    }
    return parsed.data;
  },
});

/** Query and validate a `RateLimitsSnapshot` over an initialized wire connection. */
export const queryRateLimitsViaWire = async (
  connection: Pick<WireConnectionHandle, 'rawRequest'>,
  request: RateLimitsGetRequest = {}
): Promise<RateLimitsSnapshot> => {
  const response = await connection.rawRequest(LODY_EXTENSION_METHODS.rateLimitsGet, request);
  return parseRateLimitsSnapshot(response);
};

/** Assemble all active P3 Lody extension ports for a connection (used by both V1 and V2 drivers). */
export const assembleLodyExtensionPorts = (
  connection: WireConnectionHandle,
  lodyCapabilities: LodyExtensionCapabilities
): Pick<AgentSessionPorts, 'archive' | 'goal' | 'queryRateLimits'> => ({
  ...(lodyCapabilities.sessionArchive
    ? { archive: makeLodyExtArchivePort(connection, lodyCapabilities.sessionArchive.mode) }
    : {}),
  ...(lodyCapabilities.goal
    ? { goal: makeLodyGoalControlPort(connection, lodyCapabilities.goal) }
    : {}),
  ...(lodyCapabilities.rateLimits?.query === true
    ? {
        queryRateLimits: (request?: DomainRateLimitsRequest) =>
          queryRateLimitsViaWire(connection, request),
      }
    : {}),
});

export type StandaloneSessionArchiveResult =
  | 'native'
  | 'title-marker'
  | 'unsupported'
  | 'superseded';

/**
 * Initialize a standalone sessionless ACP connection on `stream` (V2-first with V1 fallback)
 * and apply P2 V2 `session/archive` / `session/unarchive` or P3 `_lody/session/archive`.
 */
export const initializeAndSetStandaloneSessionArchived = (
  stream: acp.Stream,
  options: {
    readonly nativeSessionId: string;
    readonly archived: boolean;
    readonly shouldApply: () => Promise<boolean>;
    readonly signal?: AbortSignal;
    readonly versionCache?: ProtocolVersionCacheStore;
    readonly cacheKey?: ProtocolVersionCacheKey;
  }
): Promise<StandaloneSessionArchiveResult> =>
  withStandaloneNegotiatedConnection(
    stream,
    'lody-session-archive',
    async (handshake) => {
      if (
        handshake.protocolVersion === 2 &&
        handshake.initResponse.capabilities?.session?.archive != null
      ) {
        if (!(await options.shouldApply())) return 'superseded';
        options.signal?.throwIfAborted();
        const sendOpts = toSendOptions(options.signal);
        if (options.archived) {
          await handshake.connection.archiveSession(
            { sessionId: options.nativeSessionId },
            sendOpts
          );
        } else {
          await handshake.connection.unarchiveSession(
            { sessionId: options.nativeSessionId },
            sendOpts
          );
        }
        return 'native';
      }

      const extCapability = parseLodyExtensionCapabilities(
        getHandshakeCapabilitiesMeta(handshake)
      ).sessionArchive;
      if (!extCapability) return 'unsupported';
      if (!(await options.shouldApply())) return 'superseded';
      options.signal?.throwIfAborted();
      await sendLodyArchiveRpc(
        handshake.connection,
        options.nativeSessionId,
        options.archived,
        options.signal
      );
      return extCapability.mode;
    },
    {
      signal: options.signal,
      versionCache: options.versionCache,
      cacheKey: options.cacheKey,
    }
  );

/**
 * Initialize a standalone sessionless ACP connection on `stream` (V2-first with V1 fallback)
 * and execute `_lody/rate_limits/get`.
 */
export const initializeAndQueryAcpRateLimits = (
  stream: acp.Stream,
  signal?: AbortSignal,
  options?: {
    readonly versionCache?: ProtocolVersionCacheStore;
    readonly cacheKey?: ProtocolVersionCacheKey;
    readonly agent?: { cliType: AgentConfigCliType; agentType: string; workdir: string };
  }
): Promise<RateLimitsSnapshot> => {
  const antigravity = createAntigravityQuotaReader();
  return withStandaloneNegotiatedConnection(
    stream,
    'lody-rate-limits-probe',
    async (handshake) => {
      const capabilities = parseLodyExtensionCapabilities(getHandshakeCapabilitiesMeta(handshake));
      if (capabilities.rateLimits?.query !== true) {
        if (
          handshake.protocolVersion === 1 &&
          options?.agent &&
          isAntigravityRegistryAgent(options.agent) &&
          handshake.initResponse.agentInfo?.name === 'antigravity-acp'
        ) {
          const conn = handshake.connection;
          return await antigravity.read(
            {
              newSession: (params) => conn.newSession(params),
              prompt: (params) => conn.prompt(params),
              deleteSession: (params) => conn.deleteSession(params),
              closed: new Promise<void>((resolve) => {
                if (conn.signal.aborted) resolve();
                else conn.signal.addEventListener('abort', () => resolve(), { once: true });
              }),
            },
            options.agent.workdir,
            {
              deleteSession:
                handshake.initResponse.agentCapabilities?.sessionCapabilities?.delete != null,
            }
          );
        }
        throw new Error('Rate-limit query unsupported');
      }
      return await queryRateLimitsViaWire(handshake.connection);
    },
    {
      signal,
      versionCache: options?.versionCache,
      cacheKey: options?.cacheKey,
      v1Callbacks: {
        sessionUpdate: async (params) => {
          await antigravity.update(params as unknown as AcpSessionNotification);
        },
      },
    }
  );
};
