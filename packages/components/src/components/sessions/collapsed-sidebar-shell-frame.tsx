import type { ReactNode } from 'react';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { cn } from '@lody/views/lib/cn';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue, useSetAtom } from 'jotai';
import { mainPageAtWindowEdgeAtom, showNavigationSidebarAtom } from '@/atoms/layout-state';
import { SidebarHistoryControls } from '@/components/sidebar-history-controls';
import { useIsMobile } from '@/hooks/use-mobile';
import { isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { isNativeAppShell } from '@/lib/native-platform';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useMacTrafficLightRowPadStyle,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';

const styles = stylex.create({
  root: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minWidth: 0,
    minHeight: 0,
    backgroundColor: colors.background,
  },
  /* Matches the 44px session tab bar so the sidebar toggle lands in the same spot
     when the sidebar is collapsed on loading, empty, access, or not-found session states. */
  header: {
    boxSizing: 'border-box',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[3],
    width: '100%',
    height: 'calc(2.75rem + var(--safe-area-top))',
    paddingTop: 'var(--safe-area-top)',
    paddingLeft: 'calc(16px + var(--safe-area-left))',
    paddingRight: 'calc(16px + var(--safe-area-right))',
    backgroundColor: colors.background,
  },
  headerBesideTrafficLights: { paddingLeft: '100px' },
  sidebarToggle: { marginInlineStart: '-4px' },
  body: {
    display: 'flex',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
  },
});

function CollapsedSidebarShellHeader() {
  const isMobile = useIsMobile();
  const isLeftSidebarHidden = useAtomValue(mainPageAtWindowEdgeAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);
  const isElectronFullscreen = useElectronFullscreen();
  const windowDragStyle = useWindowDragRegionStyle();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const macTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();

  if (isMobile || !isLeftSidebarHidden) return null;

  const hasMacOSTitlebarInset =
    !isNativeAppShell() && isMacOSElectronRenderer() && !isElectronFullscreen;
  const dragExemptClassName = windowDragStyle ? WINDOW_DRAG_EXEMPT_CLASS : undefined;

  return (
    <header
      data-collapsed-sidebar-shell-header=""
      {...stylex.props(
        styles.header,
        hasMacOSTitlebarInset && styles.headerBesideTrafficLights,
        windowDragStyle,
        windowsCaptionPadStyle,
        windowsCaptionRowPadStyle,
        macTrafficLightRowPadStyle
      )}
    >
      <SidebarHistoryControls
        onToggleSidebar={() => showNavigationSidebar()}
        className={cn(stylex.props(styles.sidebarToggle).className, dragExemptClassName)}
      />
    </header>
  );
}

/**
 * Full-height session pane frame that mounts the 44px collapsed-sidebar top bar
 * above fallback states (loading, reconnecting, empty, access, or not-found)
 * so collapsing the sidebar never leaves the pane without shell chrome.
 */
export function CollapsedSidebarShellFrame({ children }: { children: ReactNode }) {
  return (
    <div {...stylex.props(styles.root)}>
      <CollapsedSidebarShellHeader />
      <div {...stylex.props(styles.body)}>{children}</div>
    </div>
  );
}
