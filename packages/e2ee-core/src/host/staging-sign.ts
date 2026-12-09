import { Effect } from 'effect';
import { keyId } from '../internal/foundation/identifiers';
import type { DeviceKeySigner } from '../internal/crypto/device-signer';
import { ValidationError } from '../internal/foundation/errors';
import {
  STAGING_REQUEST_DOMAIN,
  epochStagingRequestEncoding,
  type EpochStagingRequest,
} from './staging-core';
import type { EpochStagingRequestProofDto } from './staging-schemas';

/**
 * Sign a staging request with the device's P-384 key; the proof names the
 * signer by deviceId. Fails `invalid-operation` on a malformed request.
 *
 * @category Staging wire contract
 */
export const signEpochStagingRequest = (signer: DeviceKeySigner, request: EpochStagingRequest) =>
  Effect.gen(function* () {
    const encoding = yield* Effect.try({
      try: () => epochStagingRequestEncoding(request),
      catch: () => new ValidationError({ code: 'invalid-operation' }),
    });
    const signature = yield* signer.signDevice(STAGING_REQUEST_DOMAIN, encoding);
    return {
      signer: keyId(signer.deviceId),
      signature: keyId(signature),
    } satisfies EpochStagingRequestProofDto;
  });
