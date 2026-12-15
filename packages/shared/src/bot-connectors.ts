import { z } from 'zod';
import type { MachineId, SessionId } from './ids';

export const CONNECTOR_PLUGIN_IDS = [
  'schedule',
  'github',
  'feishu',
  'linear',
  'slack',
  'gmail',
  'webhook',
] as const;

export const ConnectorPluginIdSchema = z.enum(CONNECTOR_PLUGIN_IDS);
export type ConnectorPluginId = z.infer<typeof ConnectorPluginIdSchema>;

export const CONNECTOR_CAPABILITIES = ['channel', 'trigger', 'tool'] as const;
export const ConnectorCapabilitySchema = z.enum(CONNECTOR_CAPABILITIES);
export type ConnectorCapability = z.infer<typeof ConnectorCapabilitySchema>;

export const BOT_CHANNEL_ACCESS_POLICIES = ['owner_only', 'workspace_members'] as const;
export const BotChannelAccessPolicySchema = z.enum(BOT_CHANNEL_ACCESS_POLICIES);
export type BotChannelAccessPolicy = z.infer<typeof BotChannelAccessPolicySchema>;

/**
 * Shared bidirectional IM channel routing and access-control settings common to
 * all channel-capable connectors (Feishu, Slack, Telegram, Discord, etc.).
 */
export const BotChannelSettingsSchema = z
  .object({
    enableDm: z.boolean().default(true),
    enableGroupAt: z.boolean().default(false),
    replyToMessage: z.boolean().default(true),
    accessPolicy: BotChannelAccessPolicySchema.default('owner_only'),
    /** External group chat IDs explicitly authorized by the Bot owner for all group members to @mention the Bot. */
    allowedGroupIds: z.array(z.string().trim().min(1).max(160)).max(200).default([]),
  })
  .strict();
export type BotChannelSettings = z.infer<typeof BotChannelSettingsSchema>;

export const BotConnectionSettingValueSchema = z.union([
  z.string().max(512),
  z.number().finite(),
  z.boolean(),
]);
export type BotConnectionSettingValue = z.infer<typeof BotConnectionSettingValueSchema>;

/**
 * Plugin-agnostic non-sensitive connection configuration.
 *
 * Provider-specific non-secret fields live under `settings` and are validated by
 * each connector plugin's own `validateConnectionConfig` hook; shared channel
 * behavior lives under `channel`.
 */
export const BotConnectionConfigSchema = z
  .object({
    pluginId: ConnectorPluginIdSchema,
    settings: z
      .record(z.string().trim().min(1).max(64), BotConnectionSettingValueSchema)
      .default({}),
    channel: BotChannelSettingsSchema.default({
      enableDm: true,
      enableGroupAt: false,
      replyToMessage: true,
      accessPolicy: 'owner_only',
      allowedGroupIds: [],
    }),
  })
  .strict();
export type BotConnectionConfig = z.infer<typeof BotConnectionConfigSchema>;

/**
 * Generic sensitive credential map submitted ONLY over authenticated local IPC/RPC
 * when creating, testing, or rotating a connection (e.g. `{ appSecret }` or `{ botToken }`).
 * Never written to Workspace Flock or echoed back in status responses.
 */
export const BotConnectionSecretInputSchema = z.record(
  z.string().trim().min(1).max(64),
  z.string().trim().min(1).max(2048)
);
export type BotConnectionSecretInput = z.infer<typeof BotConnectionSecretInputSchema>;

export const BOT_CONNECTION_STATES = [
  'connecting',
  'connected',
  'reconnecting',
  'error',
  'disconnected',
  'paused',
] as const;
export const BotConnectionStateSchema = z.enum(BOT_CONNECTION_STATES);
export type BotConnectionState = z.infer<typeof BotConnectionStateSchema>;

export const BotConnectionIdentityBindingSchema = z
  .object({
    externalUserId: z.string().trim().min(1).max(160),
    tenantKey: z.string().trim().max(160).default(''),
    lodyUserId: z.string().trim().min(1).max(160),
    displayName: z.string().trim().max(120).optional(),
    boundAt: z.number().finite().nonnegative(),
  })
  .strict();
export type BotConnectionIdentityBinding = z.infer<typeof BotConnectionIdentityBindingSchema>;

export const BotConnectionDocSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    pluginId: ConnectorPluginIdSchema,
    title: z.string().max(160),
    enabled: z.boolean(),
    machineId: z.string().trim().min(1).max(128),
    config: BotConnectionConfigSchema,
    accountLabel: z.string().max(256).optional(),
    remoteBotName: z.string().max(160).optional(),
    remoteBotId: z.string().max(160).optional(),
    boundIdentities: z.array(BotConnectionIdentityBindingSchema),
    lastConnectedAt: z.number().finite().nonnegative().optional(),
    lastError: z.string().max(500).optional(),
    createdAt: z.number().finite().nonnegative(),
    updatedAt: z.number().finite().nonnegative(),
  })
  .strict();

/**
 * Non-sensitive projection of a persistent Connector Connection stored in
 * Workspace Flock (`['botConnection', botId, connectionId]`).
 *
 * One Connection owns the persistent external transport and serves both
 * bidirectional Channel conversations and event-driven Triggers without
 * duplicating connections or leaking secrets.
 */
export interface BotConnectionDoc {
  id: string;
  pluginId: ConnectorPluginId;
  title: string;
  enabled: boolean;
  machineId: MachineId;
  config: BotConnectionConfig;
  /** Optional non-sensitive account/app identifier formatted by the plugin (e.g. masked App ID or workspace). */
  accountLabel?: string;
  remoteBotName?: string;
  remoteBotId?: string;
  boundIdentities: BotConnectionIdentityBinding[];
  lastConnectedAt?: number;
  lastError?: string;
  createdAt: number;
  updatedAt: number;
}

export const BotConnectionRuntimeStatusSchema = z
  .object({
    connectionId: z.string().trim().min(1).max(128),
    state: BotConnectionStateSchema,
    lastConnectedAt: z.number().finite().nonnegative().optional(),
    lastError: z.string().max(500).optional(),
    reconnectAttempts: z.number().int().nonnegative().optional(),
  })
  .strict();
export type BotConnectionRuntimeStatus = z.infer<typeof BotConnectionRuntimeStatusSchema>;

export const BotConnectionPendingPairingSchema = z
  .object({
    pairingId: z.string().trim().min(1).max(128),
    connectionId: z.string().trim().min(1).max(128),
    pluginId: ConnectorPluginIdSchema,
    externalUserIdMasked: z.string().trim().min(1).max(64),
    createdAt: z.number().finite().nonnegative(),
    expiresAt: z.number().finite().nonnegative(),
  })
  .strict();
export type BotConnectionPendingPairing = z.infer<typeof BotConnectionPendingPairingSchema>;

export const BotChannelContextSummarySchema = z
  .object({
    connectionId: z.string().trim().min(1).max(128),
    conversationKey: z.string().trim().min(1).max(200),
    contextSessionId: z.string().trim().min(1).max(128),
    pluginId: ConnectorPluginIdSchema,
    chatType: z.enum(['p2p', 'group']),
    title: z.string().trim().min(1).max(160),
    workItemId: z.string().trim().min(1).max(128).optional(),
    turnCount: z.number().int().nonnegative(),
    lastUsedAt: z.number().finite().nonnegative(),
  })
  .strict();
export type BotChannelContextSummary = Omit<
  z.infer<typeof BotChannelContextSummarySchema>,
  'contextSessionId'
> & {
  contextSessionId: SessionId;
};

export const BotConnectionGroupSummarySchema = z
  .object({
    connectionId: z.string().trim().min(1).max(128),
    chatId: z.string().trim().min(1).max(160),
    title: z.string().trim().max(160).optional(),
    lastSeenAt: z.number().finite().nonnegative(),
  })
  .strict();
export type BotConnectionGroupSummary = z.infer<typeof BotConnectionGroupSummarySchema>;

export interface ExternalConversationRef {
  readonly pluginId: ConnectorPluginId;
  readonly connectionId: string;
  readonly conversationKey: string;
  readonly tenantKey: string;
  readonly chatId: string;
  readonly chatType: 'p2p' | 'group';
  readonly senderId: string;
  readonly senderName?: string;
  readonly threadId?: string;
  readonly rootMessageId?: string;
  readonly messageId: string;
}

export interface ExternalConversationMessage {
  readonly ref: ExternalConversationRef;
  readonly eventId?: string;
  readonly occurredAt: number;
  readonly text: string;
  readonly messageType: string;
  readonly mentionedBot?: boolean;
}

export const BotConnectionUpsertPayloadSchema = z
  .object({
    connectionId: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(1).max(160).optional(),
    enabled: z.boolean().default(true),
    config: BotConnectionConfigSchema,
    secrets: BotConnectionSecretInputSchema.optional(),
  })
  .strict();
export type BotConnectionUpsertPayload = z.infer<typeof BotConnectionUpsertPayloadSchema>;

export function maskExternalId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) return trimmed;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

export function normalizeBotConnectionDoc(
  raw: unknown,
  fallbackId?: string
): BotConnectionDoc | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  const id =
    typeof item.id === 'string' && item.id.trim()
      ? item.id.trim()
      : typeof fallbackId === 'string' && fallbackId.trim()
        ? fallbackId.trim()
        : '';
  const pluginParsed = ConnectorPluginIdSchema.safeParse(item.pluginId);
  const configParsed = BotConnectionConfigSchema.safeParse(item.config);
  const machineId =
    typeof item.machineId === 'string' && item.machineId.trim()
      ? (item.machineId.trim() as MachineId)
      : '';
  if (!id || !pluginParsed.success || !configParsed.success || !machineId) return undefined;
  if (configParsed.data.pluginId !== pluginParsed.data) return undefined;

  const boundIdentities: BotConnectionIdentityBinding[] = [];
  if (Array.isArray(item.boundIdentities)) {
    for (const candidate of item.boundIdentities) {
      const parsed = BotConnectionIdentityBindingSchema.safeParse(candidate);
      if (parsed.success) {
        boundIdentities.push(parsed.data);
      }
    }
  }

  return {
    id,
    pluginId: pluginParsed.data,
    title:
      typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 160) : id,
    enabled: item.enabled !== false,
    machineId,
    config: configParsed.data,
    ...(typeof item.accountLabel === 'string' && item.accountLabel.trim()
      ? { accountLabel: item.accountLabel.trim().slice(0, 128) }
      : {}),
    ...(typeof item.remoteBotName === 'string' && item.remoteBotName.trim()
      ? { remoteBotName: item.remoteBotName.trim().slice(0, 120) }
      : {}),
    ...(typeof item.remoteBotId === 'string' && item.remoteBotId.trim()
      ? { remoteBotId: item.remoteBotId.trim().slice(0, 128) }
      : {}),
    boundIdentities,
    ...(typeof item.lastConnectedAt === 'number' && Number.isFinite(item.lastConnectedAt)
      ? { lastConnectedAt: item.lastConnectedAt }
      : {}),
    ...(typeof item.lastError === 'string' && item.lastError.trim()
      ? { lastError: item.lastError.trim().slice(0, 500) }
      : {}),
    createdAt:
      typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0,
    updatedAt:
      typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : 0,
  };
}

export interface BotChannelMessageHeader {
  v: 1;
  pluginId: ConnectorPluginId;
  connectionId: string;
  chatType: 'p2p' | 'group';
  chatId: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  verifiedOwner: boolean;
}

const CHANNEL_MSG_OPEN = '<bot_channel_message>';
const CHANNEL_MSG_CLOSE = '</bot_channel_message>';

export function formatBotChannelMessagePrompt(args: {
  message: ExternalConversationMessage;
  verifiedOwner: boolean;
}): string {
  const { ref } = args.message;
  const header: BotChannelMessageHeader = {
    v: 1,
    pluginId: ref.pluginId,
    connectionId: ref.connectionId,
    chatType: ref.chatType,
    chatId: ref.chatId,
    messageId: ref.messageId,
    senderId: ref.senderId,
    ...(ref.senderName ? { senderName: ref.senderName } : {}),
    verifiedOwner: args.verifiedOwner,
  };
  return [
    `${CHANNEL_MSG_OPEN}${JSON.stringify(header)}${CHANNEL_MSG_CLOSE}`,
    args.message.text.trim(),
  ].join('\n');
}

export function parseBotChannelMessagePrompt(
  text: string | null | undefined
): { header: BotChannelMessageHeader; body: string } | null {
  if (!text) return null;
  const start = text.indexOf(CHANNEL_MSG_OPEN);
  if (start === -1) return null;
  const end = text.indexOf(CHANNEL_MSG_CLOSE, start + CHANNEL_MSG_OPEN.length);
  if (end === -1) return null;
  try {
    const raw = JSON.parse(text.slice(start + CHANNEL_MSG_OPEN.length, end)) as Record<
      string,
      unknown
    >;
    if (
      raw.v !== 1 ||
      typeof raw.connectionId !== 'string' ||
      typeof raw.chatId !== 'string' ||
      typeof raw.messageId !== 'string' ||
      typeof raw.senderId !== 'string'
    ) {
      return null;
    }
    const pluginParsed = ConnectorPluginIdSchema.safeParse(raw.pluginId);
    if (!pluginParsed.success) return null;
    const chatType = raw.chatType === 'group' ? 'group' : 'p2p';
    const body = text.slice(end + CHANNEL_MSG_CLOSE.length).trim();
    return {
      header: {
        v: 1,
        pluginId: pluginParsed.data,
        connectionId: raw.connectionId,
        chatType,
        chatId: raw.chatId,
        messageId: raw.messageId,
        senderId: raw.senderId,
        ...(typeof raw.senderName === 'string' && raw.senderName
          ? { senderName: raw.senderName }
          : {}),
        verifiedOwner: raw.verifiedOwner === true,
      },
      body,
    };
  } catch {
    return null;
  }
}
