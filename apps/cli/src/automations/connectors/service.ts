import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  BOT_TRIGGER_WORK_ITEMS_RETENTION_LIMIT,
  BotTriggerPolicySchema,
  ConnectorTriggerConfigSchema,
  canManageWorkspaceBot,
  formatBotTriggerWakePrompt,
  formatConnectorTriggerSummary,
  getServerNow,
  getSessionRoomId,
  isBotSession,
  isLoroRepoDocDeleted,
  normalizeBotExternalRefs,
  resolveEffectivePrimaryChatDelivery,
  schedulePolicyTriggerId,
  type BotChannelSettings,
  type BotChannelSettingsPatch,
  type BotConnectionDoc,
  type BotConnectionGroupSummary,
  type BotConnectionPendingPairing,
  type BotConnectionRuntimeStatus,
  type BotConnectorStatusSummary,
  type BotExternalRef,
  type BotId,
  type BotProactiveCardSpec,
  type BotTriggerAction,
  type BotTriggerDeliveryTarget,
  type BotTriggerDoc,
  type BotTriggerPolicy,
  type BotTriggerReceiptMeta,
  type ConnectorPluginId,
  type ConnectorPluginStatus,
  type ConnectorTriggerConfig,
  type MachineBotTriggersOperation,
  type MachineId,
  type NormalizedTriggerEvent,
  type SessionBotTriggersResponse,
  type SessionId,
  type SessionMeta,
  type VerifiedWorkspaceBot,
  type WorkspaceId,
} from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import {
  pruneCompletedTriggerWorkItemsInRepo,
  readVerifiedWorkspaceBotForSessionStrict,
  resolveBotHostStatus,
} from '@/bot/bot-catalog';
import { enqueueBotSessionTurn } from '@/bot/bot-turn-enqueue';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import { OrchestrationConnection, type DatabaseLocation } from '@/orchestration/platform/database';
import { createSessionBackend } from '@/session/session-backend';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import { automationIdentity } from '../storage/ledger';
import { AutomationWakeGate } from '../wake-gate';
import { BotConnectionRuntime } from './connection-runtime';
import { parsePreflightSeenItemsJson, runBotTriggerPreflight } from './preflight';
import {
  LifecycleController,
  archiveSessionBestEffort,
  collectWorkspaceHints,
  createConnectorHostContext,
  createHiddenBotContextSession,
  dedupeChannelAttachments,
  readBotMessages,
  parseJsonSafely,
  pruneRowsByLimit,
  readAliveSessionMeta,
  resolveActivePrimaryBotSession,
  rowBelongsToBot,
  summarizeSingleLine,
  upsertBotWorkItemBestEffort,
  type BotTurnOutcomeInput,
} from './dispatch';
import {
  createDefaultConnectorRegistry,
  getTriggerPlugin,
  listPluginManifests,
  type ConnectorPluginRegistry,
} from './registry';
import { pluginDisplayName } from './pairing';
import {
  initBotConnectorSchema,
  type StoredTriggerContextRow,
  type StoredTriggerRow,
  type StoredTurnPolicyRow,
} from './schema';
import {
  InMemoryConnectorSecretStore,
  SystemConnectorSecretStore,
  type ConnectorSecretStore,
} from './secret-store';
import {
  CONNECTOR_SETUP_SKILL_URI,
  buildConnectorSetupRenderContext,
  getConnectorSetupStep,
  listConnectorSetupCatalogEntries,
  renderConnectorSetupStepGenui,
  type ConnectorSetupCatalogEntry,
  type ConnectorSetupRenderContext,
} from './setup-kit';
import {
  isChannelConnectorPlugin,
  isTriggerConnectorPlugin,
  type AnyTriggerConnectorPlugin,
  type BotChannelMediaStore,
  type ConnectorAuthKind,
  type ConnectorCredentialProvider,
  type ConnectorHostContext,
  type ConnectorOutboundCardTone,
  type ConnectorOutboundLink,
  type ConnectorOutboundRichCard,
} from './types';

const COALESCE_WINDOW_MS = 10_000;
const DEFERRED_RETRY_MS = 5_000;
const TICK_MIN_SLEEP_MS = 2_000;
const TICK_IDLE_SLEEP_MS = 30_000;
const MAX_PENDING_EVENTS_PER_BATCH = 25;
const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_TRIGGER_CONTEXT_MAX_TURNS = 10;
const DEFAULT_TRIGGER_CONTEXT_MAX_AGE_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_CONCURRENT_CONTEXTS_PER_TRIGGER = 3;
const DEFAULT_MAX_IDLE_CONTEXTS_PER_TRIGGER = 24;
const SETTLED_TRIGGER_TURNS_RETENTION = 2_000;
const DEFAULT_SUBJECT_KEY = 'default';

const DEFAULT_POLICY: BotTriggerPolicy = { mode: 'summarize_and_notify', maxChildrenPerRun: 2 };

function parsePolicy(raw: string | null | undefined): BotTriggerPolicy {
  const parsed = parseJsonSafely<unknown>(raw);
  if (parsed === null) return { ...DEFAULT_POLICY };
  const validated = BotTriggerPolicySchema.safeParse(parsed);
  return validated.success ? validated.data : { ...DEFAULT_POLICY };
}

function parsePendingEvents(raw: string | null | undefined): NormalizedTriggerEvent[] {
  const parsed = parseJsonSafely<unknown>(raw);
  return Array.isArray(parsed) ? (parsed as NormalizedTriggerEvent[]) : [];
}

function parseExternalRefs(raw: string | null | undefined): BotExternalRef[] {
  const parsed = parseJsonSafely<unknown>(raw);
  return parsed === null ? [] : normalizeBotExternalRefs(parsed);
}

function parseTriggerConfig(
  raw: string | null | undefined,
  logger?: Logger,
  triggerId?: string
): ConnectorTriggerConfig | null {
  const parsed = parseJsonSafely<unknown>(raw, (error) => {
    logger?.debug(
      `[bot-triggers] Malformed config_json${triggerId ? ` for trigger ${triggerId}` : ''}: ${formatErrorMessage(error)}`
    );
  });
  if (parsed === null) return null;
  const validated = ConnectorTriggerConfigSchema.safeParse(parsed);
  return validated.success ? validated.data : null;
}

function parseCursorJson(
  raw: string | null | undefined,
  logger?: Logger,
  triggerId?: string
): unknown {
  return parseJsonSafely<unknown>(raw, (error) => {
    logger?.debug(
      `[bot-triggers] Malformed cursor_json${triggerId ? ` for trigger ${triggerId}` : ''}: ${formatErrorMessage(error)}`
    );
  });
}

function readRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('retryAfterMs' in error)) return undefined;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function buildExternalRefsFromEvents(
  pluginId: ConnectorPluginId,
  events: readonly NormalizedTriggerEvent[]
): BotExternalRef[] {
  const rawRefs: Array<{ kind: string; uri: string; label?: string }> = [];
  for (const ev of events) {
    if (!ev.url) continue;
    rawRefs.push({
      kind: `${pluginId}:${ev.eventKind}`.slice(0, 48),
      uri: ev.url,
      ...(ev.externalRefLabel ? { label: ev.externalRefLabel } : { label: ev.title }),
    });
  }
  return normalizeBotExternalRefs(rawRefs);
}

function formatTriggerChannelDeliveryText(args: {
  triggerTitle: string;
  summary: string;
  detailMarkdown?: string;
  externalRefs: readonly BotExternalRef[];
}): string {
  const body = args.detailMarkdown?.trim() || args.summary.trim();
  if (!body) return '';
  const parts: string[] = [`【${args.triggerTitle}】`, body];
  const missingRefs = args.externalRefs.filter((ref) => ref.uri && !body.includes(ref.uri));
  if (missingRefs.length > 0) {
    parts.push(
      missingRefs
        .map((ref) => (ref.label?.trim() ? `${ref.label.trim()}: ${ref.uri}` : ref.uri))
        .join('\n')
    );
  }
  return parts.join('\n\n').trim();
}

function buildTriggerChannelDeliveryCard(args: {
  pluginId: ConnectorPluginId;
  pluginLabel?: string;
  triggerTitle: string;
  outcome: BotTriggerReceiptMeta['outcome'];
  eventCount: number;
  summary: string;
  detailMarkdown?: string;
  card?: BotProactiveCardSpec;
  externalRefs: readonly BotExternalRef[];
}): ConnectorOutboundRichCard | undefined {
  const baseBody = args.detailMarkdown?.trim() || args.summary.trim();
  const bodyParts: string[] = [];
  if (baseBody) bodyParts.push(baseBody);
  if (args.card?.summary?.trim() && !baseBody.includes(args.card.summary.trim())) {
    bodyParts.push(args.card.summary.trim());
  }
  const markdown = bodyParts.join('\n\n').trim();
  if (!markdown) return undefined;

  const links: ConnectorOutboundLink[] = [];
  const seenUrls = new Set<string>();
  for (const ref of args.externalRefs) {
    const uri = ref.uri?.trim();
    if (!uri || (!uri.startsWith('https://') && !uri.startsWith('http://')) || seenUrls.has(uri)) {
      continue;
    }
    seenUrls.add(uri);
    const label = ref.label?.trim();
    links.push({
      label: label ? `查看 ${label}` : '查看详情',
      url: uri,
    });
  }

  let tone: ConnectorOutboundCardTone = 'info';
  if (args.outcome === 'needs_decision') {
    tone = 'warning';
  } else if (args.pluginId === 'schedule') {
    tone = 'neutral';
  } else if (args.pluginId === 'github') {
    const signalText = `${args.triggerTitle}\n${args.summary}\n${args.externalRefs.map((r) => r.label ?? '').join(' ')}`;
    if (/\bci\b.*fail|workflow.*fail|构建失败|ci 失败/i.test(signalText)) {
      tone = 'danger';
    } else if (/release\b|版本发布|新版本/i.test(signalText)) {
      tone = 'success';
    }
  }

  const subtitle =
    args.outcome === 'needs_decision'
      ? '需要你在 Lody 中确认后续操作'
      : args.card?.title?.trim() && args.card.title.trim() !== args.triggerTitle.trim()
        ? args.card.title.trim()
        : undefined;
  const pluginLabel = args.pluginId === 'schedule' ? '定时任务' : args.pluginLabel || args.pluginId;
  const footerParts = ['Lody Bot', pluginLabel];
  if (args.eventCount > 1) {
    footerParts.push(`${args.eventCount} 条动态`);
  }

  return {
    title: args.triggerTitle,
    ...(subtitle ? { subtitle } : {}),
    tone,
    markdown,
    ...(links.length > 0 ? { links } : {}),
    footer: footerParts.join(' · '),
  };
}

function toTriggerDoc(
  row: StoredTriggerRow,
  options?: { includeLastCheckAt?: boolean; logger?: Logger }
): BotTriggerDoc {
  const includeLastCheckAt = options?.includeLastCheckAt ?? true;
  const config = parseTriggerConfig(row.config_json, options?.logger, row.id);
  const policy = parsePolicy(row.policy_json);
  return {
    id: row.id,
    pluginId: row.plugin_id as ConnectorPluginId,
    ...(row.schedule_id ? { scheduleId: row.schedule_id } : {}),
    title: row.title,
    enabled: row.enabled !== 0,
    ...(config ? { summary: formatConnectorTriggerSummary(config), config } : {}),
    instruction: row.instruction,
    policyMode: policy.mode,
    ...(policy.allowedRoleIds?.length ? { allowedRoleIds: policy.allowedRoleIds } : {}),
    ...(policy.maxChildrenPerRun !== undefined
      ? { maxChildrenPerRun: policy.maxChildrenPerRun }
      : {}),
    ...(policy.deliveryTargets?.length ? { deliveryTargets: policy.deliveryTargets } : {}),
    ...(policy.deliveryTargets?.length && policy.primaryChatDelivery
      ? { primaryChatDelivery: policy.primaryChatDelivery }
      : {}),
    ...(policy.preflight ? { preflight: policy.preflight } : {}),
    ...(includeLastCheckAt && row.last_check_at !== null ? { lastCheckAt: row.last_check_at } : {}),
    ...(row.last_triggered_at !== null ? { lastTriggeredAt: row.last_triggered_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type BotTriggerTurnOutcomeInput = BotTurnOutcomeInput;

export interface BotTriggerServiceDeps {
  workspaceId: WorkspaceId;
  machineId: MachineId;
  userId: string;
  manager: LoroDocumentManager;
  logger: Logger;
  location?: DatabaseLocation;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  /** Extensible connector plugin registry (defaults to Feishu + Schedule + GitHub). */
  registry?: ConnectorPluginRegistry;
  /** Machine-local secret vault for persistent Connector Connections. */
  secretStore?: ConnectorSecretStore;
  /** Auth-kind-keyed credential providers consumed generically by connector plugins. */
  credentialProviders?: readonly ConnectorCredentialProvider[];
  /** Optional local runtime wake hook to immediately process freshly queued background turns. */
  enqueueSessionCheck?: (sessionId: SessionId) => void;
  /** Optional session image blob store for inbound/outbound IM image attachments. */
  mediaStore?: BotChannelMediaStore;
  /** Max trigger turns before rotating a trigger's background context session (default 10). */
  triggerContextMaxTurns?: number;
  /** Max age in ms before rotating a trigger's background context session (default 24h). */
  triggerContextMaxAgeMs?: number;
  /** Max settled (`done`/accepted/archived) trigger WorkItems retained per Bot (default 40). */
  triggerWorkItemRetentionLimit?: number;
  /** Max parallel per-subject background contexts running concurrently per trigger (default 3). */
  maxConcurrentContextsPerTrigger?: number;
  /** Max retained idle per-subject context sessions per trigger before archiving oldest (default 24). */
  maxIdleContextsPerTrigger?: number;
  /** Optional desktop sleep/Power Nap wake gate. */
  wakeGate?: AutomationWakeGate;
  /** Optional zero-token preflight runner override for deterministic tests. */
  runPreflight?: typeof runBotTriggerPreflight;
}

type TickSchedulerState =
  | { readonly _tag: 'idle' }
  | {
      readonly _tag: 'scheduled';
      readonly timer: ReturnType<typeof setTimeout>;
      readonly targetAt: number;
    }
  | { readonly _tag: 'running'; dirty: boolean };

export class BotTriggerService {
  private readonly connection: OrchestrationConnection;
  private readonly now: () => number;
  private readonly registry: ConnectorPluginRegistry;
  private readonly secretStore: ConnectorSecretStore;
  private readonly connectionRuntime: BotConnectionRuntime;
  private readonly credentialProviders = new Map<ConnectorAuthKind, ConnectorCredentialProvider>();
  private readonly lifecycle = new LifecycleController();
  private readonly triggerContextMaxTurns: number;
  private readonly triggerContextMaxAgeMs: number;
  private readonly triggerWorkItemRetentionLimit: number;
  private readonly maxConcurrentContextsPerTrigger: number;
  private readonly maxIdleContextsPerTrigger: number;
  private readonly wakeGate: AutomationWakeGate;
  private readonly ownsWakeGate: boolean;
  private readonly runPreflight: typeof runBotTriggerPreflight;
  private tickState: TickSchedulerState = { _tag: 'idle' };

  constructor(private readonly deps: BotTriggerServiceDeps) {
    this.now = deps.nowMs ?? getServerNow;
    this.registry = deps.registry ?? createDefaultConnectorRegistry();
    this.ownsWakeGate = !deps.wakeGate;
    this.wakeGate =
      deps.wakeGate ??
      new AutomationWakeGate({
        wallNow: this.now,
        ...(deps.nowMs ? { monotonicNow: this.now } : { followProcessPowerState: true }),
      });
    this.runPreflight = deps.runPreflight ?? runBotTriggerPreflight;
    this.triggerContextMaxTurns = Math.max(
      1,
      Math.floor(deps.triggerContextMaxTurns ?? DEFAULT_TRIGGER_CONTEXT_MAX_TURNS)
    );
    this.triggerContextMaxAgeMs = Math.max(
      1_000,
      Math.floor(deps.triggerContextMaxAgeMs ?? DEFAULT_TRIGGER_CONTEXT_MAX_AGE_MS)
    );
    this.triggerWorkItemRetentionLimit = Math.max(
      0,
      Math.floor(deps.triggerWorkItemRetentionLimit ?? BOT_TRIGGER_WORK_ITEMS_RETENTION_LIMIT)
    );
    this.maxConcurrentContextsPerTrigger = Math.max(
      1,
      Math.floor(
        deps.maxConcurrentContextsPerTrigger ?? DEFAULT_MAX_CONCURRENT_CONTEXTS_PER_TRIGGER
      )
    );
    this.maxIdleContextsPerTrigger = Math.max(
      1,
      Math.floor(deps.maxIdleContextsPerTrigger ?? DEFAULT_MAX_IDLE_CONTEXTS_PER_TRIGGER)
    );
    for (const provider of deps.credentialProviders ?? []) {
      this.credentialProviders.set(provider.authKind, provider);
    }

    const hash = automationIdentity(deps.machineId, deps.workspaceId).slice(0, 24);
    const location: DatabaseLocation = deps.location ?? {
      kind: 'disk',
      path: path.join(getLodyDataDir(), 'automations', `bot-triggers-${hash}.sqlite`),
    };
    this.connection = new OrchestrationConnection(location);
    initBotConnectorSchema(this.connection);

    this.secretStore =
      deps.secretStore ??
      (location.kind === 'memory'
        ? new InMemoryConnectorSecretStore()
        : new SystemConnectorSecretStore({
            machineId: deps.machineId,
            workspaceId: deps.workspaceId,
          }));

    this.connectionRuntime = new BotConnectionRuntime({
      workspaceId: deps.workspaceId,
      machineId: deps.machineId,
      userId: deps.userId,
      manager: deps.manager,
      logger: deps.logger,
      connection: this.connection,
      registry: this.registry,
      secretStore: this.secretStore,
      now: this.now,
      credentialProviders: this.credentialProviders,
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.enqueueSessionCheck ? { enqueueSessionCheck: deps.enqueueSessionCheck } : {}),
      ...(deps.mediaStore ? { mediaStore: deps.mediaStore } : {}),
      onBotCatalogChanged: () => {
        if (this.lifecycle.isRunning) this.scheduleNextTick(250);
      },
    });
  }

  getConnectionRuntime(): BotConnectionRuntime {
    return this.connectionRuntime;
  }

  awaitPendingWork(): Promise<void> {
    return this.connectionRuntime.awaitPendingWork();
  }

  private pruneSettledTriggerTurns(): void {
    pruneRowsByLimit(
      this.connection.raw,
      'bot_trigger_turns',
      'user_turn_id',
      'settled_at DESC, created_at DESC',
      'settled_at IS NOT NULL',
      [],
      SETTLED_TRIGGER_TURNS_RETENTION
    );
  }

  start(): void {
    if (!this.lifecycle.tryStart()) return;
    this.connectionRuntime.start();
    this.scheduleNextTick(1_000);
  }

  dispose(): Promise<void> {
    return this.lifecycle.dispose(async () => {
      if (this.ownsWakeGate) {
        this.wakeGate.dispose();
      }
      if (this.tickState._tag === 'scheduled') {
        clearTimeout(this.tickState.timer);
      }
      this.tickState = { _tag: 'idle' };

      const connDispose = this.connectionRuntime.dispose();
      await Promise.allSettled([connDispose]);
      await this.lifecycle.drainInflight();
      await this.connectionRuntime.dispose();
      this.connection.close();
    });
  }

  private hostContext(anchorSessionId?: SessionId): ConnectorHostContext {
    return createConnectorHostContext({
      workspaceId: this.deps.workspaceId,
      machineId: this.deps.machineId,
      userId: this.deps.userId,
      manager: this.deps.manager,
      credentialProviders: this.credentialProviders,
      fetchImpl: this.deps.fetchImpl,
      anchorSessionId,
    });
  }

  private listForBot(botId: BotId, fallbackSessionId?: string): BotTriggerDoc[] {
    const rows = fallbackSessionId
      ? (this.connection.raw
          .prepare(
            `SELECT * FROM bot_triggers WHERE bot_id = ? OR (bot_id IS NULL AND bot_session_id = ?) ORDER BY created_at ASC`
          )
          .all(botId, fallbackSessionId) as StoredTriggerRow[])
      : (this.connection.raw
          .prepare(`SELECT * FROM bot_triggers WHERE bot_id = ? ORDER BY created_at ASC`)
          .all(botId) as StoredTriggerRow[]);
    return rows.map((row) => toTriggerDoc(row, { logger: this.deps.logger }));
  }

  listForSession(botSessionId: string, botId?: BotId | null): BotTriggerDoc[] {
    if (botId) {
      return this.listForBot(botId, botSessionId);
    }
    const rows = this.connection.raw
      .prepare(`SELECT * FROM bot_triggers WHERE bot_session_id = ? ORDER BY created_at ASC`)
      .all(botSessionId) as StoredTriggerRow[];
    return rows.map((row) => toTriggerDoc(row, { logger: this.deps.logger }));
  }

  listConnectedChannels(botId: BotId): string[] {
    return this.connectionRuntime.listConnectedChannels(botId);
  }

  /**
   * Resolves a cached connector credential (e.g. GitHub App token with ambient
   * `gh auth token` fallback) reusing the workspace's registered providers.
   */
  async resolveCredential(
    authKind: ConnectorAuthKind,
    scope: string
  ): Promise<{ token: string; source?: string; raw?: unknown } | null> {
    const provider = this.credentialProviders.get(authKind);
    if (!provider) return null;
    return await provider.resolve(scope);
  }

  private async resolveOwnedBotId(
    botSessionId: SessionId,
    options?: { readonly actorUserId?: string }
  ): Promise<BotId | null> {
    const actorUserId = options?.actorUserId ?? this.deps.userId;
    if (actorUserId !== this.deps.userId) {
      throw new Error('Only the Bot owner can manage connectors');
    }
    const sessionRecord = await this.deps.manager.repo
      .getDocMeta(getSessionRoomId(botSessionId))
      .catch(() => undefined);
    if (this.lifecycle.isDisposingOrDisposed) {
      throw new Error('Bot trigger service is disposed');
    }
    if (!sessionRecord?.meta || isLoroRepoDocDeleted(sessionRecord)) {
      throw new Error('Bot session is unavailable');
    }
    const sessionMeta = sessionRecord.meta as SessionMeta;
    if (sessionMeta.machineId && sessionMeta.machineId !== this.deps.machineId) {
      throw new Error('Bot is hosted on another machine');
    }
    const read = await readVerifiedWorkspaceBotForSessionStrict(
      this.deps.manager.repo,
      this.deps.workspaceId,
      { ...sessionMeta, id: botSessionId }
    );
    if (this.lifecycle.isDisposingOrDisposed) {
      throw new Error('Bot trigger service is disposed');
    }
    if (read.status === 'read_error') {
      throw new Error('Unable to verify Bot ownership');
    }
    if (read.status !== 'ok') {
      throw new Error('Bot not found or ownership could not be verified');
    }
    const bot = read.bot;
    if (bot) {
      if (bot.isArchived === true) {
        throw new Error('Bot is archived');
      }
      if (bot.machineId !== this.deps.machineId) {
        throw new Error('Bot is hosted on another machine');
      }
      if (
        !canManageWorkspaceBot(bot, actorUserId) ||
        bot.ownerUserId !== this.deps.userId ||
        (sessionMeta.userId && bot.ownerUserId !== sessionMeta.userId)
      ) {
        throw new Error('Only the Bot owner can manage connectors');
      }
      return bot.id;
    }
    if (sessionMeta.userId && sessionMeta.userId !== actorUserId) {
      throw new Error('Only the Bot owner can manage connectors');
    }
    return null;
  }

  /**
   * Scoped non-secret connector inspection for `lody_bot_connector`.
   * Avoids unrelated external auth probes or channel group HTTP refreshes when filtered to one plugin.
   */
  async inspectConnectorSetup(
    botSessionId: SessionId,
    args?: { readonly pluginId?: ConnectorPluginId }
  ): Promise<{
    readonly skillUri: string;
    readonly plugins: readonly ConnectorSetupCatalogEntry[];
    readonly connectorStatus: Partial<Record<ConnectorPluginId, ConnectorPluginStatus>>;
    readonly triggers: readonly BotTriggerDoc[];
    readonly connections: readonly BotConnectionDoc[];
    readonly connectionRuntimeById: Record<string, BotConnectionRuntimeStatus>;
    readonly pendingPairings: readonly BotConnectionPendingPairing[];
    readonly knownGroups: readonly BotConnectionGroupSummary[];
  }> {
    if (this.lifecycle.isDisposingOrDisposed) {
      throw new Error('Bot trigger service is disposed');
    }
    return await this.lifecycle.track(
      (async () => {
        const botId = await this.resolveOwnedBotId(botSessionId);
        const filterPluginId = args?.pluginId;
        const filterPlugin = filterPluginId ? this.registry.get(filterPluginId) : undefined;
        if (filterPluginId && !filterPlugin) {
          throw new Error(`Unknown connector plugin: ${filterPluginId}`);
        }

        const shouldRefreshGroups = !filterPlugin || isChannelConnectorPlugin(filterPlugin);
        const shouldReadTriggerAuth = !filterPlugin || isTriggerConnectorPlugin(filterPlugin);

        const connectorStatusSummary = shouldReadTriggerAuth
          ? await this.readConnectorStatuses(botSessionId, filterPluginId)
          : { plugins: {} as Partial<Record<ConnectorPluginId, ConnectorPluginStatus>> };

        if (shouldRefreshGroups) {
          await this.connectionRuntime.refreshDiscoveredGroups(botSessionId, botId).catch(() => {});
        }
        const connSnapshot = this.connectionRuntime.readStatusSnapshot(botSessionId, botId);
        for (const connectedPluginId of connSnapshot.connectedPlugins) {
          if (!filterPluginId || connectedPluginId === filterPluginId) {
            connectorStatusSummary.plugins[connectedPluginId] = {
              status: 'connected',
              source: connectedPluginId,
            };
          }
        }
        if (
          filterPlugin &&
          isChannelConnectorPlugin(filterPlugin) &&
          !connectorStatusSummary.plugins[filterPlugin.pluginId]
        ) {
          connectorStatusSummary.plugins[filterPlugin.pluginId] = { status: 'needs_auth' };
        }

        const allTriggers = this.listForSession(botSessionId, botId);
        const triggers = filterPluginId
          ? allTriggers.filter((trg) => trg.pluginId === filterPluginId)
          : allTriggers;
        const connections = filterPluginId
          ? connSnapshot.connections.filter((conn) => conn.pluginId === filterPluginId)
          : connSnapshot.connections;
        const connIds = new Set(connections.map((conn) => conn.id));
        const connectionRuntimeById = Object.fromEntries(
          Object.entries(connSnapshot.connectionRuntimeById).filter(
            ([id]) => !filterPluginId || connIds.has(id)
          )
        );
        const pendingPairings = filterPluginId
          ? connSnapshot.pendingPairings.filter((item) => connIds.has(item.connectionId))
          : connSnapshot.pendingPairings;
        const knownGroups = filterPluginId
          ? connSnapshot.knownGroups.filter((item) => connIds.has(item.connectionId))
          : connSnapshot.knownGroups;

        const plugins = listConnectorSetupCatalogEntries(this.registry).filter(
          (entry) => !filterPluginId || entry.pluginId === filterPluginId
        );

        return {
          skillUri: CONNECTOR_SETUP_SKILL_URI,
          plugins,
          connectorStatus: connectorStatusSummary.plugins,
          triggers,
          connections,
          connectionRuntimeById,
          pendingPairings,
          knownGroups,
        };
      })()
    );
  }

  /**
   * Builds live non-secret context and renders a plugin's preset GenUI setup card.
   * Fails closed on unknown plugin/step, unknown/mismatched connectionId, or ambiguous multi-connection pluginId.
   */
  async renderConnectorSetupStep(
    botSessionId: SessionId,
    args: {
      readonly pluginId: ConnectorPluginId;
      readonly stepId: string;
      readonly connectionId?: string;
      readonly targetBotId?: BotId;
      readonly targetBotName?: string;
    }
  ): Promise<{
    readonly genuiFence: string;
    readonly ctx: ConnectorSetupRenderContext;
  }> {
    if (this.lifecycle.isDisposingOrDisposed) {
      throw new Error('Bot trigger service is disposed');
    }
    return await this.lifecycle.track(
      (async () => {
        const botId = await this.resolveOwnedBotId(botSessionId);
        const plugin = this.registry.get(args.pluginId);
        if (!plugin) {
          throw new Error(`Unknown connector plugin: ${args.pluginId}`);
        }
        const step = getConnectorSetupStep(plugin, args.stepId);
        if (!step) {
          const available = (plugin.setupKit?.steps ?? []).map((s) => s.id);
          throw new Error(
            available.length > 0
              ? `Unknown setup step "${args.stepId}" for plugin "${args.pluginId}". Available steps: ${available.join(', ')}`
              : `Connector plugin "${args.pluginId}" does not define preset setup steps`
          );
        }

        if (isChannelConnectorPlugin(plugin)) {
          if (step.id === 'policy') {
            await this.connectionRuntime
              .refreshDiscoveredGroups(botSessionId, botId)
              .catch(() => {});
          }
          const connSnapshot = this.connectionRuntime.readStatusSnapshot(botSessionId, botId);
          let targetConnection: BotConnectionDoc | undefined;
          if (args.connectionId) {
            const found = connSnapshot.connections.find((conn) => conn.id === args.connectionId);
            if (!found) {
              throw new Error(`Connection "${args.connectionId}" not found for this Bot`);
            }
            if (found.pluginId !== args.pluginId) {
              throw new Error(
                `Connection "${args.connectionId}" belongs to plugin "${found.pluginId}", not "${args.pluginId}"`
              );
            }
            targetConnection = found;
          } else {
            const matching = connSnapshot.connections.filter(
              (conn) => conn.pluginId === args.pluginId
            );
            if (matching.length > 1) {
              throw new Error(
                `Multiple ${args.pluginId} connections found (${matching.map((c) => c.id).join(', ')}); pass connectionId explicitly`
              );
            }
            targetConnection = matching[0];
          }
          const pendingPairingsCount = targetConnection
            ? connSnapshot.pendingPairings.filter(
                (item) => item.connectionId === targetConnection.id
              ).length
            : 0;
          const ctx = buildConnectorSetupRenderContext({
            plugin,
            connection: targetConnection,
            runtimeStatus: targetConnection
              ? connSnapshot.connectionRuntimeById[targetConnection.id]
              : undefined,
            pendingPairingsCount,
            knownGroups: connSnapshot.knownGroups,
            ...(args.targetBotId ? { targetBotId: args.targetBotId } : {}),
            ...(args.targetBotName ? { targetBotName: args.targetBotName } : {}),
          });
          return { genuiFence: renderConnectorSetupStepGenui(step, ctx), ctx };
        }

        const statusSummary = await this.readConnectorStatuses(botSessionId, args.pluginId);
        const triggers = this.listForSession(botSessionId, botId);
        const ctx = buildConnectorSetupRenderContext({
          plugin,
          pluginStatus: statusSummary.plugins[args.pluginId],
          triggers,
          ...(args.targetBotId ? { targetBotId: args.targetBotId } : {}),
          ...(args.targetBotName ? { targetBotName: args.targetBotName } : {}),
        });
        return { genuiFence: renderConnectorSetupStepGenui(step, ctx), ctx };
      })()
    );
  }

  async updateChannelPolicy(
    botSessionId: SessionId,
    args: {
      readonly connectionId?: string;
      readonly pluginId?: ConnectorPluginId;
      readonly patch: BotChannelSettingsPatch;
    }
  ): Promise<{
    readonly connectionId: string;
    readonly pluginId: ConnectorPluginId;
    readonly channel: BotChannelSettings;
  }> {
    if (this.lifecycle.isDisposingOrDisposed) {
      throw new Error('Bot trigger service is disposed');
    }
    return await this.lifecycle.track(
      (async () => {
        const botId = await this.resolveOwnedBotId(botSessionId);
        return await this.connectionRuntime.handleUpdateChannelPolicy(botSessionId, botId, args);
      })()
    );
  }

  private getRow(triggerId: string): StoredTriggerRow | undefined {
    return this.connection.raw.prepare(`SELECT * FROM bot_triggers WHERE id = ?`).get(triggerId) as
      | StoredTriggerRow
      | undefined;
  }

  private upsertTriggerRow(row: StoredTriggerRow): void {
    this.connection.withImmediate(() => {
      this.connection.raw
        .prepare(
          `INSERT INTO bot_triggers (
            id, bot_id, bot_session_id,
            owner_user_id, plugin_id, schedule_id, title,
            enabled, config_json, instruction, policy_json, cursor_json,
            pending_events_json, coalesce_due_at, next_poll_at, last_check_at,
            last_triggered_at, last_error, created_at, updated_at
          ) VALUES (
            @id, @bot_id, @bot_session_id,
            @owner_user_id, @plugin_id, @schedule_id, @title,
            @enabled, @config_json, @instruction, @policy_json, @cursor_json,
            @pending_events_json, @coalesce_due_at, @next_poll_at, @last_check_at,
            @last_triggered_at, @last_error, @created_at, @updated_at
          )
          ON CONFLICT(id) DO UPDATE SET
            bot_id = COALESCE(excluded.bot_id, bot_triggers.bot_id),
            bot_session_id = excluded.bot_session_id,
            title = excluded.title,
            enabled = excluded.enabled,
            config_json = excluded.config_json,
            instruction = excluded.instruction,
            policy_json = excluded.policy_json,
            cursor_json = excluded.cursor_json,
            pending_events_json = excluded.pending_events_json,
            coalesce_due_at = excluded.coalesce_due_at,
            next_poll_at = excluded.next_poll_at,
            last_error = excluded.last_error,
            updated_at = excluded.updated_at`
        )
        .run(row);
    });
  }

  private computeNextPollAt(
    runtime: AnyTriggerConnectorPlugin,
    config: ConnectorTriggerConfig,
    cursor: unknown,
    now: number
  ): number {
    if (typeof runtime.getNextPollAt === 'function') {
      const dueAt = runtime.getNextPollAt(config, cursor, now);
      return typeof dueAt === 'number' && Number.isFinite(dueAt) && dueAt > 0 ? dueAt : 0;
    }
    const pollMs = runtime.getPollIntervalMs?.(config) ?? DEFAULT_POLL_INTERVAL_MS;
    return now + pollMs;
  }

  async handleAction(
    botSessionId: SessionId,
    action: BotTriggerAction,
    options?: { readonly actorUserId?: string }
  ): Promise<SessionBotTriggersResponse> {
    if (this.lifecycle.isDisposingOrDisposed) {
      return {
        type: 'session/bot-triggers_response',
        sessionId: botSessionId,
        ok: false,
        error: 'Bot trigger service is disposed',
      };
    }
    return await this.lifecycle.track(
      (async (): Promise<SessionBotTriggersResponse> => {
        try {
          const botId = await this.resolveOwnedBotId(botSessionId, options);
          switch (action.kind) {
            case 'status': {
              const connectors = await this.readConnectorStatuses(botSessionId);
              await this.connectionRuntime
                .refreshDiscoveredGroups(botSessionId, botId)
                .catch(() => {});
              const connSnapshot = this.connectionRuntime.readStatusSnapshot(botSessionId, botId);
              for (const pluginId of connSnapshot.connectedPlugins) {
                connectors.plugins[pluginId] = { status: 'connected', source: pluginId };
              }
              const triggers = this.listForSession(botSessionId, botId);
              const lastCheckAtByTriggerId: Record<string, number> = {};
              for (const doc of triggers) {
                if (typeof doc.lastCheckAt === 'number' && Number.isFinite(doc.lastCheckAt)) {
                  lastCheckAtByTriggerId[doc.id] = doc.lastCheckAt;
                }
              }
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                connectors,
                pluginManifests: listPluginManifests(this.registry),
                lastCheckAtByTriggerId,
                triggers,
                connections: connSnapshot.connections,
                connectionRuntimeById: connSnapshot.connectionRuntimeById,
                pendingPairings: connSnapshot.pendingPairings,
                channelContexts: connSnapshot.channelContexts,
                knownGroups: connSnapshot.knownGroups,
              };
            }

            case 'upsert': {
              const { payload } = action;
              const runtime = getTriggerPlugin(this.registry, payload.config.pluginId);
              if (!runtime) {
                throw new Error(`Unsupported connector plugin: ${payload.config.pluginId}`);
              }
              runtime.validateConfig?.(payload.config);
              this.assertDeliveryTargetsBelongToBot(
                payload.policy.deliveryTargets,
                botSessionId,
                botId
              );
              const now = this.now();
              const triggerId = payload.triggerId ?? `trg_${randomUUID().slice(0, 12)}`;
              const existing = this.getRow(triggerId);
              if (existing && !rowBelongsToBot(existing, botSessionId, botId)) {
                throw new Error('Trigger belongs to another Bot');
              }
              const configChanged =
                !existing || existing.config_json !== JSON.stringify(payload.config);
              const parsedCursor =
                existing && !configChanged
                  ? parseCursorJson(existing.cursor_json, this.deps.logger, triggerId)
                  : null;
              const cursor = parsedCursor ?? runtime.seedCursor(payload.config, now);
              const nextPollAt = payload.enabled
                ? this.computeNextPollAt(runtime, payload.config, cursor, now)
                : 0;

              const row: StoredTriggerRow = {
                id: triggerId,
                bot_id: botId ?? existing?.bot_id ?? null,
                bot_session_id: botSessionId,
                owner_user_id: this.deps.userId,
                plugin_id: payload.config.pluginId,
                schedule_id: null,
                title: payload.title,
                enabled: payload.enabled ? 1 : 0,
                config_json: JSON.stringify(payload.config),
                instruction: payload.instruction,
                policy_json: JSON.stringify(payload.policy),
                cursor_json: JSON.stringify(cursor),
                pending_events_json: '[]',
                coalesce_due_at: 0,
                next_poll_at: nextPollAt,
                last_check_at: existing?.last_check_at ?? null,
                last_triggered_at: existing?.last_triggered_at ?? null,
                last_error: null,
                created_at: existing?.created_at ?? now,
                updated_at: now,
              };

              this.upsertTriggerRow(row);

              if (nextPollAt > 0) {
                this.scheduleNextTick(Math.max(TICK_MIN_SLEEP_MS, nextPollAt - now));
              }
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId,
                triggers: this.listForSession(botSessionId, botId),
              };
            }

            case 'toggle': {
              const existing = this.getRow(action.triggerId);
              if (!existing || !rowBelongsToBot(existing, botSessionId, botId)) {
                throw new Error('Trigger not found');
              }
              const now = this.now();
              let cursorJson = existing.cursor_json;
              let nextPollAt = 0;
              const parsedConfig = parseTriggerConfig(
                existing.config_json,
                this.deps.logger,
                existing.id
              );
              if (parsedConfig) {
                const runtime = getTriggerPlugin(this.registry, parsedConfig.pluginId);
                if (action.enabled && runtime) {
                  const cursor =
                    typeof runtime.getNextPollAt === 'function'
                      ? runtime.seedCursor(parsedConfig, now)
                      : (parseCursorJson(cursorJson, this.deps.logger, existing.id) ??
                        runtime.seedCursor(parsedConfig, now));
                  cursorJson = JSON.stringify(cursor);
                  nextPollAt =
                    typeof runtime.getNextPollAt === 'function'
                      ? this.computeNextPollAt(runtime, parsedConfig, cursor, now)
                      : now + 5_000;
                }
              }
              this.connection.withImmediate(() => {
                this.connection.raw
                  .prepare(
                    `UPDATE bot_triggers
                 SET bot_id = COALESCE(?, bot_id), bot_session_id = ?, enabled = ?, cursor_json = ?, next_poll_at = ?, coalesce_due_at = 0, pending_events_json = '[]', updated_at = ?
                 WHERE id = ?`
                  )
                  .run(
                    botId,
                    botSessionId,
                    action.enabled ? 1 : 0,
                    cursorJson,
                    nextPollAt,
                    now,
                    existing.id
                  );
              });
              if (nextPollAt > 0) {
                this.scheduleNextTick(Math.max(TICK_MIN_SLEEP_MS, nextPollAt - now));
              }
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId: existing.id,
                triggers: this.listForSession(botSessionId, botId),
              };
            }

            case 'delete': {
              const existing = this.getRow(action.triggerId);
              if (existing && !rowBelongsToBot(existing, botSessionId, botId)) {
                throw new Error('Trigger belongs to another Bot');
              }
              const contextSessionIdsToArchive = new Set<SessionId>();
              this.connection.withImmediate(() => {
                const contextRows = this.connection.raw
                  .prepare(
                    `SELECT context_session_id FROM bot_trigger_contexts WHERE trigger_id = ?`
                  )
                  .all(action.triggerId) as Array<{ context_session_id: string }>;
                for (const ctxRow of contextRows) {
                  if (ctxRow.context_session_id) {
                    contextSessionIdsToArchive.add(ctxRow.context_session_id as SessionId);
                  }
                }
                this.connection.raw
                  .prepare(`DELETE FROM bot_trigger_turns WHERE trigger_id = ?`)
                  .run(action.triggerId);
                this.connection.raw
                  .prepare(`DELETE FROM bot_trigger_contexts WHERE trigger_id = ?`)
                  .run(action.triggerId);
                this.connection.raw
                  .prepare(`DELETE FROM bot_triggers WHERE id = ?`)
                  .run(action.triggerId);
              });
              for (const contextSessionId of contextSessionIdsToArchive) {
                await archiveSessionBestEffort(
                  this.deps.manager,
                  contextSessionId,
                  this.deps.logger,
                  'bot-triggers'
                );
              }
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId: action.triggerId,
                triggers: this.listForSession(botSessionId, botId),
              };
            }

            case 'set_policy': {
              const now = this.now();
              this.assertDeliveryTargetsBelongToBot(
                action.policy.deliveryTargets,
                botSessionId,
                botId
              );
              const id = action.scheduleId
                ? schedulePolicyTriggerId(action.scheduleId)
                : action.triggerId;
              const existing = this.getRow(id);
              if (existing && !rowBelongsToBot(existing, botSessionId, botId)) {
                throw new Error('Trigger belongs to another Bot');
              }
              if (existing) {
                const existingPolicy = parsePolicy(existing.policy_json);
                const {
                  deliveryTargets: nextTargets,
                  primaryChatDelivery: nextPrimary,
                  ...policyRest
                } = action.policy;
                const resolvedTargets =
                  nextTargets !== undefined
                    ? nextTargets.length > 0
                      ? nextTargets
                      : undefined
                    : existingPolicy.deliveryTargets?.length
                      ? existingPolicy.deliveryTargets
                      : undefined;
                const resolvedPrimary = resolvedTargets
                  ? (nextPrimary ?? existingPolicy.primaryChatDelivery)
                  : undefined;
                const mergedPolicy: BotTriggerPolicy = {
                  ...policyRest,
                  ...(resolvedTargets ? { deliveryTargets: resolvedTargets } : {}),
                  ...(resolvedPrimary ? { primaryChatDelivery: resolvedPrimary } : {}),
                };
                this.connection.withImmediate(() => {
                  this.connection.raw
                    .prepare(
                      `UPDATE bot_triggers
                   SET bot_id = COALESCE(?, bot_id), bot_session_id = ?, policy_json = ?, updated_at = ?
                   WHERE id = ?`
                    )
                    .run(botId, botSessionId, JSON.stringify(mergedPolicy), now, id);
                });
              } else if (action.scheduleId) {
                const schedRow: StoredTriggerRow = {
                  id,
                  bot_id: botId,
                  bot_session_id: botSessionId,
                  owner_user_id: this.deps.userId,
                  plugin_id: 'schedule',
                  schedule_id: action.scheduleId,
                  title: action.title ?? 'Schedule',
                  enabled: 1,
                  config_json: null,
                  instruction: '',
                  policy_json: JSON.stringify(action.policy),
                  cursor_json: null,
                  pending_events_json: '[]',
                  coalesce_due_at: 0,
                  next_poll_at: 0,
                  last_check_at: null,
                  last_triggered_at: null,
                  last_error: null,
                  created_at: now,
                  updated_at: now,
                };
                this.upsertTriggerRow(schedRow);
              } else {
                throw new Error('Trigger not found');
              }
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId: id,
                triggers: this.listForSession(botSessionId, botId),
              };
            }

            case 'run_now': {
              const existing = this.getRow(action.triggerId);
              if (!existing || !rowBelongsToBot(existing, botSessionId, botId)) {
                throw new Error('Trigger not found');
              }
              const matchedCount = await this.evaluateTriggerRow(existing, {
                immediateFlush: true,
                forceManual: true,
              });
              const refreshed = this.getRow(existing.id);
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId: existing.id,
                matchedCount,
                triggers: this.listForSession(botSessionId, botId),
                ...(refreshed?.last_check_at !== null && refreshed?.last_check_at !== undefined
                  ? { lastCheckAtByTriggerId: { [existing.id]: refreshed.last_check_at } }
                  : {}),
              };
            }

            case 'connection_test':
              return await this.connectionRuntime.handleTestConnection(botSessionId, botId, {
                ...(action.connectionId ? { connectionId: action.connectionId } : {}),
                config: action.config,
                ...(action.secrets ? { secrets: action.secrets } : {}),
              });

            case 'connection_upsert':
              return await this.connectionRuntime.handleUpsertConnection(
                botSessionId,
                botId,
                action.payload
              );

            case 'connection_toggle':
              return await this.connectionRuntime.handleToggleConnection(
                botSessionId,
                botId,
                action.connectionId,
                action.enabled
              );

            case 'connection_delete':
              return await this.connectionRuntime.handleDeleteConnection(
                botSessionId,
                botId,
                action.connectionId
              );

            case 'connection_pair_confirm':
              return await this.connectionRuntime.handleConfirmPairing(
                botSessionId,
                botId,
                action.connectionId,
                action.code,
                action.displayName
              );

            case 'connection_unbind_identity':
              return await this.connectionRuntime.handleUnbindIdentity(
                botSessionId,
                botId,
                action.connectionId,
                action.externalUserId
              );

            case 'connection_reset_context':
              return await this.connectionRuntime.handleResetChannelContext(
                botSessionId,
                botId,
                action.connectionId,
                action.conversationKey
              );
          }
        } catch (error) {
          return {
            type: 'session/bot-triggers_response',
            sessionId: botSessionId,
            ok: false,
            error: formatErrorMessage(error),
          };
        }
      })()
    );
  }

  private async readConnectorStatuses(
    botSessionId: SessionId,
    pluginIdFilter?: ConnectorPluginId
  ): Promise<BotConnectorStatusSummary> {
    const hints = await collectWorkspaceHints(this.deps.manager, botSessionId);
    const ctx = this.hostContext(botSessionId);
    const plugins: Partial<Record<ConnectorPluginId, ConnectorPluginStatus>> = pluginIdFilter
      ? {}
      : { schedule: { status: 'builtin' } };
    for (const plugin of this.registry.values()) {
      if (pluginIdFilter && plugin.pluginId !== pluginIdFilter) continue;
      if (!isTriggerConnectorPlugin(plugin)) {
        plugins[plugin.pluginId] = { status: 'needs_auth' };
        continue;
      }
      try {
        plugins[plugin.pluginId] = await plugin.checkAuth(ctx, hints);
      } catch {
        plugins[plugin.pluginId] = { status: 'needs_auth' };
      }
    }
    return { plugins };
  }

  private scheduleNextTick(delayMs?: number): void {
    if (!this.lifecycle.isRunning) return;
    if (this.tickState._tag === 'running') {
      if (delayMs !== undefined && delayMs < TICK_MIN_SLEEP_MS) {
        this.tickState.dirty = true;
      }
      return;
    }
    const now = this.now();
    let computedDelay = delayMs;
    if (computedDelay === undefined) {
      const nextPoll = this.connection.raw
        .prepare(
          `SELECT MIN(next_poll_at) AS due FROM bot_triggers WHERE enabled = 1 AND next_poll_at > 0`
        )
        .get() as { due: number | null } | undefined;
      const nextCoalesce = this.connection.raw
        .prepare(
          `SELECT MIN(coalesce_due_at) AS due FROM bot_triggers WHERE enabled = 1 AND coalesce_due_at > 0`
        )
        .get() as { due: number | null } | undefined;
      const candidates = [nextPoll?.due, nextCoalesce?.due].filter(
        (v): v is number => typeof v === 'number' && v > 0
      );
      computedDelay =
        candidates.length > 0
          ? Math.max(TICK_MIN_SLEEP_MS, Math.min(...candidates) - now)
          : TICK_IDLE_SLEEP_MS;
    }
    const clampedDelay = Math.min(TICK_IDLE_SLEEP_MS, Math.max(250, computedDelay));
    const targetAt = now + clampedDelay;
    if (this.tickState._tag === 'scheduled' && this.tickState.targetAt <= targetAt) {
      return;
    }
    if (this.tickState._tag === 'scheduled') {
      clearTimeout(this.tickState.timer);
    }
    const timer = setTimeout(() => {
      if (this.tickState._tag === 'scheduled' && this.tickState.timer === timer) {
        this.tickState = { _tag: 'idle' };
      }
      this.lifecycle.track(
        this.runPass().catch((error) => {
          this.deps.logger.debug(
            `[bot-triggers] Scheduled pass failed: ${formatErrorMessage(error)}`
          );
        })
      );
    }, clampedDelay);
    timer.unref?.();
    this.tickState = { _tag: 'scheduled', timer, targetAt };
  }

  getWakeGate(): AutomationWakeGate {
    return this.wakeGate;
  }

  async runPass(): Promise<void> {
    if (this.lifecycle.isDisposingOrDisposed) return;
    if (this.tickState._tag === 'running') {
      this.tickState.dirty = true;
      return;
    }
    if (this.tickState._tag === 'scheduled') {
      clearTimeout(this.tickState.timer);
    }
    const runState: Extract<TickSchedulerState, { _tag: 'running' }> = {
      _tag: 'running',
      dirty: false,
    };
    this.tickState = runState;
    let deferredWakeDelayMs: number | undefined;
    await this.lifecycle.track(
      (async () => {
        try {
          const gate = this.wakeGate.evaluate(this.now());
          if (!gate.allowed) {
            deferredWakeDelayMs = gate.retryAfterMs;
            return;
          }
          for (let pass = 0; pass < 2; pass += 1) {
            runState.dirty = false;
            const now = this.now();
            const duePolls = this.connection.raw
              .prepare(
                `SELECT * FROM bot_triggers WHERE enabled = 1 AND next_poll_at > 0 AND next_poll_at <= ? ORDER BY next_poll_at ASC LIMIT 16`
              )
              .all(now) as StoredTriggerRow[];

            for (const row of duePolls) {
              if (this.lifecycle.isDisposingOrDisposed) return;
              try {
                await this.evaluateTriggerRow(row, { immediateFlush: false });
              } catch (error) {
                this.deps.logger.debug(
                  `[bot-triggers] Poll pass failed for ${row.id}: ${formatErrorMessage(error)}`
                );
              }
            }

            if (this.lifecycle.isDisposingOrDisposed) return;
            const flushTime = this.now();
            const dueBatches = this.connection.raw
              .prepare(
                `SELECT * FROM bot_triggers WHERE enabled = 1 AND coalesce_due_at > 0 AND coalesce_due_at <= ? ORDER BY coalesce_due_at ASC LIMIT 16`
              )
              .all(flushTime) as StoredTriggerRow[];

            for (const row of dueBatches) {
              if (this.lifecycle.isDisposingOrDisposed) return;
              try {
                await this.flushPendingBatch(row);
              } catch (error) {
                this.deps.logger.debug(
                  `[bot-triggers] Flush pass failed for ${row.id}: ${formatErrorMessage(error)}`
                );
              }
            }

            if (!runState.dirty || this.lifecycle.isDisposingOrDisposed) break;
          }
        } finally {
          const remainingDirty = runState.dirty;
          if (this.tickState === runState) {
            this.tickState = { _tag: 'idle' };
          }
          if (this.lifecycle.isRunning) {
            this.scheduleNextTick(deferredWakeDelayMs ?? (remainingDirty ? 250 : undefined));
          }
        }
      })()
    );
  }

  private async evaluateTriggerRow(
    row: StoredTriggerRow,
    options: { immediateFlush: boolean; forceManual?: boolean }
  ): Promise<number> {
    const config = parseTriggerConfig(row.config_json, this.deps.logger, row.id);
    if (!config) return 0;
    const runtime = getTriggerPlugin(this.registry, config.pluginId);
    if (!runtime) return 0;

    const now = this.now();
    const backoffPollMs = runtime.getPollIntervalMs?.(config) ?? DEFAULT_POLL_INTERVAL_MS;
    const hostStatus = await resolveBotHostStatus(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.machineId,
      (row.bot_id as BotId | null) ?? null
    );
    if (hostStatus.kind !== 'hosted') {
      if (hostStatus.kind === 'moved' || hostStatus.transient) {
        this.connection.withImmediate(() => {
          this.connection.raw
            .prepare(`UPDATE bot_triggers SET next_poll_at = ? WHERE id = ?`)
            .run(row.enabled ? now + backoffPollMs : 0, row.id);
        });
      } else {
        this.disableUnavailableTrigger(row.id, now);
      }
      return 0;
    }
    const prevCursor = parseCursorJson(row.cursor_json, this.deps.logger, row.id);

    try {
      const { events, nextCursor, retryAfterMs, partialError } = await runtime.pollDelta(
        this.hostContext(row.bot_session_id as SessionId),
        config,
        prevCursor,
        now,
        options.forceManual ? { forceManual: true } : undefined
      );
      if (this.lifecycle.isDisposingOrDisposed) return 0;

      const existingPending = parsePendingEvents(row.pending_events_json);
      const seenDedup = new Set(existingPending.map((ev) => ev.dedupKey));
      const merged = [...existingPending];
      for (const ev of events) {
        if (!seenDedup.has(ev.dedupKey)) {
          seenDedup.add(ev.dedupKey);
          merged.push(ev);
        }
      }
      const bounded = merged.slice(-MAX_PENDING_EVENTS_PER_BATCH);
      const flushImmediately = options.immediateFlush || Boolean(runtime.ephemeralContext);
      const coalesceDue =
        bounded.length === 0
          ? 0
          : flushImmediately
            ? now
            : row.coalesce_due_at > 0
              ? row.coalesce_due_at
              : now + COALESCE_WINDOW_MS;
      const baseNextPollAt = row.enabled
        ? this.computeNextPollAt(runtime, config, nextCursor, now)
        : 0;
      const nextPollAt =
        row.enabled && typeof retryAfterMs === 'number' && retryAfterMs > 0
          ? Math.max(baseNextPollAt, now + retryAfterMs)
          : baseNextPollAt;

      const nextLastError = partialError ? partialError.slice(0, 500) : null;
      const errorChanged = row.last_error !== nextLastError;
      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(
            `UPDATE bot_triggers
             SET cursor_json = ?, pending_events_json = ?, coalesce_due_at = ?, next_poll_at = ?, last_check_at = ?, last_error = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            JSON.stringify(nextCursor),
            JSON.stringify(bounded),
            coalesceDue,
            nextPollAt,
            now,
            nextLastError,
            errorChanged ? now : row.updated_at,
            row.id
          );
      });

      const refreshed = this.getRow(row.id);
      if (refreshed && flushImmediately && bounded.length > 0) {
        await this.flushPendingBatch(refreshed);
      }
      return events.length;
    } catch (error) {
      if (this.lifecycle.isDisposingOrDisposed) return 0;
      const errMsg = formatErrorMessage(error).slice(0, 500);
      const retryAfterMs = readRetryAfterMs(error);
      const retryDelayMs =
        retryAfterMs !== undefined ? Math.max(backoffPollMs, retryAfterMs) : backoffPollMs;
      const errorChanged = row.last_error !== errMsg;
      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(
            `UPDATE bot_triggers
             SET next_poll_at = ?, last_check_at = ?, last_error = ?, updated_at = ?
             WHERE id = ?`
          )
          .run(
            row.enabled ? now + retryDelayMs : 0,
            now,
            errMsg,
            errorChanged ? now : row.updated_at,
            row.id
          );
      });
      throw error;
    }
  }

  private getTriggerContextRow(
    triggerId: string,
    subjectKey: string
  ): StoredTriggerContextRow | undefined {
    return this.connection.raw
      .prepare(`SELECT * FROM bot_trigger_contexts WHERE trigger_id = ? AND subject_key = ?`)
      .get(triggerId, subjectKey) as StoredTriggerContextRow | undefined;
  }

  private async pruneExcessIdleContexts(triggerId: string, keepSubjectKey: string): Promise<void> {
    const contextRows = this.connection.raw
      .prepare(`SELECT * FROM bot_trigger_contexts WHERE trigger_id = ? ORDER BY last_used_at ASC`)
      .all(triggerId) as StoredTriggerContextRow[];
    if (contextRows.length <= this.maxIdleContextsPerTrigger) return;

    const activeRows = this.connection.raw
      .prepare(
        `SELECT DISTINCT COALESCE(subject_key, ?) AS subject_key
         FROM bot_trigger_turns
         WHERE trigger_id = ? AND settled_at IS NULL`
      )
      .all(DEFAULT_SUBJECT_KEY, triggerId) as Array<{ subject_key: string }>;
    const activeSubjects = new Set(activeRows.map((r) => r.subject_key));
    activeSubjects.add(keepSubjectKey);

    let excess = contextRows.length - this.maxIdleContextsPerTrigger;
    const toRemove: StoredTriggerContextRow[] = [];
    for (const ctxRow of contextRows) {
      if (excess <= 0) break;
      if (activeSubjects.has(ctxRow.subject_key)) continue;
      toRemove.push(ctxRow);
      excess -= 1;
    }
    if (toRemove.length === 0) return;

    this.connection.withImmediate(() => {
      const delStmt = this.connection.raw.prepare(
        `DELETE FROM bot_trigger_contexts WHERE trigger_id = ? AND subject_key = ?`
      );
      for (const ctxRow of toRemove) {
        delStmt.run(triggerId, ctxRow.subject_key);
      }
    });
    for (const ctxRow of toRemove) {
      await archiveSessionBestEffort(
        this.deps.manager,
        ctxRow.context_session_id as SessionId,
        this.deps.logger,
        'bot-triggers'
      );
    }
  }

  /**
   * Resolves or creates a dedicated hidden background Bot session (`contextKind: 'trigger'`)
   * for `(row, subjectKey)`, keeping external trigger execution isolated from the user's primary
   * Bot chat.
   *
   * - Ephemeral plugins (e.g. `schedule`) always get a fresh one-shot session archived on settle.
   * - Stateful plugins (e.g. `github`) reuse one context per `subjectKey` (so different
   *   PRs/issues run in parallel while follow-ups on the same PR share history) and rotate once
   *   turn or age limits are reached.
   */
  private async ensureTriggerContextSession(
    row: StoredTriggerRow,
    primaryMeta: SessionMeta,
    botId: BotId | null,
    subjectKey: string,
    ephemeral: boolean
  ): Promise<{ sessionId: SessionId; meta: SessionMeta }> {
    const now = this.now();
    const isDefaultSubject = subjectKey === DEFAULT_SUBJECT_KEY;
    const contextKey = isDefaultSubject ? `trigger:${row.id}` : `trigger:${row.id}:${subjectKey}`;

    if (!ephemeral) {
      const existingCtx = this.getTriggerContextRow(row.id, subjectKey);

      if (existingCtx) {
        const existingContextId = existingCtx.context_session_id as SessionId;
        const existingMeta = await readAliveSessionMeta(this.deps.manager, existingContextId);
        if (existingMeta) {
          const effectiveCreatedAt =
            existingCtx.created_at > 0
              ? existingCtx.created_at
              : Date.parse(existingMeta.createdAt) || now;
          const turnsExhausted = existingCtx.turn_count >= this.triggerContextMaxTurns;
          const ageExhausted = now - effectiveCreatedAt >= this.triggerContextMaxAgeMs;
          if (!turnsExhausted && !ageExhausted) {
            this.connection.withImmediate(() => {
              this.connection.raw
                .prepare(
                  `INSERT INTO bot_trigger_contexts (
                     trigger_id, subject_key, context_session_id, turn_count, created_at, last_used_at
                   ) VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(trigger_id, subject_key) DO UPDATE SET
                     created_at = excluded.created_at,
                     last_used_at = excluded.last_used_at`
                )
                .run(
                  row.id,
                  subjectKey,
                  existingContextId,
                  existingCtx.turn_count,
                  effectiveCreatedAt,
                  now
                );
            });
            return { sessionId: existingContextId, meta: existingMeta };
          }
          await archiveSessionBestEffort(
            this.deps.manager,
            existingContextId,
            this.deps.logger,
            'bot-triggers'
          );
        }
      }
    }

    const contextTitle = ephemeral || isDefaultSubject ? row.title : `${row.title} · ${subjectKey}`;
    const { sessionId: contextSessionId, meta: contextMeta } = await createHiddenBotContextSession({
      manager: this.deps.manager,
      machineId: this.deps.machineId,
      ownerUserId: row.owner_user_id,
      primaryMeta,
      botId,
      contextKind: 'trigger',
      contextKey,
      title: contextTitle,
      now,
    });

    if (!ephemeral) {
      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(
            `INSERT OR REPLACE INTO bot_trigger_contexts (
               trigger_id, subject_key, context_session_id, turn_count, created_at, last_used_at
             ) VALUES (?, ?, ?, 0, ?, ?)`
          )
          .run(row.id, subjectKey, contextSessionId, now, now);
      });
      await this.pruneExcessIdleContexts(row.id, subjectKey);
    }

    return { sessionId: contextSessionId, meta: contextMeta };
  }

  private async pruneSettledTriggerWorkItems(botId: BotId): Promise<void> {
    try {
      await pruneCompletedTriggerWorkItemsInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        botId,
        this.triggerWorkItemRetentionLimit
      );
    } catch (error) {
      this.deps.logger.debug(
        `[bot-triggers] Failed to prune settled trigger WorkItems: ${formatErrorMessage(error)}`
      );
    }
  }

  private disableUnavailableTrigger(triggerId: string, now: number): void {
    this.connection.withImmediate(() => {
      this.connection.raw
        .prepare(
          `UPDATE bot_triggers
           SET enabled = 0, next_poll_at = 0, coalesce_due_at = 0, last_error = 'Bot archived or unavailable', updated_at = ?
           WHERE id = ?`
        )
        .run(now, triggerId);
    });
  }

  private async flushPendingBatch(row: StoredTriggerRow): Promise<void> {
    const pending = parsePendingEvents(row.pending_events_json);
    if (pending.length === 0) {
      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(`UPDATE bot_triggers SET coalesce_due_at = 0 WHERE id = ?`)
          .run(row.id);
      });
      return;
    }

    const botId = (row.bot_id as BotId | null) ?? null;
    const hostStatus = await resolveBotHostStatus(
      this.deps.manager.repo,
      this.deps.workspaceId,
      this.deps.machineId,
      botId
    );
    if (hostStatus.kind !== 'hosted') {
      if (hostStatus.kind === 'moved') {
        this.connection.withImmediate(() => {
          this.connection.raw
            .prepare(
              `UPDATE bot_triggers SET pending_events_json = '[]', coalesce_due_at = 0 WHERE id = ?`
            )
            .run(row.id);
        });
      } else if (hostStatus.transient) {
        this.connection.withImmediate(() => {
          this.connection.raw
            .prepare(`UPDATE bot_triggers SET coalesce_due_at = ? WHERE id = ?`)
            .run(this.now() + 15_000, row.id);
        });
      } else {
        this.disableUnavailableTrigger(row.id, this.now());
      }
      return;
    }
    const resolvedVerifiedBot: VerifiedWorkspaceBot | null = hostStatus.bot;
    const primarySessionId =
      resolvedVerifiedBot?.activeSessionId ?? (row.bot_session_id as SessionId);
    if (primarySessionId !== row.bot_session_id) {
      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(`UPDATE bot_triggers SET bot_session_id = ? WHERE id = ?`)
          .run(primarySessionId, row.id);
      });
    }

    const primary = await resolveActivePrimaryBotSession(this.deps.manager, primarySessionId);
    if (!primary.ok) {
      if (primary.reason === 'archived') {
        const now = this.now();
        this.connection.withImmediate(() => {
          this.connection.raw
            .prepare(
              `UPDATE bot_triggers
               SET enabled = 0, next_poll_at = 0, coalesce_due_at = 0, last_error = 'Bot session archived or unavailable', updated_at = ?
               WHERE id = ?`
            )
            .run(now, row.id);
        });
        return;
      }
      if (primary.reason === 'stopped') {
        this.connection.withImmediate(() => {
          this.connection.raw
            .prepare(`UPDATE bot_triggers SET coalesce_due_at = ? WHERE id = ?`)
            .run(this.now() + 15_000, row.id);
        });
        return;
      }
      throw new Error('Bot session runtime configuration unavailable');
    }
    const { meta: primaryMeta, cliType, agentType } = primary;

    let verifiedBot = resolvedVerifiedBot;
    if (!verifiedBot) {
      const read = await readVerifiedWorkspaceBotForSessionStrict(
        this.deps.manager.repo,
        this.deps.workspaceId,
        { ...primaryMeta, id: primarySessionId }
      );
      verifiedBot = read.status === 'ok' ? read.bot : null;
    }
    const effectiveBotId = botId ?? verifiedBot?.id ?? null;
    const botMemory = verifiedBot && !verifiedBot.isArchived ? verifiedBot.memory : undefined;
    const policy = parsePolicy(row.policy_json);
    const config = parseTriggerConfig(row.config_json, this.deps.logger, row.id);
    const summary = config ? formatConnectorTriggerSummary(config) : undefined;
    const pluginId = row.plugin_id as ConnectorPluginId;
    const runtime = getTriggerPlugin(this.registry, pluginId);
    const ephemeral = Boolean(runtime?.ephemeralContext);

    let effectivePending: readonly NormalizedTriggerEvent[] = pending;
    if (policy.preflight) {
      const preflightNow = this.now();
      const prevRow = this.connection.raw
        .prepare(
          `SELECT state_json, seen_items_json FROM bot_trigger_preflight_state WHERE trigger_id = ?`
        )
        .get(row.id) as { state_json: string; seen_items_json: string } | undefined;
      const pf = await this.runPreflight({
        triggerId: row.id,
        preflight: policy.preflight,
        events: pending,
        prevStateJson: prevRow?.state_json ?? '{}',
        prevSeenItems: parsePreflightSeenItemsJson(prevRow?.seen_items_json),
        now: preflightNow,
      });
      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(
            `INSERT INTO bot_trigger_preflight_state (trigger_id, state_json, seen_items_json, updated_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(trigger_id) DO UPDATE SET
               state_json = excluded.state_json,
               seen_items_json = excluded.seen_items_json,
               updated_at = excluded.updated_at`
          )
          .run(row.id, pf.nextStateJson, JSON.stringify(pf.nextSeenItems), preflightNow);
      });
      if (!pf.shouldRun) {
        this.connection.withImmediate(() => {
          this.connection.raw
            .prepare(
              `UPDATE bot_triggers
               SET pending_events_json = '[]', coalesce_due_at = 0, last_error = ?, updated_at = ?
               WHERE id = ?`
            )
            .run(pf.error ? pf.error.slice(0, 500) : null, preflightNow, row.id);
        });
        return;
      }
      if (pf.events) {
        effectivePending = pf.events;
      }
    }

    const groupedBySubject = new Map<string, NormalizedTriggerEvent[]>();
    for (const ev of effectivePending) {
      const subjectKey = ev.subjectKey?.trim() || DEFAULT_SUBJECT_KEY;
      const list = groupedBySubject.get(subjectKey);
      if (list) list.push(ev);
      else groupedBySubject.set(subjectKey, [ev]);
    }

    const activeSubjectRows = this.connection.raw
      .prepare(
        `SELECT DISTINCT COALESCE(subject_key, ?) AS subject_key
         FROM bot_trigger_turns
         WHERE trigger_id = ? AND settled_at IS NULL`
      )
      .all(DEFAULT_SUBJECT_KEY, row.id) as Array<{ subject_key: string }>;
    const activeSubjects = new Set(activeSubjectRows.map((r) => r.subject_key));

    const toDispatch: Array<{ subjectKey: string; events: NormalizedTriggerEvent[] }> = [];
    for (const [subjectKey, events] of groupedBySubject) {
      const alreadyActive = !ephemeral && activeSubjects.has(subjectKey);
      if (alreadyActive || activeSubjects.size < this.maxConcurrentContextsPerTrigger) {
        toDispatch.push({ subjectKey, events });
        activeSubjects.add(subjectKey);
      }
    }

    if (toDispatch.length === 0) {
      const retryAt = this.now() + DEFERRED_RETRY_MS;
      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(`UPDATE bot_triggers SET coalesce_due_at = ? WHERE id = ?`)
          .run(retryAt, row.id);
      });
      this.scheduleNextTick(DEFERRED_RETRY_MS);
      return;
    }

    for (const group of toDispatch) {
      const { subjectKey, events } = group;
      const { sessionId: contextSessionId, meta: contextMeta } =
        await this.ensureTriggerContextSession(
          row,
          primaryMeta,
          effectiveBotId,
          subjectKey,
          ephemeral
        );

      const prompt = formatBotTriggerWakePrompt({
        triggerId: row.id,
        pluginId,
        title: row.title,
        ...(summary ? { summary } : {}),
        policy,
        instruction: row.instruction,
        events,
      });

      const now = this.now();
      const userTurnId = randomUUID();
      const workItemId = `trg_${row.id.replace(/[^a-zA-Z0-9_.:-]/g, '_').slice(0, 48)}_${userTurnId.slice(0, 8)}`;
      const externalRefs = buildExternalRefsFromEvents(pluginId, events);
      const initialWorkItemTitle =
        events.length === 1 ? events[0]!.title : `${row.title} (${events.length})`;

      if (effectiveBotId) {
        await upsertBotWorkItemBestEffort({
          manager: this.deps.manager,
          workspaceId: this.deps.workspaceId,
          botId: effectiveBotId,
          workItemId,
          logger: this.deps.logger,
          tag: 'bot-triggers',
          updater: (existing) => ({
            id: workItemId,
            title: initialWorkItemTitle.slice(0, 160),
            stage: 'working',
            origin: 'trigger',
            triggerId: row.id,
            pluginId,
            contextSessionId,
            summary: summary ?? row.title,
            progressNote: `Handling ${events.length} incoming ${pluginId} event(s)…`,
            mode: 'delegated',
            ...(externalRefs.length > 0 ? { externalRefs } : {}),
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          }),
        });
      }

      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(
            `INSERT OR REPLACE INTO bot_trigger_turns (
              user_turn_id, bot_id, bot_session_id, primary_session_id, trigger_id,
              subject_key, ephemeral_context, work_item_id, plugin_id, trigger_title,
              event_count, external_refs_json, policy_json, dispatched_children,
              settled_at, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`
          )
          .run(
            userTurnId,
            effectiveBotId,
            contextSessionId,
            primarySessionId,
            row.id,
            subjectKey,
            ephemeral ? 1 : 0,
            workItemId,
            pluginId,
            row.title,
            events.length,
            externalRefs.length > 0 ? JSON.stringify(externalRefs) : null,
            JSON.stringify(policy),
            now
          );
        this.pruneSettledTriggerTurns();
      });

      const removeStagedTurn = () => {
        if (!this.connection.raw.open) return;
        try {
          this.connection.withImmediate(() => {
            this.connection.raw
              .prepare(`DELETE FROM bot_trigger_turns WHERE user_turn_id = ?`)
              .run(userTurnId);
          });
        } catch (cleanupError) {
          this.deps.logger.debug(
            `[bot-triggers] Failed to remove staged turn ${userTurnId}: ${formatErrorMessage(cleanupError)}`
          );
        }
      };

      const dispatchedDedupKeys = new Set(events.map((ev) => ev.dedupKey));
      const stripDispatched = () => {
        this.connection.withImmediate(() => {
          if (!ephemeral) {
            this.connection.raw
              .prepare(
                `UPDATE bot_trigger_contexts
                 SET turn_count = turn_count + 1, last_used_at = ?
                 WHERE trigger_id = ? AND subject_key = ?`
              )
              .run(now, row.id, subjectKey);
          }

          const latestRow = this.getRow(row.id);
          const currentPending = parsePendingEvents(latestRow?.pending_events_json);
          const remainingPending = currentPending.filter(
            (ev) => !dispatchedDedupKeys.has(ev.dedupKey)
          );
          const nextCoalesceDue =
            remainingPending.length === 0
              ? 0
              : latestRow && latestRow.coalesce_due_at > now
                ? latestRow.coalesce_due_at
                : now + DEFERRED_RETRY_MS;
          this.connection.raw
            .prepare(
              `UPDATE bot_triggers
               SET pending_events_json = ?,
                   coalesce_due_at = ?,
                   last_triggered_at = ?,
                   last_error = NULL,
                   updated_at = ?
               WHERE id = ?`
            )
            .run(JSON.stringify(remainingPending), nextCoalesceDue, now, now, row.id);
        });
      };

      let enqueued = false;
      try {
        const result = await enqueueBotSessionTurn({
          manager: this.deps.manager,
          workspaceId: this.deps.workspaceId,
          bot: verifiedBot,
          sessionId: contextSessionId,
          machineId: this.deps.machineId,
          meta: { ...contextMeta, cliType, agentType },
          userId: row.owner_user_id,
          prompt,
          operationId: `trigger:${row.id}:${userTurnId}`,
          userTurnId,
          now,
          historySource: {
            sessionId: primarySessionId,
            meta: primaryMeta,
          },
          overrides: { memory: botMemory },
          isAborted: () => this.lifecycle.isDisposingOrDisposed,
          onEnqueued: () => {
            enqueued = true;
            stripDispatched();
          },
          enqueueSessionCheck: this.deps.enqueueSessionCheck,
        });
        if (!result.queued) {
          removeStagedTurn();
          return;
        }
      } catch (error) {
        if (!enqueued) removeStagedTurn();
        throw error;
      }
    }
  }

  /** Settle the work item even when the Bot has no message to route. */
  async handleTurnOutcome(input: BotTriggerTurnOutcomeInput): Promise<boolean> {
    if (this.lifecycle.isDisposingOrDisposed) return false;
    return await this.lifecycle.track(
      (async () => {
        const settledChannel = await this.connectionRuntime.handleTurnOutcome(input);
        if (this.lifecycle.isDisposingOrDisposed) return settledChannel;
        const candidateTurnIds = [
          ...new Set([input.turnId, ...(input.originTurnIds ?? [])].filter(Boolean)),
        ];
        if (candidateTurnIds.length === 0) return settledChannel;

        const placeholders = candidateTurnIds.map(() => '?').join(', ');
        const matchedRows = this.connection.raw
          .prepare(
            `SELECT * FROM bot_trigger_turns
         WHERE user_turn_id IN (${placeholders})
           AND settled_at IS NULL
           AND primary_session_id IS NOT NULL`
          )
          .all(...candidateTurnIds) as StoredTurnPolicyRow[];

        if (matchedRows.length === 0) return settledChannel;

        const now = this.now();
        let settledAny = settledChannel;

        for (const turnRow of matchedRows) {
          const claim = this.connection.withImmediate(() =>
            this.connection.raw
              .prepare(
                `UPDATE bot_trigger_turns SET settled_at = ? WHERE user_turn_id = ? AND settled_at IS NULL`
              )
              .run(now, turnRow.user_turn_id)
          );
          if (claim.changes === 0) continue;
          settledAny = true;

          const contextSessionId = turnRow.bot_session_id as SessionId;
          const botId = (turnRow.bot_id as BotId | null) ?? null;
          let primarySessionId = turnRow.primary_session_id as SessionId;
          if (botId) {
            const hostStatus = await resolveBotHostStatus(
              this.deps.manager.repo,
              this.deps.workspaceId,
              this.deps.machineId,
              botId
            );
            if (hostStatus.kind === 'hosted' && hostStatus.bot) {
              primarySessionId = hostStatus.bot.activeSessionId;
            }
          }

          const output = await readBotMessages(
            this.deps.manager,
            contextSessionId,
            input.assistantTurnId ?? `assistant:${input.turnId}`
          );
          const messages = output ?? [];
          const detailMarkdown =
            messages
              .map((m) => m.body)
              .filter(Boolean)
              .join('\n\n') || undefined;
          const card = messages.reduce<BotProactiveCardSpec | undefined>(
            (last, m) => m.card ?? last,
            undefined
          );
          const attachments = dedupeChannelAttachments(messages.flatMap((m) => m.attachments));
          const isFailure =
            input.outcomeKind === 'failed' ||
            input.outcomeKind === 'unknown' ||
            (input.outcomeKind === 'succeeded' && !output);
          const hasDecision = !isFailure && Boolean(card);
          const outcome: BotTriggerReceiptMeta['outcome'] = isFailure
            ? 'failed'
            : hasDecision
              ? 'needs_decision'
              : 'completed';

          const triggerTitle = turnRow.trigger_title || 'Trigger';
          const pluginId = (turnRow.plugin_id as ConnectorPluginId | null) ?? 'schedule';
          const workItemId =
            turnRow.work_item_id || `trg_${turnRow.trigger_id}_${turnRow.user_turn_id.slice(0, 8)}`;
          const externalRefs = parseExternalRefs(turnRow.external_refs_json);

          const summary = isFailure
            ? summarizeSingleLine(
                input.errorMessage ||
                  (!output
                    ? `${triggerTitle} output unavailable.`
                    : `${triggerTitle} failed while running.`),
                220
              )
            : summarizeSingleLine(
                card?.title ||
                  detailMarkdown ||
                  `${triggerTitle} processed ${turnRow.event_count} event(s).`,
                220
              );

          const nextStage =
            isFailure || hasDecision
              ? 'blocked'
              : turnRow.dispatched_children > 0
                ? 'review'
                : 'done';
          const pendingAction = isFailure
            ? 'Trigger run failed — inspect details'
            : hasDecision
              ? (card?.title || summary).slice(0, 180)
              : undefined;

          if (botId) {
            await upsertBotWorkItemBestEffort({
              manager: this.deps.manager,
              workspaceId: this.deps.workspaceId,
              botId,
              workItemId,
              logger: this.deps.logger,
              tag: 'bot-triggers',
              updater: (existing) => ({
                id: workItemId,
                title: existing?.title || triggerTitle,
                stage: nextStage,
                origin: 'trigger',
                triggerId: turnRow.trigger_id,
                pluginId,
                contextSessionId,
                summary: summary.slice(0, 320),
                progressNote:
                  outcome === 'completed'
                    ? `Settled ${turnRow.event_count} event(s) in background context.`
                    : pendingAction,
                ...(pendingAction ? { pendingAction } : {}),
                mode: existing?.mode ?? 'delegated',
                ...(externalRefs.length > 0
                  ? { externalRefs }
                  : existing?.externalRefs
                    ? { externalRefs: existing.externalRefs }
                    : {}),
                createdAt: existing?.createdAt ?? turnRow.created_at ?? now,
                updatedAt: now,
              }),
            });
            await this.pruneSettledTriggerWorkItems(botId);
          }

          const liveTriggerRow = this.getRow(turnRow.trigger_id);
          const effectivePolicy = parsePolicy(liveTriggerRow?.policy_json ?? turnRow.policy_json);
          const deliveryTargets = effectivePolicy.deliveryTargets ?? [];
          const deliveryFailures: string[] = [];
          if (!isFailure && messages.length > 0 && deliveryTargets.length > 0) {
            const deliveryText = formatTriggerChannelDeliveryText({
              triggerTitle,
              summary,
              detailMarkdown,
              externalRefs,
            });
            const deliveryCard = buildTriggerChannelDeliveryCard({
              pluginId,
              pluginLabel: pluginDisplayName(this.registry, pluginId),
              triggerTitle,
              outcome,
              eventCount: turnRow.event_count,
              summary,
              detailMarkdown,
              card,
              externalRefs,
            });
            for (const target of deliveryTargets) {
              const targetKey =
                target.kind === 'connection_chat'
                  ? `${target.connectionId}:chat:${target.chatId}`
                  : `${target.connectionId}:owner_dm`;
              const targetLabel =
                target.kind === 'connection_chat'
                  ? target.label?.trim() || target.chatId
                  : `${target.connectionId} DM`;
              try {
                const result = await this.connectionRuntime.deliverProactiveMessage({
                  botSessionId: primarySessionId,
                  botId,
                  target,
                  text: deliveryText,
                  ...(deliveryCard ? { card: deliveryCard } : {}),
                  ...(attachments.length > 0
                    ? { attachments, sourceSessionId: contextSessionId }
                    : {}),
                  idempotencyKey: `trg-out:${turnRow.trigger_id}:${turnRow.user_turn_id}:${targetKey}`,
                });
                if (!result.ok) {
                  deliveryFailures.push(`${targetLabel}: ${result.error || 'delivery failed'}`);
                }
              } catch (error) {
                deliveryFailures.push(`${targetLabel}: ${formatErrorMessage(error)}`);
              }
            }
          }

          const deliveryError =
            deliveryFailures.length > 0 ? deliveryFailures.join('; ').slice(0, 500) : undefined;
          const primaryChatMode = resolveEffectivePrimaryChatDelivery(effectivePolicy);
          const shouldPostPrimaryChat =
            primaryChatMode === 'always' ||
            (primaryChatMode === 'fallback_on_failure' &&
              (isFailure || deliveryFailures.length > 0));

          if (shouldPostPrimaryChat && (isFailure || messages.length > 0)) {
            const receiptMeta: BotTriggerReceiptMeta = {
              receiptId: `rcpt_${turnRow.user_turn_id}`,
              triggerId: turnRow.trigger_id,
              pluginId,
              triggerTitle,
              workItemId,
              contextSessionId,
              ...(input.assistantTurnId ? { contextTurnId: input.assistantTurnId } : {}),
              outcome,
              eventCount: turnRow.event_count,
              summary,
              ...(detailMarkdown ? { detailMarkdown: detailMarkdown.slice(0, 8192) } : {}),
              ...(card ? { card } : {}),
              ...(externalRefs.length > 0 ? { externalRefs } : {}),
              ...(deliveryError ? { deliveryError } : {}),
              createdAt: now,
            };

            await this.postPrimaryChatReceipt({
              primarySessionId,
              botId,
              receiptMeta,
              escalateNeedsYou:
                outcome === 'needs_decision' || outcome === 'failed' || Boolean(deliveryError),
              now,
            });
          }

          if (turnRow.ephemeral_context === 1) {
            await archiveSessionBestEffort(
              this.deps.manager,
              contextSessionId,
              this.deps.logger,
              'bot-triggers'
            );
          }

          const triggerRow = this.getRow(turnRow.trigger_id);
          if (triggerRow && triggerRow.enabled !== 0) {
            const remaining = parsePendingEvents(triggerRow.pending_events_json);
            if (remaining.length > 0) {
              this.connection.withImmediate(() => {
                this.connection.raw
                  .prepare(`UPDATE bot_triggers SET coalesce_due_at = ? WHERE id = ?`)
                  .run(now, triggerRow.id);
              });
              this.scheduleNextTick(250);
            }
          }
        }

        return settledAny;
      })()
    );
  }

  private assertDeliveryTargetsBelongToBot(
    targets: readonly BotTriggerDeliveryTarget[] | undefined,
    botSessionId: SessionId,
    botId: BotId | null
  ): void {
    if (!targets || targets.length === 0) return;
    for (const target of targets) {
      const existsInDb = this.connection.raw
        .prepare(`SELECT 1 FROM bot_connections WHERE id = ?`)
        .get(target.connectionId);
      if (
        existsInDb &&
        !this.connectionRuntime.connectionBelongsToBot(target.connectionId, botSessionId, botId)
      ) {
        throw new Error('Delivery target connection belongs to another Bot');
      }
    }
  }

  private async postPrimaryChatReceipt(args: {
    primarySessionId: SessionId;
    botId: BotId | null;
    receiptMeta: BotTriggerReceiptMeta;
    escalateNeedsYou: boolean;
    now: number;
  }): Promise<void> {
    try {
      const primaryMeta = await readAliveSessionMeta(this.deps.manager, args.primarySessionId);
      if (!primaryMeta) return;
      const primaryDoc = await this.deps.manager.getOrCreateSessionDoc(args.primarySessionId);
      const backend = await createSessionBackend(primaryDoc, primaryMeta);

      await backend.appendHistoryTurn({
        id: `trigger-receipt:${args.receiptMeta.receiptId}`,
        role: 'system',
        timestamp: new Date(args.now).toISOString(),
        fileDiff: [],
        items: [
          {
            type: 'system_notice',
            name: 'bot_trigger_receipt',
            meta: args.receiptMeta,
          },
        ],
      });

      if (args.escalateNeedsYou) {
        await primaryDoc.setLastMessageAt(args.now);
      }
      await this.deps.manager.repo.flush();
    } catch (error) {
      this.deps.logger.debug(
        `[bot-triggers] Failed to post primary chat receipt for ${args.receiptMeta.triggerId}: ${formatErrorMessage(error)}`
      );
    }
  }

  async assertDelegationAllowed(args: {
    sessionId: SessionId;
    sourceTurnId: string | undefined;
    requestedCount: number;
    requestedRoleIds?: readonly string[];
    resolveRequestedRoleIds?: () => Promise<readonly string[]>;
  }): Promise<void> {
    const {
      sessionId,
      sourceTurnId,
      requestedCount,
      requestedRoleIds = [],
      resolveRequestedRoleIds,
    } = args;
    if (!sourceTurnId) return;
    if (this.lifecycle.isDisposingOrDisposed) {
      throw new Error('Bot trigger service is disposed');
    }

    await this.lifecycle.track(
      (async () => {
        const record = await this.deps.manager.repo.getDocMeta(getSessionRoomId(sessionId));
        const meta = record?.meta as SessionMeta | undefined;
        if (!meta || !isBotSession(meta)) return;
        if (this.lifecycle.isDisposingOrDisposed) {
          throw new Error('Bot trigger service is disposed');
        }

        let fallbackTriggerId: string | undefined;
        const hasTurnPolicyRow = this.connection.raw
          .prepare(`SELECT 1 FROM bot_trigger_turns WHERE user_turn_id = ? AND bot_session_id = ?`)
          .get(sourceTurnId, sessionId);
        if (!hasTurnPolicyRow) {
          const doc = await this.deps.manager.getOrCreateSessionDoc(sessionId);
          const backend = await createSessionBackend(doc, meta);
          const read = await backend.readTurn(sourceTurnId);
          const schedRun =
            read.state === 'ready' &&
            read.turn.scheduleRun &&
            typeof read.turn.scheduleRun === 'object'
              ? (read.turn.scheduleRun as { scheduleId?: unknown })
              : null;
          if (schedRun && typeof schedRun.scheduleId === 'string' && schedRun.scheduleId) {
            fallbackTriggerId = schedulePolicyTriggerId(schedRun.scheduleId);
          }
          if (this.lifecycle.isDisposingOrDisposed) {
            throw new Error('Bot trigger service is disposed');
          }
        }

        if (!hasTurnPolicyRow && !fallbackTriggerId) return;

        let effectiveRoleIds: readonly string[] = requestedRoleIds;
        if (resolveRequestedRoleIds && requestedCount > 0) {
          const previewRow = this.connection.raw
            .prepare(
              `SELECT policy_json FROM bot_trigger_turns WHERE user_turn_id = ? AND bot_session_id = ?`
            )
            .get(sourceTurnId, sessionId) as { policy_json: string } | undefined;
          let previewPolicy: BotTriggerPolicy | null = null;
          if (previewRow) {
            previewPolicy = parsePolicy(previewRow.policy_json);
          } else if (fallbackTriggerId) {
            const schedPolicyRow = this.getRow(fallbackTriggerId);
            previewPolicy = schedPolicyRow
              ? parsePolicy(schedPolicyRow.policy_json)
              : { mode: 'summarize_and_notify', maxChildrenPerRun: 2 };
          }
          if (previewPolicy && previewPolicy.mode !== 'summarize_and_notify') {
            effectiveRoleIds = await resolveRequestedRoleIds();
            if (this.lifecycle.isDisposingOrDisposed) {
              throw new Error('Bot trigger service is disposed');
            }
          }
        }

        const now = this.now();
        this.connection.withImmediate(() => {
          const turnPolicyRow = this.connection.raw
            .prepare(
              `SELECT * FROM bot_trigger_turns WHERE user_turn_id = ? AND bot_session_id = ?`
            )
            .get(sourceTurnId, sessionId) as StoredTurnPolicyRow | undefined;

          let policy: BotTriggerPolicy | null = null;
          if (turnPolicyRow) {
            policy = parsePolicy(turnPolicyRow.policy_json);
          } else if (fallbackTriggerId) {
            const schedPolicyRow = this.getRow(fallbackTriggerId);
            policy = schedPolicyRow
              ? parsePolicy(schedPolicyRow.policy_json)
              : { mode: 'summarize_and_notify', maxChildrenPerRun: 2 };
          }

          if (!policy) return;

          if (policy.mode === 'summarize_and_notify') {
            throw new Error(
              'TRIGGER_NOTIFY_ONLY: This Notify-Only trigger (summarize_and_notify) cannot create or message child conversations.'
            );
          }

          if (policy.allowedRoleIds && policy.allowedRoleIds.length > 0) {
            if (effectiveRoleIds.length < requestedCount) {
              throw new Error(
                `TRIGGER_ROLE_NOT_ALLOWED: This trigger restricts delegation to Role IDs (${policy.allowedRoleIds.join(', ')}); create with an allowed agentRoleId or chat an existing Session running one of those Roles.`
              );
            }
            const allowed = new Set(policy.allowedRoleIds);
            for (const roleId of effectiveRoleIds) {
              if (!allowed.has(roleId)) {
                throw new Error(
                  `TRIGGER_ROLE_NOT_ALLOWED: Role "${roleId}" is outside this trigger's allowedRoleIds (${policy.allowedRoleIds.join(', ')}).`
                );
              }
            }
          }

          const cap = policy.maxChildrenPerRun ?? 2;
          const alreadyDispatched = turnPolicyRow?.dispatched_children ?? 0;
          if (alreadyDispatched + requestedCount > cap) {
            throw new Error(
              `TRIGGER_BUDGET_EXCEEDED: This trigger allows at most ${cap} child dispatch(es) per run (already used: ${alreadyDispatched}).`
            );
          }

          if (requestedCount <= 0) return;

          if (turnPolicyRow) {
            this.connection.raw
              .prepare(
                `UPDATE bot_trigger_turns
                 SET dispatched_children = dispatched_children + ?
                 WHERE user_turn_id = ? AND bot_session_id = ?`
              )
              .run(requestedCount, sourceTurnId, sessionId);
          } else {
            this.connection.raw
              .prepare(
                `INSERT INTO bot_trigger_turns (
                  user_turn_id, bot_session_id, trigger_id, policy_json, dispatched_children, created_at
                ) VALUES (?, ?, ?, ?, ?, ?)`
              )
              .run(
                sourceTurnId,
                sessionId,
                fallbackTriggerId ?? 'schedule',
                JSON.stringify(policy),
                requestedCount,
                now
              );
            this.pruneSettledTriggerTurns();
          }
        });
      })()
    );
  }
}

/**
 * Single daemon-side dispatch entrypoint for `machine/bot-triggers` and local
 * `session/bot-triggers` control requests. Requires explicit caller identity so remote
 * and local transports never silently assume an actor.
 */
export async function dispatchBotTriggersAction(
  service: BotTriggerService | undefined,
  operation: MachineBotTriggersOperation,
  options: { readonly actorUserId: string }
): Promise<SessionBotTriggersResponse> {
  if (!service) {
    return {
      type: 'session/bot-triggers_response',
      sessionId: operation.sessionId,
      ok: false,
      error: 'Coordinator trigger service unavailable',
    };
  }
  return await service.handleAction(operation.sessionId, operation.action, options);
}
