import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import { PanelRight, Pin, PinOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { cn } from '@/lib/utils';
import { isElectronRenderer, isMacOSElectronRenderer } from '@/lib/electron';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { PopupWindowShell, waitForPopupStylesheets } from '@/lib/popup-window-portal';
import { WINDOW_DRAG_EXEMPT_CLASS, useWindowDragRegionStyle } from '@/ui/window-drag-region';

export type DetachedPanelWindowPortalProps = {
  windowName?: string;
  popup: Window;
  title: string;
  icon?: ReactNode;
  dirty?: boolean;
  saving?: boolean;
  conflict?: boolean;
  moreSlot?: ReactNode;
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
    paddingInlineStart: '78px',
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
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.875rem',
    fontWeight: 500,
    color: 'hsl(var(--foreground))',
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

export function DetachedPanelWindowPortal({
  windowName,
  popup,
  title,
  icon,
  dirty,
  saving,
  conflict,
  moreSlot,
  onDockBack,
  children,
}: DetachedPanelWindowPortalProps) {
  const { t } = useTranslation();
  const [pinned, setPinned] = useState(false);
  const shownRef = useRef(false);
  const electron = isElectronRenderer();

  useEffect(() => {
    if (shownRef.current) return undefined;
    let cancelled = false;
    void waitForPopupStylesheets(popup.document).then(() => {
      if (cancelled || popup.closed || shownRef.current) return;
      shownRef.current = true;
      if (windowName && electron) {
        void getIpcServices()
          ?.app.updateDetachedPanelWindow(windowName, { type: 'show' })
          .catch(console.error);
      } else {
        popup.focus();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [electron, popup, windowName]);

  if (popup.closed) return null;

  return createPortal(
    <PopupWindowShell popup={popup} windowName={windowName} title={title}>
      {({ fullscreen }) => (
        <DetachedPanelFrame
          title={title}
          icon={icon}
          dirty={dirty}
          saving={saving}
          conflict={conflict}
          moreSlot={moreSlot}
          showMacInset={isMacOSElectronRenderer() && !fullscreen}
          showPin={Boolean(windowName && electron)}
          pinned={pinned}
          pinLabel={
            pinned
              ? t('sessions.sidebar.unpinWindow', 'Unpin from top')
              : t('sessions.sidebar.pinWindow', 'Keep window on top')
          }
          dockLabel={t('sessions.sidebar.dockBack', 'Dock back to sidebar')}
          onTogglePin={() => {
            if (!windowName) return;
            void getIpcServices()
              ?.app.updateDetachedPanelWindow(windowName, { type: 'pin', pinned: !pinned })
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
}

function DetachedPanelFrame({
  title,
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
  onTogglePin,
  onDockBack,
  children,
}: {
  title: string;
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
  onTogglePin: () => void;
  onDockBack: () => void;
  children: ReactNode;
}) {
  const windowDragStyle = useWindowDragRegionStyle();
  const headerProps = stylex.props(
    styles.header,
    showMacInset && styles.headerMacInset,
    windowDragStyle
  );

  return (
    <div id="root" {...stylex.props(styles.shell)}>
      <header className={headerProps.className} style={headerProps.style}>
        <div {...stylex.props(styles.titleGroup)}>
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
          <span {...stylex.props(styles.title)} title={title}>
            {title}
          </span>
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
