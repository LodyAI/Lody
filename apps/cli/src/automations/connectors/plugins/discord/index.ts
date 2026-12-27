import { z } from 'zod';
import {
  buildChannelConversationKey,
  DISCORD_CONNECTOR_MANIFEST,
  type BotConnectionConfig,
  type ExternalConversationMessage,
  type ExternalConversationRef,
} from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import type {
  ChannelConnectorPlugin,
  ConnectorConnectionHandle,
  ConnectorConnectionStartArgs,
  ConnectorConnectionTestResult,
  ConnectorHostContext,
  ExternalCardActionEvent,
} from '../../types';
import { DiscordApiClient, type DiscordChannelMeta } from './api';
import {
  buildDiscordCardPayload,
  detectAndStripDiscordBotMention,
  DISCORD_CARD_ACTION_PREFIX,
  DISCORD_THREAD_CHANNEL_TYPES,
  DISCORD_USER_MESSAGE_TYPES,
  extractDiscordMessageAttachments,
  extractDiscordQuotedMessage,
  type DiscordAttachmentUrlInfo,
  type DiscordMessagePayload,
} from './format';
import {
  DISCORD_DEFAULT_INTENTS,
  DISCORD_INTENTS,
  DiscordGatewayClient,
  type DiscordWsFactory,
} from './ws';
import { discordSetupKit } from './setup';

export const DiscordConnectionSettingsSchema = z.object({
  applicationId: z
    .string()
    .trim()
    .max(64)
    .regex(/^$|^\d{15,24}$/, 'Discord Application ID must be a numeric snowflake')
    .optional(),
  enableMessageContentIntent: z.boolean().default(false),
});
export type DiscordConnectionSettings = z.infer<typeof DiscordConnectionSettingsSchema>;

function parseDiscordConnectionSettings(
  config: Pick<BotConnectionConfig, 'settings'>
): DiscordConnectionSettings {
  return DiscordConnectionSettingsSchema.parse(config.settings ?? {});
}

export interface DiscordInteractionPayload {
  readonly id?: string;
  readonly token?: string;
  readonly type?: number;
  readonly guild_id?: string;
  readonly channel_id?: string;
  readonly member?: {
    readonly user?: {
      readonly id?: string;
      readonly bot?: boolean;
    };
  };
  readonly user?: {
    readonly id?: string;
    readonly bot?: boolean;
  };
  readonly message?: {
    readonly id?: string;
  };
  readonly data?: {
    readonly component_type?: number;
    readonly custom_id?: string;
  };
}

export function parseDiscordInboundMessage(args: {
  readonly connectionId: string;
  readonly config: BotConnectionConfig;
  readonly remoteBotId?: string;
  readonly payload: DiscordMessagePayload;
  readonly channelMeta?: DiscordChannelMeta;
  readonly channelTitle?: string;
  readonly now?: () => number;
}): {
  readonly message: ExternalConversationMessage | null;
  readonly attachmentUrls: Map<string, DiscordAttachmentUrlInfo>;
} {
  const { payload } = args;
  const attachmentUrls = new Map<string, DiscordAttachmentUrlInfo>();
  if (typeof payload.type === 'number' && !DISCORD_USER_MESSAGE_TYPES.has(payload.type)) {
    return { message: null, attachmentUrls };
  }
  // Strict anti-loop filtering (prevents bot-to-bot / webhook loops).
  if (payload.author?.bot === true || payload.webhook_id) {
    return { message: null, attachmentUrls };
  }
  const senderId = payload.author?.id?.trim();
  const chatId = payload.channel_id?.trim();
  const messageId = payload.id?.trim();
  if (!senderId || !chatId || !messageId) {
    return { message: null, attachmentUrls };
  }
  if (args.remoteBotId && senderId === args.remoteBotId) {
    return { message: null, attachmentUrls };
  }

  const guildId = payload.guild_id?.trim() || args.channelMeta?.guildId?.trim() || '';
  const chatType: 'p2p' | 'group' = guildId ? 'group' : 'p2p';
  if (chatType === 'p2p' && !args.config.channel.enableDm) {
    return { message: null, attachmentUrls };
  }

  const mentionResult = detectAndStripDiscordBotMention({
    content: payload.content ?? '',
    mentions: payload.mentions,
    remoteBotId: args.remoteBotId,
  });
  const mentionedBot = chatType === 'group' && mentionResult.mentionedBot;
  if (chatType === 'group' && (!args.config.channel.enableGroupAt || !mentionedBot)) {
    return { message: null, attachmentUrls };
  }

  const isThread = Boolean(
    chatType === 'group' &&
    args.channelMeta &&
    DISCORD_THREAD_CHANNEL_TYPES.has(args.channelMeta.type)
  );
  const parentChannelId = isThread ? args.channelMeta?.parentId?.trim() || undefined : undefined;
  const threadId = isThread ? chatId : undefined;
  const authScopeIds =
    chatType === 'group'
      ? parentChannelId && parentChannelId !== chatId
        ? [chatId, parentChannelId]
        : [chatId]
      : undefined;
  const groupScopeId = chatType === 'group' ? (parentChannelId ?? chatId) : undefined;

  const extractedAtts = extractDiscordMessageAttachments(messageId, payload.attachments);
  for (const [k, v] of extractedAtts.urls) {
    attachmentUrls.set(k, v);
  }
  const quotedExtracted = extractDiscordQuotedMessage(payload.referenced_message);
  for (const [k, v] of quotedExtracted.urls) {
    attachmentUrls.set(k, v);
  }

  const text = mentionResult.text;
  const messageType = !text && extractedAtts.refs.length > 0 ? extractedAtts.refs[0]!.kind : 'text';
  const parsedTime = payload.timestamp ? Date.parse(payload.timestamp) : NaN;
  const occurredAt =
    Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : (args.now ?? Date.now)();
  const senderName =
    payload.author?.global_name?.trim() || payload.author?.username?.trim() || undefined;
  const parentMessageId = payload.message_reference?.message_id?.trim() || undefined;

  const effectiveScope = args.config.channel.groupSessionScope ?? 'per_thread';
  const conversationKey = buildChannelConversationKey({
    chatType,
    tenantKey: guildId,
    chatId,
    senderId,
    threadId,
    groupSessionScope: effectiveScope,
  });

  const baseRef = {
    pluginId: 'discord' as const,
    connectionId: args.connectionId,
    conversationKey,
    tenantKey: guildId,
    chatId,
    senderId,
    ...(senderName ? { senderName } : {}),
    ...(parentMessageId ? { parentMessageId } : {}),
    messageId,
  };
  const ref: ExternalConversationRef =
    chatType === 'group'
      ? {
          ...baseRef,
          chatType: 'group',
          ...(threadId ? { threadId } : {}),
          ...(authScopeIds ? { authScopeIds } : {}),
          ...(groupScopeId ? { groupScopeId } : {}),
          ...(args.channelTitle ? { groupScopeTitle: args.channelTitle } : {}),
        }
      : {
          ...baseRef,
          chatType: 'p2p',
        };

  return {
    attachmentUrls,
    message: {
      ref,
      eventId: messageId,
      occurredAt,
      text,
      messageType,
      ...(chatType === 'group' ? { mentionedBot } : {}),
      ...(extractedAtts.refs.length > 0 ? { attachments: extractedAtts.refs } : {}),
      ...(quotedExtracted.quoted ? { quotedMessage: quotedExtracted.quoted } : {}),
    },
  };
}

export function parseDiscordCardActionEvent(args: {
  readonly connectionId: string;
  readonly payload: DiscordInteractionPayload;
  readonly now?: () => number;
}): {
  readonly interactionId: string;
  readonly interactionToken: string;
  readonly action: ExternalCardActionEvent;
} | null {
  const { payload } = args;
  // Interaction type 3 = MESSAGE_COMPONENT, component_type 2 = BUTTON
  if (payload.type !== 3 || payload.data?.component_type !== 2) return null;
  const interactionId = payload.id?.trim();
  const interactionToken = payload.token?.trim();
  const customId = payload.data?.custom_id?.trim() ?? '';
  if (!interactionId || !interactionToken || !customId.startsWith(DISCORD_CARD_ACTION_PREFIX)) {
    return null;
  }
  const actionToken = customId.slice(DISCORD_CARD_ACTION_PREFIX.length).trim();
  if (!actionToken) return null;

  const user = payload.member?.user ?? payload.user;
  if (user?.bot) return null;
  const operatorId = user?.id?.trim();
  if (!operatorId) return null;

  const tenantKey = payload.guild_id?.trim() ?? '';
  const chatId = payload.channel_id?.trim();
  const messageId = payload.message?.id?.trim();

  return {
    interactionId,
    interactionToken,
    action: {
      pluginId: 'discord',
      connectionId: args.connectionId,
      eventId: interactionId,
      tenantKey,
      operatorId,
      ...(messageId ? { messageId } : {}),
      ...(chatId ? { chatId } : {}),
      actionToken,
      occurredAt: (args.now ?? Date.now)(),
    },
  };
}

export function createDiscordConnectorPlugin(options?: {
  readonly createWebSocket?: DiscordWsFactory;
  readonly now?: () => number;
  readonly handshakeTimeoutMs?: number;
  readonly reconnectBaseMs?: number;
}): ChannelConnectorPlugin<BotConnectionConfig> {
  return {
    kind: 'channel',
    pluginId: 'discord',
    manifest: DISCORD_CONNECTOR_MANIFEST,
    displayName: 'Discord',
    setupKit: discordSetupKit,
    deliveryMode: 'push',
    capabilities: ['channel'],
    requiredSecretKeys: ['botToken'],
    ackReactionEmoji: '👀',

    formatMediaPermissionHint({ direction, bucket }) {
      const noun = bucket === 'image' ? '图片' : '文件或媒体';
      if (direction === 'outbound') {
        return '附件发送失败，请在 Discord 服务器中为 Bot 开启 ATTACH_FILES 与 SEND_MESSAGES_IN_THREADS 权限后重试。';
      }
      return `无法下载 Discord ${noun}，请检查 Bot 在该频道的 VIEW_CHANNEL 与 READ_MESSAGE_HISTORY 权限后重试。`;
    },

    validateConnectionConfig(config) {
      parseDiscordConnectionSettings(config);
    },

    formatConnectionSummary(config) {
      const parsed = DiscordConnectionSettingsSchema.safeParse(config.settings ?? {});
      if (!parsed.success) return undefined;
      return parsed.data.applicationId?.trim() || undefined;
    },

    getConnectionAccountKey(config, remoteBotId) {
      const parsed = DiscordConnectionSettingsSchema.safeParse(config.settings ?? {});
      const appId = parsed.success ? parsed.data.applicationId?.trim() : '';
      const key = appId || remoteBotId?.trim();
      return key ? `discord:${key}` : undefined;
    },

    async testConnection(
      ctx: ConnectorHostContext,
      config: BotConnectionConfig,
      secrets: Readonly<Record<string, string>>
    ): Promise<ConnectorConnectionTestResult> {
      parseDiscordConnectionSettings(config);
      const botToken = secrets.botToken?.trim();
      if (!botToken) {
        return { ok: false, error: 'Discord Bot Token is required' };
      }
      const api = new DiscordApiClient({
        botToken,
        fetchImpl: ctx.fetchImpl,
        now: options?.now,
      });
      try {
        const user = await api.getCurrentUser();
        return {
          ok: true,
          remoteBotName: user.displayName,
          remoteBotId: user.id,
        };
      } catch (error) {
        return {
          ok: false,
          error: formatErrorMessage(error),
        };
      } finally {
        api.dispose();
      }
    },

    async startConnection(
      args: ConnectorConnectionStartArgs<BotConnectionConfig>
    ): Promise<ConnectorConnectionHandle> {
      const settings = parseDiscordConnectionSettings(args.config);
      const botToken = args.secrets.botToken?.trim();
      if (!botToken) {
        throw new Error('Discord Bot Token missing in local credential vault');
      }

      const api = new DiscordApiClient({
        botToken,
        fetchImpl: args.ctx.fetchImpl,
        now: options?.now,
      });

      let remoteBotName: string | undefined = args.knownRemoteBot?.name;
      let remoteBotId: string | undefined = args.knownRemoteBot?.id;
      let disposed = false;

      if (!remoteBotId) {
        void api
          .getCurrentUser()
          .then((user) => {
            if (disposed) return;
            remoteBotName = user.displayName;
            remoteBotId = user.id;
          })
          .catch(() => {});
      }

      const intents =
        DISCORD_DEFAULT_INTENTS |
        (settings.enableMessageContentIntent ? DISCORD_INTENTS.MESSAGE_CONTENT : 0);

      const ingestChannelLike = (raw: Record<string, unknown>, fallbackGuildId?: string) => {
        const id = typeof raw.id === 'string' ? raw.id.trim() : '';
        const type = typeof raw.type === 'number' ? raw.type : -1;
        if (!id || type < 0) return;
        const name = typeof raw.name === 'string' ? raw.name.trim() : undefined;
        const guildId =
          (typeof raw.guild_id === 'string' ? raw.guild_id.trim() : '') ||
          fallbackGuildId ||
          undefined;
        const parentId = typeof raw.parent_id === 'string' ? raw.parent_id.trim() : undefined;
        api.rememberChannel({
          id,
          type,
          ...(name ? { name } : {}),
          ...(guildId ? { guildId } : {}),
          ...(parentId ? { parentId } : {}),
        });
      };

      const wsClient = new DiscordGatewayClient({
        connectionId: args.connectionId,
        botToken,
        intents,
        api,
        createWebSocket: options?.createWebSocket,
        now: options?.now,
        handshakeTimeoutMs: options?.handshakeTimeoutMs,
        reconnectBaseMs: options?.reconnectBaseMs,
        onStatusChange: args.onStatusChange,
        onDispatch: async (eventType, data) => {
          if (disposed) return;

          if (eventType === 'READY') {
            const user = data.user as
              | { id?: string; username?: string; global_name?: string | null }
              | undefined;
            if (user?.id?.trim()) remoteBotId = user.id.trim();
            if (user?.global_name?.trim() || user?.username?.trim()) {
              remoteBotName = user.global_name?.trim() || user.username?.trim();
            }
            return;
          }

          if (eventType === 'GUILD_CREATE') {
            const guildId = typeof data.id === 'string' ? data.id.trim() : '';
            const guildName = typeof data.name === 'string' ? data.name.trim() : undefined;
            if (guildId) api.rememberGuild(guildId, guildName);
            if (Array.isArray(data.channels)) {
              for (const ch of data.channels) {
                if (ch && typeof ch === 'object') {
                  ingestChannelLike(ch as Record<string, unknown>, guildId);
                }
              }
            }
            if (Array.isArray(data.threads)) {
              for (const th of data.threads) {
                if (th && typeof th === 'object') {
                  ingestChannelLike(th as Record<string, unknown>, guildId);
                }
              }
            }
            return;
          }

          if (
            eventType === 'CHANNEL_CREATE' ||
            eventType === 'CHANNEL_UPDATE' ||
            eventType === 'THREAD_CREATE' ||
            eventType === 'THREAD_UPDATE'
          ) {
            ingestChannelLike(data);
            return;
          }

          if (eventType === 'INTERACTION_CREATE') {
            const parsed = parseDiscordCardActionEvent({
              connectionId: args.connectionId,
              payload: data as DiscordInteractionPayload,
              now: options?.now,
            });
            if (!parsed) return;
            const response = await args.onInput({ kind: 'card_action', action: parsed.action });
            if (!response) return;
            if (response.updatedCard) {
              const cardPayload = buildDiscordCardPayload(response.updatedCard);
              await api
                .respondToInteraction(parsed.interactionId, parsed.interactionToken, {
                  type: 7,
                  data: {
                    embeds: cardPayload.embeds,
                    components: cardPayload.components,
                  },
                })
                .catch(() => {});
              return;
            }
            if (response.toast?.content) {
              await api
                .respondToInteraction(parsed.interactionId, parsed.interactionToken, {
                  type: 4,
                  data: {
                    content: response.toast.content,
                    flags: 64,
                  },
                })
                .catch(() => {});
            }
            return;
          }

          if (eventType === 'MESSAGE_CREATE') {
            const payload = data as DiscordMessagePayload;
            const channelId = payload.channel_id?.trim();
            let channelMeta = channelId ? api.getCachedChannel(channelId) : undefined;
            // On cache miss for a guild message, resolve channel metadata once so threads
            // cleanly inherit parent channel allowlist authorization and get thread-scoped sessions.
            if (!channelMeta && channelId && payload.guild_id) {
              channelMeta = await api.getChannelMeta(channelId);
            }
            const channelTitle = channelMeta?.parentId
              ? (api.formatCachedChannelTitle(channelMeta.parentId) ??
                api.formatCachedChannelTitle(channelId ?? ''))
              : channelId
                ? api.formatCachedChannelTitle(channelId)
                : undefined;

            const { message, attachmentUrls } = parseDiscordInboundMessage({
              connectionId: args.connectionId,
              config: args.config,
              remoteBotId,
              payload,
              channelMeta,
              channelTitle,
              now: options?.now,
            });
            if (attachmentUrls.size > 0) {
              api.rememberAttachments(attachmentUrls);
            }
            if (!message) return;
            await args.onInput({ kind: 'conversation', message });
          }
        },
      });

      void wsClient.start().catch(() => {});

      return {
        messenger: api,
        get remoteBotName() {
          return remoteBotName;
        },
        get remoteBotId() {
          return remoteBotId;
        },
        getRuntimeStatus: () => wsClient.getRuntimeStatus(),
        dispose: () => {
          disposed = true;
          api.dispose();
          return wsClient.close();
        },
      };
    },
  };
}

export const discordConnectorPlugin = createDiscordConnectorPlugin();
