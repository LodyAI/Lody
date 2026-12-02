import { createContext, useContext } from 'react';

export type DetachedWindowContextValue = {
  /** Electron companion window name (undefined for non-Electron popups). */
  readonly windowName?: string;
  readonly ownerWindow: Window;
  readonly ownerDocument: Document;
};

export const DetachedWindowContext = createContext<DetachedWindowContextValue | null>(null);

export const useDetachedWindow = (): DetachedWindowContextValue | null =>
  useContext(DetachedWindowContext);
