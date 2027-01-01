/** @vitest-environment jsdom */

/** @vitest-environment jsdom */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceId } from '@lody/shared';

const app = vi.hoisted(() => ({
  reloads: 0,
  relaunches: [] as unknown[],
  events: [] as Array<{ name: string; properties: Record<string, unknown> }>,
}));

vi.mock('../src/lib/clear-local-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/clear-local-cache')>()),
  reloadApp: () => {
    app.reloads += 1;
  },
}));

vi.mock('../src/lib/deferred-posthog', () => ({
  deferredPostHog: {
    capture: (name: string, properties: Record<string, unknown>) =>
      app.events.push({ name, properties }),
    captureException: () => {},
  },
}));

vi.mock('../src/components/preloaded-main-layout', () => ({
  PreloadedMainLayout: ({ children }: { children: ReactNode }) => children,
  preloadMainLayout: () => Promise.resolve(),
}));

// Keep the cloud route and its workspace scope live; isolate unrelated subscriptions.
vi.mock('../src/lib/app-platform', async (original) => ({
  ...(await original<typeof import('../src/lib/app-platform')>()),
  isLocalAppPlatform: () => false,
}));
vi.mock('../src/hooks/useStableSession', () => ({
  useStableSession: () => ({ hasLocalToken: true }),
}));
vi.mock('../src/hooks/useOrganization', () => ({
  useOrganization: () => ({ organizations: [{ slug: 'acme' }] }),
}));
vi.mock('../src/hooks/use-visible-machine-metas', () => ({
  useVisibleMachineMetas: () => ({ machines: new Map() }),
}));
vi.mock('../src/hooks/use-machine-online-status', () => ({ useOnlineMachineIds: () => new Set() }));
vi.mock('../src/hooks/use-lody-live-activity', () => ({ useLodyLiveActivity: () => {} }));
vi.mock('../src/components/workspace-sync-stuck-reporter', () => ({
  WorkspaceSyncStuckReporter: () => null,
}));
vi.mock('../src/components/settings/account-settings-preload', () => ({
  AccountSettingsPreload: () => <i data-testid="account-settings-preload" />,
}));
vi.mock('../src/hooks/use-billing-overview-preload', () => ({
  BillingOverviewPreload: () => null,
}));
vi.mock('../src/hooks/use-workspace-notifications', () => ({
  useWorkspaceNotificationMutation: () => () => {},
}));
vi.mock('../src/lib/push-notifications', () => ({ installPushPort: () => {} }));
vi.mock('@lody/platform/react', async (original) => ({
  ...(await original<typeof import('@lody/platform/react')>()),
  useCloudMutation: () => () => {},
  useCloudQuery: () => undefined,
}));
vi.mock('../src/components/authenticated-workspace-content', () => ({
  AuthenticatedWorkspaceContent: () => <article>Session detail</article>,
}));
import { Route as AuthRoute } from '../src/routes/$workspaceName/_auth';
import { userAtom } from '../src/atoms';
import 'fake-indexeddb/auto';
import { workspaceContentModeAtom } from '../src/atoms/workspace-content-mode';
import {
  docMetaCacheScopeAtom,
  docMetaSubscriptionAtom,
  triggerDocMetaRescanAtom,
} from '../src/atoms/doc-meta';
import {
  runtimeAtom,
  workspaceRuntimeInitFailureAtom,
  type WorkspaceRuntime,
} from '../src/atoms/runtime';
import { setWorkspaceContextAtom } from '../src/atoms/workspace-context';
import { BootShellProvider } from '../src/components/boot-shell';
import { BlockingWaitPlaceholder } from '../src/components/blocking-wait-placeholder';
import { RouteMessage } from '../src/components/route-message';
import {
  resetWorkspaceDataReadyForTests,
  resolveWorkspaceDataWaitKind,
  useRecordWorkspaceDataReady,
  WorkspaceDataWait,
} from '../src/components/workspace-data-wait';
import { StuckConnectionBannerContainer } from '../src/components/stuck-connection-banner';
import { browserOnlineAtom, lodyControlConnectionStateAtom } from '../src/atoms/control-connection';
import { authTokenAtom } from '../src/atoms/runtime';
import { STUCK_CONNECTION_HINT_DELAY_MS } from '../src/hooks/use-stuck-connection';
import { TestCloudPlatformProvider } from './test-platform';
import {
  describeBootRequestError,
  recordBootRequestResult,
  resetBootRequestFailuresForTests,
} from '../src/lib/boot-request-failures';
import { initI18n } from '../src/i18n';
import { resetAppActivityGapForTests } from '../src/lib/app-activity-gap';
import {
  markCacheClearPending,
  maybeClearLodyCacheOnBoot,
  readPendingLocalClearMode,
  resetBootClearMemoForTests,
} from '../src/lib/clear-local-cache';
import { WorkspaceRouteTargetProvider } from '../src/providers/workspace-route-target';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const RECOVERY_DELAY_MS = 20_000;
const runtime = {
  workspaceSlug: 'acme',
  workspaceId: 'ws-acme' as WorkspaceId,
} as WorkspaceRuntime;

let container: HTMLDivElement;
let root: Root;

function createWorkspaceStore({
  scan,
  initErrorType = 'InvalidStateError',
}: {
  scan: 'pending' | 'failed' | 'init-failed';
  initErrorType?: string;
}) {
  const store = createStore();
  store.set(setWorkspaceContextAtom, { slug: 'acme', workspaceId: runtime.workspaceId });
  if (scan === 'init-failed') {
    store.set(workspaceRuntimeInitFailureAtom, { workspaceSlug: 'acme', errorType: initErrorType });
    return store;
  }
  store.set(runtimeAtom, runtime);
  store.set(docMetaCacheScopeAtom, {
    runtime,
    workspaceId: runtime.workspaceId,
    workspaceSlug: 'acme',
    ready: false,
    ...(scan === 'failed' ? { scanFailure: { errorType: 'UnknownError' } } : {}),
  });
  return store;
}

function renderNode(store: ReturnType<typeof createStore>, node: ReactNode, slug: string | null) {
  act(() => {
    root.render(
      <Provider store={store}>
        <BootShellProvider path={slug ? `/${slug}/chat` : '/'}>
          {slug ? (
            <WorkspaceRouteTargetProvider slug={slug}>{node}</WorkspaceRouteTargetProvider>
          ) : (
            node
          )}
        </BootShellProvider>
      </Provider>
    );
  });
}

function render(store: ReturnType<typeof createStore>) {
  renderNode(
    store,
    <BlockingWaitPlaceholder
      gate="workspace_data"
      variant="content"
      title="Switching workspace"
      description="Finalizing workspace access and permissions."
      recoveryDelayMs={RECOVERY_DELAY_MS}
    />,
    'acme'
  );
}

const text = () => {
  const visible = container.cloneNode(true) as HTMLElement;
  visible.querySelectorAll('style').forEach((style) => style.remove());
  return visible.textContent ?? '';
};
const buttonLabels = () =>
  Array.from(container.querySelectorAll('button')).map((button) => button.textContent);
const click = (label: string) => {
  const button = Array.from(container.querySelectorAll('button')).find(
    (candidate) => candidate.textContent === label
  );
  if (!button) throw new Error(`No "${label}" button`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
};
const eventsNamed = (name: string) => app.events.filter((event) => event.name === name);

/** Make `name`'s delete fail, as on a storage backend that cannot open it. */
function failingDelete(name: string) {
  const deleteDatabase = indexedDB.deleteDatabase.bind(indexedDB);
  vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((target: string) => {
    if (target !== name) return deleteDatabase(target);
    return {
      error: new DOMException('backing store', 'UnknownError'),
      addEventListener: (type: string, listener: () => void) => {
        if (type === 'error') queueMicrotask(listener);
      },
    } as unknown as IDBOpenDBRequest;
  });
}

/** Run the boot-time clear; fake-indexeddb schedules its work on the faked timers. */
async function bootClear(extraNames: string[] = []) {
  await act(async () => {
    const booting = maybeClearLodyCacheOnBoot(extraNames);
    await vi.runAllTimersAsync();
    await booting;
  });
}

beforeEach(async () => {
  await initI18n('en');
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 9, 13, 12));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  localStorage.clear();
  resetBootClearMemoForTests();
  resetAppActivityGapForTests();
  resetBootRequestFailuresForTests();
  resetWorkspaceDataReadyForTests();
  app.reloads = 0;
  app.relaunches = [];
  app.events = [];
  // The desktop bridge: a restart into a clear is a recorded relaunch request.
  (window as unknown as { ipc: unknown }).ipc = {
    invoke: async (channel: string, ...args: unknown[]) => {
      if (channel === 'app.relaunchIntoLocalReset') app.relaunches.push(args[0]);
      return null;
    },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  delete (window as { ipc?: unknown }).ipc;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const DAMAGED = 'Data stored on this device may be damaged.';
const GENERIC = "Reload first. If that doesn't help";

describe('BlockingWaitPlaceholder', () => {
  it('warns before clearing this device’s authorization when an encrypted workspace times out', () => {
    const store = createStore();
    store.set(setWorkspaceContextAtom, { slug: 'acme', workspaceId: runtime.workspaceId });
    store.set(workspaceContentModeAtom, {
      accountId: 'account',
      workspaceSlug: 'acme',
      workspaceId: runtime.workspaceId,
      descriptor: {
        workspaceId: runtime.workspaceId,
        contentMode: 'e2ee',
        contentModeVersion: 1,
        cryptoOrgId: 'org',
        genesisHash: '11'.repeat(32),
        activation: 'control-only',
      },
    });
    render(store);
    act(() => vi.advanceTimersByTime(RECOVERY_DELAY_MS));
    expect(text()).toContain('This encrypted workspace is still waiting');
    click('Clear all local data and sign out');
    const dialog = document.querySelector('[role="alertdialog"]');
    expect(dialog?.textContent).toContain("also removes this device's encrypted access");
    expect(readPendingLocalClearMode()).toBeNull();
    expect(app.relaunches).toEqual([]);
  });

  it('shows the ways out at once for a failed scan, and clears nothing on its own', () => {
    render(createWorkspaceStore({ scan: 'failed' }));

    expect(text()).toContain("Lody couldn't open this workspace");
    expect(text()).toContain(DAMAGED);
    expect(buttonLabels()).toEqual(
      expect.arrayContaining(['Reload Lody', 'Clear local cache and retry', 'Copy diagnostics'])
    );
    expect(text()).toContain('Clear all local data and sign out');
    // The replica may hold edits that never synced: deleting it is the person's call.
    expect(readPendingLocalClearMode()).toBeNull();
    expect(app.relaunches).toEqual([]);
    expect(app.reloads).toBe(0);
  });

  it('calls local data damaged only when the runtime failed reading storage', () => {
    render(createWorkspaceStore({ scan: 'init-failed', initErrorType: 'RepoStorageError' }));
    expect(text()).toContain(DAMAGED);

    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    render(createWorkspaceStore({ scan: 'init-failed', initErrorType: 'TypeError' }));

    expect(text()).toContain("Lody couldn't open this workspace");
    expect(text()).toContain(GENERIC);
    expect(text()).not.toContain(DAMAGED);
  });

  it('offers the ways out for a scan that never settles, without clearing on its own', () => {
    render(createWorkspaceStore({ scan: 'pending' }));
    expect(text()).toContain('Switching workspace');

    act(() => {
      vi.advanceTimersByTime(RECOVERY_DELAY_MS - 1);
    });
    expect(text()).toContain('Switching workspace');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(text()).toContain('This workspace is taking too long to open');
    expect(buttonLabels()).toContain('Clear local cache and retry');
    expect(readPendingLocalClearMode()).toBeNull();
  });

  it('times out a wait that has nothing to do with workspace data', () => {
    // Signing in, before any workspace is chosen: no route target, no scope.
    renderNode(
      createStore(),
      <BlockingWaitPlaceholder
        gate="session_loading"
        variant="boot"
        title="Signing you in"
        recoveryDelayMs={RECOVERY_DELAY_MS}
      />,
      null
    );
    expect(text()).toContain('Signing you in');
    const shell = container.querySelector('[data-lody-boot-shell]');
    expect(shell).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(RECOVERY_DELAY_MS);
    });

    expect(text()).toContain('Lody is taking too long to open');
    expect(text()).toContain(GENERIC);
    expect(buttonLabels()).toContain('Reload Lody');
    expect(container.querySelector('[data-lody-boot-shell]')).toBeNull();
    expect(shell?.hasAttribute('inert')).toBe(true);
    expect(shell?.querySelector('[role="status"]')).toBeNull();
    click('Reload Lody');
    expect(app.reloads).toBe(1);
  });

  it('times the whole wait across gates and reports it once, under the gate shown', () => {
    const store = createStore();
    const wait = (gate: string) => (
      <BlockingWaitPlaceholder
        gate={gate}
        variant="boot"
        title="Loading"
        recoveryDelayMs={RECOVERY_DELAY_MS}
      />
    );
    renderNode(store, wait('session_loading'), null);
    act(() => {
      vi.advanceTimersByTime(RECOVERY_DELAY_MS - 1);
    });
    // A route branch further on renders the same placeholder in the same place.
    renderNode(store, wait('workspace_list_loading'), null);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    renderNode(store, wait('workspace_access_loading'), null);

    expect(text()).toContain('Lody is taking too long to open');
  });

  it('says so when the last clear could not delete everything, and that retrying restarts', async () => {
    markCacheClearPending();
    failingDelete('lody-loro-repo-db-ws-acme');
    await bootClear(['lody-loro-repo-db-ws-acme']);

    render(createWorkspaceStore({ scan: 'failed' }));

    expect(text()).toContain("The last cache clear couldn't remove everything.");
    expect(text()).toContain('Clearing again restarts Lody');
  });
});

/** The `_auth` route's use: record readiness, otherwise wait by kind. */
function WorkspaceDataRoute({
  slug,
  ready,
  accountId = 'user-1',
}: {
  slug: string;
  ready: boolean;
  accountId?: string;
}) {
  useRecordWorkspaceDataReady(ready ? slug : null, accountId);
  if (ready) return <div>Workspace content</div>;
  return <WorkspaceDataWait kind={resolveWorkspaceDataWaitKind(slug, accountId)} />;
}

describe('WorkspaceDataWait', () => {
  const bootShell = () => container.querySelector('[data-lody-boot-shell]');

  it('replaces the mounted detail pane during a metadata rescan of the same workspace', async () => {
    const store = createWorkspaceStore({ scan: 'pending' });
    store.set(userAtom, { id: 'user-1', name: 'Test User', email: 'test@example.com' });
    vi.spyOn(AuthRoute, 'useParams').mockReturnValue({ workspaceName: 'acme' });
    const Layout = AuthRoute.options.component!;
    const scan = Promise.withResolvers<[]>();
    const listDoc = vi.fn(async (): Promise<[]> => []);
    store.set(runtimeAtom, {
      ...runtime,
      repo: { listDoc, watch: () => ({ unsubscribe() {} }) },
    } as unknown as WorkspaceRuntime);
    const unsubscribe = store.sub(docMetaSubscriptionAtom, () => {});
    try {
      await act(async () => {});
      renderNode(
        store,
        <TestCloudPlatformProvider>
          <Layout />
        </TestCloudPlatformProvider>,
        'acme'
      );
      const detail = container.querySelector('article');
      expect(detail?.textContent).toBe('Session detail');
      expect(container.querySelector('[data-testid="account-settings-preload"]')).not.toBeNull();
      listDoc.mockReturnValueOnce(scan.promise);
      await act(async () => store.set(triggerDocMetaRescanAtom));
      expect(detail?.isConnected).toBe(false);
      expect(
        container.querySelector(
          '[data-loading-placeholder-scope="content"] img.lody-boot-shell__mark'
        )
      ).not.toBeNull();
      expect(container.querySelector('article')).toBeNull();
      expect(
        container.querySelector(
          '[data-loading-placeholder-scope="content"] [data-testid="workspace-loading"]'
        )?.textContent
      ).toBe('Loading workspace');
      await act(async () => scan.resolve([]));
      expect(container.querySelector('article')?.textContent).toBe('Session detail');
      expect(container.querySelector('[data-loading-placeholder-scope]')).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it('treats a workspace opened by another account as a cold start', () => {
    const store = createWorkspaceStore({ scan: 'pending' });
    renderNode(store, <WorkspaceDataRoute slug="acme" ready />, 'acme');
    renderNode(store, <WorkspaceDataRoute slug="beta" ready={false} accountId="user-2" />, 'beta');

    expect(bootShell()).not.toBeNull();
    expect(text()).not.toContain('Switching workspace');
  });

  it('forgets the ready workspace once the authed layout unmounts', () => {
    const store = createWorkspaceStore({ scan: 'pending' });
    renderNode(store, <WorkspaceDataRoute slug="acme" ready />, 'acme');
    // Sign-out leaves the workspace routes.
    renderNode(store, <div>Sign in</div>, null);
    renderNode(store, <WorkspaceDataRoute slug="beta" ready={false} />, 'beta');

    expect(bootShell()).not.toBeNull();
    expect(text()).not.toContain('Switching workspace');
  });
});

describe('a wait stuck on a failing request', () => {
  const signingIn = () =>
    renderNode(
      createStore(),
      <BlockingWaitPlaceholder
        gate="session_loading"
        variant="boot"
        title="Signing you in"
        recoveryDelayMs={RECOVERY_DELAY_MS}
      />,
      null
    );

  it('says the server failed, and that this device is not the problem', () => {
    // Better Auth's client error for a 5xx from get-session.
    recordBootRequestResult('session', {
      status: 503,
      statusText: 'Service Unavailable',
      code: 'FAILED_TO_GET_SESSION',
      message: 'Failed to get session',
    });
    signingIn();
    act(() => {
      vi.advanceTimersByTime(RECOVERY_DELAY_MS);
    });

    expect(text()).toContain(
      'The server returned an error while checking your sign-in (HTTP 503).'
    );
    expect(text()).toContain("This isn't a problem with the data on this device.");
    expect(text()).not.toContain(DAMAGED);

    click('Technical details');
    expect(container.querySelector('pre')?.textContent).toContain(
      'Failing request: session: server · HTTP 503 · FAILED_TO_GET_SESSION · "Failed to get session"'
    );
  });

  it('classifies request errors and keeps tokens out of the message', () => {
    expect(describeBootRequestError({ status: 429 }).kind).toBe('rate_limited');
    expect(describeBootRequestError({ status: 401 }).kind).toBe('unauthorized');
    expect(describeBootRequestError({ error: { status: 500 } })).toMatchObject({
      kind: 'server',
      status: 500,
    });
    expect(describeBootRequestError(new TypeError('Failed to fetch')).kind).toBe('network');
    expect(
      describeBootRequestError({ status: 0, message: 'Network request failed' })
    ).toMatchObject({ kind: 'network', status: null });
    expect(
      describeBootRequestError({
        status: 400,
        message: 'bad header Bearer abc.def and token Zm9vYmFyYmF6cXV4cXV1eHF1dXhxdXV4cXV1eHF1dXg',
      }).message
    ).toBe('bad header Bearer … and token …');
  });
});

describe('RouteMessage', () => {
  it('gives a failure without its own retry a reload and the full recovery screen', () => {
    renderNode(
      createStore(),
      <RouteMessage
        gate="workspace_switch_error"
        title="Unable to open workspace"
        description="Please refresh the page and try again."
      />,
      null
    );

    click('Reload Lody');
    expect(app.reloads).toBe(1);

    click('More ways to recover');
    expect(text()).toContain("Lody couldn't open");
    expect(buttonLabels()).toContain('Clear local cache and retry');
  });

  it('keeps a message that is not a failure free of recovery actions', () => {
    renderNode(createStore(), <RouteMessage gate={null} title="Workspace limit reached" />, null);

    expect(buttonLabels()).toEqual([]);
  });
});

describe('StuckConnectionBannerContainer', () => {
  it('reports a connection stuck loading and opens the full recovery page', () => {
    // Signed in with a workspace id but no runtime: the case where only the
    // banner, not a route wait, is on screen.
    const store = createStore();
    store.set(setWorkspaceContextAtom, { slug: 'acme', workspaceId: runtime.workspaceId });
    store.set(browserOnlineAtom, true);
    store.set(authTokenAtom, 'auth-token');
    store.set(lodyControlConnectionStateAtom, 'idle');
    renderNode(
      store,
      <TestCloudPlatformProvider>
        <StuckConnectionBannerContainer />
      </TestCloudPlatformProvider>,
      'acme'
    );

    act(() => {
      vi.advanceTimersByTime(STUCK_CONNECTION_HINT_DELAY_MS - 1);
    });
    expect(text()).toBe('');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(text()).toContain('Still connecting');

    click('Recover…');
    expect(buttonLabels()).toEqual(
      expect.arrayContaining(['Reload Lody', 'Clear local cache and retry', 'Copy diagnostics'])
    );
    // The full reset replaces the credential, which a cache clear keeps.
    expect(text()).toContain('Clear all local data and sign out');
    expect(readPendingLocalClearMode()).toBeNull();

    // A connection that comes through closes the page instead of trapping the user.
    act(() => {
      store.set(lodyControlConnectionStateAtom, 'online');
    });
    expect(text()).toBe('');
  });
});
