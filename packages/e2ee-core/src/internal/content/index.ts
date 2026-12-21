import { Effect, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { ContentError } from '../foundation/errors';
import { concat } from '../foundation/concat';
import { bytesEqual } from '../foundation/cbor';
import { keyId } from '../foundation/identifiers';
import {
  deviceContentPermissions,
  deviceIdOfTransportKey,
  historicalDeviceIdentity,
  historicalDeviceSigningKey,
  requireLedgerContinuation,
  epochHistoryPacket,
  type LedgerView,
} from '../ledger';
import {
  contentSignatureInput,
  encodeContentHeader,
  parseContentFrame,
  copyContentAdditionalData,
  isDocumentPurpose,
  MAX_CONTENT_BYTES,
  type ContentScope,
  type ContentHeader,
  type ParsedContentFrame,
} from '../foundation/content-format';
import { sealContentAead, openContentAead } from '../crypto/content';
import { verifyParsedContentSignature } from '../foundation/signature';
import type { DeviceKeySigner } from '../crypto/device-signer';
import { verifyDeviceSignatureEffect } from '../crypto/p384';
import { documentKeyForScope, type DocumentKey } from './document-key';
export {
  deriveDocumentKey,
  disposeDocumentKey,
  scopedDocumentKey,
  importDocumentKey,
  exportDocumentKey,
  type DocumentKey,
} from './document-key';

const fail = (code: string) => Result.fail(new ContentError({ code }));
function boundAuthority(
  view: LedgerView,
  scope: ContentScope,
  signer: Bytes.DeviceId,
  mode: 'authenticate' | 'admit' | 'seal'
) {
  return Result.gen(function* () {
    // Queries below also authenticate the view's runtime provenance.
    const epoch = yield* Result.mapError(
      epochHistoryPacket(view, scope.epoch),
      () => new ContentError({ code: 'unauthorized' })
    );
    if (mode === 'seal' && epoch.abandoned) return yield* fail('unauthorized');
    if (keyId(view.genesis.toBytes()) !== scope.genesis)
      return yield* fail('content-context-mismatch');
    if (!isDocumentPurpose(scope.purpose)) return yield* fail('invalid-document-purpose');
    const author = yield* Result.mapError(
      historicalDeviceIdentity(view, signer),
      () => new ContentError({ code: 'unauthorized' })
    );
    if (mode !== 'authenticate') {
      const permissions = yield* Result.mapError(
        deviceContentPermissions(view, signer),
        () => new ContentError({ code: 'unauthorized' })
      );
      const currentEpoch = view.inspectState().epoch.number;
      if (!permissions.mayWriteDocument || epoch.epoch > currentEpoch)
        return yield* fail('unauthorized');
    }
    return author;
  });
}
/** Return signed bytes only; final host admission must independently check current permissions. */
export function sealDocument(input: {
  readonly scope: ContentScope;
  readonly documentKey: DocumentKey;
  /** The device's post-quantum signer; frames name its deviceId and carry its P-384 signature. */
  readonly signer: DeviceKeySigner;
  /** Caller-owned synchronized genuine view lookup, with explicit full/endorsed provenance. */
  readonly ledger: () => Effect.Effect<LedgerView, ContentError>;
  readonly plaintext: Uint8Array;
  readonly additionalData?: Uint8Array;
  /** Required for snapshot purposes, forbidden for updates. */
  readonly continuationOffset?: string;
}) {
  return Effect.suspend(() =>
    Effect.gen(function* () {
      const scope = Object.freeze({ ...input.scope });
      const key = yield* Effect.fromResult(documentKeyForScope(input.documentKey, scope));
      const source = input.plaintext;
      if (!(source instanceof Uint8Array) || source.byteLength > MAX_CONTENT_BYTES)
        return yield* Effect.fail(new ContentError({ code: 'content-too-large' }));
      const binding = yield* Effect.fromResult(copyContentAdditionalData(input.additionalData));
      const capability = input.signer;
      const signer = yield* Effect.fromResult(
        Result.mapError(
          Bytes.deviceId(capability.deviceId),
          () => new ContentError({ code: 'invalid-signer-device' })
        )
      );
      const claimedKey = new Uint8Array(capability.keyBundle.signingPublicKey);
      const lookup = input.ledger;
      const continuationOffset = input.continuationOffset;
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => new Uint8Array(source)),
        (plaintext) =>
          Effect.gen(function* () {
            const view = yield* lookup();
            yield* Effect.fromResult(boundAuthority(view, scope, signer, 'seal'));
            const signingKey = yield* Effect.fromResult(
              Result.mapError(
                historicalDeviceSigningKey(view, signer),
                () => new ContentError({ code: 'unauthorized' })
              )
            );
            if (!bytesEqual(signingKey, claimedKey))
              return yield* new ContentError({ code: 'invalid-signer-device' });
            const header: ContentHeader = {
              ...scope,
              docEpoch: 0,
              signerDeviceId: keyId(signer.toBytes()),
              ...(continuationOffset === undefined ? {} : { continuationOffset }),
            };
            const prefix = yield* Effect.fromResult(encodeContentHeader(header));
            const sealed = yield* Effect.fromResult(
              sealContentAead(key, header, plaintext, binding)
            );
            plaintext.fill(0);
            const unsigned = concat([prefix, sealed.nonce, sealed.ciphertext]);
            const input = yield* Effect.fromResult(contentSignatureInput(scope, unsigned, binding));
            const signature = yield* capability.signDevice(input.domain, input.encoding).pipe(
              Effect.tap((signature) =>
                verifyDeviceSignatureEffect(
                  signingKey,
                  input.domain,
                  input.encoding,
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
            const frame = concat([unsigned, signature]);
            const latest = yield* lookup();
            yield* Effect.fromResult(
              Result.mapError(
                requireLedgerContinuation(view, latest),
                () => new ContentError({ code: 'unauthorized' })
              )
            );
            yield* Effect.fromResult(boundAuthority(latest, scope, signer, 'seal'));
            return frame;
          }),
        (plaintext) => Effect.sync(() => plaintext.fill(0))
      );
    })
  );
}
/** Authenticate admitted historical authors; this is neither host write admission nor decryption. */
export function authenticateDocument(
  view: LedgerView,
  scope: ContentScope,
  frame: Uint8Array,
  additionalData?: Uint8Array
): Effect.Effect<AuthenticatedContent, ContentError> {
  const owned = Result.gen(function* () {
    const ownedScope: ContentScope = Object.freeze({ ...scope });
    const binding = yield* copyContentAdditionalData(additionalData);
    const parsed = yield* parseContentFrame(frame, ownedScope.purpose);
    return { ownedScope, binding, parsed };
  });
  return Effect.flatMap(Effect.fromResult(owned), ({ ownedScope, binding, parsed }) =>
    authenticateParsed(view, ownedScope, parsed, binding)
  );
}

declare const authenticatedContentBrand: unique symbol;
/** Branded evidence returned by `authenticateDocument`, required by `openAuthenticatedDocument`. */
export type AuthenticatedContent = Readonly<{
  readonly [authenticatedContentBrand]: true;
  readonly header: Readonly<ContentHeader>;
  readonly author: ReturnType<typeof historicalDeviceIdentity> extends Result.Result<
    infer A,
    unknown
  >
    ? A
    : never;
}>;
const authenticatedProofs = new WeakMap<
  object,
  {
    readonly scope: Readonly<ContentScope>;
    readonly parsed: ParsedContentFrame;
    readonly additionalData: Uint8Array | undefined;
  }
>();

/** `scope`, `parsed` and `additionalData` are owned by the caller's entry point, never a borrowed argument. */
function authenticateParsed(
  view: LedgerView,
  scope: Readonly<ContentScope>,
  parsed: ParsedContentFrame,
  additionalData: Uint8Array
): Effect.Effect<AuthenticatedContent, ContentError> {
  return Effect.gen(function* () {
    const signer = yield* Effect.fromResult(
      Result.mapError(
        Bytes.deviceId(parsed.unsigned.subarray(7, 39)),
        () => new ContentError({ code: 'invalid-signer-device' })
      )
    );
    const author = yield* Effect.fromResult(boundAuthority(view, scope, signer, 'authenticate'));
    const signingPublicKey = yield* Effect.fromResult(
      Result.mapError(
        historicalDeviceSigningKey(view, signer),
        () => new ContentError({ code: 'unauthorized' })
      )
    );
    const metadata = yield* verifyParsedContentSignature(
      parsed,
      scope,
      { deviceId: keyId(signer.toBytes()), signingPublicKey },
      additionalData
    );
    const result = Object.freeze({
      header: Object.freeze({
        ...scope,
        signerDeviceId: metadata.signerDeviceId,
        docEpoch: 0 as const,
        ...(metadata.continuationOffset === undefined
          ? {}
          : { continuationOffset: metadata.continuationOffset }),
      }),
      author,
    }) as AuthenticatedContent;
    authenticatedProofs.set(result, {
      scope,
      parsed,
      additionalData,
    });
    return result;
  });
}
/** Open an already authenticated document frame without repeating signature verification. */
export function openAuthenticatedDocument(
  authenticated: AuthenticatedContent,
  documentKey: DocumentKey
) {
  return Result.gen(function* () {
    const proof = authenticatedProofs.get(authenticated);
    if (!proof) return yield* fail('unauthorized');
    const key = yield* documentKeyForScope(documentKey, proof.scope);
    const plaintext = yield* openContentAead(
      key,
      authenticated.header,
      proof.parsed.nonce,
      proof.parsed.ciphertext,
      proof.additionalData
    );
    return { ...authenticated, plaintext };
  });
}
/** Host upload admission, distinct from new sealing, historical authentication and AEAD open.
 * The caller selects current genuine view, exact scope and authenticated principal (its
 * Ed25519 transport key until credentials move to deviceIds), which must have signed the frame.
 * Admission proves signature/current writing permission, never valid plaintext. */
export function admitDocument(
  view: LedgerView,
  scope: ContentScope,
  frame: Uint8Array,
  authenticatedDevice: Bytes.SigningPublicKey,
  additionalData?: Uint8Array
): Effect.Effect<AuthenticatedContent, ContentError> {
  return Effect.gen(function* () {
    const transport = yield* Effect.fromResult(
      Result.mapError(
        Bytes.signingPublicKey(authenticatedDevice.toBytes()),
        () => new ContentError({ code: 'invalid-signing-key' })
      )
    );
    const principalHex = deviceIdOfTransportKey(view, transport);
    if (principalHex === undefined) return yield* new ContentError({ code: 'unauthorized' });
    const principal = yield* Effect.fromResult(
      Result.mapError(
        Bytes.deviceId(Uint8Array.from(principalHex.match(/../g)!, (byte) => parseInt(byte, 16))),
        () => new ContentError({ code: 'unauthorized' })
      )
    );
    yield* Effect.fromResult(boundAuthority(view, scope, principal, 'admit'));
    const authenticated = yield* authenticateDocument(view, scope, frame, additionalData);
    if (authenticated.header.signerDeviceId !== keyId(principal.toBytes()))
      return yield* new ContentError({ code: 'unauthorized' });
    return authenticated;
  });
}
/** Authenticate a sealed frame like `authenticateDocument`, then verify the AEAD and return the author and an owned plaintext buffer (the caller wipes it). */
export function openDocument(
  view: LedgerView,
  scope: ContentScope,
  documentKey: DocumentKey,
  frame: Uint8Array,
  additionalData?: Uint8Array
) {
  return Effect.flatMap(authenticateDocument(view, scope, frame, additionalData), (authenticated) =>
    Effect.fromResult(openAuthenticatedDocument(authenticated, documentKey))
  );
}
