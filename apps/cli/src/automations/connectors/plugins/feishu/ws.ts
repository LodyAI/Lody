import {
  Data,
  Deferred,
  Effect,
  FiberHandle,
  FiberSet,
  Predicate,
  Random,
  Ref,
  Scope,
} from 'effect';
import WebSocket from 'ws';
import type { BotConnectionRuntimeStatus } from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import {
  acquireManagedSocket,
  createManagedWsClient,
  type ManagedWsClient,
  type ManagedWsSessionContext,
} from '../shared/ws-supervisor';
import { resolveFeishuApiBaseUrl, type FeishuDomain } from './format';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  FeishuFragmentCache,
  Pbbp2FrameType,
  Pbbp2HeaderKey,
  Pbbp2MessageType,
  type Pbbp2Frame,
} from './proto';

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

interface FeishuSupervisorResources {
  readonly fragments: FeishuFragmentCache;
  readonly configRef: Ref.Ref<FeishuWsConfigState>;
}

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

type FeishuRawMessage = Buffer | ArrayBuffer | Buffer[] | Uint8Array;

export interface FeishuWsSocketLike {
  readonly readyState: number;
  send(data: Uint8Array, cb?: (err?: Error) => void): void;
  close(): void;
  terminate(): void;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: FeishuRawMessage) => void): this;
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

function toUint8Array(raw: FeishuRawMessage): Uint8Array {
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

/**
 * Persistent Feishu / Lark WebSocket long-connection client speaking `pbbp2` binary frames.
 *
 * Delegates supervisor/scope lifecycle and generation fencing to `createManagedWsClient`,
 * keeping endpoint negotiation, dynamic `ClientConfig` updates, ping/pong liveness,
 * fragment reassembly, and `<3s` `pbbp2` ACK encoding Feishu-local.
 */
export class FeishuWsClient implements ManagedWsClient {
  private readonly managed: ManagedWsClient;

  constructor(options: FeishuWsClientOptions) {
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
            return {
              ok: true as const,
              payload: (await response.json()) as FeishuWsEndpointPayload,
            };
          },
          catch: (cause) =>
            new FeishuWsEndpointError({
              retryable: true,
              message: formatErrorMessage(cause),
              cause,
            }),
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

    const sendFrameOnSocket = Effect.fnUntraced(function* (
      session: ManagedWsSessionContext<FeishuWsSocketLike>,
      socket: FeishuWsSocketLike,
      frame: Pbbp2Frame
    ) {
      if (!(yield* session.isCurrentSocket(socket)) || socket.readyState !== WebSocket.OPEN) return;
      yield* Effect.sync(() => {
        socket.send(encodePbbp2Frame(frame), () => {});
      });
    });

    const handleBinaryFrame = Effect.fnUntraced(function* (
      bytes: Uint8Array,
      socket: FeishuWsSocketLike,
      session: ManagedWsSessionContext<FeishuWsSocketLike>,
      resources: FeishuSupervisorResources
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
            yield* Ref.update(resources.configRef, (cfg) => mergeClientConfig(cfg, parsedConfig));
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
        merged = resources.fragments.merge({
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

      yield* sendFrameOnSocket(session, socket, {
        ...frame,
        headers: [
          ...frame.headers,
          { key: Pbbp2HeaderKey.biz_rt, value: String(Math.max(0, now() - startMs)) },
        ],
        payload: textEncoder.encode(JSON.stringify(ackBody)),
      });
    });

    this.managed = createManagedWsClient<
      FeishuWsSocketLike,
      FeishuSupervisorResources,
      FeishuWsFailure
    >({
      connectionId: options.connectionId,
      now,
      onStatusChange: options.onStatusChange,
      acquireResources: Effect.gen(function* () {
        const fragments = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const cache = new FeishuFragmentCache({ now });
            cache.start();
            return cache;
          }),
          (cache) => Effect.sync(() => cache.destroy())
        );
        const configRef = yield* Ref.make<FeishuWsConfigState>(DEFAULT_CONFIG_STATE);
        return { fragments, configRef };
      }),
      runAttempt: Effect.fnUntraced(function* (
        resources: FeishuSupervisorResources,
        session: ManagedWsSessionContext<FeishuWsSocketLike>
      ): Effect.fn.Return<void, FeishuWsFailure, Scope.Scope> {
        const endpoint = yield* pullEndpoint();
        yield* Ref.update(resources.configRef, (cfg) => ({
          ...mergeClientConfig(cfg, endpoint.clientConfig),
          serviceId: endpoint.serviceId,
        }));

        const runFrame = yield* FiberSet.makeRuntime();
        const livenessHandle = yield* FiberHandle.make();
        const opened = yield* Deferred.make<void, FeishuWsSocketError>();
        const closed = yield* Deferred.make<
          never,
          FeishuWsSocketError | FeishuWsLivenessTimeoutError
        >();
        const connectedReady = yield* Deferred.make<void>();

        const socket = yield* acquireManagedSocket<
          FeishuWsSocketLike,
          FeishuRawMessage,
          FeishuWsSocketError
        >({
          url: endpoint.url,
          createWebSocket,
          opened,
          closed: closed as Deferred.Deferred<never, FeishuWsSocketError>,
          onMessage: (activeSocket, raw) => {
            const bytes = toUint8Array(raw);
            runFrame(
              FiberHandle.clear(livenessHandle).pipe(
                Effect.andThen(Deferred.await(connectedReady)),
                Effect.andThen(handleBinaryFrame(bytes, activeSocket, session, resources)),
                Effect.catchDefect(() => Effect.void)
              )
            );
          },
          makeConnectError: (cause) =>
            new FeishuWsSocketError({
              retryable: true,
              message: formatErrorMessage(cause),
              cause,
            }),
          makeSocketError: ({ isOpen, error }) => {
            const message =
              error?.message ||
              (isOpen ? 'Feishu WebSocket error' : 'Feishu WebSocket connection failed');
            return {
              message,
              ...(isOpen
                ? {}
                : {
                    failError: new FeishuWsSocketError({
                      retryable: true,
                      message,
                      cause: error,
                    }),
                  }),
            };
          },
          makeCloseError: ({ isOpen, code, lastError }) =>
            new FeishuWsSocketError({
              retryable: true,
              message: isOpen
                ? (lastError ?? 'Connection closed by server')
                : `Feishu WebSocket closed before open (code=${code})`,
            }),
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

        if (!(yield* session.markConnected(socket))) return;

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
            const cfg = yield* Ref.get(resources.configRef);
            yield* Effect.sleep(Math.max(5_000, cfg.pingIntervalMs));
            if (socket.readyState === WebSocket.OPEN) {
              yield* sendFrameOnSocket(session, socket, {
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
        yield* session.notifyInitialConnected;
        return yield* Deferred.await(closed);
      }),
      decideRetry: Effect.fnUntraced(function* ({ failure, resources, reconnectAttempts }) {
        const retryable = 'retryable' in failure ? failure.retryable : true;
        if (!retryable) {
          return { kind: 'stop', error: failure.message } as const;
        }
        const cfg = yield* Ref.get(resources.configRef);
        if (cfg.reconnectCount >= 0 && reconnectAttempts > cfg.reconnectCount) {
          return {
            kind: 'stop',
            error:
              failure.message ||
              `Feishu WebSocket reconnect exhausted after ${reconnectAttempts - 1} attempts`,
          } as const;
        }
        const jitter = yield* Random.next;
        const delayMs =
          reconnectAttempts === 1
            ? Math.min(5_000, Math.round(jitter * cfg.reconnectNonceMs) + 1_000)
            : Math.max(2_000, cfg.reconnectIntervalMs);
        return { kind: 'retry', error: failure.message, delayMs } as const;
      }),
    });
  }

  getRuntimeStatus(): BotConnectionRuntimeStatus {
    return this.managed.getRuntimeStatus();
  }

  start(): Promise<void> {
    return this.managed.start();
  }

  close(): Promise<void> {
    return this.managed.close();
  }
}
