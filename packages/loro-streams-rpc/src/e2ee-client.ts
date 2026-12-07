import { sha256 } from '@noble/hashes/sha2.js';
import { hex, unhex, equalJson } from './e2ee-client-bytes';
import { Effect, type Scope } from 'effect';
import { z } from 'zod';
import {
  deviceByTransportKey,
  deviceIdOfTransportKey,
  transportKeyHex,
  type DeviceIdHex,
  type LedgerView,
} from '@lody/e2ee-core/protocol';
import type { makeRealtimeContentBinding } from '@lody/e2ee-core/adapters/loro-streams';
import {
  decodeE2eeRpcRequestBody,
  decodeE2eeRpcResponseBody,
  encodeE2eeRpcRequestBody,
  encodeE2eeRpcResponseBody,
  E2EE_RPC_MAX_FRAME_BYTES,
} from './e2ee-wire';
import type { E2eeRpcStore } from './e2ee-store';
import { makeE2eeFeatureRpcClient } from './e2ee-feature-client';
import { e2eeRpcResource, e2eeRpcResponseStream } from './e2ee-resource';
import { e2eeFeatureTarget, isE2eeReadQuery } from '@lody/shared/e2ee-rpc';
// The subpath, never the package index: this module runs in browser hosts.
import {
  decodeE2eeIntentRecord,
  E2EE_INTENT_KIND,
  E2EE_INTENT_RECORD_PATTERN,
  encodeE2eeIntentRecord,
  isMemberSignableInput,
  turnExecutionDigest,
} from '@lody/shared/e2ee-execution-intent';
import type {
  E2eeDispatchInput,
  E2eePreparedDispatch,
  E2eeDispatchAck,
} from '@lody/shared/e2ee-rpc';

const inputSchema = z.object({
  sessionId: z.string().min(1).max(256),
  userTurnId: z.string().min(1).max(256),
  userId: z.string().min(1).max(256),
  timestamp: z.string().max(128),
  inputConfig: z.unknown(),
});
// Compare the wire DTO, not JS-only optional fields. Composer objects retain
// undefined properties that JSON omits; both send and ACK lookup must agree with
// the already signed original without regenerating its ID or ciphertext.
const normalizeInput = (input: unknown) =>
  inputSchema.parse(JSON.parse(JSON.stringify(inputSchema.parse(input))));
/** Signed params: the input plus its execution intent, which the doc row repeats. */
const paramsSchema = inputSchema.extend({
  e2eeIntent: z.string().regex(E2EE_INTENT_RECORD_PATTERN),
});
/** What a host signs for one input; the host adds its pinned genesis, verified ledger claim and device. */
export type E2eeIntentSigningRequest = {
  kind: number;
  workspaceId: string;
  targetMachineId: string;
  scope: string;
  messageId: string;
  contentDigest: Uint8Array;
};
/** Signed v2 execution intent payload bound to the signer's verified ledger claim. */
export type E2eeSignedIntent = {
  readonly signerDeviceId: Uint8Array;
  readonly ledgerPosition: number;
  readonly ledgerHead: Uint8Array;
  readonly signature: Uint8Array;
};
const ackSchema = z.object({
  type: z.literal('session/dispatch-turn_response'),
  sessionId: z.string(),
  userTurnId: z.string(),
  accepted: z.boolean(),
  disposition: z.enum(['accepted', 'duplicate', 'already-terminal', 'not-owned', 'error']),
});
const attempt = <A>(body: () => A) =>
  Effect.try({ try: body, catch: () => new Error('e2ee_rpc_invalid') });
const isEpochMismatch = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === 'epoch-mismatch';
/** One stored original per message ID and content: an edit keeps its ID, is signed again
 * and gets its own original, while a retry of the same content reuses the stored one. */
const key = (args: Pick<E2eeDispatchInput, 'sessionId' | 'userTurnId' | 'inputConfig'>) =>
  JSON.stringify([
    args.sessionId,
    args.userTurnId,
    turnExecutionDigest({ inputConfig: args.inputConfig }) ?? null,
  ]);
/** The signed `expiresAt` of every `session/dispatch-turn` original: no deadline. */
export const E2EE_DISPATCH_NO_DEADLINE = 0;
export const e2eeRpcDigest = (frame: Uint8Array) => sha256(frame);
type Binding = Effect.Success<ReturnType<typeof makeRealtimeContentBinding>>;
/** The core binding names frame signers by deviceId; RPC originals and intents still name the
 * Ed25519 transport key, so this adapter maps between them at the current ledger. */
function transportSignerBinding(
  binding: Binding,
  ledger: () => Effect.Effect<LedgerView, unknown>
): Binding {
  return {
    ...binding,
    openRequest: (frame) =>
      Effect.flatMap(binding.openRequest(frame), (opened) =>
        Effect.flatMap(ledger(), (view) => {
          const device = view.inspectState().devices.get(opened.signer as DeviceIdHex);
          return device
            ? Effect.succeed({ ...opened, signer: transportKeyHex(device) })
            : Effect.fail(new Error('e2ee_rpc_denied'));
        }).pipe(Effect.onError(() => Effect.sync(() => opened.plaintext.fill(0))))
      ),
    openResponse: (frame, signer, epoch) =>
      Effect.flatMap(ledger(), (view) => {
        const deviceId = /^[0-9a-f]{64}$/.test(signer)
          ? deviceIdOfTransportKey(view, unhex(signer))
          : undefined;
        return deviceId
          ? binding.openResponse(frame, deviceId, epoch)
          : Effect.fail(new Error('e2ee_rpc_denied'));
      }),
  } as Binding;
}

/** Native workspace adapter. Purpose-bound preparation persists one original before
 * the caller may transmit it. Reopen/retry verifies and reuses those bytes. No
 * renderer-supplied signer/deadline, private export or arbitrary sign API. Feature
 * methods are restricted to the fixed product allowlist. */
export function makeE2eeRpcClient(options: {
  workspaceId: string;
  requesterDevice: string;
  originals: E2eeRpcStore['Service'];
  /** Native host policy preflight: `false` is a verified denial. A failure or a host with no
   * reader means the policy is unknown, which signs. The recipient decides at start. */
  authorizeTarget?: (machineId: string) => Effect.Effect<boolean, unknown>;
  ledger: () => Effect.Effect<LedgerView, unknown>;
  binding: (resource: string) => Effect.Effect<Binding, unknown, Scope.Scope>;
  /** This device's execution intent v2 signature and verified ledger claim over one input. */
  signIntent: (request: E2eeIntentSigningRequest) => Effect.Effect<E2eeSignedIntent, unknown>;
}) {
  const bindingOf = options.binding;
  const ledgerOf = options.ledger;
  options = Object.freeze({
    ...options,
    binding: (resource: string) =>
      Effect.map(bindingOf(resource), (binding) => transportSignerBinding(binding, ledgerOf)),
    originals: Object.freeze({
      read: options.originals.read.bind(options.originals),
      retain: options.originals.retain.bind(options.originals),
      replaceSent: options.originals.replaceSent?.bind(options.originals),
      readResponse: options.originals.readResponse.bind(options.originals),
      retainResponse: options.originals.retainResponse.bind(options.originals),
      retainResponsePages: options.originals.retainResponsePages.bind(options.originals),
      close: options.originals.close.bind(options.originals),
    }),
  });
  const targetSigner = Effect.fnUntraced(function* (machineId: string, sharedDispatch = false) {
    const view = yield* options.ledger();
    const state = view.inspectState();
    const own = deviceByTransportKey(state, options.requesterDevice);
    const candidates = [...state.devices.values()].filter(
      (device) => device.kind === 'machine' && device.machineId === machineId
    );
    const candidate = candidates[0];
    if (
      !own ||
      candidates.length !== 1 ||
      !candidate ||
      (!sharedDispatch && !own.membershipId.equals(candidate.membershipId))
    )
      return yield* Effect.fail(new Error('e2ee_machine_not_owned'));
    return transportKeyHex(candidate);
  });
  const open = Effect.fnUntraced(function* (targetMachineId: string, frame: Uint8Array) {
    if (frame.length > E2EE_RPC_MAX_FRAME_BYTES)
      return yield* Effect.fail(new Error('e2ee_rpc_frame'));
    const binding = yield* options.binding(e2eeRpcResource(targetMachineId));
    const opened = yield* Effect.acquireRelease(binding.openRequest(frame), (value) =>
      Effect.sync(() => value.plaintext.fill(0))
    );
    try {
      const body = yield* Effect.acquireRelease(
        attempt(() => decodeE2eeRpcRequestBody(opened.plaintext)),
        (value) => Effect.sync(() => value.params.fill(0))
      );
      try {
        if (body.method !== 'session/dispatch-turn')
          return yield* Effect.fail(new Error('e2ee_rpc_method'));
        const { e2eeIntent, ...args } = yield* attempt(() =>
          paramsSchema.parse(
            JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.params))
          )
        );
        // The transport signer must be the intent's signer; the machine verifies the
        // intent itself against the content it runs.
        const decodedIntent = decodeE2eeIntentRecord(e2eeIntent);
        const transportDeviceId = deviceIdOfTransportKey(
          yield* options.ledger(),
          unhex(opened.signer)
        );
        if (
          !decodedIntent ||
          (decodedIntent.kind !== E2EE_INTENT_KIND.memberInput &&
            decodedIntent.kind !== E2EE_INTENT_KIND.machineInput) ||
          !transportDeviceId ||
          hex(decodedIntent.signerDeviceId) !== transportDeviceId
        )
          return yield* Effect.fail(new Error('e2ee_rpc_invalid'));
        const timestamp = Date.parse(args.timestamp);
        // A dispatch original has no deadline (owner decision 2026-11-10): a machine
        // that was offline for days still starts it once. Only 0 is accepted.
        if (
          !Number.isSafeInteger(timestamp) ||
          timestamp < 0 ||
          body.expiresAt !== E2EE_DISPATCH_NO_DEADLINE
        )
          return yield* Effect.fail(new Error('e2ee_rpc_expiry'));
        return {
          args,
          requesterDevice: opened.signer,
          epoch: opened.epoch,
          requestId: hex(body.requestId),
          expiresAt: body.expiresAt,
          e2eeIntent,
        };
      } finally {
        body.params.fill(0);
      }
    } finally {
      opened.plaintext.fill(0);
    }
  });
  const requesterKey = /^[0-9a-f]{64}$/.test(options.requesterDevice)
    ? unhex(options.requesterDevice)
    : null;
  const requesterLoss = (view: LedgerView) => {
    const requester = requesterKey && deviceIdOfTransportKey(view, requesterKey);
    const classification = requester && view.classifyDevice?.(requester);
    return classification === 'revoked'
      ? new Error('e2ee_device_revoked')
      : classification === 'member-removed'
        ? new Error('e2ee_member_removed')
        : undefined;
  };
  const requireDispatchWriter = Effect.fnUntraced(function* () {
    const view = yield* options.ledger();
    const loss = requesterLoss(view);
    if (loss) return yield* Effect.fail(loss);
    const state = view.inspectState();
    const device = deviceByTransportKey(state, options.requesterDevice);
    const member = device && state.members.get(hex(device.membershipId.toBytes()));
    if (!device || device.kind === 'recovery' || !member || member.role === 'guest')
      return yield* Effect.fail(new Error('e2ee_rpc_denied'));
    return yield* Effect.void;
  });
  const authorizeRequest = Effect.fnUntraced(function* (
    input: import('@lody/shared/e2ee-rpc').E2eeFeatureInput
  ) {
    if (
      !isE2eeReadQuery(input.request.method, input.request.params) ||
      e2eeFeatureTarget(input.request).kind === 'project'
    )
      return yield* requireDispatchWriter();
    const view = yield* options.ledger();
    const loss = requesterLoss(view);
    if (loss) return yield* Effect.fail(loss);
    const state = view.inspectState();
    const device = deviceByTransportKey(state, options.requesterDevice);
    if (
      !device ||
      device.kind === 'recovery' ||
      !state.members.has(hex(device.membershipId.toBytes()))
    )
      return yield* Effect.fail(new Error('e2ee_rpc_denied'));
    return yield* Effect.void;
  });
  const prepareDispatch = (
    machineId: string,
    input: E2eeDispatchInput,
    authorizeTarget = options.authorizeTarget
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* requireDispatchWriter();
        const args = yield* attempt(() => normalizeInput(input));
        const signer = yield* targetSigner(machineId, true);
        const state = (yield* options.ledger()).inspectState();
        const sameOwner = deviceByTransportKey(state, options.requesterDevice)?.membershipId.equals(
          deviceByTransportKey(state, signer)!.membershipId
        );
        if (
          !sameOwner &&
          !(yield* (authorizeTarget?.(machineId) ?? Effect.succeed(true)).pipe(
            // Only a verified denial withholds the input; otherwise the machine decides.
            Effect.catch(() => Effect.succeed(true))
          ))
        )
          return yield* Effect.fail(new Error('e2ee_machine_not_shared'));
        const sealOriginal = (replaceFrame?: Uint8Array) =>
          Effect.uninterruptible(
            Effect.gen(function* () {
              // A member signs only a complete composer input. Inputs that leave their
              // agent to the Session are machine-authored and signed by the host.
              const digest = isMemberSignableInput(args.inputConfig)
                ? turnExecutionDigest({ inputConfig: args.inputConfig })
                : undefined;
              if (!digest) return yield* Effect.fail(new Error('e2ee_rpc_invalid'));
              const signed = yield* options.signIntent({
                kind: E2EE_INTENT_KIND.memberInput,
                workspaceId: options.workspaceId,
                targetMachineId: machineId,
                scope: args.sessionId,
                messageId: args.userTurnId,
                contentDigest: yield* attempt(() => unhex(digest)),
              });
              const e2eeIntent = yield* attempt(() =>
                encodeE2eeIntentRecord({
                  kind: E2EE_INTENT_KIND.memberInput,
                  ...signed,
                })
              );
              const body = yield* attempt(() =>
                encodeE2eeRpcRequestBody({
                  requestId: crypto.getRandomValues(new Uint8Array(16)),
                  expiresAt: E2EE_DISPATCH_NO_DEADLINE,
                  method: 'session/dispatch-turn',
                  params: new TextEncoder().encode(JSON.stringify({ ...args, e2eeIntent })),
                })
              );
              yield* Effect.addFinalizer(() => Effect.sync(() => body.fill(0)));
              try {
                const binding = yield* options.binding(e2eeRpcResource(machineId));
                const frame = yield* binding.sealRequest(body);
                const record = { target: machineId, signer, frame };
                return replaceFrame && options.originals.replaceSent
                  ? yield* options.originals.replaceSent(key(args), replaceFrame, record)
                  : yield* options.originals.retain('sent', key(args), record);
              } finally {
                body.fill(0);
              }
            })
          );
        let saved = yield* options.originals.read('sent', key(args));
        if (!saved) saved = yield* sealOriginal();
        if (!saved) return yield* Effect.fail(new Error('e2ee_rpc_original_missing'));
        if (
          saved.target !== machineId ||
          saved.signer !== signer ||
          saved.signer !== (yield* targetSigner(machineId, true))
        )
          return yield* Effect.fail(new Error('e2ee_rpc_target_changed'));
        const checked = yield* open(machineId, saved.frame).pipe(
          Effect.catch((error) => {
            if (!isEpochMismatch(error) || !options.originals.replaceSent)
              return Effect.fail(error);
            return Effect.gen(function* () {
              yield* requireDispatchWriter();
              saved = yield* sealOriginal(saved!.frame);
              if (
                saved.target !== machineId ||
                saved.signer !== signer ||
                saved.signer !== (yield* targetSigner(machineId, true))
              )
                return yield* Effect.fail(new Error('e2ee_rpc_target_changed'));
              return yield* open(machineId, saved.frame);
            });
          })
        );
        if (checked.requesterDevice !== options.requesterDevice || !equalJson(checked.args, args))
          return yield* Effect.fail(new Error('e2ee_rpc_intent_conflict'));
        return {
          requestId: checked.requestId,
          targetMachineId: machineId,
          frameHex: hex(saved.frame),
          requesterDevice: checked.requesterDevice,
          expiresAt: checked.expiresAt,
          e2eeIntent: checked.e2eeIntent,
        } satisfies E2eePreparedDispatch;
      })
    );
  const acceptResponse = (machineId: string, input: E2eeDispatchInput, frameHex: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const args = yield* attempt(() => normalizeInput(input));
        const saved = yield* options.originals.read('sent', key(args));
        if (
          !saved ||
          saved.target !== machineId ||
          saved.signer !== (yield* targetSigner(machineId, true))
        )
          return yield* Effect.fail(new Error('e2ee_rpc_original_missing'));
        const original = yield* open(machineId, saved.frame);
        if (!equalJson(original.args, args) || original.requesterDevice !== options.requesterDevice)
          return yield* Effect.fail(new Error('e2ee_rpc_intent_conflict'));
        const frame = yield* attempt(() => unhex(frameHex, E2EE_RPC_MAX_FRAME_BYTES));
        const binding = yield* options.binding(e2eeRpcResource(machineId));
        const opened = yield* Effect.acquireRelease(
          binding.openResponse(frame, saved.signer, original.epoch),
          (value) => Effect.sync(() => value.plaintext.fill(0))
        );
        try {
          const response = yield* Effect.acquireRelease(
            attempt(() => decodeE2eeRpcResponseBody(opened.plaintext)),
            (value) => Effect.sync(() => value.payload.fill(0))
          );
          try {
            if (
              hex(response.requestId) !== original.requestId ||
              hex(response.requestDigest) !== hex(e2eeRpcDigest(saved.frame)) ||
              response.kind !== 'progress' ||
              response.sequence !== 0
            )
              return yield* Effect.fail(new Error('e2ee_rpc_response_binding'));
            const ack = yield* attempt(() =>
              ackSchema.parse(
                JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.payload))
              )
            );
            if (ack.sessionId !== args.sessionId || ack.userTurnId !== args.userTurnId)
              return yield* Effect.fail(new Error('e2ee_rpc_response_binding'));
            yield* options.originals.retainResponse(key(args), response.sequence, frame);
            return ack;
          } finally {
            response.payload.fill(0);
          }
        } finally {
          opened.plaintext.fill(0);
        }
      })
    );
  const features = makeE2eeFeatureRpcClient({
    ...options,
    targetSigner,
    authorizeRequest,
    // Same preflight as dispatch: only a verified denial on another member's machine
    // withholds the request; an unknown policy signs and the machine decides.
    authorizeSharedExecution: Effect.fnUntraced(function* (machineId: string) {
      const state = (yield* options.ledger()).inspectState();
      const own = deviceByTransportKey(state, options.requesterDevice);
      const target = [...state.devices.values()].find(
        (device) => device.kind === 'machine' && device.machineId === machineId
      );
      if (own && target && own.membershipId.equals(target.membershipId)) return true;
      return yield* options.authorizeTarget?.(machineId) ?? Effect.succeed(true);
    }),
  });
  return {
    ...features,
    /** Terminal native store cleanup; failed owners remain available for another close attempt. */
    close: () =>
      Effect.sync(() => features.clearFeatureParts()).pipe(
        Effect.andThen(options.originals.close())
      ),
    prepareDispatch,
    acceptResponse,
    openDispatch: (machineId: string, frameHex: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const frame = yield* attempt(() => unhex(frameHex, E2EE_RPC_MAX_FRAME_BYTES));
          const value = yield* open(machineId, frame);
          return { ...value, frame };
        })
      ),
    retainIncoming: (
      machineId: string,
      value: { args: E2eeDispatchInput; requesterDevice: string; frame: Uint8Array }
    ) =>
      options.originals.retain('received', key(value.args), {
        target: machineId,
        signer: value.requesterDevice,
        frame: value.frame,
      }),
    readIncoming: (intent: Pick<E2eeDispatchInput, 'sessionId' | 'userTurnId' | 'inputConfig'>) =>
      options.originals.read('received', key(intent)),
    sealAck: (
      machineId: string,
      request: { frame: Uint8Array; requestId: string; epoch: number },
      ack: E2eeDispatchAck
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const binding = yield* options.binding(e2eeRpcResource(machineId));
          const body = yield* attempt(() =>
            encodeE2eeRpcResponseBody({
              requestId: unhex(request.requestId),
              requestDigest: e2eeRpcDigest(request.frame),
              kind: 'progress',
              sequence: 0,
              payload: new TextEncoder().encode(JSON.stringify(ackSchema.parse(ack))),
            })
          );
          try {
            return yield* binding.sealResponse(body, request.epoch);
          } finally {
            body.fill(0);
          }
        })
      ),
    responseStream: (requesterDevice: string) =>
      e2eeRpcResponseStream(options.workspaceId, requesterDevice),
  };
}

export { E2eeRpcStore, type StoredRpcOriginal } from './e2ee-store';
