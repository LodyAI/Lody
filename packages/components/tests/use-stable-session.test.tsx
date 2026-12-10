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

vi.mock('../src/lib/auth', () => ({
  subscribeLocalAuthStateCleared: () => () => {},
}));

vi.mock('../src/providers/convex-provider', () => ({
  useAuthClient: () => mocks.authClient,
}));

vi.mock('../src/lib/auth-bootstrap', () => ({
  readAuthBootstrapSnapshot: () => mocks.bootstrap,
  readStoredAuthToken: () => mocks.localToken,
}));

import { useStableSessionInternal, type StableSessionValue } from '../src/hooks/useStableSession';
import { resetBootRequestFailuresForTests } from '../src/lib/boot-request-failures';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('useStableSessionInternal', () => {
  let container: HTMLDivElement;
  let root: Root;
  let current: StableSessionValue | null;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.localToken = 'stored-session-token';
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
    resetBootRequestFailuresForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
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
    await act(async () => mocks.publishSession());
    expect(current?.isOptimistic).toBe(false);
    expect(current?.data?.user).toBeUndefined();
  });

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
