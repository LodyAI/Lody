import { z } from 'zod';
import { escapeJsonForXmlTag, formatJsonTagEnvelope } from './bot-envelope';
import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { MachineId, SessionId } from './ids';

const CONNECTOR_PLUGIN_IDS = [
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

const CONNECTOR_CAPABILITIES = ['channel', 'trigger', 'tool'] as const;
export type ConnectorCapability = (typeof CONNECTOR_CAPABILITIES)[number];

const BOT_CHANNEL_ACCESS_POLICIES = ['owner_only', 'workspace_members'] as const;
const BotChannelAccessPolicySchema = z.enum(BOT_CHANNEL_ACCESS_POLICIES);

/**
 * Shared bidirectional IM channel routing and access-control settings common to
 * all channel-capable connectors (Feishu, Slack, Telegram, Discord, etc.).
 */
const BotChannelSettingsSchema = z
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

const BotConnectionSettingValueSchema = z.union([
  z.string().max(512),
  z.number().finite(),
  z.boolean(),
]);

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
const BOT_CONNECTION_STATES = [
  'connecting',
  'connected',
  'reconnecting',
  'error',
  'disconnected',
  'paused',
] as const;
const BotConnectionStateSchema = z.enum(BOT_CONNECTION_STATES);
export type BotConnectionState = z.infer<typeof BotConnectionStateSchema>;

const BotConnectionIdentityBindingSchema = z
  .object({
    externalUserId: z.string().trim().min(1).max(160),
    tenantKey: z.string().trim().max(160).default(''),
    lodyUserId: z.string().trim().min(1).max(160),
    displayName: z.string().trim().max(120).optional(),
    boundAt: z.number().finite().nonnegative(),
  })
  .strict();
export type BotConnectionIdentityBinding = z.infer<typeof BotConnectionIdentityBindingSchema>;

const BOT_CONNECTION_ACCOUNT_LABEL_MAX_CHARS = 256;
const BOT_CONNECTION_REMOTE_BOT_NAME_MAX_CHARS = 160;
const BOT_CONNECTION_REMOTE_BOT_ID_MAX_CHARS = 160;

export const BotConnectionDocSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    pluginId: ConnectorPluginIdSchema,
    title: z.string().max(160),
    enabled: z.boolean(),
    machineId: z.string().trim().min(1).max(128),
    config: BotConnectionConfigSchema,
    accountLabel: z.string().max(BOT_CONNECTION_ACCOUNT_LABEL_MAX_CHARS).optional(),
    remoteBotName: z.string().max(BOT_CONNECTION_REMOTE_BOT_NAME_MAX_CHARS).optional(),
    remoteBotId: z.string().max(BOT_CONNECTION_REMOTE_BOT_ID_MAX_CHARS).optional(),
    boundIdentities: z.array(BotConnectionIdentityBindingSchema),
    boundIdentityCount: z.number().int().nonnegative().optional(),
    lastConnectedAt: z.number().finite().nonnegative().optional(),
    lastError: z.string().max(500).optional(),
    createdAt: z.number().finite().nonnegative(),
    updatedAt: z.number().finite().nonnegative(),
  })
  .strict()
  .refine((d) => d.pluginId === d.config.pluginId, {
    message: 'pluginId must match config.pluginId',
  });

/**
 * Non-sensitive projection of a persistent Connector Connection stored in
 * Workspace Flock (`['botConnection', botId, connectionId]`).
 *
 * One Connection owns the persistent external transport and serves both
 * bidirectional Channel conversations and event-driven Triggers without
 * duplicating connections or leaking secrets.
 */
export type BotConnectionDoc = Readonly<
  Omit<z.infer<typeof BotConnectionDocSchema>, 'machineId'> & {
    machineId: MachineId;
  }
>;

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

interface ExternalConversationRef {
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
  readonly parentMessageId?: string;
  readonly messageId: string;
}

export type ExternalMessageFileKind = 'file' | 'video' | 'audio';
export type ExternalMessageAttachmentKind = 'image' | ExternalMessageFileKind;

/**
 * Provider-neutral inbound media/file attachment reference.
 * Discriminated on `kind` so image-only vs file/media-only metadata cannot drift.
 */
export type ExternalMessageAttachmentRef =
  | {
      readonly kind: 'image';
      /** Provider-owned image resource identifier (e.g. Feishu `image_key`). */
      readonly resourceKey: string;
      /** Provider message ID that owns this resource. */
      readonly messageId: string;
      readonly fileName?: string;
    }
  | {
      readonly kind: ExternalMessageFileKind;
      /** Provider-owned file/media resource identifier (e.g. Feishu `file_key`). */
      readonly resourceKey: string;
      /** Provider message ID that owns this resource. */
      readonly messageId: string;
      readonly fileName?: string;
      readonly durationMs?: number;
    };

export interface ExternalQuotedMessage {
  readonly messageId: string;
  readonly messageType: string;
  readonly text: string;
  readonly senderId?: string;
  readonly senderType?: string;
  readonly senderName?: string;
  readonly createdAt?: number;
  readonly deleted?: boolean;
  readonly attachments?: readonly ExternalMessageAttachmentRef[];
}

export interface ExternalConversationMessage {
  readonly ref: ExternalConversationRef;
  readonly eventId?: string;
  readonly occurredAt: number;
  readonly text: string;
  readonly messageType: string;
  readonly mentionedBot?: boolean;
  readonly attachments?: readonly ExternalMessageAttachmentRef[];
  readonly quotedMessage?: ExternalQuotedMessage;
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

export function maskExternalId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) return trimmed;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

export function getBotConnectionBoundIdentityCount(
  connection: Pick<BotConnectionDoc, 'boundIdentities' | 'boundIdentityCount'>
): number {
  return Math.max(connection.boundIdentityCount ?? 0, connection.boundIdentities.length);
}

/**
 * Strips raw external identity bindings before projecting a connection into
 * workspace-wide Flock; full `boundIdentities` are served only on demand over
 * the owner-checked `session/bot-triggers` daemon RPC.
 */
export function toBotConnectionFlockProjection(doc: BotConnectionDoc): BotConnectionDoc {
  return {
    ...doc,
    boundIdentities: [],
    boundIdentityCount: getBotConnectionBoundIdentityCount(doc),
  };
}

export function normalizeBotConnectionDoc(
  raw: unknown,
  fallbackId?: string
): BotConnectionDoc | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : typeof fallbackId === 'string' && fallbackId.trim()
        ? fallbackId.trim()
        : '';
  const pluginParsed = ConnectorPluginIdSchema.safeParse(raw.pluginId);
  const configParsed = BotConnectionConfigSchema.safeParse(raw.config);
  const machineId =
    typeof raw.machineId === 'string' && raw.machineId.trim()
      ? (raw.machineId.trim() as MachineId)
      : '';
  if (!id || !pluginParsed.success || !configParsed.success || !machineId) return undefined;
  if (configParsed.data.pluginId !== pluginParsed.data) return undefined;

  const rawBoundIdentityCount =
    typeof raw.boundIdentityCount === 'number' &&
    Number.isSafeInteger(raw.boundIdentityCount) &&
    raw.boundIdentityCount >= 0
      ? raw.boundIdentityCount
      : 0;
  let legacyBoundIdentityCount = 0;
  if (Array.isArray(raw.boundIdentities)) {
    for (const candidate of raw.boundIdentities) {
      if (BotConnectionIdentityBindingSchema.safeParse(candidate).success) {
        legacyBoundIdentityCount += 1;
      }
    }
  }
  const boundIdentityCount = Math.max(rawBoundIdentityCount, legacyBoundIdentityCount);

  const accountLabel = normalizeBoundedText(
    raw.accountLabel,
    BOT_CONNECTION_ACCOUNT_LABEL_MAX_CHARS
  );
  const remoteBotName = normalizeBoundedText(
    raw.remoteBotName,
    BOT_CONNECTION_REMOTE_BOT_NAME_MAX_CHARS
  );
  const remoteBotId = normalizeBoundedText(raw.remoteBotId, BOT_CONNECTION_REMOTE_BOT_ID_MAX_CHARS);
  const lastConnectedAt = normalizeNonNegativeTimestamp(raw.lastConnectedAt);
  const lastError = normalizeBoundedText(raw.lastError, 500);

  return {
    id,
    pluginId: pluginParsed.data,
    title: normalizeBoundedText(raw.title, 160) ?? id,
    enabled: raw.enabled !== false,
    machineId,
    config: configParsed.data,
    ...(accountLabel ? { accountLabel } : {}),
    ...(remoteBotName ? { remoteBotName } : {}),
    ...(remoteBotId ? { remoteBotId } : {}),
    boundIdentities: [],
    boundIdentityCount,
    ...(lastConnectedAt !== undefined ? { lastConnectedAt } : {}),
    ...(lastError ? { lastError } : {}),
    createdAt: normalizeNonNegativeTimestamp(raw.createdAt, 0),
    updatedAt: normalizeNonNegativeTimestamp(raw.updatedAt, 0),
  };
}

interface BotChannelMessageHeader {
  v: 1;
  pluginId: ConnectorPluginId;
  connectionId: string;
  chatType: 'p2p' | 'group';
  chatId: string;
  messageId: string;
  parentMessageId?: string;
  senderId: string;
  senderName?: string;
  verifiedOwner: boolean;
  attachedImageCount?: number;
  attachedQuotedImageCount?: number;
  imageWarnings?: readonly string[];
  attachedFileCount?: number;
  attachedQuotedFileCount?: number;
  fileWarnings?: readonly string[];
}

const CHANNEL_MSG_TAG = 'bot_channel_message';
const CHANNEL_MSG_OPEN = `<${CHANNEL_MSG_TAG}>`;
const CHANNEL_MSG_CLOSE = `</${CHANNEL_MSG_TAG}>`;
const QUOTED_MSG_OPEN = '<quoted_message>';
const QUOTED_MSG_CLOSE = '</quoted_message>';
const MAX_QUOTED_MESSAGE_CHARS = 2_000;

function formatQuotedMessageBlock(
  quoted: ExternalQuotedMessage,
  attachedQuotedImageCount?: number,
  attachedQuotedFileCount?: number
): string | null {
  const rawText = quoted.deleted ? '[deleted message]' : quoted.text.trim();
  if (!rawText && !attachedQuotedImageCount && !attachedQuotedFileCount) return null;
  const fallbackLabel = attachedQuotedImageCount ? '[图片]' : '[文件]';
  const effectiveText = rawText || fallbackLabel;
  const boundedText =
    effectiveText.length > MAX_QUOTED_MESSAGE_CHARS
      ? `${effectiveText.slice(0, MAX_QUOTED_MESSAGE_CHARS - 1).trimEnd()}…`
      : effectiveText;
  const safeText = boundedText
    .replaceAll(CHANNEL_MSG_OPEN, '&lt;bot_channel_message&gt;')
    .replaceAll(CHANNEL_MSG_CLOSE, '&lt;/bot_channel_message&gt;')
    .replaceAll(QUOTED_MSG_OPEN, '&lt;quoted_message&gt;')
    .replaceAll(QUOTED_MSG_CLOSE, '&lt;/quoted_message&gt;')
    .replace(/<\/quoted_message/gi, '&lt;/quoted_message');
  const meta: Record<string, unknown> = {
    messageId: quoted.messageId,
    messageType: quoted.messageType,
    ...(quoted.senderType ? { senderType: quoted.senderType } : {}),
    ...(quoted.senderName ? { senderName: quoted.senderName } : {}),
    ...(quoted.senderId ? { senderId: quoted.senderId } : {}),
    ...(quoted.deleted ? { deleted: true } : {}),
    ...(attachedQuotedImageCount && attachedQuotedImageCount > 0
      ? { attachedImageCount: attachedQuotedImageCount }
      : {}),
    ...(attachedQuotedFileCount && attachedQuotedFileCount > 0
      ? { attachedFileCount: attachedQuotedFileCount }
      : {}),
  };
  return [
    `${QUOTED_MSG_OPEN}${escapeJsonForXmlTag(JSON.stringify(meta))}`,
    safeText,
    QUOTED_MSG_CLOSE,
  ].join('\n');
}

export interface BotChannelAttachmentPromptSummary {
  readonly messageCount?: number;
  readonly quotedCount?: number;
  readonly warnings?: readonly string[];
}

export function formatBotChannelMessagePrompt(args: {
  message: ExternalConversationMessage;
  verifiedOwner: boolean;
  images?: BotChannelAttachmentPromptSummary;
  files?: BotChannelAttachmentPromptSummary;
}): string {
  const { ref } = args.message;
  const attachedImageCount =
    args.images?.messageCount && args.images.messageCount > 0
      ? args.images.messageCount
      : undefined;
  const attachedQuotedImageCount =
    args.images?.quotedCount && args.images.quotedCount > 0 ? args.images.quotedCount : undefined;
  const imageWarnings = args.images?.warnings?.filter(Boolean);
  const attachedFileCount =
    args.files?.messageCount && args.files.messageCount > 0 ? args.files.messageCount : undefined;
  const attachedQuotedFileCount =
    args.files?.quotedCount && args.files.quotedCount > 0 ? args.files.quotedCount : undefined;
  const fileWarnings = args.files?.warnings?.filter(Boolean);
  const header: BotChannelMessageHeader = {
    v: 1,
    pluginId: ref.pluginId,
    connectionId: ref.connectionId,
    chatType: ref.chatType,
    chatId: ref.chatId,
    messageId: ref.messageId,
    ...(ref.parentMessageId ? { parentMessageId: ref.parentMessageId } : {}),
    senderId: ref.senderId,
    ...(ref.senderName ? { senderName: ref.senderName } : {}),
    verifiedOwner: args.verifiedOwner,
    ...(attachedImageCount !== undefined ? { attachedImageCount } : {}),
    ...(attachedQuotedImageCount !== undefined ? { attachedQuotedImageCount } : {}),
    ...(imageWarnings && imageWarnings.length > 0 ? { imageWarnings } : {}),
    ...(attachedFileCount !== undefined ? { attachedFileCount } : {}),
    ...(attachedQuotedFileCount !== undefined ? { attachedQuotedFileCount } : {}),
    ...(fileWarnings && fileWarnings.length > 0 ? { fileWarnings } : {}),
  };
  const parts = [formatJsonTagEnvelope(CHANNEL_MSG_TAG, header)];
  const quotedBlock = args.message.quotedMessage
    ? formatQuotedMessageBlock(
        args.message.quotedMessage,
        attachedQuotedImageCount,
        attachedQuotedFileCount
      )
    : null;
  if (quotedBlock) {
    parts.push(quotedBlock);
  }
  const userText = args.message.text.trim();
  if (userText) {
    parts.push(userText);
  }
  return parts.join('\n');
}
