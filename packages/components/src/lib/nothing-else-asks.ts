import { hasBlockingOverlay } from './blocking-overlay';
import { hasVisibleSurface } from './has-visible-surface';

/** Whether a question may open by itself now: the window is in view, and no dialog, menu
 * or pairing screen is open. Toasts do not count, nor does the sidebar, which a narrow
 * window shows as a dialog. */
export function nothingElseAsks(): boolean {
  if (document.visibilityState !== 'visible') return false;
  if (hasBlockingOverlay(document, { includeMenus: true, except: '[data-compact-navigation]' }))
    return false;
  return !hasVisibleSurface('[data-e2ee-pairing-surface]');
}
