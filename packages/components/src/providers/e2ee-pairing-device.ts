import { checkIsHandheldScanner } from '@/hooks/use-mobile';
import { isIOSRuntimeEnvironment, isNativeAppShell } from '@/lib/native-platform';

export type PairingDeviceEnvironment = {
  readonly electron: boolean;
  readonly nativeShell: boolean;
  readonly ios: boolean;
  /** It scans the code another device shows, so that one has to know. */
  readonly handheld: boolean;
};

/** The requester's own, unverified label an approving device shows for this device. */
export function pairingDeviceName(environment: PairingDeviceEnvironment): string {
  if (environment.electron) return 'Lody desktop';
  if (environment.nativeShell) return environment.ios ? 'Lody iOS' : 'Lody Android';
  return environment.handheld ? 'Lody mobile web' : 'Lody Web';
}

export const currentPairingDeviceName = (electron: boolean) =>
  pairingDeviceName({
    electron,
    nativeShell: isNativeAppShell(),
    ios: isIOSRuntimeEnvironment(),
    handheld: checkIsHandheldScanner(),
  });
