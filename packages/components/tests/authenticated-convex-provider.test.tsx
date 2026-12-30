/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Connection = { isWebSocketConnected: boolean };

const mocks = vi.hoisted(() => ({
  convexAuth: { isAuthenticated: false, isLoading: false },
  connection: { isWebSocketConnected: true },
  connectionListeners: new Set<(connection: Connection) => void>(),
  convex: {
    connectionState: () => mocks.connection,
    subscribeToConnectionState(listener: (connection: Connection) => void) {
      mocks.connectionListeners.add(listener);
      return () => mocks.connectionListeners.delete(listener);
    },
  },
  refetch: vi.fn(),
  restartConvexAuth: vi.fn(),
  session: {
    hasLocalToken: true,
    hasRawUser: true,
    isPending: false,
    isRetrying: false,
    confirmedUnauthenticated: false,
    rawData: { session: { id: 'session-1' } } as { session: { id: string } } | null,
  },
  sessionListeners: new Set<() => void>(),
  publishSession: () => {
    for (const listener of [...mocks.sessionListeners]) listener();
  },
  sessionSupervisor: null as null | {
    getSnapshot: () => unknown;
    subscribe: (listener: () => void) => () => void;
    refetch: typeof mocks.refetch;
  },
}));

vi.mock('../src/components/auth-recovery-error', () => ({
  AuthRecoveryError: ({ onRetry, isRecovering }: { onRetry: () => void; isRecovering: boolean }) =>
    isRecovering ? null : (
      <div role="alert">
        <span>Authentication recovery failed</span>
        <button onClick={onRetry}>Retry</button>
      </div>
    ),
}));

vi.mock('../src/components/auth-recovery-entry', () => ({
  AuthRecoveryEntryProvider: ({
    children,
    notice,
  }: {
    children: React.ReactNode;
    notice: React.ReactNode;
  }) => (
    <>
      {children}
      {notice}
    </>
  ),
}));

vi.mock('convex/react', () => ({
  useConvex: () => mocks.convex,
  useConvexAuth: () => mocks.convexAuth,
}));

vi.mock('@lody/shared', () => ({ isConvexError: () => false }), { virtual: true });

vi.mock('../src/hooks/useStableSession', () => ({
  useStableSessionSupervisor: () => mocks.sessionSupervisor,
}));

vi.mock('../src/providers/convex-provider', () => ({
  useRestartConvexAuth: () => mocks.restartConvexAuth,
}));

import {
  useAuthenticatedConvex,
  type AuthenticatedConvexContextValue,
} from '../src/hooks/use-authenticated-convex';
import {
  CONVEX_AUTH_RECOVERY_DELAYS_MS,
  CONVEX_AUTH_RECOVERY_TIMEOUT_MS,
} from '../src/lib/authed-convex-query';
import { AuthenticatedConvexProvider } from '../src/providers/authenticated-convex-provider';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe('AuthenticatedConvexProvider', () => {
  let container: HTMLDivElement;
  let root: Root;
  let current: AuthenticatedConvexContextValue | null;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    mocks.convexAuth.isAuthenticated = false;
    mocks.convexAuth.isLoading = false;
    mocks.connection = { isWebSocketConnected: true };
    mocks.session.hasRawUser = true;
    mocks.session.confirmedUnauthenticated = false;
    mocks.session.rawData = { session: { id: 'session-1' } };
    mocks.sessionListeners.clear();
    mocks.sessionSupervisor = {
      getSnapshot: () => ({
        data: null,
        rawData: mocks.session.rawData,
        bootstrapSnapshot: null,
        hasLocalToken: mocks.session.hasLocalToken,
        hasRawUser: mocks.session.hasRawUser,
        isOptimistic: false,
        isPending: mocks.session.isPending,
        isRetrying: mocks.session.isRetrying,
        error: null,
        confirmedUnauthenticated: mocks.session.confirmedUnauthenticated,
        refetch: mocks.refetch,
      }),
      subscribe: (listener) => {
        mocks.sessionListeners.add(listener);
        return () => mocks.sessionListeners.delete(listener);
      },
      refetch: mocks.refetch,
    };
    mocks.refetch.mockReset();
    mocks.restartConvexAuth.mockReset();
    current = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    expect(mocks.connectionListeners.size).toBe(0);
  });

  function Consumer() {
    current = useAuthenticatedConvex();
    return <div>{current.isLoading ? 'recovering' : 'ready'}</div>;
  }

  it('coalesces recovery while the Better Auth and Convex states disagree', async () => {
    let resolveRefetch!: () => void;
    const pendingRefetch = new Promise<void>((resolve) => {
      resolveRefetch = resolve;
    });
    mocks.refetch.mockReturnValue(pendingRefetch);

    await act(async () => {
      root.render(
        <AuthenticatedConvexProvider>
          <Consumer />
        </AuthenticatedConvexProvider>
      );
    });

    expect(container.textContent).toBe('recovering');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(mocks.refetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      current!.requestAuthRecovery();
      current!.requestAuthRecovery();
    });
    expect(mocks.refetch).toHaveBeenCalledTimes(1);

    resolveRefetch();
    await act(async () => {
      await pendingRefetch;
    });
    expect(mocks.restartConvexAuth).toHaveBeenCalledTimes(1);
    await act(async () => {
      current!.requestAuthRecovery();
    });
    expect(mocks.refetch).toHaveBeenCalledTimes(1);

    mocks.convexAuth.isLoading = true;
    await act(async () => {
      root.render(
        <AuthenticatedConvexProvider>
          <Consumer />
        </AuthenticatedConvexProvider>
      );
    });
    mocks.convexAuth.isAuthenticated = true;
    mocks.convexAuth.isLoading = false;
    await act(async () => {
      root.render(
        <AuthenticatedConvexProvider>
          <Consumer />
        </AuthenticatedConvexProvider>
      );
    });
    expect(container.textContent).toBe('ready');
    expect(current?.isAuthenticated).toBe(true);
    expect(current?.isRecovering).toBe(false);
  });
  async function renderProvider() {
    await act(async () => {
      mocks.publishSession();
      root.render(
        <AuthenticatedConvexProvider>
          <Consumer />
        </AuthenticatedConvexProvider>
      );
    });
  }

  async function rejectAttempt(delay: number) {
    await act(async () => vi.advanceTimersByTimeAsync(delay));
    mocks.convexAuth.isLoading = true;
    await renderProvider();
    mocks.convexAuth.isLoading = false;
    mocks.convexAuth.isAuthenticated = false;
    await renderProvider();
  }

  async function setConnected(isWebSocketConnected: boolean) {
    await act(async () => {
      mocks.connection = { isWebSocketConnected };
      for (const listener of mocks.connectionListeners) listener(mocks.connection);
    });
  }

  it('resumes the open workspace after a proxy outage without a browser online event or a click', async () => {
    mocks.convexAuth.isAuthenticated = true;
    await renderProvider();
    const child = container.firstChild;
    expect(current?.isAuthenticated).toBe(true);
    await setConnected(false);
    mocks.convexAuth.isAuthenticated = false;
    await renderProvider();
    await act(async () => vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000));
    expect(navigator.onLine).toBe(true);
    expect(current?.isRecovering).toBe(true);
    expect(current?.isAuthenticated).toBe(false);
    expect(mocks.refetch).not.toHaveBeenCalled();

    await setConnected(true);
    await act(async () => vi.advanceTimersByTimeAsync(CONVEX_AUTH_RECOVERY_DELAYS_MS[0]));
    expect(mocks.restartConvexAuth).toHaveBeenCalledTimes(1);
    expect(current?.isAuthenticated).toBe(false);
    mocks.convexAuth.isLoading = true;
    await renderProvider();
    mocks.convexAuth.isLoading = false;
    mocks.convexAuth.isAuthenticated = true;
    await renderProvider();
    expect(current?.isAuthenticated).toBe(true);
    expect(current?.isRecovering).toBe(false);
    expect(container.firstChild).toBe(child);
  });

  it('starts disconnected and keeps the same retry limit across socket reconnects', async () => {
    mocks.connection = { isWebSocketConnected: false };
    await renderProvider();
    for (const delay of CONVEX_AUTH_RECOVERY_DELAYS_MS) {
      await act(async () => {
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(current?.isRecovering).toBe(true);
      await setConnected(true);
      await rejectAttempt(delay);
      await setConnected(false);
    }
    await setConnected(true);
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(current?.isAuthenticated).toBe(false);
    expect(mocks.refetch).toHaveBeenCalledTimes(6);
  });

  it('stops after six rejected refreshes, keeps children mounted, and retries only on user action', async () => {
    mocks.refetch.mockResolvedValue(undefined);
    await renderProvider();
    const child = container.firstChild;
    for (const delay of CONVEX_AUTH_RECOVERY_DELAYS_MS) await rejectAttempt(delay);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Authentication recovery failed'
    );
    expect(container.firstChild).toBe(child);
    expect(current?.isLoading).toBe(false);
    expect(current?.isAuthenticated).toBe(false);
    expect(current?.isRecovering).toBe(false);
    const requests = mocks.refetch.mock.calls.length;
    expect(requests).toBe(6);
    await act(async () => {
      current!.requestAuthRecovery();
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.refetch).toHaveBeenCalledTimes(requests);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => container.querySelector('button')!.click());
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(current?.isRecovering).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(mocks.refetch).toHaveBeenCalledTimes(requests + 1);
  });

  it('bounds hung session requests and ignores their late completion', async () => {
    let resolve!: () => void;
    mocks.refetch.mockReturnValue(
      new Promise<void>((done) => {
        resolve = done;
      })
    );
    await renderProvider();
    for (const delay of CONVEX_AUTH_RECOVERY_DELAYS_MS) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
      await act(async () => vi.advanceTimersByTimeAsync(CONVEX_AUTH_RECOVERY_TIMEOUT_MS));
    }
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(mocks.refetch).toHaveBeenCalledTimes(6);
    await act(async () => resolve());
    expect(mocks.restartConvexAuth).not.toHaveBeenCalled();
  });

  it('bounds a Convex refresh that never emits a loading transition', async () => {
    mocks.refetch.mockResolvedValue(undefined);
    await renderProvider();
    for (const delay of CONVEX_AUTH_RECOVERY_DELAYS_MS) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
      await act(async () => vi.advanceTimersByTimeAsync(CONVEX_AUTH_RECOVERY_TIMEOUT_MS));
    }
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(mocks.restartConvexAuth).toHaveBeenCalledTimes(6);
  });

  it('retires old in-flight work and gives a new session its own budget', async () => {
    let resolve!: () => void;
    mocks.refetch.mockReturnValueOnce(
      new Promise<void>((done) => {
        resolve = done;
      })
    );
    await renderProvider();
    await act(async () => vi.advanceTimersByTimeAsync(250));
    mocks.session.rawData = { session: { id: 'session-2' } };
    await renderProvider();
    await act(async () => resolve());
    expect(mocks.restartConvexAuth).not.toHaveBeenCalled();
    for (const delay of CONVEX_AUTH_RECOVERY_DELAYS_MS) await rejectAttempt(delay);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(mocks.refetch).toHaveBeenCalledTimes(7);
  });

  it('stops without a recovery error when the session is confirmed invalid', async () => {
    mocks.refetch.mockReturnValue(new Promise(() => {}));
    await renderProvider();
    await act(async () => vi.advanceTimersByTimeAsync(250));
    mocks.session.confirmedUnauthenticated = true;
    await renderProvider();
    await act(async () => vi.advanceTimersByTimeAsync(120_000));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(current?.isRecovering).toBe(false);
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
  });

  it('does not count brief success or disconnected time as sustained healthy auth', async () => {
    mocks.convexAuth.isAuthenticated = true;
    mocks.refetch.mockResolvedValue(undefined);
    await renderProvider();
    for (const delay of CONVEX_AUTH_RECOVERY_DELAYS_MS) {
      await act(async () => current!.requestAuthRecovery());
      await act(async () => vi.advanceTimersByTimeAsync(delay));
      mocks.convexAuth.isLoading = true;
      await renderProvider();
      mocks.convexAuth.isLoading = false;
      await renderProvider();
      expect(current?.isAuthenticated).toBe(true);
    }
    await setConnected(false);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    await setConnected(true);
    await act(async () => current!.requestAuthRecovery());
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.refetch).toHaveBeenCalledTimes(6);
  });

  it('pauses offline without resetting attempts or double-counting an in-flight request', async () => {
    mocks.refetch.mockResolvedValue(undefined);
    await renderProvider();
    await rejectAttempt(250);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    await act(async () => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      window.dispatchEvent(new Event('offline'));
    });
    mocks.convexAuth.isLoading = true;
    await renderProvider();
    mocks.convexAuth.isLoading = false;
    await renderProvider();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(mocks.refetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
      window.dispatchEvent(new Event('online'));
    });
    for (const delay of CONVEX_AUTH_RECOVERY_DELAYS_MS.slice(2)) await rejectAttempt(delay);
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(mocks.refetch).toHaveBeenCalledTimes(6);
  });
  it('does not replenish the budget when raw session data disappears during each refresh', async () => {
    mocks.refetch.mockResolvedValue(undefined);
    await renderProvider();
    for (const delay of CONVEX_AUTH_RECOVERY_DELAYS_MS) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
      mocks.session.rawData = null;
      mocks.session.hasRawUser = false;
      mocks.convexAuth.isLoading = true;
      await renderProvider();
      mocks.session.rawData = { session: { id: 'session-1' } };
      mocks.session.hasRawUser = true;
      mocks.convexAuth.isLoading = false;
      await renderProvider();
    }
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(mocks.refetch).toHaveBeenCalledTimes(6);
  });
});
