import { createHash } from 'node:crypto';
import {
  parseAllowedSessionImageMimeType,
  SESSION_FILE_MAX_COUNT,
  SESSION_IMAGE_MAX_COUNT,
  type ExternalMessageAttachmentRef,
  type ExternalMessageFileKind,
  type ExternalQuotedMessage,
} from '@lody/shared';
import type {
  ConnectorOutboundButtonTone,
  ConnectorOutboundCardTone,
  ConnectorOutboundRichCard,
} from '../../types';

export const DISCORD_API_BASE_URL = 'https://discord.com/api/v10';
export const DISCORD_MAX_CONTENT_CHARS = 2_000;
/** Conservative default upload limit for unboosted Discord channels (request cap is 25 MiB). */
export const DISCORD_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
export const DISCORD_CARD_ACTION_PREFIX = 'lody_act:';
const DISCORD_MAX_EMBED_TITLE_CHARS = 256;
const DISCORD_MAX_EMBED_DESCRIPTION_CHARS = 4_096;
const DISCORD_MAX_EMBED_FOOTER_CHARS = 2_048;
const DISCORD_MAX_BUTTON_LABEL_CHARS = 80;
const DISCORD_MAX_BUTTONS_PER_ROW = 5;
const DISCORD_MAX_ACTION_ROWS = 5;
const DISCORD_NONCE_HEX_CHARS = 24;

export const DISCORD_THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);
export const DISCORD_GUILD_TEXT_CHANNEL_TYPES = new Set([0, 5]);
export const DISCORD_USER_MESSAGE_TYPES = new Set([0, 19]);

const EMBED_COLOR_BY_TONE: Record<ConnectorOutboundCardTone, number> = {
  neutral: 0x6b7280,
  info: 0x3b82f6,
  success: 0x10b981,
  warning: 0xf59e0b,
  danger: 0xef4444,
};

const BUTTON_STYLE_BY_TONE: Record<ConnectorOutboundButtonTone, number> = {
  primary: 1,
  default: 2,
  danger: 4,
};

export interface DiscordUserPayload {
  readonly id?: string;
  readonly username?: string;
  readonly global_name?: string | null;
  readonly bot?: boolean;
}

export interface DiscordAttachmentPayload {
  readonly id?: string;
  readonly filename?: string;
  readonly content_type?: string;
  readonly size?: number;
  readonly url?: string;
  readonly proxy_url?: string;
}

export interface DiscordMessagePayload {
  readonly id?: string;
  readonly type?: number;
  readonly channel_id?: string;
  readonly guild_id?: string;
  readonly webhook_id?: string;
  readonly content?: string;
  readonly timestamp?: string;
  readonly author?: DiscordUserPayload;
  readonly mentions?: ReadonlyArray<DiscordUserPayload>;
  readonly attachments?: ReadonlyArray<DiscordAttachmentPayload>;
  readonly message_reference?: {
    readonly message_id?: string;
    readonly channel_id?: string;
    readonly guild_id?: string;
  };
  readonly referenced_message?: DiscordMessagePayload | null;
  readonly thread?: {
    readonly id?: string;
    readonly name?: string;
    readonly parent_id?: string;
  };
}

export interface DiscordAttachmentUrlInfo {
  readonly url: string;
  readonly fileName?: string;
  readonly contentType?: string;
  readonly size?: number;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function isHttpOrHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Derives a deterministic <=24-char nonce for Discord `enforce_nonce: true` idempotency
 * (Discord caps `nonce` at 25 characters).
 */
export function deriveDiscordNonce(idempotencyKey: string | undefined): string | undefined {
  const clean = idempotencyKey?.trim();
  if (!clean) return undefined;
  return createHash('sha256').update(clean).digest('hex').slice(0, DISCORD_NONCE_HEX_CHARS);
}

/**
 * Tracks whether a slice leaves an unclosed triple-backtick code fence, returning the
 * opening fence header (e.g. "```ts") if currently inside a fence.
 */
function trailingOpenCodeFence(text: string): string | null {
  let openFence: string | null = null;
  for (const line of text.split('\n')) {
    const match = line.match(/^\s*(```+)([^\n`]*)$/);
    if (!match) continue;
    if (openFence === null) {
      openFence = `${match[1]}${(match[2] ?? '').trim()}`;
    } else {
      openFence = null;
    }
  }
  return openFence;
}

/**
 * Splits outbound text to fit Discord's 2,000-character message limit while keeping
 * paragraph boundaries and balanced markdown code fences intact across chunks.
 */
export function splitDiscordMessageChunks(
  text: string,
  maxChars: number = DISCORD_MAX_CONTENT_CHARS
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxChars) return [trimmed];

  const chunks: string[] = [];
  let remaining = trimmed;
  let reopenFence: string | null = null;

  while (remaining.length > 0) {
    const prefix = reopenFence ? `${reopenFence}\n` : '';
    const candidate = `${prefix}${remaining}`;
    if (candidate.length <= maxChars) {
      chunks.push(candidate);
      break;
    }

    // Reserve room for closing fence (`\n\`\`\``) in case we split inside a code block.
    const reserveForClose = 5;
    const budget = Math.max(32, maxChars - prefix.length - reserveForClose);
    let splitAt = remaining.lastIndexOf('\n\n', budget);
    if (splitAt < Math.floor(budget * 0.4)) {
      splitAt = remaining.lastIndexOf('\n', budget);
    }
    if (splitAt < Math.floor(budget * 0.4)) {
      splitAt = remaining.lastIndexOf(' ', budget);
    }
    if (splitAt < Math.floor(budget * 0.35)) {
      splitAt = budget;
    }

    const bodySlice = remaining.slice(0, splitAt).trimEnd();
    let chunk = `${prefix}${bodySlice}`;
    const openFence = trailingOpenCodeFence(chunk);
    if (openFence) {
      chunk = `${chunk}\n\`\`\``;
      reopenFence = openFence;
    } else {
      reopenFence = null;
    }
    chunks.push(chunk);
    remaining = remaining.slice(splitAt).trimStart();
  }

  return chunks;
}

export interface DiscordEmbedPayload {
  readonly title?: string;
  readonly description?: string;
  readonly color?: number;
  readonly footer?: { readonly text: string };
}

export interface DiscordButtonComponent {
  readonly type: 2;
  readonly style: number;
  readonly label: string;
  readonly custom_id?: string;
  readonly url?: string;
  readonly disabled?: boolean;
}

export interface DiscordActionRowComponent {
  readonly type: 1;
  readonly components: readonly DiscordButtonComponent[];
}

export interface DiscordRichCardPayload {
  readonly embeds: readonly DiscordEmbedPayload[];
  readonly components: readonly DiscordActionRowComponent[];
}

/**
 * Translates a provider-neutral `ConnectorOutboundRichCard` into Discord Embeds +
 * ActionRow Button components (callback buttons carry `lody_act:<token>`).
 */
export function buildDiscordCardPayload(card: ConnectorOutboundRichCard): DiscordRichCardPayload {
  const descriptionParts: string[] = [];
  if (card.subtitle?.trim()) {
    descriptionParts.push(`*${card.subtitle.trim()}*`);
  }
  if (card.markdown.trim()) {
    descriptionParts.push(card.markdown.trim());
  }
  const description = descriptionParts.join('\n\n').trim();
  const embed: DiscordEmbedPayload = {
    ...(card.title?.trim()
      ? { title: truncateText(card.title.trim(), DISCORD_MAX_EMBED_TITLE_CHARS) }
      : {}),
    ...(description
      ? { description: truncateText(description, DISCORD_MAX_EMBED_DESCRIPTION_CHARS) }
      : {}),
    color: EMBED_COLOR_BY_TONE[card.tone ?? 'info'],
    ...(card.footer?.trim()
      ? { footer: { text: truncateText(card.footer.trim(), DISCORD_MAX_EMBED_FOOTER_CHARS) } }
      : {}),
  };

  const buttons: DiscordButtonComponent[] = [];
  for (const btn of card.buttons ?? []) {
    const token = btn.token.trim();
    const label = btn.label.trim();
    if (!token || !label) continue;
    const customId = `${DISCORD_CARD_ACTION_PREFIX}${token}`;
    if (customId.length > 100) continue;
    buttons.push({
      type: 2,
      style: BUTTON_STYLE_BY_TONE[btn.tone ?? 'default'],
      label: truncateText(label, DISCORD_MAX_BUTTON_LABEL_CHARS),
      custom_id: customId,
      ...(btn.disabled ? { disabled: true } : {}),
    });
  }
  for (const link of card.links ?? []) {
    const label = link.label.trim();
    const url = link.url.trim();
    if (!label || !url || !isHttpOrHttpsUrl(url)) continue;
    buttons.push({
      type: 2,
      style: 5,
      label: truncateText(label, DISCORD_MAX_BUTTON_LABEL_CHARS),
      url,
    });
  }

  const components: DiscordActionRowComponent[] = [];
  for (
    let i = 0;
    i < buttons.length && components.length < DISCORD_MAX_ACTION_ROWS;
    i += DISCORD_MAX_BUTTONS_PER_ROW
  ) {
    components.push({
      type: 1,
      components: buttons.slice(i, i + DISCORD_MAX_BUTTONS_PER_ROW),
    });
  }

  return {
    embeds: [embed],
    components,
  };
}

/**
 * Strictly checks Discord's structured `mentions` list for an explicit user mention of
 * `remoteBotId` (preventing false triggers from `@everyone`, `@here`, role mentions, or
 * pasted text) and strips `<@botId>` / `<@!botId>` tokens from the message body.
 */
export function detectAndStripDiscordBotMention(args: {
  readonly content: string;
  readonly mentions?: ReadonlyArray<DiscordUserPayload>;
  readonly remoteBotId?: string;
}): { readonly mentionedBot: boolean; readonly text: string } {
  const botId = args.remoteBotId?.trim();
  const mentionedBot = Boolean(botId && args.mentions?.some((user) => user?.id?.trim() === botId));
  let text = args.content;
  if (botId) {
    const escaped = botId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(`<@!?${escaped}>`, 'g'), ' ');
  }
  return {
    mentionedBot,
    text: text
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .trim(),
  };
}

function classifyDiscordAttachmentKind(
  att: DiscordAttachmentPayload
): 'image' | ExternalMessageFileKind {
  const mime = att.content_type?.split(';')[0]?.trim().toLowerCase() ?? '';
  if (parseAllowedSessionImageMimeType(mime)) {
    return 'image';
  }
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  const ext = att.filename?.split('.').pop()?.trim().toLowerCase() ?? '';
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp' || ext === 'gif') {
    return 'image';
  }
  if (ext === 'mp4' || ext === 'mov' || ext === 'webm' || ext === 'mkv') return 'video';
  if (ext === 'mp3' || ext === 'ogg' || ext === 'opus' || ext === 'wav' || ext === 'm4a') {
    return 'audio';
  }
  return 'file';
}

export function extractDiscordMessageAttachments(
  messageId: string,
  rawAttachments?: ReadonlyArray<DiscordAttachmentPayload>
): {
  readonly refs: ExternalMessageAttachmentRef[];
  readonly urls: Map<string, DiscordAttachmentUrlInfo>;
} {
  const refs: ExternalMessageAttachmentRef[] = [];
  const urls = new Map<string, DiscordAttachmentUrlInfo>();
  if (!rawAttachments || rawAttachments.length === 0) {
    return { refs, urls };
  }
  let imageCount = 0;
  let fileCount = 0;
  for (const att of rawAttachments) {
    const id = att.id?.trim();
    const url = att.url?.trim() || att.proxy_url?.trim();
    if (!id || !url) continue;
    const kind = classifyDiscordAttachmentKind(att);
    if (kind === 'image') {
      if (imageCount >= SESSION_IMAGE_MAX_COUNT) continue;
      imageCount += 1;
      refs.push({
        kind: 'image',
        resourceKey: id,
        messageId,
        ...(att.filename?.trim() ? { fileName: att.filename.trim() } : {}),
      });
    } else {
      if (fileCount >= SESSION_FILE_MAX_COUNT) continue;
      fileCount += 1;
      refs.push({
        kind,
        resourceKey: id,
        messageId,
        ...(att.filename?.trim() ? { fileName: att.filename.trim() } : {}),
      });
    }
    urls.set(id, {
      url,
      ...(att.filename?.trim() ? { fileName: att.filename.trim() } : {}),
      ...(att.content_type?.trim() ? { contentType: att.content_type.trim() } : {}),
      ...(typeof att.size === 'number' && Number.isFinite(att.size) ? { size: att.size } : {}),
    });
  }
  return { refs, urls };
}

export function extractDiscordQuotedMessage(referenced: DiscordMessagePayload | null | undefined): {
  readonly quoted?: ExternalQuotedMessage;
  readonly urls: Map<string, DiscordAttachmentUrlInfo>;
} {
  const urls = new Map<string, DiscordAttachmentUrlInfo>();
  if (!referenced?.id) {
    return { urls };
  }
  const messageId = referenced.id.trim();
  const extractedAtts = extractDiscordMessageAttachments(messageId, referenced.attachments);
  for (const [k, v] of extractedAtts.urls) {
    urls.set(k, v);
  }
  const text = (referenced.content ?? '').trim();
  if (!text && extractedAtts.refs.length === 0) {
    return { urls };
  }
  const parsedTime = referenced.timestamp ? Date.parse(referenced.timestamp) : NaN;
  const senderName =
    referenced.author?.global_name?.trim() || referenced.author?.username?.trim() || undefined;
  return {
    urls,
    quoted: {
      messageId,
      messageType: extractedAtts.refs.length > 0 && !text ? extractedAtts.refs[0]!.kind : 'text',
      text,
      ...(referenced.author?.id?.trim() ? { senderId: referenced.author.id.trim() } : {}),
      senderType: referenced.author?.bot ? 'bot' : 'user',
      ...(senderName ? { senderName } : {}),
      ...(Number.isFinite(parsedTime) && parsedTime > 0 ? { createdAt: parsedTime } : {}),
      ...(extractedAtts.refs.length > 0 ? { attachments: extractedAtts.refs } : {}),
    },
  };
}
