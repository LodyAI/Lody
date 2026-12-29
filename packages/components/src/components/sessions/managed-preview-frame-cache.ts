import * as stylex from '@stylexjs/stylex';
import {
  DESKTOP_STATIC_HTML_SANDBOX,
  STATIC_HTML_PREVIEW_URL,
} from '@lody/shared/local-file-preview';
import { isElectronRenderer } from '@/lib/electron';
import { LRUCache } from '@/lib/lru-cache';
import {
  moveNodePreservingState,
  supportsStatePreservingMove,
} from '@/lib/state-preserving-iframe-host';

type Entry = {
  iframe: HTMLIFrameElement;
  viewerUrl: string;
  loaded: boolean;
  timer?: ReturnType<typeof setTimeout>;
};
export type ExecutableHtmlPreviewSupport = 'automatic' | 'opt-in' | 'unsupported';
export const MAX_MANAGED_PREVIEW_FRAMES = 5;
export const MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS = 10 * 60 * 1000;
const STATIC_ALLOW =
  "accelerometer 'none'; autoplay 'none'; camera 'none'; clipboard-read 'none'; clipboard-write 'none'; display-capture 'none'; encrypted-media 'none'; fullscreen 'none'; geolocation 'none'; gyroscope 'none'; microphone 'none'; midi 'none'";
const s = stylex.create({
  frame: {
    display: 'block',
    height: '100%',
    width: '100%',
    borderWidth: 0,
    backgroundColor: '#fff',
  },
  hide: { position: 'fixed', left: -10000, top: 0, visibility: 'hidden', pointerEvents: 'none' },
  sz: { width: 'min(720px, 100vw)', height: '100vh' },
});
let preload: { id: string; entry: Entry; dispose: () => void } | undefined;
let parkingLot: HTMLDivElement | null = null;
const canMove = supportsStatePreservingMove;
const destroy = (e: Entry) => (clearTimeout(e.timer), (e.timer = undefined), e.iframe.remove());
const frames = new LRUCache<string, Entry>(MAX_MANAGED_PREVIEW_FRAMES, {
  onEvict: (_id, e) => destroy(e),
});
const preloadFor = (id: string) => (preload?.id === id ? preload : undefined);

export const getExecutableHtmlPreviewSupport = (): ExecutableHtmlPreviewSupport => {
  if (typeof HTMLIFrameElement !== 'undefined' && 'credentialless' in HTMLIFrameElement.prototype)
    return 'automatic';
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  return /\bAppleWebKit\//u.test(ua) && !/\b(?:Chrome|Chromium|Firefox|Edg)\//u.test(ua)
    ? 'opt-in'
    : 'unsupported';
};
export const canPrepareManagedPreviewFrame = (id: string) => canMove() && !frames.has(id);
export const getCachedManagedPreviewFrameUrl = (id: string): string | null =>
  canMove() ? (frames.get(id)?.viewerUrl ?? preloadFor(id)?.entry.viewerUrl ?? null) : null;
const hiddenHost = (attr: string) => {
  const h = document.createElement('div');
  ((h.className = stylex.props(s.hide, s.sz).className ?? ''),
    (h.inert = true),
    h.setAttribute('aria-hidden', 'true'),
    h.setAttribute(attr, 'true'));
  return document.body.appendChild(h);
};
const moveFrame = (parent: HTMLElement, e: Entry) => {
  if (!moveNodePreservingState(parent, e.iframe)) e.loaded = false;
};
const createEntry = (
  viewerUrl: string,
  title: string,
  html?: string,
  ownerDocument: Document = document
): Entry => {
  const f = ownerDocument.createElement('iframe');
  const e: Entry = { iframe: f, viewerUrl, loaded: false };
  ((f.className = stylex.props(s.frame).className ?? ''),
    (f.title = title),
    f.setAttribute('data-lody-managed-preview-frame', 'true'));
  if (html !== undefined) {
    const desktop = isElectronRenderer();
    f.setAttribute('sandbox', desktop ? DESKTOP_STATIC_HTML_SANDBOX : 'allow-scripts');
    f.setAttribute('credentialless', '');
    f.setAttribute('allow', STATIC_ALLOW);
    f.referrerPolicy = 'no-referrer';
    if (desktop) f.src = STATIC_HTML_PREVIEW_URL;
    else f.srcdoc = html;
  } else {
    (f.setAttribute('sandbox', 'allow-forms allow-modals allow-same-origin allow-scripts'),
      f.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen'),
      (f.src = viewerUrl));
  }
  return (f.addEventListener('load', () => (e.loaded = true)), e);
};

export const prepareManagedPreviewFrame = (
  id: string,
  viewerUrl: string,
  title: string
): (() => void) => {
  if (!canPrepareManagedPreviewFrame(id)) return () => {};
  preload?.dispose();
  const host = hiddenHost('data-lody-preview-preload');
  const entry = createEntry(viewerUrl, title);
  host.appendChild(entry.iframe);
  const dispose = () => (
    clearTimeout(timer),
    preload?.entry === entry && ((preload = undefined), destroy(entry)),
    host.remove()
  );
  const timer = setTimeout(dispose, 2 * 60 * 1000);
  return ((preload = { id, entry, dispose }), dispose);
};
export const acquireManagedPreviewFrame = (o: {
  sessionId: string | null;
  viewerUrl: string;
  title: string;
  host: HTMLElement;
  documentHtml?: string;
  scriptsOptedIn?: boolean;
}) => {
  if (o.documentHtml !== undefined) {
    const sup = getExecutableHtmlPreviewSupport();
    if (sup === 'unsupported')
      throw new Error('Static HTML preview is not supported by this browser engine.');
    if (sup === 'opt-in' && !o.scriptsOptedIn)
      throw new Error('Static HTML preview scripts require an explicit opt-in on this engine.');
  }
  const ownerDocument = o.host.ownerDocument ?? document;
  const isForeignDocument = ownerDocument !== document;
  if (o.documentHtml !== undefined || !canMove() || isForeignDocument) {
    if (isForeignDocument && o.sessionId !== null) clearManagedPreviewFrame(o.sessionId);
    const e = createEntry(o.viewerUrl, o.title, o.documentHtml, ownerDocument);
    return (o.host.appendChild(e.iframe), { iframe: e.iframe, loaded: false });
  }
  if (o.sessionId === null) throw new Error('Managed application previews require a session.');
  const prep = preloadFor(o.sessionId);
  if (prep && prep.entry.viewerUrl !== o.viewerUrl) prep.dispose();
  const e =
    frames.get(o.sessionId) ?? preloadFor(o.sessionId)?.entry ?? createEntry(o.viewerUrl, o.title);
  (clearTimeout(e.timer), (e.timer = undefined), (e.iframe.title = o.title));
  if (e.viewerUrl !== o.viewerUrl)
    ((e.viewerUrl = o.viewerUrl), (e.loaded = false), (e.iframe.src = o.viewerUrl));
  (frames.set(o.sessionId, e), moveFrame(o.host, e));
  if (preload?.entry === e) {
    const claimed = preload;
    ((preload = undefined), claimed.dispose());
  }
  return { iframe: e.iframe, loaded: e.loaded };
};
export const releaseManagedPreviewFrame = (id: string | null, iframe: HTMLIFrameElement) => {
  const e = id === null ? undefined : frames.get(id);
  if (!e || e.iframe !== iframe) return iframe.remove();
  moveFrame(
    parkingLot?.isConnected
      ? parkingLot
      : (parkingLot = hiddenHost('data-lody-managed-preview-parking')),
    e
  );
  clearTimeout(e.timer);
  e.timer = setTimeout(
    () => frames.get(id!) === e && (frames.delete(id!), destroy(e)),
    MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS
  );
};
export const clearManagedPreviewFrame = (id: string) => {
  preloadFor(id)?.dispose();
  const e = frames.get(id);
  if (e) (frames.delete(id), destroy(e));
};
export const clearAllManagedPreviewFrames = () => {
  preload?.dispose();
  for (const e of frames.values()) destroy(e);
  frames.clear();
};
