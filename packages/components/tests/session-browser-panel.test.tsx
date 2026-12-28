// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as S from '@lody/shared';
import { getMachineRoomId, parseBrowserAddress } from '@lody/shared';
import { LOCAL_PLATFORM_CAPABILITIES } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';

import { runtimeAtom, userAtom, type WorkspaceRuntime } from '../src/atoms';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { SessionBrowserPanel } from '../src/components/sessions/session-browser-panel';
import { SessionPreviewPreload } from '../src/components/sessions/session-preview-preload';
import { clearManagedPreviewFrame } from '../src/components/sessions/managed-preview-frame-cache';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import { writeTextToClipboard } from '../src/lib/clipboard';
import { toast } from '@/lib/toast';
import * as Resume from '../src/components/sessions/session-browser-resume-state';
import {
  enterPreviewFocus,
  isPreviewFocusCaptured,
  resetPreviewFocusCaptureForTest,
} from '../src/lib/commands/preview-focus-capture';

const pubRender = vi.hoisted(() => vi.fn());
let lastMgdNav: ((url: string) => void) | null = null;
const noop = () => () => {};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_k: string, fb?: string | { defaultValue?: string }, v?: Record<string, string>) =>
      (typeof fb === 'string' ? fb : (fb?.defaultValue ?? _k)).replace(
        /\{\{(\w+)\}\}/g,
        (m, k: string) => v?.[k] ?? m
      ),
  }),
}));
vi.mock('../src/components/sessions/public-browser-surface', () => ({
  PublicBrowserSurface: (p: {
    navigationRequest: { id: number; url: string } | null;
    onStateChange: (s: S.ElectronPublicBrowserState) => void;
    focusCapture?: { id: string };
  }) => (
    pubRender(p),
    createElement('div', {
      'data-testid': 'public-browser',
      'data-url': p.navigationRequest?.url ?? '',
      'data-navigation-request-id': p.navigationRequest?.id ?? 'restore',
      'data-focus-capture-id': p.focusCapture?.id ?? '',
    })
  ),
}));
vi.mock('../src/components/sessions/managed-preview-surface', () => ({
  ManagedPreviewSurface: (p: {
    viewerUrl: string;
    logicalUrl: string;
    onNavigationRequest: (u: string) => void;
    focusCapture?: { id: string };
  }) => (
    (lastMgdNav = p.onNavigationRequest),
    createElement('div', {
      'data-testid': 'managed-preview',
      'data-viewer-url': p.viewerUrl,
      'data-logical-url': p.logicalUrl,
      'data-focus-capture-id': p.focusCapture?.id ?? '',
    })
  ),
}));
vi.mock('../src/lib/clipboard', () => ({ writeTextToClipboard: vi.fn(async () => true) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const sid = 'session-browser-controller' as S.SessionId;
const mid = 'machine-browser-controller' as S.MachineId;
const session: S.SessionMeta = {
  id: sid,
  machineId: mid,
  createdAt: '2026-07-20T00:00:00.000Z',
  userId: 'user-1',
  status: { type: 'idle' },
  cliType: 'builtin',
  agentType: 'codex',
};
const session2: S.SessionMeta = { ...session, id: 'session-browser-controller-2' as S.SessionId };
const tgt: S.PreviewTarget = {
  protocol: 'http',
  host: '127.0.0.1',
  port: 5173,
  path: '/dashboard?mode=dev',
};
const DASH = 'http://127.0.0.1:5173/dashboard?mode=dev';
const qUrl = (p: string, h = 'browser-preview', tok = 'remote-token') =>
  `https://${h}.trycloudflare.com${p}${p.includes('?') ? '&' : '?'}__lody_preview_token=${tok}`;
const localEp: S.SessionPreviewEndpoint = {
  endpointId: 'endpoint-local-browser',
  kind: 'local-proxy',
  target: tgt,
  createdAt: 1,
  viewerUrl: 'http://127.0.0.1:61234/dashboard?mode=dev&__lody_preview_token=local-token',
  capabilities: { visualAnnotation: true, shareable: false },
};
const remConn: S.PreviewConnection = {
  status: 'active',
  endpointId: 'endpoint-browser',
  publicUrl: qUrl('/'),
  target: tgt,
  updatedAt: 1,
};
const expConn: S.PreviewConnection = {
  ...remConn,
  status: 'closed',
  closedReason: 'idle_timeout',
  publicUrl: undefined,
};
const reported: S.SessionPreviewDocState = {
  candidate: {
    candidateId: 'cand-1',
    status: 'available',
    target: tgt,
    reportedAt: 1,
    updatedAt: 1,
  },
  connection: remConn,
};
const okStatus = (
  connection?: S.PreviewConnection,
  extra?: Partial<S.SessionPreviewStatusResponse>
) =>
  ({
    type: 'session/preview-status_response',
    sessionId: sid,
    success: true,
    connection,
    ...extra,
  }) as S.SessionPreviewStatusResponse;
const mkUser = (id: string) => ({ id, name: id, email: `${id}@example.com` });
const mkStore = (id: S.SessionId, preview?: S.SessionPreviewDocState) => ({
  sessionId: id,
  roomId: `session:${id}`,
  doc: null,
  firstSynced: Promise.resolve(),
  acquireSync: noop,
  getSyncState: () => 'synced' as const,
  subscribeSyncState: noop,
  getState: () => ({ session: { id }, history: [], mq: [], preview }),
  setState: () => {},
  subscribe: noop,
  dispose: () => {},
  waitUntilSynced: async () => {},
});
const mkCatchUp = (id: S.SessionId) => {
  let state: Record<string, unknown> = { session: { id }, history: [], mq: [] };
  let sync: 'syncing' | 'synced' = 'syncing';
  const sL = new Set<(n: Record<string, unknown>) => void>();
  const yL = new Set<(n: 'syncing' | 'synced') => void>();
  const store = {
    ...mkStore(id),
    getSyncState: () => sync,
    getState: () => state,
    subscribeSyncState: (l: (n: 'syncing' | 'synced') => void) => (yL.add(l), () => yL.delete(l)),
    subscribe: (l: (n: Record<string, unknown>) => void) => (sL.add(l), () => sL.delete(l)),
  };
  return {
    store,
    deliver: (preview: S.SessionPreviewDocState) => {
      state = { ...state, preview };
      sL.forEach((l) => l(state));
    },
    finish: () => {
      sync = 'synced';
      yL.forEach((l) => l(sync));
    },
  };
};
const mkRt = (o?: {
  plane?: 'local' | 'cloud';
  connection?: S.PreviewConnection;
  preview?: S.SessionPreviewDocState;
  sessionStore?: unknown;
  createPreview?: () => Promise<S.SessionPreviewCreateResponse | null>;
}) => {
  let obs = o?.preview?.connection;
  const ok = (k: string, ex: Record<string, unknown>) => ({
    type: `session/preview-${k}_response`,
    sessionId: sid,
    success: true,
    ...ex,
  });
  const create = vi.fn(
    o?.createPreview ??
      (async () =>
        ok('create', {
          connection: (obs = o?.connection ?? remConn),
        }) as S.SessionPreviewCreateResponse)
  );
  const acq = vi.fn(async () => ok('endpoint-acquire', { endpoint: localEp }));
  const rel = vi.fn(async (_m, _s, endpointId) => ok('endpoint-release', { endpointId }));
  const status = vi.fn(async () => okStatus(obs));
  const revoke = vi.fn(async () =>
    ok('revoke', { connection: { ...remConn, status: 'closed', closedReason: 'revoked' } })
  );
  const runtime = {
    workspaceSlug: 'ws',
    workspaceId: 'ws-id' as S.WorkspaceId,
    acquireSessionStore: vi.fn(
      async (id: S.SessionId) => o?.sessionStore ?? mkStore(id, o?.preview)
    ),
    releaseSessionStoreRef: vi.fn(),
    resolveMachineTargetPlane: vi.fn(async () => o?.plane ?? 'cloud'),
    requestSessionPreviewCreate: create,
    requestSessionPreviewEndpointAcquire: acq,
    requestSessionPreviewEndpointRelease: rel,
    requestSessionPreviewStatus: status,
    requestSessionPreviewRevoke: revoke,
  } as unknown as WorkspaceRuntime;
  return {
    runtime,
    observe: (c: S.PreviewConnection) => (obs = c),
    status,
    create,
    acq,
    rel,
    revoke,
  };
};

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};
const actFlush = (fn: () => void | Promise<unknown>) =>
  act(async () => (await fn(), await flush()));
const seed = (url = DASH, off = 60_000) => (
  Resume.rememberSessionBrowserResumeState(sid, {
    currentAddress: parseBrowserAddress(url),
    machinePlane: 'cloud',
  }),
  Resume.rememberSessionRemotePreview(sid, remConn, Date.now() + off)
);
const stubHealth = (endpointId: string, calls?: string[]) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      calls?.push(String(input));
      return new Response(
        JSON.stringify({ ok: true, endpointId, expiresAt: Date.now() + 3_600_000 }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    })
  );

describe('SessionBrowserPanel controller', () => {
  let root: Root | undefined;
  let box: HTMLDivElement | undefined;
  let restoreMove: (() => void) | undefined;
  const q = <T extends Element = HTMLElement>(el: ParentNode, sel: string) =>
    el.querySelector<T>(sel);
  const mgd = (el: ParentNode) => q(el, '[data-testid="managed-preview"]');
  const pub = (el: ParentNode) => q(el, '[data-testid="public-browser"]');
  const viewer = (el: ParentNode) => mgd(el)?.getAttribute('data-viewer-url');
  const addr = (el: ParentNode) => q<HTMLInputElement>(el, 'input[aria-label="Address"]')?.value;
  const btnText = (el: ParentNode, t: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent?.includes(t));
  const unmount = async () => {
    if (root) await act(async () => root?.unmount());
    ((root = undefined), box?.remove(), (box = undefined));
  };
  const reset = async () => (await unmount(), Resume.clearSessionBrowserResumeState(sid));

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    );
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    (['info', 'warn', 'error'] as const).forEach((k) =>
      vi.spyOn(console, k).mockImplementation(() => {})
    );
  });
  afterEach(async () => {
    await reset();
    restoreMove?.();
    restoreMove = undefined;
    delete window.__LODY_ELECTRON__;
    Resume.clearSessionBrowserResumeState(session2.id);
    clearManagedPreviewFrame(sid);
    (vi.unstubAllGlobals(), vi.restoreAllMocks(), vi.useRealTimers());
  });

  const initHost = (
    rt: WorkspaceRuntime,
    user = mkUser('user-1'),
    caps?: Record<string, number>,
    s = session
  ) => {
    const store = createStore();
    (store.set(userAtom, user), store.set(runtimeAtom, rt));
    if (caps)
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(s.machineId)]: {
          id: s.machineId,
          name: 'Dev Mac',
          cliVersion: '9.9.9',
          os: 'darwin',
          sessions: [],
          protocolCapabilities: caps,
        },
      });
    ((box = document.body.appendChild(document.createElement('div'))), (root = createRoot(box)));
    return store;
  };
  const mountPreload = async (rt: WorkspaceRuntime, { cloud = true, fakeTimers = true } = {}) => {
    if (fakeTimers) vi.useFakeTimers();
    const proto = HTMLElement.prototype as HTMLElement & { moveBefore?: unknown };
    const prev = proto.moveBefore;
    Object.defineProperty(proto, 'moveBefore', {
      configurable: true,
      value: function (this: HTMLElement, n: Node, c: Node | null) {
        this.insertBefore(n, c);
      },
    });
    restoreMove = () =>
      prev === undefined
        ? delete proto.moveBefore
        : Object.defineProperty(proto, 'moveBefore', { configurable: true, value: prev });
    const store = initHost(rt);
    const plat = cloud
      ? TEST_CLOUD_PLATFORM
      : { ...TEST_CLOUD_PLATFORM, capabilities: LOCAL_PLATFORM_CAPABILITIES };
    const render = (preview: S.SessionPreviewDocState) =>
      actFlush(() =>
        root?.render(
          <PlatformContext.Provider value={plat}>
            <Provider store={store}>
              <SessionPreviewPreload session={session} preview={preview} />
            </Provider>
          </PlatformContext.Provider>
        )
      );
    await render(reported);
    return render;
  };
  const mountPanel = async (
    rt: WorkspaceRuntime,
    o?: {
      reqId?: number;
      urlReq?: { id: number; url: string; fromPage?: boolean } | null;
      s?: S.SessionMeta;
      onHandled?: (id: number) => void;
      onUrlHandled?: (id: number) => void;
      caps?: Record<string, number>;
      user?: ReturnType<typeof mkUser>;
    }
  ) => {
    const s = o?.s ?? session;
    const store = initHost(rt, o?.user, o?.caps, s);
    await actFlush(() =>
      root?.render(
        <Provider store={store}>
          <SessionBrowserPanel
            session={s}
            candidateNavigationRequestId={o?.reqId}
            onCandidateNavigationRequestHandled={o?.onHandled}
            urlNavigationRequest={o?.urlReq}
            onUrlNavigationRequestHandled={o?.onUrlHandled}
          />
        </Provider>
      )
    );
    return box!;
  };
  const typeInput = async (input: HTMLInputElement, v: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, v);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const submitInputForm = (input: HTMLInputElement) =>
    actFlush(() =>
      input.closest('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    );
  const enterAddr = async (el: HTMLElement, v: string) => {
    const input = q<HTMLInputElement>(el, 'input[aria-label="Address"]')!;
    await typeInput(input, v);
    await submitInputForm(input);
  };
  const clickBtn = (el: ParentNode, label: string) =>
    actFlush(() => q<HTMLButtonElement>(el, `button[aria-label="${label}"]`)!.click());
  const clickText = (el: ParentNode, text: string) => actFlush(() => btnText(el, text)!.click());
  const tick = () => act(async () => void (await vi.advanceTimersByTimeAsync(60_000)));

  it('invalidates preloading on endpoint closure and does not revive a late status result', async () => {
    const { runtime, status } = mkRt({ preview: reported });
    const pending = Promise.withResolvers<S.SessionPreviewStatusResponse>();
    status.mockReturnValueOnce(pending.promise);
    const render = await mountPreload(runtime);
    await render({ ...reported, connection: { ...remConn, status: 'closed' } });
    await act(async () => pending.resolve(okStatus(remConn)));
    expect(q(document, '[data-lody-preview-preload]')).toBeNull();
    await render(reported);
    const f = q(document, '[data-lody-preview-preload] iframe');
    expect(f?.isConnected).toBe(true);
    await render({ ...reported, connection: { ...remConn, status: 'closed' } });
    expect(f?.isConnected).toBe(false);
  });

  it.each(['local-platform', 'local-machine', 'failed-status', 'replaced-endpoint'] as const)(
    'does not preload a remote page for %s',
    async (cond) => {
      const { runtime, status } = mkRt({ preview: reported, plane: 'local' });
      if (cond === 'local-machine') window.__LODY_ELECTRON__ = true;
      if (cond === 'failed-status') status.mockRejectedValueOnce(new Error('offline'));
      if (cond === 'replaced-endpoint')
        status.mockResolvedValueOnce(okStatus({ ...remConn, endpointId: 'rep' }));
      await mountPreload(runtime, { cloud: cond !== 'local-platform' });
      expect(q(document, '[data-lody-preview-preload]')).toBeNull();
    }
  );

  it.each([
    { publicUrl: 'https://app.example.test/?__lody_preview_token=synthetic' },
    {
      publicUrl:
        'https://user:secret@browser-preview.trycloudflare.com/?__lody_preview_token=synthetic',
    },
    { publicUrl: 'http://browser-preview.trycloudflare.com/?__lody_preview_token=synthetic' },
    { target: { ...tgt, port: 9000 } },
  ])('rejects untrusted encrypted preview endpoint: %j', async (rep) => {
    const t = mkRt({ connection: { ...remConn, ...rep } });
    Object.assign(t.runtime, { contentMode: 'e2ee' });
    const el = await mountPanel(t.runtime);
    await enterAddr(el, DASH);
    expect([
      mgd(el),
      el.textContent?.includes('Remote preview returned no trusted viewer URL.'),
    ]).toEqual([null, true]);
  });

  it('explains plaintext tunnel boundary for encrypted remote preview and keeps target on status failure', async () => {
    const t1 = mkRt();
    Object.assign(t1.runtime, { contentMode: 'e2ee' });
    const el1 = await mountPanel(t1.runtime);
    expect(el1.textContent).toContain(
      'Page content passes through the tunnel service as plaintext'
    );
    await enterAddr(el1, DASH);
    expect(mgd(el1)).not.toBeNull();

    await reset();
    const t2 = mkRt({ preview: { connection: remConn } });
    t2.status.mockRejectedValue(new Error('Session machine is unreachable'));
    const el2 = await mountPanel(t2.runtime);
    expect([mgd(el2), addr(el2), t2.create.mock.calls.length]).toEqual([null, DASH, 0]);
    expect(el2.textContent).toContain('Session machine is unreachable');
  });

  it('expires visibly and restores the exact page with a new share capability', async () => {
    vi.useFakeTimers();
    const rep = {
      ...remConn,
      endpointId: 'restored',
      publicUrl: qUrl('/', 'restored', 'new-token'),
    };
    const t = mkRt({ preview: { connection: remConn }, connection: rep });
    const el = await mountPanel(t.runtime);
    expect([t.create.mock.calls.length, viewer(el)]).toEqual([0, qUrl('/dashboard?mode=dev')]);
    t.observe(expConn);
    await tick();
    expect([mgd(el), addr(el), el.textContent?.includes('Preview link expired')]).toEqual([
      null,
      DASH,
      true,
    ]);
    await clickText(el, 'Restore preview');
    expect(t.create).toHaveBeenLastCalledWith(
      mid,
      sid,
      'user-1',
      tgt,
      expect.objectContaining({ target: tgt }),
      { restart: true }
    );
    expect(viewer(el)).toBe(qUrl('/dashboard?mode=dev', 'restored', 'new-token'));
  });

  it('renews foreground remote endpoint, skips while hidden, rechecks on return, and keeps local viewing intact', async () => {
    vi.useFakeTimers();
    const t = mkRt({ preview: { connection: remConn } });
    const el = await mountPanel(t.runtime);
    await tick();
    expect(t.status).toHaveBeenLastCalledWith(mid, sid, 'user-1', {
      renewEndpointId: remConn.endpointId,
    });
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await act(async () => void document.dispatchEvent(new Event('visibilitychange')));
    (t.status.mockClear(), t.observe(expConn));
    await tick();
    expect(t.status).not.toHaveBeenCalled();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    await actFlush(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(t.status).toHaveBeenLastCalledWith(mid, sid, 'user-1', { renewEndpointId: undefined });
    expect([mgd(el), t.create.mock.calls.length]).toEqual([null, 0]);

    await reset();
    window.__LODY_ELECTRON__ = true;
    const tl = mkRt({ plane: 'local', preview: { connection: remConn } });
    const ell = await mountPanel(tl.runtime);
    tl.observe(expConn);
    await tick();
    expect(tl.status).toHaveBeenLastCalledWith(mid, sid, 'user-1', { renewEndpointId: undefined });
    expect([viewer(ell), tl.rel.mock.calls.length]).toEqual([localEp.viewerUrl, 0]);
  });

  it('ignores stale status after restore and keeps page on restore failure without auto-retry', async () => {
    vi.useFakeTimers();
    const t1 = mkRt({ preview: { connection: expConn } });
    const el1 = await mountPanel(t1.runtime);
    const pending = Promise.withResolvers<S.SessionPreviewStatusResponse>();
    t1.status.mockImplementationOnce(() => pending.promise);
    await tick();
    await clickText(el1, 'Restore preview');
    await actFlush(() => pending.resolve(okStatus(expConn)));
    expect(mgd(el1)).not.toBeNull();

    await reset();
    const t2 = mkRt({
      preview: { connection: expConn },
      createPreview: async () => {
        throw new Error('Development server is not listening on port 5173');
      },
    });
    const el2 = await mountPanel(t2.runtime);
    await clickText(el2, 'Restore preview');
    expect([
      mgd(el2),
      addr(el2),
      el2.textContent?.includes('Development server is not listening on port 5173'),
    ]).toEqual([null, DASH, true]);
    await tick();
    expect(t2.create).toHaveBeenCalledTimes(1);
  });

  it('opens public URLs without runtime, ignores observed redirects, reattaches, and isolates session switches', async () => {
    const t = mkRt();
    const el = await mountPanel(t.runtime);
    await enterAddr(el, 'example.com/docs');
    expect([
      pub(el)?.getAttribute('data-url'),
      pub(el)?.getAttribute('data-navigation-request-id'),
      t.create.mock.calls.length,
      t.acq.mock.calls.length,
    ]).toEqual(['https://example.com/docs', '1', 0, 0]);
    expect(
      q<HTMLButtonElement>(
        el,
        'button[aria-label="Annotation is available only for local and private-network pages"]'
      )?.disabled
    ).toBe(true);
    const p1 = pubRender.mock.calls.at(-1)?.[0] as {
      navigationRequest: { id: number; url: string } | null;
      onStateChange: (s: S.ElectronPublicBrowserState) => void;
    };
    expect(p1.navigationRequest).toEqual({ id: 1, url: 'https://example.com/docs' });
    await actFlush(() =>
      p1.onStateChange({
        browserId: `session-browser-${sid}`,
        phase: 'ready',
        url: 'https://example.com/redirected',
        canGoBack: true,
        canGoForward: false,
      })
    );
    expect([(pubRender.mock.calls.at(-1)?.[0] as typeof p1).navigationRequest, addr(el)]).toEqual([
      p1.navigationRequest,
      'https://example.com/redirected',
    ]);
    await unmount();
    expect(pub(await mountPanel(t.runtime))?.getAttribute('data-navigation-request-id')).toBe(
      'restore'
    );

    await reset();
    const store = initHost(t.runtime);
    const renderS = (next: S.SessionMeta) =>
      actFlush(() =>
        root?.render(
          <Provider store={store}>
            <SessionBrowserPanel session={next} />
          </Provider>
        )
      );
    await renderS(session);
    await enterAddr(box!, 'example.com/docs');
    pubRender.mockClear();
    await renderS(session2);
    expect([pubRender.mock.calls.length, pub(box!), addr(box!)]).toEqual([0, null, '']);
    await act(async () => root?.unmount());
    root = createRoot(box!);
    await renderS(session2);
    expect([pub(box!), addr(box!)]).toEqual([null, '']);
  });

  it('treats Enter as exact-target authorization and blocks page-initiated private-LAN navigation', async () => {
    const t = mkRt({ plane: 'cloud' });
    const el = await mountPanel(t.runtime);
    lastMgdNav = null;
    await enterAddr(el, '127.0.0.1:5173/dashboard?mode=dev');
    expect([
      t.acq.mock.calls.length,
      q(document, '[role="alertdialog"]'),
      Boolean(mgd(el)),
    ]).toEqual([0, null, true]);
    const ap = {
      source: 'browser_address',
      targetClass: 'loopback',
      target: tgt,
      confirmedByUserId: 'user-1',
    };
    expect(t.create).toHaveBeenCalledWith(mid, sid, 'user-1', tgt, expect.objectContaining(ap), {
      restart: undefined,
    });
    pubRender.mockClear();
    await actFlush(() => lastMgdNav?.('http://192.168.1.10:3000/admin'));
    expect([
      document.body.textContent?.includes('The page asked to open a private network'),
      pubRender.mock.calls.length,
      pub(el),
    ]).toEqual([true, 0, null]);
    await actFlush(() => lastMgdNav?.('https://example.com/docs'));
    expect(pub(el)?.getAttribute('data-url')).toBe('https://example.com/docs');
    await enterAddr(el, '192.168.1.10:3000/admin');
    expect(pub(el)?.getAttribute('data-url')).toBe('http://192.168.1.10:3000/admin');
  });

  it('joins live status for prepared candidates and waits for catching-up session docs', async () => {
    const pending = Promise.withResolvers<S.SessionPreviewStatusResponse>();
    const failCreate = async () =>
      ({
        type: 'session/preview-create_response',
        sessionId: sid,
        success: false,
        error: 'tunnel_not_configured',
        message: 'Unexpected create',
      }) as const;
    const t1 = mkRt({ preview: reported, createPreview: failCreate });
    t1.status.mockReturnValue(pending.promise);
    const el1 = await mountPanel(t1.runtime, { reqId: 1 });
    expect(mgd(el1)).toBeNull();
    await act(async () => pending.resolve(okStatus(remConn)));
    expect([viewer(el1), el1.textContent?.includes('Unexpected create')]).toEqual([
      qUrl('/dashboard?mode=dev'),
      false,
    ]);

    await reset();
    const onH = vi.fn();
    const sMeta = { ...session, previewCandidate: { status: 'available' as const, updatedAt: 1 } };
    const cu1 = mkCatchUp(sid);
    const t2 = mkRt({ plane: 'cloud', sessionStore: cu1.store });
    const el2 = await mountPanel(t2.runtime, { reqId: 1, onHandled: onH, s: sMeta });
    expect([onH.mock.calls.length, t2.create.mock.calls.length]).toEqual([0, 0]);
    await actFlush(() =>
      cu1.deliver({
        candidate: { status: 'available', candidateId: 'c2', target: tgt, updatedAt: 2 },
      })
    );
    expect([onH.mock.lastCall, t2.create.mock.calls.length, Boolean(mgd(el2))]).toEqual([
      [1],
      1,
      true,
    ]);

    await reset();
    onH.mockClear();
    const cu2 = mkCatchUp(sid);
    const t3 = mkRt({ plane: 'cloud', sessionStore: cu2.store });
    await mountPanel(t3.runtime, { reqId: 1, onHandled: onH, s: sMeta });
    expect(onH).not.toHaveBeenCalled();
    await actFlush(() => cu2.finish());
    expect([onH.mock.lastCall, t3.create.mock.calls.length]).toEqual([[1], 0]);
  });

  it('keeps local endpoint alive across unmount, resumes it, and shares without replacing local viewer', async () => {
    window.__LODY_ELECTRON__ = true;
    const t = mkRt({ plane: 'local' });
    const el = await mountPanel(t.runtime);
    await enterAddr(el, '127.0.0.1:5173/dashboard?mode=dev');
    expect(t.acq).toHaveBeenCalledWith(mid, sid, 'user-1', tgt);
    const lv = mgd(el);
    expect([t.create.mock.calls.length, lv?.getAttribute('data-viewer-url')]).toEqual([
      0,
      localEp.viewerUrl,
    ]);
    await clickBtn(el, 'Share preview');
    expect(t.create).toHaveBeenCalledWith(
      mid,
      sid,
      'user-1',
      tgt,
      expect.objectContaining({ source: 'share_action', target: tgt }),
      { restart: undefined }
    );
    expect([
      q(document, '[role="alertdialog"]'),
      mgd(el),
      lv?.getAttribute('data-viewer-url'),
    ]).toEqual([null, lv, localEp.viewerUrl]);
    await unmount();
    expect(t.rel).not.toHaveBeenCalled();
    const resumed = await mountPanel(t.runtime);
    expect([t.acq.mock.calls.length, t.rel.mock.calls.length, viewer(resumed)]).toEqual([
      2,
      0,
      localEp.viewerUrl,
    ]);
  });

  it('reuses cached unexpired link with background check and copy URL', async () => {
    const pending = Promise.withResolvers<S.SessionPreviewStatusResponse>();
    const t = mkRt({ plane: 'cloud' });
    await enterAddr(await mountPanel(t.runtime), '127.0.0.1:5173/settings');
    expect(t.create).toHaveBeenCalledTimes(1);
    await unmount();
    (t.create.mockClear(), t.status.mockReturnValue(pending.promise));
    const re = await mountPanel(t.runtime, { reqId: 1 });
    expect([
      viewer(re),
      re.textContent?.includes('Resolving the session machine'),
      t.create.mock.calls.length,
      Boolean(q(re, 'button[aria-label*="Checking preview link"]')),
    ]).toEqual([qUrl('/settings'), false, 0, true]);
    vi.mocked(writeTextToClipboard).mockClear();
    await clickBtn(re, 'Copy share URL');
    expect([vi.mocked(writeTextToClipboard).mock.lastCall, t.create.mock.calls.length]).toEqual([
      [qUrl('/settings')],
      0,
    ]);
    await actFlush(() => pending.resolve(okStatus(remConn)));
    expect([q(re, 'button[aria-label*="Checking preview link"]'), Boolean(mgd(re))]).toEqual([
      null,
      true,
    ]);
  });

  it.each([
    { name: 'background check confirms closed', off: 60_000, closed: true },
    { name: 'cached link already expired', off: -1_000, closed: false },
  ])(
    'shows regenerate button when $name and restores last page on click',
    async ({ off, closed }) => {
      const fresh: S.PreviewConnection = {
        ...remConn,
        endpointId: 'ep-fresh',
        publicUrl: qUrl('/', 'fresh-preview', 'fresh-token'),
        updatedAt: 2,
      };
      const t = mkRt({ plane: 'cloud', connection: fresh });
      seed('http://127.0.0.1:5173/settings', off);
      if (closed) t.status.mockResolvedValue(okStatus({ ...remConn, status: 'closed' }));
      const el = await mountPanel(t.runtime);
      const regen = q<HTMLButtonElement>(el, '[data-testid="preview-regenerate-button"]');
      expect([
        t.create.mock.calls.length,
        !closed && mgd(el),
        regen?.getAttribute('aria-label'),
      ]).toEqual([0, !closed ? null : false, 'Regenerate preview link']);
      await actFlush(() => regen?.click());
      expect([t.create.mock.calls.length, viewer(el)]).toEqual([
        1,
        qUrl('/settings', 'fresh-preview', 'fresh-token'),
      ]);
    }
  );

  it('keeps cached preview visible as unconfirmed on timeout and reuses preloaded links immediately', async () => {
    const t1 = mkRt({ plane: 'cloud' });
    seed();
    t1.status.mockResolvedValue({
      type: 'session/preview-status_response',
      sessionId: sid,
      success: false,
      error: 'timeout',
      message: 'Request timed out',
    });
    const el1 = await mountPanel(t1.runtime);
    expect([
      viewer(el1),
      Boolean(q(el1, 'button[aria-label*="Unable to confirm connection right now"]')),
      q(el1, '[data-testid="preview-regenerate-button"]'),
    ]).toEqual([qUrl('/dashboard?mode=dev'), true, null]);

    await reset();
    const pending = Promise.withResolvers<S.SessionPreviewStatusResponse>();
    const t2 = mkRt({ plane: 'cloud', preview: reported });
    t2.status.mockResolvedValueOnce(okStatus(remConn, { expiresAt: Date.now() + 60_000 }));
    await mountPreload(t2.runtime, { fakeTimers: false });
    expect(t2.status).toHaveBeenCalledTimes(1);
    await unmount();
    t2.status.mockReturnValue(pending.promise);
    expect([
      viewer(await mountPanel(t2.runtime, { reqId: 1 })),
      t2.create.mock.calls.length,
    ]).toEqual([qUrl('/dashboard?mode=dev'), 0]);
  });

  it('supports split disconnect options with safe primary click, stopProcess item, and capability gating', async () => {
    const t = mkRt({ plane: 'cloud', preview: { connection: remConn } });
    seed();
    const el = await mountPanel(t.runtime, { caps: { previewStopProcess: 1 } });
    expect(q(el, '[data-testid="browser-disconnect-button"]')).not.toBeNull();
    await actFlush(() =>
      q<HTMLButtonElement>(el, '[data-testid="browser-disconnect-button-menu"]')!.click()
    );
    const stopItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((n) =>
      n.textContent?.includes('Close preview and stop server')
    );
    expect(stopItem).toBeDefined();
    await actFlush(() => stopItem!.click());
    expect(t.revoke).toHaveBeenLastCalledWith(mid, sid, 'user-1', {
      reason: 'user_revoked',
      stopProcess: true,
    });

    await unmount();
    seed();
    const el2 = await mountPanel(t.runtime, { caps: { previewStopProcess: 1 } });
    await actFlush(() =>
      q<HTMLButtonElement>(el2, '[data-testid="browser-disconnect-button"]')!.click()
    );
    expect(t.revoke).toHaveBeenLastCalledWith(mid, sid, 'user-1', { reason: 'user_revoked' });

    await unmount();
    seed();
    const el3 = await mountPanel(t.runtime, { caps: {} });
    expect([
      Boolean(q(el3, '[data-testid="browser-disconnect-button"]')),
      q(el3, '[data-testid="browser-disconnect-button-menu"]'),
    ]).toEqual([true, null]);
  });

  it('allows teammate restore but disables preview recovery for E2EE read-only guests', async () => {
    const t1 = mkRt({ plane: 'cloud', preview: { connection: expConn } });
    const el1 = await mountPanel(t1.runtime, { user: mkUser('teammate-2') });
    expect([
      el1.textContent?.includes('Only the session owner can restore this preview.'),
      btnText(el1, 'Restore preview')?.disabled,
    ]).toEqual([false, false]);
    await clickText(el1, 'Restore preview');
    expect(t1.create).toHaveBeenCalledWith(
      mid,
      sid,
      'teammate-2',
      expect.objectContaining({ host: '127.0.0.1', port: 5173 }),
      expect.objectContaining({ confirmedByUserId: 'teammate-2' }),
      { restart: true }
    );
    expect(mgd(el1)).not.toBeNull();

    await reset();
    const t2 = mkRt({ plane: 'cloud', preview: { connection: expConn } });
    Object.assign(t2.runtime, {
      contentMode: 'e2ee',
      protectedCodeCollabRole: { get: () => 'read' as const, subscribe: noop },
    });
    const el2 = await mountPanel(t2.runtime, { user: mkUser('guest-1') });
    expect([
      btnText(el2, 'Restore preview')?.disabled,
      el2.textContent?.includes('cannot create, renew or revoke remote previews'),
    ]).toEqual([true, true]);
  });

  it('keeps background browser sessions in stable DOM order until TTL or explicit close', () => {
    const ttlMs = 10 * 60 * 1000;
    const mk = (id: string) => ({ id: id as S.SessionId });
    const step = (
      e: ReturnType<typeof Resume.reconcileBackgroundBrowserSessions>,
      n: { id: S.SessionId } | null,
      now: number
    ) => Resume.reconcileBackgroundBrowserSessions(e, n, { now, maxEntries: 3, ttlMs });
    let e = step(step([], mk('s1'), 1_000), null, 2_000);
    expect([e, Resume.nextBackgroundBrowserExpiryDelay(e, { now: 2_500, ttlMs })]).toEqual([
      [{ session: { id: 's1' }, parkedAt: 2_000, lastActiveAt: 1_000 }],
      ttlMs - 500,
    ]);
    e = step(step(e, mk('s2'), 3_000), mk('s1'), 4_000);
    expect([e.map((x) => x.session.id), e.map((x) => x.parkedAt)]).toEqual([
      ['s1', 's2'],
      [null, 4_000],
    ]);
    e = Resume.removeBackgroundBrowserSession(
      step(step(e, mk('s3'), 5_000), mk('s4'), 6_000),
      's4' as S.SessionId
    );
    expect([e.map((x) => x.session.id), step(e, null, 6_000 + ttlMs)]).toEqual([['s1', 's3'], []]);
  });

  it('verifies, renews, and preloads live Quick Tunnels via /__lody_preview_health with zero status RPCs', async () => {
    vi.useFakeTimers();
    const clean: S.PreviewConnection = {
      ...remConn,
      publicUrl: 'https://fast-preview.trycloudflare.com/',
    };
    const calls: string[] = [];
    stubHealth(clean.endpointId!, calls);
    const t1 = mkRt({ preview: { connection: clean } });
    const el = await mountPanel(t1.runtime);
    expect([t1.status.mock.calls.length, calls, viewer(el)]).toEqual([
      0,
      ['https://fast-preview.trycloudflare.com/__lody_preview_health'],
      'https://fast-preview.trycloudflare.com/dashboard?mode=dev',
    ]);
    await tick();
    expect([t1.status.mock.calls.length, calls]).toEqual([
      0,
      [
        'https://fast-preview.trycloudflare.com/__lody_preview_health',
        'https://fast-preview.trycloudflare.com/__lody_preview_health?renew=1',
      ],
    ]);

    await reset();
    const pClean: S.PreviewConnection = {
      ...remConn,
      publicUrl: 'https://preload-fast.trycloudflare.com/',
    };
    stubHealth(pClean.endpointId!);
    const t2 = mkRt({ preview: { ...reported, connection: pClean } });
    const render = await mountPreload(t2.runtime);
    await render({ ...reported, connection: pClean });
    const f = q(document, '[data-lody-preview-preload] iframe');
    expect([t2.status.mock.calls.length, f?.isConnected, f?.getAttribute('src')]).toEqual([
      0,
      true,
      'https://preload-fast.trycloudflare.com/dashboard?mode=dev',
    ]);
  });

  it('shows docked preview focus indicator, captures shortcuts, and exits via the Esc pill', async () => {
    resetPreviewFocusCaptureForTest();
    const t = mkRt({ plane: 'local' });
    const el = await mountPanel(t.runtime);
    await enterAddr(el, 'https://example.com/');

    const latestPubProps = pubRender.mock.calls.at(-1)?.[0] as {
      focusCapture?: { id: string };
    };
    const focusId = latestPubProps.focusCapture?.id;
    expect(focusId).toBeTruthy();
    expect(q(el, '[data-testid="preview-focus-indicator"]')).toBeNull();

    const onExit = vi.fn();
    await act(async () => {
      enterPreviewFocus(focusId!, { source: 'native-web-contents', onExit });
    });
    const indicator = q<HTMLButtonElement>(el, '[data-testid="preview-focus-indicator"]');
    expect(indicator).not.toBeNull();
    expect(q(el, '[data-lody-preview-focused="true"]')).not.toBeNull();
    expect(isPreviewFocusCaptured(focusId)).toBe(true);

    await act(async () => {
      indicator?.click();
    });
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(q(el, '[data-testid="preview-focus-indicator"]')).toBeNull();
    expect(q(el, '[data-lody-preview-focused="true"]')).toBeNull();
    expect(isPreviewFocusCaptured(focusId)).toBe(false);
    resetPreviewFocusCaptureForTest();
  });

  it('makes Electron preview status errors selectable and copyable with feedback while keeping restore', async () => {
    vi.useFakeTimers();
    window.__LODY_ELECTRON__ = true;
    const tunnelError = 'Preview tunnel failed: cloudflared exited (1)';
    const failedConn: S.PreviewConnection = {
      status: 'failed',
      target: tgt,
      updatedAt: 2,
      error: {
        stage: 'create',
        errorCode: 'tunnel_creation_failed',
        message: tunnelError,
        retryable: true,
      },
    };
    const t = mkRt({
      plane: 'local',
      preview: { candidate: reported.candidate },
      createPreview: async () =>
        ({
          type: 'session/preview-create_response',
          sessionId: sid,
          success: false,
          message: tunnelError,
          connection: failedConn,
        }) as S.SessionPreviewCreateResponse,
    });
    const el = await mountPanel(t.runtime, { reqId: 1 });
    const localFrame = mgd(el);
    expect(viewer(el)).toBe(localEp.viewerUrl);
    expect(t.create).not.toHaveBeenCalled();

    await clickBtn(el, 'Share preview');
    expect(mgd(el)).toBe(localFrame);
    expect(viewer(el)).toBe(localEp.viewerUrl);

    const bannerText = q(el, '[role="alert"] [data-text-selectable]');
    expect(bannerText?.textContent).toBe(tunnelError);

    const trigger = q<HTMLButtonElement>(el, '[data-testid="preview-status-trigger"]');
    expect(trigger).not.toBeNull();
    await actFlush(() => trigger!.click());

    const popover = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain('Preview unavailable');
    expect(popover?.textContent).toContain(
      'Local viewing continues; remote sharing is unavailable.'
    );

    const diagText = q<HTMLElement>(popover!, '[data-testid="preview-diagnostic-text"]');
    expect(diagText?.textContent).toBe(tunnelError);
    expect(diagText?.hasAttribute('data-text-selectable')).toBe(true);

    const copyBtn = q<HTMLButtonElement>(popover!, '[data-testid="preview-diagnostic-copy"]');
    expect(copyBtn?.getAttribute('aria-label')).toBe('Copy error');
    expect(copyBtn?.disabled).toBe(false);

    vi.mocked(writeTextToClipboard).mockClear();
    vi.mocked(writeTextToClipboard).mockResolvedValueOnce(true);
    await actFlush(() => {
      copyBtn!.focus();
      copyBtn!.click();
    });
    expect(writeTextToClipboard).toHaveBeenCalledWith(tunnelError);
    expect(copyBtn?.getAttribute('aria-label')).toBe('Copied');
    expect(copyBtn?.getAttribute('data-copied')).toBe('true');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(copyBtn?.getAttribute('aria-label')).toBe('Copy error');
    expect(copyBtn?.getAttribute('data-copied')).toBeNull();

    const restoreBtn = btnText(popover!, 'Restore preview');
    expect(restoreBtn?.disabled).toBe(false);
    t.create.mockResolvedValueOnce({
      type: 'session/preview-create_response',
      sessionId: sid,
      success: true,
      connection: remConn,
    } as S.SessionPreviewCreateResponse);
    await actFlush(() => restoreBtn!.click());
    expect(t.create).toHaveBeenLastCalledWith(
      mid,
      sid,
      'user-1',
      tgt,
      expect.objectContaining({ target: tgt }),
      { restart: true }
    );
  });

  it('copies exact long multiline preview errors and surfaces clipboard failures cleanly', async () => {
    const multilineError = [
      'Preview tunnel failed: cloudflared exited (1)',
      'ERR dial tcp 127.0.0.1:5173: connect: connection refused',
      `detail=${'a'.repeat(180)}`,
    ].join('\n');
    const failedConn: S.PreviewConnection = {
      status: 'failed',
      target: tgt,
      updatedAt: 2,
      error: {
        stage: 'create',
        errorCode: 'tunnel_creation_failed',
        message: multilineError,
        retryable: true,
      },
    };
    const t = mkRt({ preview: { connection: failedConn } });
    const el = await mountPanel(t.runtime);

    const diagText = q<HTMLElement>(el, '[data-testid="preview-diagnostic-text"]');
    expect(diagText?.textContent).toBe(multilineError);
    expect(diagText?.hasAttribute('data-text-selectable')).toBe(true);

    const copyBtn = q<HTMLButtonElement>(el, '[data-testid="preview-diagnostic-copy"]');
    expect(copyBtn).not.toBeNull();

    vi.mocked(writeTextToClipboard).mockClear();
    vi.mocked(writeTextToClipboard).mockResolvedValueOnce(true);
    await actFlush(() => copyBtn!.click());
    expect(writeTextToClipboard).toHaveBeenCalledWith(multilineError);
    expect(copyBtn?.getAttribute('data-copied')).toBe('true');

    vi.mocked(toast.error).mockClear();
    vi.mocked(writeTextToClipboard).mockResolvedValueOnce(false);
    await actFlush(() => copyBtn!.click());
    expect(copyBtn?.getAttribute('data-copied')).toBeNull();
    expect(toast.error).toHaveBeenCalledWith('Failed to copy error');
    expect(el.textContent).toContain('Failed to copy error');
  });

  it('keeps the native page visible across parent renders and freezes it for popovers and listboxes', async () => {
    const [{ PublicBrowserSurface: RealPublicBrowserSurface }, { PublicBrowserSessionMenu }, ipc] =
      await Promise.all([
        vi.importActual<typeof import('../src/components/sessions/public-browser-surface')>(
          '../src/components/sessions/public-browser-surface'
        ),
        import('../src/components/sessions/public-browser-session-menu'),
        import('../src/lib/electron-ipc-client'),
      ]);

    const prevElectron = window.__LODY_ELECTRON__;
    const prevCheckVisibility = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'checkVisibility'
    );
    const prevGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const prevRaf = window.requestAnimationFrame;
    let viewVisible = false;
    let viewWasHidden = false;
    let emitState: ((payload: unknown) => void) | undefined;
    let setBoundsCalls = 0;
    let snapshotMountedBeforeHide = false;
    const snapshotDataUrl = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    let captureHandler: () => Promise<S.ElectronPublicBrowserSnapshotResult> = async () => ({
      ok: true,
      dataUrl: snapshotDataUrl,
    });
    const browserId = 'public-browser-overlay-test';

    // Emulate Chromium's Element.checkVisibility(): `opacity: 0` (including Base UI
    // `data-starting-style` and unpositioned positioners) only hides an element when
    // `checkOpacity: true`, whereas `visibility: hidden` / `display: none` hide under
    // `checkVisibilityCSS: true`.
    Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
      configurable: true,
      value(this: HTMLElement, options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) {
        for (let node: HTMLElement | null = this; node; node = node.parentElement) {
          if (node.hidden || node.style.display === 'none') return false;
          if (options?.checkVisibilityCSS && node.style.visibility === 'hidden') return false;
          if (
            options?.checkOpacity &&
            (node.style.opacity === '0' || node.hasAttribute('data-starting-style'))
          ) {
            return false;
          }
        }
        return true;
      },
    });
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (this.hasAttribute('data-public-browser-surface')) {
        return {
          x: 0,
          y: 40,
          left: 0,
          top: 40,
          right: 600,
          bottom: 540,
          width: 600,
          height: 500,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return prevGetBoundingClientRect.call(this);
    };
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(performance.now()));
      return 1;
    }) as typeof window.requestAnimationFrame;

    const host = document.body.appendChild(document.createElement('div'));
    const surfaceRoot = createRoot(host);
    const store = createStore();
    const flushAsync = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    const state: S.ElectronPublicBrowserState = {
      browserId,
      phase: 'ready',
      url: 'https://example.com/',
      canGoBack: false,
      canGoForward: false,
    };
    window.__LODY_ELECTRON__ = true;
    ipc.setElectronIpcBridgeOverride({
      invoke: async (channel, payload) => {
        if (channel === 'publicBrowser.create') {
          viewVisible = true;
          return { ok: true, state };
        }
        if (channel === 'publicBrowser.setBounds') {
          setBoundsCalls += 1;
          return { ok: true, state };
        }
        if (channel === 'publicBrowser.captureSnapshot') {
          return await captureHandler();
        }
        if (channel === 'publicBrowser.setVisible') {
          const nextVisible = Boolean((payload as { visible?: boolean }).visible);
          if (!nextVisible) viewWasHidden = true;
          if (!nextVisible && q(host, '[data-public-browser-snapshot]')) {
            snapshotMountedBeforeHide = true;
          }
          viewVisible = nextVisible;
          return { ok: true, state };
        }
        if (channel === 'publicBrowser.listExternalProfiles') {
          return { ok: true, profiles: [] };
        }
        return { ok: true, state };
      },
      on: (channel, listener) => {
        if (channel === 'publicBrowser.state') emitState = listener;
        return () => {
          if (emitState === listener) emitState = undefined;
        };
      },
    });

    const renderSurface = (onStateChange: (state: S.ElectronPublicBrowserState) => void) =>
      act(async () => {
        surfaceRoot.render(
          <Provider store={store}>
            <div>
              <PublicBrowserSessionMenu browserId={browserId} url="https://example.com/" />
              <RealPublicBrowserSurface
                browserId={browserId}
                navigationRequest={null}
                active
                onStateChange={onStateChange}
                onNavigationRequestConsumed={() => {}}
              />
            </div>
          </Provider>
        );
        await flushAsync();
      });

    try {
      await renderSurface(() => {});
      expect(viewVisible).toBe(true);
      // The project sidebar supplies a new title callback on each parent render.
      // Even a transient hide before the next bounds reply exposes the white host.
      let title: string | undefined;
      await renderSurface((next) => {
        title = next.title;
      });
      expect(viewWasHidden).toBe(false);
      expect(setBoundsCalls).toBe(0);
      await act(async () => {
        emitState?.({ ...state, title: 'Updated title' });
      });
      expect(title).toBe('Updated title');

      // Opening the real Base UI popover paints the freeze-frame snapshot before hiding the
      // native WebContentsView and does not re-trigger setBounds.
      const trigger = q<HTMLButtonElement>(host, '[data-testid="public-browser-session-button"]');
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.click();
        await flushAsync();
      });
      expect(document.querySelector('[role="dialog"][data-open]')).not.toBeNull();
      expect(snapshotMountedBeforeHide).toBe(true);
      expect(q<HTMLImageElement>(host, '[data-public-browser-snapshot]')?.getAttribute('src')).toBe(
        snapshotDataUrl
      );
      expect(viewVisible).toBe(false);
      expect(setBoundsCalls).toBe(0);

      // Closing the popover restores the native WebContentsView and clears the snapshot.
      await act(async () => {
        trigger!.click();
        await flushAsync();
      });
      expect(document.querySelector('[role="dialog"][data-open]')).toBeNull();
      expect(viewVisible).toBe(true);
      expect(q(host, '[data-public-browser-snapshot]')).toBeNull();
      expect(setBoundsCalls).toBe(0);

      // Rapid close while captureSnapshot is in flight cancels the stale hide.
      const deferredCapture = Promise.withResolvers<S.ElectronPublicBrowserSnapshotResult>();
      captureHandler = () => deferredCapture.promise;
      await act(async () => {
        trigger!.click();
        await flushAsync();
      });
      expect(viewVisible).toBe(true);
      await act(async () => {
        trigger!.click();
        await flushAsync();
      });
      await act(async () => {
        deferredCapture.resolve({ ok: true, dataUrl: snapshotDataUrl });
        await flushAsync();
      });
      expect(viewVisible).toBe(true);
      expect(q(host, '[data-public-browser-snapshot]')).toBeNull();

      // Capture failure/empty result still hides the native view immediately for listboxes.
      captureHandler = async () => ({ ok: false, error: 'capture failed' });
      const selectPopup = document.body.appendChild(document.createElement('div'));
      selectPopup.setAttribute('role', 'presentation');
      selectPopup.setAttribute('data-open', '');
      selectPopup.style.opacity = '0';
      const listbox = selectPopup.appendChild(document.createElement('div'));
      listbox.setAttribute('role', 'listbox');
      try {
        await act(async () => {
          await flushAsync();
        });
        expect(viewVisible).toBe(false);
        expect(q(host, '[data-public-browser-snapshot]')).toBeNull();
        selectPopup.removeAttribute('data-open');
        await act(async () => {
          await flushAsync();
        });
        expect(viewVisible).toBe(true);
      } finally {
        selectPopup.remove();
      }

      // Non-blocking toast dialogs (no `data-open`) and CSS-hidden dialogs must not hide the view.
      const toastDialog = document.body.appendChild(document.createElement('div'));
      toastDialog.setAttribute('role', 'dialog');
      const hiddenDialog = document.body.appendChild(document.createElement('div'));
      hiddenDialog.setAttribute('role', 'dialog');
      hiddenDialog.setAttribute('data-open', '');
      hiddenDialog.style.visibility = 'hidden';
      try {
        await act(async () => {
          await flushAsync();
        });
        expect(viewVisible).toBe(true);
      } finally {
        toastDialog.remove();
        hiddenDialog.remove();
      }
    } finally {
      await act(async () => {
        surfaceRoot.unmount();
      });
      host.remove();
      ipc.setElectronIpcBridgeOverride(null);
      window.__LODY_ELECTRON__ = prevElectron;
      window.requestAnimationFrame = prevRaf;
      HTMLElement.prototype.getBoundingClientRect = prevGetBoundingClientRect;
      if (prevCheckVisibility) {
        Object.defineProperty(HTMLElement.prototype, 'checkVisibility', prevCheckVisibility);
      } else {
        delete (HTMLElement.prototype as { checkVisibility?: unknown }).checkVisibility;
      }
    }
  });

  it('keeps long-domain PublicBrowserSessionMenu actions inspectable via title and clears site data cleanly', async () => {
    const [{ PublicBrowserSessionMenu }, ipc] = await Promise.all([
      import('../src/components/sessions/public-browser-session-menu'),
      import('../src/lib/electron-ipc-client'),
    ]);

    const prevElectron = window.__LODY_ELECTRON__;
    const longHost = '8092d635-local-ai.88137956.workers.dev';
    const longUrl = `https://${longHost}/dashboard/preview`;
    const browserId = 'public-browser-long-host-test';
    const clearedCalls: Array<{ browserId: string; url: string }> = [];
    const profile: S.ElectronPublicBrowserExternalProfile = {
      source: 'chrome',
      profileId: 'Profile 1',
      browserName: 'Google Chrome Enterprise',
      profileName: 'very.long.account.name@8092d635-local-ai.88137956.workers.dev',
    };

    const host = document.body.appendChild(document.createElement('div'));
    const menuRoot = createRoot(host);
    const flushAsync = async () => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };

    window.__LODY_ELECTRON__ = true;
    ipc.setElectronIpcBridgeOverride({
      invoke: async (channel, payload) => {
        if (channel === 'publicBrowser.listExternalProfiles') {
          return { ok: true, profiles: [profile] };
        }
        if (channel === 'publicBrowser.clearSiteData') {
          clearedCalls.push(payload as { browserId: string; url: string });
          return { ok: true, domain: longHost };
        }
        return { ok: true };
      },
      on: () => () => {},
    });

    try {
      await act(async () => {
        menuRoot.render(<PublicBrowserSessionMenu browserId={browserId} url={longUrl} />);
        await flushAsync();
      });

      const trigger = q<HTMLButtonElement>(host, '[data-testid="public-browser-session-button"]');
      expect(trigger).not.toBeNull();
      await act(async () => {
        trigger!.click();
        await flushAsync();
      });

      const dialog = document.querySelector<HTMLElement>('[role="dialog"][data-open]');
      expect(dialog).not.toBeNull();
      expect(dialog!.textContent).toContain(longHost);

      const expectedProfileTitle = `${profile.browserName} (${profile.profileName})`;
      const profileButton = dialog!.querySelector<HTMLButtonElement>(
        `button[title="${expectedProfileTitle}"]`
      );
      expect(profileButton).not.toBeNull();

      const expectedClearLabel = `Clear cookies & data for ${longHost}`;
      const clearButton = dialog!.querySelector<HTMLButtonElement>(
        `button[title="${expectedClearLabel}"]`
      );
      expect(clearButton).not.toBeNull();
      const clearLabelSpan = clearButton!.querySelector('span');
      expect(clearLabelSpan?.textContent).toBe(expectedClearLabel);
      expect(clearButton!.querySelector('svg')).not.toBeNull();

      await act(async () => {
        clearButton!.click();
        await flushAsync();
      });

      expect(clearedCalls).toEqual([{ browserId, url: longUrl }]);
      expect(document.querySelector('[role="dialog"][data-open]')).toBeNull();
    } finally {
      await act(async () => {
        menuRoot.unmount();
      });
      host.remove();
      ipc.setElectronIpcBridgeOverride(null);
      window.__LODY_ELECTRON__ = prevElectron;
    }
  });

  it('keeps preview toolbar tooltips on top without flipping under WebContentsView and hides PublicBrowserSurface for toolbar popovers and menus', async () => {
    const [{ PublicBrowserSurface: RealPublicBrowserSurface }, { SessionBrowserToolbar }, ipc] =
      await Promise.all([
        vi.importActual<typeof import('../src/components/sessions/public-browser-surface')>(
          '../src/components/sessions/public-browser-surface'
        ),
        import('../src/components/sessions/session-browser-toolbar'),
        import('../src/lib/electron-ipc-client'),
      ]);

    const prevElectron = window.__LODY_ELECTRON__;
    const prevCheckVisibility = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'checkVisibility'
    );
    const prevGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const prevRaf = window.requestAnimationFrame;
    let viewVisible = false;
    const browserId = 'public-browser-toolbar-overlays-test';

    Object.defineProperty(HTMLElement.prototype, 'checkVisibility', {
      configurable: true,
      value(this: HTMLElement, options?: { checkOpacity?: boolean; checkVisibilityCSS?: boolean }) {
        for (let node: HTMLElement | null = this; node; node = node.parentElement) {
          if (node.hidden || node.style.display === 'none') return false;
          if (options?.checkVisibilityCSS && node.style.visibility === 'hidden') return false;
          if (
            options?.checkOpacity &&
            (node.style.opacity === '0' || node.hasAttribute('data-starting-style'))
          ) {
            return false;
          }
        }
        return true;
      },
    });
    HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
      if (this.hasAttribute('data-public-browser-surface')) {
        return {
          x: 0,
          y: 80,
          left: 0,
          top: 80,
          right: 600,
          bottom: 580,
          width: 600,
          height: 500,
          toJSON: () => ({}),
        } as DOMRect;
      }
      // Simulate the docked toolbar sitting near the top edge (y=46px) and a tall 2-line tooltip
      // (48px), which would trigger Floating UI's default top->bottom flip if flip were enabled.
      if (
        this.getAttribute('data-testid') === 'preview-focus-indicator' ||
        this.getAttribute('data-testid') === 'preview-status-trigger'
      ) {
        return {
          x: 320,
          y: 46,
          left: 320,
          top: 46,
          right: 420,
          bottom: 70,
          width: 100,
          height: 24,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.hasAttribute('data-side') && !this.hasAttribute('role')) {
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 260,
          bottom: 48,
          width: 260,
          height: 48,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return prevGetBoundingClientRect.call(this);
    };
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      queueMicrotask(() => cb(performance.now()));
      return 1;
    }) as typeof window.requestAnimationFrame;

    const host = document.body.appendChild(document.createElement('div'));
    const toolbarRoot = createRoot(host);
    const store = createStore();
    const flushAsync = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };

    window.__LODY_ELECTRON__ = true;
    ipc.setElectronIpcBridgeOverride({
      invoke: async (channel, payload) => {
        const state: S.ElectronPublicBrowserState = {
          browserId,
          phase: 'ready',
          url: 'https://example.com/',
          canGoBack: false,
          canGoForward: false,
        };
        if (channel === 'publicBrowser.create') {
          viewVisible = true;
          return { ok: true, state };
        }
        if (channel === 'publicBrowser.captureSnapshot') {
          return { ok: true, dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' };
        }
        if (channel === 'publicBrowser.setVisible') {
          viewVisible = Boolean((payload as { visible?: boolean }).visible);
          return { ok: true, state };
        }
        return { ok: true, state };
      },
      on: () => () => {},
    });

    try {
      await act(async () => {
        toolbarRoot.render(
          <Provider store={store}>
            <div>
              <SessionBrowserToolbar
                address="https://example.com/"
                previewStatus={{ local: true, onStopSharing: () => {} }}
                canGoBack={false}
                canGoForward={false}
                loading={false}
                annotationEnabled={false}
                annotationAvailable={false}
                sharing={false}
                shareAvailable={false}
                hasShareUrl={false}
                hasLocalPreview
                publicBrowserSession={{ browserId, url: 'https://example.com/' }}
                busy={false}
                previewFocused
                onExitPreviewFocus={() => {}}
                onAddressChange={() => {}}
                onRestoreAddress={() => {}}
                onNavigate={() => {}}
                onBack={() => {}}
                onForward={() => {}}
                onReload={() => {}}
                onStop={() => {}}
                onToggleAnnotation={() => {}}
                onShare={() => {}}
                onStopSharing={() => {}}
                onStopPreviewAndProcess={() => {}}
              />
              <RealPublicBrowserSurface
                browserId={browserId}
                navigationRequest={null}
                active
                onStateChange={() => {}}
                onNavigationRequestConsumed={() => {}}
              />
            </div>
          </Provider>
        );
        await flushAsync();
      });
      expect(viewVisible).toBe(true);

      // Focus indicator tooltip stays on side="top" (never flips under WebContentsView) and leaves
      // the native view visible so preview focus is not dismissed on hover/focus.
      const focusPill = q<HTMLButtonElement>(host, '[data-testid="preview-focus-indicator"]');
      expect(focusPill).not.toBeNull();
      await act(async () => {
        focusPill!.focus();
        await flushAsync();
      });
      const focusTooltip = Array.from(
        document.querySelectorAll<HTMLElement>('[data-open][data-side]')
      ).find((el) => el.textContent?.includes('Shortcuts are active in preview'));
      expect(focusTooltip).not.toBeUndefined();
      expect(focusTooltip!.getAttribute('data-side')).toBe('top');
      expect(viewVisible).toBe(true);
      await act(async () => {
        focusPill!.blur();
        await flushAsync();
      });

      // Preview connection status tooltip also stays on side="top", and clicking its trigger opens
      // the status popover which hides WebContentsView until closed.
      const statusTrigger = q<HTMLButtonElement>(host, '[data-testid="preview-status-trigger"]');
      expect(statusTrigger).not.toBeNull();
      await act(async () => {
        statusTrigger!.focus();
        await flushAsync();
      });
      const statusTooltip = Array.from(
        document.querySelectorAll<HTMLElement>('[data-open][data-side]')
      ).find((el) => el.textContent?.includes('Local direct'));
      expect(statusTooltip).not.toBeUndefined();
      expect(statusTooltip!.getAttribute('data-side')).toBe('top');

      await act(async () => {
        statusTrigger!.click();
        await flushAsync();
      });
      expect(document.querySelector('[role="dialog"][data-open]')).not.toBeNull();
      expect(viewVisible).toBe(false);
      await act(async () => {
        statusTrigger!.click();
        await flushAsync();
      });
      expect(document.querySelector('[role="dialog"][data-open]')).toBeNull();
      expect(viewVisible).toBe(true);

      // Disconnect split-button menu hides WebContentsView while open and restores it on close.
      const disconnectMenuTrigger = q<HTMLButtonElement>(
        host,
        '[data-testid="browser-disconnect-button-menu"]'
      );
      expect(disconnectMenuTrigger).not.toBeNull();
      await act(async () => {
        disconnectMenuTrigger!.click();
        await flushAsync();
      });
      expect(document.querySelector('[role="menu"][data-open]')).not.toBeNull();
      expect(viewVisible).toBe(false);
      await act(async () => {
        disconnectMenuTrigger!.click();
        await flushAsync();
      });
      expect(document.querySelector('[role="menu"][data-open]')).toBeNull();
      expect(viewVisible).toBe(true);
    } finally {
      await act(async () => {
        toolbarRoot.unmount();
      });
      host.remove();
      ipc.setElectronIpcBridgeOverride(null);
      window.__LODY_ELECTRON__ = prevElectron;
      window.requestAnimationFrame = prevRaf;
      HTMLElement.prototype.getBoundingClientRect = prevGetBoundingClientRect;
      if (prevCheckVisibility) {
        Object.defineProperty(HTMLElement.prototype, 'checkVisibility', prevCheckVisibility);
      } else {
        delete (HTMLElement.prototype as { checkVisibility?: unknown }).checkVisibility;
      }
    }
  });

  it('handles urlNavigationRequest for public web links and consumes the request once', async () => {
    window.__LODY_ELECTRON__ = true;
    const rt = mkRt({ plane: 'local' });
    const onUrlHandled = vi.fn();
    await mountPanel(rt.runtime, {
      urlReq: { id: 1, url: 'https://example.com/docs', fromPage: true },
      onUrlHandled,
    });

    expect(onUrlHandled).toHaveBeenCalledWith(1);
    expect(pub(box!)?.getAttribute('data-url')).toBe('https://example.com/docs');
    expect(addr(box!)).toBe('https://example.com/docs');
  });

  it('refuses private-LAN and requires explicit approval for remote loopback urlNavigationRequest', async () => {
    window.__LODY_ELECTRON__ = true;
    const rt = mkRt({ plane: 'cloud' });
    const onUrlHandled = vi.fn();
    await mountPanel(rt.runtime, {
      urlReq: { id: 1, url: 'http://192.168.1.10/admin', fromPage: true },
      onUrlHandled,
    });

    expect(onUrlHandled).toHaveBeenCalledWith(1);
    expect(pub(box!)).toBeNull();
    expect(box?.textContent).toContain('private network address');

    await reset();
    const rtRemote = mkRt({
      plane: 'cloud',
      preview: {
        connection: {
          ...remConn,
          target: { protocol: 'http', host: '127.0.0.1', port: 3000, path: '/' },
        },
      },
    });
    const onRemoteHandled = vi.fn();
    await mountPanel(rtRemote.runtime, {
      urlReq: { id: 2, url: 'http://127.0.0.1:5173/admin', fromPage: true },
      onUrlHandled: onRemoteHandled,
    });

    expect(onRemoteHandled).toHaveBeenCalledWith(2);
    expect(rtRemote.create).not.toHaveBeenCalled();
    expect(addr(box!)).toBe('http://127.0.0.1:5173/admin');
    expect(box?.textContent).toContain('Press Enter to authorize');
  });

  it('syncs the empty-state URL input with the toolbar address bar and opens on submit or Open click', async () => {
    const t = mkRt();
    const el = await mountPanel(t.runtime);
    const emptyState = q(el, '[data-testid="browser-preview-empty-state"]');
    expect(emptyState).not.toBeNull();

    const toolbarInput = q<HTMLInputElement>(el, 'input[aria-label="Address"]')!;
    const emptyInput = q<HTMLInputElement>(emptyState!, 'input[aria-label="Preview URL"]')!;
    const openButton = q<HTMLButtonElement>(emptyState!, 'button[type="submit"]')!;

    expect(openButton.textContent).toContain('Open');
    expect(openButton.disabled).toBe(true);

    await submitInputForm(emptyInput);
    expect([pub(el), q(el, '[role="alert"]')]).toEqual([null, null]);

    await typeInput(emptyInput, 'example.com/preview');
    expect([toolbarInput.value, emptyInput.value, openButton.disabled]).toEqual([
      'example.com/preview',
      'example.com/preview',
      false,
    ]);

    await typeInput(toolbarInput, 'example.com/docs');
    expect(emptyInput.value).toBe('example.com/docs');

    await act(async () => {
      emptyInput.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          isComposing: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect([toolbarInput.value, emptyInput.value]).toEqual([
      'example.com/docs',
      'example.com/docs',
    ]);

    await act(async () => {
      emptyInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      );
    });
    expect([toolbarInput.value, emptyInput.value, openButton.disabled]).toEqual(['', '', true]);

    await typeInput(emptyInput, 'example.com/preview');
    await submitInputForm(emptyInput);
    expect(pub(el)?.getAttribute('data-url')).toBe('https://example.com/preview');
    expect(q(el, '[data-testid="browser-preview-empty-state"]')).toBeNull();
  });

  it('pre-fills the empty-state URL input when a candidate is available and opens via Open button', async () => {
    const t = mkRt({ plane: 'cloud', preview: { candidate: reported.candidate } });
    const el = await mountPanel(t.runtime);
    const emptyState = q(el, '[data-testid="browser-preview-empty-state"]');
    expect(emptyState).not.toBeNull();

    const emptyInput = q<HTMLInputElement>(emptyState!, 'input[aria-label="Preview URL"]')!;
    const openButton = q<HTMLButtonElement>(emptyState!, 'button[type="submit"]')!;
    expect([emptyInput.value, openButton.disabled]).toEqual([DASH, false]);

    await actFlush(() => openButton.click());
    expect(t.create).toHaveBeenCalledWith(
      mid,
      sid,
      'user-1',
      tgt,
      expect.objectContaining({ source: 'browser_address', target: tgt }),
      { restart: undefined }
    );
    expect(mgd(el)).not.toBeNull();
  });
});
