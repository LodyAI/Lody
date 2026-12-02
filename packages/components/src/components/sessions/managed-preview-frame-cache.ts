import type { SessionId } from '@lody/shared';
import * as stylex from '@stylexjs/stylex';

import { LRUCache } from '@/lib/lru-cache';

type ManagedPreviewFrameEntry = {
  iframe: HTMLIFrameElement;
  viewerUrl: string;
  loaded: boolean;
  parkedTimer?: ReturnType<typeof setTimeout>;
};

type StatePreservingParent = HTMLElement & {
  moveBefore?: (node: Node, child: Node | null) => void;
};

export const MAX_MANAGED_PREVIEW_FRAMES = 10;
export const MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS = 10 * 60 * 1000;
const PRELOAD_FRAME_TTL_MS = 2 * 60 * 1000;

const styles = stylex.create({
  frame: {
    display: 'block',
    height: '100%',
    width: '100%',
    borderStyle: 'solid',
    borderWidth: '0px',
    backgroundColor: 'var(--color-white)',
  },
  preload: {
    position: 'fixed',
    left: -10000,
    top: 0,
    width: 'min(720px, 100vw)',
    height: '100vh',
    visibility: 'hidden',
    pointerEvents: 'none',
  },
});

// A single speculative frame, separate from the already-opened page LRU.
let preload:
  | {
      sessionId: string;
      entry: ManagedPreviewFrameEntry;
      dispose: () => void;
    }
  | undefined;

/**
 * Only an atomic move preserves an iframe's browsing context while reparenting.
 * Without it, parking and re-hosting a frame each reload the page, so caching
 * would cost more loads than mounting a fresh iframe every time.
 */
const supportsStatePreservingMove = (): boolean =>
  typeof HTMLElement !== 'undefined' &&
  typeof (HTMLElement.prototype as StatePreservingParent).moveBefore === 'function';

export const supportsCredentiallessManagedPreviewFrames = (): boolean =>
  typeof HTMLIFrameElement !== 'undefined' && 'credentialless' in HTMLIFrameElement.prototype;

/**
 * WebKit engines: desktop Safari and every iOS browser, including Chrome (CriOS),
 * Edge (EdgiOS), and Firefox (FxiOS) on iOS. Desktop Chromium, Gecko, and
 * Chromium-based WebViews are deliberately excluded.
 */
export const isWebKitUserAgent = (userAgent: string): boolean =>
  /\bAppleWebKit\//u.test(userAgent) && !/\b(?:Chrome|Chromium|Firefox|Edg)\//u.test(userAgent);

/**
 * How a self-contained HTML document may execute its own scripts.
 * - `automatic`: credentialless frames exist (Chromium), so a self-navigation
 *   is still cookie-less and the preview may run without a separate opt-in.
 * - `opt-in`: WebKit has no credentialless frames. A self-navigation would be an
 *   ordinary request, and the frame shares the app's main thread, so scripts run
 *   only after the user explicitly chooses to run them for this document.
 * - `unsupported`: any other engine (including Gecko) stays read-only.
 */
export type ExecutableHtmlPreviewSupport = 'automatic' | 'opt-in' | 'unsupported';

export const getExecutableHtmlPreviewSupport = (): ExecutableHtmlPreviewSupport => {
  if (supportsCredentiallessManagedPreviewFrames()) return 'automatic';
  if (typeof navigator !== 'undefined' && isWebKitUserAgent(navigator.userAgent)) return 'opt-in';
  return 'unsupported';
};

const clearParkedTimer = (entry: ManagedPreviewFrameEntry): void => {
  if (entry.parkedTimer !== undefined) {
    clearTimeout(entry.parkedTimer);
    entry.parkedTimer = undefined;
  }
};

const destroyEntry = (entry: ManagedPreviewFrameEntry): void => {
  clearParkedTimer(entry);
  entry.iframe.remove();
};

const frames = new LRUCache<string, ManagedPreviewFrameEntry>(MAX_MANAGED_PREVIEW_FRAMES, {
  onEvict: (_sessionId, entry) => destroyEntry(entry),
});

export const canPrepareManagedPreviewFrame = (sessionId: string): boolean =>
  supportsStatePreservingMove() && !frames.has(sessionId);

export const getCachedManagedPreviewFrameUrl = (sessionId: string): string | null => {
  if (!supportsStatePreservingMove()) return null;
  const cached = frames.get(sessionId);
  if (cached) return cached.viewerUrl;
  if (preload?.sessionId === sessionId) return preload.entry.viewerUrl;
  return null;
};

let parkingLot: HTMLDivElement | null = null;

const getParkingLot = (): HTMLDivElement => {
  if (parkingLot?.isConnected) return parkingLot;
  parkingLot = document.createElement('div');
  parkingLot.className = stylex.props(styles.preload).className ?? '';
  parkingLot.inert = true;
  parkingLot.setAttribute('aria-hidden', 'true');
  parkingLot.setAttribute('data-lody-managed-preview-parking', 'true');
  document.body.appendChild(parkingLot);
  return parkingLot;
};

const moveFrame = (parent: HTMLElement, entry: ManagedPreviewFrameEntry): void => {
  const statePreservingParent = parent as StatePreservingParent;
  if (
    entry.iframe.isConnected &&
    parent.isConnected &&
    typeof statePreservingParent.moveBefore === 'function'
  ) {
    try {
      statePreservingParent.moveBefore(entry.iframe, null);
      return;
    } catch {
      // Fall through for browser implementations with stricter move constraints.
    }
  }

  // A detach/attach pair rebuilds the nested browsing context, so the page is
  // reloading and whatever it had loaded before no longer counts.
  parent.appendChild(entry.iframe);
  entry.loaded = false;
};

const createEntry = (
  viewerUrl: string,
  title: string,
  documentHtml?: string,
  ownerDocument: Document = document
): ManagedPreviewFrameEntry => {
  const iframe = ownerDocument.createElement('iframe');
  const entry: ManagedPreviewFrameEntry = {
    iframe,
    viewerUrl,
    loaded: false,
  };
  iframe.className = stylex.props(styles.frame).className ?? '';
  iframe.title = title;
  iframe.setAttribute('data-lody-managed-preview-frame', 'true');
  if (documentHtml !== undefined) {
    // The source document is untrusted. It gets scripts for its own behavior and
    // the annotation runtime, but no same-origin, form, popup, download, modal,
    // storage, clipboard, fullscreen, or top-navigation privileges.
    iframe.setAttribute('sandbox', 'allow-scripts');
    // If source JavaScript navigates the iframe despite the self-contained
    // contract, keep the resulting request in a credentialless context where the
    // engine supports it. WebKit ignores the attribute: there a self-navigation
    // leaves the policy CSP behind and is an ordinary request, which is why WebKit
    // runs these documents only after an explicit user opt-in and the preview
    // surface exits rendered mode on any unexpected document load.
    iframe.setAttribute('credentialless', '');
    iframe.referrerPolicy = 'no-referrer';
    iframe.setAttribute(
      'allow',
      "accelerometer 'none'; autoplay 'none'; camera 'none'; clipboard-read 'none'; " +
        "clipboard-write 'none'; display-capture 'none'; encrypted-media 'none'; " +
        "fullscreen 'none'; geolocation 'none'; gyroscope 'none'; microphone 'none'; midi 'none'"
    );
  } else {
    // The managed application preview runs on an isolated endpoint origin and
    // needs normal app semantics, so the sandbox stays permissive but explicit.
    iframe.setAttribute('sandbox', 'allow-forms allow-modals allow-same-origin allow-scripts');
    iframe.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen');
  }
  iframe.addEventListener('load', () => {
    entry.loaded = true;
  });
  if (documentHtml === undefined) {
    iframe.src = viewerUrl;
  } else {
    iframe.srcdoc = documentHtml;
  }
  return entry;
};

/** The returned cleanup owns only preparation; it cannot destroy a claimed page. */
export const prepareManagedPreviewFrame = (
  sessionId: SessionId,
  viewerUrl: string,
  title: string
): (() => void) => {
  if (!canPrepareManagedPreviewFrame(sessionId)) return () => {};
  preload?.dispose();
  const host = document.createElement('div');
  host.className = stylex.props(styles.preload).className ?? '';
  host.inert = true;
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('data-lody-preview-preload', 'true');
  document.body.appendChild(host);
  const entry = createEntry(viewerUrl, title);
  host.appendChild(entry.iframe);
  let timer: ReturnType<typeof setTimeout>;
  const dispose = () => {
    clearTimeout(timer);
    if (preload?.entry === entry) {
      preload = undefined;
      destroyEntry(entry);
    }
    host.remove();
  };
  timer = setTimeout(dispose, PRELOAD_FRAME_TTL_MS);
  preload = { sessionId, entry, dispose };
  return dispose;
};

export const acquireManagedPreviewFrame = ({
  sessionId,
  viewerUrl,
  title,
  host,
  documentHtml,
  scriptsOptedIn = false,
}: {
  /** Cache key for application previews; static documents are never cached and need none. */
  sessionId: string | null;
  viewerUrl: string;
  title: string;
  host: HTMLElement;
  documentHtml?: string;
  /** The user explicitly chose to run this static document's scripts. */
  scriptsOptedIn?: boolean;
}): { iframe: HTMLIFrameElement; loaded: boolean } => {
  if (documentHtml !== undefined) {
    const support = getExecutableHtmlPreviewSupport();
    if (support === 'unsupported') {
      throw new Error('Static HTML preview is not supported by this browser engine.');
    }
    // Enforce the WebKit opt-in here, not only in the UI, so a new caller that
    // passes a document cannot run repository scripts without consent.
    if (support === 'opt-in' && !scriptsOptedIn) {
      throw new Error('Static HTML preview scripts require an explicit opt-in on this engine.');
    }
  }
  const hostDocument = host.ownerDocument;
  const inForeignDocument = hostDocument !== document;
  // Static documents can execute arbitrary user-authored JavaScript. Never
  // park them in the dormant-frame cache where they could keep running after
  // the file tab or rendered mode is no longer visible. Foreign-document hosts
  // (detached floating windows) also skip the main-document parking lot because
  // `moveBefore` cannot cross Document boundaries.
  if (documentHtml !== undefined || inForeignDocument || !supportsStatePreservingMove()) {
    const entry = createEntry(viewerUrl, title, documentHtml, hostDocument);
    host.appendChild(entry.iframe);
    return { iframe: entry.iframe, loaded: false };
  }
  if (sessionId === null) throw new Error('Managed application previews require a session.');

  const prepared = preload?.sessionId === sessionId ? preload : undefined;
  if (prepared && prepared.entry.viewerUrl !== viewerUrl) prepared.dispose();
  let entry =
    frames.get(sessionId) ?? (preload?.sessionId === sessionId ? preload.entry : undefined);
  if (!entry) {
    entry = createEntry(viewerUrl, title, documentHtml);
  } else {
    clearParkedTimer(entry);
    entry.iframe.title = title;
    if (entry.viewerUrl !== viewerUrl) {
      entry.viewerUrl = viewerUrl;
      entry.loaded = false;
      entry.iframe.src = viewerUrl;
    }
  }

  // Re-inserting marks the in-use frame as most recently used, so it can never
  // be the entry evicted to make room for another session.
  frames.set(sessionId, entry);
  moveFrame(host, entry);
  if (preload?.entry === entry) {
    const claimed = preload;
    preload = undefined;
    claimed.dispose();
  }
  return { iframe: entry.iframe, loaded: entry.loaded };
};

export const releaseManagedPreviewFrame = (
  sessionId: string | null,
  iframe: HTMLIFrameElement
): void => {
  if (sessionId === null) {
    // Static documents are never cached; their JavaScript dies with the surface.
    iframe.remove();
    return;
  }
  const entry = frames.get(sessionId);
  if (!entry || entry.iframe !== iframe) {
    // Never cached (no atomic move) or already superseded: nothing to preserve.
    iframe.remove();
    return;
  }
  moveFrame(getParkingLot(), entry);
  clearParkedTimer(entry);
  entry.parkedTimer = setTimeout(() => {
    if (frames.get(sessionId) === entry) {
      frames.delete(sessionId);
      destroyEntry(entry);
    }
  }, MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS);
};

export const clearManagedPreviewFrame = (sessionId: string): void => {
  if (preload?.sessionId === sessionId) preload.dispose();
  const entry = frames.get(sessionId);
  if (!entry) return;
  frames.delete(sessionId);
  destroyEntry(entry);
};

export const clearAllManagedPreviewFrames = (): void => {
  preload?.dispose();
  for (const entry of frames.values()) {
    destroyEntry(entry);
  }
  frames.clear();
};
