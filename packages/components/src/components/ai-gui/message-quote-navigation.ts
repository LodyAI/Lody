import {
  sanitizeMessageTextSpans,
  type MessageContent,
  type MessageTextSpan,
  type SessionHistory,
} from '@lody/shared';
import type { ConversationRange, ConversationView } from '@/lib/conversation-view';
import type { QuoteSource } from '@/lib/quote-source';
import { getTextSearchBlockId } from '@/lib/session-chat-search';
import { MARKDOWN_DOM } from './markdown-selection-copy';
import { extractMarkdownPlainText } from './message-quote-markdown';
import type { QuoteSourceNavigationRequest } from './quote-source-context';
import { isTextPiece, locateQuoteSource, type QuotePiece } from './quote-draft-highlight';

export type QuoteSourceCandidate = {
  id: string;
  turnIndex: number;
  role: string;
  items: readonly MessageContent[];
};

export type QuoteSourceMatch = {
  messageId: string;
  turnIndex: number;
  itemIndices: number[];
  blockId: string;
};

export function normalizeQuoteMatchText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

function userSearchableTexts(
  text: string,
  spans: readonly MessageTextSpan[] | undefined
): { rawWithoutQuotes: string; displayWithoutQuotes: string } {
  const valid = sanitizeMessageTextSpans(text, spans);
  if (!valid?.length) {
    return { rawWithoutQuotes: text, displayWithoutQuotes: text };
  }
  let raw = '';
  let display = '';
  let cursor = 0;
  for (const span of valid) {
    const gap = text.slice(cursor, span.start);
    raw += gap;
    display += gap;
    if (span.kind === 'message_quote') {
      raw += ' ';
      display += ' ';
    } else {
      raw += text.slice(span.start, span.end);
      display += span.label.replace(/^\u2007?\[(.*)\]\u2007?$/, '$1');
    }
    cursor = span.end;
  }
  const tail = text.slice(cursor);
  return { rawWithoutQuotes: raw + tail, displayWithoutQuotes: display + tail };
}

function textMatchesQuery(
  haystack: string,
  normalizedRaw: string,
  normalizedPlain: string,
  isMarkdown: boolean
): boolean {
  const normalizedHaystack = normalizeQuoteMatchText(haystack);
  if (!normalizedHaystack) return false;
  if (normalizedRaw && normalizedHaystack.includes(normalizedRaw)) return true;
  if (normalizedPlain && normalizedHaystack.includes(normalizedPlain)) return true;
  if (isMarkdown && normalizedPlain) {
    const plainHaystack = normalizeQuoteMatchText(extractMarkdownPlainText(haystack));
    if (plainHaystack && plainHaystack.includes(normalizedPlain)) return true;
  }
  return false;
}

export function findQuoteSourceInMessages(
  messages: readonly QuoteSourceCandidate[],
  snapshot: string,
  beforeMessageId?: string
): QuoteSourceMatch | null {
  const normalizedRaw = normalizeQuoteMatchText(snapshot);
  const normalizedPlain = normalizeQuoteMatchText(extractMarkdownPlainText(snapshot));
  if (!normalizedRaw && !normalizedPlain) return null;

  let endIndex = messages.length;
  if (beforeMessageId) {
    const foundIndex = messages.findIndex((candidate) => candidate.id === beforeMessageId);
    if (foundIndex >= 0) endIndex = foundIndex;
  }

  for (let index = endIndex - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (!candidate || (candidate.role !== 'assistant' && candidate.role !== 'user')) continue;
    const isAssistant = candidate.role === 'assistant';
    const textEntries: Array<{
      itemIndex: number;
      raw: string;
      display?: string;
    }> = [];

    candidate.items.forEach((item, itemIndex) => {
      if (item.type !== 'text' || !item.text?.trim()) return;
      if (isAssistant) {
        textEntries.push({ itemIndex, raw: item.text });
      } else {
        const { rawWithoutQuotes, displayWithoutQuotes } = userSearchableTexts(
          item.text,
          (item as { spans?: MessageTextSpan[] }).spans
        );
        textEntries.push({ itemIndex, raw: rawWithoutQuotes, display: displayWithoutQuotes });
      }
    });

    if (textEntries.length === 0) continue;

    for (let entryIndex = textEntries.length - 1; entryIndex >= 0; entryIndex -= 1) {
      const entry = textEntries[entryIndex]!;
      if (
        textMatchesQuery(entry.raw, normalizedRaw, normalizedPlain, isAssistant) ||
        (entry.display && textMatchesQuery(entry.display, normalizedRaw, normalizedPlain, false))
      ) {
        return {
          messageId: candidate.id,
          turnIndex: candidate.turnIndex,
          itemIndices: [entry.itemIndex],
          blockId: getTextSearchBlockId(candidate.id, entry.itemIndex),
        };
      }
    }

    if (textEntries.length > 1) {
      for (let length = 2; length <= textEntries.length; length += 1) {
        for (let start = textEntries.length - length; start >= 0; start -= 1) {
          const slice = textEntries.slice(start, start + length);
          const joinedRaw = slice.map((entry) => entry.raw).join('\n\n');
          const joinedDisplay = isAssistant
            ? undefined
            : slice.map((entry) => entry.display ?? entry.raw).join('\n\n');
          if (
            textMatchesQuery(joinedRaw, normalizedRaw, normalizedPlain, isAssistant) ||
            (joinedDisplay &&
              textMatchesQuery(joinedDisplay, normalizedRaw, normalizedPlain, false))
          ) {
            const itemIndices = slice.map((entry) => entry.itemIndex);
            return {
              messageId: candidate.id,
              turnIndex: candidate.turnIndex,
              itemIndices,
              blockId: getTextSearchBlockId(candidate.id, itemIndices[0]!),
            };
          }
        }
      }
    }
  }

  return null;
}

/** The recorded origin, as long as its message still holds text there. */
function matchQuoteOrigin(
  messages: readonly QuoteSourceCandidate[],
  { messageId, passages }: QuoteSource
): QuoteSourceMatch | null {
  const message = messages.find((candidate) => candidate.id === messageId);
  const itemIndices = passages.map((passage) => passage.itemIndex);
  if (!message || itemIndices.some((index) => message.items[index]?.type !== 'text')) return null;
  return {
    messageId,
    turnIndex: message.turnIndex,
    itemIndices,
    blockId: getTextSearchBlockId(messageId, itemIndices[0]!),
  };
}

/** Prefer where the passage was quoted; search for its text when that is unknown or gone. */
export function findQuoteSource(
  messages: readonly QuoteSourceCandidate[],
  { snapshot, source, fromMessageId }: QuoteSourceNavigationRequest
): QuoteSourceMatch | null {
  return (
    (source && matchQuoteOrigin(messages, source)) ??
    findQuoteSourceInMessages(messages, snapshot, fromMessageId)
  );
}

export type QuoteSourceResolution =
  | { status: 'found'; match: QuoteSourceMatch; turn: SessionHistory; lease?: ConversationRange }
  | { status: 'not-found' }
  | { status: 'cancelled' };

const QUOTE_SOURCE_SCAN_BATCH = 40;

function toQuoteSourceCandidate(turn: SessionHistory, turnIndex: number): QuoteSourceCandidate {
  return {
    id: turn.id,
    turnIndex,
    role: turn.role,
    items: Array.isArray(turn.items) ? (turn.items as readonly MessageContent[]) : [],
  };
}

/** Load one turn and keep it loaded while its match is shown. */
async function hydrateQuoteTurn(
  view: ConversationView,
  target: { messageId: string; hintIndex: number; isCancelled: () => boolean },
  findMatch: (candidate: QuoteSourceCandidate) => QuoteSourceMatch | null
): Promise<QuoteSourceResolution> {
  const liveIndex = view.indexOf(target.messageId);
  const targetIndex = liveIndex >= 0 ? liveIndex : target.hintIndex;
  const floor = Math.max(0, Math.min(view.loadedFrom ?? 0, view.turnCount));
  const lease = view.acquireRange(
    Math.max(floor, targetIndex - 1),
    Math.min(view.turnCount, targetIndex + 2)
  );
  const giveUp = (status: 'not-found' | 'cancelled'): QuoteSourceResolution => {
    lease.release();
    return { status };
  };
  try {
    await lease.ready;
  } catch {
    return giveUp('not-found');
  }
  if (target.isCancelled()) return giveUp('cancelled');
  const finalIndex = view.indexOf(target.messageId);
  const index = finalIndex >= 0 ? finalIndex : targetIndex;
  const turn = view.turn(index);
  const match = turn && findMatch(toQuoteSourceCandidate(turn, index));
  return match ? { status: 'found', match, turn, lease } : giveUp('not-found');
}

/** Read the recorded message, loading it when needed. */
function resolveQuoteOrigin(
  view: ConversationView,
  source: QuoteSource,
  isCancelled: () => boolean
): QuoteSourceResolution | Promise<QuoteSourceResolution> {
  const { messageId } = source;
  const findMatch = (candidate: QuoteSourceCandidate) => matchQuoteOrigin([candidate], source);
  const index = view.indexOf(messageId);
  const turn = index >= 0 ? view.turn(index) : undefined;
  if (turn) {
    const match = findMatch(toQuoteSourceCandidate(turn, index));
    return match ? { status: 'found', match, turn } : { status: 'not-found' };
  }
  if (index < 0 && !view.jumpToAnchor && !view.acquireDirectory) return { status: 'not-found' };
  return (async (): Promise<QuoteSourceResolution> => {
    let resolvedIndex = index;
    if (resolvedIndex < 0 && view.jumpToAnchor) {
      try {
        const jumped = await view.jumpToAnchor(messageId);
        if (isCancelled()) return { status: 'cancelled' };
        if (jumped) resolvedIndex = view.indexOf(messageId);
      } catch {
        if (isCancelled()) return { status: 'cancelled' };
      }
    }
    const directory =
      resolvedIndex < 0 && view.acquireDirectory ? view.acquireDirectory(messageId) : undefined;
    try {
      await directory?.ready;
      if (isCancelled()) return { status: 'cancelled' };
      const hintIndex = view.indexOf(messageId);
      if (hintIndex < 0) return { status: 'not-found' };
      return await hydrateQuoteTurn(view, { messageId, hintIndex, isCancelled }, findMatch);
    } catch {
      return { status: isCancelled() ? 'cancelled' : 'not-found' };
    } finally {
      directory?.release();
    }
  })();
}

/** `findQuoteSource` over a whole conversation, loading history as needed. */
export function resolveQuoteSource(
  view: ConversationView,
  { snapshot, source, fromMessageId }: QuoteSourceNavigationRequest,
  isCancelled: () => boolean = () => false
): QuoteSourceResolution | Promise<QuoteSourceResolution> {
  const orSearch = (origin: QuoteSourceResolution) =>
    origin.status === 'not-found'
      ? resolveQuoteSourceFromView(view, snapshot, { fromMessageId, isCancelled })
      : origin;
  const origin = source
    ? resolveQuoteOrigin(view, source, isCancelled)
    : { status: 'not-found' as const };
  return 'then' in origin ? origin.then(orSearch) : orSearch(origin);
}

/** Search for the text backwards from `fromMessageId`, in bounded batches. */
export function resolveQuoteSourceFromView(
  view: ConversationView,
  snapshot: string,
  options?: {
    fromMessageId?: string;
    isCancelled?: () => boolean;
    batchSize?: number;
  }
): QuoteSourceResolution | Promise<QuoteSourceResolution> {
  if (view.turnCount <= 0) return { status: 'not-found' };
  const fromMessageId = options?.fromMessageId;
  const isCancelled = options?.isCancelled ?? (() => false);
  const batchSize = Math.max(1, options?.batchSize ?? QUOTE_SOURCE_SCAN_BATCH);
  const floor = Math.max(0, Math.min(view.loadedFrom ?? 0, view.turnCount));
  const resolvedBefore = fromMessageId ? view.indexOf(fromMessageId) : view.turnCount;
  const beforeIndex = resolvedBefore >= 0 ? resolvedBefore : view.turnCount;
  if (beforeIndex <= floor) return { status: 'not-found' };

  let gapEnd = -1;
  for (let i = beforeIndex - 1; i >= floor; i -= 1) {
    const row = view.index(i);
    if (row && row.role !== 'assistant' && row.role !== 'user') continue;
    const turn = view.turn(i);
    if (!turn) {
      gapEnd = i + 1;
      break;
    }
    const match = findQuoteSourceInMessages(
      [toQuoteSourceCandidate(turn, i)],
      snapshot,
      fromMessageId
    );
    if (match) return { status: 'found', match, turn };
  }
  if (gapEnd === -1) return { status: 'not-found' };

  const hydrateMatch = (messageId: string, hintIndex: number) =>
    hydrateQuoteTurn(view, { messageId, hintIndex, isCancelled }, (candidate) =>
      findQuoteSourceInMessages([candidate], snapshot, fromMessageId)
    );

  const scanBatchWithAcquire = async (
    batchStart: number,
    batchEnd: number
  ): Promise<QuoteSourceResolution> => {
    const batchLease = view.acquireRange(batchStart, batchEnd);
    try {
      await batchLease.ready;
      if (isCancelled()) return { status: 'cancelled' };
      const candidates: QuoteSourceCandidate[] = [];
      for (let i = batchStart; i < batchEnd; i += 1) {
        const turn = view.turn(i);
        if (!turn) continue;
        candidates.push(toQuoteSourceCandidate(turn, i));
      }
      const match = findQuoteSourceInMessages(candidates, snapshot, fromMessageId);
      if (!match) return { status: 'not-found' };
      return await hydrateMatch(match.messageId, match.turnIndex);
    } finally {
      batchLease.release();
    }
  };

  return (async (): Promise<QuoteSourceResolution> => {
    try {
      let currentBefore = beforeIndex;
      for (let batchEnd = gapEnd; ;) {
        if (isCancelled()) return { status: 'cancelled' };
        const currentFloor = Math.max(0, Math.min(view.loadedFrom ?? 0, view.turnCount));
        if (batchEnd <= currentFloor) break;
        let batchStart = Math.max(currentFloor, batchEnd - batchSize);
        const positions: number[] = [];
        for (let i = batchStart; i < batchEnd; i += 1) {
          const row = view.index(i);
          if (row && row.role !== 'assistant' && row.role !== 'user') continue;
          positions.push(i);
        }
        if (positions.length === 0) {
          batchEnd = batchStart;
          continue;
        }

        if (view.readDetached) {
          const { bodies, stale } = await view.readDetached(positions, {
            itemTypes: ['text'],
            isCancelled,
          });
          if (isCancelled()) return { status: 'cancelled' };
          if (stale && fromMessageId) {
            const movedBefore = view.indexOf(fromMessageId);
            if (movedBefore > currentBefore) {
              const shift = movedBefore - currentBefore;
              currentBefore = movedBefore;
              batchStart += shift;
              batchEnd += shift;
            }
          }
          const candidates: QuoteSourceCandidate[] = [];
          for (const position of positions) {
            const id = view.index(position)?.id;
            const turn = (id ? bodies.get(id) : undefined) ?? view.turn(position);
            if (!turn) continue;
            candidates.push(toQuoteSourceCandidate(turn, position));
          }
          const coarseMatch = findQuoteSourceInMessages(candidates, snapshot, fromMessageId);
          if (coarseMatch) {
            const hydrated = await hydrateMatch(coarseMatch.messageId, coarseMatch.turnIndex);
            if (hydrated.status !== 'not-found') return hydrated;
          }
          if (stale) {
            const retry = await scanBatchWithAcquire(batchStart, batchEnd);
            if (retry.status !== 'not-found') return retry;
          }
          batchEnd = batchStart;
          continue;
        }

        const result = await scanBatchWithAcquire(batchStart, batchEnd);
        if (result.status !== 'not-found') return result;
        batchEnd = batchStart;
      }
      return { status: 'not-found' };
    } catch {
      return isCancelled() ? { status: 'cancelled' } : { status: 'not-found' };
    }
  })();
}

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL',
]);

function nearestBlockAncestor(node: Node, root: HTMLElement): Element {
  let current: Element | null =
    node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  while (current && current !== root) {
    if (
      BLOCK_TAGS.has(current.tagName) ||
      current.hasAttribute(MARKDOWN_DOM.codeLineAttr) ||
      current.hasAttribute(MARKDOWN_DOM.diffLineAttr)
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return root;
}

type IndexedChar =
  | { kind: 'text'; rootIndex: number; node: Text; startOffset: number; endOffset: number }
  | { kind: 'element'; rootIndex: number; element: Element }
  | { kind: 'virtual-space'; rootIndex: number };

const IGNORED_QUOTE_INDEX_SELECTOR =
  '[data-streamdown="code-block-toolbar"], [data-streamdown="code-block-actions"], [data-streamdown="mermaid-block-actions"], [data-message-quote-chip], .katex-mathml';

function buildNormalizedDomIndex(roots: readonly HTMLElement[]): {
  normalized: string;
  chars: IndexedChar[];
} {
  const chars: IndexedChar[] = [];
  let normalized = '';

  const pushSpace = (rootIndex: number) => {
    if (!normalized || normalized.endsWith(' ')) return;
    normalized += ' ';
    chars.push({ kind: 'virtual-space', rootIndex });
  };

  roots.forEach((root, rootIndex) => {
    if (rootIndex > 0) pushSpace(rootIndex);
    const doc = root.ownerDocument;
    const seenKatex = new Set<Element>();
    let previousBlock: Element | null = null;

    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode: (node) => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element;
          if (
            el.matches(IGNORED_QUOTE_INDEX_SELECTOR) ||
            (el.getAttribute('aria-hidden') === 'true' && !el.closest('.katex'))
          ) {
            return NodeFilter.FILTER_REJECT;
          }
          if (el.classList.contains('katex')) {
            return NodeFilter.FILTER_ACCEPT;
          }
          if (el.tagName === 'BR') {
            return NodeFilter.FILTER_ACCEPT;
          }
          return NodeFilter.FILTER_SKIP;
        }
        const parent = node.parentElement;
        if (!parent) return NodeFilter.FILTER_REJECT;
        if (parent.closest(IGNORED_QUOTE_INDEX_SELECTOR)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent.closest('.katex')) {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent.closest('[aria-hidden="true"]')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let current = walker.nextNode();
    while (current) {
      if (current.nodeType === Node.ELEMENT_NODE) {
        const el = current as Element;
        if (el.tagName === 'BR') {
          pushSpace(rootIndex);
        } else if (el.classList.contains('katex')) {
          const katexHost = el.closest('.katex-display') ?? el;
          if (!seenKatex.has(katexHost)) {
            seenKatex.add(katexHost);
            const block = nearestBlockAncestor(katexHost, root);
            if (previousBlock && previousBlock !== block) pushSpace(rootIndex);
            previousBlock = block;
            const latex =
              el.querySelector('annotation[encoding="application/x-tex"]')?.textContent ??
              el.textContent ??
              '';
            const cleaned = normalizeQuoteMatchText(latex);
            for (let i = 0; i < cleaned.length; i += 1) {
              normalized += cleaned[i];
              chars.push({ kind: 'element', rootIndex, element: katexHost });
            }
          }
        }
        current = walker.nextNode();
        continue;
      }

      const textNode = current as Text;
      const value = textNode.nodeValue ?? '';
      if (!value) {
        current = walker.nextNode();
        continue;
      }
      const block = nearestBlockAncestor(textNode, root);
      if (previousBlock && previousBlock !== block) pushSpace(rootIndex);
      previousBlock = block;

      let i = 0;
      while (i < value.length) {
        if (/\s/.test(value[i]!)) {
          const wsStart = i;
          while (i < value.length && /\s/.test(value[i]!)) i += 1;
          if (normalized && !normalized.endsWith(' ')) {
            normalized += ' ';
            chars.push({
              kind: 'text',
              rootIndex,
              node: textNode,
              startOffset: wsStart,
              endOffset: i,
            });
          }
        } else {
          normalized += value[i];
          chars.push({
            kind: 'text',
            rootIndex,
            node: textNode,
            startOffset: i,
            endOffset: i + 1,
          });
          i += 1;
        }
      }
      current = walker.nextNode();
    }
  });

  if (normalized.endsWith(' ')) {
    normalized = normalized.slice(0, -1);
    chars.pop();
  }

  return { normalized, chars };
}

function locateNormalizedSpan(
  haystack: string,
  snapshot: string
): { start: number; end: number } | null {
  const plainQuery = normalizeQuoteMatchText(extractMarkdownPlainText(snapshot));
  const rawQuery = normalizeQuoteMatchText(snapshot);
  const candidates = [plainQuery, rawQuery].filter(
    (value, index, list) => value.length > 0 && list.indexOf(value) === index
  );

  for (const query of candidates) {
    const exact = haystack.indexOf(query);
    if (exact >= 0) return { start: exact, end: exact + query.length };
  }

  const lowerHaystack = haystack.toLowerCase();
  for (const query of candidates) {
    const fold = lowerHaystack.indexOf(query.toLowerCase());
    if (fold >= 0) return { start: fold, end: fold + query.length };
  }

  const lines = snapshot
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => normalizeQuoteMatchText(extractMarkdownPlainText(line)))
    .filter((line) => line.length >= 2);
  if (lines.length >= 2) {
    const head = lines[0]!;
    const tail = lines[lines.length - 1]!;
    const headIndex = haystack.indexOf(head);
    if (headIndex >= 0) {
      const searchFrom = headIndex + head.length;
      const tailIndex = haystack.indexOf(tail, searchFrom);
      const maxSpan = Math.max(plainQuery.length, rawQuery.length) * 2 + 200;
      if (tailIndex >= 0 && tailIndex + tail.length - headIndex <= maxSpan) {
        return { start: headIndex, end: tailIndex + tail.length };
      }
    }
  }

  return null;
}

export function findQuoteRangesInRoots(roots: readonly HTMLElement[], snapshot: string): Range[] {
  if (!roots.length) return [];
  const { normalized, chars } = buildNormalizedDomIndex(roots);
  if (!normalized) return [];
  const span = locateNormalizedSpan(normalized, snapshot);
  if (!span) return [];

  const perRoot = new Map<number, { first: IndexedChar; last: IndexedChar }>();
  for (let i = span.start; i < span.end; i += 1) {
    const entry = chars[i];
    if (!entry || entry.kind === 'virtual-space') continue;
    const existing = perRoot.get(entry.rootIndex);
    if (!existing) {
      perRoot.set(entry.rootIndex, { first: entry, last: entry });
    } else {
      existing.last = entry;
    }
  }

  const ranges: Range[] = [];
  for (const [rootIndex, { first, last }] of perRoot.entries()) {
    const root = roots[rootIndex];
    if (!root) continue;
    const range = root.ownerDocument.createRange();
    if (first.kind === 'text') {
      range.setStart(first.node, first.startOffset);
    } else if (first.kind === 'element') {
      range.setStartBefore(first.element);
    }
    if (last.kind === 'text') {
      range.setEnd(last.node, last.endOffset);
    } else if (last.kind === 'element') {
      range.setEndAfter(last.element);
    }
    if (!range.collapsed) ranges.push(range);
  }

  return ranges;
}

const QUOTE_HIGHLIGHT_NAME = 'lody-quote-target';
const QUOTE_HIGHLIGHT_FADE_NAME = 'lody-quote-target-fade';
const QUOTE_TARGET_FORMULA_ATTR = 'data-quote-target-formula';

let activeHighlightToken = 0;
const rootHighlightTokens = new WeakMap<HTMLElement, number>();

function supportsCssHighlights(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    'highlights' in CSS &&
    CSS.highlights !== undefined &&
    typeof Highlight !== 'undefined'
  );
}

export function applyQuoteSourceHighlight(
  roots: readonly HTMLElement[],
  snapshot: string,
  options?: { source?: QuoteSource; holdMs?: number; fadeMs?: number; onClear?: () => void }
): { matched: QuotePiece | null; clear: () => void } {
  const holdMs = options?.holdMs ?? 1_800;
  const fadeMs = options?.fadeMs ?? 600;
  const token = ++activeHighlightToken;
  const located = options?.source ? locateQuoteSource(roots, options.source) : [];
  const pieces = located.length > 0 ? located : findQuoteRangesInRoots(roots, snapshot);
  const ranges = pieces.filter(isTextPiece);
  const formulas = pieces.filter((piece) => !isTextPiece(piece)) as Element[];
  const useRangeHighlight = pieces.length > 0 && supportsCssHighlights();
  const clearFormulas = () => {
    for (const formula of formulas) formula.removeAttribute(QUOTE_TARGET_FORMULA_ATTR);
  };

  const clearCssHighlight = () => {
    if (!supportsCssHighlights() || activeHighlightToken !== token) return;
    CSS.highlights.delete(QUOTE_HIGHLIGHT_NAME);
    CSS.highlights.delete(QUOTE_HIGHLIGHT_FADE_NAME);
  };

  if (useRangeHighlight) {
    CSS.highlights.delete(QUOTE_HIGHLIGHT_FADE_NAME);
    CSS.highlights.set(QUOTE_HIGHLIGHT_NAME, new Highlight(...ranges));
    for (const formula of formulas) formula.setAttribute(QUOTE_TARGET_FORMULA_ATTR, '');
    for (const root of roots) {
      rootHighlightTokens.set(root, token);
      root.dataset.quoteSourceHighlight = 'range';
    }
  } else {
    clearCssHighlight();
    for (const root of roots) {
      rootHighlightTokens.set(root, token);
      root.dataset.quoteSourceHighlight = 'block';
    }
  }

  let fadeTimer: ReturnType<typeof setTimeout> | undefined;
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  const clear = () => {
    if (disposed) return;
    disposed = true;
    if (fadeTimer !== undefined) clearTimeout(fadeTimer);
    if (clearTimer !== undefined) clearTimeout(clearTimer);
    clearCssHighlight();
    clearFormulas();
    for (const root of roots) {
      if (rootHighlightTokens.get(root) === token && root.dataset.quoteSourceHighlight) {
        delete root.dataset.quoteSourceHighlight;
      }
    }
    options?.onClear?.();
  };

  fadeTimer = setTimeout(() => {
    if (disposed) return;
    clearFormulas();
    if (useRangeHighlight && activeHighlightToken === token && supportsCssHighlights()) {
      CSS.highlights.delete(QUOTE_HIGHLIGHT_NAME);
      CSS.highlights.set(QUOTE_HIGHLIGHT_FADE_NAME, new Highlight(...ranges));
    }
    for (const root of roots) {
      if (rootHighlightTokens.get(root) === token && root.dataset.quoteSourceHighlight) {
        root.dataset.quoteSourceHighlight = useRangeHighlight ? 'range-fade' : 'block-fade';
      }
    }
    clearTimer = setTimeout(clear, fadeMs);
  }, holdMs);

  return { matched: pieces[0] ?? null, clear };
}
