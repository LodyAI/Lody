import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { STATIC_HTML_PREVIEW_PORT, STATIC_HTML_PREVIEW_URL } from '@lody/shared/local-file-preview';
import * as VA from '@lody/shared/visual-annotation-types';
import { usePopupWindow } from '@/lib/popup-window-portal';
import { buildManagedViewerUrlForLogicalUrl, toManagedLogicalUrl } from '@/lib/session-browser-url';
import * as Cache from './managed-preview-frame-cache';

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const isState = (v: unknown): v is VA.ManagedBrowserStateMessage['payload'] =>
  isRec(v) &&
  [v.url, v.title].every((x) => typeof x === 'string') &&
  [v.loading, v.canGoBack, v.canGoForward].every((x) => typeof x === 'boolean');

export type ManagedPreviewFrameOptions = {
  hostRef: RefObject<HTMLDivElement | null>;
  sessionId: string | null;
  viewerUrl: string;
  logicalUrl: string;
  documentHtml?: string;
  scriptsOptedIn?: boolean;
  title: string;
  annotationEnabled: boolean;
  captureEscape?: boolean;
  command?: { id: number; action: VA.ManagedBrowserCommand };
  invalidRuntimeUrlMessage?: string;
  onAnnotationAvailabilityChange?: (available: boolean) => void;
  onRuntimeError?: (error: string | null) => void;
  onLoadingChange?: (loading: boolean) => void;
  onBrowserStateChange?: (state: VA.ManagedBrowserStateMessage['payload']) => void;
  onNavigationRequest?: (url: string) => void;
  onFrameFocus?: () => void;
  onFrameExitFocus?: () => void;
  onRuntimeMessage?: (data: unknown) => void;
};
type StaticPhase = 'bootstrap' | 'pending' | 'reloading' | 'ready' | 'loaded' | 'retired';

export function useManagedPreviewFrame(o: ManagedPreviewFrameOptions) {
  const popupWindow = usePopupWindow();
  const ownerWindow = popupWindow?.ownerWindow ?? (typeof window !== 'undefined' ? window : null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const handledCmdRef = useRef(0);
  const staticPhaseRef = useRef<StaticPhase>('pending');
  const [iframeLoaded, setIframeLoaded] = useState(false);
  const [frameGen, setFrameGen] = useState(0);
  const isStatic = o.documentHtml !== undefined;
  const previewOrigin = isStatic ? 'null' : new URL(o.viewerUrl).origin;
  const postOrigin = isStatic ? '*' : previewOrigin;
  const optRef = useRef({ ...o, previewOrigin, postOrigin });
  optRef.current = { ...o, previewOrigin, postOrigin };
  const h = useRef({
    sendMode: () =>
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: VA.SET_ANNOTATION_MODE_MESSAGE_TYPE,
          enabled: optRef.current.annotationEnabled,
          ...(optRef.current.captureEscape !== undefined
            ? { captureEscape: optRef.current.captureEscape }
            : {}),
        },
        optRef.current.postOrigin
      ),
    setLoaded: (loaded: boolean) => (
      setIframeLoaded(loaded),
      optRef.current.onLoadingChange?.(!loaded)
    ),
    retire: () => {
      if (staticPhaseRef.current === 'retired') return;
      ((staticPhaseRef.current = 'retired'), iframeRef.current?.remove(), setIframeLoaded(false));
      const c = optRef.current;
      (c.onAnnotationAvailabilityChange?.(false),
        c.onLoadingChange?.(false),
        c.onNavigationRequest?.(c.logicalUrl));
    },
  }).current;
  const postToPreview = useCallback(
    (msg: unknown) =>
      void (iframeLoaded && iframeRef.current?.contentWindow?.postMessage(msg, postOrigin)),
    [iframeLoaded, postOrigin]
  );
  const mapRuntimeUrl = (url: string) =>
    isStatic ? o.logicalUrl : toManagedLogicalUrl(url, o.logicalUrl);

  useLayoutEffect(() => {
    const host = o.hostRef.current;
    if (!host) return;
    const frame = Cache.acquireManagedPreviewFrame({
      sessionId: o.sessionId,
      viewerUrl: o.viewerUrl,
      title: optRef.current.title,
      host,
      documentHtml: o.documentHtml,
      scriptsOptedIn: o.scriptsOptedIn ?? false,
    });
    iframeRef.current = frame.iframe;
    staticPhaseRef.current = frame.iframe.src === STATIC_HTML_PREVIEW_URL ? 'bootstrap' : 'pending';
    const onLoad = () => {
      const c = optRef.current;
      if (c.documentHtml !== undefined) {
        if (staticPhaseRef.current === 'bootstrap' || staticPhaseRef.current === 'retired') return;
        if (staticPhaseRef.current === 'loaded') return h.retire();
        if (staticPhaseRef.current === 'ready') staticPhaseRef.current = 'loaded';
      }
      (h.setLoaded(true), c.onAnnotationAvailabilityChange?.(false), h.sendMode());
    };
    (frame.iframe.addEventListener('load', onLoad),
      h.setLoaded(frame.loaded),
      optRef.current.onAnnotationAvailabilityChange?.(false),
      optRef.current.onRuntimeError?.(null));
    return () => {
      frame.iframe.removeEventListener('load', onLoad);
      if (iframeRef.current === frame.iframe) iframeRef.current = null;
      Cache.releaseManagedPreviewFrame(
        o.documentHtml === undefined ? o.sessionId : null,
        frame.iframe
      );
    };
  }, [o.documentHtml, frameGen, o.hostRef, o.scriptsOptedIn, o.sessionId, o.viewerUrl, h]);

  useEffect(() => void (iframeRef.current && (iframeRef.current.title = o.title)), [o.title]);
  useEffect(
    () => void (iframeLoaded && h.sendMode()),
    [o.annotationEnabled, o.captureEscape, iframeLoaded, h]
  );
  useEffect(() => {
    const cmd = o.command;
    if (!cmd || cmd.id === handledCmdRef.current) return;
    if (cmd.action !== 'reload')
      return void (
        iframeLoaded &&
        ((handledCmdRef.current = cmd.id),
        postToPreview({ type: VA.MANAGED_BROWSER_COMMAND_MESSAGE_TYPE, command: cmd.action }))
      );
    handledCmdRef.current = cmd.id;
    const c = optRef.current;
    const f = iframeRef.current;
    if (c.documentHtml !== undefined) {
      if (staticPhaseRef.current === 'retired' || f?.src === STATIC_HTML_PREVIEW_URL)
        return (h.setLoaded(false), setFrameGen((g) => g + 1));
      if (f)
        (h.setLoaded(false), (staticPhaseRef.current = 'reloading'), (f.srcdoc = c.documentHtml));
      return;
    }
    if (!f) return;
    h.setLoaded(false);
    try {
      f.src = buildManagedViewerUrlForLogicalUrl(c.viewerUrl, c.logicalUrl);
    } catch {
      f.src = c.viewerUrl;
    }
  }, [o.command, iframeLoaded, postToPreview, h]);

  // Listen in the same commit that mounts the frame. The desktop bootstrap
  // transfers its port once and may already have loaded before passive effects.
  useLayoutEffect(() => {
    const onMsg = (ev: MessageEvent<unknown>) => {
      const c = optRef.current;
      if (
        !ev.source ||
        ev.origin !== c.previewOrigin ||
        ev.source !== iframeRef.current?.contentWindow
      )
        return;
      const d = isRec(ev.data) ? ev.data : null;
      const st = c.documentHtml !== undefined;
      const tp = d?.type;
      if (staticPhaseRef.current === 'bootstrap') {
        const port = ev.ports[0];
        if (tp !== STATIC_HTML_PREVIEW_PORT || !port || c.documentHtml === undefined) return;
        staticPhaseRef.current = 'pending';
        port.postMessage(c.documentHtml);
        port.close();
        return;
      }
      if (tp === VA.MANAGED_BROWSER_READY_MESSAGE_TYPE) {
        if (st && (staticPhaseRef.current === 'pending' || staticPhaseRef.current === 'reloading'))
          staticPhaseRef.current = 'ready';
        return h.sendMode();
      }
      if (tp === VA.MANAGED_BROWSER_DOCUMENT_UNLOAD_MESSAGE_TYPE)
        return !st
          ? undefined
          : staticPhaseRef.current === 'reloading'
            ? void (staticPhaseRef.current = 'pending')
            : h.retire();
      if (tp === VA.MANAGED_BROWSER_STATE_MESSAGE_TYPE && isState(d!.payload)) {
        try {
          const url = st ? c.logicalUrl : toManagedLogicalUrl(d!.payload.url, c.logicalUrl);
          (c.onAnnotationAvailabilityChange?.(true),
            c.onRuntimeError?.(null),
            c.onLoadingChange?.(d!.payload.loading),
            c.onBrowserStateChange?.({ ...d!.payload, url }));
        } catch {
          (c.onAnnotationAvailabilityChange?.(false),
            c.onRuntimeError?.(c.invalidRuntimeUrlMessage ?? null));
        }
        return;
      }
      if (tp === VA.MANAGED_BROWSER_FOCUS_MESSAGE_TYPE) return c.onFrameFocus?.();
      if (tp === VA.MANAGED_BROWSER_EXIT_FOCUS_MESSAGE_TYPE) return c.onFrameExitFocus?.();
      if (
        tp === VA.MANAGED_BROWSER_NAVIGATION_REQUEST_MESSAGE_TYPE &&
        isRec(d!.payload) &&
        typeof d!.payload.url === 'string'
      )
        return c.onNavigationRequest?.(d!.payload.url);
      c.onRuntimeMessage?.(ev.data);
    };
    if (!ownerWindow) return undefined;
    ownerWindow.addEventListener('message', onMsg);
    return () => ownerWindow.removeEventListener('message', onMsg);
  }, [h, ownerWindow]);
  return { iframeRef, iframeLoaded, postToPreview, mapRuntimeUrl };
}
