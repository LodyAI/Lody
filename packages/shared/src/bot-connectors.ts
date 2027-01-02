import { z } from 'zod';
import {
  escapeJsonForXmlTag,
  fenceUntrustedText,
  formatJsonTagEnvelope,
  stripUnsafeDisplayCharacters,
} from './bot-envelope';
import type { MachineId, SessionId } from './ids';

const CONNECTOR_PLUGIN_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;

export const ConnectorPluginIdSchema = z
  .string()
  .trim()
  .regex(CONNECTOR_PLUGIN_ID_PATTERN, 'Invalid connector plugin ID');
export type ConnectorPluginId = z.infer<typeof ConnectorPluginIdSchema>;

const CONNECTOR_CAPABILITIES = ['channel', 'trigger', 'tool'] as const;
const ConnectorCapabilitySchema = z.enum(CONNECTOR_CAPABILITIES);
export type ConnectorCapability = z.infer<typeof ConnectorCapabilitySchema>;

const CONNECTOR_PLUGIN_CATEGORIES = [
  'builtin',
  'code',
  'project',
  'communication',
  'mail',
] as const;
const ConnectorPluginCategorySchema = z.enum(CONNECTOR_PLUGIN_CATEGORIES);
export type ConnectorPluginCategory = z.infer<typeof ConnectorPluginCategorySchema>;

const CONNECTOR_DELIVERY_MODES = ['poll', 'push', 'hybrid'] as const;
const ConnectorDeliveryModeSchema = z.enum(CONNECTOR_DELIVERY_MODES);
export type ConnectorDeliveryMode = z.infer<typeof ConnectorDeliveryModeSchema>;

const CONNECTOR_AUTH_KINDS = ['none', 'github', 'oauth', 'secret'] as const;
const ConnectorAuthKindSchema = z.enum(CONNECTOR_AUTH_KINDS);
export type ConnectorAuthKind = z.infer<typeof ConnectorAuthKindSchema>;

const BOT_CHANNEL_ACCESS_POLICIES = ['owner_only', 'workspace_members'] as const;
const BotChannelAccessPolicySchema = z.enum(BOT_CHANNEL_ACCESS_POLICIES);

const BOT_CHANNEL_GROUP_SESSION_SCOPES = ['per_chat', 'per_thread', 'per_user'] as const;
const BotChannelGroupSessionScopeSchema = z.enum(BOT_CHANNEL_GROUP_SESSION_SCOPES);
export type BotChannelGroupSessionScope = z.infer<typeof BotChannelGroupSessionScopeSchema>;

const AllowedGroupIdsSchema = z
  .array(z.string().trim().min(1).max(160))
  .max(200)
  .transform((ids) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  });

const BotChannelSettingsBaseSchema = z
  .object({
    enableDm: z.boolean(),
    enableGroupAt: z.boolean(),
    replyToMessage: z.boolean(),
    accessPolicy: BotChannelAccessPolicySchema,
    /** Conversation isolation granularity for group/channel chats. */
    groupSessionScope: BotChannelGroupSessionScopeSchema,
    /** External group/channel IDs explicitly authorized by the Bot owner for all members to @mention the Bot. */
    allowedGroupIds: AllowedGroupIdsSchema,
  })
  .strict();

/**
 * Shared bidirectional IM channel routing and access-control settings common to
 * all channel-capable connector plugins.
 */
const BotChannelSettingsSchema = z
  .object({
    enableDm: BotChannelSettingsBaseSchema.shape.enableDm.default(true),
    enableGroupAt: BotChannelSettingsBaseSchema.shape.enableGroupAt.default(false),
    replyToMessage: BotChannelSettingsBaseSchema.shape.replyToMessage.default(true),
    accessPolicy: BotChannelSettingsBaseSchema.shape.accessPolicy.default('owner_only'),
    groupSessionScope: BotChannelSettingsBaseSchema.shape.groupSessionScope.default('per_chat'),
    allowedGroupIds: BotChannelSettingsBaseSchema.shape.allowedGroupIds.default([]),
  })
  .strict();
export type BotChannelSettings = z.infer<typeof BotChannelSettingsSchema>;

/** Partial non-secret channel routing patch accepted by `lody_bot_connector` policy updates. */
export const BotChannelSettingsPatchSchema = BotChannelSettingsBaseSchema.partial()
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: 'Provide at least one channel setting to update',
  });
export type BotChannelSettingsPatch = z.infer<typeof BotChannelSettingsPatchSchema>;

const CONNECTOR_SETUP_MODES = ['credentials', 'pairing', 'manage'] as const;
export const ConnectorSetupModeSchema = z.enum(CONNECTOR_SETUP_MODES);
export type ConnectorSetupMode = z.infer<typeof ConnectorSetupModeSchema>;

/**
 * Validated request payload accepted by the `lody.openConnectorSetup` GenUI host capability
 * (Desktop, Web, iOS, and Android). Strictly carries non-secret routing identifiers only;
 * credentials and pairing confirmation happen exclusively inside the trusted native sheet.
 */
export const GenuiConnectorSetupRequestSchema = z
  .object({
    pluginId: ConnectorPluginIdSchema,
    mode: ConnectorSetupModeSchema.default('credentials'),
    connectionId: z.string().trim().min(1).max(128).optional(),
    botId: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
export type GenuiConnectorSetupRequest = z.infer<typeof GenuiConnectorSetupRequestSchema>;

export const DEFAULT_BOT_CHANNEL_SETTINGS: Readonly<BotChannelSettings> = Object.freeze({
  enableDm: true,
  enableGroupAt: false,
  replyToMessage: true,
  accessPolicy: 'owner_only',
  groupSessionScope: 'per_chat',
  allowedGroupIds: [],
});

export function createDefaultBotChannelSettings(
  overrides?: Partial<BotChannelSettings>
): BotChannelSettings {
  return {
    ...DEFAULT_BOT_CHANNEL_SETTINGS,
    allowedGroupIds: [...DEFAULT_BOT_CHANNEL_SETTINGS.allowedGroupIds],
    ...overrides,
  };
}

const ConnectorPluginFieldOptionSchema = z
  .object({
    value: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(120),
    labelKey: z.string().trim().min(1).max(120).optional(),
  })
  .strict();
export type ConnectorPluginFieldOption = z.infer<typeof ConnectorPluginFieldOptionSchema>;

const ConnectorTextFieldSchema = z
  .object({
    key: z.string().trim().min(1).max(64),
    kind: z.literal('text'),
    label: z.string().trim().min(1).max(120),
    labelKey: z.string().trim().min(1).max(120).optional(),
    placeholder: z.string().trim().max(160).optional(),
    placeholderKey: z.string().trim().min(1).max(120).optional(),
    hint: z.string().trim().max(320).optional(),
    hintKey: z.string().trim().min(1).max(120).optional(),
    required: z.boolean().default(false),
    defaultValue: z.string().max(512).optional(),
  })
  .strict();

const ConnectorSelectFieldSchema = z
  .object({
    key: z.string().trim().min(1).max(64),
    kind: z.literal('select'),
    label: z.string().trim().min(1).max(120),
    labelKey: z.string().trim().min(1).max(120).optional(),
    hint: z.string().trim().max(320).optional(),
    hintKey: z.string().trim().min(1).max(120).optional(),
    required: z.boolean().default(false),
    options: z.array(ConnectorPluginFieldOptionSchema).min(1).max(16),
    defaultValue: z.string().max(64).optional(),
  })
  .strict()
  .refine(
    (field) =>
      field.defaultValue === undefined ||
      field.options.some((opt) => opt.value === field.defaultValue),
    {
      message: 'select field defaultValue must match one of its options',
    }
  );

const ConnectorBooleanFieldSchema = z
  .object({
    key: z.string().trim().min(1).max(64),
    kind: z.literal('boolean'),
    label: z.string().trim().min(1).max(120),
    labelKey: z.string().trim().min(1).max(120).optional(),
    hint: z.string().trim().max(320).optional(),
    hintKey: z.string().trim().min(1).max(120).optional(),
    defaultValue: z.boolean().default(false),
  })
  .strict();

/**
 * Discriminated non-secret configuration field schema for schema-driven channel forms.
 * Secrets are strictly separated into `ConnectorSecretFieldSchema` so sensitive
 * credentials can never accidentally land in plaintext `config.settings`.
 */
const ConnectorConfigFieldSchema = z.discriminatedUnion('kind', [
  ConnectorTextFieldSchema,
  ConnectorSelectFieldSchema,
  ConnectorBooleanFieldSchema,
]);
export type ConnectorConfigField = z.infer<typeof ConnectorConfigFieldSchema>;

/** Dedicated secret credential field schema rendered as masked password inputs and sent only in `secrets`. */
const ConnectorSecretFieldSchema = z
  .object({
    key: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(120),
    labelKey: z.string().trim().min(1).max(120).optional(),
    placeholder: z.string().trim().max(160).optional(),
    hint: z.string().trim().max(320).optional(),
    hintKey: z.string().trim().min(1).max(120).optional(),
    required: z.boolean().default(true),
  })
  .strict();
export type ConnectorSecretField = z.infer<typeof ConnectorSecretFieldSchema>;

const ConnectorPluginSetupStepSchema = z
  .object({
    text: z.string().trim().min(1).max(400),
    textKey: z.string().trim().min(1).max(120).optional(),
    codes: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
  })
  .strict();
export type ConnectorPluginSetupStep = z.infer<typeof ConnectorPluginSetupStepSchema>;

const ChannelPluginUiDescriptorSchema = z
  .object({
    accountFieldLabel: z.string().trim().min(1).max(64).optional(),
    connectSubtitle: z.string().trim().min(1).max(240).optional(),
    connectSubtitleKey: z.string().trim().min(1).max(120).optional(),
    defaultEnableGroupAt: z.boolean().default(true),
    defaultGroupSessionScope: BotChannelGroupSessionScopeSchema.default('per_chat'),
    supportsThreads: z.boolean().default(false),
    configFields: z.array(ConnectorConfigFieldSchema).max(16).default([]),
    secretFields: z.array(ConnectorSecretFieldSchema).max(8).default([]),
    setupTitle: z.string().trim().min(1).max(120).optional(),
    setupTitleKey: z.string().trim().min(1).max(120).optional(),
    setupSteps: z.array(ConnectorPluginSetupStepSchema).max(8).default([]),
  })
  .strict()
  .refine((ui) => ui.supportsThreads || ui.defaultGroupSessionScope !== 'per_thread', {
    message: 'defaultGroupSessionScope cannot be per_thread when supportsThreads is false',
  });
export type ChannelPluginUiDescriptor = z.infer<typeof ChannelPluginUiDescriptorSchema>;

export const ConnectorPluginManifestSchema = z
  .object({
    id: ConnectorPluginIdSchema,
    category: ConnectorPluginCategorySchema,
    deliveryMode: ConnectorDeliveryModeSchema,
    capabilities: z.array(ConnectorCapabilitySchema).min(1).max(8),
    status: z.enum(['available', 'coming_soon']),
    authKind: ConnectorAuthKindSchema,
    titleKey: z.string().trim().min(1).max(120),
    defaultTitle: z.string().trim().min(1).max(120),
    descriptionKey: z.string().trim().min(1).max(120),
    defaultDescription: z.string().trim().min(1).max(320),
    channelUi: ChannelPluginUiDescriptorSchema.optional(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const isChannel = manifest.capabilities.includes('channel');
    if (manifest.status === 'available' && isChannel && !manifest.channelUi) {
      ctx.addIssue({
        code: 'custom',
        path: ['channelUi'],
        message: 'available channel plugin manifests must define channelUi',
      });
    }
    if (!isChannel && manifest.channelUi !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['channelUi'],
        message: 'non-channel plugin manifests must not define channelUi',
      });
    }
  });
export type ConnectorPluginManifest = Readonly<z.infer<typeof ConnectorPluginManifestSchema>>;

export type ChannelConnectorPluginManifest = ConnectorPluginManifest & {
  readonly channelUi: ChannelPluginUiDescriptor;
};

export function isChannelConnectorManifest(
  manifest: ConnectorPluginManifest | undefined
): manifest is ChannelConnectorPluginManifest {
  return Boolean(manifest && manifest.capabilities.includes('channel') && manifest.channelUi);
}

/**
 * Merges live plugin manifests with a static catalog fallback without duplicating IDs,
 * preserving primary ordering first and appending unseen fallback entries (such as
 * `coming_soon` items).
 */
export function mergeConnectorPluginManifests(
  primary: readonly ConnectorPluginManifest[] | undefined,
  fallback: readonly ConnectorPluginManifest[]
): readonly ConnectorPluginManifest[] {
  if (!primary || primary.length === 0) return fallback;
  const out: ConnectorPluginManifest[] = [];
  const seen = new Set<string>();
  for (const manifest of primary) {
    if (seen.has(manifest.id)) continue;
    seen.add(manifest.id);
    out.push(manifest);
  }
  for (const manifest of fallback) {
    if (seen.has(manifest.id)) continue;
    seen.add(manifest.id);
    out.push(manifest);
  }
  return out;
}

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
    channel: BotChannelSettingsSchema.default(() => createDefaultBotChannelSettings()),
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
    machineId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .transform((value) => value as MachineId),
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
 * Non-sensitive projection of a persistent Connector Connection stored in host SQLite
 * and returned on demand via `machine/bot-triggers`.
 *
 * One Connection owns the persistent external transport and serves both
 * bidirectional Channel conversations and event-driven Triggers without
 * duplicating connections or leaking secrets.
 */
export type BotConnectionDoc = Readonly<z.infer<typeof BotConnectionDocSchema>>;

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
    contextSessionId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .transform((value) => value as SessionId),
    pluginId: ConnectorPluginIdSchema,
    chatType: z.enum(['p2p', 'group']),
    title: z.string().trim().min(1).max(160),
    workItemId: z.string().trim().min(1).max(128).optional(),
    turnCount: z.number().int().nonnegative(),
    lastUsedAt: z.number().finite().nonnegative(),
  })
  .strict();
export type BotChannelContextSummary = z.infer<typeof BotChannelContextSummarySchema>;

export const BotConnectionGroupSummarySchema = z
  .object({
    connectionId: z.string().trim().min(1).max(128),
    chatId: z.string().trim().min(1).max(160),
    title: z.string().trim().max(160).optional(),
    lastSeenAt: z.number().finite().nonnegative(),
  })
  .strict();
export type BotConnectionGroupSummary = z.infer<typeof BotConnectionGroupSummarySchema>;

interface ExternalConversationRefBase {
  readonly pluginId: ConnectorPluginId;
  readonly connectionId: string;
  readonly conversationKey: string;
  readonly tenantKey: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly senderName?: string;
  readonly rootMessageId?: string;
  readonly parentMessageId?: string;
  readonly messageId: string;
}

/**
 * Discriminated inbound conversation reference.
 * Group-only routing and allowlist scope fields are unrepresentable on DMs (`p2p`).
 */
export type ExternalConversationRef =
  | (ExternalConversationRefBase & {
      readonly chatType: 'p2p';
    })
  | (ExternalConversationRefBase & {
      readonly chatType: 'group';
      readonly threadId?: string;
      /**
       * Ordered external group/channel scope IDs checked against `allowedGroupIds`
       * (e.g. `[threadId, parentChannelId]` for Discord threads so allowing the parent
       * channel authorizes its child threads). Defaults to `[chatId]`.
       */
      readonly authScopeIds?: readonly string[];
      /**
       * Canonical group/channel ID recorded in `knownGroups` for owner authorization UI
       * (e.g. parent channel ID for Discord threads). Defaults to `chatId`.
       */
      readonly groupScopeId?: string;
      /** Optional provider-cached human-readable group/channel title. */
      readonly groupScopeTitle?: string;
    });

export function buildChannelConversationKey(args: {
  readonly chatType: 'p2p' | 'group';
  readonly tenantKey: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly threadId?: string;
  readonly groupSessionScope?: BotChannelGroupSessionScope;
}): string {
  if (args.chatType === 'p2p') {
    return `p2p:${args.tenantKey}:${args.senderId}`;
  }
  const scope = args.groupSessionScope ?? 'per_chat';
  if (scope === 'per_user') {
    return `group:${args.tenantKey}:${args.chatId}:user:${args.senderId}`;
  }
  if (scope === 'per_thread' && args.threadId) {
    return `thread:${args.tenantKey}:${args.threadId}`;
  }
  return `group:${args.tenantKey}:${args.chatId}`;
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
  const safeText = stripUnsafeDisplayCharacters(boundedText)
    .replaceAll(CHANNEL_MSG_OPEN, '&lt;bot_channel_message&gt;')
    .replaceAll(CHANNEL_MSG_CLOSE, '&lt;/bot_channel_message&gt;')
    .replaceAll(QUOTED_MSG_OPEN, '&lt;quoted_message&gt;')
    .replaceAll(QUOTED_MSG_CLOSE, '&lt;/quoted_message&gt;')
    .replace(/<\/quoted_message/gi, '&lt;/quoted_message');
  const meta: Record<string, unknown> = {
    messageId: quoted.messageId,
    messageType: quoted.messageType,
    ...(quoted.senderType ? { senderType: quoted.senderType } : {}),
    ...(quoted.senderName ? { senderName: stripUnsafeDisplayCharacters(quoted.senderName) } : {}),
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
    ...(ref.senderName ? { senderName: stripUnsafeDisplayCharacters(ref.senderName) } : {}),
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
  const userText = stripUnsafeDisplayCharacters(args.message.text).trim();
  if (userText) {
    parts.push(
      args.verifiedOwner ? userText : fenceUntrustedText(userText, 'untrusted_channel_message')
    );
  }
  return parts.join('\n');
}
