import type { ReactNode } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { ArrowLeft, ChevronDown, Trash2, Undo2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space, text } from '@lody/ui/tokens/scales.stylex';
import { mainPageAtWindowEdgeAtom, showNavigationSidebarAtom } from '@/atoms/layout-state';
import { isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useMacTrafficLightRowPadStyle,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';
import { isNativeAppShell } from '@/lib/native-platform';
import { Button } from '@lody/ui/button';
import { Menu } from '@/ui/menu';
import { Tooltip } from '@lody/ui/tooltip';
import { cn } from '@lody/views/lib/cn';
import { SidebarHistoryControls } from '../sidebar-history-controls';

type ArchiveScope = 'my' | 'team';

const WIDE = '@media (min-width: 640px)';

const styles = stylex.create({
  screen: {
    '--archive-gutter': { default: space[4], [WIDE]: space[6] },
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100%',
    minWidth: 0,
    overflow: 'hidden',
    backgroundColor: colors.background,
  },
  /* Full-page header matching ScheduleList's 52px rhythm and the 24px
     horizontal rail of the search toolbar and list cards below. Kept as
     single padding declarations so Windows caption / macOS traffic-light
     insets replace them cleanly. The page stays flat: no rule under the header. */
  header: {
    boxSizing: 'border-box',
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[3],
    width: '100%',
    height: 'calc(52px + var(--safe-area-top))',
    paddingTop: 'var(--safe-area-top)',
    paddingLeft: 'calc(var(--archive-gutter) + var(--safe-area-left))',
    paddingRight: 'calc(var(--archive-gutter) + var(--safe-area-right))',
    backgroundColor: colors.background,
  },
  // The show-sidebar button's -4px lands its left edge at 96px, matching Chat
  // Landing and clearing the traffic lights by 24px.
  headerBesideTrafficLights: { paddingLeft: '100px' },
  sidebarToggle: { marginInlineStart: '-4px' },
  /* Align the leading 28px icon button's 16px glyph edge onto the page's
     gutter rail (6px inset per side) when no sidebar controls precede it. */
  leadingActionFlush: { marginInlineStart: '-6px' },
  navGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    flexShrink: 0,
  },
  divider: {
    width: '1px',
    height: '14px',
    flexShrink: 0,
    backgroundColor: colors.separator,
  },
  glyph: { width: '16px', height: '16px' },
  glyphSmall: { width: '14px', height: '14px' },
  selectedCount: {
    fontSize: text.subheadlineSize,
    fontWeight: 500,
    lineHeight: text.subheadlineLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.label,
  },
  spacer: { flexGrow: 1, minWidth: space[2] },
  title: {
    margin: 0,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.headlineSize,
    fontWeight: 600,
    lineHeight: text.headlineLeading,
    letterSpacing: '-0.015em',
    color: colors.label,
  },
  bulkActions: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[2],
  },
  scope: { flexShrink: 0, minWidth: 0 },
  scopeLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  chevron: { flexShrink: 0, width: '14px', height: '14px', color: colors.tertiaryLabel },
  body: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    width: '100%',
    minWidth: 0,
    minHeight: 0,
    overflow: 'hidden',
  },
});

export type WebArchiveScreenProps = {
  archiveScope: ArchiveScope;
  isMultiSelectMode: boolean;
  selectedCount: number;
  isBulkActionBusy: boolean;
  bulkRestoreDisabled?: boolean;
  bulkRestoreDisabledReason?: string;
  onArchiveScopeChange: (scope: ArchiveScope) => void;
  onBack?: () => void;
  onExitMultiSelect: () => void;
  onBulkRestore: () => void;
  onRequestBulkDelete: () => void;
  dialogs: ReactNode;
  children: ReactNode;
};

export function WebArchiveScreen({
  archiveScope,
  isMultiSelectMode,
  selectedCount,
  isBulkActionBusy,
  bulkRestoreDisabled = false,
  bulkRestoreDisabledReason,
  onArchiveScopeChange,
  onBack,
  onExitMultiSelect,
  onBulkRestore,
  onRequestBulkDelete,
  dialogs,
  children,
}: WebArchiveScreenProps) {
  const { t } = useTranslation();
  // Hidden sidebar and no pinned Today in front: this page owns the window's left edge.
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
  // Traffic lights auto-hide in native fullscreen — no inset to reserve then.
  // Mirrors the same derivation in session-detail.tsx.
  const hasMacOSTitlebarInset =
    !isNativeAppShell() && isMacOSElectronRenderer() && !isElectronFullscreen;

  const scopeLabel =
    archiveScope === 'my'
      ? t('sessions.sidebar.my', 'My Tasks')
      : t('sessions.sidebar.team', 'All Tasks');
  const dragExemptClassName = windowDragStyle ? WINDOW_DRAG_EXEMPT_CLASS : undefined;

  return (
    <Tooltip.Provider delay={400}>
      <div {...stylex.props(styles.screen)}>
        <header
          {...stylex.props(
            styles.header,
            isLeftSidebarHidden && hasMacOSTitlebarInset && styles.headerBesideTrafficLights,
            windowDragStyle,
            windowsCaptionPadStyle,
            windowsCaptionRowPadStyle,
            macTrafficLightRowPadStyle
          )}
        >
          {isLeftSidebarHidden ? (
            <SidebarHistoryControls
              onToggleSidebar={() => showNavigationSidebar()}
              className={cn(stylex.props(styles.sidebarToggle).className, dragExemptClassName)}
            />
          ) : null}
          {isMultiSelectMode ? (
            <>
              <div
                {...stylex.props(
                  styles.navGroup,
                  !isLeftSidebarHidden && styles.leadingActionFlush
                )}
              >
                <Button
                  type="button"
                  variant="ghost"
                  size="small"
                  icon
                  aria-label={t('archive.multiSelect.exit', 'Exit selection')}
                  className={dragExemptClassName}
                  onClick={onExitMultiSelect}
                >
                  <X {...stylex.props(styles.glyph)} strokeWidth={1.5} aria-hidden="true" />
                </Button>
                <span aria-hidden="true" {...stylex.props(styles.divider)} />
              </div>
              <span {...stylex.props(styles.selectedCount)}>
                {t('archive.multiSelect.selected', '{{count}} selected', {
                  count: selectedCount,
                })}
              </span>
              <div {...stylex.props(styles.spacer)} />
              <div {...stylex.props(styles.bulkActions)}>
                <Button
                  type="button"
                  variant="secondary"
                  size="small"
                  disabled={selectedCount === 0 || isBulkActionBusy || bulkRestoreDisabled}
                  title={bulkRestoreDisabled ? bulkRestoreDisabledReason : undefined}
                  className={dragExemptClassName}
                  onClick={onBulkRestore}
                >
                  <Undo2 {...stylex.props(styles.glyphSmall)} aria-hidden="true" />
                  {t('archive.multiSelect.restore', 'Restore')}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  size="small"
                  disabled={selectedCount === 0 || isBulkActionBusy}
                  className={dragExemptClassName}
                  onClick={onRequestBulkDelete}
                >
                  <Trash2 {...stylex.props(styles.glyphSmall)} aria-hidden="true" />
                  {t('archive.multiSelect.delete', 'Delete')}
                </Button>
              </div>
            </>
          ) : (
            <>
              {onBack ? (
                <div
                  {...stylex.props(
                    styles.navGroup,
                    !isLeftSidebarHidden && styles.leadingActionFlush
                  )}
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    icon
                    aria-label={t('archive.leave', 'Leave Archive')}
                    className={dragExemptClassName}
                    onClick={onBack}
                  >
                    <ArrowLeft
                      {...stylex.props(styles.glyph)}
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                  </Button>
                  <span aria-hidden="true" {...stylex.props(styles.divider)} />
                </div>
              ) : null}
              <h1 {...stylex.props(styles.title)}>{t('archive.title', 'Archive')}</h1>
              <div {...stylex.props(styles.spacer)} />
              <div {...stylex.props(styles.scope)}>
                <Menu.Root>
                  <Menu.Trigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="small"
                        data-popup-trigger
                        className={dragExemptClassName}
                      >
                        <span {...stylex.props(styles.scopeLabel)}>{scopeLabel}</span>
                        <ChevronDown {...stylex.props(styles.chevron)} aria-hidden="true" />
                      </Button>
                    }
                  />
                  <Menu.Content align="end">
                    <Menu.RadioGroup
                      value={archiveScope}
                      onValueChange={(value) => {
                        if (value === 'my' || value === 'team') {
                          onArchiveScopeChange(value);
                        }
                      }}
                    >
                      <Menu.RadioItem value="my">
                        {t('sessions.sidebar.my', 'My Tasks')}
                      </Menu.RadioItem>
                      <Menu.RadioItem value="team">
                        {t('sessions.sidebar.team', 'All Tasks')}
                      </Menu.RadioItem>
                    </Menu.RadioGroup>
                  </Menu.Content>
                </Menu.Root>
              </div>
            </>
          )}
        </header>

        {/* The archive list owns its own scrollport so virtualization can attach
            to a sibling node instead of this chrome ancestor. */}
        <div {...stylex.props(styles.body)}>{children}</div>
        {dialogs}
      </div>
    </Tooltip.Provider>
  );
}
