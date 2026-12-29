import {
  TODAY_MENTION_CHAR,
  buildTodayLink,
  type TodayMention,
  type TodayMentionTarget,
} from '@lody/shared';
import { parseAnyTodayLink } from '@/lib/session-app-url';

/**
 * Node links: what "Copy link" writes and which pasted links become a Today
 * mention. Contract: .agents/docs/today-rich-nodes.md §2.
 */

const LABEL_MAX = 80;

/** Plain text of a node for a link label: mentions as titles, one line, at most 80 characters; empty → the date. */
export function todayNodeLinkLabel(
  rich: { text: string; mentions: readonly TodayMention[] },
  mentionTitle: (mention: TodayMentionTarget) => string,
  date: string
): string {
  const byStart = new Map(rich.mentions.map((mention) => [mention.start, mention] as const));
  let out = '';
  for (let index = 0; index < rich.text.length; index += 1) {
    const char = rich.text[index]!;
    if (char !== TODAY_MENTION_CHAR) out += char;
    else {
      const mention = byStart.get(index);
      if (mention?.kind) out += mentionTitle(mention);
    }
  }
  const label = out.replace(/\s+/gu, ' ').trim();
  if (!label) return date;
  const chars = [...label];
  return chars.length > LABEL_MAX ? `${chars.slice(0, LABEL_MAX - 1).join('')}…` : label;
}

const escapeHtml = (value: string) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

/** The clipboard forms of a node link: the address, an HTML link and a Markdown link. */
export function todayNodeLinkClipboard(
  url: string,
  label: string
): { plain: string; html: string; markdown: string } {
  return {
    plain: url,
    html: `<a href="${escapeHtml(url)}">${escapeHtml(label)}</a>`,
    markdown: `[${label.replace(/[[\]\\]/gu, '\\$&')}](${url})`,
  };
}

const LONE_MARKDOWN_LINK = /^\[((?:[^\]\\\n]|\\.)*)\]\(([^)\s]+)\)$/u;

/**
 * A pasted Today link of this workspace, bare or as a Markdown link, as the
 * canonical `lody://today` address a mention stores; `label` is the Markdown
 * link text. Links to other workspaces and untrusted hosts stay text.
 */
export function readPastedTodayLink(
  raw: string,
  context: { workspaceId: string | null; trustedOrigins?: readonly string[] }
): { link: string; label?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || !context.workspaceId) return null;
  const markdown = LONE_MARKDOWN_LINK.exec(trimmed);
  const href = markdown?.[2] ?? trimmed;
  const target = parseAnyTodayLink(href, context.trustedOrigins);
  if (!target || target.workspaceId !== context.workspaceId) return null;
  const link = buildTodayLink(target.workspaceId, target.userId, target.date, target.focus);
  const label = markdown?.[1]?.replace(/\\(.)/gu, '$1').trim();
  return label ? { link, label } : { link };
}
