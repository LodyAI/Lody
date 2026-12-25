import { isDomElement, isDomNode, isEditableFormControl } from '@lody/ui/dom-realm';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

/**
 * Shared DOM contract between Markdown renderers (producers) and selection copy,
 * table copy, and message quoting (consumers). Kept DOM-free at import time so
 * Node/SSR consumers never touch `document` or `window`.
 */
export const MARKDOWN_DOM = {
  rootClass: 'markdown-renderer',
  referenceChipClass: 'markdown-reference-chip',
  githubReferenceAttr: 'data-github-reference',
  agentFileLinkAttr: 'data-agent-file-link',
  imageTriggerAttr: 'data-markdown-image-trigger',
  copyChromeAttr: 'data-markdown-copy-chrome',
  codeLineAttr: 'data-markdown-code-line',
  diffLineAttr: 'data-markdown-diff-line',
  previewAttr: 'data-markdown-preview',
  searchMarkAttr: 'data-session-search-mark',
  codeLineSelector: '[data-markdown-code-line], [data-markdown-diff-line]',
  chromeSelector:
    '[data-markdown-copy-chrome], [data-streamdown="code-block-toolbar"], [data-streamdown="mermaid-block-actions"]',
} as const;

const ROOT_SELECTOR = `.${MARKDOWN_DOM.rootClass}`;
const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6';
const CHIP_SELECTOR = `[${MARKDOWN_DOM.githubReferenceAttr}], .${MARKDOWN_DOM.referenceChipClass}, [${MARKDOWN_DOM.agentFileLinkAttr}]`;
const NORMALIZE_TRIGGER_SELECTOR = `${CHIP_SELECTOR}, ${HEADING_SELECTOR}, ${MARKDOWN_DOM.chromeSelector}, mark[${MARKDOWN_DOM.searchMarkAttr}], .katex, .katex-mathml`;
const BLOCK_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, ul, ol, blockquote, pre, table, hr';
const INLINE_BUTTON_UNWRAP_SELECTOR = `.${MARKDOWN_DOM.referenceChipClass}:not(a), [${MARKDOWN_DOM.agentFileLinkAttr}], button[${MARKDOWN_DOM.imageTriggerAttr}]`;
const UNWRAP_SELECTOR = `span, button, mark[${MARKDOWN_DOM.searchMarkAttr}], [data-markdown-table-frame], [data-markdown-table], [data-streamdown]`;

const INLINE_ANCESTOR_TAGS = new Set([
  'A',
  'STRONG',
  'B',
  'EM',
  'I',
  'DEL',
  'S',
  'CODE',
  'SUB',
  'SUP',
]);
const DIRECT_CHILD_WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  UL: ['LI'],
  TR: ['TD', 'TH'],
  THEAD: ['TR'],
  TBODY: ['TR'],
  TFOOT: ['TR'],
  TABLE: ['THEAD', 'TBODY', 'TFOOT', 'TR'],
};
const KEEP_ATTRS = new Set(['href', 'src', 'alt', 'start', 'colspan', 'rowspan']);
const documentListeners = new WeakMap<Document, { count: number; listener: EventListener }>();

function closestElement(node: unknown): Element | null {
  if (!isDomNode(node)) return null;
  return isDomElement(node) ? node : node.parentElement;
}

function isEditableTarget(node: EventTarget | Node | null): boolean {
  const element = closestElement(node);
  if (!element) return false;
  return (
    isEditableFormControl(element, { includeNonTextInputs: true }) ||
    element.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !==
      null
  );
}

/** Expand a cloned range whose endpoints sit inside a rendered KaTeX formula to the whole formula. */
export function expandRangeAcrossKatex(range: Range): Range {
  const expanded = range.cloneRange();
  const startMath = closestElement(expanded.startContainer)?.closest('.katex-display, .katex');
  const endMath = closestElement(expanded.endContainer)?.closest('.katex-display, .katex');
  if (startMath) expanded.setStartBefore(startMath.closest('.katex-display') ?? startMath);
  if (endMath) expanded.setEndAfter(endMath.closest('.katex-display') ?? endMath);
  return expanded;
}

/** Extract TeX source and display-mode flag from a rendered KaTeX element. */
export function readKatexSource(
  element: Element
): { readonly tex: string; readonly display: boolean } | null {
  const annotation =
    element.querySelector('annotation[encoding="application/x-tex"]') ??
    element.querySelector('annotation');
  const tex = annotation?.textContent;
  if (tex == null) return null;
  const display =
    element.classList.contains('katex-display') || element.closest('.katex-display') !== null;
  return { tex, display };
}

/** Compute the 1-based `<ol start>` for a partial selection beginning at `startContainer`. */
export function readOrderedListStart(ol: Element, startContainer: Node): number {
  const rawStart = Number.parseInt(ol.getAttribute('start') ?? '', 10);
  const baseStart = Number.isInteger(rawStart) ? rawStart : 1;
  let item = closestElement(startContainer)?.closest('li') ?? null;
  while (item && item.parentElement !== ol) {
    item = item.parentElement?.closest('li') ?? null;
  }
  const index = item ? Array.from(ol.children).indexOf(item) : -1;
  return index >= 0 ? baseStart + index : baseStart;
}

/** Join rendered code or diff line spans with newlines; falls back to `textContent`. */
export function readCodeBlockText(container: Element): string {
  const lines = container.querySelectorAll(MARKDOWN_DOM.codeLineSelector);
  if (lines.length === 0) return container.textContent ?? '';
  return Array.from(lines, (line, index) => {
    const text = line.textContent ?? '';
    return index === lines.length - 1 || text.endsWith('\n') ? text : `${text}\n`;
  }).join('');
}

function selectionIntersectsMarkdown(range: Range): boolean {
  if (
    closestElement(range.startContainer)?.closest(ROOT_SELECTOR) ||
    closestElement(range.endContainer)?.closest(ROOT_SELECTOR)
  ) {
    return true;
  }
  const common = closestElement(range.commonAncestorContainer);
  return (
    common !== null &&
    Array.from(common.querySelectorAll(ROOT_SELECTOR)).some((el) => range.intersectsNode(el))
  );
}

function findWholeSelectedHeading(range: Range, rawFragment: DocumentFragment): Element | null {
  const heading = closestElement(range.commonAncestorContainer)?.closest(HEADING_SELECTOR) ?? null;
  if (!heading?.closest(ROOT_SELECTOR)) return null;
  const selectedText = (rawFragment.textContent ?? '').replace(/\s+/g, '');
  const headingText = (heading.textContent ?? '').replace(/\s+/g, '');
  return selectedText.length > 0 && selectedText === headingText ? heading : null;
}

function hasDirectChildTag(fragment: DocumentFragment, tags: readonly string[]): boolean {
  return Array.from(fragment.children).some((child) => tags.includes(child.tagName));
}

function wrapFragment(doc: Document, wrapper: Element, fragment: DocumentFragment) {
  wrapper.appendChild(fragment);
  const next = doc.createDocumentFragment();
  next.appendChild(wrapper);
  return next;
}

function wrapWithSemanticAncestors(
  fragment: DocumentFragment,
  range: Range,
  doc: Document,
  wholeSelectedHeading: Element | null
): DocumentFragment {
  const commonElement = closestElement(range.commonAncestorContainer);
  const markdownRoot = commonElement?.closest(ROOT_SELECTOR) ?? null;
  if (!commonElement || !markdownRoot || commonElement === markdownRoot) return fragment;

  let current = fragment;
  for (
    let ancestor: Element | null = commonElement;
    ancestor && ancestor !== markdownRoot;
    ancestor = ancestor.parentElement
  ) {
    const tag = ancestor.tagName;
    const expectedChildren = DIRECT_CHILD_WRAPPERS[tag];
    if (INLINE_ANCESTOR_TAGS.has(tag) || ancestor === wholeSelectedHeading) {
      current = wrapFragment(doc, ancestor.cloneNode(false) as Element, current);
    } else if (expectedChildren && hasDirectChildTag(current, expectedChildren)) {
      current = wrapFragment(doc, doc.createElement(tag.toLowerCase()), current);
    } else if (tag === 'OL' && hasDirectChildTag(current, ['LI'])) {
      const ol = doc.createElement('ol');
      const start = readOrderedListStart(ancestor, range.startContainer);
      if (start !== 1) ol.setAttribute('start', String(start));
      current = wrapFragment(doc, ol, current);
    } else if (
      (tag === 'LI' && ancestor === commonElement && current.querySelector(BLOCK_SELECTOR)) ||
      (tag === 'BLOCKQUOTE' && current.querySelector(BLOCK_SELECTOR)) ||
      (tag === 'PRE' &&
        (hasDirectChildTag(current, ['CODE']) ||
          current.querySelector(MARKDOWN_DOM.codeLineSelector)))
    ) {
      current = wrapFragment(doc, doc.createElement(tag.toLowerCase()), current);
    }
  }
  return current;
}

/**
 * Clean a cloned Markdown subtree in place rather than rebuilding through a tag
 * allowlist: cloned nodes carry no computed inline styles, so removing Lody UI
 * chrome/decorative nodes, unwrapping chip/layout shells, materializing `<pre>`
 * newlines, stripping noisy attributes, and setting heading bold preserves any
 * standard HTML tags automatically.
 */
function cleanFragmentInPlace(container: HTMLElement, doc: Document): void {
  for (const el of Array.from(
    container.querySelectorAll(
      `${MARKDOWN_DOM.chromeSelector}, colgroup, col, [aria-hidden="true"]`
    )
  )) {
    if (!el.closest('.katex, .katex-display')) el.remove();
  }

  for (const block of Array.from(
    container.querySelectorAll(`[data-streamdown="code-block"]:not([${MARKDOWN_DOM.previewAttr}])`)
  )) {
    const pre = block.querySelector('pre');
    if (pre) block.replaceWith(pre);
  }
  for (const pre of Array.from(container.querySelectorAll('pre'))) {
    const code = doc.createElement('code');
    code.textContent = readCodeBlockText(pre);
    pre.replaceChildren(code);
  }

  for (const box of Array.from(container.querySelectorAll('input[type="checkbox"]'))) {
    box.replaceWith(doc.createTextNode((box as HTMLInputElement).checked ? '☑ ' : '☐ '));
  }

  for (const el of Array.from(container.querySelectorAll(UNWRAP_SELECTOR)).reverse()) {
    if (el.closest('.katex, .katex-display')) continue;
    if (
      el.tagName === 'BUTTON' &&
      !el.matches(INLINE_BUTTON_UNWRAP_SELECTOR) &&
      !(el.children.length === 1 && el.children[0]?.tagName === 'IMG')
    ) {
      continue;
    }
    el.replaceWith(...Array.from(el.childNodes));
  }

  // Unwrap a single CommonMark loose-list `<p>` inside `<li>` to match visual `li > p { display: inline }`.
  for (const li of Array.from(container.querySelectorAll('li'))) {
    const paragraphs = Array.from(li.children).filter((child) => child.tagName === 'P');
    if (paragraphs.length !== 1) continue;
    const p = paragraphs[0]!;
    const isSingleLooseParagraph = Array.from(li.childNodes).every(
      (child) =>
        child === p ||
        (child.nodeType === TEXT_NODE && !(child.nodeValue ?? '').trim()) ||
        (child.nodeType === ELEMENT_NODE &&
          ((child as Element).tagName === 'UL' || (child as Element).tagName === 'OL'))
    );
    if (isSingleLooseParagraph) p.replaceWith(...Array.from(p.childNodes));
  }

  for (const el of Array.from(container.querySelectorAll('*')).reverse()) {
    if (el.closest('.katex, .katex-display')) continue;
    if (
      (el.tagName === 'IMG' && !el.getAttribute('src')) ||
      (el.matches(`a, ${HEADING_SELECTOR}`) && !el.textContent && !el.querySelector('img, .katex'))
    ) {
      el.remove();
      continue;
    }
    if (el.tagName === 'A' && !el.getAttribute('href')) {
      el.replaceWith(...Array.from(el.childNodes));
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      if (!KEEP_ATTRS.has(attr.name)) el.removeAttribute(attr.name);
    }
    if (el.tagName === 'OL' && el.getAttribute('start') === '1') el.removeAttribute('start');
    // Slack's Quill matcher checks `fontWeight >= 700` to keep bold on flattened headings,
    // while Markdown converters (Turndown/Obsidian) ignore inline styles and emit clean `###`.
    if (el.matches(HEADING_SELECTOR)) el.setAttribute('style', 'font-weight: 700');
  }

  container.normalize();
}

/** Serialize a single rendered Markdown element (such as `<table>`) into clean clipboard HTML. */
export function cleanMarkdownElementHtml(element: Element): string {
  const doc = element.ownerDocument;
  const container = doc.createElement('div');
  container.appendChild(element.cloneNode(true));
  cleanFragmentInPlace(container, doc);
  return container.innerHTML;
}

function extractPlainText(cleanedContainer: HTMLElement, doc: Document): string {
  const plain = cleanedContainer.cloneNode(true) as HTMLElement;
  for (const mathEl of Array.from(plain.querySelectorAll('.katex-display, .katex'))) {
    if (!plain.contains(mathEl)) continue;
    const math = readKatexSource(mathEl);
    if (!math) continue;
    const tex = math.display
      ? `$$\n${math.tex.replace(/^\r?\n+|\r?\n+$/g, '')}\n$$`
      : `$${math.tex}$`;
    if (mathEl.classList.contains('katex-display')) {
      const block = doc.createElement('p');
      tex.split(/\r?\n/).forEach((line, index) => {
        if (index > 0) block.appendChild(doc.createElement('br'));
        if (line) block.appendChild(doc.createTextNode(line));
      });
      mathEl.replaceWith(block);
    } else {
      mathEl.replaceWith(doc.createTextNode(tex));
    }
  }
  for (const img of Array.from(plain.querySelectorAll('img'))) {
    img.replaceWith(doc.createTextNode(img.getAttribute('alt') ?? ''));
  }

  let raw: string;
  if (doc.defaultView && doc.body) {
    // Delegate block breaks, list spacing, and table tabs to the browser's native `innerText`
    // engine on the already-cleaned fragment (no `inline-flex` chips or chrome left).
    plain.setAttribute(
      'style',
      'position:fixed;left:-99999px;top:0;visibility:visible;white-space:normal;text-transform:none;pointer-events:none;opacity:0'
    );
    doc.body.appendChild(plain);
    try {
      raw = typeof plain.innerText === 'string' ? plain.innerText : (plain.textContent ?? '');
    } finally {
      plain.remove();
    }
  } else {
    raw = plain.textContent ?? '';
  }
  return raw.replace(/^\n+|\n+$/g, '').replace(/\n{3,}/g, '\n\n');
}

function buildMarkdownSelectionCopyPayload(
  range: Range,
  doc: Document
): { readonly html: string; readonly plain: string } | null {
  if (!selectionIntersectsMarkdown(range)) return null;

  const workRange = expandRangeAcrossKatex(range);
  const rawFragment = workRange.cloneContents();
  const wholeSelectedHeading = findWholeSelectedHeading(workRange, rawFragment);
  const commonElement = closestElement(workRange.commonAncestorContainer);

  const needsNormalization =
    commonElement?.closest(CHIP_SELECTOR) != null ||
    wholeSelectedHeading !== null ||
    rawFragment.querySelector(NORMALIZE_TRIGGER_SELECTOR) !== null;
  if (!needsNormalization) return null;

  const container = doc.createElement('div');
  container.appendChild(
    wrapWithSemanticAncestors(rawFragment, workRange, doc, wholeSelectedHeading)
  );
  cleanFragmentInPlace(container, doc);
  return {
    html: `<meta charset="utf-8">${container.innerHTML}`,
    plain: extractPlainText(container, doc),
  };
}

/**
 * Ref-counted native `copy` listener for a `Document` (main window or detached
 * popup). Runs in bubble phase on `doc`, strictly after `useConversationTextSelection`'s
 * capture-phase incomplete-selection guard and after inner editors that call
 * `preventDefault()`. Returns an idempotent disposer for React `useEffect` cleanup.
 */
export function acquireMarkdownSelectionCopy(doc: Document | null | undefined): () => void {
  if (!doc) return () => {};

  const existing = documentListeners.get(doc);
  if (existing) {
    existing.count += 1;
  } else {
    const listener: EventListener = (rawEvent) => {
      const event = rawEvent as ClipboardEvent;
      if (event.defaultPrevented || !event.clipboardData) return;
      if (isEditableTarget(event.target)) return;

      const selection = doc.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount) return;

      const range = selection.getRangeAt(0);
      if (isEditableTarget(range.startContainer) || isEditableTarget(range.endContainer)) return;

      const payload = buildMarkdownSelectionCopyPayload(range, doc);
      if (!payload) return;

      event.clipboardData.setData('text/html', payload.html);
      event.clipboardData.setData('text/plain', payload.plain);
      event.preventDefault();
    };
    doc.addEventListener('copy', listener);
    documentListeners.set(doc, { count: 1, listener });
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = documentListeners.get(doc);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      doc.removeEventListener('copy', current.listener);
      documentListeners.delete(doc);
    }
  };
}
