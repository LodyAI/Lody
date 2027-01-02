import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import * as React from 'react';

import {
  Bot,
  CircleDot,
  ClipboardList,
  GitPullRequest,
  MessagesSquare,
  Paperclip,
  Quote,
  UserRoundCog,
} from 'lucide-react';

import { MonochromeFileIcon, MonochromeFolderIcon } from '@/components/icons/file-icons';
import type { Mention, MentionChip, MentionChipResolver } from '@/ui/mention/index';
import { themeDuration, themeEasing, themeRadius } from '../../style/theme-scale.stylex';

/**
 * Product appearance for atomic Lexical mentions and unified two-tier inline chips:
 *
 * - Tier 1 (Inline Token): `file`, `dir`, `skill`, `command`, `agent_role`, `bot`,
 *   `pasted_text` — background-less link blue (or `secondaryLabel` for collapsed
 *   pasted text) so prose and long paths wrap naturally.
 * - Tier 2 (Entity Reference Chip): `issue`, `pr`, `session`, `message_quote`,
 *   `attachment`, plus Markdown GitHub/Session/Today/Action references — a
 *   unified link-blue tinted pill (`12%` fill, `18%` on hover, `1em`, `baseline`
 *   alignment, `0.95em` icon) signalling an interactive/navigable entity.
 */
const DARK_SCOPE =
  ':where(.dark, .dark *, .dark-scope, .dark-scope *):not(:where(.light-scope, .light-scope *))';
const LINK_BLUE_LIGHT = 'hsl(200 72% 34%)';
const LINK_BLUE_DARK = 'hsl(200 69% 70%)';
const LINK_BLUE_TINT_LIGHT = 'hsl(200 72% 34% / 0.12)';
const LINK_BLUE_TINT_DARK = 'hsl(200 69% 70% / 0.12)';
const LINK_BLUE_TINT_HOVER_LIGHT = 'hsl(200 72% 34% / 0.18)';
const LINK_BLUE_TINT_HOVER_DARK = 'hsl(200 69% 70% / 0.18)';

const CHIP_PAD = '\u2007';
const quoteStyles = stylex.create({
  quote: {
    marginInline: 1,
    color: { default: LINK_BLUE_LIGHT, [DARK_SCOPE]: LINK_BLUE_DARK },
  },
});
export const wrapPastedTextChipLabel = (label: string) => `${CHIP_PAD}${label}${CHIP_PAD}`;

/**
 * Sized in `em` so it tracks the surrounding font size in its own layout box.
 */
const styles = stylex.create({
  icon: { width: '1.05em', height: '1.05em', flexShrink: 0 },
  chip: { color: { default: LINK_BLUE_LIGHT, [DARK_SCOPE]: LINK_BLUE_DARK } },
  neutralChip: { color: colors.secondaryLabel },
  emoji: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    fontSize: '0.95em',
    lineHeight: 1,
  },
});

export const entityReferenceChipStyles = stylex.create({
  chip: {
    marginInline: '0.1em',
    display: 'inline-flex',
    maxWidth: '100%',
    alignItems: 'baseline',
    gap: '0.35em',
    borderRadius: themeRadius.md,
    paddingInline: '0.4em',
    verticalAlign: 'baseline',
    fontSize: '1em',
    lineHeight: '1.55',
    color: { default: LINK_BLUE_LIGHT, [DARK_SCOPE]: LINK_BLUE_DARK },
    backgroundColor: { default: LINK_BLUE_TINT_LIGHT, [DARK_SCOPE]: LINK_BLUE_TINT_DARK },
    textDecorationLine: 'none',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  interactive: {
    cursor: 'pointer',
    backgroundColor: {
      default: LINK_BLUE_TINT_LIGHT,
      ':hover': LINK_BLUE_TINT_HOVER_LIGHT,
      [DARK_SCOPE]: {
        default: LINK_BLUE_TINT_DARK,
        ':hover': LINK_BLUE_TINT_HOVER_DARK,
      },
    },
    textDecorationLine: { default: 'none', ':hover': 'none' },
  },
  icon: {
    width: '0.95em',
    height: '0.95em',
    flexShrink: 0,
    alignSelf: 'center',
  },
  label: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
});

export const ENTITY_REFERENCE_SPAN_KINDS: ReadonlySet<string> = new Set([
  'issue',
  'pr',
  'session',
  'message_quote',
  'attachment',
]);

export function isEntityReferenceSpanKind(kind: string): boolean {
  return ENTITY_REFERENCE_SPAN_KINDS.has(kind);
}

export const MENTION_ICON_CLASS_NAME = stylex.props(styles.icon).className;

/**
 * Colour is the whole signal — a decorated range has no visible background — so
 * these are text colours and nothing else.
 *
 * Exported because the transcript's inline token chips are the same object after
 * send and must not re-derive the colour.
 */
export const MENTION_CHIP_CLASS_NAME = stylex.props(styles.chip).className;
export const MENTION_NEUTRAL_CHIP_CLASS_NAME = stylex.props(styles.neutralChip).className;

/**
 * The kinds a mention range can carry, including the kindless fallback a range
 * built outside a hydrator leaves behind. Membership only — an unknown kind
 * keeps the plain highlight rather than becoming a chip.
 */
const CHIP_KINDS: ReadonlySet<string> = new Set([
  'file',
  'dir',
  'skill',
  'session',
  'command',
  'prompt_shortcut',
  'agent_role',
  'bot',
  'issue',
  'pr',
  'mention',
  'pasted_text',
  'message_quote',
  'attachment',
]);

/**
 * The glyph for a kind, or `null` where the sigil itself names the type (`$skill`, `/cmd`).
 *
 * One table for both composer and transcript chips, so every entity carries its
 * own recognizable mark from input through sent bubble.
 */
export function getMentionKindIcon(
  kind: string,
  { path, className = MENTION_ICON_CLASS_NAME }: { path?: string; className?: string } = {}
): React.ReactNode {
  if (kind === 'dir') return <MonochromeFolderIcon folderPath={path ?? ''} className={className} />;
  if (kind === 'file') return <MonochromeFileIcon filePath={path ?? ''} className={className} />;
  if (kind === 'issue') return <CircleDot className={className} aria-hidden="true" />;
  if (kind === 'pr') return <GitPullRequest className={className} aria-hidden="true" />;
  if (kind === 'session') return <MessagesSquare className={className} />;
  // Same reason as a session: the committed text is a bare `@<slug>`, so
  // nothing in it says the token is a Role rather than a path.
  if (kind === 'agent_role') return <UserRoundCog className={className} />;
  if (kind === 'bot') return <Bot className={className} />;
  if (kind === 'pasted_text') return <ClipboardList className={className} aria-hidden="true" />;
  if (kind === 'message_quote') return <Quote className={className} aria-hidden="true" />;
  if (kind === 'attachment') return <Paperclip className={className} aria-hidden="true" />;
  return null;
}

/**
 * Older drafts have bare brackets; newer ones also carry figure-space gutters.
 * Both formats keep their canonical text, with delimiters omitted from the view.
 */
const pastedTextChip = (text: string): MentionChip => {
  const padded = text.startsWith(CHIP_PAD);
  return {
    icon: getMentionKindIcon('pasted_text'),
    className: MENTION_NEUTRAL_CHIP_CLASS_NAME,
    // figure space + '['  ...  ']' + figure space
    textPrefixLength: padded ? 2 : 1,
    textSuffixLength: padded ? 2 : 1,
  };
};

/**
 * The path a file/dir chip derives its glyph from. Prefers the range's recorded
 * value; falls back to the text with its trigger stripped, which is what a
 * hydrated range (reloaded draft) leaves us with.
 */
const getMentionPath = (mention: Mention, text: string): string =>
  (mention.value || text).replace(/^@/, '');

/**
 * The composer's chip resolver. Module-level, so it stays stable across renders
 * and chip views do not re-render for nothing.
 *
 * It decides the visible label and icon — the composer-specific half. Which
 * glyph and which colour come from the shared table above, so the transcript
 * cannot disagree with it.
 */
export const getComposerMentionChip: MentionChipResolver = (mention: Mention, text: string) => {
  const kind = mention.kind ?? 'mention';
  if (kind === 'pasted_text') return pastedTextChip(text);
  if (kind === 'attachment') {
    return {
      ...pastedTextChip(text),
      icon: getMentionKindIcon('attachment'),
      className: MENTION_CHIP_CLASS_NAME,
    };
  }
  if (kind === 'message_quote')
    return {
      ...pastedTextChip(text),
      icon: getMentionKindIcon(kind),
      className: stylex.props(quoteStyles.quote).className,
    };
  if (!CHIP_KINDS.has(kind)) return null;

  const icon = getMentionKindIcon(kind, { path: getMentionPath(mention, text) });
  // Issue/PR chips keep their `#` sigil beside the glyph (`⊙ #5715`), while
  // `@`-prefixed tokens drop `@` once their glyph replaces it.
  const keepSigil = !icon || kind === 'issue' || kind === 'pr';
  return {
    icon: icon ?? undefined,
    className: MENTION_CHIP_CLASS_NAME,
    textPrefixLength: keepSigil ? 0 : 1,
  };
};

/**
 * Swap a chip's glyph for an Agent Role's own emoji.
 *
 * Applied by the composer, not by the table above: a committed range carries
 * only the Role id, and resolving that to an emoji needs the live catalog the
 * composer already holds. The emoji is what the user picked the Role by, so the
 * committed `@Reviewer` should show it rather than the generic category glyph.
 *
 * The emoji gets the same layout box as other icons and does not alter the
 * canonical mention text or its string offsets.
 */
export const applyAgentRoleEmojiChip = (chip: MentionChip, emoji: string): MentionChip => ({
  ...chip,
  icon: (
    <span aria-hidden="true" {...stylex.props(styles.icon, styles.emoji)}>
      {emoji}
    </span>
  ),
  textPrefixLength: 1,
});
