/**
 * V2-first ACP wire protocol negotiation, Detachable Stream Valve, and
 * `ProtocolVersionCacheStore` (`drivers/negotiate-connection.ts`).
 *
 * `@agentclientprotocol/sdk` v2 `ClientConnection` aborts its attached `Stream` if a V1
 * peer answers `initialize({ protocolVersion: 2 })` with `{ protocolVersion: 1, ... }` or
 * rejects `protocolVersion: 2` with `-32022` / `-32602`.
 *
 * `negotiateWireDriverOnStream` interposes a zero-copy Detachable Stream Valve during the
 * single `initialize` round-trip:
 * - If the peer responds with a valid V2 `InitializeResponse` (`protocolVersion === 2`
 *   with `info.{name, version}`), the valve locks into pass-through mode and `V2WireConnection`
 *   owns the stream natively.
 * - If the peer negotiates down with `{ result: { protocolVersion: 1, ... } }` or echoes
 *   `protocolVersion` without V2 `info`, the valve detaches cleanly before closing the V2
 *   wrapper, preserving the live `Stream` and attaching `V1WireConnection` in 1 RTT.
 * - If the peer rejects V2 `initialize` with `-32022` / `-32602` / `-32600`, the valve
 *   detaches cleanly and performs a V1 `initialize`.
 * - On any abort or non-downgrade error, the valve releases its locks and closes the
 *   in-flight `V2WireConnection` so handles never leak.
 */

import * as acp from '@agentclientprotocol/sdk/unstable';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { AgentProtocolVersion } from '@lody/shared/agent-domain';
import { isPlainRecord } from './shared/wire-codecs';
import {
  connectV1WireDriver,
  type V1ClientHostCallbacks,
  type V1ConnectTarget,
  type V1WireConnection,
  type V1WireConnector,
} from './v1/v1-driver';
import {
  connectV2WireDriver,
  type V2ClientHostCallbacks,
  type V2ConnectTarget,
  type V2WireConnection,
  type V2WireConnector,
} from './v2/v2-driver';

/** Composite cache key identifying an agent configuration and its resolved binary/package version. */
export interface ProtocolVersionCacheKey {
  readonly agentIdentityKey: string;
  readonly versionKey?: string;
}

/** Serialize a `ProtocolVersionCacheKey` into a canonical snapshot map key. */
export const formatProtocolVersionCacheKey = (key: ProtocolVersionCacheKey): string =>
  `${key.agentIdentityKey}@${key.versionKey ?? 'default'}`;

/** In-memory cache of negotiated protocol versions keyed by `(agentIdentityKey, versionKey)`. */
export interface ProtocolVersionCacheStore {
  get(key: ProtocolVersionCacheKey): AgentProtocolVersion | undefined;
  set(key: ProtocolVersionCacheKey, version: AgentProtocolVersion): void;
  delete(key: ProtocolVersionCacheKey): void;
  clear(): void;
  exportSnapshot(): Readonly<Record<string, AgentProtocolVersion>>;
  importSnapshot(snapshot: Readonly<Record<string, unknown>>): void;
}

/** Create an isolated in-memory `ProtocolVersionCacheStore`. */
export const createProtocolVersionCacheStore = (
  initialSnapshot?: Readonly<Record<string, unknown>>
): ProtocolVersionCacheStore => {
  const entries = new Map<string, AgentProtocolVersion>();

  const store: ProtocolVersionCacheStore = {
    get(key) {
      return entries.get(formatProtocolVersionCacheKey(key));
    },
    set(key, version) {
      entries.set(formatProtocolVersionCacheKey(key), version);
    },
    delete(key) {
      entries.delete(formatProtocolVersionCacheKey(key));
    },
    clear() {
      entries.clear();
    },
    exportSnapshot() {
      const out: Record<string, AgentProtocolVersion> = {};
      for (const [k, v] of entries) out[k] = v;
      return out;
    },
    importSnapshot(snapshot) {
      for (const [k, v] of Object.entries(snapshot)) {
        if (v === 1 || v === 2) entries.set(k, v);
      }
    },
  };

  if (initialSnapshot && isPlainRecord(initialSnapshot)) {
    store.importSnapshot(initialSnapshot);
  }
  return store;
};

const isValidV2InitializeResult = (result: Record<string, unknown>): boolean =>
  result.protocolVersion === 2 &&
  isPlainRecord(result.info) &&
  typeof result.info.name === 'string' &&
  typeof result.info.version === 'string';

const isJsonRpcStream = (target: unknown): target is acp.Stream =>
  isPlainRecord(target) &&
  isPlainRecord(target.readable) &&
  typeof target.readable.getReader === 'function' &&
  isPlainRecord(target.writable) &&
  typeof target.writable.getWriter === 'function';

type ValveInterceptOutcome =
  | { readonly kind: 'downgraded_v1_ready'; readonly rawV1Result: Record<string, unknown> }
  | { readonly kind: 'retry_v1_initialize'; readonly rawError: Record<string, unknown> }
  | { readonly kind: 'stream_closed_before_init' };

const isV2UnsupportedInitError = (err: unknown): err is Record<string, unknown> => {
  if (!isPlainRecord(err) || typeof err.code !== 'number') return false;
  if (err.code === -32022) {
    const supported = isPlainRecord(err.data) ? err.data.supported : undefined;
    if (Array.isArray(supported) && supported.includes(2)) return false;
    return true;
  }
  return err.code === -32602 || err.code === -32600;
};

interface DetachableValve {
  readonly valveStream: v2.Stream;
  readonly intercepted: Promise<ValveInterceptOutcome>;
  readonly isRawStreamEnded: () => boolean;
  readonly detach: () => void;
}

const createDetachableNegotiationValve = (
  rawStream: acp.Stream,
  options: {
    readonly injectV1ClientCapabilities?: acp.ClientCapabilities;
    readonly injectV1TopLevelMeta?: Record<string, unknown>;
  }
): DetachableValve => {
  const rawReader = rawStream.readable.getReader();
  const rawWriter = rawStream.writable.getWriter();

  let detached = false;
  let readerClosed = false;
  let writerClosed = false;
  let handshakeResolved = false;
  let rawEnded = false;
  let initRequestId: string | number | null | undefined = undefined;

  let resolveIntercepted!: (outcome: ValveInterceptOutcome) => void;
  const intercepted = new Promise<ValveInterceptOutcome>((resolve) => {
    resolveIntercepted = resolve;
  });

  const releaseReaderLock = () => {
    if (readerClosed) return;
    readerClosed = true;
    try {
      rawReader.releaseLock();
    } catch {
      /** Reader lock may already be released if stream closed. */
    }
  };

  const releaseWriterLock = () => {
    if (writerClosed) return;
    writerClosed = true;
    try {
      rawWriter.releaseLock();
    } catch {
      /** Writer lock may already be released if stream closed. */
    }
  };

  const detach = () => {
    detached = true;
    releaseReaderLock();
    releaseWriterLock();
  };

  const readable = new ReadableStream<acp.AnyMessage>({
    async start(controller) {
      try {
        while (!detached && !readerClosed) {
          const { value, done } = await rawReader.read();
          if (done) {
            rawEnded = true;
            if (!handshakeResolved) {
              handshakeResolved = true;
              detach();
              resolveIntercepted({ kind: 'stream_closed_before_init' });
            } else {
              releaseReaderLock();
            }
            try {
              controller.close();
            } catch {
              /** Ignore if controller already closed. */
            }
            return;
          }

          if (
            !handshakeResolved &&
            initRequestId !== undefined &&
            isPlainRecord(value) &&
            !('method' in value) &&
            'id' in value &&
            value.id === initRequestId
          ) {
            if ('result' in value && isPlainRecord(value.result)) {
              const ver = value.result.protocolVersion;
              if (isValidV2InitializeResult(value.result)) {
                handshakeResolved = true;
                controller.enqueue(value);
                continue;
              }
              if (ver === 1 || ver === 2) {
                handshakeResolved = true;
                detach();
                try {
                  controller.close();
                } catch {
                  /** Ignore close race. */
                }
                resolveIntercepted({
                  kind: 'downgraded_v1_ready',
                  rawV1Result: value.result,
                });
                return;
              }
            } else if ('error' in value && isV2UnsupportedInitError(value.error)) {
              handshakeResolved = true;
              detach();
              try {
                controller.close();
              } catch {
                /** Ignore close race. */
              }
              resolveIntercepted({
                kind: 'retry_v1_initialize',
                rawError: value.error,
              });
              return;
            }
            handshakeResolved = true;
          }

          controller.enqueue(value);
        }
      } catch (err) {
        if (!detached && !readerClosed) {
          try {
            controller.error(err);
          } catch {
            /** Ignore error race on closed controller. */
          }
        }
      }
    },
    async cancel(reason) {
      if (detached || readerClosed) return;
      try {
        await rawReader.cancel(reason);
      } finally {
        releaseReaderLock();
      }
    },
  });

  const writable = new WritableStream<acp.AnyMessage>({
    async write(message) {
      if (detached || writerClosed) return;
      if (
        initRequestId === undefined &&
        isPlainRecord(message) &&
        'method' in message &&
        message.method === 'initialize' &&
        'id' in message
      ) {
        initRequestId = message.id as string | number | null;
        const msgParams =
          'params' in message && isPlainRecord(message.params) ? message.params : null;
        if (msgParams && (options.injectV1ClientCapabilities || options.injectV1TopLevelMeta)) {
          const existingMeta = isPlainRecord(msgParams._meta) ? msgParams._meta : undefined;
          const mergedMeta =
            existingMeta || options.injectV1TopLevelMeta
              ? { ...(options.injectV1TopLevelMeta ?? {}), ...(existingMeta ?? {}) }
              : undefined;
          const augmented: acp.AnyMessage = {
            ...message,
            params: {
              ...msgParams,
              ...(options.injectV1ClientCapabilities
                ? { clientCapabilities: options.injectV1ClientCapabilities }
                : {}),
              ...(mergedMeta ? { _meta: mergedMeta } : {}),
            },
          } as acp.AnyMessage;
          await rawWriter.write(augmented);
          return;
        }
      }
      await rawWriter.write(message);
    },
    async close() {
      if (detached || writerClosed) return;
      try {
        await rawWriter.close();
      } finally {
        releaseWriterLock();
      }
    },
    async abort(reason) {
      if (detached || writerClosed) return;
      try {
        await rawWriter.abort(reason);
      } finally {
        releaseWriterLock();
      }
    },
  });

  return {
    valveStream: { readable, writable } as v2.Stream,
    intercepted,
    isRawStreamEnded: () => rawEnded,
    detach,
  };
};

/** Discriminated handshake negotiation result returned to callers. */
export type NegotiatedWireHandshake =
  | {
      readonly protocolVersion: 2;
      readonly connection: V2WireConnection;
      readonly initResponse: v2.InitializeResponse;
    }
  | {
      readonly protocolVersion: 1;
      readonly connection: V1WireConnection;
      readonly initResponse: acp.InitializeResponse;
    };

export interface NegotiateWireDriverParams {
  readonly target: V1ConnectTarget | V2ConnectTarget;
  readonly reconnectStream?: () => Promise<acp.Stream>;
  readonly v2InitRequest: v2.InitializeRequest;
  readonly v1InitRequest: acp.InitializeRequest;
  readonly v2Callbacks: V2ClientHostCallbacks;
  readonly v1Callbacks: V1ClientHostCallbacks;
  readonly connectV2Driver?: V2WireConnector;
  readonly connectV1Driver?: V1WireConnector;
  readonly preferredProtocolVersion?: AgentProtocolVersion;
  readonly versionCache?: ProtocolVersionCacheStore;
  readonly cacheKey?: ProtocolVersionCacheKey;
  readonly signal?: AbortSignal;
}

const parseDowngradedV1InitResponse = (raw: Record<string, unknown>): acp.InitializeResponse => ({
  protocolVersion: 1,
  ...(isPlainRecord(raw.agentCapabilities)
    ? { agentCapabilities: raw.agentCapabilities as acp.AgentCapabilities }
    : {}),
  ...(isPlainRecord(raw.agentInfo) ? { agentInfo: raw.agentInfo as acp.Implementation } : {}),
  ...(Array.isArray(raw.authMethods) ? { authMethods: raw.authMethods as acp.AuthMethod[] } : {}),
  ...(isPlainRecord(raw._meta) ? { _meta: raw._meta } : {}),
});

/**
 * Negotiate an ACP v2 or v1 connection over `target` (V2-first via Detachable Stream Valve).
 * Honours `signal` and closes intermediate handles cleanly on abort or non-downgrade errors.
 */
export const negotiateWireDriverOnStream = async (
  params: NegotiateWireDriverParams
): Promise<NegotiatedWireHandshake> => {
  params.signal?.throwIfAborted();
  const sendOpts = params.signal
    ? { cancellationSignal: params.signal, stopWaitingOnCancel: true }
    : undefined;

  const cache = params.versionCache ?? createProtocolVersionCacheStore();
  const cachedVersion =
    params.preferredProtocolVersion === undefined && params.cacheKey
      ? cache.get(params.cacheKey)
      : undefined;
  const effectivePreference = params.preferredProtocolVersion ?? cachedVersion;

  const v1Connector = params.connectV1Driver ?? connectV1WireDriver;
  const v2Connector = params.connectV2Driver ?? connectV2WireDriver;

  /**
   * Non-stream targets (in-process SDK `AgentApp` instances or legacy mocked test targets).
   */
  if (!isJsonRpcStream(params.target)) {
    const isInProcessV2App =
      isPlainRecord(params.target) &&
      (params.target as { protocolVersion?: unknown }).protocolVersion === 2;
    if (
      effectivePreference === 2 ||
      isInProcessV2App ||
      (params.connectV2Driver !== undefined && params.connectV1Driver === undefined)
    ) {
      const conn = v2Connector(params.target as V2ConnectTarget, params.v2Callbacks);
      try {
        const initResponse = await conn.initialize(params.v2InitRequest, sendOpts);
        if (params.cacheKey) cache.set(params.cacheKey, 2);
        return { protocolVersion: 2, connection: conn, initResponse };
      } catch (err) {
        conn.close(err);
        throw err;
      }
    }

    const conn = v1Connector(params.target as V1ConnectTarget, params.v1Callbacks);
    try {
      const initResponse = await conn.initialize(params.v1InitRequest, sendOpts);
      if (params.cacheKey) cache.set(params.cacheKey, 1);
      return { protocolVersion: 1, connection: conn, initResponse };
    } catch (err) {
      conn.close(err);
      throw err;
    }
  }

  /** Explicit V1 preference, cached V1 agent, or V1-only connector override. */
  if (
    effectivePreference === 1 ||
    (params.connectV1Driver !== undefined && params.connectV2Driver === undefined)
  ) {
    const conn = v1Connector(params.target, params.v1Callbacks);
    try {
      const initResponse = await conn.initialize(params.v1InitRequest, sendOpts);
      if (params.cacheKey) cache.set(params.cacheKey, 1);
      return { protocolVersion: 1, connection: conn, initResponse };
    } catch (err) {
      conn.close(err);
      throw err;
    }
  }

  /** Real JSON-RPC `Stream`: probe V2 first through the Detachable Stream Valve. */
  const valve = createDetachableNegotiationValve(params.target, {
    injectV1ClientCapabilities: params.reconnectStream
      ? undefined
      : params.v1InitRequest.clientCapabilities,
    injectV1TopLevelMeta:
      !params.reconnectStream && isPlainRecord(params.v1InitRequest._meta)
        ? params.v1InitRequest._meta
        : undefined,
  });

  const v2Conn = v2Connector(valve.valveStream, params.v2Callbacks);

  type RaceResult =
    | { readonly tag: 'v2_ok'; readonly response: v2.InitializeResponse }
    | { readonly tag: 'intercepted'; readonly outcome: ValveInterceptOutcome };

  const v2InitPromise = v2Conn.initialize(params.v2InitRequest, sendOpts);
  /** Suppress unhandled rejection if valve detaches and closes `v2Conn` first. */
  v2InitPromise.catch(() => {});

  let raced: RaceResult;
  try {
    raced = await Promise.race([
      v2InitPromise.then((response): RaceResult => ({ tag: 'v2_ok', response })),
      valve.intercepted.then((outcome): RaceResult => ({ tag: 'intercepted', outcome })),
    ]);
  } catch (err) {
    valve.detach();
    v2Conn.close(err);
    throw err;
  }

  if (raced.tag === 'v2_ok') {
    if (params.cacheKey) cache.set(params.cacheKey, 2);
    return {
      protocolVersion: 2,
      connection: v2Conn,
      initResponse: raced.response,
    };
  }

  /** Valve detached `params.target` cleanly; close only the temporary V2 client wrapper. */
  v2Conn.close();
  if (params.cacheKey) cache.set(params.cacheKey, 1);

  if (raced.outcome.kind === 'downgraded_v1_ready') {
    if (params.reconnectStream) {
      try {
        await params.target.readable.cancel();
      } catch {
        /** Best-effort close of probe stream before fresh V1 spawn. */
      }
      try {
        await params.target.writable.close();
      } catch {
        /** Best-effort close of probe stream before fresh V1 spawn. */
      }
      const freshStream = await params.reconnectStream();
      const v1Conn = v1Connector(freshStream, params.v1Callbacks);
      try {
        const initResponse = await v1Conn.initialize(params.v1InitRequest, sendOpts);
        return { protocolVersion: 1, connection: v1Conn, initResponse };
      } catch (err) {
        v1Conn.close(err);
        throw err;
      }
    }

    const v1Conn = v1Connector(params.target, params.v1Callbacks);
    const initResponse = parseDowngradedV1InitResponse(raced.outcome.rawV1Result);
    return { protocolVersion: 1, connection: v1Conn, initResponse };
  }

  /**
   * Peer rejected V2 `initialize` (`-32022` / `-32602` / `-32600`) or closed stream.
   * Re-initialize with V1 on `reconnectStream()` if provided, else on the still-open `params.target`.
   */
  const nextStream = params.reconnectStream ? await params.reconnectStream() : params.target;
  const v1Conn = v1Connector(nextStream, params.v1Callbacks);
  try {
    const initResponse = await v1Conn.initialize(params.v1InitRequest, sendOpts);
    return { protocolVersion: 1, connection: v1Conn, initResponse };
  } catch (err) {
    v1Conn.close(err);
    throw err;
  }
};

/**
 * Shared standalone sessionless connection runner for auxiliary ACP RPCs
 * (archive, rate limits, history catalog, auth probes). Handles V2-first
 * negotiation, default no-op callbacks, and guaranteed `connection.close()`.
 */
export const withStandaloneNegotiatedConnection = async <T>(
  stream: acp.Stream,
  clientName: string,
  fn: (handshake: NegotiatedWireHandshake) => Promise<T>,
  options?: {
    readonly signal?: AbortSignal;
    readonly v2Callbacks?: Partial<V2ClientHostCallbacks>;
    readonly v1Callbacks?: Partial<V1ClientHostCallbacks>;
    readonly versionCache?: ProtocolVersionCacheStore;
    readonly cacheKey?: ProtocolVersionCacheKey;
  }
): Promise<T> => {
  const handshake = await negotiateWireDriverOnStream({
    target: stream,
    signal: options?.signal,
    versionCache: options?.versionCache,
    cacheKey: options?.cacheKey,
    v2InitRequest: {
      protocolVersion: 2,
      info: { name: clientName, title: 'Lody', version: '2.0.0' },
      capabilities: {},
    },
    v1InitRequest: {
      protocolVersion: acp.PROTOCOL_VERSION,
      clientCapabilities: {
        terminal: false,
        fs: { readTextFile: false, writeTextFile: false },
      },
    },
    v2Callbacks: {
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      ...options?.v2Callbacks,
    },
    v1Callbacks: {
      sessionUpdate: async () => {},
      requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      ...options?.v1Callbacks,
    },
  });

  try {
    return await fn(handshake);
  } finally {
    handshake.connection.close();
  }
};
