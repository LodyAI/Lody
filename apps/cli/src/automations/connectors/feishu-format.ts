import {
  inferSessionFileMimeType,
  SESSION_FILE_MAX_COUNT,
  SESSION_IMAGE_ALLOWED_MIME_TYPES,
  SESSION_IMAGE_MAX_COUNT,
  type ExternalMessageAttachmentRef,
  type ExternalMessageFileKind,
} from '@lody/shared';
import type {
  AllowedSessionImageMimeType,
  ConnectorOutboundCardTone,
  ConnectorOutboundRichCard,
} from './types';

export type FeishuDomain = 'feishu' | 'lark';
export type FeishuUploadFileType = 'opus' | 'mp4' | 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream';

export const FEISHU_UPLOAD_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const FEISHU_UPLOAD_FILE_MAX_BYTES = 30 * 1024 * 1024;

/**
 * Discriminated Feishu IM delivery plan. Encodes the exact pairing between
 * `msg_type`, upload `file_type`, and optional duration metadata so invalid
 * combinations (e.g. `msgType: 'media'` with `fileType: 'pdf'`) are unrepresentable.
 */
export type FeishuOutboundMediaPlan =
  | { readonly msgType: 'image'; readonly mimeType: AllowedSessionImageMimeType }
  | { readonly msgType: 'media'; readonly fileType: 'mp4' }
  | { readonly msgType: 'audio'; readonly fileType: 'opus' }
  | { readonly msgType: 'file'; readonly fileType: 'pdf' | 'doc' | 'xls' | 'ppt' | 'stream' };

export function resolveFeishuApiBaseUrl(domain: FeishuDomain): string {
  return domain === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn';
}

const FEISHU_MAX_TEXT_CHUNK_CHARS = 3_500;
const FEISHU_MAX_CARD_MARKDOWN_CHARS = 8_000;
const FEISHU_MAX_CARD_MARKDOWN_BYTES = 20_000;
const FEISHU_CARD_MAX_BUTTONS = 3;
const FEISHU_CARD_MAX_CALLBACK_BUTTONS = 6;

const FEISHU_CARD_TEMPLATE_BY_TONE: Record<ConnectorOutboundCardTone, string> = {
  neutral: 'wathet',
  info: 'blue',
  success: 'green',
  warning: 'orange',
  danger: 'red',
};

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

  const flush = (reopenFence = true) => {
    if (currentLines.length === 0) return;
    if (activeFence) {
      currentLines.push(activeFence.marker);
    }
    const piece = currentLines.join('\n').trim();
    if (piece) chunks.push(piece);
    currentLines = reopenFence && activeFence ? [`${activeFence.marker}${activeFence.lang}`] : [];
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
    const fenceMatch = /^(`{3,}|~{3,})([^\n]*)$/.exec(line.trim());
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

  flush(false);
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
    const elements: Array<Record<string, unknown>> = [{ tag: 'markdown', content: chunk }];

    if (index === chunks.length - 1) {
      if (validButtons.length > 0 || validLinks.length > 0 || cleanFooter) {
        elements.push({ tag: 'hr' });
      }
      for (const btn of validButtons) {
        const buttonType = btn.tone === 'primary' || btn.tone === 'danger' ? btn.tone : 'default';
        elements.push({
          tag: 'button',
          text: { tag: 'plain_text', content: truncatePlainText(btn.label, 40) },
          type: buttonType,
          size: 'small',
          width: 'default',
          ...(btn.disabled
            ? { disabled: true }
            : {
                behaviors: [
                  {
                    type: 'callback',
                    value: { lodyCardActionToken: btn.token.trim() },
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
          text: { tag: 'plain_text', content: truncatePlainText(link.label, 40) },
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
              title: { tag: 'plain_text', content: truncatePlainText(cleanTitle, 100) },
              ...(cleanSubtitle
                ? {
                    subtitle: { tag: 'plain_text', content: truncatePlainText(cleanSubtitle, 100) },
                  }
                : {}),
              template,
            },
          }
        : {}),
      body: { elements },
    };

    return { payload, markdownChunk: chunk };
  });
}

function replaceFeishuMentionKeys(
  raw: string,
  mentions: ReadonlyArray<{ readonly key?: string; readonly name?: string }> | undefined,
  keepMentionNames: boolean
): string {
  if (!mentions?.length) return raw;
  let result = raw;
  for (const mention of mentions) {
    if (!mention.key) continue;
    const replacement = keepMentionNames && mention.name?.trim() ? `@${mention.name.trim()}` : '';
    result = result.replaceAll(mention.key, replacement);
  }
  return result;
}

interface FlattenRichParagraphOptions {
  readonly keepMentionNames?: boolean;
  readonly omitImagePlaceholders?: boolean;
  readonly omitMediaPlaceholders?: boolean;
  readonly stripMentionIds?: ReadonlySet<string>;
}

function flattenFeishuRichParagraphs(
  content: unknown,
  options: FlattenRichParagraphOptions = {}
): string[] {
  if (!Array.isArray(content)) return [];
  const keepMentionNames = options.keepMentionNames ?? true;
  const omitImagePlaceholders = options.omitImagePlaceholders ?? false;
  const omitMediaPlaceholders = options.omitMediaPlaceholders ?? false;
  const stripMentionIds = options.stripMentionIds;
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
        const userId = typeof el.user_id === 'string' ? el.user_id.trim() : '';
        const userName = typeof el.user_name === 'string' ? el.user_name.trim() : '';
        if (
          !keepMentionNames &&
          (stripMentionIds?.has(userId) || userId.startsWith('@_user_') || (!userName && !userId))
        ) {
          continue;
        }
        const name = userName || userId;
        if (name) parts.push(`@${name}`);
      } else if (tag === 'code_block') {
        const code = typeof el.text === 'string' ? el.text.trim() : '';
        if (code) {
          const lang = typeof el.language === 'string' ? el.language.trim() : '';
          parts.push(`\n\`\`\`${lang}\n${code}\n\`\`\`\n`);
        }
      } else if (tag === 'img') {
        if (!omitImagePlaceholders) {
          parts.push('[图片]');
        }
      } else if (tag === 'media') {
        if (!omitMediaPlaceholders) {
          parts.push('[视频/媒体]');
        }
      } else if (tag === 'emotion') {
        parts.push('[表情]');
      }
    }
    const line = parts.join('').trim();
    if (line) lines.push(line);
  }
  return lines;
}

function resolveFeishuPostBody(parsed: Record<string, unknown>): Record<string, unknown> | null {
  if (Array.isArray(parsed.content) || typeof parsed.title === 'string') {
    return parsed;
  }
  for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
    const entry = parsed[locale];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      return entry as Record<string, unknown>;
    }
  }
  for (const value of Object.values(parsed)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      if (Array.isArray(obj.content) || typeof obj.title === 'string') {
        return obj;
      }
    }
  }
  return null;
}

function extractFeishuPostText(
  parsed: Record<string, unknown>,
  options: FlattenRichParagraphOptions = {}
): string {
  const candidate = resolveFeishuPostBody(parsed);
  if (!candidate) return '';
  const lines: string[] = [];
  if (typeof candidate.title === 'string' && candidate.title.trim()) {
    lines.push(candidate.title.trim());
  }
  lines.push(...flattenFeishuRichParagraphs(candidate.content, options));
  return lines.join('\n').trim();
}

function extractFeishuInteractiveText(parsed: Record<string, unknown>): string {
  const lines: string[] = [];
  if (typeof parsed.title === 'string' && parsed.title.trim()) {
    lines.push(parsed.title.trim());
  } else if (parsed.header && typeof parsed.header === 'object') {
    const headerObj = parsed.header as Record<string, unknown>;
    for (const field of ['title', 'subtitle'] as const) {
      const entry = headerObj[field];
      if (entry && typeof entry === 'object') {
        const content = (entry as Record<string, unknown>).content;
        if (typeof content === 'string' && content.trim()) {
          lines.push(content.trim());
        }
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
    if (Array.isArray(elements[0])) {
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
 * Extracts readable plain text from a Feishu message payload, replacing mention keys
 * and summarizing rich-text, cards, files, and media.
 */
export function extractFeishuReadableMessageText(args: {
  messageType: string;
  rawContent?: string;
  mentions?: ReadonlyArray<{ readonly key?: string; readonly name?: string }>;
  deleted?: boolean;
  keepMentionNames?: boolean;
  fallbackOnEmpty?: boolean;
  omitImagePlaceholders?: boolean;
  omitMediaPlaceholders?: boolean;
  stripMentionIds?: ReadonlySet<string>;
}): string {
  if (args.deleted) return '[deleted message]';
  const msgType = args.messageType.trim().toLowerCase();
  const raw = args.rawContent?.trim() ?? '';
  const keepMentionNames = args.keepMentionNames ?? true;
  const fallbackOnEmpty = args.fallbackOnEmpty ?? true;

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
      const resolved = replaceFeishuMentionKeys(text, args.mentions, keepMentionNames).trim();
      return resolved || (fallbackOnEmpty ? '[文本消息]' : '');
    }
    case 'post': {
      const extracted = parsed
        ? extractFeishuPostText(parsed, {
            keepMentionNames,
            omitImagePlaceholders: args.omitImagePlaceholders,
            omitMediaPlaceholders: args.omitMediaPlaceholders,
            stripMentionIds: args.stripMentionIds,
          })
        : '';
      const resolved = replaceFeishuMentionKeys(extracted, args.mentions, keepMentionNames).trim();
      return resolved || (fallbackOnEmpty ? '[富文本消息]' : '');
    }
    case 'interactive': {
      const extracted = parsed ? extractFeishuInteractiveText(parsed) : '';
      const resolved = replaceFeishuMentionKeys(extracted, args.mentions, keepMentionNames).trim();
      return resolved || (fallbackOnEmpty ? '[卡片消息]' : '');
    }
    case 'file': {
      if (!fallbackOnEmpty) return '';
      const fileName = typeof parsed?.file_name === 'string' ? parsed.file_name.trim() : '';
      return fileName ? `[文件: ${fileName}]` : '[文件]';
    }
    case 'image':
      return fallbackOnEmpty ? '[图片]' : '';
    case 'audio':
      return fallbackOnEmpty ? '[语音消息]' : '';
    case 'media': {
      if (!fallbackOnEmpty) return '';
      const fileName = typeof parsed?.file_name === 'string' ? parsed.file_name.trim() : '';
      return fileName ? `[视频: ${fileName}]` : '[视频/媒体]';
    }
    case 'sticker':
      return '[表情包]';
    case 'merge_forward':
      return '[合并转发消息]';
    case 'share_chat': {
      const chatId = typeof parsed?.chat_id === 'string' ? parsed.chat_id.trim() : '';
      return chatId ? `[群名片: ${chatId}]` : '[群名片]';
    }
    case 'share_user': {
      const userId = typeof parsed?.user_id === 'string' ? parsed.user_id.trim() : '';
      return userId ? `[个人名片: ${userId}]` : '[个人名片]';
    }
    default:
      return `[${msgType || 'unknown'} 消息]`;
  }
}

export interface FeishuMessageApiItem {
  readonly message_id?: string;
  readonly upper_message_id?: string;
  readonly msg_type?: string;
  readonly create_time?: string;
  readonly deleted?: boolean;
  readonly sender?: { readonly id?: string; readonly sender_type?: string };
  readonly body?: { readonly content?: string };
  readonly mentions?: ReadonlyArray<{ readonly key?: string; readonly name?: string }>;
}

const MERGE_FORWARD_MAX_ITEMS = 50;
const MERGE_FORWARD_MAX_CHARS = 4_000;

/**
 * Formats expanded sub-messages returned by `GET /open-apis/im/v1/messages/:id`
 * for a `merge_forward` container message into readable chronological lines.
 */
export function formatFeishuMergeForwardMessages(
  containerMessageId: string,
  items: readonly FeishuMessageApiItem[]
): string {
  const cleanContainerId = containerMessageId.trim();
  const children = items
    .filter((entry, index) => {
      const entryId = entry.message_id?.trim() ?? '';
      if (index === 0 && (entryId === cleanContainerId || entry.msg_type === 'merge_forward')) {
        return false;
      }
      return entryId !== cleanContainerId;
    })
    .slice()
    .sort((a, b) => {
      const timeA = Number(a.create_time ?? 0);
      const timeB = Number(b.create_time ?? 0);
      return (Number.isFinite(timeA) ? timeA : 0) - (Number.isFinite(timeB) ? timeB : 0);
    });

  if (children.length === 0) return '[合并转发消息]';

  const lines: string[] = [`[合并转发消息，共 ${children.length} 条]`];
  let totalChars = lines[0]?.length ?? 0;
  let included = 0;

  for (const child of children) {
    if (included >= MERGE_FORWARD_MAX_ITEMS) break;
    const childType = child.msg_type?.trim() || 'unknown';
    const text = extractFeishuReadableMessageText({
      messageType: childType,
      rawContent: child.body?.content,
      mentions: child.mentions,
      deleted: child.deleted === true,
    });
    if (!text) continue;
    const sender = child.sender?.id?.trim() || child.sender?.sender_type?.trim() || 'unknown';
    const singleLine = text.replace(/\s*\n+\s*/g, ' / ').trim();
    const line = `- ${sender}: ${singleLine}`;
    if (totalChars + line.length + 1 > MERGE_FORWARD_MAX_CHARS) {
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
    included += 1;
  }

  const omitted = children.length - included;
  if (omitted > 0) {
    lines.push(`…（其余 ${omitted} 条已省略）`);
  }
  return lines.join('\n');
}

/**
 * Extracts all image, file, video, and audio resource references from a Feishu
 * `image`, `file`, `media`, `audio`, or `post` message payload in a single JSON parse
 * and single post walk, bounded independently per bucket (`SESSION_IMAGE_MAX_COUNT` /
 * `SESSION_FILE_MAX_COUNT`).
 */
export function extractFeishuMessageAttachments(args: {
  messageId: string;
  messageType: string;
  rawContent?: string;
  deleted?: boolean;
  maxImages?: number;
  maxFiles?: number;
}): ExternalMessageAttachmentRef[] {
  if (args.deleted) return [];
  const messageId = args.messageId.trim();
  const msgType = args.messageType.trim().toLowerCase();
  const raw = args.rawContent?.trim() ?? '';
  if (
    !messageId ||
    !raw ||
    (msgType !== 'image' &&
      msgType !== 'file' &&
      msgType !== 'media' &&
      msgType !== 'audio' &&
      msgType !== 'post')
  ) {
    return [];
  }

  let parsed: Record<string, unknown> | null = null;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    return [];
  }
  if (!parsed) return [];

  const imageLimit = Math.max(1, args.maxImages ?? SESSION_IMAGE_MAX_COUNT);
  const fileLimit = Math.max(1, args.maxFiles ?? SESSION_FILE_MAX_COUNT);
  const refs: ExternalMessageAttachmentRef[] = [];
  const seenKeys = new Set<string>();
  let imageCount = 0;
  let fileCount = 0;

  const pushImage = (rawKey: unknown) => {
    if (imageCount >= imageLimit || typeof rawKey !== 'string') return;
    const resourceKey = rawKey.trim();
    if (!resourceKey || seenKeys.has(`image:${resourceKey}`)) return;
    seenKeys.add(`image:${resourceKey}`);
    imageCount += 1;
    refs.push({ kind: 'image', resourceKey, messageId });
  };

  const pushFile = (entry: {
    rawKey: unknown;
    kind: ExternalMessageFileKind;
    rawFileName?: unknown;
    rawDuration?: unknown;
  }) => {
    if (fileCount >= fileLimit || typeof entry.rawKey !== 'string') return;
    const resourceKey = entry.rawKey.trim();
    if (!resourceKey || seenKeys.has(`file:${resourceKey}`)) return;
    seenKeys.add(`file:${resourceKey}`);
    fileCount += 1;
    const fileName =
      typeof entry.rawFileName === 'string' && entry.rawFileName.trim()
        ? entry.rawFileName.trim()
        : undefined;
    const durationNum = Number(entry.rawDuration);
    const durationMs =
      Number.isFinite(durationNum) && durationNum > 0 ? Math.round(durationNum) : undefined;
    refs.push({
      kind: entry.kind,
      resourceKey,
      messageId,
      ...(fileName ? { fileName } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  };

  if (msgType === 'image') {
    pushImage(parsed.image_key);
    return refs;
  }
  if (msgType === 'file') {
    pushFile({ rawKey: parsed.file_key, kind: 'file', rawFileName: parsed.file_name });
    return refs;
  }
  if (msgType === 'media') {
    pushFile({
      rawKey: parsed.file_key,
      kind: 'video',
      rawFileName: parsed.file_name,
      rawDuration: parsed.duration,
    });
    return refs;
  }
  if (msgType === 'audio') {
    pushFile({
      rawKey: parsed.file_key,
      kind: 'audio',
      rawDuration: parsed.duration,
    });
    return refs;
  }

  const candidate = resolveFeishuPostBody(parsed);
  if (!candidate || !Array.isArray(candidate.content)) return refs;
  for (const row of candidate.content) {
    if (!Array.isArray(row)) continue;
    for (const node of row) {
      if (!node || typeof node !== 'object') continue;
      const el = node as Record<string, unknown>;
      if (el.tag === 'img') {
        pushImage(el.image_key);
      } else if (el.tag === 'media') {
        pushFile({
          rawKey: el.file_key,
          kind: 'video',
          rawFileName: el.file_name,
          rawDuration: el.duration,
        });
      }
      if (imageCount >= imageLimit && fileCount >= fileLimit) return refs;
    }
  }
  return refs;
}

const IMAGE_EXTENSION_BY_MIME: Record<AllowedSessionImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export function extensionForSessionImageMime(mimeType: AllowedSessionImageMimeType): string {
  return IMAGE_EXTENSION_BY_MIME[mimeType];
}

function bytesStartWith(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function asciiAt(bytes: Uint8Array, offset: number, expected: string): boolean {
  if (offset + expected.length > bytes.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (bytes[offset + i] !== expected.charCodeAt(i)) return false;
  }
  return true;
}

function readU16Be(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU16Le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readU24Le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

function readU32Be(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) >>> 0) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  );
}

/**
 * Sniffs allowed Lody session image formats (PNG, JPEG, WebP, GIF) from magic bytes
 * and extracts best-effort intrinsic dimensions when readable.
 */
export function sniffAllowedSessionImage(bytes: Uint8Array): {
  readonly mimeType: AllowedSessionImageMimeType;
  readonly width?: number;
  readonly height?: number;
} | null {
  if (bytesStartWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    if (bytes.length >= 24 && asciiAt(bytes, 12, 'IHDR')) {
      const width = readU32Be(bytes, 16);
      const height = readU32Be(bytes, 20);
      if (width > 0 && height > 0) return { mimeType: 'image/png', width, height };
    }
    return { mimeType: 'image/png' };
  }

  if (asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')) {
    if (bytes.length >= 10) {
      const width = readU16Le(bytes, 6);
      const height = readU16Le(bytes, 8);
      if (width > 0 && height > 0) return { mimeType: 'image/gif', width, height };
    }
    return { mimeType: 'image/gif' };
  }

  if (bytes.length >= 12 && asciiAt(bytes, 0, 'RIFF') && asciiAt(bytes, 8, 'WEBP')) {
    if (bytes.length >= 30 && asciiAt(bytes, 12, 'VP8X')) {
      const width = 1 + readU24Le(bytes, 24);
      const height = 1 + readU24Le(bytes, 27);
      if (width > 0 && height > 0) return { mimeType: 'image/webp', width, height };
    } else if (bytes.length >= 25 && asciiAt(bytes, 12, 'VP8L')) {
      const b1 = bytes[22] ?? 0;
      const b2 = bytes[23] ?? 0;
      const b3 = bytes[24] ?? 0;
      const width = 1 + ((bytes[21] ?? 0) | ((b1 & 0x3f) << 8));
      const height = 1 + ((b1 >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      if (width > 0 && height > 0) return { mimeType: 'image/webp', width, height };
    } else if (bytes.length >= 30 && asciiAt(bytes, 12, 'VP8 ')) {
      const width = readU16Le(bytes, 26) & 0x3fff;
      const height = readU16Le(bytes, 28) & 0x3fff;
      if (width > 0 && height > 0) return { mimeType: 'image/webp', width, height };
    }
    return { mimeType: 'image/webp' };
  }

  if (bytesStartWith(bytes, [0xff, 0xd8, 0xff])) {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) break;
      const marker = bytes[at + 1]!;
      if (marker === 0xff) {
        at += 1;
        continue;
      }
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        at += 2;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      const length = readU16Be(bytes, at + 2);
      if (
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc
      ) {
        const height = readU16Be(bytes, at + 5);
        const width = readU16Be(bytes, at + 7);
        if (width > 0 && height > 0) return { mimeType: 'image/jpeg', width, height };
        break;
      }
      if (length < 2) break;
      at += 2 + length;
    }
    return { mimeType: 'image/jpeg' };
  }

  return null;
}

function fileExtensionLower(fileName: string | undefined): string {
  if (!fileName) return '';
  const base = fileName.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot >= base.length - 1) return '';
  return base
    .slice(dot + 1)
    .trim()
    .toLowerCase();
}

const ALLOWED_IMAGE_MIME_SET = new Set<string>(SESSION_IMAGE_ALLOWED_MIME_TYPES);

/**
 * Selects the Feishu IM delivery plan for an outbound attachment:
 * - Allowed session images `<= 10 MB` route to `/im/v1/images` (`msg_type: 'image'`);
 *   larger images (`10–30 MB`) downgrade to `file` (`stream`) instead of failing.
 * - MP4 videos route to `media` (`file_type: 'mp4'`) and Opus audio routes to `audio`
 *   (`file_type: 'opus'`); recoverable 4xx rejections fall back to `file` (`stream`).
 * - All other documents, archives, and non-MP4/non-Opus media route to `file`.
 */
export function classifyFeishuOutboundMedia(args: {
  readonly fileName: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly maxImageBytes?: number;
}): FeishuOutboundMediaPlan {
  const ext = fileExtensionLower(args.fileName);
  const mime = args.mimeType.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  const maxImageBytes = args.maxImageBytes ?? FEISHU_UPLOAD_IMAGE_MAX_BYTES;

  if (ALLOWED_IMAGE_MIME_SET.has(mime) && args.byteLength > 0 && args.byteLength <= maxImageBytes) {
    return { msgType: 'image', mimeType: mime as AllowedSessionImageMimeType };
  }
  if (!mime.startsWith('audio/') && (ext === 'mp4' || ext === 'm4v' || mime === 'video/mp4')) {
    return { msgType: 'media', fileType: 'mp4' };
  }
  if (ext === 'opus' || mime === 'audio/opus') {
    return { msgType: 'audio', fileType: 'opus' };
  }
  if (ext === 'pdf' || mime === 'application/pdf') return { msgType: 'file', fileType: 'pdf' };
  if (ext === 'doc' || mime === 'application/msword') return { msgType: 'file', fileType: 'doc' };
  if (ext === 'xls' || mime === 'application/vnd.ms-excel') {
    return { msgType: 'file', fileType: 'xls' };
  }
  if (ext === 'ppt' || mime === 'application/vnd.ms-powerpoint') {
    return { msgType: 'file', fileType: 'ppt' };
  }
  return { msgType: 'file', fileType: 'stream' };
}

/** Resolves MIME type and fallback extension for a downloaded Feishu file, video, or audio resource. */
export function resolveFeishuFileMimeAndExtension(args: {
  readonly headerContentType?: string | null;
  readonly fileName?: string;
  readonly kind: ExternalMessageFileKind;
}): { readonly mimeType: string; readonly extension: string } {
  const ext = fileExtensionLower(args.fileName);
  const extMime = inferSessionFileMimeType(args.fileName);
  if (extMime) return { mimeType: extMime, extension: ext };

  const rawHeaderMime = args.headerContentType?.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  const specificHeaderMime =
    rawHeaderMime &&
    rawHeaderMime !== 'application/octet-stream' &&
    rawHeaderMime !== 'binary/octet-stream'
      ? rawHeaderMime
      : undefined;
  const fallbackExt = args.kind === 'video' ? 'mp4' : args.kind === 'audio' ? 'opus' : 'bin';
  if (specificHeaderMime) {
    return { mimeType: specificHeaderMime, extension: ext || fallbackExt };
  }
  if (args.kind === 'video') return { mimeType: 'video/mp4', extension: ext || 'mp4' };
  if (args.kind === 'audio') return { mimeType: 'audio/opus', extension: ext || 'opus' };
  return { mimeType: 'application/octet-stream', extension: ext || 'bin' };
}
