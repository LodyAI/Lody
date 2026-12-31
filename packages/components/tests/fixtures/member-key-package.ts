import { Effect, Result } from 'effect';
import { encodeMemberKeyPackage } from '@lody/e2ee-client/member';
import {
  Bytes,
  deriveDeviceKeySet,
  makeDeviceKeySigner,
  prepareMemberJoin,
} from '@lody/e2ee-core/protocol';
import vector from '../../../e2ee-core/test/ledger-v2-vector.json';

const joining = vector.possessions.find(({ kind }) => kind === 'member-join')!;

/** What a joining device submits. */
export const keyPackage = {
  keyPackageHex: JSON.stringify({
    version: 2,
    evidenceHex: joining.evidenceHex,
    credentialHash: 'cc'.repeat(32),
    bindingSignature: 'dd'.repeat(96),
  }),
};

/** The package of some other device, whose keys come from `seed`. */
export const otherKeyPackage = (seed: number) => {
  const fill = (length: number, value = seed) => new Uint8Array(length).fill(value);
  const signatureSeed = fill(32);
  const { bundle } = Result.getOrThrow(
    deriveDeviceKeySet({
      signatureSeed,
      encryptionSeed: fill(32, seed + 1),
      transportSeed: fill(32, seed + 2),
    })
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const signer = yield* makeDeviceKeySigner({
          signatureSeed,
          encryptionPublicKey: bundle.encryptionPublicKey,
          transportPublicKey: bundle.transportPublicKey,
        });
        const { evidence } = yield* prepareMemberJoin({
          genesis: Result.getOrThrow(Bytes.genesisHash(fill(32))),
          requestId: Result.getOrThrow(Bytes.requestId(fill(16))),
          userId: Result.getOrThrow(Bytes.userId(fill(32))),
          expiresAt: 2_000_000_000_000,
          signer,
        });
        return encodeMemberKeyPackage({
          evidence,
          credentialHash: 'cc'.repeat(32),
          bindingSignature: fill(96),
        });
      })
    )
  );
};
