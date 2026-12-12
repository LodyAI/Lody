import { memo, useCallback, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import { ArrowLeft, PanelRight, Pin, PinOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { cn } from '@/lib/utils';
import { isMacOSElectronRenderer } from '@/lib/electron';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { PopupWindowShell, type PopupWindowTarget } from '@/lib/popup-window-portal';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useMacTrafficLightRowPadStyle,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';

export type DetachedPanelWindowPortalProps = {
  target: PopupWindowTarget;
  /** Compact title shown in the window header bar. */
  title: string;
  /** Informative OS / Dock window title (falls back to `title`). */
  windowTitle?: string;
  /** Subtle secondary context shown beside the header title (e.g. session title). */
  subtitle?: string;
  icon?: ReactNode;
  dirty?: boolean;
  saving?: boolean;
  conflict?: boolean;
  moreSlot?: ReactNode;
  onBack?: () => void;
  backLabel?: string;
  onDockBack: () => void;
  children: ReactNode;
};

const styles = stylex.create({
  shell: {
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    height: '100vh',
    overflow: 'hidden',
    backgroundColor: 'hsl(var(--background))',
    color: 'hsl(var(--foreground))',
  },
  header: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    height: '44px',
    flexShrink: 0,
    paddingInline: space[3],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'hsl(var(--border) / 0.5)',
    backgroundColor: 'hsl(var(--background))',
    userSelect: 'none',
  },
  headerMacInset: {
    // Clears the macOS traffic lights (`x: 16`, trailing edge ~76px) with 16px breathing room.
    paddingInlineStart: '92px',
  },
  titleGroup: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    flex: 1,
  },
  iconSlot: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    color: 'hsl(var(--muted-foreground))',
  },
  title: {
    minWidth: 0,
    flexShrink: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.875rem',
    lineHeight: '1.25rem',
    fontWeight: 500,
    color: 'hsl(var(--foreground))',
  },
  subtitle: {
    minWidth: 0,
    flexShrink: 2,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.78rem',
    lineHeight: '1.25rem',
    color: 'hsl(var(--muted-foreground))',
  },
  dirtyMark: {
    width: '6px',
    height: '6px',
    flexShrink: 0,
    borderRadius: radius.full,
  },
  dirtyWarning: {
    backgroundColor: 'hsl(var(--status-warning))',
  },
  dirtySaving: {
    backgroundColor: 'hsl(var(--status-info))',
  },
  dirtyConflict: {
    backgroundColor: 'hsl(var(--status-danger))',
  },
  actions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  actionButton: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    borderRadius: 'var(--radius-md)',
    color: {
      default: 'hsl(var(--muted-foreground))',
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--hover-foreground))',
      },
    },
    backgroundColor: {
      default: 'transparent',
      ':hover': {
        default: null,
        '@media (hover: hover)': 'hsl(var(--hover))',
      },
    },
    transitionProperty: 'color, background-color',
    transitionDuration: '150ms',
    transitionTimingFunction: 'cubic-bezier(0.4, 0, 0.2, 1)',
  },
  actionButtonActive: {
    color: 'hsl(var(--foreground))',
    backgroundColor: 'hsl(var(--hover))',
  },
  actionIcon: {
    width: '15px',
    height: '15px',
  },
  body: {
    position: 'relative',
    minHeight: 0,
    flex: 1,
    overflow: 'hidden',
    backgroundColor: 'hsl(var(--background))',
  },
});

export const DetachedPanelWindowPortal = memo(function DetachedPanelWindowPortal({
  target,
  title,
  windowTitle,
  subtitle,
  icon,
  dirty,
  saving,
  conflict,
  moreSlot,
  onBack,
  backLabel,
  onDockBack,
  children,
}: DetachedPanelWindowPortalProps) {
  const { t } = useTranslation();
  const [pinned, setPinned] = useState(false);
  const shownPopupRef = useRef<Window | null>(null);
  const { popup } = target;
  const electronWindowName = target.host === 'electron' ? target.windowName : null;

  const handleStylesReady = useCallback(() => {
    if (shownPopupRef.current === popup || popup.closed) return;
    shownPopupRef.current = popup;
    if (electronWindowName) {
      void getIpcServices()
        ?.app.updateDetachedPanelWindow(electronWindowName, { type: 'show' })
        .catch(console.error);
    } else {
      popup.focus();
    }
  }, [electronWindowName, popup]);

  if (popup.closed) return null;

  return createPortal(
    <PopupWindowShell
      target={target}
      title={windowTitle ?? title}
      onStylesReady={handleStylesReady}
    >
      {({ fullscreen }) => (
        <DetachedPanelFrame
          title={title}
          windowTitle={windowTitle}
          subtitle={subtitle}
          icon={icon}
          dirty={dirty}
          saving={saving}
          conflict={conflict}
          moreSlot={moreSlot}
          showMacInset={isMacOSElectronRenderer() && !fullscreen}
          showPin={electronWindowName !== null}
          pinned={pinned}
          pinLabel={
            pinned
              ? t('sessions.sidebar.unpinWindow', 'Unpin from top')
              : t('sessions.sidebar.pinWindow', 'Keep window on top')
          }
          dockLabel={t('sessions.sidebar.dockBack', 'Dock back to sidebar')}
          onBack={onBack}
          backLabel={backLabel ?? t('common.back', 'Back')}
          onTogglePin={() => {
            if (!electronWindowName) return;
            void getIpcServices()
              ?.app.updateDetachedPanelWindow(electronWindowName, { type: 'pin', pinned: !pinned })
              .then(setPinned)
              .catch(console.error);
          }}
          onDockBack={onDockBack}
        >
          {children}
        </DetachedPanelFrame>
      )}
    </PopupWindowShell>,
    popup.document.body
  );
});

function DetachedPanelFrame({
  title,
  windowTitle,
  subtitle,
  icon,
  dirty,
  saving,
  conflict,
  moreSlot,
  showMacInset,
  showPin,
  pinned,
  pinLabel,
  dockLabel,
  onBack,
  backLabel,
  onTogglePin,
  onDockBack,
  children,
}: {
  title: string;
  windowTitle?: string;
  subtitle?: string;
  icon?: ReactNode;
  dirty?: boolean;
  saving?: boolean;
  conflict?: boolean;
  moreSlot?: ReactNode;
  showMacInset: boolean;
  showPin: boolean;
  pinned: boolean;
  pinLabel: string;
  dockLabel: string;
  onBack?: () => void;
  backLabel: string;
  onTogglePin: () => void;
  onDockBack: () => void;
  children: ReactNode;
}) {
  const windowDragStyle = useWindowDragRegionStyle();
  const macTrafficLightPadStyle = useMacTrafficLightRowPadStyle({ bottomBorder: true });
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle({ bottomBorder: true });
  const headerProps = stylex.props(
    styles.header,
    showMacInset && styles.headerMacInset,
    macTrafficLightPadStyle,
    windowsCaptionRowPadStyle,
    windowsCaptionPadStyle,
    windowDragStyle
  );

  return (
    <div id="root" {...stylex.props(styles.shell)}>
      <header className={headerProps.className} style={headerProps.style}>
        {onBack ? (
          <button
            type="button"
            aria-label={backLabel}
            title={backLabel}
            className={cn(stylex.props(styles.actionButton).className, WINDOW_DRAG_EXEMPT_CLASS)}
            onClick={onBack}
          >
            <ArrowLeft {...stylex.props(styles.actionIcon)} />
          </button>
        ) : null}
        <div {...stylex.props(styles.titleGroup)} title={windowTitle ?? title}>
          {icon ? <span {...stylex.props(styles.iconSlot)}>{icon}</span> : null}
          {saving || conflict || dirty ? (
            <span
              {...stylex.props(
                styles.dirtyMark,
                conflict
                  ? styles.dirtyConflict
                  : saving
                    ? styles.dirtySaving
                    : styles.dirtyWarning
              )}
              aria-hidden="true"
            />
          ) : null}
          <span {...stylex.props(styles.title)}>{title}</span>
          {subtitle ? <span {...stylex.props(styles.subtitle)}>{subtitle}</span> : null}
        </div>
        <div className={cn(stylex.props(styles.actions).className, WINDOW_DRAG_EXEMPT_CLASS)}>
          {moreSlot}
          {showPin ? (
            <button
              type="button"
              aria-label={pinLabel}
              title={pinLabel}
              aria-pressed={pinned}
              {...stylex.props(styles.actionButton, pinned && styles.actionButtonActive)}
              onClick={onTogglePin}
            >
              {pinned ? (
                <PinOff {...stylex.props(styles.actionIcon)} />
              ) : (
                <Pin {...stylex.props(styles.actionIcon)} />
              )}
            </button>
          ) : null}
          <button
            type="button"
            aria-label={dockLabel}
            title={dockLabel}
            {...stylex.props(styles.actionButton)}
            onClick={onDockBack}
          >
            <PanelRight {...stylex.props(styles.actionIcon)} />
          </button>
        </div>
      </header>
      <div {...stylex.props(styles.body)}>{children}</div>
    </div>
  );
}
