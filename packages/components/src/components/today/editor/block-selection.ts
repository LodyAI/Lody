import {
  TODAY_MENTION_CHAR,
  isTodayTodoState,
  parseTodayPaste,
  readTodayImageRef,
  readTodayNodeBlock,
  renderTodayRichText,
  serializeTodayOutlineMarkdown,
  todayNodeMarkdownLines,
  topLevelTodaySelection,
  type TodayFragment,
  type TodayImageRef,
  type TodayMention,
  type TodayMentionTarget,
  type TodayNodeId,
  type TodayNodeView,
  type TodayRichText,
} from '@lody/shared';
import { buildSessionLink } from '@lody/shared/session-link';
import { isImeKey, type OutlineKeyEvent } from './outline-keys';

/**
 * Whole-node selection: what a drag or Shift+arrow covers, which keys act on
 * the selected nodes, and the clipboard format. Behavior:
 * specs/today-outline.md (Outline editing).
 */

/** Visible rows from `anchor` to `focus` inclusive, in document order. */
export function blockRange(
  visible: readonly TodayNodeView[],
  anchor: TodayNodeId,
  focus: TodayNodeId
): TodayNodeId[] {
  const a = visible.findIndex((node) => node.id === anchor);
  const b = visible.findIndex((node) => node.id === focus);
  if (a < 0 || b < 0) return [];
  const [from, to] = a <= b ? [a, b] : [b, a];
  return visible.slice(from, to + 1).map((node) => node.id);
}

/**
 * Drop nodes whose ancestor is also selected: a selected parent carries its
 * subtree (folded children included), so operations apply to it once.
 */
export const topLevelSelection = topLevelTodaySelection;

export type BlockIntent =
  | { type: 'clear' }
  | { type: 'edit' }
  | { type: 'delete' }
  | { type: 'step'; step: -1 | 1 }
  | { type: 'extend'; step: -1 | 1 }
  | { type: 'indent' }
  | { type: 'outdent' }
  | { type: 'move-up' }
  | { type: 'move-down' }
  | { type: 'select-all' }
  | { type: 'cycle-todo' }
  | { type: 'zoom-in' }
  | { type: 'zoom-out' }
  | { type: 'undo' }
  | { type: 'redo' };

/** Keys on a block selection. Plain characters are ignored, never replacing a subtree. */
export function resolveBlockKey(
  event: OutlineKeyEvent,
  platform: 'mac' | 'other'
): BlockIntent | null {
  if (isImeKey(event)) return null;
  const mod = platform === 'mac' ? event.metaKey : event.ctrlKey;
  switch (event.key) {
    case 'Escape':
      return { type: 'clear' };
    case 'Enter':
      if (mod && !event.shiftKey && !event.altKey) return { type: 'cycle-todo' };
      return mod || event.shiftKey ? null : { type: 'edit' };
    case 'Backspace':
    case 'Delete':
      return mod ? null : { type: 'delete' };
    case 'Tab':
      return event.shiftKey ? { type: 'outdent' } : { type: 'indent' };
    case 'ArrowUp':
    case 'ArrowDown': {
      const step = event.key === 'ArrowUp' ? -1 : 1;
      if ((mod || event.altKey) && event.shiftKey)
        return { type: step < 0 ? 'move-up' : 'move-down' };
      if (event.shiftKey) return { type: 'extend', step };
      if (mod || event.altKey) return null;
      return { type: 'step', step };
    }
    case 'ArrowLeft':
    case 'ArrowRight':
      if (!event.altKey || event.shiftKey || event.metaKey || event.ctrlKey) return null;
      return { type: event.key === 'ArrowRight' ? 'zoom-in' : 'zoom-out' };
    case 'a':
    case 'A':
      return mod ? { type: 'select-all' } : null;
    case 'z':
    case 'Z':
      if (!mod || event.altKey) return null;
      return { type: event.shiftKey ? 'redo' : 'undo' };
    case 'y':
    case 'Y':
      return platform === 'other' && mod && !event.shiftKey && !event.altKey
        ? { type: 'redo' }
        : null;
    default:
      return null;
  }
}

export const TODAY_CLIPBOARD_MIME = 'application/x-lody-today+json';
/** Clipboard payload version. */
export const TODAY_CLIPBOARD_VERSION = 2;

/** Plain-text form of one mention, e.g. `[@Title](lody://session/<id>?workspace=<id>)`. */
export type TodayMentionText = (mention: TodayMentionTarget) => string;

/**
 * `[@Title](lody://session/<id>?workspace=<id>)`, the MCP session reference
 * form; the title falls back to the id. Other kinds have no link form.
 */
export function todayMentionMarkdown(
  mention: TodayMentionTarget,
  context: { workspaceId: string | null; title?: string | null }
): string {
  if (mention.kind === 'today') {
    const label = (context.title?.trim() || mention.label || 'Today').replace(/[[\]\\]/g, '\\$&');
    return `[${label}](${mention.id})`;
  }
  const title = (context.title?.trim() || mention.id).replace(/[[\]\\]/g, '\\$&');
  if (mention.kind !== 'session' || !context.workspaceId) return `@${title}`;
  try {
    const link = buildSessionLink({ sessionId: mention.id, workspaceId: context.workspaceId });
    return `[@${title}](${link})`;
  } catch {
    return `@${title}`;
  }
}

/** Node text with every mention written out; placeholders (no kind) drop. */
export const todayRichToPlain = renderTodayRichText;

/** Plain-text form: `- ` bullets, two spaces per level, mentions as links. */
export const serializeTodayFragments = serializeTodayOutlineMarkdown;

function isMention(value: unknown): value is TodayMention {
  if (!value || typeof value !== 'object') return false;
  const mention = value as Record<string, unknown>;
  return (
    typeof mention.start === 'number' &&
    typeof mention.kind === 'string' &&
    typeof mention.id === 'string' &&
    (mention.label === undefined || typeof mention.label === 'string')
  );
}

function readFragment(value: unknown): TodayFragment | null {
  if (!value || typeof value !== 'object') return null;
  const fragment = value as Record<string, unknown>;
  if (typeof fragment.text !== 'string' || !Array.isArray(fragment.children)) return null;
  const children: TodayFragment[] = [];
  for (const child of fragment.children) {
    const read = readFragment(child);
    if (!read) return null;
    children.push(read);
  }
  const collapsed = fragment.collapsed === true ? { collapsed: true } : {};
  const block = readTodayNodeBlock(
    fragment.block && (fragment.block as { kind?: unknown }).kind,
    fragment.block && (fragment.block as { lang?: unknown }).lang
  );
  const image = readTodayImageRef(fragment.image);
  const mentions = fragment.mentions;
  if (mentions !== undefined && (!Array.isArray(mentions) || !mentions.every(isMention))) {
    return null;
  }
  return {
    text: fragment.text,
    ...(mentions && mentions.length > 0 ? { mentions: mentions as TodayMention[] } : {}),
    ...collapsed,
    ...(isTodayTodoState(fragment.todo) && !block ? { todo: fragment.todo } : {}),
    ...(block ? { block } : {}),
    ...(image ? { image } : {}),
    children,
  };
}

/**
 * A Markdown link (`[label](url)`), a bare `<scheme>://session/…` or
 * `<scheme>://today/…` deep link, or a bare `http(s)://…` URL (filtered by
 * `resolve` so only same-workspace conversation and Today URLs become mentions).
 */
const SESSION_LINK_PATTERN =
  /\[((?:[^\]\\\n]|\\.)*)\]\(([^)\s]+)\)|([a-zA-Z][a-zA-Z.+-]*:\/\/(?:session|today)\/[^\s)\]]+)|(https?:\/\/[^\s)\]]+)/g;

/**
 * What a pasted link becomes: a conversation id (a session mention), any
 * mention target (a Today node link), or null to keep it as text. `label` is
 * a Markdown link's text.
 */
export type TodayPastedLinkResolver = (
  link: string,
  label?: string
) => string | TodayMentionTarget | null;

/**
 * Pasted text with every conversation link `resolve` accepts (a same-workspace
 * `lody://session` deep link or app conversation URL, bare or Markdown) turned
 * into a mention in place. Other links stay text; a stray U+FFFC (no mark can
 * come with plain text) drops.
 */
export function linkifyTodayText(
  input: string,
  resolve: TodayPastedLinkResolver
): { text: string; mentions: TodayMention[] } {
  const source = input.replaceAll(TODAY_MENTION_CHAR, '');
  let text = '';
  const mentions: TodayMention[] = [];
  let cursor = 0;
  for (const match of source.matchAll(SESSION_LINK_PATTERN)) {
    let raw = match[0];
    const bare = match[3] ?? match[4];
    let link = match[2] ?? bare ?? '';
    const label = match[2] ? match[1]!.replace(/\\(.)/gu, '$1').trim() : undefined;
    if (bare) {
      // A bare link's trailing punctuation belongs to the sentence.
      const trimmed = link.replace(/[.,;:!?'"]+$/u, '');
      raw = raw.slice(0, raw.length - (link.length - trimmed.length));
      link = trimmed;
    }
    const resolved = resolve(link, label || undefined);
    if (!resolved) continue;
    const target = typeof resolved === 'string' ? { kind: 'session', id: resolved } : resolved;
    text += source.slice(cursor, match.index);
    mentions.push({ start: text.length, ...target });
    text += TODAY_MENTION_CHAR;
    cursor = match.index + raw.length;
  }
  text += source.slice(cursor);
  return { text, mentions };
}

/** Fragments with their conversation links turned into mentions (see `linkifyTodayText`). */
export function linkifyTodayFragments(
  fragments: readonly TodayFragment[],
  resolve: TodayPastedLinkResolver
): TodayFragment[] {
  return fragments.map((fragment) => ({
    ...fragment,
    // Code and tables keep their text verbatim.
    ...(fragment.mentions?.length || fragment.block
      ? {}
      : linkifyTodayText(fragment.text, resolve)),
    children: linkifyTodayFragments(fragment.children, resolve),
  }));
}

/** Our structured payload when present and valid, else outline-parsed text. */
export function parseTodayClipboard(data: {
  json?: string;
  text?: string;
}): TodayFragment[] | null {
  if (data.json) {
    try {
      const parsed = JSON.parse(data.json) as { v?: unknown; fragments?: unknown };
      if (parsed.v === TODAY_CLIPBOARD_VERSION && Array.isArray(parsed.fragments)) {
        const fragments = parsed.fragments.map(readFragment);
        if (fragments.every((fragment): fragment is TodayFragment => fragment !== null)) {
          return fragments;
        }
      }
    } catch {
      // Fall through to the plain text.
    }
  }
  if (!data.text) return null;
  // Markdown (a heading, fence or table) keeps its structure; other text the line rule.
  const fragments = parseTodayPaste(data.text);
  return fragments.length > 0 ? fragments : null;
}

/**
 * Said once after a prompt that carries images: they reach the agent as links
 * to their nodes, not as uploads, and this is how it fetches one.
 */
export const TODAY_CONVERT_IMAGE_HINT =
  'Images: each ![…](link) line above is an image stored in Lody Today. To see one, call the lody_today tool with action getImage and target set to that link (the reply includes the image; out also saves it to a file), or run `lody today image get <link> --out <path>`.';

/**
 * The "Convert to task" prompt: the node itself (a code or table node as its
 * block, a to-do with its marker), its image, and its whole subtree as an
 * indented list, folded nodes included; with `ancestors`, the same nested under
 * its parents. Each image is the line `![alt](<node link>)` from `imageLink`,
 * never an upload, followed once by `TODAY_CONVERT_IMAGE_HINT`.
 */
export function buildConvertPrompt(
  fragment: TodayFragment,
  mentionText: TodayMentionText,
  ancestors: readonly TodayRichText[] = [],
  imageLink: (image: TodayImageRef) => string | null = () => null
): string {
  let images = 0;
  const imageLine = (image: TodayImageRef) => {
    images += 1;
    return `![${(image.alt ?? '').replace(/[[\]]/g, '')}](${imageLink(image) ?? ''})`;
  };
  let prompt: string;
  if (ancestors.length > 0) {
    const chain = ancestors.reduceRight<TodayFragment>(
      (child, ancestor) => ({ ...ancestor, children: [child] }),
      fragment
    );
    prompt = serializeTodayFragments([chain], mentionText, 0, undefined, imageLine);
  } else {
    // Mentions reach the agent as conversation links.
    const marker = fragment.todo ? (fragment.todo === 'done' ? '[x] ' : '[ ] ') : '';
    const head = todayNodeMarkdownLines(
      {
        ...fragment,
        text: fragment.block ? fragment.text : marker + todayRichToPlain(fragment, mentionText),
      },
      undefined,
      imageLine
    ).join('\n');
    const children = serializeTodayFragments(
      fragment.children,
      mentionText,
      0,
      undefined,
      imageLine
    );
    prompt = children ? `${head}\n${children}` : head;
  }
  return images > 0 ? `${prompt}\n\n${TODAY_CONVERT_IMAGE_HINT}` : prompt;
}

/**
 * Every visible row a block selection acts on: the selected rows plus all
 * descendants of each selected row (deleting, moving or copying a parent takes
 * its subtree, so the highlight must show it too).
 */
export function selectionCovers(
  visible: readonly TodayNodeView[],
  ids: readonly TodayNodeId[]
): Set<TodayNodeId> {
  const selected = new Set(ids);
  const covered = new Set<TodayNodeId>();
  let subtreeDepth: number | null = null;
  for (const node of visible) {
    if (subtreeDepth !== null && node.depth > subtreeDepth) {
      covered.add(node.id);
      continue;
    }
    subtreeDepth = null;
    if (selected.has(node.id)) {
      covered.add(node.id);
      subtreeDepth = node.depth;
    }
  }
  return covered;
}

/**
 * The next `Mod+A` step of a block selection: the parent of a single selected
 * node, the lowest common ancestor of several, and the day's top-level nodes
 * once there is no ancestor left. Null when the day is already selected.
 * Behavior: specs/today-outline.md (Outline editing).
 */
export function escalateSelection(
  visible: readonly TodayNodeView[],
  ids: readonly TodayNodeId[]
): TodayNodeId[] | null {
  const byId = new Map(visible.map((node) => [node.id, node] as const));
  const roots = topLevelSelection(visible, ids);
  const dayRoots = visible.filter((node) => node.depth === 0).map((node) => node.id);
  const chain = (id: TodayNodeId) => {
    const out: TodayNodeId[] = [];
    for (let parent = byId.get(id)?.parentId ?? null; parent;) {
      out.push(parent);
      parent = byId.get(parent)?.parentId ?? null;
    }
    return out;
  };
  let common: TodayNodeId[] | null = null;
  for (const root of roots) {
    const ancestors = chain(root);
    common = common === null ? ancestors : common.filter((id) => ancestors.includes(id));
  }
  const ancestor = common?.[0];
  if (ancestor) return [ancestor];
  const all = new Set(roots);
  if (dayRoots.length === 0 || dayRoots.every((id) => all.has(id))) return null;
  return dayRoots;
}

/**
 * The next focus row when Shift+Up/Down extends a block selection. Moving away
 * from the anchor downwards skips rows a selected ancestor already covers;
 * shrinking towards the anchor and flipping past it step one row. Null at the
 * day's edge: a block selection never crosses days.
 */
export function extendFocus(
  visible: readonly TodayNodeView[],
  anchor: TodayNodeId,
  focus: TodayNodeId,
  step: -1 | 1
): TodayNodeId | null {
  const anchorIndex = visible.findIndex((node) => node.id === anchor);
  const focusIndex = visible.findIndex((node) => node.id === focus);
  if (anchorIndex < 0 || focusIndex < 0) return null;
  let next = focusIndex + step;
  if (step > 0 && focusIndex >= anchorIndex) {
    const covered = selectionCovers(visible, blockRange(visible, anchor, focus));
    while (next < visible.length && covered.has(visible[next]!.id)) next += 1;
  }
  return visible[next]?.id ?? null;
}
