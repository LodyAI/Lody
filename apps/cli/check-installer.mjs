import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const installerPlatforms = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-x64',
  'win32-arm64',
  'win32-x64',
];

/** The Rust daemon is built for the four native platforms and published on nightly only. */
export const rustInstallerPlatforms = installerPlatforms.filter((platform) =>
  /^(darwin|linux)-/.test(platform)
);

/** New connection UI may ship only after its public installation path works. */
export async function checkSourceDaemonInstaller({
  sourceRoot,
  channel,
  runtime = 'node',
  expectedVersion,
  baseUrl,
  fetchImpl = fetch,
  maxAttempts = 4,
  retryDelayMs = 1500,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (!['stable', 'next', 'nightly'].includes(channel))
    throw new Error('Invalid installer channel');
  if (!['node', 'rust'].includes(runtime)) throw new Error('Invalid installer runtime');
  if (runtime === 'rust' && channel !== 'nightly')
    throw new Error('The Rust daemon is published on nightly only');
  if (!fs.existsSync(path.join(sourceRoot, 'packages/components/src/lib/daemon-installation.ts')))
    return { status: 'legacy' };
  const origin =
    baseUrl ??
    (
      await import(
        pathToFileURL(path.join(sourceRoot, 'packages/platform/src/runtime-artifacts.ts')).href
      )
    ).DEFAULT_RUNTIME_ARTIFACTS_BASE_URL;
  const rust = runtime === 'rust';
  const distribution = rust
    ? 'lody-rs-daemon'
    : channel === 'next'
      ? 'lody-cloud-next-daemon'
      : 'lody-cloud-daemon';
  const artifact = rust ? 'lody.gz' : 'daemon.gz';
  const get = async (pathname, method = 'GET') => {
    const attempts = Math.max(1, maxAttempts);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let response;
      try {
        response = await fetchImpl(new URL(pathname, origin), {
          method,
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
          cache: 'no-store',
        });
      } catch (error) {
        if (attempt === attempts) throw error;
        await sleepImpl(retryDelayMs * attempt);
        continue;
      }
      if (response.status === 200) return response;
      const transient = response.status === 429 || response.status >= 500;
      if (!transient || attempt === attempts)
        throw new Error(`Installer not ready: ${pathname} (${response.status})`);
      await sleepImpl(retryDelayMs * attempt);
    }
    throw new Error(`Installer not ready: ${pathname}`);
  };
  await Promise.all(
    ['/install.sh', '/install.ps1'].map(async (pathname) => {
      const response = await get(pathname, 'HEAD');
      if (!response.headers.get('content-type')?.startsWith('text/plain'))
        throw new Error('Installer script is not served as text');
    })
  );
  await Promise.all(
    (rust ? rustInstallerPlatforms : installerPlatforms).map(async (platform) => {
      const response = await get(
        `/api/install/daemon/${channel}/${platform}${rust ? '?runtime=rust' : ''}`
      );
      const body = await response.text();
      if (body.length > 131072) throw new Error('Oversized installer metadata');
      const fields = body.replace(/\n$/, '').split('\n');
      const [
        format,
        product,
        selectedDistribution,
        version,
        selectedChannel,
        selectedPlatform,
        filename,
        archiveHash,
        archiveSize,
        rawHash,
        rawSize,
      ] = fields;
      if (
        fields.length !== 11 ||
        format !== 'LODY-DAEMON-INSTALL-1' ||
        product !== 'lody-cloud' ||
        selectedDistribution !== distribution ||
        selectedChannel !== channel ||
        selectedPlatform !== platform ||
        filename !== artifact ||
        !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) ||
        (expectedVersion && version !== expectedVersion)
      )
        throw new Error(`Installer release identity mismatch: ${platform}`);
      if (
        ![archiveHash, rawHash].every((value) => /^[a-f0-9]{64}$/.test(value)) ||
        ![archiveSize, rawSize].every(
          (value) => /^[1-9][0-9]*$/.test(value) && Number(value) <= 1073741824
        )
      )
        throw new Error('Invalid installer artifact identity');
      const prefix = `/api/runtimes/${distribution}/${version}/${platform}`;
      const capsule = await get(`${prefix}/${artifact}`, 'HEAD');
      if (capsule.headers.get('content-length') !== archiveSize)
        throw new Error('Installer capsule size mismatch');
      if (rust) return;
      const node = await get(`${prefix}/node.gz`, 'HEAD');
      const nodeSize = Number(node.headers.get('content-length'));
      if (!Number.isSafeInteger(nodeSize) || nodeSize <= 0 || nodeSize > 536870912)
        throw new Error('Installer Node is unavailable');
    })
  );
  return { status: 'ready', channel, ...(rust ? { runtime } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const sourceRoot = path.resolve(process.argv[2] ?? '.');
  const expected =
    process.argv[4] === 'auto'
      ? JSON.parse(fs.readFileSync(path.join(sourceRoot, 'apps/cli/package.json'), 'utf8')).version
      : process.argv[4] || undefined;
  console.log(
    await checkSourceDaemonInstaller({
      sourceRoot,
      channel: process.argv[3],
      runtime: process.argv[5] || 'node',
      expectedVersion: expected,
    })
  );
}
