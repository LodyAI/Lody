import type { ConnectorOutboundCardTone, ConnectorOutboundRichCard } from './types';

export type FeishuDomain = 'feishu' | 'lark';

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
      const extracted = parsed ? extractFeishuPostText(parsed) : '';
      const resolved = replaceFeishuMentionKeys(extracted, args.mentions, keepMentionNames).trim();
      return resolved || (fallbackOnEmpty ? '[富文本消息]' : '');
    }
    case 'interactive': {
      const extracted = parsed ? extractFeishuInteractiveText(parsed) : '';
      const resolved = replaceFeishuMentionKeys(extracted, args.mentions, keepMentionNames).trim();
      return resolved || (fallbackOnEmpty ? '[卡片消息]' : '');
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
