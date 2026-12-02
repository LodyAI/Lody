// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import type { MachineId, SessionId, SessionMeta } from '@lody/shared';
import {
  MANAGED_BROWSER_DOCUMENT_UNLOAD_MESSAGE_TYPE,
  MANAGED_BROWSER_STATE_MESSAGE_TYPE,
  MANAGED_BROWSER_NAVIGATION_REQUEST_MESSAGE_TYPE,
  MANAGED_BROWSER_READY_MESSAGE_TYPE,
  SET_ANNOTATION_MODE_MESSAGE_TYPE,
  RESOLVE_VISUAL_ANNOTATION_ANCHORS_MESSAGE_TYPE,
  VISUAL_ANNOTATION_TARGET_MESSAGE_TYPE,
} from '@lody/shared/visual-annotation-types';

import { userAtom } from '../src/atoms';
import { ManagedPreviewSurface } from '../src/components/sessions/managed-preview-surface';
import {
  MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS,
  acquireManagedPreviewFrame,
  clearManagedPreviewFrame,
  getExecutableHtmlPreviewSupport,
  isWebKitUserAgent,
  releaseManagedPreviewFrame,
} from '../src/components/sessions/managed-preview-frame-cache';

const mocks = vi.hoisted(() => ({
  comments: [],
  createComment: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback ?? _key }),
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

vi.mock('../src/lib/resize-observer', () => ({
  observeResizeOnAnimationFrame: () => () => {},
}));

const session: SessionMeta = {
  id: 'session-annotation' as SessionId,
  machineId: 'machine-annotation' as MachineId,
  createdAt: '2026-07-21T00:00:00.000Z',
  userId: 'user-1',
  status: { type: 'idle' },
  cliType: 'builtin',
  agentType: 'codex',
};

const targetMessage = {
  type: VISUAL_ANNOTATION_TARGET_MESSAGE_TYPE,
  payload: {
    page: {
      url: '/docs',
      pathname: '/docs',
      title: 'Docs',
      viewport: {
        width: 800,
        height: 600,
        scrollX: 0,
        scrollY: 0,
        devicePixelRatio: 1,
      },
    },
    click: { clientX: 120, clientY: 160, pageX: 120, pageY: 160 },
    target: {
      tag: 'button',
      id: 'save',
      attributes: { id: 'save' },
      text: 'Save',
      rect: {
        x: 100,
        y: 140,
        width: 120,
        height: 40,
        top: 140,
        left: 100,
        right: 220,
        bottom: 180,
      },
      selector: '#save',
      xpath: '//*[@id="save"]',
      outerHTMLPreview: '<button id="save">Save</button>',
    },
    ancestors: [],
    nearbyText: { self: 'Save', siblingTexts: [] },
    style: {},
  },
};

const IOS_SAFARI_USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

/** Runs `run` with credentialless iframes removed and `navigator.userAgent` spied, then restores both. */
const withoutCredentiallessFrames = (run: (userAgent: MockInstance<() => string>) => void) => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'credentialless');
  const userAgent = vi.spyOn(navigator, 'userAgent', 'get');
  const prototype = HTMLIFrameElement.prototype as HTMLIFrameElement & { credentialless?: boolean };
  try {
    delete prototype.credentialless;
    run(userAgent);
  } finally {
    userAgent.mockRestore();
    if (descriptor)
      Object.defineProperty(HTMLIFrameElement.prototype, 'credentialless', descriptor);
    else delete prototype.credentialless;
  }
};

type StatePreservingElement = HTMLElement & {
  moveBefore?: (node: Node, child: Node | null) => void;
};

describe('ManagedPreviewSurface', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  // The frame cache only engages on engines with an atomic, state-preserving
  // move; jsdom has none, so give it an equivalent (jsdom's insertBefore does
  // not discard a browsing context) instead of exercising the uncached path.
  beforeAll(() => {
    Object.defineProperty(HTMLIFrameElement.prototype, 'credentialless', {
      configurable: true,
      value: false,
      writable: true,
    });
    (HTMLElement.prototype as StatePreservingElement).moveBefore = function moveBefore(
      this: HTMLElement,
      node: Node,
      child: Node | null
    ) {
      this.insertBefore(node, child);
    };
  });

  afterAll(() => {
    delete (HTMLIFrameElement.prototype as HTMLIFrameElement & { credentialless?: boolean })
      .credentialless;
    delete (HTMLElement.prototype as StatePreservingElement).moveBefore;
  });

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    mocks.comments.length = 0;
    mocks.createComment.mockImplementation(async (input) => ({
      id: 'comment-1',
      turnId: input.turnId,
      status: 'completed',
      body: input.body,
      anchor: input.anchor,
      authorId: 'user-1',
      authorName: 'Test User',
      createdAt: 1,
      updatedAt: 1,
    }));
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    clearManagedPreviewFrame(session.id);
    root = undefined;
    container?.remove();
    container = undefined;
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('runs static HTML as an uncached opaque-origin srcdoc', async () => {
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Test User', email: 'test@example.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onBrowserStateChange = vi.fn();
    const logicalUrl = 'https://html-file-preview.invalid/result.html';
    const documentHtml = '<!doctype html><html><body>Preview</body></html>';

    await act(async () => {
      root?.render(
        <Provider store={store}>
          <ManagedPreviewSurface
            session={session}
            viewerUrl={logicalUrl}
            logicalUrl={logicalUrl}
            documentHtml={documentHtml}
            annotationEnabled={false}
            onAnnotationAvailabilityChange={vi.fn()}
            onRuntimeError={vi.fn()}
            onLoadingChange={vi.fn()}
            onBrowserStateChange={onBrowserStateChange}
            onNavigationRequest={vi.fn()}
          />
        </Provider>
      );
    });

    const iframe = container.querySelector('iframe');
    if (!iframe?.contentWindow) throw new Error('Expected static preview iframe');
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.getAttribute('srcdoc')).toBe(documentHtml);
    expect(iframe.getAttribute('src')).toBeNull();
    expect(iframe.hasAttribute('credentialless')).toBe(true);
    expect(iframe.referrerPolicy).toBe('no-referrer');
    expect(iframe.getAttribute('allow')).toContain("camera 'none'");

    const postMessage = vi.spyOn(iframe.contentWindow, 'postMessage').mockImplementation(() => {});
    await act(async () => iframe.dispatchEvent(new Event('load')));
    expect(postMessage).toHaveBeenCalledWith(expect.any(Object), '*');

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: iframe.contentWindow,
          data: {
            type: MANAGED_BROWSER_STATE_MESSAGE_TYPE,
            payload: {
              url: 'about:srcdoc',
              title: 'Preview',
              loading: false,
              canGoBack: false,
              canGoForward: false,
            },
          },
        })
      );
    });
    expect(onBrowserStateChange).toHaveBeenCalledWith(expect.objectContaining({ url: logicalUrl }));

    await act(async () => {
      root?.render(<Provider store={store}>{null}</Provider>);
    });
    expect(iframe.isConnected).toBe(false);
  });

  it('leaves rendered mode when a live static document navigates itself', async () => {
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Test User', email: 'test@example.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onNavigationRequest = vi.fn();
    const logicalUrl = 'https://html-file-preview.invalid/result.html';

    await act(async () => {
      root?.render(
        <Provider store={store}>
          <ManagedPreviewSurface
            session={session}
            viewerUrl={logicalUrl}
            logicalUrl={logicalUrl}
            documentHtml="<!doctype html><p>Preview</p>"
            annotationEnabled={false}
            onAnnotationAvailabilityChange={vi.fn()}
            onRuntimeError={vi.fn()}
            onLoadingChange={vi.fn()}
            onBrowserStateChange={vi.fn()}
            onNavigationRequest={onNavigationRequest}
          />
        </Provider>
      );
    });
    const iframe = container.querySelector('iframe');
    if (!iframe?.contentWindow) throw new Error('Expected static preview iframe');
    vi.spyOn(iframe.contentWindow, 'postMessage').mockImplementation(() => {});

    // An engine's initial load before the runtime announces itself is ordinary.
    await act(async () => iframe.dispatchEvent(new Event('load')));
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'null',
          source: iframe.contentWindow,
          data: { type: MANAGED_BROWSER_READY_MESSAGE_TYPE },
        })
      );
    });
    await act(async () => iframe.dispatchEvent(new Event('load')));
    expect(onNavigationRequest).not.toHaveBeenCalled();
    expect(iframe.isConnected).toBe(true);

    // A later load the parent did not start is script self-navigation.
    await act(async () => iframe.dispatchEvent(new Event('load')));
    expect(onNavigationRequest).toHaveBeenCalledWith(logicalUrl);
    expect(iframe.isConnected).toBe(false);
  });

  it('retires a static frame on the runtime unload signal, ignores parent reloads, and reloads fresh', async () => {
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Test User', email: 'test@example.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onNavigationRequest = vi.fn();
    const logicalUrl = 'https://html-file-preview.invalid/result.html';
    const documentHtml = '<!doctype html><p>Preview</p>';
    const renderSurface = (command?: { id: number; action: 'reload' }) =>
      root?.render(
        <Provider store={store}>
          <ManagedPreviewSurface
            session={session}
            viewerUrl={logicalUrl}
            logicalUrl={logicalUrl}
            documentHtml={documentHtml}
            command={command}
            annotationEnabled={false}
            onAnnotationAvailabilityChange={vi.fn()}
            onRuntimeError={vi.fn()}
            onLoadingChange={vi.fn()}
            onBrowserStateChange={vi.fn()}
            onNavigationRequest={onNavigationRequest}
          />
        </Provider>
      );
    const sendFromFrame = (frame: HTMLIFrameElement, type: string) =>
      act(async () => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'null',
            source: frame.contentWindow,
            data: { type },
          })
        );
      });

    await act(async () => renderSurface());
    const iframe = container.querySelector('iframe');
    if (!iframe?.contentWindow) throw new Error('Expected static preview iframe');
    vi.spyOn(iframe.contentWindow, 'postMessage').mockImplementation(() => {});
    await sendFromFrame(iframe, MANAGED_BROWSER_READY_MESSAGE_TYPE);

    // A parent-owned reload replaces the srcdoc; its unload signal is expected.
    await act(async () => renderSurface({ id: 1, action: 'reload' }));
    await sendFromFrame(iframe, MANAGED_BROWSER_DOCUMENT_UNLOAD_MESSAGE_TYPE);
    expect(onNavigationRequest).not.toHaveBeenCalled();
    expect(iframe.isConnected).toBe(true);
    await sendFromFrame(iframe, MANAGED_BROWSER_READY_MESSAGE_TYPE);

    // Page script replacing the document is caught on unload, before the srcdoc
    // (or the replacement page) ever fires load.
    await sendFromFrame(iframe, MANAGED_BROWSER_DOCUMENT_UNLOAD_MESSAGE_TYPE);
    expect(onNavigationRequest).toHaveBeenCalledOnce();
    expect(onNavigationRequest).toHaveBeenCalledWith(logicalUrl);
    expect(iframe.isConnected).toBe(false);
    // The replacement page's load is not reported a second time.
    await act(async () => iframe.dispatchEvent(new Event('load')));
    expect(onNavigationRequest).toHaveBeenCalledOnce();

    // A caller that stays mounted can reload into a fresh frame.
    await act(async () => renderSurface({ id: 2, action: 'reload' }));
    const fresh = container.querySelector('iframe');
    expect(fresh).not.toBeNull();
    expect(fresh).not.toBe(iframe);
    expect(fresh?.getAttribute('srcdoc')).toBe(documentHtml);
  });

  it('refuses an executable static frame on opt-in engines without explicit consent', () => {
    withoutCredentiallessFrames((userAgent) => {
      userAgent.mockReturnValue(IOS_SAFARI_USER_AGENT);
      const host = document.createElement('div');
      const request = {
        sessionId: null,
        viewerUrl: 'https://html-file-preview.invalid/a.html',
        title: 'Preview',
        host,
        documentHtml: '<p>a</p>',
      };
      expect(() => acquireManagedPreviewFrame(request)).toThrow(/opt-in/u);
      expect(host.querySelector('iframe')).toBeNull();
      const frame = acquireManagedPreviewFrame({ ...request, scriptsOptedIn: true });
      expect(frame.iframe.getAttribute('srcdoc')).toBe('<p>a</p>');
      releaseManagedPreviewFrame(null, frame.iframe);
    });
  });

  it('classifies executable HTML preview support by engine', () => {
    const iosChrome =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1';
    const chrome =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
    const firefox = 'Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0';
    expect(isWebKitUserAgent(IOS_SAFARI_USER_AGENT)).toBe(true);
    expect(isWebKitUserAgent(iosChrome)).toBe(true);
    expect(isWebKitUserAgent(chrome)).toBe(false);
    expect(isWebKitUserAgent(firefox)).toBe(false);

    withoutCredentiallessFrames((userAgent) => {
      userAgent.mockReturnValue(IOS_SAFARI_USER_AGENT);
      expect(getExecutableHtmlPreviewSupport()).toBe('opt-in');
      userAgent.mockReturnValue(firefox);
      expect(getExecutableHtmlPreviewSupport()).toBe('unsupported');
      Object.defineProperty(HTMLIFrameElement.prototype, 'credentialless', {
        configurable: true,
        value: false,
        writable: true,
      });
      userAgent.mockReturnValue(chrome);
      expect(getExecutableHtmlPreviewSupport()).toBe('automatic');
    });
  });

  it('accepts runtime data only from the current exact Quick origin and frame, including after restore', async () => {
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Test User', email: 'test@example.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const firstOrigin = 'https://first-preview.trycloudflare.com';
    const restoredOrigin = 'https://restored-preview.trycloudflare.com';
    const ignore = () => {};
    function Harness({ origin }: { origin: string }) {
      const [title, setTitle] = useState('untouched');
      const [navigation, setNavigation] = useState('untouched');
      return (
        <Provider store={store}>
          <output data-testid="state">{title}</output>
          <output data-testid="navigation">{navigation}</output>
          <ManagedPreviewSurface
            session={session}
            viewerUrl={`${origin}/docs?__lody_preview_token=synthetic`}
            logicalUrl="http://localhost:5173/docs"
            annotationEnabled
            onAnnotationAvailabilityChange={ignore}
            onRuntimeError={ignore}
            onLoadingChange={ignore}
            onBrowserStateChange={(state) => setTitle(state.title)}
            onNavigationRequest={setNavigation}
          />
        </Provider>
      );
    }
    await act(async () => root?.render(<Harness origin={firstOrigin} />));
    const iframe = container.querySelector('iframe');
    if (!iframe?.contentWindow) throw new Error('Expected managed preview iframe');
    const messages = [
      targetMessage,
      {
        type: MANAGED_BROWSER_STATE_MESSAGE_TYPE,
        payload: {
          url: '/docs',
          title: 'accepted',
          loading: false,
          canGoBack: false,
          canGoForward: false,
        },
      },
      { type: MANAGED_BROWSER_NAVIGATION_REQUEST_MESSAGE_TYPE, payload: { url: '/next' } },
    ];
    const dispatch = async (origin: string, source: Window | null) => {
      await act(async () => {
        for (const data of messages) {
          window.dispatchEvent(new MessageEvent('message', { origin, source, data }));
        }
      });
    };
    for (const origin of [restoredOrigin, 'http://first-preview.trycloudflare.com', 'null']) {
      await dispatch(origin, iframe.contentWindow);
    }
    await dispatch(firstOrigin, window);
    await dispatch(firstOrigin, null);
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('[data-testid="state"]')?.textContent).toBe('untouched');
    expect(container.querySelector('[data-testid="navigation"]')?.textContent).toBe('untouched');

    await dispatch(firstOrigin, iframe.contentWindow);
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.querySelector('[data-testid="state"]')?.textContent).toBe('accepted');
    expect(container.querySelector('[data-testid="navigation"]')?.textContent).toBe('/next');

    await act(async () => root?.render(<Harness origin={restoredOrigin} />));
    const restoredFrame = container.querySelector('iframe');
    if (!restoredFrame?.contentWindow) throw new Error('Expected restored frame');
    // Cached iframe/window identity may survive restore; origin must still change.
    expect(container.querySelector('textarea')).toBeNull();
    await dispatch(firstOrigin, restoredFrame.contentWindow);
    await dispatch(restoredOrigin, window);
    expect(container.querySelector('textarea')).toBeNull();
    await dispatch(restoredOrigin, restoredFrame.contentWindow);
    expect(container.querySelector('textarea')).not.toBeNull();
    expect(container.querySelector('iframe')?.src).toContain(restoredOrigin);
  });

  it('stages a newly created annotation reference in the matching chat input', async () => {
    const onAddVisualAnnotationToChat = vi.fn(() => true);
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Test User', email: 'test@example.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <Provider store={store}>
          <ManagedPreviewSurface
            session={session}
            viewerUrl="http://127.0.0.1:61234/"
            logicalUrl="http://localhost:5173/"
            annotationEnabled
            onAnnotationAvailabilityChange={vi.fn()}
            onRuntimeError={vi.fn()}
            onLoadingChange={vi.fn()}
            onBrowserStateChange={vi.fn()}
            onNavigationRequest={vi.fn()}
            onAddVisualAnnotationToChat={onAddVisualAnnotationToChat}
          />
        </Provider>
      );
    });

    const iframe = container.querySelector('iframe');
    if (!iframe?.contentWindow) throw new Error('Expected managed preview iframe');
    const postMessage = vi.spyOn(iframe.contentWindow, 'postMessage').mockImplementation(() => {});
    await act(async () => {
      iframe.dispatchEvent(new Event('load'));
    });
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: 'http://127.0.0.1:61234',
          source: iframe.contentWindow,
          data: targetMessage,
        })
      );
    });

    const textarea = container.querySelector('textarea');
    if (!textarea) throw new Error('Expected annotation comment textarea');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      setter?.call(textarea, 'Move this action to the toolbar');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendButton = Array.from(container.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('Send')
    );
    if (!sendButton) throw new Error('Expected annotation Send button');
    await act(async () => {
      sendButton.click();
    });

    expect(mocks.createComment).toHaveBeenCalledOnce();
    expect(onAddVisualAnnotationToChat).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'visual_annotation',
        commentId: 'comment-1',
        body: 'Move this action to the toolbar',
      })
    );
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: RESOLVE_VISUAL_ANNOTATION_ANCHORS_MESSAGE_TYPE,
        payload: {
          anchors: expect.arrayContaining([expect.objectContaining({ commentId: 'comment-1' })]),
        },
      }),
      'http://127.0.0.1:61234'
    );
  });

  it('keeps the page and reload usable without a runtime and accepts a late handshake', async () => {
    vi.useFakeTimers();
    const store = createStore();
    const viewerUrl = 'http://127.0.0.1:61234/';
    function Browser() {
      const [available, setAvailable] = useState(false);
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState<string | null>(null);
      const [command, setCommand] = useState<{ id: number; action: 'reload' }>();
      return (
        <>
          <output>
            {loading ? 'loading' : 'loaded'};{available ? 'annotatable' : 'unavailable'};
            {error ?? 'no error'}
          </output>
          <button
            onClick={() =>
              setCommand((current) => ({ id: (current?.id ?? 0) + 1, action: 'reload' }))
            }
          >
            Reload
          </button>
          <ManagedPreviewSurface
            session={session}
            viewerUrl={viewerUrl}
            logicalUrl="http://localhost:5173/"
            annotationEnabled={false}
            command={command}
            onAnnotationAvailabilityChange={setAvailable}
            onLoadingChange={setLoading}
            onRuntimeError={setError}
            onBrowserStateChange={() => {}}
            onNavigationRequest={() => {}}
          />
        </>
      );
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    try {
      await act(async () =>
        root?.render(
          <Provider store={store}>
            <Browser />
          </Provider>
        )
      );
      const iframe = container.querySelector('iframe');
      if (!iframe?.contentWindow) throw new Error('Expected preview iframe');
      const postMessage = vi
        .spyOn(iframe.contentWindow, 'postMessage')
        .mockImplementation(() => {});
      await act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            origin: 'http://127.0.0.1:61234',
            data: { type: MANAGED_BROWSER_READY_MESSAGE_TYPE },
          })
        )
      );
      expect(postMessage).toHaveBeenCalledWith(
        { type: SET_ANNOTATION_MODE_MESSAGE_TYPE, enabled: false },
        'http://127.0.0.1:61234'
      );
      expect(container.querySelector('output')?.textContent).toBe('loading;unavailable;no error');
      await act(async () => iframe.dispatchEvent(new Event('load')));
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(container.querySelector('output')?.textContent).toBe('loaded;unavailable;no error');
      expect(container.querySelector('iframe')).toBe(iframe);
      // A parent-driven reload still works when there is no injected receiver.
      iframe.src = 'http://127.0.0.1:61234/error';
      await act(async () => container?.querySelector('button')?.click());
      expect(iframe.src).toBe(viewerUrl);
      await act(async () => iframe.dispatchEvent(new Event('load')));
      await act(async () =>
        window.dispatchEvent(
          new MessageEvent('message', {
            source: iframe.contentWindow,
            origin: 'http://127.0.0.1:61234',
            data: {
              type: MANAGED_BROWSER_STATE_MESSAGE_TYPE,
              payload: {
                url: viewerUrl,
                title: 'Preview',
                loading: true,
                canGoBack: false,
                canGoForward: false,
              },
            },
          })
        )
      );
      expect(container.querySelector('output')?.textContent).toBe('loading;annotatable;no error');
      expect(container.querySelector('iframe')).toBe(iframe);
      // A page-initiated navigation has no parent src change. Its runtime can
      // report loading, but native load must finish it without a runtime reply.
      await act(async () => iframe.dispatchEvent(new Event('load')));
      expect(container.querySelector('output')?.textContent).toBe('loaded;unavailable;no error');
      // A previously healthy runtime can disappear too. Reload must still be
      // performed by the parent rather than sent to the missing receiver.
      iframe.src = 'http://127.0.0.1:61234/error';
      await act(async () => container?.querySelector('button')?.click());
      expect(iframe.src).toBe(viewerUrl);
    } finally {
      vi.useRealTimers();
    }
  });

  const mountRemountCycle = async (onLoadingChange: ReturnType<typeof vi.fn>) => {
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Test User', email: 'test@example.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderSurface = () => (
      <Provider store={store}>
        <ManagedPreviewSurface
          session={session}
          viewerUrl="http://127.0.0.1:61234/"
          logicalUrl="http://localhost:5173/"
          annotationEnabled={false}
          onAnnotationAvailabilityChange={vi.fn()}
          onRuntimeError={vi.fn()}
          onLoadingChange={onLoadingChange}
          onBrowserStateChange={vi.fn()}
          onNavigationRequest={vi.fn()}
        />
      </Provider>
    );

    await act(async () => {
      root?.render(renderSurface());
    });
    const firstIframe = container?.querySelector('iframe');
    if (!firstIframe) throw new Error('Expected managed preview iframe');
    await act(async () => {
      firstIframe.dispatchEvent(new Event('load'));
    });

    await act(async () => {
      root?.render(null);
    });
    expect(container?.querySelector('iframe')).toBeNull();

    await act(async () => {
      root?.render(renderSurface());
    });
    return { firstIframe, remountedIframe: container?.querySelector('iframe') ?? null };
  };

  it('parks managed preview frames offscreen without display:none and evicts them after the background cache TTL unless reacquired', async () => {
    vi.useFakeTimers();
    const onLoadingChange = vi.fn();
    const { firstIframe, remountedIframe } = await mountRemountCycle(onLoadingChange);
    expect(remountedIframe).toBe(firstIframe);

    // Park the live iframe and verify the parking host is offscreen/inert (not display:none).
    await act(async () => {
      root?.render(null);
    });
    const parkingLot = document.querySelector<HTMLDivElement>(
      '[data-lody-managed-preview-parking="true"]'
    );
    expect(parkingLot).not.toBeNull();
    expect(parkingLot?.hidden).toBe(false);
    expect(parkingLot?.inert).toBe(true);
    expect(parkingLot?.getAttribute('aria-hidden')).toBe('true');
    expect(parkingLot?.contains(firstIframe)).toBe(true);

    // Reacquiring before the TTL cancels eviction so the live frame survives past the original deadline.
    vi.advanceTimersByTime(MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS / 2);
    const reacquiredHost = document.createElement('div');
    document.body.appendChild(reacquiredHost);
    const reacquired = acquireManagedPreviewFrame({
      sessionId: session.id,
      viewerUrl: 'http://127.0.0.1:61234/',
      title: 'Managed preview',
      host: reacquiredHost,
    });
    expect(reacquired.iframe).toBe(firstIframe);
    expect(reacquired.loaded).toBe(true);
    vi.advanceTimersByTime(MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS);
    expect(firstIframe.isConnected).toBe(true);

    // Once released again, the parked frame stays cached until TTL and is evicted afterwards.
    releaseManagedPreviewFrame(session.id, firstIframe);
    vi.advanceTimersByTime(MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS - 1);
    expect(firstIframe.isConnected).toBe(true);
    vi.advanceTimersByTime(1);
    expect(firstIframe.isConnected).toBe(false);
    reacquiredHost.remove();
  });
});
