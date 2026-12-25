import { useAtomValue, useSetAtom } from 'jotai';
import { Menu as MenuIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { mainPageAtWindowEdgeAtom, showNavigationSidebarAtom } from '@/atoms/layout-state';
import { setMobileDrawerOpenAtom } from '@/atoms';
import { useAnnualReviewData } from '@/hooks/use-annual-review-data';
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
import { cn } from '@lody/views/lib/cn';
import { SidebarHistoryControls } from '../sidebar-history-controls';
import { AnnualReviewReport } from './annual-review-report';

const pageStyles = stylex.create({
  headerBase: {
    height: 'calc(2.75rem + var(--safe-area-top))',
    paddingTop: 'var(--safe-area-top)',
    paddingLeft: 'calc(16px + var(--safe-area-left))',
    paddingRight: 'calc(16px + var(--safe-area-right))',
  },
  headerBesideTrafficLights: {
    paddingLeft: '100px',
  },
  sidebarToggle: {
    marginInlineStart: '-4px',
  },
});

export function AnnualReviewPage({ initialYear }: { readonly initialYear?: number }) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const isLeftSidebarHidden = useAtomValue(mainPageAtWindowEdgeAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);
  const setMobileDrawerOpen = useSetAtom(setMobileDrawerOpenAtom);
  const isElectronFullscreen = useElectronFullscreen();

  const windowDragStyle = useWindowDragRegionStyle();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const macTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();

  const hasMacOSTitlebarInset =
    !isNativeAppShell() && isMacOSElectronRenderer() && !isElectronFullscreen;
  const dragExemptClassName = windowDragStyle ? WINDOW_DRAG_EXEMPT_CLASS : undefined;

  const {
    model,
    hasWorkspaceData,
    isEnriching,
    enrichmentDone,
    enrichmentTotal,
    mode,
    setMode,
    setYear,
  } = useAnnualReviewData({ initialYear, enabled: true });

  const headerLeading = isMobile ? (
    <Button
      variant="ghost"
      size="small"
      icon
      aria-label={t('sessions.sidebar.show', 'Show sidebar')}
      className={dragExemptClassName}
      onClick={() => setMobileDrawerOpen(true)}
    >
      <MenuIcon size={16} strokeWidth={1.75} />
    </Button>
  ) : isLeftSidebarHidden ? (
    <SidebarHistoryControls
      onToggleSidebar={() => showNavigationSidebar()}
      className={cn(stylex.props(pageStyles.sidebarToggle).className, dragExemptClassName)}
    />
  ) : null;

  return (
    <AnnualReviewReport
      model={model}
      hasWorkspaceData={hasWorkspaceData}
      isEnriching={isEnriching}
      enrichmentDone={enrichmentDone}
      enrichmentTotal={enrichmentTotal}
      mode={mode}
      onModeChange={setMode}
      onYearChange={setYear}
      headerLeading={headerLeading}
      interactiveClassName={dragExemptClassName}
      headerXStyle={[
        pageStyles.headerBase,
        !isMobile &&
          isLeftSidebarHidden &&
          hasMacOSTitlebarInset &&
          pageStyles.headerBesideTrafficLights,
        windowDragStyle,
        windowsCaptionPadStyle,
        windowsCaptionRowPadStyle,
        macTrafficLightRowPadStyle,
      ]}
    />
  );
}
