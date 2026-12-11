export const MODAL_OVERLAY_SELECTOR =
  '[role="dialog"][data-state="open"], [role="dialog"][data-open], ' +
  '[role="alertdialog"][data-state="open"], [role="alertdialog"][data-open], ' +
  '[aria-modal="true"]:not([data-state="closed"]), [cmdk-root]';

export const BLOCKING_LAYER_SELECTOR =
  `${MODAL_OVERLAY_SELECTOR}, ` +
  '[role="menu"][data-state="open"], [role="menu"][data-open], ' +
  '[role="listbox"][data-state="open"], [role="listbox"][data-open]';

const OBSERVED_OVERLAY_ATTRIBUTES = [
  'data-state',
  'data-open',
  'aria-modal',
  'role',
  'hidden',
  'inert',
  'aria-hidden',
];

export function isElementVisible(element: HTMLElement): boolean {
  if (!element.isConnected || element.closest('[hidden], [inert], [aria-hidden="true"]')) {
    return false;
  }
  return typeof element.checkVisibility === 'function'
    ? element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true })
    : element.getClientRects().length > 0;
}

export function hasBlockingOverlay(
  doc: Document,
  options: { readonly includeMenus?: boolean; readonly checkVisibility?: boolean } = {}
): boolean {
  const selector = options.includeMenus ? BLOCKING_LAYER_SELECTOR : MODAL_OVERLAY_SELECTOR;
  const matches = Array.from(doc.querySelectorAll<HTMLElement>(selector));
  if (options.checkVisibility === false) return matches.length > 0;
  return matches.some((element) => {
    if (!element.isConnected || element.closest('[hidden], [inert], [aria-hidden="true"]')) {
      return false;
    }
    // JSDOM and detached test fixtures may not implement layout rects; treat non-hidden
    // elements as visible unless explicit CSS visibility or checkVisibility says otherwise.
    if (typeof element.checkVisibility === 'function') {
      return element.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true });
    }
    return true;
  });
}

export function observeBlockingOverlay(
  doc: Document,
  onChange: (open: boolean) => void,
  options: { readonly includeMenus?: boolean; readonly checkVisibility?: boolean } = {}
): () => void {
  const update = () => onChange(hasBlockingOverlay(doc, options));
  update();
  const observer = new MutationObserver(update);
  observer.observe(doc.body, {
    attributes: true,
    attributeFilter: OBSERVED_OVERLAY_ATTRIBUTES,
    childList: true,
    subtree: true,
  });
  return () => observer.disconnect();
}
