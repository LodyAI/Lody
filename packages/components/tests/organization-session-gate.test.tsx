/** @vitest-environment jsdom */
/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GET_SESSION_TIMEOUT_MS,
  createLodyAuthClient,
  createSessionTimeoutFetch,
  signOutWithoutRedirect,
} from '../src/lib/auth';
import { describeBootRequestError } from '../src/lib/boot-request-failures';
import { createStableSessionSupervisor } from '../src/lib/stable-session-supervisor';

// Workspace navigation storage is unrelated to the auth transport boundary.
vi.mock('../src/lib/workspace', () => ({ clearPreferredWorkspaceSlug: () => {} }));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function session(account: string) {
  return {
    user: {
      id: account,
      name: account,
      email: `${account}@example.test`,
      emailVerified: true,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
    session: {
      id: `session-${account}`,
      userId: account,
      token: `token-${account}`,
      expiresAt: new Date('2099-01-01'),
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
  };
}
function organization(account: string) {
  return {
    id: `org-${account}`,
    name: account,
    slug: account,
    createdAt: new Date(0),
    members: [],
    invitations: [],
  };
}
function abortableResponse(promise: Promise<Response>, signal?: AbortSignal | null) {
  if (!signal) return promise;
  return new Promise<Response>((resolve, reject) => {
    const abort = () => reject(new DOMException('Aborted', 'AbortError'));
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
const json = (data: unknown) =>
  new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });

describe('real Better Auth organization hook admission', () => {
  let root: Root;
  let container: HTMLDivElement;
  let client: ReturnType<typeof createLodyAuthClient>;
  let currentSession: ReturnType<typeof session> | null;
  let pendingSession: Promise<Response> | undefined;
  let pendingSignOut: Promise<Response> | undefined;
  let pendingOrganizations: Map<string, Promise<Response>>;
  let requests: string[];
  let list: ReturnType<typeof client.useListOrganizations>;
  let active: ReturnType<typeof client.useActiveOrganization>;

  function Consumer() {
    list = client.useListOrganizations();
    active = client.useActiveOrganization();
    return <div>{JSON.stringify([list.data, active.data])}</div>;
  }
  const organizationRequests = () => requests.filter((path) => path.includes('/organization/'));
  const mount = async () => {
    await act(async () => {
      root.render(
        <>
          <Consumer />
          <Consumer />
        </>
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  const refreshSession = async () => {
    await act(async () => {
      await client.$store.atoms.session.get().refetch();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    currentSession = null;
    pendingSession = undefined;
    pendingSignOut = undefined;
    pendingOrganizations = new Map();
    requests = [];
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        'https://auth.example.test'
      ).pathname;
      requests.push(path);
      if (path.endsWith('/get-session'))
        return pendingSession
          ? abortableResponse(pendingSession, init?.signal)
          : json(currentSession);
      if (path.endsWith('/sign-in/email'))
        return new Response(
          JSON.stringify({
            user: currentSession?.user,
            token: currentSession?.session.token,
            redirect: false,
          }),
          {
            headers: {
              'content-type': 'application/json',
              'set-better-auth-cookie': 'better-auth.session_token=synthetic-session; Path=/',
            },
          }
        );
      if (path.endsWith('/sign-out')) {
        if (pendingSignOut) return pendingSignOut;
        currentSession = null;
        return json({ success: true });
      }
      if (path.includes('/organization/')) {
        const pending = pendingOrganizations.get(path);
        if (pending) return pending;
        if (!currentSession)
          return new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), { status: 401 });
        const org = organization(currentSession.user.id);
        return json(path.endsWith('/list') ? [org] : org);
      }
      throw new Error(`Unexpected request: ${path}`);
    });
    client = createLodyAuthClient({ disableDefaultFetchPlugins: true });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const validSession = session('alice');

  it.each(['setActive', 'acceptInvitation'] as const)(
    'refreshes the active organization after %s',
    async (mutation) => {
      currentSession = session('alice');
      await mount();
      pendingOrganizations.set(
        '/api/auth/organization/get-full-organization',
        Promise.resolve(json(organization('updated')))
      );
      await act(async () => {
        if (mutation === 'setActive')
          await client.organization.setActive({ organizationId: 'org-updated' });
        else await client.organization.acceptInvitation({ invitationId: 'synthetic-invitation' });
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(active.data?.id).toBe('org-updated');
      expect(requests).toContain(
        `/api/auth/organization/${mutation === 'setActive' ? 'set-active' : 'accept-invitation'}`
      );
    }
  );

  it('sends zero organization requests during anonymous mount and pending login, then loads after authentication', async () => {
    await mount();
    expect(organizationRequests()).toEqual([]);
    expect(list.data).toBeNull();
    expect(active.data).toBeNull();
    const waiting = deferred<Response>();
    pendingSession = waiting.promise;
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = client.$store.atoms.session.get().refetch();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(organizationRequests()).toEqual([]);
    currentSession = session('alice');
    pendingSession = undefined;
    await act(async () => {
      waiting.resolve(json(currentSession));
      await refresh;
    });
    expect(organizationRequests().sort()).toEqual([
      '/api/auth/organization/get-full-organization',
      '/api/auth/organization/list',
    ]);
    expect(list.data?.[0]?.id).toBe('org-alice');
    expect(active.data?.id).toBe('org-alice');
  });

  it('clears at logout intent, rejects retained refetches and ignores responses arriving after logout', async () => {
    currentSession = session('alice');
    await mount();
    const lateList = deferred<Response>();
    const lateActive = deferred<Response>();
    pendingOrganizations.set('/api/auth/organization/list', lateList.promise);
    pendingOrganizations.set('/api/auth/organization/get-full-organization', lateActive.promise);
    let refetch!: Promise<unknown>;
    await act(async () => {
      refetch = Promise.all([list.refetch(), active.refetch()]);
    });
    await act(async () => {
      await signOutWithoutRedirect(client);
    });
    expect(list.data).toBeNull();
    expect(active.data).toBeNull();
    const before = [...organizationRequests()];
    await act(async () => {
      await Promise.all([list.refetch(), active.refetch()]);
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(organizationRequests()).toEqual(before);
    await act(async () => {
      lateList.resolve(json([organization('alice')]));
      lateActive.resolve(json(organization('alice')));
      await refetch;
    });
    expect(list.data).toBeNull();
    expect(active.data).toBeNull();
  });

  it('loads the new account without joining old requests and rejects late old successes and errors', async () => {
    currentSession = session('alice');
    await mount();
    const lateList = deferred<Response>();
    const lateActive = deferred<Response>();
    pendingOrganizations.set('/api/auth/organization/list', lateList.promise);
    pendingOrganizations.set('/api/auth/organization/get-full-organization', lateActive.promise);
    let oldRefresh!: Promise<unknown>;
    await act(async () => {
      oldRefresh = Promise.all([list.refetch(), active.refetch()]);
    });
    pendingOrganizations.clear();
    currentSession = session('bob');
    await refreshSession();
    expect(list.data?.[0]?.id).toBe('org-bob');
    expect(active.data?.id).toBe('org-bob');
    await act(async () => {
      lateList.resolve(json([organization('alice')]));
      lateActive.resolve(new Response(JSON.stringify({ code: 'UNAUTHORIZED' }), { status: 401 }));
      await oldRefresh;
    });
    expect(list.data?.[0]?.id).toBe('org-bob');
    expect(active.data?.id).toBe('org-bob');
    expect(active.error).toBeNull();
  });

  it('holds logout even when its old session was still unknown at logout intent, then admits a new login', async () => {
    const oldSession = deferred<Response>();
    const signOutResponse = deferred<Response>();
    pendingSession = oldSession.promise;
    pendingSignOut = signOutResponse.promise;
    await mount();
    let logout!: ReturnType<typeof signOutWithoutRedirect>;
    await act(async () => {
      logout = signOutWithoutRedirect(client);
    });
    await act(async () => {
      oldSession.resolve(json(session('alice')));
    });
    expect(organizationRequests()).toEqual([]);
    expect(list.data).toBeNull();
    expect(active.data).toBeNull();
    pendingSession = undefined;
    await act(async () => {
      signOutResponse.resolve(json({ success: true }));
      await logout;
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(organizationRequests()).toEqual([]);
    currentSession = session('bob');
    await refreshSession();
    expect(list.data?.[0]?.id).toBe('org-bob');
    expect(active.data?.id).toBe('org-bob');
  });

  it('does not reopen when sign-out finishes before the pre-logout session response', async () => {
    currentSession = session('alice');
    await mount();
    const before = [...organizationRequests()];
    const oldSession = deferred<Response>();
    pendingSession = oldSession.promise;
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = client.$store.atoms.session.get().refetch();
    });
    pendingSession = undefined;
    await act(async () => {
      await client.signOut();
    });
    await act(async () => {
      oldSession.resolve(json(session('alice')));
      await refresh;
    });
    expect(organizationRequests()).toEqual(before);
    expect(list.data).toBeNull();
    expect(active.data).toBeNull();
    currentSession = session('bob');
    await refreshSession();
    expect(active.data?.id).toBe('org-bob');
  });

  it('keeps a new logout intent closed while the next account is still signing in', async () => {
    currentSession = session('alice');
    await mount();
    await act(async () => {
      await client.signOut();
      await vi.advanceTimersByTimeAsync(10);
    });
    const before = [...organizationRequests()];
    const nextSession = deferred<Response>();
    pendingSession = nextSession.promise;
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = client.$store.atoms.session.get().refetch();
    });
    const logoutResponse = deferred<Response>();
    pendingSignOut = logoutResponse.promise;
    let logout!: ReturnType<typeof client.signOut>;
    await act(async () => {
      logout = client.signOut();
    });
    await act(async () => {
      nextSession.resolve(json(session('bob')));
      await refresh;
    });
    expect(organizationRequests()).toEqual(before);
    pendingSession = undefined;
    currentSession = session('bob');
    await act(async () => {
      logoutResponse.resolve(new Response(JSON.stringify({ code: 'FAILED' }), { status: 503 }));
      await logout;
    });
    expect(organizationRequests()).toEqual(before);
    expect(list.data).toBeNull();
    expect(active.data).toBeNull();
  });

  it('does not let a retained session error bypass logout', async () => {
    currentSession = session('alice');
    await mount();
    pendingSession = Promise.resolve(
      new Response(JSON.stringify({ code: 'UNAVAILABLE' }), { status: 503 })
    );
    await refreshSession();
    expect(client.$store.atoms.session.get().data?.user.id).toBe('alice');
    expect(client.$store.atoms.session.get().error?.status).toBe(503);
    const before = [...organizationRequests()];
    const oldSession = deferred<Response>();
    pendingSession = oldSession.promise;
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = client.$store.atoms.session.get().refetch();
    });
    pendingSession = undefined;
    await act(async () => {
      await client.signOut();
      oldSession.resolve(json(session('alice')));
      await refresh;
    });
    expect(organizationRequests()).toEqual(before);
    expect(active.data).toBeNull();
  });

  it('recovers a new explicit login when anonymous verification failed with the old owner unknown', async () => {
    const oldSession = deferred<Response>();
    pendingSession = oldSession.promise;
    await mount();
    pendingSession = Promise.resolve(
      new Response(JSON.stringify({ code: 'UNAVAILABLE' }), { status: 503 })
    );
    await act(async () => {
      await client.signOut();
    });
    expect(organizationRequests()).toEqual([]);
    pendingSession = undefined;
    currentSession = session('bob');
    await act(async () => {
      await client.signIn.email({ email: 'bob@example.test', password: 'synthetic-password' });
    });
    expect(list.data?.[0]?.id).toBe('org-bob');
    expect(active.data?.id).toBe('org-bob');
  });

  it('keeps existing data visible when a session check interrupts an organization refetch', async () => {
    currentSession = session('alice');
    await mount();
    const oldList = deferred<Response>();
    const oldActive = deferred<Response>();
    pendingOrganizations.set('/api/auth/organization/list', oldList.promise);
    pendingOrganizations.set('/api/auth/organization/get-full-organization', oldActive.promise);
    let oldRefresh!: Promise<unknown>;
    await act(async () => {
      oldRefresh = Promise.all([list.refetch(), active.refetch()]);
    });
    const checking = deferred<Response>();
    pendingSession = checking.promise;
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = client.$store.atoms.session.get().refetch();
    });
    expect(list.data?.[0]?.id).toBe('org-alice');
    expect(active.data?.id).toBe('org-alice');
    expect(list.isPending).toBe(false);
    expect(active.isPending).toBe(false);
    pendingOrganizations.clear();
    await act(async () => {
      checking.resolve(json(currentSession));
      await refresh;
    });
    await act(async () => {
      oldList.resolve(json([organization('stale')]));
      oldActive.resolve(json(organization('stale')));
      await oldRefresh;
    });
    expect(list.data?.[0]?.id).toBe('org-alice');
    expect(active.data?.id).toBe('org-alice');
  });

  it('pauses requests during same-account verification without clearing the workspace or reloading it', async () => {
    currentSession = session('alice');
    await mount();
    const before = [...organizationRequests()];
    const checking = deferred<Response>();
    pendingSession = checking.promise;
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = client.$store.atoms.session.get().refetch();
    });
    await act(async () => {
      await Promise.all([list.refetch(), active.refetch()]);
    });
    expect(organizationRequests()).toEqual(before);
    expect(list.data?.[0]?.id).toBe('org-alice');
    expect(active.data?.id).toBe('org-alice');
    expect(list.isPending).toBe(false);
    await act(async () => {
      checking.resolve(json(currentSession));
      await refresh;
    });
    expect(organizationRequests()).toEqual(before);
    expect(active.data?.id).toBe('org-alice');
  });

  it('fences the credential-switch window while a new session is being verified', async () => {
    currentSession = session('alice');
    await mount();
    const before = [...organizationRequests()];
    const checking = deferred<Response>();
    pendingSession = checking.promise;
    currentSession = session('bob');
    let refresh!: Promise<void>;
    await act(async () => {
      refresh = client.$store.atoms.session.get().refetch();
    });
    await act(async () => {
      await Promise.all([list.refetch(), active.refetch()]);
    });
    expect(organizationRequests()).toEqual(before);
    expect(active.data?.id).toBe('org-alice');
    await act(async () => {
      checking.resolve(json(currentSession));
      await refresh;
    });
    expect(list.data?.[0]?.id).toBe('org-bob');
    expect(active.data?.id).toBe('org-bob');
  });

  it('refuses mismatched account/session identity', async () => {
    currentSession = session('alice');
    currentSession.session.userId = 'bob';
    await mount();
    expect(organizationRequests()).toEqual([]);
    expect(list.data).toBeNull();
    expect(active.data).toBeNull();
  });
});

describe('session request timeout recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(async () => {
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('aborts a stalled cold-start get-session request and recovers on supervisor retry', async () => {
    const valid = session('alice');
    let attempts = 0;
    const abortedSignals: boolean[] = [];

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        'https://auth.example.test'
      ).pathname;
      if (!path.endsWith('/get-session')) {
        throw new Error(`Unexpected request: ${path}`);
      }
      attempts += 1;
      if (attempts === 1) {
        const stalled = deferred<Response>();
        init?.signal?.addEventListener(
          'abort',
          () => {
            abortedSignals.push(true);
          },
          { once: true }
        );
        return abortableResponse(stalled.promise, init?.signal);
      }
      return json(valid);
    });

    const client = createLodyAuthClient({
      disableDefaultFetchPlugins: true,
      disableCrossDomain: true,
    });
    const supervisor = createStableSessionSupervisor(client);
    supervisor.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    expect(supervisor.getSnapshot().isPending).toBe(true);

    await vi.advanceTimersByTimeAsync(DEFAULT_GET_SESSION_TIMEOUT_MS);
    expect(abortedSignals).toEqual([true]);
    expect(supervisor.getSnapshot().isRetrying).toBe(true);
    expect(supervisor.getSnapshot().confirmedUnauthenticated).toBe(false);
    expect(describeBootRequestError(client.$store.atoms.session.get().error).kind).toBe('network');

    await vi.advanceTimersByTimeAsync(300);
    expect(attempts).toBe(2);
    expect(supervisor.getSnapshot().isPending).toBe(false);
    expect(supervisor.getSnapshot().isRetrying).toBe(false);
    expect(supervisor.getSnapshot().error).toBeNull();
    expect(supervisor.getSnapshot().data?.user.id).toBe('alice');

    supervisor.stop();
  });

  it('keeps an authenticated session alive when a later get-session refresh times out', async () => {
    const valid = session('alice');
    let stallNext = false;
    let attempts = 0;

    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        'https://auth.example.test'
      ).pathname;
      if (!path.endsWith('/get-session')) {
        throw new Error(`Unexpected request: ${path}`);
      }
      attempts += 1;
      if (stallNext) {
        stallNext = false;
        return abortableResponse(deferred<Response>().promise, init?.signal);
      }
      return json(valid);
    });

    const client = createLodyAuthClient({
      disableDefaultFetchPlugins: true,
      disableCrossDomain: true,
    });
    const supervisor = createStableSessionSupervisor(client);
    supervisor.start();

    await vi.advanceTimersByTimeAsync(0);
    expect(supervisor.getSnapshot().data?.user.id).toBe('alice');

    stallNext = true;
    const refresh = client.$store.atoms.session.get().refetch();
    await vi.advanceTimersByTimeAsync(DEFAULT_GET_SESSION_TIMEOUT_MS);
    await refresh;

    expect(supervisor.getSnapshot().data?.user.id).toBe('alice');
    expect(supervisor.getSnapshot().confirmedUnauthenticated).toBe(false);
    expect(supervisor.getSnapshot().isRetrying).toBe(true);

    await vi.advanceTimersByTimeAsync(300);
    expect(attempts).toBe(3);
    expect(supervisor.getSnapshot().data?.user.id).toBe('alice');
    expect(supervisor.getSnapshot().isRetrying).toBe(false);
    expect(supervisor.getSnapshot().error).toBeNull();

    supervisor.stop();
  });

  it('leaves non-session requests unbounded and propagates explicit caller aborts', async () => {
    const slowOrg = deferred<Response>();
    const wrappedFetch = createSessionTimeoutFetch({
      timeoutMs: 1_000,
      fetchImpl: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/organization/list')) {
          return abortableResponse(slowOrg.promise, init?.signal);
        }
        return abortableResponse(deferred<Response>().promise, init?.signal);
      },
    });

    const orgPromise = wrappedFetch('https://auth.example.test/api/auth/organization/list');
    await vi.advanceTimersByTimeAsync(5_000);
    slowOrg.resolve(json([organization('alice')]));
    const orgResponse = await orgPromise;
    expect(orgResponse.ok).toBe(true);

    const caller = new AbortController();
    const abortedSession = wrappedFetch('https://auth.example.test/api/auth/get-session', {
      signal: caller.signal,
    });
    caller.abort();
    await expect(abortedSession).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('invokes globalThis.fetch with globalThis as receiver for WebKit Window.fetch compatibility', async () => {
    const receivers: unknown[] = [];
    vi.stubGlobal('fetch', function (this: unknown) {
      receivers.push(this);
      if (this !== globalThis) {
        throw new TypeError('Can only call Window.fetch on instances of Window');
      }
      return Promise.resolve(json(session('alice')));
    });

    const wrappedFetch = createSessionTimeoutFetch({ timeoutMs: 1_000 });
    const sessionRes = await wrappedFetch('https://auth.example.test/api/auth/get-session');
    const orgRes = await wrappedFetch('https://auth.example.test/api/auth/organization/list');

    expect(sessionRes.ok).toBe(true);
    expect(orgRes.ok).toBe(true);
    expect(receivers).toEqual([globalThis, globalThis]);
  });
});
