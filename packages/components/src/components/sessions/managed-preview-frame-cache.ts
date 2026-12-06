import type { SessionId } from '@lody/shared';
import * as stylex from '@stylexjs/stylex';
import { LRUCache } from '@/lib/lru-cache';

type Entry = {
  iframe: HTMLIFrameElement;
  viewerUrl: string;
  loaded: boolean;
  timer?: ReturnType<typeof setTimeout>;
};
type Movable = HTMLElement & { moveBefore?: (node: Node, child: Node | null) => void };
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
let preload: { id: SessionId; entry: Entry; dispose: () => void } | undefined;
let parkingLot: HTMLDivElement | null = null;
const canMove = () =>
  typeof HTMLElement !== 'undefined' &&
  typeof (HTMLElement.prototype as Movable).moveBefore === 'function';
const destroy = (e: Entry) => (clearTimeout(e.timer), (e.timer = undefined), e.iframe.remove());
const frames = new LRUCache<SessionId, Entry>(MAX_MANAGED_PREVIEW_FRAMES, {
  onEvict: (_id, e) => destroy(e),
});
const preloadFor = (id: SessionId) => (preload?.id === id ? preload : undefined);

export const getExecutableHtmlPreviewSupport = (): ExecutableHtmlPreviewSupport => {
  if (typeof HTMLIFrameElement !== 'undefined' && 'credentialless' in HTMLIFrameElement.prototype)
    return 'automatic';
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  return /\bAppleWebKit\//u.test(ua) && !/\b(?:Chrome|Chromium|Firefox|Edg)\//u.test(ua)
    ? 'opt-in'
    : 'unsupported';
};
export const canPrepareManagedPreviewFrame = (id: SessionId) => canMove() && !frames.has(id);
export const getCachedManagedPreviewFrameUrl = (id: SessionId): string | null =>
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
  const p = parent as Movable;
  if (e.iframe.isConnected && parent.isConnected && typeof p.moveBefore === 'function') {
    try {
      return p.moveBefore(e.iframe, null);
    } catch {
      /* fall through */
    }
  }
  (parent.appendChild(e.iframe), (e.loaded = false));
};
const createEntry = (viewerUrl: string, title: string, html?: string): Entry => {
  const f = document.createElement('iframe');
  const e: Entry = { iframe: f, viewerUrl, loaded: false };
  ((f.className = stylex.props(s.frame).className ?? ''),
    (f.title = title),
    f.setAttribute('data-lody-managed-preview-frame', 'true'));
  if (html !== undefined) {
    (f.setAttribute('sandbox', 'allow-scripts'),
      f.setAttribute('credentialless', ''),
      f.setAttribute('allow', STATIC_ALLOW));
    ((f.referrerPolicy = 'no-referrer'), (f.srcdoc = html));
  } else {
    (f.setAttribute('sandbox', 'allow-forms allow-modals allow-same-origin allow-scripts'),
      f.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen'),
      (f.src = viewerUrl));
  }
  return (f.addEventListener('load', () => (e.loaded = true)), e);
};

export const prepareManagedPreviewFrame = (
  id: SessionId,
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
  sessionId: SessionId | null;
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
  if (o.documentHtml !== undefined || !canMove()) {
    const e = createEntry(o.viewerUrl, o.title, o.documentHtml);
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
export const releaseManagedPreviewFrame = (id: SessionId | null, iframe: HTMLIFrameElement) => {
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
export const clearManagedPreviewFrame = (id: SessionId) => {
  preloadFor(id)?.dispose();
  const e = frames.get(id);
  if (e) (frames.delete(id), destroy(e));
};
export const clearAllManagedPreviewFrames = () => {
  preload?.dispose();
  for (const e of frames.values()) destroy(e);
  frames.clear();
};
