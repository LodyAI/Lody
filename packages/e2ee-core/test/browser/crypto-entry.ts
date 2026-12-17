// Synthetic acceptance fixture: the same public entries a browser host consumes.
import { Effect, Result } from 'effect';
import { importBrowserDevice } from '@lody/e2ee-core/adapters/browser-crypto';
import * as Public from '@lody/e2ee-core/protocol';
import { copyEpochKeyBytes } from '../../src/internal/foundation/epoch-key';
import vector from '../hpke-vector.json';

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, (byte) => parseInt(byte, 16));
const hex = (value: Uint8Array) =>
  Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
const ok = <A, E>(value: Result.Result<A, E>) => Result.getOrThrow(value);

export async function runBrowserCrypto() {
  const v = vector.epoch;
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const d = yield* importBrowserDevice({
          signingPrivate: bytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'),
          encryptionPrivate: bytes(v.skR),
        });
        const context: Public.EpochHpkeContext = {
          genesis: ok(Public.Bytes.genesisHash(bytes(v.genesis))),
          epoch: ok(Public.Bytes.epochNumber(v.epoch)),
          sender: ok(Public.Bytes.deviceId(bytes(v.sender))),
          recipient: ok(Public.Bytes.deviceId(bytes(v.recipient))),
        };
        const opened = yield* Public.openEpochKeyHpke(d.encryption, d.enc, context, {
          enc: bytes(v.enc),
          ct: bytes(v.ct),
        });
        const sealed = yield* Public.sealEpochKeyHpke(d.enc, opened, context);
        const roundtrip = yield* Public.openEpochKeyHpke(d.encryption, d.enc, context, sealed);
        const wrong = yield* Effect.result(
          Public.openEpochKeyHpke(
            d.encryption,
            d.enc,
            { ...context, sender: context.recipient },
            sealed
          )
        );
        return {
          xwingWasm: Public.xwingHpkeWasmActive(),
          wasmCryptoAvailable: Public.isWebAssemblyCryptoAvailable(),
          publicKeyValid: Result.isSuccess(Public.Bytes.signingPublicKey(d.publicKey.toBytes())),
          original: hex(copyEpochKeyBytes(opened)),
          roundtrip: hex(copyEpochKeyBytes(roundtrip)),
          wrongAadRejected: Result.isFailure(wrong),
        };
      })
    )
  );
}

export async function runBrowserCryptoWithoutWasm() {
  const v = vector.epoch;
  const pubKey = bytes('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const importError = await Effect.runPromise(
    Effect.scoped(
      Effect.flip(
        importBrowserDevice({
          signingPrivate: bytes('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'),
          encryptionPrivate: bytes(v.skR),
        })
      )
    )
  );
  const context: Public.EpochHpkeContext = {
    genesis: ok(Public.Bytes.genesisHash(bytes(v.genesis))),
    epoch: ok(Public.Bytes.epochNumber(v.epoch)),
    sender: ok(Public.Bytes.deviceId(bytes(v.sender))),
    recipient: ok(Public.Bytes.deviceId(bytes(v.recipient))),
  };
  const sealError = await Effect.runPromise(
    Effect.flip(
      Public.sealEpochKeyHpke(
        ok(Public.Bytes.encryptionPublicKey(bytes(v.pkR))),
        ok(Public.Bytes.epochKey(bytes(v.pt))),
        context
      )
    )
  );
  return {
    xwingWasm: Public.xwingHpkeWasmActive(),
    wasmCryptoAvailable: Public.isWebAssemblyCryptoAvailable(),
    importErrorCode: importError.code,
    sealErrorCode: sealError.code,
    publicKeyValid: Result.isSuccess(Public.Bytes.signingPublicKey(pubKey)),
  };
}
