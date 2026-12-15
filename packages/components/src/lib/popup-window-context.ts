import { createContext, useContext } from 'react';
import * as clipboard from './clipboard';

type WindowClipboard = {
  copyTextToClipboard(text: string): Promise<void>;
  writeTextToClipboard(text: string): Promise<boolean>;
  readTextFromClipboard(): Promise<string | null>;
};

// Bind once per portal. Async actions keep their originating window even if focus moves.
export function createWindowClipboard(ownerWindow: Window): WindowClipboard {
  return {
    copyTextToClipboard: (text) => clipboard.copyTextToClipboard(text, ownerWindow),
    writeTextToClipboard: (text) => clipboard.writeTextToClipboard(text, ownerWindow),
    readTextFromClipboard: () => clipboard.readTextFromClipboard(ownerWindow),
  };
}

type PopupWindowHost =
  | { readonly host: 'electron'; readonly windowName: string }
  | { readonly host: 'browser' };

export type PopupWindowTarget = PopupWindowHost & { readonly popup: Window };

export type PopupWindowContextValue = PopupWindowHost & {
  readonly ownerWindow: Window;
  readonly ownerDocument: Document;
  readonly clipboard: WindowClipboard;
};

export const PopupWindowContext = createContext<PopupWindowContextValue | null>(null);

export const usePopupWindow = (): PopupWindowContextValue | null => useContext(PopupWindowContext);

export const useOwnerDocument = (): Document | null =>
  usePopupWindow()?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);

export const useWindowClipboard = (): WindowClipboard => usePopupWindow()?.clipboard ?? clipboard;
