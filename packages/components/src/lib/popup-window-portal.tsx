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
    };
    const sheets = new Map<Element, Element>();
    const mirrorStyles = () => {
      const styleElements = new Set(source.head.querySelectorAll('link[rel="stylesheet"], style'));
      for (const [original, copy] of sheets) {
        if (!styleElements.has(original)) {
          copy.remove();
          sheets.delete(original);
        }
      }
      for (const original of styleElements) {
        const copy = sheets.get(original);
        if (copy) {
          if (original.tagName === 'STYLE') copy.textContent = original.textContent;
          continue;
        }
        const imported = ownerDocument.importNode(original, true);
        if (imported.tagName === 'LINK') {
          imported.setAttribute('href', (original as HTMLLinkElement).href);
        }
        sheets.set(original, imported);
        ownerDocument.head.append(imported);
      }
    };
    mirrorAppearance();
    mirrorStyles();
    const appearanceObserver = new MutationObserver(mirrorAppearance);
    appearanceObserver.observe(source.documentElement, { attributes: true });
    const styleObserver = new MutationObserver(mirrorStyles);
    styleObserver.observe(source.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      appearanceObserver.disconnect();
      styleObserver.disconnect();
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
