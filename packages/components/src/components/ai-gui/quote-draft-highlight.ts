import { useLayoutEffect, useRef } from 'react';
import type { PastedTextDraft } from '@/lib/pasted-text-draft';
import type { QuotePassage, QuoteSource } from '@/lib/quote-source';
import { getTextSearchBlockId, parseTextSearchBlockId } from '@/lib/session-chat-search';
import { expandRangeAcrossKatex, MARKDOWN_DOM } from './markdown-selection-copy';

const HIGHLIGHT_NAME = 'lody-quote-draft';
const FORMULA_ATTR = 'data-quote-draft-formula';
const REGION_SELECTOR = '[data-message-quote-text]';
const BLOCK_SELECTOR = '[data-search-block-id]';
// Text that is not message content, or that a re-render may show differently.
const IGNORED_SELECTOR = `${MARKDOWN_DOM.chromeSelector}, [data-message-quote-chip], .katex-mathml, svg`;

const stripWhitespace = (text: string): string => text.replace(/\s+/g, '');

/**
 * The one text walk behind stored positions. Capture and locate must both use it:
 * changing what it skips or counts invalidates the positions in saved drafts.
 * Offsets count non-whitespace characters, so they survive remounts, search
 * marks and re-tokenized code, which split text nodes or reflow whitespace.
 */
function* contentTextNodes(block: Element): Generator<Text> {
  const walker = block.ownerDocument.createTreeWalker(
    block,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    (node) => {
      if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
      return (node as Element).matches(IGNORED_SELECTOR)
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_SKIP;
    }
  );
  while (walker.nextNode()) yield walker.currentNode as Text;
}

/** Record which rendered characters of its message a selection covers. */
export function captureQuoteSource(selection: Range, root: HTMLElement): QuoteSource | undefined {
  const range = expandRangeAcrossKatex(selection);
  let messageId: string | undefined;
  const passages: QuotePassage[] = [];
  for (const region of root.querySelectorAll<HTMLElement>(REGION_SELECTOR)) {
    if (!range.intersectsNode(region)) continue;
    const block = region.matches(BLOCK_SELECTOR)
      ? region
      : region.querySelector<HTMLElement>(BLOCK_SELECTOR);
    const item = parseTextSearchBlockId(block?.dataset.searchBlockId ?? '');
    if (!block || !item || item.messageId !== (messageId ??= item.messageId)) continue;
    let start = 0;
    let text = '';
    for (const node of contentTextNodes(block)) {
      if (!range.intersectsNode(node)) {
        if (text) break;
        start += stripWhitespace(node.data).length;
        continue;
      }
      const from = node === range.startContainer ? range.startOffset : 0;
      const to = node === range.endContainer ? range.endOffset : node.length;
      if (!text) start += stripWhitespace(node.data.slice(0, from)).length;
      text += stripWhitespace(node.data.slice(from, to));
    }
    if (text) passages.push({ itemIndex: item.itemIndex, start, text });
  }
  const [first, ...rest] = passages;
  return messageId !== undefined && first ? { messageId, passages: [first, ...rest] } : undefined;
}

/** Offset in `data` of its `count`-th non-whitespace character. */
function rawOffset(data: string, count: number): number {
  let seen = 0;
  for (let index = 0; index < data.length; index += 1) {
    if (/\s/.test(data[index]!)) continue;
    if (seen === count) return index;
    seen += 1;
  }
  return data.length;
}

/** Something to paint: text, or a whole formula, which text highlights cover glyph by glyph. */
export type QuotePiece = Range | Element;
export const isTextPiece = (piece: QuotePiece): piece is Range => 'startContainer' in piece;

/**
 * Locate a passage in its rendered block. When the recorded position no longer
 * holds the quoted text (a link label resolved, say), only an unambiguous
 * occurrence in the same block is accepted: no highlight beats a wrong one.
 */
function locatePassage(block: Element, passage: QuotePassage): QuotePiece[] {
  const nodes: { node: Text; start: number; end: number }[] = [];
  let content = '';
  for (const node of contentTextNodes(block)) {
    const start = content.length;
    content += stripWhitespace(node.data);
    nodes.push({ node, start, end: content.length });
  }
  let start = passage.start;
  if (!content.startsWith(passage.text, start)) {
    start = content.indexOf(passage.text);
    if (start < 0 || content.indexOf(passage.text, start + 1) >= 0) return [];
  }
  const end = start + passage.text.length;
  const pieces: QuotePiece[] = [];
  // One range per text node keeps toolbars between them unpainted.
  for (const entry of nodes) {
    if (entry.end <= start || entry.start >= end) continue;
    const formula = entry.node.parentElement?.closest('.katex');
    if (formula) {
      if (pieces.at(-1) !== formula) pieces.push(formula);
      continue;
    }
    const range = block.ownerDocument.createRange();
    const { data } = entry.node;
    // Whitespace inside the passage is painted; around it, it is not.
    range.setStart(entry.node, entry.start <= start ? rawOffset(data, start - entry.start) : 0);
    range.setEnd(
      entry.node,
      entry.end >= end ? rawOffset(data, end - entry.start - 1) + 1 : data.length
    );
    pieces.push(range);
  }
  return pieces;
}

/** What a source covers among the rendered text blocks, in document order. */
export function locateQuoteSource(
  blocks: readonly (HTMLElement | null)[],
  { messageId, passages }: QuoteSource
): QuotePiece[] {
  return passages.flatMap((passage) => {
    const blockId = getTextSearchBlockId(messageId, passage.itemIndex);
    const block = blocks.find((candidate) => candidate?.dataset.searchBlockId === blockId);
    return block ? locatePassage(block, passage) : [];
  });
}

function markFormula(formula: Element): void {
  if (formula.hasAttribute(FORMULA_ATTR)) return;
  // One box would pull a formula that wraps within its line onto a line of its own.
  const wraps = (formula.querySelector('.katex-html')?.getClientRects().length ?? 0) > 1;
  formula.setAttribute(FORMULA_ATTR, wraps ? 'pieces' : 'box');
}

/**
 * Paint a conversation's quoted sources until disposed, following virtualized
 * rows as they mount and streaming text as it re-renders. Call it once per
 * `root` with every source: overlapping quotes share a formula's mark. The
 * Highlight itself is shared by the window, so only this call's ranges leave it.
 */
export function highlightQuoteSources(
  root: HTMLElement,
  sources: readonly QuoteSource[]
): () => void {
  const win = root.ownerDocument.defaultView as (Window & typeof globalThis) | null;
  const registry = win?.CSS?.highlights;
  if (!win || !registry || typeof win.Highlight !== 'function') return () => {};
  const selectors = sources.flatMap(({ messageId, passages }) =>
    passages.map(
      ({ itemIndex }) =>
        `[data-search-block-id="${win.CSS.escape(getTextSearchBlockId(messageId, itemIndex))}"]`
    )
  );
  let blocks: (HTMLElement | null)[] = [];
  let painted: QuotePiece[] = [];

  const paint = (pieces: QuotePiece[]) => {
    const highlight = registry.get(HIGHLIGHT_NAME) ?? new win.Highlight();
    // The transient jump-to-source highlight stays on top.
    highlight.priority = -1;
    for (const piece of painted) {
      if (isTextPiece(piece)) highlight.delete(piece);
      else piece.removeAttribute(FORMULA_ATTR);
    }
    for (const piece of pieces) {
      if (isTextPiece(piece)) highlight.add(piece);
      else markFormula(piece);
    }
    painted = pieces;
    if (highlight.size > 0) registry.set(HIGHLIGHT_NAME, highlight);
    else registry.delete(HIGHLIGHT_NAME);
  };

  const update = (contentChanged: boolean) => {
    const next = selectors.map((selector) => root.querySelector<HTMLElement>(selector));
    if (!contentChanged && next.every((block, index) => block === blocks[index])) return;
    blocks = next;
    paint(sources.flatMap((source) => locateQuoteSource(blocks, source)));
  };

  let frame: number | undefined;
  let contentChanged = false;
  const observer = new win.MutationObserver((records) => {
    contentChanged ||= records.some(({ target }) =>
      blocks.some((block) => block?.contains(target))
    );
    frame ??= win.requestAnimationFrame(() => {
      frame = undefined;
      update(contentChanged);
      contentChanged = false;
    });
  });
  observer.observe(root, { childList: true, characterData: true, subtree: true });
  update(true);

  return () => {
    observer.disconnect();
    if (frame !== undefined) win.cancelAnimationFrame(frame);
    paint([]);
  };
}

/** The draft's quote atoms are the only state: whatever they hold is highlighted. */
export function useDraftQuoteHighlights(
  root: HTMLElement | null | undefined,
  drafts: readonly PastedTextDraft[]
): void {
  const previous = useRef<readonly QuoteSource[]>([]);
  const next = drafts.flatMap((draft) => (draft.source ? [draft.source] : []));
  // Typing only moves the atoms; keep the observer while the sources are the same.
  const sources =
    next.length === previous.current.length &&
    next.every((source, index) => source === previous.current[index])
      ? previous.current
      : next;
  useLayoutEffect(() => {
    previous.current = sources;
    if (!root || sources.length === 0) return undefined;
    return highlightQuoteSources(root, sources);
  }, [root, sources]);
}
