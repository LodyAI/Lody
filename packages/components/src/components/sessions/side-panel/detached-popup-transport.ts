import { isElectronRenderer } from '@/lib/electron';
import { getIpcServices } from '@/lib/electron-ipc-client';
import type { PopupWindowTarget } from '@/lib/popup-window-context';
import { SIDE_PANEL_REGISTRY, type SidePanelKind } from './registry';

export type DetachPanelWindowCoords = {
  readonly screenX?: number;
  readonly screenY?: number;
};

/**
 * Shared programmatic-close tracker across all detached panel popups.
 * Always mark a popup BEFORE calling `popup.close()` so its synchronous
 * `pagehide` handler knows not to treat the close as user-initiated.
 */
const programmaticClosePopups = new WeakSet<Window>();

export function markDetachedPopupProgrammaticClose(popup: Window): void {
  programmaticClosePopups.add(popup);
}

export function wasDetachedPopupProgrammaticallyClosed(popup: Window): boolean {
  return programmaticClosePopups.has(popup);
}

export function closeDetachedPopupProgrammatically(popup: Window): void {
  programmaticClosePopups.add(popup);
  if (!popup.closed) {
    popup.close();
  }
}

export function focusDetachedPopup(target: PopupWindowTarget): boolean {
  if (target.popup.closed) return false;
  if (target.host === 'electron') {
    void getIpcServices()
      ?.app.updateDetachedPanelWindow(target.windowName, { type: 'show' })
      .catch(() => target.popup.focus());
  } else {
    target.popup.focus();
  }
  return true;
}

function sanitizeBrowserWindowName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/gu, '_');
}

/**
 * Opens a detached panel window.
 *
 * Invariant: In non-Electron browsers, `window.open('about:blank', ...)` MUST
 * execute synchronously within the user gesture handler before any `await`,
 * otherwise popup blockers reject it. Only Electron awaits the main-process
 * `prepareDetachedPanelWindow` IPC before calling `window.open`.
 */
export async function openDetachedPopup(params: {
  readonly kind: SidePanelKind;
  readonly title: string;
  readonly browserWindowName: string;
  readonly coords?: DetachPanelWindowCoords;
  readonly isStillValid: () => boolean;
}): Promise<PopupWindowTarget | null> {
  const defaults = SIDE_PANEL_REGISTRY[params.kind].detachedWindowDefaults;
  const appIpc = isElectronRenderer() ? getIpcServices()?.app : undefined;

  let target: PopupWindowTarget | null = null;
  if (appIpc) {
    const preparedName = await appIpc.prepareDetachedPanelWindow({
      title: params.title,
      width: defaults.width,
      height: defaults.height,
      minWidth: defaults.minWidth,
      minHeight: defaults.minHeight,
      ...(SIDE_PANEL_REGISTRY[params.kind].detachedShortcutPassthrough
        ? { shortcutPassthrough: true }
        : {}),
      ...(typeof params.coords?.screenX === 'number' && Number.isFinite(params.coords.screenX)
        ? { screenX: params.coords.screenX }
        : {}),
      ...(typeof params.coords?.screenY === 'number' && Number.isFinite(params.coords.screenY)
        ? { screenY: params.coords.screenY }
        : {}),
    });
    if (!preparedName || !params.isStillValid()) return null;
    const popup = window.open('about:blank', preparedName);
    if (popup) target = { host: 'electron', windowName: preparedName, popup };
  } else {
    const left =
      typeof params.coords?.screenX === 'number' && Number.isFinite(params.coords.screenX)
        ? Math.max(0, Math.round(params.coords.screenX - defaults.width / 2))
        : undefined;
    const top =
      typeof params.coords?.screenY === 'number' && Number.isFinite(params.coords.screenY)
        ? Math.max(0, Math.round(params.coords.screenY - 22))
        : undefined;
    const features = [
      'popup=yes',
      `width=${defaults.width}`,
      `height=${defaults.height}`,
      ...(left !== undefined ? [`left=${left}`] : []),
      ...(top !== undefined ? [`top=${top}`] : []),
    ].join(',');
    const popup = window.open(
      'about:blank',
      sanitizeBrowserWindowName(params.browserWindowName),
      features
    );
    if (popup) target = { host: 'browser', popup };
  }

  if (!target) return null;
  if (!params.isStillValid()) {
    closeDetachedPopupProgrammatically(target.popup);
    return null;
  }
  return target;
}
