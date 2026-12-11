import { Effect, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { ContentError } from '../foundation/errors';
import { concat } from '../foundation/concat';
import { bytesEqual } from '../foundation/cbor';
import { keyId } from '../foundation/identifiers';
import {
  contentSignatureInput,
  copyContentAdditionalData,
  encodeContentContext,
  encodeContentHeader,
  MAX_CONTENT_BYTES,
  parseContentFrame,
  type ContentHeader,
  type ContentScope,
  type DocumentScope,
} from '../foundation/content-format';
import {
  deriveContentKey,
  disposeContentKey,
  openContentAead,
  sealContentAead,
} from '../crypto/content';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { verifyDeviceSignatureEffect } from '../crypto/p384';
import { verifyParsedContentSignature, type ContentSignerKey } from '../foundation/signature';

type RealtimePurpose = 'presence' | 'rpc-request' | 'rpc-response' | 'notification';
type SealInput = {
  readonly scope: DocumentScope;
  readonly epochKey: Bytes.EpochKey;
  readonly signer: DeviceKeySigner;
  /** The P-384 key a verified ledger registered for the signer's deviceId. When given, the
   * signer's own key must equal it and the self-check uses it; ledger-aware callers pass it. */
  readonly registeredSigningKey?: Uint8Array;
  readonly plaintext: Uint8Array;
  readonly additionalData?: Uint8Array;
};
type OpenInput = {
  readonly scope: DocumentScope;
  readonly epochKey: Bytes.EpochKey;
  readonly expectedSigner: ContentSignerKey;
  readonly frame: Uint8Array;
  readonly additionalData?: Uint8Array;
};
const fail = (code: string) => Result.fail(new ContentError({ code }));

function seal(input: SealInput, purpose: RealtimePurpose): Effect.Effect<Uint8Array, ContentError> {
  return Effect.suspend(() => {
    const captured = Result.gen(function* () {
      const scope: ContentScope = Object.freeze({ ...input.scope, purpose });
      yield* encodeContentContext(scope);
      const source = input.plaintext;
      if (!(source instanceof Uint8Array)) return yield* fail('invalid-content-plaintext');
      if (source.byteLength > MAX_CONTENT_BYTES) return yield* fail('content-too-large');
      const binding = yield* copyContentAdditionalData(input.additionalData);
      const signer = input.signer;
      const deviceId = yield* Result.mapError(
        Bytes.deviceId(signer.deviceId),
        () => new ContentError({ code: 'invalid-signer-device' })
      );
      const claimed = new Uint8Array(signer.keyBundle.signingPublicKey);
      const registered = input.registeredSigningKey;
      if (registered !== undefined && !bytesEqual(registered, claimed))
        return yield* fail('invalid-signer-device');
      const signingKey = registered === undefined ? claimed : new Uint8Array(registered);
      return { scope, source, binding, signer, signingKey, deviceId, epochKey: input.epochKey };
    });
    return Effect.fromResult(captured).pipe(
      Effect.flatMap(({ scope, source, binding, signer, signingKey, deviceId, epochKey }) =>
        Effect.acquireUseRelease(
          Effect.suspend(() => Effect.fromResult(deriveContentKey(epochKey, scope))),
          (key) =>
            Effect.acquireUseRelease(
              Effect.sync(() => new Uint8Array(source)),
              (plaintext) =>
                Effect.gen(function* () {
                  const header: ContentHeader = {
                    ...scope,
                    docEpoch: 0,
                    signerDeviceId: keyId(deviceId.toBytes()),
                  };
                  const prefix = yield* Effect.fromResult(encodeContentHeader(header));
                  const sealed = yield* Effect.fromResult(
                    sealContentAead(key, header, plaintext, binding)
                  );
                  plaintext.fill(0);
                  const unsigned = concat([prefix, sealed.nonce, sealed.ciphertext]);
                  const signing = yield* Effect.fromResult(
                    contentSignatureInput(scope, unsigned, binding)
                  );
                  const signature = yield* signer.signDevice(signing.domain, signing.encoding).pipe(
                    Effect.tap((signature) =>
                      verifyDeviceSignatureEffect(
                        signingKey,
                        signing.domain,
                        signing.encoding,
                        signature
                      ).pipe(
                        Effect.mapError(
                          (error) =>
                            new ContentError({
                              code:
                                error._tag === 'NativeSignatureError'
                                  ? 'native-unavailable'
                                  : 'sign-failed',
                            })
                        )
                      )
                    )
                  );
                  return concat([unsigned, signature]);
                }),
              (plaintext) => Effect.sync(() => plaintext.fill(0))
            ),
          (key) => Effect.sync(() => disposeContentKey(key))
        )
      )
    );
  });
}

function open(input: OpenInput, purpose: RealtimePurpose): Effect.Effect<Uint8Array, ContentError> {
  return Effect.suspend(() => {
    const captured = Result.gen(function* () {
      const scope: ContentScope = Object.freeze({ ...input.scope, purpose });
      yield* encodeContentContext(scope);
      const binding = yield* copyContentAdditionalData(input.additionalData);
      const parsed = yield* parseContentFrame(input.frame, purpose);
      const expected = input.expectedSigner;
      if (
        typeof expected?.deviceId !== 'string' ||
        !(expected.signingPublicKey instanceof Uint8Array)
      )
        return yield* fail('invalid-signer-device');
      const signer: ContentSignerKey = Object.freeze({
        deviceId: expected.deviceId,
        signingPublicKey: new Uint8Array(expected.signingPublicKey),
      });
      return { scope, binding, parsed, signer, epochKey: input.epochKey };
    });
    return Effect.fromResult(captured).pipe(
      Effect.tap(({ scope, binding, parsed, signer }) =>
        verifyParsedContentSignature(parsed, scope, signer, binding)
      ),
      Effect.flatMap(({ scope, binding, parsed, epochKey }) =>
        Effect.acquireUseRelease(
          Effect.suspend(() => Effect.fromResult(deriveContentKey(epochKey, scope))),
          (key) =>
            Effect.fromResult(
              openContentAead(
                key,
                { ...scope, docEpoch: 0, signerDeviceId: parsed.header.signerDeviceId },
                parsed.nonce,
                parsed.ciphertext,
                binding
              )
            ),
          (key) => Effect.sync(() => disposeContentKey(key))
        )
      )
    );
  });
}

/** Seal opaque bytes with the existing content-v1 presence purpose (7).
 * Inert until run; captures inputs before async signing, borrows the epoch key
 * and signer, and wipes owned plaintext and derived key on every exit. Retain
 * returned original bytes for retries. This primitive defines no presence body,
 * room binding, TTL, permission or approved realtime semantic profile. */
export function sealPresenceContent(input: SealInput): Effect.Effect<Uint8Array, ContentError> {
  return seal(input, 'presence');
}
/** Verify the independently trusted signer before deriving/decrypting purpose 7.
 * Returns owned plaintext for the caller to wipe, or a typed ContentError.
 * The caller establishes scope, epoch installation, permission and freshness;
 * cryptographic success supplies none of those authority decisions. */
export function openPresenceContent(input: OpenInput): Effect.Effect<Uint8Array, ContentError> {
  return open(input, 'presence');
}
/** Seal opaque bytes with the existing content-v1 RPC-request purpose (8).
 * Inert until run; borrows the epoch key/signer and releases owned plaintext and
 * derived key on every exit. Retain original bytes for retries. No RPC body,
 * target-machine mapping, authorization, freshness or deduplication is defined. */
export function sealRpcRequestContent(input: SealInput): Effect.Effect<Uint8Array, ContentError> {
  return seal(input, 'rpc-request');
}
/** Strictly verify the independently trusted signer before purpose-8 decryption.
 * The caller wipes returned owned plaintext and independently establishes scope,
 * installed epoch, machine binding, permission and freshness. Typed failures do
 * not authorize retrying an execution or changing the original frame. */
export function openRpcRequestContent(input: OpenInput): Effect.Effect<Uint8Array, ContentError> {
  return open(input, 'rpc-request');
}
/** Seal opaque bytes with the existing content-v1 RPC-response purpose (9).
 * Inert until run; borrows the epoch key/signer and releases owned plaintext and
 * derived key on every exit. Retain original bytes for retries. Request digest,
 * progress/result/error encoding and target-device authority remain caller work. */
export function sealRpcResponseContent(input: SealInput): Effect.Effect<Uint8Array, ContentError> {
  return seal(input, 'rpc-response');
}
/** Strictly verify the independently trusted signer before purpose-9 decryption.
 * Returns caller-owned plaintext to wipe or a typed ContentError. Caller trust
 * must establish the original target's signer, scope, epoch, request binding and
 * permission; holding the same epoch key does not satisfy expectedSigner. */
export function openRpcResponseContent(input: OpenInput): Effect.Effect<Uint8Array, ContentError> {
  return open(input, 'rpc-response');
}

/** Seal opaque bytes with content-v1 notification purpose (11). Same signed-frame
 * contract as the other realtime purposes; the notification body profile, size caps and
 * recipient binding live in `notification.ts`. Retain the original bytes for retries. */
export function sealNotificationContent(input: SealInput): Effect.Effect<Uint8Array, ContentError> {
  return seal(input, 'notification');
}
/** Verify the independently trusted signer, then decrypt a purpose-11 frame. The caller
 * wipes the returned plaintext and decides scope, epoch installation and recipient. */
export function openNotificationContent(input: OpenInput): Effect.Effect<Uint8Array, ContentError> {
  return open(input, 'notification');
}
