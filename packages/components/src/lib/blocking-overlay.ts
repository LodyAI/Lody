export const MODAL_ANCESTOR_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], [data-lody-dialog-content], [cmdk-root]';

export const MODAL_OVERLAY_SELECTOR =
  '[role="dialog"][data-state="open"], [role="dialog"][data-open], ' +
  '[role="alertdialog"][data-state="open"], [role="alertdialog"][data-open], ' +
  '[aria-modal="true"]:not([data-state="closed"]):not([data-closed]), [cmdk-root]';

export const BLOCKING_LAYER_SELECTOR =
  `${MODAL_OVERLAY_SELECTOR}, ` +
  '[role="menu"][data-state="open"], [role="menu"][data-open], ' +
  '[role="listbox"][data-state="open"], [role="listbox"][data-open], ' +
  '[role="presentation"][data-open] [role="listbox"]';

const OBSERVED_OVERLAY_ATTRIBUTES = [
  'data-state',
  'data-open',
  'data-closed',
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

function isBlockingOverlayVisible(element: HTMLElement): boolean {
  if (!element.isConnected || element.closest('[hidden], [inert], [aria-hidden="true"]')) {
    return false;
  }
  // Base UI popovers, menus, and dialogs mount at `opacity: 0` (`data-starting-style` and
  // unpositioned floating styles) and fade in via CSS transitions without further attribute
  // mutations, so `checkOpacity: true` misses them for their entire open lifetime in Chromium.
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ checkVisibilityCSS: true });
  }
  return true;
}

export function hasBlockingOverlay(
  doc: Document,
  options: {
    readonly includeMenus?: boolean;
    readonly checkVisibility?: boolean;
    /** Overlays that this caller may open over. */
    readonly except?: string;
  } = {}
): boolean {
  const selector = options.includeMenus ? BLOCKING_LAYER_SELECTOR : MODAL_OVERLAY_SELECTOR;
  const matches = Array.from(doc.querySelectorAll<HTMLElement>(selector)).filter(
    (element) => !options.except || !element.matches(options.except)
  );
  if (options.checkVisibility === false) return matches.length > 0;
  return matches.some(isBlockingOverlayVisible);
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
