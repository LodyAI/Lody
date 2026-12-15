import { z } from 'zod';
import type {
  BotConnectionConfig,
  ConnectorTriggerConfig,
  ExternalConversationMessage,
} from '@lody/shared';
import {
  FeishuApiClient,
  FeishuWsClient,
  type FeishuDomain,
  type FeishuWsFactory,
} from './feishu-client';
import type {
  ConnectorConnectionHandle,
  ConnectorConnectionStartArgs,
  ConnectorConnectionTestResult,
  ConnectorHostContext,
  ConnectorMessenger,
  ConnectorPluginRuntime,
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

export function parseFeishuConnectionSettings(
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

function extractFeishuMessageText(
  messageType: string,
  rawContent: string | undefined,
  mentions: ReadonlyArray<{ readonly key?: string }> | undefined
): string {
  if (!rawContent) return '';
  if (messageType !== 'text') return '';
  try {
    const parsed = JSON.parse(rawContent) as { text?: unknown };
    let text = typeof parsed.text === 'string' ? parsed.text : '';
    if (mentions?.length) {
      for (const mention of mentions) {
        if (mention.key) {
          text = text.replaceAll(mention.key, '');
        }
      }
    }
    return text.replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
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

  // Ignore non-human/bot senders and echoes of the bot itself.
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
  const messageType = message.message_type?.trim() || 'unknown';
  const text = extractFeishuMessageText(messageType, message.content, mentions);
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
    capabilities: ['channel', 'trigger'],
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
          error: error instanceof Error ? error.message : String(error),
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
        // Populate bot open_id asynchronously without blocking startup or save RPCs;
        // `sender.sender_type !== 'user'` already drops bot echoes before open_id loads.
        void api
          .getBotInfo()
          .then((info) => {
            if (disposed) return;
            remoteBotName = info.appName;
            remoteBotOpenId = info.openId;
          })
          .catch(() => {
            // Non-fatal: WS status callback reports auth issues independently.
          });
      }

      const messenger: ConnectorMessenger = {
        sendMessage: async (msg) => await api.sendMessage(msg),
        replyMessage: async (msg) => await api.replyMessage(msg),
        getChatTitle: async (chatId) => await api.getChatName(chatId),
        listChats: async () => await api.listChats(),
        getMessage: async (messageId) => await api.getMessage(messageId),
        addReaction: async (msg) => await api.addReaction(msg),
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
          const parsed = parseFeishuInboundMessage({
            connectionId: args.connectionId,
            config: args.config,
            remoteBotOpenId,
            envelope,
            now: options?.now,
          });
          if (!parsed) return;
          await args.onInput({ kind: 'conversation', message: parsed });
        },
      });

      // Kick off the persistent long-connection without blocking caller indefinitely on retries;
      // initial connect errors surface through `onStatusChange` and `getRuntimeStatus()`.
      void wsClient.start();

      return {
        messenger,
        ...(remoteBotName ? { remoteBotName } : {}),
        ...(remoteBotOpenId ? { remoteBotId: remoteBotOpenId } : {}),
        getRuntimeStatus: () => wsClient.getRuntimeStatus(),
        dispose: () => {
          disposed = true;
          wsClient.close();
        },
      };
    },
  };
}

export const feishuConnectorPlugin = createFeishuConnectorPlugin();
