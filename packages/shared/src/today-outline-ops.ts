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
import {
  buildTodayLink,
  encodeTodayUserId,
  parseTodayDate,
  type TodayDate,
} from './today-types';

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

export type TodayDateResolution = {
  date: TodayDate;
  timeZone: string;
};

const RELATIVE_RANGE_PATTERN = /^(\d+)([dw])$/i;
const FENCE_LINE_PATTERN = /^[ \t]*(`{3,}|~{3,})/;
const LINK_OR_URL_PATTERN =
  /\[(?:[^\]\\\n]|\\.)*\]\(([^)\s]+)\)|([a-zA-Z][a-zA-Z.+-]*:\/\/[^\s)\]]+)/g;

const DEFAULT_READ_DEPTH = 3;
const DEFAULT_READ_LIMIT = 200;

/** Resolve an IANA time zone (or the host's local time zone) and validate it. */
export function resolveTodayTimeZone(timeZone?: string): string {
  const candidate = timeZone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date(0));
  } catch {
    throw new Error(`Invalid IANA time zone: ${candidate}`);
  }
  return candidate;
}

/** Calendar date in `timeZone` as `YYYY-MM-DD`. */
export function formatDateInTimeZone(now: Date, timeZone: string): TodayDate {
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

/** Shift a calendar `YYYY-MM-DD` by `days` (positive or negative). */
export function shiftTodayDate(date: TodayDate, days: number): TodayDate {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(year, month - 1, day + days));
  const y = String(shifted.getUTCFullYear()).padStart(4, '0');
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}` as TodayDate;
}

/** Resolve `today`, `yesterday`, `tomorrow`, or `YYYY-MM-DD` in the chosen IANA time zone. */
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
    throw new Error(
      `Invalid date "${input}". Use YYYY-MM-DD, today, yesterday, or tomorrow.`
    );
  }
  return { date: exact, timeZone };
}

/** Resolve `--last <Nd|Nw>` or `--from` / `--to` into an inclusive date window. */
export function resolveTodayDateRange(input: {
  last?: string;
  from?: string;
  to?: string;
  now?: Date;
  timeZone?: string;
}): { from?: TodayDate; to?: TodayDate; timeZone: string } {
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

/** Render node text with every mention replaced via `formatMention`. */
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

/** Create the standard Today mention hydrator scoped to one workspace. */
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
      if (activeFence.char === char && token.length >= activeFence.length && line.trim() === token) {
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
    const rich = hydrateTodayText(fragment.text, hydrate);
    return {
      ...fragment,
      text: rich.text,
      ...(rich.mentions.length > 0 ? { mentions: rich.mentions } : {}),
      children: hydrateFragments(fragment.children, hydrate),
    };
  });
}

/** Build full tree fragments from `getAllNodes()` (includes folded subtrees). */
export function extractAllTodayFragments(outline: TodayOutline): TodayFragment[] {
  const all = outline.getAllNodes();
  const byParent = new Map<TodayNodeId | null, TodayNodeView[]>();
  for (const node of all) {
    const list = byParent.get(node.parentId);
    if (list) list.push(node);
    else byParent.set(node.parentId, [node]);
  }
  const build = (parentId: TodayNodeId | null): TodayFragment[] =>
    (byParent.get(parentId) ?? []).map((node) => ({
      text: node.text,
      ...(node.mentions.length > 0 ? { mentions: [...node.mentions] } : {}),
      ...(node.collapsed ? { collapsed: true } : {}),
      ...(node.todo ? { todo: node.todo } : {}),
      children: build(node.id),
    }));
  return build(null);
}

/** Serialize outline fragments to clean Markdown (2-space indent, `- ` bullets, `- [ ]`/`- [x]`). */
export function serializeTodayOutlineMarkdown(
  fragments: readonly TodayFragment[],
  formatMention: TodayMentionDisplay,
  depth = 0
): string {
  return fragments
    .map((fragment) => {
      const label = renderTodayRichText(fragment, formatMention);
      const indent = '  '.repeat(depth);
      const marker = fragment.todo ? (fragment.todo === 'done' ? '[x] ' : '[ ] ') : '';
      const line = `${indent}- ${marker}${label.replace(/\n/g, `\n${indent}  `)}`;
      const children = serializeTodayOutlineMarkdown(fragment.children, formatMention, depth + 1);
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
  // Reverse document order guarantees children are counted before parents.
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
    collapsed: node.collapsed,
    childCount: children.length,
    descendantCount: index.descendantCount.get(node.id) ?? 0,
  };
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
    under?: TodayNodeId;
    top?: boolean;
    before?: TodayNodeId;
    after?: TodayNodeId;
  }
): TodayMoveTarget {
  const positionFlags = [options.top, options.before, options.after].filter(Boolean).length;
  if (positionFlags > 1) {
    throw new Error('Specify at most one of --top, --before, or --after.');
  }

  if (options.before || options.after) {
    const anchorId = (options.before ?? options.after)!;
    const anchor = outline.getNode(anchorId);
    if (!anchor) throw new Error(`Anchor node not found: ${anchorId}`);
    if (options.under && anchor.parentId !== options.under) {
      throw new Error(`Anchor node ${anchorId} is not a direct child of ${options.under}.`);
    }
    const siblings = outline.childIds(anchor.parentId);
    const anchorIndex = siblings.indexOf(anchorId);
    if (anchorIndex < 0) throw new Error(`Anchor node not found: ${anchorId}`);
    return {
      parentId: anchor.parentId,
      index: options.before ? anchorIndex : anchorIndex + 1,
    };
  }

  const parentId = options.under ?? null;
  if (parentId !== null && !outline.getNode(parentId)) {
    throw new Error(`Parent node not found: ${parentId}`);
  }
  const siblings = outline.childIds(parentId);
  return {
    parentId,
    index: options.top ? 0 : siblings.length,
  };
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
  }
): TodayNodeId[] {
  const hydrate = createTodayMentionHydrator(input.workspaceId);
  const target = resolveInsertionTarget(outline, input);
  let fragments: TodayFragment[];

  if (input.outline) {
    const parsed = parseTodayPasteText(input.text);
    if (parsed.length === 0) {
      throw new Error('Input outline is empty.');
    }
    fragments = hydrateFragments(parsed, hydrate);
    if (input.todo) {
      fragments = fragments.map((fragment) => (fragment.todo ? fragment : { ...fragment, todo: 'todo' }));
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
  const nextRich = hydrateTodayText(input.text, hydrate);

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

  if (!outline.replaceText(input.id, nextRich)) {
    throw new Error(`Node not found: ${input.id}`);
  }
  return outline.getNode(input.id)!;
}

/** Set or toggle todo state for one or more nodes on one page. */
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
 * Filter a selection to top-most roots in document order so moving `[parent, child]`
 * never duplicates or corrupts children.
 */
function topLevelUniqueInOrder(outline: TodayOutline, ids: readonly TodayNodeId[]): TodayNodeId[] {
  const index = buildTreeIndex(outline);
  const wanted = new Set<TodayNodeId>();
  for (const id of ids) {
    if (!index.byId.has(id)) throw new Error(`Node not found: ${id}`);
    wanted.add(id);
  }
  const hasWantedAncestor = (id: TodayNodeId): boolean => {
    let parentId = index.byId.get(id)?.parentId ?? null;
    while (parentId) {
      if (wanted.has(parentId)) return true;
      parentId = index.byId.get(parentId)?.parentId ?? null;
    }
    return false;
  };
  return index.all.filter((node) => wanted.has(node.id) && !hasWantedAncestor(node.id)).map((n) => n.id);
}

/** Move one or more nodes within the same Today page (preserves TreeIDs). */
export function moveTodayOutlineNodesWithinPage(
  outline: TodayOutline,
  ids: readonly TodayNodeId[],
  options: {
    under?: TodayNodeId | 'root';
    before?: TodayNodeId;
    after?: TodayNodeId;
  }
): TodayNodeId[] {
  const ordered = topLevelUniqueInOrder(outline, ids);
  if (ordered.length === 0) throw new Error('At least one node ID is required.');

  const parentId = options.under === 'root' ? null : (options.under ?? null);
  let target: TodayMoveTarget;

  if (options.before || options.after) {
    const anchorId = (options.before ?? options.after)!;
    const anchor = outline.getNode(anchorId);
    if (!anchor) throw new Error(`Anchor node not found: ${anchorId}`);
    if (options.under !== undefined && anchor.parentId !== parentId) {
      throw new Error(`Anchor node ${anchorId} is not under the requested parent.`);
    }
    const moving = new Set(ordered);
    if (moving.has(anchorId)) {
      throw new Error(`Cannot move node ${anchorId} relative to itself.`);
    }
    const siblings = outline.childIds(anchor.parentId).filter((sibling) => !moving.has(sibling));
    const anchorIndex = siblings.indexOf(anchorId);
    target = {
      parentId: anchor.parentId,
      index: options.before ? anchorIndex : anchorIndex + 1,
    };
  } else {
    if (parentId !== null && !outline.getNode(parentId)) {
      throw new Error(`Parent node not found: ${parentId}`);
    }
    const moving = new Set(ordered);
    const siblings = outline.childIds(parentId).filter((sibling) => !moving.has(sibling));
    target = { parentId, index: siblings.length };
  }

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

  const topLevel = topLevelUniqueInOrder(outline, existing);
  if (!options.recursive) {
    const withChildren = topLevel.filter(
      (id) => (index.childrenByParent.get(id)?.length ?? 0) > 0
    );
    if (withChildren.length > 0) {
      throw new Error(
        `Refusing to delete node(s) with children without -r/--recursive: ${withChildren.join(', ')}`
      );
    }
  }

  outline.deleteNodes(topLevel);
  return { removed: topLevel, alreadyMissing };
}

/** Build the canonical node or day deep link for CLI/MCP outputs. */
export function buildTodayNodeLink(
  workspaceId: string,
  userId: string,
  date: TodayDate,
  nodeId?: TodayNodeId
): string {
  return buildTodayLink(workspaceId, userId, date, nodeId);
}
