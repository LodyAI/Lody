import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as stylex from '@stylexjs/stylex';
import { Button } from '@lody/ui/button';
import { Quote } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { useSafeAreaCollisionPadding } from '@/hooks/use-safe-area-insets';
import { isNativeAppShell } from '@/lib/native-platform';
import type { QuoteSource } from '@/lib/quote-source';
import { selectedMessageMarkdown } from './message-quote-markdown';
import { captureQuoteSource } from './quote-draft-highlight';

const styles = stylex.create({
  floating: { position: 'fixed', zIndex: 60 },
});

const NATIVE_QUOTE_EVENT = 'lody:selection-quote';
const TOUCH_DOCK_BOTTOM_MARGIN = 8;
const activeNativeMenuOwners = new WeakMap<Window, symbol>();

type NativeSelectionMenuWindow = Window & {
  webkit?: {
    messageHandlers?: {
      lodySelectionMenu?: { postMessage: (message: { active: boolean; label: string }) => void };
    };
  };
  LodySelectionMenu?: {
    setAction?: (active: boolean, label: string) => void;
  };
};

function hasNativeSelectionMenu(win: Window | null): boolean {
  if (!win) return false;
  const nativeWin = win as NativeSelectionMenuWindow;
  return Boolean(
    nativeWin.webkit?.messageHandlers?.lodySelectionMenu?.postMessage ||
    nativeWin.LodySelectionMenu?.setAction
  );
}

function publishNativeSelectionMenu(win: Window | null, active: boolean, label: string): void {
  if (!win) return;
  const nativeWin = win as NativeSelectionMenuWindow;
  try {
    const iosHandler = nativeWin.webkit?.messageHandlers?.lodySelectionMenu;
    if (iosHandler?.postMessage) {
      iosHandler.postMessage({ active, label });
      return;
    }
    nativeWin.LodySelectionMenu?.setAction?.(active, label);
  } catch {
    // Native bridge unavailable during teardown.
  }
}

function claimNativeSelectionMenu(win: Window | null, owner: symbol, label: string): void {
  if (!win) return;
  activeNativeMenuOwners.set(win, owner);
  publishNativeSelectionMenu(win, true, label);
}

function releaseNativeSelectionMenu(win: Window | null, owner: symbol): void {
  if (!win || activeNativeMenuOwners.get(win) !== owner) return;
  activeNativeMenuOwners.delete(win);
  publishNativeSelectionMenu(win, false, '');
}

function isQuoteableTarget(root: HTMLElement, target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object' || !('nodeType' in target)) return false;
  const node = target as Node;
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  if (!el) return false;
  if (el.closest('button,input,textarea,[contenteditable="true"]')) return false;
  const region = el.closest('[data-message-quote-text]');
  return Boolean(region && root.contains(region));
}

function isTouchSelectionEnvironment(win: Window | null): boolean {
  if (!win) return false;
  if (isNativeAppShell()) return true;
  return typeof win.matchMedia === 'function' && win.matchMedia('(pointer: coarse)').matches;
}

type Capture = {
  text: string;
  range: Range;
  multiplePassages: boolean;
  anchor: { center: number; top: number; bottom: number };
  bounds: { left: number; right: number; top: number; bottom: number };
};

// A turn can render consecutive text entries as separate virtual rows. Do not
// mistake those rows for separate messages, or snapshot a gap in a virtualized
// selection while its intervening rows are still unavailable. Intervening rows
// may be process chrome (group headers, activity summaries, tool steps): the
// Markdown snapshot only captures [data-message-quote-text] prose regions, so
// drag-selecting continuous narration across them loses nothing the user meant
// to quote. What stays rejected is a cross-turn selection or an interval whose
// rows are not all mounted, where prose could be missing from the snapshot.
function isSinglePassage(root: HTMLElement, start: Element, end: Element): boolean {
  if (start === end) return true;
  const startRow = start.closest<HTMLElement>('[data-conversation-row-key]');
  const endRow = end.closest<HTMLElement>('[data-conversation-row-key]');
  const turnId = startRow?.dataset.conversationTurnId;
  const first = Number(startRow?.dataset.virtualIndex);
  const last = Number(endRow?.dataset.virtualIndex);
  if (
    !turnId ||
    turnId !== endRow?.dataset.conversationTurnId ||
    !Number.isInteger(first) ||
    !Number.isInteger(last) ||
    first > last
  )
    return false;
  const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-conversation-row-key]')).filter(
    (row) => {
      const index = Number(row.dataset.virtualIndex);
      return index >= first && index <= last;
    }
  );
  return (
    rows.length === last - first + 1 &&
    rows.every((row) => row.dataset.conversationTurnId === turnId)
  );
}

/** A portal action, not a row or a composer bar: it cannot resize the viewport. */
export function MessageQuoteAction({
  root,
  enabled,
  onQuote,
}: {
  root: HTMLElement | null;
  enabled: boolean;
  onQuote: (text: string, source?: QuoteSource) => boolean;
}) {
  const { t } = useTranslation();
  const {
    top: safeTop,
    right: safeRight,
    bottom: safeBottom,
    left: safeLeft,
  } = useSafeAreaCollisionPadding();
  const [capture, setCapture] = useState<Capture | null>(null);
  const captureRef = useRef<Capture | null>(null);
  captureRef.current = capture;
  const ownerRef = useRef<symbol>(Symbol('message-quote-action'));
  const actionRef = useRef<HTMLDivElement>(null);
  const onQuoteRef = useRef(onQuote);
  onQuoteRef.current = onQuote;
  const ownerWindow = root?.ownerDocument.defaultView ?? null;
  const nativeMenu = hasNativeSelectionMenu(ownerWindow);
  const defaultQuoteLabel = t('composer.quoteMessage', 'Quote');
  const separateQuoteLabel = t('composer.messageQuoteSeparateAction', 'Quote passages separately');
  const labelForCapture = useCallback(
    (next: Pick<Capture, 'multiplePassages'> | null) =>
      next?.multiplePassages ? separateQuoteLabel : defaultQuoteLabel,
    [defaultQuoteLabel, separateQuoteLabel]
  );
  const actionLabel = labelForCapture(capture);

  const readSelectionCapture = useCallback((): Capture | null => {
    if (!root) return null;
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    if (!win) return null;
    const selection = doc.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const element = (node: Node) => (node instanceof win.Element ? node : node.parentElement);
    const start = element(range.startContainer)?.closest('[data-message-quote-text]');
    const end = element(range.endContainer)?.closest('[data-message-quote-text]');
    if (!start || !end || !root.contains(start) || !root.contains(end)) return null;
    if (
      element(range.startContainer)?.closest('button,input,textarea,[contenteditable="true"]') ||
      element(range.endContainer)?.closest('button,input,textarea,[contenteditable="true"]')
    ) {
      return null;
    }
    const text = selection.toString();
    if (!text.trim()) return null;
    const rects = Array.from(range.getClientRects());
    const rootBounds = root.getBoundingClientRect();
    const viewport = win.visualViewport;
    const leftEdge = viewport?.offsetLeft ?? 0;
    const topEdge = viewport?.offsetTop ?? 0;
    const width = viewport?.width ?? win.innerWidth;
    const height = viewport?.height ?? win.innerHeight;
    const bounds = {
      left: Math.max(rootBounds.left, leftEdge + safeLeft),
      right: Math.min(rootBounds.right, leftEdge + width - safeRight),
      top: Math.max(rootBounds.top, topEdge + safeTop),
      bottom: Math.min(rootBounds.bottom, topEdge + height - safeBottom),
    };
    const visible = rects.filter(
      (rect) =>
        rect.bottom > bounds.top &&
        rect.top < bounds.bottom &&
        rect.right > bounds.left &&
        rect.left < bounds.right
    );
    const first = visible[0];
    const last = visible.at(-1);
    if (!first || !last) return null;
    return {
      text,
      range: range.cloneRange(),
      multiplePassages: !isSinglePassage(root, start, end),
      anchor: { center: (first.left + first.right) / 2, top: first.top, bottom: last.bottom },
      bounds,
    };
  }, [root, safeBottom, safeLeft, safeRight, safeTop]);

  const commitQuote = useCallback(() => {
    const current = captureRef.current ?? readSelectionCapture();
    if (!root || !current) return;
    const start = (
      current.range.startContainer.nodeType === Node.ELEMENT_NODE
        ? (current.range.startContainer as Element)
        : current.range.startContainer.parentElement
    )?.closest('[data-message-quote-text]');
    const end = (
      current.range.endContainer.nodeType === Node.ELEMENT_NODE
        ? (current.range.endContainer as Element)
        : current.range.endContainer.parentElement
    )?.closest('[data-message-quote-text]');
    if (current.multiplePassages || !start || !end || !isSinglePassage(root, start, end)) {
      toast.error(
        t(
          'composer.messageQuoteSeparatePassages',
          'Select one passage at a time; you can add several quotes.'
        )
      );
      return;
    }
    if (current.text.length > 50_000) {
      toast.error(t('composer.messageQuoteTooLong', 'Select up to 50,000 characters to quote.'));
      return;
    }
    if (!current.range.startContainer.isConnected || !root.contains(current.range.startContainer)) {
      captureRef.current = null;
      setCapture(null);
      releaseNativeSelectionMenu(ownerWindow, ownerRef.current);
      return;
    }
    let markdown: string;
    try {
      markdown = selectedMessageMarkdown(current.range, root);
      if (!markdown.trim()) throw new Error('Empty quote');
    } catch {
      toast.error(
        t(
          'composer.messageQuoteFormatFailed',
          'Could not preserve this selection. Try selecting it again.'
        )
      );
      return;
    }
    if (markdown.length > 50_000) {
      toast.error(t('composer.messageQuoteTooLong', 'Select up to 50,000 characters to quote.'));
      return;
    }
    if (onQuoteRef.current(markdown, captureQuoteSource(current.range, root))) {
      captureRef.current = null;
      setCapture(null);
      releaseNativeSelectionMenu(ownerWindow, ownerRef.current);
    }
  }, [ownerWindow, readSelectionCapture, root, t]);

  useLayoutEffect(() => {
    const action = actionRef.current;
    if (!capture || !action || nativeMenu) return;
    const { width, height } = action.getBoundingClientRect();
    const { anchor, bounds } = capture;
    if (isTouchSelectionEnvironment(ownerWindow)) {
      // Touch browsers place their own Copy/Look Up callout above (or below) the
      // selection. Docking the quote pill at the bottom edge of the message area
      // keeps it clear of both the OS menu and selection handles.
      const dockedCenter = (bounds.left + bounds.right) / 2;
      const dockedTop = bounds.bottom - height - TOUCH_DOCK_BOTTOM_MARGIN;
      action.style.left = `${Math.max(
        bounds.left,
        Math.min(dockedCenter - width / 2, bounds.right - width)
      )}px`;
      action.style.top = `${Math.max(bounds.top, Math.min(dockedTop, bounds.bottom - height))}px`;
      return;
    }
    const above = anchor.top - height - 6;
    const top = above >= bounds.top ? above : anchor.bottom + 6;
    action.style.left = `${Math.max(
      bounds.left,
      Math.min(anchor.center - width / 2, bounds.right - width)
    )}px`;
    action.style.top = `${Math.max(bounds.top, Math.min(top, bounds.bottom - height))}px`;
  }, [capture, nativeMenu, ownerWindow]);

  useEffect(() => {
    if (!ownerWindow || !nativeMenu || !root || !enabled || !capture) return;
    claimNativeSelectionMenu(ownerWindow, ownerRef.current, actionLabel);
  }, [actionLabel, capture, enabled, nativeMenu, ownerWindow, root]);

  useEffect(() => {
    if (!ownerWindow || !nativeMenu) return undefined;
    const owner = ownerRef.current;
    if (!root || !enabled) {
      releaseNativeSelectionMenu(ownerWindow, owner);
    }
    return () => {
      releaseNativeSelectionMenu(ownerWindow, owner);
    };
  }, [enabled, nativeMenu, ownerWindow, root]);

  useEffect(() => {
    if (!ownerWindow || !nativeMenu || !root || !enabled) return undefined;
    const owner = ownerRef.current;
    const onNativeQuote = () => {
      if (activeNativeMenuOwners.get(ownerWindow) !== owner) return;
      commitQuote();
    };
    ownerWindow.addEventListener(NATIVE_QUOTE_EVENT, onNativeQuote);
    return () => {
      ownerWindow.removeEventListener(NATIVE_QUOTE_EVENT, onNativeQuote);
    };
  }, [commitQuote, enabled, nativeMenu, ownerWindow, root]);
  useEffect(() => {
    captureRef.current = null;
    setCapture(null);
    if (!root || !enabled) return undefined;
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    if (!win) return undefined;
    const owner = ownerRef.current;
    let dragging = false;
    let armedTouchTarget = false;
    let frame: number | undefined;
    let dismissed = false;
    const update = () => {
      frame = undefined;
      if ((!nativeMenu && dragging) || dismissed) return;
      const next = readSelectionCapture();
      if (!next) {
        if (!actionRef.current?.contains(doc.activeElement)) {
          captureRef.current = null;
          setCapture(null);
          if (nativeMenu && !armedTouchTarget) {
            releaseNativeSelectionMenu(win, owner);
          }
        }
        return;
      }
      armedTouchTarget = false;
      captureRef.current = next;
      setCapture(next);
      if (nativeMenu) {
        claimNativeSelectionMenu(win, owner, labelForCapture(next));
      }
    };
    const schedule = () => {
      if (frame === undefined) frame = win.requestAnimationFrame(update);
    };
    const onSelectionChange = () => {
      if (nativeMenu) {
        update();
        return;
      }
      schedule();
    };
    const down = (event: PointerEvent) => {
      if (actionRef.current?.contains(event.target as Node)) return;
      dismissed = false;
      if (nativeMenu) {
        if (isQuoteableTarget(root, event.target)) {
          // Arm the native menu on touch start so WKWebView buildMenu / Android
          // ActionMode already have the Quote label before long-press completes.
          armedTouchTarget = true;
          claimNativeSelectionMenu(win, owner, defaultQuoteLabel);
        } else {
          armedTouchTarget = false;
          captureRef.current = null;
          setCapture(null);
          releaseNativeSelectionMenu(win, owner);
        }
        return;
      }
      dragging = root.contains(event.target as Node);
      captureRef.current = null;
      setCapture(null);
    };
    const up = () => {
      dragging = false;
      armedTouchTarget = false;
      if (nativeMenu) {
        update();
        return;
      }
      schedule();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        dismissed = true;
        captureRef.current = null;
        setCapture(null);
        releaseNativeSelectionMenu(win, owner);
      } else if (event.shiftKey) {
        dismissed = false;
        schedule();
      }
    };
    doc.addEventListener('selectionchange', onSelectionChange);
    doc.addEventListener('pointerdown', down, true);
    doc.addEventListener('pointerup', up, true);
    doc.addEventListener('pointercancel', up, true);
    doc.addEventListener('keydown', key);
    doc.addEventListener('scroll', schedule, true);
    win.addEventListener('resize', schedule);
    win.visualViewport?.addEventListener('resize', schedule);
    win.visualViewport?.addEventListener('scroll', schedule);
    return () => {
      if (frame !== undefined) win.cancelAnimationFrame(frame);
      doc.removeEventListener('selectionchange', onSelectionChange);
      doc.removeEventListener('pointerdown', down, true);
      doc.removeEventListener('pointerup', up, true);
      doc.removeEventListener('pointercancel', up, true);
      doc.removeEventListener('keydown', key);
      doc.removeEventListener('scroll', schedule, true);
      win.removeEventListener('resize', schedule);
      win.visualViewport?.removeEventListener('resize', schedule);
      win.visualViewport?.removeEventListener('scroll', schedule);
    };
  }, [defaultQuoteLabel, enabled, labelForCapture, nativeMenu, readSelectionCapture, root]);
  if (!root || !enabled) return null;
  if (!capture || nativeMenu) return null;
  return createPortal(
    <div
      ref={actionRef}
      data-message-quote-action=""
      data-message-quote-layout={isTouchSelectionEnvironment(ownerWindow) ? 'docked' : 'floating'}
      {...stylex.props(styles.floating)}
    >
      <Button
        type="button"
        variant="secondary"
        size="small"
        onPointerDown={(event) => event.preventDefault()}
        onClick={commitQuote}
      >
        <Quote size={14} />
        {actionLabel}
      </Button>
    </div>,
    root.ownerDocument.body
  );
}
