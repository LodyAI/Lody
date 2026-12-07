import { Data, Effect } from 'effect';
import { ContentError } from './errors';
import { verifyDeviceSignatureEffect } from '../crypto/p384';
import {
  contentSignatureInput,
  parseContentFrame,
  type ContentMetadata,
  type ParsedContentFrame,
  type ContentScope,
} from './content-format';

/** Internal fixed-backend failure; never a claim that a signature is invalid. */
export class NativeSignatureError extends Data.TaggedError('NativeSignatureError')<{
  readonly code: 'native-unavailable';
}> {}

/** The device a content frame must be signed by, from verified ledger history. */
export interface ContentSignerKey {
  /** Lowercase hex deviceId. */
  readonly deviceId: string;
  /** The device's registered 97-byte P-384 signing key. */
  readonly signingPublicKey: Uint8Array;
}

/** Checks signature/context only, never membership, publication permission or plaintext.
 * The caller supplies the pinned Org/document/purpose and an independently trusted device.
 */
export function verifyContentSignature(
  frame: Uint8Array,
  scope: ContentScope,
  expectedSigner: ContentSignerKey,
  additionalData?: Uint8Array
): Effect.Effect<ContentMetadata, ContentError> {
  return Effect.flatMap(Effect.fromResult(parseContentFrame(frame, scope.purpose)), (parsed) =>
    verifyParsedContentSignature(parsed, scope, expectedSigner, additionalData)
  );
}

/** Internal owned-frame path; not exported by the package entrypoints. A missing WebCrypto
 * fails with `native-unavailable`, never as a bad signature. */
export function verifyParsedContentSignature(
  parsed: ParsedContentFrame,
  scope: ContentScope,
  expectedSigner: ContentSignerKey,
  additionalData?: Uint8Array
): Effect.Effect<ContentMetadata, ContentError> {
  return Effect.gen(function* () {
    if (parsed.header.epoch !== scope.epoch)
      return yield* new ContentError({ code: 'content-scope-mismatch' });
    if (parsed.header.signerDeviceId !== expectedSigner.deviceId)
      return yield* new ContentError({ code: 'content-signer-mismatch' });
    const input = yield* Effect.fromResult(
      contentSignatureInput(scope, parsed.unsigned, additionalData)
    );
    yield* verifyDeviceSignatureEffect(
      expectedSigner.signingPublicKey,
      input.domain,
      input.encoding,
      parsed.signature
    ).pipe(
      Effect.mapError((error) =>
        error._tag === 'NativeSignatureError'
          ? new ContentError({ code: 'native-unavailable' })
          : new ContentError({ code: 'bad-content-signature' })
      )
    );
    return parsed.header;
  });
}
