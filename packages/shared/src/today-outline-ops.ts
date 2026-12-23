import { buildSessionLink, parseSessionLink } from './session-link';
import {
  parseTodayPasteText,
  TODAY_MENTION_CHAR,
  type TodayFragment,
  type TodayMention,
  type TodayMentionTarget,
  type TodayMoveTarget,
  type TodayNodeId,
  type TodayNodeView,
  type TodayOutline,
  type TodayRichText,
  type TodayTodoState,
} from './today-outline';
import { encodeTodayUserId, parseTodayDate, type TodayDate } from './today-types';
import { todayNodeMarkdownLines } from './today-markdown';
import { parseTodayMarkdown } from './today-markdown';
import {
  normalizeTodayCodeLang,
  parseTodayTable,
  serializeTodayTable,
  type TodayImageRef,
  type TodayNodeBlock,
  type TodayNodeKind,
  type TodayTable,
} from './today-rich-node';

/**
 * Shared headless operations over a Today outline (used by both CLI and MCP).
 * Traverses `outline.getAllNodes()` so GUI-folded subtrees are never omitted.
 */

export type TodayCliTodoFilter = 'open' | 'done';
export type TodayCliTodoMode = 'toggle' | 'open' | 'done' | 'clear';

export type TodayMentionDisplay = (mention: TodayMentionTarget) => string;

export type TodayMentionHydrator = (url: string) => TodayMentionTarget | null;

export type TodayNodeSummary = {
  id: TodayNodeId;
  parentId: TodayNodeId | null;
  depth: number;
  text: string;
  mentions: readonly TodayMention[];
  todo?: TodayTodoState;
  block?: TodayNodeBlock;
  image?: TodayImageRef;
  collapsed: boolean;
  childCount: number;
  descendantCount: number;
};

export type TodayReadResult = {
  nodes: TodayNodeSummary[];
  totalNodes: number;
  returnedNodes: number;
  truncated: boolean;
};

export type TodaySearchHit = TodayNodeSummary & {
  ancestors: Array<{ id: TodayNodeId; text: string }>;
};

export type TodayTimeZone = string & { readonly __todayTimeZone: unique symbol };

export type TodayDateResolution = {
  date: TodayDate;
  timeZone: TodayTimeZone;
};

const RELATIVE_RANGE_PATTERN = /^(\d+)([dw])$/i;
const FENCE_LINE_PATTERN = /^[ \t]*(`{3,}|~{3,})/;
const LINK_OR_URL_PATTERN =
  /\[(?:[^\]\\\n]|\\.)*\]\(([^)\s]+)\)|([a-zA-Z][a-zA-Z.+-]*:\/\/[^\s)\]]+)/g;

const DEFAULT_READ_DEPTH = 3;
const DEFAULT_READ_LIMIT = 200;

export function resolveTodayTimeZone(timeZone?: string): TodayTimeZone {
  const candidate = timeZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date(0));
  } catch {
    throw new Error(`Invalid IANA time zone: ${candidate}`);
  }
  return candidate as TodayTimeZone;
}

export function formatDateInTimeZone(now: Date, timeZone: TodayTimeZone): TodayDate {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  const day = parts.find((part) => part.type === 'day')?.value;
  const formatted = `${year}-${month}-${day}`;
  const parsed = parseTodayDate(formatted);
  if (!parsed) throw new Error(`Failed to format date in time zone ${timeZone}: ${formatted}`);
  return parsed;
}

export function shiftTodayDate(date: TodayDate, days: number): TodayDate {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(shifted.getUTCFullYear()).padStart(4, '0');
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}` as TodayDate;
}

export function resolveTodayDateInput(
  input?: string,
  options?: { now?: Date; timeZone?: string }
): TodayDateResolution {
  const timeZone = resolveTodayTimeZone(options?.timeZone);
  const now = options?.now ?? new Date();
  const normalized = input?.trim().toLowerCase();
  const baseToday = formatDateInTimeZone(now, timeZone);

  if (!normalized || normalized === 'today') {
    return { date: baseToday, timeZone };
  }
  if (normalized === 'yesterday') {
    return { date: shiftTodayDate(baseToday, -1), timeZone };
  }
  if (normalized === 'tomorrow') {
    return { date: shiftTodayDate(baseToday, 1), timeZone };
  }
  const exact = parseTodayDate(input!.trim());
  if (!exact) {
    throw new Error(`Invalid date "${input}". Use YYYY-MM-DD, today, yesterday, or tomorrow.`);
  }
  return { date: exact, timeZone };
}

export function resolveTodayDateRange(input: {
  last?: string;
  from?: string;
  to?: string;
  now?: Date;
  timeZone?: string;
}): { from?: TodayDate; to?: TodayDate; timeZone: TodayTimeZone } {
  const timeZone = resolveTodayTimeZone(input.timeZone);
  const now = input.now ?? new Date();
  if (input.last && (input.from || input.to)) {
    throw new Error('Pass either --last or --from/--to, not both.');
  }
  if (input.last) {
    const match = RELATIVE_RANGE_PATTERN.exec(input.last.trim());
    if (!match) {
      throw new Error(`Invalid --last duration "${input.last}". Use e.g. 7d, 30d, or 2w.`);
    }
    const count = Number.parseInt(match[1]!, 10);
    if (!Number.isFinite(count) || count <= 0) {
      throw new Error(`Invalid --last duration "${input.last}". Must be a positive count.`);
    }
    const days = match[2]!.toLowerCase() === 'w' ? count * 7 : count;
    const today = formatDateInTimeZone(now, timeZone);
    return { from: shiftTodayDate(today, -(days - 1)), to: today, timeZone };
  }
  const from = input.from ? resolveTodayDateInput(input.from, { now, timeZone }).date : undefined;
  const to = input.to ? resolveTodayDateInput(input.to, { now, timeZone }).date : undefined;
  if (from && to && from > to) {
    throw new Error(`Invalid date range: --from (${from}) is after --to (${to}).`);
  }
  return { from, to, timeZone };
}

/** Format one mention for Markdown/plain output (preserves unknown/member/session targets). */
export function formatTodayMentionMarkdown(
  mention: TodayMentionTarget,
  context: {
    workspaceId: string;
    title?: string | null;
    unavailable?: boolean;
  }
): string {
  if (mention.kind === 'session') {
    const link = buildSessionLink({ sessionId: mention.id, workspaceId: context.workspaceId });
    if (context.unavailable) {
      return `[Unavailable session](${link})`;
    }
    const label = (context.title?.trim() || mention.id).replace(/[[\]\\]/g, '\\$&');
    return `[@${label}](${link})`;
  }
  if (mention.kind === 'member') {
    const label = (context.title?.trim() || mention.id).replace(/[[\]\\]/g, '\\$&');
    return `[@${label}](lody://member/${encodeTodayUserId(mention.id)})`;
  }
  const label = (context.title?.trim() || 'Unsupported reference').replace(/[[\]\\]/g, '\\$&');
  return `[${label}](lody://mention/${encodeURIComponent(mention.kind)}/${encodeURIComponent(mention.id)})`;
}

export function renderTodayRichText(
  rich: { text: string; mentions?: readonly TodayMention[] },
  formatMention: TodayMentionDisplay
): string {
  const byStart = new Map((rich.mentions ?? []).map((mention) => [mention.start, mention]));
  let out = '';
  for (let index = 0; index < rich.text.length; index += 1) {
    const char = rich.text[index]!;
    if (char !== TODAY_MENTION_CHAR) {
      out += char;
      continue;
    }
    const mention = byStart.get(index);
    if (mention?.kind) out += formatMention(mention);
  }
  return out;
}

export function createTodayMentionHydrator(workspaceId: string): TodayMentionHydrator {
  return (rawUrl: string): TodayMentionTarget | null => {
    const session = parseSessionLink(rawUrl);
    if (session) {
      if (session.workspaceId && session.workspaceId !== workspaceId) return null;
      return { kind: 'session', id: session.tabSessionId ?? session.sessionId };
    }
    const memberMatch = /^lody:\/\/member\/([A-Za-z0-9_.~%-]+)$/u.exec(rawUrl);
    if (memberMatch) {
      try {
        const id = decodeURIComponent(memberMatch[1]!);
        if (id && encodeTodayUserId(id) === memberMatch[1]) {
          return { kind: 'member', id };
        }
      } catch {
        return null;
      }
      return null;
    }
    const genericMatch = /^lody:\/\/mention\/([A-Za-z0-9_.~%-]+)\/([A-Za-z0-9_.~%-]+)$/u.exec(
      rawUrl
    );
    if (genericMatch) {
      try {
        const kind = decodeURIComponent(genericMatch[1]!);
        const id = decodeURIComponent(genericMatch[2]!);
        if (kind && id) return { kind, id };
      } catch {
        return null;
      }
    }
    return null;
  };
}

function hydrateLineMentions(line: string, hydrate: TodayMentionHydrator): TodayRichText {
  const source = line.replaceAll(TODAY_MENTION_CHAR, '');
  let text = '';
  const mentions: TodayMention[] = [];
  let cursor = 0;
  for (const match of source.matchAll(LINK_OR_URL_PATTERN)) {
    let raw = match[0];
    const bare = match[2];
    let url = match[1] ?? bare ?? '';
    if (bare) {
      const trimmed = url.replace(/[.,;:!?'"]+$/u, '');
      raw = raw.slice(0, raw.length - (url.length - trimmed.length));
      url = trimmed;
    }
    const target = hydrate(url);
    if (!target) continue;
    text += source.slice(cursor, match.index);
    mentions.push({ start: text.length, kind: target.kind, id: target.id });
    text += TODAY_MENTION_CHAR;
    cursor = match.index + raw.length;
  }
  text += source.slice(cursor);
  return { text, mentions };
}

/**
 * Hydrate `lody://` mentions in text while leaving fenced code blocks untouched.
 * Preserves every newline inside the node.
 */
export function hydrateTodayText(input: string, hydrate: TodayMentionHydrator): TodayRichText {
  const normalized = input.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let out = '';
  const mentions: TodayMention[] = [];
  let activeFence: { char: string; length: number } | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0) out += '\n';
    const line = lines[index]!;
    const fenceMatch = FENCE_LINE_PATTERN.exec(line);
    if (fenceMatch) {
      const token = fenceMatch[1]!;
      const char = token[0]!;
      if (!activeFence) {
        activeFence = { char, length: token.length };
        out += line.replaceAll(TODAY_MENTION_CHAR, '');
        continue;
      }
      if (
        activeFence.char === char &&
        token.length >= activeFence.length &&
        line.trim() === token
      ) {
        activeFence = null;
        out += line.replaceAll(TODAY_MENTION_CHAR, '');
        continue;
      }
    }
    if (activeFence) {
      out += line.replaceAll(TODAY_MENTION_CHAR, '');
      continue;
    }
    const hydrated = hydrateLineMentions(line, hydrate);
    const offset = out.length;
    out += hydrated.text;
    for (const mention of hydrated.mentions) {
      mentions.push({ ...mention, start: offset + mention.start });
    }
  }

  return { text: out, mentions };
}

function hydrateFragments(
  fragments: readonly TodayFragment[],
  hydrate: TodayMentionHydrator
): TodayFragment[] {
  return fragments.map((fragment) => {
    if (fragment.block) {
      return { ...fragment, children: hydrateFragments(fragment.children, hydrate) };
    }
    const rich = hydrateTodayText(fragment.text, hydrate);
    return {
      ...fragment,
      text: rich.text,
      ...(rich.mentions.length > 0 ? { mentions: rich.mentions } : {}),
      children: hydrateFragments(fragment.children, hydrate),
    };
  });
}

/**
 * Serialize outline fragments to clean Markdown (2-space indent, `- ` bullets, `- [ ]`/`- [x]`).
 * Code blocks and tables are written as Markdown blocks under their bullet, and
 * images as `![alt](url)` when `imageUrl` gives them an address, or as the
 * line `imageLine` writes (.agents/docs/today-rich-nodes.md §5).
 */
export function serializeTodayOutlineMarkdown(
  fragments: readonly TodayFragment[],
  formatMention: TodayMentionDisplay,
  depth = 0,
  imageUrl?: (image: TodayImageRef) => string,
  imageLine?: (image: TodayImageRef) => string
): string {
  return fragments
    .map((fragment) => {
      const indent = '  '.repeat(depth);
      const marker = fragment.todo ? (fragment.todo === 'done' ? '[x] ' : '[ ] ') : '';
      const body = todayNodeMarkdownLines(
        {
          ...fragment,
          text: fragment.block ? fragment.text : renderTodayRichText(fragment, formatMention),
        },
        imageUrl,
        imageLine
      );
      // A block is its fenced code or table at the node's indent, without a
      // bullet, so the parser nests it under the list item above it again.
      const line = fragment.block
        ? body.map((text) => `${indent}${text}`).join('\n')
        : `${indent}- ${marker}${body.join(`\n${indent}  `)}`;
      const children = serializeTodayOutlineMarkdown(
        fragment.children,
        formatMention,
        depth + 1,
        imageUrl,
        imageLine
      );
      return children ? `${line}\n${children}` : line;
    })
    .join('\n');
}

type TreeIndex = {
  all: TodayNodeView[];
  byId: Map<TodayNodeId, TodayNodeView>;
  childrenByParent: Map<TodayNodeId | null, TodayNodeView[]>;
  descendantCount: Map<TodayNodeId, number>;
};

function buildTreeIndex(outline: TodayOutline): TreeIndex {
  const all = outline.getAllNodes();
  const byId = new Map<TodayNodeId, TodayNodeView>();
  const childrenByParent = new Map<TodayNodeId | null, TodayNodeView[]>();
  for (const node of all) {
    byId.set(node.id, node);
    const list = childrenByParent.get(node.parentId);
    if (list) list.push(node);
    else childrenByParent.set(node.parentId, [node]);
  }
  const descendantCount = new Map<TodayNodeId, number>();
  for (let index = all.length - 1; index >= 0; index -= 1) {
    const node = all[index]!;
    let total = 0;
    for (const child of childrenByParent.get(node.id) ?? []) {
      total += 1 + (descendantCount.get(child.id) ?? 0);
    }
    descendantCount.set(node.id, total);
  }
  return { all, byId, childrenByParent, descendantCount };
}

function toSummary(node: TodayNodeView, index: TreeIndex, depthOffset = 0): TodayNodeSummary {
  const children = index.childrenByParent.get(node.id) ?? [];
  return {
    id: node.id,
    parentId: node.parentId,
    depth: Math.max(0, node.depth - depthOffset),
    text: node.text,
    mentions: node.mentions,
    ...(node.todo ? { todo: node.todo } : {}),
    ...(node.block ? { block: node.block } : {}),
    ...(node.image ? { image: node.image } : {}),
    collapsed: node.collapsed,
    childCount: children.length,
    descendantCount: index.descendantCount.get(node.id) ?? 0,
  };
}

/** Summarize specific existing node IDs in one pass over `getAllNodes()`. */
export function summarizeTodayOutlineNodes(
  outline: TodayOutline,
  ids: readonly TodayNodeId[]
): TodayNodeSummary[] {
  const index = buildTreeIndex(outline);
  return ids.map((id) => {
    const node = index.byId.get(id);
    if (!node) throw new Error(`Node not found: ${id}`);
    return toSummary(node, index);
  });
}

/**
 * Bounded outline reader over `getAllNodes()`.
 * Defaults to `depth: 3, limit: 200` unless `all: true` is passed.
 */
export function readTodayOutlineNodes(
  outline: TodayOutline,
  options: {
    under?: TodayNodeId;
    depth?: number;
    limit?: number;
    all?: boolean;
  } = {}
): TodayReadResult {
  const index = buildTreeIndex(outline);
  const maxDepth = options.all ? Number.POSITIVE_INFINITY : (options.depth ?? DEFAULT_READ_DEPTH);
  const maxNodes = options.all ? Number.POSITIVE_INFINITY : (options.limit ?? DEFAULT_READ_LIMIT);

  let scopeNodes: TodayNodeView[];
  let depthOffset = 0;

  if (options.under) {
    const root = index.byId.get(options.under);
    if (!root) {
      throw new Error(`Node not found: ${options.under}`);
    }
    depthOffset = root.depth;
    scopeNodes = [];
    const collect = (node: TodayNodeView) => {
      scopeNodes.push(node);
      for (const child of index.childrenByParent.get(node.id) ?? []) collect(child);
    };
    collect(root);
  } else {
    scopeNodes = index.all;
  }

  const out: TodayNodeSummary[] = [];
  let truncated = false;
  for (const node of scopeNodes) {
    const relativeDepth = node.depth - depthOffset;
    if (relativeDepth >= maxDepth) {
      truncated = true;
      continue;
    }
    if (out.length >= maxNodes) {
      truncated = true;
      break;
    }
    out.push(toSummary(node, index, depthOffset));
  }

  return {
    nodes: out,
    totalNodes: scopeNodes.length,
    returnedNodes: out.length,
    truncated,
  };
}

/**
 * Search nodes over `getAllNodes()` by optional case-insensitive substring and/or todo filter.
 * Includes ancestor breadcrumbs for each hit.
 */
export function searchTodayOutlineNodes(
  outline: TodayOutline,
  options: {
    query?: string;
    todo?: TodayCliTodoFilter;
    limit?: number;
    formatMention?: TodayMentionDisplay;
  } = {}
): TodaySearchHit[] {
  const index = buildTreeIndex(outline);
  const needle = options.query?.trim().toLocaleLowerCase() ?? '';
  const expectedTodo: TodayTodoState | undefined =
    options.todo === 'open' ? 'todo' : options.todo === 'done' ? 'done' : undefined;
  const maxHits = options.limit ?? 50;
  const render = options.formatMention
    ? (node: TodayNodeView) => renderTodayRichText(node, options.formatMention!)
    : (node: TodayNodeView) => node.text;

  const hits: TodaySearchHit[] = [];
  for (const node of index.all) {
    if (hits.length >= maxHits) break;
    if (expectedTodo !== undefined && node.todo !== expectedTodo) continue;
    if (needle) {
      const rendered = render(node).toLocaleLowerCase();
      if (!rendered.includes(needle)) continue;
    }
    const ancestors: Array<{ id: TodayNodeId; text: string }> = [];
    let parentId = node.parentId;
    while (parentId) {
      const parent = index.byId.get(parentId);
      if (!parent) break;
      ancestors.unshift({ id: parent.id, text: render(parent) });
      parentId = parent.parentId;
    }
    hits.push({ ...toSummary(node, index), ancestors });
  }
  return hits;
}

function resolveInsertionTarget(
  outline: TodayOutline,
  options: {
    under?: TodayNodeId | 'root';
    top?: boolean;
    before?: TodayNodeId;
    after?: TodayNodeId;
    exclude?: ReadonlySet<TodayNodeId>;
  }
): TodayMoveTarget {
  const positionFlags = [options.top, options.before, options.after].filter(Boolean).length;
  if (positionFlags > 1) {
    throw new Error('Specify at most one of --top, --before, or --after.');
  }

  const requestedParentId =
    options.under === undefined ? undefined : options.under === 'root' ? null : options.under;
  const exclude = options.exclude;
  const filteredSiblings = (parentId: TodayNodeId | null) =>
    exclude
      ? outline.childIds(parentId).filter((sibling) => !exclude.has(sibling))
      : outline.childIds(parentId);

  if (options.before || options.after) {
    const anchorId = (options.before ?? options.after)!;
    const anchor = outline.getNode(anchorId);
    if (!anchor) throw new Error(`Anchor node not found: ${anchorId}`);
    if (requestedParentId !== undefined && anchor.parentId !== requestedParentId) {
      throw new Error(`Anchor node ${anchorId} is not under the requested parent.`);
    }
    if (exclude?.has(anchorId)) {
      throw new Error(`Cannot move node ${anchorId} relative to itself.`);
    }
    const siblings = filteredSiblings(anchor.parentId);
    const anchorIndex = siblings.indexOf(anchorId);
    if (anchorIndex < 0) throw new Error(`Anchor node not found: ${anchorId}`);
    return {
      parentId: anchor.parentId,
      index: options.before ? anchorIndex : anchorIndex + 1,
    };
  }

  const parentId = requestedParentId ?? null;
  if (parentId !== null && !outline.getNode(parentId)) {
    throw new Error(`Parent node not found: ${parentId}`);
  }
  const siblings = filteredSiblings(parentId);
  return {
    parentId,
    index: options.top ? 0 : siblings.length,
  };
}

/** A GFM table's text parsed for a table node; anything else is refused. */
function requireTodayTable(text: string): TodayTable {
  const table = parseTodayTable(text);
  if (!table) {
    throw new Error(
      'Text for a table node must be a GFM table: a header row, a delimiter row such as | --- | --- |, then body rows.'
    );
  }
  return table;
}

/** A code node's stored form: the code verbatim, without mention characters. */
function codeContent(
  text: string,
  lang: string | undefined
): { text: string; block: TodayNodeBlock } {
  const plain = text.replace(/\r\n?/g, '\n').replaceAll(TODAY_MENTION_CHAR, '');
  return { text: plain, block: { kind: 'code', lang: normalizeTodayCodeLang(lang) } };
}

/** The single node an edit's Markdown describes: one fragment without children. */
function singleMarkdownFragment(text: string): TodayFragment {
  const parsed = parseTodayMarkdown(text);
  if (parsed.length !== 1 || parsed[0]!.children.length > 0) {
    throw new Error(
      `Markdown for an edit must describe exactly one node without children (got ${parsed.length} top-level node(s)); use add for a subtree.`
    );
  }
  return parsed[0]!;
}

/**
 * Add one node (default, preserving newlines) or an indented Markdown outline (`outline: true`).
 * Returns the newly created root node IDs.
 */
export function addTodayOutlineNodes(
  outline: TodayOutline,
  input: {
    text: string;
    workspaceId: string;
    under?: TodayNodeId;
    top?: boolean;
    before?: TodayNodeId;
    after?: TodayNodeId;
    todo?: boolean;
    outline?: boolean;
    /** Parse `text` as Markdown (headings, lists, code fences, GFM tables) into a subtree. */
    markdown?: boolean;
    kind?: TodayNodeKind;
    lang?: string;
  }
): TodayNodeId[] {
  const hydrate = createTodayMentionHydrator(input.workspaceId);
  const target = resolveInsertionTarget(outline, input);
  let fragments: TodayFragment[];
  const modes = [input.outline, input.markdown, input.kind && input.kind !== 'text'].filter(
    Boolean
  ).length;
  if (modes > 1) throw new Error('Pass at most one of outline, markdown, or a non-text kind.');
  if (input.lang !== undefined && input.kind !== 'code') {
    throw new Error('lang applies only to kind "code".');
  }

  if (input.kind === 'code') {
    fragments = [{ ...codeContent(input.text, input.lang), children: [] }];
  } else if (input.kind === 'table') {
    const table = requireTodayTable(input.text);
    fragments = [{ text: serializeTodayTable(table), block: { kind: 'table' }, children: [] }];
  } else if (input.markdown) {
    const parsed = parseTodayMarkdown(input.text);
    if (parsed.length === 0) {
      throw new Error('Input Markdown is empty.');
    }
    fragments = hydrateFragments(parsed, hydrate);
    if (input.todo) {
      fragments = fragments.map((fragment) =>
        fragment.todo || fragment.block ? fragment : { ...fragment, todo: 'todo' }
      );
    }
  } else if (input.outline) {
    const parsed = parseTodayPasteText(input.text);
    if (parsed.length === 0) {
      throw new Error('Input outline is empty.');
    }
    fragments = hydrateFragments(parsed, hydrate);
    if (input.todo) {
      fragments = fragments.map((fragment) =>
        fragment.todo ? fragment : { ...fragment, todo: 'todo' }
      );
    }
  } else {
    const rich = hydrateTodayText(input.text, hydrate);
    fragments = [
      {
        text: rich.text,
        ...(rich.mentions.length > 0 ? { mentions: rich.mentions } : {}),
        ...(input.todo ? { todo: 'todo' } : {}),
        children: [],
      },
    ];
  }

  return outline.insertFragments(target, fragments);
}

function mentionMultiset(mentions: readonly TodayMention[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const mention of mentions) {
    if (!mention.kind) continue;
    const key = `${mention.kind}:${mention.id}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Edit one existing node's text (preserving newlines, children, todo and fold).
 * Protects against accidentally dropping existing mention marks unless `allowDropMentions` is true.
 */
export function editTodayOutlineNode(
  outline: TodayOutline,
  input: {
    id: TodayNodeId;
    text: string;
    workspaceId: string;
    expectText?: string;
    formatMentionForExpect?: TodayMentionDisplay;
    allowDropMentions?: boolean;
    /** Parse `text` as Markdown describing this one node (a fence makes it a code node). */
    markdown?: boolean;
    /** Change the node's form; omitted keeps it. A table node's text is a whole GFM table. */
    kind?: TodayNodeKind;
    lang?: string;
  }
): TodayNodeView {
  const existing = outline.getNode(input.id);
  if (!existing) throw new Error(`Node not found: ${input.id}`);

  if (input.expectText !== undefined) {
    const currentRendered = input.formatMentionForExpect
      ? renderTodayRichText(existing, input.formatMentionForExpect)
      : existing.text;
    if (currentRendered !== input.expectText && existing.text !== input.expectText) {
      throw new Error(
        `Node ${input.id} changed since it was read (expected text mismatch). Re-read before editing.`
      );
    }
  }

  const hydrate = createTodayMentionHydrator(input.workspaceId);
  if (input.markdown && input.kind !== undefined) {
    throw new Error('Pass either markdown or kind, not both.');
  }
  let nextBlock: TodayNodeBlock | undefined;
  let nextRich: TodayRichText;
  if (input.markdown) {
    const fragment = singleMarkdownFragment(input.text);
    nextBlock = fragment.block;
    nextRich = nextBlock
      ? { text: fragment.text, mentions: [] }
      : hydrateTodayText(fragment.text, hydrate);
  } else {
    const kind = input.kind ?? existing.block?.kind ?? 'text';
    if (input.lang !== undefined && kind !== 'code') {
      throw new Error('lang applies only to kind "code".');
    }
    if (kind === 'table') {
      nextBlock = { kind: 'table' };
      nextRich = { text: input.text, mentions: [] };
    } else if (kind === 'code') {
      const lang =
        input.lang ?? (existing.block?.kind === 'code' ? existing.block.lang : undefined);
      const content = codeContent(input.text, lang);
      nextBlock = content.block;
      nextRich = { text: content.text, mentions: [] };
    } else {
      nextRich = hydrateTodayText(input.text, hydrate);
    }
  }

  if (!input.allowDropMentions && existing.mentions.length > 0) {
    const beforeCounts = mentionMultiset(existing.mentions);
    const afterCounts = mentionMultiset(nextRich.mentions);
    const missing: string[] = [];
    for (const [key, count] of beforeCounts) {
      if ((afterCounts.get(key) ?? 0) < count) missing.push(key);
    }
    if (missing.length > 0) {
      throw new Error(
        `Edit would drop existing mention(s): ${missing.join(', ')}. Include their lody:// link(s) or pass --allow-drop-mentions.`
      );
    }
  }

  if (nextBlock?.kind === 'table') {
    const table = requireTodayTable(nextRich.text);
    if (existing.block?.kind === 'table') {
      outline.editTable(input.id, { type: 'replace', table });
    } else {
      // The structure is built from the projection when the node becomes a table.
      if (!outline.replaceText(input.id, { text: serializeTodayTable(table), mentions: [] })) {
        throw new Error(`Node not found: ${input.id}`);
      }
      outline.setBlock(input.id, nextBlock);
    }
    return outline.getNode(input.id)!;
  }

  outline.setBlock(input.id, nextBlock);
  const written =
    nextBlock && existing.mentions.length === 0
      ? outline.updatePlainText(input.id, nextRich.text)
      : outline.replaceText(input.id, nextRich);
  if (!written) {
    throw new Error(`Node not found: ${input.id}`);
  }
  return outline.getNode(input.id)!;
}

/** Set one cell of a table node (row 0 is the header). */
export function setTodayOutlineTableCell(
  outline: TodayOutline,
  input: { id: TodayNodeId; row: number; col: number; text: string }
): { node: TodayNodeView; changed: boolean } {
  const existing = outline.getNode(input.id);
  if (!existing) throw new Error(`Node not found: ${input.id}`);
  if (existing.block?.kind !== 'table') throw new Error(`Node ${input.id} is not a table.`);
  const table = parseTodayTable(existing.text);
  const height = (table?.rows.length ?? 0) + 1;
  const width = table?.header.length ?? 0;
  if (!Number.isInteger(input.row) || input.row < 0 || input.row >= height) {
    throw new Error(`row must be an integer from 0 (header) to ${height - 1}.`);
  }
  if (!Number.isInteger(input.col) || input.col < 0 || input.col >= width) {
    throw new Error(`col must be an integer from 0 to ${width - 1}.`);
  }
  const changed = outline.editTable(input.id, {
    type: 'cell',
    row: input.row,
    col: input.col,
    value: input.text.replace(/\r\n?/g, '\n'),
  });
  return { node: outline.getNode(input.id)!, changed };
}

/** Attach, replace or (with `undefined`) remove a node's image. */
export function setTodayOutlineImage(
  outline: TodayOutline,
  id: TodayNodeId,
  image: TodayImageRef | undefined
): { node: TodayNodeView; changed: boolean } {
  if (!outline.getNode(id)) throw new Error(`Node not found: ${id}`);
  const changed = outline.setImage(id, image);
  return { node: outline.getNode(id)!, changed };
}

export function updateTodayOutlineTodos(
  outline: TodayOutline,
  ids: readonly TodayNodeId[],
  mode: TodayCliTodoMode
): TodayNodeView[] {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) throw new Error('At least one node ID is required.');
  for (const id of uniqueIds) {
    if (!outline.getNode(id)) throw new Error(`Node not found: ${id}`);
  }
  if (mode === 'toggle') {
    for (const id of uniqueIds) {
      const node = outline.getNode(id)!;
      const next: TodayTodoState = node.todo === 'todo' ? 'done' : 'todo';
      outline.setTodo([id], next);
    }
  } else {
    const state: TodayTodoState | undefined =
      mode === 'open' ? 'todo' : mode === 'done' ? 'done' : undefined;
    outline.setTodo(uniqueIds, state);
  }
  return uniqueIds.map((id) => outline.getNode(id)!);
}

/**
 * Drop nodes whose ancestor is also selected, preserving document order.
 * Shared by headless outline ops and the interactive block-selection editor.
 */
export function topLevelTodaySelection(
  nodes: readonly TodayNodeView[],
  ids: readonly TodayNodeId[]
): TodayNodeId[] {
  const selected = new Set(ids);
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  return nodes
    .filter((node) => selected.has(node.id))
    .filter((node) => {
      for (let parent = node.parentId; parent; parent = byId.get(parent)?.parentId ?? null) {
        if (selected.has(parent)) return false;
      }
      return true;
    })
    .map((node) => node.id);
}

export function moveTodayOutlineNodesWithinPage(
  outline: TodayOutline,
  ids: readonly TodayNodeId[],
  options: {
    under?: TodayNodeId | 'root';
    before?: TodayNodeId;
    after?: TodayNodeId;
  }
): TodayNodeId[] {
  const index = buildTreeIndex(outline);
  for (const id of ids) {
    if (!index.byId.has(id)) throw new Error(`Node not found: ${id}`);
  }
  const ordered = topLevelTodaySelection(index.all, ids);
  if (ordered.length === 0) throw new Error('At least one node ID is required.');

  const target = resolveInsertionTarget(outline, {
    ...options,
    exclude: new Set(ordered),
  });

  if (!outline.moveTo(ordered, target)) {
    throw new Error('Invalid move target (cannot move a node inside itself or its descendant).');
  }
  return ordered;
}

/**
 * Remove one or more nodes from a Today page.
 * Checks `getAllNodes()` (including folded subtrees) so non-empty subtrees require `recursive: true`.
 * Already-absent IDs are ignored idempotently when at least one ID is provided.
 */
export function removeTodayOutlineNodes(
  outline: TodayOutline,
  ids: readonly TodayNodeId[],
  options: { recursive?: boolean } = {}
): { removed: TodayNodeId[]; alreadyMissing: TodayNodeId[] } {
  const uniqueIds = [...new Set(ids)];
  if (uniqueIds.length === 0) throw new Error('At least one node ID is required.');

  const index = buildTreeIndex(outline);
  const existing: TodayNodeId[] = [];
  const alreadyMissing: TodayNodeId[] = [];
  for (const id of uniqueIds) {
    if (index.byId.has(id)) existing.push(id);
    else alreadyMissing.push(id);
  }
  if (existing.length === 0) {
    return { removed: [], alreadyMissing };
  }

  const topLevel = topLevelTodaySelection(index.all, existing);
  if (!options.recursive) {
    const withChildren = topLevel.filter((id) => (index.childrenByParent.get(id)?.length ?? 0) > 0);
    if (withChildren.length > 0) {
      throw new Error(
        `Refusing to delete node(s) with children without -r/--recursive: ${withChildren.join(', ')}`
      );
    }
  }

  outline.deleteNodes(topLevel);
  return { removed: topLevel, alreadyMissing };
}
