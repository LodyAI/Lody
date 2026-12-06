import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { ModalContainerProvider, PopupContainerProvider } from '@lody/ui/popup-container';
import { ElectronFullscreenContext, isElectronRenderer } from '@/lib/electron';
import { onIpcEvent } from '@/lib/electron-ipc-client';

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

export function waitForPopupStylesheets(ownerDocument: Document, timeoutMs = 300): Promise<void> {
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
  popup,
  windowName,
  title,
  children,
}: {
  popup: Window;
  windowName?: string;
  title: string;
  children: ReactNode | ((state: { fullscreen: boolean }) => ReactNode);
}) {
  const [fullscreen, setFullscreen] = useState(false);
  const electron = isElectronRenderer();
  const ownerDocument = popup.document;

  useEffect(() => {
    if (!windowName || !electron) return undefined;
    return onIpcEvent('app.companionFullscreen', (event) => {
      if (event.name === windowName) setFullscreen(event.fullscreen);
    });
  }, [electron, windowName]);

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
    const mirrorStyles = () => {
      // Production builds move the entry `<link rel="stylesheet">` to the end
      // of `<body>` via `vite-boot-shell.ts`, so mirror across the full document.
      const styleElements = new Set(source.querySelectorAll('link[rel="stylesheet"], style'));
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
    mirrorAppearance();
    mirrorStyles();
    const appearanceObserver = new MutationObserver(mirrorAppearance);
    appearanceObserver.observe(source.documentElement, { attributes: true });
    appearanceObserver.observe(source.body, { attributes: true, attributeFilter: ['class'] });
    const headStyleObserver = new MutationObserver(mirrorStyles);
    headStyleObserver.observe(source.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    const bodyStyleObserver = new MutationObserver(mirrorStyles);
    bodyStyleObserver.observe(source.body, { childList: true });
    return () => {
      appearanceObserver.disconnect();
      headStyleObserver.disconnect();
      bodyStyleObserver.disconnect();
    };
  }, [ownerDocument]);

  const contextValue = useMemo<PopupWindowContextValue>(
    () =>
      windowName && electron
        ? { host: 'electron', windowName, ownerWindow: popup, ownerDocument }
        : { host: 'browser', ownerWindow: popup, ownerDocument },
    [electron, ownerDocument, popup, windowName]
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
