import { writeCloudWorkspaceSnapshot } from './cloud-workspace-snapshot';
import { logoutPush } from './push-notifications';
import { createAuthClient } from 'better-auth/react';
import { withSessionGatedOrganizationQueries } from './organization-session-queries';
import { organizationClient } from 'better-auth/client/plugins';
import { convexClient, crossDomainClient } from '@convex-dev/better-auth/client/plugins';
import {
  clearAuthBootstrapSnapshot,
  clearStoredAuthToken,
  writeStoredAuthToken,
} from './auth-bootstrap';
import { getAuthResponseError, type AuthResponseError } from './auth-response';
import { deferredPostHog } from './deferred-posthog';
import { registerAuthClient } from './auth-client-singleton';
import { isLocalWorkspaceId } from '@lody/shared/platform-kind';
import { getAppCurrentPathWithSearch, replaceAppWindowLocation } from './app-location';
import { setLoginHintCookie } from './login-hint-cookie';
import { localWorkspacesSupported, writeLastLocalWorkspace } from './app-composition';
import { clearPreferredWorkspaceSlug } from './workspace';

type BetterAuthClientOptions = NonNullable<Parameters<typeof createAuthClient>[0]>;
type BetterAuthClientPlugin = NonNullable<BetterAuthClientOptions['plugins']>[number];

type CreateLodyAuthClientOptions<Plugins extends BetterAuthClientPlugin[]> = {
  additionalPlugins?: Plugins;
  disableDefaultFetchPlugins?: boolean;
  disableCrossDomain?: boolean;
  getSessionTimeoutMs?: number;
};

export const DEFAULT_GET_SESSION_TIMEOUT_MS = 15_000;

const isGetSessionRequest = (input: RequestInfo | URL): boolean => {
  const candidate =
    typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!candidate) return false;
  try {
    return new URL(candidate, 'http://localhost').pathname.endsWith('/get-session');
  } catch {
    return candidate.includes('/get-session');
  }
};

const createSessionTimeoutError = (timeoutMs: number): Error => {
  const error = new Error(`Session request timed out after ${timeoutMs}ms`);
  error.name = 'TimeoutError';
  return error;
};

export function createSessionTimeoutFetch(
  options: {
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  } = {}
): typeof fetch {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GET_SESSION_TIMEOUT_MS;
  return async (input, init) => {
    const fetchImpl: typeof fetch | undefined =
      options.fetchImpl ??
      (typeof globalThis.fetch === 'function'
        ? (req, reqInit) => globalThis.fetch(req, reqInit)
        : undefined);
    if (!fetchImpl) {
      throw new Error('No fetch implementation found');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !isGetSessionRequest(input)) {
      return fetchImpl(input, init);
    }
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    if (callerSignal?.aborted) {
      return fetchImpl(input, init);
    }
    const timeoutController = new AbortController();
    const forwardAbort = () => {
      timeoutController.abort(callerSignal?.reason);
    };
    callerSignal?.addEventListener('abort', forwardAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let fetchPromise: Promise<Response>;
    try {
      fetchPromise = Promise.resolve(
        fetchImpl(input, { ...init, signal: timeoutController.signal })
      );
      fetchPromise.catch(() => {});
    } catch (error) {
      callerSignal?.removeEventListener('abort', forwardAbort);
      throw error;
    }
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort();
        reject(createSessionTimeoutError(timeoutMs));
      }, timeoutMs);
    });
    try {
      return await Promise.race([fetchPromise, timeoutPromise]);
    } catch (error) {
      if (timedOut && !callerSignal?.aborted) {
        throw createSessionTimeoutError(timeoutMs);
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      callerSignal?.removeEventListener('abort', forwardAbort);
    }
  };
}

const sessionSignalPlugin = () => ({
  id: 'lody-session-signal',
  getActions: (_$fetch: unknown, $store: { notify: (signal: string) => void }) => ({
    updateSession: () => {
      $store.notify('$sessionSignal');
    },
  }),
});

const isEmailSignInRequest = (requestUrl: unknown, responseUrl?: unknown): boolean => {
  const candidate =
    requestUrl instanceof URL
      ? requestUrl.href
      : typeof requestUrl === 'string' && requestUrl.length > 0
        ? requestUrl
        : typeof responseUrl === 'string' && responseUrl.length > 0
          ? responseUrl
          : '';
  if (!candidate) return false;
  try {
    return new URL(candidate, 'http://localhost').pathname.endsWith('/sign-in/email');
  } catch {
    return candidate.includes('/sign-in/email');
  }
};

/**
 * `/sign-in/email` passes `callbackURL` pointing at `/email-verified?...` so Better Auth's
 * `sendOnSignIn` verification email lands on the verified page for unverified users. For already
 * verified users, Better Auth echoes `{ redirect: true, url: callbackURL }`, which would make its
 * built-in `redirectPlugin` race `window.location.href = '/email-verified'` against LoginPage's
 * own post-sign-in navigation. Runs in `fetchOptions.plugins` (before `redirectPlugin`).
 */
export const suppressEmailSignInRedirectFetchPlugin = {
  id: 'lody-suppress-email-sign-in-redirect',
  name: 'Suppress email sign-in auto redirect',
  hooks: {
    onSuccess(context: {
      request?: { url?: unknown };
      response?: { url?: unknown };
      data?: unknown;
    }) {
      if (
        isEmailSignInRequest(context.request?.url, context.response?.url) &&
        context.data &&
        typeof context.data === 'object' &&
        'redirect' in context.data
      ) {
        (context.data as { redirect?: boolean }).redirect = false;
      }
    },
  },
};

const createBaseLodyAuthClient = <const Plugins extends BetterAuthClientPlugin[] = []>(
  options: CreateLodyAuthClientOptions<Plugins> = {}
) => {
  const additionalPlugins = options.additionalPlugins ?? [];
  const crossDomainPlugin = options.disableCrossDomain
    ? (sessionSignalPlugin() as unknown as ReturnType<typeof crossDomainClient>)
    : crossDomainClient();

  const client = createAuthClient({
    baseURL: import.meta.env.VITE_CONVEX_SITE_URL,
    plugins: [
      organizationClient(),
      convexClient(),
      crossDomainPlugin,
      ...additionalPlugins,
    ] as const,
    fetchOptions: {
      customFetchImpl: createSessionTimeoutFetch({
        timeoutMs: options.getSessionTimeoutMs,
      }),
      plugins: [suppressEmailSignInRedirectFetchPlugin],
    },
    disableDefaultFetchPlugins: options.disableDefaultFetchPlugins || false,
  });
  return client;
};

export const createLodyAuthClient = <const Plugins extends BetterAuthClientPlugin[] = []>(
  options: CreateLodyAuthClientOptions<Plugins> = {}
) => {
  const base = createBaseLodyAuthClient(options);
  // Better Auth cannot reduce conditional plugin types for generic extra plugins.
  // The wrapper replaces base methods only; preserve the concrete plugin API.
  const client = withSessionGatedOrganizationQueries(
    base as unknown as LodyAuthClient,
    subscribeLocalAuthStateCleared
  ) as unknown as typeof base;
  // The singleton needs only the base client. Better Auth cannot reduce its
  // conditional plugin types until the caller supplies the concrete extra plugins.
  registerAuthClient(client as unknown as LodyAuthClient);
  return client;
};

export type LodyAuthClient = ReturnType<typeof createBaseLodyAuthClient<[]>>;

const AUTH_SESSION_INTENT_GENERATIONS = new WeakMap<object, number>();

export const getAuthSessionIntentGeneration = (authClient: LodyAuthClient): number =>
  AUTH_SESSION_INTENT_GENERATIONS.get(authClient) ?? 0;

const invalidateAuthSessionIntent = (authClient: LodyAuthClient): void => {
  AUTH_SESSION_INTENT_GENERATIONS.set(authClient, getAuthSessionIntentGeneration(authClient) + 1);
};

const localAuthStateClearedListeners = new Set<() => void>();

/** App-store owners subscribe for logout intent, before async auth state catches up. */
export function subscribeLocalAuthStateCleared(listener: () => void): () => void {
  localAuthStateClearedListeners.add(listener);
  return () => {
    localAuthStateClearedListeners.delete(listener);
  };
}

export const clearLocalAuthState = () => {
  clearStoredAuthToken();
  clearAuthBootstrapSnapshot();
  clearPreferredWorkspaceSlug();
  writeCloudWorkspaceSnapshot(null);
  if (typeof window !== 'undefined') {
    try {
      deferredPostHog.reset();
    } catch (error) {
      console.error('PostHog reset error:', error);
    }
  }
  setLoginHintCookie(false);
  for (const listener of localAuthStateClearedListeners) listener();
};

/** Another tab ended or replaced this login. Ends it in this tab only: the shared storage
 * may already hold the next account's login. */
export const dropReplacedAuthState = (authClient: LodyAuthClient) => {
  invalidateAuthSessionIntent(authClient);
  for (const listener of localAuthStateClearedListeners) listener();
};

export const persistAuthToken = (token: string) => {
  writeLastLocalWorkspace(null);
  writeStoredAuthToken(token);
};

/**
 * Whether the server actually ended the session. Local state is cleared either
 * way (see the fence below), so a caller that must not keep acting on the
 * previous identity — the desktop handoff's "use a different account", where the
 * session cookie is exactly what the next transfer would hand over — has to be
 * able to tell a failed sign-out from a successful one. Better Auth reports
 * transport failures by throwing and API failures in `response.error`; both
 * arrive here as `ok: false`.
 */
export type SignOutOutcome = { ok: true } | { ok: false; error: AuthResponseError };

export const signOutWithoutRedirect = async (
  authClient: LodyAuthClient
): Promise<SignOutOutcome> => {
  // Fence token requests at logout intent, before Better Auth's async sign-out
  // updates useSession(). Otherwise a token request that completes in that
  // network window can still authenticate Convex as the previous user.
  const pushCleanup = logoutPush();
  invalidateAuthSessionIntent(authClient);
  // Revoke local owners synchronously; provider cleanup must not delay logout intent.
  clearLocalAuthState();
  try {
    await pushCleanup;
  } catch {
    console.warn('Push cleanup failed during sign out');
  }

  try {
    const response = await authClient.signOut();
    const responseError = getAuthResponseError(response);
    if (responseError) {
      console.error('Sign out error:', responseError);
      return { ok: false, error: responseError };
    }
    return { ok: true };
  } catch (error) {
    console.error('Sign out error:', error);
    return {
      ok: false,
      error: { message: error instanceof Error ? error.message : String(error) },
    };
  }
};

export const signOutWithAuthClient = async (authClient: LodyAuthClient) => {
  await signOutWithoutRedirect(authClient);
  const currentRoot = getAppCurrentPathWithSearch().split('?')[0]?.split('/')[1] ?? '';
  if (
    currentRoot === 'login' ||
    isLocalWorkspaceId(currentRoot) ||
    (currentRoot === '' && localWorkspacesSupported())
  ) {
    return;
  }
  replaceAppWindowLocation(`${import.meta.env.BASE_URL}login`);
};
