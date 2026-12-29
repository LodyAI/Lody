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
 * - Valid V2 `InitializeResponse`: valve locks into pass-through and `V2WireConnection` owns it.
 * - V1 downgrade response or `-32022` / `-32602` / `-32600`: valve calls `detachForHandoff()`
 *   inside the read loop (after `rawReader.read()` settles, so no read is pending and the live
 *   `Stream` stays unlocked for V1).
 * - Abort or non-downgrade error: valve calls `abortAndClose(reason)` which cancels `rawReader`
 *   and aborts `rawWriter` before releasing locks so Web Stream locks never leak.
 * - `stream_closed_before_init`: fails immediately instead of retrying V1 on an ended stream.
 */

import * as acp from '@agentclientprotocol/sdk/unstable';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { AgentProtocolVersion } from '@lody/shared/agent-domain';
import { isPlainRecord, toSendOptions } from './shared/wire-codecs';
import {
  connectV1WireDriver,
  type V1ClientHostCallbacks,
  type V1ConnectTarget,
  type V1WireConnection,
} from './v1/v1-driver';
import {
  connectV2WireDriver,
  type V2ClientHostCallbacks,
  type V2ConnectTarget,
  type V2WireConnection,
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
}

/** Create an isolated in-memory `ProtocolVersionCacheStore`. */
export const createProtocolVersionCacheStore = (
  initialSnapshot?: Readonly<Record<string, unknown>>
): ProtocolVersionCacheStore => {
  const entries = new Map<string, AgentProtocolVersion>();
  if (initialSnapshot && isPlainRecord(initialSnapshot)) {
    for (const [k, v] of Object.entries(initialSnapshot)) {
      if (v === 1 || v === 2) entries.set(k, v);
    }
  }

  return {
    get: (key) => entries.get(formatProtocolVersionCacheKey(key)),
    set: (key, version) => {
      entries.set(formatProtocolVersionCacheKey(key), version);
    },
    delete: (key) => {
      entries.delete(formatProtocolVersionCacheKey(key));
    },
    clear: () => {
      entries.clear();
    },
    exportSnapshot: () => Object.fromEntries(entries),
  };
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
  /** Cancel underlying reader/writer before releasing locks (for aborts and non-downgrade errors). */
  readonly abortAndClose: (reason?: unknown) => Promise<void>;
}

const createDetachableNegotiationValve = (
  rawStream: acp.Stream,
  options: {
    readonly injectV1ClientCapabilities?: acp.ClientCapabilities;
    readonly injectV1TopLevelMeta?: Record<string, unknown>;
    readonly injectV1ClientInfo?: acp.Implementation;
  }
): DetachableValve => {
  const rawReader = rawStream.readable.getReader();
  const rawWriter = rawStream.writable.getWriter();

  let detachedForHandoff = false;
  let aborted = false;
  let readerReleased = false;
  let writerReleased = false;
  let handshakeResolved = false;
  let initRequestId: string | number | null | undefined = undefined;

  let resolveIntercepted!: (outcome: ValveInterceptOutcome) => void;
  const intercepted = new Promise<ValveInterceptOutcome>((resolve) => {
    resolveIntercepted = resolve;
  });

  const releaseReaderLock = () => {
    if (readerReleased) return;
    readerReleased = true;
    try {
      rawReader.releaseLock();
    } catch {
      /** Lock already released. */
    }
  };

  const releaseWriterLock = () => {
    if (writerReleased) return;
    writerReleased = true;
    try {
      rawWriter.releaseLock();
    } catch {
      /** Lock already released. */
    }
  };

  /**
   * Release reader/writer locks without cancelling `rawStream`.
   * INVARIANT: Only call inside `readable.start()` after `await rawReader.read()` has settled.
   */
  const detachForHandoff = () => {
    detachedForHandoff = true;
    releaseReaderLock();
    releaseWriterLock();
  };

  const abortAndClose = async (reason?: unknown): Promise<void> => {
    if (detachedForHandoff || aborted) return;
    aborted = true;
    handshakeResolved = true;
    if (!readerReleased) {
      try {
        await rawReader.cancel(reason);
      } catch {
        /** Best-effort cancel on abort. */
      } finally {
        releaseReaderLock();
      }
    }
    if (!writerReleased) {
      try {
        await rawWriter.abort(reason);
      } catch {
        /** Best-effort abort on close. */
      } finally {
        releaseWriterLock();
      }
    }
  };

  const readable = new ReadableStream<acp.AnyMessage>({
    async start(controller) {
      try {
        while (!detachedForHandoff && !aborted && !readerReleased) {
          const { value, done } = await rawReader.read();
          if (aborted) return;
          if (done) {
            if (!handshakeResolved) {
              handshakeResolved = true;
              detachForHandoff();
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
                detachForHandoff();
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
              detachForHandoff();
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
        if (!detachedForHandoff && !aborted && !readerReleased) {
          try {
            controller.error(err);
          } catch {
            /** Ignore error race on closed controller. */
          }
        }
      }
    },
    async cancel(reason) {
      if (detachedForHandoff || aborted || readerReleased) return;
      try {
        await rawReader.cancel(reason);
      } finally {
        releaseReaderLock();
      }
    },
  });

  const writable = new WritableStream<acp.AnyMessage>({
    async write(message) {
      if (detachedForHandoff || aborted || writerReleased) return;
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
        if (
          msgParams &&
          (options.injectV1ClientCapabilities ||
            options.injectV1TopLevelMeta ||
            options.injectV1ClientInfo)
        ) {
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
              ...(options.injectV1ClientInfo ? { clientInfo: options.injectV1ClientInfo } : {}),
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
      if (detachedForHandoff || aborted || writerReleased) return;
      try {
        await rawWriter.close();
      } finally {
        releaseWriterLock();
      }
    },
    async abort(reason) {
      if (detachedForHandoff || aborted || writerReleased) return;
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
    abortAndClose,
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

/** Extract the raw capabilities `_meta` record from either a V2 or V1 handshake. */
export const getHandshakeCapabilitiesMeta = (
  handshake: NegotiatedWireHandshake
): Record<string, unknown> | undefined => {
  const raw =
    handshake.protocolVersion === 2
      ? handshake.initResponse.capabilities?._meta
      : handshake.initResponse.agentCapabilities?._meta;
  return isPlainRecord(raw) ? raw : undefined;
};

export interface NegotiateWireDriverParams {
  readonly target: V1ConnectTarget | V2ConnectTarget;
  readonly v2InitRequest: v2.InitializeRequest;
  readonly v1InitRequest: acp.InitializeRequest;
  readonly v2Callbacks: V2ClientHostCallbacks;
  readonly v1Callbacks: V1ClientHostCallbacks;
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

const connectAndInitializeV1 = async (
  target: V1ConnectTarget,
  callbacks: V1ClientHostCallbacks,
  v1InitRequest: acp.InitializeRequest,
  sendOpts: ReturnType<typeof toSendOptions>
): Promise<Extract<NegotiatedWireHandshake, { protocolVersion: 1 }>> => {
  const conn = connectV1WireDriver(target, callbacks);
  try {
    const initResponse = await conn.initialize(v1InitRequest, sendOpts);
    return { protocolVersion: 1, connection: conn, initResponse };
  } catch (err) {
    conn.close(err);
    throw err;
  }
};

/**
 * Negotiate an ACP v2 or v1 connection over `target` (V2-first via Detachable Stream Valve).
 * Honours `signal` and closes/cancels intermediate handles cleanly on abort or error.
 */
export const negotiateWireDriverOnStream = async (
  params: NegotiateWireDriverParams
): Promise<NegotiatedWireHandshake> => {
  params.signal?.throwIfAborted();
  const sendOpts = toSendOptions(params.signal);

  const cache = params.versionCache ?? createProtocolVersionCacheStore();
  const cachedVersion = params.cacheKey ? cache.get(params.cacheKey) : undefined;

  /** Non-stream targets (in-process SDK `AgentApp` instances or legacy mocked test targets). */
  if (!isJsonRpcStream(params.target)) {
    const isInProcessV2App =
      isPlainRecord(params.target) &&
      (params.target as { protocolVersion?: unknown }).protocolVersion === 2;
    if (cachedVersion === 2 || isInProcessV2App) {
      const conn = connectV2WireDriver(params.target as V2ConnectTarget, params.v2Callbacks);
      try {
        const initResponse = await conn.initialize(params.v2InitRequest, sendOpts);
        if (params.cacheKey) cache.set(params.cacheKey, 2);
        return { protocolVersion: 2, connection: conn, initResponse };
      } catch (err) {
        conn.close(err);
        throw err;
      }
    }

    const result = await connectAndInitializeV1(
      params.target as V1ConnectTarget,
      params.v1Callbacks,
      params.v1InitRequest,
      sendOpts
    );
    if (params.cacheKey) cache.set(params.cacheKey, 1);
    return result;
  }

  /** Cached V1 agent skips the V2 probe RTT. */
  if (cachedVersion === 1) {
    return await connectAndInitializeV1(
      params.target,
      params.v1Callbacks,
      params.v1InitRequest,
      sendOpts
    );
  }

  /** Real JSON-RPC `Stream`: probe V2 first through the Detachable Stream Valve. */
  const valve = createDetachableNegotiationValve(params.target, {
    injectV1ClientCapabilities: params.v1InitRequest.clientCapabilities,
    injectV1TopLevelMeta: isPlainRecord(params.v1InitRequest._meta)
      ? params.v1InitRequest._meta
      : undefined,
    injectV1ClientInfo: params.v1InitRequest.clientInfo ?? undefined,
  });

  const v2Conn = connectV2WireDriver(valve.valveStream, params.v2Callbacks);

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
    await valve.abortAndClose(err);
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

  if (raced.outcome.kind === 'stream_closed_before_init') {
    throw new Error('ACP stream closed before receiving initialize response');
  }

  if (params.cacheKey) cache.set(params.cacheKey, 1);

  if (raced.outcome.kind === 'downgraded_v1_ready') {
    const v1Conn = connectV1WireDriver(params.target, params.v1Callbacks);
    const initResponse = parseDowngradedV1InitResponse(raced.outcome.rawV1Result);
    return { protocolVersion: 1, connection: v1Conn, initResponse };
  }

  /** Peer rejected V2 `initialize` (`-32022` / `-32602` / `-32600`); re-initialize with V1. */
  return await connectAndInitializeV1(
    params.target,
    params.v1Callbacks,
    params.v1InitRequest,
    sendOpts
  );
};

/**
 * Shared standalone sessionless connection runner for auxiliary ACP RPCs
 * (archive, rate limits, history catalog, auth probes). Handles V2-first
 * negotiation, version caching, default no-op callbacks, and guaranteed `connection.close()`.
 */
export const withStandaloneNegotiatedConnection = async <T>(
  stream: acp.Stream,
  clientName: string,
  fn: (handshake: NegotiatedWireHandshake) => Promise<T>,
  options?: {
    readonly signal?: AbortSignal;
    readonly v2Capabilities?: v2.ClientCapabilities;
    readonly v1ClientCapabilities?: acp.ClientCapabilities;
    readonly v1ClientInfo?: acp.Implementation;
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
      capabilities: options?.v2Capabilities ?? {},
    },
    v1InitRequest: {
      protocolVersion: acp.PROTOCOL_VERSION,
      ...(options?.v1ClientInfo ? { clientInfo: options.v1ClientInfo } : {}),
      clientCapabilities: options?.v1ClientCapabilities ?? {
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
