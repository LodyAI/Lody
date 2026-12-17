import {
  Data,
  Deferred,
  Effect,
  Exit,
  FiberHandle,
  FiberSet,
  Layer,
  ManagedRuntime,
  Predicate,
  Random,
  Ref,
  Result,
  Scheduler,
  Scope,
} from 'effect';
import WebSocket from 'ws';
import type { BotConnectionRuntimeStatus } from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import { resolveProxyAgentCore } from '@/utils/proxy-core';
import { resolveFeishuApiBaseUrl, type FeishuDomain } from './feishu-format';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  FeishuFragmentCache,
  Pbbp2FrameType,
  Pbbp2HeaderKey,
  Pbbp2MessageType,
  type Pbbp2Frame,
} from './feishu-proto';

const DEFAULT_PING_INTERVAL_MS = 120_000;
const DEFAULT_RECONNECT_INTERVAL_MS = 15_000;
const DEFAULT_RECONNECT_NONCE_MS = 5_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_PING_TIMEOUT_MS = 30_000;
const WS_RETRYABLE_ERROR_CODES = new Set([1, 1000040343]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

interface FeishuWsClientConfig {
  readonly PingInterval?: number;
  readonly ReconnectCount?: number;
  readonly ReconnectInterval?: number;
  readonly ReconnectNonce?: number;
}

interface FeishuWsEndpointPayload {
  readonly code?: number;
  readonly msg?: string;
  readonly data?: { readonly URL?: string; readonly ClientConfig?: FeishuWsClientConfig };
}

interface FeishuWsConfigState {
  readonly pingIntervalMs: number;
  readonly reconnectCount: number;
  readonly reconnectIntervalMs: number;
  readonly reconnectNonceMs: number;
  readonly serviceId: number;
}

const DEFAULT_CONFIG_STATE: FeishuWsConfigState = {
  pingIntervalMs: DEFAULT_PING_INTERVAL_MS,
  reconnectCount: -1,
  reconnectIntervalMs: DEFAULT_RECONNECT_INTERVAL_MS,
  reconnectNonceMs: DEFAULT_RECONNECT_NONCE_MS,
  serviceId: 0,
};

type WsState =
  | { readonly _tag: 'disconnected' }
  | { readonly _tag: 'connecting'; readonly attempt: number; readonly error?: string }
  | {
      readonly _tag: 'connected';
      readonly generation: number;
      readonly socket: FeishuWsSocketLike;
    }
  | { readonly _tag: 'reconnecting'; readonly attempt: number; readonly error: string }
  | { readonly _tag: 'error'; readonly error: string; readonly attempt?: number }
  | { readonly _tag: 'closed' };

class FeishuWsEndpointError extends Data.TaggedError('FeishuWsEndpointError')<{
  readonly retryable: boolean;
  readonly message: string;
  readonly cause?: unknown;
}> {}

class FeishuWsHandshakeTimeoutError extends Data.TaggedError('FeishuWsHandshakeTimeoutError')<{
  readonly timeoutMs: number;
  readonly message: string;
}> {}

class FeishuWsSocketError extends Data.TaggedError('FeishuWsSocketError')<{
  readonly retryable: boolean;
  readonly message: string;
  readonly cause?: unknown;
}> {}

class FeishuWsLivenessTimeoutError extends Data.TaggedError('FeishuWsLivenessTimeoutError')<{
  readonly timeoutMs: number;
  readonly message: string;
}> {}

type FeishuWsFailure =
  | FeishuWsEndpointError
  | FeishuWsHandshakeTimeoutError
  | FeishuWsSocketError
  | FeishuWsLivenessTimeoutError;

export interface FeishuWsSocketLike {
  readonly readyState: number;
  send(data: Uint8Array, cb?: (err?: Error) => void): void;
  close(): void;
  terminate(): void;
  on(event: 'open', listener: () => void): this;
  on(
    event: 'message',
    listener: (data: Buffer | ArrayBuffer | Buffer[] | Uint8Array) => void
  ): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  removeAllListeners(): this;
}

export type FeishuWsFactory = (url: string, options: WebSocket.ClientOptions) => FeishuWsSocketLike;

export interface FeishuWsClientOptions {
  readonly connectionId: string;
  readonly appId: string;
  readonly appSecret: string;
  readonly domain?: FeishuDomain;
  readonly fetchImpl?: typeof fetch;
  readonly createWebSocket?: FeishuWsFactory;
  readonly now?: () => number;
  readonly handshakeTimeoutMs?: number;
  readonly pingTimeoutMs?: number;
  readonly onEvent: (
    event: Record<string, unknown>
  ) => Promise<Record<string, unknown> | void> | Record<string, unknown> | void;
  readonly onStatusChange?: (status: BotConnectionRuntimeStatus) => void;
}

function toUint8Array(raw: Buffer | ArrayBuffer | Buffer[] | Uint8Array): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (Array.isArray(raw)) return Buffer.concat(raw);
  return new Uint8Array(raw);
}

function tryParseJson<T>(raw: Uint8Array): T | undefined {
  try {
    return JSON.parse(textDecoder.decode(raw)) as T;
  } catch {
    return undefined;
  }
}

function parseServiceId(wsUrl: string): number {
  try {
    const raw = new URL(wsUrl).searchParams.get('service_id');
    return raw ? Number(raw) || 0 : 0;
  } catch {
    return 0;
  }
}

const secondsOr = (value: number | undefined, fallback: number, allowZero = false): number =>
  typeof value === 'number' && (allowZero ? value >= 0 : value > 0) ? value * 1000 : fallback;

function mergeClientConfig(
  current: FeishuWsConfigState,
  cfg: FeishuWsClientConfig | undefined
): FeishuWsConfigState {
  if (!cfg) return current;
  return {
    ...current,
    pingIntervalMs: secondsOr(cfg.PingInterval, current.pingIntervalMs),
    reconnectCount:
      typeof cfg.ReconnectCount === 'number' ? cfg.ReconnectCount : current.reconnectCount,
    reconnectIntervalMs: secondsOr(cfg.ReconnectInterval, current.reconnectIntervalMs),
    reconnectNonceMs: secondsOr(cfg.ReconnectNonce, current.reconnectNonceMs, true),
  };
}

function projectRuntimeStatus(
  connectionId: string,
  state: WsState,
  lastConnectedAt: number | undefined
): BotConnectionRuntimeStatus {
  const lastError = 'error' in state ? state.error : undefined;
  const attempt = 'attempt' in state ? state.attempt : undefined;
  return {
    connectionId,
    state: state._tag === 'closed' ? 'disconnected' : state._tag,
    ...(lastConnectedAt !== undefined ? { lastConnectedAt } : {}),
    ...(lastError ? { lastError } : {}),
    ...(attempt && attempt > 0 ? { reconnectAttempts: attempt } : {}),
  };
}

function terminateSocket(socket: FeishuWsSocketLike): void {
  socket.removeAllListeners();
  // Retain a permanent error sink so delayed ws abort errors cannot crash the daemon.
  socket.on('error', () => {});
  try {
    socket.terminate();
  } catch {
    // Best-effort abort.
  }
}

const isCurrentSocket = (state: WsState, generation: number, socket: FeishuWsSocketLike): boolean =>
  state._tag === 'connected' && state.generation === generation && state.socket === socket;

function createFeishuWsWorkflow(options: FeishuWsClientOptions) {
  const baseUrl = resolveFeishuApiBaseUrl(options.domain ?? 'feishu');
  const fetchImpl = options.fetchImpl ?? fetch;
  const createWebSocket: FeishuWsFactory =
    options.createWebSocket ?? ((url, opts) => new WebSocket(url, opts) as FeishuWsSocketLike);
  const now = options.now ?? Date.now;
  const handshakeTimeoutMs =
    options.handshakeTimeoutMs !== undefined &&
    Number.isFinite(options.handshakeTimeoutMs) &&
    options.handshakeTimeoutMs > 0
      ? options.handshakeTimeoutMs
      : DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const pingTimeoutMs = options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS;

  const stateRef = Ref.makeUnsafe<WsState>({ _tag: 'disconnected' });
  const metaRef = Ref.makeUnsafe<{
    readonly lastConnectedAt: number | undefined;
    readonly hasEverConnected: boolean;
    readonly generation: number;
  }>({ lastConnectedAt: undefined, hasEverConnected: false, generation: 0 });

  const getRuntimeStatus = (): BotConnectionRuntimeStatus =>
    projectRuntimeStatus(
      options.connectionId,
      Ref.getUnsafe(stateRef),
      Ref.getUnsafe(metaRef).lastConnectedAt
    );

  const transition = Effect.fnUntraced(function* (next: WsState) {
    const prev = yield* Ref.getAndUpdate(stateRef, (cur) => (cur._tag === 'closed' ? cur : next));
    if (prev._tag === 'closed') return false;
    const prevConnectedAt = (yield* Ref.get(metaRef)).lastConnectedAt;
    const prevStatus = projectRuntimeStatus(options.connectionId, prev, prevConnectedAt);
    const nextConnectedAt = next._tag === 'connected' ? now() : prevConnectedAt;
    if (next._tag === 'connected') {
      yield* Ref.update(metaRef, (m) => ({
        ...m,
        lastConnectedAt: nextConnectedAt,
        hasEverConnected: true,
      }));
    }
    const nextStatus = projectRuntimeStatus(options.connectionId, next, nextConnectedAt);
    if (prevStatus.state !== nextStatus.state || prevStatus.lastError !== nextStatus.lastError) {
      yield* Effect.sync(() => {
        try {
          options.onStatusChange?.(nextStatus);
        } catch {
          // Ignore observer callback failures.
        }
      });
    }
    return true;
  });

  const sendFrameOnSocket = Effect.fnUntraced(function* (
    socket: FeishuWsSocketLike,
    generation: number,
    frame: Pbbp2Frame
  ) {
    const state = yield* Ref.get(stateRef);
    if (!isCurrentSocket(state, generation, socket) || socket.readyState !== WebSocket.OPEN) return;
    yield* Effect.sync(() => {
      socket.send(encodePbbp2Frame(frame), () => {});
    });
  });

  const pullEndpoint = Effect.fnUntraced(
    function* () {
      const fetched = yield* Effect.tryPromise({
        try: async (signal) => {
          const response = await fetchImpl(`${baseUrl}/callback/ws/endpoint`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8', locale: 'zh' },
            body: JSON.stringify({ AppID: options.appId, AppSecret: options.appSecret }),
            signal,
          });
          if (!response.ok) return { ok: false as const, status: response.status };
          return { ok: true as const, payload: (await response.json()) as FeishuWsEndpointPayload };
        },
        catch: (cause) =>
          new FeishuWsEndpointError({ retryable: true, message: formatErrorMessage(cause), cause }),
      });

      if (!fetched.ok) {
        return yield* new FeishuWsEndpointError({
          retryable: fetched.status >= 500 || fetched.status === 429,
          message: `Feishu WS endpoint HTTP ${fetched.status}`,
        });
      }
      const { payload } = fetched;
      if (payload.code !== 0 || !payload.data?.URL) {
        const code = payload.code ?? -1;
        return yield* new FeishuWsEndpointError({
          retryable: WS_RETRYABLE_ERROR_CODES.has(code),
          message: `Feishu WS endpoint failed (code=${code}): ${payload.msg ?? 'unable to negotiate long-connection'}`,
        });
      }
      const url = payload.data.URL;
      return { url, clientConfig: payload.data.ClientConfig, serviceId: parseServiceId(url) };
    },
    Effect.timeoutOrElse({
      duration: DEFAULT_HANDSHAKE_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new FeishuWsHandshakeTimeoutError({
            timeoutMs: DEFAULT_HANDSHAKE_TIMEOUT_MS,
            message: 'Feishu WS endpoint request timed out',
          })
        ),
    })
  );

  const acquireSocket = (
    url: string,
    opened: Deferred.Deferred<void, FeishuWsSocketError>,
    closed: Deferred.Deferred<never, FeishuWsSocketError | FeishuWsLivenessTimeoutError>,
    onMessage: (socket: FeishuWsSocketLike, bytes: Uint8Array) => void
  ) =>
    Effect.acquireRelease(
      Effect.try({
        try: () => {
          const proxy = resolveProxyAgentCore(url);
          const socket = createWebSocket(url, proxy.agent ? { agent: proxy.agent } : {});
          let isOpen = false;
          let lastError: string | undefined;
          const failOpened = (message: string, cause?: unknown) =>
            Deferred.doneUnsafe(
              opened,
              Exit.fail(new FeishuWsSocketError({ retryable: true, message, cause }))
            );
          try {
            socket.on('open', () => {
              if (isOpen) return;
              isOpen = true;
              Deferred.doneUnsafe(opened, Exit.void);
            });
            socket.on('message', (raw) => {
              if (isOpen) onMessage(socket, toUint8Array(raw));
            });
            socket.on('error', (err) => {
              const message =
                err?.message ||
                (isOpen ? 'Feishu WebSocket error' : 'Feishu WebSocket connection failed');
              if (!isOpen) failOpened(message, err);
              else lastError = message;
            });
            socket.on('close', (code) => {
              if (!isOpen) {
                failOpened(`Feishu WebSocket closed before open (code=${code})`);
                return;
              }
              Deferred.doneUnsafe(
                closed,
                Exit.fail(
                  new FeishuWsSocketError({
                    retryable: true,
                    message: lastError ?? 'Connection closed by server',
                  })
                )
              );
            });
          } catch (cause) {
            terminateSocket(socket);
            throw cause;
          }
          return socket;
        },
        catch: (cause) =>
          new FeishuWsSocketError({ retryable: true, message: formatErrorMessage(cause), cause }),
      }),
      (socket) => Effect.sync(() => terminateSocket(socket))
    );

  const handleBinaryFrame = Effect.fnUntraced(function* (
    bytes: Uint8Array,
    socket: FeishuWsSocketLike,
    generation: number,
    fragments: FeishuFragmentCache,
    configRef: Ref.Ref<FeishuWsConfigState>
  ) {
    let frame: Pbbp2Frame;
    try {
      frame = decodePbbp2Frame(bytes);
    } catch {
      return;
    }

    const headerMap = new Map(frame.headers.map((h) => [h.key, h.value]));
    const type = headerMap.get(Pbbp2HeaderKey.type);

    if (frame.method === Pbbp2FrameType.control) {
      if (type === Pbbp2MessageType.pong && frame.payload && frame.payload.byteLength > 0) {
        const parsedConfig = tryParseJson<FeishuWsClientConfig>(frame.payload);
        if (parsedConfig) {
          yield* Ref.update(configRef, (cfg) => mergeClientConfig(cfg, parsedConfig));
        }
      }
      return;
    }

    if (
      frame.method !== Pbbp2FrameType.data ||
      (type !== Pbbp2MessageType.event && type !== Pbbp2MessageType.card)
    ) {
      return;
    }

    let merged: Uint8Array | null;
    try {
      merged = fragments.merge({
        messageId: headerMap.get(Pbbp2HeaderKey.message_id) ?? '',
        sum: Number(headerMap.get(Pbbp2HeaderKey.sum) ?? '1'),
        seq: Number(headerMap.get(Pbbp2HeaderKey.seq) ?? '0'),
        data: frame.payload ?? new Uint8Array(0),
      });
    } catch {
      return;
    }
    if (!merged) return;

    const parsedEvent = tryParseJson<Record<string, unknown>>(merged);
    if (!parsedEvent) return;

    const startMs = now();
    const { statusCode, callbackResponse } = yield* Effect.tryPromise({
      try: async () => await options.onEvent(parsedEvent),
      catch: () => 'event-failed' as const,
    }).pipe(
      Effect.map((result) => ({
        statusCode: 200,
        callbackResponse:
          Predicate.isObject(result) && Object.keys(result).length > 0 ? result : undefined,
      })),
      Effect.catch(() => Effect.succeed({ statusCode: 500, callbackResponse: undefined }))
    );

    const ackBody: Record<string, unknown> = { code: statusCode };
    if (callbackResponse) {
      ackBody.data = Buffer.from(JSON.stringify(callbackResponse), 'utf8').toString('base64');
    }

    yield* sendFrameOnSocket(socket, generation, {
      ...frame,
      headers: [
        ...frame.headers,
        { key: Pbbp2HeaderKey.biz_rt, value: String(Math.max(0, now() - startMs)) },
      ],
      payload: textEncoder.encode(JSON.stringify(ackBody)),
    });
  });

  const connectAndServe = Effect.fnUntraced(function* (
    url: string,
    generation: number,
    fragments: FeishuFragmentCache,
    configRef: Ref.Ref<FeishuWsConfigState>,
    onConnected: Effect.Effect<void>
  ): Effect.fn.Return<void, FeishuWsFailure, Scope.Scope> {
    const runFrame = yield* FiberSet.makeRuntime();
    const livenessHandle = yield* FiberHandle.make();
    const opened = yield* Deferred.make<void, FeishuWsSocketError>();
    const closed = yield* Deferred.make<
      never,
      FeishuWsSocketError | FeishuWsLivenessTimeoutError
    >();
    const connectedReady = yield* Deferred.make<void>();

    const socket = yield* acquireSocket(url, opened, closed, (activeSocket, bytes) => {
      runFrame(
        FiberHandle.clear(livenessHandle).pipe(
          Effect.andThen(Deferred.await(connectedReady)),
          Effect.andThen(handleBinaryFrame(bytes, activeSocket, generation, fragments, configRef)),
          Effect.catchDefect(() => Effect.void)
        )
      );
    });

    yield* Deferred.await(opened).pipe(
      Effect.timeoutOrElse({
        duration: handshakeTimeoutMs,
        orElse: () =>
          Effect.fail(
            new FeishuWsHandshakeTimeoutError({
              timeoutMs: handshakeTimeoutMs,
              message: 'Feishu WS handshake timed out',
            })
          ),
      })
    );

    const applied = yield* transition({ _tag: 'connected', generation, socket });
    if (!applied || !isCurrentSocket(yield* Ref.get(stateRef), generation, socket)) return;

    const armLiveness =
      pingTimeoutMs <= 0
        ? Effect.void
        : FiberHandle.run(
            livenessHandle,
            Effect.sleep(pingTimeoutMs).pipe(
              Effect.andThen(
                Deferred.fail(
                  closed,
                  new FeishuWsLivenessTimeoutError({
                    timeoutMs: pingTimeoutMs,
                    message: 'Feishu WS ping liveness timed out',
                  })
                )
              ),
              Effect.asVoid
            )
          ).pipe(Effect.asVoid);

    yield* Deferred.succeed(connectedReady, undefined);
    yield* Effect.forkScoped(
      Effect.gen(function* () {
        const cfg = yield* Ref.get(configRef);
        yield* Effect.sleep(Math.max(5_000, cfg.pingIntervalMs));
        if (socket.readyState === WebSocket.OPEN) {
          yield* sendFrameOnSocket(socket, generation, {
            seqId: 0n,
            logId: 0n,
            service: cfg.serviceId,
            method: Pbbp2FrameType.control,
            headers: [{ key: Pbbp2HeaderKey.type, value: Pbbp2MessageType.ping }],
          });
          yield* armLiveness;
        }
      }).pipe(Effect.forever)
    );
    yield* onConnected;
    return yield* Deferred.await(closed);
  });

  const runSupervisor = Effect.fnUntraced(function* (initialAttempt: Deferred.Deferred<void>) {
    const fragments = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const cache = new FeishuFragmentCache({ now });
        cache.start();
        return cache;
      }),
      (cache) => Effect.sync(() => cache.destroy())
    );
    const configRef = yield* Ref.make<FeishuWsConfigState>(DEFAULT_CONFIG_STATE);
    let reconnectAttempts = 0;

    while (true) {
      if ((yield* Ref.get(stateRef))._tag === 'closed') return;

      const attemptResult = yield* Effect.gen(function* () {
        const endpoint = yield* pullEndpoint();
        yield* Ref.update(configRef, (cfg) => ({
          ...mergeClientConfig(cfg, endpoint.clientConfig),
          serviceId: endpoint.serviceId,
        }));
        const generation = yield* Ref.modify(metaRef, (m) => {
          const next = m.generation + 1;
          return [next, { ...m, generation: next }] as const;
        });
        return yield* Effect.scoped(
          connectAndServe(
            endpoint.url,
            generation,
            fragments,
            configRef,
            Effect.sync(() => {
              reconnectAttempts = 0;
            }).pipe(Effect.andThen(Deferred.succeed(initialAttempt, undefined)), Effect.asVoid)
          )
        );
      }).pipe(Effect.result);

      if (Result.isSuccess(attemptResult) || (yield* Ref.get(stateRef))._tag === 'closed') return;
      const failure = attemptResult.failure;
      const retryable = 'retryable' in failure ? failure.retryable : true;

      if (!retryable) {
        yield* transition({
          _tag: 'error',
          error: failure.message,
          ...(reconnectAttempts > 0 ? { attempt: reconnectAttempts } : {}),
        });
        yield* Deferred.succeed(initialAttempt, undefined);
        return;
      }

      reconnectAttempts += 1;
      const cfg = yield* Ref.get(configRef);
      if (cfg.reconnectCount >= 0 && reconnectAttempts > cfg.reconnectCount) {
        yield* transition({
          _tag: 'error',
          error:
            failure.message ||
            `Feishu WebSocket reconnect exhausted after ${reconnectAttempts - 1} attempts`,
          attempt: reconnectAttempts,
        });
        yield* Deferred.succeed(initialAttempt, undefined);
        return;
      }

      const { hasEverConnected } = yield* Ref.get(metaRef);
      yield* transition(
        hasEverConnected
          ? { _tag: 'reconnecting', attempt: reconnectAttempts, error: failure.message }
          : { _tag: 'connecting', attempt: reconnectAttempts, error: failure.message }
      );
      yield* Deferred.succeed(initialAttempt, undefined);

      const jitter = yield* Random.next;
      const delayMs =
        reconnectAttempts === 1
          ? Math.min(5_000, Math.round(jitter * cfg.reconnectNonceMs) + 1_000)
          : Math.max(2_000, cfg.reconnectIntervalMs);
      yield* Effect.sleep(delayMs);
    }
  });

  return { getRuntimeStatus, transition, runSupervisor };
}

/**
 * Persistent Feishu / Lark WebSocket long-connection client speaking `pbbp2` binary frames.
 *
 * Negotiates the dynamic gateway URL via `POST /callback/ws/endpoint`, maintains ping/pong
 * keepalive & liveness watchdog, reassembles chunked event frames, ACKs events immediately
 * (<3s Feishu deadline), and backs its Promise API with a single scoped Effect runtime so
 * `close()` aborts in-flight handshakes, terminates sockets, and interrupts frame fibers.
 */
export class FeishuWsClient {
  private readonly scheduler = new Scheduler.MixedScheduler('sync');
  private readonly runtime: ManagedRuntime.ManagedRuntime<never, never>;
  private readonly clientScope = Scope.makeUnsafe('sequential');
  private readonly workflow: ReturnType<typeof createFeishuWsWorkflow>;
  private activeRunScope: Scope.Closeable | null = null;
  private closingRunPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private startSequence = 0;

  constructor(options: FeishuWsClientOptions) {
    this.runtime = ManagedRuntime.make(Layer.succeed(Scheduler.Scheduler, this.scheduler));
    this.workflow = createFeishuWsWorkflow(options);
  }

  getRuntimeStatus(): BotConnectionRuntimeStatus {
    return this.workflow.getRuntimeStatus();
  }

  private closeActiveRun(): Promise<void> | null {
    const scope = this.activeRunScope;
    if (!scope) return this.closingRunPromise;
    this.activeRunScope = null;
    const closing = Effect.runPromise(
      Scope.close(scope, Exit.void).pipe(Effect.catchCause(() => Effect.void)),
      { scheduler: this.scheduler }
    ).finally(() => {
      if (this.closingRunPromise === closing) this.closingRunPromise = null;
    });
    this.closingRunPromise = closing;
    return closing;
  }

  async start(): Promise<void> {
    if (this.closePromise) return;
    const seq = ++this.startSequence;
    const previousClose = this.closeActiveRun();
    if (previousClose) {
      await previousClose;
      if (this.closePromise || seq !== this.startSequence) return;
    }

    const transitioned = Effect.runSync(
      this.workflow.transition({ _tag: 'connecting', attempt: 0 })
    );
    if (!transitioned || this.closePromise || seq !== this.startSequence) return;

    const runScope = Scope.forkUnsafe(this.clientScope, 'sequential');
    this.activeRunScope = runScope;
    const initialAttempt = Deferred.makeUnsafe<void>();
    const supervised = Effect.scoped(this.workflow.runSupervisor(initialAttempt)).pipe(
      Effect.ensuring(Deferred.succeed(initialAttempt, undefined))
    );
    this.runtime.runFork(Effect.forkIn(supervised, runScope, { startImmediately: true }), {
      scheduler: this.scheduler,
    });
    await Effect.runPromiseExit(Deferred.await(initialAttempt), { scheduler: this.scheduler });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    const closeDeferred = Deferred.makeUnsafe<void>();
    this.closePromise = Effect.runPromise(Deferred.await(closeDeferred), {
      scheduler: this.scheduler,
    });
    Effect.runSync(this.workflow.transition({ _tag: 'closed' }));
    const activeClose = this.closeActiveRun();
    Effect.runFork(
      (activeClose ? Effect.promise(() => activeClose) : Effect.void).pipe(
        Effect.andThen(Scope.close(this.clientScope, Exit.void)),
        Effect.andThen(this.runtime.disposeEffect),
        Effect.catchCause(() => Effect.void),
        Effect.ensuring(Deferred.succeed(closeDeferred, undefined))
      ),
      { scheduler: this.scheduler }
    );
    return this.closePromise;
  }
}
