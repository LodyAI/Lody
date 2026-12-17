import { useCallback, useEffect, useRef, type RefObject } from 'react';
import { isElectronRenderer } from '@/lib/electron';
import { hasBlockingOverlay, observeBlockingOverlay } from '@/lib/blocking-overlay';
import {
  enterPreviewFocus,
  exitPreviewFocus,
  isPreviewFocusCaptured,
  leavePreviewFocus,
} from '@/lib/commands/preview-focus-capture';

export type DockedPreviewFocusTarget = {
  readonly id: string;
  readonly returnFocusTo?: RefObject<HTMLElement | null>;
};

export function restoreDockedPreviewFocus(returnFocusTo?: RefObject<HTMLElement | null>): void {
  const target = returnFocusTo?.current;
  target?.focus({ preventScroll: true });
  if (typeof window !== 'undefined' && (!target || document.activeElement !== target)) {
    window.focus();
  }
}

export function useManagedPreviewFocus(
  iframeRef: RefObject<HTMLIFrameElement | null>,
  focusCapture: DockedPreviewFocusTarget | undefined
) {
  const focusCaptureRef = useRef(focusCapture);
  focusCaptureRef.current = focusCapture;

  const restoreFocus = useCallback(() => {
    iframeRef.current?.blur();
    restoreDockedPreviewFocus(focusCaptureRef.current?.returnFocusTo);
  }, [iframeRef]);

  const enter = useCallback(() => {
    const target = focusCaptureRef.current;
    if (!target || typeof document === 'undefined' || hasBlockingOverlay(document)) return;
    enterPreviewFocus(target.id, { source: 'managed-iframe', onExit: restoreFocus });
  }, [restoreFocus]);

  const onFrameExitFocus = useCallback(() => {
    const target = focusCaptureRef.current;
    if (!target) return;
    if (isPreviewFocusCaptured(target.id)) {
      exitPreviewFocus(target.id);
    } else {
      restoreFocus();
    }
  }, [restoreFocus]);

  useEffect(() => {
    if (!focusCapture || typeof window === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }
    const { id } = focusCapture;
    const leave = () => leavePreviewFocus(id);

    const onWindowBlur = () => {
      if (iframeRef.current && document.activeElement === iframeRef.current) enter();
    };
    const onFocusIn = (event: FocusEvent) => {
      const iframe = iframeRef.current;
      if (!iframe) return;
      if (event.target === iframe) enter();
      else leave();
    };
    const onWindowFocus = () => {
      if (document.activeElement !== iframeRef.current) leave();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (isPreviewFocusCaptured(id) && event.target !== iframeRef.current) {
        leave();
        if (document.activeElement === iframeRef.current) iframeRef.current?.blur();
      }
    };
    const stopOverlayObserver = observeBlockingOverlay(document, (open) => {
      if (open && isPreviewFocusCaptured(id)) {
        leave();
        iframeRef.current?.blur();
      }
    });

    window.addEventListener('blur', onWindowBlur);
    window.addEventListener('focus', onWindowFocus);
    window.addEventListener('focusin', onFocusIn, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      stopOverlayObserver();
      window.removeEventListener('blur', onWindowBlur);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('focusin', onFocusIn, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      leave();
      if (iframeRef.current && document.activeElement === iframeRef.current) {
        iframeRef.current.blur();
      }
    };
  }, [enter, focusCapture, iframeRef]);

  return {
    captureEscape: Boolean(focusCapture) && !isElectronRenderer(),
    onFrameFocus: enter,
    onFrameExitFocus,
  };
}
