import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import { PanelRight, Pin, PinOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ModalContainerProvider, PopupContainerProvider } from '@lody/ui/popup-container';
import { radius, space } from '@lody/ui/tokens/scales.stylex';
import { cn } from '@/lib/utils';
import {
  ElectronFullscreenContext,
  isElectronRenderer,
  isMacOSElectronRenderer,
} from '@/lib/electron';
import { getIpcServices, onIpcEvent } from '@/lib/electron-ipc-client';
import { WINDOW_DRAG_EXEMPT_CLASS, useWindowDragRegionStyle } from '@/ui/window-drag-region';
import { DetachedWindowContext } from './detached-window-context';

export type DetachedPanelWindowPortalProps = {
  /** Electron companion window name (when hosted by Electron main). */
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

/**
 * Portals any side-panel surface into its own independent native window while
 * preserving theme/StyleX stylesheets, popovers/modals, fullscreen insets, and
 * Electron native-view window routing (`DetachedWindowContext`).
 */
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
  const [fullscreen, setFullscreen] = useState(false);
  const shownRef = useRef(false);
  const electron = isElectronRenderer();
  const showMacInset = isMacOSElectronRenderer() && !fullscreen;
  const ownerDocument = popup.document;

  useEffect(() => {
    if (!windowName || !electron) return undefined;
    return onIpcEvent('app.detachedPanelFullscreen', (event) => {
      if (event.name === windowName) setFullscreen(event.fullscreen);
    });
  }, [electron, windowName]);

  useLayoutEffect(() => {
    ownerDocument.title = title;
  }, [ownerDocument, title]);

  // Mirror document root classes/CSS variables and stylesheets from the opener
  // window into the detached popup so StyleX, themes, and fonts stay in sync.
  useLayoutEffect(() => {
    const source = window.document;
    const mirrorAppearance = () => {
      const root = source.documentElement;
      ownerDocument.documentElement.className = root.className;
      ownerDocument.documentElement.style.cssText = root.style.cssText;
      ownerDocument.documentElement.lang = root.lang;
      ownerDocument.documentElement.dir = root.dir;
    };
    const sheets = new Map<Element, Element>();
    const mirrorStyles = () => {
      const styleElements = new Set(source.head.querySelectorAll('link[rel="stylesheet"], style'));
      for (const [original, copy] of sheets) {
        if (!styleElements.has(original)) {
          copy.remove();
          sheets.delete(original);
        }
      }
      for (const original of styleElements) {
        const copy = sheets.get(original);
        if (copy) {
          if (original.tagName === 'STYLE') copy.textContent = original.textContent;
          continue;
        }
        const imported = ownerDocument.importNode(original, true);
        if (imported.tagName === 'LINK') {
          imported.setAttribute('href', (original as HTMLLinkElement).href);
        }
        sheets.set(original, imported);
        ownerDocument.head.append(imported);
      }
    };
    mirrorAppearance();
    mirrorStyles();
    const appearanceObserver = new MutationObserver(mirrorAppearance);
    appearanceObserver.observe(source.documentElement, { attributes: true });
    const styleObserver = new MutationObserver(mirrorStyles);
    styleObserver.observe(source.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => {
      appearanceObserver.disconnect();
      styleObserver.disconnect();
    };
  }, [ownerDocument]);

  // Reveal the native Electron window once styles and children have mounted.
  useEffect(() => {
    if (shownRef.current) return;
    shownRef.current = true;
    if (windowName && electron) {
      void getIpcServices()
        ?.app.updateDetachedPanelWindow(windowName, { type: 'show' })
        .catch(console.error);
    } else {
      popup.focus();
    }
  }, [electron, popup, windowName]);

  const contextValue = useMemo(
    () => ({
      windowName,
      ownerWindow: popup,
      ownerDocument,
    }),
    [ownerDocument, popup, windowName]
  );

  if (popup.closed) return null;

  return createPortal(
    <ElectronFullscreenContext.Provider value={fullscreen}>
      <DetachedWindowContext.Provider value={contextValue}>
        <ModalContainerProvider container={ownerDocument.body}>
          <PopupContainerProvider container={ownerDocument.body}>
            <DetachedPanelFrame
              title={title}
              icon={icon}
              dirty={dirty}
              saving={saving}
              conflict={conflict}
              moreSlot={moreSlot}
              showMacInset={showMacInset}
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
          </PopupContainerProvider>
        </ModalContainerProvider>
      </DetachedWindowContext.Provider>
    </ElectronFullscreenContext.Provider>,
    ownerDocument.body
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
