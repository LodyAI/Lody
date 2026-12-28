import { isElectronRenderer } from './electron';
import { parseSessionLink } from '@lody/shared/session-link';
import { openSessionDeepLink } from './session-deep-link';
import { getIpcServices } from './electron-ipc-client';
import { isNativeAppShell } from './native-platform';

export async function openExternalUrl(url: string): Promise<boolean> {
  if (typeof window === 'undefined') {
    return false;
  }
  const sessionLink = parseSessionLink(url);
  if (sessionLink) {
    openSessionDeepLink(sessionLink);
    return true;
  }

  const isElectron = isElectronRenderer();
  if (isElectron && getIpcServices()) {
    try {
      const result = await getIpcServices()!.app.openExternalUrl(url);
      if (result.opened) {
        return true;
      }
      console.error('Failed to open URL with Electron shell', result.error ?? 'unknown error');
      return false;
    } catch (error) {
      console.error('Failed to open URL with Electron shell', error);
      return false;
    }
  }

  if (isNativeAppShell()) {
    try {
      const { Browser } = await import('@capacitor/browser');
      await Browser.open({ url });
      return true;
    } catch (error) {
      console.error('Failed to open URL with Capacitor Browser', error);
    }
  }

  // Opening with `noopener`/`noreferrer` makes `window.open` always return `null`
  // per spec, even when the tab opened. Open `about:blank` first so popup blocking
  // stays detectable, then apply both protections before navigating.
  const openedWindow = window.open('', '_blank');
  if (!openedWindow) {
    return isElectron;
  }
  openedWindow.opener = null;
  try {
    const doc = openedWindow.document;
    const head = doc?.head;
    if (doc && head) {
      const referrerMeta = doc.createElement('meta');
      referrerMeta.name = 'referrer';
      referrerMeta.content = 'no-referrer';
      head.appendChild(referrerMeta);
    }
  } catch {
    // Continue navigating even if the blank document cannot be modified.
  }
  openedWindow.location.replace(url);
  return true;
}
