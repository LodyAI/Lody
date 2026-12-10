/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const listeners = new Set<(value: unknown) => void>();
  const session = {
    data: {
      session: { id: 'stale-session' },
      user: { id: 'user-1' },
    } as unknown,
    error: null as Error | null,
    isPending: false,
    isRefetching: false,
    refetch: vi.fn(),
  };
  const getSession = vi.fn();
  const createAuthClient = () => ({
    $store: {
      atoms: {
        session: {
          get: () => session,
          listen: (listener: (value: unknown) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
      },
    },
    getSession,
  });
  return {
    localCleanups: 0,
    localToken: 'stored-session-token' as string | null,
    bootstrap: null as { user: { id: string }; updatedAt: number } | null,
    session,
    getSession,
    authClient: createAuthClient(),
    createAuthClient,
    listeners,
    publishSession: () => {
      for (const listener of [...listeners]) listener({ ...session });
    },
  };
});

vi.mock('../src/providers/convex-provider', () => ({
  useAuthClient: () => mocks.authClient,
}));

vi.mock('../src/lib/auth-bootstrap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/auth-bootstrap')>()),
  readAuthBootstrapSnapshot: () => mocks.bootstrap,
  readStoredAuthToken: () => mocks.localToken,
  clearStoredAuthToken: () => void (mocks.localToken = null),
  clearAuthBootstrapSnapshot: () => void (mocks.bootstrap = null),
  writeStoredAuthToken: (token: string) => void (mocks.localToken = token),
}));

import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { createStore, Provider } from 'jotai';
import { currentWorkspaceIdAtom, setWorkspaceContextAtom } from '../src/atoms';
import { useLeaveReplacedLogin } from '../src/hooks/use-leave-replaced-login';
import { clearLocalAuthState, subscribeLocalAuthStateCleared } from '../src/lib/auth';
import { useStableSessionInternal, type StableSessionValue } from '../src/hooks/useStableSession';
import { resetBootRequestFailuresForTests } from '../src/lib/boot-request-failures';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('useStableSessionInternal', () => {
  let container: HTMLDivElement;
  let root: Root;
  let current: StableSessionValue | null;
  let stopCountingCleanups: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.localToken = 'stored-session-token';
    mocks.localCleanups = 0;
    mocks.bootstrap = null;
    mocks.session.data = {
      session: { id: 'stale-session' },
      user: { id: 'user-1' },
    };
    mocks.session.error = null;
    mocks.session.isPending = false;
    mocks.session.isRefetching = false;
    mocks.authClient = mocks.createAuthClient();
    mocks.session.refetch.mockReset();
    mocks.session.refetch.mockResolvedValue(undefined);
    mocks.getSession.mockReset();
    mocks.getSession.mockResolvedValue({ error: { status: 401 } });
    mocks.listeners.clear();
    current = null;
    stopCountingCleanups = subscribeLocalAuthStateCleared(() => void mocks.localCleanups++);
    resetBootRequestFailuresForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    stopCountingCleanups();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function Consumer() {
    current = useStableSessionInternal();
    return null;
  }

  it('rejects stale cached user data after the current credential also returns 401', async () => {
    const unauthorized = Object.assign(new Error('Unauthorized'), { status: 401 });
    mocks.session.error = unauthorized;

    await act(async () => root.render(<Consumer />));

    expect(current?.confirmedUnauthenticated).toBe(true);
    expect(current?.isRetrying).toBe(false);
    expect(current?.data).toBeNull();
    expect(current?.error).toBe(unauthorized);
    expect(mocks.session.refetch).not.toHaveBeenCalled();
  });

  it('keeps retrying transient session transport failures', async () => {
    const disconnected = Object.assign(new Error('Client disconnected'), { status: 500 });
    mocks.session.error = disconnected;

    await act(async () => root.render(<Consumer />));

    expect(current?.confirmedUnauthenticated).toBe(false);
    expect(current?.isRetrying).toBe(true);
    expect(current?.data).toEqual(mocks.session.data);
    expect(current?.error).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(300));

    expect(mocks.session.refetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the retained account through transport failures but never under a replaced token', async () => {
    mocks.bootstrap = { user: { id: 'user-1' }, updatedAt: Date.now() };
    mocks.session.data = null;
    mocks.session.error = Object.assign(new Error('Client disconnected'), { status: 0 });

    await act(async () => root.render(<Consumer />));
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(current).toMatchObject({ isOptimistic: true, data: { user: { id: 'user-1' } } });

    // Another tab signed out and a different account signed in on this browser.
    mocks.localToken = 'another-account-token';
    mocks.bootstrap = { user: { id: 'user-2' }, updatedAt: Date.now() };
    await act(async () => mocks.publishSession());
    expect(current?.isOptimistic).toBe(false);
    expect(current?.data?.user).toBeUndefined();
  });

  const storedLoginChanged = (key: string | null = 'lody_auth_token') =>
    act(async () => void window.dispatchEvent(new StorageEvent('storage', { key })));
  const firstLogin = {
    session: { id: 'session-1', token: 'stored-session-token' },
    user: { id: 'user-1' },
  };

  it.each([
    ['opened offline from the retained login', 'lody_auth_token'],
    ['opened offline from the retained login', null],
    ['signed in before the outage', 'lody_auth_token'],
    ['signed in before the outage', null],
  ] as const)(
    'drops an account %s when another tab signs out offline (storage key %s)',
    async (how, key) => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      mocks.bootstrap = { user: { id: 'user-1' }, updatedAt: Date.now() };
      mocks.session.data = how === 'signed in before the outage' ? firstLogin : null;
      mocks.session.error = Object.assign(new Error('Client disconnected'), { status: 0 });
      await act(async () => root.render(<Consumer />));
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(current?.data?.user.id).toBe('user-1');

      mocks.localToken = null;
      mocks.bootstrap = null;
      await storedLoginChanged(key);
      expect(current).toMatchObject({
        loginReplaced: true,
        hasRawUser: false,
        isOptimistic: false,
      });
      expect(current?.data?.user).toBeUndefined();
      expect(mocks.localCleanups).toBe(1);

      // An answer to a request sent before the sign-out arrives late.
      mocks.session.data = { ...firstLogin };
      mocks.session.error = null;
      await act(async () => mocks.publishSession());
      expect(current).toMatchObject({ loginReplaced: true, hasRawUser: false });
      expect(current?.data?.user).toBeUndefined();
    }
  );

  it('forgets its own session on an offline sign-out, so the app cannot store that login again', async () => {
    mocks.bootstrap = { user: { id: 'user-1' }, updatedAt: Date.now() };
    mocks.session.data = firstLogin;
    await act(async () => root.render(<Consumer />));
    expect(current?.data?.session.token).toBe('stored-session-token');

    await act(async () => clearLocalAuthState());
    expect(mocks.localToken).toBeNull();
    // The sign-out request fails offline and the auth library keeps its cached session.
    mocks.session.error = Object.assign(new Error('Client disconnected'), { status: 0 });
    await act(async () => mocks.publishSession());
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(current).toMatchObject({ hasLocalToken: false, hasRawUser: false, isOptimistic: false });
    expect(current?.data).toBeNull();

    mocks.session.data = { ...firstLogin, session: { id: 'session-2', token: 'new-token' } };
    mocks.session.error = null;
    await act(async () => mocks.publishSession());
    expect(current?.data?.session.token).toBe('new-token');
  });

  it('drops the previous account when another tab signs a different one in, and keeps that login', async () => {
    mocks.session.data = firstLogin;
    await act(async () => root.render(<Consumer />));
    expect(current?.data?.user.id).toBe('user-1');

    mocks.bootstrap = { user: { id: 'user-2' }, updatedAt: Date.now() };
    mocks.localToken = 'second-token';
    await storedLoginChanged();
    expect(current).toMatchObject({ loginReplaced: true, hasLocalToken: true, hasRawUser: false });
    expect(current?.data?.user).toBeUndefined();

    // The check keeps failing. That never confirms a sign-out, which would end the new login.
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(current).toMatchObject({ loginReplaced: true, confirmedUnauthenticated: false });

    mocks.session.isRefetching = true;
    await act(async () => mocks.publishSession());
    expect(current?.isPending).toBe(true);
    mocks.session.refetch.mockImplementation(async () => {
      mocks.session.isRefetching = false;
      mocks.session.data = {
        session: { id: 'session-2', token: 'second-token' },
        user: { id: 'user-2' },
      };
      mocks.publishSession();
    });
    await act(async () => void window.dispatchEvent(new Event('online')));
    expect(current).toMatchObject({ loginReplaced: false, hasRawUser: true });
    expect(current?.data?.user.id).toBe('user-2');
  });

  it.each(['storage', 'pageshow'] as const)(
    'accepts the next account after waking with its login already stored (%s)',
    async (wake) => {
      mocks.session.data = firstLogin;
      await act(async () => root.render(<Consumer />));

      // Frozen meanwhile: another tab signed out and signed a different account in.
      mocks.bootstrap = { user: { id: 'user-2' }, updatedAt: Date.now() };
      mocks.localToken = 'second-token';
      if (wake === 'storage') {
        await storedLoginChanged();
        await storedLoginChanged();
      } else await act(async () => void window.dispatchEvent(new Event('pageshow')));
      expect(current).toMatchObject({ loginReplaced: true, hasRawUser: false });
      expect(mocks.localCleanups).toBe(1);

      mocks.session.data = {
        session: { id: 'session-2', token: 'second-token' },
        user: { id: 'user-2' },
      };
      await act(async () => mocks.publishSession());
      expect(current).toMatchObject({ loginReplaced: false, hasRawUser: true });
      expect(current?.data?.user.id).toBe('user-2');
    }
  );

  it('never shows the retained account under the token of a session that replaced it here', async () => {
    mocks.bootstrap = { user: { id: 'user-1' }, updatedAt: Date.now() };
    mocks.session.data = null;
    mocks.session.error = Object.assign(new Error('Client disconnected'), { status: 0 });
    await act(async () => root.render(<Consumer />));
    expect(current).toMatchObject({ isOptimistic: true, data: { user: { id: 'user-1' } } });

    mocks.bootstrap = { user: { id: 'user-2' }, updatedAt: Date.now() };
    mocks.localToken = 'second-token';
    mocks.session.data = {
      session: { id: 'session-2', token: 'second-token' },
      user: { id: 'user-2' },
    };
    mocks.session.error = null;
    await act(async () => mocks.publishSession());
    expect(current?.data?.user.id).toBe('user-2');

    // The next check finds no session and the one after it hangs past the grace period.
    mocks.session.data = null;
    mocks.session.isPending = true;
    await act(async () => mocks.publishSession());
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(current).toMatchObject({ data: null, bootstrapSnapshot: null, isOptimistic: false });
  });

  it.each(['retained', 'live'] as const)(
    'changes nothing when the same account refreshes its token over a %s login',
    async (login) => {
      mocks.bootstrap = { user: { id: 'user-1' }, updatedAt: Date.now() };
      mocks.session.data = login === 'live' ? firstLogin : null;
      mocks.session.error =
        login === 'live' ? null : Object.assign(new Error('Client disconnected'), { status: 0 });
      await act(async () => root.render(<Consumer />));
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      const before = current;
      expect(before?.data?.user.id).toBe('user-1');

      mocks.localToken = 'refreshed-token';
      await storedLoginChanged();
      expect(current).toEqual(before);
      expect(current?.data?.user).toBe(before?.data?.user);
      expect(mocks.localCleanups).toBe(0);

      mocks.localToken = null;
      mocks.bootstrap = null;
      await storedLoginChanged();
      expect(current?.loginReplaced).toBe(true);
    }
  );

  it('does not sign out while a slow startup session retry is still in flight', async () => {
    // Desktop restart behind a proxy: no user has resolved yet, the first
    // check times out, and the retry takes longer than the retry backoff.
    // The Electron store clears `error` while a refetch is running.
    mocks.session.data = undefined;
    mocks.session.error = new Error('getSession network call timed out after 5000ms');

    await act(async () => root.render(<Consumer />));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(mocks.session.refetch).toHaveBeenCalledTimes(1);

    mocks.session.error = null;
    mocks.session.isRefetching = true;
    await act(async () => root.render(<Consumer />));
    await act(async () => vi.advanceTimersByTimeAsync(10_000));

    expect(current?.confirmedUnauthenticated).toBe(false);
    expect(current?.isPending).toBe(true);

    mocks.session.data = { session: { id: 'current-session' }, user: { id: 'user-1' } };
    mocks.session.isRefetching = false;
    await act(async () => {
      mocks.publishSession();
      root.render(<Consumer />);
    });

    expect(current?.confirmedUnauthenticated).toBe(false);
    expect(current?.data).toEqual(mocks.session.data);
  });

  it('does not accept a stale 401 after the current credential succeeds', async () => {
    mocks.session.error = Object.assign(new Error('Unauthorized'), { status: 401 });
    mocks.getSession.mockResolvedValue({ data: mocks.session.data, error: null });

    await act(async () => root.render(<Consumer />));

    expect(mocks.getSession).toHaveBeenCalledTimes(1);
    expect(current?.confirmedUnauthenticated).toBe(false);
    expect(current?.data).toEqual(mocks.session.data);
    expect(current?.error).toBeNull();

    await act(async () => vi.advanceTimersByTimeAsync(300));

    expect(mocks.session.refetch).toHaveBeenCalledTimes(1);
  });

  it('bounds retries when unauthorized verification hits a transport failure', async () => {
    mocks.session.error = Object.assign(new Error('Client disconnected'), { status: 500 });

    await act(async () => root.render(<Consumer />));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(mocks.session.refetch).toHaveBeenCalledTimes(2);

    const unauthorized = Object.assign(new Error('Unauthorized'), { status: 401 });
    mocks.session.error = unauthorized;
    mocks.getSession.mockRejectedValue(new Error('Client disconnected'));
    await act(async () => {
      mocks.publishSession();
      root.render(<Consumer />);
    });

    expect(current?.confirmedUnauthenticated).toBe(false);
    expect(current?.isRetrying).toBe(false);
    expect(current?.error).toBe(unauthorized);

    await act(async () => vi.advanceTimersByTimeAsync(10_000));

    expect(mocks.session.refetch).toHaveBeenCalledTimes(2);
  });

  it('cancels a queued transport retry when the session changes to unauthorized', async () => {
    mocks.session.error = Object.assign(new Error('Client disconnected'), { status: 500 });

    await act(async () => root.render(<Consumer />));
    expect(current?.isRetrying).toBe(true);

    mocks.session.error = Object.assign(new Error('Unauthorized'), { status: 401 });
    await act(async () => {
      mocks.publishSession();
      root.render(<Consumer />);
    });

    expect(current?.confirmedUnauthenticated).toBe(true);
    expect(current?.isRetrying).toBe(false);

    await act(async () => vi.advanceTimersByTimeAsync(300));

    expect(mocks.session.refetch).not.toHaveBeenCalled();
  });
});

describe('useLeaveReplacedLogin', () => {
  it.each([
    ['/team/chat', false, '/login'],
    ['/workspace/create', false, '/login'],
    ['/team/chat', true, '/team/chat'],
    ['/login', false, '/login'],
    ['/onboarding', false, '/onboarding'],
    ['/invite/invitation-1', false, '/invite/invitation-1'],
    ['/join/token-1', false, '/join/token-1'],
    ['/reset-password', false, '/reset-password'],
    ['/email-verified', false, '/email-verified'],
  ])('from %s (signing in: %s) ends on %s', async (from, signingIn, destination) => {
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const store = createStore();
    store.set(setWorkspaceContextAtom, { slug: 'team', workspaceId: 'workspace-1' as never });
    let signInInProgress = signingIn;
    const rootRoute = createRootRoute({
      component: function RootRoute() {
        useLeaveReplacedLogin(true, signInInProgress);
        return <Outlet />;
      },
    });
    const paths = [
      '/$workspaceName/chat',
      '/workspace/create',
      '/login',
      '/onboarding',
      '/invite/$invitationId',
      '/join/$token',
      '/reset-password',
      '/email-verified',
    ];
    const router = createRouter({
      routeTree: rootRoute.addChildren(
        paths.map((path) => createRoute({ getParentRoute: () => rootRoute, path }))
      ),
      history: createMemoryHistory({ initialEntries: [from] }),
    });
    await router.load();
    const container = document.createElement('div');
    const root = createRoot(container);
    const render = () =>
      act(async () =>
        root.render(
          <Provider store={store}>
            <RouterProvider key={String(signInInProgress)} router={router as never} />
          </Provider>
        )
      );
    await render();
    expect(store.get(currentWorkspaceIdAtom)).toBeNull();
    expect(router.history.location.pathname).toBe(destination);

    if (signingIn) {
      signInInProgress = false;
      await render();
      expect(router.history.location.pathname).toBe('/login');
    }
    await act(async () => root.unmount());
    vi.restoreAllMocks();
  });
});
