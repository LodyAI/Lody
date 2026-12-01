/**
 * V2-first ACP wire protocol negotiation & Detachable Stream Valve
 * (`drivers/negotiate-connection.ts`).
 *
 * `@agentclientprotocol/sdk` v2 `ClientConnection` aborts its attached `Stream` if a V1
 * peer answers `initialize({ protocolVersion: 2 })` with `{ protocolVersion: 1, ... }` or
 * rejects `protocolVersion: 2` with `-32022` / `-32602`.
 *
 * `negotiateWireDriverOnStream` interposes a zero-copy Detachable Stream Valve during the
 * single `initialize` round-trip:
 * - If the peer responds with `protocolVersion === 2`, the valve locks into pass-through
 *   mode and `V2WireConnection` owns the stream natively.
 * - If the peer negotiates down with `{ result: { protocolVersion: 1, ... } }`, the valve
 *   detaches cleanly before closing the V2 client, preserving the live `Stream` and
 *   attaching `V1WireConnection` in **1 RTT** with zero extra process spawns.
 * - If the peer rejects V2 `initialize` with `-32022` (unsupported protocol version) or
 *   `-32602` / `-32600` (strict V1 schema validation), the valve detaches the uninitialized
 *   `Stream` (or invokes `reconnectStream` if closed) and performs a clean V1 `initialize`.
 */

import type * as acp from '@agentclientprotocol/sdk/unstable';
import type * as v2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import type { AgentProtocolVersion } from '@lody/shared/agent-domain';
import {
  createProtocolVersionCacheStore,
  type ProtocolVersionCacheKey,
  type ProtocolVersionCacheStore,
} from '../runtime/negotiator';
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isValidV2InitializeResult = (result: Record<string, unknown>): boolean =>
  result.protocolVersion === 2 &&
  isRecord(result.info) &&
  typeof result.info.name === 'string' &&
  typeof result.info.version === 'string';

const isJsonRpcStream = (target: unknown): target is acp.Stream =>
  isRecord(target) &&
  isRecord(target.readable) &&
  typeof (target.readable as { getReader?: unknown }).getReader === 'function' &&
  isRecord(target.writable) &&
  typeof (target.writable as { getWriter?: unknown }).getWriter === 'function';

type ValveInterceptOutcome =
  | { readonly kind: 'downgraded_v1_ready'; readonly rawV1Result: Record<string, unknown> }
  | { readonly kind: 'retry_v1_initialize'; readonly rawError: Record<string, unknown> }
  | { readonly kind: 'stream_closed_before_init' };

const isV2UnsupportedInitError = (err: unknown): err is Record<string, unknown> => {
  if (!isRecord(err) || typeof err.code !== 'number') return false;
  if (err.code === -32022) {
    const supported = isRecord(err.data) ? err.data.supported : undefined;
    if (Array.isArray(supported) && supported.includes(2)) {
      return false;
    }
    return true;
  }
  return err.code === -32602 || err.code === -32600;
};

interface DetachableValve {
  readonly valveStream: v2.Stream;
  readonly intercepted: Promise<ValveInterceptOutcome>;
  readonly isRawStreamEnded: () => boolean;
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

  let detachedForFallback = false;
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

  const detachBothForFallback = () => {
    detachedForFallback = true;
    releaseReaderLock();
    releaseWriterLock();
  };

  const readable = new ReadableStream<acp.AnyMessage>({
    async start(controller) {
      try {
        while (!detachedForFallback && !readerClosed) {
          const { value, done } = await rawReader.read();
          if (done) {
            rawEnded = true;
            if (!handshakeResolved) {
              handshakeResolved = true;
              detachBothForFallback();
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
            isRecord(value) &&
            !('method' in value) &&
            'id' in value &&
            value.id === initRequestId
          ) {
            if ('result' in value && isRecord(value.result)) {
              const ver = value.result.protocolVersion;
              if (isValidV2InitializeResult(value.result)) {
                handshakeResolved = true;
                controller.enqueue(value);
                continue;
              }
              if (ver === 1 || ver === 2) {
                handshakeResolved = true;
                detachBothForFallback();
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
              detachBothForFallback();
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
        if (!detachedForFallback && !readerClosed) {
          try {
            controller.error(err);
          } catch {
            /** Ignore error race on closed controller. */
          }
        }
      }
    },
    async cancel(reason) {
      if (detachedForFallback || readerClosed) return;
      try {
        await rawReader.cancel(reason);
      } finally {
        releaseReaderLock();
      }
    },
  });

  const writable = new WritableStream<acp.AnyMessage>({
    async write(message) {
      if (detachedForFallback || writerClosed) return;
      if (
        initRequestId === undefined &&
        isRecord(message) &&
        'method' in message &&
        message.method === 'initialize' &&
        'id' in message
      ) {
        initRequestId = message.id as string | number | null;
        const msgParams = 'params' in message && isRecord(message.params) ? message.params : null;
        if (msgParams && (options.injectV1ClientCapabilities || options.injectV1TopLevelMeta)) {
          const existingMeta = isRecord(msgParams._meta) ? msgParams._meta : undefined;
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
      if (detachedForFallback || writerClosed) return;
      try {
        await rawWriter.close();
      } finally {
        releaseWriterLock();
      }
    },
    async abort(reason) {
      if (detachedForFallback || writerClosed) return;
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
  };
};

/** Discriminated handshake negotiation result returned to `AgentClient`. */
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
}

const parseDowngradedV1InitResponse = (raw: Record<string, unknown>): acp.InitializeResponse => ({
  protocolVersion: 1,
  ...(isRecord(raw.agentCapabilities)
    ? { agentCapabilities: raw.agentCapabilities as acp.AgentCapabilities }
    : {}),
  ...(isRecord(raw.agentInfo) ? { agentInfo: raw.agentInfo as acp.Implementation } : {}),
  ...(Array.isArray(raw.authMethods) ? { authMethods: raw.authMethods as acp.AuthMethod[] } : {}),
  ...(isRecord(raw._meta) ? { _meta: raw._meta } : {}),
});

/**
 * Negotiate an ACP v2 or v1 connection over `target`.
 *
 * - Honours `preferredProtocolVersion` and `versionCache` when set.
 * - Preserves seamless compatibility with unit test doubles passing mock targets (`{}`)
 *   or explicit `connectV1Driver` / `connectV2Driver` overrides.
 * - On real `Stream` transports, probes V2 first via a Detachable Stream Valve and
 *   falls back to V1 cleanly without leaking or breaking the underlying stream.
 */
export const negotiateWireDriverOnStream = async (
  params: NegotiateWireDriverParams
): Promise<NegotiatedWireHandshake> => {
  const cache = params.versionCache ?? createProtocolVersionCacheStore();
  const cachedVersion =
    params.preferredProtocolVersion === undefined && params.cacheKey
      ? cache.get(params.cacheKey)
      : undefined;
  const effectivePreference = params.preferredProtocolVersion ?? cachedVersion;

  const v1Connector = params.connectV1Driver ?? connectV1WireDriver;
  const v2Connector = params.connectV2Driver ?? connectV2WireDriver;

  /**
   * Non-stream targets (such as `{}` in unit tests mocking `connectV1WireDriver`, or
   * in-process SDK `AgentApp` instances): route directly to the matching connector.
   */
  if (!isJsonRpcStream(params.target)) {
    const isInProcessV2App =
      isRecord(params.target) &&
      (params.target as { protocolVersion?: unknown }).protocolVersion === 2;
    if (
      effectivePreference === 2 ||
      isInProcessV2App ||
      (params.connectV2Driver !== undefined && params.connectV1Driver === undefined)
    ) {
      const conn = v2Connector(params.target as V2ConnectTarget, params.v2Callbacks);
      const initResponse = await conn.initialize(params.v2InitRequest);
      if (params.cacheKey) cache.set(params.cacheKey, 2);
      return { protocolVersion: 2, connection: conn, initResponse };
    }

    const conn = v1Connector(params.target as V1ConnectTarget, params.v1Callbacks);
    const initResponse = await conn.initialize(params.v1InitRequest);
    if (params.cacheKey) cache.set(params.cacheKey, 1);
    return { protocolVersion: 1, connection: conn, initResponse };
  }

  /** Explicit V1 preference, cached V1 agent, or V1-only test connector override. */
  if (
    effectivePreference === 1 ||
    (params.connectV1Driver !== undefined && params.connectV2Driver === undefined)
  ) {
    const conn = v1Connector(params.target, params.v1Callbacks);
    const initResponse = await conn.initialize(params.v1InitRequest);
    if (params.cacheKey) cache.set(params.cacheKey, 1);
    return { protocolVersion: 1, connection: conn, initResponse };
  }

  /** Real JSON-RPC `Stream`: probe V2 first through the Detachable Stream Valve. */
  const valve = createDetachableNegotiationValve(params.target, {
    injectV1ClientCapabilities: params.reconnectStream
      ? undefined
      : params.v1InitRequest.clientCapabilities,
    injectV1TopLevelMeta:
      !params.reconnectStream && isRecord(params.v1InitRequest._meta)
        ? params.v1InitRequest._meta
        : undefined,
  });

  const v2Conn = v2Connector(valve.valveStream, params.v2Callbacks);

  type RaceResult =
    | { readonly tag: 'v2_ok'; readonly response: v2.InitializeResponse }
    | { readonly tag: 'intercepted'; readonly outcome: ValveInterceptOutcome };

  const v2InitPromise = v2Conn.initialize(params.v2InitRequest);
  /** Suppress unhandled rejection if valve detaches and closes `v2Conn` first. */
  v2InitPromise.catch(() => {});

  const raced: RaceResult = await Promise.race([
    v2InitPromise.then((response): RaceResult => ({ tag: 'v2_ok', response })),
    valve.intercepted.then((outcome): RaceResult => ({ tag: 'intercepted', outcome })),
  ]);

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
      const initResponse = await v1Conn.initialize(params.v1InitRequest);
      return { protocolVersion: 1, connection: v1Conn, initResponse };
    }

    const v1Conn = v1Connector(params.target, params.v1Callbacks);
    const initResponse = parseDowngradedV1InitResponse(raced.outcome.rawV1Result);
    return { protocolVersion: 1, connection: v1Conn, initResponse };
  }

  /**
   * Peer rejected V2 `initialize` (`-32022` / `-32602` / `-32600`) or closed stream.
   * Re-initialize with V1 on `reconnectStream()` if provided or stream ended, else on the
   * still-open uninitialized `params.target`.
   */
  const nextStream =
    params.reconnectStream || valve.isRawStreamEnded()
      ? params.reconnectStream
        ? await params.reconnectStream()
        : params.target
      : params.target;
  const v1Conn = v1Connector(nextStream, params.v1Callbacks);
  const initResponse = await v1Conn.initialize(params.v1InitRequest);
  return { protocolVersion: 1, connection: v1Conn, initResponse };
};
