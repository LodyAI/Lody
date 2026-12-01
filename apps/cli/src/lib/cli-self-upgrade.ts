import path from 'node:path';
import { z } from 'zod';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'volta';
export type ReleaseChannel = 'stable' | 'next' | 'nightly';

export type CliInstallation =
  | { kind: 'desktop' }
  | { kind: 'managed' }
  | { kind: 'package-manager'; manager: PackageManager; packageDir: string }
  | { kind: 'npx'; packageDir: string }
  | { kind: 'unknown'; entry: string };

const NPM_PACKAGE = 'lody';
const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org';
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** POSIX separators and, on Windows, case folding, so one pattern matches every host. */
const normalize = (value: string, platform: NodeJS.Platform) => {
  const slashed = value.replaceAll('\\', '/');
  return platform === 'win32' ? slashed.toLowerCase() : slashed;
};

/**
 * Classify the installation that owns the running entry. `entry` must be the
 * real path of the executing `dist/index.js`. Global npm installations need
 * `npmGlobalRoot` to tell them apart from a project-local dependency.
 */
export function classifyCliInstallation(input: {
  entry: string;
  platform: NodeJS.Platform;
  desktop: boolean;
  sea: boolean;
  managedRoot: string;
  npmGlobalRoot: string | null;
}): CliInstallation {
  if (input.desktop) return { kind: 'desktop' };
  const entry = normalize(input.entry, input.platform);
  const managed = normalize(path.join(input.managedRoot, 'payloads'), input.platform) + '/';
  if (input.sea || entry.startsWith(managed)) return { kind: 'managed' };
  const marker = `/node_modules/${NPM_PACKAGE}/`;
  const markerIndex = entry.lastIndexOf(marker);
  if (markerIndex < 0) return { kind: 'unknown', entry: input.entry };
  const packageDir = input.entry.slice(0, markerIndex + marker.length - 1);
  if (entry.includes('/_npx/')) return { kind: 'npx', packageDir };
  const manager: PackageManager | null = entry.includes('/.bun/install/global/')
    ? 'bun'
    : entry.includes('/pnpm/global/')
      ? 'pnpm'
      : /\/yarn\/(?:data\/)?global\//.test(entry)
        ? 'yarn'
        : entry.includes('/.volta/tools/image/packages/')
          ? 'volta'
          : input.npmGlobalRoot &&
              normalize(path.join(input.npmGlobalRoot, NPM_PACKAGE), input.platform) ===
                normalize(packageDir, input.platform)
            ? 'npm'
            : null;
  return manager
    ? { kind: 'package-manager', manager, packageDir }
    : { kind: 'unknown', entry: input.entry };
}

/** npm dist-tag or exact version for a requested target on a channel. */
export function npmUpgradeSpec(target: string, channel: ReleaseChannel): string {
  if (target === 'latest') return channel === 'stable' ? 'latest' : channel;
  if (!VERSION.test(target)) throw new Error(`Invalid target version: ${target}`);
  return target;
}

export function packageManagerInstallCommand(
  manager: PackageManager,
  spec: string
): { command: string; args: string[] } {
  const pkg = `${NPM_PACKAGE}@${spec}`;
  switch (manager) {
    case 'npm':
      return { command: 'npm', args: ['install', '--global', pkg] };
    case 'pnpm':
      return { command: 'pnpm', args: ['add', '--global', pkg] };
    case 'yarn':
      return { command: 'yarn', args: ['global', 'add', pkg] };
    case 'bun':
      return { command: 'bun', args: ['add', '--global', pkg] };
    case 'volta':
      return { command: 'volta', args: ['install', pkg] };
  }
}

const RegistryVersionSchema = z.object({ version: z.string().regex(VERSION) });

/** The version a dist-tag or exact version names in the npm registry. */
export async function resolveNpmPackageVersion(
  spec: string,
  options: {
    fetch?: typeof fetch;
    registry?: string | undefined;
    signal?: AbortSignal;
  } = {}
): Promise<string> {
  const registry = (options.registry || DEFAULT_NPM_REGISTRY).replace(/\/+$/, '');
  const response = await (options.fetch ?? fetch)(
    `${registry}/${NPM_PACKAGE}/${encodeURIComponent(spec)}`,
    {
      headers: { accept: 'application/json' },
      signal: options.signal ?? AbortSignal.timeout(15_000),
    }
  );
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`npm registry returned HTTP ${response.status} for ${NPM_PACKAGE}@${spec}`);
  }
  return RegistryVersionSchema.parse(await response.json()).version;
}
