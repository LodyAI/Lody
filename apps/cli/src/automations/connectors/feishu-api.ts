import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  inspectSessionImageBytes,
  SESSION_FILE_MAX_SIZE_BYTES,
  SESSION_IMAGE_MAX_SIZE_BYTES,
  type ExternalMessageAttachmentRef,
  type ExternalQuotedMessage,
} from '@lody/shared';
import {
  buildFeishuCardJson2Payloads,
  classifyFeishuOutboundMedia,
  extensionForSessionImageMime,
  extractFeishuMessageAttachments,
  extractFeishuReadableMessageText,
  FEISHU_UPLOAD_FILE_MAX_BYTES,
  FEISHU_UPLOAD_IMAGE_MAX_BYTES,
  formatFeishuMergeForwardMessages,
  hasFeishuMarkdownFormatting,
  resolveFeishuApiBaseUrl,
  resolveFeishuFileMimeAndExtension,
  splitFeishuTextChunks,
  type FeishuDomain,
  type FeishuMessageApiItem,
  type FeishuUploadFileType,
} from './feishu-format';
import {
  ConnectorMediaError,
  type ConnectorDeliveryTarget,
  type ConnectorDownloadedMedia,
  type ConnectorOutboundRichCard,
} from './types';

export { FEISHU_UPLOAD_FILE_MAX_BYTES, FEISHU_UPLOAD_IMAGE_MAX_BYTES };

const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const IMAGE_HTTP_TIMEOUT_MS = 30_000;
const FILE_HTTP_TIMEOUT_MS = 60_000;
const ERROR_JSON_MAX_BYTES = 64 * 1024;
const FEISHU_UUID_MAX_CHARS = 48;
const MESSAGE_CACHE_TTL_MS = 5 * 60_000;
const MESSAGE_CACHE_MAX_ENTRIES = 128;
const UPLOAD_CACHE_TTL_MS = 5 * 60_000;
const UPLOAD_CACHE_MAX_ENTRIES = 16;
const CHAT_LIST_CACHE_TTL_MS = 60_000;
const CHAT_NAME_CACHE_TTL_MS = 10 * 60_000;
const CHAT_NAME_NULL_CACHE_TTL_MS = 60_000;
const CHAT_NAME_CACHE_MAX_ENTRIES = 256;
const FEISHU_FILE_TOO_LARGE_ERROR_CODE = 234037;

const TOKEN_EXPIRED_ERROR_CODES = new Set([99991661, 99991663, 99991664]);
const PERMISSION_DENIED_ERROR_CODES = new Set([99991668, 99991672]);
const NON_FALLBACK_FEISHU_ERROR_CODES = new Set([
  ...TOKEN_EXPIRED_ERROR_CODES,
  ...PERMISSION_DENIED_ERROR_CODES,
  99991401,
  230002,
  230006,
  230011,
  230013,
  230027,
]);

export class FeishuApiError extends Error {
  readonly httpStatus: number;
  readonly apiCode?: number;

  constructor(message: string, httpStatus: number, apiCode?: number) {
    super(message);
    this.name = 'FeishuApiError';
    this.httpStatus = httpStatus;
    this.apiCode = apiCode;
  }
}

class BoundedTtlCache<K, V> {
  private readonly entries = new Map<K, { readonly value: V; readonly expiresAt: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number
  ) {}

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: K, value: V, ttlMs: number): void {
    const now = this.now();
    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      for (const [k, entry] of this.entries) {
        if (entry.expiresAt <= now) this.entries.delete(k);
      }
      if (this.entries.size >= this.maxEntries) {
        const oldest = this.entries.keys().next().value;
        if (oldest !== undefined) this.entries.delete(oldest);
      }
    }
    this.entries.set(key, { value, expiresAt: now + ttlMs });
  }

  clear(): void {
    this.entries.clear();
  }
}

function isFeishuPermissionDenied(httpStatus: number, apiCode?: number, detail?: string): boolean {
  if (httpStatus === 403) return true;
  if (apiCode !== undefined && PERMISSION_DENIED_ERROR_CODES.has(apiCode)) return true;
  return Boolean(detail && /im:resource|no permission|access denied/i.test(detail));
}

function isTokenExpired(httpStatus: number, apiCode?: number): boolean {
  return httpStatus === 401 || (apiCode !== undefined && TOKEN_EXPIRED_ERROR_CODES.has(apiCode));
}

function isRecoverableFeishuFormatError(error: unknown): boolean {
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

function mapFeishuMediaError(args: {
  readonly action: 'download' | 'upload';
  readonly label: string;
  readonly httpStatus: number;
  readonly code?: number;
  readonly msg: string;
}): ConnectorMediaError {
  if (args.code === FEISHU_FILE_TOO_LARGE_ERROR_CODE) {
    return new ConnectorMediaError(
      'too_large',
      `Feishu ${args.label} ${args.action} exceeds size limit (code=${args.code}): ${args.msg}`
    );
  }
  if (isFeishuPermissionDenied(args.httpStatus, args.code, args.msg)) {
    return new ConnectorMediaError(
      'permission_denied',
      `Feishu ${args.label} ${args.action} denied (code=${args.code ?? args.httpStatus}): ${args.msg}`
    );
  }
  return new ConnectorMediaError(
    args.action === 'download' ? 'download_failed' : 'upload_failed',
    `Feishu ${args.label} ${args.action} failed (code=${args.code ?? args.httpStatus}): ${args.msg}`
  );
}

function parseContentDispositionFileName(header: string | null): string | undefined {
  if (!header) return undefined;
  const starMatch = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(header);
  if (starMatch?.[1]) {
    try {
      const decoded = path.basename(decodeURIComponent(starMatch[1].trim()));
      if (decoded) return decoded;
    } catch {
      // Ignore malformed RFC 5987 header.
    }
  }
  const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(header);
  if (plainMatch?.[1]) {
    const base = path.basename(plainMatch[1].trim());
    if (base) return base;
  }
  return undefined;
}

function sanitizeFileName(
  rawName: string | undefined,
  fallbackStem: string,
  extension: string,
  kindPrefix: string
): string {
  const normalized = (rawName ?? '').replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const cleaned = Array.from(base)
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      if (code < 0x20 || code === 0x7f) return '_';
      if ('/<>:"|?*\\'.includes(char)) return '_';
      return char;
    })
    .join('')
    .replace(/^[.\s]+/, '')
    .trim();
  if (cleaned) {
    const bounded = cleaned.slice(0, 120).trim();
    if (bounded) {
      if (bounded.includes('.') || !extension || extension === 'bin') {
        return bounded;
      }
      return `${bounded.slice(0, Math.max(1, 119 - extension.length))}.${extension}`;
    }
  }
  const safeStem = fallbackStem.replace(/[^A-Za-z0-9_-]/g, '').slice(-16) || kindPrefix;
  return `feishu-${kindPrefix}-${safeStem}.${extension || 'bin'}`;
}

async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number,
  label: string
): Promise<Buffer> {
  const headerLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(headerLength) && headerLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new ConnectorMediaError(
      'too_large',
      `${label} exceeds maximum size of ${maxBytes} bytes (Content-Length: ${headerLength})`
    );
  }

  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new ConnectorMediaError(
        'too_large',
        `${label} exceeds maximum size of ${maxBytes} bytes`
      );
    }
    return buffer;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ConnectorMediaError(
          'too_large',
          `${label} exceeds maximum size of ${maxBytes} bytes`
        );
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

/** Reads at most `ERROR_JSON_MAX_BYTES` from an error response body and parses JSON if valid. */
async function readBoundedErrorJson(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const bytes = await readResponseBytesWithLimit(
      response,
      ERROR_JSON_MAX_BYTES,
      'Error response'
    );
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function tryParseFeishuErrorEnvelope(
  bytes: Buffer,
  contentType: string
): { readonly code: number; readonly msg: string } | null {
  if (!contentType.includes('application/json') || bytes.length > ERROR_JSON_MAX_BYTES) {
    return null;
  }
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.code === 'number' && rec.code !== 0 && typeof rec.msg === 'string') {
      return { code: rec.code, msg: rec.msg };
    }
    return null;
  } catch {
    return null;
  }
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
 * Handles `tenant_access_token` caching, expiry retry, lifecycle disposal abort,
 * bot discovery, IM replies, and binary image/video/audio/file transfers.
 */
export class FeishuApiClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly requestTimeoutMs: number;
  private readonly disposeController = new AbortController();
  private cachedToken: { token: string; expiresAt: number } | null = null;
  private inflightTokenPromise: Promise<string> | null = null;
  private tokenGeneration = 0;
  private readonly chatNameCache: BoundedTtlCache<string, string | null>;
  private chatListCache: {
    readonly items: ReadonlyArray<{ readonly chatId: string; readonly title?: string }>;
    readonly expiresAt: number;
  } | null = null;
  private readonly messageCache: BoundedTtlCache<string, ExternalQuotedMessage>;
  private readonly uploadedImageKeyCache: BoundedTtlCache<string, string>;
  private readonly uploadedFileKeyCache: BoundedTtlCache<string, string>;

  constructor(private readonly options: FeishuApiClientOptions) {
    this.baseUrl = resolveFeishuApiBaseUrl(options.domain ?? 'feishu');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.chatNameCache = new BoundedTtlCache(CHAT_NAME_CACHE_MAX_ENTRIES, this.now);
    this.messageCache = new BoundedTtlCache(MESSAGE_CACHE_MAX_ENTRIES, this.now);
    this.uploadedImageKeyCache = new BoundedTtlCache(UPLOAD_CACHE_MAX_ENTRIES, this.now);
    this.uploadedFileKeyCache = new BoundedTtlCache(UPLOAD_CACHE_MAX_ENTRIES, this.now);
  }

  /** Aborts in-flight HTTP work and clears bounded caches on connection teardown. */
  dispose(): void {
    if (!this.disposeController.signal.aborted) {
      this.disposeController.abort(new Error('Feishu API client disposed'));
    }
    this.invalidateToken();
    this.chatNameCache.clear();
    this.chatListCache = null;
    this.messageCache.clear();
    this.uploadedImageKeyCache.clear();
    this.uploadedFileKeyCache.clear();
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number = this.requestTimeoutMs
  ): Promise<Response> {
    if (this.disposeController.signal.aborted) {
      throw new Error('Feishu API client disposed');
    }
    const timeoutSignal = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
    const signal = timeoutSignal
      ? AbortSignal.any([this.disposeController.signal, timeoutSignal])
      : this.disposeController.signal;
    try {
      return await this.fetchImpl(url, { ...init, signal });
    } catch (error) {
      if (this.disposeController.signal.aborted) {
        throw new Error('Feishu HTTP request aborted on client disposal', { cause: error });
      }
      if (timeoutSignal?.aborted) {
        throw new Error(`Feishu HTTP request timed out after ${timeoutMs}ms`, { cause: error });
      }
      throw error;
    }
  }

  private timeoutAtLeast(floorMs: number): number {
    return this.requestTimeoutMs <= 0 ? 0 : Math.max(this.requestTimeoutMs, floorMs);
  }

  invalidateToken(failedToken?: string): void {
    if (failedToken && this.cachedToken && this.cachedToken.token !== failedToken) {
      return;
    }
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

  private async withTokenRetry<T>(
    operation: (
      token: string,
      attempt: 1 | 2
    ) => Promise<{ retry: true } | { retry: false; value: T }>
  ): Promise<T> {
    const firstToken = await this.getTenantAccessToken(false);
    const first = await operation(firstToken, 1);
    if (!first.retry) return first.value;
    this.invalidateToken(firstToken);
    const secondToken = await this.getTenantAccessToken(true);
    const second = await operation(secondToken, 2);
    if (second.retry) {
      throw new FeishuApiError('Feishu token refresh retry exhausted', 401);
    }
    return second.value;
  }

  private async requestJson<T>(
    reqPath: string,
    init: { method: 'GET' | 'POST'; body?: Record<string, unknown> }
  ): Promise<T> {
    return await this.withTokenRetry<T>(async (token, attempt) => {
      const response = await this.fetchWithTimeout(`${this.baseUrl}${reqPath}`, {
        method: init.method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(init.body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      });

      const payload = response.ok
        ? ((await response.json().catch(() => null)) as Record<string, unknown> | null)
        : await readBoundedErrorJson(response);
      const code = typeof payload?.code === 'number' ? payload.code : undefined;

      if (attempt === 1 && isTokenExpired(response.status, code)) {
        return { retry: true };
      }
      if (!response.ok || (code !== undefined && code !== 0)) {
        const msg = typeof payload?.msg === 'string' ? payload.msg : `HTTP ${response.status}`;
        throw new FeishuApiError(
          `Feishu API ${reqPath} failed (code=${code ?? response.status}): ${msg}`,
          response.status,
          code
        );
      }
      return { retry: false, value: payload as T };
    });
  }

  private async postMessage(
    target: ConnectorDeliveryTarget,
    msgType: 'text' | 'interactive' | 'image' | 'file' | 'media' | 'audio',
    content: string,
    uuid?: string
  ): Promise<string | undefined> {
    const isChat = target.kind === 'chat';
    const reqPath = isChat
      ? '/open-apis/im/v1/messages?receive_id_type=chat_id'
      : `/open-apis/im/v1/messages/${encodeURIComponent(target.messageId)}/reply`;
    const res = await this.requestJson<{ data?: { message_id?: string } }>(reqPath, {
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
    target: ConnectorDeliveryTarget;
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
    target: ConnectorDeliveryTarget;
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
        if (!isRecoverableFeishuFormatError(error)) throw error;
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
    target: ConnectorDeliveryTarget,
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
    const cached = this.chatNameCache.get(cleanId);
    if (cached !== undefined) {
      return cached ?? undefined;
    }
    try {
      const res = await this.requestJson<{ data?: { name?: string } }>(
        `/open-apis/im/v1/chats/${encodeURIComponent(cleanId)}`,
        { method: 'GET' }
      );
      const name = res.data?.name?.trim() || null;
      this.chatNameCache.set(
        cleanId,
        name,
        name !== null ? CHAT_NAME_CACHE_TTL_MS : CHAT_NAME_NULL_CACHE_TTL_MS
      );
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
          this.chatNameCache.set(chatId, title, CHAT_NAME_CACHE_TTL_MS);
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

  /**
   * Streams a Feishu message resource once under `maxBytes`, eliminating `response.clone()`
   * so chunked `200 OK` `.json` files cannot bypass size caps while still detecting Feishu's
   * `<= 64 KiB` JSON error envelopes.
   */
  private async downloadMessageResource(args: {
    readonly messageId: string;
    readonly resourceKey: string;
    readonly type: 'image' | 'file';
    readonly maxBytes: number;
    readonly label: string;
    readonly timeoutMs: number;
  }): Promise<{
    readonly bytes: Buffer;
    readonly contentType: string | null;
    readonly contentDisposition: string | null;
  }> {
    const reqPath = `/open-apis/im/v1/messages/${encodeURIComponent(args.messageId)}/resources/${encodeURIComponent(args.resourceKey)}?type=${args.type}`;
    return await this.withTokenRetry<{
      readonly bytes: Buffer;
      readonly contentType: string | null;
      readonly contentDisposition: string | null;
    }>(async (token, attempt) => {
      const response = await this.fetchWithTimeout(
        `${this.baseUrl}${reqPath}`,
        {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}` },
        },
        args.timeoutMs
      );

      if (!response.ok) {
        const payload = await readBoundedErrorJson(response);
        const code = typeof payload?.code === 'number' ? payload.code : undefined;
        if (attempt === 1 && isTokenExpired(response.status, code)) {
          return { retry: true };
        }
        const msg = typeof payload?.msg === 'string' ? payload.msg : `HTTP ${response.status}`;
        throw mapFeishuMediaError({
          action: 'download',
          label: args.label,
          httpStatus: response.status,
          code,
          msg,
        });
      }

      const contentType = response.headers.get('content-type');
      const lowerContentType = contentType?.toLowerCase() ?? '';
      const bytes = await readResponseBytesWithLimit(response, args.maxBytes, args.label);

      // Feishu occasionally returns HTTP 200 with a JSON `{ code !== 0, msg }` error envelope;
      // check only small payloads so real `.json` attachments of any size stay untouched.
      const envelope = tryParseFeishuErrorEnvelope(bytes, lowerContentType);
      if (envelope) {
        if (attempt === 1 && isTokenExpired(response.status, envelope.code)) {
          return { retry: true };
        }
        throw mapFeishuMediaError({
          action: 'download',
          label: args.label,
          httpStatus: response.status,
          code: envelope.code,
          msg: envelope.msg,
        });
      }

      if (bytes.length === 0) {
        throw new ConnectorMediaError('download_failed', `Feishu returned an empty ${args.label}`);
      }
      return {
        retry: false,
        value: {
          bytes,
          contentType,
          contentDisposition: response.headers.get('content-disposition'),
        },
      };
    });
  }

  async downloadMedia(args: {
    readonly ref: ExternalMessageAttachmentRef;
    readonly maxBytes?: number;
  }): Promise<ConnectorDownloadedMedia> {
    const messageId = args.ref.messageId.trim();
    const resourceKey = args.ref.resourceKey.trim();
    if (!messageId || !resourceKey) {
      throw new ConnectorMediaError('download_failed', 'Missing messageId or resourceKey');
    }

    if (args.ref.kind === 'image') {
      const maxBytes = Math.max(1, args.maxBytes ?? SESSION_IMAGE_MAX_SIZE_BYTES);
      const res = await this.downloadMessageResource({
        messageId,
        resourceKey,
        type: 'image',
        maxBytes,
        label: 'image',
        timeoutMs: this.timeoutAtLeast(IMAGE_HTTP_TIMEOUT_MS),
      });
      const sniffed = inspectSessionImageBytes(res.bytes);
      if (sniffed.kind !== 'allowed') {
        throw new ConnectorMediaError(
          'unsupported_format',
          'Unsupported Feishu image format (only PNG, JPG, WebP, GIF are supported)'
        );
      }
      const headerName = parseContentDispositionFileName(res.contentDisposition);
      const fileName = sanitizeFileName(
        args.ref.fileName ?? headerName,
        resourceKey,
        extensionForSessionImageMime(sniffed.mimeType),
        'image'
      );
      return {
        kind: 'image',
        bytes: res.bytes,
        mimeType: sniffed.mimeType,
        fileName,
        ...(sniffed.width !== undefined ? { width: sniffed.width } : {}),
        ...(sniffed.height !== undefined ? { height: sniffed.height } : {}),
      };
    }

    const maxBytes = Math.max(1, args.maxBytes ?? SESSION_FILE_MAX_SIZE_BYTES);
    const res = await this.downloadMessageResource({
      messageId,
      resourceKey,
      type: 'file',
      maxBytes,
      label: 'file',
      timeoutMs: this.timeoutAtLeast(FILE_HTTP_TIMEOUT_MS),
    });
    const headerName = parseContentDispositionFileName(res.contentDisposition);
    const candidateName = args.ref.fileName?.trim() || headerName;
    const resolved = resolveFeishuFileMimeAndExtension({
      headerContentType: res.contentType,
      fileName: candidateName,
      kind: args.ref.kind,
    });
    const fileName = sanitizeFileName(
      candidateName,
      resourceKey,
      resolved.extension,
      args.ref.kind
    );
    return {
      kind: 'file',
      bytes: res.bytes,
      mimeType: resolved.mimeType,
      fileName,
    };
  }

  private async uploadMultipartResource(args: {
    readonly reqPath: string;
    readonly cache: BoundedTtlCache<string, string>;
    readonly cacheKey: string;
    readonly bytes: Buffer;
    readonly maxBytes: number;
    readonly label: string;
    readonly keyField: 'image_key' | 'file_key';
    readonly timeoutMs: number;
    readonly buildFormData: () => FormData;
  }): Promise<string> {
    if (args.bytes.length === 0) {
      throw new ConnectorMediaError('upload_failed', `Cannot upload an empty ${args.label}`);
    }
    if (args.bytes.length > args.maxBytes) {
      const limitMb = Math.round(args.maxBytes / (1024 * 1024));
      throw new ConnectorMediaError(
        'too_large',
        `${args.label} exceeds Feishu ${limitMb} MB upload limit (${args.bytes.length} bytes)`
      );
    }

    const cached = args.cache.get(args.cacheKey);
    if (cached) return cached;

    const uploadedKey = await this.withTokenRetry<string>(async (token, attempt) => {
      const response = await this.fetchWithTimeout(
        `${this.baseUrl}${args.reqPath}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: args.buildFormData(),
        },
        args.timeoutMs
      );

      const payload = response.ok
        ? ((await response.json().catch(() => null)) as Record<string, unknown> | null)
        : await readBoundedErrorJson(response);
      const code = typeof payload?.code === 'number' ? payload.code : undefined;

      if (attempt === 1 && isTokenExpired(response.status, code)) {
        return { retry: true };
      }
      if (!response.ok || (code !== undefined && code !== 0)) {
        const msg = typeof payload?.msg === 'string' ? payload.msg : `HTTP ${response.status}`;
        throw mapFeishuMediaError({
          action: 'upload',
          label: args.label,
          httpStatus: response.status,
          code,
          msg,
        });
      }

      const data = payload?.data as Record<string, unknown> | undefined;
      const key =
        typeof data?.[args.keyField] === 'string' ? (data[args.keyField] as string).trim() : '';
      if (!key) {
        throw new ConnectorMediaError(
          'upload_failed',
          `Feishu ${args.label} upload response missing ${args.keyField}`
        );
      }
      return { retry: false, value: key };
    });

    args.cache.set(args.cacheKey, uploadedKey, UPLOAD_CACHE_TTL_MS);
    return uploadedKey;
  }

  private async uploadImage(args: {
    bytes: Buffer;
    mimeType: string;
    fileName: string;
  }): Promise<string> {
    const digest = createHash('sha256').update(args.bytes).digest('hex');
    return await this.uploadMultipartResource({
      reqPath: '/open-apis/im/v1/images',
      cache: this.uploadedImageKeyCache,
      cacheKey: digest,
      bytes: args.bytes,
      maxBytes: FEISHU_UPLOAD_IMAGE_MAX_BYTES,
      label: 'image',
      keyField: 'image_key',
      timeoutMs: this.timeoutAtLeast(IMAGE_HTTP_TIMEOUT_MS),
      buildFormData: () => {
        const formData = new FormData();
        formData.set('image_type', 'message');
        const copied = new Uint8Array(args.bytes.byteLength);
        copied.set(args.bytes);
        formData.set('image', new Blob([copied], { type: args.mimeType }), args.fileName);
        return formData;
      },
    });
  }

  private async uploadFile(args: {
    bytes: Buffer;
    fileType: FeishuUploadFileType;
    fileName: string;
  }): Promise<string> {
    // Key cache by `${fileType}:${sha256}` because Feishu binds each `file_key` to its upload
    // `file_type`; a `media`/`audio` -> `file` fallback under `stream` must never reuse an `mp4`/`opus` key.
    const cacheKey = `${args.fileType}:${createHash('sha256').update(args.bytes).digest('hex')}`;
    return await this.uploadMultipartResource({
      reqPath: '/open-apis/im/v1/files',
      cache: this.uploadedFileKeyCache,
      cacheKey,
      bytes: args.bytes,
      maxBytes: FEISHU_UPLOAD_FILE_MAX_BYTES,
      label: 'file',
      keyField: 'file_key',
      timeoutMs: this.timeoutAtLeast(FILE_HTTP_TIMEOUT_MS),
      buildFormData: () => {
        const formData = new FormData();
        formData.set('file_type', args.fileType);
        formData.set('file_name', args.fileName);
        const copied = new Uint8Array(args.bytes.byteLength);
        copied.set(args.bytes);
        formData.set(
          'file',
          new Blob([copied], { type: 'application/octet-stream' }),
          args.fileName
        );
        return formData;
      },
    });
  }

  async sendMedia(args: {
    readonly target: ConnectorDeliveryTarget;
    readonly bytes: Buffer;
    readonly mimeType: string;
    readonly fileName: string;
    readonly idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    if (args.bytes.length === 0) {
      throw new ConnectorMediaError('upload_failed', 'Cannot upload an empty attachment');
    }
    if (args.bytes.length > FEISHU_UPLOAD_FILE_MAX_BYTES) {
      throw new ConnectorMediaError(
        'too_large',
        `Attachment exceeds Feishu 30 MB upload limit (${args.bytes.length} bytes)`
      );
    }

    const plan = classifyFeishuOutboundMedia({
      fileName: args.fileName,
      mimeType: args.mimeType,
      byteLength: args.bytes.length,
    });

    if (plan.msgType === 'image') {
      const imageKey = await this.uploadImage({
        bytes: args.bytes,
        mimeType: plan.mimeType,
        fileName: args.fileName,
      });
      const messageId = await this.postMessage(
        args.target,
        'image',
        JSON.stringify({ image_key: imageKey }),
        normalizeFeishuUuid(args.idempotencyKey, 0)
      );
      return { ...(messageId ? { messageId } : {}) };
    }

    const fileKey = await this.uploadFile({
      bytes: args.bytes,
      fileType: plan.fileType,
      fileName: args.fileName,
    });
    const content =
      plan.msgType === 'media'
        ? JSON.stringify({ file_key: fileKey, file_name: args.fileName })
        : JSON.stringify({ file_key: fileKey });
    try {
      const messageId = await this.postMessage(
        args.target,
        plan.msgType,
        content,
        normalizeFeishuUuid(args.idempotencyKey, 0)
      );
      return { ...(messageId ? { messageId } : {}) };
    } catch (error) {
      if (plan.msgType === 'file' || !isRecoverableFeishuFormatError(error)) throw error;
      const streamKey = await this.uploadFile({
        bytes: args.bytes,
        fileType: 'stream',
        fileName: args.fileName,
      });
      // Derived `:file` suffix avoids Feishu UUID collision with the rejected media/audio attempt.
      const fallbackUuid = args.idempotencyKey
        ? normalizeFeishuUuid(`${args.idempotencyKey}:file`, 0)
        : undefined;
      const messageId = await this.postMessage(
        args.target,
        'file',
        JSON.stringify({ file_key: streamKey }),
        fallbackUuid
      );
      return { ...(messageId ? { messageId } : {}) };
    }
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
    const cached = this.messageCache.get(cleanId);
    if (cached) return cached;

    try {
      const res = await this.requestJson<{
        data?: {
          items?: ReadonlyArray<FeishuMessageApiItem>;
        };
      }>(`/open-apis/im/v1/messages/${encodeURIComponent(cleanId)}?user_id_type=open_id`, {
        method: 'GET',
      });
      const items = res.data?.items ?? [];
      const item = items[0];
      if (!item) return undefined;
      const messageType = item.msg_type?.trim() || 'unknown';
      const deleted = item.deleted === true;
      const resolvedMessageId = item.message_id?.trim() || cleanId;
      const isMergeForward = messageType.toLowerCase() === 'merge_forward';
      const text =
        isMergeForward && !deleted && items.length > 1
          ? formatFeishuMergeForwardMessages(resolvedMessageId, items)
          : extractFeishuReadableMessageText({
              messageType,
              rawContent: item.body?.content,
              mentions: item.mentions,
              deleted,
            });
      // Feishu's `resources/:key` endpoint rejects downloads for child messages inside a
      // `merge_forward` container, so only chronological text summaries are extracted.
      const attachments = isMergeForward
        ? []
        : extractFeishuMessageAttachments({
            messageId: resolvedMessageId,
            messageType,
            rawContent: item.body?.content,
            deleted,
          });
      if (!text && attachments.length === 0) return undefined;
      const parsedCreatedAt = Number(item.create_time);
      const quoted: ExternalQuotedMessage = {
        messageId: resolvedMessageId,
        messageType,
        text,
        ...(item.sender?.id?.trim() ? { senderId: item.sender.id.trim() } : {}),
        ...(item.sender?.sender_type?.trim() ? { senderType: item.sender.sender_type.trim() } : {}),
        ...(Number.isFinite(parsedCreatedAt) && parsedCreatedAt > 0
          ? { createdAt: parsedCreatedAt }
          : {}),
        ...(deleted ? { deleted: true } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      };
      this.messageCache.set(cleanId, quoted, MESSAGE_CACHE_TTL_MS);
      return quoted;
    } catch {
      return undefined;
    }
  }
}
