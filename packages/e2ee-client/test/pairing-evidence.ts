import { Effect, Result } from 'effect';
import { Bytes, encodeCbor, prepareDeviceAdmission } from '@lody/e2ee-core/protocol';
import { testDevice } from '../../e2ee-core/test/ledger-devices';

/**
 * Real `possess/v3` evidence of synthetic test device `n` for a personal admission, so
 * an approver can read the key bundle a request row names. Genesis and membership are
 * fill bytes: tests that stub `sign` never verify the evidence against a ledger.
 */
export const pairingEvidence = (n: number, variant = 0): Uint8Array =>
  Effect.runSync(
    prepareDeviceAdmission({
      genesis: Result.getOrThrow(Bytes.genesisHash(new Uint8Array(32).fill(n))),
      // A different variant is new evidence for the same keys, as a new request makes.
      membershipId: Result.getOrThrow(
        Bytes.membershipId(new Uint8Array(16).fill((n + variant) & 0xff))
      ),
      kind: 'personal',
      signer: testDevice(n).ledgerSigner,
    })
  ).evidence;

/**
 * A record-shaped original `[body, signature]` for tests that stub signing: the
 * record hash covers the body only, so it needs this shape, never a valid signature.
 */
export const syntheticRecord = (n: number): Uint8Array =>
  Result.getOrThrow(encodeCbor([[n], new Uint8Array([n])]));
