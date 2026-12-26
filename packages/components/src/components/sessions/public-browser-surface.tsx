import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Globe2, ShieldAlert } from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import * as stylex from '@stylexjs/stylex';
import { cn } from '@lody/views/lib/cn';
import { useTranslation } from 'react-i18next';
import type {
  ElectronPublicBrowserBounds,
  ElectronPublicBrowserSnapshotResult,
  ElectronPublicBrowserState,
} from '@lody/shared';

import { useStableCallback } from '@/hooks/use-stable-callback';
import { isElectronRenderer } from '@/lib/electron';
import { getPublicBrowserBridge } from '@/lib/electron-ipc-client';
import { observeResizeOnAnimationFrame } from '@/lib/resize-observer';
import { observeBlockingOverlay } from '@/lib/blocking-overlay';
import { useAtomValue } from 'jotai';
import { semanticShortcutsFeatureEnabledAtom } from '@/atoms/settings';
import { reportSemanticActionInteraction } from '@/lib/commands/semantic-action-router';
import { enterPreviewFocus, leavePreviewFocus } from '@/lib/commands/preview-focus-capture';
import { usePopupWindow } from '@/lib/popup-window-portal';
import {
  restoreDockedPreviewFocus,
  type DockedPreviewFocusTarget,
} from './use-managed-preview-focus';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeSpace,
} from '../../style/theme-scale.stylex';

const styles = stylex.create({
  spinnerMuted: { color: 'hsl(var(--muted-foreground) / 1)' },
  fallback: {
    display: 'flex',
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: themeColors.background,
    padding: themeSpace[6],
    textAlign: 'center',
  },
  fallbackCard: { maxWidth: '24rem' },
  fallbackGlyph: {
    marginInline: 'auto',
    marginBottom: themeSpace[3],
    width: themeSpace[6],
    height: themeSpace[6],
    color: themeColors.mutedForeground,
  },
  fallbackTitle: {
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    fontWeight: themeFontWeight.medium,
    color: themeColors.foreground,
  },
  host: {
    position: 'relative',
    minHeight: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
    backgroundColor: 'white',
  },
  snapshot: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    width: '100%',
    height: '100%',
    objectFit: 'cover',
    objectPosition: 'top left',
    display: 'block',
    pointerEvents: 'none',
    userSelect: 'none',
  },
  overlay: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: themeColors.background,
  },
  overlayPadded: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: themeColors.background,
    padding: themeSpace[6],
    textAlign: 'center',
  },
  errorDetail: {
    marginTop: themeSpace[1],
    overflowWrap: 'break-word',
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
});

type PublicBrowserSurfaceProps = {
  browserId: string;
  navigationRequest: { id: number; url: string } | null;
  active: boolean;
  className?: string;
  onStateChange: (state: ElectronPublicBrowserState) => void;
  onNavigationRequestConsumed: (request: { id: number; url: string }) => void;
  focusCapture?: DockedPreviewFocusTarget;
};

const OVERLAY_SNAPSHOT_TIMEOUT_MS = 150;

const readBounds = (element: HTMLElement): ElectronPublicBrowserBounds | null => {
  const rect = element.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return null;
  const left = Math.max(0, rect.left);
  const top = Math.max(0, rect.top);
  const width = rect.right - left;
  const height = rect.bottom - top;
  if (width < 1 || height < 1) return null;
  return { x: left, y: top, width, height };
};

const formatBridgeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const waitForCommittedPaint = (win: Window | null): Promise<void> =>
  new Promise((resolve) => {
    const raf = win?.requestAnimationFrame ?? globalThis.requestAnimationFrame;
    if (typeof raf === 'function') {
      // One rAF runs before the current frame paints; a second rAF guarantees the
      // flushed `<img>` backdrop has been painted before hiding the native view.
      raf(() => raf(() => resolve()));
    } else {
      resolve();
    }
  });

const decodeSnapshotImage = async (win: Window | null, dataUrl: string): Promise<void> => {
  const doc = win?.document ?? (typeof document !== 'undefined' ? document : null);
  if (!doc) return;
  const img = doc.createElement('img');
  img.src = dataUrl;
  if (typeof img.decode === 'function') {
    await img.decode().catch(() => {});
  }
};

const captureDecodedSnapshot = async (
  capture: () => Promise<ElectronPublicBrowserSnapshotResult>,
  win: Window | null
): Promise<string | null> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = async (): Promise<string | null> => {
      const result = await capture().catch(() => null);
      const dataUrl = result && result.ok ? result.dataUrl : null;
      if (!dataUrl) return null;
      await decodeSnapshotImage(win, dataUrl);
      return dataUrl;
    };
    return await Promise.race([
      work(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), OVERLAY_SNAPSHOT_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

export function PublicBrowserSurface({
  browserId,
  navigationRequest,
  active,
  className,
  onStateChange: onStateChangeProp,
  onNavigationRequestConsumed,
  focusCapture,
}: PublicBrowserSurfaceProps) {
  const { t } = useTranslation();
  // A new parent callback must not restart layout cleanup, which hides the native view.
  const onStateChange = useStableCallback(onStateChangeProp);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const createdBrowserIdRef = useRef<string | null>(null);
  const layoutGenerationRef = useRef(0);
  const visibilityTransitionRef = useRef(0);
  const navigationRef = useRef<{ requestId: number; url: string } | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [phase, setPhase] = useState<ElectronPublicBrowserState['phase']>('idle');
  const [surfaceReady, setSurfaceReady] = useState(false);
  const [blockingOverlayOpen, setBlockingOverlayOpen] = useState(false);
  const [snapshotUrl, setSnapshotUrl] = useState<string | null>(null);
  const bridge = useMemo(
    () => (typeof window === 'undefined' ? undefined : (getPublicBrowserBridge() ?? undefined)),
    []
  );
  const popupWindow = usePopupWindow();
  const targetWindowName = popupWindow?.host === 'electron' ? popupWindow.windowName : undefined;
  const ownerWindow = popupWindow?.ownerWindow ?? (typeof window !== 'undefined' ? window : null);
  const ownerDocument =
    popupWindow?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  const electron = isElectronRenderer();
  const nativeViewVisible = active && !blockingOverlayOpen;
  const semanticShortcutsEnabled = useAtomValue(semanticShortcutsFeatureEnabledAtom);

  const nativeViewVisibleRef = useRef(nativeViewVisible);
  nativeViewVisibleRef.current = nativeViewVisible;
  const semanticShortcutsEnabledRef = useRef(semanticShortcutsEnabled);
  semanticShortcutsEnabledRef.current = semanticShortcutsEnabled;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const focusCaptureRef = useRef(focusCapture);
  focusCaptureRef.current = focusCapture;

  useEffect(() => {
    if (!nativeViewVisible || !semanticShortcutsEnabled || !bridge) return undefined;
    return bridge.onInteraction((event) => {
      if (event.browserId === browserId && hostRef.current) {
        reportSemanticActionInteraction(hostRef.current, event.source);
      }
    });
  }, [bridge, browserId, nativeViewVisible, semanticShortcutsEnabled]);

  useEffect(() => {
    const focusId = focusCapture?.id;
    if (!electron || !bridge || !nativeViewVisible || !focusId) return undefined;
    const stop = bridge.onFocus((event) => {
      if (event.browserId !== browserId) return;
      if (event.focused) {
        enterPreviewFocus(focusId, {
          source: 'native-web-contents',
          onExit: () => restoreDockedPreviewFocus(focusCaptureRef.current?.returnFocusTo),
        });
      } else {
        leavePreviewFocus(focusId);
      }
    });
    return () => {
      stop();
      leavePreviewFocus(focusId);
    };
  }, [bridge, browserId, electron, focusCapture?.id, nativeViewVisible]);

  useEffect(() => {
    if (!electron || !ownerDocument) return undefined;
    return observeBlockingOverlay(ownerDocument, setBlockingOverlayOpen, { includeMenus: true });
  }, [electron, ownerDocument]);

  useEffect(() => {
    if (!electron) return undefined;
    if (!bridge || bridge.capability !== 'web-contents-view-v1') {
      setLocalError(
        t(
          'sessions.browser.errors.desktopEngineMissing',
          'The desktop public browser engine is unavailable in this app build.'
        )
      );
      return undefined;
    }
    return bridge.onState((state) => {
      if (state.browserId !== browserId) return;
      setPhase(state.phase);
      if (state.phase === 'loading') setSnapshotUrl(null);
      setLocalError(state.error ?? null);
      void bridge.setVisible(browserId, nativeViewVisibleRef.current && !state.error).then(
        (result) => {
          if (!result.ok) setLocalError(result.error);
        },
        (error: unknown) => setLocalError(formatBridgeError(error))
      );
      onStateChange(state);
    });
  }, [bridge, browserId, electron, onStateChange, t]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!electron || !bridge || !host) return undefined;
    const generation = ++layoutGenerationRef.current;
    let cancelled = false;
    setSurfaceReady(false);
    setSnapshotUrl(null);

    const syncBounds = async () => {
      try {
        const bounds = readBounds(host);
        if (!bounds || cancelled) return;
        const alreadyCreated = createdBrowserIdRef.current === browserId;
        const result = alreadyCreated
          ? await bridge.setBounds(browserId, bounds, targetWindowName)
          : await bridge.create(browserId, bounds, targetWindowName);
        if (cancelled) {
          if (layoutGenerationRef.current === generation && result.ok) {
            await bridge.setVisible(browserId, false);
          }
          return;
        }
        if (!result.ok) {
          setLocalError(result.error);
          return;
        }
        createdBrowserIdRef.current = browserId;
        setSurfaceReady(true);
        setPhase(result.state.phase);
        setLocalError(result.state.error ?? null);
        onStateChange(result.state);
        const targetVisible = nativeViewVisibleRef.current && !result.state.error;
        const trackInteraction = semanticShortcutsEnabledRef.current;
        lastRequestedVisibilityRef.current = {
          browserId,
          visible: targetVisible,
          trackInteraction,
        };
        const visibility = await bridge.setVisible(browserId, targetVisible, trackInteraction);
        if (!visibility.ok) setLocalError(visibility.error);
      } catch (error) {
        if (!cancelled) setLocalError(formatBridgeError(error));
      }
    };

    void syncBounds();
    const stopObserving = observeResizeOnAnimationFrame(host, () => {
      void syncBounds();
    });
    const handleWindowLayout = () => void syncBounds();
    const layoutWindow = ownerWindow ?? window;
    layoutWindow.addEventListener('scroll', handleWindowLayout, true);
    layoutWindow.addEventListener('resize', handleWindowLayout);
    return () => {
      cancelled = true;
      visibilityTransitionRef.current += 1;
      stopObserving();
      layoutWindow.removeEventListener('scroll', handleWindowLayout, true);
      layoutWindow.removeEventListener('resize', handleWindowLayout);
      if (createdBrowserIdRef.current === browserId) {
        void bridge.setVisible(browserId, false).catch((error: unknown) => {
          console.error('Failed to hide public browser surface', error);
        });
      }
    };
  }, [bridge, browserId, electron, onStateChange, ownerWindow, targetWindowName]);

  useEffect(() => {
    if (!active || localError) setSnapshotUrl(null);
  }, [active, localError]);

  /* Re-issue the visibility IPC only when the TARGET changes. This effect
     writes `localError` and also depends on it (an error hides the native
     view), so an unconditional call retried on every distinct failure
     message — a bridge error carrying any varying detail (id, path,
     timestamp) became an unbounded setVisible/render spin. A failed attempt
     records the error and waits for the next real visibility change instead
     of retrying itself. */
  const lastRequestedVisibilityRef = useRef<{
    browserId: string;
    visible: boolean;
    trackInteraction: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    if (!electron || !bridge || createdBrowserIdRef.current !== browserId) return;
    const targetVisible = nativeViewVisible && !localError;
    const last = lastRequestedVisibilityRef.current;
    if (
      last &&
      last.browserId === browserId &&
      last.visible === targetVisible &&
      last.trackInteraction === semanticShortcutsEnabled
    )
      return;
    const wasVisible = last?.browserId === browserId && last.visible;
    lastRequestedVisibilityRef.current = {
      browserId,
      visible: targetVisible,
      trackInteraction: semanticShortcutsEnabled,
    };
    const transitionId = ++visibilityTransitionRef.current;

    const applyVisibility = (visible: boolean) =>
      bridge.setVisible(browserId, visible, semanticShortcutsEnabled).then(
        (result) => {
          if (!result.ok) setLocalError(result.error);
          else if (visible && visibilityTransitionRef.current === transitionId) {
            setSnapshotUrl(null);
          }
        },
        (error: unknown) => setLocalError(formatBridgeError(error))
      );

    const shouldCaptureBackdrop =
      !targetVisible &&
      blockingOverlayOpen &&
      active &&
      !localError &&
      phaseRef.current !== 'loading' &&
      wasVisible &&
      typeof bridge.captureSnapshot === 'function';

    if (shouldCaptureBackdrop) {
      void (async () => {
        const dataUrl = await captureDecodedSnapshot(
          () => bridge.captureSnapshot(browserId),
          ownerWindow
        );
        if (visibilityTransitionRef.current !== transitionId) return;
        if (dataUrl) {
          flushSync(() => {
            setSnapshotUrl(dataUrl);
          });
          await waitForCommittedPaint(ownerWindow);
          if (visibilityTransitionRef.current !== transitionId) return;
        }
        await applyVisibility(false);
      })();
      return;
    }

    if (!targetVisible) setSnapshotUrl(null);
    void applyVisibility(targetVisible);
  }, [
    active,
    blockingOverlayOpen,
    bridge,
    browserId,
    electron,
    localError,
    nativeViewVisible,
    ownerWindow,
    semanticShortcutsEnabled,
    surfaceReady,
  ]);

  useEffect(() => {
    const requestId = navigationRequest?.id ?? null;
    const url = navigationRequest?.url;
    if (!electron || !bridge || !surfaceReady || !url || requestId === null) return;
    if (navigationRef.current?.requestId === requestId && navigationRef.current.url === url) {
      return;
    }
    navigationRef.current = { requestId, url };
    setPhase('loading');
    setLocalError(null);
    onNavigationRequestConsumed({ id: requestId, url });
    void bridge.navigate(browserId, url).then(
      (result) => {
        if (!result.ok) {
          setPhase('error');
          setLocalError(result.error);
        }
      },
      (error: unknown) => {
        setPhase('error');
        setLocalError(formatBridgeError(error));
      }
    );
  }, [bridge, browserId, electron, navigationRequest, onNavigationRequestConsumed, surfaceReady]);

  if (!electron) {
    const fallbackProps = stylex.props(styles.fallback);
    return (
      <div {...fallbackProps} className={cn(fallbackProps.className, className)}>
        <div {...stylex.props(styles.fallbackCard)}>
          <ShieldAlert {...stylex.props(styles.fallbackGlyph)} />
          <p {...stylex.props(styles.fallbackTitle)}>
            {t(
              'sessions.browser.errors.desktopOnly',
              'Only the desktop app can browse arbitrary URLs.'
            )}
          </p>
        </div>
      </div>
    );
  }

  const hostProps = stylex.props(styles.host);

  return (
    <div
      ref={hostRef}
      {...hostProps}
      className={cn(hostProps.className, className)}
      data-public-browser-surface
    >
      {snapshotUrl && !localError && phase !== 'loading' ? (
        <img
          src={snapshotUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          data-public-browser-snapshot=""
          {...stylex.props(styles.snapshot)}
        />
      ) : null}
      {phase === 'loading' ? (
        <div {...stylex.props(styles.overlay)}>
          <Spinner diameter="calc(var(--spacing) * 5)" {...stylex.props(styles.spinnerMuted)} />
        </div>
      ) : null}
      {localError ? (
        <div {...stylex.props(styles.overlayPadded)}>
          <div {...stylex.props(styles.fallbackCard)}>
            <Globe2 {...stylex.props(styles.fallbackGlyph)} />
            <p {...stylex.props(styles.fallbackTitle)}>
              {t('sessions.browser.errors.navigationFailed', 'Page could not be opened')}
            </p>
            <p {...stylex.props(styles.errorDetail)}>{localError}</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}
