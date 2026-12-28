// Use the same pairing and custody implementation as "machine pair", without
// starting a detached daemon. The test owns its lifetime via startDaemon.
import {
  createCloudE2eePort,
  createCloudRemoteMachinePairingClaim,
} from '../../cli/src/lib/cloud-cli-port';
import {
  decodeRemoteMachineOffer,
  pairRemoteMachineLegacy,
} from '../../cli/src/lib/e2ee/remote-pairing';
import { getOrCreateMachineId } from '../../cli/src/lib/machine-identity';
import { getLogger } from '../../cli/src/utils/logger';

export async function pair(encodedOffer: string, signal: AbortSignal) {
  const logger = getLogger('mobile-roost-pair');
  const offer = await decodeRemoteMachineOffer(encodedOffer);
  const result = await pairRemoteMachineLegacy({
    encodedOffer,
    machineId: getOrCreateMachineId(),
    cloud: createCloudE2eePort({
      authBaseUrl: offer.deploymentUrl,
      authSiteUrl: offer.ingressUrl,
      logger,
    }),
    signal,
    claim: createCloudRemoteMachinePairingClaim({ ingressUrl: offer.ingressUrl, logger }),
    show: () => {},
  });
  return { reference: result.reference, workspaceId: offer.workspaceId };
}
