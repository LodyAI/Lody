import type { SettingsPath } from '@/components/settings/settings-tabs';
import { BLOCKING_LAYER_SELECTOR, isElementVisible } from '@/lib/blocking-overlay';

export function isDesktopSettingsTopmost(doc: Document): boolean {
  const openLayers = [...doc.querySelectorAll<HTMLElement>(BLOCKING_LAYER_SELECTOR)];
  return openLayers.findLast(isElementVisible)?.hasAttribute('data-desktop-settings') ?? false;
}

export type SettingsBackDestination =
  | { kind: 'settings-list' }
  | { kind: 'settings-page'; to: SettingsPath }
  | { kind: 'source'; to: string }
  | { kind: 'chat' };

type GetSettingsBackDestinationOptions = {
  isMobile: boolean;
  settingsListPage: boolean;
  /** The parent page of the open sub-page, where its back leads on mobile. */
  parentPath?: SettingsPath;
  from?: string;
};

export function getSettingsBackDestination({
  isMobile,
  settingsListPage,
  parentPath,
  from,
}: GetSettingsBackDestinationOptions): SettingsBackDestination {
  if (isMobile && !settingsListPage && parentPath) {
    return { kind: 'settings-page', to: parentPath };
  }
  if (isMobile && !settingsListPage) {
    return { kind: 'settings-list' };
  }

  const source = resolveSettingsCloseTo(from);
  if (source) {
    return { kind: 'source', to: source };
  }

  return { kind: 'chat' };
}

/** Whether `pathname` is anywhere inside the workspace's settings section. */
export function isSettingsPath(pathname: string, workspaceName: string): boolean {
  const base = `/${workspaceName}/settings`;
  return pathname === base || pathname === `${base}/` || pathname.startsWith(`${base}/`);
}

/**
 * Where ⌘, / Esc should land when CLOSING settings: the path settings was opened from
 * (carried in the `from` search param so it survives tab navigation), or `null` to mean
 * "fall back to the chat landing". Rejects non-app and protocol-relative paths.
 */
export function resolveSettingsCloseTo(from: string | undefined): string | null {
  if (from && from.startsWith('/') && !from.startsWith('//')) {
    return from;
  }
  return null;
}
