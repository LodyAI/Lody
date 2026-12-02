/**
 * Links inside the node being edited. The editor's DOM belongs to Lexical, so links
 * are drawn with the CSS Custom Highlight API (`::highlight(today-link)` in
 * `src/style/index.css`) over DOM ranges instead of extra elements: caret
 * geometry, the binding and IME see exactly the same text nodes as before.
 */
import { findTodayLinks } from '../today-links';
import { modelText } from './caret-geometry';

export const TODAY_LINK_HIGHLIGHT = 'today-link';

export type TodayLinkRange = { range: Range; href: string };

/** The DOM point at model `offset` inside `root`, counting like `modelText`. */
function pointAt(root: Node, offset: number): { node: Node; offset: number } | null {
  let remaining = offset;
  let found: { node: Node; offset: number } | null = null;
  const visit = (node: Node): boolean => {
    if (node.nodeType === Node.TEXT_NODE) {
      const length = node.textContent?.length ?? 0;
      if (remaining <= length) {
        found = { node, offset: remaining };
        return true;
      }
      remaining -= length;
      return false;
    }
    const element = node as Element;
    if (element.matches?.('[data-today-mention]')) {
      remaining -= 1;
      return false;
    }
    if (element.tagName === 'BR') {
      if (node.nextSibling) remaining -= 1;
      return false;
    }
    for (const child of node.childNodes) if (visit(child)) return true;
    return false;
  };
  visit(root);
  return found;
}

/** Ranges over every link in the editable `root`. */
export function todayLinkRanges(root: HTMLElement): TodayLinkRange[] {
  const text = modelText(root);
  const out: TodayLinkRange[] = [];
  for (const link of findTodayLinks(text)) {
    // Start inside the link's first character, not at the end of the node before it.
    const start = pointAt(root, link.start + 1);
    const end = pointAt(root, link.end);
    if (!start || !end) continue;
    const range = root.ownerDocument.createRange();
    range.setStart(start.node, start.offset - 1);
    range.setEnd(end.node, end.offset);
    out.push({ range, href: link.href });
  }
  return out;
}

type HighlightWindow = Window & {
  CSS?: { highlights?: Map<string, unknown> };
  Highlight?: new (...ranges: Range[]) => unknown;
};

/** Draw `links` in `root`'s window, replacing what was drawn before. */
export function paintTodayLinks(root: HTMLElement | null, links: readonly TodayLinkRange[]) {
  const view = root?.ownerDocument.defaultView as HighlightWindow | null | undefined;
  const registry = view?.CSS?.highlights;
  if (!view || !registry || !view.Highlight) return;
  if (links.length === 0) registry.delete(TODAY_LINK_HIGHLIGHT);
  else registry.set(TODAY_LINK_HIGHLIGHT, new view.Highlight(...links.map((link) => link.range)));
}

/** The link drawn under (x, y), if any. */
export function todayLinkAtPoint(
  links: readonly TodayLinkRange[],
  x: number,
  y: number
): TodayLinkRange | null {
  for (const link of links) {
    for (const rect of link.range.getClientRects()) {
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return link;
    }
  }
  return null;
}
