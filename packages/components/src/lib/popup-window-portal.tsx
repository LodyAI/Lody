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
import { ModalContainerProvider, PopupContainerProvider } from '@lody/ui/popup-container';
import { ElectronFullscreenContext } from '@/lib/electron';
import { onIpcEvent } from '@/lib/electron-ipc-client';

export type PopupWindowTarget =
  | {
      readonly host: 'electron';
      readonly windowName: string;
      readonly popup: Window;
    }
  | {
      readonly host: 'browser';
      readonly popup: Window;
    };

export type PopupWindowContextValue =
  | {
      readonly host: 'electron';
      readonly windowName: string;
      readonly ownerWindow: Window;
      readonly ownerDocument: Document;
    }
  | {
      readonly host: 'browser';
      readonly ownerWindow: Window;
      readonly ownerDocument: Document;
    };

const PopupWindowContext = createContext<PopupWindowContextValue | null>(null);

export const usePopupWindow = (): PopupWindowContextValue | null => useContext(PopupWindowContext);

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
  if (node.nodeType !== 1) return false;
  const element = node as Element;
  return (
    element.tagName === 'STYLE' ||
    (element.tagName === 'LINK' && (element as HTMLLinkElement).rel === 'stylesheet')
  );
}

function mutationsTouchStyles(mutations: readonly MutationRecord[]): boolean {
  for (const mutation of mutations) {
    if (mutation.type === 'characterData') {
      if (mutation.target.parentElement?.tagName === 'STYLE') return true;
      continue;
    }
    for (const node of mutation.addedNodes) {
      if (isStylesheetOrStyleNode(node)) return true;
    }
    for (const node of mutation.removedNodes) {
      if (isStylesheetOrStyleNode(node)) return true;
    }
  }
  return false;
}

type SourceDocumentMirrorSubscriber = {
  onAppearance: () => void;
  onStyles: (styleElements: ReadonlySet<Element>) => void;
};

type SourceDocumentMirrorHub = {
  subscribers: Set<SourceDocumentMirrorSubscriber>;
  disconnect: () => void;
};

const sourceMirrorHubs = new WeakMap<Document, SourceDocumentMirrorHub>();

function collectDocumentStyles(source: Document): Set<Element> {
  // Production builds move the entry `<link rel="stylesheet">` to the end
  // of `<body>` via `vite-boot-shell.ts`, so mirror across the full document.
  return new Set(source.querySelectorAll('link[rel="stylesheet"], style'));
}

function subscribeSourceDocumentMirror(
  source: Document,
  subscriber: SourceDocumentMirrorSubscriber
): () => void {
  let hub = sourceMirrorHubs.get(source);
  if (!hub) {
    const subscribers = new Set<SourceDocumentMirrorSubscriber>();
    const appearanceObserver = new MutationObserver(() => {
      for (const item of subscribers) item.onAppearance();
    });
    appearanceObserver.observe(source.documentElement, { attributes: true });
    appearanceObserver.observe(source.body, { attributes: true, attributeFilter: ['class'] });

    const notifyStylesIfRelevant = (mutations: MutationRecord[]) => {
      if (!mutationsTouchStyles(mutations)) return;
      const styleElements = collectDocumentStyles(source);
      for (const item of subscribers) item.onStyles(styleElements);
    };
    const headStyleObserver = new MutationObserver(notifyStylesIfRelevant);
    headStyleObserver.observe(source.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    const bodyStyleObserver = new MutationObserver(notifyStylesIfRelevant);
    bodyStyleObserver.observe(source.body, { childList: true });

    hub = {
      subscribers,
      disconnect: () => {
        appearanceObserver.disconnect();
        headStyleObserver.disconnect();
        bodyStyleObserver.disconnect();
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

function waitForPopupStylesheets(ownerDocument: Document, timeoutMs = 300): Promise<void> {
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
      for (const link of pending) {
        link.removeEventListener('load', onOne);
        link.removeEventListener('error', onOne);
      }
      resolve();
    };
    const onOne = () => {
      remaining -= 1;
      if (remaining <= 0) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    for (const link of pending) {
      link.addEventListener('load', onOne, { once: true });
      link.addEventListener('error', onOne, { once: true });
    }
  });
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
    if (!electronWindowName) return undefined;
    return onIpcEvent('app.companionFullscreen', (event) => {
      if (event.name === electronWindowName) setFullscreen(event.fullscreen);
    });
  }, [electronWindowName]);

  useLayoutEffect(() => {
    ownerDocument.title = title;
  }, [ownerDocument, title]);

  useLayoutEffect(() => {
    const source = window.document;
    const mirrorAppearance = () => {
      const root = source.documentElement;
      ownerDocument.documentElement.className = root.className;
      ownerDocument.documentElement.style.cssText = root.style.cssText;
      ownerDocument.documentElement.lang = root.lang;
      ownerDocument.documentElement.dir = root.dir;
      ownerDocument.body.className = source.body.className;
      ownerDocument.body.style.margin = '0';
    };
    const sheets = new Map<Element, Element>();
    const mirrorStyles = (styleElements: ReadonlySet<Element>) => {
      for (const [original, copy] of sheets) {
        if (!styleElements.has(original)) {
          copy.remove();
          sheets.delete(original);
        }
      }
      for (const original of styleElements) {
        const copy = sheets.get(original);
        if (copy) {
          if (original.tagName === 'STYLE') {
            const nextText = readStyleText(original as HTMLStyleElement);
            if (copy.textContent !== nextText) copy.textContent = nextText;
          }
          continue;
        }
        const imported = ownerDocument.importNode(original, true);
        if (imported.tagName === 'LINK') {
          imported.setAttribute('href', (original as HTMLLinkElement).href);
        } else if (imported.tagName === 'STYLE' && !imported.textContent) {
          imported.textContent = readStyleText(original as HTMLStyleElement);
        }
        sheets.set(original, imported);
        ownerDocument.head.append(imported);
      }
    };
    let cancelled = false;
    mirrorAppearance();
    mirrorStyles(collectDocumentStyles(source));
    if (onStylesReadyRef.current) {
      void waitForPopupStylesheets(ownerDocument).then(() => {
        if (!cancelled && !popup.closed) {
          onStylesReadyRef.current?.();
        }
      });
    }
    const unsubscribe = subscribeSourceDocumentMirror(source, {
      onAppearance: mirrorAppearance,
      onStyles: mirrorStyles,
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [ownerDocument, popup]);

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
