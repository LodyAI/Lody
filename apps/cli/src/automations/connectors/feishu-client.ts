import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import type {
  BotConnectionRuntimeStatus,
  BotConnectionState,
  ExternalQuotedMessage,
} from '@lody/shared';
import { resolveProxyAgentCore } from '@/utils/proxy-core';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  FeishuFragmentCache,
  Pbbp2FrameType,
  Pbbp2HeaderKey,
  Pbbp2MessageType,
  type Pbbp2Frame,
} from './feishu-proto';
import type { ConnectorOutboundCardTone, ConnectorOutboundRichCard } from './types';

export type FeishuDomain = 'feishu' | 'lark';

export function resolveFeishuApiBaseUrl(domain: FeishuDomain): string {
  return domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
}

const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const FEISHU_MAX_TEXT_CHUNK_CHARS = 3_500;
const FEISHU_MAX_CARD_MARKDOWN_CHARS = 8_000;
const FEISHU_MAX_CARD_MARKDOWN_BYTES = 20_000;
const FEISHU_CARD_MAX_BUTTONS = 3;
const FEISHU_CARD_MAX_CALLBACK_BUTTONS = 6;
const FEISHU_UUID_MAX_CHARS = 48;
const MESSAGE_CACHE_TTL_MS = 5 * 60_000;
const MESSAGE_CACHE_MAX_ENTRIES = 128;
const CHAT_LIST_CACHE_TTL_MS = 60_000;
const CHAT_NAME_CACHE_TTL_MS = 10 * 60_000;
const CHAT_NAME_NULL_CACHE_TTL_MS = 60_000;
const DEFAULT_PING_INTERVAL_MS = 120_000;
const DEFAULT_RECONNECT_INTERVAL_MS = 15_000;
const DEFAULT_RECONNECT_NONCE_MS = 5_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_PING_TIMEOUT_MS = 30_000;

const TOKEN_EXPIRED_ERROR_CODES = new Set([99991661, 99991663, 99991664]);
const NON_FALLBACK_FEISHU_ERROR_CODES = new Set([
  99991661, 99991663, 99991664, 99991668, 99991672, 99991401, 230002, 230006, 230011, 230013,
  230027,
]);
const WS_RETRYABLE_ERROR_CODES = new Set([1, 1000040343]);

const FEISHU_CARD_TEMPLATE_BY_TONE: Record<ConnectorOutboundCardTone, string> = {
  neutral: 'wathet',
  info: 'blue',
  success: 'green',
  warning: 'orange',
  danger: 'red',
};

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
  if (error.apiCode !== undefined && NON_FALLBACK_FEISHU_ERROR_CODES.has(error.apiCode)) {
    return false;
  }
  return true;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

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

export function splitFeishuTextChunks(
  text: string,
  maxChars: number = FEISHU_MAX_TEXT_CHUNK_CHARS
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];
  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxChars) {
    let splitAt = remaining.lastIndexOf('\n', maxChars);
    if (splitAt < Math.floor(maxChars * 0.4)) {
      splitAt = remaining.lastIndexOf(' ', maxChars);
    }
    if (splitAt < Math.floor(maxChars * 0.4)) {
      splitAt = maxChars;
    }
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

export function hasFeishuMarkdownFormatting(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    /```[\s\S]*?```/.test(trimmed) ||
    /(^|\n)\s{0,3}#{1,6}\s+\S/.test(trimmed) ||
    /\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/.test(trimmed) ||
    /\*\*[^*\n]+\*\*/.test(trimmed) ||
    /~~[^~\n]+~~/.test(trimmed) ||
    /`[^`\n]+`/.test(trimmed) ||
    /(^|\n)\s*[-*+]\s+\S/.test(trimmed) ||
    /(^|\n)\s*\d+\.\s+\S/.test(trimmed) ||
    /(^|\n)\s*>\s+\S/.test(trimmed) ||
    /\|.+\|\s*\n\s*\|[\s:-]+\|/.test(trimmed) ||
    /(^|\n)\s*([-*_])\1{2,}\s*(\n|$)/.test(trimmed)
  );
}

function truncatePlainText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function stripMarkdownForPreview(markdown: string): string {
  return markdown
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, '$1')
    .replace(/(^|\n)\s{0,3}#{1,6}\s+/g, ' ')
    .replace(/(^|\n)\s*>\s?/g, ' ')
    .replace(/[*~`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeMarkdownLinkLabel(label: string): string {
  return label.replace(/[[\]()\\]/g, '\\$&');
}

function sanitizeHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/**
 * Splits Markdown into Feishu Card 2.0-safe chunks while preserving fenced code blocks
 * (closing an open fence at chunk end and reopening it at the next chunk start).
 */
export function splitFeishuMarkdownChunks(
  markdown: string,
  maxChars: number = FEISHU_MAX_CARD_MARKDOWN_CHARS,
  maxBytes: number = FEISHU_MAX_CARD_MARKDOWN_BYTES
): string[] {
  const trimmed = markdown.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars && Buffer.byteLength(trimmed, 'utf8') <= maxBytes) {
    return [trimmed];
  }

  const fenceOverhead = 16;
  const effectiveChars = Math.max(64, maxChars - fenceOverhead);
  const effectiveBytes = Math.max(128, maxBytes - fenceOverhead * 2);
  const lines = trimmed.split('\n');
  const chunks: string[] = [];
  let currentLines: string[] = [];
  let currentChars = 0;
  let currentBytes = 0;
  let activeFence: { marker: string; lang: string } | null = null;

  const flush = () => {
    if (currentLines.length === 0) return;
    if (activeFence) {
      currentLines.push(activeFence.marker);
    }
    const piece = currentLines.join('\n').trim();
    if (piece) chunks.push(piece);
    currentLines = activeFence ? [`${activeFence.marker}${activeFence.lang}`] : [];
    currentChars = currentLines[0]?.length ?? 0;
    currentBytes = currentLines[0] ? Buffer.byteLength(currentLines[0], 'utf8') : 0;
  };

  const pushSingleLine = (line: string) => {
    const sepLen = currentLines.length > 0 ? 1 : 0;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (
      currentLines.length > 0 &&
      (currentChars + sepLen + line.length > effectiveChars ||
        currentBytes + sepLen + lineBytes > effectiveBytes)
    ) {
      flush();
    }

    // Handle an exceptionally long single line without newlines.
    if (line.length > effectiveChars || lineBytes > effectiveBytes) {
      if (currentLines.length > 0 && !(activeFence && currentLines.length === 1)) {
        flush();
      }
      let rest = line;
      while (rest.length > 0) {
        let take = Math.min(rest.length, effectiveChars);
        while (take > 1 && Buffer.byteLength(rest.slice(0, take), 'utf8') > effectiveBytes) {
          take = Math.max(1, Math.floor(take * 0.8));
        }
        const slice = rest.slice(0, take);
        rest = rest.slice(take);
        currentLines.push(slice);
        currentChars += slice.length + 1;
        currentBytes += Buffer.byteLength(slice, 'utf8') + 1;
        if (rest.length > 0) flush();
      }
      return;
    }

    const nextSep = currentLines.length > 0 ? 1 : 0;
    currentLines.push(line);
    currentChars += nextSep + line.length;
    currentBytes += nextSep + lineBytes;
  };

  for (const line of lines) {
    const trimmedLine = line.trim();
    const fenceMatch = /^(`{3,}|~{3,})([^\n]*)$/.exec(trimmedLine);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2]!.trim();
      if (!activeFence) {
        pushSingleLine(line);
        activeFence = { marker, lang: info };
        continue;
      }
      if (
        marker[0] === activeFence.marker[0] &&
        marker.length >= activeFence.marker.length &&
        info === ''
      ) {
        pushSingleLine(line);
        activeFence = null;
        continue;
      }
    }
    pushSingleLine(line);
  }

  // Final flush without reopening a new trailing fence.
  if (currentLines.length > 0) {
    if (activeFence) {
      currentLines.push(activeFence.marker);
    }
    const piece = currentLines.join('\n').trim();
    if (piece) chunks.push(piece);
  }

  return chunks;
}

export function buildFeishuCardJson2Payloads(
  card: ConnectorOutboundRichCard
): Array<{ readonly payload: Record<string, unknown>; readonly markdownChunk: string }> {
  const cleanTitle = card.title?.trim() || undefined;
  const cleanSubtitle = card.subtitle?.trim() || undefined;
  const cleanFooter = card.footer?.trim() || undefined;
  const rawMarkdown = card.markdown.trim() || cleanSubtitle || cleanTitle || '';
  if (!rawMarkdown) return [];

  const chunks = splitFeishuMarkdownChunks(rawMarkdown);
  if (chunks.length === 0) return [];

  const validLinks: Array<{ label: string; url: string }> = [];
  const seenUrls = new Set<string>();
  for (const link of card.links ?? []) {
    const url = sanitizeHttpUrl(link.url);
    if (!url || seenUrls.has(url)) continue;
    seenUrls.add(url);
    validLinks.push({
      label: link.label.trim() || '查看链接',
      url,
    });
  }

  const validButtons = (card.buttons ?? [])
    .filter((btn) => Boolean(btn.token?.trim() && btn.label?.trim()))
    .slice(0, FEISHU_CARD_MAX_CALLBACK_BUTTONS);

  const bodyPreview = stripMarkdownForPreview(rawMarkdown);
  const summaryPreview = truncatePlainText(
    cleanTitle ? (bodyPreview ? `${cleanTitle}: ${bodyPreview}` : cleanTitle) : bodyPreview,
    120
  );
  const template = FEISHU_CARD_TEMPLATE_BY_TONE[card.tone ?? 'info'];

  return chunks.map((chunk, index) => {
    const elements: Array<Record<string, unknown>> = [
      {
        tag: 'markdown',
        content: chunk,
      },
    ];

    if (index === chunks.length - 1) {
      if (validButtons.length > 0 || validLinks.length > 0 || cleanFooter) {
        elements.push({ tag: 'hr' });
      }
      for (const btn of validButtons) {
        const buttonType = btn.tone === 'primary' || btn.tone === 'danger' ? btn.tone : 'default';
        elements.push({
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: truncatePlainText(btn.label, 40),
          },
          type: buttonType,
          size: 'small',
          width: 'default',
          ...(btn.disabled
            ? { disabled: true }
            : {
                behaviors: [
                  {
                    type: 'callback',
                    value: {
                      lodyCardActionToken: btn.token.trim(),
                    },
                  },
                ],
              }),
        });
      }
      const buttonLinks = validLinks.slice(0, FEISHU_CARD_MAX_BUTTONS);
      for (let b = 0; b < buttonLinks.length; b += 1) {
        const link = buttonLinks[b]!;
        elements.push({
          tag: 'button',
          text: {
            tag: 'plain_text',
            content: truncatePlainText(link.label, 40),
          },
          type: validButtons.length === 0 && b === 0 ? 'primary' : 'default',
          size: 'small',
          width: 'default',
          behaviors: [
            {
              type: 'open_url',
              default_url: link.url,
              pc_url: '',
              ios_url: '',
              android_url: '',
            },
          ],
        });
      }
      const overflowLinks = validLinks.slice(FEISHU_CARD_MAX_BUTTONS);
      if (overflowLinks.length > 0) {
        elements.push({
          tag: 'markdown',
          text_size: 'notation',
          content: overflowLinks
            .map((link) => `[${escapeMarkdownLinkLabel(link.label)}](${link.url})`)
            .join(' · '),
        });
      }
      if (cleanFooter) {
        elements.push({
          tag: 'markdown',
          text_size: 'notation',
          content: truncatePlainText(cleanFooter, 180),
        });
      }
    }

    const payload: Record<string, unknown> = {
      schema: '2.0',
      config: {
        width_mode: 'fill',
        update_multi: true,
        ...(summaryPreview ? { summary: { content: summaryPreview } } : {}),
      },
      ...(index === 0 && cleanTitle
        ? {
            header: {
              title: {
                tag: 'plain_text',
                content: truncatePlainText(cleanTitle, 100),
              },
              ...(cleanSubtitle
                ? {
                    subtitle: {
                      tag: 'plain_text',
                      content: truncatePlainText(cleanSubtitle, 100),
                    },
                  }
                : {}),
              template,
            },
          }
        : {}),
      body: {
        elements,
      },
    };

    return { payload, markdownChunk: chunk };
  });
}

function normalizeFeishuUuid(raw: string | undefined, chunkIndex: number): string | undefined {
  if (!raw?.trim()) return undefined;
  const keyed = chunkIndex === 0 ? raw.trim() : `${raw.trim()}:${chunkIndex}`;
  if (keyed.length <= FEISHU_UUID_MAX_CHARS) return keyed;
  return createHash('sha256').update(keyed).digest('hex').slice(0, FEISHU_UUID_MAX_CHARS);
}

function replaceFeishuMentionKeys(
  raw: string,
  mentions?: ReadonlyArray<{ readonly key?: string; readonly name?: string }>
): string {
  if (!mentions?.length) return raw;
  let result = raw;
  for (const mention of mentions) {
    if (!mention.key) continue;
    const replacement = mention.name?.trim() ? `@${mention.name.trim()}` : '';
    result = result.replaceAll(mention.key, replacement);
  }
  return result;
}

function flattenFeishuRichParagraphs(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const lines: string[] = [];
  for (const row of content) {
    if (!Array.isArray(row)) continue;
    const parts: string[] = [];
    for (const node of row) {
      if (!node || typeof node !== 'object') continue;
      const el = node as Record<string, unknown>;
      const tag = typeof el.tag === 'string' ? el.tag : '';
      if (tag === 'text' || tag === 'md') {
        if (typeof el.text === 'string') parts.push(el.text);
      } else if (tag === 'a') {
        const label = typeof el.text === 'string' ? el.text.trim() : '';
        const href = typeof el.href === 'string' ? el.href.trim() : '';
        if (label && href && label !== href) {
          parts.push(`${label} (${href})`);
        } else if (label || href) {
          parts.push(label || href);
        }
      } else if (tag === 'at') {
        const name =
          (typeof el.user_name === 'string' && el.user_name.trim()) ||
          (typeof el.user_id === 'string' && el.user_id.trim()) ||
          '';
        if (name) parts.push(`@${name}`);
      } else if (tag === 'code_block') {
        const code = typeof el.text === 'string' ? el.text.trim() : '';
        if (code) {
          const lang = typeof el.language === 'string' ? el.language.trim() : '';
          parts.push(`\n\`\`\`${lang}\n${code}\n\`\`\`\n`);
        }
      } else if (tag === 'img') {
        parts.push('[图片]');
      } else if (tag === 'media') {
        parts.push('[视频/媒体]');
      } else if (tag === 'emotion') {
        parts.push('[表情]');
      }
    }
    const line = parts.join('').trim();
    if (line) lines.push(line);
  }
  return lines;
}

function extractFeishuPostText(parsed: Record<string, unknown>): string {
  // Feishu `GET /im/v1/messages/:id` may return either flat `{ title, content }`
  // or localized `{ zh_cn: { title, content }, en_us: { ... } }`.
  let candidate: Record<string, unknown> | null = null;
  if (Array.isArray(parsed.content) || typeof parsed.title === 'string') {
    candidate = parsed;
  } else {
    for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
      const entry = parsed[locale];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        candidate = entry as Record<string, unknown>;
        break;
      }
    }
    if (!candidate) {
      for (const value of Object.values(parsed)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const obj = value as Record<string, unknown>;
          if (Array.isArray(obj.content) || typeof obj.title === 'string') {
            candidate = obj;
            break;
          }
        }
      }
    }
  }
  if (!candidate) return '';
  const lines: string[] = [];
  if (typeof candidate.title === 'string' && candidate.title.trim()) {
    lines.push(candidate.title.trim());
  }
  lines.push(...flattenFeishuRichParagraphs(candidate.content));
  return lines.join('\n').trim();
}

function extractFeishuInteractiveText(parsed: Record<string, unknown>): string {
  const lines: string[] = [];
  if (typeof parsed.title === 'string' && parsed.title.trim()) {
    lines.push(parsed.title.trim());
  } else if (parsed.header && typeof parsed.header === 'object') {
    const headerObj = parsed.header as Record<string, unknown>;
    const headerTitle = headerObj.title;
    if (headerTitle && typeof headerTitle === 'object') {
      const content = (headerTitle as Record<string, unknown>).content;
      if (typeof content === 'string' && content.trim()) {
        lines.push(content.trim());
      }
    }
    const headerSubtitle = headerObj.subtitle;
    if (headerSubtitle && typeof headerSubtitle === 'object') {
      const content = (headerSubtitle as Record<string, unknown>).content;
      if (typeof content === 'string' && content.trim()) {
        lines.push(content.trim());
      }
    }
  }
  const bodyObj =
    parsed.body && typeof parsed.body === 'object' && !Array.isArray(parsed.body)
      ? (parsed.body as Record<string, unknown>)
      : null;
  const elements = Array.isArray(parsed.elements)
    ? parsed.elements
    : Array.isArray(bodyObj?.elements)
      ? bodyObj.elements
      : null;
  if (elements) {
    const first = elements[0];
    if (Array.isArray(first)) {
      lines.push(...flattenFeishuRichParagraphs(elements));
    } else {
      for (const element of elements) {
        if (!element || typeof element !== 'object') continue;
        const rec = element as Record<string, unknown>;
        if (typeof rec.content === 'string' && rec.content.trim()) {
          lines.push(rec.content.trim());
        } else if (rec.text && typeof rec.text === 'object') {
          const textContent = (rec.text as Record<string, unknown>).content;
          if (typeof textContent === 'string' && textContent.trim()) {
            lines.push(textContent.trim());
          }
        }
      }
    }
  }
  return lines.join('\n').trim();
}

/**
 * Extracts readable plain text from a Feishu message payload (`GET /im/v1/messages/:id`),
 * preserving mention names and gracefully summarizing rich-text, cards, files, and media.
 */
export function extractFeishuReadableMessageText(args: {
  messageType: string;
  rawContent?: string;
  mentions?: ReadonlyArray<{ readonly key?: string; readonly name?: string }>;
  deleted?: boolean;
}): string {
  if (args.deleted) return '[原消息已撤回]';
  const msgType = args.messageType.trim().toLowerCase();
  const raw = args.rawContent?.trim() ?? '';

  let parsed: Record<string, unknown> | null = null;
  if (raw) {
    try {
      const value = JSON.parse(raw);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      parsed = null;
    }
  }

  switch (msgType) {
    case 'text': {
      const text = typeof parsed?.text === 'string' ? parsed.text : '';
      const resolved = replaceFeishuMentionKeys(text, args.mentions).trim();
      return resolved || '[文本消息]';
    }
    case 'post': {
      const extracted = parsed ? extractFeishuPostText(parsed) : '';
      const resolved = replaceFeishuMentionKeys(extracted, args.mentions).trim();
      return resolved || '[富文本消息]';
    }
    case 'interactive': {
      const extracted = parsed ? extractFeishuInteractiveText(parsed) : '';
      const resolved = replaceFeishuMentionKeys(extracted, args.mentions).trim();
      return resolved || '[卡片消息]';
    }
    case 'file': {
      const fileName = typeof parsed?.file_name === 'string' ? parsed.file_name.trim() : '';
      return fileName ? `[文件: ${fileName}]` : '[文件]';
    }
    case 'image':
      return '[图片]';
    case 'audio':
      return '[语音消息]';
    case 'media':
      return '[视频/媒体]';
    case 'sticker':
      return '[表情包]';
    case 'merge_forward':
      return '[合并转发消息]';
    case 'share_chat':
      return '[群名片]';
    case 'share_user':
      return '[个人名片]';
    default:
      return `[${msgType || 'unknown'} 消息]`;
  }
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
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.requestTimeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`Feishu HTTP request timed out after ${this.requestTimeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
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
      if (this.chatNameCache.size >= 256) {
        this.chatNameCache.clear();
      }
      this.chatNameCache.set(cleanId, {
        value: name,
        expiresAt:
          this.now() + (name !== null ? CHAT_NAME_CACHE_TTL_MS : CHAT_NAME_NULL_CACHE_TTL_MS),
      });
      return name ?? undefined;
    } catch {
      // Missing optional `im:chat:readonly` scope or transient error — fall back cleanly.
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
          items?: ReadonlyArray<{
            readonly chat_id?: string;
            readonly name?: string;
          }>;
        };
      }>('/open-apis/im/v1/chats?page_size=50', { method: 'GET' });
      const items: Array<{ readonly chatId: string; readonly title?: string }> = [];
      for (const entry of res.data?.items ?? []) {
        const chatId = entry.chat_id?.trim();
        if (!chatId) continue;
        const title = entry.name?.trim() || undefined;
        items.push({ chatId, ...(title ? { title } : {}) });
        if (title) {
          if (this.chatNameCache.size >= 256) this.chatNameCache.clear();
          this.chatNameCache.set(chatId, {
            value: title,
            expiresAt: now + CHAT_NAME_CACHE_TTL_MS,
          });
        }
      }
      this.chatListCache = { items, expiresAt: now + CHAT_LIST_CACHE_TTL_MS };
      return items;
    } catch {
      // Missing optional `im:chat:readonly` scope or transient error — fall back cleanly.
      return [];
    }
  }

  private async sendPlainTextChunks(args: {
    target:
      | { kind: 'chat'; chatId: string }
      | { kind: 'reply'; messageId: string; replyInThread?: boolean };
    text: string;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    const chunks = splitFeishuTextChunks(args.text);
    let lastMessageId: string | undefined;
    for (let i = 0; i < chunks.length; i += 1) {
      const uuid = normalizeFeishuUuid(args.idempotencyKey, i);
      const res =
        args.target.kind === 'chat'
          ? await this.requestJson<{ data?: { message_id?: string } }>(
              '/open-apis/im/v1/messages?receive_id_type=chat_id',
              {
                method: 'POST',
                body: {
                  receive_id: args.target.chatId,
                  msg_type: 'text',
                  content: JSON.stringify({ text: chunks[i]! }),
                  ...(uuid ? { uuid } : {}),
                },
              }
            )
          : await this.requestJson<{ data?: { message_id?: string } }>(
              `/open-apis/im/v1/messages/${encodeURIComponent(args.target.messageId)}/reply`,
              {
                method: 'POST',
                body: {
                  msg_type: 'text',
                  content: JSON.stringify({ text: chunks[i]! }),
                  ...(args.target.replyInThread ? { reply_in_thread: true } : {}),
                  ...(uuid ? { uuid } : {}),
                },
              }
            );
      if (res.data?.message_id) {
        lastMessageId = res.data.message_id;
      }
    }
    return { ...(lastMessageId ? { messageId: lastMessageId } : {}) };
  }

  private async sendRichCardOrFallback(args: {
    target:
      | { kind: 'chat'; chatId: string }
      | { kind: 'reply'; messageId: string; replyInThread?: boolean };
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
      const uuid = normalizeFeishuUuid(args.idempotencyKey, i);
      try {
        const res =
          args.target.kind === 'chat'
            ? await this.requestJson<{ data?: { message_id?: string } }>(
                '/open-apis/im/v1/messages?receive_id_type=chat_id',
                {
                  method: 'POST',
                  body: {
                    receive_id: args.target.chatId,
                    msg_type: 'interactive',
                    content: JSON.stringify(entry.payload),
                    ...(uuid ? { uuid } : {}),
                  },
                }
              )
            : await this.requestJson<{ data?: { message_id?: string } }>(
                `/open-apis/im/v1/messages/${encodeURIComponent(args.target.messageId)}/reply`,
                {
                  method: 'POST',
                  body: {
                    msg_type: 'interactive',
                    content: JSON.stringify(entry.payload),
                    ...(args.target.replyInThread ? { reply_in_thread: true } : {}),
                    ...(uuid ? { uuid } : {}),
                  },
                }
              );
        if (res.data?.message_id) {
          lastMessageId = res.data.message_id;
        }
      } catch (error) {
        if (!shouldFallbackCardToText(error)) {
          throw error;
        }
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
        if (sentFallback.messageId) {
          lastMessageId = sentFallback.messageId;
        }
      }
    }
    return { ...(lastMessageId ? { messageId: lastMessageId } : {}) };
  }

  async sendMessage(args: {
    chatId: string;
    text: string;
    card?: ConnectorOutboundRichCard;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    const resolvedCard =
      args.card ?? (hasFeishuMarkdownFormatting(args.text) ? { markdown: args.text } : undefined);
    if (resolvedCard) {
      return await this.sendRichCardOrFallback({
        target: { kind: 'chat', chatId: args.chatId },
        card: resolvedCard,
        fallbackText: args.text,
        idempotencyKey: args.idempotencyKey,
      });
    }
    return await this.sendPlainTextChunks({
      target: { kind: 'chat', chatId: args.chatId },
      text: args.text,
      idempotencyKey: args.idempotencyKey,
    });
  }

  async replyMessage(args: {
    messageId: string;
    text: string;
    card?: ConnectorOutboundRichCard;
    replyInThread?: boolean;
    idempotencyKey?: string;
  }): Promise<{ messageId?: string }> {
    const resolvedCard =
      args.card ?? (hasFeishuMarkdownFormatting(args.text) ? { markdown: args.text } : undefined);
    if (resolvedCard) {
      return await this.sendRichCardOrFallback({
        target: { kind: 'reply', messageId: args.messageId, replyInThread: args.replyInThread },
        card: resolvedCard,
        fallbackText: args.text,
        idempotencyKey: args.idempotencyKey,
      });
    }
    return await this.sendPlainTextChunks({
      target: { kind: 'reply', messageId: args.messageId, replyInThread: args.replyInThread },
      text: args.text,
      idempotencyKey: args.idempotencyKey,
    });
  }

  async addReaction(args: { messageId: string; emoji: string }): Promise<{ reactionId?: string }> {
    const cleanMessageId = args.messageId.trim();
    const cleanEmoji = args.emoji.trim();
    if (!cleanMessageId || !cleanEmoji) return {};
    const res = await this.requestJson<{ data?: { reaction_id?: string } }>(
      `/open-apis/im/v1/messages/${encodeURIComponent(cleanMessageId)}/reactions`,
      {
        method: 'POST',
        body: {
          reaction_type: {
            emoji_type: cleanEmoji,
          },
        },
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
            readonly sender?: {
              readonly id?: string;
              readonly sender_type?: string;
            };
            readonly body?: {
              readonly content?: string;
            };
            readonly mentions?: ReadonlyArray<{
              readonly key?: string;
              readonly name?: string;
            }>;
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
      // Missing optional `im:message:readonly` scope, recalled/inaccessible message, or transient error.
      return undefined;
    }
  }
}

export interface FeishuWsSocketLike {
  readonly readyState: number;
  send(data: Uint8Array, cb?: (err?: Error) => void): void;
  close(): void;
  terminate(): void;
  on(event: 'open', listener: () => void): this;
  on(
    event: 'message',
    listener: (data: Buffer | ArrayBuffer | Buffer[] | Uint8Array) => void
  ): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  removeAllListeners(): this;
}

export type FeishuWsFactory = (url: string, options: WebSocket.ClientOptions) => FeishuWsSocketLike;

export interface FeishuWsClientOptions {
  readonly connectionId: string;
  readonly appId: string;
  readonly appSecret: string;
  readonly domain?: FeishuDomain;
  readonly fetchImpl?: typeof fetch;
  readonly createWebSocket?: FeishuWsFactory;
  readonly now?: () => number;
  readonly handshakeTimeoutMs?: number;
  readonly pingTimeoutMs?: number;
  readonly onEvent: (
    event: Record<string, unknown>
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  readonly onStatusChange?: (status: BotConnectionRuntimeStatus) => void;
}

function toUint8Array(raw: Buffer | ArrayBuffer | Buffer[] | Uint8Array): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return new Uint8Array(raw);
}

/**
 * Persistent Feishu / Lark WebSocket long-connection client speaking `pbbp2` binary frames.
 *
 * Negotiates the dynamic gateway URL via `POST /callback/ws/endpoint`, maintains ping/pong
 * keepalive & liveness watchdog, reassembles chunked event frames, ACKs events immediately
 * (<3s Feishu deadline), and cleans up sockets/timers deterministically on `close()`.
 */
export class FeishuWsClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly createWebSocket: FeishuWsFactory;
  private readonly now: () => number;
  private readonly handshakeTimeoutMs: number;
  private readonly pingTimeoutMs: number;
  private readonly fragments: FeishuFragmentCache;

  private socket: FeishuWsSocketLike | null = null;
  private pendingSocket: FeishuWsSocketLike | null = null;
  private connectAbortController: AbortController | null = null;
  private pendingConnectCancel: (() => void) | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private pingIntervalMs = DEFAULT_PING_INTERVAL_MS;
  private reconnectCount = -1;
  private reconnectIntervalMs = DEFAULT_RECONNECT_INTERVAL_MS;
  private reconnectNonceMs = DEFAULT_RECONNECT_NONCE_MS;
  private serviceId = 0;

  private closed = false;
  private hasEverConnected = false;
  private reconnectGeneration = 0;
  private reconnectAttempts = 0;
  private state: BotConnectionState = 'disconnected';
  private lastConnectedAt: number | undefined;
  private lastError: string | undefined;

  constructor(private readonly options: FeishuWsClientOptions) {
    this.baseUrl = resolveFeishuApiBaseUrl(options.domain ?? 'feishu');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.createWebSocket =
      options.createWebSocket ?? ((url, opts) => new WebSocket(url, opts) as FeishuWsSocketLike);
    this.now = options.now ?? Date.now;
    this.handshakeTimeoutMs =
      options.handshakeTimeoutMs !== undefined &&
      Number.isFinite(options.handshakeTimeoutMs) &&
      options.handshakeTimeoutMs > 0
        ? options.handshakeTimeoutMs
        : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    this.fragments = new FeishuFragmentCache({ now: this.now });
  }

  getRuntimeStatus(): BotConnectionRuntimeStatus {
    return {
      connectionId: this.options.connectionId,
      state: this.state,
      ...(this.lastConnectedAt !== undefined ? { lastConnectedAt: this.lastConnectedAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.reconnectAttempts > 0 ? { reconnectAttempts: this.reconnectAttempts } : {}),
    };
  }

  private setState(next: BotConnectionState, error?: string): void {
    const changed = this.state !== next || this.lastError !== error;
    this.state = next;
    this.lastError = error;
    if (next === 'connected') {
      this.lastConnectedAt = this.now();
      this.reconnectAttempts = 0;
      this.hasEverConnected = true;
    }
    if (changed) {
      try {
        this.options.onStatusChange?.(this.getRuntimeStatus());
      } catch {
        // Ignore observer callback failures.
      }
    }
  }

  async start(): Promise<void> {
    this.closed = false;
    this.reconnectAttempts = 0;
    const generation = ++this.reconnectGeneration;
    this.clearTimers();
    this.abortPendingConnect();
    this.fragments.start();
    this.setState('connecting');

    const result = await this.connectOnce(generation);
    if (this.closed || generation !== this.reconnectGeneration) {
      this.discardSocket();
      return;
    }
    if (result.ok) {
      this.setState('connected');
      return;
    }
    if (!result.retryable) {
      this.setState('error', result.error);
      return;
    }
    this.scheduleReconnect(generation, result.error);
  }

  close(): void {
    this.closed = true;
    this.reconnectGeneration += 1;
    this.clearTimers();
    this.abortPendingConnect();
    this.fragments.destroy();
    this.discardSocket();
    this.setState('disconnected');
  }

  private clearTimers(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.pingTimer) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.livenessTimer) {
      clearTimeout(this.livenessTimer);
      this.livenessTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private abortPendingConnect(): void {
    const controller = this.connectAbortController;
    this.connectAbortController = null;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    const pending = this.pendingSocket;
    this.pendingSocket = null;
    if (pending) {
      this.detachSocket(pending);
      try {
        pending.terminate();
      } catch {
        // Best-effort abort.
      }
    }
    const cancel = this.pendingConnectCancel;
    this.pendingConnectCancel = null;
    cancel?.();
  }

  private clearLiveness(): void {
    if (this.livenessTimer) {
      clearTimeout(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  private armLiveness(): void {
    this.clearLiveness();
    if (this.pingTimeoutMs <= 0) return;
    this.livenessTimer = setTimeout(() => {
      this.livenessTimer = null;
      if (this.closed) return;
      try {
        this.socket?.terminate();
      } catch {
        // Best effort socket teardown to trigger reconnect.
      }
    }, this.pingTimeoutMs);
    if (typeof this.livenessTimer.unref === 'function') {
      this.livenessTimer.unref();
    }
  }

  private detachSocket(socket: FeishuWsSocketLike): void {
    socket.removeAllListeners();
    // Retain a permanent error sink so delayed ws abort errors cannot crash the daemon.
    socket.on('error', () => {});
  }

  private discardSocket(): void {
    const existing = this.socket;
    this.socket = null;
    if (!existing) return;
    this.detachSocket(existing);
    try {
      existing.terminate();
    } catch {
      // Best-effort close.
    }
  }

  private async pullEndpoint(): Promise<
    { ok: true; url: string } | { ok: false; retryable: boolean; error: string }
  > {
    const controller = new AbortController();
    this.connectAbortController = controller;
    const timeout = setTimeout(() => controller.abort(), DEFAULT_HANDSHAKE_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/callback/ws/endpoint`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          locale: 'zh',
        },
        body: JSON.stringify({
          AppID: this.options.appId,
          AppSecret: this.options.appSecret,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        return {
          ok: false,
          retryable: response.status >= 500 || response.status === 429,
          error: `Feishu WS endpoint HTTP ${response.status}`,
        };
      }
      const payload = (await response.json()) as {
        code?: number;
        msg?: string;
        data?: {
          URL?: string;
          ClientConfig?: {
            PingInterval?: number;
            ReconnectCount?: number;
            ReconnectInterval?: number;
            ReconnectNonce?: number;
          };
        };
      };
      if (payload.code !== 0 || !payload.data?.URL) {
        const code = payload.code ?? -1;
        return {
          ok: false,
          retryable: WS_RETRYABLE_ERROR_CODES.has(code),
          error: `Feishu WS endpoint failed (code=${code}): ${payload.msg ?? 'unable to negotiate long-connection'}`,
        };
      }

      const wsUrl = payload.data.URL;
      const cfg = payload.data.ClientConfig;
      if (cfg) {
        if (typeof cfg.PingInterval === 'number' && cfg.PingInterval > 0) {
          this.pingIntervalMs = cfg.PingInterval * 1000;
        }
        if (typeof cfg.ReconnectCount === 'number') {
          this.reconnectCount = cfg.ReconnectCount;
        }
        if (typeof cfg.ReconnectInterval === 'number' && cfg.ReconnectInterval > 0) {
          this.reconnectIntervalMs = cfg.ReconnectInterval * 1000;
        }
        if (typeof cfg.ReconnectNonce === 'number' && cfg.ReconnectNonce >= 0) {
          this.reconnectNonceMs = cfg.ReconnectNonce * 1000;
        }
      }
      try {
        const parsed = new URL(wsUrl);
        const rawServiceId = parsed.searchParams.get('service_id');
        this.serviceId = rawServiceId ? Number(rawServiceId) || 0 : 0;
      } catch {
        this.serviceId = 0;
      }

      return { ok: true, url: wsUrl };
    } catch (error) {
      return {
        ok: false,
        retryable: !this.closed,
        error: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timeout);
      if (this.connectAbortController === controller) {
        this.connectAbortController = null;
      }
    }
  }

  private async connectOnce(
    generation: number
  ): Promise<{ ok: true } | { ok: false; retryable: boolean; error: string }> {
    const endpoint = await this.pullEndpoint();
    if (!endpoint.ok) return endpoint;
    if (this.closed || generation !== this.reconnectGeneration) {
      return { ok: false, retryable: false, error: 'Connection closed' };
    }

    const proxy = resolveProxyAgentCore(endpoint.url);
    const wsOptions: WebSocket.ClientOptions = proxy.agent ? { agent: proxy.agent } : {};
    let socket: FeishuWsSocketLike;
    try {
      socket = this.createWebSocket(endpoint.url, wsOptions);
    } catch (error) {
      return {
        ok: false,
        retryable: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    this.pendingSocket = socket;
    return await new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cancel = () => {
        finish({ ok: false, retryable: false, error: 'Connection closed' });
      };
      const finish = (result: { ok: true } | { ok: false; retryable: boolean; error: string }) => {
        if (settled) return;
        settled = true;
        if (timer) {
          clearTimeout(timer);
          if (this.handshakeTimer === timer) {
            this.handshakeTimer = null;
          }
          timer = null;
        }
        if (this.pendingSocket === socket) {
          this.pendingSocket = null;
        }
        if (this.pendingConnectCancel === cancel) {
          this.pendingConnectCancel = null;
        }
        resolve(result);
      };
      this.pendingConnectCancel = cancel;

      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      timer = setTimeout(() => {
        this.detachSocket(socket);
        try {
          socket.terminate();
        } catch {
          // Best-effort abort.
        }
        finish({ ok: false, retryable: true, error: 'Feishu WS handshake timed out' });
      }, this.handshakeTimeoutMs);
      timer.unref?.();
      this.handshakeTimer = timer;

      socket.on('close', (code) => {
        if (!settled) {
          this.detachSocket(socket);
          finish({
            ok: false,
            retryable: !this.closed,
            error: `Feishu WebSocket closed before open (code=${code})`,
          });
        }
      });

      socket.on('open', () => {
        if (this.closed || generation !== this.reconnectGeneration) {
          this.detachSocket(socket);
          try {
            socket.terminate();
          } catch {
            // Best-effort abort.
          }
          finish({ ok: false, retryable: false, error: 'Connection closed' });
          return;
        }
        if (this.pendingSocket === socket) {
          this.pendingSocket = null;
        }
        this.discardSocket();
        this.socket = socket;
        this.attachRuntimeListeners(socket, generation);
        this.schedulePing(generation);
        finish({ ok: true });
      });

      socket.on('error', (err) => {
        if (!settled) {
          this.detachSocket(socket);
          finish({
            ok: false,
            retryable: true,
            error: err?.message || 'Feishu WebSocket connection failed',
          });
        }
      });
    });
  }

  private attachRuntimeListeners(socket: FeishuWsSocketLike, generation: number): void {
    socket.on('message', (raw) => {
      if (this.closed || generation !== this.reconnectGeneration) return;
      this.clearLiveness();
      void this.handleBinaryFrame(toUint8Array(raw)).catch(() => {});
    });

    socket.on('error', (err) => {
      if (this.closed || generation !== this.reconnectGeneration) return;
      this.lastError = err?.message || 'Feishu WebSocket error';
    });

    socket.on('close', () => {
      if (this.closed || generation !== this.reconnectGeneration) return;
      this.clearTimers();
      this.socket = null;
      this.scheduleReconnect(generation, this.lastError ?? 'Connection closed by server');
    });
  }

  private schedulePing(generation: number): void {
    if (this.pingTimer) {
      clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.closed || generation !== this.reconnectGeneration) return;

    const sendPing = () => {
      if (this.closed || generation !== this.reconnectGeneration) return;
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.sendFrame({
          seqId: 0n,
          logId: 0n,
          service: this.serviceId,
          method: Pbbp2FrameType.control,
          headers: [{ key: Pbbp2HeaderKey.type, value: Pbbp2MessageType.ping }],
        });
        this.armLiveness();
      }
      this.schedulePing(generation);
    };

    this.pingTimer = setTimeout(sendPing, Math.max(5_000, this.pingIntervalMs));
    if (typeof this.pingTimer.unref === 'function') {
      this.pingTimer.unref();
    }
  }

  private scheduleReconnect(generation: number, error?: string): void {
    if (this.closed || generation !== this.reconnectGeneration) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.reconnectAttempts += 1;
    if (this.reconnectCount >= 0 && this.reconnectAttempts > this.reconnectCount) {
      this.setState(
        'error',
        error || `Feishu WebSocket reconnect exhausted after ${this.reconnectAttempts - 1} attempts`
      );
      return;
    }

    this.setState(this.hasEverConnected ? 'reconnecting' : 'connecting', error);
    const delayMs =
      this.reconnectAttempts === 1
        ? Math.min(5_000, Math.round(Math.random() * this.reconnectNonceMs) + 1_000)
        : Math.max(2_000, this.reconnectIntervalMs);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void (async () => {
        if (this.closed || generation !== this.reconnectGeneration) return;
        const result = await this.connectOnce(generation);
        if (this.closed || generation !== this.reconnectGeneration) {
          this.discardSocket();
          return;
        }
        if (result.ok) {
          this.setState('connected');
          return;
        }
        if (!result.retryable) {
          this.setState('error', result.error);
          return;
        }
        this.scheduleReconnect(generation, result.error);
      })().catch((error) => {
        if (this.closed || generation !== this.reconnectGeneration) return;
        this.scheduleReconnect(generation, error instanceof Error ? error.message : String(error));
      });
    }, delayMs);
    if (typeof this.reconnectTimer.unref === 'function') {
      this.reconnectTimer.unref();
    }
  }

  private sendFrame(frame: Pbbp2Frame): void {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const encoded = encodePbbp2Frame(frame);
    this.socket.send(encoded, () => {});
  }

  private async handleBinaryFrame(bytes: Uint8Array): Promise<void> {
    let frame: Pbbp2Frame;
    try {
      frame = decodePbbp2Frame(bytes);
    } catch {
      return;
    }

    const headerMap = new Map<string, string>();
    for (const h of frame.headers) {
      headerMap.set(h.key, h.value);
    }
    const type = headerMap.get(Pbbp2HeaderKey.type);

    if (frame.method === Pbbp2FrameType.control) {
      if (type === Pbbp2MessageType.pong && frame.payload && frame.payload.byteLength > 0) {
        try {
          const pong = JSON.parse(textDecoder.decode(frame.payload)) as {
            PingInterval?: number;
            ReconnectCount?: number;
            ReconnectInterval?: number;
            ReconnectNonce?: number;
          };
          if (typeof pong.PingInterval === 'number' && pong.PingInterval > 0) {
            this.pingIntervalMs = pong.PingInterval * 1000;
          }
          if (typeof pong.ReconnectCount === 'number') {
            this.reconnectCount = pong.ReconnectCount;
          }
          if (typeof pong.ReconnectInterval === 'number' && pong.ReconnectInterval > 0) {
            this.reconnectIntervalMs = pong.ReconnectInterval * 1000;
          }
          if (typeof pong.ReconnectNonce === 'number' && pong.ReconnectNonce >= 0) {
            this.reconnectNonceMs = pong.ReconnectNonce * 1000;
          }
        } catch {
          // Ignore malformed pong config payload.
        }
      }
      return;
    }

    if (
      frame.method !== Pbbp2FrameType.data ||
      (type !== Pbbp2MessageType.event && type !== Pbbp2MessageType.card)
    ) {
      return;
    }

    const messageId = headerMap.get(Pbbp2HeaderKey.message_id) ?? '';
    const sum = Number(headerMap.get(Pbbp2HeaderKey.sum) ?? '1');
    const seq = Number(headerMap.get(Pbbp2HeaderKey.seq) ?? '0');
    const payloadBytes = frame.payload ?? new Uint8Array(0);

    let merged: Uint8Array | null;
    try {
      merged = this.fragments.merge({ messageId, sum, seq, data: payloadBytes });
    } catch {
      return;
    }
    if (!merged) return;

    let parsedEvent: Record<string, unknown>;
    try {
      parsedEvent = JSON.parse(textDecoder.decode(merged)) as Record<string, unknown>;
    } catch {
      return;
    }

    const gen = this.reconnectGeneration;
    const startMs = this.now();
    let statusCode = 200;
    let callbackResponse: Record<string, unknown> | undefined;
    try {
      const result = await this.options.onEvent(parsedEvent);
      if (result && typeof result === 'object' && Object.keys(result).length > 0) {
        callbackResponse = result;
      }
    } catch {
      statusCode = 500;
    }
    if (this.closed || gen !== this.reconnectGeneration) return;
    const elapsedMs = Math.max(0, this.now() - startMs);

    const ackBody: Record<string, unknown> = { code: statusCode };
    if (callbackResponse) {
      ackBody.data = Buffer.from(JSON.stringify(callbackResponse), 'utf8').toString('base64');
    }

    this.sendFrame({
      ...frame,
      headers: [...frame.headers, { key: Pbbp2HeaderKey.biz_rt, value: String(elapsedMs) }],
      payload: textEncoder.encode(JSON.stringify(ackBody)),
    });
  }
}
