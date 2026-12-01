import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { useDrag } from '@use-gesture/react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import * as stylex from '@stylexjs/stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { withClassName } from '@/lib/stylex';
import { getSessionChatInputAreaShellStyles } from '@/components/chat/composer-surface';
import { BaseHeader } from '@/components/page-headers/base-header';
import {
  GlassIconButton,
  MobileSessionHeaderBackButton,
} from '@/components/mobile/glass-icon-button';
import { SessionConversationPage } from '@/components/sessions/session-conversation-page';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { isNativeAppShell } from '@/lib/native-platform';
import { useKeyboardAwareScrollIntoView } from '@/hooks/use-keyboard-aware-scroll-into-view';
import { MobileBackDepthProvider, useMobileBackHandler } from '@/hooks/use-mobile-back-handler';
import { EDGE_ZONE_PX } from './mobile-edge-back-swipe';
import { useHorizontalFoldLayout } from './use-horizontal-fold-layout';

export type MobileNewChatSheetLabels = {
  /** Accessible page title. */
  title?: string;
  description?: string;
  backAriaLabel?: string;
  /** The sheet presentation's dismiss button. */
  closeAriaLabel?: string;
};

export type MobileNewChatSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
} & MobileNewChatSheetContentProps;

export type MobileNewChatSheetContentProps = {
  labels?: MobileNewChatSheetLabels;
  /** Header content for the new-chat page. */
  targetNode: ReactNode;
  /** Session-style composer anchored at the bottom. */
  composer: ReactNode;
  /** In-flow selection controls above the composer. */
  summary?: ReactNode;
  /** Optional wrapper that scopes a region, kept for hosts that still mount
     inline pickers inside the composer. Defaults to `Fragment`. */
  coordinator?: ComponentType<{ children: ReactNode }>;
  className?: string;
  scrollAreaClassName?: string;
  xstyle?: stylex.StyleXStyles;
  /**
   * `page` (default) fills the screen under the status bar with a Back chip;
   * `sheet` sits in a bottom sheet below the status bar and dismisses with a
   * close button.
   */
  presentation?: 'page' | 'sheet';
};

/* Keep in sync with `.mobile-drill-in` in `style/index.css`. */
export const MOBILE_NEW_CHAT_SLIDE_MS = 280;
const SLIDE_EASING = 'cubic-bezier(0.32, 0.72, 0, 1)';
const SWIPE_COMMIT_PX = 80;
const SWIPE_COMMIT_VELOCITY = 0.45;
const SWIPE_HORIZONTAL_INTENT_PX = 8;
const SWIPE_MAX_VERTICAL_DRIFT_PX = 52;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * New-chat page over the still-mounted mobile home or project screen; with
 * `presentation="sheet"` its content fills the host's bottom sheet instead.
 */
export function MobileNewChatSheet({
  open,
  onOpenChange,
  ...contentProps
}: MobileNewChatSheetProps) {
  if (!open) return null;
  if (contentProps.presentation === 'sheet')
    return <MobileNewChatSheetContent {...contentProps} onClose={() => onOpenChange(false)} />;
  return <MobileNewChatPage {...contentProps} onClose={() => onOpenChange(false)} />;
}

/**
 * Pushes in from the right on mount and leaves to the right on Back. In the
 * native app a rightward drag that starts within `EDGE_ZONE_PX` of the left
 * edge moves the page with the finger, revealing the screen beneath, and
 * commits or snaps back on release. The drag is bound on the page itself rather
 * than an overlay strip, so no tap target is covered; drags starting in the
 * composer stay with the composer. A host that sets `open` to false (first-send
 * presentation) removes the page immediately, without an exit slide.
 */
function MobileNewChatPage({
  onClose,
  className,
  ...contentProps
}: MobileNewChatSheetContentProps & { onClose: () => void }) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [entering, setEntering] = useState(() => !prefersReducedMotion());
  const closingRef = useRef(false);
  const swipingRef = useRef(false);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(
    () => () => {
      if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    },
    []
  );

  /* An interrupted entrance hands the transform over to inline styles; the
     keyframe's fill would otherwise outrank them. */
  const stopEntrance = useCallback(() => {
    panelRef.current?.classList.remove('mobile-drill-in');
    setEntering(false);
  }, []);

  const settle = useCallback((offset: '0px' | '100%', onDone: () => void) => {
    const panel = panelRef.current;
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    if (!panel || prefersReducedMotion()) {
      onDone();
      return;
    }
    panel.style.transition = `transform ${MOBILE_NEW_CHAT_SLIDE_MS}ms ${SLIDE_EASING}`;
    panel.style.transform = `translate3d(${offset}, 0, 0)`;
    settleTimerRef.current = setTimeout(() => {
      settleTimerRef.current = null;
      onDone();
    }, MOBILE_NEW_CHAT_SLIDE_MS);
  }, []);

  const close = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    swipingRef.current = false;
    stopEntrance();
    settle('100%', () => onCloseRef.current());
  }, [settle, stopEntrance]);

  useMobileBackHandler(close, { layer: 'drawer' });

  const snapBack = useCallback(() => {
    swipingRef.current = false;
    settle('0px', () => {
      const panel = panelRef.current;
      if (!panel) return;
      /* No resting transform: it would make the page a containing block for
         fixed descendants. */
      panel.style.transition = '';
      panel.style.transform = '';
    });
  }, [settle]);

  const bindEdgeBack = useDrag(
    ({
      first,
      last,
      canceled,
      movement: [movementX, movementY],
      direction: [directionX],
      velocity: [velocityX],
      initial: [startX],
      cancel,
      event,
    }) => {
      /* With `axis` set, `first` arrives on the first intentional move, so the
         edge test reads the touch-down position. */
      if (first) {
        const target = event.target;
        if (
          closingRef.current ||
          startX > EDGE_ZONE_PX ||
          (target instanceof Element && target.closest('[data-new-chat-no-edge-back]'))
        ) {
          cancel();
          return;
        }
        swipingRef.current = true;
      }
      if (!swipingRef.current) return;
      const panel = panelRef.current;
      if (!panel) return;

      if (
        movementX <= SWIPE_HORIZONTAL_INTENT_PX &&
        Math.abs(movementY) > SWIPE_MAX_VERTICAL_DRIFT_PX
      ) {
        cancel();
        snapBack();
        return;
      }

      const offsetX = Math.max(0, movementX);
      if (offsetX > SWIPE_HORIZONTAL_INTENT_PX) {
        event.preventDefault();
        if (entering) stopEntrance();
        panel.style.transition = 'none';
        panel.style.transform = `translate3d(${offsetX}px, 0, 0)`;
      }

      if (!last) return;
      const gestureCanceled =
        canceled || event.type === 'touchcancel' || event.type === 'pointercancel';
      const commit =
        !gestureCanceled &&
        (offsetX >= SWIPE_COMMIT_PX ||
          (directionX > 0 &&
            velocityX >= SWIPE_COMMIT_VELOCITY &&
            offsetX >= SWIPE_COMMIT_PX * 0.3));
      if (commit) close();
      else snapBack();
    },
    {
      axis: 'x',
      pointer: { touch: true },
      eventOptions: { passive: false },
    }
  );

  return (
    <MobileBackDepthProvider>
      <div {...stylex.props(styles.pageLayer)}>
        <div
          ref={panelRef}
          data-mobile-new-chat-panel=""
          {...withClassName(stylex.props(styles.panel), entering ? 'mobile-drill-in' : undefined)}
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) setEntering(false);
          }}
          {...(isNativeAppShell() ? bindEdgeBack() : {})}
        >
          <MobileNewChatSheetContent
            {...contentProps}
            onClose={close}
            className={className}
            xstyle={styles.flexFill}
          />
        </div>
      </div>
    </MobileBackDepthProvider>
  );
}

export function MobileNewChatSheetContent({
  labels = {},
  targetNode,
  composer,
  summary,
  coordinator: Coordinator = Fragment,
  className,
  scrollAreaClassName,
  xstyle,
  presentation = 'page',
  onClose,
}: MobileNewChatSheetContentProps & { onClose?: () => void }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollArea, setScrollArea] = useState<HTMLDivElement | null>(null);
  const setScrollElement = useCallback((element: HTMLDivElement | null) => {
    scrollRef.current = element;
    setScrollArea(element);
  }, []);
  const fold = useHorizontalFoldLayout(scrollArea, true);
  useKeyboardAwareScrollIntoView(scrollRef);
  const { t } = useTranslation();
  const sheet = presentation === 'sheet';
  const headerInset =
    !sheet && isNativeAppShell() ? 'calc(3rem + var(--safe-area-top, 0px))' : '3rem';
  return (
    <div {...withClassName(stylex.props(styles.root, sheet && styles.flexFill, xstyle), className)}>
      <Coordinator>
        <SessionConversationPage xstyle={styles.flexFill}>
          <BaseHeader
            truncateTitle={false}
            hideMenuButton
            xstyle={styles.header}
            style={{
              height: headerInset,
              paddingTop: sheet ? undefined : 'var(--safe-area-top, 0px)',
            }}
            leading={
              sheet ? (
                <GlassIconButton
                  label={labels.closeAriaLabel ?? t('common.close', 'Close')}
                  onClick={() => onClose?.()}
                >
                  <X {...stylex.props(styles.closeGlyph)} strokeWidth={1.75} />
                </GlassIconButton>
              ) : (
                <MobileSessionHeaderBackButton
                  label={labels.backAriaLabel}
                  onBack={() => onClose?.()}
                />
              )
            }
            title={targetNode}
          />
          <div
            ref={setScrollElement}
            {...withClassName(stylex.props(styles.scroll), scrollAreaClassName)}
            style={{
              paddingTop: headerInset,
              scrollPaddingTop: headerInset,
              maxHeight: fold?.messageHeight,
            }}
          >
            {labels.description ? (
              <p {...stylex.props(styles.description)}>{labels.description}</p>
            ) : null}
            <div {...stylex.props(styles.summarySpacer)} />
            <ConversationColumn>{summary}</ConversationColumn>
            <div {...stylex.props(styles.summaryBottom)} />
          </div>
          <div
            data-new-chat-fold-lower=""
            style={
              fold
                ? {
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    bottom: 0,
                    top: fold.lowerTop,
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'flex-end',
                    minHeight: 0,
                  }
                : { display: 'contents' }
            }
          >
            <div
              data-new-chat-no-edge-back=""
              {...stylex.props(
                getSessionChatInputAreaShellStyles({
                  protectFromEdgeBackZone: true,
                  liftAboveKeyboard: true,
                })
              )}
            >
              <ConversationColumn>{composer}</ConversationColumn>
            </div>
          </div>
        </SessionConversationPage>
      </Coordinator>
    </div>
  );
}

const styles = stylex.create({
  pageLayer: { position: 'fixed', inset: 0, zIndex: 50, overflow: 'hidden' },
  panel: {
    display: 'flex',
    height: '100%',
    flexDirection: 'column',
    backgroundColor: themeColors.background,
  },
  flexFill: { minHeight: 0, flex: '1 1 0%' },
  root: {
    display: 'flex',
    minHeight: 0,
    flexDirection: 'column',
    backgroundColor: themeColors.background,
    color: themeColors.foreground,
  },
  header: {
    position: 'absolute',
    insetInline: 0,
    top: 0,
    zIndex: 30,
    borderBottomWidth: 0,
    backgroundColor: `color-mix(in oklab, ${themeColors.background} 55%, transparent)`,
    backdropFilter: 'blur(24px)',
  },
  scroll: {
    display: 'flex',
    minHeight: 0,
    flex: '1 1 0%',
    flexDirection: 'column',
    overflowY: 'auto',
  },
  description: { fontSize: '12px', lineHeight: '16px', color: themeColors.mutedForeground },
  summarySpacer: { minHeight: '24px', flex: '1 1 0%' },
  summaryBottom: { height: '24px', flexShrink: 0 },
  closeGlyph: { width: 18, height: 18 },
});
