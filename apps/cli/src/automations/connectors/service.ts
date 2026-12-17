import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  BOT_TRIGGER_WORK_ITEMS_RETENTION_LIMIT,
  BotTriggerPolicySchema,
  ConnectorTriggerConfigSchema,
  SessionStatusFactory,
  createSessionBotMarker,
  formatBotTriggerWakePrompt,
  formatConnectorTriggerSummary,
  getServerNow,
  getSessionRoomId,
  isBotSession,
  isLoroRepoDocDeleted,
  normalizeBotExternalRefs,
  normalizeBotWorkItemsMap,
  normalizeSessionTurnInputConfig,
  patchSessionBotMarker,
  schedulePolicyTriggerId,
  selectPrunableTriggerWorkItemIds,
  type BotActionSpec,
  type BotConnectorStatusSummary,
  type BotExternalRef,
  type BotId,
  type BotProactiveCardSpec,
  type BotTriggerAction,
  type BotTriggerDeliveryTarget,
  type BotTriggerDoc,
  type BotTriggerPolicy,
  type BotTriggerReceiptMeta,
  type BotWorkItemDoc,
  type ConnectorPluginId,
  type ConnectorPluginStatus,
  type ConnectorTriggerConfig,
  type MachineId,
  type NormalizedTriggerEvent,
  type SessionBotTriggersResponse,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import {
  deleteBotTriggerInRepo,
  pruneCompletedTriggerWorkItemsInRepo,
  readWorkspaceBotByIdFromRepo,
  resolveSessionBotIdFromRepo,
  upsertBotWorkItemInRepo,
  writeBotTriggerInRepo,
} from '@/bot/bot-catalog';
import { resolveTurnDispatchDefaultsFromHistory } from '@/commands/session';
import { listAliveSessionMetas } from '@/lib/command-runtime';
import type { LoroDocumentManager, SessionDocument } from '@/lib/loro/doc';
import { OrchestrationConnection, type DatabaseLocation } from '@/orchestration/platform/database';
import { createSessionBackend } from '@/session/session-backend';
import type { Logger } from '@/utils/logger';
import {
  createDefaultConnectorRegistry,
  type AnyConnectorPluginRuntime,
  type ConnectorPluginRegistry,
} from './registry';
import { BotConnectionRuntime } from './connection-runtime';
import {
  InMemoryConnectorSecretStore,
  SystemConnectorSecretStore,
  type ConnectorSecretStore,
} from './secret-store';
import type {
  ConnectorOutboundCardTone,
  ConnectorOutboundLink,
  ConnectorOutboundRichCard,
} from './types';
import type {
  ConnectorAuthKind,
  ConnectorCredentialProvider,
  ConnectorHostContext,
  ConnectorPushHandle,
  ConnectorWorkspaceHints,
  ResolvedConnectorCredential,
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

type LifecycleState = 'idle' | 'running' | 'disposing' | 'disposed';

type StoredTriggerRow = {
  id: string;
  bot_id: string | null;
  bot_session_id: string;
  context_session_id: string | null;
  context_turn_count: number;
  context_created_at: number;
  owner_user_id: string;
  plugin_id: string;
  schedule_id: string | null;
  title: string;
  enabled: number;
  config_json: string | null;
  instruction: string;
  policy_json: string;
  cursor_json: string | null;
  pending_events_json: string;
  coalesce_due_at: number;
  next_poll_at: number;
  last_check_at: number | null;
  last_triggered_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

type StoredTurnPolicyRow = {
  user_turn_id: string;
  bot_id: string | null;
  bot_session_id: string;
  primary_session_id: string | null;
  trigger_id: string;
  subject_key: string | null;
  ephemeral_context: number;
  work_item_id: string | null;
  plugin_id: string | null;
  trigger_title: string | null;
  event_count: number;
  external_refs_json: string | null;
  policy_json: string;
  dispatched_children: number;
  settled_at: number | null;
  created_at: number;
};

type StoredTriggerContextRow = {
  trigger_id: string;
  subject_key: string;
  context_session_id: string;
  turn_count: number;
  created_at: number;
  last_used_at: number;
};

function parsePolicy(raw: string | null | undefined): BotTriggerPolicy {
  if (!raw) return { mode: 'summarize_and_notify', maxChildrenPerRun: 2 };
  try {
    const parsed = BotTriggerPolicySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { mode: 'summarize_and_notify', maxChildrenPerRun: 2 };
  } catch {
    return { mode: 'summarize_and_notify', maxChildrenPerRun: 2 };
  }
}

function parsePendingEvents(raw: string | null | undefined): NormalizedTriggerEvent[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as NormalizedTriggerEvent[]) : [];
  } catch {
    return [];
  }
}

function parseExternalRefs(raw: string | null | undefined): BotExternalRef[] {
  if (!raw) return [];
  try {
    return normalizeBotExternalRefs(JSON.parse(raw));
  } catch {
    return [];
  }
}

function parseTriggerConfig(
  raw: string | null | undefined,
  logger?: Logger,
  triggerId?: string
): ConnectorTriggerConfig | null {
  if (!raw) return null;
  try {
    const parsed = ConnectorTriggerConfigSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    return parsed.data;
  } catch (error) {
    logger?.debug(
      `[bot-triggers] Malformed config_json${triggerId ? ` for trigger ${triggerId}` : ''}: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
}

function parseCursorJson(
  raw: string | null | undefined,
  logger?: Logger,
  triggerId?: string
): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    logger?.debug(
      `[bot-triggers] Malformed cursor_json${triggerId ? ` for trigger ${triggerId}` : ''}: ${error instanceof Error ? error.message : String(error)}`
    );
    return null;
  }
}

function readRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== 'object' || !('retryAfterMs' in error)) return undefined;
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function extractSingleLineSummary(raw: string, maxChars = 220): string {
  const firstLine =
    raw
      .split('\n')
      .map((line) =>
        line
          .replace(/^#+\s*/u, '')
          .replace(/[*_`]/gu, '')
          .trim()
      )
      .find(Boolean) ?? '';
  if (firstLine.length <= maxChars) return firstLine;
  return `${firstLine.slice(0, maxChars - 1).trimEnd()}…`;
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
  const pluginLabel =
    args.pluginId === 'github'
      ? 'GitHub'
      : args.pluginId === 'schedule'
        ? '定时任务'
        : args.pluginId === 'webhook'
          ? 'Webhook'
          : args.pluginId;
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
    ...(config ? { summary: formatConnectorTriggerSummary(config) } : {}),
    ...(row.config_json ? { configJson: row.config_json } : {}),
    instruction: row.instruction,
    policyMode: policy.mode,
    ...(policy.allowedRoleIds?.length ? { allowedRoleIds: policy.allowedRoleIds } : {}),
    ...(policy.maxChildrenPerRun !== undefined
      ? { maxChildrenPerRun: policy.maxChildrenPerRun }
      : {}),
    ...(policy.deliveryTargets?.length ? { deliveryTargets: policy.deliveryTargets } : {}),
    ...(includeLastCheckAt && row.last_check_at !== null ? { lastCheckAt: row.last_check_at } : {}),
    ...(row.last_triggered_at !== null ? { lastTriggeredAt: row.last_triggered_at } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface BotTriggerTurnOutcomeInput {
  readonly sessionId: SessionId;
  readonly turnId: string;
  readonly assistantTurnId?: string;
  readonly originTurnIds?: readonly string[];
  readonly outcomeKind: 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  readonly errorMessage?: string;
}

export interface BotTriggerServiceDeps {
  workspaceId: WorkspaceId;
  machineId: MachineId;
  userId: string;
  manager: LoroDocumentManager;
  logger: Logger;
  location?: DatabaseLocation;
  nowMs?: () => number;
  fetchImpl?: typeof fetch;
  /** Extensible connector plugin registry (defaults to Feishu + Schedule + GitHub + Webhook). */
  registry?: ConnectorPluginRegistry;
  /** Machine-local secret vault for persistent Connector Connections. */
  secretStore?: ConnectorSecretStore;
  /** Auth-kind-keyed credential providers consumed generically by connector plugins. */
  credentialProviders?: readonly ConnectorCredentialProvider[];
  /** Optional local runtime wake hook to immediately process freshly queued background turns. */
  enqueueSessionCheck?: (sessionId: SessionId) => void;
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
}

export class BotTriggerService {
  private readonly connection: OrchestrationConnection;
  private readonly now: () => number;
  private readonly registry: ConnectorPluginRegistry;
  private readonly secretStore: ConnectorSecretStore;
  private readonly connectionRuntime: BotConnectionRuntime;
  private readonly credentialProviders = new Map<ConnectorAuthKind, ConnectorCredentialProvider>();
  private readonly activePushHandles = new Map<string, ConnectorPushHandle>();
  private readonly pushLocks = new Map<string, Promise<void>>();
  private readonly inflight = new Set<Promise<unknown>>();
  private readonly triggerContextMaxTurns: number;
  private readonly triggerContextMaxAgeMs: number;
  private readonly triggerWorkItemRetentionLimit: number;
  private readonly maxConcurrentContextsPerTrigger: number;
  private readonly maxIdleContextsPerTrigger: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private nextTickAt: number | null = null;
  private runningPass = false;
  private dirty = false;
  private lifecycle: LifecycleState = 'idle';
  private disposePromise: Promise<void> | null = null;

  constructor(private readonly deps: BotTriggerServiceDeps) {
    this.now = deps.nowMs ?? getServerNow;
    this.registry = deps.registry ?? createDefaultConnectorRegistry();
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

    const hash = createHash('sha256')
      .update(JSON.stringify([deps.machineId, deps.workspaceId]))
      .digest('hex')
      .slice(0, 24);
    const location: DatabaseLocation = deps.location ?? {
      kind: 'disk',
      path: path.join(getLodyDataDir(), 'automations', `bot-triggers-${hash}.sqlite`),
    };
    this.connection = new OrchestrationConnection(location);
    this.connection.raw.exec(`
      CREATE TABLE IF NOT EXISTS bot_triggers (
        id TEXT PRIMARY KEY,
        bot_id TEXT,
        bot_session_id TEXT NOT NULL,
        context_session_id TEXT,
        context_turn_count INTEGER NOT NULL DEFAULT 0,
        context_created_at INTEGER NOT NULL DEFAULT 0,
        owner_user_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        schedule_id TEXT,
        title TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT,
        instruction TEXT NOT NULL,
        policy_json TEXT NOT NULL,
        cursor_json TEXT,
        pending_events_json TEXT NOT NULL DEFAULT '[]',
        coalesce_due_at INTEGER NOT NULL DEFAULT 0,
        next_poll_at INTEGER NOT NULL DEFAULT 0,
        last_check_at INTEGER,
        last_triggered_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bot_triggers_session
        ON bot_triggers(bot_session_id);
      CREATE INDEX IF NOT EXISTS bot_triggers_due
        ON bot_triggers(enabled, next_poll_at);
      CREATE INDEX IF NOT EXISTS bot_triggers_coalesce
        ON bot_triggers(enabled, coalesce_due_at);

      CREATE TABLE IF NOT EXISTS bot_trigger_turns (
        user_turn_id TEXT PRIMARY KEY,
        bot_id TEXT,
        bot_session_id TEXT NOT NULL,
        primary_session_id TEXT,
        trigger_id TEXT NOT NULL,
        subject_key TEXT,
        ephemeral_context INTEGER NOT NULL DEFAULT 0,
        work_item_id TEXT,
        plugin_id TEXT,
        trigger_title TEXT,
        event_count INTEGER NOT NULL DEFAULT 0,
        external_refs_json TEXT,
        policy_json TEXT NOT NULL,
        dispatched_children INTEGER NOT NULL DEFAULT 0,
        settled_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bot_trigger_contexts (
        trigger_id TEXT NOT NULL,
        subject_key TEXT NOT NULL,
        context_session_id TEXT NOT NULL,
        turn_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        PRIMARY KEY (trigger_id, subject_key)
      );
      CREATE INDEX IF NOT EXISTS bot_trigger_contexts_used
        ON bot_trigger_contexts(trigger_id, last_used_at);
    `);

    this.ensureColumn('bot_triggers', 'bot_id', 'TEXT');
    this.ensureColumn('bot_triggers', 'context_session_id', 'TEXT');
    this.ensureColumn('bot_triggers', 'context_turn_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('bot_triggers', 'context_created_at', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('bot_trigger_turns', 'bot_id', 'TEXT');
    this.ensureColumn('bot_trigger_turns', 'primary_session_id', 'TEXT');
    this.ensureColumn('bot_trigger_turns', 'subject_key', 'TEXT');
    this.ensureColumn('bot_trigger_turns', 'ephemeral_context', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('bot_trigger_turns', 'work_item_id', 'TEXT');
    this.ensureColumn('bot_trigger_turns', 'plugin_id', 'TEXT');
    this.ensureColumn('bot_trigger_turns', 'trigger_title', 'TEXT');
    this.ensureColumn('bot_trigger_turns', 'event_count', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('bot_trigger_turns', 'external_refs_json', 'TEXT');
    this.ensureColumn('bot_trigger_turns', 'settled_at', 'INTEGER');

    this.connection.raw.exec(`
      CREATE INDEX IF NOT EXISTS bot_triggers_bot
        ON bot_triggers(bot_id);
      CREATE INDEX IF NOT EXISTS bot_trigger_turns_active
        ON bot_trigger_turns(trigger_id, settled_at);
    `);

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
      hostContext: (anchorSessionId) => this.hostContext(anchorSessionId),
      resolveBotIdForSession: (sessionId) => this.resolveBotIdForSession(sessionId),
      extractAssistantOutcome: (contextSessionId, assistantTurnId) =>
        this.extractAssistantOutcome(contextSessionId, assistantTurnId),
      signalQueue: (doc) => this.signalQueue(doc),
      ...(deps.enqueueSessionCheck ? { enqueueSessionCheck: deps.enqueueSessionCheck } : {}),
      onConnectionTriggerEvents: async (_connectionId, pluginId, input) => {
        if (this.isDisposingOrDisposed) return;
        const enabledTriggers = this.connection.raw
          .prepare(`SELECT id FROM bot_triggers WHERE enabled = 1 AND plugin_id = ?`)
          .all(pluginId) as Array<{ id: string }>;
        for (const trig of enabledTriggers) {
          if (this.isDisposingOrDisposed) return;
          await this.ingestEvents(trig.id, input.events, {
            ...(input.immediateFlush !== undefined ? { immediateFlush: input.immediateFlush } : {}),
          });
        }
      },
    });
  }

  getConnectionRuntime(): BotConnectionRuntime {
    return this.connectionRuntime;
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const columns = this.connection.raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{
      name: string;
    }>;
    if (!columns.some((col) => col.name === column)) {
      this.connection.raw.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition};`);
    }
  }

  private get isDisposingOrDisposed(): boolean {
    return this.lifecycle === 'disposing' || this.lifecycle === 'disposed';
  }

  private trackInflight<T>(promise: Promise<T>): Promise<T> {
    const tracked = promise.then(
      () => undefined,
      () => undefined
    );
    this.inflight.add(tracked);
    void tracked.finally(() => {
      this.inflight.delete(tracked);
    });
    return promise;
  }

  private withPushLock<T>(triggerId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.pushLocks.get(triggerId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.pushLocks.set(triggerId, tail);
    void tail.finally(() => {
      if (this.pushLocks.get(triggerId) === tail) {
        this.pushLocks.delete(triggerId);
      }
    });
    return next;
  }

  private disposePushHandleSafely(triggerId: string, handle: ConnectorPushHandle): Promise<void> {
    try {
      return Promise.resolve(handle.dispose()).catch((error) => {
        this.deps.logger.debug(
          `[bot-triggers] Failed to stop push subscription ${triggerId}: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    } catch (error) {
      this.deps.logger.debug(
        `[bot-triggers] Failed to stop push subscription ${triggerId}: ${error instanceof Error ? error.message : String(error)}`
      );
      return Promise.resolve();
    }
  }

  private pruneSettledTriggerTurns(): void {
    const countRow = this.connection.raw
      .prepare(`SELECT COUNT(*) AS cnt FROM bot_trigger_turns WHERE settled_at IS NOT NULL`)
      .get() as { cnt: number };
    if (countRow.cnt <= SETTLED_TRIGGER_TURNS_RETENTION) return;
    this.connection.raw
      .prepare(
        `DELETE FROM bot_trigger_turns
         WHERE settled_at IS NOT NULL AND user_turn_id NOT IN (
           SELECT user_turn_id FROM bot_trigger_turns
           WHERE settled_at IS NOT NULL
           ORDER BY settled_at DESC, created_at DESC
           LIMIT ?
         )`
      )
      .run(SETTLED_TRIGGER_TURNS_RETENTION);
  }

  start(): void {
    if (this.lifecycle !== 'idle') return;
    this.lifecycle = 'running';
    this.trackInflight(
      this.syncAllPushSubscriptions().catch((error) => {
        this.deps.logger.debug(
          `[bot-triggers] Failed to sync push subscriptions: ${error instanceof Error ? error.message : String(error)}`
        );
      })
    );
    this.connectionRuntime.start();
    this.scheduleNextTick(1_000);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.lifecycle = 'disposing';
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextTickAt = null;
    this.dirty = false;

    const connDispose = this.connectionRuntime.dispose();
    const pushDisposals: Array<Promise<unknown>> = [];
    for (const [id, handle] of this.activePushHandles) {
      this.activePushHandles.delete(id);
      pushDisposals.push(this.disposePushHandleSafely(id, handle));
    }

    this.disposePromise = (async () => {
      await Promise.allSettled([connDispose, ...pushDisposals]);
      while (this.inflight.size > 0) {
        const pending = [...this.inflight];
        await Promise.allSettled(pending);
      }
      if (this.activePushHandles.size > 0) {
        const late: Array<Promise<unknown>> = [];
        for (const [id, handle] of this.activePushHandles) {
          this.activePushHandles.delete(id);
          late.push(this.disposePushHandleSafely(id, handle));
        }
        await Promise.allSettled(late);
      }
      await this.connectionRuntime.dispose();
      this.connection.close();
      this.lifecycle = 'disposed';
    })();
    return this.disposePromise;
  }

  private async collectWorkspaceHints(
    anchorSessionId?: SessionId
  ): Promise<ConnectorWorkspaceHints> {
    const alive = await listAliveSessionMetas(this.deps.manager).catch(() => []);
    const repos = new Set<string>();
    const addRepoFromMeta = (meta: SessionMeta | undefined) => {
      if (!meta) return;
      if (meta.project?.kind === 'github' && meta.project.repoFullName) {
        repos.add(meta.project.repoFullName);
      }
      if (typeof meta.repoFullName === 'string' && meta.repoFullName.includes('/')) {
        repos.add(meta.repoFullName);
      }
    };
    if (anchorSessionId) {
      const anchorRecord = await this.deps.manager.repo
        .getDocMeta(getSessionRoomId(anchorSessionId))
        .catch(() => undefined);
      addRepoFromMeta(anchorRecord?.meta as SessionMeta | undefined);
    }
    for (const row of alive) {
      addRepoFromMeta(row.meta);
    }
    return { suggestedRepos: [...repos] };
  }

  private hostContext(anchorSessionId?: SessionId): ConnectorHostContext {
    return {
      workspaceId: this.deps.workspaceId,
      machineId: this.deps.machineId,
      userId: this.deps.userId,
      resolveCredential: async (authKind, scope): Promise<ResolvedConnectorCredential | null> => {
        const provider = this.credentialProviders.get(authKind);
        if (!provider) return null;
        return await provider.resolve(scope ?? '');
      },
      invalidateCredential: (authKind, scope, credential) => {
        this.credentialProviders.get(authKind)?.invalidate?.(scope, credential);
      },
      listWorkspaceHints: () => this.collectWorkspaceHints(anchorSessionId),
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
    };
  }

  private async stopPushSubscriptionUnlocked(triggerId: string): Promise<void> {
    const handle = this.activePushHandles.get(triggerId);
    if (!handle) return;
    this.activePushHandles.delete(triggerId);
    await this.disposePushHandleSafely(triggerId, handle);
  }

  private stopPushSubscription(triggerId: string): Promise<void> {
    return this.withPushLock(triggerId, () => this.stopPushSubscriptionUnlocked(triggerId));
  }

  private async syncPushSubscriptionForRow(row: StoredTriggerRow | undefined): Promise<void> {
    if (!row) return;
    await this.withPushLock(row.id, async () => {
      if (!row.enabled || this.lifecycle !== 'running') {
        await this.stopPushSubscriptionUnlocked(row.id);
        return;
      }
      const config = parseTriggerConfig(row.config_json, this.deps.logger, row.id);
      if (!config) return;
      const runtime = this.registry.get(config.pluginId);
      if (!runtime?.startPush) return;

      await this.stopPushSubscriptionUnlocked(row.id);
      if (this.lifecycle !== 'running') return;
      const beforeStart = this.getRow(row.id);
      if (!beforeStart || !beforeStart.enabled) return;

      try {
        const handle = await runtime.startPush({
          triggerId: row.id,
          ctx: this.hostContext(row.bot_session_id as SessionId),
          config,
          emit: async (events, options) => await this.ingestEvents(row.id, events, options),
        });
        const latestRow = this.lifecycle === 'running' ? this.getRow(row.id) : undefined;
        if (this.lifecycle !== 'running' || !latestRow || !latestRow.enabled) {
          await this.disposePushHandleSafely(row.id, handle);
          return;
        }
        const unexpectedOld = this.activePushHandles.get(row.id);
        if (unexpectedOld && unexpectedOld !== handle) {
          this.activePushHandles.delete(row.id);
          await this.disposePushHandleSafely(row.id, unexpectedOld);
        }
        this.activePushHandles.set(row.id, handle);
      } catch (error) {
        this.deps.logger.debug(
          `[bot-triggers] Push subscription failed for ${row.id}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
  }

  private async syncAllPushSubscriptions(): Promise<void> {
    if (this.lifecycle !== 'running') return;
    const rows = this.connection.raw
      .prepare(`SELECT * FROM bot_triggers WHERE enabled = 1 AND config_json IS NOT NULL`)
      .all() as StoredTriggerRow[];
    for (const row of rows) {
      if (this.lifecycle !== 'running') return;
      await this.syncPushSubscriptionForRow(row);
    }
  }

  private async resolveBotIdForSession(sessionId: SessionId): Promise<BotId | null> {
    const record = await this.deps.manager.repo
      .getDocMeta(getSessionRoomId(sessionId))
      .catch(() => undefined);
    const meta =
      record?.meta && !isLoroRepoDocDeleted(record) ? (record.meta as SessionMeta) : undefined;
    return await resolveSessionBotIdFromRepo(
      this.deps.manager.repo,
      this.deps.workspaceId,
      meta ?? { id: sessionId }
    );
  }

  private rowBelongsToBot(
    row: StoredTriggerRow,
    botSessionId: string,
    botId: BotId | null
  ): boolean {
    if (botId && row.bot_id) {
      return row.bot_id === botId;
    }
    return row.bot_session_id === botSessionId || row.context_session_id === botSessionId;
  }

  listForBot(botId: BotId, fallbackSessionId?: string): BotTriggerDoc[] {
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

  private readLastCheckAtByTriggerId(
    botSessionId: string,
    botId?: BotId | null
  ): Record<string, number> {
    const result: Record<string, number> = {};
    for (const doc of this.listForSession(botSessionId, botId)) {
      if (typeof doc.lastCheckAt === 'number' && Number.isFinite(doc.lastCheckAt)) {
        result[doc.id] = doc.lastCheckAt;
      }
    }
    return result;
  }

  private getRow(triggerId: string): StoredTriggerRow | undefined {
    return this.connection.raw.prepare(`SELECT * FROM bot_triggers WHERE id = ?`).get(triggerId) as
      | StoredTriggerRow
      | undefined;
  }

  private async archiveContextSession(sessionId: SessionId | null | undefined): Promise<void> {
    if (!sessionId) return;
    try {
      const record = await this.deps.manager.repo
        .getDocMeta(getSessionRoomId(sessionId))
        .catch(() => undefined);
      const meta = record?.meta as SessionMeta | undefined;
      if (!record || !meta || isLoroRepoDocDeleted(record) || meta.isArchived) return;
      await this.deps.manager.repo.upsertDocMeta(getSessionRoomId(sessionId), {
        isArchived: true,
      });
    } catch {
      // Best-effort retirement of a rotated or deleted trigger context session.
    }
  }

  private async syncTriggerDoc(row: StoredTriggerRow): Promise<void> {
    try {
      // Exclude volatile poll `lastCheckAt` from Workspace Flock so idle polls never churn
      // the workspace-wide CRDT; UI panels read fresh check times on demand via `status`.
      const triggerDoc = toTriggerDoc(row, {
        includeLastCheckAt: false,
        logger: this.deps.logger,
      });
      if (row.bot_id) {
        await writeBotTriggerInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          row.bot_id as BotId,
          triggerDoc
        );
        return;
      }
      const doc = await this.deps.manager.getOrCreateSessionDoc(row.bot_session_id as SessionId);
      doc.upsertBotTrigger(row.id, triggerDoc);
    } catch (error) {
      this.deps.logger.debug(
        `[bot-triggers] Failed to project trigger ${row.id}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async removeTriggerDoc(
    botSessionId: string,
    triggerId: string,
    botId?: BotId | null
  ): Promise<void> {
    try {
      if (botId) {
        await deleteBotTriggerInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          botId,
          triggerId
        );
      }
      const doc = await this.deps.manager.getOrCreateSessionDoc(botSessionId as SessionId);
      doc.deleteBotTrigger(triggerId);
    } catch {
      return;
    }
  }

  /**
   * Generic push-ingestion entry point shared by live push plugins (`startPush`),
   * webhooks, CLI tools, and IPC actions. Runs plugin filtering/deduplication,
   * 10-second coalescing (or immediate flush), and dispatches into the trigger's
   * isolated background Bot context.
   */
  async ingestEvents(
    triggerId: string,
    incomingEvents: readonly NormalizedTriggerEvent[],
    options: { immediateFlush?: boolean } = {}
  ): Promise<number> {
    if (this.isDisposingOrDisposed) return 0;
    return await this.trackInflight(
      (async () => {
        const row = this.getRow(triggerId);
        if (!row || !row.enabled) return 0;
        const config = parseTriggerConfig(row.config_json, this.deps.logger, row.id);
        if (!config) return 0;
        const runtime = this.registry.get(config.pluginId);
        if (!runtime) return 0;

        const now = this.now();
        const prevCursor = parseCursorJson(row.cursor_json, this.deps.logger, row.id);
        const filtered = runtime.filterPushEvents
          ? runtime.filterPushEvents(config, incomingEvents, prevCursor, now)
          : { events: [...incomingEvents], nextCursor: prevCursor };

        const existingPending = parsePendingEvents(row.pending_events_json);
        const seenDedup = new Set(existingPending.map((ev) => ev.dedupKey));
        const merged = [...existingPending];
        let acceptedCount = 0;
        for (const ev of filtered.events) {
          if (!seenDedup.has(ev.dedupKey)) {
            seenDedup.add(ev.dedupKey);
            merged.push(ev);
            acceptedCount += 1;
          }
        }
        const bounded = merged.slice(-MAX_PENDING_EVENTS_PER_BATCH);
        const coalesceDue =
          bounded.length === 0
            ? 0
            : options.immediateFlush
              ? now
              : row.coalesce_due_at > 0
                ? row.coalesce_due_at
                : now + COALESCE_WINDOW_MS;

        const hadError = Boolean(row.last_error);
        this.connection.withImmediate(() => {
          this.connection.raw
            .prepare(
              `UPDATE bot_triggers
           SET cursor_json = ?, pending_events_json = ?, coalesce_due_at = ?, last_check_at = ?, last_error = NULL, updated_at = ?
           WHERE id = ?`
            )
            .run(
              JSON.stringify(filtered.nextCursor),
              JSON.stringify(bounded),
              coalesceDue,
              now,
              hadError ? now : row.updated_at,
              row.id
            );
        });

        const refreshed = this.getRow(row.id);
        if (refreshed) {
          if (options.immediateFlush && bounded.length > 0) {
            await this.flushPendingBatch(refreshed);
          } else {
            if (hadError) {
              await this.syncTriggerDoc(refreshed);
            }
            if (bounded.length > 0) {
              this.scheduleNextTick(COALESCE_WINDOW_MS);
            }
          }
        }
        return acceptedCount;
      })()
    );
  }

  private computeNextPollAt(
    runtime: AnyConnectorPluginRuntime,
    config: ConnectorTriggerConfig,
    cursor: unknown,
    now: number
  ): number {
    if (typeof runtime.getNextPollAt === 'function') {
      const dueAt = runtime.getNextPollAt(config, cursor, now);
      return typeof dueAt === 'number' && Number.isFinite(dueAt) && dueAt > 0 ? dueAt : 0;
    }
    if (typeof runtime.pollDelta === 'function') {
      const pollMs = runtime.getPollIntervalMs?.(config) ?? DEFAULT_POLL_INTERVAL_MS;
      return now + pollMs;
    }
    return 0;
  }

  async handleAction(
    botSessionId: SessionId,
    action: BotTriggerAction
  ): Promise<SessionBotTriggersResponse> {
    if (this.isDisposingOrDisposed) {
      return {
        type: 'session/bot-triggers_response',
        sessionId: botSessionId,
        ok: false,
        error: 'Bot trigger service is disposed',
      };
    }
    return await this.trackInflight(
      (async (): Promise<SessionBotTriggersResponse> => {
        try {
          const botId = await this.resolveBotIdForSession(botSessionId);
          if (this.isDisposingOrDisposed) {
            throw new Error('Bot trigger service is disposed');
          }
          if (botId) {
            const [sessionRecord, bot] = await Promise.all([
              this.deps.manager.repo
                .getDocMeta(getSessionRoomId(botSessionId))
                .catch(() => undefined),
              readWorkspaceBotByIdFromRepo(this.deps.manager.repo, this.deps.workspaceId, botId),
            ]);
            const sessionMeta = sessionRecord?.meta as SessionMeta | undefined;
            if (bot && sessionMeta?.userId && bot.ownerUserId !== sessionMeta.userId) {
              throw new Error('Only the Bot owner can manage connectors');
            }
          }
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
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                connectors,
                lastCheckAtByTriggerId: this.readLastCheckAtByTriggerId(botSessionId, botId),
                connections: connSnapshot.connections,
                connectionRuntimeById: connSnapshot.connectionRuntimeById,
                pendingPairings: connSnapshot.pendingPairings,
                channelContexts: connSnapshot.channelContexts,
                knownGroups: connSnapshot.knownGroups,
              };
            }

            case 'upsert': {
              const { payload } = action;
              const runtime = this.registry.get(payload.config.pluginId);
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
              if (existing && !this.rowBelongsToBot(existing, botSessionId, botId)) {
                throw new Error('Trigger belongs to another Bot');
              }
              const configChanged =
                !existing || existing.config_json !== JSON.stringify(payload.config);
              const parsedCursor =
                existing && !configChanged
                  ? parseCursorJson(existing.cursor_json, this.deps.logger, triggerId)
                  : null;
              const cursor = parsedCursor ?? runtime.seedCursor?.(payload.config, now) ?? {};
              const nextPollAt = payload.enabled
                ? this.computeNextPollAt(runtime, payload.config, cursor, now)
                : 0;

              const row: StoredTriggerRow = {
                id: triggerId,
                bot_id: botId ?? existing?.bot_id ?? null,
                bot_session_id: botSessionId,
                context_session_id: existing?.context_session_id ?? null,
                context_turn_count: existing?.context_turn_count ?? 0,
                context_created_at: existing?.context_created_at ?? 0,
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

              this.connection.withImmediate(() => {
                this.connection.raw
                  .prepare(
                    `INSERT INTO bot_triggers (
                  id, bot_id, bot_session_id, context_session_id, context_turn_count, context_created_at,
                  owner_user_id, plugin_id, schedule_id, title,
                  enabled, config_json, instruction, policy_json, cursor_json,
                  pending_events_json, coalesce_due_at, next_poll_at, last_check_at,
                  last_triggered_at, last_error, created_at, updated_at
                ) VALUES (
                  @id, @bot_id, @bot_session_id, @context_session_id, @context_turn_count, @context_created_at,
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

              await this.syncTriggerDoc(row);
              await this.syncPushSubscriptionForRow(row);
              if (nextPollAt > 0) {
                this.scheduleNextTick(Math.max(TICK_MIN_SLEEP_MS, nextPollAt - now));
              }
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId,
              };
            }

            case 'toggle': {
              const existing = this.getRow(action.triggerId);
              if (!existing || !this.rowBelongsToBot(existing, botSessionId, botId)) {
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
                const runtime = this.registry.get(parsedConfig.pluginId);
                if (action.enabled && runtime) {
                  // Schedule-like plugins with exact next-slot calculation re-seed from `now` on re-enable
                  // so pausing never fires stale slots from while disabled.
                  const cursor =
                    typeof runtime.getNextPollAt === 'function'
                      ? (runtime.seedCursor?.(parsedConfig, now) ?? {})
                      : (parseCursorJson(cursorJson, this.deps.logger, existing.id) ??
                        runtime.seedCursor?.(parsedConfig, now) ??
                        {});
                  cursorJson = JSON.stringify(cursor);
                  nextPollAt =
                    typeof runtime.getNextPollAt === 'function'
                      ? this.computeNextPollAt(runtime, parsedConfig, cursor, now)
                      : typeof runtime.pollDelta === 'function'
                        ? now + 5_000
                        : 0;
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
              const updated = this.getRow(existing.id)!;
              await this.syncTriggerDoc(updated);
              await this.syncPushSubscriptionForRow(updated);
              if (nextPollAt > 0) {
                this.scheduleNextTick(Math.max(TICK_MIN_SLEEP_MS, nextPollAt - now));
              }
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId: existing.id,
              };
            }

            case 'delete': {
              const existing = this.getRow(action.triggerId);
              if (existing && !this.rowBelongsToBot(existing, botSessionId, botId)) {
                throw new Error('Trigger belongs to another Bot');
              }
              const contextSessionIdsToArchive = new Set<SessionId>();
              if (existing?.context_session_id) {
                contextSessionIdsToArchive.add(existing.context_session_id as SessionId);
              }
              await this.withPushLock(action.triggerId, async () => {
                await this.stopPushSubscriptionUnlocked(action.triggerId);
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
              });
              for (const contextSessionId of contextSessionIdsToArchive) {
                await this.archiveContextSession(contextSessionId);
              }
              await this.removeTriggerDoc(
                existing?.bot_session_id ?? botSessionId,
                action.triggerId,
                (existing?.bot_id as BotId | null) ?? botId
              );
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId: action.triggerId,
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
              if (existing && !this.rowBelongsToBot(existing, botSessionId, botId)) {
                throw new Error('Trigger belongs to another Bot');
              }
              if (existing) {
                this.connection.withImmediate(() => {
                  this.connection.raw
                    .prepare(
                      `UPDATE bot_triggers
                   SET bot_id = COALESCE(?, bot_id), bot_session_id = ?, policy_json = ?, updated_at = ?
                   WHERE id = ?`
                    )
                    .run(botId, botSessionId, JSON.stringify(action.policy), now, id);
                });
              } else if (action.scheduleId) {
                const schedRow: StoredTriggerRow = {
                  id,
                  bot_id: botId,
                  bot_session_id: botSessionId,
                  context_session_id: null,
                  context_turn_count: 0,
                  context_created_at: 0,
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
                this.connection.withImmediate(() => {
                  this.connection.raw
                    .prepare(
                      `INSERT INTO bot_triggers (
                    id, bot_id, bot_session_id, context_session_id, context_turn_count, context_created_at,
                    owner_user_id, plugin_id, schedule_id, title,
                    enabled, config_json, instruction, policy_json, cursor_json,
                    pending_events_json, coalesce_due_at, next_poll_at, last_check_at,
                    last_triggered_at, last_error, created_at, updated_at
                  ) VALUES (
                    @id, @bot_id, @bot_session_id, @context_session_id, @context_turn_count, @context_created_at,
                    @owner_user_id, @plugin_id, @schedule_id, @title,
                    @enabled, @config_json, @instruction, @policy_json, @cursor_json,
                    @pending_events_json, @coalesce_due_at, @next_poll_at, @last_check_at,
                    @last_triggered_at, @last_error, @created_at, @updated_at
                  )`
                    )
                    .run(schedRow);
                });
              } else {
                throw new Error('Trigger not found');
              }
              const updated = this.getRow(id)!;
              await this.syncTriggerDoc(updated);
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId: id,
              };
            }

            case 'run_now': {
              const existing = this.getRow(action.triggerId);
              if (!existing || !this.rowBelongsToBot(existing, botSessionId, botId)) {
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
                ...(refreshed?.last_check_at !== null && refreshed?.last_check_at !== undefined
                  ? { lastCheckAtByTriggerId: { [existing.id]: refreshed.last_check_at } }
                  : {}),
              };
            }

            case 'ingest_events': {
              const existing = this.getRow(action.triggerId);
              if (!existing || !this.rowBelongsToBot(existing, botSessionId, botId)) {
                throw new Error('Trigger not found');
              }
              const matchedCount = await this.ingestEvents(action.triggerId, action.events, {
                immediateFlush: action.immediateFlush ?? true,
              });
              return {
                type: 'session/bot-triggers_response',
                sessionId: botSessionId,
                ok: true,
                triggerId: existing.id,
                matchedCount,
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
            error: error instanceof Error ? error.message : String(error),
          };
        }
      })()
    );
  }

  private async readConnectorStatuses(botSessionId: SessionId): Promise<BotConnectorStatusSummary> {
    const hints = await this.collectWorkspaceHints(botSessionId);
    const ctx = this.hostContext(botSessionId);
    const plugins: Partial<Record<ConnectorPluginId, ConnectorPluginStatus>> = {
      schedule: { status: 'builtin' },
    };
    for (const plugin of this.registry.list()) {
      try {
        plugins[plugin.pluginId] = await plugin.checkAuth(ctx, hints);
      } catch {
        plugins[plugin.pluginId] = { status: 'needs_auth' };
      }
    }
    return { plugins };
  }

  private scheduleNextTick(delayMs?: number): void {
    if (this.lifecycle !== 'running') return;
    if (this.runningPass) {
      if (delayMs !== undefined && delayMs < TICK_MIN_SLEEP_MS) {
        this.dirty = true;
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
    if (this.timer && this.nextTickAt !== null && this.nextTickAt <= targetAt) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextTickAt = targetAt;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.nextTickAt = null;
      this.trackInflight(
        this.runPass().catch((error) => {
          this.deps.logger.debug(
            `[bot-triggers] Scheduled pass failed: ${error instanceof Error ? error.message : String(error)}`
          );
        })
      );
    }, clampedDelay);
    this.timer.unref?.();
  }

  async runPass(): Promise<void> {
    if (this.isDisposingOrDisposed) return;
    if (this.runningPass) {
      this.dirty = true;
      return;
    }
    this.runningPass = true;
    await this.trackInflight(
      (async () => {
        try {
          for (let pass = 0; pass < 2; pass += 1) {
            this.dirty = false;
            const now = this.now();
            const duePolls = this.connection.raw
              .prepare(
                `SELECT * FROM bot_triggers WHERE enabled = 1 AND next_poll_at > 0 AND next_poll_at <= ? ORDER BY next_poll_at ASC LIMIT 16`
              )
              .all(now) as StoredTriggerRow[];

            for (const row of duePolls) {
              if (this.isDisposingOrDisposed) return;
              try {
                await this.evaluateTriggerRow(row, { immediateFlush: false });
              } catch (error) {
                this.deps.logger.debug(
                  `[bot-triggers] Poll pass failed for ${row.id}: ${error instanceof Error ? error.message : String(error)}`
                );
              }
            }

            if (this.isDisposingOrDisposed) return;
            const flushTime = this.now();
            const dueBatches = this.connection.raw
              .prepare(
                `SELECT * FROM bot_triggers WHERE enabled = 1 AND coalesce_due_at > 0 AND coalesce_due_at <= ? ORDER BY coalesce_due_at ASC LIMIT 16`
              )
              .all(flushTime) as StoredTriggerRow[];

            for (const row of dueBatches) {
              if (this.isDisposingOrDisposed) return;
              try {
                await this.flushPendingBatch(row);
              } catch (error) {
                this.deps.logger.debug(
                  `[bot-triggers] Flush pass failed for ${row.id}: ${error instanceof Error ? error.message : String(error)}`
                );
              }
            }

            if (!this.dirty || this.isDisposingOrDisposed) break;
          }
        } finally {
          const remainingDirty = this.dirty;
          this.runningPass = false;
          this.dirty = false;
          if (this.lifecycle === 'running') {
            this.scheduleNextTick(remainingDirty ? 250 : undefined);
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
    const runtime = this.registry.get(config.pluginId);
    if (!runtime) return 0;

    // Pure push plugins flush any pending batch on `run_now` instead of polling.
    if (!runtime.pollDelta) {
      const pending = parsePendingEvents(row.pending_events_json);
      if (options.immediateFlush && pending.length > 0) {
        await this.flushPendingBatch(row);
        return pending.length;
      }
      return 0;
    }

    const now = this.now();
    const backoffPollMs = runtime.getPollIntervalMs?.(config) ?? DEFAULT_POLL_INTERVAL_MS;
    const prevCursor = parseCursorJson(row.cursor_json, this.deps.logger, row.id);

    try {
      const { events, nextCursor, retryAfterMs, partialError } = await runtime.pollDelta(
        this.hostContext(row.bot_session_id as SessionId),
        config,
        prevCursor,
        now,
        options.forceManual ? { forceManual: true } : undefined
      );
      if (this.isDisposingOrDisposed) return 0;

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
      if (refreshed) {
        if (flushImmediately && bounded.length > 0) {
          await this.flushPendingBatch(refreshed);
        } else if (errorChanged) {
          // Only project back to Workspace Flock when durable error state actually changed.
          await this.syncTriggerDoc(refreshed);
        }
      }
      return events.length;
    } catch (error) {
      if (this.isDisposingOrDisposed) return 0;
      const errMsg = (error instanceof Error ? error.message : String(error)).slice(0, 500);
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
      if (errorChanged) {
        const refreshed = this.getRow(row.id);
        if (refreshed) await this.syncTriggerDoc(refreshed);
      }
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
      await this.archiveContextSession(ctxRow.context_session_id as SessionId);
    }
  }

  /**
   * Resolves or creates a dedicated hidden background Bot session (`contextKind: 'trigger'`)
   * for `(row, subjectKey)`, keeping external trigger execution isolated from the user's primary
   * Bot chat.
   *
   * - Ephemeral plugins (e.g. `schedule`) always get a fresh one-shot session archived on settle.
   * - Stateful plugins (e.g. `github`, `webhook`) reuse one context per `subjectKey` (so different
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
      let existingCtx = this.getTriggerContextRow(row.id, subjectKey);
      if (!existingCtx && isDefaultSubject && row.context_session_id) {
        existingCtx = {
          trigger_id: row.id,
          subject_key: subjectKey,
          context_session_id: row.context_session_id,
          turn_count: row.context_turn_count,
          created_at: row.context_created_at,
          last_used_at: row.updated_at || now,
        };
      }

      if (existingCtx) {
        const existingContextId = existingCtx.context_session_id as SessionId;
        const existingRecord = await this.deps.manager.repo
          .getDocMeta(getSessionRoomId(existingContextId))
          .catch(() => undefined);
        const existingMeta = existingRecord?.meta as SessionMeta | undefined;
        if (
          existingRecord &&
          existingMeta &&
          !isLoroRepoDocDeleted(existingRecord) &&
          !existingMeta.isArchived
        ) {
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
              if (isDefaultSubject && row.context_created_at <= 0) {
                this.connection.raw
                  .prepare(`UPDATE bot_triggers SET context_created_at = ? WHERE id = ?`)
                  .run(effectiveCreatedAt, row.id);
              }
            });
            return { sessionId: existingContextId, meta: existingMeta };
          }
          await this.archiveContextSession(existingContextId);
        }
      }
    }

    const contextSessionId = randomUUID() as SessionId;
    const contextTitle = ephemeral || isDefaultSubject ? row.title : `${row.title} · ${subjectKey}`;
    const contextMeta: SessionMeta = {
      id: contextSessionId,
      machineId: this.deps.machineId,
      createdAt: new Date(now).toISOString(),
      userId: row.owner_user_id || primaryMeta.userId,
      status: SessionStatusFactory.idle(),
      isArchived: false,
      title: contextTitle.slice(0, 140),
      titleSource: 'user',
      cliType: primaryMeta.cliType,
      agentType: primaryMeta.agentType,
      ...(primaryMeta.agentConfigId ? { agentConfigId: primaryMeta.agentConfigId } : {}),
      ...(primaryMeta.historyBackend ? { historyBackend: primaryMeta.historyBackend } : {}),
      ...(primaryMeta.project ? { project: primaryMeta.project } : {}),
      ...(primaryMeta.repoFullName ? { repoFullName: primaryMeta.repoFullName } : {}),
      ...(primaryMeta.baseBranch ? { baseBranch: primaryMeta.baseBranch } : {}),
      unreadMessageAt: null,
      bot: createSessionBotMarker({
        ...(botId ? { botId } : {}),
        contextKind: 'trigger',
        contextKey,
      }),
    };

    await this.deps.manager.repo.upsertDocMeta(getSessionRoomId(contextSessionId), contextMeta);
    await this.deps.manager.getOrCreateSessionDoc(contextSessionId);

    if (!ephemeral) {
      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(
            `INSERT OR REPLACE INTO bot_trigger_contexts (
               trigger_id, subject_key, context_session_id, turn_count, created_at, last_used_at
             ) VALUES (?, ?, ?, 0, ?, ?)`
          )
          .run(row.id, subjectKey, contextSessionId, now, now);
        if (isDefaultSubject) {
          this.connection.raw
            .prepare(
              `UPDATE bot_triggers
               SET context_session_id = ?, context_turn_count = 0, context_created_at = ?, updated_at = ?
               WHERE id = ?`
            )
            .run(contextSessionId, now, now, row.id);
        }
      });
      await this.pruneExcessIdleContexts(row.id, subjectKey);
    }

    return { sessionId: contextSessionId, meta: contextMeta };
  }

  private async pruneSettledTriggerWorkItems(
    botId: BotId | null,
    primarySessionId: SessionId
  ): Promise<void> {
    try {
      if (botId) {
        await pruneCompletedTriggerWorkItemsInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          botId,
          this.triggerWorkItemRetentionLimit
        );
        return;
      }
      const primaryDoc = await this.deps.manager.getOrCreateSessionDoc(primarySessionId);
      const existing = normalizeBotWorkItemsMap((await primaryDoc.getDocState())?.workItems);
      const toDelete = selectPrunableTriggerWorkItemIds(
        existing,
        this.triggerWorkItemRetentionLimit
      );
      for (const workItemId of toDelete) {
        primaryDoc.deleteBotWorkItem(workItemId);
      }
    } catch (error) {
      this.deps.logger.debug(
        `[bot-triggers] Failed to prune settled trigger WorkItems: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async upsertTriggerWorkItem(args: {
    botId: BotId | null;
    primarySessionId: SessionId;
    workItemId: string;
    updater: (existing: BotWorkItemDoc | undefined) => BotWorkItemDoc;
  }): Promise<void> {
    try {
      if (args.botId) {
        await upsertBotWorkItemInRepo(
          this.deps.manager.repo,
          this.deps.workspaceId,
          args.botId,
          args.workItemId,
          args.updater
        );
        return;
      }
      const primaryDoc = await this.deps.manager.getOrCreateSessionDoc(args.primarySessionId);
      primaryDoc.upsertBotWorkItem(args.workItemId, args.updater);
    } catch (error) {
      this.deps.logger.debug(
        `[bot-triggers] Failed to upsert trigger WorkItem ${args.workItemId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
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

    let primarySessionId = row.bot_session_id as SessionId;
    const botId = (row.bot_id as BotId | null) ?? null;
    if (botId) {
      const bot = await readWorkspaceBotByIdFromRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        botId
      );
      if (!bot || bot.isArchived) {
        const now = this.now();
        this.connection.withImmediate(() => {
          this.connection.raw
            .prepare(
              `UPDATE bot_triggers
               SET enabled = 0, next_poll_at = 0, coalesce_due_at = 0, last_error = 'Bot archived or unavailable', updated_at = ?
               WHERE id = ?`
            )
            .run(now, row.id);
        });
        const disabled = this.getRow(row.id);
        if (disabled) await this.syncTriggerDoc(disabled);
        return;
      }
      primarySessionId = bot.activeSessionId;
      if (primarySessionId !== row.bot_session_id) {
        this.connection.withImmediate(() => {
          this.connection.raw
            .prepare(`UPDATE bot_triggers SET bot_session_id = ? WHERE id = ?`)
            .run(primarySessionId, row.id);
        });
      }
    }

    const primaryRecord = await this.deps.manager.repo.getDocMeta(
      getSessionRoomId(primarySessionId)
    );
    const primaryMeta = primaryRecord?.meta as SessionMeta | undefined;

    if (
      !primaryRecord ||
      !primaryMeta ||
      isLoroRepoDocDeleted(primaryRecord) ||
      primaryMeta.isArchived
    ) {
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
      const disabled = this.getRow(row.id);
      if (disabled) await this.syncTriggerDoc(disabled);
      return;
    }

    if (primaryMeta.collaborationStopped) {
      this.connection.withImmediate(() => {
        this.connection.raw
          .prepare(`UPDATE bot_triggers SET coalesce_due_at = ? WHERE id = ?`)
          .run(this.now() + 15_000, row.id);
      });
      return;
    }

    const cliType = primaryMeta.cliType;
    const agentType = primaryMeta.agentType;
    if (!cliType || !agentType) {
      throw new Error('Bot session runtime configuration unavailable');
    }

    const effectiveBotId = botId ?? (await this.resolveBotIdForSession(primarySessionId));
    const policy = parsePolicy(row.policy_json);
    const config = parseTriggerConfig(row.config_json, this.deps.logger, row.id);
    const summary = config ? formatConnectorTriggerSummary(config) : undefined;
    const pluginId = row.plugin_id as ConnectorPluginId;
    const runtime = this.registry.get(pluginId);
    const ephemeral = Boolean(runtime?.ephemeralContext);

    // Partition pending events by subjectKey so distinct subjects (e.g. PR #101 vs PR #102)
    // run in parallel isolated contexts while follow-ups on the same subject share history.
    const groupedBySubject = new Map<string, NormalizedTriggerEvent[]>();
    for (const ev of pending) {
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

    const primaryDoc = await this.deps.manager.getOrCreateSessionDoc(primarySessionId);
    const primaryBackend = await createSessionBackend(primaryDoc, primaryMeta);
    const historyCount = await primaryBackend.readHistoryCount();
    const startIdx = Math.max(0, historyCount - 12);
    const recentRows = await primaryBackend.readHistoryDirectory(startIdx, historyCount);
    const defaults = resolveTurnDispatchDefaultsFromHistory(
      recentRows.flatMap((entry) =>
        entry.scalars?.role === 'user'
          ? [
              {
                role: 'user' as const,
                inputConfig: normalizeSessionTurnInputConfig(entry.inputConfig),
              },
            ]
          : []
      ),
      primaryMeta
    );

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

      const acpSessionConfig = {
        ...normalizeSessionTurnInputConfig(defaults),
        prompt,
        inputBlocks: [{ type: 'text' as const, text: prompt }],
        cliType,
        agentType,
        ...(contextMeta.acpSessionId ? { resume: contextMeta.acpSessionId } : {}),
      };

      const e2eeIntent = this.deps.manager.isEncryptedWorkspace()
        ? await this.deps.manager.signMachineInput({
            sessionId: contextSessionId,
            targetMachineId: this.deps.machineId,
            userTurnId,
            inputConfig: acpSessionConfig,
          })
        : undefined;
      if (this.deps.manager.isEncryptedWorkspace() && !e2eeIntent) {
        throw new Error('E2EE_EXECUTION_INTENT_UNAVAILABLE');
      }

      await this.upsertTriggerWorkItem({
        botId: effectiveBotId,
        primarySessionId,
        workItemId,
        updater: (existing) => ({
          id: workItemId,
          ...(existing?.taskNumber !== undefined ? { taskNumber: existing.taskNumber } : {}),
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

      let contextDoc: SessionDocument;
      try {
        contextDoc = await this.deps.manager.getOrCreateSessionDoc(contextSessionId);
        await contextDoc.pushMessageQueue({
          task: prompt,
          userId: row.owner_user_id,
          userTurnId,
          operationId: `trigger:${row.id}:${userTurnId}`,
          timestamp: new Date(now).toISOString(),
          isEditing: false,
          editingStartedAt: undefined,
          project: contextMeta.project,
          acpSessionConfig,
          e2eeIntent,
        });
      } catch (error) {
        if (this.connection.raw.open) {
          try {
            this.connection.withImmediate(() => {
              this.connection.raw
                .prepare(`DELETE FROM bot_trigger_turns WHERE user_turn_id = ?`)
                .run(userTurnId);
            });
          } catch (cleanupError) {
            this.deps.logger.debug(
              `[bot-triggers] Failed to remove staged turn ${userTurnId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
            );
          }
        }
        throw error;
      }

      const dispatchedDedupKeys = new Set(events.map((ev) => ev.dedupKey));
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
                 context_turn_count = CASE WHEN ? = 1 THEN context_turn_count + 1 ELSE context_turn_count END,
                 last_triggered_at = ?,
                 last_error = NULL,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(
            JSON.stringify(remainingPending),
            nextCoalesceDue,
            !ephemeral && subjectKey === DEFAULT_SUBJECT_KEY ? 1 : 0,
            now,
            now,
            row.id
          );
      });

      await this.signalQueue(contextDoc);
      this.deps.enqueueSessionCheck?.(contextSessionId);
    }

    const refreshed = this.getRow(row.id);
    if (refreshed) await this.syncTriggerDoc(refreshed);
  }

  /**
   * Settles a completed background trigger run:
   * 1. Updates the Bot WorkItem in Workspace Flock (`done` / `review` / `blocked`).
   * 2. Posts a compact 1-line collapsible `bot_trigger_receipt` into the Bot's active primary chat
   *    (plus inline decision card & `pendingDecisionAt` escalation when human decision is needed).
   */
  async handleTurnOutcome(input: BotTriggerTurnOutcomeInput): Promise<boolean> {
    if (this.isDisposingOrDisposed) return false;
    return await this.trackInflight(
      (async () => {
        const settledChannel = await this.connectionRuntime.handleTurnOutcome(input);
        if (this.isDisposingOrDisposed) return settledChannel;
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
            const bot = await readWorkspaceBotByIdFromRepo(
              this.deps.manager.repo,
              this.deps.workspaceId,
              botId
            );
            if (bot && !bot.isArchived) {
              primarySessionId = bot.activeSessionId;
            }
          }

          const extracted = await this.extractAssistantOutcome(
            contextSessionId,
            input.assistantTurnId ?? `assistant:${input.turnId}`
          );

          const isFailure = input.outcomeKind === 'failed' || input.outcomeKind === 'unknown';
          const hasDecision =
            !isFailure && Boolean(extracted.card || extracted.hasStandaloneActions);
          const outcome: BotTriggerReceiptMeta['outcome'] = isFailure
            ? 'failed'
            : hasDecision
              ? 'needs_decision'
              : 'completed';

          const triggerTitle = turnRow.trigger_title || 'Trigger';
          const pluginId = (turnRow.plugin_id as ConnectorPluginId | null) ?? 'webhook';
          const workItemId =
            turnRow.work_item_id || `trg_${turnRow.trigger_id}_${turnRow.user_turn_id.slice(0, 8)}`;
          const externalRefs = parseExternalRefs(turnRow.external_refs_json);

          const summary = isFailure
            ? extractSingleLineSummary(
                input.errorMessage || extracted.body || `${triggerTitle} failed while running.`
              )
            : extractSingleLineSummary(
                extracted.card?.title ||
                  extracted.body ||
                  `${triggerTitle} processed ${turnRow.event_count} event(s).`
              );

          const detailMarkdown = extracted.body?.trim() || undefined;
          const nextStage =
            isFailure || hasDecision
              ? 'blocked'
              : turnRow.dispatched_children > 0
                ? 'review'
                : 'done';
          const pendingAction = isFailure
            ? 'Trigger run failed — inspect details'
            : hasDecision
              ? (extracted.card?.title || summary).slice(0, 180)
              : undefined;

          await this.upsertTriggerWorkItem({
            botId,
            primarySessionId,
            workItemId,
            updater: (existing) => ({
              id: workItemId,
              ...(existing?.taskNumber !== undefined ? { taskNumber: existing.taskNumber } : {}),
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
          await this.pruneSettledTriggerWorkItems(botId, primarySessionId);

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
            ...(extracted.card ? { card: extracted.card } : {}),
            ...(externalRefs.length > 0 ? { externalRefs } : {}),
            createdAt: now,
          };

          await this.postPrimaryChatReceipt({
            primarySessionId,
            botId,
            receiptMeta,
            escalateNeedsYou: outcome === 'needs_decision' || outcome === 'failed',
            now,
          });

          // Deterministically forward settled trigger summaries to owner-configured channel targets
          // (e.g. Feishu group or owner DM) without waking the primary chat or letting untrusted
          // trigger inputs pick arbitrary external destinations.
          const liveTriggerRow = this.getRow(turnRow.trigger_id);
          const effectivePolicy = parsePolicy(liveTriggerRow?.policy_json ?? turnRow.policy_json);
          const deliveryTargets = effectivePolicy.deliveryTargets ?? [];
          if (!isFailure && deliveryTargets.length > 0) {
            const deliveryText = formatTriggerChannelDeliveryText({
              triggerTitle,
              summary,
              detailMarkdown,
              externalRefs,
            });
            const deliveryCard = buildTriggerChannelDeliveryCard({
              pluginId,
              triggerTitle,
              outcome,
              eventCount: turnRow.event_count,
              summary,
              detailMarkdown,
              card: extracted.card,
              externalRefs,
            });
            if (deliveryText) {
              for (const target of deliveryTargets) {
                const targetKey =
                  target.kind === 'connection_chat'
                    ? `${target.connectionId}:chat:${target.chatId}`
                    : `${target.connectionId}:owner_dm`;
                await this.connectionRuntime
                  .deliverProactiveMessage({
                    botSessionId: primarySessionId,
                    botId,
                    target,
                    text: deliveryText,
                    ...(deliveryCard ? { card: deliveryCard } : {}),
                    idempotencyKey: `trg-out:${turnRow.trigger_id}:${turnRow.user_turn_id}:${targetKey}`,
                  })
                  .catch(() => {});
              }
            }
          }

          if (turnRow.ephemeral_context === 1) {
            await this.archiveContextSession(contextSessionId);
          }

          // If this trigger has deferred subjects waiting on the concurrency cap, release them now.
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

  private async extractAssistantOutcome(
    contextSessionId: SessionId,
    assistantTurnId: string
  ): Promise<{
    body: string;
    card?: BotProactiveCardSpec;
    actions?: BotActionSpec[];
    hasStandaloneActions: boolean;
    botMessages: Array<{
      id: string;
      body: string;
      card?: BotProactiveCardSpec;
      actions?: BotActionSpec[];
    }>;
    dispatchedWork: boolean;
  }> {
    try {
      const record = await this.deps.manager.repo.getDocMeta(getSessionRoomId(contextSessionId));
      const meta = record?.meta as SessionMeta | undefined;
      const doc = await this.deps.manager.getOrCreateSessionDoc(contextSessionId);
      const backend = await createSessionBackend(doc, meta);
      const read = await backend.readTurn(assistantTurnId);
      if (read.state !== 'ready') {
        return { body: '', hasStandaloneActions: false, botMessages: [], dispatchedWork: false };
      }

      const botBodies: string[] = [];
      const botMessages: Array<{
        id: string;
        body: string;
        card?: BotProactiveCardSpec;
        actions?: BotActionSpec[];
      }> = [];
      const fallbackTexts: string[] = [];
      let card: BotProactiveCardSpec | undefined;
      let standaloneActions: BotActionSpec[] | undefined;
      let hasStandaloneActions = false;
      let dispatchedWork = false;

      for (const item of read.turn.items ?? []) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        if (rec.type === 'bot_message') {
          const itemId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : '';
          const itemBody = typeof rec.body === 'string' ? rec.body.trim() : '';
          if (itemBody) {
            botBodies.push(itemBody);
          }
          let itemCard: BotProactiveCardSpec | undefined;
          if (rec.card && typeof rec.card === 'object') {
            const candidateCard = rec.card as BotProactiveCardSpec;
            itemCard = candidateCard;
            if (Array.isArray(candidateCard.actions) && candidateCard.actions.length > 0) {
              card = candidateCard;
            }
          }
          let itemActions: BotActionSpec[] | undefined;
          if (Array.isArray(rec.actions) && rec.actions.length > 0) {
            itemActions = rec.actions as BotActionSpec[];
            standaloneActions = itemActions;
            hasStandaloneActions = true;
          }
          if (itemId && (itemBody || itemCard || itemActions?.length)) {
            botMessages.push({
              id: itemId,
              body: itemBody,
              ...(itemCard ? { card: itemCard } : {}),
              ...(itemActions?.length ? { actions: itemActions } : {}),
            });
          }
        } else if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
          fallbackTexts.push(rec.text.trim());
        } else if (rec.type === 'tool_call' && rec.status !== 'failed') {
          const toolName = typeof rec.toolName === 'string' ? rec.toolName : '';
          const title = typeof rec.title === 'string' ? rec.title : '';
          if (
            toolName.includes('lody_session_create') ||
            toolName.includes('lody_session_chat') ||
            title.includes('lody_session_create') ||
            title.includes('lody_session_chat')
          ) {
            dispatchedWork = true;
          }
        }
      }

      return {
        body: botBodies.length > 0 ? botBodies.join('\n\n') : fallbackTexts.join('\n\n'),
        ...(card ? { card } : {}),
        ...(standaloneActions?.length ? { actions: standaloneActions } : {}),
        hasStandaloneActions,
        botMessages,
        dispatchedWork,
      };
    } catch {
      return { body: '', hasStandaloneActions: false, botMessages: [], dispatchedWork: false };
    }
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
      const record = await this.deps.manager.repo.getDocMeta(
        getSessionRoomId(args.primarySessionId)
      );
      const primaryMeta = record?.meta as SessionMeta | undefined;
      if (!record || !primaryMeta || isLoroRepoDocDeleted(record) || primaryMeta.isArchived) {
        return;
      }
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
        const decisionTitle = (
          args.receiptMeta.card?.title?.trim() ||
          args.receiptMeta.summary ||
          args.receiptMeta.triggerTitle
        )
          .slice(0, 80)
          .trim();
        const resolvedBotId = args.botId ?? primaryMeta.bot?.botId;
        await this.deps.manager.repo.upsertDocMeta(getSessionRoomId(args.primarySessionId), {
          bot: patchSessionBotMarker(primaryMeta.bot, {
            ...(resolvedBotId ? { botId: resolvedBotId } : {}),
            pendingDecisionAt: args.now,
            ...(decisionTitle ? { pendingDecisionTitle: decisionTitle } : {}),
          }),
        });
      }
      await this.deps.manager.repo.flush();
    } catch (error) {
      this.deps.logger.debug(
        `[bot-triggers] Failed to post primary chat receipt for ${args.receiptMeta.triggerId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async signalQueue(doc: SessionDocument): Promise<void> {
    if (doc.handle) {
      await doc.signalMessageQueue();
    }
  }

  async assertDelegationAllowed(args: {
    sessionId: SessionId;
    sourceTurnId: string | undefined;
    requestedCount: number;
    requestedRoleIds?: readonly string[];
    requireRoleWhenAllowlisted?: boolean;
  }): Promise<void> {
    const {
      sessionId,
      sourceTurnId,
      requestedCount,
      requestedRoleIds = [],
      requireRoleWhenAllowlisted = true,
    } = args;
    if (!sourceTurnId) return;
    if (this.isDisposingOrDisposed) {
      throw new Error('Bot trigger service is disposed');
    }

    await this.trackInflight(
      (async () => {
        const record = await this.deps.manager.repo.getDocMeta(getSessionRoomId(sessionId));
        const meta = record?.meta as SessionMeta | undefined;
        if (!meta || !isBotSession(meta)) return;
        if (this.isDisposingOrDisposed) {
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
          if (this.isDisposingOrDisposed) {
            throw new Error('Bot trigger service is disposed');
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
          let triggerIdForPrompt: string | undefined;
          if (turnPolicyRow) {
            policy = parsePolicy(turnPolicyRow.policy_json);
            triggerIdForPrompt = turnPolicyRow.trigger_id;
          } else if (fallbackTriggerId) {
            triggerIdForPrompt = fallbackTriggerId;
            const schedPolicyRow = this.getRow(fallbackTriggerId);
            policy = schedPolicyRow
              ? parsePolicy(schedPolicyRow.policy_json)
              : { mode: 'summarize_and_notify', maxChildrenPerRun: 2 };
          }

          if (!policy) return;

          if (policy.mode === 'summarize_and_notify') {
            const upgradeHint = triggerIdForPrompt
              ? ` Attach a card with { kind: "bot_prompt", prompt: "..." } to handle once, or { kind: "client_command", command: "trigger.grant_delegate", params: { triggerId: "${triggerIdForPrompt}", prompt: "..." } } so the user can allow automatic child creation next time.`
              : '';
            throw new Error(
              `TRIGGER_NOTIFY_ONLY: This trigger is configured for Notify-Only (summarize_and_notify) and cannot create or message child conversations automatically. Send a concise summary to the user via lody_bot_send_message instead.${upgradeHint}`
            );
          }

          if (
            requireRoleWhenAllowlisted &&
            policy.allowedRoleIds &&
            policy.allowedRoleIds.length > 0
          ) {
            if (requestedRoleIds.length < requestedCount) {
              throw new Error(
                `TRIGGER_ROLE_NOT_ALLOWED: This trigger restricts child creation to Role IDs (${policy.allowedRoleIds.join(', ')}); pass agentRoleId explicitly.`
              );
            }
            const allowed = new Set(policy.allowedRoleIds);
            for (const roleId of requestedRoleIds) {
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
                triggerIdForPrompt ?? 'schedule',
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
