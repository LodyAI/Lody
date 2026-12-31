import { randomInt, randomUUID } from 'node:crypto';
import {
  BotConnectionConfigSchema,
  maskExternalId,
  type BotChannelContextSummary,
  type BotConnectionConfig,
  type BotConnectionDoc,
  type BotConnectionGroupSummary,
  type BotConnectionIdentityBinding,
  type BotConnectionPendingPairing,
  type BotConnectionRuntimeStatus,
  type BotId,
  type ConnectorPluginId,
  type MachineId,
  type SessionId,
  type WorkspaceId,
} from '@lody/shared';
import type { LoroDocumentManager } from '@/lib/loro/doc';
import type { OrchestrationConnection } from '@/orchestration/platform/database';
import { formatErrorMessage } from '@/utils/format-error';
import type { Logger } from '@/utils/logger';
import { parseJsonSafely, pruneRowsByLimit } from './dispatch';
import { getChannelPlugin, resolvePluginManifest, type ConnectorPluginRegistry } from './registry';
import type {
  StoredChannelContextRow,
  StoredConnectionRow,
  StoredGroupRow,
  StoredIdentityRow,
  StoredPairingRow,
} from './schema';
import type { BotChannelMediaStore, ConnectorConnectionHandle } from './types';

export const PAIRING_TTL_MS = 10 * 60_000;
export const MAX_PAIRINGS_PER_CONNECTION = 50;
export const PAIRING_MAX_ATTEMPTS = 5;
export const MAX_KNOWN_GROUPS_PER_CONNECTION = 200;
const INBOUND_TURNS_RETENTION_PER_SESSION = 64;
const SEEN_EVENTS_RETENTION_PER_CONNECTION = 2_000;

export interface ChannelRuntimeContext {
  readonly workspaceId: WorkspaceId;
  readonly machineId: MachineId;
  readonly userId: string;
  readonly manager: LoroDocumentManager;
  readonly logger: Logger;
  readonly connection: OrchestrationConnection;
  readonly registry: ConnectorPluginRegistry;
  readonly now: () => number;
  readonly enqueueSessionCheck?: (sessionId: SessionId) => void;
  readonly mediaStore?: BotChannelMediaStore;
  readonly getHandle: (connectionId: string) => ConnectorConnectionHandle | undefined;
  readonly getLiveStatus: (connectionId: string) => BotConnectionRuntimeStatus | undefined;
  readonly trackInflight: <T>(promise: Promise<T>) => Promise<T>;
  readonly onBotMoved?: (connectionId: string) => void;
}

export interface ConnectionStatusSnapshot {
  connections: BotConnectionDoc[];
  connectionRuntimeById: Record<string, BotConnectionRuntimeStatus>;
  pendingPairings: BotConnectionPendingPairing[];
  channelContexts: BotChannelContextSummary[];
  knownGroups: BotConnectionGroupSummary[];
  connectedPlugins: Set<ConnectorPluginId>;
}

export type ConfirmPairingOutcome =
  | { readonly kind: 'no_pending' }
  | { readonly kind: 'mismatch'; readonly remainingAttempts: number }
  | { readonly kind: 'matched'; readonly candidate: StoredPairingRow };

export function getConnectionRow(
  connection: OrchestrationConnection,
  connectionId: string
): StoredConnectionRow | undefined {
  return connection.raw.prepare(`SELECT * FROM bot_connections WHERE id = ?`).get(connectionId) as
    | StoredConnectionRow
    | undefined;
}

export function listConnectionRowsForBot(
  connection: OrchestrationConnection,
  botSessionId: string,
  botId: BotId | null
): StoredConnectionRow[] {
  if (botId) {
    return connection.raw
      .prepare(
        `SELECT * FROM bot_connections
         WHERE bot_id = ? OR (bot_id IS NULL AND bot_session_id = ?)
         ORDER BY created_at ASC`
      )
      .all(botId, botSessionId) as StoredConnectionRow[];
  }
  return connection.raw
    .prepare(`SELECT * FROM bot_connections WHERE bot_session_id = ? ORDER BY created_at ASC`)
    .all(botSessionId) as StoredConnectionRow[];
}

export function findChannelContextBySession(
  connection: OrchestrationConnection,
  contextSessionId: string
): StoredChannelContextRow | undefined {
  return connection.raw
    .prepare(`SELECT * FROM bot_channel_contexts WHERE context_session_id = ?`)
    .get(contextSessionId) as StoredChannelContextRow | undefined;
}

export function parseConnectionConfig(
  raw: string | null | undefined,
  connectionId: string,
  logger: Logger
): BotConnectionConfig | null {
  const parsed = parseJsonSafely<unknown>(raw, (error) => {
    logger.debug(
      `[bot-connections] Malformed config_json for connection ${connectionId}: ${formatErrorMessage(error)}`
    );
  });
  if (parsed === null) return null;
  const validated = BotConnectionConfigSchema.safeParse(parsed);
  return validated.success ? validated.data : null;
}

export function pluginDisplayName(
  registry: ConnectorPluginRegistry,
  pluginId: ConnectorPluginId | string
): string {
  const id = pluginId as ConnectorPluginId;
  return registry.get(id)?.displayName || resolvePluginManifest(registry, id)?.defaultTitle || id;
}

export interface ChannelActorAuthorization {
  readonly identity: StoredIdentityRow | undefined;
  readonly isOwner: boolean;
  readonly hasBoundOwner: boolean;
  readonly isAuthorizedGroup: boolean;
}

/**
 * Single source of truth for inbound message & card-action authorization.
 *
 * Invariant: group authorization requires BOTH a bound owner identity
 * (`lody_user_id === ownerUserId`) AND at least one candidate scope ID matching
 * `allowedGroupIds` (so threads inherit parent-channel allowlists uniformly).
 */
export function authorizeChannelActor(
  connection: OrchestrationConnection,
  args: {
    readonly connectionId: string;
    readonly ownerUserId: string;
    readonly externalUserId: string;
    readonly tenantKey: string;
    readonly chatType: 'p2p' | 'group';
    readonly scopeIds: readonly string[];
    readonly allowedGroupIds: readonly string[];
  }
): ChannelActorAuthorization {
  const identity = findBoundIdentity(
    connection,
    args.connectionId,
    args.externalUserId,
    args.tenantKey
  );
  const isOwner = Boolean(identity && identity.lody_user_id === args.ownerUserId);
  const hasBoundOwner = listConnectionIdentities(connection, args.connectionId).some(
    (bound) => bound.lodyUserId === args.ownerUserId
  );
  const isAuthorizedGroup =
    args.chatType === 'group' &&
    hasBoundOwner &&
    args.scopeIds.some((scopeId) => Boolean(scopeId) && args.allowedGroupIds.includes(scopeId));
  return { identity, isOwner, hasBoundOwner, isAuthorizedGroup };
}

export function listConnectionIdentities(
  connection: OrchestrationConnection,
  connectionId: string
): BotConnectionIdentityBinding[] {
  const rows = connection.raw
    .prepare(`SELECT * FROM bot_connector_identities WHERE connection_id = ? ORDER BY bound_at ASC`)
    .all(connectionId) as StoredIdentityRow[];
  return rows.map((row) => ({
    externalUserId: row.external_user_id,
    tenantKey: row.tenant_key,
    lodyUserId: row.lody_user_id,
    ...(row.display_name ? { displayName: row.display_name } : {}),
    boundAt: row.bound_at,
  }));
}

export function findBoundIdentity(
  connection: OrchestrationConnection,
  connectionId: string,
  externalUserId: string,
  tenantKey: string
): StoredIdentityRow | undefined {
  return connection.raw
    .prepare(
      `SELECT * FROM bot_connector_identities
       WHERE connection_id = ? AND external_user_id = ? AND (tenant_key = ? OR tenant_key = '')
       ORDER BY bound_at DESC
       LIMIT 1`
    )
    .get(connectionId, externalUserId, tenantKey) as StoredIdentityRow | undefined;
}

export function updateBoundIdentityDmChat(
  connection: OrchestrationConnection,
  identity: StoredIdentityRow,
  chatId: string
): void {
  if (!chatId || identity.dm_chat_id === chatId) return;
  connection.withImmediate(() => {
    connection.raw
      .prepare(
        `UPDATE bot_connector_identities
         SET dm_chat_id = ?
         WHERE connection_id = ? AND tenant_key = ? AND external_user_id = ?`
      )
      .run(chatId, identity.connection_id, identity.tenant_key, identity.external_user_id);
  });
}

export function confirmConnectionPairing(
  connection: OrchestrationConnection,
  args: {
    readonly connectionId: string;
    readonly code: string;
    readonly displayName?: string;
    readonly userId: string;
    readonly now: number;
  }
): ConfirmPairingOutcome {
  const { connectionId, code, displayName, userId, now } = args;
  return connection.withImmediate(() => {
    connection.raw
      .prepare(`DELETE FROM bot_connector_pairings WHERE connection_id = ? AND expires_at <= ?`)
      .run(connectionId, now);

    const activePairings = connection.raw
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
      connection.raw
        .prepare(
          `UPDATE bot_connector_pairings SET attempts = attempts + 1 WHERE connection_id = ?`
        )
        .run(connectionId);
      connection.raw
        .prepare(`DELETE FROM bot_connector_pairings WHERE connection_id = ? AND attempts >= ?`)
        .run(connectionId, PAIRING_MAX_ATTEMPTS);
      const remainingRow = connection.raw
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

    connection.raw
      .prepare(`DELETE FROM bot_connector_pairings WHERE pairing_id = ?`)
      .run(candidate.pairing_id);

    connection.raw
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
        userId,
        displayName?.trim() || null,
        candidate.chat_id || null,
        now
      );

    connection.raw
      .prepare(`UPDATE bot_connections SET updated_at = ? WHERE id = ?`)
      .run(now, connectionId);

    return { kind: 'matched' as const, candidate };
  });
}

export function formatPairingFailureMessage(
  outcome: Exclude<ConfirmPairingOutcome, { kind: 'matched' }>,
  providerLabel: string
): string {
  if (outcome.kind === 'no_pending') {
    return `No active pairing code found (expired or not yet requested). Send a new message in ${providerLabel} to get a fresh code.`;
  }
  if (outcome.remainingAttempts > 0) {
    return `Incorrect pairing code (${outcome.remainingAttempts} attempt${outcome.remainingAttempts === 1 ? '' : 's'} remaining). Check the 6-digit code sent in ${providerLabel}.`;
  }
  return `Invalid or expired pairing code. Too many failed attempts — send a new message in ${providerLabel} to get a fresh code.`;
}

export function issueOrReusePairingCode(
  connection: OrchestrationConnection,
  args: {
    readonly connectionId: string;
    readonly pluginId: ConnectorPluginId;
    readonly tenantKey: string;
    readonly externalUserId: string;
    readonly chatId: string;
    readonly now: number;
  }
): StoredPairingRow {
  const { connectionId, pluginId, tenantKey, externalUserId, chatId, now } = args;
  return connection.withImmediate(() => {
    connection.raw
      .prepare(`DELETE FROM bot_connector_pairings WHERE connection_id = ? AND expires_at <= ?`)
      .run(connectionId, now);

    const existingPairing = connection.raw
      .prepare(
        `SELECT * FROM bot_connector_pairings
         WHERE connection_id = ? AND external_user_id = ? AND expires_at > ?
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(connectionId, externalUserId, now) as StoredPairingRow | undefined;

    if (existingPairing) {
      connection.raw
        .prepare(`UPDATE bot_connector_pairings SET chat_id = ? WHERE pairing_id = ?`)
        .run(chatId, existingPairing.pairing_id);
      return existingPairing;
    }

    const pairingRow: StoredPairingRow = {
      pairing_id: `pair_${randomUUID().slice(0, 12)}`,
      connection_id: connectionId,
      plugin_id: pluginId,
      tenant_key: tenantKey,
      external_user_id: externalUserId,
      chat_id: chatId,
      code: String(randomInt(100_000, 1_000_000)),
      attempts: 0,
      expires_at: now + PAIRING_TTL_MS,
      created_at: now,
    };
    connection.raw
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
    pruneRowsByLimit(
      connection.raw,
      'bot_connector_pairings',
      'pairing_id',
      'created_at DESC, rowid DESC',
      'connection_id = ?',
      [connectionId],
      MAX_PAIRINGS_PER_CONNECTION
    );
    return pairingRow;
  });
}

export function claimInboundEventDedup(
  connection: OrchestrationConnection,
  connectionId: string,
  eventKeys: readonly string[],
  now: number
): boolean {
  const uniqueKeys = [...new Set(eventKeys.map((k) => k.trim()).filter(Boolean))];
  if (uniqueKeys.length === 0) return true;
  return connection.withImmediate(() => {
    const checkStmt = connection.raw.prepare(
      `SELECT 1 FROM bot_connector_seen_events WHERE connection_id = ? AND event_key = ?`
    );
    for (const key of uniqueKeys) {
      if (checkStmt.get(connectionId, key)) return false;
    }
    const insertStmt = connection.raw.prepare(
      `INSERT OR IGNORE INTO bot_connector_seen_events (connection_id, event_key, seen_at)
       VALUES (?, ?, ?)`
    );
    for (const key of uniqueKeys) {
      insertStmt.run(connectionId, key, now);
    }
    pruneRowsByLimit(
      connection.raw,
      'bot_connector_seen_events',
      'event_key',
      'seen_at DESC',
      'connection_id = ?',
      [connectionId],
      SEEN_EVENTS_RETENTION_PER_CONNECTION,
      SEEN_EVENTS_RETENTION_PER_CONNECTION + 200
    );
    return true;
  });
}

export function releaseInboundEventDedup(
  connection: OrchestrationConnection,
  connectionId: string,
  eventKeys: readonly string[],
  logger: Logger
): void {
  const uniqueKeys = [...new Set(eventKeys.map((k) => k.trim()).filter(Boolean))];
  if (uniqueKeys.length === 0 || !connection.raw.open) return;
  try {
    connection.withImmediate(() => {
      const stmt = connection.raw.prepare(
        `DELETE FROM bot_connector_seen_events WHERE connection_id = ? AND event_key = ?`
      );
      for (const key of uniqueKeys) {
        stmt.run(connectionId, key);
      }
    });
  } catch (error) {
    logger.debug(
      `[bot-connections] Failed to release inbound dedup keys on ${connectionId}: ${formatErrorMessage(error)}`
    );
  }
}

export function stageChannelInboundTurn(
  connection: OrchestrationConnection,
  args: {
    readonly connectionId: string;
    readonly conversationKey: string;
    readonly contextSessionId: SessionId;
    readonly primarySessionId: SessionId;
    readonly messageId: string;
    readonly threadId: string | null;
    readonly updateContextThreadId: boolean;
    readonly userTurnId: string;
    readonly workItemId: string;
    readonly now: number;
  }
): void {
  connection.withImmediate(() => {
    connection.raw
      .prepare(
        `UPDATE bot_channel_contexts
         SET primary_session_id = ?,
             thread_id = CASE WHEN ? THEN ? ELSE thread_id END,
             last_inbound_message_id = ?,
             last_inbound_user_turn_id = ?,
             work_item_id = ?,
             turn_count = turn_count + 1,
             last_used_at = ?
         WHERE connection_id = ? AND conversation_key = ?`
      )
      .run(
        args.primarySessionId,
        args.updateContextThreadId ? 1 : 0,
        args.threadId,
        args.messageId,
        args.userTurnId,
        args.workItemId,
        args.now,
        args.connectionId,
        args.conversationKey
      );
    connection.raw
      .prepare(
        `INSERT OR REPLACE INTO bot_channel_inbound_turns (
          context_session_id, user_turn_id, message_id, thread_id, created_at
        ) VALUES (?, ?, ?, ?, ?)`
      )
      .run(args.contextSessionId, args.userTurnId, args.messageId, args.threadId, args.now);
    pruneRowsByLimit(
      connection.raw,
      'bot_channel_inbound_turns',
      'user_turn_id',
      'created_at DESC',
      'context_session_id = ?',
      [args.contextSessionId],
      INBOUND_TURNS_RETENTION_PER_SESSION
    );
  });
}

function readAllowedGroupIds(
  db: OrchestrationConnection['raw'],
  connectionId: string
): readonly string[] {
  const row = db
    .prepare(`SELECT config_json FROM bot_connections WHERE id = ?`)
    .get(connectionId) as { config_json: string } | undefined;
  const parsed = parseJsonSafely<unknown>(row?.config_json);
  const validated = parsed !== null ? BotConnectionConfigSchema.safeParse(parsed) : null;
  return validated?.success ? validated.data.channel.allowedGroupIds : [];
}

/**
 * Bounds `bot_connector_groups` to `MAX_KNOWN_GROUPS_PER_CONNECTION` rows per connection,
 * evicting oldest unallowlisted groups first while never evicting `allowedGroupIds`
 * (schema-capped at 200 in `BotConnectionConfigSchema`).
 */
export function pruneKnownGroups(db: OrchestrationConnection['raw'], connectionId: string): void {
  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM bot_connector_groups WHERE connection_id = ?`)
    .get(connectionId) as { cnt: number };
  if (countRow.cnt <= MAX_KNOWN_GROUPS_PER_CONNECTION) return;
  const protectedIds = [
    ...new Set(
      readAllowedGroupIds(db, connectionId)
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  ];
  const unallowedLimit = Math.max(0, MAX_KNOWN_GROUPS_PER_CONNECTION - protectedIds.length);
  const whereClause =
    protectedIds.length > 0
      ? `connection_id = ? AND chat_id NOT IN (${protectedIds.map(() => '?').join(', ')})`
      : 'connection_id = ?';
  pruneRowsByLimit(
    db,
    'bot_connector_groups',
    'chat_id',
    'last_seen_at DESC, rowid DESC',
    whereClause,
    [connectionId, ...protectedIds],
    unallowedLimit
  );
}

export async function recordKnownGroup(
  connection: OrchestrationConnection,
  handle: ConnectorConnectionHandle | undefined,
  args: {
    readonly connectionId: string;
    readonly chatId: string;
    readonly tenantKey: string;
    readonly knownTitle?: string;
    readonly now: number;
  }
): Promise<string | undefined> {
  const existing = connection.raw
    .prepare(`SELECT title FROM bot_connector_groups WHERE connection_id = ? AND chat_id = ?`)
    .get(args.connectionId, args.chatId) as { title: string | null } | undefined;
  let title = args.knownTitle?.trim() || existing?.title?.trim() || undefined;
  if (!title) {
    title =
      (await handle?.messenger?.getChatTitle?.(args.chatId).catch(() => undefined))?.trim() ||
      undefined;
  }
  connection.withImmediate(() => {
    connection.raw
      .prepare(
        `INSERT INTO bot_connector_groups (connection_id, chat_id, tenant_key, title, last_seen_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(connection_id, chat_id) DO UPDATE SET
           tenant_key = CASE WHEN excluded.tenant_key != '' THEN excluded.tenant_key ELSE bot_connector_groups.tenant_key END,
           title = COALESCE(excluded.title, bot_connector_groups.title),
           last_seen_at = excluded.last_seen_at`
      )
      .run(args.connectionId, args.chatId, args.tenantKey, title ?? null, args.now);
    pruneKnownGroups(connection.raw, args.connectionId);
  });
  return title;
}

export function toConnectionDoc(
  ctx: Pick<ChannelRuntimeContext, 'connection' | 'registry' | 'machineId' | 'logger'>,
  row: StoredConnectionRow
): BotConnectionDoc | null {
  try {
    const config = parseConnectionConfig(row.config_json, row.id, ctx.logger);
    if (!config) return null;
    const plugin = getChannelPlugin(ctx.registry, config.pluginId);
    const accountLabel = plugin?.formatConnectionSummary(config);
    const boundIdentities = listConnectionIdentities(ctx.connection, row.id);
    const boundIdentityCount = boundIdentities.length;
    return {
      id: row.id,
      pluginId: row.plugin_id as ConnectorPluginId,
      title: row.title,
      enabled: row.enabled !== 0,
      machineId: ctx.machineId,
      config,
      ...(accountLabel ? { accountLabel } : {}),
      ...(row.remote_bot_name ? { remoteBotName: row.remote_bot_name } : {}),
      ...(row.remote_bot_id ? { remoteBotId: row.remote_bot_id } : {}),
      boundIdentities,
      boundIdentityCount,
      ...(row.last_connected_at !== null ? { lastConnectedAt: row.last_connected_at } : {}),
      ...(row.last_error ? { lastError: row.last_error } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  } catch (error) {
    ctx.logger.debug(
      `[bot-connections] Failed to build connection doc for ${row.id}: ${formatErrorMessage(error)}`
    );
    return null;
  }
}

export function readConnectionStatusSnapshot(
  ctx: ChannelRuntimeContext,
  botSessionId: string,
  botId: BotId | null
): ConnectionStatusSnapshot {
  const now = ctx.now();
  const rows = listConnectionRowsForBot(ctx.connection, botSessionId, botId);
  const connections: BotConnectionDoc[] = [];
  const connectionRuntimeById: Record<string, BotConnectionRuntimeStatus> = {};
  const connectedPlugins = new Set<ConnectorPluginId>();
  const connectionIds: string[] = [];

  for (const row of rows) {
    connectionIds.push(row.id);
    const doc = toConnectionDoc(ctx, row);
    if (doc) connections.push(doc);
    const live = ctx.getHandle(row.id)?.getRuntimeStatus() ?? ctx.getLiveStatus(row.id);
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
    const pairingRows = ctx.connection.raw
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

    const contextRows = ctx.connection.raw
      .prepare(
        `SELECT * FROM bot_channel_contexts
         WHERE connection_id IN (${placeholders})
         ORDER BY last_used_at DESC
         LIMIT 24`
      )
      .all(...connectionIds) as StoredChannelContextRow[];
    for (const item of contextRows) {
      channelContexts.push({
        connectionId: item.connection_id,
        conversationKey: item.conversation_key,
        contextSessionId: item.context_session_id as SessionId,
        pluginId: item.plugin_id as ConnectorPluginId,
        chatType: item.chat_type,
        title: item.title,
        ...(item.work_item_id ? { workItemId: item.work_item_id } : {}),
        turnCount: item.turn_count,
        lastUsedAt: item.last_used_at,
      });
      if (item.chat_type === 'group') {
        const groupChatId = item.group_scope_id?.trim() || item.chat_id;
        const mapKey = `${item.connection_id}:${groupChatId}`;
        if (!knownGroupsMap.has(mapKey)) {
          knownGroupsMap.set(mapKey, {
            connectionId: item.connection_id,
            chatId: groupChatId,
            ...(item.title ? { title: item.title } : {}),
            lastSeenAt: item.last_used_at,
          });
        }
      }
    }

    const groupRows = ctx.connection.raw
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
