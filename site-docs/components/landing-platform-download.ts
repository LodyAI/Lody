/**
 * Shared platform detection + download targets for landing hero and closing CTA.
 * Matches site-docs download page (mac/win/linux/ios/android).
 */

import {
  ANDROID_APK_FALLBACK_URL,
  APP_STORE_CN_URL,
  APP_STORE_URL,
  DOWNLOAD_BASE,
  GOOGLE_PLAY_URL,
  resolvePrimaryDownloadAction,
  type PlatformDownloadLabels,
  type PlatformKey,
  type PrimaryDownloadAction,
} from '../lib/stable-downloads';

export {
  APP_STORE_CN_URL,
  APP_STORE_URL,
  DOWNLOAD_BASE,
  GOOGLE_PLAY_URL,
  resolvePrimaryDownloadAction,
  type PlatformDownloadLabels,
  type PlatformKey,
  type PrimaryDownloadAction,
};

export const ANDROID_APK = ANDROID_APK_FALLBACK_URL;

export function detectPlatform(userAgent: string, platform?: string): PlatformKey {
  if (/Android/u.test(userAgent)) return 'android';
  if (/iPhone|iPad|iPod/u.test(userAgent)) return 'ios';
  if (/Windows/u.test(userAgent)) return 'win';
  if (/Linux/u.test(userAgent) && !/Android/u.test(userAgent)) return 'linux';
  if (/Mac|Macintosh/u.test(userAgent) || platform === 'MacIntel' || platform === 'MacPPC') {
    // Browsers report MacIntel on every Mac; Apple silicon is the only macOS build.
    return 'mac-arm';
  }
  return 'browser';
}
