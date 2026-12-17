import { randomInt, randomUUID } from 'node:crypto';
import {
  BotActionIntentSchema,
  BotConnectionConfigSchema,
  SessionStatusFactory,
  createSessionBotMarker,
  formatBotChannelMessagePrompt,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  maskExternalId,
  normalizeSessionTurnInputConfig,
  type BotActionSpec,
  type BotChannelContextSummary,
  type BotConnectionConfig,
  type BotConnectionDoc,
  type BotConnectionGroupSummary,
  type BotConnectionIdentityBinding,
  type BotConnectionPendingPairing,
  type BotConnectionRuntimeStatus,
  type BotId,
  type BotProactiveCardSpec,
  type BotTriggerDeliveryTarget,
  type BotWorkItemDoc,
  type ConnectorPluginId,
  type ExternalConversationMessage,
  type MachineId,
  type SessionBotTriggersResponse,
  type SessionId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import {
  deleteBotConnectionInRepo,
  readWorkspaceBotByIdFromRepo,
  upsertBotWorkItemInRepo,
  writeBotConnectionInRepo,
} from '@/bot/bot-catalog';
import { resolveTurnDispatchDefaultsFromHistory } from '@/commands/session';
import type { LoroDocumentManager, SessionDocument } from '@/lib/loro/doc';
import type { OrchestrationConnection } from '@/orchestration/platform/database';
import { createSessionBackend } from '@/session/session-backend';
import type { Logger } from '@/utils/logger';
import type { ConnectorPluginRegistry } from './registry';
import type { ConnectorSecretStore } from './secret-store';
import type {
  ConnectorConnectionHandle,
  ConnectorHostContext,
  ConnectorInput,
  ConnectorOutboundCallbackButton,
  ConnectorOutboundCardTone,
  ConnectorOutboundRichCard,
  ExternalCardActionEvent,
  ExternalCardActionResponse,
} from './types';

const PAIRING_TTL_MS = 10 * 60_000;
const MAX_PAIRINGS_PER_CONNECTION = 50;
const CARD_ACTIONS_RETENTION_PER_CONNECTION = 500;
const DELIVERIES_RETENTION_PER_CONNECTION = 2_000;
const PAIRING_MAX_ATTEMPTS = 5;
const SEEN_EVENTS_RETENTION_PER_CONNECTION = 2_000;

type LifecycleState = 'idle' | 'running' | 'disposing' | 'disposed';

type StoredConnectionRow = {
  id: string;
  bot_id: string | null;
  bot_session_id: string;
  owner_user_id: string;
  plugin_id: string;
  title: string;
  enabled: number;
  config_json: string;
  remote_bot_name: string | null;
  remote_bot_id: string | null;
  last_connected_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

type StoredIdentityRow = {
  connection_id: string;
  tenant_key: string;
  external_user_id: string;
  plugin_id: string;
  lody_user_id: string;
  display_name: string | null;
  dm_chat_id: string | null;
  bound_at: number;
};

type StoredPairingRow = {
  pairing_id: string;
  connection_id: string;
  plugin_id: string;
  tenant_key: string;
  external_user_id: string;
  chat_id: string;
  code: string;
  attempts: number;
  expires_at: number;
  created_at: number;
};

type StoredGroupRow = {
  connection_id: string;
  chat_id: string;
  tenant_key: string;
  title: string | null;
  last_seen_at: number;
};

type StoredChannelContextRow = {
  connection_id: string;
  conversation_key: string;
  context_session_id: string;
  bot_id: string | null;
  primary_session_id: string;
  plugin_id: string;
  tenant_key: string;
  chat_id: string;
  chat_type: 'p2p' | 'group';
  thread_id: string | null;
  external_user_id: string;
  title: string;
  last_inbound_message_id: string | null;
  last_inbound_user_turn_id: string | null;
  work_item_id: string | null;
  turn_count: number;
  created_at: number;
  last_used_at: number;
};

export interface ChannelTurnOutcomeInput {
  readonly sessionId: SessionId;
  readonly turnId: string;
  readonly assistantTurnId?: string;
  readonly originTurnIds?: readonly string[];
  readonly outcomeKind: 'succeeded' | 'failed' | 'cancelled' | 'unknown';
  readonly errorMessage?: string;
}

type StoredCardActionRow = {
  token: string;
  card_group_id: string;
  connection_id: string;
  context_session_id: string;
  chat_id: string;
  chat_type: string;
  anchor_message_id: string | null;
  action_id: string;
  label: string;
  intent_json: string;
  card_json: string;
  resolved_at: number | null;
  resolved_by_external_user_id: string | null;
  resolved_action_label: string | null;
  created_at: number;
};

export interface ExtractedBotMessage {
  readonly id: string;
  readonly body: string;
  readonly card?: BotProactiveCardSpec;
  readonly actions?: readonly BotActionSpec[];
}

export interface ExtractedAssistantReply {
  readonly body: string;
  readonly card?: BotProactiveCardSpec;
  readonly actions?: readonly BotActionSpec[];
  readonly hasStandaloneActions: boolean;
  /** Individual `bot_message` bubbles emitted in this turn (used to skip bubbles already sent live mid-turn). */
  readonly botMessages?: readonly ExtractedBotMessage[];
  /** True when the turn invoked `lody_session_create` or `lody_session_chat`. */
  readonly dispatchedWork?: boolean;
}

export interface BotConnectionRuntimeDeps {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly connection: OrchestrationConnection;
  readonly registry: ConnectorPluginRegistry;
  readonly secretStore: ConnectorSecretStore;
  readonly now: () => number;
  readonly hostContext: (anchorSessionId?: SessionId) => ConnectorHostContext;
  readonly resolveBotIdForSession: (sessionId: SessionId) => Promise<BotId | null>;
  readonly extractAssistantOutcome: (
    contextSessionId: SessionId,
    assistantTurnId: string
  ) => Promise<ExtractedAssistantReply>;
  readonly signalQueue: (doc: SessionDocument) => Promise<void>;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
  readonly onConnectionTriggerEvents?: (
    connectionId: string,
    pluginId: ConnectorPluginId,
    input: Extract<ConnectorInput, { kind: 'event' }>
  ) => Promise<void>;
}

function summarizeLine(raw: string, maxChars = 180): string {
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

function buildOutboundBaseCardFromBotSpec(
  body: string,
  card?: BotProactiveCardSpec,
  actions?: readonly BotActionSpec[]
): { baseCard: ConnectorOutboundRichCard; actions: readonly BotActionSpec[] } | undefined {
  const effectiveActions = card?.actions?.length ? card.actions : (actions ?? []);
  if (!card && effectiveActions.length === 0) return undefined;
  const parts: string[] = [];
  if (body.trim()) {
    parts.push(body.trim());
  }
  if (card?.summary?.trim() && !body.includes(card.summary.trim())) {
    parts.push(card.summary.trim());
  }
  const markdown = parts.join('\n\n').trim() || card?.title?.trim() || '';
  if (!markdown) return undefined;
  const tone: ConnectorOutboundCardTone =
    card?.kind === 'decision' ? 'warning' : card?.kind === 'review_ready' ? 'success' : 'info';
  return {
    baseCard: {
      ...(card?.title?.trim() ? { title: card.title.trim() } : {}),
      tone,
      markdown,
    },
    actions: effectiveActions,
  };
}

function formatBotMessageText(body: string, card?: BotProactiveCardSpec): string {
  const parts: string[] = [];
  if (body.trim()) {
    parts.push(body.trim());
  }
  if (card) {
    const cardLines: string[] = [];
    if (card.title?.trim() && !body.includes(card.title.trim())) {
      cardLines.push(card.title.trim());
    }
    if (card.summary?.trim() && !body.includes(card.summary.trim())) {
      cardLines.push(card.summary.trim());
    }
    if (cardLines.length > 0) {
      parts.push(cardLines.join('\n'));
    }
  }
  return parts.join('\n\n').trim();
}

function formatOutboundReplyText(
  extracted: ExtractedAssistantReply,
  outcomeKind: ChannelTurnOutcomeInput['outcomeKind'],
  errorMessage?: string
): string {
  const isFailure = outcomeKind === 'failed' || outcomeKind === 'unknown';
  if (isFailure) {
    const detail = errorMessage?.trim() || extracted.body.trim();
    return detail ? `处理消息时遇到错误：${detail}` : '处理消息时遇到错误，请在 Lody 中查看详情。';
  }
  return formatBotMessageText(extracted.body, extracted.card);
}

/**
 * Manages first-class persistent Connector Connections (bidirectional IM channels and
 * shared external transports), owner identity pairing, deduplicated inbound routing into
 * dedicated `contextKind: 'channel'` Bot sessions, WorkItem projection, and idempotent
 * outbound delivery back to the origin IM channel on every settled turn (including
 * asynchronous Worker completion turns).
 */
export class BotConnectionRuntime {
  private readonly activeHandles = new Map<string, ConnectorConnectionHandle>();
  private readonly liveStatuses = new Map<string, BotConnectionRuntimeStatus>();
  private readonly upsertQueues = new Map<string, Promise<unknown>>();
  private readonly connectionLocks = new Map<string, Promise<void>>();
  private readonly inflight = new Set<Promise<unknown>>();
  private lifecycle: LifecycleState = 'idle';
  private disposePromise: Promise<void> | null = null;

  constructor(private readonly deps: BotConnectionRuntimeDeps) {
    this.deps.connection.raw.exec(`
      CREATE TABLE IF NOT EXISTS bot_connections (
        id TEXT PRIMARY KEY,
        bot_id TEXT,
        bot_session_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        title TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        config_json TEXT NOT NULL,
        remote_bot_name TEXT,
        remote_bot_id TEXT,
        last_connected_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bot_connections_bot
        ON bot_connections(bot_id);
      CREATE INDEX IF NOT EXISTS bot_connections_session
        ON bot_connections(bot_session_id);

      CREATE TABLE IF NOT EXISTS bot_connector_identities (
        connection_id TEXT NOT NULL,
        tenant_key TEXT NOT NULL DEFAULT '',
        external_user_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        lody_user_id TEXT NOT NULL,
        display_name TEXT,
        dm_chat_id TEXT,
        bound_at INTEGER NOT NULL,
        PRIMARY KEY (connection_id, tenant_key, external_user_id)
      );

      CREATE TABLE IF NOT EXISTS bot_connector_pairings (
        pairing_id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        tenant_key TEXT NOT NULL DEFAULT '',
        external_user_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        code TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bot_connector_pairings_conn
        ON bot_connector_pairings(connection_id, expires_at);

      CREATE TABLE IF NOT EXISTS bot_connector_seen_events (
        connection_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (connection_id, event_key)
      );
      CREATE INDEX IF NOT EXISTS bot_connector_seen_events_at
        ON bot_connector_seen_events(connection_id, seen_at);

      CREATE TABLE IF NOT EXISTS bot_channel_contexts (
        connection_id TEXT NOT NULL,
        conversation_key TEXT NOT NULL,
        context_session_id TEXT NOT NULL UNIQUE,
        bot_id TEXT,
        primary_session_id TEXT NOT NULL,
        plugin_id TEXT NOT NULL,
        tenant_key TEXT NOT NULL DEFAULT '',
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        thread_id TEXT,
        external_user_id TEXT NOT NULL,
        title TEXT NOT NULL,
        last_inbound_message_id TEXT,
        last_inbound_user_turn_id TEXT,
        work_item_id TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER NOT NULL,
        PRIMARY KEY (connection_id, conversation_key)
      );
      CREATE INDEX IF NOT EXISTS bot_channel_contexts_session
        ON bot_channel_contexts(context_session_id);
      CREATE INDEX IF NOT EXISTS bot_channel_contexts_bot
        ON bot_channel_contexts(bot_id);

      CREATE TABLE IF NOT EXISTS bot_channel_deliveries (
        context_session_id TEXT NOT NULL,
        assistant_turn_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        remote_message_id TEXT,
        status TEXT NOT NULL,
        error TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (context_session_id, assistant_turn_id)
      );
      CREATE INDEX IF NOT EXISTS bot_channel_deliveries_conn
        ON bot_channel_deliveries(connection_id, created_at);

      CREATE TABLE IF NOT EXISTS bot_channel_inbound_turns (
        context_session_id TEXT NOT NULL,
        user_turn_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        thread_id TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (context_session_id, user_turn_id)
      );
      CREATE INDEX IF NOT EXISTS bot_channel_inbound_turns_created
        ON bot_channel_inbound_turns(context_session_id, created_at);

      CREATE TABLE IF NOT EXISTS bot_connector_groups (
        connection_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        tenant_key TEXT NOT NULL DEFAULT '',
        title TEXT,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (connection_id, chat_id)
      );
      CREATE INDEX IF NOT EXISTS bot_connector_groups_seen
        ON bot_connector_groups(connection_id, last_seen_at);

      CREATE TABLE IF NOT EXISTS bot_channel_card_actions (
        token TEXT PRIMARY KEY,
        card_group_id TEXT NOT NULL,
        connection_id TEXT NOT NULL,
        context_session_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL DEFAULT 'p2p',
        anchor_message_id TEXT,
        action_id TEXT NOT NULL,
        label TEXT NOT NULL,
        intent_json TEXT NOT NULL,
        card_json TEXT NOT NULL,
        resolved_at INTEGER,
        resolved_by_external_user_id TEXT,
        resolved_action_label TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bot_channel_card_actions_group
        ON bot_channel_card_actions(card_group_id);
      CREATE INDEX IF NOT EXISTS bot_channel_card_actions_conn
        ON bot_channel_card_actions(connection_id, created_at);
    `);
    this.ensureChannelContextColumns();
  }

  private ensureChannelContextColumns(): void {
    const columns = this.deps.connection.raw
      .prepare(`PRAGMA table_info(bot_channel_contexts)`)
      .all() as Array<{ name: string }>;
    if (!columns.some((col) => col.name === 'thread_id')) {
      this.deps.connection.raw.exec(`ALTER TABLE bot_channel_contexts ADD COLUMN thread_id TEXT`);
    }
    const idColumns = this.deps.connection.raw
      .prepare(`PRAGMA table_info(bot_connector_identities)`)
      .all() as Array<{ name: string }>;
    if (!idColumns.some((col) => col.name === 'dm_chat_id')) {
      this.deps.connection.raw.exec(
        `ALTER TABLE bot_connector_identities ADD COLUMN dm_chat_id TEXT`
      );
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

  private withConnectionLock<T>(connectionId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.connectionLocks.get(connectionId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.connectionLocks.set(connectionId, tail);
    void tail.finally(() => {
      if (this.connectionLocks.get(connectionId) === tail) {
        this.connectionLocks.delete(connectionId);
      }
    });
    return next;
  }

  private disposeHandleSafely(
    connectionId: string,
    handle: ConnectorConnectionHandle
  ): Promise<void> {
    try {
      return Promise.resolve(handle.dispose()).catch((error) => {
        this.deps.logger.debug(
          `[bot-connections] Failed to stop connection ${connectionId}: ${error instanceof Error ? error.message : String(error)}`
        );
      });
    } catch (error) {
      this.deps.logger.debug(
        `[bot-connections] Failed to stop connection ${connectionId}: ${error instanceof Error ? error.message : String(error)}`
      );
      return Promise.resolve();
    }
  }

  private parseConnectionConfig(
    raw: string | null | undefined,
    connectionId: string
  ): BotConnectionConfig | null {
    if (!raw) return null;
    try {
      const parsed = BotConnectionConfigSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return null;
      return parsed.data;
    } catch (error) {
      this.deps.logger.debug(
        `[bot-connections] Malformed config_json for connection ${connectionId}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }

  private scheduleSyncConnectionDoc(row: StoredConnectionRow): void {
    this.trackInflight(
      this.syncConnectionDoc(row).catch((error) => {
        this.deps.logger.debug(
          `[bot-connections] Failed to sync connection doc ${row.id}: ${error instanceof Error ? error.message : String(error)}`
        );
      })
    );
  }

  private pruneDeliveriesForConnection(connectionId: string): void {
    const countRow = this.deps.connection.raw
      .prepare(
        `SELECT COUNT(*) AS cnt FROM bot_channel_deliveries WHERE connection_id = ? AND status != 'pending'`
      )
      .get(connectionId) as { cnt: number };
    if (countRow.cnt <= DELIVERIES_RETENTION_PER_CONNECTION) return;
    this.deps.connection.raw
      .prepare(
        `DELETE FROM bot_channel_deliveries
         WHERE connection_id = ? AND status != 'pending' AND rowid NOT IN (
           SELECT rowid FROM bot_channel_deliveries
           WHERE connection_id = ? AND status != 'pending'
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         )`
      )
      .run(connectionId, connectionId, DELIVERIES_RETENTION_PER_CONNECTION);
  }

  start(): void {
    if (this.lifecycle !== 'idle') return;
    this.lifecycle = 'running';
    this.trackInflight(
      this.syncAllConnections().catch((error) => {
        this.deps.logger.debug(
          `[bot-connections] Failed to sync connections: ${error instanceof Error ? error.message : String(error)}`
        );
      })
    );
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.lifecycle = 'disposing';
    const handleDisposals: Array<Promise<unknown>> = [];
    for (const [id, handle] of this.activeHandles) {
      this.activeHandles.delete(id);
      handleDisposals.push(this.disposeHandleSafely(id, handle));
    }
    this.liveStatuses.clear();
    this.disposePromise = (async () => {
      await Promise.allSettled(handleDisposals);
      while (this.inflight.size > 0) {
        const pending = [...this.inflight];
        await Promise.allSettled(pending);
      }
      if (this.activeHandles.size > 0) {
        const late: Array<Promise<unknown>> = [];
        for (const [id, handle] of this.activeHandles) {
          this.activeHandles.delete(id);
          late.push(this.disposeHandleSafely(id, handle));
        }
        await Promise.allSettled(late);
      }
      this.liveStatuses.clear();
      this.lifecycle = 'disposed';
    })();
    return this.disposePromise;
  }

  private getRow(connectionId: string): StoredConnectionRow | undefined {
    return this.deps.connection.raw
      .prepare(`SELECT * FROM bot_connections WHERE id = ?`)
      .get(connectionId) as StoredConnectionRow | undefined;
  }

  private rowBelongsToBot(
    row: StoredConnectionRow,
    botSessionId: string,
    botId: BotId | null
  ): boolean {
    if (botId && row.bot_id) return row.bot_id === botId;
    return row.bot_session_id === botSessionId;
  }

  private listRowsForBot(botSessionId: string, botId: BotId | null): StoredConnectionRow[] {
    if (botId) {
      return this.deps.connection.raw
        .prepare(
          `SELECT * FROM bot_connections
           WHERE bot_id = ? OR (bot_id IS NULL AND bot_session_id = ?)
           ORDER BY created_at ASC`
        )
        .all(botId, botSessionId) as StoredConnectionRow[];
    }
    return this.deps.connection.raw
      .prepare(`SELECT * FROM bot_connections WHERE bot_session_id = ? ORDER BY created_at ASC`)
      .all(botSessionId) as StoredConnectionRow[];
  }

  private listIdentities(connectionId: string): BotConnectionIdentityBinding[] {
    const rows = this.deps.connection.raw
      .prepare(
        `SELECT * FROM bot_connector_identities WHERE connection_id = ? ORDER BY bound_at ASC`
      )
      .all(connectionId) as StoredIdentityRow[];
    return rows.map((row) => ({
      externalUserId: row.external_user_id,
      tenantKey: row.tenant_key,
      lodyUserId: row.lody_user_id,
      ...(row.display_name ? { displayName: row.display_name } : {}),
      boundAt: row.bound_at,
    }));
  }

  private pluginDisplayName(pluginId: ConnectorPluginId | string): string {
    return this.deps.registry.get(pluginId as ConnectorPluginId)?.displayName || pluginId;
  }

  private resolveRowAccountKey(row: StoredConnectionRow): string | undefined {
    const config = this.parseConnectionConfig(row.config_json, row.id);
    if (!config) return undefined;
    return this.deps.registry.get(config.pluginId)?.getConnectionAccountKey?.(config);
  }

  private assertNoAccountConflict(args: {
    botSessionId: string;
    botId: BotId | null;
    connectionId: string;
    pluginId: ConnectorPluginId;
    config: BotConnectionConfig;
  }): void {
    const plugin = this.deps.registry.get(args.pluginId);
    const accountKey = plugin?.getConnectionAccountKey?.(args.config);
    if (!accountKey) return;
    const otherEnabled = this.deps.connection.raw
      .prepare(`SELECT * FROM bot_connections WHERE plugin_id = ? AND enabled = 1 AND id != ?`)
      .all(args.pluginId, args.connectionId) as StoredConnectionRow[];
    const conflict = otherEnabled.find((row) => this.resolveRowAccountKey(row) === accountKey);
    if (!conflict) return;
    const providerLabel = this.pluginDisplayName(args.pluginId);
    const summary = plugin?.formatConnectionSummary?.(args.config) || accountKey;
    if (this.rowBelongsToBot(conflict, args.botSessionId, args.botId)) {
      throw new Error(
        `This ${providerLabel} app (${summary}) is already connected on this Bot (${conflict.title}). Edit or remove the existing connection instead.`
      );
    }
    throw new Error(
      `This ${providerLabel} app (${summary}) is already connected to another Bot on this machine. Disconnect it there first, or use a separate app.`
    );
  }

  private withUpsertLock<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.upsertQueues.get(lockKey) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.upsertQueues.set(lockKey, tail);
    void tail.finally(() => {
      if (this.upsertQueues.get(lockKey) === tail) {
        this.upsertQueues.delete(lockKey);
      }
    });
    return next;
  }

  private toConnectionDoc(row: StoredConnectionRow): BotConnectionDoc | null {
    try {
      const config = this.parseConnectionConfig(row.config_json, row.id);
      if (!config) return null;
      const plugin = this.deps.registry.get(config.pluginId);
      const accountLabel = plugin?.formatConnectionSummary?.(config);
      return {
        id: row.id,
        pluginId: row.plugin_id as ConnectorPluginId,
        title: row.title,
        enabled: row.enabled !== 0,
        machineId: this.deps.machineId,
        config,
        ...(accountLabel ? { accountLabel } : {}),
        ...(row.remote_bot_name ? { remoteBotName: row.remote_bot_name } : {}),
        ...(row.remote_bot_id ? { remoteBotId: row.remote_bot_id } : {}),
        boundIdentities: this.listIdentities(row.id),
        ...(row.last_connected_at !== null ? { lastConnectedAt: row.last_connected_at } : {}),
        ...(row.last_error ? { lastError: row.last_error } : {}),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    } catch (error) {
      this.deps.logger.debug(
        `[bot-connections] Failed to build connection doc for ${row.id}: ${error instanceof Error ? error.message : String(error)}`
      );
      return null;
    }
  }

  private async syncConnectionDoc(row: StoredConnectionRow): Promise<void> {
    if (!row.bot_id) return;
    const doc = this.toConnectionDoc(row);
    if (!doc) return;
    try {
      await writeBotConnectionInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        row.bot_id as BotId,
        doc
      );
    } catch (error) {
      this.deps.logger.debug(
        `[bot-connections] Failed to project connection ${row.id}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async removeConnectionDoc(botId: BotId | null, connectionId: string): Promise<void> {
    if (!botId) return;
    try {
      await deleteBotConnectionInRepo(
        this.deps.manager.repo,
        this.deps.workspaceId,
        botId,
        connectionId
      );
    } catch {
      // Best-effort cleanup.
    }
  }

  private async stopConnectionHandle(connectionId: string): Promise<void> {
    const handle = this.activeHandles.get(connectionId);
    if (handle) {
      this.activeHandles.delete(connectionId);
      await this.disposeHandleSafely(connectionId, handle);
    }
  }

  private async syncConnectionHandle(row: StoredConnectionRow | undefined): Promise<void> {
    if (!row) return;
    await this.withConnectionLock(row.id, () => this.syncConnectionHandleUnlocked(row));
  }

  private async syncConnectionHandleUnlocked(row: StoredConnectionRow | undefined): Promise<void> {
    if (!row) return;
    if (!row.enabled || this.lifecycle !== 'running') {
      await this.stopConnectionHandle(row.id);
      if (!this.isDisposingOrDisposed) {
        this.liveStatuses.set(row.id, {
          connectionId: row.id,
          state: row.enabled ? 'disconnected' : 'paused',
          ...(row.last_connected_at !== null ? { lastConnectedAt: row.last_connected_at } : {}),
          ...(row.last_error ? { lastError: row.last_error } : {}),
        });
      }
      return;
    }

    const config = this.parseConnectionConfig(row.config_json, row.id);
    if (!config) return;
    const plugin = this.deps.registry.get(config.pluginId);
    if (!plugin?.startConnection) return;

    await this.stopConnectionHandle(row.id);
    if (this.lifecycle !== 'running') return;
    const beforeStart = this.getRow(row.id);
    if (!beforeStart || !beforeStart.enabled) return;

    try {
      const secrets = await this.deps.secretStore.get(row.id);
      if (this.lifecycle !== 'running') return;
      if (!secrets) {
        const errMsg = 'Credentials missing from local vault — reconnect to restore';
        this.liveStatuses.set(row.id, {
          connectionId: row.id,
          state: 'error',
          lastError: errMsg,
        });
        this.recordConnectionError(row.id, errMsg);
        return;
      }

      const handle = await plugin.startConnection({
        connectionId: row.id,
        config,
        secrets,
        ctx: this.deps.hostContext(row.bot_session_id as SessionId),
        ...(row.remote_bot_name || row.remote_bot_id
          ? {
              knownRemoteBot: {
                ...(row.remote_bot_name ? { name: row.remote_bot_name } : {}),
                ...(row.remote_bot_id ? { id: row.remote_bot_id } : {}),
              },
            }
          : {}),
        onInput: async (input) => {
          return await this.handleIncomingInput(row.id, config.pluginId, input);
        },
        onStatusChange: (status) => {
          if (this.lifecycle !== 'running') return;
          this.liveStatuses.set(row.id, status);
          this.handleRuntimeStatusChange(row.id, status);
        },
      });
      const latestRow = this.lifecycle === 'running' ? this.getRow(row.id) : undefined;
      if (this.lifecycle !== 'running' || !latestRow || !latestRow.enabled) {
        await this.disposeHandleSafely(row.id, handle);
        return;
      }
      const unexpectedOld = this.activeHandles.get(row.id);
      if (unexpectedOld && unexpectedOld !== handle) {
        this.activeHandles.delete(row.id);
        await this.disposeHandleSafely(row.id, unexpectedOld);
      }
      this.activeHandles.set(row.id, handle);
      const status = handle.getRuntimeStatus();
      this.liveStatuses.set(row.id, status);
      if (
        (handle.remoteBotName && handle.remoteBotName !== latestRow.remote_bot_name) ||
        (handle.remoteBotId && handle.remoteBotId !== latestRow.remote_bot_id)
      ) {
        const now = this.deps.now();
        this.deps.connection.withImmediate(() => {
          this.deps.connection.raw
            .prepare(
              `UPDATE bot_connections
               SET remote_bot_name = COALESCE(?, remote_bot_name),
                   remote_bot_id = COALESCE(?, remote_bot_id),
                   updated_at = ?
               WHERE id = ?`
            )
            .run(handle.remoteBotName ?? null, handle.remoteBotId ?? null, now, row.id);
        });
        const refreshed = this.getRow(row.id);
        if (refreshed) this.scheduleSyncConnectionDoc(refreshed);
      }
      this.handleRuntimeStatusChange(row.id, status);
    } catch (error) {
      if (this.lifecycle !== 'running') return;
      const errMsg = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      this.liveStatuses.set(row.id, {
        connectionId: row.id,
        state: 'error',
        lastError: errMsg,
      });
      this.recordConnectionError(row.id, errMsg);
    }
  }

  private recordConnectionError(connectionId: string, errMsg: string): void {
    if (this.isDisposingOrDisposed) return;
    const existing = this.getRow(connectionId);
    if (!existing || existing.last_error === errMsg) return;
    const now = this.deps.now();
    this.deps.connection.withImmediate(() => {
      this.deps.connection.raw
        .prepare(`UPDATE bot_connections SET last_error = ?, updated_at = ? WHERE id = ?`)
        .run(errMsg, now, connectionId);
    });
    const refreshed = this.getRow(connectionId);
    if (refreshed) this.scheduleSyncConnectionDoc(refreshed);
  }

  private handleRuntimeStatusChange(
    connectionId: string,
    status: BotConnectionRuntimeStatus
  ): void {
    if (this.lifecycle !== 'running') return;
    const existing = this.getRow(connectionId);
    if (!existing) return;
    const now = this.deps.now();
    if (status.state === 'connected') {
      const shouldProject = existing.last_connected_at === null || Boolean(existing.last_error);
      this.deps.connection.withImmediate(() => {
        this.deps.connection.raw
          .prepare(
            `UPDATE bot_connections
             SET last_connected_at = ?, last_error = NULL, updated_at = ?
             WHERE id = ?`
          )
          .run(
            status.lastConnectedAt ?? now,
            shouldProject ? now : existing.updated_at,
            connectionId
          );
      });
      if (shouldProject) {
        const refreshed = this.getRow(connectionId);
        if (refreshed) this.scheduleSyncConnectionDoc(refreshed);
      }
    } else if (status.state === 'error' && status.lastError) {
      this.recordConnectionError(connectionId, status.lastError.slice(0, 500));
    }
  }

  private async syncAllConnections(): Promise<void> {
    if (this.lifecycle !== 'running') return;
    const rows = this.deps.connection.raw
      .prepare(`SELECT * FROM bot_connections WHERE enabled = 1`)
      .all() as StoredConnectionRow[];
    for (const row of rows) {
      if (this.lifecycle !== 'running') return;
      await this.syncConnectionHandle(row);
    }
  }

  readStatusSnapshot(
    botSessionId: string,
    botId: BotId | null
  ): {
    connections: BotConnectionDoc[];
    connectionRuntimeById: Record<string, BotConnectionRuntimeStatus>;
    pendingPairings: BotConnectionPendingPairing[];
    channelContexts: BotChannelContextSummary[];
    knownGroups: BotConnectionGroupSummary[];
    connectedPlugins: Set<ConnectorPluginId>;
  } {
    const now = this.deps.now();
    const rows = this.listRowsForBot(botSessionId, botId);
    const connections: BotConnectionDoc[] = [];
    const connectionRuntimeById: Record<string, BotConnectionRuntimeStatus> = {};
    const connectedPlugins = new Set<ConnectorPluginId>();
    const connectionIds: string[] = [];

    for (const row of rows) {
      connectionIds.push(row.id);
      const doc = this.toConnectionDoc(row);
      if (doc) connections.push(doc);
      const handle = this.activeHandles.get(row.id);
      const live = handle?.getRuntimeStatus() ?? this.liveStatuses.get(row.id);
      const status: BotConnectionRuntimeStatus = live ?? {
        connectionId: row.id,
        state: row.enabled ? (row.last_error ? 'error' : 'disconnected') : 'paused',
        ...(row.last_connected_at !== null ? { lastConnectedAt: row.last_connected_at } : {}),
        ...(row.last_error ? { lastError: row.last_error } : {}),
      };
      connectionRuntimeById[row.id] = status;
      if (row.enabled && status.state === 'connected') {
        connectedPlugins.add(row.plugin_id as ConnectorPluginId);
      }
    }

    const pendingPairings: BotConnectionPendingPairing[] = [];
    const channelContexts: BotChannelContextSummary[] = [];
    const knownGroupsMap = new Map<string, BotConnectionGroupSummary>();

    if (connectionIds.length > 0) {
      const placeholders = connectionIds.map(() => '?').join(', ');
      const pairingRows = this.deps.connection.raw
        .prepare(
          `SELECT * FROM bot_connector_pairings
           WHERE connection_id IN (${placeholders}) AND expires_at > ?
           ORDER BY created_at DESC`
        )
        .all(...connectionIds, now) as StoredPairingRow[];
      for (const p of pairingRows) {
        pendingPairings.push({
          pairingId: p.pairing_id,
          connectionId: p.connection_id,
          pluginId: p.plugin_id as ConnectorPluginId,
          externalUserIdMasked: maskExternalId(p.external_user_id),
          createdAt: p.created_at,
          expiresAt: p.expires_at,
        });
      }

      const contextRows = this.deps.connection.raw
        .prepare(
          `SELECT * FROM bot_channel_contexts
           WHERE connection_id IN (${placeholders})
           ORDER BY last_used_at DESC
           LIMIT 24`
        )
        .all(...connectionIds) as StoredChannelContextRow[];
      for (const ctx of contextRows) {
        channelContexts.push({
          connectionId: ctx.connection_id,
          conversationKey: ctx.conversation_key,
          contextSessionId: ctx.context_session_id as SessionId,
          pluginId: ctx.plugin_id as ConnectorPluginId,
          chatType: ctx.chat_type,
          title: ctx.title,
          ...(ctx.work_item_id ? { workItemId: ctx.work_item_id } : {}),
          turnCount: ctx.turn_count,
          lastUsedAt: ctx.last_used_at,
        });
        if (ctx.chat_type === 'group') {
          const mapKey = `${ctx.connection_id}:${ctx.chat_id}`;
          if (!knownGroupsMap.has(mapKey)) {
            knownGroupsMap.set(mapKey, {
              connectionId: ctx.connection_id,
              chatId: ctx.chat_id,
              ...(ctx.title ? { title: ctx.title } : {}),
              lastSeenAt: ctx.last_used_at,
            });
          }
        }
      }

      const groupRows = this.deps.connection.raw
        .prepare(
          `SELECT * FROM bot_connector_groups
           WHERE connection_id IN (${placeholders})
           ORDER BY last_seen_at DESC
           LIMIT 64`
        )
        .all(...connectionIds) as StoredGroupRow[];
      for (const grp of groupRows) {
        const mapKey = `${grp.connection_id}:${grp.chat_id}`;
        const prev = knownGroupsMap.get(mapKey);
        knownGroupsMap.set(mapKey, {
          connectionId: grp.connection_id,
          chatId: grp.chat_id,
          ...(grp.title ? { title: grp.title } : prev?.title ? { title: prev.title } : {}),
          lastSeenAt: Math.max(grp.last_seen_at, prev?.lastSeenAt ?? 0),
        });
      }
    }

    // Ensure every explicitly authorized group ID stays visible even before new traffic.
    for (const conn of connections) {
      for (const chatId of conn.config.channel.allowedGroupIds) {
        const mapKey = `${conn.id}:${chatId}`;
        if (!knownGroupsMap.has(mapKey)) {
          knownGroupsMap.set(mapKey, {
            connectionId: conn.id,
            chatId,
            lastSeenAt: conn.updatedAt,
          });
        }
      }
    }

    const knownGroups = [...knownGroupsMap.values()].sort(
      (a, b) => b.lastSeenAt - a.lastSeenAt || a.chatId.localeCompare(b.chatId)
    );

    return {
      connections,
      connectionRuntimeById,
      pendingPairings,
      channelContexts,
      knownGroups,
      connectedPlugins,
    };
  }

  async handleTestConnection(
    botSessionId: SessionId,
    botId: BotId | null,
    args: {
      connectionId?: string;
      config: BotConnectionConfig;
      secrets?: Readonly<Record<string, string>>;
    }
  ): Promise<SessionBotTriggersResponse> {
    if (this.isDisposingOrDisposed) {
      throw new Error('Connection runtime is disposed');
    }
    return await this.trackInflight(
      (async () => {
        const plugin = this.deps.registry.get(args.config.pluginId);
        if (!plugin?.testConnection) {
          throw new Error(
            `Connector plugin "${args.config.pluginId}" does not support connections`
          );
        }
        plugin.validateConnectionConfig?.(args.config);

        let effectiveSecrets: Record<string, string> = {};
        if (args.connectionId) {
          const existing = this.getRow(args.connectionId);
          if (existing && !this.rowBelongsToBot(existing, botSessionId, botId)) {
            throw new Error('Connection belongs to another Bot');
          }
          const stored = await this.deps.secretStore.get(args.connectionId);
          if (stored) effectiveSecrets = { ...stored };
        }
        if (args.secrets) {
          for (const [key, value] of Object.entries(args.secrets)) {
            if (value.trim()) effectiveSecrets[key] = value.trim();
          }
        }

        const result = await plugin.testConnection(
          this.deps.hostContext(botSessionId),
          args.config,
          effectiveSecrets
        );
        if (!result.ok) {
          return {
            type: 'session/bot-triggers_response',
            sessionId: botSessionId,
            ok: false,
            ...(args.connectionId ? { connectionId: args.connectionId } : {}),
            error: result.error || 'Connection test failed',
          };
        }
        return {
          type: 'session/bot-triggers_response',
          sessionId: botSessionId,
          ok: true,
          ...(args.connectionId ? { connectionId: args.connectionId } : {}),
          ...(result.remoteBotName ? { remoteBotName: result.remoteBotName } : {}),
          ...(result.remoteBotId ? { remoteBotId: result.remoteBotId } : {}),
        };
      })()
    );
  }

  async handleUpsertConnection(
    botSessionId: SessionId,
    botId: BotId | null,
    payload: {
      connectionId?: string;
      title?: string;
      enabled: boolean;
      config: BotConnectionConfig;
      secrets?: Readonly<Record<string, string>>;
    }
  ): Promise<SessionBotTriggersResponse> {
    if (this.isDisposingOrDisposed) {
      throw new Error('Connection runtime is disposed');
    }
    return await this.trackInflight(
      this.withUpsertLock(payload.config.pluginId, () =>
        this.handleUpsertConnectionSerialized(botSessionId, botId, payload)
      )
    );
  }

  private async handleUpsertConnectionSerialized(
    botSessionId: SessionId,
    botId: BotId | null,
    payload: {
      connectionId?: string;
      title?: string;
      enabled: boolean;
      config: BotConnectionConfig;
      secrets?: Readonly<Record<string, string>>;
    }
  ): Promise<SessionBotTriggersResponse> {
    const plugin = this.deps.registry.get(payload.config.pluginId);
    if (!plugin?.startConnection) {
      throw new Error(`Connector plugin "${payload.config.pluginId}" does not support connections`);
    }
    plugin.validateConnectionConfig?.(payload.config);

    const now = this.deps.now();
    const accountKey = plugin.getConnectionAccountKey?.(payload.config);
    const serializedConfig = JSON.stringify(payload.config);

    // When `connectionId` is omitted (e.g. a retry after a slow save/timeout), idempotently
    // reuse an existing connection on this same Bot for the same plugin + account instead of
    // creating duplicate WebSocket connections that split incoming IM events & pairing codes.
    let connectionId = payload.connectionId;
    if (!connectionId) {
      const botRows = this.listRowsForBot(botSessionId, botId).filter(
        (r) => r.plugin_id === payload.config.pluginId
      );
      const matchedExisting = accountKey
        ? botRows.find((r) => this.resolveRowAccountKey(r) === accountKey)
        : botRows.find((r) => r.config_json === serializedConfig);
      connectionId = matchedExisting?.id ?? `conn_${randomUUID().slice(0, 12)}`;
    }

    if (this.isDisposingOrDisposed) {
      throw new Error('Connection runtime is disposed');
    }
    const resolvedConnectionId = connectionId;
    return await this.withConnectionLock(resolvedConnectionId, async () => {
      if (this.isDisposingOrDisposed) {
        throw new Error('Connection runtime is disposed');
      }
      const existing = this.getRow(resolvedConnectionId);
      if (existing && !this.rowBelongsToBot(existing, botSessionId, botId)) {
        throw new Error('Connection belongs to another Bot');
      }

      if (payload.enabled) {
        this.assertNoAccountConflict({
          botSessionId,
          botId,
          connectionId: resolvedConnectionId,
          pluginId: payload.config.pluginId,
          config: payload.config,
        });
      }

      const storedSecrets = existing ? await this.deps.secretStore.get(resolvedConnectionId) : null;
      const effectiveSecrets: Record<string, string> = {
        ...(storedSecrets ?? {}),
      };
      let secretChanged = false;
      if (payload.secrets) {
        for (const [key, value] of Object.entries(payload.secrets)) {
          const trimmed = value.trim();
          if (trimmed) {
            if (effectiveSecrets[key] !== trimmed) {
              secretChanged = true;
            }
            effectiveSecrets[key] = trimmed;
          }
        }
      }
      for (const requiredKey of plugin.requiredSecretKeys ?? []) {
        if (!effectiveSecrets[requiredKey]) {
          throw new Error(`Missing required credential field: ${requiredKey}`);
        }
      }

      let remoteBotName = existing?.remote_bot_name ?? null;
      let remoteBotId = existing?.remote_bot_id ?? null;

      // Validate credentials synchronously only on initial setup, secret change, or provider settings change
      // (toggling local channel routing flags like enableDm / enableGroupAt / replyToMessage skips re-auth).
      const existingConfig = existing
        ? this.parseConnectionConfig(existing.config_json, resolvedConnectionId)
        : null;
      const settingsChanged =
        !existingConfig ||
        JSON.stringify(existingConfig.settings) !== JSON.stringify(payload.config.settings);
      const shouldVerify = !existing || secretChanged || settingsChanged;
      if (shouldVerify && plugin.testConnection) {
        const test = await plugin.testConnection(
          this.deps.hostContext(botSessionId),
          payload.config,
          effectiveSecrets
        );
        if (!test.ok) {
          throw new Error(test.error || 'Failed to verify connector credentials');
        }
        if (test.remoteBotName) remoteBotName = test.remoteBotName;
        if (test.remoteBotId) remoteBotId = test.remoteBotId;
      }
      if (this.isDisposingOrDisposed) {
        throw new Error('Connection runtime is disposed');
      }

      if ((secretChanged || !existing) && Object.keys(effectiveSecrets).length > 0) {
        await this.deps.secretStore.set(resolvedConnectionId, effectiveSecrets);
      }
      if (this.isDisposingOrDisposed) {
        throw new Error('Connection runtime is disposed');
      }

      const providerLabel = this.pluginDisplayName(payload.config.pluginId);
      const resolvedTitle =
        payload.title?.trim() ||
        existing?.title ||
        (remoteBotName ? `${providerLabel} · ${remoteBotName}` : providerLabel);

      const row: StoredConnectionRow = {
        id: resolvedConnectionId,
        bot_id: botId ?? existing?.bot_id ?? null,
        bot_session_id: botSessionId,
        owner_user_id: this.deps.userId,
        plugin_id: payload.config.pluginId,
        title: resolvedTitle,
        enabled: payload.enabled ? 1 : 0,
        config_json: serializedConfig,
        remote_bot_name: remoteBotName,
        remote_bot_id: remoteBotId,
        last_connected_at: existing?.last_connected_at ?? null,
        last_error: null,
        created_at: existing?.created_at ?? now,
        updated_at: now,
      };

      this.deps.connection.withImmediate(() => {
        this.deps.connection.raw
          .prepare(
            `INSERT INTO bot_connections (
              id, bot_id, bot_session_id, owner_user_id, plugin_id, title,
              enabled, config_json, remote_bot_name, remote_bot_id,
              last_connected_at, last_error, created_at, updated_at
            ) VALUES (
              @id, @bot_id, @bot_session_id, @owner_user_id, @plugin_id, @title,
              @enabled, @config_json, @remote_bot_name, @remote_bot_id,
              @last_connected_at, @last_error, @created_at, @updated_at
            )
            ON CONFLICT(id) DO UPDATE SET
              bot_id = COALESCE(excluded.bot_id, bot_connections.bot_id),
              bot_session_id = excluded.bot_session_id,
              title = excluded.title,
              enabled = excluded.enabled,
              config_json = excluded.config_json,
              remote_bot_name = COALESCE(excluded.remote_bot_name, bot_connections.remote_bot_name),
              remote_bot_id = COALESCE(excluded.remote_bot_id, bot_connections.remote_bot_id),
              last_error = NULL,
              updated_at = excluded.updated_at`
          )
          .run(row);
      });

      const saved = this.getRow(resolvedConnectionId)!;
      await this.syncConnectionDoc(saved);
      const activeHandle = this.activeHandles.get(resolvedConnectionId);
      const activeState = activeHandle?.getRuntimeStatus().state;
      const transportConfigUnchanged =
        Boolean(existing) &&
        !secretChanged &&
        !settingsChanged &&
        Boolean(existingConfig) &&
        existingConfig!.channel.enableDm === payload.config.channel.enableDm &&
        existingConfig!.channel.enableGroupAt === payload.config.channel.enableGroupAt &&
        Boolean(existing!.enabled) === payload.enabled;
      const canReuseLiveHandle =
        transportConfigUnchanged &&
        payload.enabled &&
        Boolean(activeHandle) &&
        (activeState === 'connected' || activeState === 'connecting');
      if (!canReuseLiveHandle) {
        await this.syncConnectionHandleUnlocked(saved);
      }

      const snapshot = this.readStatusSnapshot(botSessionId, botId);
      return {
        type: 'session/bot-triggers_response',
        sessionId: botSessionId,
        ok: true,
        connectionId: resolvedConnectionId,
        ...(remoteBotName ? { remoteBotName } : {}),
        ...(remoteBotId ? { remoteBotId } : {}),
        connections: snapshot.connections,
        connectionRuntimeById: snapshot.connectionRuntimeById,
        pendingPairings: snapshot.pendingPairings,
        channelContexts: snapshot.channelContexts,
        knownGroups: snapshot.knownGroups,
      };
    });
  }

  async handleToggleConnection(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string,
    enabled: boolean
  ): Promise<SessionBotTriggersResponse> {
    if (this.isDisposingOrDisposed) {
      throw new Error('Connection runtime is disposed');
    }
    return await this.trackInflight(
      this.withConnectionLock(connectionId, async () => {
        if (this.isDisposingOrDisposed) {
          throw new Error('Connection runtime is disposed');
        }
        const existing = this.getRow(connectionId);
        if (!existing || !this.rowBelongsToBot(existing, botSessionId, botId)) {
          throw new Error('Connection not found');
        }
        if (enabled) {
          const config = this.parseConnectionConfig(existing.config_json, connectionId);
          if (config) {
            this.assertNoAccountConflict({
              botSessionId,
              botId,
              connectionId,
              pluginId: config.pluginId,
              config,
            });
          }
        }
        const now = this.deps.now();
        this.deps.connection.withImmediate(() => {
          this.deps.connection.raw
            .prepare(
              `UPDATE bot_connections
               SET bot_id = COALESCE(?, bot_id), enabled = ?, last_error = NULL, updated_at = ?
               WHERE id = ?`
            )
            .run(botId, enabled ? 1 : 0, now, connectionId);
        });
        const updated = this.getRow(connectionId)!;
        await this.syncConnectionDoc(updated);
        await this.syncConnectionHandleUnlocked(updated);

        const snapshot = this.readStatusSnapshot(botSessionId, botId);
        return {
          type: 'session/bot-triggers_response',
          sessionId: botSessionId,
          ok: true,
          connectionId,
          connections: snapshot.connections,
          connectionRuntimeById: snapshot.connectionRuntimeById,
          pendingPairings: snapshot.pendingPairings,
          channelContexts: snapshot.channelContexts,
          knownGroups: snapshot.knownGroups,
        };
      })
    );
  }

  async handleDeleteConnection(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string
  ): Promise<SessionBotTriggersResponse> {
    if (this.isDisposingOrDisposed) {
      throw new Error('Connection runtime is disposed');
    }
    return await this.trackInflight(
      this.withConnectionLock(connectionId, async () => {
        if (this.isDisposingOrDisposed) {
          throw new Error('Connection runtime is disposed');
        }
        const existing = this.getRow(connectionId);
        if (existing && !this.rowBelongsToBot(existing, botSessionId, botId)) {
          throw new Error('Connection belongs to another Bot');
        }
        await this.stopConnectionHandle(connectionId);
        this.liveStatuses.delete(connectionId);
        await this.deps.secretStore.delete(connectionId);
        if (this.isDisposingOrDisposed) {
          throw new Error('Connection runtime is disposed');
        }

        const deletedContextSessionIds: SessionId[] = [];
        this.deps.connection.withImmediate(() => {
          const contextRows = this.deps.connection.raw
            .prepare(`SELECT context_session_id FROM bot_channel_contexts WHERE connection_id = ?`)
            .all(connectionId) as Array<{ context_session_id: string }>;
          for (const ctxRow of contextRows) {
            if (ctxRow.context_session_id) {
              deletedContextSessionIds.push(ctxRow.context_session_id as SessionId);
            }
          }
          this.deps.connection.raw
            .prepare(`DELETE FROM bot_connector_pairings WHERE connection_id = ?`)
            .run(connectionId);
          this.deps.connection.raw
            .prepare(`DELETE FROM bot_connector_identities WHERE connection_id = ?`)
            .run(connectionId);
          this.deps.connection.raw
            .prepare(`DELETE FROM bot_connector_seen_events WHERE connection_id = ?`)
            .run(connectionId);
          this.deps.connection.raw
            .prepare(
              `DELETE FROM bot_channel_inbound_turns
               WHERE context_session_id IN (
                 SELECT context_session_id FROM bot_channel_contexts WHERE connection_id = ?
               )`
            )
            .run(connectionId);
          this.deps.connection.raw
            .prepare(`DELETE FROM bot_channel_deliveries WHERE connection_id = ?`)
            .run(connectionId);
          this.deps.connection.raw
            .prepare(`DELETE FROM bot_connector_groups WHERE connection_id = ?`)
            .run(connectionId);
          this.deps.connection.raw
            .prepare(`DELETE FROM bot_channel_card_actions WHERE connection_id = ?`)
            .run(connectionId);
          this.deps.connection.raw
            .prepare(`DELETE FROM bot_channel_contexts WHERE connection_id = ?`)
            .run(connectionId);
          this.deps.connection.raw
            .prepare(`DELETE FROM bot_connections WHERE id = ?`)
            .run(connectionId);
        });

        for (const contextSessionId of deletedContextSessionIds) {
          await this.archiveSessionBestEffort(contextSessionId);
        }
        await this.removeConnectionDoc((existing?.bot_id as BotId | null) ?? botId, connectionId);
        const snapshot = this.readStatusSnapshot(botSessionId, botId);
        return {
          type: 'session/bot-triggers_response',
          sessionId: botSessionId,
          ok: true,
          connectionId,
          connections: snapshot.connections,
          connectionRuntimeById: snapshot.connectionRuntimeById,
          pendingPairings: snapshot.pendingPairings,
          channelContexts: snapshot.channelContexts,
          knownGroups: snapshot.knownGroups,
        };
      })
    );
  }

  async handleConfirmPairing(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string,
    code: string,
    displayName?: string
  ): Promise<SessionBotTriggersResponse> {
    if (this.isDisposingOrDisposed) {
      throw new Error('Connection runtime is disposed');
    }
    return await this.trackInflight(
      (async () => {
        const existing = this.getRow(connectionId);
        if (!existing || !this.rowBelongsToBot(existing, botSessionId, botId)) {
          throw new Error('Connection not found');
        }

        const now = this.deps.now();
        const outcome = this.deps.connection.withImmediate(() => {
          // Expire stale pairings first.
          this.deps.connection.raw
            .prepare(
              `DELETE FROM bot_connector_pairings WHERE connection_id = ? AND expires_at <= ?`
            )
            .run(connectionId, now);

          const activePairings = this.deps.connection.raw
            .prepare(
              `SELECT * FROM bot_connector_pairings
           WHERE connection_id = ? AND expires_at > ? AND attempts < ?`
            )
            .all(connectionId, now, PAIRING_MAX_ATTEMPTS) as StoredPairingRow[];

          if (activePairings.length === 0) {
            return { kind: 'no_pending' as const };
          }

          const candidate = activePairings.find((row) => row.code === code);
          if (!candidate) {
            this.deps.connection.raw
              .prepare(
                `UPDATE bot_connector_pairings SET attempts = attempts + 1 WHERE connection_id = ?`
              )
              .run(connectionId);
            this.deps.connection.raw
              .prepare(
                `DELETE FROM bot_connector_pairings WHERE connection_id = ? AND attempts >= ?`
              )
              .run(connectionId, PAIRING_MAX_ATTEMPTS);
            const remainingRow = this.deps.connection.raw
              .prepare(
                `SELECT MIN(attempts) AS min_attempts FROM bot_connector_pairings WHERE connection_id = ?`
              )
              .get(connectionId) as { min_attempts: number | null } | undefined;
            const remainingAttempts =
              typeof remainingRow?.min_attempts === 'number'
                ? Math.max(0, PAIRING_MAX_ATTEMPTS - remainingRow.min_attempts)
                : 0;
            return { kind: 'mismatch' as const, remainingAttempts };
          }

          this.deps.connection.raw
            .prepare(`DELETE FROM bot_connector_pairings WHERE pairing_id = ?`)
            .run(candidate.pairing_id);

          this.deps.connection.raw
            .prepare(
              `INSERT OR REPLACE INTO bot_connector_identities (
            connection_id, tenant_key, external_user_id, plugin_id, lody_user_id, display_name, dm_chat_id, bound_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              connectionId,
              candidate.tenant_key,
              candidate.external_user_id,
              candidate.plugin_id,
              this.deps.userId,
              displayName?.trim() || null,
              candidate.chat_id || null,
              now
            );

          this.deps.connection.raw
            .prepare(`UPDATE bot_connections SET updated_at = ? WHERE id = ?`)
            .run(now, connectionId);

          return { kind: 'matched' as const, candidate };
        });

        if (outcome.kind !== 'matched') {
          const providerLabel = this.pluginDisplayName(existing.plugin_id);
          if (outcome.kind === 'no_pending') {
            throw new Error(
              `No active pairing code found (expired or not yet requested). Send a new message in ${providerLabel} to get a fresh code.`
            );
          }
          if (outcome.remainingAttempts > 0) {
            throw new Error(
              `Incorrect pairing code (${outcome.remainingAttempts} attempt${outcome.remainingAttempts === 1 ? '' : 's'} remaining). Check the 6-digit code sent in ${providerLabel}.`
            );
          }
          throw new Error(
            `Invalid or expired pairing code. Too many failed attempts — send a new message in ${providerLabel} to get a fresh code.`
          );
        }

        const matched = outcome.candidate;

        const refreshed = this.getRow(connectionId);
        if (refreshed) await this.syncConnectionDoc(refreshed);

        // Notify the user directly in the origin channel so they know they can start chatting immediately.
        const handle = this.activeHandles.get(connectionId);
        if (handle?.messenger && matched.chat_id) {
          await handle.messenger
            .sendMessage({
              chatId: matched.chat_id,
              text: '✅ 已完成 Lody 身份绑定！现在可以直接在这里向我发消息了。',
              idempotencyKey: `pair-ok:${matched.pairing_id}`,
            })
            .catch(() => {});
        }

        const snapshot = this.readStatusSnapshot(botSessionId, botId);
        return {
          type: 'session/bot-triggers_response',
          sessionId: botSessionId,
          ok: true,
          connectionId,
          connections: snapshot.connections,
          connectionRuntimeById: snapshot.connectionRuntimeById,
          pendingPairings: snapshot.pendingPairings,
          channelContexts: snapshot.channelContexts,
          knownGroups: snapshot.knownGroups,
        };
      })()
    );
  }

  async handleUnbindIdentity(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string,
    externalUserId: string
  ): Promise<SessionBotTriggersResponse> {
    if (this.isDisposingOrDisposed) {
      throw new Error('Connection runtime is disposed');
    }
    return await this.trackInflight(
      (async () => {
        const existing = this.getRow(connectionId);
        if (!existing || !this.rowBelongsToBot(existing, botSessionId, botId)) {
          throw new Error('Connection not found');
        }
        const now = this.deps.now();
        this.deps.connection.withImmediate(() => {
          this.deps.connection.raw
            .prepare(
              `DELETE FROM bot_connector_identities WHERE connection_id = ? AND external_user_id = ?`
            )
            .run(connectionId, externalUserId);
          this.deps.connection.raw
            .prepare(`UPDATE bot_connections SET updated_at = ? WHERE id = ?`)
            .run(now, connectionId);
        });
        const refreshed = this.getRow(connectionId);
        if (refreshed) await this.syncConnectionDoc(refreshed);

        const snapshot = this.readStatusSnapshot(botSessionId, botId);
        return {
          type: 'session/bot-triggers_response',
          sessionId: botSessionId,
          ok: true,
          connectionId,
          connections: snapshot.connections,
          connectionRuntimeById: snapshot.connectionRuntimeById,
          pendingPairings: snapshot.pendingPairings,
          channelContexts: snapshot.channelContexts,
          knownGroups: snapshot.knownGroups,
        };
      })()
    );
  }

  async handleResetChannelContext(
    botSessionId: SessionId,
    botId: BotId | null,
    connectionId: string,
    conversationKey: string
  ): Promise<SessionBotTriggersResponse> {
    if (this.isDisposingOrDisposed) {
      throw new Error('Connection runtime is disposed');
    }
    return await this.trackInflight(
      (async () => {
        const existing = this.getRow(connectionId);
        if (!existing || !this.rowBelongsToBot(existing, botSessionId, botId)) {
          throw new Error('Connection not found');
        }
        const ctxRow = this.deps.connection.raw
          .prepare(
            `SELECT * FROM bot_channel_contexts WHERE connection_id = ? AND conversation_key = ?`
          )
          .get(connectionId, conversationKey) as StoredChannelContextRow | undefined;
        if (ctxRow) {
          this.deps.connection.withImmediate(() => {
            this.deps.connection.raw
              .prepare(`DELETE FROM bot_channel_inbound_turns WHERE context_session_id = ?`)
              .run(ctxRow.context_session_id);
            this.deps.connection.raw
              .prepare(
                `DELETE FROM bot_channel_contexts WHERE connection_id = ? AND conversation_key = ?`
              )
              .run(connectionId, conversationKey);
          });
          await this.archiveSessionBestEffort(ctxRow.context_session_id as SessionId);
        }
        const snapshot = this.readStatusSnapshot(botSessionId, botId);
        return {
          type: 'session/bot-triggers_response',
          sessionId: botSessionId,
          ok: true,
          connectionId,
          connections: snapshot.connections,
          connectionRuntimeById: snapshot.connectionRuntimeById,
          pendingPairings: snapshot.pendingPairings,
          channelContexts: snapshot.channelContexts,
          knownGroups: snapshot.knownGroups,
        };
      })()
    );
  }

  private async archiveSessionBestEffort(sessionId: SessionId): Promise<void> {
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
      // Best-effort archival.
    }
  }

  private claimInboundEventDedup(connectionId: string, eventKeys: readonly string[]): boolean {
    const uniqueKeys = [...new Set(eventKeys.map((k) => k.trim()).filter(Boolean))];
    if (uniqueKeys.length === 0) return true;
    const now = this.deps.now();
    return this.deps.connection.withImmediate(() => {
      const checkStmt = this.deps.connection.raw.prepare(
        `SELECT 1 FROM bot_connector_seen_events WHERE connection_id = ? AND event_key = ?`
      );
      for (const key of uniqueKeys) {
        if (checkStmt.get(connectionId, key)) {
          return false;
        }
      }
      const insertStmt = this.deps.connection.raw.prepare(
        `INSERT OR IGNORE INTO bot_connector_seen_events (connection_id, event_key, seen_at)
         VALUES (?, ?, ?)`
      );
      for (const key of uniqueKeys) {
        insertStmt.run(connectionId, key, now);
      }
      // Keep dedup table bounded per connection.
      const countRow = this.deps.connection.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM bot_connector_seen_events WHERE connection_id = ?`)
        .get(connectionId) as { cnt: number };
      if (countRow.cnt > SEEN_EVENTS_RETENTION_PER_CONNECTION + 200) {
        this.deps.connection.raw
          .prepare(
            `DELETE FROM bot_connector_seen_events
             WHERE connection_id = ? AND event_key NOT IN (
               SELECT event_key FROM bot_connector_seen_events
               WHERE connection_id = ?
               ORDER BY seen_at DESC
               LIMIT ?
             )`
          )
          .run(connectionId, connectionId, SEEN_EVENTS_RETENTION_PER_CONNECTION);
      }
      return true;
    });
  }

  private releaseInboundEventDedup(connectionId: string, eventKeys: readonly string[]): void {
    const uniqueKeys = [...new Set(eventKeys.map((k) => k.trim()).filter(Boolean))];
    if (uniqueKeys.length === 0 || !this.deps.connection.raw.open) return;
    try {
      this.deps.connection.withImmediate(() => {
        const stmt = this.deps.connection.raw.prepare(
          `DELETE FROM bot_connector_seen_events WHERE connection_id = ? AND event_key = ?`
        );
        for (const key of uniqueKeys) {
          stmt.run(connectionId, key);
        }
      });
    } catch (error) {
      this.deps.logger.debug(
        `[bot-connections] Failed to release inbound dedup keys on ${connectionId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async handleIncomingInput(
    connectionId: string,
    pluginId: ConnectorPluginId,
    input: ConnectorInput
  ): Promise<ExternalCardActionResponse | void> {
    if (this.isDisposingOrDisposed) return;
    return await this.trackInflight(
      (async (): Promise<ExternalCardActionResponse | void> => {
        if (input.kind === 'event') {
          await this.deps.onConnectionTriggerEvents?.(connectionId, pluginId, input);
          return undefined;
        }
        if (input.kind === 'card_action') {
          return await this.handleCardAction(connectionId, input.action);
        }
        await this.handleConversationMessage(connectionId, input.message);
        return undefined;
      })()
    );
  }

  private registerInteractiveCardActions(args: {
    ctxRow: StoredChannelContextRow;
    body: string;
    card?: BotProactiveCardSpec;
    actions?: readonly BotActionSpec[];
  }): ConnectorOutboundRichCard | undefined {
    const built = buildOutboundBaseCardFromBotSpec(args.body, args.card, args.actions);
    if (!built) return undefined;
    if (built.actions.length === 0) {
      return built.baseCard;
    }

    const now = this.deps.now();
    const cardGroupId = `cg_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const cardSnapshotJson = JSON.stringify(built.baseCard);
    const buttons: ConnectorOutboundCallbackButton[] = [];

    this.deps.connection.withImmediate(() => {
      const insertStmt = this.deps.connection.raw.prepare(
        `INSERT INTO bot_channel_card_actions (
          token, card_group_id, connection_id, context_session_id, chat_id, chat_type,
          anchor_message_id, action_id, label, intent_json, card_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const action of built.actions.slice(0, 6)) {
        const label = action.label.trim();
        if (!label) continue;
        const token = `act_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
        insertStmt.run(
          token,
          cardGroupId,
          args.ctxRow.connection_id,
          args.ctxRow.context_session_id,
          args.ctxRow.chat_id,
          args.ctxRow.chat_type || 'p2p',
          args.ctxRow.last_inbound_message_id ?? null,
          action.id,
          label,
          JSON.stringify(action.intent),
          cardSnapshotJson,
          now
        );
        buttons.push({
          token,
          label,
          ...(action.tone ? { tone: action.tone } : {}),
        });
      }
      // Keep card-action table bounded per connection.
      const countRow = this.deps.connection.raw
        .prepare(`SELECT COUNT(*) AS cnt FROM bot_channel_card_actions WHERE connection_id = ?`)
        .get(args.ctxRow.connection_id) as { cnt: number };
      if (countRow.cnt > CARD_ACTIONS_RETENTION_PER_CONNECTION + 100) {
        this.deps.connection.raw
          .prepare(
            `DELETE FROM bot_channel_card_actions
             WHERE connection_id = ? AND token NOT IN (
               SELECT token FROM bot_channel_card_actions
               WHERE connection_id = ?
               ORDER BY created_at DESC
               LIMIT ?
             )`
          )
          .run(
            args.ctxRow.connection_id,
            args.ctxRow.connection_id,
            CARD_ACTIONS_RETENTION_PER_CONNECTION
          );
      }
    });

    if (buttons.length === 0) {
      return built.baseCard;
    }
    return {
      ...built.baseCard,
      buttons,
    };
  }

  private async handleCardAction(
    connectionId: string,
    action: ExternalCardActionEvent
  ): Promise<ExternalCardActionResponse> {
    const connRow = this.getRow(connectionId);
    if (!connRow || !connRow.enabled) {
      return { toast: { type: 'warning', content: '当前连接已暂停，无法执行该操作。' } };
    }
    const config = this.parseConnectionConfig(connRow.config_json, connectionId);
    if (!config) {
      return { toast: { type: 'error', content: '连接配置无效。' } };
    }

    const actionRow = this.deps.connection.raw
      .prepare(
        `SELECT * FROM bot_channel_card_actions WHERE connection_id = ? AND token = ? LIMIT 1`
      )
      .get(connectionId, action.actionToken) as StoredCardActionRow | undefined;
    if (!actionRow) {
      return { toast: { type: 'warning', content: '该卡片按钮已失效，请重新发消息。' } };
    }

    const identity = this.deps.connection.raw
      .prepare(
        `SELECT * FROM bot_connector_identities
         WHERE connection_id = ? AND external_user_id = ? AND (tenant_key = ? OR tenant_key = '')
         ORDER BY bound_at DESC
         LIMIT 1`
      )
      .get(connectionId, action.operatorId, action.tenantKey) as StoredIdentityRow | undefined;

    const ownerUserId = connRow.owner_user_id || this.deps.userId;
    const isOwner = Boolean(identity && identity.lody_user_id === ownerUserId);
    const isAuthorizedGroup =
      actionRow.chat_type === 'group' && config.channel.allowedGroupIds.includes(actionRow.chat_id);
    if (!isOwner && !isAuthorizedGroup) {
      return { toast: { type: 'warning', content: '当前没有操作该卡片的权限。' } };
    }

    const resolvedRow = this.deps.connection.raw
      .prepare(
        `SELECT resolved_action_label FROM bot_channel_card_actions
         WHERE card_group_id = ? AND resolved_at IS NOT NULL
         LIMIT 1`
      )
      .get(actionRow.card_group_id) as { resolved_action_label: string | null } | undefined;
    if (resolvedRow) {
      return {
        toast: {
          type: 'info',
          content: resolvedRow.resolved_action_label
            ? `已完成操作：${resolvedRow.resolved_action_label}`
            : '该卡片已完成操作。',
        },
      };
    }

    let intentParsed: ReturnType<typeof BotActionIntentSchema.safeParse>;
    try {
      intentParsed = BotActionIntentSchema.safeParse(JSON.parse(actionRow.intent_json));
    } catch {
      return { toast: { type: 'error', content: '卡片操作数据异常。' } };
    }
    if (!intentParsed.success) {
      return { toast: { type: 'error', content: '卡片操作格式不支持。' } };
    }
    const intent = intentParsed.data;
    if (intent.kind === 'client_command') {
      return {
        toast: {
          type: 'info',
          content: '该操作需要桌面端确认，请在 Lody 中打开卡片完成。',
        },
      };
    }

    const ctxRow = this.deps.connection.raw
      .prepare(`SELECT * FROM bot_channel_contexts WHERE context_session_id = ?`)
      .get(actionRow.context_session_id) as StoredChannelContextRow | undefined;
    if (!ctxRow) {
      return { toast: { type: 'warning', content: '关联的 Bot 对话已不存在。' } };
    }

    const botId = (connRow.bot_id as BotId | null) ?? (ctxRow.bot_id as BotId | null) ?? null;
    const botDoc = botId
      ? await readWorkspaceBotByIdFromRepo(this.deps.manager.repo, this.deps.workspaceId, botId)
      : null;
    if (botDoc?.isArchived) {
      return { toast: { type: 'warning', content: '当前 Bot 已归档，无法执行该操作。' } };
    }
    const primarySessionId =
      botDoc?.activeSessionId ??
      (ctxRow.primary_session_id as SessionId) ??
      (connRow.bot_session_id as SessionId);
    const primaryRecord = await this.deps.manager.repo
      .getDocMeta(getSessionRoomId(primarySessionId))
      .catch(() => undefined);
    const primaryMeta = primaryRecord?.meta as SessionMeta | undefined;
    if (
      !primaryRecord ||
      !primaryMeta ||
      isLoroRepoDocDeleted(primaryRecord) ||
      primaryMeta.isArchived
    ) {
      return {
        toast: { type: 'warning', content: '当前 Bot 主对话已归档，请先在 Lody 中开启对话。' },
      };
    }
    if (primaryMeta.collaborationStopped) {
      return {
        toast: { type: 'warning', content: '当前 Bot 已暂停执行，请在 Lody 中恢复后再试。' },
      };
    }
    const cliType = primaryMeta.cliType;
    const agentType = primaryMeta.agentType;
    if (!cliType || !agentType) {
      return { toast: { type: 'warning', content: 'Bot 尚未配置可用的 Agent 运行时。' } };
    }

    const contextSessionId = ctxRow.context_session_id as SessionId;
    const contextRecord = await this.deps.manager.repo
      .getDocMeta(getSessionRoomId(contextSessionId))
      .catch(() => undefined);
    const contextMeta = contextRecord?.meta as SessionMeta | undefined;
    if (!contextRecord || !contextMeta || isLoroRepoDocDeleted(contextRecord)) {
      return { toast: { type: 'warning', content: '关联的渠道对话上下文已不存在。' } };
    }

    const now = this.deps.now();
    const claimed = this.deps.connection.withImmediate(() => {
      const res = this.deps.connection.raw
        .prepare(
          `UPDATE bot_channel_card_actions
           SET resolved_at = ?, resolved_by_external_user_id = ?, resolved_action_label = ?
           WHERE card_group_id = ? AND resolved_at IS NULL`
        )
        .run(now, action.operatorId, actionRow.label, actionRow.card_group_id);
      return res.changes > 0;
    });
    if (!claimed) {
      return { toast: { type: 'info', content: '该卡片已处理。' } };
    }

    let stagedInboundTurnId: string | null = null;
    let contextDoc: SessionDocument;
    try {
      const actionPromptText =
        intent.kind === 'bot_prompt'
          ? `[用户点击了卡片按钮「${actionRow.label}」]\n${intent.prompt}`
          : `[用户点击了卡片按钮「${actionRow.label}」，请向会话 ${intent.sessionId} 发送以下指令]\n${intent.prompt}`;
      const anchorMessageId =
        action.messageId?.trim() ||
        actionRow.anchor_message_id?.trim() ||
        ctxRow.last_inbound_message_id?.trim() ||
        `card_${actionRow.token}`;

      const syntheticMessage: ExternalConversationMessage = {
        ref: {
          pluginId: ctxRow.plugin_id as ConnectorPluginId,
          connectionId,
          conversationKey: ctxRow.conversation_key,
          tenantKey: action.tenantKey || ctxRow.tenant_key,
          chatId: ctxRow.chat_id,
          chatType: ctxRow.chat_type === 'group' ? 'group' : 'p2p',
          ...(ctxRow.thread_id ? { threadId: ctxRow.thread_id } : {}),
          senderId: action.operatorId,
          messageId: anchorMessageId,
        },
        ...(action.eventId ? { eventId: action.eventId } : {}),
        occurredAt: action.occurredAt || now,
        text: actionPromptText,
        messageType: 'card_action',
      };

      const primaryDoc = await this.deps.manager.getOrCreateSessionDoc(primarySessionId);
      const primaryBackend = await createSessionBackend(primaryDoc, primaryMeta);
      const historyCount = await primaryBackend.readHistoryCount();
      const recentRows = await primaryBackend.readHistoryDirectory(
        Math.max(0, historyCount - 12),
        historyCount
      );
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

      const prompt = formatBotChannelMessagePrompt({
        message: syntheticMessage,
        verifiedOwner: isOwner,
      });
      const userTurnId = randomUUID();
      const workItemId =
        ctxRow.work_item_id || `ch_${connectionId.slice(0, 16)}_${contextSessionId.slice(0, 8)}`;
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

      const effectiveBotId = botId ?? (await this.deps.resolveBotIdForSession(primarySessionId));
      const providerLabel = this.pluginDisplayName(ctxRow.plugin_id);
      await this.upsertChannelWorkItem({
        botId: effectiveBotId,
        primarySessionId,
        workItemId,
        updater: (existing) => ({
          id: workItemId,
          ...(existing?.taskNumber !== undefined ? { taskNumber: existing.taskNumber } : {}),
          title: ctxRow.title,
          stage: 'working',
          origin: 'channel',
          pluginId: ctxRow.plugin_id as ConnectorPluginId,
          contextSessionId,
          summary: summarizeLine(`卡片操作：${actionRow.label}`, 240),
          progressNote: `Processing ${providerLabel} card action…`,
          mode: existing?.mode ?? 'delegated',
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        }),
      });

      this.deps.connection.withImmediate(() => {
        this.deps.connection.raw
          .prepare(
            `UPDATE bot_channel_contexts
             SET primary_session_id = ?,
                 last_inbound_message_id = ?,
                 last_inbound_user_turn_id = ?,
                 work_item_id = ?,
                 turn_count = turn_count + 1,
                 last_used_at = ?
             WHERE connection_id = ? AND conversation_key = ?`
          )
          .run(
            primarySessionId,
            anchorMessageId,
            userTurnId,
            workItemId,
            now,
            connectionId,
            ctxRow.conversation_key
          );
        this.deps.connection.raw
          .prepare(
            `INSERT OR REPLACE INTO bot_channel_inbound_turns (
              context_session_id, user_turn_id, message_id, thread_id, created_at
            ) VALUES (?, ?, ?, ?, ?)`
          )
          .run(contextSessionId, userTurnId, anchorMessageId, ctxRow.thread_id ?? null, now);
      });
      stagedInboundTurnId = userTurnId;

      contextDoc = await this.deps.manager.getOrCreateSessionDoc(contextSessionId);
      await contextDoc.pushMessageQueue({
        task: prompt,
        userId: ownerUserId,
        userTurnId,
        operationId: `channel-card:${connectionId}:${actionRow.token}`,
        timestamp: new Date(now).toISOString(),
        isEditing: false,
        editingStartedAt: undefined,
        project: contextMeta.project,
        acpSessionConfig,
        e2eeIntent,
      });
    } catch (error) {
      if (this.deps.connection.raw.open) {
        try {
          this.deps.connection.withImmediate(() => {
            this.deps.connection.raw
              .prepare(
                `UPDATE bot_channel_card_actions
                 SET resolved_at = NULL,
                     resolved_by_external_user_id = NULL,
                     resolved_action_label = NULL
                 WHERE card_group_id = ? AND resolved_at = ? AND resolved_by_external_user_id = ?`
              )
              .run(actionRow.card_group_id, now, action.operatorId);
            if (stagedInboundTurnId) {
              this.deps.connection.raw
                .prepare(
                  `DELETE FROM bot_channel_inbound_turns
                   WHERE context_session_id = ? AND user_turn_id = ?`
                )
                .run(contextSessionId, stagedInboundTurnId);
            }
          });
        } catch (revertError) {
          this.deps.logger.debug(
            `[bot-connections] Failed to revert card action ${actionRow.card_group_id}: ${revertError instanceof Error ? revertError.message : String(revertError)}`
          );
        }
      }
      throw error;
    }
    await this.deps.signalQueue(contextDoc);
    this.deps.enqueueSessionCheck?.(contextSessionId);

    let updatedCard: ConnectorOutboundRichCard | undefined;
    try {
      const storedCard = JSON.parse(actionRow.card_json) as ConnectorOutboundRichCard;
      updatedCard = {
        ...storedCard,
        buttons: undefined,
        footer: `✅ 已选择：${actionRow.label}`,
      };
    } catch {
      updatedCard = undefined;
    }

    return {
      toast: {
        type: 'success',
        content: `已选择：${actionRow.label}`,
      },
      ...(updatedCard ? { updatedCard } : {}),
    };
  }

  /**
   * Inbound bidirectional IM conversation intake.
   *
   * Security invariant: fails closed BEFORE waking any model or creating any session.
   * Unbound external users receive a time-limited 6-digit pairing code directly via
   * `ConnectorMessenger`; unauthorized users receive a polite denial; only verified
   * Bot owners can drive execution in the Bot's isolated `contextKind: 'channel'` session.
   */
  async handleConversationMessage(
    connectionId: string,
    message: ExternalConversationMessage
  ): Promise<void> {
    if (this.isDisposingOrDisposed) return;
    await this.trackInflight(
      (async () => {
        const row = this.getRow(connectionId);
        if (!row || !row.enabled) return;

        const config = this.parseConnectionConfig(row.config_json, connectionId);
        if (!config) return;

        const { ref } = message;
        const dedupKeys = [
          `msg:${ref.messageId}`,
          ...(message.eventId ? [`evt:${message.eventId}`] : []),
        ];
        if (!this.claimInboundEventDedup(connectionId, dedupKeys)) {
          return;
        }

        const handle = this.activeHandles.get(connectionId);
        const providerLabel = this.pluginDisplayName(ref.pluginId);
        const sendDirectReply = async (text: string, idempotencySuffix: string) => {
          if (!handle?.messenger) return;
          const idempotencyKey = `${connectionId}:${ref.messageId}:${idempotencySuffix}`;
          const preferQuoteReply =
            (config.channel.replyToMessage || ref.chatType === 'group') && Boolean(ref.messageId);
          try {
            if (preferQuoteReply && ref.messageId) {
              await handle.messenger.replyMessage({
                messageId: ref.messageId,
                text,
                ...(ref.threadId ? { replyInThread: true } : {}),
                idempotencyKey,
              });
              return;
            }
            await handle.messenger.sendMessage({
              chatId: ref.chatId,
              text,
              idempotencyKey,
            });
          } catch (error) {
            this.deps.logger.debug(
              `[bot-connections] Failed to send direct reply on ${connectionId}: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        };

        const identity = this.deps.connection.raw
          .prepare(
            `SELECT * FROM bot_connector_identities
         WHERE connection_id = ? AND external_user_id = ? AND (tenant_key = ? OR tenant_key = '')
         ORDER BY bound_at DESC
         LIMIT 1`
          )
          .get(connectionId, ref.senderId, ref.tenantKey) as StoredIdentityRow | undefined;

        const now = this.deps.now();
        // Keep bound identity's DM chat_id up to date so proactive trigger delivery can reach owner DM.
        if (
          identity &&
          ref.chatType === 'p2p' &&
          ref.chatId &&
          identity.dm_chat_id !== ref.chatId
        ) {
          this.deps.connection.withImmediate(() => {
            this.deps.connection.raw
              .prepare(
                `UPDATE bot_connector_identities
             SET dm_chat_id = ?
             WHERE connection_id = ? AND tenant_key = ? AND external_user_id = ?`
              )
              .run(
                ref.chatId,
                identity.connection_id,
                identity.tenant_key,
                identity.external_user_id
              );
          });
        }
        // Always record any group chat where the bot is @mentioned so the owner can toggle
        // per-group member authorization directly from Lody's connector detail panel.
        let recordedGroupTitle: string | undefined;
        if (ref.chatType === 'group') {
          recordedGroupTitle = await this.recordKnownGroup({
            connectionId,
            chatId: ref.chatId,
            tenantKey: ref.tenantKey,
            now,
          });
        }

        const hasBoundOwner = this.listIdentities(connectionId).length > 0;
        const isAuthorizedGroup =
          ref.chatType === 'group' &&
          hasBoundOwner &&
          config.channel.allowedGroupIds.includes(ref.chatId);

        // 1. Unbound external user -> NEVER wake model unless they are inside an owner-authorized group.
        //    Owner pairing is strictly 1:1 DM-only so pairing codes are never leaked into a group chat.
        if (!identity && !isAuthorizedGroup) {
          if (ref.chatType === 'group') {
            await sendDirectReply(
              hasBoundOwner
                ? `当前群聊尚未向群成员开放使用权限，请 Bot 管理员在 Lody → 连接器 → ${providerLabel} 中开启该群授权。`
                : `请先在 ${providerLabel} 私聊中向我发送任意消息完成管理员身份绑定，绑定后即可在群聊中 @我 使用。`,
              hasBoundOwner ? 'group-unauthorized' : 'group-pair-dm-only'
            );
            return;
          }

          const pairing = this.deps.connection.withImmediate(() => {
            this.deps.connection.raw
              .prepare(
                `DELETE FROM bot_connector_pairings WHERE connection_id = ? AND expires_at <= ?`
              )
              .run(connectionId, now);

            const existingPairing = this.deps.connection.raw
              .prepare(
                `SELECT * FROM bot_connector_pairings
             WHERE connection_id = ? AND external_user_id = ? AND expires_at > ?
             ORDER BY created_at DESC
             LIMIT 1`
              )
              .get(connectionId, ref.senderId, now) as StoredPairingRow | undefined;

            if (existingPairing) {
              this.deps.connection.raw
                .prepare(`UPDATE bot_connector_pairings SET chat_id = ? WHERE pairing_id = ?`)
                .run(ref.chatId, existingPairing.pairing_id);
              return existingPairing;
            }

            const code = String(randomInt(100_000, 1_000_000));
            const pairingRow: StoredPairingRow = {
              pairing_id: `pair_${randomUUID().slice(0, 12)}`,
              connection_id: connectionId,
              plugin_id: ref.pluginId,
              tenant_key: ref.tenantKey,
              external_user_id: ref.senderId,
              chat_id: ref.chatId,
              code,
              attempts: 0,
              expires_at: now + PAIRING_TTL_MS,
              created_at: now,
            };
            this.deps.connection.raw
              .prepare(
                `INSERT INTO bot_connector_pairings (
              pairing_id, connection_id, plugin_id, tenant_key, external_user_id,
              chat_id, code, attempts, expires_at, created_at
            ) VALUES (
              @pairing_id, @connection_id, @plugin_id, @tenant_key, @external_user_id,
              @chat_id, @code, @attempts, @expires_at, @created_at
            )`
              )
              .run(pairingRow);
            this.deps.connection.raw
              .prepare(
                `DELETE FROM bot_connector_pairings
             WHERE connection_id = ? AND pairing_id NOT IN (
               SELECT pairing_id FROM bot_connector_pairings
               WHERE connection_id = ?
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?
             )`
              )
              .run(connectionId, connectionId, MAX_PAIRINGS_PER_CONNECTION);
            return pairingRow;
          });

          await sendDirectReply(
            [
              '请先在 Lody 中完成身份绑定才能使用此 Bot。',
              `配对码：${pairing.code}（10 分钟内有效）`,
              `路径：打开 Lody → 当前 Bot → 右侧「连接器」→ ${providerLabel} → 输入配对码确认。`,
            ].join('\n'),
            'pair'
          );
          return;
        }

        // 2. Resolve Bot & enforce owner-only access policy for POC.
        let primarySessionId = row.bot_session_id as SessionId;
        const botId = (row.bot_id as BotId | null) ?? null;
        let ownerUserId = row.owner_user_id;
        let botName = row.remote_bot_name || 'Bot';
        if (botId) {
          const bot = await readWorkspaceBotByIdFromRepo(
            this.deps.manager.repo,
            this.deps.workspaceId,
            botId
          );
          if (!bot || bot.isArchived) {
            await sendDirectReply('当前 Bot 已归档或不可用，请在 Lody 中检查状态。', 'archived');
            return;
          }
          primarySessionId = bot.activeSessionId;
          ownerUserId = bot.ownerUserId;
          botName = bot.name || botName;
        }

        const isOwner = Boolean(
          identity &&
          identity.lody_user_id === ownerUserId &&
          identity.lody_user_id === this.deps.userId
        );
        if (config.channel.accessPolicy === 'owner_only' && !isOwner && !isAuthorizedGroup) {
          await sendDirectReply(
            ref.chatType === 'group'
              ? `当前群聊尚未向群成员开放使用权限，请 Bot 管理员在 Lody → 连接器 → ${providerLabel} 中开启该群授权。`
              : `当前 ${providerLabel} 连接仅限 Bot 主人使用，未向其他成员开放执行权限。`,
            'denied'
          );
          return;
        }

        // 3. Validate supported message type (POC text only).
        if (message.messageType !== 'text') {
          await sendDirectReply('当前渠道暂仅支持文字消息，请直接发送文字内容。', 'unsupported');
          return;
        }
        const quoteMessageId =
          ref.parentMessageId && ref.parentMessageId !== ref.messageId
            ? ref.parentMessageId
            : ref.rootMessageId && ref.rootMessageId !== ref.messageId
              ? ref.rootMessageId
              : undefined;
        const hasUserText = Boolean(message.text.trim());
        if (!hasUserText && !message.quotedMessage && !quoteMessageId) {
          await sendDirectReply(
            ref.chatType === 'group'
              ? '请在 @我 时附带具体问题或指令。'
              : '当前渠道暂仅支持文字消息，请直接发送文字内容。',
            'empty-text'
          );
          return;
        }

        // 4. Verify primary Bot session runtime configuration.
        const primaryRecord = await this.deps.manager.repo
          .getDocMeta(getSessionRoomId(primarySessionId))
          .catch(() => undefined);
        const primaryMeta = primaryRecord?.meta as SessionMeta | undefined;
        if (
          !primaryRecord ||
          !primaryMeta ||
          isLoroRepoDocDeleted(primaryRecord) ||
          primaryMeta.isArchived
        ) {
          await sendDirectReply('当前 Bot 主对话已归档，请先在 Lody 中开启对话。', 'no-primary');
          return;
        }
        if (primaryMeta.collaborationStopped) {
          await sendDirectReply('当前 Bot 已暂停执行，请在 Lody 中恢复后再试。', 'stopped');
          return;
        }
        const cliType = primaryMeta.cliType;
        const agentType = primaryMeta.agentType;
        if (!cliType || !agentType) {
          await sendDirectReply(
            'Bot 尚未配置可用的 Agent 运行时，请先在 Lody 中完成配置。',
            'no-agent'
          );
          return;
        }

        const fireAckReaction = () => {
          const ackEmoji = this.deps.registry.get(ref.pluginId)?.ackReactionEmoji;
          if (!ackEmoji || !handle?.messenger?.addReaction || !ref.messageId) return;
          void handle.messenger
            .addReaction({ messageId: ref.messageId, emoji: ackEmoji })
            .catch((error) => {
              this.deps.logger.debug(
                `[bot-connections] Failed to add inbound reaction on ${connectionId}: ${error instanceof Error ? error.message : String(error)}`
              );
            });
        };

        // Immediately acknowledge accepted inbound messages with a provider-native processing reaction
        // (e.g. Feishu `OnIt`) so the user gets instant visual status before any quoted-message fetch or LLM start.
        if (hasUserText || message.quotedMessage) {
          fireAckReaction();
        }

        let effectiveMessage = message;
        if (!message.quotedMessage && quoteMessageId && handle?.messenger?.getMessage) {
          const quoted = await handle.messenger.getMessage(quoteMessageId).catch((error) => {
            this.deps.logger.debug(
              `[bot-connections] Failed to fetch quoted message ${quoteMessageId} on ${connectionId}: ${error instanceof Error ? error.message : String(error)}`
            );
            return undefined;
          });
          if (quoted) {
            effectiveMessage = { ...message, quotedMessage: quoted };
          }
        }

        if (!hasUserText && !effectiveMessage.quotedMessage) {
          await sendDirectReply(
            ref.chatType === 'group'
              ? '请在 @我 时附带具体问题或指令。'
              : '当前渠道暂仅支持文字消息，请直接发送文字内容。',
            'empty-text'
          );
          return;
        }
        if (!hasUserText && !message.quotedMessage) {
          fireAckReaction();
        }

        const effectiveBotId = botId ?? (await this.deps.resolveBotIdForSession(primarySessionId));
        const { ctxRow, contextMeta } = await this.ensureChannelContextSession({
          connectionRow: row,
          primaryMeta,
          botId: effectiveBotId,
          botName,
          identity,
          resolvedGroupTitle: recordedGroupTitle,
          message: effectiveMessage,
        });

        const primaryDoc = await this.deps.manager.getOrCreateSessionDoc(primarySessionId);
        const primaryBackend = await createSessionBackend(primaryDoc, primaryMeta);
        const historyCount = await primaryBackend.readHistoryCount();
        const recentRows = await primaryBackend.readHistoryDirectory(
          Math.max(0, historyCount - 12),
          historyCount
        );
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

        const prompt = formatBotChannelMessagePrompt({
          message: effectiveMessage,
          verifiedOwner: isOwner,
        });
        const turnNow = this.deps.now();
        const userTurnId = randomUUID();
        const contextSessionId = ctxRow.context_session_id as SessionId;
        const workItemId =
          ctxRow.work_item_id || `ch_${connectionId.slice(0, 16)}_${contextSessionId.slice(0, 8)}`;

        const acpSessionConfig = {
          ...normalizeSessionTurnInputConfig(defaults),
          prompt,
          inputBlocks: [{ type: 'text' as const, text: prompt }],
          cliType,
          agentType,
          ...(contextMeta.acpSessionId ? { resume: contextMeta.acpSessionId } : {}),
        };

        let stagedInboundTurn = false;
        let contextDoc: SessionDocument;
        try {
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

          await this.upsertChannelWorkItem({
            botId: effectiveBotId,
            primarySessionId,
            workItemId,
            updater: (existing) => ({
              id: workItemId,
              ...(existing?.taskNumber !== undefined ? { taskNumber: existing.taskNumber } : {}),
              title: ctxRow.title,
              stage: 'working',
              origin: 'channel',
              pluginId: ref.pluginId,
              contextSessionId,
              summary: summarizeLine(
                effectiveMessage.text.trim() || effectiveMessage.quotedMessage?.text || '',
                240
              ),
              progressNote: `Processing ${providerLabel} message…`,
              mode: existing?.mode ?? 'delegated',
              createdAt: existing?.createdAt ?? turnNow,
              updatedAt: turnNow,
            }),
          });

          this.deps.connection.withImmediate(() => {
            this.deps.connection.raw
              .prepare(
                `UPDATE bot_channel_contexts
             SET primary_session_id = ?,
                 thread_id = ?,
                 last_inbound_message_id = ?,
                 last_inbound_user_turn_id = ?,
                 work_item_id = ?,
                 turn_count = turn_count + 1,
                 last_used_at = ?
             WHERE connection_id = ? AND conversation_key = ?`
              )
              .run(
                primarySessionId,
                ref.threadId ?? null,
                ref.messageId,
                userTurnId,
                workItemId,
                turnNow,
                connectionId,
                ref.conversationKey
              );
            this.deps.connection.raw
              .prepare(
                `INSERT OR REPLACE INTO bot_channel_inbound_turns (
              context_session_id, user_turn_id, message_id, thread_id, created_at
            ) VALUES (?, ?, ?, ?, ?)`
              )
              .run(contextSessionId, userTurnId, ref.messageId, ref.threadId ?? null, turnNow);
            // Keep per-session turn-to-message anchor table bounded.
            this.deps.connection.raw
              .prepare(
                `DELETE FROM bot_channel_inbound_turns
             WHERE context_session_id = ? AND user_turn_id NOT IN (
               SELECT user_turn_id FROM bot_channel_inbound_turns
               WHERE context_session_id = ?
               ORDER BY created_at DESC
               LIMIT 64
             )`
              )
              .run(contextSessionId, contextSessionId);
          });
          stagedInboundTurn = true;

          contextDoc = await this.deps.manager.getOrCreateSessionDoc(contextSessionId);
          await contextDoc.pushMessageQueue({
            task: prompt,
            userId: ownerUserId,
            userTurnId,
            operationId: `channel:${connectionId}:${ref.messageId}`,
            timestamp: new Date(turnNow).toISOString(),
            isEditing: false,
            editingStartedAt: undefined,
            project: contextMeta.project,
            acpSessionConfig,
            e2eeIntent,
          });
        } catch (error) {
          this.releaseInboundEventDedup(connectionId, dedupKeys);
          if (stagedInboundTurn && this.deps.connection.raw.open) {
            try {
              this.deps.connection.withImmediate(() => {
                this.deps.connection.raw
                  .prepare(
                    `DELETE FROM bot_channel_inbound_turns
                 WHERE context_session_id = ? AND user_turn_id = ?`
                  )
                  .run(contextSessionId, userTurnId);
              });
            } catch (cleanupError) {
              this.deps.logger.debug(
                `[bot-connections] Failed to clean up staged inbound turn ${userTurnId}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
              );
            }
          }
          throw error;
        }
        await this.deps.signalQueue(contextDoc);
        this.deps.enqueueSessionCheck?.(contextSessionId);
      })()
    );
  }

  private async recordKnownGroup(args: {
    connectionId: string;
    chatId: string;
    tenantKey: string;
    now: number;
  }): Promise<string | undefined> {
    const existing = this.deps.connection.raw
      .prepare(`SELECT title FROM bot_connector_groups WHERE connection_id = ? AND chat_id = ?`)
      .get(args.connectionId, args.chatId) as { title: string | null } | undefined;
    let title = existing?.title?.trim() || undefined;
    if (!title) {
      title =
        (
          await this.activeHandles
            .get(args.connectionId)
            ?.messenger?.getChatTitle?.(args.chatId)
            .catch(() => undefined)
        )?.trim() || undefined;
    }
    this.deps.connection.withImmediate(() => {
      this.deps.connection.raw
        .prepare(
          `INSERT INTO bot_connector_groups (connection_id, chat_id, tenant_key, title, last_seen_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(connection_id, chat_id) DO UPDATE SET
             tenant_key = CASE WHEN excluded.tenant_key != '' THEN excluded.tenant_key ELSE bot_connector_groups.tenant_key END,
             title = COALESCE(excluded.title, bot_connector_groups.title),
             last_seen_at = excluded.last_seen_at`
        )
        .run(args.connectionId, args.chatId, args.tenantKey, title ?? null, args.now);
    });
    return title;
  }

  private async ensureChannelContextSession(args: {
    connectionRow: StoredConnectionRow;
    primaryMeta: SessionMeta;
    botId: BotId | null;
    botName: string;
    identity?: StoredIdentityRow;
    resolvedGroupTitle?: string;
    message: ExternalConversationMessage;
  }): Promise<{ ctxRow: StoredChannelContextRow; contextMeta: SessionMeta }> {
    const { connectionRow, primaryMeta, botId, botName, identity, resolvedGroupTitle, message } =
      args;
    const { ref } = message;
    const now = this.deps.now();

    const existing = this.deps.connection.raw
      .prepare(
        `SELECT * FROM bot_channel_contexts WHERE connection_id = ? AND conversation_key = ?`
      )
      .get(connectionRow.id, ref.conversationKey) as StoredChannelContextRow | undefined;

    if (existing) {
      const record = await this.deps.manager.repo
        .getDocMeta(getSessionRoomId(existing.context_session_id as SessionId))
        .catch(() => undefined);
      const meta = record?.meta as SessionMeta | undefined;
      if (record && meta && !isLoroRepoDocDeleted(record) && !meta.isArchived) {
        return { ctxRow: existing, contextMeta: meta };
      }
    }

    const contextSessionId = randomUUID() as SessionId;
    const senderLabel = identity?.display_name?.trim() || maskExternalId(ref.senderId);
    const providerLabel = this.pluginDisplayName(ref.pluginId);
    const groupTitle =
      resolvedGroupTitle ??
      (ref.chatType === 'group'
        ? await this.activeHandles
            .get(connectionRow.id)
            ?.messenger?.getChatTitle?.(ref.chatId)
            .catch(() => undefined)
        : undefined);
    const groupLabel = groupTitle?.trim() || maskExternalId(ref.chatId) || botName;
    const channelTitle =
      ref.chatType === 'p2p'
        ? `${providerLabel} DM · ${senderLabel}`.slice(0, 140)
        : `${providerLabel} Group · ${groupLabel}`.slice(0, 140);
    const workItemId = `ch_${connectionRow.id.slice(0, 16)}_${contextSessionId.slice(0, 8)}`;

    const contextMeta: SessionMeta = {
      id: contextSessionId,
      machineId: this.deps.machineId,
      createdAt: new Date(now).toISOString(),
      userId: connectionRow.owner_user_id || primaryMeta.userId,
      status: SessionStatusFactory.idle(),
      isArchived: false,
      title: channelTitle,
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
        contextKind: 'channel',
        contextKey: `channel:${connectionRow.id}:${ref.conversationKey}`,
      }),
    };

    await this.deps.manager.repo.upsertDocMeta(getSessionRoomId(contextSessionId), contextMeta);
    await this.deps.manager.getOrCreateSessionDoc(contextSessionId);

    const ctxRow: StoredChannelContextRow = {
      connection_id: connectionRow.id,
      conversation_key: ref.conversationKey,
      context_session_id: contextSessionId,
      bot_id: botId,
      primary_session_id: primaryMeta.id,
      plugin_id: ref.pluginId,
      tenant_key: ref.tenantKey,
      chat_id: ref.chatId,
      chat_type: ref.chatType,
      thread_id: ref.threadId ?? null,
      external_user_id: ref.senderId,
      title: channelTitle,
      last_inbound_message_id: ref.messageId,
      last_inbound_user_turn_id: null,
      work_item_id: workItemId,
      turn_count: 0,
      created_at: now,
      last_used_at: now,
    };

    this.deps.connection.withImmediate(() => {
      this.deps.connection.raw
        .prepare(
          `INSERT OR REPLACE INTO bot_channel_contexts (
            connection_id, conversation_key, context_session_id, bot_id, primary_session_id,
            plugin_id, tenant_key, chat_id, chat_type, thread_id, external_user_id, title,
            last_inbound_message_id, last_inbound_user_turn_id, work_item_id,
            turn_count, created_at, last_used_at
          ) VALUES (
            @connection_id, @conversation_key, @context_session_id, @bot_id, @primary_session_id,
            @plugin_id, @tenant_key, @chat_id, @chat_type, @thread_id, @external_user_id, @title,
            @last_inbound_message_id, @last_inbound_user_turn_id, @work_item_id,
            @turn_count, @created_at, @last_used_at
          )`
        )
        .run(ctxRow);
    });

    return { ctxRow, contextMeta };
  }

  private async upsertChannelWorkItem(args: {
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
        `[bot-connections] Failed to upsert channel WorkItem ${args.workItemId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  private async deliverTextToChannel(args: {
    ctxRow: StoredChannelContextRow;
    sessionId: SessionId;
    candidateTurnIds: readonly string[];
    text: string;
    card?: ConnectorOutboundRichCard;
    idempotencyKey: string;
  }): Promise<{ remoteMessageId?: string; deliveryError?: string }> {
    const { ctxRow, sessionId, candidateTurnIds, text, card, idempotencyKey } = args;
    const handle = this.activeHandles.get(ctxRow.connection_id);
    if (!handle?.messenger) {
      return { deliveryError: 'Connection messenger unavailable' };
    }

    const connectionRow = this.getRow(ctxRow.connection_id);
    const config = connectionRow
      ? this.parseConnectionConfig(connectionRow.config_json, ctxRow.connection_id)
      : null;
    const replyToMessage = config ? config.channel.replyToMessage : true;

    const normalizedTurnIds = [...new Set(candidateTurnIds.map((id) => id.trim()).filter(Boolean))];
    let matchedInbound: { message_id: string; thread_id: string | null } | undefined;
    if (normalizedTurnIds.length > 0) {
      const placeholders = normalizedTurnIds.map(() => '?').join(', ');
      matchedInbound = this.deps.connection.raw
        .prepare(
          `SELECT message_id, thread_id FROM bot_channel_inbound_turns
           WHERE context_session_id = ? AND user_turn_id IN (${placeholders})
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .get(sessionId, ...normalizedTurnIds) as
        | { message_id: string; thread_id: string | null }
        | undefined;
    }
    const isDirectReplyToInbound = Boolean(
      matchedInbound ||
      (ctxRow.last_inbound_message_id &&
        ctxRow.last_inbound_user_turn_id &&
        normalizedTurnIds.includes(ctxRow.last_inbound_user_turn_id))
    );
    const anchorMessageId = matchedInbound?.message_id ?? ctxRow.last_inbound_message_id;
    const anchorThreadId = matchedInbound ? matchedInbound.thread_id : ctxRow.thread_id;
    // In group chats, anchor EVERY turn (including async Worker completions) to the
    // originating message/thread so replies never float unanchored in a busy group.
    const shouldReplyToMessage =
      Boolean(anchorMessageId) &&
      (ctxRow.chat_type === 'group' || (isDirectReplyToInbound && replyToMessage));

    try {
      if (shouldReplyToMessage && anchorMessageId) {
        try {
          const sent = await handle.messenger.replyMessage({
            messageId: anchorMessageId,
            text,
            ...(card ? { card } : {}),
            ...(anchorThreadId ? { replyInThread: true } : {}),
            idempotencyKey,
          });
          return { ...(sent.messageId ? { remoteMessageId: sent.messageId } : {}) };
        } catch {
          const sent = await handle.messenger.sendMessage({
            chatId: ctxRow.chat_id,
            text,
            ...(card ? { card } : {}),
            idempotencyKey,
          });
          return { ...(sent.messageId ? { remoteMessageId: sent.messageId } : {}) };
        }
      }
      const sent = await handle.messenger.sendMessage({
        chatId: ctxRow.chat_id,
        text,
        ...(card ? { card } : {}),
        idempotencyKey,
      });
      return { ...(sent.messageId ? { remoteMessageId: sent.messageId } : {}) };
    } catch (error) {
      const deliveryError = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      this.deps.logger.warn(
        `[bot-connections] Outbound delivery failed on ${ctxRow.connection_id}: ${deliveryError}`
      );
      return { deliveryError };
    }
  }

  /**
   * Immediately delivers one `lody_bot_send_message` bubble to the originating external IM
   * chat mid-turn so the user gets instant acknowledgements without waiting for turn end.
   * Deduplicated by `msg:<messageId>` so `handleTurnOutcome` never double-sends it.
   */
  async deliverChannelBotMessage(args: {
    sessionId: SessionId;
    turnId?: string;
    messageId: string;
    body: string;
    card?: BotProactiveCardSpec;
    actions?: readonly BotActionSpec[];
  }): Promise<boolean> {
    if (this.isDisposingOrDisposed) return false;
    return await this.trackInflight(
      (async () => {
        const ctxRow = this.deps.connection.raw
          .prepare(`SELECT * FROM bot_channel_contexts WHERE context_session_id = ?`)
          .get(args.sessionId) as StoredChannelContextRow | undefined;
        if (!ctxRow) return false;

        const replyText = formatBotMessageText(args.body, args.card);
        if (!replyText) return false;

        const deliveryKey = `msg:${args.messageId}`;
        const now = this.deps.now();
        const claimed = this.deps.connection.withImmediate(() => {
          const res = this.deps.connection.raw
            .prepare(
              `INSERT OR IGNORE INTO bot_channel_deliveries (
                context_session_id, assistant_turn_id, connection_id, chat_id, status, created_at
              ) VALUES (?, ?, ?, ?, 'pending', ?)`
            )
            .run(args.sessionId, deliveryKey, ctxRow.connection_id, ctxRow.chat_id, now);
          if (res.changes > 0) {
            this.pruneDeliveriesForConnection(ctxRow.connection_id);
          }
          return res.changes > 0;
        });
        if (!claimed) return false;

        const replyCard = this.registerInteractiveCardActions({
          ctxRow,
          body: args.body,
          card: args.card,
          actions: args.actions,
        });

        const candidateTurnIds: string[] = [];
        if (args.turnId?.trim()) {
          candidateTurnIds.push(args.turnId.trim());
          if (args.turnId.startsWith('assistant:')) {
            candidateTurnIds.push(args.turnId.slice('assistant:'.length));
          }
        }

        const { remoteMessageId, deliveryError } = await this.deliverTextToChannel({
          ctxRow,
          sessionId: args.sessionId,
          candidateTurnIds,
          text: replyText,
          ...(replyCard ? { card: replyCard } : {}),
          idempotencyKey: `out:${ctxRow.connection_id}:${deliveryKey}`,
        });

        this.deps.connection.withImmediate(() => {
          this.deps.connection.raw
            .prepare(
              `UPDATE bot_channel_deliveries
           SET remote_message_id = ?, status = ?, error = ?
           WHERE context_session_id = ? AND assistant_turn_id = ?`
            )
            .run(
              remoteMessageId ?? null,
              deliveryError ? 'failed' : 'sent',
              deliveryError ?? null,
              args.sessionId,
              deliveryKey
            );
        });

        return !deliveryError;
      })()
    );
  }

  /**
   * Delivers EVERY settled assistant turn from a bound `contextKind: 'channel'` session
   * back to its originating IM conversation (both immediate replies AND asynchronous
   * child Worker completion turns!), deduplicated per `(context_session_id, assistant_turn_id)`
   * and skipping individual `bot_message` bubbles already delivered mid-turn.
   */
  async handleTurnOutcome(input: ChannelTurnOutcomeInput): Promise<boolean> {
    if (this.isDisposingOrDisposed) return false;
    return await this.trackInflight(
      (async () => {
        const ctxRow = this.deps.connection.raw
          .prepare(`SELECT * FROM bot_channel_contexts WHERE context_session_id = ?`)
          .get(input.sessionId) as StoredChannelContextRow | undefined;
        if (!ctxRow) return false;

        const assistantTurnId = input.assistantTurnId ?? `assistant:${input.turnId}`;
        const now = this.deps.now();

        const claimed = this.deps.connection.withImmediate(() => {
          const res = this.deps.connection.raw
            .prepare(
              `INSERT OR IGNORE INTO bot_channel_deliveries (
                context_session_id, assistant_turn_id, connection_id, chat_id, status, created_at
              ) VALUES (?, ?, ?, ?, 'pending', ?)`
            )
            .run(input.sessionId, assistantTurnId, ctxRow.connection_id, ctxRow.chat_id, now);
          if (res.changes > 0) {
            this.pruneDeliveriesForConnection(ctxRow.connection_id);
          }
          return res.changes > 0;
        });
        if (!claimed) return false;

        const extracted = await this.deps.extractAssistantOutcome(input.sessionId, assistantTurnId);
        const isFailure = input.outcomeKind === 'failed' || input.outcomeKind === 'unknown';
        const providerLabel = this.pluginDisplayName(ctxRow.plugin_id);

        const botMessages = extracted.botMessages ?? [];
        const alreadyDeliveredIds = new Set<string>();
        if (botMessages.length > 0) {
          const msgKeys = botMessages.map((m) => `msg:${m.id}`);
          const placeholders = msgKeys.map(() => '?').join(', ');
          const sentRows = this.deps.connection.raw
            .prepare(
              `SELECT assistant_turn_id FROM bot_channel_deliveries
           WHERE context_session_id = ? AND assistant_turn_id IN (${placeholders}) AND status = 'sent'`
            )
            .all(input.sessionId, ...msgKeys) as Array<{ assistant_turn_id: string }>;
          for (const row of sentRows) {
            alreadyDeliveredIds.add(row.assistant_turn_id.slice('msg:'.length));
          }
        }

        let replyText = '';
        let replyCard: ConnectorOutboundRichCard | undefined;
        if (isFailure) {
          replyText = formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
        } else if (botMessages.length > 0) {
          const unsentMessages = botMessages.filter((m) => !alreadyDeliveredIds.has(m.id));
          const unsentParts = unsentMessages
            .map((m) => formatBotMessageText(m.body, m.card))
            .filter(Boolean);
          replyText = unsentParts.join('\n\n').trim();
          if (
            unsentMessages.length === 1 &&
            (unsentMessages[0]?.card || unsentMessages[0]?.actions?.length)
          ) {
            replyCard = this.registerInteractiveCardActions({
              ctxRow,
              body: unsentMessages[0].body,
              card: unsentMessages[0].card,
              actions: unsentMessages[0].actions,
            });
          }
        } else {
          replyText = formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);
          if (extracted.card || extracted.actions?.length) {
            replyCard = this.registerInteractiveCardActions({
              ctxRow,
              body: extracted.body,
              card: extracted.card,
              actions: extracted.actions,
            });
          }
          // Safety net for weaker models that delegate via lody_session_create / lody_session_chat
          // and end their turn without calling lody_bot_send_message or emitting fallback text.
          if (!replyText && input.outcomeKind === 'succeeded' && extracted.dispatchedWork) {
            replyText = '已收到并派发后台任务处理，完成后会在这里同步结果。';
          }
        }

        const hadPriorLiveDelivery = alreadyDeliveredIds.size > 0;
        let remoteMessageId: string | undefined;
        let deliveryError: string | undefined;

        if (replyText) {
          const delivered = await this.deliverTextToChannel({
            ctxRow,
            sessionId: input.sessionId,
            candidateTurnIds: [input.turnId, ...(input.originTurnIds ?? [])],
            text: replyText,
            ...(replyCard ? { card: replyCard } : {}),
            idempotencyKey: `out:${ctxRow.connection_id}:${assistantTurnId}`,
          });
          remoteMessageId = delivered.remoteMessageId;
          deliveryError = delivered.deliveryError;
        }

        const finalSummaryText =
          replyText || formatOutboundReplyText(extracted, input.outcomeKind, input.errorMessage);

        this.deps.connection.withImmediate(() => {
          this.deps.connection.raw
            .prepare(
              `UPDATE bot_channel_deliveries
           SET remote_message_id = ?, status = ?, error = ?
           WHERE context_session_id = ? AND assistant_turn_id = ?`
            )
            .run(
              remoteMessageId ?? null,
              !replyText && !hadPriorLiveDelivery ? 'skipped' : deliveryError ? 'failed' : 'sent',
              deliveryError ?? null,
              input.sessionId,
              assistantTurnId
            );
        });

        if (ctxRow.work_item_id) {
          const botId = (ctxRow.bot_id as BotId | null) ?? null;
          await this.upsertChannelWorkItem({
            botId,
            primarySessionId: ctxRow.primary_session_id as SessionId,
            workItemId: ctxRow.work_item_id,
            updater: (existing) => ({
              id: ctxRow.work_item_id!,
              ...(existing?.taskNumber !== undefined ? { taskNumber: existing.taskNumber } : {}),
              title: existing?.title || ctxRow.title,
              stage: isFailure || deliveryError ? 'blocked' : 'review',
              origin: 'channel',
              pluginId: ctxRow.plugin_id as ConnectorPluginId,
              contextSessionId: input.sessionId,
              summary: finalSummaryText ? summarizeLine(finalSummaryText, 240) : existing?.summary,
              progressNote: deliveryError
                ? `Failed to deliver reply to ${providerLabel}: ${deliveryError}`.slice(0, 260)
                : isFailure
                  ? 'Channel turn failed'
                  : `Replied in ${providerLabel}`,
              ...(deliveryError ? { pendingAction: `Check ${providerLabel} connection` } : {}),
              mode: existing?.mode ?? 'delegated',
              createdAt: existing?.createdAt ?? ctxRow.created_at,
              updatedAt: now,
            }),
          });
        }

        return true;
      })()
    );
  }

  /**
   * Verifies that `connectionId` exists and belongs to the given Bot (or returns `false` if absent/other Bot).
   */
  connectionBelongsToBot(
    connectionId: string,
    botSessionId: SessionId,
    botId: BotId | null
  ): boolean {
    const row = this.getRow(connectionId);
    if (!row) return false;
    return this.rowBelongsToBot(row, botSessionId, botId);
  }

  /**
   * Best-effort discovery of joined group chats for all active connections on a Bot
   * (e.g. Feishu `GET /open-apis/im/v1/chats`), merging them into `bot_connector_groups`.
   */
  async refreshDiscoveredGroups(botSessionId: SessionId, botId: BotId | null): Promise<void> {
    if (this.isDisposingOrDisposed) return;
    await this.trackInflight(
      (async () => {
        const rows = this.listRowsForBot(botSessionId, botId);
        const now = this.deps.now();
        for (const row of rows) {
          if (this.isDisposingOrDisposed) return;
          if (!row.enabled) continue;
          const listChats = this.activeHandles.get(row.id)?.messenger?.listChats;
          if (!listChats) continue;
          const chats = await listChats().catch(() => []);
          if (this.isDisposingOrDisposed) return;
          if (chats.length === 0) continue;
          this.deps.connection.withImmediate(() => {
            const stmt = this.deps.connection.raw.prepare(
              `INSERT INTO bot_connector_groups (connection_id, chat_id, tenant_key, title, last_seen_at)
           VALUES (?, ?, '', ?, ?)
           ON CONFLICT(connection_id, chat_id) DO UPDATE SET
             title = COALESCE(excluded.title, bot_connector_groups.title),
             last_seen_at = MAX(bot_connector_groups.last_seen_at, excluded.last_seen_at)`
            );
            for (const chat of chats) {
              const cleanId = chat.chatId.trim();
              if (!cleanId) continue;
              stmt.run(row.id, cleanId, chat.title?.trim() || null, now);
            }
          });
        }
      })()
    );
  }

  /**
   * Proactively pushes a formatted summary (e.g. from a GitHub/Schedule/Webhook Trigger)
   * to a configured channel target belonging to the SAME Bot, with per-key idempotency.
   */
  async deliverProactiveMessage(args: {
    botSessionId: SessionId;
    botId: BotId | null;
    target: BotTriggerDeliveryTarget;
    text: string;
    card?: ConnectorOutboundRichCard;
    idempotencyKey: string;
  }): Promise<{ ok: boolean; remoteMessageId?: string; error?: string }> {
    if (this.isDisposingOrDisposed) return { ok: false, error: 'Connection runtime disposed' };
    return await this.trackInflight(
      (async () => {
        const cleanText = args.text.trim();
        if (!cleanText) return { ok: false, error: 'Empty message text' };

        const row = this.getRow(args.target.connectionId);
        if (!row || !this.rowBelongsToBot(row, args.botSessionId, args.botId)) {
          return { ok: false, error: 'Connection not found for this Bot' };
        }
        if (!row.enabled) {
          return { ok: false, error: 'Connection is paused' };
        }
        const handle = this.activeHandles.get(row.id);
        if (!handle?.messenger) {
          return { ok: false, error: 'Connection messenger unavailable' };
        }

        let chatId: string | undefined;
        if (args.target.kind === 'connection_chat') {
          chatId = args.target.chatId.trim();
        } else {
          const ownerIdentity = this.deps.connection.raw
            .prepare(
              `SELECT * FROM bot_connector_identities
           WHERE connection_id = ? AND lody_user_id = ?
           ORDER BY bound_at DESC
           LIMIT 1`
            )
            .get(row.id, row.owner_user_id || this.deps.userId) as StoredIdentityRow | undefined;
          chatId = ownerIdentity?.dm_chat_id?.trim() || undefined;
          if (!chatId && ownerIdentity) {
            const ctxRow = this.deps.connection.raw
              .prepare(
                `SELECT chat_id FROM bot_channel_contexts
             WHERE connection_id = ? AND chat_type = 'p2p' AND external_user_id = ?
             ORDER BY last_used_at DESC
             LIMIT 1`
              )
              .get(row.id, ownerIdentity.external_user_id) as { chat_id: string } | undefined;
            chatId = ctxRow?.chat_id?.trim() || undefined;
          }
          if (!chatId) {
            return { ok: false, error: 'Owner DM is not paired on this connection yet' };
          }
        }

        const deliveryScope = `trigger-delivery:${row.id}`;
        const now = this.deps.now();
        const claim = this.deps.connection.withImmediate(() => {
          const existingDelivery = this.deps.connection.raw
            .prepare(
              `SELECT status FROM bot_channel_deliveries
           WHERE context_session_id = ? AND assistant_turn_id = ?`
            )
            .get(deliveryScope, args.idempotencyKey) as { status: string } | undefined;
          if (existingDelivery?.status === 'sent') {
            return 'already_sent' as const;
          }
          if (existingDelivery?.status === 'pending') {
            return 'in_flight' as const;
          }
          this.deps.connection.raw
            .prepare(
              `INSERT INTO bot_channel_deliveries (
            context_session_id, assistant_turn_id, connection_id, chat_id, status, created_at
          ) VALUES (?, ?, ?, ?, 'pending', ?)
          ON CONFLICT(context_session_id, assistant_turn_id) DO UPDATE SET
            chat_id = excluded.chat_id,
            status = 'pending',
            error = NULL,
            created_at = excluded.created_at`
            )
            .run(deliveryScope, args.idempotencyKey, row.id, chatId, now);
          this.pruneDeliveriesForConnection(row.id);
          return 'claimed' as const;
        });
        if (claim === 'already_sent') {
          return { ok: true };
        }
        if (claim === 'in_flight') {
          return { ok: false, error: 'Delivery already in progress' };
        }

        try {
          const sent = await handle.messenger.sendMessage({
            chatId,
            text: cleanText,
            ...(args.card ? { card: args.card } : {}),
            idempotencyKey: args.idempotencyKey,
          });
          this.deps.connection.withImmediate(() => {
            this.deps.connection.raw
              .prepare(
                `UPDATE bot_channel_deliveries
             SET remote_message_id = ?, status = 'sent', error = NULL
             WHERE context_session_id = ? AND assistant_turn_id = ?`
              )
              .run(sent.messageId ?? null, deliveryScope, args.idempotencyKey);
          });
          return { ok: true, ...(sent.messageId ? { remoteMessageId: sent.messageId } : {}) };
        } catch (error) {
          const errMsg = (error instanceof Error ? error.message : String(error)).slice(0, 500);
          this.deps.connection.withImmediate(() => {
            this.deps.connection.raw
              .prepare(
                `UPDATE bot_channel_deliveries
             SET status = 'failed', error = ?
             WHERE context_session_id = ? AND assistant_turn_id = ?`
              )
              .run(errMsg, deliveryScope, args.idempotencyKey);
          });
          this.deps.logger.warn(
            `[bot-connections] Proactive trigger delivery failed on ${row.id} (${chatId}): ${errMsg}`
          );
          return { ok: false, error: errMsg };
        }
      })()
    );
  }
}
