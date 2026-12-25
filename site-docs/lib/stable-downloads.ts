/**
 * Shared Stable release metadata resolution and short-lived client cache for
 * desktop installers and Android APK downloads.
 *
 * SSR and offline renders keep the stable alias URLs (`Lody-latest-*` /
 * `lody-android-latest.apk`) so static HTML never pins users to an old release;
 * once hydrated, the browser refreshes `version.json` so download links target
 * version-pinned immutable objects on CDN edge caches.
 */

export const DOWNLOAD_BASE = 'https://updates.lody.ai/production';
export const MOBILE_ANDROID_DOWNLOAD_BASE = 'https://updates.lody.ai/mobile/production';
export const ANDROID_APK_FALLBACK_URL = `${MOBILE_ANDROID_DOWNLOAD_BASE}/lody-android-latest.apk`;

/** Public App Store listing (iPhone / iPad). */
export const APP_STORE_URL =
  'https://apps.apple.com/us/app/lody-run-code-agent-anywhere/id6761373528';
export const APP_STORE_CN_URL = 'https://apps.apple.com/cn/app/lody/id6761373528';
export const GOOGLE_PLAY_URL = 'https://play.google.com/store/apps/details?id=ai.lody.android';

export type PlatformKey = 'mac-arm' | 'mac-intel' | 'win' | 'linux' | 'ios' | 'android' | 'browser';

export type PlatformDownloadLabels = {
  macArm: string;
  macIntel: string;
  win: string;
  linux: string;
  ios: string;
  android: string;
};

export type PrimaryDownloadAction = {
  key: PlatformKey;
  label: string;
  href: string;
  external?: boolean;
  download?: boolean;
};

export type StableDesktopRelease = {
  version?: string;
  releaseDate?: string;
  // Maps each stable "Lody-latest-*" alias filename to its version-pinned
  // immutable object (e.g. "Lody-latest-arm64.dmg" -> "Lody-0.124.0-arm64.dmg").
  downloads?: Record<string, string>;
};

export type ManifestCache<T> = {
  read: () => T;
  refresh: () => Promise<T>;
};

export type ManifestCacheOptions = {
  ttlMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

const SAFE_FILENAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u;
const DEFAULT_MANIFEST_TTL_MS = 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBaseUrl(base: string): string {
  return base.trim().replace(/\/+$/u, '');
}

function isSafeFilename(value: string): boolean {
  return SAFE_FILENAME_PATTERN.test(value) && !value.includes('..');
}

function parseDownloadsMap(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const map: Record<string, string> = {};
  for (const [key, mapped] of Object.entries(value)) {
    if (typeof mapped === 'string' && isSafeFilename(key) && isSafeFilename(mapped)) {
      map[key] = mapped;
    }
  }
  return map;
}

export function parseStableDesktopRelease(value: unknown): StableDesktopRelease {
  if (!isRecord(value)) return {};
  return {
    version: typeof value.version === 'string' ? value.version : undefined,
    releaseDate: typeof value.releaseDate === 'string' ? value.releaseDate : undefined,
    downloads: parseDownloadsMap(value.downloads),
  };
}

function isSafeDownloadUrlUnderBase(candidate: string, base: string): boolean {
  try {
    const baseUrl = new URL(`${normalizeBaseUrl(base)}/`);
    const url = new URL(candidate);
    if (
      url.protocol !== 'https:' ||
      url.origin !== baseUrl.origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return false;
    }
    if (!url.pathname.startsWith(baseUrl.pathname)) return false;
    const relative = url.pathname.slice(baseUrl.pathname.length);
    return isSafeFilename(relative);
  } catch {
    return false;
  }
}

export function parseStableAndroidDownloadUrl(
  value: unknown,
  base: string = MOBILE_ANDROID_DOWNLOAD_BASE
): string | null {
  if (!isRecord(value)) return null;
  const candidates = [value.versionDownloadUrl, value.downloadUrl];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed && isSafeDownloadUrlUnderBase(trimmed, base)) {
      return trimmed;
    }
  }
  return null;
}

export function resolveStableDesktopDownloadUrl(
  aliasFile: string,
  downloads?: Record<string, string>,
  base: string = DOWNLOAD_BASE
): string {
  const mapped = downloads?.[aliasFile];
  const file = mapped && isSafeFilename(mapped) ? mapped : aliasFile;
  return `${normalizeBaseUrl(base)}/${encodeURIComponent(file)}`;
}

export function resolveStableLinuxX64AppImageAlias(
  downloads?: Record<string, string>
): 'Lody-latest-x64.AppImage' | 'Lody-latest-x86_64.AppImage' {
  return downloads?.['Lody-latest-x64.AppImage']
    ? 'Lody-latest-x64.AppImage'
    : 'Lody-latest-x86_64.AppImage';
}

export function resolveStableLinuxX64DebAlias(
  downloads?: Record<string, string>
): 'Lody-latest-x64.deb' | 'Lody-latest-amd64.deb' {
  return downloads?.['Lody-latest-x64.deb'] ? 'Lody-latest-x64.deb' : 'Lody-latest-amd64.deb';
}

export function resolveSecondaryMacIntelHref(desktopDownloads?: Record<string, string>): string {
  return resolveStableDesktopDownloadUrl('Lody-latest-x64.dmg', desktopDownloads);
}

export function resolvePrimaryDownloadAction(input: {
  platform: PlatformKey | null;
  labels: PlatformDownloadLabels;
  allPlatforms: { label: string; href: string };
  desktopDownloads?: Record<string, string>;
  androidDownloadUrl?: string;
}): PrimaryDownloadAction {
  const key = input.platform ?? 'browser';
  switch (key) {
    case 'mac-arm':
      return {
        key,
        label: input.labels.macArm,
        href: resolveStableDesktopDownloadUrl('Lody-latest-arm64.dmg', input.desktopDownloads),
        download: true,
      };
    case 'mac-intel':
      return {
        key,
        label: input.labels.macIntel,
        href: resolveStableDesktopDownloadUrl('Lody-latest-x64.dmg', input.desktopDownloads),
        download: true,
      };
    case 'win':
      return {
        key,
        label: input.labels.win,
        href: resolveStableDesktopDownloadUrl('Lody-latest-x64-setup.exe', input.desktopDownloads),
        download: true,
      };
    case 'linux':
      return {
        key,
        label: input.labels.linux,
        href: resolveStableDesktopDownloadUrl(
          resolveStableLinuxX64AppImageAlias(input.desktopDownloads),
          input.desktopDownloads
        ),
        download: true,
      };
    case 'ios':
      return {
        key,
        label: input.labels.ios,
        href: APP_STORE_URL,
        external: true,
      };
    case 'android':
      return {
        key,
        label: input.labels.android,
        href: input.androidDownloadUrl ?? ANDROID_APK_FALLBACK_URL,
        download: true,
      };
    default:
      return {
        key: 'browser',
        label: input.allPlatforms.label,
        href: input.allPlatforms.href,
      };
  }
}

// Reuse in-flight reads and recent results across route changes and components.
// A failed refresh keeps the last usable release and retries on the next visit.
export function createManifestCache<T>(
  url: string,
  parse: (value: unknown) => T,
  initial: T,
  options: ManifestCacheOptions = {}
): ManifestCache<T> {
  const ttlMs = options.ttlMs ?? DEFAULT_MANIFEST_TTL_MS;
  const now = options.now ?? Date.now;
  let current = initial;
  let updatedAt: number | undefined;
  let pending: Promise<T> | undefined;

  return {
    read: () => current,
    refresh() {
      if (updatedAt !== undefined && now() - updatedAt < ttlMs) {
        return Promise.resolve(current);
      }
      const fetchFn = options.fetchImpl ?? globalThis.fetch;
      if (typeof fetchFn !== 'function') {
        return Promise.resolve(current);
      }
      pending ??= fetchFn(url)
        .then(async (response) => {
          if (!response.ok) return current;
          const next = parse(await response.json());
          current = next;
          updatedAt = now();
          return current;
        })
        .catch(() => current)
        .finally(() => {
          pending = undefined;
        });
      return pending;
    },
  };
}

export function createStableDesktopReleaseCache(
  initial: StableDesktopRelease = {},
  options: ManifestCacheOptions & { base?: string } = {}
): ManifestCache<StableDesktopRelease> {
  const base = normalizeBaseUrl(options.base ?? DOWNLOAD_BASE);
  return createManifestCache<StableDesktopRelease>(
    `${base}/version.json`,
    (value) => {
      const data = parseStableDesktopRelease(value);
      if (!data.version || !data.releaseDate) {
        throw new Error('Missing release information');
      }
      return data;
    },
    initial,
    options
  );
}

export function createStableAndroidReleaseCache(
  options: ManifestCacheOptions & { base?: string } = {}
): ManifestCache<string> {
  const base = normalizeBaseUrl(options.base ?? MOBILE_ANDROID_DOWNLOAD_BASE);
  const fallback = `${base}/lody-android-latest.apk`;
  return createManifestCache<string>(
    `${base}/version.json`,
    (value) => {
      const resolved = parseStableAndroidDownloadUrl(value, base);
      if (!resolved) {
        throw new Error('Missing Android release download URL');
      }
      return resolved;
    },
    fallback,
    options
  );
}

// Vite statically replaces `import.meta.env.LODY_STABLE_RELEASE` at build time.
// Guard `import.meta.env` so plain Node test runs can import this module directly.
const initialStableDesktopRelease = parseStableDesktopRelease(
  typeof import.meta.env === 'object' && import.meta.env !== null
    ? import.meta.env.LODY_STABLE_RELEASE
    : undefined
);

export const stableDesktopRelease = createStableDesktopReleaseCache(initialStableDesktopRelease);
export const stableAndroidRelease = createStableAndroidReleaseCache();
