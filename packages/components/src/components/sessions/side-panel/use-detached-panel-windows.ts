import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { isElectronRenderer } from '@/lib/electron';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { getSidePanelDefinition, type SidePanelKind } from './registry';

export type DetachedPanelWindowEntry = {
  readonly tabId: string;
  readonly kind: SidePanelKind;
  readonly windowName?: string;
  readonly popup: Window;
};

export type DetachPanelWindowCoords = {
  readonly screenX?: number;
  readonly screenY?: number;
};

export function useDetachedPanelWindows(options: {
  /** Reset key (e.g. parent sessionId): switching sessions closes popups cleanly. */
  resetKey: string;
  /** Called when the user closes a detached OS window directly (not via Dock Back). */
  onUserClosedDetachedWindow: (tabId: string, kind: SidePanelKind) => void;
}) {
  const { resetKey, onUserClosedDetachedWindow } = options;
  const [entries, setEntries] = useState<DetachedPanelWindowEntry[]>([]);
  const entriesRef = useRef<DetachedPanelWindowEntry[]>(entries);
  entriesRef.current = entries;

  const callbackRef = useRef(onUserClosedDetachedWindow);
  callbackRef.current = onUserClosedDetachedWindow;

  // Tracks popups we intentionally closed (dock back, session switch, unmount) so
  // their `pagehide` handler does not fire `onUserClosedDetachedWindow`.
  const programmaticClosePopupsRef = useRef(new WeakSet<Window>());
  const openingTabIdsRef = useRef(new Set<string>());
  const activeResetKeyRef = useRef(resetKey);

  const closePopupProgrammatically = useCallback((entry: DetachedPanelWindowEntry) => {
    programmaticClosePopupsRef.current.add(entry.popup);
    if (!entry.popup.closed) {
      entry.popup.close();
    }
  }, []);

  const closeAllDetachedWindows = useCallback(() => {
    const current = entriesRef.current;
    if (current.length === 0) return;
    for (const entry of current) {
      closePopupProgrammatically(entry);
    }
    setEntries([]);
  }, [closePopupProgrammatically]);

  // Switching parent session closes any detached popups belonging to the previous
  // session (leaving their underlying tabs intact in the previous session's state).
  useEffect(() => {
    if (activeResetKeyRef.current !== resetKey) {
      activeResetKeyRef.current = resetKey;
      closeAllDetachedWindows();
    }
  }, [closeAllDetachedWindows, resetKey]);

  // Clean up all detached popups if the opener page unloads or unmounts.
  useEffect(() => {
    const handleOpenerUnload = () => {
      const current = entriesRef.current;
      if (current.length === 0) return;
      for (const entry of current) {
        programmaticClosePopupsRef.current.add(entry.popup);
      }
      flushSync(() => setEntries([]));
      for (const entry of current) {
        if (!entry.popup.closed) entry.popup.close();
      }
    };
    window.addEventListener('pagehide', handleOpenerUnload);
    return () => {
      window.removeEventListener('pagehide', handleOpenerUnload);
      for (const entry of entriesRef.current) {
        closePopupProgrammatically(entry);
      }
    };
  }, [closePopupProgrammatically]);

  const focusDetachedTab = useCallback((tabId: string): boolean => {
    const existing = entriesRef.current.find((entry) => entry.tabId === tabId);
    if (!existing || existing.popup.closed) return false;
    if (existing.windowName && isElectronRenderer()) {
      void getIpcServices()
        ?.app.updateDetachedPanelWindow(existing.windowName, { type: 'focus' })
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
        const defaults = getSidePanelDefinition(kind).detachedWindowDefaults;
        let windowName: string | undefined;
        let popup: Window | null = null;

        const appIpc = isElectronRenderer() ? getIpcServices()?.app : undefined;
        if (appIpc) {
          const preparedName = await appIpc.prepareDetachedPanelWindow({
            title,
            width: defaults.width,
            height: defaults.height,
            minWidth: defaults.minWidth,
            minHeight: defaults.minHeight,
            ...(typeof coords?.screenX === 'number' && Number.isFinite(coords.screenX)
              ? { screenX: coords.screenX }
              : {}),
            ...(typeof coords?.screenY === 'number' && Number.isFinite(coords.screenY)
              ? { screenY: coords.screenY }
              : {}),
          });
          if (!preparedName || activeResetKeyRef.current !== openingResetKey) {
            return false;
          }
          windowName = preparedName;
          popup = window.open('about:blank', preparedName);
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
          popup = window.open('about:blank', `lody-panel-${tabId}`, features);
        }

        if (!popup) return false;
        if (activeResetKeyRef.current !== openingResetKey) {
          programmaticClosePopupsRef.current.add(popup);
          popup.close();
          return false;
        }

        const entry: DetachedPanelWindowEntry = { tabId, kind, windowName, popup };
        popup.addEventListener(
          'pagehide',
          () => {
            const wasProgrammatic = programmaticClosePopupsRef.current.has(popup!);
            flushSync(() => {
              setEntries((current) => current.filter((item) => item.popup !== popup));
            });
            if (!wasProgrammatic && activeResetKeyRef.current === openingResetKey) {
              callbackRef.current(tabId, kind);
            }
          },
          { once: true }
        );

        setEntries((current) => [
          ...current.filter((item) => item.tabId !== tabId),
          entry,
        ]);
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

  return {
    detachedWindows: entries,
    detachedTabIds,
    detachTab,
    dockTab,
    focusDetachedTab,
    closeAllDetachedWindows,
  };
}
