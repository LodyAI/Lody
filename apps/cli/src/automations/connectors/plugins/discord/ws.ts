import { Data, Deferred, Effect, FiberHandle, FiberSet, Random, Ref, Scope } from 'effect';
import WebSocket from 'ws';
import type { BotConnectionRuntimeStatus } from '@lody/shared';
import { formatErrorMessage } from '@/utils/format-error';
import {
  acquireManagedSocket,
  createManagedWsClient,
  type ManagedWsClient,
  type ManagedWsSessionContext,
} from '../shared/ws-supervisor';
import { DiscordApiClient, DiscordApiError } from './api';

export const DISCORD_GATEWAY_OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

export const DISCORD_INTENTS = {
  GUILDS: 1 << 0,
  GUILD_MESSAGES: 1 << 9,
  DIRECT_MESSAGES: 1 << 12,
  MESSAGE_CONTENT: 1 << 15,
} as const;

export const DISCORD_DEFAULT_INTENTS =
  DISCORD_INTENTS.GUILDS | DISCORD_INTENTS.GUILD_MESSAGES | DISCORD_INTENTS.DIRECT_MESSAGES;

/** Non-recoverable Discord Gateway close codes that must stop reconnection immediately. */
export const DISCORD_FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 15_000;
const DEFAULT_RECONNECT_BASE_MS = 2_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;

interface DiscordGatewayFrame {
  readonly op: number;
  readonly d?: unknown;
  readonly s?: number | null;
  readonly t?: string | null;
}

/** Discriminated Gateway resume session state: cannot carry a `sessionId` before READY. */
type DiscordResumeSession =
  | { readonly _tag: 'fresh'; readonly seq: number | null }
  | {
      readonly _tag: 'identified';
      readonly sessionId: string;
      readonly resumeGatewayUrl?: string;
      readonly seq: number | null;
    };

function asResumable(
  state: DiscordResumeSession
): { readonly sessionId: string; readonly resumeGatewayUrl: string; readonly seq: number } | null {
  if (state._tag !== 'identified' || !state.resumeGatewayUrl || state.seq === null) return null;
  return {
    sessionId: state.sessionId,
    resumeGatewayUrl: state.resumeGatewayUrl,
    seq: state.seq,
  };
}

class DiscordWsEndpointError extends Data.TaggedError('DiscordWsEndpointError')<{
  readonly retryable: boolean;
  readonly message: string;
  readonly cause?: unknown;
}> {}

class DiscordWsHandshakeTimeoutError extends Data.TaggedError('DiscordWsHandshakeTimeoutError')<{
  readonly timeoutMs: number;
  readonly message: string;
}> {}

class DiscordWsSocketError extends Data.TaggedError('DiscordWsSocketError')<{
  readonly retryable: boolean;
  readonly resetSession: boolean;
  readonly message: string;
  readonly cause?: unknown;
}> {}

class DiscordWsLivenessTimeoutError extends Data.TaggedError('DiscordWsLivenessTimeoutError')<{
  readonly message: string;
}> {}

type DiscordWsFailure =
  | DiscordWsEndpointError
  | DiscordWsHandshakeTimeoutError
  | DiscordWsSocketError
  | DiscordWsLivenessTimeoutError;

type DiscordRawMessage = Buffer | ArrayBuffer | Buffer[] | string;

export interface DiscordWsSocketLike {
  readonly readyState: number;
  send(data: string, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: 'open', listener: () => void): this;
  on(event: 'message', listener: (data: DiscordRawMessage) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  removeAllListeners(): this;
}

export type DiscordWsFactory = (
  url: string,
  options: WebSocket.ClientOptions
) => DiscordWsSocketLike;

export interface DiscordGatewayClientOptions {
  readonly connectionId: string;
  readonly botToken: string;
  readonly intents: number;
  readonly api: DiscordApiClient;
  readonly createWebSocket?: DiscordWsFactory;
  readonly now?: () => number;
  readonly handshakeTimeoutMs?: number;
  readonly reconnectBaseMs?: number;
  readonly onDispatch: (eventType: string, data: Record<string, unknown>) => Promise<void> | void;
  readonly onStatusChange?: (status: BotConnectionRuntimeStatus) => void;
}

function appendGatewayParams(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.searchParams.has('v')) parsed.searchParams.set('v', '10');
    if (!parsed.searchParams.has('encoding')) parsed.searchParams.set('encoding', 'json');
    return parsed.toString();
  } catch {
    return rawUrl.includes('?') ? `${rawUrl}&v=10&encoding=json` : `${rawUrl}?v=10&encoding=json`;
  }
}

function decodeWsMessage(raw: DiscordRawMessage): DiscordGatewayFrame | null {
  try {
    const text =
      typeof raw === 'string'
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString('utf8')
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw).toString('utf8')
            : raw.toString('utf8');
    const parsed = JSON.parse(text) as unknown;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as { op?: unknown }).op !== 'number'
    ) {
      return null;
    }
    return parsed as DiscordGatewayFrame;
  } catch {
    return null;
  }
}

function describeFatalCloseCode(code: number): string {
  switch (code) {
    case 4004:
      return 'Discord authentication failed (4004): invalid or revoked Bot Token';
    case 4014:
      return 'Discord disallowed intents (4014): enable Message Content Intent in the Discord Developer Portal or turn it off in connection settings';
    case 4013:
      return 'Discord rejected invalid Gateway intents (4013)';
    case 4011:
      return 'Discord requires sharding for this Bot (4011)';
    default:
      return `Discord Gateway closed with non-recoverable code ${code}`;
  }
}

/**
 * Persistent Discord Gateway v10 WebSocket client backed by `createManagedWsClient`.
 *
 * Keeps Discord's protocol state machine local (`GET /gateway/bot`, `OP 10 Hello` jittered
 * heartbeats + `OP 11` zombie detection, `OP 2 Identify` / `OP 6 Resume`, `OP 7 Reconnect`,
 * `OP 9 Invalid Session`, and terminal close codes `4004`/`4010`-`4014`) while enforcing
 * generation fencing across both `handshaking` and `connected` states.
 */
export class DiscordGatewayClient implements ManagedWsClient {
  private readonly managed: ManagedWsClient;

  constructor(options: DiscordGatewayClientOptions) {
    const createWebSocket: DiscordWsFactory =
      options.createWebSocket ?? ((url, opts) => new WebSocket(url, opts) as DiscordWsSocketLike);
    const now = options.now ?? Date.now;
    const handshakeTimeoutMs =
      options.handshakeTimeoutMs !== undefined &&
      Number.isFinite(options.handshakeTimeoutMs) &&
      options.handshakeTimeoutMs > 0
        ? options.handshakeTimeoutMs
        : DEFAULT_HANDSHAKE_TIMEOUT_MS;
    const reconnectBaseMs =
      options.reconnectBaseMs !== undefined && options.reconnectBaseMs > 0
        ? options.reconnectBaseMs
        : DEFAULT_RECONNECT_BASE_MS;

    const resumeRef = Ref.makeUnsafe<DiscordResumeSession>({ _tag: 'fresh', seq: null });

    const sendPayloadOnSocket = Effect.fnUntraced(function* (
      session: ManagedWsSessionContext<DiscordWsSocketLike>,
      socket: DiscordWsSocketLike,
      payload: DiscordGatewayFrame
    ) {
      // Fence both pre-READY handshake writes (IDENTIFY/RESUME/HEARTBEAT) and steady-state writes.
      const isCurrent = yield* session.isCurrentSocket(socket, { allowHandshaking: true });
      if (!isCurrent || socket.readyState !== WebSocket.OPEN) return;
      yield* Effect.sync(() => {
        socket.send(JSON.stringify(payload), () => {});
      });
    });

    const resolveGatewayUrl = Effect.fnUntraced(
      function* () {
        const resumable = asResumable(yield* Ref.get(resumeRef));
        if (resumable) {
          return { url: appendGatewayParams(resumable.resumeGatewayUrl), isResume: true as const };
        }
        const info = yield* Effect.tryPromise({
          try: () => options.api.getGatewayBot(),
          catch: (cause) => {
            const isAuthFailure =
              cause instanceof DiscordApiError &&
              (cause.httpStatus === 401 || cause.httpStatus === 403);
            return new DiscordWsEndpointError({
              retryable: !isAuthFailure,
              message: formatErrorMessage(cause),
              cause,
            });
          },
        });
        if (info.remainingStarts !== undefined && info.remainingStarts <= 0) {
          return yield* new DiscordWsEndpointError({
            retryable: false,
            message: 'Discord Gateway session start limit exhausted; try again after reset',
          });
        }
        return { url: appendGatewayParams(info.url), isResume: false as const };
      },
      Effect.timeoutOrElse({
        duration: handshakeTimeoutMs,
        orElse: () =>
          Effect.fail(
            new DiscordWsHandshakeTimeoutError({
              timeoutMs: handshakeTimeoutMs,
              message: 'Discord /gateway/bot request timed out',
            })
          ),
      })
    );

    this.managed = createManagedWsClient<DiscordWsSocketLike, undefined, DiscordWsFailure>({
      connectionId: options.connectionId,
      now,
      onStatusChange: options.onStatusChange,
      acquireResources: Effect.succeed(undefined),
      runAttempt: Effect.fnUntraced(function* (
        _resources: undefined,
        session: ManagedWsSessionContext<DiscordWsSocketLike>
      ): Effect.fn.Return<void, DiscordWsFailure, Scope.Scope> {
        const { url, isResume } = yield* resolveGatewayUrl();

        const runFrame = yield* FiberSet.makeRuntime();
        const heartbeatHandle = yield* FiberHandle.make();
        const opened = yield* Deferred.make<void, DiscordWsSocketError>();
        const ready = yield* Deferred.make<void, DiscordWsSocketError>();
        const closed = yield* Deferred.make<
          never,
          DiscordWsSocketError | DiscordWsLivenessTimeoutError
        >();
        const handshakingReady = yield* Deferred.make<void>();
        const awaitingAckRef = yield* Ref.make(false);

        const sendHeartbeat = (socket: DiscordWsSocketLike) =>
          Effect.gen(function* () {
            const seq = (yield* Ref.get(resumeRef)).seq;
            yield* Ref.set(awaitingAckRef, true);
            yield* sendPayloadOnSocket(session, socket, {
              op: DISCORD_GATEWAY_OP.HEARTBEAT,
              d: seq,
            });
          });

        const handleFrame = Effect.fnUntraced(function* (
          socket: DiscordWsSocketLike,
          frame: DiscordGatewayFrame
        ) {
          if (typeof frame.s === 'number' && Number.isFinite(frame.s)) {
            const seq = frame.s;
            yield* Ref.update(resumeRef, (cur) => ({ ...cur, seq }));
          }

          switch (frame.op) {
            case DISCORD_GATEWAY_OP.HELLO: {
              const hello = frame.d as { heartbeat_interval?: number } | undefined;
              const intervalMs =
                typeof hello?.heartbeat_interval === 'number' && hello.heartbeat_interval > 0
                  ? hello.heartbeat_interval
                  : 41_250;

              const jitter = yield* Random.next;
              const firstDelayMs = Math.max(50, Math.round(intervalMs * jitter));
              yield* FiberHandle.run(
                heartbeatHandle,
                Effect.gen(function* () {
                  yield* Effect.sleep(firstDelayMs);
                  while (true) {
                    const stillWaitingAck = yield* Ref.get(awaitingAckRef);
                    if (stillWaitingAck) {
                      yield* Deferred.fail(
                        closed,
                        new DiscordWsLivenessTimeoutError({
                          message: 'Discord Gateway heartbeat ACK timed out (zombie connection)',
                        })
                      );
                      return;
                    }
                    yield* sendHeartbeat(socket);
                    yield* Effect.sleep(intervalMs);
                  }
                })
              );

              const resumable = isResume ? asResumable(yield* Ref.get(resumeRef)) : null;
              if (resumable) {
                yield* sendPayloadOnSocket(session, socket, {
                  op: DISCORD_GATEWAY_OP.RESUME,
                  d: {
                    token: options.botToken,
                    session_id: resumable.sessionId,
                    seq: resumable.seq,
                  },
                });
              } else {
                yield* sendPayloadOnSocket(session, socket, {
                  op: DISCORD_GATEWAY_OP.IDENTIFY,
                  d: {
                    token: options.botToken,
                    intents: options.intents,
                    properties: {
                      os: process.platform,
                      browser: 'lody',
                      device: 'lody',
                    },
                  },
                });
              }
              return;
            }

            case DISCORD_GATEWAY_OP.HEARTBEAT: {
              yield* sendHeartbeat(socket);
              return;
            }

            case DISCORD_GATEWAY_OP.HEARTBEAT_ACK: {
              yield* Ref.set(awaitingAckRef, false);
              return;
            }

            case DISCORD_GATEWAY_OP.RECONNECT: {
              yield* Deferred.fail(
                closed,
                new DiscordWsSocketError({
                  retryable: true,
                  resetSession: false,
                  message: 'Discord Gateway requested reconnect (OP 7)',
                })
              );
              return;
            }

            case DISCORD_GATEWAY_OP.INVALID_SESSION: {
              const resumable = frame.d === true;
              const err = new DiscordWsSocketError({
                retryable: true,
                resetSession: !resumable,
                message: resumable
                  ? 'Discord Gateway invalid session (resumable)'
                  : 'Discord Gateway invalid session (re-identify required)',
              });
              yield* Deferred.fail(ready, err);
              yield* Deferred.fail(closed, err);
              return;
            }

            case DISCORD_GATEWAY_OP.DISPATCH: {
              const eventType = typeof frame.t === 'string' ? frame.t : '';
              const data =
                frame.d && typeof frame.d === 'object' ? (frame.d as Record<string, unknown>) : {};
              if (eventType === 'READY') {
                const sessionId =
                  typeof data.session_id === 'string' ? data.session_id.trim() : undefined;
                const resumeGatewayUrl =
                  typeof data.resume_gateway_url === 'string'
                    ? data.resume_gateway_url.trim()
                    : undefined;
                if (sessionId) {
                  yield* Ref.update(resumeRef, (cur): DiscordResumeSession => ({
                    _tag: 'identified',
                    sessionId,
                    ...(resumeGatewayUrl ? { resumeGatewayUrl } : {}),
                    seq: cur.seq,
                  }));
                }
                yield* Deferred.succeed(ready, undefined);
              } else if (eventType === 'RESUMED') {
                yield* Deferred.succeed(ready, undefined);
              }

              if (eventType) {
                yield* Effect.tryPromise({
                  try: async () => await options.onDispatch(eventType, data),
                  catch: () => undefined,
                }).pipe(Effect.catch(() => Effect.void));
              }
              return;
            }
          }
        });

        const socket = yield* acquireManagedSocket<
          DiscordWsSocketLike,
          DiscordRawMessage,
          DiscordWsSocketError
        >({
          url,
          createWebSocket,
          opened,
          closed: closed as Deferred.Deferred<never, DiscordWsSocketError>,
          onMessage: (activeSocket, raw) => {
            const frame = decodeWsMessage(raw);
            if (!frame) return;
            runFrame(
              Deferred.await(handshakingReady).pipe(
                Effect.andThen(handleFrame(activeSocket, frame)),
                Effect.catchDefect(() => Effect.void)
              )
            );
          },
          makeConnectError: (cause) =>
            new DiscordWsSocketError({
              retryable: true,
              resetSession: false,
              message: formatErrorMessage(cause),
              cause,
            }),
          makeSocketError: ({ isOpen, error }) => {
            const message =
              error?.message ||
              (isOpen ? 'Discord Gateway WebSocket error' : 'Discord Gateway connection failed');
            return {
              message,
              ...(isOpen
                ? {}
                : {
                    failError: new DiscordWsSocketError({
                      retryable: true,
                      resetSession: false,
                      message,
                      cause: error,
                    }),
                  }),
            };
          },
          makeCloseError: ({ code, lastError }) => {
            const fatal = DISCORD_FATAL_CLOSE_CODES.has(code);
            return new DiscordWsSocketError({
              retryable: !fatal,
              resetSession: code === 4007 || code === 4009,
              message: fatal
                ? describeFatalCloseCode(code)
                : (lastError ?? `Discord Gateway closed (code=${code})`),
            });
          },
        });

        yield* Deferred.await(opened).pipe(
          Effect.timeoutOrElse({
            duration: handshakeTimeoutMs,
            orElse: () =>
              Effect.fail(
                new DiscordWsHandshakeTimeoutError({
                  timeoutMs: handshakeTimeoutMs,
                  message: 'Discord Gateway WebSocket open timed out',
                })
              ),
          })
        );

        // Bind this socket+generation into `handshaking` before releasing HELLO/IDENTIFY/RESUME frames.
        if (!(yield* session.markHandshaking(socket))) return;
        yield* Deferred.succeed(handshakingReady, undefined);

        yield* Effect.raceFirst(Deferred.await(ready), Deferred.await(closed)).pipe(
          Effect.timeoutOrElse({
            duration: handshakeTimeoutMs,
            orElse: () =>
              Effect.fail(
                new DiscordWsHandshakeTimeoutError({
                  timeoutMs: handshakeTimeoutMs,
                  message: 'Discord Gateway READY/RESUMED handshake timed out',
                })
              ),
          })
        );

        if (!(yield* session.markConnected(socket))) return;
        yield* session.notifyInitialConnected;
        return yield* Deferred.await(closed);
      }),
      decideRetry: Effect.fnUntraced(function* ({ failure, reconnectAttempts }) {
        const retryable = 'retryable' in failure ? failure.retryable : true;
        const resetSession = 'resetSession' in failure ? failure.resetSession : false;
        if (resetSession) {
          yield* Ref.set(resumeRef, { _tag: 'fresh', seq: null });
        }
        if (!retryable) {
          return { kind: 'stop', error: failure.message } as const;
        }
        const jitter = yield* Random.next;
        const jitterBound = Math.min(1_000, reconnectBaseMs);
        const delayMs = resetSession
          ? Math.min(1_000, reconnectBaseMs) +
            Math.round(jitter * Math.min(4_000, reconnectBaseMs * 4))
          : Math.min(
              DEFAULT_RECONNECT_MAX_MS,
              Math.round(reconnectBaseMs * Math.pow(2, Math.min(reconnectAttempts - 1, 4))) +
                Math.round(jitter * jitterBound)
            );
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
