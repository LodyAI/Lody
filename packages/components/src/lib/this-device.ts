import { isMacOSElectronRenderer } from './electron';

/** What people call the device in front of them: "computer" or "phone" where its system is
 * unknown. */
type ThisDevice = 'mac' | 'iphone' | 'computer' | 'phone';

export function thisDevice(handheld: boolean): ThisDevice {
  if (handheld) return /iPhone/.test(navigator.userAgent) ? 'iphone' : 'phone';
  return isMacOSElectronRenderer() ? 'mac' : 'computer';
}
