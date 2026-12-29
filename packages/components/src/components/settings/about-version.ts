import { collectClientBuildInfo } from '@/lib/client-build-info';

function readDesktopPlatformInfo():
  | { electronVersion?: string; chromiumVersion?: string }
  | undefined {
  return typeof window !== 'undefined' ? window.__LODY_PLATFORM__ : undefined;
}

/**
 * Picks the Lody application version to display in About.
 *
 * In unpackaged Electron dev/OSS runs, `app.getVersion()` returns Electron's
 * own runtime version (matching `window.__LODY_PLATFORM__.electronVersion`,
 * e.g. `44.12.1`) rather than `package.json`'s Lody version. When the updater
 * echoes the Electron runtime version, prefer the build-time Lody app version
 * so the headline never leaks the Electron runtime number.
 */
export function resolveAboutDisplayVersion({
  updaterVersion,
  appVersion = collectClientBuildInfo().appVersion,
  electronVersion = readDesktopPlatformInfo()?.electronVersion,
}: {
  updaterVersion?: string | null;
  appVersion?: string | null;
  electronVersion?: string | null;
} = {}): string | null {
  const normalizedUpdater = updaterVersion?.trim() || null;
  const normalizedApp = appVersion?.trim() || null;
  const normalizedElectron = electronVersion?.trim() || null;
  if (normalizedUpdater && normalizedUpdater !== normalizedElectron) {
    return normalizedUpdater;
  }
  return normalizedApp;
}

/** Formats Electron and Chromium runtime versions for Developer mode diagnostics. */
export function formatRuntimeDiagnostics(
  {
    electronVersion,
    chromiumVersion,
  }: {
    electronVersion?: string | null;
    chromiumVersion?: string | null;
  } = readDesktopPlatformInfo() ?? {}
): string | null {
  const normalizedElectron = electronVersion?.trim() || null;
  const normalizedChromium = chromiumVersion?.trim() || null;
  const parts = [
    normalizedElectron ? `Electron ${normalizedElectron}` : null,
    normalizedChromium ? `Chromium ${normalizedChromium}` : null,
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(' · ') : null;
}
