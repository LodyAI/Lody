// @vitest-environment jsdom
import { act, useState, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import type { MachineId, SessionId, SessionMeta } from '@lody/shared';
import { STATIC_HTML_PREVIEW_URL } from '@lody/shared/local-file-preview';
import * as VA from '@lody/shared/visual-annotation-types';

import { userAtom } from '../src/atoms';
import { ManagedPreviewSurface } from '../src/components/sessions/managed-preview-surface';
import * as Cache from '../src/components/sessions/managed-preview-frame-cache';
import {
  isPreviewFocusCaptured,
  resetPreviewFocusCaptureForTest,
} from '../src/lib/commands/preview-focus-capture';

const mocks = vi.hoisted(() => ({ comments: [], createComment: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_k: string, fb?: string) => fb ?? _k }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('../src/components/preview/visual-annotation-comments-overlay', () => ({
  VisualAnnotationCommentsOverlay: () => null,
}));
vi.mock('../src/hooks/use-preview-visual-comment-doc', () => ({
  usePreviewVisualCommentDoc: () => ({
    doc: { meta: { sessionId: 'session-annotation' }, turns: {} },
    comments: mocks.comments,
    createComment: mocks.createComment,
    toggleResolved: vi.fn(),
    markSubmitted: vi.fn(),
    waitUntilSynced: vi.fn(),
    ready: true,
    synced: true,
  }),
}));
vi.mock('../src/hooks/use-session-doc', () => ({
  useSessionDoc: () => ({ doc: { history: [] } }),
}));
vi.mock('../src/lib/resize-observer', () => ({ observeResizeOnAnimationFrame: () => () => {} }));

const session: SessionMeta = {
  id: 'session-annotation' as SessionId,
  machineId: 'machine-annotation' as MachineId,
  createdAt: '2026-07-21T00:00:00.000Z',
  userId: 'user-1',
  status: { type: 'idle' },
  cliType: 'builtin',
  agentType: 'codex',
};
const rect = {
  x: 100,
  y: 140,
  width: 120,
  height: 40,
  top: 140,
  left: 100,
  right: 220,
  bottom: 180,
};
const vp = { width: 800, height: 600, scrollX: 0, scrollY: 0, devicePixelRatio: 1 };
const targetMsg = {
  type: VA.VISUAL_ANNOTATION_TARGET_MESSAGE_TYPE,
  payload: {
    page: { url: '/docs', pathname: '/docs', title: 'Docs', viewport: vp },
    click: { clientX: 120, clientY: 160, pageX: 120, pageY: 160 },
    target: {
      tag: 'button',
      id: 'save',
      attributes: { id: 'save' },
      text: 'Save',
      rect,
      selector: '#save',
      xpath: '//*[@id="save"]',
      outerHTMLPreview: '<button id="save">Save</button>',
    },
    ancestors: [],
    nearbyText: { self: 'Save', siblingTexts: [] },
    style: {},
  },
};
const stateMsg = (url: string, title = 'Preview', loading = false) => ({
  type: VA.MANAGED_BROWSER_STATE_MESSAGE_TYPE,
  payload: { url, title, loading, canGoBack: false, canGoForward: false },
});
const V_ORG = 'http://127.0.0.1:61234';
const V_URL = `${V_ORG}/`;
const STATIC_URL = 'https://html-file-preview.invalid/result.html';
const TTL = Cache.MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS;
const UA_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
type Movable = HTMLElement & { moveBefore?: (n: Node, c: Node | null) => void };
type CredProto = HTMLIFrameElement & { credentialless?: boolean };
type SProps = ComponentProps<typeof ManagedPreviewSurface>;
const setCred = () =>
  Object.defineProperty(HTMLIFrameElement.prototype, 'credentialless', {
    configurable: true,
    value: false,
    writable: true,
  });
const withoutCred = (run: (ua: MockInstance<() => string>) => void) => {
  const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'credentialless');
  const ua = vi.spyOn(navigator, 'userAgent', 'get');
  const proto = HTMLIFrameElement.prototype as CredProto;
  try {
    delete proto.credentialless;
    run(ua);
  } finally {
    ua.mockRestore();
    if (desc) Object.defineProperty(HTMLIFrameElement.prototype, 'credentialless', desc);
    else delete proto.credentialless;
  }
};

describe('ManagedPreviewSurface', () => {
  let root: Root | undefined;
  let box: HTMLDivElement | undefined;
  const q = <T extends Element = HTMLElement>(sel: string) => box!.querySelector<T>(sel);
  const mkStore = () => {
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Test User', email: 'test@example.com' });
    return store;
  };
  const mount = async (el: React.ReactNode, store = mkStore()) => {
    if (!box)
      ((box = document.body.appendChild(document.createElement('div'))), (root = createRoot(box)));
    await act(async () => root?.render(<Provider store={store}>{el}</Provider>));
    return store;
  };
  const mountSurf = async (over: Partial<SProps> = {}, store = mkStore()) => {
    const props: SProps = {
      session,
      viewerUrl: V_URL,
      logicalUrl: 'http://localhost:5173/',
      annotationEnabled: false,
      ...over,
    };
    await mount(<ManagedPreviewSurface {...props} />, store);
    const iframe = q<HTMLIFrameElement>('iframe')!;
    if (!iframe?.contentWindow) throw new Error('Expected preview iframe');
    return { store, iframe };
  };
  const send = (origin: string, source: Window | null, data: unknown) =>
    act(
      async () => void window.dispatchEvent(new MessageEvent('message', { origin, source, data }))
    );
  const load = (f: HTMLIFrameElement) => act(async () => void f.dispatchEvent(new Event('load')));
  const spyPost = (f: HTMLIFrameElement) =>
    vi.spyOn(f.contentWindow!, 'postMessage').mockImplementation(() => {});

  beforeAll(() => {
    setCred();
    (HTMLElement.prototype as Movable).moveBefore = function (n, c) {
      this.insertBefore(n, c);
    };
  });
  afterAll(() => {
    delete (HTMLIFrameElement.prototype as CredProto).credentialless;
    delete (HTMLElement.prototype as Movable).moveBefore;
  });
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.comments.length = 0;
    mocks.createComment.mockImplementation(async (i) => ({
      id: 'comment-1',
      turnId: i.turnId,
      status: 'completed',
      body: i.body,
      anchor: i.anchor,
      authorId: 'user-1',
      authorName: 'Test User',
      createdAt: 1,
      updatedAt: 1,
    }));
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    Cache.clearManagedPreviewFrame(session.id);
    resetPreviewFocusCaptureForTest();
    ((root = undefined), box?.remove(), (box = undefined));
    (vi.clearAllMocks(), vi.restoreAllMocks(), vi.useRealTimers());
  });

  it('runs static HTML as an uncached opaque-origin srcdoc', async () => {
    const onBrowserStateChange = vi.fn();
    const html = '<!doctype html><html><body>Preview</body></html>';
    const { store, iframe: f } = await mountSurf({
      viewerUrl: STATIC_URL,
      logicalUrl: STATIC_URL,
      documentHtml: html,
      onBrowserStateChange,
    });
    expect([
      f.getAttribute('sandbox'),
      f.getAttribute('srcdoc'),
      f.getAttribute('src'),
      f.hasAttribute('credentialless'),
      f.referrerPolicy,
      f.getAttribute('allow')?.includes("camera 'none'"),
    ]).toEqual(['allow-scripts', html, null, true, 'no-referrer', true]);
    const pm = spyPost(f);
    await load(f);
    expect(pm).toHaveBeenCalledWith(expect.any(Object), '*');
    await send('null', f.contentWindow, stateMsg('about:srcdoc'));
    expect(onBrowserStateChange).toHaveBeenCalledWith(expect.objectContaining({ url: STATIC_URL }));
    await mount(null, store);
    expect(f.isConnected).toBe(false);
  });

  it('ignores the desktop shell load and reloads the document in a fresh sandbox', async () => {
    vi.stubGlobal('__LODY_ELECTRON__', true);
    const store = mkStore();
    let loading = false;
    const render = (command?: { id: number; action: 'reload' }) =>
      mountSurf(
        {
          viewerUrl: STATIC_URL,
          logicalUrl: STATIC_URL,
          documentHtml: '<main>Preview</main>',
          onLoadingChange: (value) => {
            loading = value;
          },
          command,
        },
        store
      );
    try {
      const { iframe } = await render();
      await load(iframe);
      expect(loading).toBe(true);
      const { iframe: fresh } = await render({ id: 1, action: 'reload' });
      expect(iframe.isConnected).toBe(false);
      expect(fresh.src).toBe(STATIC_HTML_PREVIEW_URL);
      expect(fresh.hasAttribute('srcdoc')).toBe(false);
      expect(fresh.hasAttribute('credentialless')).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('retires static frames on self-navigation or unload, ignores parent reloads, and reloads fresh', async () => {
    const onNavigationRequest = vi.fn();
    const documentHtml = '<!doctype html><p>Preview</p>';
    const store = mkStore();
    const renderSt = (command?: { id: number; action: 'reload' }) =>
      mountSurf(
        {
          viewerUrl: STATIC_URL,
          logicalUrl: STATIC_URL,
          documentHtml,
          command,
          onNavigationRequest,
        },
        store
      );
    const sig = (f: HTMLIFrameElement, type: string) => send('null', f.contentWindow, { type });
    const { iframe: f1 } = await renderSt();
    spyPost(f1);
    await load(f1);
    await sig(f1, VA.MANAGED_BROWSER_READY_MESSAGE_TYPE);
    await load(f1);
    expect([onNavigationRequest.mock.calls.length, f1.isConnected]).toEqual([0, true]);
    await load(f1);
    expect([onNavigationRequest.mock.lastCall, f1.isConnected]).toEqual([[STATIC_URL], false]);

    onNavigationRequest.mockClear();
    const { iframe: f2 } = await renderSt({ id: 1, action: 'reload' });
    expect(f2).not.toBe(f1);
    spyPost(f2);
    await sig(f2, VA.MANAGED_BROWSER_READY_MESSAGE_TYPE);
    await renderSt({ id: 2, action: 'reload' });
    await sig(f2, VA.MANAGED_BROWSER_DOCUMENT_UNLOAD_MESSAGE_TYPE);
    expect([onNavigationRequest.mock.calls.length, f2.isConnected]).toEqual([0, true]);
    await sig(f2, VA.MANAGED_BROWSER_READY_MESSAGE_TYPE);
    await sig(f2, VA.MANAGED_BROWSER_DOCUMENT_UNLOAD_MESSAGE_TYPE);
    expect([onNavigationRequest.mock.calls, f2.isConnected]).toEqual([[[STATIC_URL]], false]);
    await load(f2);
    expect(onNavigationRequest).toHaveBeenCalledOnce();
    const { iframe: f3 } = await renderSt({ id: 3, action: 'reload' });
    expect([f3 !== f2, f3.getAttribute('srcdoc')]).toEqual([true, documentHtml]);
  });

  it('classifies executable HTML support by engine and requires opt-in consent', () => {
    const cases: [string, Cache.ExecutableHtmlPreviewSupport][] = [
      [UA_IOS, 'opt-in'],
      ['Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 CriOS/130.0 Safari/604.1', 'opt-in'],
      ['Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0', 'unsupported'],
      ['Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/130.0 Safari/537.36', 'unsupported'],
    ];
    withoutCred((ua) => {
      for (const [str, exp] of cases)
        (ua.mockReturnValue(str), expect(Cache.getExecutableHtmlPreviewSupport()).toBe(exp));
      ua.mockReturnValue(UA_IOS);
      const host = document.createElement('div');
      const req = {
        sessionId: null,
        viewerUrl: STATIC_URL,
        title: 'P',
        host,
        documentHtml: '<p>a</p>',
      };
      expect(() => Cache.acquireManagedPreviewFrame(req)).toThrow(/opt-in/u);
      expect(host.querySelector('iframe')).toBeNull();
      const f = Cache.acquireManagedPreviewFrame({ ...req, scriptsOptedIn: true });
      expect(f.iframe.getAttribute('srcdoc')).toBe('<p>a</p>');
      Cache.releaseManagedPreviewFrame(null, f.iframe);
      setCred();
      expect(Cache.getExecutableHtmlPreviewSupport()).toBe('automatic');
    });
  });

  it('accepts runtime data only from the current exact Quick origin and frame, including after restore', async () => {
    const [o1, o2] = [
      'https://first-preview.trycloudflare.com',
      'https://restored-preview.trycloudflare.com',
    ];
    function Harness({ origin }: { origin: string }) {
      const [st, setSt] = useState('untouched');
      const [nav, setNav] = useState('untouched');
      return (
        <>
          <output data-testid="out">
            {st}|{nav}
          </output>
          <ManagedPreviewSurface
            session={session}
            viewerUrl={`${origin}/docs?__lody_preview_token=synthetic`}
            logicalUrl="http://localhost:5173/docs"
            annotationEnabled
            onBrowserStateChange={(x) => setSt(x.title)}
            onNavigationRequest={setNav}
          />
        </>
      );
    }
    const store = await mount(<Harness origin={o1} />);
    const f1 = q<HTMLIFrameElement>('iframe')!;
    const msgs = [
      targetMsg,
      stateMsg('/docs', 'accepted'),
      { type: VA.MANAGED_BROWSER_NAVIGATION_REQUEST_MESSAGE_TYPE, payload: { url: '/next' } },
    ];
    const sendAll = (origin: string, source: Window | null) =>
      act(async () =>
        msgs.forEach((data) =>
          window.dispatchEvent(new MessageEvent('message', { origin, source, data }))
        )
      );
    for (const o of [o2, 'http://first-preview.trycloudflare.com', 'null'])
      await sendAll(o, f1.contentWindow);
    await sendAll(o1, window);
    await sendAll(o1, null);
    expect([q('textarea'), q('[data-testid="out"]')?.textContent]).toEqual([
      null,
      'untouched|untouched',
    ]);

    await sendAll(o1, f1.contentWindow);
    expect([Boolean(q('textarea')), q('[data-testid="out"]')?.textContent]).toEqual([
      true,
      'accepted|/next',
    ]);

    await mount(<Harness origin={o2} />, store);
    const f2 = q<HTMLIFrameElement>('iframe')!;
    expect(q('textarea')).toBeNull();
    await sendAll(o1, f2.contentWindow);
    await sendAll(o2, window);
    expect(q('textarea')).toBeNull();
    await sendAll(o2, f2.contentWindow);
    expect([Boolean(q('textarea')), f2.src.includes(o2)]).toEqual([true, true]);
  });

  it('stages a newly created annotation reference in the matching chat input', async () => {
    const onAddVisualAnnotationToChat = vi.fn(() => true);
    const { iframe } = await mountSurf({ annotationEnabled: true, onAddVisualAnnotationToChat });
    const pm = spyPost(iframe);
    await load(iframe);
    await send(V_ORG, iframe.contentWindow, targetMsg);
    const ta = q<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        ta,
        'Move to toolbar'
      );
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => q<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    expect(mocks.createComment).toHaveBeenCalledOnce();
    expect(onAddVisualAnnotationToChat).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'visual_annotation',
        commentId: 'comment-1',
        body: 'Move to toolbar',
      })
    );
    const anchor = expect.arrayContaining([expect.objectContaining({ commentId: 'comment-1' })]);
    expect(pm).toHaveBeenCalledWith(
      expect.objectContaining({
        type: VA.RESOLVE_VISUAL_ANNOTATION_ANCHORS_MESSAGE_TYPE,
        payload: { anchors: anchor },
      }),
      V_ORG
    );
  });

  it('keeps the page and reload usable without a runtime and accepts a late handshake', async () => {
    vi.useFakeTimers();
    function Browser() {
      const [avail, setAvail] = useState(false);
      const [ld, setLd] = useState(false);
      const [err, setErr] = useState<string | null>(null);
      const [cmd, setCmd] = useState<{ id: number; action: 'reload' }>();
      return (
        <>
          <output>{`${ld ? 'loading' : 'loaded'};${avail ? 'annotatable' : 'unavailable'};${err ?? 'no error'}`}</output>
          <button onClick={() => setCmd((c) => ({ id: (c?.id ?? 0) + 1, action: 'reload' }))}>
            Reload
          </button>
          <ManagedPreviewSurface
            session={session}
            viewerUrl={V_URL}
            logicalUrl="http://localhost:5173/"
            annotationEnabled={false}
            command={cmd}
            onAnnotationAvailabilityChange={setAvail}
            onLoadingChange={setLd}
            onRuntimeError={setErr}
          />
        </>
      );
    }
    await mount(<Browser />);
    const f = q<HTMLIFrameElement>('iframe')!;
    const out = () => q('output')?.textContent;
    const pm = spyPost(f);
    await send(V_ORG, f.contentWindow, { type: VA.MANAGED_BROWSER_READY_MESSAGE_TYPE });
    expect(pm).toHaveBeenCalledWith(
      { type: VA.SET_ANNOTATION_MODE_MESSAGE_TYPE, enabled: false, captureEscape: false },
      V_ORG
    );
    expect(out()).toBe('loading;unavailable;no error');
    await load(f);
    await act(async () => vi.advanceTimersByTime(30_000));
    expect([out(), q('iframe')]).toEqual(['loaded;unavailable;no error', f]);
    f.src = `${V_ORG}/error`;
    await act(async () => q<HTMLButtonElement>('button')?.click());
    expect(f.src).toBe(V_URL);
    await load(f);
    await send(V_ORG, f.contentWindow, stateMsg(V_URL, 'Preview', true));
    expect(out()).toBe('loading;annotatable;no error');
    await load(f);
    expect(out()).toBe('loaded;unavailable;no error');
    f.src = `${V_ORG}/error`;
    await act(async () => q<HTMLButtonElement>('button')?.click());
    expect(f.src).toBe(V_URL);
  });

  it('manages docked iframe focus capture across pointerdown, blocking overlays, and Escape', async () => {
    const returnEl = document.body.appendChild(document.createElement('div'));
    returnEl.tabIndex = -1;
    const otherBtn = document.body.appendChild(document.createElement('button'));

    try {
      await mount(
        <ManagedPreviewSurface
          session={session}
          viewerUrl={V_URL}
          logicalUrl="http://localhost:5173/"
          annotationEnabled={false}
          onAnnotationAvailabilityChange={vi.fn()}
          onLoadingChange={vi.fn()}
          onRuntimeError={vi.fn()}
          focusCapture={{ id: 'docked-test', returnFocusTo: { current: returnEl } }}
        />
      );
      const f = q<HTMLIFrameElement>('iframe')!;
      const pm = spyPost(f);
      await load(f);

      await send(V_ORG, f.contentWindow, { type: VA.MANAGED_BROWSER_READY_MESSAGE_TYPE });
      expect(pm).toHaveBeenCalledWith(
        { type: VA.SET_ANNOTATION_MODE_MESSAGE_TYPE, enabled: false, captureEscape: true },
        V_ORG
      );

      await send(V_ORG, f.contentWindow, { type: VA.MANAGED_BROWSER_FOCUS_MESSAGE_TYPE });
      expect(isPreviewFocusCaptured('docked-test')).toBe(true);

      // Clicking elsewhere releases capture passively without stealing focus from otherBtn.
      await act(async () => {
        otherBtn.focus();
        otherBtn.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      });
      expect(isPreviewFocusCaptured('docked-test')).toBe(false);
      expect(document.activeElement).toBe(otherBtn);

      // Opening a blocking Base UI dialog releases capture and blocks re-entry while open.
      await send(V_ORG, f.contentWindow, { type: VA.MANAGED_BROWSER_FOCUS_MESSAGE_TYPE });
      expect(isPreviewFocusCaptured('docked-test')).toBe(true);
      const dialog = document.body.appendChild(document.createElement('div'));
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('data-open', '');
      try {
        await act(async () => {
          await Promise.resolve();
        });
        expect(isPreviewFocusCaptured('docked-test')).toBe(false);
        await send(V_ORG, f.contentWindow, { type: VA.MANAGED_BROWSER_FOCUS_MESSAGE_TYPE });
        expect(isPreviewFocusCaptured('docked-test')).toBe(false);
      } finally {
        dialog.remove();
      }

      // Explicit Escape exit clears capture and returns focus to returnFocusTo.
      await send(V_ORG, f.contentWindow, { type: VA.MANAGED_BROWSER_FOCUS_MESSAGE_TYPE });
      expect(isPreviewFocusCaptured('docked-test')).toBe(true);
      await send(V_ORG, f.contentWindow, { type: VA.MANAGED_BROWSER_EXIT_FOCUS_MESSAGE_TYPE });
      expect(isPreviewFocusCaptured('docked-test')).toBe(false);
      expect(document.activeElement).toBe(returnEl);
    } finally {
      returnEl.remove();
      otherBtn.remove();
    }
  });

  it('parks managed preview frames offscreen without display:none and evicts after TTL unless reacquired', async () => {
    vi.useFakeTimers();
    const { store, iframe: first } = await mountSurf();
    await load(first);
    await mount(null, store);
    expect(q('iframe')).toBeNull();
    expect((await mountSurf({}, store)).iframe).toBe(first);
    await mount(null, store);
    const lot = document.querySelector<HTMLDivElement>(
      '[data-lody-managed-preview-parking="true"]'
    );
    expect([
      Boolean(lot),
      lot?.hidden,
      lot?.inert,
      lot?.getAttribute('aria-hidden'),
      lot?.contains(first),
    ]).toEqual([true, false, true, 'true', true]);
    vi.advanceTimersByTime(TTL / 2);
    const host = document.body.appendChild(document.createElement('div'));
    const re = Cache.acquireManagedPreviewFrame({
      sessionId: session.id,
      viewerUrl: V_URL,
      title: 'M',
      host,
    });
    expect([re.iframe, re.loaded]).toEqual([first, true]);
    vi.advanceTimersByTime(TTL);
    expect(first.isConnected).toBe(true);
    Cache.releaseManagedPreviewFrame(session.id, first);
    vi.advanceTimersByTime(TTL - 1);
    expect(first.isConnected).toBe(true);
    vi.advanceTimersByTime(1);
    expect(first.isConnected).toBe(false);
    host.remove();
  });
});
