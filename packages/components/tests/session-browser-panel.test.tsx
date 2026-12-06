// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MachineId,
  ElectronPublicBrowserState,
  PreviewConnection,
  PreviewTarget,
  SessionId,
  SessionMeta,
  SessionPreviewDocState,
  SessionPreviewCreateResponse,
  SessionPreviewStatusResponse,
  SessionPreviewEndpoint,
  WorkspaceId,
} from '@lody/shared';

import { runtimeAtom, userAtom, type WorkspaceRuntime } from '../src/atoms';
import { machineMetaCacheAtom } from '../src/atoms/doc-meta';
import { getMachineRoomId, parseBrowserAddress } from '@lody/shared';
import { SessionBrowserPanel } from '../src/components/sessions/session-browser-panel';
import { SessionPreviewPreload } from '../src/components/sessions/session-preview-preload';
import { clearManagedPreviewFrame } from '../src/components/sessions/managed-preview-frame-cache';
import { PlatformContext } from '@lody/platform/react';
import { LOCAL_PLATFORM_CAPABILITIES } from '@lody/platform';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import { writeTextToClipboard } from '../src/lib/clipboard';
import {
  clearSessionBrowserResumeState,
  nextBackgroundBrowserExpiryDelay,
  reconcileBackgroundBrowserSessions,
  rememberSessionBrowserResumeState,
  rememberSessionRemotePreview,
  removeBackgroundBrowserSession,
} from '../src/components/sessions/session-browser-resume-state';

const publicBrowserSurfaceRender = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (
      _key: string,
      fallback?: string | { defaultValue?: string },
      values?: Record<string, string>
    ) => {
      const template = typeof fallback === 'string' ? fallback : (fallback?.defaultValue ?? _key);
      return template.replace(
        /\{\{(\w+)\}\}/g,
        (placeholder, key: string) => values?.[key] ?? placeholder
      );
    },
  }),
}));

vi.mock('../src/components/sessions/public-browser-surface', () => ({
  PublicBrowserSurface: (props: {
    navigationRequest: { id: number; url: string } | null;
    onStateChange: (state: ElectronPublicBrowserState) => void;
    onNavigationRequestConsumed: (request: { id: number; url: string }) => void;
  }) => {
    publicBrowserSurfaceRender(props);
    return createElement('div', {
      'data-testid': 'public-browser',
      'data-url': props.navigationRequest?.url ?? '',
      'data-navigation-request-id': props.navigationRequest?.id ?? 'restore',
    });
  },
}));

vi.mock('../src/components/sessions/managed-preview-surface', () => ({
  ManagedPreviewSurface: ({
    viewerUrl,
    logicalUrl,
    onNavigationRequest,
  }: {
    viewerUrl: string;
    logicalUrl: string;
    onNavigationRequest: (url: string) => void;
  }) => {
    // The real surface calls this when the agent-authored page inside the preview posts
    // a navigation request up. Capturing it lets a test drive that path directly.
    lastManagedNavigationRequest = onNavigationRequest;
    return createElement('div', {
      'data-testid': 'managed-preview',
      'data-viewer-url': viewerUrl,
      'data-logical-url': logicalUrl,
    });
  },
}));

let lastManagedNavigationRequest: ((url: string) => void) | null = null;

vi.mock('../src/lib/clipboard', () => ({
  writeTextToClipboard: vi.fn(async () => true),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const session: SessionMeta = {
  id: 'session-browser-controller' as SessionId,
  machineId: 'machine-browser-controller' as MachineId,
  createdAt: '2026-07-20T00:00:00.000Z',
  userId: 'user-1',
  status: { type: 'idle' },
  cliType: 'builtin',
  agentType: 'codex',
};

const secondSession: SessionMeta = {
  ...session,
  id: 'session-browser-controller-2' as SessionId,
};

const localTarget: PreviewTarget = {
  protocol: 'http',
  host: '127.0.0.1',
  port: 5173,
  path: '/dashboard?mode=dev',
};

const localEndpoint: SessionPreviewEndpoint = {
  endpointId: 'endpoint-local-browser',
  kind: 'local-proxy',
  viewerUrl: 'http://127.0.0.1:61234/dashboard?mode=dev&__lody_preview_token=local-token',
  target: localTarget,
  capabilities: { visualAnnotation: true, shareable: false },
  createdAt: 1,
};

const remoteConnection: PreviewConnection = {
  status: 'active',
  endpointId: 'endpoint-browser',
  publicUrl: 'https://browser-preview.trycloudflare.com/?__lody_preview_token=remote-token',
  target: localTarget,
  updatedAt: 1,
};

const createSessionStore = (sessionId: SessionId, preview?: SessionPreviewDocState) => ({
  sessionId,
  roomId: `session:${sessionId}`,
  doc: null,
  firstSynced: Promise.resolve(),
  acquireSync: () => () => {},
  getSyncState: () => 'synced' as const,
  subscribeSyncState: () => () => {},
  getState: () => ({ session: { id: sessionId }, history: [], mq: [], preview }),
  setState: () => {},
  subscribe: () => () => {},
  dispose: () => {},
  waitUntilSynced: async () => {},
});

/**
 * A store that starts out still catching up with no preview state, so a test can
 * deliver the candidate the way the machine does: doc write first, sync state
 * after.
 */
const createCatchingUpSessionStore = (sessionId: SessionId) => {
  let state: Record<string, unknown> = { session: { id: sessionId }, history: [], mq: [] };
  let syncState: 'syncing' | 'synced' = 'syncing';
  const stateListeners = new Set<(next: Record<string, unknown>) => void>();
  const syncListeners = new Set<(next: 'syncing' | 'synced') => void>();
  return {
    store: {
      sessionId,
      roomId: `session:${sessionId}`,
      doc: null,
      firstSynced: Promise.resolve(),
      acquireSync: () => () => {},
      getSyncState: () => syncState,
      subscribeSyncState: (listener: (next: 'syncing' | 'synced') => void) => {
        syncListeners.add(listener);
        return () => syncListeners.delete(listener);
      },
      getState: () => state,
      setState: () => {},
      subscribe: (listener: (next: Record<string, unknown>) => void) => {
        stateListeners.add(listener);
        return () => stateListeners.delete(listener);
      },
      dispose: () => {},
      waitUntilSynced: async () => {},
    },
    deliverPreview: (preview: SessionPreviewDocState) => {
      state = { ...state, preview };
      for (const listener of stateListeners) listener(state);
    },
    finishSync: () => {
      syncState = 'synced';
      for (const listener of syncListeners) listener(syncState);
    },
  };
};

const createRuntime = (options?: {
  plane?: 'local' | 'cloud';
  endpoint?: SessionPreviewEndpoint;
  connection?: PreviewConnection;
  preview?: SessionPreviewDocState;
  sessionStore?: unknown;
  createPreview?: () => Promise<SessionPreviewCreateResponse | null>;
}) => {
  let observedConnection = options?.preview?.connection;
  const requestSessionPreviewCreate = vi.fn(
    options?.createPreview ??
      (async () => {
        observedConnection = options?.connection ?? remoteConnection;
        return {
          type: 'session/preview-create_response' as const,
          sessionId: session.id,
          success: true as const,
          connection: observedConnection,
        };
      })
  );
  const requestSessionPreviewEndpointAcquire = vi.fn(async () => ({
    type: 'session/preview-endpoint-acquire_response' as const,
    sessionId: session.id,
    success: true as const,
    endpoint: options?.endpoint ?? localEndpoint,
  }));
  const requestSessionPreviewEndpointRelease = vi.fn(
    async (_machineId, _sessionId, endpointId) => ({
      type: 'session/preview-endpoint-release_response' as const,
      sessionId: session.id,
      endpointId,
      success: true as const,
    })
  );
  const requestSessionPreviewStatus = vi.fn(async (): Promise<SessionPreviewStatusResponse> => ({
    type: 'session/preview-status_response' as const,
    sessionId: session.id,
    success: true,
    connection: observedConnection,
  }));
  const requestSessionPreviewRevoke = vi.fn(async () => ({
    type: 'session/preview-revoke_response' as const,
    sessionId: session.id,
    success: true as const,
    connection: {
      ...remoteConnection,
      status: 'closed' as const,
      closedReason: 'revoked' as const,
    },
  }));
  const runtime = {
    workspaceSlug: 'workspace-browser',
    workspaceId: 'workspace-browser-id' as WorkspaceId,
    acquireSessionStore: vi.fn(
      async (sessionId: SessionId) =>
        options?.sessionStore ?? createSessionStore(sessionId, options?.preview)
    ),
    releaseSessionStoreRef: vi.fn(),
    resolveMachineTargetPlane: vi.fn(async () => options?.plane ?? 'cloud'),
    requestSessionPreviewCreate,
    requestSessionPreviewEndpointAcquire,
    requestSessionPreviewEndpointRelease,
    requestSessionPreviewStatus,
    requestSessionPreviewRevoke,
  } as unknown as WorkspaceRuntime;
  return {
    runtime,
    observeConnection: (connection: PreviewConnection) => {
      observedConnection = connection;
    },
    requestSessionPreviewStatus,
    requestSessionPreviewCreate,
    requestSessionPreviewEndpointAcquire,
    requestSessionPreviewEndpointRelease,
    requestSessionPreviewRevoke,
  };
};

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe('SessionBrowserPanel controller', () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 404 }))
    );
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    delete window.__LODY_ELECTRON__;
    clearSessionBrowserResumeState(session.id);
    clearSessionBrowserResumeState(secondSession.id);
    clearManagedPreviewFrame(session.id);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const reportedPreview: SessionPreviewDocState = {
    candidate: {
      candidateId: 'candidate-preload',
      status: 'available',
      target: localTarget,
      reportedAt: 1,
      updatedAt: 1,
    },
    connection: remoteConnection,
  };

  const renderPreload = async (runtime: WorkspaceRuntime, cloud = true) => {
    vi.useFakeTimers();
    const moveBefore = (HTMLElement.prototype as HTMLElement & { moveBefore?: unknown }).moveBefore;
    Object.defineProperty(HTMLElement.prototype, 'moveBefore', {
      configurable: true,
      value: function (this: HTMLElement, node: Node, child: Node | null) {
        this.insertBefore(node, child);
      },
    });
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Browser User', email: 'browser@example.com' });
    store.set(runtimeAtom, runtime);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const render = async (preview: SessionPreviewDocState) => {
      await act(async () => {
        root?.render(
          <PlatformContext.Provider
            value={
              cloud
                ? TEST_CLOUD_PLATFORM
                : {
                    ...TEST_CLOUD_PLATFORM,
                    capabilities: LOCAL_PLATFORM_CAPABILITIES,
                  }
            }
          >
            <Provider store={store}>
              <SessionPreviewPreload session={session} preview={preview} />
            </Provider>
          </PlatformContext.Provider>
        );
      });
    };
    await render(reportedPreview);
    return {
      render,
      restore: () => {
        if (moveBefore === undefined)
          delete (HTMLElement.prototype as HTMLElement & { moveBefore?: unknown }).moveBefore;
        else
          Object.defineProperty(HTMLElement.prototype, 'moveBefore', {
            configurable: true,
            value: moveBefore,
          });
      },
    };
  };

  it('invalidates preloading on endpoint closure and does not revive a late status result', async () => {
    const { runtime, requestSessionPreviewStatus } = createRuntime({ preview: reportedPreview });
    const pending = Promise.withResolvers<SessionPreviewStatusResponse>();
    requestSessionPreviewStatus.mockReturnValueOnce(pending.promise);
    const mounted = await renderPreload(runtime);
    try {
      await mounted.render({
        ...reportedPreview,
        connection: { ...remoteConnection, status: 'closed' },
      });
      await act(async () => {
        pending.resolve({
          type: 'session/preview-status_response',
          sessionId: session.id,
          success: true,
          connection: remoteConnection,
        });
      });
      expect(document.querySelector('[data-lody-preview-preload]')).toBeNull();
      await mounted.render(reportedPreview);
      const frame = document.querySelector('[data-lody-preview-preload] iframe');
      expect(frame?.isConnected).toBe(true);
      await mounted.render({
        ...reportedPreview,
        connection: { ...remoteConnection, status: 'closed' },
      });
      expect(frame?.isConnected).toBe(false);
    } finally {
      mounted.restore();
    }
  });

  it.each(['local-platform', 'local-machine', 'failed-status', 'replaced-endpoint'] as const)(
    'does not load a remote page for %s',
    async (condition) => {
      const { runtime, requestSessionPreviewStatus } = createRuntime({
        preview: reportedPreview,
        plane: 'local',
      });
      if (condition === 'local-machine') window.__LODY_ELECTRON__ = true;
      if (condition === 'failed-status')
        requestSessionPreviewStatus.mockRejectedValueOnce(new Error('offline'));
      if (condition === 'replaced-endpoint')
        requestSessionPreviewStatus.mockResolvedValueOnce({
          type: 'session/preview-status_response',
          sessionId: session.id,
          success: true,
          connection: { ...remoteConnection, endpointId: 'replacement' },
        });
      const mounted = await renderPreload(runtime, condition !== 'local-platform');
      try {
        expect(document.querySelector('[data-lody-preview-preload]')).toBeNull();
      } finally {
        mounted.restore();
      }
    }
  );

  const renderPanel = async (
    runtime: WorkspaceRuntime,
    options?: {
      candidateNavigationRequestId?: number;
      panelSession?: SessionMeta;
      onCandidateNavigationRequestHandled?: (requestId: number) => void;
      protocolCapabilities?: Record<string, number>;
    }
  ) => {
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Browser User', email: 'browser@example.com' });
    store.set(runtimeAtom, runtime);
    if (options?.protocolCapabilities) {
      const targetSession = options.panelSession ?? session;
      store.set(machineMetaCacheAtom, {
        [getMachineRoomId(targetSession.machineId)]: {
          id: targetSession.machineId,
          name: 'Dev Mac',
          cliVersion: '9.9.9',
          os: 'darwin',
          sessions: [],
          protocolCapabilities: options.protocolCapabilities,
        },
      });
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(
          Provider,
          { store },
          createElement(SessionBrowserPanel, {
            session: options?.panelSession ?? session,
            candidateNavigationRequestId: options?.candidateNavigationRequestId,
            onCandidateNavigationRequestHandled: options?.onCandidateNavigationRequestHandled,
          })
        )
      );
      await flushMicrotasks();
    });
    return container;
  };

  const enterAddress = async (host: HTMLElement, value: string) => {
    const input = host.querySelector('input[aria-label="Address"]') as HTMLInputElement | null;
    if (!input) throw new Error('Expected Browser address input');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input
        .closest('form')
        ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
  };

  const clickButton = async (host: ParentNode, label: string) => {
    const button = host.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement | null;
    if (!button) throw new Error(`Expected button: ${label}`);
    await act(async () => {
      button.click();
      await flushMicrotasks();
    });
  };

  const clickRestore = async (host: ParentNode) => {
    const button = [...host.querySelectorAll('button')].find(
      (node) => node.textContent === 'Restore preview'
    );
    if (!button) throw new Error('Expected restore action');
    await act(async () => {
      button.click();
      await flushMicrotasks();
    });
  };

  const nextStatus = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
  };

  it.each([
    { publicUrl: 'https://app.example.test/?__lody_preview_token=synthetic' },
    {
      publicUrl:
        'https://user:secret@browser-preview.trycloudflare.com/?__lody_preview_token=synthetic',
    },
    { publicUrl: 'http://browser-preview.trycloudflare.com/?__lody_preview_token=synthetic' },
    { target: { ...localTarget, port: 9000 } },
  ])(
    'rejects an untrusted encrypted preview endpoint before loading page bytes: %j',
    async (replacement) => {
      const test = createRuntime({ connection: { ...remoteConnection, ...replacement } });
      Object.assign(test.runtime, { contentMode: 'e2ee' });
      const rendered = await renderPanel(test.runtime);
      await enterAddress(rendered, 'http://127.0.0.1:5173/dashboard?mode=dev');
      expect(rendered.querySelector('[data-testid="managed-preview"]')).toBeNull();
      expect(rendered.textContent).toContain('Remote preview returned no trusted viewer URL.');
    }
  );
  it('explains the plaintext tunnel boundary for an encrypted remote preview without a local agent', async () => {
    const test = createRuntime();
    Object.assign(test.runtime, { contentMode: 'e2ee' });
    const rendered = await renderPanel(test.runtime);
    expect(rendered.textContent).toContain(
      'Page content passes through the tunnel service as plaintext'
    );
    await enterAddress(rendered, 'http://127.0.0.1:5173/dashboard?mode=dev');
    expect(rendered.querySelector('[data-testid="managed-preview"]')).not.toBeNull();
  });
  it('keeps the persisted target but never loads its old URL when status cannot be verified', async () => {
    const testRuntime = createRuntime({ preview: { connection: remoteConnection } });
    testRuntime.requestSessionPreviewStatus.mockRejectedValue(
      new Error('Session machine is unreachable')
    );
    const rendered = await renderPanel(testRuntime.runtime);
    expect(rendered.querySelector('[data-testid="managed-preview"]')).toBeNull();
    expect(rendered.textContent).toContain('Session machine is unreachable');
    expect((rendered.querySelector('input') as HTMLInputElement).value).toBe(
      'http://127.0.0.1:5173/dashboard?mode=dev'
    );
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();
  });

  it('expires visibly and restores the exact page with a new share capability', async () => {
    vi.useFakeTimers();
    const replacement = {
      ...remoteConnection,
      endpointId: 'restored',
      publicUrl: 'https://restored.trycloudflare.com/?__lody_preview_token=new-token',
    };
    const testRuntime = createRuntime({
      preview: { connection: remoteConnection },
      connection: replacement,
    });
    const rendered = await renderPanel(testRuntime.runtime);
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();
    expect(
      rendered.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe(
      'https://browser-preview.trycloudflare.com/dashboard?mode=dev&__lody_preview_token=remote-token'
    );
    testRuntime.observeConnection({
      ...remoteConnection,
      status: 'closed',
      closedReason: 'idle_timeout',
      publicUrl: undefined,
    });
    await nextStatus();
    expect(rendered.querySelector('[data-testid="managed-preview"]')).toBeNull();
    expect(rendered.textContent).toContain('Preview link expired');
    expect((rendered.querySelector('input') as HTMLInputElement).value).toBe(
      'http://127.0.0.1:5173/dashboard?mode=dev'
    );
    await clickRestore(rendered);
    expect(testRuntime.requestSessionPreviewCreate).toHaveBeenLastCalledWith(
      session.machineId,
      session.id,
      'user-1',
      localTarget,
      expect.objectContaining({ target: localTarget }),
      { restart: true }
    );
    expect(
      rendered.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe('https://restored.trycloudflare.com/dashboard?mode=dev&__lody_preview_token=new-token');
  });

  it('renews only the foreground remote endpoint and rechecks without renewal on return', async () => {
    vi.useFakeTimers();
    const testRuntime = createRuntime({ preview: { connection: remoteConnection } });
    const rendered = await renderPanel(testRuntime.runtime);
    await nextStatus();
    expect(testRuntime.requestSessionPreviewStatus).toHaveBeenLastCalledWith(
      session.machineId,
      session.id,
      'user-1',
      { renewEndpointId: remoteConnection.endpointId }
    );
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    testRuntime.requestSessionPreviewStatus.mockClear();
    testRuntime.observeConnection({
      ...remoteConnection,
      status: 'closed',
      closedReason: 'idle_timeout',
      publicUrl: undefined,
    });
    await nextStatus();
    expect(testRuntime.requestSessionPreviewStatus).not.toHaveBeenCalled();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await flushMicrotasks();
    });
    expect(testRuntime.requestSessionPreviewStatus).toHaveBeenLastCalledWith(
      session.machineId,
      session.id,
      'user-1',
      { renewEndpointId: undefined }
    );
    expect(rendered.querySelector('[data-testid="managed-preview"]')).toBeNull();
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();
  });

  it('keeps local viewing intact without renewing expired remote sharing', async () => {
    vi.useFakeTimers();
    window.__LODY_ELECTRON__ = true;
    const testRuntime = createRuntime({
      plane: 'local',
      preview: { connection: remoteConnection },
    });
    const rendered = await renderPanel(testRuntime.runtime);
    testRuntime.observeConnection({
      ...remoteConnection,
      status: 'closed',
      closedReason: 'idle_timeout',
      publicUrl: undefined,
    });
    await nextStatus();
    expect(testRuntime.requestSessionPreviewStatus).toHaveBeenLastCalledWith(
      session.machineId,
      session.id,
      'user-1',
      { renewEndpointId: undefined }
    );
    expect(
      rendered.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe(localEndpoint.viewerUrl);
    expect(testRuntime.requestSessionPreviewEndpointRelease).not.toHaveBeenCalled();
  });

  it('ignores a stale status response after an explicit restore', async () => {
    vi.useFakeTimers();
    const expired: PreviewConnection = {
      ...remoteConnection,
      status: 'closed',
      closedReason: 'idle_timeout',
      publicUrl: undefined,
    };
    const testRuntime = createRuntime({ preview: { connection: expired } });
    const rendered = await renderPanel(testRuntime.runtime);
    let resolveStatus!: (response: SessionPreviewStatusResponse) => void;
    testRuntime.requestSessionPreviewStatus.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStatus = resolve;
        })
    );
    await nextStatus();
    await clickRestore(rendered);
    await act(async () => {
      resolveStatus({
        type: 'session/preview-status_response',
        sessionId: session.id,
        success: true,
        connection: expired,
      });
      await flushMicrotasks();
    });
    expect(rendered.querySelector('[data-testid="managed-preview"]')).not.toBeNull();
  });

  it('shows restore failure without losing the requested page or retrying automatically', async () => {
    vi.useFakeTimers();
    const testRuntime = createRuntime({
      preview: {
        connection: {
          ...remoteConnection,
          status: 'closed',
          closedReason: 'idle_timeout',
          publicUrl: undefined,
        },
      },
      createPreview: async () => {
        throw new Error('Development server is not listening on port 5173');
      },
    });
    const rendered = await renderPanel(testRuntime.runtime);
    await clickRestore(rendered);
    expect(rendered.textContent).toContain('Development server is not listening on port 5173');
    expect(rendered.querySelector('[data-testid="managed-preview"]')).toBeNull();
    expect((rendered.querySelector('input') as HTMLInputElement).value).toBe(
      'http://127.0.0.1:5173/dashboard?mode=dev'
    );
    await nextStatus();
    expect(testRuntime.requestSessionPreviewCreate).toHaveBeenCalledTimes(1);
  });

  it('opens public URLs without sending them to the session runtime', async () => {
    const testRuntime = createRuntime();
    const rendered = await renderPanel(testRuntime.runtime);

    await enterAddress(rendered, 'example.com/docs');

    const surface = rendered.querySelector('[data-testid="public-browser"]');
    expect(surface?.getAttribute('data-url')).toBe('https://example.com/docs');
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();
    expect(testRuntime.requestSessionPreviewEndpointAcquire).not.toHaveBeenCalled();
    const annotationButton = rendered.querySelector(
      'button[aria-label="Annotation is available only for local and private-network pages"]'
    ) as HTMLButtonElement | null;
    expect(annotationButton?.disabled).toBe(true);
  });

  it('does not turn an observed public URL into a new navigation request', async () => {
    const testRuntime = createRuntime();
    const rendered = await renderPanel(testRuntime.runtime);

    await enterAddress(rendered, 'example.com/docs');

    const firstProps = publicBrowserSurfaceRender.mock.calls.at(-1)?.[0] as {
      navigationRequest: { id: number; url: string } | null;
      onStateChange: (state: ElectronPublicBrowserState) => void;
    };
    expect(firstProps.navigationRequest).toEqual({ id: 1, url: 'https://example.com/docs' });

    await act(async () => {
      firstProps.onStateChange({
        browserId: 'session-browser-session-browser-controller',
        phase: 'ready',
        url: 'https://example.com/redirected',
        canGoBack: true,
        canGoForward: false,
      });
      await flushMicrotasks();
    });

    const latestProps = publicBrowserSurfaceRender.mock.calls.at(-1)?.[0] as typeof firstProps;
    expect(latestProps.navigationRequest).toBe(firstProps.navigationRequest);
    expect(latestProps.navigationRequest).toEqual({ id: 1, url: 'https://example.com/docs' });
    expect((rendered.querySelector('input[aria-label="Address"]') as HTMLInputElement).value).toBe(
      'https://example.com/redirected'
    );
  });

  it('reattaches a public browser without navigating again after remount', async () => {
    const testRuntime = createRuntime();
    const rendered = await renderPanel(testRuntime.runtime);

    await enterAddress(rendered, 'example.com/docs');
    expect(
      rendered
        .querySelector('[data-testid="public-browser"]')
        ?.getAttribute('data-navigation-request-id')
    ).toBe('1');

    await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;

    const resumed = await renderPanel(testRuntime.runtime);

    expect(
      resumed
        .querySelector('[data-testid="public-browser"]')
        ?.getAttribute('data-navigation-request-id')
    ).toBe('restore');
  });

  it('isolates browser state when the mounted panel switches sessions in place', async () => {
    const testRuntime = createRuntime();
    const store = createStore();
    store.set(userAtom, { id: 'user-1', name: 'Browser User', email: 'browser@example.com' });
    store.set(runtimeAtom, testRuntime.runtime);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const renderSession = async (nextSession: SessionMeta) => {
      await act(async () => {
        root?.render(
          createElement(
            Provider,
            { store },
            createElement(SessionBrowserPanel, { session: nextSession })
          )
        );
        await flushMicrotasks();
      });
    };

    await renderSession(session);
    await enterAddress(container, 'example.com/docs');
    expect(container.querySelector('[data-testid="public-browser"]')).not.toBeNull();

    publicBrowserSurfaceRender.mockClear();
    await renderSession(secondSession);

    expect(publicBrowserSurfaceRender).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="public-browser"]')).toBeNull();
    expect((container.querySelector('input[aria-label="Address"]') as HTMLInputElement).value).toBe(
      ''
    );

    await act(async () => root?.unmount());
    root = createRoot(container);
    await renderSession(secondSession);

    expect(container.querySelector('[data-testid="public-browser"]')).toBeNull();
    expect((container.querySelector('input[aria-label="Address"]') as HTMLInputElement).value).toBe(
      ''
    );
  });

  it('treats Enter as exact-target authorization with no confirmation dialog', async () => {
    const testRuntime = createRuntime({ plane: 'cloud' });
    const rendered = await renderPanel(testRuntime.runtime);

    await enterAddress(rendered, '127.0.0.1:5173/dashboard?mode=dev');

    expect(testRuntime.requestSessionPreviewEndpointAcquire).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    expect(testRuntime.requestSessionPreviewCreate).toHaveBeenCalledWith(
      session.machineId,
      session.id,
      'user-1',
      localTarget,
      expect.objectContaining({
        source: 'browser_address',
        targetClass: 'loopback',
        target: localTarget,
        confirmedByUserId: 'user-1',
      }),
      expect.objectContaining({ restart: undefined })
    );
    expect(rendered.querySelector('[data-testid="managed-preview"]')).not.toBeNull();
  });

  it('refuses a private-LAN destination requested by the page, but not one the user types', async () => {
    const testRuntime = createRuntime({ plane: 'cloud' });
    const rendered = await renderPanel(testRuntime.runtime);
    lastManagedNavigationRequest = null;

    await enterAddress(rendered, '127.0.0.1:5173');
    expect(lastManagedNavigationRequest).not.toBeNull();
    publicBrowserSurfaceRender.mockClear();

    // The page inside the preview is served by the agent machine, so this request is
    // agent-authored. A LAN address would otherwise open silently on the USER's network.
    await act(async () => {
      lastManagedNavigationRequest?.('http://192.168.1.10:3000/admin');
      await flushMicrotasks();
    });

    expect(document.body.textContent).toContain('The page asked to open a private network');
    expect(publicBrowserSurfaceRender).not.toHaveBeenCalled();
    expect(rendered.querySelector('[data-testid="public-browser"]')).toBeNull();

    // A public destination from the same source is an ordinary external link.
    await act(async () => {
      lastManagedNavigationRequest?.('https://example.com/docs');
      await flushMicrotasks();
    });
    expect(rendered.querySelector('[data-testid="public-browser"]')?.getAttribute('data-url')).toBe(
      'https://example.com/docs'
    );

    // The person typing the same LAN address is still allowed.
    await enterAddress(rendered, '192.168.1.10:3000/admin');
    expect(rendered.querySelector('[data-testid="public-browser"]')?.getAttribute('data-url')).toBe(
      'http://192.168.1.10:3000/admin'
    );
  });

  it('joins initial live status before opening a prepared candidate', async () => {
    const pending = Promise.withResolvers<SessionPreviewStatusResponse>();
    const testRuntime = createRuntime({
      preview: reportedPreview,
      createPreview: async () => ({
        type: 'session/preview-create_response',
        sessionId: session.id,
        success: false,
        error: 'tunnel_not_configured',
        message: 'Unexpected create',
      }),
    });
    testRuntime.requestSessionPreviewStatus.mockReturnValue(pending.promise);
    const rendered = await renderPanel(testRuntime.runtime, { candidateNavigationRequestId: 1 });
    expect(rendered.querySelector('[data-testid="managed-preview"]')).toBeNull();
    await act(async () => {
      pending.resolve({
        type: 'session/preview-status_response',
        sessionId: session.id,
        success: true,
        connection: remoteConnection,
      });
    });
    expect(
      rendered.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe(
      'https://browser-preview.trycloudflare.com/dashboard?mode=dev&__lody_preview_token=remote-token'
    );
    expect(rendered.textContent).not.toContain('Unexpected create');
  });

  it('keeps a composer bar request pending until a reported candidate reaches the session doc', async () => {
    const onCandidateNavigationRequestHandled = vi.fn();
    const catchingUp = createCatchingUpSessionStore(session.id);
    const testRuntime = createRuntime({ plane: 'cloud', sessionStore: catchingUp.store });
    const rendered = await renderPanel(testRuntime.runtime, {
      candidateNavigationRequestId: 1,
      onCandidateNavigationRequestHandled,
      // Meta says a candidate exists; its target has not synced yet.
      panelSession: { ...session, previewCandidate: { status: 'available', updatedAt: 1 } },
    });

    expect(onCandidateNavigationRequestHandled).not.toHaveBeenCalled();
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();

    await act(async () => {
      catchingUp.deliverPreview({
        candidate: {
          status: 'available',
          candidateId: 'candidate-late',
          target: localTarget,
          updatedAt: 2,
        },
      });
      await flushMicrotasks();
    });

    expect(onCandidateNavigationRequestHandled).toHaveBeenCalledWith(1);
    expect(testRuntime.requestSessionPreviewCreate).toHaveBeenCalledOnce();
    expect(rendered.querySelector('[data-testid="managed-preview"]')).not.toBeNull();
  });

  it('stops waiting for a candidate once the session doc has caught up without one', async () => {
    const onCandidateNavigationRequestHandled = vi.fn();
    const catchingUp = createCatchingUpSessionStore(session.id);
    const testRuntime = createRuntime({ plane: 'cloud', sessionStore: catchingUp.store });
    await renderPanel(testRuntime.runtime, {
      candidateNavigationRequestId: 1,
      onCandidateNavigationRequestHandled,
      panelSession: { ...session, previewCandidate: { status: 'available', updatedAt: 1 } },
    });

    expect(onCandidateNavigationRequestHandled).not.toHaveBeenCalled();

    await act(async () => {
      catchingUp.finishSync();
      await flushMicrotasks();
    });

    expect(onCandidateNavigationRequestHandled).toHaveBeenCalledWith(1);
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();
  });

  it('keeps a local session endpoint alive across panel unmount and resumes it on remount', async () => {
    window.__LODY_ELECTRON__ = true;
    const testRuntime = createRuntime({ plane: 'local' });
    const rendered = await renderPanel(testRuntime.runtime);

    await enterAddress(rendered, '127.0.0.1:5173/dashboard?mode=dev');
    await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;

    expect(testRuntime.requestSessionPreviewEndpointRelease).not.toHaveBeenCalled();

    const resumed = await renderPanel(testRuntime.runtime);

    expect(testRuntime.requestSessionPreviewEndpointAcquire).toHaveBeenCalledTimes(2);
    expect(testRuntime.requestSessionPreviewEndpointRelease).not.toHaveBeenCalled();
    expect(
      resumed.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe(localEndpoint.viewerUrl);
  });

  it('creates a share tunnel for a local preview without replacing its local viewer', async () => {
    window.__LODY_ELECTRON__ = true;
    const testRuntime = createRuntime({ plane: 'local' });
    const rendered = await renderPanel(testRuntime.runtime);
    await enterAddress(rendered, '127.0.0.1:5173/dashboard?mode=dev');
    expect(testRuntime.requestSessionPreviewEndpointAcquire).toHaveBeenCalledWith(
      session.machineId,
      session.id,
      'user-1',
      localTarget
    );
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();
    const localViewer = rendered.querySelector('[data-testid="managed-preview"]');
    expect(localViewer?.getAttribute('data-viewer-url')).toBe(localEndpoint.viewerUrl);

    await clickButton(rendered, 'Share preview');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();

    expect(testRuntime.requestSessionPreviewCreate).toHaveBeenCalledWith(
      session.machineId,
      session.id,
      'user-1',
      localTarget,
      expect.objectContaining({ source: 'share_action', target: localTarget }),
      expect.objectContaining({ restart: undefined })
    );
    expect(rendered.querySelector('[data-testid="managed-preview"]')).toBe(localViewer);
    expect(localViewer?.getAttribute('data-viewer-url')).toBe(localEndpoint.viewerUrl);
  });

  it('reuses a cached unexpired preview link immediately on reopen with a background check and zero machine-resolution stall', async () => {
    const statusPending = Promise.withResolvers<SessionPreviewStatusResponse>();
    const testRuntime = createRuntime({ plane: 'cloud' });
    const rendered = await renderPanel(testRuntime.runtime);

    // 1. Initial load creates and caches the preview link + navigates to /settings
    await enterAddress(rendered, '127.0.0.1:5173/settings');
    expect(testRuntime.requestSessionPreviewCreate).toHaveBeenCalledTimes(1);
    expect(rendered.querySelector('[data-testid="managed-preview"]')).not.toBeNull();

    // 2. Unmount (simulate switching to another conversation)
    await act(async () => root?.unmount());
    root = undefined;
    container?.remove();
    container = undefined;

    // 3. Reopen while status check is slow/pending
    testRuntime.requestSessionPreviewCreate.mockClear();
    testRuntime.requestSessionPreviewStatus.mockReturnValue(statusPending.promise);
    const reopened = await renderPanel(testRuntime.runtime, { candidateNavigationRequestId: 1 });

    // Preview is visible immediately from cache; never stalled on machine resolution or creating a new link
    expect(
      reopened.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe('https://browser-preview.trycloudflare.com/settings?__lody_preview_token=remote-token');
    expect(reopened.textContent).not.toContain('Resolving the session machine');
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();

    // Right side of address bar shows background check indicator while page stays visible
    const statusButton = reopened.querySelector('button[aria-label*="Checking preview link"]');
    expect(statusButton).not.toBeNull();

    // Clicking copy link copies the cached URL immediately without waiting for any remote RPC
    vi.mocked(writeTextToClipboard).mockClear();
    await clickButton(reopened, 'Copy share URL');
    expect(writeTextToClipboard).toHaveBeenCalledWith(
      'https://browser-preview.trycloudflare.com/settings?__lody_preview_token=remote-token'
    );
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();

    // Completing the background check clears the checking state cleanly
    await act(async () => {
      statusPending.resolve({
        type: 'session/preview-status_response',
        sessionId: session.id,
        success: true,
        connection: remoteConnection,
      });
      await flushMicrotasks();
    });
    expect(reopened.querySelector('button[aria-label*="Checking preview link"]')).toBeNull();
    expect(reopened.querySelector('[data-testid="managed-preview"]')).not.toBeNull();
  });

  it('shows a regenerate button when background check confirms link unavailable and returns to the last browsed page on click', async () => {
    const regeneratedConnection: PreviewConnection = {
      ...remoteConnection,
      endpointId: 'endpoint-browser-regenerated',
      publicUrl: 'https://fresh-preview.trycloudflare.com/?__lody_preview_token=fresh-token',
      updatedAt: 2,
    };
    const testRuntime = createRuntime({
      plane: 'cloud',
      connection: regeneratedConnection,
    });
    rememberSessionBrowserResumeState(session.id, {
      currentAddress: parseBrowserAddress('http://127.0.0.1:5173/settings'),
      machinePlane: 'cloud',
    });
    rememberSessionRemotePreview(session.id, remoteConnection, Date.now() + 60_000);

    testRuntime.requestSessionPreviewStatus.mockResolvedValue({
      type: 'session/preview-status_response',
      sessionId: session.id,
      success: true,
      connection: { ...remoteConnection, status: 'closed' },
    });

    const rendered = await renderPanel(testRuntime.runtime);

    // Must NOT auto-regenerate; shows regenerate icon on right of address bar
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();
    const regenButton = rendered.querySelector<HTMLButtonElement>(
      '[data-testid="preview-regenerate-button"]'
    );
    expect(regenButton).not.toBeNull();
    expect(regenButton?.getAttribute('aria-label')).toBe('Regenerate preview link');

    // Clicking regenerate creates a new link and navigates back to /settings
    await act(async () => {
      regenButton?.click();
      await flushMicrotasks();
    });
    expect(testRuntime.requestSessionPreviewCreate).toHaveBeenCalledTimes(1);
    expect(
      rendered.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe('https://fresh-preview.trycloudflare.com/settings?__lody_preview_token=fresh-token');
  });

  it('shows regenerate action without auto-rebuilding when a cached preview link is already expired', async () => {
    const regeneratedConnection: PreviewConnection = {
      ...remoteConnection,
      endpointId: 'endpoint-browser-after-expiry',
      publicUrl: 'https://renewed-preview.trycloudflare.com/?__lody_preview_token=renewed-token',
      updatedAt: 3,
    };
    const testRuntime = createRuntime({
      plane: 'cloud',
      connection: regeneratedConnection,
    });
    rememberSessionBrowserResumeState(session.id, {
      currentAddress: parseBrowserAddress('http://127.0.0.1:5173/settings'),
      machinePlane: 'cloud',
    });
    // Explicitly expired in the past
    rememberSessionRemotePreview(session.id, remoteConnection, Date.now() - 1_000);

    const rendered = await renderPanel(testRuntime.runtime);

    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();
    expect(rendered.querySelector('[data-testid="managed-preview"]')).toBeNull();
    const regenButton = rendered.querySelector<HTMLButtonElement>(
      '[data-testid="preview-regenerate-button"]'
    );
    expect(regenButton).not.toBeNull();

    await act(async () => {
      regenButton?.click();
      await flushMicrotasks();
    });
    expect(testRuntime.requestSessionPreviewCreate).toHaveBeenCalledTimes(1);
    expect(
      rendered.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe('https://renewed-preview.trycloudflare.com/settings?__lody_preview_token=renewed-token');
  });

  it('keeps the cached preview visible and reports unconfirmed status when background check times out', async () => {
    const testRuntime = createRuntime({ plane: 'cloud' });
    rememberSessionBrowserResumeState(session.id, {
      currentAddress: parseBrowserAddress('http://127.0.0.1:5173/dashboard?mode=dev'),
      machinePlane: 'cloud',
    });
    rememberSessionRemotePreview(session.id, remoteConnection, Date.now() + 60_000);
    testRuntime.requestSessionPreviewStatus.mockResolvedValue({
      type: 'session/preview-status_response',
      sessionId: session.id,
      success: false,
      error: 'timeout',
      message: 'Request timed out',
    });

    const rendered = await renderPanel(testRuntime.runtime);

    // Current preview stays visible even though background check timed out
    expect(
      rendered.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe(
      'https://browser-preview.trycloudflare.com/dashboard?mode=dev&__lody_preview_token=remote-token'
    );
    expect(
      rendered.querySelector('button[aria-label*="Unable to confirm connection right now"]')
    ).not.toBeNull();
    expect(rendered.querySelector('[data-testid="preview-regenerate-button"]')).toBeNull();
  });

  it('caches the preloaded preview link so opening Preview immediately reuses it', async () => {
    const statusPending = Promise.withResolvers<SessionPreviewStatusResponse>();
    const testRuntime = createRuntime({
      plane: 'cloud',
      preview: reportedPreview,
    });
    testRuntime.requestSessionPreviewStatus.mockResolvedValueOnce({
      type: 'session/preview-status_response',
      sessionId: session.id,
      success: true,
      connection: remoteConnection,
      expiresAt: Date.now() + 60_000,
    });

    const store = createStore();
    store.set(runtimeAtom, testRuntime.runtime);
    store.set(userAtom, { id: 'user-1', name: 'Preview User', email: 'preview@example.com' });
    const preloadContainer = document.createElement('div');
    document.body.appendChild(preloadContainer);
    const preloadRoot = createRoot(preloadContainer);
    await act(async () => {
      preloadRoot.render(
        createElement(
          PlatformContext.Provider,
          { value: TEST_CLOUD_PLATFORM },
          createElement(Provider, { store }, createElement(SessionPreviewPreload, { session }))
        )
      );
      await flushMicrotasks();
    });
    await act(async () => preloadRoot.unmount());
    preloadContainer.remove();

    // Now opening the browser panel while status check is slow should open immediately from cached preload link
    testRuntime.requestSessionPreviewStatus.mockReturnValue(statusPending.promise);
    const rendered = await renderPanel(testRuntime.runtime, { candidateNavigationRequestId: 1 });
    expect(
      rendered.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe(
      'https://browser-preview.trycloudflare.com/dashboard?mode=dev&__lody_preview_token=remote-token'
    );
    expect(testRuntime.requestSessionPreviewCreate).not.toHaveBeenCalled();
  });

  it('offers split disconnect options when machine supports previewStopProcess and keeps primary click safe', async () => {
    const testRuntime = createRuntime({
      plane: 'cloud',
      preview: { connection: remoteConnection },
    });
    rememberSessionBrowserResumeState(session.id, {
      currentAddress: parseBrowserAddress('http://127.0.0.1:5173/dashboard?mode=dev'),
      machinePlane: 'cloud',
    });
    rememberSessionRemotePreview(session.id, remoteConnection, Date.now() + 60_000);

    const rendered = await renderPanel(testRuntime.runtime, {
      protocolCapabilities: { previewStopProcess: 1 },
    });

    const primaryBtn = rendered.querySelector<HTMLButtonElement>(
      '[data-testid="browser-disconnect-button"]'
    );
    const menuTrigger = rendered.querySelector<HTMLButtonElement>(
      '[data-testid="browser-disconnect-button-menu"]'
    );
    expect(primaryBtn).not.toBeNull();
    expect(menuTrigger).not.toBeNull();

    await act(async () => {
      primaryBtn?.click();
      await flushMicrotasks();
    });
    expect(testRuntime.requestSessionPreviewRevoke).toHaveBeenCalledWith(
      session.machineId,
      session.id,
      'user-1',
      { reason: 'user_revoked' }
    );
  });

  it('sends stopProcess: true when selecting Close preview and stop server from the disconnect menu', async () => {
    const testRuntime = createRuntime({
      plane: 'cloud',
      preview: { connection: remoteConnection },
    });
    rememberSessionBrowserResumeState(session.id, {
      currentAddress: parseBrowserAddress('http://127.0.0.1:5173/dashboard?mode=dev'),
      machinePlane: 'cloud',
    });
    rememberSessionRemotePreview(session.id, remoteConnection, Date.now() + 60_000);

    const rendered = await renderPanel(testRuntime.runtime, {
      protocolCapabilities: { previewStopProcess: 1 },
    });

    const menuTrigger = rendered.querySelector<HTMLButtonElement>(
      '[data-testid="browser-disconnect-button-menu"]'
    );
    expect(menuTrigger).not.toBeNull();
    await act(async () => {
      menuTrigger?.click();
      await flushMicrotasks();
    });

    const stopServerItem = [...document.querySelectorAll('[role="menuitem"]')].find((node) =>
      node.textContent?.includes('Close preview and stop server')
    ) as HTMLElement | undefined;
    expect(stopServerItem).toBeDefined();

    await act(async () => {
      stopServerItem?.click();
      await flushMicrotasks();
    });
    expect(testRuntime.requestSessionPreviewRevoke).toHaveBeenCalledWith(
      session.machineId,
      session.id,
      'user-1',
      { reason: 'user_revoked', stopProcess: true }
    );
  });

  it('hides the disconnect dropdown menu when the machine lacks previewStopProcess capability', async () => {
    const testRuntime = createRuntime({
      plane: 'cloud',
      preview: { connection: remoteConnection },
    });
    rememberSessionBrowserResumeState(session.id, {
      currentAddress: parseBrowserAddress('http://127.0.0.1:5173/dashboard?mode=dev'),
      machinePlane: 'cloud',
    });
    rememberSessionRemotePreview(session.id, remoteConnection, Date.now() + 60_000);

    const rendered = await renderPanel(testRuntime.runtime, {
      protocolCapabilities: {},
    });

    expect(rendered.querySelector('[data-testid="browser-disconnect-button"]')).not.toBeNull();
    expect(rendered.querySelector('[data-testid="browser-disconnect-button-menu"]')).toBeNull();
  });

  it('allows a team member who did not initiate the session to view and restore a remote preview', async () => {
    const expiredConnection: PreviewConnection = {
      ...remoteConnection,
      status: 'closed',
      closedReason: 'idle_timeout',
      publicUrl: undefined,
    };
    const testRuntime = createRuntime({
      plane: 'cloud',
      preview: { connection: expiredConnection },
    });
    const store = createStore();
    store.set(userAtom, { id: 'teammate-2', name: 'Teammate', email: 'teammate@example.com' });
    store.set(runtimeAtom, testRuntime.runtime);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Provider store={store}>
          <SessionBrowserPanel session={session} />
        </Provider>
      );
      await flushMicrotasks();
    });

    expect(container.textContent).not.toContain('Only the session owner can restore this preview.');
    const restoreButton = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Restore preview')
    ) as HTMLButtonElement | undefined;
    expect(restoreButton).toBeDefined();
    expect(restoreButton?.disabled).toBe(false);

    await act(async () => {
      restoreButton?.click();
      await flushMicrotasks();
    });

    expect(testRuntime.requestSessionPreviewCreate).toHaveBeenCalledWith(
      session.machineId,
      session.id,
      'teammate-2',
      expect.objectContaining({ host: '127.0.0.1', port: 5173 }),
      expect.objectContaining({ confirmedByUserId: 'teammate-2' }),
      { restart: true }
    );
    expect(container.querySelector('[data-testid="managed-preview"]')).not.toBeNull();
  });

  it('keeps preview recovery disabled for an encrypted workspace read-only guest', async () => {
    const expiredConnection: PreviewConnection = {
      ...remoteConnection,
      status: 'closed',
      closedReason: 'idle_timeout',
      publicUrl: undefined,
    };
    const testRuntime = createRuntime({
      plane: 'cloud',
      preview: { connection: expiredConnection },
    });
    Object.assign(testRuntime.runtime, {
      contentMode: 'e2ee',
      protectedCodeCollabRole: { get: () => 'read' as const, subscribe: () => () => {} },
    });
    const store = createStore();
    store.set(userAtom, { id: 'guest-1', name: 'Guest', email: 'guest@example.com' });
    store.set(runtimeAtom, testRuntime.runtime);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <Provider store={store}>
          <SessionBrowserPanel session={session} />
        </Provider>
      );
      await flushMicrotasks();
    });

    const restoreButton = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('Restore preview')
    ) as HTMLButtonElement | undefined;
    expect(restoreButton?.disabled).toBe(true);
    expect(container.textContent).toContain('cannot create, renew or revoke remote previews');
  });

  it('keeps background browser sessions in stable DOM order across conversation switches until TTL or explicit close', () => {
    const ttlMs = 10 * 60 * 1000;
    const makeSession = (id: string) => ({ id: id as SessionId });
    let entries = reconcileBackgroundBrowserSessions([], makeSession('s1'), {
      now: 1_000,
      maxEntries: 3,
      ttlMs,
    });
    entries = reconcileBackgroundBrowserSessions(entries, null, {
      now: 2_000,
      maxEntries: 3,
      ttlMs,
    });
    expect(entries).toEqual([{ session: { id: 's1' }, parkedAt: 2_000, lastActiveAt: 1_000 }]);
    expect(nextBackgroundBrowserExpiryDelay(entries, { now: 2_500, ttlMs })).toBe(ttlMs - 500);

    entries = reconcileBackgroundBrowserSessions(entries, makeSession('s2'), {
      now: 3_000,
      maxEntries: 3,
      ttlMs,
    });
    expect(entries.map((entry) => entry.session.id)).toEqual(['s1', 's2']);

    entries = reconcileBackgroundBrowserSessions(entries, makeSession('s1'), {
      now: 4_000,
      maxEntries: 3,
      ttlMs,
    });
    expect(entries.map((entry) => entry.session.id)).toEqual(['s1', 's2']);
    expect(entries[0]?.parkedAt).toBeNull();
    expect(entries[1]?.parkedAt).toBe(4_000);

    entries = reconcileBackgroundBrowserSessions(entries, makeSession('s3'), {
      now: 5_000,
      maxEntries: 3,
      ttlMs,
    });
    entries = reconcileBackgroundBrowserSessions(entries, makeSession('s4'), {
      now: 6_000,
      maxEntries: 3,
      ttlMs,
    });
    expect(entries.map((entry) => entry.session.id)).toEqual(['s1', 's3', 's4']);

    entries = removeBackgroundBrowserSession(entries, 's4' as SessionId);
    expect(entries.map((entry) => entry.session.id)).toEqual(['s1', 's3']);

    entries = reconcileBackgroundBrowserSessions(entries, null, {
      now: 6_000 + ttlMs,
      maxEntries: 3,
      ttlMs,
    });
    expect(entries).toEqual([]);
  });

  it('verifies and renews a live Quick Tunnel directly via /__lody_preview_health with zero status RPCs', async () => {
    vi.useFakeTimers();
    const cleanConnection: PreviewConnection = {
      ...remoteConnection,
      publicUrl: 'https://fast-preview.trycloudflare.com/',
    };
    const healthCalls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        healthCalls.push(url);
        return new Response(
          JSON.stringify({
            ok: true,
            endpointId: cleanConnection.endpointId,
            expiresAt: Date.now() + 3_600_000,
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        );
      })
    );
    const testRuntime = createRuntime({ preview: { connection: cleanConnection } });
    const rendered = await renderPanel(testRuntime.runtime);

    expect(testRuntime.requestSessionPreviewStatus).not.toHaveBeenCalled();
    expect(healthCalls).toEqual(['https://fast-preview.trycloudflare.com/__lody_preview_health']);
    expect(
      rendered.querySelector('[data-testid="managed-preview"]')?.getAttribute('data-viewer-url')
    ).toBe('https://fast-preview.trycloudflare.com/dashboard?mode=dev');

    await nextStatus();
    expect(testRuntime.requestSessionPreviewStatus).not.toHaveBeenCalled();
    expect(healthCalls).toEqual([
      'https://fast-preview.trycloudflare.com/__lody_preview_health',
      'https://fast-preview.trycloudflare.com/__lody_preview_health?renew=1',
    ]);
  });

  it('preloads an active preview directly via /__lody_preview_health without status RPC', async () => {
    const cleanConnection: PreviewConnection = {
      ...remoteConnection,
      publicUrl: 'https://preload-fast.trycloudflare.com/',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: true,
              endpointId: cleanConnection.endpointId,
              expiresAt: Date.now() + 3_600_000,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
      )
    );
    const { runtime, requestSessionPreviewStatus } = createRuntime({
      preview: { ...reportedPreview, connection: cleanConnection },
    });
    const mounted = await renderPreload(runtime);
    try {
      await mounted.render({ ...reportedPreview, connection: cleanConnection });
      expect(requestSessionPreviewStatus).not.toHaveBeenCalled();
      const frame = document.querySelector('[data-lody-preview-preload] iframe');
      expect(frame?.isConnected).toBe(true);
      expect(frame?.getAttribute('src')).toBe(
        'https://preload-fast.trycloudflare.com/dashboard?mode=dev'
      );
    } finally {
      mounted.restore();
    }
  });
});
