import { createHash } from 'node:crypto';
import type { ExternalQuotedMessage } from '@lody/shared';
import {
  buildFeishuCardJson2Payloads,
  extractFeishuReadableMessageText,
  hasFeishuMarkdownFormatting,
  resolveFeishuApiBaseUrl,
  splitFeishuTextChunks,
  type FeishuDomain,
} from './feishu-format';
import type { ConnectorOutboundRichCard } from './types';

const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const FEISHU_UUID_MAX_CHARS = 48;
const MESSAGE_CACHE_TTL_MS = 5 * 60_000;
const MESSAGE_CACHE_MAX_ENTRIES = 128;
const CHAT_LIST_CACHE_TTL_MS = 60_000;
const CHAT_NAME_CACHE_TTL_MS = 10 * 60_000;
const CHAT_NAME_NULL_CACHE_TTL_MS = 60_000;
const CHAT_NAME_CACHE_MAX_ENTRIES = 256;

const TOKEN_EXPIRED_ERROR_CODES = new Set([99991661, 99991663, 99991664]);
const NON_FALLBACK_FEISHU_ERROR_CODES = new Set([
  ...TOKEN_EXPIRED_ERROR_CODES,
  99991668,
  99991672,
  99991401,
  230002,
  230006,
  230011,
  230013,
  230027,
]);

type FeishuMessageTarget =
  | { kind: 'chat'; chatId: string }
  | { kind: 'reply'; messageId: string; replyInThread?: boolean };

class FeishuApiError extends Error {
  readonly httpStatus: number;
  readonly apiCode?: number;

  constructor(message: string, httpStatus: number, apiCode?: number) {
    super(message);
    this.name = 'FeishuApiError';
    this.httpStatus = httpStatus;
    this.apiCode = apiCode;
  }
}

function shouldFallbackCardToText(error: unknown): boolean {
  if (!(error instanceof FeishuApiError)) return false;
  if (
    error.httpStatus === 401 ||
    error.httpStatus === 403 ||
    error.httpStatus === 429 ||
    error.httpStatus >= 500
  ) {
    return false;
  }
  return error.apiCode === undefined || !NON_FALLBACK_FEISHU_ERROR_CODES.has(error.apiCode);
}

function normalizeFeishuUuid(raw: string | undefined, chunkIndex: number): string | undefined {
  if (!raw?.trim()) return undefined;
  const keyed = chunkIndex === 0 ? raw.trim() : `${raw.trim()}:${chunkIndex}`;
  if (keyed.length <= FEISHU_UUID_MAX_CHARS) return keyed;
  return createHash('sha256').update(keyed).digest('hex').slice(0, FEISHU_UUID_MAX_CHARS);
}

export interface FeishuBotInfo {
  readonly appName: string;
  readonly openId: string;
  readonly avatarUrl?: string;
  readonly activateStatus?: number;
}

export interface FeishuApiClientOptions {
  readonly appId: string;
  readonly appSecret: string;
  readonly domain?: FeishuDomain;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly requestTimeoutMs?: number;
}

/**
 * Lightweight Feishu / Lark OpenAPI HTTP client backed by `fetch`.
 * Handles `tenant_access_token` caching, expiry retry, bot discovery, and IM replies.
 */
export class FeishuApiClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inflightTokenPromise: Promise<string> | null = null;
  private tokenGeneration = 0;
  private readonly chatNameCache = new Map<
    string,
    { readonly value: string | null; readonly expiresAt: number }
  >();
  private chatListCache: {
    readonly items: ReadonlyArray<{ readonly chatId: string; readonly title?: string }>;
    readonly expiresAt: number;
  } | null = null;
  private readonly messageCache = new Map<
    string,
    { readonly value: ExternalQuotedMessage; readonly expiresAt: number }
  >();

  constructor(private readonly options: FeishuApiClientOptions) {
    this.baseUrl = resolveFeishuApiBaseUrl(options.domain ?? 'feishu');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
  }

  private async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    if (this.requestTimeoutMs <= 0) {
      return await this.fetchImpl(url, init);
    }
    const signal = AbortSignal.timeout(this.requestTimeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal });
    } catch (error) {
      if (signal.aborted) {
        throw new Error(`Feishu HTTP request timed out after ${this.requestTimeoutMs}ms`);
      }
      throw error;
    }
  }

  private setCachedChatName(chatId: string, value: string | null, now: number): void {
    if (this.chatNameCache.size >= CHAT_NAME_CACHE_MAX_ENTRIES) {
      this.chatNameCache.clear();
    }
    this.chatNameCache.set(chatId, {
      value,
      expiresAt: now + (value !== null ? CHAT_NAME_CACHE_TTL_MS : CHAT_NAME_NULL_CACHE_TTL_MS),
    });
  }

  invalidateToken(): void {
    this.tokenGeneration += 1;
    this.cachedToken = null;
    this.inflightTokenPromise = null;
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    const now = this.now();
    if (
      !forceRefresh &&
      this.cachedToken &&
      this.cachedToken.expiresAt - TOKEN_REFRESH_MARGIN_MS > now
    ) {
      return this.cachedToken.token;
    }
    if (!forceRefresh && this.inflightTokenPromise) {
      return await this.inflightTokenPromise;
    }

    const generation = ++this.tokenGeneration;
    const promise = (async () => {
      const response = await this.fetchWithTimeout(
        `${this.baseUrl}/open-apis/auth/v3/tenant_access_token/internal`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            app_id: this.options.appId,
            app_secret: this.options.appSecret,
          }),
        }
      );
      if (!response.ok) {
        throw new Error(`Feishu auth HTTP ${response.status}`);
      }
      const data = (await response.json()) as {
        code?: number;
        msg?: string;
        tenant_access_token?: string;
        expire?: number;
      };
      if (data.code !== 0 || !data.tenant_access_token) {
        throw new Error(
          `Feishu auth failed (code=${data.code ?? 'unknown'}): ${data.msg ?? 'invalid credentials'}`
        );
      }
      const ttlMs = Math.max(60, Number(data.expire ?? 7200)) * 1000;
      if (generation === this.tokenGeneration) {
        this.cachedToken = {
          token: data.tenant_access_token,
          expiresAt: this.now() + ttlMs,
        };
      }
      return data.tenant_access_token;
    })();

    this.inflightTokenPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.inflightTokenPromise === promise) {
        this.inflightTokenPromise = null;
      }
    }
  }

  private async requestJson<T>(
    path: string,
    init: { method: 'GET' | 'POST'; body?: Record<string, unknown> },
    attempt = 1
  ): Promise<T> {
    const token = await this.getTenantAccessToken(attempt > 1);
    const response = await this.fetchWithTimeout(`${this.baseUrl}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
    });

    let payload: Record<string, unknown> | null = null;
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      payload = null;
    }

    const code = typeof payload?.code === 'number' ? payload.code : undefined;
    if (
      attempt === 1 &&
      ((code !== undefined && TOKEN_EXPIRED_ERROR_CODES.has(code)) || response.status === 401)
    ) {
      this.invalidateToken();
      return await this.requestJson<T>(path, init, 2);
    }

    if (!response.ok || (code !== undefined && code !== 0)) {
      const msg = typeof payload?.msg === 'string' ? payload.msg : `HTTP ${response.status}`;
      throw new FeishuApiError(
        `Feishu API ${path} failed (code=${code ?? response.status}): ${msg}`,
        response.status,
        code
      );
    }
    return payload as T;
  }

  private async postMessage(
    target: FeishuMessageTarget,
    msgType: 'text' | 'interactive',
    content: string,
    uuid?: string
  ): Promise<string | undefined> {
    const isChat = target.kind === 'chat';
    const path = isChat
      ? '/open-apis/im/v1/messages?receive_id_type=chat_id'
      : `/open-apis/im/v1/messages/${encodeURIComponent(target.messageId)}/reply`;
    const res = await this.requestJson<{ data?: { message_id?: string } }>(path, {
      method: 'POST',
      body: {
        ...(isChat ? { receive_id: target.chatId } : {}),
        msg_type: msgType,
        content,
        ...(!isChat && target.replyInThread ? { reply_in_thread: true } : {}),
        ...(uuid ? { uuid } : {}),
      },
    });
    return res.data?.message_id;
  }

  private async sendPlainTextChunks(args: {
    target: FeishuMessageTarget;
    text: string;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    const chunks = splitFeishuTextChunks(args.text);
    let lastMessageId: string | undefined;
    for (let i = 0; i < chunks.length; i += 1) {
      const messageId = await this.postMessage(
        args.target,
        'text',
        JSON.stringify({ text: chunks[i]! }),
        normalizeFeishuUuid(args.idempotencyKey, i)
      );
      if (messageId) lastMessageId = messageId;
    }
    return { ...(lastMessageId ? { messageId: lastMessageId } : {}) };
  }

  private async sendRichCardOrFallback(args: {
    target: FeishuMessageTarget;
    card: ConnectorOutboundRichCard;
    fallbackText: string;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    const cards = buildFeishuCardJson2Payloads(args.card);
    if (cards.length === 0) {
      return await this.sendPlainTextChunks({
        target: args.target,
        text: args.fallbackText,
        idempotencyKey: args.idempotencyKey,
      });
    }

    let lastMessageId: string | undefined;
    for (let i = 0; i < cards.length; i += 1) {
      const entry = cards[i]!;
      try {
        const messageId = await this.postMessage(
          args.target,
          'interactive',
          JSON.stringify(entry.payload),
          normalizeFeishuUuid(args.idempotencyKey, i)
        );
        if (messageId) lastMessageId = messageId;
      } catch (error) {
        if (!shouldFallbackCardToText(error)) throw error;
        const fallbackKey = args.idempotencyKey
          ? i === 0
            ? `${args.idempotencyKey}:text`
            : `${args.idempotencyKey}:text:${i}`
          : undefined;
        if (i === 0) {
          return await this.sendPlainTextChunks({
            target: args.target,
            text: args.fallbackText,
            idempotencyKey: fallbackKey,
          });
        }
        const sentFallback = await this.sendPlainTextChunks({
          target: args.target,
          text: entry.markdownChunk,
          idempotencyKey: fallbackKey,
        });
        if (sentFallback.messageId) lastMessageId = sentFallback.messageId;
      }
    }
    return { ...(lastMessageId ? { messageId: lastMessageId } : {}) };
  }

  private async deliverMessage(
    target: FeishuMessageTarget,
    args: { text: string; card?: ConnectorOutboundRichCard; idempotencyKey?: string }
  ): Promise<{ messageId?: string }> {
    const resolvedCard =
      args.card ?? (hasFeishuMarkdownFormatting(args.text) ? { markdown: args.text } : undefined);
    if (resolvedCard) {
      return await this.sendRichCardOrFallback({
        target,
        card: resolvedCard,
        fallbackText: args.text,
        idempotencyKey: args.idempotencyKey,
      });
    }
    return await this.sendPlainTextChunks({
      target,
      text: args.text,
      idempotencyKey: args.idempotencyKey,
    });
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    const res = await this.requestJson<{
      code: number;
      bot?: {
        app_name?: string;
        open_id?: string;
        avatar_url?: string;
        activate_status?: number;
      };
    }>('/open-apis/bot/v3/info', { method: 'GET' });
    const bot = res.bot;
    if (!bot?.open_id) {
      throw new Error(
        'Feishu bot capability is not enabled for this app. Enable Bot capability in Feishu Open Platform and publish a version.'
      );
    }
    return {
      appName: bot.app_name?.trim() || 'Feishu Bot',
      openId: bot.open_id,
      ...(bot.avatar_url ? { avatarUrl: bot.avatar_url } : {}),
      ...(typeof bot.activate_status === 'number' ? { activateStatus: bot.activate_status } : {}),
    };
  }

  async getChatName(chatId: string): Promise<string | undefined> {
    const cleanId = chatId.trim();
    if (!cleanId) return undefined;
    const now = this.now();
    const cached = this.chatNameCache.get(cleanId);
    if (cached && cached.expiresAt > now) {
      return cached.value ?? undefined;
    }
    if (cached) {
      this.chatNameCache.delete(cleanId);
    }
    try {
      const res = await this.requestJson<{ data?: { name?: string } }>(
        `/open-apis/im/v1/chats/${encodeURIComponent(cleanId)}`,
        { method: 'GET' }
      );
      const name = res.data?.name?.trim() || null;
      this.setCachedChatName(cleanId, name, this.now());
      return name ?? undefined;
    } catch {
      return undefined;
    }
  }

  async listChats(): Promise<ReadonlyArray<{ readonly chatId: string; readonly title?: string }>> {
    const now = this.now();
    if (this.chatListCache && this.chatListCache.expiresAt > now) {
      return this.chatListCache.items;
    }
    try {
      const res = await this.requestJson<{
        data?: {
          items?: ReadonlyArray<{ readonly chat_id?: string; readonly name?: string }>;
        };
      }>('/open-apis/im/v1/chats?page_size=50', { method: 'GET' });
      const items: Array<{ readonly chatId: string; readonly title?: string }> = [];
      for (const entry of res.data?.items ?? []) {
        const chatId = entry.chat_id?.trim();
        if (!chatId) continue;
        const title = entry.name?.trim() || undefined;
        items.push({ chatId, ...(title ? { title } : {}) });
        if (title) {
          this.setCachedChatName(chatId, title, now);
        }
      }
      this.chatListCache = { items, expiresAt: now + CHAT_LIST_CACHE_TTL_MS };
      return items;
    } catch {
      return [];
    }
  }

  async sendMessage(args: {
    chatId: string;
    text: string;
    card?: ConnectorOutboundRichCard;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    return await this.deliverMessage({ kind: 'chat', chatId: args.chatId }, args);
  }

  async replyMessage(args: {
    messageId: string;
    text: string;
    card?: ConnectorOutboundRichCard;
    replyInThread?: boolean;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    return await this.deliverMessage(
      { kind: 'reply', messageId: args.messageId, replyInThread: args.replyInThread },
      args
    );
  }

  async addReaction(args: { messageId: string; emoji: string }): Promise<{ reactionId?: string }> {
    const cleanMessageId = args.messageId.trim();
    const cleanEmoji = args.emoji.trim();
    if (!cleanMessageId || !cleanEmoji) return {};
    const res = await this.requestJson<{ data?: { reaction_id?: string } }>(
      `/open-apis/im/v1/messages/${encodeURIComponent(cleanMessageId)}/reactions`,
      {
        method: 'POST',
        body: { reaction_type: { emoji_type: cleanEmoji } },
      }
    );
    return { ...(res.data?.reaction_id ? { reactionId: res.data.reaction_id } : {}) };
  }

  async getMessage(messageId: string): Promise<ExternalQuotedMessage | undefined> {
    const cleanId = messageId.trim();
    if (!cleanId) return undefined;
    const now = this.now();
    const cached = this.messageCache.get(cleanId);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
    try {
      const res = await this.requestJson<{
        data?: {
          items?: ReadonlyArray<{
            readonly message_id?: string;
            readonly msg_type?: string;
            readonly create_time?: string;
            readonly deleted?: boolean;
            readonly sender?: { readonly id?: string; readonly sender_type?: string };
            readonly body?: { readonly content?: string };
            readonly mentions?: ReadonlyArray<{ readonly key?: string; readonly name?: string }>;
          }>;
        };
      }>(`/open-apis/im/v1/messages/${encodeURIComponent(cleanId)}?user_id_type=open_id`, {
        method: 'GET',
      });
      const item = res.data?.items?.[0];
      if (!item) return undefined;
      const messageType = item.msg_type?.trim() || 'unknown';
      const deleted = item.deleted === true;
      const text = extractFeishuReadableMessageText({
        messageType,
        rawContent: item.body?.content,
        mentions: item.mentions,
        deleted,
      });
      if (!text) return undefined;
      const parsedCreatedAt = Number(item.create_time);
      const quoted: ExternalQuotedMessage = {
        messageId: item.message_id?.trim() || cleanId,
        messageType,
        text,
        ...(item.sender?.id?.trim() ? { senderId: item.sender.id.trim() } : {}),
        ...(item.sender?.sender_type?.trim() ? { senderType: item.sender.sender_type.trim() } : {}),
        ...(Number.isFinite(parsedCreatedAt) && parsedCreatedAt > 0
          ? { createdAt: parsedCreatedAt }
          : {}),
        ...(deleted ? { deleted: true } : {}),
      };
      if (this.messageCache.size >= MESSAGE_CACHE_MAX_ENTRIES) {
        this.messageCache.clear();
      }
      this.messageCache.set(cleanId, { value: quoted, expiresAt: now + MESSAGE_CACHE_TTL_MS });
      return quoted;
    } catch {
      return undefined;
    }
  }
}
