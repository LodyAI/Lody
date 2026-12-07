import { Result } from 'effect';
import * as Bytes from '../foundation/bytes';
import { encodeCbor } from '../foundation/cbor';
import { ValidationError } from '../foundation/errors';

/** Size in bytes of an X-Wing HPKE encapsulated key (`enc`). */
export const HPKE_ENC_BYTES = 1120;
/** Size in bytes of an encrypted 32-byte epoch key (`ct` + 16-byte tag). */
export const HPKE_CT_BYTES = 48;

/** Independently trusted caller context; never derive it from an envelope or URL. */
export interface EpochHpkeContext {
  readonly genesis: Bytes.GenesisHash;
  readonly epoch: Bytes.EpochNumber;
  /** Sending device's deviceId (formats-v1 §13). */
  readonly sender: Bytes.DeviceId;
  /** Receiving device's deviceId. */
  readonly recipient: Bytes.DeviceId;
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
