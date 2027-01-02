import { isMacOSElectronRenderer } from './electron';

/** What people call the device in front of them: "computer" or "device" where its system is
 * unknown, as a handheld can be a tablet. */
type ThisDevice = 'mac' | 'iphone' | 'computer' | 'device';

export function thisDevice(handheld: boolean): ThisDevice {
  if (handheld) return /iPhone/.test(navigator.userAgent) ? 'iphone' : 'device';
  return isMacOSElectronRenderer() ? 'mac' : 'computer';
}
