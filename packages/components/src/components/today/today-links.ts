/**
 * Web addresses in a Today node's text. Links are recognized at render time:
 * the stored text stays plain ([Spec](../../../../../specs/today-outline.md#links-and-embeds)).
 */

export type TodayLink = { start: number; end: number; href: string };

export type TodayEmbed =
  | { kind: 'youtube'; videoId: string; startSeconds?: number; url: string }
  | { kind: 'x'; postId: string; url: string };

// An address starts after a non-address character and stops at whitespace, a mention
// (U+FFFC), angle brackets, or CJK / full-width punctuation written right after it.
const CANDIDATE = /(?:https?:\/\/|www\.)[^\s￼<>　-〿＀-￯‘-‟]+/giu;
const ADDRESS_PREFIX_CHAR = /[\w@.\/:-]/;
const TRAILING_PUNCTUATION = /[.,;:!?'"*_~]$/;
const CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

function trimEnd(candidate: string): string {
  let value = candidate;
  for (;;) {
    const last = value.at(-1) ?? '';
    if (TRAILING_PUNCTUATION.test(last)) {
      value = value.slice(0, -1);
      continue;
    }
    const opener = CLOSERS[last];
    // A closing bracket stays only when the address itself opened it: `wiki/Loro_(software)`.
    if (opener && value.split(opener).length <= value.split(last).length - 1) {
      value = value.slice(0, -1);
      continue;
    }
    return value;
  }
}

function toHref(text: string): string | null {
  const href = /^www\./i.test(text) ? `https://${text}` : text;
  try {
    const url = new URL(href);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!url.hostname || url.username || url.password) return null;
    return href;
  } catch {
    return null;
  }
}

/** Every openable http(s) address in `text`, in order. */
export function findTodayLinks(text: string): TodayLink[] {
  if (!text.includes('http') && !/www\./i.test(text)) return [];
  const links: TodayLink[] = [];
  for (const match of text.matchAll(CANDIDATE)) {
    if (match.index > 0 && ADDRESS_PREFIX_CHAR.test(text[match.index - 1] ?? '')) continue;
    const value = trimEnd(match[0]);
    const href = toHref(value);
    if (!href || /^https?:\/\/$/i.test(value)) continue;
    links.push({ start: match.index, end: match.index + value.length, href });
  }
  return links;
}

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com']);
const X_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
]);
const VIDEO_ID = /^[\w-]{11}$/;
const POST_ID = /^\d{1,25}$/;

function parseStartSeconds(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+s?$/.test(value)) return Number.parseInt(value, 10) || undefined;
  const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!parts || !value) return undefined;
  const seconds = Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0);
  return seconds || undefined;
}

function youtubeVideoId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.split('/').filter(Boolean);
  let id: string | null = null;
  if (host === 'youtu.be') id = path[0] ?? null;
  else if (YOUTUBE_HOSTS.has(host)) {
    if (path[0] === 'watch' && path.length === 1) id = url.searchParams.get('v');
    else if (['shorts', 'live', 'embed'].includes(path[0] ?? '') && path.length === 2) {
      id = path[1] ?? null;
    }
  }
  return id && VIDEO_ID.test(id) ? id : null;
}

function xPostId(url: URL): string | null {
  if (!X_HOSTS.has(url.hostname.toLowerCase())) return null;
  const path = url.pathname.split('/').filter(Boolean);
  const at = path[1] === 'status' ? 2 : path[0] === 'i' && path[2] === 'status' ? 3 : -1;
  const id = at > 0 ? path[at] : undefined;
  return id && POST_ID.test(id) ? id : null;
}

/** The embed a node shows: only when its whole text is one YouTube video or X post address. */
export function todayEmbedFor(text: string): TodayEmbed | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  const links = findTodayLinks(trimmed);
  const link = links[0];
  if (links.length !== 1 || !link || link.start !== 0 || link.end !== trimmed.length) return null;
  const url = new URL(link.href);
  const videoId = youtubeVideoId(url);
  if (videoId) {
    const startSeconds = parseStartSeconds(
      url.searchParams.get('t') ?? url.searchParams.get('start')
    );
    return startSeconds
      ? { kind: 'youtube', videoId, startSeconds, url: link.href }
      : { kind: 'youtube', videoId, url: link.href };
  }
  const postId = xPostId(url);
  return postId ? { kind: 'x', postId, url: link.href } : null;
}

export const TODAY_EMBED_FRAME_ORIGINS = {
  youtube: 'https://www.youtube-nocookie.com',
  x: 'https://platform.twitter.com',
} as const;

/** The iframe address of an embed, drawn in the app's theme where the provider supports it. */
export function todayEmbedFrameSrc(embed: TodayEmbed, theme: 'light' | 'dark'): string {
  if (embed.kind === 'youtube') {
    const src = new URL(`/embed/${embed.videoId}`, TODAY_EMBED_FRAME_ORIGINS.youtube);
    src.searchParams.set('rel', '0');
    if (embed.startSeconds) src.searchParams.set('start', String(embed.startSeconds));
    return src.toString();
  }
  const src = new URL('/embed/Tweet.html', TODAY_EMBED_FRAME_ORIGINS.x);
  src.searchParams.set('id', embed.postId);
  src.searchParams.set('theme', theme);
  src.searchParams.set('dnt', 'true');
  return src.toString();
}
