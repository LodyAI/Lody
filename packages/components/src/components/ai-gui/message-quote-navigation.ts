import { sanitizeMessageTextSpans, type MessageContent, type MessageTextSpan } from '@lody/shared';
import { getTextSearchBlockId } from '@/lib/session-chat-search';
import { extractMarkdownPlainText } from './message-quote-markdown';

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

/**
 * Mask out `message_quote` spans in a user message when scanning history for a
 * quote's origin so an earlier user message that quoted the same passage never
 * hijacks the jump away from the real source message.
 */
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

/**
 * Reverse-search earlier messages in a conversation to locate the turn and text
 * item(s) a quote snapshot came from. Works without extra wire metadata, so
 * existing history and quotes created on native mobile resolve identically.
 */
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

    // Prefer a single text item match so the jump pinpoints the exact virtual row.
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

    // Multi-row quotes join consecutive text items within one turn with `\n\n`.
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
    if (BLOCK_TAGS.has(current.tagName) || current.hasAttribute('data-markdown-code-line')) {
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

  // Fallback for multi-line passages where table/list formatting introduces
  // minor token differences between reconstructed Markdown and rendered DOM.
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

/**
 * Find DOM Ranges inside `roots` covering `snapshot`. Produces one Range per
 * intersecting root so multi-row quotes never bleed across inter-row chrome.
 */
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

let activeHighlightToken = 0;

function supportsCssHighlights(): boolean {
  return (
    typeof CSS !== 'undefined' &&
    'highlights' in CSS &&
    CSS.highlights !== undefined &&
    typeof Highlight !== 'undefined'
  );
}

/**
 * Apply a transient highlight on the matched quote text (via CSS Custom
 * Highlight API when available, falling back to a block-level highlight pulse)
 * and return a disposer that clears it immediately.
 */
export function applyQuoteSourceHighlight(
  roots: readonly HTMLElement[],
  snapshot: string,
  options?: { holdMs?: number; fadeMs?: number; onClear?: () => void }
): { matchedRange: Range | null; clear: () => void } {
  const holdMs = options?.holdMs ?? 1_800;
  const fadeMs = options?.fadeMs ?? 600;
  const token = ++activeHighlightToken;
  const ranges = findQuoteRangesInRoots(roots, snapshot);
  const useRangeHighlight = ranges.length > 0 && supportsCssHighlights();

  const clearCssHighlight = () => {
    if (!supportsCssHighlights() || activeHighlightToken !== token) return;
    CSS.highlights.delete(QUOTE_HIGHLIGHT_NAME);
    CSS.highlights.delete(QUOTE_HIGHLIGHT_FADE_NAME);
  };

  if (useRangeHighlight) {
    CSS.highlights.delete(QUOTE_HIGHLIGHT_FADE_NAME);
    CSS.highlights.set(QUOTE_HIGHLIGHT_NAME, new Highlight(...ranges));
    for (const root of roots) {
      root.dataset.quoteSourceHighlight = 'range';
    }
  } else {
    clearCssHighlight();
    for (const root of roots) {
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
    for (const root of roots) {
      if (root.dataset.quoteSourceHighlight) {
        delete root.dataset.quoteSourceHighlight;
      }
    }
    options?.onClear?.();
  };

  fadeTimer = setTimeout(() => {
    if (disposed) return;
    if (useRangeHighlight && activeHighlightToken === token && supportsCssHighlights()) {
      CSS.highlights.delete(QUOTE_HIGHLIGHT_NAME);
      CSS.highlights.set(QUOTE_HIGHLIGHT_FADE_NAME, new Highlight(...ranges));
    }
    for (const root of roots) {
      if (root.dataset.quoteSourceHighlight) {
        root.dataset.quoteSourceHighlight = useRangeHighlight ? 'range-fade' : 'block-fade';
      }
    }
    clearTimer = setTimeout(clear, fadeMs);
  }, holdMs);

  return { matchedRange: ranges[0] ?? null, clear };
}
