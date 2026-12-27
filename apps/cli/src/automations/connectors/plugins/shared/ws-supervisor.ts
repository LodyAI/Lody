import {
  Deferred,
  Effect,
  Exit,
  Layer,
  ManagedRuntime,
  Ref,
  Result,
  Scheduler,
  Scope,
} from 'effect';
import type WebSocket from 'ws';
import type { BotConnectionRuntimeStatus } from '@lody/shared';
import { resolveProxyAgentCore } from '@/utils/proxy-core';

export interface ManagedWsSocketLike<TRawMessage = unknown> {
  readonly readyState: number;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: TRawMessage) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  removeAllListeners(): this;
}

/**
 * Discriminated WebSocket supervisor state.
 *
 * `handshaking` holds the active `{ generation, socket }` tuple before the provider
 * protocol completes its READY/RESUMED handshake so pre-ready frames (e.g. Discord
 * IDENTIFY/RESUME/HEARTBEAT) are still generation-fenced against stale sockets.
 */
export type ManagedWsState<TSocket> =
  | { readonly _tag: 'disconnected' }
  | { readonly _tag: 'connecting'; readonly attempt: number; readonly error?: string }
  | {
      readonly _tag: 'handshaking';
      readonly generation: number;
      readonly socket: TSocket;
      readonly attempt: number;
      readonly error?: string;
    }
  | {
      readonly _tag: 'connected';
      readonly generation: number;
      readonly socket: TSocket;
    }
  | { readonly _tag: 'reconnecting'; readonly attempt: number; readonly error: string }
  | { readonly _tag: 'error'; readonly error: string; readonly attempt?: number }
  | { readonly _tag: 'closed' };

interface ManagedWsMeta {
  readonly lastConnectedAt: number | undefined;
  readonly hasEverConnected: boolean;
  readonly generation: number;
}

/**
 * Single discriminated lifecycle owner for `ManagedWsClient`, replacing parallel
 * nullable scope/promise flags so `start()` and `close()` serialize cleanly.
 */
type ClientLifecycle =
  | { readonly _tag: 'idle' }
  | { readonly _tag: 'running'; readonly seq: number; readonly scope: Scope.Closeable }
  | { readonly _tag: 'closing_run'; readonly seq: number; readonly promise: Promise<void> }
  | { readonly _tag: 'closed'; readonly promise: Promise<void> };

export function projectManagedWsStatus<TSocket>(
  connectionId: string,
  state: ManagedWsState<TSocket>,
  meta: Pick<ManagedWsMeta, 'lastConnectedAt' | 'hasEverConnected'>
): BotConnectionRuntimeStatus {
  const lastError = 'error' in state ? state.error : undefined;
  const attempt = 'attempt' in state ? state.attempt : undefined;
  const wireState: BotConnectionRuntimeStatus['state'] =
    state._tag === 'closed'
      ? 'disconnected'
      : state._tag === 'handshaking'
        ? meta.hasEverConnected
          ? 'reconnecting'
          : 'connecting'
        : state._tag;
  return {
    connectionId,
    state: wireState,
    ...(meta.lastConnectedAt !== undefined ? { lastConnectedAt: meta.lastConnectedAt } : {}),
    ...(lastError ? { lastError } : {}),
    ...(attempt && attempt > 0 ? { reconnectAttempts: attempt } : {}),
  };
}

/**
 * Detaches all listeners and terminates a WebSocket safely.
 *
 * Invariant: `removeAllListeners()` MUST immediately be followed by a permanent no-op
 * `'error'` listener before `terminate()` so async close/reset errors emitted by `ws`
 * never crash the Node process with an unhandled `'error'` event.
 */
export function terminateManagedSocket<
  TSocket extends Pick<ManagedWsSocketLike, 'removeAllListeners' | 'on' | 'terminate'>,
>(socket: TSocket): void {
  socket.removeAllListeners();
  socket.on('error', () => {});
  try {
    socket.terminate();
  } catch {
    return;
  }
}

export function isCurrentManagedSocket<TSocket>(
  state: ManagedWsState<TSocket>,
  generation: number,
  socket: TSocket,
  options?: { readonly allowHandshaking?: boolean }
): boolean {
  if (state._tag === 'connected') {
    return state.generation === generation && state.socket === socket;
  }
  if (options?.allowHandshaking && state._tag === 'handshaking') {
    return state.generation === generation && state.socket === socket;
  }
  return false;
}

export function acquireManagedSocket<
  TSocket extends ManagedWsSocketLike<TRawMessage>,
  TRawMessage,
  TSocketErr,
>(args: {
  readonly url: string;
  readonly createWebSocket: (url: string, options: WebSocket.ClientOptions) => TSocket;
  readonly opened: Deferred.Deferred<void, TSocketErr>;
  readonly closed: Deferred.Deferred<never, TSocketErr>;
  readonly onMessage: (socket: TSocket, raw: TRawMessage) => void;
  readonly makeConnectError: (cause: unknown) => TSocketErr;
  readonly makeSocketError: (args: { readonly isOpen: boolean; readonly error: Error }) => {
    readonly message: string;
    readonly failError?: TSocketErr;
  };
  readonly makeCloseError: (args: {
    readonly isOpen: boolean;
    readonly code: number;
    readonly lastError: string | undefined;
  }) => TSocketErr;
}): Effect.Effect<TSocket, TSocketErr, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.try({
      try: () => {
        const proxy = resolveProxyAgentCore(args.url);
        const socket = args.createWebSocket(args.url, proxy.agent ? { agent: proxy.agent } : {});
        let isOpen = false;
        let lastError: string | undefined;
        try {
          socket.on('open', () => {
            if (isOpen) return;
            isOpen = true;
            Deferred.doneUnsafe(args.opened, Exit.void);
          });
          socket.on('message', (raw) => {
            if (isOpen) args.onMessage(socket, raw);
          });
          socket.on('error', (err) => {
            const classified = args.makeSocketError({ isOpen, error: err });
            if (!isOpen && classified.failError !== undefined) {
              Deferred.doneUnsafe(args.opened, Exit.fail(classified.failError));
            } else {
              lastError = classified.message;
            }
          });
          socket.on('close', (code) => {
            const closeError = args.makeCloseError({ isOpen, code, lastError });
            if (!isOpen) {
              Deferred.doneUnsafe(args.opened, Exit.fail(closeError));
              return;
            }
            Deferred.doneUnsafe(args.closed, Exit.fail(closeError));
          });
        } catch (cause) {
          terminateManagedSocket(socket);
          throw cause;
        }
        return socket;
      },
      catch: args.makeConnectError,
    }),
    (socket) => Effect.sync(() => terminateManagedSocket(socket))
  );
}

export interface ManagedWsSessionContext<TSocket> {
  readonly generation: number;
  readonly attempt: number;
  readonly markHandshaking: (socket: TSocket) => Effect.Effect<boolean>;
  readonly markConnected: (socket: TSocket) => Effect.Effect<boolean>;
  readonly isCurrentSocket: (
    socket: TSocket,
    options?: { readonly allowHandshaking?: boolean }
  ) => Effect.Effect<boolean>;
  readonly notifyInitialConnected: Effect.Effect<void>;
}

export type ManagedWsRetryDecision =
  | { readonly kind: 'stop'; readonly error: string }
  | { readonly kind: 'retry'; readonly error: string; readonly delayMs: number };

export interface ManagedWsClient {
  getRuntimeStatus(): BotConnectionRuntimeStatus;
  start(): Promise<void>;
  close(): Promise<void>;
}

export interface CreateManagedWsClientOptions<TSocket, TResources, TFailure> {
  readonly connectionId: string;
  readonly now?: () => number;
  readonly onStatusChange?: (status: BotConnectionRuntimeStatus) => void;
  /** Acquires supervisor-scoped resources shared across reconnect attempts (e.g. fragment caches). */
  readonly acquireResources: Effect.Effect<TResources, never, Scope.Scope>;
  /** Executes a single scoped connection attempt (endpoint lookup, socket open, handshake, steady-state). */
  readonly runAttempt: (
    resources: TResources,
    session: ManagedWsSessionContext<TSocket>
  ) => Effect.Effect<void, TFailure, Scope.Scope>;
  /** Decides whether a failed attempt terminates the supervisor or sleeps and retries. */
  readonly decideRetry: (args: {
    readonly failure: TFailure;
    readonly resources: TResources;
    readonly reconnectAttempts: number;
  }) => Effect.Effect<ManagedWsRetryDecision>;
}

/**
 * Effect v4 WebSocket supervisor shared by push-based channel plugins (Feishu, Discord).
 *
 * Owns `ManagedRuntime`, scoped teardown on `close()`, serialized `start()` restarts,
 * monotonically increasing socket generations, status projection, and outer reconnect
 * supervision while keeping wire framing, auth, and heartbeat protocols 100% plugin-local.
 */
export function createManagedWsClient<TSocket, TResources, TFailure>(
  options: CreateManagedWsClientOptions<TSocket, TResources, TFailure>
): ManagedWsClient {
  const now = options.now ?? Date.now;
  const scheduler = new Scheduler.MixedScheduler('sync');
  const runtime = ManagedRuntime.make(Layer.succeed(Scheduler.Scheduler, scheduler));
  const clientScope = Scope.makeUnsafe('sequential');
  const stateRef = Ref.makeUnsafe<ManagedWsState<TSocket>>({ _tag: 'disconnected' });
  const metaRef = Ref.makeUnsafe<ManagedWsMeta>({
    lastConnectedAt: undefined,
    hasEverConnected: false,
    generation: 0,
  });

  let lifecycle: ClientLifecycle = { _tag: 'idle' };
  let startSequence = 0;

  const getRuntimeStatus = (): BotConnectionRuntimeStatus =>
    projectManagedWsStatus(options.connectionId, Ref.getUnsafe(stateRef), Ref.getUnsafe(metaRef));

  const transition = Effect.fnUntraced(function* (next: ManagedWsState<TSocket>) {
    const prev = yield* Ref.getAndUpdate(stateRef, (cur) => (cur._tag === 'closed' ? cur : next));
    if (prev._tag === 'closed') return false;
    const prevMeta = yield* Ref.get(metaRef);
    const prevStatus = projectManagedWsStatus(options.connectionId, prev, prevMeta);
    let nextMeta = prevMeta;
    if (next._tag === 'connected') {
      nextMeta = {
        ...prevMeta,
        lastConnectedAt: now(),
        hasEverConnected: true,
      };
      yield* Ref.set(metaRef, nextMeta);
    }
    const nextStatus = projectManagedWsStatus(options.connectionId, next, nextMeta);
    if (prevStatus.state !== nextStatus.state || prevStatus.lastError !== nextStatus.lastError) {
      yield* Effect.sync(() => {
        try {
          options.onStatusChange?.(nextStatus);
        } catch {
          return;
        }
      });
    }
    return true;
  });

  const runSupervisor = Effect.fnUntraced(function* (initialAttempt: Deferred.Deferred<void>) {
    const resources = yield* options.acquireResources;
    let reconnectAttempts = 0;

    while (true) {
      if ((yield* Ref.get(stateRef))._tag === 'closed') return;

      const generation = yield* Ref.modify(metaRef, (m) => {
        const next = m.generation + 1;
        return [next, { ...m, generation: next }] as const;
      });
      const attempt = reconnectAttempts;

      const session: ManagedWsSessionContext<TSocket> = {
        generation,
        attempt,
        markHandshaking: (socket) =>
          transition({ _tag: 'handshaking', generation, socket, attempt }),
        markConnected: (socket) =>
          Effect.gen(function* () {
            const applied = yield* transition({ _tag: 'connected', generation, socket });
            if (!applied) return false;
            return isCurrentManagedSocket(yield* Ref.get(stateRef), generation, socket);
          }),
        isCurrentSocket: (socket, opts) =>
          Ref.get(stateRef).pipe(
            Effect.map((state) => isCurrentManagedSocket(state, generation, socket, opts))
          ),
        notifyInitialConnected: Effect.sync(() => {
          reconnectAttempts = 0;
        }).pipe(Effect.andThen(Deferred.succeed(initialAttempt, undefined)), Effect.asVoid),
      };

      const attemptResult = yield* Effect.scoped(options.runAttempt(resources, session)).pipe(
        Effect.result
      );

      if (Result.isSuccess(attemptResult) || (yield* Ref.get(stateRef))._tag === 'closed') {
        return;
      }

      const nextReconnectAttempts = reconnectAttempts + 1;
      const decision = yield* options.decideRetry({
        failure: attemptResult.failure,
        resources,
        reconnectAttempts: nextReconnectAttempts,
      });

      if (decision.kind === 'stop') {
        yield* transition({
          _tag: 'error',
          error: decision.error,
          ...(reconnectAttempts > 0 ? { attempt: reconnectAttempts } : {}),
        });
        yield* Deferred.succeed(initialAttempt, undefined);
        return;
      }

      reconnectAttempts = nextReconnectAttempts;
      const { hasEverConnected } = yield* Ref.get(metaRef);
      yield* transition(
        hasEverConnected
          ? { _tag: 'reconnecting', attempt: reconnectAttempts, error: decision.error }
          : { _tag: 'connecting', attempt: reconnectAttempts, error: decision.error }
      );
      yield* Deferred.succeed(initialAttempt, undefined);
      yield* Effect.sleep(decision.delayMs);
    }
  });

  const closeActiveRun = (): Promise<void> | null => {
    if (lifecycle._tag === 'closing_run') return lifecycle.promise;
    if (lifecycle._tag !== 'running') return null;
    const { seq, scope } = lifecycle;
    const closing = Effect.runPromise(
      Scope.close(scope, Exit.void).pipe(Effect.catchCause(() => Effect.void)),
      { scheduler }
    ).finally(() => {
      if (lifecycle._tag === 'closing_run' && lifecycle.promise === closing) {
        lifecycle = { _tag: 'idle' };
      }
    });
    lifecycle = { _tag: 'closing_run', seq, promise: closing };
    return closing;
  };

  const isClosed = (): boolean => lifecycle._tag === 'closed';

  return {
    getRuntimeStatus,

    async start(): Promise<void> {
      if (isClosed()) return;
      const seq = ++startSequence;
      const previousClose = closeActiveRun();
      if (previousClose) {
        await previousClose;
        if (isClosed() || seq !== startSequence) return;
      }

      const transitioned = Effect.runSync(transition({ _tag: 'connecting', attempt: 0 }));
      if (!transitioned || isClosed() || seq !== startSequence) return;

      const runScope = Scope.forkUnsafe(clientScope, 'sequential');
      lifecycle = { _tag: 'running', seq, scope: runScope };
      const initialAttempt = Deferred.makeUnsafe<void>();
      const supervised = Effect.scoped(runSupervisor(initialAttempt)).pipe(
        Effect.ensuring(Deferred.succeed(initialAttempt, undefined))
      );
      runtime.runFork(Effect.forkIn(supervised, runScope, { startImmediately: true }), {
        scheduler,
      });
      await Effect.runPromiseExit(Deferred.await(initialAttempt), { scheduler });
    },

    close(): Promise<void> {
      if (lifecycle._tag === 'closed') return lifecycle.promise;
      const activeClose = closeActiveRun();
      const closeDeferred = Deferred.makeUnsafe<void>();
      const closePromise = Effect.runPromise(Deferred.await(closeDeferred), { scheduler });
      lifecycle = { _tag: 'closed', promise: closePromise };
      Effect.runSync(transition({ _tag: 'closed' }));
      Effect.runFork(
        (activeClose ? Effect.promise(() => activeClose) : Effect.void).pipe(
          Effect.andThen(Scope.close(clientScope, Exit.void)),
          Effect.andThen(runtime.disposeEffect),
          Effect.catchCause(() => Effect.void),
          Effect.ensuring(Deferred.succeed(closeDeferred, undefined))
        ),
        { scheduler }
      );
      return closePromise;
    },
  };
}
