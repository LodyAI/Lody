import { Cause, Deferred, Effect, Fiber, Queue, Result, type Scope } from 'effect';
import { z } from 'zod';
import type {
  E2eeDispatchAck,
  E2eeDispatchInput,
  E2eePreparedDispatch,
} from '@lody/shared/e2ee-rpc';
import {
  isTransientGatewayStatus,
  TRANSIENT_GATEWAY_RETRY_DELAYS_MS,
  transientGatewayRetryDelayMs,
} from '@lody/shared/transient-gateway';
import type {
  LoroJsonLiveAutoCreateOptions,
  LoroJsonStreamState,
  LoroStreamsJsonStreamClient,
  LoroJsonLiveBatchHandler,
} from './rpc';
import {
  classifyJsonStreamReadFailure,
  getJsonStreamErrorStatus,
  isInitialJsonStreamOffset,
  isJsonStreamNotFoundError,
  type JsonStreamRecoveryAction,
  LORO_JSON_STREAM_START_OFFSET,
  resetJsonStreamReadState,
} from './stream-recovery';
import { e2eeRpcRequestStream, e2eeRpcResponseStream } from './e2ee-resource';

const E2EE_RPC_RETENTION_SECONDS = 86400;
const E2EE_RPC_AUTO_CREATE: LoroJsonLiveAutoCreateOptions = {
  contentType: 'application/json',
  ttlSeconds: E2EE_RPC_RETENTION_SECONDS,
};

const envelopeSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{32}$/),
  frame: z
    .string()
    .min(286)
    .max(2 * 1024 * 1024)
    .regex(/^(?:[0-9a-f]{2})+$/),
});
/** Random correlation ID and signed ciphertext only; transport metadata is never authority. */
export function e2eeRpcEnvelope(input: unknown) {
  return envelopeSchema.parse(input);
}
export type E2eeRpcTiming = {
  stage:
    | 'send'
    | 'append-start'
    | 'append-complete'
    | 'target-receive'
    | 'verified'
    | 'journal'
    | 'handler-start';
  requestId: string;
  at: number;
  userTurnId?: string;
};

const STREAM_RECONNECT_BASE_MS = 1_000;
const STREAM_RECONNECT_CAP_MS = 30_000;
const nextReconnectDelayMs = (attempt: number): number => {
  const ceiling = Math.min(STREAM_RECONNECT_CAP_MS, STREAM_RECONNECT_BASE_MS * 2 ** attempt);
  const sample = Math.random();
  const clamped = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  return Math.round(clamped * ceiling);
};
/**
 * Retry on an explicit gateway 502/503/504 with the shared short backoff; refusals, other
 * statuses and raw network failures fail at once. Envelope appends are idempotent by id:
 * receivers journal the exact original and requesters settle a request id once.
 * Interrupting the caller (its receipt timeout or scope close) stops the retries.
 */
export const retryTransientGateway = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    for (const delay of TRANSIENT_GATEWAY_RETRY_DELAYS_MS) {
      const attempt = yield* Effect.result(effect);
      if (Result.isSuccess(attempt)) return attempt.success;
      if (!isTransientGatewayStatus(getJsonStreamErrorStatus(attempt.failure)))
        return yield* Effect.fail(attempt.failure);
      yield* Effect.sleep(transientGatewayRetryDelayMs(delay));
    }
    return yield* effect;
  });

/**
 * Deliver signed envelopes to response streams. A stream is ensured once per owner; a
 * missing stream (404) is re-ensured and appended once more. Ensure and append share
 * {@link retryTransientGateway}. `admit` runs right before every append and may throw.
 */
export const makeEncryptedStreamsEnvelopeDelivery = (client: LoroStreamsJsonStreamClient) => {
  const ensured = new Set<string>();
  const skipUpfrontEnsure = client.webSocketEnabled === true;
  const ensureOnce = async (stream: string) => {
    await client.ensureJsonStream(stream, E2EE_RPC_RETENTION_SECONDS);
    if (ensured.size >= 128) ensured.clear();
    ensured.add(stream);
  };
  const attempt = (work: () => Promise<void>) =>
    retryTransientGateway(Effect.tryPromise({ try: work, catch: (cause) => cause }));
  return {
    ensure: (stream: string) =>
      attempt(async () => {
        if (!skipUpfrontEnsure && !ensured.has(stream)) await ensureOnce(stream);
      }),
    deliver: (stream: string, envelope: { id: string; frame: string }, admit?: () => void) =>
      attempt(async () => {
        const value = e2eeRpcEnvelope(envelope);
        if (!skipUpfrontEnsure && !ensured.has(stream)) await ensureOnce(stream);
        admit?.();
        try {
          await client.appendJson(stream, value);
        } catch (cause) {
          ensured.delete(stream);
          if (!isJsonStreamNotFoundError(cause)) throw cause;
          await ensureOnce(stream);
          admit?.();
          await client.appendJson(stream, value);
        }
      }),
  };
};

// Aborting an Effect waiter is not completion of the raw SDK read. Keep its
// cancellation controller and await iterator/body cleanup before token release.
const readOwned = (
  client: LoroStreamsJsonStreamClient,
  stream: string,
  state: LoroJsonStreamState,
  onBatch: LoroJsonLiveBatchHandler,
  autoCreate?: LoroJsonLiveAutoCreateOptions
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => ({
      controller: new AbortController(),
      raw: undefined as Promise<void> | undefined,
    })),
    (owner) =>
      Effect.tryPromise({
        try: () => {
          owner.raw = client.readJsonLive(stream, state, onBatch, {
            signal: owner.controller.signal,
            ...(autoCreate ? { autoCreate } : {}),
          });
          return owner.raw;
        },
        catch: (cause) => cause,
      }),
    (owner) =>
      Effect.promise(async () => {
        owner.controller.abort();
        await owner.raw?.catch(() => undefined);
      })
  );

export type E2eeStreamReaderEvent =
  | {
      readonly kind: 'ensure-failed';
      readonly stream: string;
      readonly status?: number;
      readonly message: string;
      readonly attempt: number;
      readonly retryMs: number;
    }
  | {
      readonly kind: 'read-recovery';
      readonly stream: string;
      readonly recovery: Exclude<JsonStreamRecoveryAction, 'none'>;
      readonly previousOffset?: string;
      readonly status?: number;
      readonly message: string;
      readonly retryMs: number;
    }
  | {
      readonly kind: 'read-failed';
      readonly stream: string;
      readonly status?: number;
      readonly message: string;
      readonly attempt: number;
      readonly retryMs: number;
    }
  | {
      readonly kind: 'recovered';
      readonly stream: string;
      readonly failures: number;
    };

// Shared live reader loop for encrypted request/response streams. Resets the
// saved offset/cursor on 404 (expired/deleted stream) and 410 (evicted offset)
// using the same classification as ordinary Streams RPC.
const forkEncryptedJsonStreamReader = (options: {
  scope: Scope.Scope;
  client: LoroStreamsJsonStreamClient;
  stream: string;
  isClosed: () => boolean;
  onBatch: LoroJsonLiveBatchHandler;
  onStreamEvent?: (event: E2eeStreamReaderEvent) => void;
}) => {
  const state: LoroJsonStreamState = { nextOffset: LORO_JSON_STREAM_START_OFFSET };
  const useWsAutoCreate = options.client.webSocketEnabled === true;
  let needsEnsure = !useWsAutoCreate;
  let reconnectAttempt = 0;
  let consecutiveFailures = 0;
  const emitStreamEvent = (event: E2eeStreamReaderEvent) => {
    try {
      options.onStreamEvent?.(event);
    } catch {
      /* Diagnostics never own intake. */
    }
  };
  return Effect.forkIn(
    Effect.gen(function* () {
      while (!options.isClosed()) {
        if (needsEnsure) {
          while (!options.isClosed()) {
            const ensured = yield* Effect.result(
              Effect.tryPromise({
                try: () =>
                  options.client.ensureJsonStream(options.stream, E2EE_RPC_RETENTION_SECONDS),
                catch: (cause) => cause,
              })
            );
            if (Result.isSuccess(ensured)) {
              needsEnsure = false;
              break;
            }
            const retryMs = nextReconnectDelayMs(reconnectAttempt++);
            consecutiveFailures += 1;
            const status = getJsonStreamErrorStatus(ensured.failure);
            const message =
              ensured.failure instanceof Error ? ensured.failure.message : String(ensured.failure);
            emitStreamEvent({
              kind: 'ensure-failed',
              stream: options.stream,
              ...(status !== undefined ? { status } : {}),
              message,
              attempt: consecutiveFailures,
              retryMs,
            });
            yield* Effect.sleep(retryMs);
          }
          if (options.isClosed()) return;
        }
        yield* readOwned(
          options.client,
          options.stream,
          state,
          (batch) => {
            reconnectAttempt = 0;
            if (consecutiveFailures > 0) {
              const failures = consecutiveFailures;
              consecutiveFailures = 0;
              emitStreamEvent({ kind: 'recovered', stream: options.stream, failures });
            }
            if (options.isClosed()) return;
            return options.onBatch(batch);
          },
          useWsAutoCreate && isInitialJsonStreamOffset(state.nextOffset)
            ? E2EE_RPC_AUTO_CREATE
            : undefined
        ).pipe(
          Effect.catch((cause) => {
            const recovery = classifyJsonStreamReadFailure(cause);
            const previousOffset = state.nextOffset;
            const status = getJsonStreamErrorStatus(cause);
            const message = cause instanceof Error ? cause.message : String(cause);
            const retryMs = nextReconnectDelayMs(reconnectAttempt++);
            consecutiveFailures += 1;
            if (recovery === 'recreate_and_reset') {
              needsEnsure = true;
              resetJsonStreamReadState(state);
              emitStreamEvent({
                kind: 'read-recovery',
                stream: options.stream,
                recovery,
                ...(previousOffset !== undefined ? { previousOffset } : {}),
                ...(status !== undefined ? { status } : {}),
                message,
                retryMs,
              });
            } else if (recovery === 'reset_offset') {
              resetJsonStreamReadState(state);
              emitStreamEvent({
                kind: 'read-recovery',
                stream: options.stream,
                recovery,
                ...(previousOffset !== undefined ? { previousOffset } : {}),
                ...(status !== undefined ? { status } : {}),
                message,
                retryMs,
              });
            } else {
              emitStreamEvent({
                kind: 'read-failed',
                stream: options.stream,
                ...(status !== undefined ? { status } : {}),
                message,
                attempt: consecutiveFailures,
                retryMs,
              });
            }
            return Effect.sleep(retryMs);
          })
        );
      }
    }),
    options.scope
  );
};

/** One scoped shared response reader, with independently bounded pending calls.
 * Native verification runs before a receipt can settle a waiter. A timeout leaves
 * the saved original and durable dispatch intact, and never resends a new intent. */
export const makeEncryptedStreamsChannel = Effect.fnUntraced(function* <Input, Output>(options: {
  workspaceId: string;
  requesterDevice: string;
  requesterDeviceId: string;
  client: LoroStreamsJsonStreamClient;
  acceptResponse: (
    prepared: E2eePreparedDispatch,
    input: Input,
    frame: string
  ) => Promise<Output | undefined>;
  trace?: (event: E2eeRpcTiming) => void;
  traceInput?: (input: Input) => string | undefined;
  onStreamEvent?: (event: E2eeStreamReaderEvent) => void;
  /** Runs right before every frame append, including later chunks and transient retries; a
   * rejection stops the send (for example after the host's `upgrade-required` halt). */
  admit?: () => Promise<void>;
}) {
  const scope = yield* Effect.scope;
  const responseStream = e2eeRpcResponseStream(options.workspaceId, options.requesterDeviceId);
  const pending = new Map<
    string,
    {
      prepared: E2eePreparedDispatch;
      input: Input;
      result: Deferred.Deferred<Output>;
    }
  >();
  let closed = false;
  const replies = yield* Queue.dropping<{
    envelope: z.infer<typeof envelopeSchema>;
    call: NonNullable<ReturnType<typeof pending.get>>;
  }>(128);
  for (let worker = 0; worker < 4; worker++)
    yield* Effect.forkIn(
      Effect.gen(function* () {
        while (true) {
          if (closed) return;
          const { envelope, call } = yield* Queue.take(replies);
          if (closed) return;
          if (pending.get(envelope.id) !== call) continue;
          const verified = yield* Effect.tryPromise({
            try: () => options.acceptResponse(call.prepared, call.input, envelope.frame),
            catch: () => new Error('e2ee_rpc_response_invalid'),
          }).pipe(Effect.result);
          if (
            verified._tag === 'Success' &&
            verified.success !== undefined &&
            !closed &&
            pending.get(envelope.id) === call
          )
            yield* Deferred.succeed(call.result, verified.success);
        }
      }),
      scope
    );
  const trace = (stage: E2eeRpcTiming['stage'], prepared: E2eePreparedDispatch, input: Input) => {
    try {
      options.trace?.({
        stage,
        requestId: prepared.requestId,
        userTurnId: options.traceInput?.(input),
        at: Date.now(),
      });
    } catch {
      /* Observational only. */
    }
  };
  const reader = yield* forkEncryptedJsonStreamReader({
    scope,
    client: options.client,
    stream: responseStream,
    isClosed: () => closed,
    onStreamEvent: options.onStreamEvent,
    onBatch: (batch) => {
      for (const message of batch.messages) {
        if (closed) return;
        const parsed = envelopeSchema.safeParse(message);
        if (!parsed.success) continue;
        const call = pending.get(parsed.data.id);
        if (!call) continue;
        Queue.offerUnsafe(replies, { envelope: parsed.data, call });
      }
    },
  });
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      for (const call of pending.values()) yield* Deferred.interrupt(call.result);
      pending.clear();
      yield* Fiber.interrupt(reader);
    })
  );
  return {
    /** Receipt timeout is an acceleration budget; the caller always keeps durable dispatch active. */
    send: (prepared: E2eePreparedDispatch, input: Input, timeoutMs = 2500) =>
      Effect.gen(function* () {
        if (
          closed ||
          prepared.requesterDevice !== options.requesterDevice ||
          prepared.requesterDeviceId !== options.requesterDeviceId ||
          pending.size >= 128 ||
          pending.has(prepared.requestId)
        )
          return null;
        const result = yield* Deferred.make<Output>();
        const call = { prepared, input, result };
        return yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            pending.set(prepared.requestId, call);
            trace('send', prepared, input);
          }),
          () =>
            Effect.gen(function* () {
              trace('append-start', prepared, input);
              const stream = yield* Effect.try({
                try: () => e2eeRpcRequestStream(options.workspaceId, prepared.targetMachineId),
                catch: () => new Error('e2ee_rpc_append'),
              });
              for (const frame of prepared.frames ?? [prepared.frameHex])
                yield* retryTransientGateway(
                  Effect.tryPromise({
                    try: async () => {
                      const envelope = e2eeRpcEnvelope({ id: prepared.requestId, frame });
                      await options.admit?.();
                      try {
                        return await options.client.appendJson(stream, envelope);
                      } catch (cause) {
                        if (!isJsonStreamNotFoundError(cause)) throw cause;
                        await options.client.ensureJsonStream(stream, E2EE_RPC_RETENTION_SECONDS);
                        await options.admit?.();
                        return await options.client.appendJson(stream, envelope);
                      }
                    },
                    catch: (cause) => cause,
                  })
                );
              trace('append-complete', prepared, input);
              return yield* Deferred.await(result);
            }).pipe(
              Effect.timeout(timeoutMs),
              Effect.catch(() => Effect.succeed(null))
            ),
          () =>
            Effect.sync(() => {
              if (pending.get(prepared.requestId) === call) pending.delete(prepared.requestId);
            })
        );
      }),
  };
});

/** Dispatch keeps its typed receipt contract over the shared encrypted channel. */
export const makeEncryptedStreamsRpc = (options: {
  workspaceId: string;
  requesterDevice: string;
  requesterDeviceId: string;
  client: LoroStreamsJsonStreamClient;
  acceptResponse: (
    prepared: E2eePreparedDispatch,
    input: E2eeDispatchInput,
    frame: string
  ) => Promise<E2eeDispatchAck>;
  trace?: (event: E2eeRpcTiming) => void;
  onStreamEvent?: (event: E2eeStreamReaderEvent) => void;
}) =>
  makeEncryptedStreamsChannel({
    ...options,
    traceInput: (input: E2eeDispatchInput) => input.userTurnId,
  });

/** Native receive owner: four bounded handlers, one stream reader, no network wait
 * in workspace startup. A bad request or failed ACK never stops sibling intake. */
export const makeEncryptedRpcListener = Effect.fnUntraced(function* (options: {
  workspaceId: string;
  machineId: string;
  client: LoroStreamsJsonStreamClient;
  receive: (envelope: { id: string; frame: string }) => Effect.Effect<void, unknown>;
  onFailure?: () => void;
  onStreamEvent?: (event: E2eeStreamReaderEvent) => void;
  trace?: (event: E2eeRpcTiming) => void;
}) {
  const scope = yield* Effect.scope;
  const queue = yield* Queue.dropping<z.infer<typeof envelopeSchema>>(128);
  const stream = e2eeRpcRequestStream(options.workspaceId, options.machineId);
  let closed = false;
  for (let worker = 0; worker < 4; worker++)
    yield* Effect.forkIn(
      Effect.gen(function* () {
        while (true) {
          if (closed) return;
          const envelope = yield* Queue.take(queue);
          if (closed) return;
          yield* Effect.suspend(() => options.receive(envelope)).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.sync(() => {
                    try {
                      options.onFailure?.();
                    } catch {
                      /* Diagnostics never own intake. */
                    }
                  })
            )
          );
        }
      }),
      scope
    );
  yield* forkEncryptedJsonStreamReader({
    scope,
    client: options.client,
    stream,
    isClosed: () => closed,
    onStreamEvent: options.onStreamEvent,
    onBatch: (batch) => {
      for (const message of batch.messages) {
        const parsed = envelopeSchema.safeParse(message);
        if (parsed.success) {
          try {
            options.trace?.({
              stage: 'target-receive',
              requestId: parsed.data.id,
              at: Date.now(),
            });
          } catch {
            /* Observation only. */
          }
          Queue.offerUnsafe(queue, parsed.data);
        }
      }
    },
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
    })
  );
});

export function createMachineForkClaimRpc(options: {
  readonly workspaceId: string;
  readonly ensureEncryptedRpc: () => Promise<
    | {
        readonly requestFeature: (
          request: import('@lody/shared/local-machine-rpc').LocalMachineRpcRequest,
          options?: { readonly requestId?: string; readonly signal?: AbortSignal }
        ) => Promise<import('@lody/shared/local-machine-rpc').LocalMachineRpcResponse>;
      }
    | undefined
  >;
  readonly signForkClaimResolution?: (input: {
    readonly targetMachineDeviceIdHex: string;
    readonly conflictSignerDeviceIdHex: string;
    readonly conflictPosition: number;
    readonly localHeadHex: string;
    readonly claimedHeadHex: string;
    readonly requestIdHex?: string;
  }) => Promise<{ readonly envelopeHex: string }>;
}) {
  const requestMachineListForkConflicts = async (
    targetMachineId: string,
    callOptions?: { readonly timeoutMs?: number; readonly signal?: AbortSignal }
  ): Promise<import('@lody/shared/local-machine-rpc').LocalMachineRpcResponse> => {
    const dispatch = await options.ensureEncryptedRpc();
    if (!dispatch) throw new Error('e2ee_rpc_unavailable');
    return dispatch.requestFeature(
      {
        workspaceId: options.workspaceId,
        machineId: targetMachineId,
        method: 'machine/list-fork-conflicts',
        params: {},
        ...(callOptions?.timeoutMs !== undefined ? { timeoutMs: callOptions.timeoutMs } : {}),
      },
      {
        requestId: globalThis.crypto.randomUUID().replaceAll('-', ''),
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      }
    );
  };
  const requestMachineResolveForkClaim = async (input: {
    readonly targetMachineId: string;
    readonly targetMachineDeviceIdHex: string;
    readonly conflictSignerDeviceIdHex: string;
    readonly conflictPosition: number;
    readonly localHeadHex: string;
    readonly claimedHeadHex: string;
    readonly requestIdHex?: string;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<import('@lody/shared/local-machine-rpc').LocalMachineRpcResponse> => {
    if (!options.signForkClaimResolution) throw new Error('e2ee_rpc_unavailable');
    const requestIdHex = input.requestIdHex ?? globalThis.crypto.randomUUID().replaceAll('-', '');
    const { envelopeHex } = await options.signForkClaimResolution({
      targetMachineDeviceIdHex: input.targetMachineDeviceIdHex,
      conflictSignerDeviceIdHex: input.conflictSignerDeviceIdHex,
      conflictPosition: input.conflictPosition,
      localHeadHex: input.localHeadHex,
      claimedHeadHex: input.claimedHeadHex,
      requestIdHex,
    });
    const dispatch = await options.ensureEncryptedRpc();
    if (!dispatch) throw new Error('e2ee_rpc_unavailable');
    return dispatch.requestFeature(
      {
        workspaceId: options.workspaceId,
        machineId: input.targetMachineId,
        method: 'machine/resolve-fork-claim',
        params: { envelopeHex },
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      },
      {
        requestId: requestIdHex,
        ...(input.signal ? { signal: input.signal } : {}),
      }
    );
  };
  const resolveMachinePendingForkConflicts = async (
    targetMachineId: string,
    callOptions?: {
      readonly targetMachineDeviceIdHex?: string;
      readonly conflicts?: ReadonlyArray<{
        readonly conflictSignerDeviceId: string;
        readonly conflictPosition: number;
        readonly localHead: string;
        readonly claimedHead: string;
      }>;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    }
  ): Promise<{
    readonly resolved: number;
    readonly pendingOwnerConflicts: number;
    readonly resumed: boolean;
  }> => {
    let targetMachineDeviceIdHex = callOptions?.targetMachineDeviceIdHex;
    let conflicts = callOptions?.conflicts;
    if (!targetMachineDeviceIdHex || !conflicts) {
      const listResponse = await requestMachineListForkConflicts(targetMachineId, callOptions);
      if (
        !listResponse.ok ||
        !('type' in listResponse.result) ||
        listResponse.result.type !== 'machine/list-fork-conflicts' ||
        !listResponse.result.targetMachineDeviceId
      ) {
        throw new Error('e2ee_fork_conflicts_unavailable');
      }
      targetMachineDeviceIdHex = listResponse.result.targetMachineDeviceId;
      conflicts = listResponse.result.conflicts;
    }
    let resolved = 0;
    let pendingOwnerConflicts = conflicts.length;
    let resumed = false;
    for (const conflict of conflicts) {
      const res = await requestMachineResolveForkClaim({
        targetMachineId,
        targetMachineDeviceIdHex,
        conflictSignerDeviceIdHex: conflict.conflictSignerDeviceId,
        conflictPosition: conflict.conflictPosition,
        localHeadHex: conflict.localHead,
        claimedHeadHex: conflict.claimedHead,
        ...(callOptions?.timeoutMs !== undefined ? { timeoutMs: callOptions.timeoutMs } : {}),
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      });
      if (!res.ok || !('type' in res.result) || res.result.type !== 'machine/resolve-fork-claim') {
        throw new Error(res.ok ? 'e2ee_fork_resolution_invalid' : res.error);
      }
      if (res.result.outcome === 'resolved') resolved += 1;
      pendingOwnerConflicts = res.result.pendingOwnerConflicts;
      resumed = resumed || res.result.resumed;
    }
    return { resolved, pendingOwnerConflicts, resumed };
  };
  return {
    requestMachineListForkConflicts,
    requestMachineResolveForkClaim,
    resolveMachinePendingForkConflicts,
  };
}
