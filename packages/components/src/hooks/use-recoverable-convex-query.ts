import { useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import * as ConvexReact from 'convex/react';
import { getFunctionName, type FunctionReference } from 'convex/server';
import { convexToJson, type Value } from 'convex/values';
import { isConvexUnauthenticatedError } from '@lody/shared';
import { redactedTelemetryException } from '@lody/platform/telemetry';
import { useAuthenticatedConvex } from './use-authenticated-convex';
import { isTransientConvexQueryError } from '@/lib/authed-convex-query';
import { recordClientError } from '@/lib/client-log';
import { deferredPostHog } from '@/lib/deferred-posthog';

type QuerySnapshot = {
  authSessionId: string | null;
  queryKey: string;
  value: unknown;
};

const QUERY_RETRY_DELAYS_MS = [1_000, 2_000, 4_000] as const;
const QUERY_HEALTHY_RESET_MS = 30_000;

const RETAINABLE_QUERY_PREFIXES = ['usage:'] as const;
const RETAINABLE_QUERY_NAMES = new Set([
  'feedback:listMine',
  'referrals:getOverview',
  'referrals:listLedger',
  'github:getWorkspaceRepositories',
  'github:listWorkspaceReposWithStatus',
  'github:getPrCacheVersions',
  'cloudMachines:listReadyForWorkspace',
  'inbox:listMine',
]);

/** Fail-closed allowlist of non-sensitive UI read queries safe for remount SWR retention. */
export function isRetainableAcrossRemount(queryName: string): boolean {
  if (RETAINABLE_QUERY_NAMES.has(queryName)) return true;
  return RETAINABLE_QUERY_PREFIXES.some((prefix) => queryName.startsWith(prefix));
}

type QuerySource = {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => unknown;
  canRetainSnapshot: () => boolean;
  retain: () => () => void;
  retry: () => void;
};

const querySources = new WeakMap<ConvexReact.ConvexReactClient, Map<string, QuerySource>>();
const getSkippedSnapshot = () => undefined;
const subscribeSkipped = () => () => {};

function reportCloudQueryError(queryName: string, error: Error) {
  try {
    recordClientError('cloud.query_error', error, { queryName });
  } catch {
    // Client logging is best-effort and must never disrupt query observation.
  }
  try {
    const properties = redactedTelemetryException({ source: 'captureException' }, error);
    const diagnostic = new Error(properties.error_code);
    diagnostic.name = properties.error_type;
    diagnostic.stack = undefined;
    deferredPostHog.captureException(diagnostic, properties);
  } catch {
    // Analytics is side-effect-only: must never throw into product code.
  }
}

/** One watch and retry budget per client/session/query, shared by all consumers.
 * Dropping just one hook's subscription cannot retry a query that other hooks
 * still watch: Convex deduplicates those subscriptions and retains the error. */
function getQuerySource(
  client: ConvexReact.ConvexReactClient,
  key: string,
  queryName: string,
  query: FunctionReference<'query'>,
  args: Record<string, Value>
): QuerySource {
  let sources = querySources.get(client);
  if (!sources) {
    sources = new Map();
    querySources.set(client, sources);
  }
  const existing = sources.get(key);
  if (existing) return existing;

  const registry = sources;
  const listeners = new Set<() => void>();
  let result: unknown;
  // Preserve useQuery's synchronous cache hit on the first render. Errors are
  // classified after subscribing, where retry scheduling is safe.
  try {
    result = client.watchQuery(query, args).localQueryResult();
  } catch {
    result = undefined;
  }
  let unsubscribe: (() => void) | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let healthyTimer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let pendingRetryDelay: number | undefined;
  let generation = 0;
  let owners = 0;
  let serverFailure = false;
  let awaitingFreshResult = false;
  let reportedError = false;

  function publish(value: unknown) {
    if (Object.is(result, value)) return;
    result = value;
    for (const listener of listeners) listener();
  }

  function stopWatch() {
    generation += 1;
    unsubscribe?.();
    unsubscribe = undefined;
  }

  function scheduleRetry() {
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      pendingRetryDelay = undefined;
      startWatch(true);
    }, pendingRetryDelay);
  }

  function startWatch(waitForUpdate: boolean) {
    awaitingFreshResult = waitForUpdate;
    const watchGeneration = ++generation;
    const watch = client.watchQuery(query, args);
    const read = () => {
      if (watchGeneration !== generation) return;
      let value: unknown;
      try {
        value = watch.localQueryResult();
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        value = error;
      }
      if (value !== undefined) awaitingFreshResult = false;

      if (value === undefined || value instanceof Error) {
        clearTimeout(healthyTimer);
        healthyTimer = undefined;
      }
      if (value instanceof Error) {
        if (isTransientConvexQueryError(value) && attempts < QUERY_RETRY_DELAYS_MS.length) {
          serverFailure = true;
          pendingRetryDelay = QUERY_RETRY_DELAYS_MS[attempts++];
          stopWatch();
          // Do not reuse stale authorization rows after a server failure.
          publish(undefined);
          scheduleRetry();
          return;
        }
        if (!isConvexUnauthenticatedError(value) && !reportedError) {
          reportedError = true;
          reportCloudQueryError(queryName, value);
        }
      } else if (value !== undefined && attempts > 0 && healthyTimer === undefined) {
        healthyTimer = setTimeout(() => {
          healthyTimer = undefined;
          attempts = 0;
        }, QUERY_HEALTHY_RESET_MS);
      }
      if (value !== undefined && !(value instanceof Error)) {
        serverFailure = false;
        reportedError = false;
      }
      publish(value);
    };
    unsubscribe = watch.onUpdate(read);
    // After a retry, the SDK can still hold the previous failed result until
    // the server acknowledges removal. Only a fresh update settles the retry.
    if (!waitForUpdate) read();
  }

  const source: QuerySource = {
    getSnapshot: () => result,
    retry: () => {
      if (listeners.size === 0) return;
      stopWatch();
      clearTimeout(retryTimer);
      clearTimeout(healthyTimer);
      retryTimer = healthyTimer = undefined;
      attempts = 0;
      serverFailure = true;
      reportedError = false;
      pendingRetryDelay = QUERY_RETRY_DELAYS_MS[0];
      publish(undefined);
      scheduleRetry();
    },
    canRetainSnapshot: () => !serverFailure,
    retain: () => {
      owners += 1;
      registry.set(key, source);
      return () => {
        owners -= 1;
        releaseIfUnused();
      };
    },
    subscribe: (listener) => {
      registry.set(key, source);
      listeners.add(listener);
      if (listeners.size === 1) {
        if (pendingRetryDelay !== undefined) scheduleRetry();
        else startWatch(awaitingFreshResult);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stopWatch();
        clearTimeout(retryTimer);
        clearTimeout(healthyTimer);
        retryTimer = healthyTimer = undefined;
        // Keep Strict Mode's immediate re-subscription on the same source.
        releaseIfUnused();
      };
    },
  };
  function releaseIfUnused() {
    queueMicrotask(() => {
      if (owners === 0 && listeners.size === 0 && registry.get(key) === source) {
        registry.delete(key);
      }
    });
  }
  registry.set(key, source);
  return source;
}

/**
 * A retained snapshot may only be reused for the same Better Auth session and the
 * same query. Check the snapshot itself first: `snapshot?.authSessionId` is
 * `undefined` when there is no snapshot, which would wrongly compare equal to an
 * absent `authSessionId` and then dereference null.
 */
function matchesSnapshot(
  snapshot: QuerySnapshot | null,
  authSessionId: string | null,
  queryKey: string
): snapshot is QuerySnapshot {
  return (
    snapshot !== null && snapshot.authSessionId === authSessionId && snapshot.queryKey === queryKey
  );
}

/**
 * Recover auth expiry through the central supervisor, retry opaque server
 * failures, and contain persistent or structured backend errors as `undefined`
 * so a cloud query failure never crashes the React render tree.
 */
export function useRecoverableConvexQuery<Query extends FunctionReference<'query'>>(
  query: Query,
  ...args: ConvexReact.OptionalRestArgsOrSkip<Query>
): Query['_returnType'] | undefined {
  return useOptionalRecoverableConvexQuery(query, ...args).data;
}

export function useOptionalRecoverableConvexQuery<Query extends FunctionReference<'query'>>(
  query: Query,
  ...args: ConvexReact.OptionalRestArgsOrSkip<Query>
): { data: Query['_returnType'] | undefined; error: Error | null; retry: () => void } {
  const { authSessionId, confirmedUnauthenticated, isAuthenticated, requestAuthRecovery } =
    useAuthenticatedConvex();
  const client = ConvexReact.useConvex();
  const queryClient = useContext(QueryClientContext);
  const callerSkipped = args[0] === 'skip';
  const skip = callerSkipped || !isAuthenticated;
  const argsObject = (args[0] === undefined || callerSkipped ? {} : args[0]) as Record<
    string,
    Value
  >;
  const queryName = getFunctionName(query);
  const serializedArgs = JSON.stringify(convexToJson(argsObject));
  const queryKey = `${queryName}:${serializedArgs}`;
  const retainable = isRetainableAcrossRemount(queryName);
  const swrKey = useMemo(
    () =>
      authSessionId ? (['convex-swr', authSessionId, queryName, serializedArgs] as const) : null,
    [authSessionId, queryName, serializedArgs]
  );
  const source = useMemo(
    () =>
      getQuerySource(
        client,
        JSON.stringify([authSessionId, queryKey]),
        queryName,
        query,
        argsObject
      ),
    // Match Convex's useQuery semantics: semantic argument equality owns the subscription.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, authSessionId, queryKey]
  );
  const result = useSyncExternalStore(
    skip ? subscribeSkipped : source.subscribe,
    skip ? getSkippedSnapshot : source.getSnapshot,
    getSkippedSnapshot
  ) as Query['_returnType'] | Error | undefined;
  useEffect(() => source.retain(), [source]);
  const snapshotRef = useRef<QuerySnapshot | null>(null);
  const authError = isConvexUnauthenticatedError(result) ? result : null;

  useEffect(() => {
    if (!authError || confirmedUnauthenticated) return;
    requestAuthRecovery();
  }, [authError, confirmedUnauthenticated, requestAuthRecovery]);

  useEffect(() => {
    if (
      queryClient &&
      swrKey &&
      ((result instanceof Error && !authError) || confirmedUnauthenticated)
    ) {
      queryClient.removeQueries({ queryKey: swrKey, exact: true });
      return;
    }
    if (skip || result === undefined || result instanceof Error) return;
    snapshotRef.current = {
      authSessionId,
      queryKey,
      value: result,
    };
    if (retainable && queryClient && swrKey) {
      // Envelope distinguishes an explicit `null` query result from a cache miss.
      queryClient.setQueryData<{ value: unknown }>(swrKey, { value: result });
    }
  }, [
    authError,
    authSessionId,
    confirmedUnauthenticated,
    queryClient,
    queryKey,
    result,
    retainable,
    skip,
    swrKey,
  ]);

  if (result instanceof Error) {
    if (!authError) return { data: undefined, error: result, retry: source.retry };
    const snapshot = snapshotRef.current;
    return {
      data:
        source.canRetainSnapshot() && matchesSnapshot(snapshot, authSessionId, queryKey)
          ? (snapshot.value as Query['_returnType'])
          : undefined,
      error: null,
      retry: source.retry,
    };
  }

  // Retain the last committed value whenever the subscription is transiently
  // skipped by a lost/refreshing auth state (offline blips, token refresh,
  // recovery). Without this, `skip` flapping true drops the query to
  // `undefined` and the sidebar churns — the private icon flickers and
  // teammates' rows flash out and back. We only fall through to `undefined`
  // when the caller explicitly skipped or the user is confirmed logged out
  // (where retaining stale team data would be wrong). The snapshot's
  // `authSessionId` + `queryKey` guard keeps this scoped to the same user and
  // query, so switching account/workspace never reuses a stale value.
  if (skip && !callerSkipped && !confirmedUnauthenticated) {
    const snapshot = snapshotRef.current;
    if (source.canRetainSnapshot() && matchesSnapshot(snapshot, authSessionId, queryKey)) {
      return { data: snapshot.value as Query['_returnType'], error: null, retry: source.retry };
    }
  }

  if (
    result === undefined &&
    !callerSkipped &&
    isAuthenticated &&
    !confirmedUnauthenticated &&
    retainable &&
    source.canRetainSnapshot() &&
    queryClient &&
    swrKey
  ) {
    const cached = queryClient.getQueryData<{ value: Query['_returnType'] }>(swrKey);
    if (cached !== undefined) {
      return { data: cached.value, error: null, retry: source.retry };
    }
  }

  return { data: result, error: null, retry: source.retry };
}

/** Public queries must run before authentication, so they cannot use the
 * authenticated query gate above, but they still share bounded retry and
 * non-throwing error containment so backend errors never crash render. */
export function useOptionalPublicConvexQuery<Query extends FunctionReference<'query'>>(
  query: Query,
  ...args: ConvexReact.OptionalRestArgsOrSkip<Query>
): { data: Query['_returnType'] | undefined; error: Error | null; retry: () => void } {
  const client = ConvexReact.useConvex();
  const skip = args[0] === 'skip';
  const argsObject = (args[0] === undefined || skip ? {} : args[0]) as Record<string, Value>;
  const queryName = getFunctionName(query);
  const serializedArgs = JSON.stringify(convexToJson(argsObject));
  const queryKey = `${queryName}:${serializedArgs}`;
  const source = useMemo(
    () =>
      getQuerySource(
        client,
        JSON.stringify(['__public__', queryKey]),
        queryName,
        query,
        argsObject
      ),
    // Match Convex's useQuery semantics: semantic argument equality owns the subscription.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, queryKey]
  );
  const result = useSyncExternalStore(
    skip ? subscribeSkipped : source.subscribe,
    skip ? getSkippedSnapshot : source.getSnapshot,
    getSkippedSnapshot
  ) as Query['_returnType'] | Error | undefined;
  useEffect(() => source.retain(), [source]);

  if (result instanceof Error) {
    return { data: undefined, error: result, retry: source.retry };
  }
  return { data: result, error: null, retry: source.retry };
}

export function usePublicConvexQuery<Query extends FunctionReference<'query'>>(
  query: Query,
  ...args: ConvexReact.OptionalRestArgsOrSkip<Query>
): Query['_returnType'] | undefined {
  return useOptionalPublicConvexQuery(query, ...args).data;
}
