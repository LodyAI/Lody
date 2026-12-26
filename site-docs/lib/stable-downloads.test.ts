import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANDROID_APK_FALLBACK_URL,
  APP_STORE_URL,
  DOWNLOAD_BASE,
  MOBILE_ANDROID_DOWNLOAD_BASE,
  createStableAndroidReleaseCache,
  createStableDesktopReleaseCache,
  parseStableAndroidDownloadUrl,
  parseStableDesktopRelease,
  resolvePrimaryDownloadAction,
  resolveSecondaryMacIntelHref,
  resolveStableDesktopDownloadUrl,
  resolveStableLinuxX64AppImageAlias,
  resolveStableLinuxX64DebAlias,
} from './stable-downloads.ts';

const labels = {
  macArm: 'Download for Mac',
  macIntel: 'Intel Mac',
  win: 'Download for Windows',
  linux: 'Download for Linux',
  ios: 'Download for iOS',
  android: 'Download Android APK',
};

const allPlatforms = { label: 'Download', href: '/download' };

const desktopDownloads = {
  'Lody-latest-arm64.dmg': 'Lody-0.124.0-arm64.dmg',
  'Lody-latest-x64.dmg': 'Lody-0.124.0-x64.dmg',
  'Lody-latest-x64-setup.exe': 'Lody-0.124.0-x64-setup.exe',
  'Lody-latest-x86_64.AppImage': 'Lody-0.124.0-x86_64.AppImage',
  'Lody-latest-amd64.deb': 'Lody-0.124.0-amd64.deb',
  'Lody-latest-arm64.deb': 'Lody-0.124.0-arm64.deb',
};

const androidVersionedUrl = `${MOBILE_ANDROID_DOWNLOAD_BASE}/lody-android-v0.124.0+220066996.apk`;

void test('landing primary and secondary actions resolve to version-pinned immutable URLs when release metadata is loaded', () => {
  assert.equal(
    resolvePrimaryDownloadAction({
      platform: 'mac-arm',
      labels,
      allPlatforms,
      desktopDownloads,
    }).href,
    `${DOWNLOAD_BASE}/Lody-0.124.0-arm64.dmg`
  );
  assert.equal(
    resolveSecondaryMacIntelHref(desktopDownloads),
    `${DOWNLOAD_BASE}/Lody-0.124.0-x64.dmg`
  );
  assert.equal(
    resolvePrimaryDownloadAction({
      platform: 'mac-intel',
      labels,
      allPlatforms,
      desktopDownloads,
    }).href,
    `${DOWNLOAD_BASE}/Lody-0.124.0-x64.dmg`
  );
  assert.equal(
    resolvePrimaryDownloadAction({
      platform: 'win',
      labels,
      allPlatforms,
      desktopDownloads,
    }).href,
    `${DOWNLOAD_BASE}/Lody-0.124.0-x64-setup.exe`
  );
  assert.equal(
    resolvePrimaryDownloadAction({
      platform: 'linux',
      labels,
      allPlatforms,
      desktopDownloads,
    }).href,
    `${DOWNLOAD_BASE}/Lody-0.124.0-x86_64.AppImage`
  );
  assert.equal(
    resolvePrimaryDownloadAction({
      platform: 'linux',
      labels,
      allPlatforms,
      desktopDownloads: {
        'Lody-latest-x64.AppImage': 'Lody-0.125.0-x64.AppImage',
      },
    }).href,
    `${DOWNLOAD_BASE}/Lody-0.125.0-x64.AppImage`
  );
  assert.equal(
    resolvePrimaryDownloadAction({
      platform: 'android',
      labels,
      allPlatforms,
      androidDownloadUrl: androidVersionedUrl,
    }).href,
    androidVersionedUrl
  );
  assert.equal(
    resolvePrimaryDownloadAction({
      platform: 'ios',
      labels,
      allPlatforms,
    }).href,
    APP_STORE_URL
  );
});

void test('landing and desktop resolvers fall back to stable latest aliases before metadata loads or when offline', () => {
  assert.equal(
    resolvePrimaryDownloadAction({ platform: null, labels, allPlatforms }).href,
    '/download'
  );
  assert.equal(
    resolvePrimaryDownloadAction({ platform: 'mac-arm', labels, allPlatforms }).href,
    `${DOWNLOAD_BASE}/Lody-latest-arm64.dmg`
  );
  assert.equal(resolveSecondaryMacIntelHref(), `${DOWNLOAD_BASE}/Lody-latest-x64.dmg`);
  assert.equal(
    resolvePrimaryDownloadAction({ platform: 'win', labels, allPlatforms }).href,
    `${DOWNLOAD_BASE}/Lody-latest-x64-setup.exe`
  );
  assert.equal(
    resolvePrimaryDownloadAction({ platform: 'linux', labels, allPlatforms }).href,
    `${DOWNLOAD_BASE}/Lody-latest-x86_64.AppImage`
  );
  assert.equal(
    resolvePrimaryDownloadAction({ platform: 'android', labels, allPlatforms }).href,
    ANDROID_APK_FALLBACK_URL
  );
  assert.equal(resolveStableLinuxX64AppImageAlias({}), 'Lody-latest-x86_64.AppImage');
  assert.equal(resolveStableLinuxX64DebAlias({}), 'Lody-latest-amd64.deb');
});

void test('stable desktop and Android parsers reject traversal, query strings, and off-origin URLs', () => {
  const parsedDesktop = parseStableDesktopRelease({
    version: '0.124.0',
    releaseDate: '2026-12-22',
    downloads: {
      'Lody-latest-arm64.dmg': 'Lody-0.124.0-arm64.dmg',
      'Lody-latest-x64.dmg': '../evil.dmg',
      'Lody-latest-x64-setup.exe': 'https://evil.example/setup.exe',
      'Lody-latest-amd64.deb': 'nested/Lody-0.124.0-amd64.deb',
    },
  });
  assert.deepEqual(parsedDesktop.downloads, {
    'Lody-latest-arm64.dmg': 'Lody-0.124.0-arm64.dmg',
  });
  assert.equal(
    resolveStableDesktopDownloadUrl('Lody-latest-x64.dmg', {
      'Lody-latest-x64.dmg': '../evil.dmg',
    }),
    `${DOWNLOAD_BASE}/Lody-latest-x64.dmg`
  );

  assert.equal(
    parseStableAndroidDownloadUrl({
      versionDownloadUrl: androidVersionedUrl,
      downloadUrl: ANDROID_APK_FALLBACK_URL,
    }),
    androidVersionedUrl
  );
  assert.equal(
    parseStableAndroidDownloadUrl({
      versionDownloadUrl: 'https://evil.example/mobile/production/app.apk',
      downloadUrl: ANDROID_APK_FALLBACK_URL,
    }),
    ANDROID_APK_FALLBACK_URL
  );
  for (const invalidUrl of [
    'http://updates.lody.ai/mobile/production/lody-android-v0.124.0.apk',
    'https://updates.lody.ai/mobile/production/../escape.apk',
    'https://updates.lody.ai/production/Lody-0.124.0-arm64.dmg',
    `${androidVersionedUrl}?token=1`,
    `${androidVersionedUrl}#frag`,
  ]) {
    assert.equal(
      parseStableAndroidDownloadUrl({ versionDownloadUrl: invalidUrl, downloadUrl: invalidUrl }),
      null
    );
  }
});

void test('stable manifest caches deduplicate concurrent fetches, respect TTL, and recover after failures', async () => {
  let clock = 1_000;
  let desktopFetches = 0;
  let releaseFetchResolve: ((response: Response) => void) | undefined;

  const desktopCache = createStableDesktopReleaseCache(
    { downloads: { 'Lody-latest-arm64.dmg': 'Lody-latest-arm64.dmg' } },
    {
      ttlMs: 60_000,
      now: () => clock,
      fetchImpl: () => {
        desktopFetches += 1;
        if (desktopFetches === 1) {
          return new Promise<Response>((resolve) => {
            releaseFetchResolve = resolve;
          });
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              version: '0.125.0',
              releaseDate: '2026-12-25',
              downloads: { 'Lody-latest-arm64.dmg': 'Lody-0.125.0-arm64.dmg' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        );
      },
    }
  );

  const first = desktopCache.refresh();
  const second = desktopCache.refresh();
  assert.equal(desktopFetches, 1);

  releaseFetchResolve!(
    new Response(
      JSON.stringify({
        version: '0.124.0',
        releaseDate: '2026-12-22',
        downloads: desktopDownloads,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  );
  const [resolvedFirst, resolvedSecond] = await Promise.all([first, second]);
  assert.equal(resolvedFirst.version, '0.124.0');
  assert.equal(resolvedSecond.downloads?.['Lody-latest-arm64.dmg'], 'Lody-0.124.0-arm64.dmg');

  // Within TTL, cached metadata is returned without hitting fetch again.
  clock += 30_000;
  const cached = await desktopCache.refresh();
  assert.equal(desktopFetches, 1);
  assert.equal(cached.version, '0.124.0');

  // After TTL expires, refresh fetches the newer version.
  clock += 30_000;
  const refreshed = await desktopCache.refresh();
  assert.equal(desktopFetches, 2);
  assert.equal(refreshed.version, '0.125.0');

  // Failed Android fetch keeps fallback and retries on the next refresh instead of caching failure.
  let androidFetches = 0;
  const androidCache = createStableAndroidReleaseCache({
    ttlMs: 60_000,
    now: () => clock,
    fetchImpl: () => {
      androidFetches += 1;
      if (androidFetches === 1) {
        return Promise.resolve(new Response('upstream error', { status: 503 }));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            downloadUrl: ANDROID_APK_FALLBACK_URL,
            versionDownloadUrl: androidVersionedUrl,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );
    },
  });

  assert.equal(await androidCache.refresh(), ANDROID_APK_FALLBACK_URL);
  assert.equal(androidCache.read(), ANDROID_APK_FALLBACK_URL);
  assert.equal(await androidCache.refresh(), androidVersionedUrl);
  assert.equal(androidCache.read(), androidVersionedUrl);
  assert.equal(androidFetches, 2);
});
