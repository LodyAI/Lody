import { Clock, Effect, Result } from 'effect';
import type { E2eeDispatchInput, E2eeDispatchAck } from '@lody/shared/e2ee-rpc';
import {
  makeEncryptedStreamsEnvelopeDelivery,
  type E2eeRpcTiming,
} from '@lody/loro-streams-rpc/e2ee-streams';
import type { makeE2eeRpcNative } from '@lody/loro-streams-rpc/e2ee-native';
import type { LoroStreamsJsonStreamClient } from '@lody/loro-streams-rpc';
import type { AuthorizeEncryptedExecution } from './agent-execution';
import { RealtimeJournal } from './realtime-journal';

const attempt = <A>(body: () => A) => Effect.try({ try: body, catch: (cause) => cause });
/** Where a receiver writes response frames for one request. Streams appends to the
 * requester's response stream; iroh writes on the request's own QUIC stream. */
export type EncryptedReplySink = {
  deliver(id: string, frame: Uint8Array): Promise<void>;
};
/** Delivery receipt owner only. Actual execution always enters agent-start:userTurnId
 * through SessionExecutionService, including when history beats this offer. */
export function makeEncryptedRpcReceiver(options: {
  workspaceId: string;
  genesis: string;
  machineId: string;
  native: ReturnType<typeof makeE2eeRpcNative>;
  journal: () => RealtimeJournal;
  authorize: AuthorizeEncryptedExecution;
  isOpen: () => boolean;
  offer: (input: E2eeDispatchInput) => Promise<E2eeDispatchAck>;
  /** Streams replies; absent for a receiver that only serves sink-carrying routes. */
  client?: LoroStreamsJsonStreamClient;
  trace?: (event: E2eeRpcTiming) => void;
}) {
  const deliver = options.client ? makeEncryptedStreamsEnvelopeDelivery(options.client) : null;
  return Effect.fnUntraced(function* (
    envelope: { id: string; frame: string },
    sink?: EncryptedReplySink
  ) {
    const mark = (stage: E2eeRpcTiming['stage'], userTurnId?: string) =>
      Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;
        try {
          options.trace?.({ stage, requestId: envelope.id, at, userTurnId });
        } catch {
          /* Observation only. */
        }
      });
    if (!options.isOpen()) return;
    const opened = yield* options.native.openDispatch(options.machineId, envelope.frame);
    if (opened.requestId !== envelope.id) yield* Effect.fail(new Error('e2ee_rpc_request_binding'));
    yield* mark('verified', opened.args.userTurnId);
    const authorization = yield* options.authorize(options.workspaceId, opened.requesterDevice);
    if (
      authorization._tag !== 'Authorized' ||
      !options.isOpen() ||
      authorization.isCurrent?.() === false
    )
      return;
    const journal = yield* attempt(options.journal);
    const request = {
      genesis: options.genesis,
      workspaceId: options.workspaceId,
      targetMachineId: options.machineId,
      requestId: opened.requestId,
      requester: opened.requesterDevice,
      expiresAt: opened.expiresAt,
      frame: opened.frame,
    };
    yield* attempt(() => journal.receive(request));
    const prior = yield* attempt(() => journal.readResponse(request, 0));
    let response = prior;
    if (response) {
      journal.deletePendingResponse?.(request);
    }
    if (!response) {
      const pending = journal.readPendingResponse?.(request) ?? null;
      if (pending) {
        response = yield* attempt(() =>
          journal.retainResponse(pending.permit, { index: 0, frame: pending.frame })
        );
        journal.deletePendingResponse?.(request);
      }
    }
    if (!response) {
      const pendingAckJson = yield* attempt(() => journal.readPendingAck?.(request) ?? null);
      if (pendingAckJson !== null) {
        if (!options.isOpen() || authorization.isCurrent?.() === false) return;
        const ack = JSON.parse(pendingAckJson) as E2eeDispatchAck;
        const sealed = yield* Effect.result(options.native.sealAck(options.machineId, opened, ack));
        if (Result.isFailure(sealed)) return;
        response = yield* attempt(() =>
          journal.retainResponseForPendingAck(request, sealed.success)
        );
      }
    }
    if (!response) {
      const reservationToken =
        journal.reservePendingSlot !== undefined
          ? journal.reservePendingSlot(request)
          : journal.hasPendingAckCapacity?.() !== false
            ? Symbol('legacy-slot')
            : null;
      if (reservationToken === null) return;
      response = yield* Effect.gen(function* () {
        yield* options.native.retainIncoming(options.machineId, opened);
        if (!options.isOpen() || authorization.isCurrent?.() === false) return null;
        const claim = yield* attempt(() => journal.claim(request));
        if (claim.state !== 'claimed') return null;
        yield* mark('journal', opened.args.userTurnId);
        const ack = yield* Effect.tryPromise({
          try: () => options.offer(opened.args),
          catch: (cause) => cause,
        });
        yield* Effect.result(
          attempt(() => journal.retainPendingAck?.(claim.permit, JSON.stringify(ack)))
        );
        const sealed = yield* Effect.result(options.native.sealAck(options.machineId, opened, ack));
        if (Result.isFailure(sealed)) return null;
        const originalResponse = sealed.success;
        journal.retainMemoryPendingResponse?.(claim.permit, originalResponse);
        yield* attempt(() =>
          journal.retainResponse(claim.permit, { index: 0, frame: originalResponse })
        );
        journal.deletePendingResponse?.(request);
        // ACK remains progress. Never finish the distinct agent-start execution claim here.
        return originalResponse;
      }).pipe(
        Effect.ensuring(Effect.sync(() => journal.releasePendingSlot?.(request, reservationToken)))
      );
      if (!response) return;
    }
    if (!options.isOpen() || authorization.isCurrent?.() === false) return;
    const saved = response;
    if (sink) {
      yield* Effect.tryPromise({
        try: () => sink.deliver(opened.requestId, saved),
        catch: (cause) => cause,
      });
      return;
    }
    if (!deliver) return yield* Effect.fail(new Error('e2ee_rpc_unavailable'));
    yield* deliver.deliver(options.native.responseStream(opened.requesterDevice), {
      id: opened.requestId,
      frame: Buffer.from(saved).toString('hex'),
    });
  });
}
