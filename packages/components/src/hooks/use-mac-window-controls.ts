import { useAtomValue } from 'jotai';
import { navigationRailBesidePageAtom } from '@/atoms/layout-state';
import { isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { isNativeAppShell } from '@/lib/native-platform';

/** macOS draws its window buttons over this window; native fullscreen hides them. */
export function useMacWindowControls(): boolean {
  const fullscreen = useElectronFullscreen();
  return !isNativeAppShell() && isMacOSElectronRenderer() && !fullscreen;
}

/**
 * Whether a page at the window's left edge has the macOS window buttons over its
 * first row. The navigation rail is wide enough to hold them, so beside it no
 * page leaves room.
 */
export function useMacWindowControlsOverPage(): boolean {
  const railBesidePage = useAtomValue(navigationRailBesidePageAtom);
  return useMacWindowControls() && !railBesidePage;
}
