import net from 'node:net';
import util from 'node:util';
import { z } from 'zod';
import {
  APP_PROTOCOL_NAME,
  APP_PROTOCOL_VERSION,
  APP_SERVER_TRANSPORT_RAW_PIPE_V1,
  JSONRPC_ERROR_CODES,
  JSONRPC_VERSION,
  METHOD_INITIALIZE,
  METHOD_INITIALIZED,
  WireMessageStreamDecoder,
  WireSeqAckWindow,
  createControlWireFrame,
  decodeWireText,
  encodeWireFrame,
  encodeWireText,
  splitIntoWireChunks,
  type ClientRole,
  type InitializeParams,
  type InitializeResult,
  type InitializedNotification,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcRequestId,
  type ReassembledWireMessage,
  type WirePriority,
} from '../app-server-wire';

export const RunnerInvocationScopeSchema = z.object({
  workspaceId: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1).optional(),
});

export const InitializeResultSchema = z.object({
  protocolVersion: z.number().int().positive(),
  serverName: z.string().min(1),
  serverVersion: z.string().min(1),
  role: z.enum(['desktop_host', 'ui_client', 'agent_runner']),
  connectionEpoch: z.number().int().nonnegative(),
  assignedConnectionId: z.string().min(1),
  serverInstanceId: z.string().min(1).optional(),
  capabilities: z.array(z.string()).default([]),
  boundScope: RunnerInvocationScopeSchema.optional(),
  resumed: z.boolean().optional(),
  replayedFrames: z.number().int().nonnegative().optional(),
});

export const JsonRpcErrorSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});

export const JsonRpcResponseSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: z.union([z.number(), z.string()]),
  result: z.unknown().optional(),
  error: JsonRpcErrorSchema.optional(),
});

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  id: z.union([z.number(), z.string()]),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export const JsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal(JSONRPC_VERSION),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

export type AppServerRpcErrorKind =
  | 'BUSY'
  | 'FORBIDDEN'
  | 'TIMEOUT'
  | 'NOT_INITIALIZED'
  | 'CONFLICT'
  | 'UNAVAILABLE'
  | 'UNAUTHORIZED'
  | 'METHOD_NOT_FOUND'
  | 'INVALID_PARAMS'
  | 'INVALID_REQUEST'
  | 'PARSE_ERROR'
  | 'INTERNAL_ERROR'
  | 'UNKNOWN';

const RPC_ERROR_CLASSIFICATION: Record<number, { kind: AppServerRpcErrorKind; retryable: boolean }> =
  {
    [JSONRPC_ERROR_CODES.BUSY]: { kind: 'BUSY', retryable: true },
    [JSONRPC_ERROR_CODES.FORBIDDEN]: { kind: 'FORBIDDEN', retryable: false },
    [JSONRPC_ERROR_CODES.NOT_INITIALIZED]: { kind: 'NOT_INITIALIZED', retryable: false },
    [JSONRPC_ERROR_CODES.CONFLICT]: { kind: 'CONFLICT', retryable: false },
    [JSONRPC_ERROR_CODES.UNAVAILABLE]: { kind: 'UNAVAILABLE', retryable: true },
    [JSONRPC_ERROR_CODES.UNAUTHORIZED]: { kind: 'UNAUTHORIZED', retryable: false },
    [JSONRPC_ERROR_CODES.METHOD_NOT_FOUND]: { kind: 'METHOD_NOT_FOUND', retryable: false },
    [JSONRPC_ERROR_CODES.INVALID_PARAMS]: { kind: 'INVALID_PARAMS', retryable: false },
    [JSONRPC_ERROR_CODES.INVALID_REQUEST]: { kind: 'INVALID_REQUEST', retryable: false },
    [JSONRPC_ERROR_CODES.PARSE_ERROR]: { kind: 'PARSE_ERROR', retryable: false },
    [JSONRPC_ERROR_CODES.INTERNAL_ERROR]: { kind: 'INTERNAL_ERROR', retryable: false },
  };

/** Map a JSON-RPC 2.0 error code (and optional `data.code`) to a typed Lody error category. */
export function classifyAppServerRpcError(
  rpcCode: number,
  data?: unknown
): { kind: AppServerRpcErrorKind; retryable: boolean } {
  if (rpcCode === JSONRPC_ERROR_CODES.TIMEOUT) {
    const dataCode =
      data && typeof data === 'object' && 'code' in data && typeof data.code === 'string'
        ? data.code.toLowerCase()
        : undefined;
    return dataCode === 'forbidden'
      ? { kind: 'FORBIDDEN', retryable: false }
      : { kind: 'TIMEOUT', retryable: true };
  }
  return RPC_ERROR_CLASSIFICATION[rpcCode] ?? { kind: 'UNKNOWN', retryable: false };
}

/** Error returned by `lody-app-server` in a JSON-RPC 2.0 response envelope. */
export class AppServerRpcError extends Error {
  readonly rpcCode: number;
  readonly kind: AppServerRpcErrorKind;
  readonly retryable: boolean;
  readonly data?: unknown;

  constructor(args: { rpcCode: number; message: string; data?: unknown }) {
    const classified = classifyAppServerRpcError(args.rpcCode, args.data);
    super(args.message);
    this.name = 'AppServerRpcError';
    this.rpcCode = args.rpcCode;
    this.kind = classified.kind;
    this.retryable = classified.retryable;
    this.data = args.data;
  }
}

export type AppServerTransportErrorCode =
  | 'CONNECT_FAILED'
  | 'AUTH_FAILED'
  | 'TIMEOUT'
  | 'DISCONNECTED'
  | 'CLOSED'
  | 'PROTOCOL_ERROR';

/** Error raised on socket connect, handshake, framing, or pipe disconnection failures. */
export class AppServerTransportError extends Error {
  readonly code: AppServerTransportErrorCode;
  readonly retryable: boolean;

  constructor(
    code: AppServerTransportErrorCode,
    message: string,
    options?: { cause?: unknown; retryable?: boolean }
  ) {
    super(message, options);
    this.name = 'AppServerTransportError';
    this.code = code;
    this.retryable =
      options?.retryable ??
      (code === 'TIMEOUT' || code === 'DISCONNECTED' || code === 'CONNECT_FAILED');
  }
}

/** Minimal socket contract shared across `net.Socket` and Electron mock sockets. */
export interface PipeSocketLike {
  readonly writable?: boolean;
  readonly destroyed?: boolean;
  readonly closed?: boolean;
  writableNeedDrain?: boolean;
  write(chunk: Uint8Array): boolean;
  pause?(): void;
  resume?(): void;
  end(): void;
  destroy(error?: Error): void;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'close', listener: (hadError: boolean) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'connect', listener: () => void): unknown;
  once(event: 'drain', listener: () => void): unknown;
  once(event: 'close', listener: (hadError: boolean) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
  removeListener?(event: string, listener: (...args: any[]) => void): unknown;
}

/** Redact any credential substrings before surfacing transport or RPC errors. */
export function redactSecretStrings(
  text: string,
  secrets: readonly (string | undefined)[]
): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }
  return sanitized;
}

/** Detect transient Windows Named Pipe `ERROR_PIPE_BUSY` (`EBUSY`/`EAGAIN`/`-4082`). */
export function isWindowsPipeBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as NodeJS.ErrnoException;
  if (err.code === 'EBUSY' || err.code === 'EAGAIN' || err.errno === -4082) return true;
  const msg = typeof err.message === 'string' ? err.message.toUpperCase() : '';
  return msg.includes('ERROR_PIPE_BUSY') || msg.includes('PIPE_BUSY');
}

function removeSocketListener(
  socket: PipeSocketLike,
  event: string,
  listener: (...args: any[]) => void
): void {
  if (typeof socket.off === 'function') socket.off(event, listener);
  else socket.removeListener?.(event, listener);
}

/** Write encoded wire frame buffers sequentially, awaiting socket `drain` with cancellation support. */
export async function writeEncodedFrames(
  socket: PipeSocketLike,
  buffers: readonly Uint8Array[],
  options: { signal?: AbortSignal } = {}
): Promise<void> {
  const signal = options.signal;
  const abortError = (): Error => {
    const reason = signal?.reason;
    if (reason instanceof Error) return reason;
    return new AppServerTransportError('TIMEOUT', 'App-server pipe write cancelled', {
      cause: reason,
    });
  };
  if (signal?.aborted) {
    throw abortError();
  }
  for (const buf of buffers) {
    if (signal?.aborted) {
      throw abortError();
    }
    if (socket.destroyed || socket.writable === false) {
      throw new AppServerTransportError('DISCONNECTED', 'App-server pipe socket is not writable');
    }
    if (!socket.write(buf)) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          removeSocketListener(socket, 'drain', onDrain);
          removeSocketListener(socket, 'error', onError);
          removeSocketListener(socket, 'close', onClose);
          signal?.removeEventListener('abort', onAbort);
        };
        const onDrain = (): void => {
          cleanup();
          resolve();
        };
        const onError = (err: Error): void => {
          cleanup();
          reject(err);
        };
        const onClose = (): void => {
          cleanup();
          reject(
            new AppServerTransportError('DISCONNECTED', 'App-server pipe closed during write')
          );
        };
        const onAbort = (): void => {
          cleanup();
          reject(abortError());
        };
        socket.once('drain', onDrain);
        socket.once('error', onError);
        socket.once('close', onClose);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

function connectSocketOnce(
  ipcPath: string,
  timeoutMs: number,
  secrets: readonly (string | undefined)[],
  createSocket?: (ipcPath: string) => PipeSocketLike
): Promise<PipeSocketLike> {
  return new Promise<PipeSocketLike>((resolve, reject) => {
    const socket = createSocket ? createSocket(ipcPath) : net.createConnection({ path: ipcPath });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      removeSocketListener(socket, 'connect', onConnect);
      removeSocketListener(socket, 'error', onError);
      socket.on('error', () => {});
      socket.destroy();
      reject(
        new AppServerTransportError(
          'TIMEOUT',
          `Timed out connecting to app-server at ${ipcPath} after ${timeoutMs}ms`
        )
      );
    }, timeoutMs);

    const onConnect = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeSocketListener(socket, 'error', onError);
      resolve(socket);
    };
    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeSocketListener(socket, 'connect', onConnect);
      socket.destroy();
      const transportErr = new AppServerTransportError(
        'CONNECT_FAILED',
        `Failed to connect to app-server at ${ipcPath}: ${redactSecretStrings(error.message, secrets)}`,
        { cause: error }
      );
      if (isWindowsPipeBusyError(error)) {
        Object.assign(transportErr, {
          errno: (error as NodeJS.ErrnoException).errno,
          pipeBusyCode: (error as NodeJS.ErrnoException).code,
        });
      }
      reject(transportErr);
    };

    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/** Connect a UDS or Windows Named Pipe socket with timeout and `ERROR_PIPE_BUSY` retry. */
export async function connectPipeSocket(args: {
  ipcPath: string;
  kind?: 'unix' | 'pipe';
  connectTimeoutMs?: number;
  pipeBusyMaxRetries?: number;
  pipeBusyInitialDelayMs?: number;
  secrets?: readonly (string | undefined)[];
  createSocket?: (ipcPath: string) => PipeSocketLike;
}): Promise<PipeSocketLike> {
  const kind = args.kind ?? (args.ipcPath.startsWith('\\\\.\\pipe\\') ? 'pipe' : 'unix');
  const connectTimeoutMs = args.connectTimeoutMs ?? 10_000;
  const maxAttempts = kind === 'pipe' ? Math.max(1, (args.pipeBusyMaxRetries ?? 5) + 1) : 1;
  const secrets = args.secrets ?? [];

  let delayMs = Math.max(1, args.pipeBusyInitialDelayMs ?? 25);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await connectSocketOnce(args.ipcPath, connectTimeoutMs, secrets, args.createSocket);
    } catch (error) {
      if (kind !== 'pipe' || attempt + 1 >= maxAttempts || !isWindowsPipeBusyError(error)) {
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      delayMs = Math.min(delayMs * 2, 500);
    }
  }
  throw new AppServerTransportError('CONNECT_FAILED', 'Failed to connect to app-server endpoint');
}

export type AppServerEndpointProbeResult =
  | { readonly status: 'reachable' }
  | { readonly status: 'not_listening'; readonly code: 'ENOENT' | 'ECONNREFUSED' | 'ENOTSOCK' }
  | { readonly status: 'inconclusive'; readonly reason: string };

const DEFINITIVE_NOT_LISTENING_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK']);

/**
 * Probe whether a local UDS or Windows Named Pipe endpoint is actively accepting
 * connections, closing the probe socket immediately upon connect.
 * Only definitive "nobody is listening" OS errors (`ENOENT`, `ECONNREFUSED`, `ENOTSOCK`)
 * report `not_listening`; timeouts, pipe-busy, and other errors report `inconclusive`.
 */
export async function probeAppServerEndpoint(
  ipcPath: string,
  options: {
    kind?: 'unix' | 'pipe';
    timeoutMs?: number;
    pipeBusyMaxRetries?: number;
    pipeBusyInitialDelayMs?: number;
    createSocket?: (ipcPath: string) => PipeSocketLike;
  } = {}
): Promise<AppServerEndpointProbeResult> {
  if (!ipcPath.trim()) {
    return { status: 'inconclusive', reason: 'empty_ipc_path' };
  }
  try {
    const socket = await connectPipeSocket({
      ipcPath,
      kind: options.kind,
      connectTimeoutMs: options.timeoutMs ?? 1_500,
      pipeBusyMaxRetries: options.pipeBusyMaxRetries ?? 2,
      pipeBusyInitialDelayMs: options.pipeBusyInitialDelayMs ?? 25,
      createSocket: options.createSocket,
    });
    // `connectSocketOnce` removes its error listener on connect; guard against
    // concurrent peer resets during immediate teardown.
    socket.on('error', () => {});
    socket.destroy();
    return { status: 'reachable' };
  } catch (error) {
    if (error instanceof AppServerTransportError && error.code === 'TIMEOUT') {
      return { status: 'inconclusive', reason: 'timeout' };
    }
    const cause =
      error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined) : undefined;
    if (isWindowsPipeBusyError(error) || isWindowsPipeBusyError(cause)) {
      return { status: 'inconclusive', reason: 'pipe_busy' };
    }
    const errnoCode = typeof cause?.code === 'string' ? cause.code : undefined;
    if (
      error instanceof AppServerTransportError &&
      error.code === 'CONNECT_FAILED' &&
      errnoCode &&
      DEFINITIVE_NOT_LISTENING_CODES.has(errnoCode)
    ) {
      return {
        status: 'not_listening',
        code: errnoCode as 'ENOENT' | 'ECONNREFUSED' | 'ENOTSOCK',
      };
    }
    return {
      status: 'inconclusive',
      reason: errnoCode ?? (error instanceof AppServerTransportError ? error.code : 'unknown'),
    };
  }
}

export interface AppServerPipeConnectionOptions {
  readonly ipcPath: string;
  readonly endpoint?: string;
  readonly kind?: 'unix' | 'pipe';
  readonly role: ClientRole;
  readonly token: string;
  readonly invocationToken?: string;
  readonly clientInstanceId: string;
  readonly capabilities?: string[];
  readonly clientName?: string;
  readonly clientVersion?: string;
  readonly resumeConnectionId?: string;
  readonly lastAckId?: number;
  readonly connectTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly pipeBusyMaxRetries?: number;
  readonly pipeBusyInitialDelayMs?: number;
  readonly autoAckThreshold?: number;
  readonly createSocket?: (ipcPath: string) => PipeSocketLike;
}

export interface AppServerPipeConnectionState {
  readonly endpoint: string;
  readonly socket: PipeSocketLike;
  readonly streamDecoder: WireMessageStreamDecoder;
  readonly seqAck: WireSeqAckWindow;
  readonly secrets: readonly (string | undefined)[];
  readonly handshakeResult: InitializeResult;
  readonly defaultRequestTimeoutMs: number;
  readonly initialMessages?: ReassembledWireMessage[];
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export type AppServerPipeRequestHandler = (request: JsonRpcRequest) => Promise<unknown> | unknown;

interface PendingPong {
  resolve: (info: { ackId: number }) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function buildJsonRpcEncodedFrames(args: {
  body: Record<string, unknown>;
  streamId: number;
  seqAck: WireSeqAckWindow;
  priority?: WirePriority;
}): { frames: Uint8Array[]; ackId: number } {
  const ackId = args.seqAck.lastReceivedSeqId;
  const frames = splitIntoWireChunks({
    kind: 'rpc_json',
    streamId: args.streamId,
    ackId,
    header: args.priority ? { priority: args.priority } : undefined,
    payload: encodeWireText(JSON.stringify(args.body)),
    nextSeq: () => args.seqAck.allocateSeqId(),
  });
  return { frames: frames.map(encodeWireFrame), ackId };
}

function runInitializeHandshake(args: {
  socket: PipeSocketLike;
  decoder: WireMessageStreamDecoder;
  seqAck: WireSeqAckWindow;
  options: AppServerPipeConnectionOptions;
  secrets: readonly (string | undefined)[];
  connectTimeoutMs: number;
  trailingMessages: ReassembledWireMessage[];
}): Promise<InitializeResult> {
  const { socket, decoder, seqAck, options, secrets, connectTimeoutMs, trailingMessages } = args;
  return new Promise<InitializeResult>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      fail(
        new AppServerTransportError(
          'TIMEOUT',
          `Timed out awaiting app-server initialize response after ${connectTimeoutMs}ms`
        )
      );
    }, connectTimeoutMs);
    timer.unref?.();

    const cleanup = (): void => {
      removeSocketListener(socket, 'data', onData);
      removeSocketListener(socket, 'error', onError);
      removeSocketListener(socket, 'close', onClose);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(error);
    };
    const succeed = (result: InitializeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(result);
    };

    const onData = (chunk: Uint8Array): void => {
      let messages: ReassembledWireMessage[];
      try {
        messages = decoder.pushChunk(chunk);
      } catch (error) {
        const msg = redactSecretStrings(
          error instanceof Error ? error.message : String(error),
          secrets
        );
        fail(new AppServerTransportError('PROTOCOL_ERROR', msg, { cause: error, retryable: false }));
        return;
      }

      for (let idx = 0; idx < messages.length; idx += 1) {
        const msg = messages[idx];
        if (!msg) continue;
        seqAck.recordIncoming(msg.seqId, msg.ackId);
        if (msg.kind === 'ping') {
          const ackId = seqAck.lastReceivedSeqId;
          socket.write(encodeWireFrame(createControlWireFrame('pong', ackId)));
          seqAck.markAckSent(ackId);
          continue;
        }
        if (msg.kind === 'close') {
          fail(
            new AppServerTransportError(
              'AUTH_FAILED',
              `App-server closed connection during ${options.role} initialize handshake`,
              { retryable: false }
            )
          );
          return;
        }
        if (msg.kind !== 'rpc_json') continue;

        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(decodeWireText(msg.payload));
        } catch (error) {
          fail(
            new AppServerTransportError(
              'PROTOCOL_ERROR',
              'Invalid JSON payload in initialize response',
              { cause: error, retryable: false }
            )
          );
          return;
        }
        const resp = JsonRpcResponseSchema.safeParse(parsedJson);
        if (!resp.success || resp.data.id !== 1) continue;
        if (resp.data.error) {
          fail(
            new AppServerRpcError({
              rpcCode: resp.data.error.code,
              message: redactSecretStrings(resp.data.error.message, secrets),
              data: resp.data.error.data,
            })
          );
          return;
        }
        const parsedInit = InitializeResultSchema.safeParse(resp.data.result);
        if (!parsedInit.success) {
          fail(
            new AppServerTransportError(
              'PROTOCOL_ERROR',
              `Invalid initialize result payload: ${parsedInit.error.issues.map((i) => i.message).join('; ')}`,
              { cause: parsedInit.error, retryable: false }
            )
          );
          return;
        }
        if (parsedInit.data.protocolVersion !== APP_PROTOCOL_VERSION) {
          fail(
            new AppServerTransportError(
              'PROTOCOL_ERROR',
              `Unsupported app-server protocolVersion ${parsedInit.data.protocolVersion}; expected ${APP_PROTOCOL_VERSION}`,
              { retryable: false }
            )
          );
          return;
        }
        if (parsedInit.data.role !== options.role) {
          fail(
            new AppServerTransportError(
              'PROTOCOL_ERROR',
              `Unexpected negotiated role "${parsedInit.data.role}"; expected "${options.role}"`,
              { retryable: false }
            )
          );
          return;
        }
        if (idx + 1 < messages.length) {
          trailingMessages.push(...messages.slice(idx + 1));
        }
        succeed(parsedInit.data);
        return;
      }
    };

    const onError = (error: Error): void => {
      fail(
        new AppServerTransportError(
          'DISCONNECTED',
          `App-server handshake socket error: ${redactSecretStrings(error.message, secrets)}`,
          { cause: error }
        )
      );
    };
    const onClose = (): void => {
      fail(
        new AppServerTransportError(
          'AUTH_FAILED',
          `App-server closed connection before completing ${options.role} handshake (authentication or protocol check rejected)`,
          { retryable: false }
        )
      );
    };

    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);

    const initParams: InitializeParams = {
      protocolVersion: APP_PROTOCOL_VERSION,
      role: options.role,
      token: options.token,
      clientInstanceId: options.clientInstanceId,
      ...(options.invocationToken ? { invocationToken: options.invocationToken } : {}),
      capabilities: options.capabilities ?? [APP_PROTOCOL_NAME, APP_SERVER_TRANSPORT_RAW_PIPE_V1],
      ...(options.clientName ? { clientName: options.clientName } : {}),
      ...(options.clientVersion ? { clientVersion: options.clientVersion } : {}),
      ...(options.resumeConnectionId ? { resumeConnectionId: options.resumeConnectionId } : {}),
      ...(options.lastAckId !== undefined ? { lastAckId: options.lastAckId } : {}),
    };
    const { frames } = buildJsonRpcEncodedFrames({
      body: { jsonrpc: JSONRPC_VERSION, id: 1, method: METHOD_INITIALIZE, params: initParams },
      streamId: 1,
      seqAck,
      priority: 'p0',
    });
    for (const frame of frames) socket.write(frame);
  });
}

/**
 * Reusable Node 18-byte hybrid frame pipe connection implementing the 3-step
 * `lody-app-protocol` handshake, `seq/ack` tracking, `ping`/`pong`/`close`
 * control frames, chunked JSON-RPC 2.0 requests, notifications, and secret redaction.
 */
export class AppServerPipeConnection {
  readonly handshakeResult: InitializeResult;

  protected readonly endpointUri: string;
  readonly #secrets: readonly (string | undefined)[];
  private readonly socket: PipeSocketLike;
  private readonly streamDecoder: WireMessageStreamDecoder;
  private readonly seqAck: WireSeqAckWindow;
  private readonly pendingRequests = new Map<JsonRpcRequestId, PendingRequest>();
  private readonly pendingPongs: PendingPong[] = [];
  private readonly notificationListeners = new Set<(notification: JsonRpcNotification) => void>();
  private readonly closeListeners = new Set<
    (info: { reason?: string; unexpected: boolean }) => void
  >();
  private readonly defaultRequestTimeoutMs: number;

  private requestHandler: AppServerPipeRequestHandler | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private nextRequestId = 2;
  private state: 'ready' | 'closing' | 'closed' = 'ready';
  private closePromise: Promise<void> | null = null;
  private closeReasonFromPeer: string | undefined;

  protected constructor(args: AppServerPipeConnectionState) {
    this.endpointUri = args.endpoint;
    this.socket = args.socket;
    this.streamDecoder = args.streamDecoder;
    this.seqAck = args.seqAck;
    this.#secrets = args.secrets;
    this.handshakeResult = args.handshakeResult;
    this.defaultRequestTimeoutMs = args.defaultRequestTimeoutMs;

    this.socket.on('data', (chunk: Uint8Array) => this.handleIncomingChunk(chunk));
    this.socket.on('error', (error: Error) => this.handleSocketFailure(error));
    this.socket.on('close', () => this.handleSocketClosed());
    if (args.initialMessages && args.initialMessages.length > 0) {
      queueMicrotask(() => {
        if (this.state === 'ready') this.processDecodedMessages(args.initialMessages ?? []);
      });
    }
  }

  get lastAckId(): number {
    return this.seqAck.lastReceivedSeqId;
  }

  get peerAckId(): number {
    return this.seqAck.peerAckId;
  }

  get closed(): boolean {
    return this.state !== 'ready';
  }

  /** Open a socket, perform the 3-step handshake, and return initialized connection state. */
  protected static async establishState(
    options: AppServerPipeConnectionOptions
  ): Promise<AppServerPipeConnectionState> {
    const secrets = [options.token, options.invocationToken] as const;
    const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
    const defaultRequestTimeoutMs = options.requestTimeoutMs ?? 30_000;

    const socket = await connectPipeSocket({
      ipcPath: options.ipcPath,
      kind: options.kind,
      connectTimeoutMs,
      pipeBusyMaxRetries: options.pipeBusyMaxRetries,
      pipeBusyInitialDelayMs: options.pipeBusyInitialDelayMs,
      secrets,
      createSocket: options.createSocket,
    });

    const decoder = new WireMessageStreamDecoder();
    const seqAck = new WireSeqAckWindow({ autoAckThreshold: options.autoAckThreshold ?? 16 });
    const trailingMessages: ReassembledWireMessage[] = [];

    try {
      const handshakeResult = await runInitializeHandshake({
        socket,
        decoder,
        seqAck,
        options,
        secrets,
        connectTimeoutMs,
        trailingMessages,
      });

      const initializedParams: InitializedNotification = {
        protocolVersion: APP_PROTOCOL_VERSION,
        role: options.role,
      };
      const { frames, ackId } = buildJsonRpcEncodedFrames({
        body: { jsonrpc: JSONRPC_VERSION, method: METHOD_INITIALIZED, params: initializedParams },
        streamId: 1,
        seqAck,
        priority: 'p0',
      });
      await writeEncodedFrames(socket, frames);
      seqAck.markAckSent(ackId);

      return {
        endpoint: options.endpoint ?? options.ipcPath,
        socket,
        streamDecoder: decoder,
        seqAck,
        secrets,
        handshakeResult,
        defaultRequestTimeoutMs,
        initialMessages: trailingMessages,
      };
    } catch (error) {
      socket.destroy();
      if (error instanceof Error) {
        error.message = redactSecretStrings(error.message, secrets);
      }
      throw error;
    }
  }

  /** Connect over UDS / Windows Named Pipe and complete the 3-step `initialize` -> `initialized` handshake. */
  static async connect(options: AppServerPipeConnectionOptions): Promise<AppServerPipeConnection> {
    return new AppServerPipeConnection(await AppServerPipeConnection.establishState(options));
  }

  onNotification(listener: (notification: JsonRpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => this.notificationListeners.delete(listener);
  }

  /** Register a handler for incoming server-to-client JSON-RPC 2.0 requests. */
  onRequest(handler: AppServerPipeRequestHandler): () => void {
    this.requestHandler = handler;
    return () => {
      if (this.requestHandler === handler) {
        this.requestHandler = null;
      }
    };
  }

  setRequestHandler(handler: AppServerPipeRequestHandler | null): void {
    this.requestHandler = handler;
  }

  onClose(listener: (info: { reason?: string; unexpected: boolean }) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  private enqueueSerializedWrite(task: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    const run = async (): Promise<void> => {
      if (signal?.aborted) {
        const reason = signal.reason;
        throw reason instanceof Error
          ? reason
          : new AppServerTransportError('TIMEOUT', 'App-server pipe write cancelled', {
              cause: reason,
            });
      }
      if (this.state !== 'ready') {
        throw new AppServerTransportError('CLOSED', 'App-server pipe client is not ready', {
          retryable: false,
        });
      }
      await task();
    };
    const op = this.writeQueue.then(run, run);
    this.writeQueue = op.catch(() => {});
    return op;
  }

  async request<TResult = unknown>(
    method: string,
    params?: unknown,
    options: {
      id?: JsonRpcRequestId;
      timeoutMs?: number;
      signal?: AbortSignal;
      schema?: z.ZodType<TResult>;
      priority?: WirePriority;
    } = {}
  ): Promise<TResult> {
    if (this.state !== 'ready') {
      throw new AppServerTransportError(
        'CLOSED',
        `Cannot send "${method}" on a ${this.state} app-server pipe client`,
        { retryable: false }
      );
    }
    if (options.signal?.aborted) {
      const reason = options.signal.reason;
      throw reason instanceof Error
        ? reason
        : new AppServerTransportError('TIMEOUT', `App-server RPC "${method}" aborted`, {
            cause: reason,
          });
    }

    const id: JsonRpcRequestId = options.id ?? `c:${this.nextRequestId++}`;
    if (this.pendingRequests.has(id)) {
      throw new AppServerRpcError({
        rpcCode: JSONRPC_ERROR_CODES.INVALID_REQUEST,
        message: `Duplicate in-flight app-server request id "${String(id)}"`,
      });
    }
    const timeoutMs = options.timeoutMs ?? this.defaultRequestTimeoutMs;
    const opController = new AbortController();

    const result = await new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onExternalAbort: (() => void) | undefined;

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (onExternalAbort && options.signal) {
          options.signal.removeEventListener('abort', onExternalAbort);
          onExternalAbort = undefined;
        }
      };

      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        this.pendingRequests.delete(id);
        cleanup();
        if (!opController.signal.aborted) {
          opController.abort(error);
        }
        reject(error);
      };

      const succeed = (value: unknown): void => {
        if (settled) return;
        settled = true;
        this.pendingRequests.delete(id);
        cleanup();
        resolve(value);
      };

      timer = setTimeout(() => {
        fail(
          new AppServerTransportError(
            'TIMEOUT',
            `App-server RPC "${method}" timed out after ${timeoutMs}ms`
          )
        );
      }, timeoutMs);
      timer.unref?.();

      if (options.signal) {
        onExternalAbort = () => {
          const reason = options.signal!.reason;
          const err =
            reason instanceof Error
              ? reason
              : new AppServerTransportError('TIMEOUT', `App-server RPC "${method}" aborted`, {
                  cause: reason,
                });
          fail(err);
        };
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      this.pendingRequests.set(id, { resolve: succeed, reject: fail, cleanup });

      void this.enqueueSerializedWrite(async () => {
        const { frames, ackId } = buildJsonRpcEncodedFrames({
          body: {
            jsonrpc: JSONRPC_VERSION,
            id,
            method,
            ...(params !== undefined ? { params } : {}),
          },
          streamId: this.seqAck.allocateStreamId(),
          seqAck: this.seqAck,
          priority: options.priority,
        });
        await writeEncodedFrames(this.socket, frames, { signal: opController.signal });
        this.seqAck.markAckSent(ackId);
      }, opController.signal).catch((error) => {
        fail(this.sanitizeTransportError(error, `Failed to write app-server request "${method}"`));
      });
    });

    return options.schema ? options.schema.parse(result) : (result as TResult);
  }

  async notify(
    method: string,
    params?: unknown,
    options: { priority?: WirePriority; signal?: AbortSignal } = {}
  ): Promise<void> {
    if (this.state !== 'ready') {
      throw new AppServerTransportError(
        'CLOSED',
        `Cannot send notification "${method}" on a ${this.state} app-server pipe client`,
        { retryable: false }
      );
    }
    await this.enqueueSerializedWrite(async () => {
      const { frames, ackId } = buildJsonRpcEncodedFrames({
        body: { jsonrpc: JSONRPC_VERSION, method, ...(params !== undefined ? { params } : {}) },
        streamId: this.seqAck.allocateStreamId(),
        seqAck: this.seqAck,
        priority: options.priority,
      });
      await writeEncodedFrames(this.socket, frames, { signal: options.signal });
      this.seqAck.markAckSent(ackId);
    }, options.signal);
  }

  async ping(timeoutMs: number = 5_000): Promise<{ ackId: number }> {
    if (this.state !== 'ready') {
      throw new AppServerTransportError('CLOSED', 'Cannot ping a closed app-server pipe client', {
        retryable: false,
      });
    }
    const controller = new AbortController();
    return await new Promise<{ ackId: number }>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const idx = this.pendingPongs.findIndex((entry) => entry.resolve === onPong);
        if (idx >= 0) this.pendingPongs.splice(idx, 1);
        const err = new AppServerTransportError(
          'TIMEOUT',
          `App-server ping timed out after ${timeoutMs}ms`
        );
        controller.abort(err);
        reject(err);
      }, timeoutMs);
      timer.unref?.();

      const onPong = (info: { ackId: number }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(info);
      };
      const onReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };
      this.pendingPongs.push({ resolve: onPong, reject: onReject, timer });

      void this.enqueueSerializedWrite(async () => {
        const ackId = this.seqAck.lastReceivedSeqId;
        await writeEncodedFrames(
          this.socket,
          [encodeWireFrame(createControlWireFrame('ping', ackId))],
          { signal: controller.signal }
        );
        this.seqAck.markAckSent(ackId);
      }, controller.signal).catch((error) => {
        const idx = this.pendingPongs.findIndex((entry) => entry.resolve === onPong);
        if (idx >= 0) this.pendingPongs.splice(idx, 1);
        onReject(this.sanitizeTransportError(error, 'Failed to write app-server ping'));
      });
    });
  }

  async sendAck(): Promise<void> {
    if (this.state !== 'ready') return;
    await this.enqueueSerializedWrite(async () => {
      const ackId = this.seqAck.lastReceivedSeqId;
      await writeEncodedFrames(this.socket, [
        encodeWireFrame(createControlWireFrame('ack', ackId)),
      ]);
      this.seqAck.markAckSent(ackId);
    });
  }

  async close(reason?: string): Promise<void> {
    if (this.closePromise) return await this.closePromise;
    if (this.state === 'closed') return;

    this.state = 'closing';
    this.closePromise = (async () => {
      this.rejectAllPending(
        new AppServerTransportError('CLOSED', reason ?? 'App-server pipe client closed', {
          retryable: false,
        })
      );
      if (!this.socket.closed && !this.socket.destroyed) {
        await new Promise<void>((resolve) => {
          let finished = false;
          const onClose = (): void => finish();
          const finish = (): void => {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            removeSocketListener(this.socket, 'close', onClose);
            resolve();
          };
          const timer = setTimeout(() => {
            this.socket.destroy();
            finish();
          }, 500);
          timer.unref?.();
          this.socket.once('close', onClose);

          if (this.socket.writable !== false && !this.socket.destroyed) {
            try {
              const closeFrame = createControlWireFrame(
                'close',
                this.seqAck.lastReceivedSeqId,
                reason ? { closeReason: reason } : undefined
              );
              this.socket.write(encodeWireFrame(closeFrame));
            } catch {
              this.socket.destroy();
              finish();
              return;
            }
          }
          try {
            this.socket.end();
          } catch {
            this.socket.destroy();
            finish();
          }
        });
      }
      this.state = 'closed';
    })();

    return await this.closePromise;
  }

  toJSON(): Record<string, unknown> {
    return {
      endpoint: this.endpointUri,
      role: this.handshakeResult.role,
      connectionEpoch: this.handshakeResult.connectionEpoch,
      assignedConnectionId: this.handshakeResult.assignedConnectionId,
      closed: this.closed,
    };
  }

  [util.inspect.custom](): Record<string, unknown> {
    return this.toJSON();
  }

  private handleIncomingChunk(chunk: Uint8Array): void {
    let messages: ReassembledWireMessage[];
    try {
      messages = this.streamDecoder.pushChunk(chunk);
    } catch (error) {
      const protocolError = this.sanitizeTransportError(
        error,
        'Wire protocol decode error on app-server pipe',
        'PROTOCOL_ERROR'
      );
      this.rejectAllPending(protocolError);
      this.socket.destroy(protocolError);
      return;
    }
    this.processDecodedMessages(messages);
  }

  private processDecodedMessages(messages: readonly ReassembledWireMessage[]): void {
    for (const msg of messages) {
      this.seqAck.recordIncoming(msg.seqId, msg.ackId);
      if (msg.kind === 'ping') {
        if (this.state === 'ready' && !this.socket.destroyed && this.socket.writable !== false) {
          const ackId = this.seqAck.lastReceivedSeqId;
          this.socket.write(encodeWireFrame(createControlWireFrame('pong', ackId)));
          this.seqAck.markAckSent(ackId);
        }
        continue;
      }
      if (msg.kind === 'pong') {
        const waiter = this.pendingPongs.shift();
        if (waiter) {
          clearTimeout(waiter.timer);
          waiter.resolve({ ackId: msg.ackId });
        }
        continue;
      }
      if (msg.kind === 'ack') continue;
      if (msg.kind === 'close') {
        this.closeReasonFromPeer = msg.header?.closeReason;
        const suffix = this.closeReasonFromPeer ? ` (${this.closeReasonFromPeer})` : '';
        this.state = 'closed';
        this.rejectAllPending(
          new AppServerTransportError('CLOSED', `App-server sent Close frame${suffix}`, {
            retryable: false,
          })
        );
        this.socket.end();
        this.emitClose({ reason: this.closeReasonFromPeer, unexpected: false });
        continue;
      }
      if (msg.kind === 'rpc_json') {
        this.handleRpcJsonMessage(msg.payload);
      }
    }

    if (this.state === 'ready' && this.seqAck.shouldSendAck()) {
      void this.sendAck().catch(() => {});
    }
  }

  private handleRpcJsonMessage(payload: Uint8Array): void {
    let decoded: unknown;
    try {
      decoded = JSON.parse(decodeWireText(payload));
    } catch {
      return;
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return;
    const record = decoded as Record<string, unknown>;
    const hasMethod = typeof record.method === 'string' && record.method.length > 0;
    const hasId = 'id' in record && record.id !== undefined && record.id !== null;

    if (hasMethod && hasId) {
      const req = JsonRpcRequestSchema.safeParse(decoded);
      if (!req.success) return;
      void this.dispatchIncomingRequest(req.data);
      return;
    }

    if (!hasMethod && hasId) {
      const resp = JsonRpcResponseSchema.safeParse(decoded);
      if (!resp.success) return;
      const pending = this.pendingRequests.get(resp.data.id);
      if (!pending) return;
      if (resp.data.error) {
        pending.reject(
          new AppServerRpcError({
            rpcCode: resp.data.error.code,
            message: redactSecretStrings(resp.data.error.message, this.#secrets),
            data: resp.data.error.data,
          })
        );
      } else {
        pending.resolve(resp.data.result);
      }
      return;
    }

    if (hasMethod && !hasId) {
      const note = JsonRpcNotificationSchema.safeParse(decoded);
      if (!note.success) return;
      for (const listener of this.notificationListeners) {
        try {
          listener(note.data);
        } catch {
          continue;
        }
      }
    }
  }

  private async dispatchIncomingRequest(req: JsonRpcRequest): Promise<void> {
    let body: Record<string, unknown>;
    if (!this.requestHandler) {
      body = {
        jsonrpc: JSONRPC_VERSION,
        id: req.id,
        error: {
          code: JSONRPC_ERROR_CODES.METHOD_NOT_FOUND,
          message: `Unhandled server request method "${req.method}"`,
        },
      };
    } else {
      try {
        const result = await this.requestHandler(req);
        body = {
          jsonrpc: JSONRPC_VERSION,
          id: req.id,
          result: result ?? null,
        };
      } catch (error) {
        const rpcCode =
          error instanceof AppServerRpcError
            ? error.rpcCode
            : error &&
                typeof error === 'object' &&
                'code' in error &&
                typeof (error as { code?: unknown }).code === 'number'
              ? (error as { code: number }).code
              : JSONRPC_ERROR_CODES.INTERNAL_ERROR;
        const rawMessage = error instanceof Error ? error.message : String(error);
        const data =
          error instanceof AppServerRpcError
            ? error.data
            : error && typeof error === 'object' && 'data' in error
              ? (error as { data?: unknown }).data
              : undefined;
        body = {
          jsonrpc: JSONRPC_VERSION,
          id: req.id,
          error: {
            code: rpcCode,
            message: redactSecretStrings(rawMessage, this.#secrets),
            ...(data !== undefined ? { data } : {}),
          },
        };
      }
    }

    if (this.state !== 'ready') return;
    await this.enqueueSerializedWrite(async () => {
      const { frames, ackId } = buildJsonRpcEncodedFrames({
        body,
        streamId: this.seqAck.allocateStreamId(),
        seqAck: this.seqAck,
        priority: 'p1',
      });
      await writeEncodedFrames(this.socket, frames);
      this.seqAck.markAckSent(ackId);
    }).catch(() => {});
  }

  private handleSocketFailure(error: Error): void {
    this.rejectAllPending(
      this.sanitizeTransportError(
        error,
        'App-server pipe disconnected with socket error',
        'DISCONNECTED'
      )
    );
  }

  private handleSocketClosed(): void {
    const unexpected = this.state === 'ready';
    if (this.state !== 'closed') this.state = 'closed';
    const reason = this.closeReasonFromPeer;
    this.rejectAllPending(
      new AppServerTransportError(
        unexpected ? 'DISCONNECTED' : 'CLOSED',
        unexpected
          ? 'App-server pipe closed unexpectedly before response arrived'
          : 'App-server pipe closed'
      )
    );
    if (unexpected || reason !== undefined) {
      this.emitClose({ reason, unexpected });
    }
  }

  private emitClose(info: { reason?: string; unexpected: boolean }): void {
    for (const listener of this.closeListeners) {
      try {
        listener(info);
      } catch {
        continue;
      }
    }
    this.closeListeners.clear();
  }

  private rejectAllPending(error: Error): void {
    for (const [, pending] of [...this.pendingRequests.entries()]) {
      pending.reject(error);
    }
    while (this.pendingPongs.length > 0) {
      const pong = this.pendingPongs.shift();
      if (pong) {
        clearTimeout(pong.timer);
        pong.reject(error);
      }
    }
  }

  private sanitizeTransportError(
    error: unknown,
    fallbackPrefix: string,
    code: AppServerTransportErrorCode = 'DISCONNECTED'
  ): AppServerTransportError {
    if (error instanceof AppServerTransportError) {
      error.message = redactSecretStrings(error.message, this.#secrets);
      return error;
    }
    const raw = error instanceof Error ? error.message : String(error);
    return new AppServerTransportError(
      code,
      `${fallbackPrefix}: ${redactSecretStrings(raw, this.#secrets)}`,
      { cause: error }
    );
  }
}
