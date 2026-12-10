import { machineSupportsE2eeRoostStreams, type MachineProtocolCapabilities } from '@lody/shared';
import i18next from 'i18next';
import { SessionInputNotSentError } from './session-accepted-inputs';

export function requireEncryptedRoostStreamsOwner(
  machine: { protocolCapabilities?: MachineProtocolCapabilities } | null | undefined
): void {
  if (!machineSupportsE2eeRoostStreams(machine)) {
    const message = 'Update Lody on the conversation machine to use encrypted Roost history.';
    throw new SessionInputNotSentError(
      i18next.t('sessions.encryptedRoostNeedsUpdate', message) || message
    );
  }
}
