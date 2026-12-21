import { isPluginMachineRequest, pluginMethods } from '@lody/shared/plugins/machine-rpc';
import { sha256 } from '@noble/hashes/sha2.js';
import { hex, unhex, equalJson } from './e2ee-client-bytes';
import { Clock, Effect, Semaphore, type Scope } from 'effect';
import { z } from 'zod';
import { CodeCollabV2OpenTextOkSchema, CodeCollabV2ErrorSchema } from '@lody/shared/code-collab';
import { IosSimulatorResponseSchema } from '@lody/shared/ios-simulator';
import { AndroidEmulatorResponseSchema } from '@lody/shared/android-emulator';
import type { RpcBinding } from './e2ee-client';
import {
  E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES,
  E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES,
  E2eeFeatureInputSchema,
  e2eeCodeCollabV3MaxRequestInputBytes,
  e2eeCodeCollabV3RequestEnvelopeBytes,
  e2eeCodeCollabV3ResponseEnvelopeBytes,
  e2eeCodeCollabV3SealedEnvelopeBytes,
  e2eeFeatureTarget,
  isCodeCollabV3E2eeMethod,
  isE2eeSharedPluginRequest,
  isE2eeFeatureMethod,
  isE2eeReadQuery,
  type E2eeFeatureInput,
} from '@lody/shared/e2ee-rpc';
import {
  LocalMachineRpcResponseSchema,
  type LocalMachineRpcResponse,
} from '@lody/shared/local-machine-rpc';
import {
  decodeE2eeRpcRequestBody,
  decodeE2eeRpcResponseBody,
  encodeE2eeRpcRequestBody,
  encodeE2eeRpcResponseBody,
  E2EE_RPC_MAX_FRAME_BYTES,
} from './e2ee-wire';
import { e2eeRpcResource } from './e2ee-resource';
import {
  E2EE_FEATURE_CHUNK_BYTES as chunkBytes,
  E2EE_FEATURE_MAX_REQUEST_BYTES,
  E2EE_FEATURE_MAX_RESULT_BYTES,
  encodeFeatureResponsePage,
  decodeFeatureResponsePage,
} from './e2ee-feature-parts';
import type { E2eeRpcStore } from './e2ee-store';

// Pad signed deadlines for a slow sender; the admission upper bound also allows
// a fast sender. Receiver work keeps the same signed deadline throughout.
const CLOCK_SKEW_TOLERANCE_MS = 10 * 60_000;
const featureTtl = (method: string) =>
  (isE2eeReadQuery(method, undefined) ? 60_000 : 900_000) + CLOCK_SKEW_TOLERANCE_MS;

type OpenedFeature = {
  input: E2eeFeatureInput;
  frame: Uint8Array;
  requestId: string;
  requesterDevice: string;
  requesterDeviceId: string;
  epoch: number;
  expiresAt: number;
};
const attempt = <A>(body: () => A) =>
  Effect.try({ try: body, catch: () => new Error('e2ee_feature_invalid') });
const isEpochMismatch = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  (error as { code?: unknown }).code === 'epoch-mismatch';
const frameSchema = z
  .string()
  .min(286)
  .max(2 * E2EE_RPC_MAX_FRAME_BYTES)
  .regex(/^(?:[0-9a-f]{2})+$/);
const digest = (frame: Uint8Array) => sha256(frame);
const key = (input: E2eeFeatureInput) => `feature:${input.requestId}`;
const canonical = (input: unknown) =>
  E2eeFeatureInputSchema.parse(JSON.parse(JSON.stringify(input)));
export { E2EE_FEATURE_MAX_RESULT_BYTES } from './e2ee-feature-parts';

const rustOpenTextReply = z.strictObject({
  ok: z.literal(true),
  result: z.strictObject({
    ok: z.literal(true),
    result: z.union([CodeCollabV2OpenTextOkSchema, CodeCollabV2ErrorSchema]),
  }),
});
const parseFeatureOutcome = (input: E2eeFeatureInput, value: unknown): LocalMachineRpcResponse => {
  if (input.request.method === 'code-collab/open-text') {
    const nested = rustOpenTextReply.safeParse(value);
    if (nested.success) return LocalMachineRpcResponseSchema.parse(nested.data.result);
  }
  const outcome = LocalMachineRpcResponseSchema.parse(value);
  const request = input.request;
  if (
    outcome.ok &&
    (request.method === 'ios-simulator/control' || request.method === 'android-emulator/control')
  ) {
    const result =
      request.method === 'ios-simulator/control'
        ? IosSimulatorResponseSchema.parse(outcome.result)
        : AndroidEmulatorResponseSchema.parse(outcome.result);
    if (result.sessionId !== request.params.sessionId)
      throw new Error('e2ee_feature_session_binding');
    return { ok: true, result };
  }
  return outcome;
};

/** Existing RPC wire/key domain, with a fixed product-method allowlist. No arbitrary signing. */
export function makeE2eeFeatureRpcClient(options: {
  workspaceId: string;
  requesterDevice: string;
  originals: E2eeRpcStore['Service'];
  authorizeRequest: (input: E2eeFeatureInput) => Effect.Effect<void, unknown>;
  targetSigner: (machineId: string, sharedTarget: boolean) => Effect.Effect<string, unknown>;
  /** Shared execution preflight (`session/fork`): `false` only for a verified withdrawal
   * on another member's machine. The receiving machine still decides. */
  authorizeSharedExecution?: (machineId: string) => Effect.Effect<boolean, unknown>;
  binding: (resource: string) => Effect.Effect<RpcBinding, unknown, Scope.Scope>;
}) {
  options = Object.freeze({
    ...options,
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
  const packFrames = (frames: readonly Uint8Array[]) => {
    const bytes = new Uint8Array(frames.reduce((size, frame) => size + 4 + frame.length, 0));
    const view = new DataView(bytes.buffer);
    let offset = 0;
    for (const frame of frames) {
      view.setUint32(offset, frame.length);
      bytes.set(frame, offset + 4);
      offset += 4 + frame.length;
    }
    return bytes;
  };
  const unpackFrames = (bytes: Uint8Array): string[] => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const frames: string[] = [];
    for (let offset = 0; offset < bytes.length;) {
      if (offset + 4 > bytes.length || frames.length >= 128) throw new Error('e2ee_feature_frames');
      const length = view.getUint32(offset);
      offset += 4;
      if (length < 143 || length > E2EE_RPC_MAX_FRAME_BYTES || offset + length > bytes.length)
        throw new Error('e2ee_feature_frames');
      frames.push(hex(bytes.subarray(offset, offset + length)));
      offset += length;
    }
    if (!frames.length) throw new Error('e2ee_feature_frames');
    return frames;
  };
  const readPart = Effect.fnUntraced(function* (machineId: string, frameHex: string) {
    const frame = yield* attempt(() => unhex(frameSchema.parse(frameHex)));
    const binding = yield* options.binding(e2eeRpcResource(machineId));
    const opened = yield* Effect.acquireRelease(binding.openRequest(frame), (value) =>
      Effect.sync(() => value.plaintext.fill(0))
    );
    try {
      const body = yield* Effect.acquireRelease(
        attempt(() => decodeE2eeRpcRequestBody(opened.plaintext)),
        (value) => Effect.sync(() => value.params.fill(0))
      );
      try {
        if (body.method === 'session/dispatch-turn') return null;
        if (
          (!isE2eeFeatureMethod(body.method) && !isE2eeReadQuery(body.method, undefined)) ||
          body.params.length < 9 ||
          body.params.length > chunkBytes + 8
        )
          return yield* Effect.fail(new Error('e2ee_feature_method'));
        const view = new DataView(
          body.params.buffer,
          body.params.byteOffset,
          body.params.byteLength
        );
        const index = view.getUint32(0),
          count = view.getUint32(4);
        if (
          !count ||
          count > 128 ||
          index >= count ||
          (pluginMethods.has(body.method) && count !== 1) ||
          (isCodeCollabV3E2eeMethod(body.method) && (count !== 1 || index !== 0))
        )
          return yield* Effect.fail(new Error('e2ee_feature_part'));
        if (
          isCodeCollabV3E2eeMethod(body.method) &&
          e2eeCodeCollabV3SealedEnvelopeBytes(frame.length) > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES
        )
          return yield* Effect.fail(new Error('e2ee_feature_size'));
        const bytes = yield* Effect.acquireRelease(
          Effect.sync(() => Uint8Array.from(body.params.subarray(8))),
          (value) => Effect.sync(() => value.fill(0))
        );
        return {
          frame,
          index,
          count,
          method: body.method,
          bytes,
          requestId: hex(body.requestId),
          requesterDevice: opened.transportKey,
          requesterDeviceId: opened.signer,
          epoch: opened.epoch,
          expiresAt: body.expiresAt,
        };
      } finally {
        body.params.fill(0);
      }
    } finally {
      opened.plaintext.fill(0);
    }
  });
  const openFrames = Effect.fnUntraced(function* (
    machineId: string,
    frames: string[]
  ): Effect.fn.Return<OpenedFeature, unknown, Scope.Scope> {
    const parts: NonNullable<Effect.Success<ReturnType<typeof readPart>>>[] = [];
    let length = 0;
    for (let index = 0; index < frames.length; index++) {
      const part = yield* readPart(machineId, frames[index] ?? '');
      if (!part || part.index !== index || part.count !== frames.length)
        return yield* Effect.fail(new Error('e2ee_feature_part'));
      const first = parts[0];
      if (
        first &&
        (part.requestId !== first.requestId ||
          part.method !== first.method ||
          part.requesterDevice !== first.requesterDevice ||
          part.requesterDeviceId !== first.requesterDeviceId ||
          part.expiresAt !== first.expiresAt ||
          part.epoch !== first.epoch)
      )
        return yield* Effect.fail(new Error('e2ee_feature_part_binding'));
      parts.push(part);
      length += part.bytes.length;
    }
    const first = parts[0];
    if (!first || length > E2EE_FEATURE_MAX_REQUEST_BYTES)
      return yield* Effect.fail(new Error('e2ee_feature_size'));
    const bytes = yield* Effect.acquireRelease(
      Effect.sync(() => new Uint8Array(length)),
      (value) => Effect.sync(() => value.fill(0))
    );
    let offset = 0;
    try {
      for (const part of parts) {
        bytes.set(part.bytes, offset);
        offset += part.bytes.length;
      }
      const input = yield* attempt(() =>
        canonical(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
      );
      if (
        input.request.workspaceId !== options.workspaceId ||
        input.request.machineId !== machineId ||
        input.request.method !== first.method ||
        input.requestId !== first.requestId
      )
        return yield* Effect.fail(new Error('e2ee_feature_scope'));
      return {
        input,
        frame: packFrames(parts.map((part) => part.frame)),
        requestId: input.requestId,
        requesterDevice: first.requesterDevice,
        requesterDeviceId: first.requesterDeviceId,
        epoch: first.epoch,
        expiresAt: first.expiresAt,
      };
    } finally {
      bytes.fill(0);
      for (const part of parts) part.bytes.fill(0);
    }
  });
  const incoming = new Map<
    string,
    { frames: Map<number, string>; count: number; expiresAt: number; size: number }
  >();
  let incomingSize = 0;
  const discard = (id: string) => {
    const prior = incoming.get(id);
    if (prior) incomingSize -= prior.size;
    incoming.delete(id);
  };
  const openFeature = Effect.fnUntraced(function* (
    machineId: string,
    frameHex: string
  ): Effect.fn.Return<OpenedFeature | null | undefined, unknown, Scope.Scope> {
    const part = yield* readPart(machineId, frameHex);
    if (!part) return null;
    part.bytes.fill(0);
    const now = yield* Clock.currentTimeMillis;
    for (const [id, saved] of incoming) if (saved.expiresAt <= now) discard(id);
    if (
      part.expiresAt <= now ||
      part.expiresAt > now + featureTtl(part.method) + CLOCK_SKEW_TOLERANCE_MS
    )
      return yield* Effect.fail(new Error('e2ee_feature_expiry'));
    if (part.count === 1) return yield* openFrames(machineId, [frameHex]);
    const id = JSON.stringify([machineId, part.requesterDevice, part.requestId]);
    let saved = incoming.get(id);
    if (!saved) {
      if (incoming.size >= 32) return yield* Effect.fail(new Error('e2ee_feature_busy'));
      saved = { frames: new Map(), count: part.count, expiresAt: part.expiresAt, size: 0 };
      incoming.set(id, saved);
    }
    const previous = saved.frames.get(part.index);
    if (
      saved.count !== part.count ||
      saved.expiresAt !== part.expiresAt ||
      (previous && previous !== frameHex)
    )
      return yield* Effect.fail(new Error('e2ee_feature_part_conflict'));
    if (!previous) {
      if (incomingSize + part.frame.length > E2EE_FEATURE_MAX_REQUEST_BYTES)
        return yield* Effect.fail(new Error('e2ee_feature_busy'));
      saved.frames.set(part.index, frameHex);
      saved.size += part.frame.length;
      incomingSize += part.frame.length;
    }
    if (saved.frames.size !== saved.count) return undefined;
    const frames = Array.from({ length: saved.count }, (_, index) => saved.frames.get(index) ?? '');
    discard(id);
    return yield* openFrames(machineId, frames);
  });
  const prepareFeature = Effect.fnUntraced(function* (input: E2eeFeatureInput) {
    const args = yield* attempt(() => canonical(input));
    yield* options.authorizeRequest(args);
    if (args.request.workspaceId !== options.workspaceId)
      return yield* Effect.fail(new Error('e2ee_feature_scope'));
    const machineId = args.request.machineId;
    // Only Session, project and history work may target another member's machine.
    const target = e2eeFeatureTarget(args.request).kind;
    const sharedExecution =
      target === 'session' || target === 'project' || isE2eeSharedPluginRequest(args.request);
    const signer = yield* options.targetSigner(machineId, target !== 'machine' || sharedExecution);
    if (
      sharedExecution &&
      !(yield* (options.authorizeSharedExecution?.(machineId) ?? Effect.succeed(true)).pipe(
        Effect.catch(() => Effect.succeed(true))
      ))
    )
      return yield* Effect.fail(new Error('e2ee_machine_not_shared'));
    const sealOriginal = (replaceFrame?: Uint8Array) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const bytes = yield* attempt(() => new TextEncoder().encode(JSON.stringify(args)));
          const frames: Uint8Array[] = [];
          yield* Effect.addFinalizer(() => Effect.sync(() => bytes.fill(0)));
          try {
            const isCodeCollabV3 = isCodeCollabV3E2eeMethod(args.request.method);
            if (
              bytes.length > E2EE_FEATURE_MAX_REQUEST_BYTES ||
              (isPluginMachineRequest(args.request) && bytes.length > chunkBytes) ||
              (isCodeCollabV3 &&
                (bytes.length > e2eeCodeCollabV3MaxRequestInputBytes(args.request.method) ||
                  e2eeCodeCollabV3RequestEnvelopeBytes(args.request.method, bytes.length) >
                    E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES))
            )
              return yield* Effect.fail(new Error('e2ee_feature_size'));
            const count = Math.ceil(bytes.length / chunkBytes);
            if (count > 128 || (isCodeCollabV3 && count !== 1))
              return yield* Effect.fail(new Error('e2ee_feature_size'));
            const binding = yield* options.binding(e2eeRpcResource(machineId));
            for (let index = 0; index < count; index++) {
              const chunk = bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes);
              const params = new Uint8Array(8 + chunk.length);
              yield* Effect.addFinalizer(() => Effect.sync(() => params.fill(0)));
              const view = new DataView(params.buffer);
              view.setUint32(0, index);
              view.setUint32(4, count);
              params.set(chunk, 8);
              const body = yield* attempt(() =>
                encodeE2eeRpcRequestBody({
                  requestId: unhex(args.requestId),
                  expiresAt: now + featureTtl(args.request.method),
                  method: args.request.method,
                  params,
                })
              );
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  body.fill(0);
                  params.fill(0);
                })
              );
              try {
                frames.push(yield* binding.sealRequest(body));
              } finally {
                body.fill(0);
                params.fill(0);
              }
            }
            if (
              isCodeCollabV3 &&
              (frames.length !== 1 ||
                e2eeCodeCollabV3SealedEnvelopeBytes(frames[0]!.length) >
                  E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
            )
              return yield* Effect.fail(new Error('e2ee_feature_size'));
            const record = { target: machineId, signer, frame: packFrames(frames) };
            return replaceFrame && options.originals.replaceSent
              ? yield* options.originals.replaceSent(key(args), replaceFrame, record)
              : yield* options.originals.retain('sent', key(args), record);
          } finally {
            bytes.fill(0);
          }
        })
      );
    let saved = yield* options.originals.read('sent', key(args));
    if (!saved) saved = yield* sealOriginal();

    if (!saved) return yield* Effect.fail(new Error('e2ee_rpc_original_missing'));
    if (saved.target !== machineId || saved.signer !== signer)
      return yield* Effect.fail(new Error('e2ee_rpc_target_changed'));
    const checked = yield* openFrames(machineId, unpackFrames(saved.frame)).pipe(
      Effect.catch((error) => {
        if (!isEpochMismatch(error) || !options.originals.replaceSent) return Effect.fail(error);
        return Effect.gen(function* () {
          yield* options.authorizeRequest(args);
          saved = yield* sealOriginal(saved!.frame);
          if (saved.target !== machineId || saved.signer !== signer)
            return yield* Effect.fail(new Error('e2ee_rpc_target_changed'));
          return yield* openFrames(machineId, unpackFrames(saved.frame));
        });
      })
    );
    if (
      !checked ||
      checked.requesterDevice !== options.requesterDevice ||
      !equalJson(checked.input, args)
    )
      return yield* Effect.fail(new Error('e2ee_rpc_intent_conflict'));
    yield* options.authorizeRequest(args);
    const savedFrames = unpackFrames(saved.frame);
    if (
      isCodeCollabV3E2eeMethod(args.request.method) &&
      (savedFrames.length !== 1 ||
        e2eeCodeCollabV3SealedEnvelopeBytes(savedFrames[0]!.length / 2) >
          E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
    )
      return yield* Effect.fail(new Error('e2ee_feature_size'));
    return {
      requestId: args.requestId,
      targetMachineId: machineId,
      requesterDevice: checked.requesterDevice,
      requesterDeviceId: checked.requesterDeviceId,
      expiresAt: checked.expiresAt,
      frameHex: savedFrames[0] ?? '',
      frames: savedFrames,
    };
  });
  type Opened = NonNullable<Effect.Success<ReturnType<typeof openFeature>>>;
  const resultKey = (request: Opened) => `feature-response:${hex(digest(request.frame))}`;
  const verifyPage = Effect.fnUntraced(function* (
    request: Opened,
    frame: Uint8Array,
    signer: string
  ) {
    const isCodeCollabV3 = isCodeCollabV3E2eeMethod(request.input.request.method);
    if (
      isCodeCollabV3 &&
      e2eeCodeCollabV3SealedEnvelopeBytes(frame.length) > E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES
    )
      return yield* Effect.fail(new Error('e2ee_feature_size'));
    const binding = yield* options.binding(e2eeRpcResource(request.input.request.machineId));
    const opened = yield* Effect.acquireRelease(
      binding.openResponse(frame, signer, request.epoch),
      (value) => Effect.sync(() => value.plaintext.fill(0))
    );
    try {
      const response = yield* Effect.acquireRelease(
        attempt(() => decodeE2eeRpcResponseBody(opened.plaintext)),
        (value) => Effect.sync(() => value.payload.fill(0))
      );
      try {
        if (
          hex(response.requestId) !== request.requestId ||
          hex(response.requestDigest) !== hex(digest(request.frame))
        )
          return yield* Effect.fail(new Error('e2ee_rpc_response_binding'));
        const page = yield* Effect.acquireRelease(
          attempt(() => decodeFeatureResponsePage(response)),
          (value) => Effect.sync(() => value.bytes.fill(0))
        );
        if (
          isCodeCollabV3 &&
          (response.sequence !== 0 || response.kind !== 'success' || page.totalPages !== 1)
        )
          return yield* Effect.fail(new Error('e2ee_feature_page'));
        return { sequence: response.sequence, page } as const;
      } finally {
        response.payload.fill(0);
      }
    } finally {
      opened.plaintext.fill(0);
    }
  });
  const completeResponse = Effect.fnUntraced(function* (
    request: Opened,
    storageKey: string,
    signer: string,
    requireComplete = false
  ) {
    const first = yield* options.originals.readResponse(storageKey, 0);
    if (!first) return null;
    const head = yield* verifyPage(request, first, signer);
    if (head.sequence !== 0) return yield* Effect.fail(new Error('e2ee_feature_page'));
    const chunks = [head.page.bytes];
    const frames = [first];
    try {
      for (let sequence = 1; sequence < head.page.totalPages; sequence++) {
        const frame = yield* options.originals.readResponse(storageKey, sequence);
        if (!frame) {
          if (requireComplete)
            return yield* Effect.fail(new Error('e2ee_feature_response_missing'));
          return null;
        }
        const next = yield* verifyPage(request, frame, signer);
        chunks.push(next.page.bytes);
        if (
          next.sequence !== sequence ||
          next.page.totalPages !== head.page.totalPages ||
          next.page.totalBytes !== head.page.totalBytes
        )
          return yield* Effect.fail(new Error('e2ee_feature_page'));
        frames.push(frame);
      }
      const bytes = yield* Effect.acquireRelease(
        Effect.sync(() => new Uint8Array(head.page.totalBytes)),
        (value) => Effect.sync(() => value.fill(0))
      );
      try {
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        if (offset !== bytes.length) return yield* Effect.fail(new Error('e2ee_feature_page'));
        const outcome = yield* attempt(() =>
          parseFeatureOutcome(
            request.input,
            JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
          )
        );
        return { frames, outcome };
      } finally {
        bytes.fill(0);
      }
    } finally {
      for (const chunk of chunks) chunk.fill(0);
    }
  });
  const pending = new Map<string, Uint8Array[]>();
  const sealing = Semaphore.makeUnsafe(1);
  const sealFeatureResult = (machineId: string, request: Opened, result: LocalMachineRpcResponse) =>
    sealing.withPermits(1)(
      Effect.uninterruptible(
        Effect.scoped(
          Effect.gen(function* () {
            if ((yield* options.targetSigner(machineId, false)) !== options.requesterDevice)
              return yield* Effect.fail(new Error('e2ee_rpc_target_changed'));
            const responseId = resultKey(request);
            const saved = yield* completeResponse(
              request,
              responseId,
              options.requesterDevice,
              true
            );
            if (saved) {
              pending.delete(responseId);
              return saved.frames;
            }
            let frames = pending.get(responseId);
            if (!frames) {
              if (pending.size >= 32) {
                // Retry retained ciphertext only. Abandoned callers must not leave
                // recoverable outbox faults consuming every later request slot.
                for (const [id, retained] of pending) {
                  const persisted = yield* options.originals.retainResponsePages(id, retained).pipe(
                    Effect.as(true),
                    Effect.catch(() => Effect.succeed(false))
                  );
                  if (persisted) {
                    pending.delete(id);
                    break;
                  }
                }
              }
              if (pending.size >= 32) return yield* Effect.fail(new Error('e2ee_feature_busy'));
              const isCodeCollabV3 = isCodeCollabV3E2eeMethod(request.input.request.method);
              let outcome = yield* attempt(() => parseFeatureOutcome(request.input, result));
              let bytes = yield* attempt(() => new TextEncoder().encode(JSON.stringify(outcome)));
              if (
                isCodeCollabV3 &&
                (bytes.length > E2EE_CODE_COLLAB_V3_MAX_RESPONSE_OUTCOME_BYTES ||
                  e2eeCodeCollabV3ResponseEnvelopeBytes(bytes.length) >
                    E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
              ) {
                bytes.fill(0);
                outcome = {
                  ok: true,
                  result: {
                    status: 'error',
                    code: 'budget_too_small',
                  },
                } as LocalMachineRpcResponse;
                bytes = new TextEncoder().encode(JSON.stringify(outcome));
              } else if (bytes.length > E2EE_FEATURE_MAX_RESULT_BYTES) {
                const totalBytes = bytes.length;
                bytes.fill(0);
                outcome = {
                  ok: false,
                  error: 'Query exceeds 16 MiB. Request a smaller page or range.',
                  code: 'e2ee_query_too_large',
                  data: { truncated: true, totalBytes, maxBytes: E2EE_FEATURE_MAX_RESULT_BYTES },
                };
                bytes = new TextEncoder().encode(JSON.stringify(outcome));
              }
              frames = [];
              const binding = yield* options.binding(e2eeRpcResource(machineId));
              try {
                const count = Math.ceil(bytes.length / chunkBytes);
                if (isCodeCollabV3 && count !== 1)
                  return yield* Effect.fail(new Error('e2ee_feature_size'));
                for (let sequence = 0; sequence < count; sequence++) {
                  const payload = encodeFeatureResponsePage(bytes, sequence);
                  const body = encodeE2eeRpcResponseBody({
                    requestId: unhex(request.requestId),
                    requestDigest: digest(request.frame),
                    sequence,
                    kind: sequence === count - 1 ? 'success' : 'progress',
                    payload,
                  });
                  try {
                    frames.push(yield* binding.sealResponse(body, request.epoch));
                  } finally {
                    body.fill(0);
                    payload.fill(0);
                  }
                }
                if (
                  isCodeCollabV3 &&
                  (frames.length !== 1 ||
                    e2eeCodeCollabV3SealedEnvelopeBytes(frames[0]!.length) >
                      E2EE_CODE_COLLAB_V3_MAX_ENVELOPE_BYTES)
                )
                  return yield* Effect.fail(new Error('e2ee_feature_size'));
              } finally {
                bytes.fill(0);
              }
              pending.set(responseId, frames);
            }
            const originals = frames;
            yield* options.originals.retainResponsePages(responseId, originals);
            pending.delete(responseId);
            return originals;
          })
        )
      )
    );
  const acceptFeatureResponse = Effect.fnUntraced(function* (
    input: E2eeFeatureInput,
    frameHex: string
  ) {
    const args = yield* attempt(() => canonical(input));
    yield* options.authorizeRequest(args);
    const saved = yield* options.originals.read('sent', key(args));
    if (
      !saved ||
      saved.target !== args.request.machineId ||
      saved.signer !==
        (yield* options.targetSigner(
          saved.target,
          e2eeFeatureTarget(args.request).kind !== 'machine' ||
            isE2eeSharedPluginRequest(args.request)
        ))
    )
      return yield* Effect.fail(new Error('e2ee_rpc_original_missing'));
    const original = yield* openFrames(saved.target, unpackFrames(saved.frame));
    if (original.requesterDevice !== options.requesterDevice || !equalJson(original.input, args))
      return yield* Effect.fail(new Error('e2ee_rpc_intent_conflict'));
    const frame = yield* attempt(() => unhex(frameSchema.parse(frameHex)));
    const checked = yield* verifyPage(original, frame, saved.signer);
    checked.page.bytes.fill(0);
    yield* options.originals.retainResponse(key(args), checked.sequence, frame);
    const complete = yield* completeResponse(original, key(args), saved.signer);
    return complete?.outcome ?? null;
  });
  return {
    openDeclaredWorkflowGrant: (machineId: string, signature: string) =>
      Effect.scoped(
        Effect.gen(function* () {
          const bytes = yield* attempt(() => {
            if (!/^(?:[0-9a-f]{2})+$/.test(signature) || signature.length > 524288)
              throw Error('Invalid signed grant');
            return unhex(signature);
          });
          const verified = yield* openFrames(machineId, unpackFrames(bytes));
          const control = verified.input.request;
          if (
            control.method === 'plugin/control' &&
            control.params.action === 'manage-workflow-grant'
          )
            return {
              request: { ...control, params: control.params },
              signer: verified.requesterDevice,
            };
          throw Error('Not a declared workflow grant');
        })
      ),
    verifyFeatureRequest: (request: Opened) =>
      Effect.scoped(
        openFrames(request.input.request.machineId, unpackFrames(request.frame)).pipe(Effect.asVoid)
      ),
    clearFeatureParts: () => {
      incoming.clear();
      incomingSize = 0;
    },
    retainFeatureRequest: (machineId: string, request: Opened) =>
      options.originals.retain(
        'received',
        JSON.stringify(['feature', request.requesterDevice, request.requestId]),
        { target: machineId, signer: request.requesterDevice, frame: request.frame }
      ),
    readFeatureResponse: (request: Opened) =>
      sealing.withPermits(1)(
        Effect.uninterruptible(
          Effect.scoped(
            Effect.gen(function* () {
              const responseId = resultKey(request);
              const complete = yield* completeResponse(
                request,
                responseId,
                options.requesterDevice,
                true
              );
              if (complete) {
                pending.delete(responseId);
                return complete.frames;
              }
              const retained = pending.get(responseId);
              if (!retained) return [];
              yield* options.originals.retainResponsePages(responseId, retained);
              pending.delete(responseId);
              return retained;
            })
          )
        )
      ),
    prepareFeature: (input: E2eeFeatureInput) => Effect.scoped(prepareFeature(input)),
    openFeature: (machineId: string, frameHex: string) =>
      Effect.scoped(openFeature(machineId, frameHex)),
    sealFeatureResult: (machineId: string, request: Opened, result: LocalMachineRpcResponse) =>
      Effect.scoped(sealFeatureResult(machineId, request, result)),
    acceptFeatureResponse: (input: E2eeFeatureInput, frameHex: string) =>
      Effect.scoped(acceptFeatureResponse(input, frameHex)),
  };
}
