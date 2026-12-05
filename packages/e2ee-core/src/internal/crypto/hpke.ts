import { Data, Effect, Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { encodeCbor } from '../foundation/cbor';
import { copyEpochKeyBytes } from '../foundation/epoch-key';
import { ValidationError } from '../foundation/errors';
import { borrowEncryptionSeed } from '../foundation/encryption-handle';
import { openXWingHpkeBase, sealXWingHpkeBase } from './xwing';
import { xwingHpkeWasmActive } from './xwing-hpke-wasm';

/** Size in bytes of an X-Wing HPKE encapsulated key (`enc`). */
export const HPKE_ENC_BYTES = 1120;
/** Size in bytes of an encrypted 32-byte epoch key (`ct` + 16-byte tag). */
export const HPKE_CT_BYTES = 48;

/** The fixed epoch-key HPKE primitive failed; carries no secret detail.
 * `open-failed` identifies AEAD/decapsulation rejection; closed or foreign
 * handles fail as `native-unavailable` and must not authorize rejecting a frame. */
export class HpkePrimitiveError extends Data.TaggedError('HpkePrimitiveError')<{
  readonly code:
    | 'native-unavailable'
    | 'random-unavailable'
    | 'invalid-input'
    | 'recipient-mismatch'
    | 'seal-failed'
    | 'open-failed';
}> {}

/** Independently trusted caller context; never derive it from an envelope or URL. */
export interface EpochHpkeContext {
  readonly genesis: Bytes.GenesisHash;
  readonly epoch: Bytes.EpochNumber;
  /** Sending device's deviceId (formats-v1 §13). */
  readonly sender: Bytes.DeviceId;
  /** Receiving device's deviceId. */
  readonly recipient: Bytes.DeviceId;
}

/** Unsigned HPKE payload only, not an authorized or ready-to-deliver envelope. */
export interface SealedEpochHpke {
  readonly enc: Uint8Array;
  readonly ct: Uint8Array;
}

/** `EpochEnvAad = encodeCbor([genesis, epoch, senderDeviceId, recipientDeviceId])` (formats-v1 §13). */
export function epochHpkeAad(
  context: EpochHpkeContext
): Result.Result<Uint8Array, ValidationError> {
  return Result.flatMap(
    Result.try({
      try: () => ({
        genesis: context.genesis.toBytes(),
        epoch: context.epoch,
        sender: context.sender.toBytes(),
        recipient: context.recipient.toBytes(),
      }),
      catch: () => new ValidationError({ code: 'invalid-operation' }),
    }),
    (value) =>
      Result.gen(function* () {
        yield* Bytes.genesisHash(value.genesis);
        yield* Bytes.epochNumber(value.epoch);
        yield* Bytes.deviceId(value.sender);
        yield* Bytes.deviceId(value.recipient);
        return yield* encodeCbor([value.genesis, value.epoch, value.sender, value.recipient]);
      })
  );
}

const info = () => new TextEncoder().encode('lody-e2ee/hpke-epoch/v2\0');
const error = (code: HpkePrimitiveError['code']) => new HpkePrimitiveError({ code });

function publicBytes(key: Bytes.EncryptionPublicKey) {
  return Result.flatMap(
    Result.try({ try: () => key.toBytes(), catch: () => error('invalid-input') }),
    (bytes) => Result.map(Bytes.encryptionPublicKey(bytes), (valid) => valid.toBytes())
  );
}

/** Base mode only (X-Wing 0x647A / HKDF-SHA256 / ChaCha20Poly1305). Does not sign,
 * check a ledger, publish or install a key. Every new seal requires 64 bytes of
 * host secure randomness; retries retain the exact payload. */
export function sealEpochKeyHpke(
  recipientKey: Bytes.EncryptionPublicKey,
  key: Bytes.EpochKey,
  context: EpochHpkeContext
): Effect.Effect<SealedEpochHpke, HpkePrimitiveError | ValidationError> {
  return Effect.suspend(() => {
    const validated = Result.gen(function* () {
      const aad = yield* epochHpkeAad(context);
      const recipient = yield* publicBytes(recipientKey);
      return { aad, recipient };
    });
    return Effect.flatMap(Effect.fromResult(validated), ({ aad, recipient }) =>
      Effect.uninterruptible(
        Effect.try({
          try: () => {
            const ekm = new Uint8Array(64);
            let plaintext: Uint8Array | undefined;
            try {
              try {
                plaintext = copyEpochKeyBytes(key);
                if (plaintext.byteLength !== 32) throw error('invalid-input');
              } catch {
                throw error('invalid-input');
              }
              try {
                globalThis.crypto.getRandomValues(ekm);
              } catch {
                throw error('random-unavailable');
              }
              if (!xwingHpkeWasmActive()) throw error('native-unavailable');
              const sealed = sealXWingHpkeBase(recipient, ekm, info(), aad, plaintext);
              if (
                !sealed ||
                sealed.enc.byteLength !== HPKE_ENC_BYTES ||
                sealed.ct.byteLength !== HPKE_CT_BYTES
              )
                throw error('seal-failed');
              return { enc: sealed.enc, ct: sealed.ct };
            } finally {
              plaintext?.fill(0);
              ekm.fill(0);
            }
          },
          catch: (cause) => (cause instanceof HpkePrimitiveError ? cause : error('seal-failed')),
        })
      )
    );
  });
}

/** Crypto only. Verify the outer signature, sender/recipient eligibility and key
 * commitment separately before installation or use. Successful Base decryption
 * does not authenticate a sender. The caller owns the device CryptoKeyPair's lifetime;
 * this operation neither generates, exports, stores nor retains its private handle. */
export function openEpochKeyHpke(
  pair: CryptoKeyPair,
  expectedRecipientKey: Bytes.EncryptionPublicKey,
  context: EpochHpkeContext,
  payload: SealedEpochHpke
): Effect.Effect<Bytes.EpochKey, HpkePrimitiveError | ValidationError> {
  return Effect.suspend(() => {
    const validated = Result.gen(function* () {
      const aad = yield* epochHpkeAad(context);
      const recipient = yield* publicBytes(expectedRecipientKey);
      if (
        !(payload?.enc instanceof Uint8Array) ||
        payload.enc.byteLength !== HPKE_ENC_BYTES ||
        !(payload?.ct instanceof Uint8Array) ||
        payload.ct.byteLength !== HPKE_CT_BYTES ||
        !pair?.publicKey ||
        !pair?.privateKey
      )
        return yield* Result.fail(error('invalid-input'));
      return {
        aad,
        recipient,
        enc: new Uint8Array(payload.enc),
        ct: new Uint8Array(payload.ct),
        keyPair: { publicKey: pair.publicKey, privateKey: pair.privateKey },
      };
    });
    return Effect.flatMap(Effect.fromResult(validated), ({ aad, recipient, enc, ct, keyPair }) =>
      Effect.uninterruptible(
        Effect.try({
          try: () => {
            let plaintext: Uint8Array | undefined;
            let lease: ReturnType<typeof borrowEncryptionSeed>;
            try {
              lease = borrowEncryptionSeed(keyPair);
              if (!lease) throw error('native-unavailable');
              const actual = lease.publicKey.toBytes();
              if (
                actual.byteLength !== Bytes.ENCRYPTION_PUBLIC_KEY_BYTES ||
                actual.some((byte, i) => byte !== recipient[i])
              )
                throw error('recipient-mismatch');
              if (!xwingHpkeWasmActive()) throw error('native-unavailable');
              const opened = openXWingHpkeBase(lease.seed, enc, info(), aad, ct);
              if (!opened || opened.byteLength !== 32) throw error('open-failed');
              plaintext = opened;
              const result = Bytes.epochKey(plaintext);
              if (Result.isFailure(result)) throw error('open-failed');
              return result.success;
            } finally {
              plaintext?.fill(0);
              lease?.release();
            }
          },
          catch: (cause) =>
            cause instanceof HpkePrimitiveError ? cause : error('native-unavailable'),
        })
      )
    );
  });
}
