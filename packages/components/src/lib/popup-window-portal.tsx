import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { isDomElement } from '@lody/ui/dom-realm';
import { installFocusModality, reapplyFocusModality } from '@lody/ui/focus-modality';
import { ModalContainerProvider, PopupContainerProvider } from '@lody/ui/popup-container';
import { installScrollbarPresence } from '@lody/ui/scrollbar-presence';
import { ElectronFullscreenContext } from '@/lib/electron';
import { onIpcEvent } from '@/lib/electron-ipc-client';
import { installResizeObserverLoopErrorHandler } from '@/lib/resize-observer';

type PopupWindowHost =
  | { readonly host: 'electron'; readonly windowName: string }
  | { readonly host: 'browser' };

export type PopupWindowTarget = PopupWindowHost & { readonly popup: Window };

export type PopupWindowContextValue = PopupWindowHost & {
  readonly ownerWindow: Window;
  readonly ownerDocument: Document;
};

type RealmWindow = Window & {
  readonly CSSStyleSheet?: typeof CSSStyleSheet;
};

const PopupWindowContext = createContext<PopupWindowContextValue | null>(null);

export const usePopupWindow = (): PopupWindowContextValue | null => useContext(PopupWindowContext);

export const useOwnerDocument = (): Document | null =>
  usePopupWindow()?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);

const MIRRORED_STYLE_ATTR = 'data-lody-mirrored-style';
const SCOPED_STYLE_ID_ATTR = 'data-lody-style-id';

function readStyleText(element: HTMLStyleElement): string {
  if (element.textContent) return element.textContent;
  try {
    const rules = element.sheet?.cssRules;
    if (!rules || rules.length === 0) return '';
    return Array.from(rules, (rule) => rule.cssText).join('\n');
  } catch {
    return '';
  }
}

function isStylesheetOrStyleNode(node: Node): boolean {
  if (!isDomElement(node)) return false;
  return (
    node.tagName === 'STYLE' ||
    (node.tagName === 'LINK' && (node as HTMLLinkElement).rel === 'stylesheet')
  );
}

function containsStylesheetOrStyleNode(node: Node): boolean {
  if (isStylesheetOrStyleNode(node)) return true;
  if (!isDomElement(node)) return false;
  return node.querySelector?.('link[rel="stylesheet"], style') !== null;
}

function mutationsTouchStyles(mutations: readonly MutationRecord[]): boolean {
  for (const mutation of mutations) {
    if (mutation.type === 'characterData') {
      if (mutation.target.parentElement?.tagName === 'STYLE') return true;
      continue;
    }
    if (mutation.type === 'attributes') {
      if (
        isDomElement(mutation.target) &&
        (mutation.target.tagName === 'LINK' || mutation.target.tagName === 'STYLE')
      ) {
        return true;
      }
      continue;
    }
    if (isDomElement(mutation.target) && mutation.target.tagName === 'STYLE') {
      return true;
    }
    for (const node of mutation.addedNodes) {
      if (containsStylesheetOrStyleNode(node)) return true;
    }
    for (const node of mutation.removedNodes) {
      if (containsStylesheetOrStyleNode(node)) return true;
    }
  }
  return false;
}

type SourceDocumentMirrorSubscriber = {
  readonly onAppearance: () => void;
  readonly onStyles: (styleElements: readonly Element[]) => void;
};

type SourceDocumentMirrorHub = {
  readonly subscribers: Set<SourceDocumentMirrorSubscriber>;
  readonly disconnect: () => void;
};

const sourceMirrorHubs = new WeakMap<Document, SourceDocumentMirrorHub>();

/**
 * Production builds move the entry `<link rel="stylesheet">` to the end of
 * `<body>` via `vite-boot-shell.ts`, so mirror across the full document in
 * exact cascade order.
 */
function collectDocumentStyles(source: Document): Element[] {
  return Array.from(source.querySelectorAll('link[rel="stylesheet"], style'));
}

/**
 * Excludes per-window (`data-focus-modality`) and opener-only boot state
 * (`data-lody-boot-*`) so each popup owns its own modality and never inherits
 * main-window splash/boot flags.
 */
function shouldMirrorRootDataAttribute(name: string): boolean {
  if (!name.startsWith('data-')) return false;
  if (name === 'data-focus-modality') return false;
  if (name.startsWith('data-lody-boot-')) return false;
  return true;
}

function subscribeSourceDocumentMirror(
  source: Document,
  subscriber: SourceDocumentMirrorSubscriber
): () => void {
  let hub = sourceMirrorHubs.get(source);
  if (!hub) {
    const subscribers = new Set<SourceDocumentMirrorSubscriber>();
    const notifyAppearance = () => {
      for (const item of subscribers) {
        try {
          item.onAppearance();
        } catch (error) {
          console.error('[PopupWindowShell] Popup appearance mirror failed', error);
        }
      }
    };
    const appearanceObserver = new MutationObserver(notifyAppearance);
    appearanceObserver.observe(source.documentElement, { attributes: true });
    appearanceObserver.observe(source.body, { attributes: true, attributeFilter: ['class'] });

    const observedBodyNodes = new Map<Element, MutationObserver>();
    const notifyStylesIfRelevant = (mutations: MutationRecord[]) => {
      if (!mutationsTouchStyles(mutations)) return;
      syncObservedBodyNodes();
      const styleElements = collectDocumentStyles(source);
      for (const item of subscribers) {
        try {
          item.onStyles(styleElements);
        } catch (error) {
          console.error('[PopupWindowShell] Popup stylesheet mirror failed', error);
        }
      }
    };
    const syncObservedBodyNodes = () => {
      const currentBodyNodes = new Set<Element>(
        source.body.querySelectorAll('link[rel="stylesheet"], style')
      );
      for (const [node, observer] of observedBodyNodes) {
        if (!currentBodyNodes.has(node)) {
          observer.disconnect();
          observedBodyNodes.delete(node);
        }
      }
      for (const node of currentBodyNodes) {
        if (observedBodyNodes.has(node)) continue;
        const observer = new MutationObserver(notifyStylesIfRelevant);
        observer.observe(
          node,
          node.tagName === 'STYLE'
            ? { childList: true, characterData: true, attributes: true, attributeFilter: ['media', 'disabled'] }
            : { attributes: true, attributeFilter: ['href', 'rel', 'media', 'disabled'] }
        );
        observedBodyNodes.set(node, observer);
      }
    };
    const headStyleObserver = new MutationObserver(notifyStylesIfRelevant);
    headStyleObserver.observe(source.head, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['href', 'rel', 'media', 'disabled'],
    });
    const bodyStyleObserver = new MutationObserver(notifyStylesIfRelevant);
    bodyStyleObserver.observe(source.body, { childList: true });
    syncObservedBodyNodes();

    hub = {
      subscribers,
      disconnect: () => {
        appearanceObserver.disconnect();
        headStyleObserver.disconnect();
        bodyStyleObserver.disconnect();
        for (const observer of observedBodyNodes.values()) observer.disconnect();
        observedBodyNodes.clear();
      },
    };
    sourceMirrorHubs.set(source, hub);
  }

  hub.subscribers.add(subscriber);
  return () => {
    const current = sourceMirrorHubs.get(source);
    if (!current) return;
    current.subscribers.delete(subscriber);
    if (current.subscribers.size === 0) {
      current.disconnect();
      sourceMirrorHubs.delete(source);
    }
  };
}

function readAdoptedStyleSheetTexts(source: Document): string[] | null {
  const sourceSheets = source.adoptedStyleSheets;
  if (!Array.isArray(sourceSheets)) return null;
  const texts: string[] = [];
  for (const sheet of sourceSheets) {
    try {
      texts.push(Array.from(sheet.cssRules, (rule) => rule.cssText).join('\n'));
    } catch {
      continue;
    }
  }
  return texts;
}

/**
 * Skips mirroring `<style data-href>` (React 19 / Base UI native hoisting) or
 * `<style data-lody-style-id>` (per-document feature styles) when the popup
 * head already owns a non-mirrored copy.
 */
function hasOwnedStyleWithAttr(
  ownerDocument: Document,
  attrName: string,
  attrValue: string
): boolean {
  for (const node of ownerDocument.head.querySelectorAll(`style[${attrName}]`)) {
    if (node.getAttribute(attrName) === attrValue && !node.hasAttribute(MIRRORED_STYLE_ATTR)) {
      return true;
    }
  }
  return false;
}

function waitForPopupStylesheets(
  ownerDocument: Document,
  signal: AbortSignal,
  timeoutMs = 300
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  const pending = Array.from(
    ownerDocument.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')
  ).filter((link) => {
    try {
      return link.sheet === null;
    } catch {
      return false;
    }
  });
  if (pending.length === 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let remaining = pending.length;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const onOne = () => {
      remaining -= 1;
      if (remaining <= 0) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    signal.addEventListener('abort', finish, { once: true });
    for (const link of pending) {
      link.addEventListener('load', onOne, { once: true, signal });
      link.addEventListener('error', onOne, { once: true, signal });
    }
  });
}

/**
 * Mirrors source document appearance, stylesheets, adopted stylesheets, and
 * document-level UI behaviors (`focus-modality`, `scrollbar-presence`, and
 * ResizeObserver loop error suppression) into an `about:blank` popup window.
 *
 * Returns a synchronous disposer that removes mirrored nodes/sheets and aborts
 * pending stylesheet-load listeners so remounts (including React StrictMode)
 * never accumulate duplicate styles.
 */
export function attachPopupDocumentMirror(
  source: Document,
  popup: Window,
  options?: { readonly onStylesReady?: () => void }
): () => void {
  const ownerDocument = popup.document;
  const controller = new AbortController();
  const uninstallFocusModality = installFocusModality(ownerDocument);
  const uninstallScrollbarPresence = installScrollbarPresence(ownerDocument);
  const uninstallResizeObserverGuard = installResizeObserverLoopErrorHandler(popup);
  const mirroredRootDataAttrs = new Set<string>();
  const sheets = new Map<Element, Element>();
  let mirroredAdoptedSheets: CSSStyleSheet[] = [];
  let lastAdoptedKey = '';

  let mirroredColorSchemeMeta: Element | null = null;
  const sourceColorSchemeMeta = source.head.querySelector('meta[name="color-scheme"]');
  if (sourceColorSchemeMeta && !ownerDocument.head.querySelector('meta[name="color-scheme"]')) {
    mirroredColorSchemeMeta = ownerDocument.importNode(sourceColorSchemeMeta, true);
    ownerDocument.head.append(mirroredColorSchemeMeta);
  }

  const mirrorAppearance = () => {
    const root = source.documentElement;
    const targetRoot = ownerDocument.documentElement;
    targetRoot.className = root.className;
    targetRoot.style.cssText = root.style.cssText;
    reapplyFocusModality(ownerDocument);
    targetRoot.lang = root.lang;
    targetRoot.dir = root.dir;

    const nextDataAttrs = new Set<string>();
    for (const attr of Array.from(root.attributes)) {
      if (!shouldMirrorRootDataAttribute(attr.name)) continue;
      nextDataAttrs.add(attr.name);
      if (targetRoot.getAttribute(attr.name) !== attr.value) {
        targetRoot.setAttribute(attr.name, attr.value);
      }
    }
    for (const attrName of mirroredRootDataAttrs) {
      if (!nextDataAttrs.has(attrName)) {
        targetRoot.removeAttribute(attrName);
      }
    }
    mirroredRootDataAttrs.clear();
    for (const attrName of nextDataAttrs) mirroredRootDataAttrs.add(attrName);

    ownerDocument.body.className = source.body.className;
    ownerDocument.body.style.margin = '0';
  };

  const syncAdoptedStyleSheets = () => {
    if (!('adoptedStyleSheets' in ownerDocument)) return;
    const texts = readAdoptedStyleSheetTexts(source);
    if (!texts) return;
    const nextKey = texts.join('\0');
    if (nextKey === lastAdoptedKey) return;
    lastAdoptedKey = nextKey;

    const previousSet = new Set(mirroredAdoptedSheets);
    const existingUnmirrored = ownerDocument.adoptedStyleSheets.filter((s) => !previousSet.has(s));
    const SheetCtor = (popup as RealmWindow).CSSStyleSheet;
    const nextSheets: CSSStyleSheet[] = [];
    if (typeof SheetCtor === 'function') {
      for (const cssText of texts) {
        try {
          const copy = new SheetCtor();
          copy.replaceSync(cssText);
          nextSheets.push(copy);
        } catch {
          continue;
        }
      }
    }
    mirroredAdoptedSheets = nextSheets;
    ownerDocument.adoptedStyleSheets = [...existingUnmirrored, ...nextSheets];
  };

  const mirrorStyles = (styleElements: readonly Element[]) => {
    const styleSet = new Set(styleElements);
    for (const [original, copy] of sheets) {
      if (!styleSet.has(original)) {
        copy.remove();
        sheets.delete(original);
      }
    }
    for (let index = 0; index < styleElements.length; index += 1) {
      const original = styleElements[index]!;
      const isStyle = original.tagName === 'STYLE';
      const dataHref = isStyle ? original.getAttribute('data-href') : null;
      const scopedId = isStyle ? original.getAttribute(SCOPED_STYLE_ID_ATTR) : null;
      if (
        (dataHref && hasOwnedStyleWithAttr(ownerDocument, 'data-href', dataHref)) ||
        (scopedId && hasOwnedStyleWithAttr(ownerDocument, SCOPED_STYLE_ID_ATTR, scopedId))
      ) {
        const staleCopy = sheets.get(original);
        if (staleCopy) {
          staleCopy.remove();
          sheets.delete(original);
        }
        continue;
      }
      const copy = sheets.get(original);
      if (copy) {
        if (isStyle) {
          const nextText = readStyleText(original as HTMLStyleElement);
          if (copy.textContent !== nextText) copy.textContent = nextText;
        } else if (original.tagName === 'LINK') {
          const sourceLink = original as HTMLLinkElement;
          const copyLink = copy as HTMLLinkElement;
          if (copyLink.getAttribute('href') !== sourceLink.href) {
            copyLink.setAttribute('href', sourceLink.href);
          }
          if (copyLink.media !== sourceLink.media) copyLink.media = sourceLink.media;
          if (copyLink.disabled !== sourceLink.disabled) copyLink.disabled = sourceLink.disabled;
        }
        continue;
      }
      const imported = ownerDocument.importNode(original, true) as Element;
      imported.setAttribute(MIRRORED_STYLE_ATTR, '');
      if (imported.tagName === 'LINK') {
        const sourceLink = original as HTMLLinkElement;
        const importedLink = imported as HTMLLinkElement;
        importedLink.setAttribute('href', sourceLink.href);
        if (sourceLink.disabled) importedLink.disabled = true;
      } else if (imported.tagName === 'STYLE' && !imported.textContent) {
        imported.textContent = readStyleText(original as HTMLStyleElement);
      }
      let anchor: Element | null = null;
      for (let nextIndex = index + 1; nextIndex < styleElements.length; nextIndex += 1) {
        const nextCopy = sheets.get(styleElements[nextIndex]!);
        if (nextCopy && nextCopy.parentNode === ownerDocument.head) {
          anchor = nextCopy;
          break;
        }
      }
      sheets.set(original, imported);
      if (anchor) {
        ownerDocument.head.insertBefore(imported, anchor);
      } else {
        ownerDocument.head.append(imported);
      }
    }
    syncAdoptedStyleSheets();
  };

  mirrorAppearance();
  mirrorStyles(collectDocumentStyles(source));
  if (options?.onStylesReady) {
    void waitForPopupStylesheets(ownerDocument, controller.signal).then(() => {
      if (!controller.signal.aborted && !popup.closed) {
        options.onStylesReady?.();
      }
    });
  }
  const unsubscribe = subscribeSourceDocumentMirror(source, {
    onAppearance: mirrorAppearance,
    onStyles: mirrorStyles,
  });

  return () => {
    controller.abort();
    unsubscribe();
    uninstallResizeObserverGuard();
    uninstallScrollbarPresence();
    uninstallFocusModality();
    if (!popup.closed) {
      for (const copy of sheets.values()) copy.remove();
      mirroredColorSchemeMeta?.remove();
      if (mirroredAdoptedSheets.length > 0 && 'adoptedStyleSheets' in ownerDocument) {
        const ownedSet = new Set(mirroredAdoptedSheets);
        ownerDocument.adoptedStyleSheets = ownerDocument.adoptedStyleSheets.filter(
          (sheet) => !ownedSet.has(sheet)
        );
      }
    }
    sheets.clear();
    mirroredAdoptedSheets = [];
  };
}

export function PopupWindowShell({
  target,
  title,
  onStylesReady,
  children,
}: {
  target: PopupWindowTarget;
  title: string;
  onStylesReady?: () => void;
  children: ReactNode | ((state: { fullscreen: boolean }) => ReactNode);
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const { popup } = target;
  const ownerDocument = popup.document;
  const electronWindowName = target.host === 'electron' ? target.windowName : null;
  const onStylesReadyRef = useRef(onStylesReady);
  onStylesReadyRef.current = onStylesReady;

  useEffect(() => {
    setFullscreen(false);
    if (!electronWindowName) return undefined;
    return onIpcEvent('app.companionFullscreen', (event) => {
      if (event.name === electronWindowName) setFullscreen(event.fullscreen);
    });
  }, [electronWindowName]);

  useLayoutEffect(() => {
    ownerDocument.title = title;
  }, [ownerDocument, title]);

  useLayoutEffect(
    () =>
      attachPopupDocumentMirror(window.document, popup, {
        onStylesReady: () => onStylesReadyRef.current?.(),
      }),
    [popup]
  );

  const contextValue = useMemo<PopupWindowContextValue>(
    () =>
      electronWindowName
        ? { host: 'electron', windowName: electronWindowName, ownerWindow: popup, ownerDocument }
        : { host: 'browser', ownerWindow: popup, ownerDocument },
    [electronWindowName, ownerDocument, popup]
  );

  return (
    <ElectronFullscreenContext.Provider value={fullscreen}>
      <PopupWindowContext.Provider value={contextValue}>
        <ModalContainerProvider container={ownerDocument.body}>
          <PopupContainerProvider container={ownerDocument.body}>
            {typeof children === 'function' ? children({ fullscreen }) : children}
          </PopupContainerProvider>
        </ModalContainerProvider>
      </PopupWindowContext.Provider>
    </ElectronFullscreenContext.Provider>
  );
}
