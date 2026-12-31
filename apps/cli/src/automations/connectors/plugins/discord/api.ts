import {
  inferSessionFileMimeType,
  SESSION_FILE_MAX_SIZE_BYTES,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  type ExternalMessageAttachmentRef,
  type ExternalQuotedMessage,
} from '@lody/shared';
import {
  ConnectorMediaError,
  type ConnectorDeliveryTarget,
  type ConnectorDownloadedMedia,
  type ConnectorMessenger,
  type ConnectorOutboundRichCard,
} from '../../types';
import {
  BoundedTtlCache,
  fetchWithAbortAndTimeout,
  inspectDownloadedImage,
  readResponseBytesWithLimit,
} from '../shared/http-media';
import {
  buildDiscordCardPayload,
  deriveDiscordNonce,
  DISCORD_API_BASE_URL,
  DISCORD_GUILD_TEXT_CHANNEL_TYPES,
  DISCORD_UPLOAD_MAX_BYTES,
  extractDiscordMessageAttachments,
  extractDiscordQuotedMessage,
  splitDiscordMessageChunks,
  type DiscordAttachmentUrlInfo,
  type DiscordMessagePayload,
} from './format';

export { DISCORD_UPLOAD_MAX_BYTES };

const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const MEDIA_HTTP_TIMEOUT_MS = 45_000;
const MAX_RATE_LIMIT_RETRIES = 3;
const MAX_RATE_LIMIT_WAIT_MS = 10_000;
const ATTACHMENT_URL_CACHE_TTL_MS = 10 * 60_000;
const ATTACHMENT_URL_CACHE_MAX_ENTRIES = 256;
const CHANNEL_CACHE_TTL_MS = 10 * 60_000;
const CHANNEL_CACHE_MAX_ENTRIES = 256;
const CHAT_LIST_CACHE_TTL_MS = 60_000;
const DM_CHANNEL_CACHE_TTL_MS = 30 * 60_000;
const DM_CHANNEL_CACHE_MAX_ENTRIES = 64;
const USER_AGENT = 'DiscordBot (https://lody.ai, 1.0)';

export class DiscordApiError extends Error {
  readonly httpStatus: number;
  readonly apiCode?: number;

  constructor(message: string, httpStatus: number, apiCode?: number) {
    super(message);
    this.name = 'DiscordApiError';
    this.httpStatus = httpStatus;
    this.apiCode = apiCode;
  }
}

export interface DiscordBotUserInfo {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
}

export interface DiscordGatewayBotInfo {
  readonly url: string;
  readonly shards: number;
  readonly remainingStarts?: number;
  readonly resetAfterMs?: number;
}

export interface DiscordChannelMeta {
  readonly id: string;
  readonly type: number;
  readonly name?: string;
  readonly guildId?: string;
  readonly parentId?: string;
}

interface RateLimitBucketState {
  remaining: number;
  resetAtMs: number;
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal.aborted) return Promise.reject(new Error('Discord API client disposed'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Discord API client disposed'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Lightweight Discord REST API v10 client (zero heavy SDK dependencies).
 *
 * Enforces per-route rate-limit buckets, global 429 backoff (never retrying 401/403 to
 * avoid Cloudflare invalid-request bans), `nonce` + `enforce_nonce` outbound idempotency,
 * bounded metadata/attachment caches, and clean `AbortController` teardown on `dispose()`.
 */
export class DiscordApiClient implements ConnectorMessenger {
  readonly maxOutboundMediaBytes = DISCORD_UPLOAD_MAX_BYTES;
  private readonly botToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleepImpl: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly disposeController = new AbortController();

  private readonly routeToBucket = new Map<string, string>();
  private readonly buckets = new Map<string, RateLimitBucketState>();
  private globalResetAtMs = 0;

  private readonly attachmentUrls: BoundedTtlCache<string, DiscordAttachmentUrlInfo>;
  private readonly channelCache: BoundedTtlCache<string, DiscordChannelMeta>;
  private readonly guildNames: BoundedTtlCache<string, string>;
  private readonly dmChannels: BoundedTtlCache<string, string>;
  private chatListCache: {
    readonly items: ReadonlyArray<{ readonly chatId: string; readonly title?: string }>;
    readonly expiresAt: number;
  } | null = null;

  constructor(options: {
    readonly botToken: string;
    readonly fetchImpl?: typeof fetch;
    readonly now?: () => number;
    readonly sleepImpl?: (ms: number, signal: AbortSignal) => Promise<void>;
  }) {
    this.botToken = options.botToken.trim();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.sleepImpl = options.sleepImpl ?? sleepWithAbort;
    this.attachmentUrls = new BoundedTtlCache(ATTACHMENT_URL_CACHE_MAX_ENTRIES, this.now);
    this.channelCache = new BoundedTtlCache(CHANNEL_CACHE_MAX_ENTRIES, this.now);
    this.guildNames = new BoundedTtlCache(CHANNEL_CACHE_MAX_ENTRIES, this.now);
    this.dmChannels = new BoundedTtlCache(DM_CHANNEL_CACHE_MAX_ENTRIES, this.now);
  }

  dispose(): void {
    if (!this.disposeController.signal.aborted) {
      this.disposeController.abort(new Error('Discord API client disposed'));
    }
    this.attachmentUrls.clear();
    this.channelCache.clear();
    this.guildNames.clear();
    this.dmChannels.clear();
    this.chatListCache = null;
  }

  rememberGuild(guildId: string, name?: string): void {
    const cleanId = guildId.trim();
    const cleanName = name?.trim();
    if (cleanId && cleanName) {
      this.guildNames.set(cleanId, cleanName, CHANNEL_CACHE_TTL_MS);
    }
  }

  rememberChannel(meta: DiscordChannelMeta): void {
    const cleanId = meta.id.trim();
    if (!cleanId) return;
    this.channelCache.set(
      cleanId,
      {
        id: cleanId,
        type: meta.type,
        ...(meta.name?.trim() ? { name: meta.name.trim() } : {}),
        ...(meta.guildId?.trim() ? { guildId: meta.guildId.trim() } : {}),
        ...(meta.parentId?.trim() ? { parentId: meta.parentId.trim() } : {}),
      },
      CHANNEL_CACHE_TTL_MS
    );
  }

  getCachedChannel(channelId: string): DiscordChannelMeta | undefined {
    return this.channelCache.get(channelId.trim());
  }

  formatCachedChannelTitle(channelId: string): string | undefined {
    const meta = this.channelCache.get(channelId.trim());
    if (!meta?.name) return undefined;
    const guildName = meta.guildId ? this.guildNames.get(meta.guildId) : undefined;
    return guildName ? `${guildName} / #${meta.name}` : `#${meta.name}`;
  }

  rememberAttachments(urls: ReadonlyMap<string, DiscordAttachmentUrlInfo>): void {
    for (const [key, value] of urls) {
      this.attachmentUrls.set(key, value, ATTACHMENT_URL_CACHE_TTL_MS);
    }
  }

  private async waitForRateLimit(routeKey: string, bypassGlobal: boolean): Promise<void> {
    const now = this.now();
    if (!bypassGlobal && this.globalResetAtMs > now) {
      const waitMs = Math.min(MAX_RATE_LIMIT_WAIT_MS, this.globalResetAtMs - now);
      await this.sleepImpl(waitMs, this.disposeController.signal);
    }
    const bucketId = this.routeToBucket.get(routeKey);
    if (!bucketId) return;
    const bucket = this.buckets.get(bucketId);
    if (bucket && bucket.remaining <= 0 && bucket.resetAtMs > this.now()) {
      const waitMs = Math.min(MAX_RATE_LIMIT_WAIT_MS, bucket.resetAtMs - this.now());
      await this.sleepImpl(waitMs, this.disposeController.signal);
    }
  }

  private updateRateLimitFromHeaders(routeKey: string, headers: Headers): void {
    const bucketId = headers.get('x-ratelimit-bucket')?.trim();
    const remainingRaw = headers.get('x-ratelimit-remaining');
    const resetAfterRaw = headers.get('x-ratelimit-reset-after');
    if (bucketId && remainingRaw !== null && resetAfterRaw !== null) {
      const remaining = Number(remainingRaw);
      const resetAfterSec = Number(resetAfterRaw);
      if (Number.isFinite(remaining) && Number.isFinite(resetAfterSec)) {
        this.routeToBucket.set(routeKey, bucketId);
        this.buckets.set(bucketId, {
          remaining,
          resetAtMs: this.now() + Math.max(0, Math.ceil(resetAfterSec * 1_000)),
        });
      }
    }
  }

  private async requestJson<T>(
    apiPath: string,
    options: {
      readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
      readonly routeKey?: string;
      readonly body?: unknown;
      readonly formData?: FormData;
      readonly timeoutMs?: number;
      readonly bypassGlobalRateLimit?: boolean;
      readonly includeAuth?: boolean;
    } = {}
  ): Promise<T> {
    const method = options.method ?? 'GET';
    const routeKey = options.routeKey ?? `${method}:${apiPath.split('?')[0]}`;
    const timeoutMs = options.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    const bypassGlobal = options.bypassGlobalRateLimit ?? false;
    const includeAuth = options.includeAuth ?? true;

    for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
      if (this.disposeController.signal.aborted) {
        throw new Error('Discord API client disposed');
      }
      await this.waitForRateLimit(routeKey, bypassGlobal);

      const headers: Record<string, string> = {
        'User-Agent': USER_AGENT,
      };
      if (includeAuth) {
        headers.Authorization = `Bot ${this.botToken}`;
      }
      let body: BodyInit | undefined;
      if (options.formData) {
        body = options.formData;
      } else if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        body = JSON.stringify(options.body);
      }

      const response = await fetchWithAbortAndTimeout({
        fetchImpl: this.fetchImpl,
        url: `${DISCORD_API_BASE_URL}${apiPath}`,
        init: {
          method,
          headers,
          ...(body !== undefined ? { body } : {}),
        },
        disposeSignal: this.disposeController.signal,
        timeoutMs,
        providerLabel: 'Discord',
      });

      this.updateRateLimitFromHeaders(routeKey, response.headers);

      if (response.status === 204) {
        return undefined as T;
      }

      if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const parsed = (await response.json().catch(() => ({}))) as {
          retry_after?: number;
          global?: boolean;
        };
        const headerRetrySec = Number(response.headers.get('retry-after'));
        const retrySec =
          typeof parsed.retry_after === 'number' && Number.isFinite(parsed.retry_after)
            ? parsed.retry_after
            : Number.isFinite(headerRetrySec) && headerRetrySec > 0
              ? headerRetrySec
              : 1;
        const waitMs = Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(100, Math.ceil(retrySec * 1_000)));
        const isGlobal =
          parsed.global === true || response.headers.get('x-ratelimit-global') === 'true';
        if (isGlobal) {
          this.globalResetAtMs = Math.max(this.globalResetAtMs, this.now() + waitMs);
        }
        await this.sleepImpl(waitMs, this.disposeController.signal);
        continue;
      }

      if (!response.ok) {
        const errorBody = (await response.json().catch(() => undefined)) as
          | { code?: number; message?: string }
          | undefined;
        const detail = errorBody?.message?.trim() || response.statusText || 'Request failed';
        throw new DiscordApiError(
          `Discord API ${response.status}${errorBody?.code ? ` (code=${errorBody.code})` : ''}: ${detail}`,
          response.status,
          errorBody?.code
        );
      }

      return (await response.json()) as T;
    }

    throw new DiscordApiError('Discord API rate limit retries exhausted', 429);
  }

  async getCurrentUser(): Promise<DiscordBotUserInfo> {
    const user = await this.requestJson<{
      id?: string;
      username?: string;
      global_name?: string | null;
    }>('/users/@me', { method: 'GET', routeKey: 'GET:/users/@me' });
    const id = user.id?.trim();
    const username = user.username?.trim();
    if (!id || !username) {
      throw new DiscordApiError('Discord /users/@me returned incomplete bot identity', 502);
    }
    return {
      id,
      username,
      displayName: user.global_name?.trim() || username,
    };
  }

  async getGatewayBot(): Promise<DiscordGatewayBotInfo> {
    const data = await this.requestJson<{
      url?: string;
      shards?: number;
      session_start_limit?: {
        remaining?: number;
        reset_after?: number;
      };
    }>('/gateway/bot', { method: 'GET', routeKey: 'GET:/gateway/bot' });
    const url = data.url?.trim();
    if (!url) {
      throw new DiscordApiError('Discord /gateway/bot returned no Gateway URL', 502);
    }
    return {
      url,
      shards: typeof data.shards === 'number' && data.shards > 0 ? data.shards : 1,
      ...(typeof data.session_start_limit?.remaining === 'number'
        ? { remainingStarts: data.session_start_limit.remaining }
        : {}),
      ...(typeof data.session_start_limit?.reset_after === 'number'
        ? { resetAfterMs: data.session_start_limit.reset_after }
        : {}),
    };
  }

  async getChannelMeta(channelId: string): Promise<DiscordChannelMeta | undefined> {
    const cleanId = channelId.trim();
    if (!cleanId) return undefined;
    const cached = this.channelCache.get(cleanId);
    if (cached) return cached;
    try {
      const ch = await this.requestJson<{
        id?: string;
        type?: number;
        name?: string;
        guild_id?: string;
        parent_id?: string;
      }>(`/channels/${encodeURIComponent(cleanId)}`, {
        method: 'GET',
        routeKey: `GET:/channels/${cleanId}`,
      });
      if (!ch.id || typeof ch.type !== 'number') return undefined;
      const meta: DiscordChannelMeta = {
        id: ch.id,
        type: ch.type,
        ...(ch.name?.trim() ? { name: ch.name.trim() } : {}),
        ...(ch.guild_id?.trim() ? { guildId: ch.guild_id.trim() } : {}),
        ...(ch.parent_id?.trim() ? { parentId: ch.parent_id.trim() } : {}),
      };
      this.rememberChannel(meta);
      return meta;
    } catch {
      return undefined;
    }
  }

  async getChatTitle(chatId: string): Promise<string | undefined> {
    const cleanId = chatId.trim();
    if (!cleanId) return undefined;
    const cachedTitle = this.formatCachedChannelTitle(cleanId);
    if (cachedTitle) return cachedTitle;
    const meta = await this.getChannelMeta(cleanId);
    if (!meta?.name) return undefined;
    const guildName = meta.guildId ? this.guildNames.get(meta.guildId) : undefined;
    return guildName ? `${guildName} / #${meta.name}` : `#${meta.name}`;
  }

  async listChats(): Promise<ReadonlyArray<{ readonly chatId: string; readonly title?: string }>> {
    const now = this.now();
    if (this.chatListCache && this.chatListCache.expiresAt > now) {
      return this.chatListCache.items;
    }
    try {
      const guilds = await this.requestJson<ReadonlyArray<{ id?: string; name?: string }>>(
        '/users/@me/guilds?limit=50',
        { method: 'GET', routeKey: 'GET:/users/@me/guilds' }
      );
      const items: Array<{ readonly chatId: string; readonly title?: string }> = [];
      for (const guild of guilds ?? []) {
        const guildId = guild.id?.trim();
        if (!guildId) continue;
        const guildName = guild.name?.trim();
        if (guildName) this.rememberGuild(guildId, guildName);
        const channels = await this.requestJson<
          ReadonlyArray<{ id?: string; type?: number; name?: string; parent_id?: string }>
        >(`/guilds/${encodeURIComponent(guildId)}/channels`, {
          method: 'GET',
          routeKey: `GET:/guilds/${guildId}/channels`,
        }).catch(() => []);
        for (const ch of channels ?? []) {
          const chId = ch.id?.trim();
          if (!chId || typeof ch.type !== 'number') continue;
          if (!DISCORD_GUILD_TEXT_CHANNEL_TYPES.has(ch.type)) continue;
          const chName = ch.name?.trim();
          this.rememberChannel({
            id: chId,
            type: ch.type,
            ...(chName ? { name: chName } : {}),
            guildId,
            ...(ch.parent_id?.trim() ? { parentId: ch.parent_id.trim() } : {}),
          });
          const title = chName
            ? guildName
              ? `${guildName} / #${chName}`
              : `#${chName}`
            : undefined;
          items.push({ chatId: chId, ...(title ? { title } : {}) });
          if (items.length >= 200) break;
        }
        if (items.length >= 200) break;
      }
      this.chatListCache = { items, expiresAt: now + CHAT_LIST_CACHE_TTL_MS };
      return items;
    } catch {
      return [];
    }
  }

  async openDm(externalUserId: string): Promise<string | undefined> {
    const cleanUserId = externalUserId.trim();
    if (!cleanUserId) return undefined;
    const cached = this.dmChannels.get(cleanUserId);
    if (cached) return cached;
    const dm = await this.requestJson<{ id?: string }>('/users/@me/channels', {
      method: 'POST',
      routeKey: 'POST:/users/@me/channels',
      body: { recipient_id: cleanUserId },
    });
    const dmId = dm.id?.trim();
    if (dmId) {
      this.dmChannels.set(cleanUserId, dmId, DM_CHANNEL_CACHE_TTL_MS);
    }
    return dmId;
  }

  private async postChannelMessage(
    chatId: string,
    payload: Record<string, unknown>
  ): Promise<{ messageId?: string }> {
    const cleanChatId = chatId.trim();
    if (!cleanChatId) {
      throw new DiscordApiError('Discord channel ID is required to send a message', 400);
    }
    const created = await this.requestJson<{ id?: string }>(
      `/channels/${encodeURIComponent(cleanChatId)}/messages`,
      {
        method: 'POST',
        routeKey: `POST:/channels/${cleanChatId}/messages`,
        body: payload,
      }
    );
    return { ...(created?.id?.trim() ? { messageId: created.id.trim() } : {}) };
  }

  async send(args: {
    readonly target: ConnectorDeliveryTarget;
    readonly text: string;
    readonly card?: ConnectorOutboundRichCard;
    readonly idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    const chatId =
      args.target.kind === 'chat'
        ? args.target.threadId?.trim() || args.target.chatId.trim()
        : args.target.chatId.trim();
    return await this.deliverMessage({
      chatId,
      ...(args.target.kind === 'reply' ? { replyToMessageId: args.target.messageId.trim() } : {}),
      text: args.text,
      card: args.card,
      idempotencyKey: args.idempotencyKey,
    });
  }

  private async deliverMessage(args: {
    readonly chatId: string;
    readonly replyToMessageId?: string;
    readonly text: string;
    readonly card?: ConnectorOutboundRichCard;
    readonly idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    const baseReference = args.replyToMessageId
      ? {
          message_reference: {
            message_id: args.replyToMessageId,
            channel_id: args.chatId,
            fail_if_not_exists: false,
          },
        }
      : {};
    const allowedMentions = { parse: [], replied_user: false };

    if (args.card) {
      const cardPayload = buildDiscordCardPayload(args.card);
      const nonce = deriveDiscordNonce(args.idempotencyKey);
      return await this.postChannelMessage(args.chatId, {
        ...baseReference,
        allowed_mentions: allowedMentions,
        embeds: cardPayload.embeds,
        ...(cardPayload.components.length > 0 ? { components: cardPayload.components } : {}),
        ...(nonce ? { nonce, enforce_nonce: true } : {}),
      });
    }

    const chunks = splitDiscordMessageChunks(args.text);
    if (chunks.length === 0) return {};

    let lastMessageId: string | undefined;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunkKey = args.idempotencyKey ? `${args.idempotencyKey}:chunk:${i}` : undefined;
      const nonce = deriveDiscordNonce(chunkKey);
      const sent = await this.postChannelMessage(args.chatId, {
        ...(i === 0 ? baseReference : {}),
        allowed_mentions: allowedMentions,
        content: chunks[i],
        ...(nonce ? { nonce, enforce_nonce: true } : {}),
      });
      if (sent.messageId) lastMessageId = sent.messageId;
    }
    return { ...(lastMessageId ? { messageId: lastMessageId } : {}) };
  }

  /**
   * Answers a Discord component interaction within the 3-second callback deadline.
   * Per Discord docs, interaction callbacks bypass the global 50 req/s REST limit.
   */
  async respondToInteraction(
    interactionId: string,
    interactionToken: string,
    payload:
      | { readonly type: 7; readonly data: Record<string, unknown> }
      | { readonly type: 4; readonly data: { readonly content: string; readonly flags: number } }
  ): Promise<void> {
    await this.requestJson<void>(
      `/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`,
      {
        method: 'POST',
        routeKey: 'POST:/interactions/callback',
        body: payload,
        bypassGlobalRateLimit: true,
        includeAuth: false,
      }
    );
  }

  async addReaction(args: {
    readonly chatId: string;
    readonly messageId: string;
    readonly emoji: string;
  }): Promise<{ reactionId?: string }> {
    const cleanChatId = args.chatId.trim();
    const cleanMessageId = args.messageId.trim();
    const cleanEmoji = args.emoji.trim();
    if (!cleanChatId || !cleanMessageId || !cleanEmoji) return {};
    await this.requestJson<void>(
      `/channels/${encodeURIComponent(cleanChatId)}/messages/${encodeURIComponent(cleanMessageId)}/reactions/${encodeURIComponent(cleanEmoji)}/@me`,
      {
        method: 'PUT',
        routeKey: `PUT:/channels/${cleanChatId}/messages/reactions`,
      }
    );
    return {};
  }

  async getMessage(args: {
    readonly chatId: string;
    readonly messageId: string;
  }): Promise<ExternalQuotedMessage | undefined> {
    const cleanChatId = args.chatId.trim();
    const cleanMessageId = args.messageId.trim();
    if (!cleanChatId || !cleanMessageId) return undefined;
    try {
      const msg = await this.requestJson<DiscordMessagePayload>(
        `/channels/${encodeURIComponent(cleanChatId)}/messages/${encodeURIComponent(cleanMessageId)}`,
        {
          method: 'GET',
          routeKey: `GET:/channels/${cleanChatId}/messages`,
        }
      );
      const { quoted, urls } = extractDiscordQuotedMessage(msg);
      this.rememberAttachments(urls);
      return quoted;
    } catch {
      return undefined;
    }
  }

  async downloadMedia(args: {
    readonly chatId?: string;
    readonly ref: ExternalMessageAttachmentRef;
    readonly maxBytes?: number;
  }): Promise<ConnectorDownloadedMedia> {
    const isImage = args.ref.kind === 'image';
    const maxBytes =
      args.maxBytes ?? (isImage ? SESSION_IMAGE_MAX_SIZE_BYTES : SESSION_FILE_MAX_SIZE_BYTES);
    let info = this.attachmentUrls.get(args.ref.resourceKey);
    if (!info && args.chatId && args.ref.messageId) {
      const refreshed = await this.requestJson<DiscordMessagePayload>(
        `/channels/${encodeURIComponent(args.chatId)}/messages/${encodeURIComponent(args.ref.messageId)}`,
        {
          method: 'GET',
          routeKey: `GET:/channels/${args.chatId}/messages`,
        }
      ).catch(() => undefined);
      if (refreshed) {
        const extracted = extractDiscordMessageAttachments(
          args.ref.messageId,
          refreshed.attachments
        );
        this.rememberAttachments(extracted.urls);
        info = extracted.urls.get(args.ref.resourceKey);
      }
    }
    if (!info?.url) {
      throw new ConnectorMediaError(
        'download_failed',
        `Discord attachment URL unavailable for ${args.ref.resourceKey}`
      );
    }
    if (info.size && info.size > maxBytes) {
      throw new ConnectorMediaError(
        'too_large',
        `Discord ${isImage ? 'image' : 'file'} exceeds size limit`
      );
    }

    const response = await fetchWithAbortAndTimeout({
      fetchImpl: this.fetchImpl,
      url: info.url,
      init: { method: 'GET' },
      disposeSignal: this.disposeController.signal,
      timeoutMs: MEDIA_HTTP_TIMEOUT_MS,
      providerLabel: 'Discord',
    });
    if (response.status === 403) {
      throw new ConnectorMediaError('permission_denied', 'Discord denied attachment download', {
        userHint: '无法下载 Discord 附件，请检查 Bot 的 VIEW_CHANNEL / READ_MESSAGE_HISTORY 权限。',
      });
    }
    if (!response.ok) {
      throw new ConnectorMediaError(
        'download_failed',
        `Discord attachment download HTTP ${response.status}`
      );
    }

    const bytes = await readResponseBytesWithLimit(
      response,
      maxBytes,
      `Discord ${isImage ? 'image' : 'file'}`
    );
    const fileName = args.ref.fileName ?? info.fileName ?? `${args.ref.resourceKey}.bin`;
    if (isImage) {
      return inspectDownloadedImage({
        bytes,
        providerLabel: 'Discord',
        resolveFileName: () => fileName,
      });
    }

    const mimeType =
      info.contentType?.split(';')[0]?.trim() ||
      response.headers.get('content-type')?.split(';')[0]?.trim() ||
      inferSessionFileMimeType(fileName) ||
      'application/octet-stream';
    return {
      kind: 'file',
      bytes,
      mimeType,
      fileName,
    };
  }

  async sendMedia(args: {
    readonly target: ConnectorDeliveryTarget;
    readonly bytes: Buffer;
    readonly mimeType: string;
    readonly fileName: string;
    readonly idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    if (args.bytes.byteLength > DISCORD_UPLOAD_MAX_BYTES) {
      throw new ConnectorMediaError(
        'too_large',
        `Discord attachment exceeds ${Math.round(DISCORD_UPLOAD_MAX_BYTES / (1024 * 1024))} MB upload limit`
      );
    }
    const chatId =
      args.target.kind === 'chat'
        ? args.target.threadId?.trim() || args.target.chatId.trim()
        : args.target.chatId.trim();
    if (!chatId) {
      throw new ConnectorMediaError('upload_failed', 'Discord channel ID is required for upload');
    }

    const nonce = deriveDiscordNonce(args.idempotencyKey);
    const payloadJson: Record<string, unknown> = {
      allowed_mentions: { parse: [], replied_user: false },
      ...(args.target.kind === 'reply'
        ? {
            message_reference: {
              message_id: args.target.messageId,
              channel_id: chatId,
              fail_if_not_exists: false,
            },
          }
        : {}),
      ...(nonce ? { nonce, enforce_nonce: true } : {}),
      attachments: [{ id: 0, filename: args.fileName }],
    };

    const formData = new FormData();
    formData.append('payload_json', JSON.stringify(payloadJson));
    formData.append(
      'files[0]',
      new Blob([new Uint8Array(args.bytes)], { type: args.mimeType || 'application/octet-stream' }),
      args.fileName
    );

    try {
      const created = await this.requestJson<{ id?: string }>(
        `/channels/${encodeURIComponent(chatId)}/messages`,
        {
          method: 'POST',
          routeKey: `POST:/channels/${chatId}/messages`,
          formData,
          timeoutMs: MEDIA_HTTP_TIMEOUT_MS,
        }
      );
      return { ...(created?.id?.trim() ? { messageId: created.id.trim() } : {}) };
    } catch (error) {
      if (error instanceof DiscordApiError) {
        if (error.httpStatus === 403) {
          throw new ConnectorMediaError('permission_denied', error.message, {
            cause: error,
            userHint:
              '附件发送失败，请在 Discord 服务器中为 Bot 开启 ATTACH_FILES 与 SEND_MESSAGES_IN_THREADS 权限后重试。',
          });
        }
        if (error.httpStatus === 413 || error.apiCode === 40005) {
          throw new ConnectorMediaError('too_large', error.message, { cause: error });
        }
      }
      throw new ConnectorMediaError(
        'upload_failed',
        error instanceof Error ? error.message : String(error),
        { cause: error }
      );
    }
  }
}
