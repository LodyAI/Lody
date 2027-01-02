import { z } from 'zod';
import { escapeXmlTagNames } from './bot-envelope';
import type { SessionId } from './ids';
import { SESSION_LINK_SCHEMES } from './session-link-schemes.mjs';

const botSessionIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .transform((value) => value as SessionId);

const BOT_REPLY_PREVIEW_MAX_CHARS = 280;
export const BOT_ANCHOR_ID_MAX_CHARS = 320;
export const BOT_THREAD_ROOTS_MAX_CHARS = 4096;
export const BOT_LINKED_SESSIONS_MAX_COUNT = 16;

const BotAnchorRefSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('user_turn'),
      turnId: z.string().trim().min(1).max(200),
    })
    .strict(),
  z
    .object({
      kind: z.literal('bot_bubble'),
      turnId: z.string().trim().min(1).max(200),
      bubbleId: z.string().trim().min(1).max(200),
    })
    .strict(),
  z
    .object({
      kind: z.literal('inbox_card'),
      cardId: z.string().trim().min(1).max(200),
    })
    .strict(),
]);

export type BotAnchorRef = z.infer<typeof BotAnchorRefSchema>;

const BotReplyAuthorSchema = z.enum(['user', 'bot']);
type BotReplyAuthor = z.infer<typeof BotReplyAuthorSchema>;

export const BotReplyRefSchema = z
  .object({
    target: BotAnchorRefSchema,
    threadRootId: z.string().trim().min(1).max(BOT_ANCHOR_ID_MAX_CHARS),
    author: BotReplyAuthorSchema,
    previewText: z.string().max(BOT_REPLY_PREVIEW_MAX_CHARS),
  })
  .strict();

export type BotReplyRef = z.infer<typeof BotReplyRefSchema>;

export const BotLinkedSessionIdsSchema = z
  .array(botSessionIdSchema)
  .max(BOT_LINKED_SESSIONS_MAX_COUNT);

export type BotAnchorId = `turn:${string}` | `bubble:${string}:${string}` | `inbox:${string}`;

export function formatBotAnchorId(anchor: BotAnchorRef): BotAnchorId {
  if (anchor.kind === 'user_turn') return `turn:${anchor.turnId}`;
  if (anchor.kind === 'inbox_card') return `inbox:${anchor.cardId}`;
  return `bubble:${anchor.turnId}:${anchor.bubbleId}`;
}

export function parseBotAnchorId(raw: string | null | undefined): BotAnchorRef | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > BOT_ANCHOR_ID_MAX_CHARS) return undefined;
  if (trimmed.startsWith('turn:')) {
    const turnId = trimmed.slice('turn:'.length).trim();
    return turnId && !turnId.includes('\n') ? { kind: 'user_turn', turnId } : undefined;
  }
  if (trimmed.startsWith('inbox:')) {
    const cardId = trimmed.slice('inbox:'.length).trim();
    return cardId && !cardId.includes('\n') ? { kind: 'inbox_card', cardId } : undefined;
  }
  if (trimmed.startsWith('bubble:')) {
    const rest = trimmed.slice('bubble:'.length);
    const sep = rest.lastIndexOf(':');
    if (sep <= 0) return undefined;
    const turnId = rest.slice(0, sep).trim();
    const bubbleId = rest.slice(sep + 1).trim();
    if (!turnId || !bubbleId || turnId.includes('\n') || bubbleId.includes('\n')) return undefined;
    return { kind: 'bot_bubble', turnId, bubbleId };
  }
  return undefined;
}

/**
 * Collapses Markdown syntax and whitespace into a compact single-line excerpt
 * suitable for reply banners and quote headers without hydrating older pages.
 */
function buildBotReplyPreview(raw: string, maxChars = BOT_REPLY_PREVIEW_MAX_CHARS): string {
  const cleaned = raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~>#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars
    .slice(0, Math.max(1, maxChars - 1))
    .join('')
    .trimEnd()}…`;
}

export function createBotReplyRef(args: {
  target: BotAnchorRef;
  existingThreadRootId?: string | null;
  author: BotReplyAuthor;
  text: string;
}): BotReplyRef {
  const parsedExistingRoot = args.existingThreadRootId
    ? parseBotAnchorId(args.existingThreadRootId)
    : undefined;
  const threadRootId = parsedExistingRoot
    ? formatBotAnchorId(parsedExistingRoot)
    : formatBotAnchorId(args.target);
  return {
    target: args.target,
    threadRootId,
    author: args.author,
    previewText: buildBotReplyPreview(args.text),
  };
}

/**
 * `threadRoots` is stored on `SessionEntry` as a newline-separated primitive
 * string so `LoroMap.getShallowValue()` reads it in O(1) without allocating a
 * nested `LoroList` container per turn.
 */
export function parseThreadRootsScalar(value: unknown): string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of value.split('\n')) {
    const parsed = parseBotAnchorId(part);
    if (!parsed) continue;
    const canonical = formatBotAnchorId(parsed);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    out.push(canonical);
  }
  return out;
}

export function mergeThreadRootsScalar(
  existing: unknown,
  additions: readonly (string | null | undefined)[]
): string | undefined {
  const merged = parseThreadRootsScalar(existing);
  const seen = new Set(merged);
  for (const candidate of additions) {
    const parsed = parseBotAnchorId(candidate);
    if (!parsed) continue;
    const canonical = formatBotAnchorId(parsed);
    if (seen.has(canonical)) continue;
    const nextJoined = merged.length === 0 ? canonical : `${merged.join('\n')}\n${canonical}`;
    if (nextJoined.length > BOT_THREAD_ROOTS_MAX_CHARS) break;
    seen.add(canonical);
    merged.push(canonical);
  }
  return merged.length > 0 ? merged.join('\n') : undefined;
}

const SESSION_LINK_SCHEME_PATTERN = SESSION_LINK_SCHEMES.map((scheme) =>
  scheme.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
).join('|');
const SESSION_LINK_REGEX = new RegExp(
  `(?:(?:${SESSION_LINK_SCHEME_PATTERN}):\\/\\/session\\/|session:\\/\\/)([A-Za-z0-9_-]{1,128})`,
  'g'
);

export function extractLinkedSessionIdsFromText(text: string): SessionId[] {
  if (!text) return [];
  const found: SessionId[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(SESSION_LINK_REGEX)) {
    const rawId = match[1]?.trim();
    if (!rawId || seen.has(rawId)) continue;
    const parsed = botSessionIdSchema.safeParse(rawId);
    if (!parsed.success) continue;
    seen.add(parsed.data);
    found.push(parsed.data);
    if (found.length >= BOT_LINKED_SESSIONS_MAX_COUNT) break;
  }
  return found;
}

const REPLY_CONTEXT_TAG_RE = /<(\/?)(reply_context)\b/gi;

const escapeReplyContextAttr = (value: string): string =>
  value.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function formatBotReplyContextBlock(args: {
  threadRootId: string;
  repliedAuthor: BotReplyAuthor;
  quotedText: string;
  inboxCardId?: string;
  relatedSessionLinks?: readonly string[];
}): string {
  const attrs = [
    `thread_id="${args.threadRootId.replace(/"/g, '')}"`,
    `replied_author="${args.repliedAuthor}"`,
    ...(args.inboxCardId ? [`inbox_card_id="${escapeReplyContextAttr(args.inboxCardId)}"`] : []),
    ...(args.relatedSessionLinks?.length
      ? [`related_sessions="${escapeReplyContextAttr(args.relatedSessionLinks.join(','))}"`]
      : []),
  ].join(' ');
  const body = escapeXmlTagNames(
    Array.from(args.quotedText.trim()).slice(0, 2000).join(''),
    REPLY_CONTEXT_TAG_RE
  );
  const quotedLines = (body || '(attachment)')
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  const label = args.inboxCardId
    ? 'Inbox card being replied to:'
    : 'Quoted message being replied to:';
  return `<reply_context ${attrs}>\n${label}\n${quotedLines}\n</reply_context>`;
}
