import { z } from 'zod';
import type {
  BotConnectionConfig,
  ConnectorTriggerConfig,
  ExternalConversationMessage,
} from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import { FEISHU_UPLOAD_FILE_MAX_BYTES, FeishuApiClient } from './feishu-api';
import {
  buildFeishuCardJson2Payloads,
  extractFeishuMessageAttachments,
  extractFeishuReadableMessageText,
  type FeishuDomain,
} from './feishu-format';
import { FeishuWsClient, type FeishuWsFactory } from './feishu-ws';
import type {
  ConnectorConnectionHandle,
  ConnectorConnectionStartArgs,
  ConnectorConnectionTestResult,
  ConnectorHostContext,
  ConnectorMessenger,
  ConnectorPluginRuntime,
  ExternalCardActionEvent,
} from './types';

export const FeishuConnectionSettingsSchema = z.object({
  appId: z
    .string()
    .trim()
    .min(4, 'Feishu App ID is required')
    .max(128)
    .regex(/^[A-Za-z0-9_.-]+$/, 'Invalid Feishu App ID'),
  domain: z.enum(['feishu', 'lark']).default('feishu'),
});
export type FeishuConnectionSettings = z.infer<typeof FeishuConnectionSettingsSchema>;

function parseFeishuConnectionSettings(
  config: Pick<BotConnectionConfig, 'settings'>
): FeishuConnectionSettings {
  return FeishuConnectionSettingsSchema.parse(config.settings ?? {});
}

interface FeishuEventEnvelope {
  readonly schema?: string;
  readonly header?: {
    readonly event_id?: string;
    readonly event_type?: string;
    readonly create_time?: string;
    readonly tenant_key?: string;
    readonly app_id?: string;
  };
  readonly event?: {
    readonly sender?: {
      readonly sender_type?: string;
      readonly tenant_key?: string;
      readonly sender_id?: {
        readonly open_id?: string;
        readonly user_id?: string;
        readonly union_id?: string;
      };
    };
    readonly message?: {
      readonly message_id?: string;
      readonly root_id?: string;
      readonly parent_id?: string;
      readonly thread_id?: string;
      readonly create_time?: string;
      readonly chat_id?: string;
      readonly chat_type?: string;
      readonly message_type?: string;
      readonly content?: string;
      readonly mentions?: ReadonlyArray<{
        readonly key?: string;
        readonly id?: {
          readonly open_id?: string;
          readonly user_id?: string;
          readonly union_id?: string;
        };
        readonly name?: string;
      }>;
    };
  };
}

export function parseFeishuInboundMessage(args: {
  connectionId: string;
  config: BotConnectionConfig;
  remoteBotOpenId?: string;
  envelope: Record<string, unknown>;
  now?: () => number;
}): ExternalConversationMessage | null {
  const payload = args.envelope as FeishuEventEnvelope;
  if (payload.header?.event_type !== 'im.message.receive_v1') {
    return null;
  }
  const sender = payload.event?.sender;
  const message = payload.event?.message;
  if (!sender || !message) return null;

  if (sender.sender_type && sender.sender_type !== 'user') return null;
  const senderOpenId = sender.sender_id?.open_id?.trim() || sender.sender_id?.user_id?.trim();
  const chatId = message.chat_id?.trim();
  const messageId = message.message_id?.trim();
  if (!senderOpenId || !chatId || !messageId) return null;
  if (args.remoteBotOpenId && senderOpenId === args.remoteBotOpenId) return null;

  const chatType = message.chat_type === 'p2p' ? 'p2p' : 'group';
  if (chatType === 'p2p' && !args.config.channel.enableDm) {
    return null;
  }

  const mentions = message.mentions ?? [];
  const mentionedBot =
    chatType === 'group' &&
    Boolean(
      args.remoteBotOpenId
        ? mentions.some((m) => m.id?.open_id === args.remoteBotOpenId)
        : mentions.some((m) => Boolean(m.id?.open_id))
    );
  if (chatType === 'group' && (!args.config.channel.enableGroupAt || !mentionedBot)) {
    return null;
  }

  const tenantKey = payload.header?.tenant_key?.trim() || sender.tenant_key?.trim() || '';
  const messageType = message.message_type?.trim().toLowerCase() || 'unknown';
  const stripMentionIds = new Set<string>();
  for (const mention of mentions) {
    if (mention.key) stripMentionIds.add(mention.key);
    if (!args.remoteBotOpenId && mention.id?.open_id) {
      stripMentionIds.add(mention.id.open_id);
    }
  }
  if (args.remoteBotOpenId) {
    stripMentionIds.add(args.remoteBotOpenId);
  }
  const text =
    (messageType === 'text' ||
      messageType === 'post' ||
      messageType === 'share_chat' ||
      messageType === 'share_user') &&
    message.content
      ? messageType === 'text'
        ? extractFeishuReadableMessageText({
            messageType,
            rawContent: message.content,
            mentions,
            keepMentionNames: false,
            fallbackOnEmpty: false,
          })
            .replace(/\s+/g, ' ')
            .trim()
        : messageType === 'post'
          ? extractFeishuReadableMessageText({
              messageType,
              rawContent: message.content,
              mentions,
              keepMentionNames: false,
              fallbackOnEmpty: false,
              omitImagePlaceholders: true,
              omitMediaPlaceholders: true,
              stripMentionIds,
            }).trim()
          : extractFeishuReadableMessageText({
              messageType,
              rawContent: message.content,
              mentions,
              keepMentionNames: false,
              fallbackOnEmpty: true,
            }).trim()
      : '';
  const attachments =
    (messageType === 'image' ||
      messageType === 'file' ||
      messageType === 'media' ||
      messageType === 'audio' ||
      messageType === 'post') &&
    message.content
      ? extractFeishuMessageAttachments({
          messageId,
          messageType,
          rawContent: message.content,
        })
      : [];
  const parsedTime = Number(message.create_time ?? payload.header?.create_time);
  const occurredAt =
    Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : (args.now ?? Date.now)();

  const threadId = message.thread_id?.trim() || undefined;
  const rootMessageId = message.root_id?.trim() || undefined;
  const parentMessageId = message.parent_id?.trim() || undefined;
  const conversationKey =
    chatType === 'p2p' ? `p2p:${tenantKey}:${senderOpenId}` : `group:${tenantKey}:${chatId}`;

  return {
    ref: {
      pluginId: 'feishu',
      connectionId: args.connectionId,
      conversationKey,
      tenantKey,
      chatId,
      chatType,
      senderId: senderOpenId,
      ...(threadId ? { threadId } : {}),
      ...(rootMessageId ? { rootMessageId } : {}),
      ...(parentMessageId ? { parentMessageId } : {}),
      messageId,
    },
    ...(payload.header?.event_id ? { eventId: payload.header.event_id } : {}),
    occurredAt,
    text,
    messageType,
    ...(chatType === 'group' ? { mentionedBot } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

export function parseFeishuCardActionEvent(args: {
  connectionId: string;
  envelope: Record<string, unknown>;
  now?: () => number;
}): ExternalCardActionEvent | null {
  const raw = args.envelope as {
    header?: {
      event_id?: string;
      event_type?: string;
      create_time?: string;
      tenant_key?: string;
    };
    event?: {
      operator?: {
        open_id?: string;
        user_id?: string;
        tenant_key?: string;
      };
      action?: {
        value?: Record<string, unknown>;
        tag?: string;
      };
      context?: {
        open_message_id?: string;
        open_chat_id?: string;
      };
    };
    open_id?: string;
    tenant_key?: string;
    open_message_id?: string;
    open_chat_id?: string;
    action?: {
      value?: Record<string, unknown>;
    };
  };

  const eventType = raw.header?.event_type;
  const isSchema2Callback = eventType === 'card.action.trigger';
  const actionValue = isSchema2Callback ? raw.event?.action?.value : raw.action?.value;
  if (!isSchema2Callback && (!actionValue || typeof actionValue !== 'object')) {
    return null;
  }

  const tokenRaw = actionValue?.lodyCardActionToken;
  const actionToken = typeof tokenRaw === 'string' ? tokenRaw.trim() : '';
  if (!actionToken) return null;

  const operatorId = (
    (isSchema2Callback ? raw.event?.operator?.open_id : raw.open_id) ?? ''
  ).trim();
  if (!operatorId) return null;

  const tenantKey = (
    raw.header?.tenant_key ??
    raw.event?.operator?.tenant_key ??
    raw.tenant_key ??
    ''
  ).trim();
  const messageId = (
    (isSchema2Callback ? raw.event?.context?.open_message_id : raw.open_message_id) ?? ''
  ).trim();
  const chatId = (
    (isSchema2Callback ? raw.event?.context?.open_chat_id : raw.open_chat_id) ?? ''
  ).trim();
  const createTimeNum = Number(raw.header?.create_time);
  const occurredAt =
    Number.isFinite(createTimeNum) && createTimeNum > 0
      ? createTimeNum > 1e15
        ? Math.floor(createTimeNum / 1_000)
        : createTimeNum
      : (args.now ?? Date.now)();

  return {
    pluginId: 'feishu',
    connectionId: args.connectionId,
    ...(raw.header?.event_id ? { eventId: raw.header.event_id } : {}),
    tenantKey,
    operatorId,
    ...(messageId ? { messageId } : {}),
    ...(chatId ? { chatId } : {}),
    actionToken,
    occurredAt,
  };
}

export function createFeishuConnectorPlugin(options?: {
  createWebSocket?: FeishuWsFactory;
  now?: () => number;
}): ConnectorPluginRuntime<ConnectorTriggerConfig, Record<string, never>, BotConnectionConfig> {
  return {
    pluginId: 'feishu',
    displayName: 'Feishu',
    deliveryMode: 'push',
    capabilities: ['channel'],
    requiredSecretKeys: ['appSecret'],
    ackReactionEmoji: 'OnIt',

    validateConnectionConfig(config) {
      parseFeishuConnectionSettings(config);
    },

    formatConnectionSummary(config) {
      const parsed = FeishuConnectionSettingsSchema.safeParse(config.settings ?? {});
      if (!parsed.success) return undefined;
      return parsed.data.domain === 'lark' ? `${parsed.data.appId} (Lark)` : parsed.data.appId;
    },

    getConnectionAccountKey(config) {
      const parsed = FeishuConnectionSettingsSchema.safeParse(config.settings ?? {});
      if (!parsed.success) return undefined;
      return `${parsed.data.domain}:${parsed.data.appId}`;
    },

    async checkAuth(): Promise<{ status: 'needs_auth' | 'connected' }> {
      return { status: 'needs_auth' };
    },

    seedCursor(): Record<string, never> {
      return {};
    },

    async testConnection(
      ctx: ConnectorHostContext,
      config: BotConnectionConfig,
      secrets: Readonly<Record<string, string>>
    ): Promise<ConnectorConnectionTestResult> {
      const settings = parseFeishuConnectionSettings(config);
      const appSecret = secrets.appSecret?.trim();
      if (!appSecret) {
        return { ok: false, error: 'Feishu App Secret is required' };
      }
      try {
        const api = new FeishuApiClient({
          appId: settings.appId,
          appSecret,
          domain: settings.domain as FeishuDomain,
          fetchImpl: ctx.fetchImpl,
          now: options?.now,
        });
        const info = await api.getBotInfo();
        return {
          ok: true,
          remoteBotName: info.appName,
          remoteBotId: info.openId,
        };
      } catch (error) {
        return {
          ok: false,
          error: formatErrorMessage(error),
        };
      }
    },

    async startConnection(
      args: ConnectorConnectionStartArgs<BotConnectionConfig>
    ): Promise<ConnectorConnectionHandle> {
      const settings = parseFeishuConnectionSettings(args.config);
      const appSecret = args.secrets.appSecret?.trim();
      if (!appSecret) {
        throw new Error('Feishu App Secret missing in local credential vault');
      }

      const api = new FeishuApiClient({
        appId: settings.appId,
        appSecret,
        domain: settings.domain as FeishuDomain,
        fetchImpl: args.ctx.fetchImpl,
        now: options?.now,
      });

      let remoteBotName: string | undefined = args.knownRemoteBot?.name;
      let remoteBotOpenId: string | undefined = args.knownRemoteBot?.id;
      let disposed = false;
      if (!remoteBotOpenId) {
        void api
          .getBotInfo()
          .then((info) => {
            if (disposed) return;
            remoteBotName = info.appName;
            remoteBotOpenId = info.openId;
          })
          .catch(() => {});
      }

      const messenger: ConnectorMessenger = {
        maxOutboundMediaBytes: FEISHU_UPLOAD_FILE_MAX_BYTES,
        sendMessage: api.sendMessage.bind(api),
        replyMessage: api.replyMessage.bind(api),
        getChatTitle: api.getChatName.bind(api),
        listChats: api.listChats.bind(api),
        getMessage: api.getMessage.bind(api),
        downloadMedia: api.downloadMedia.bind(api),
        sendMedia: api.sendMedia.bind(api),
        addReaction: api.addReaction.bind(api),
      };

      const wsClient = new FeishuWsClient({
        connectionId: args.connectionId,
        appId: settings.appId,
        appSecret,
        domain: settings.domain as FeishuDomain,
        fetchImpl: args.ctx.fetchImpl,
        createWebSocket: options?.createWebSocket,
        now: options?.now,
        onStatusChange: args.onStatusChange,
        onEvent: async (envelope) => {
          const cardAction = parseFeishuCardActionEvent({
            connectionId: args.connectionId,
            envelope,
            now: options?.now,
          });
          if (cardAction) {
            const response = await args.onInput({ kind: 'card_action', action: cardAction });
            if (!response) return;
            const callbackPayload: Record<string, unknown> = {};
            if (response.toast) {
              callbackPayload.toast = {
                type: response.toast.type,
                content: response.toast.content,
              };
            }
            if (response.updatedCard) {
              const built = buildFeishuCardJson2Payloads(response.updatedCard)[0];
              if (built) {
                callbackPayload.card = {
                  type: 'raw',
                  data: built.payload,
                };
              }
            }
            return callbackPayload;
          }

          const parsed = parseFeishuInboundMessage({
            connectionId: args.connectionId,
            config: args.config,
            remoteBotOpenId,
            envelope,
            now: options?.now,
          });
          if (!parsed) return undefined;
          await args.onInput({ kind: 'conversation', message: parsed });
          return undefined;
        },
      });

      void wsClient.start().catch(() => {});

      return {
        messenger,
        get remoteBotName() {
          return remoteBotName;
        },
        get remoteBotId() {
          return remoteBotOpenId;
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

export const feishuConnectorPlugin = createFeishuConnectorPlugin();
