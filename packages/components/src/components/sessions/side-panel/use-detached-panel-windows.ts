import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { isElectronRenderer } from '@/lib/electron';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { SIDE_PANEL_REGISTRY, type SidePanelKind } from './registry';

export type DetachedPanelWindowEntry =
  | {
      readonly host: 'electron';
      readonly tabId: string;
      readonly kind: SidePanelKind;
      readonly windowName: string;
      readonly popup: Window;
    }
  | {
      readonly host: 'browser';
      readonly tabId: string;
      readonly kind: SidePanelKind;
      readonly popup: Window;
    };

export type DetachPanelWindowCoords = {
  readonly screenX?: number;
  readonly screenY?: number;
};

export function useDetachedPanelWindows(options: {
  resetKey: string;
  onUserClosedDetachedWindow: (tabId: string, kind: SidePanelKind) => void;
}) {
  const { resetKey, onUserClosedDetachedWindow } = options;
  const [entries, setEntries] = useState<DetachedPanelWindowEntry[]>([]);
  const entriesRef = useRef<DetachedPanelWindowEntry[]>(entries);
  entriesRef.current = entries;

  const callbackRef = useRef(onUserClosedDetachedWindow);
  callbackRef.current = onUserClosedDetachedWindow;

  const programmaticClosePopupsRef = useRef(new WeakSet<Window>());
  const openingTabIdsRef = useRef(new Set<string>());
  const activeResetKeyRef = useRef(resetKey);

  const closePopupProgrammatically = useCallback((entry: DetachedPanelWindowEntry) => {
    programmaticClosePopupsRef.current.add(entry.popup);
    if (!entry.popup.closed) entry.popup.close();
  }, []);

  const closeAllDetachedWindows = useCallback(() => {
    const current = entriesRef.current;
    if (current.length === 0) return;
    for (const entry of current) closePopupProgrammatically(entry);
    setEntries([]);
  }, [closePopupProgrammatically]);

  useEffect(() => {
    if (activeResetKeyRef.current !== resetKey) {
      activeResetKeyRef.current = resetKey;
      closeAllDetachedWindows();
    }
  }, [closeAllDetachedWindows, resetKey]);

  useEffect(() => {
    const handleOpenerUnload = () => {
      const current = entriesRef.current;
      if (current.length === 0) return;
      for (const entry of current) programmaticClosePopupsRef.current.add(entry.popup);
      flushSync(() => setEntries([]));
      for (const entry of current) {
        if (!entry.popup.closed) entry.popup.close();
      }
    };
    window.addEventListener('pagehide', handleOpenerUnload);
    return () => {
      window.removeEventListener('pagehide', handleOpenerUnload);
      for (const entry of entriesRef.current) closePopupProgrammatically(entry);
    };
  }, [closePopupProgrammatically]);

  const focusDetachedTab = useCallback((tabId: string): boolean => {
    const existing = entriesRef.current.find((entry) => entry.tabId === tabId);
    if (!existing || existing.popup.closed) return false;
    if (existing.host === 'electron') {
      void getIpcServices()
        ?.app.updateDetachedPanelWindow(existing.windowName, { type: 'show' })
        .catch(() => existing.popup.focus());
    } else {
      existing.popup.focus();
    }
    return true;
  }, []);

  const dockTab = useCallback(
    (tabId: string) => {
      const existing = entriesRef.current.find((entry) => entry.tabId === tabId);
      if (!existing) return;
      closePopupProgrammatically(existing);
      setEntries((current) => current.filter((item) => item.tabId !== tabId));
    },
    [closePopupProgrammatically]
  );

  const renameDetachedTabId = useCallback((fromTabId: string, toTabId: string) => {
    if (fromTabId === toTabId) return;
    setEntries((current) =>
      current.map((entry) => (entry.tabId === fromTabId ? { ...entry, tabId: toTabId } : entry))
    );
  }, []);

  const detachTab = useCallback(
    async (
      tabId: string,
      kind: SidePanelKind,
      title: string,
      coords?: DetachPanelWindowCoords
    ): Promise<boolean> => {
      if (focusDetachedTab(tabId)) return true;
      if (openingTabIdsRef.current.has(tabId)) return false;
      openingTabIdsRef.current.add(tabId);
      const openingResetKey = activeResetKeyRef.current;
      try {
        const defaults = SIDE_PANEL_REGISTRY[kind].detachedWindowDefaults;
        const appIpc = isElectronRenderer() ? getIpcServices()?.app : undefined;
        let entry: DetachedPanelWindowEntry | null = null;

        if (appIpc) {
          const preparedName = await appIpc.prepareDetachedPanelWindow({
            title,
            width: defaults.width,
            height: defaults.height,
            minWidth: defaults.minWidth,
            minHeight: defaults.minHeight,
            ...(SIDE_PANEL_REGISTRY[kind].detachedShortcutPassthrough
              ? { shortcutPassthrough: true }
              : {}),
            ...(typeof coords?.screenX === 'number' && Number.isFinite(coords.screenX)
              ? { screenX: coords.screenX }
              : {}),
            ...(typeof coords?.screenY === 'number' && Number.isFinite(coords.screenY)
              ? { screenY: coords.screenY }
              : {}),
          });
          if (!preparedName || activeResetKeyRef.current !== openingResetKey) return false;
          const popup = window.open('about:blank', preparedName);
          if (popup) entry = { host: 'electron', tabId, kind, windowName: preparedName, popup };
        } else {
          const left =
            typeof coords?.screenX === 'number' && Number.isFinite(coords.screenX)
              ? Math.max(0, Math.round(coords.screenX - defaults.width / 2))
              : undefined;
          const top =
            typeof coords?.screenY === 'number' && Number.isFinite(coords.screenY)
              ? Math.max(0, Math.round(coords.screenY - 22))
              : undefined;
          const features = [
            'popup=yes',
            `width=${defaults.width}`,
            `height=${defaults.height}`,
            ...(left !== undefined ? [`left=${left}`] : []),
            ...(top !== undefined ? [`top=${top}`] : []),
          ].join(',');
          const popup = window.open('about:blank', `lody-panel-${tabId}`, features);
          if (popup) entry = { host: 'browser', tabId, kind, popup };
        }

        if (!entry) return false;
        const { popup } = entry;
        if (activeResetKeyRef.current !== openingResetKey) {
          programmaticClosePopupsRef.current.add(popup);
          popup.close();
          return false;
        }

        popup.addEventListener(
          'pagehide',
          () => {
            const wasProgrammatic = programmaticClosePopupsRef.current.has(popup);
            const latestTabId =
              entriesRef.current.find((item) => item.popup === popup)?.tabId ?? tabId;
            flushSync(() => {
              setEntries((current) => current.filter((item) => item.popup !== popup));
            });
            if (!wasProgrammatic && activeResetKeyRef.current === openingResetKey) {
              callbackRef.current(latestTabId, kind);
            }
          },
          { once: true }
        );

        setEntries((current) => [...current.filter((item) => item.tabId !== tabId), entry]);
        return true;
      } catch (error) {
        console.error('Failed to detach side panel tab into window', { tabId, kind, error });
        return false;
      } finally {
        openingTabIdsRef.current.delete(tabId);
      }
    },
    [focusDetachedTab]
  );

  const detachedTabIds = useMemo(() => new Set(entries.map((entry) => entry.tabId)), [entries]);

  return useMemo(
    () => ({
      detachedWindows: entries,
      detachedTabIds,
      detachTab,
      dockTab,
      focusDetachedTab,
      renameDetachedTabId,
      closeAllDetachedWindows,
    }),
    [
      closeAllDetachedWindows,
      detachTab,
      detachedTabIds,
      dockTab,
      entries,
      focusDetachedTab,
      renameDetachedTabId,
    ]
  );
}
