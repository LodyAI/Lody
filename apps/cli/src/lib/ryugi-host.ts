import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { getLocalControlSocketPath } from '@lody/shared/node/local-ipc';
import { resolveLodyBin } from '@/commands/daemon-shared';
import { getCliPlatformKind } from '@/lib/cli-platform';
import {
  getSeaContext,
  resolvePublishedManagedService,
  type SeaContext,
} from '@/lib/managed-daemon-release';
import { writePrivateCredentialFile } from '@/lib/private-credential-file';

const RYUGI_HOSTS_CONFIG_ENV = 'RYUGI_HOSTS_CONFIG';
const RYUGI_DEFAULT_TIMEOUT_MS = 15_000;
const RYUGI_BUILTIN_HOSTS = new Set(['codex', 'claude', 'pi', 'antigravity']);
const RYUGI_HOST_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const RYUGI_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RYUGI_SESSION_RE = /^[A-Za-z0-9_.:-]+$/;

type ApplyRyugiHostsConfigOptions = {
  platform?: NodeJS.Platform;
  dataDir?: string;
  homeDir?: string;
  socketPath?: string;
  command?: readonly string[];
  execPath?: string;
  cliEntry?: string;
  electronRunAsNode?: boolean;
  seaContext?: SeaContext | null;
  publishedManagedService?: string | null;
  hostProcessEnv?: NodeJS.ProcessEnv;
  onError?: (error: unknown) => void;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidRyugiSession(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 128 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('..') &&
    RYUGI_SESSION_RE.test(value)
  );
}

function hasValidRyugiCommand(raw: unknown): boolean {
  if (typeof raw === 'string') return raw.trim().length > 0;
  return (
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.every((item) => typeof item === 'string') &&
    raw[0]!.trim().length > 0
  );
}

function resolveUserRyugiConfigPath(
  env: NodeJS.ProcessEnv,
  managedPath: string,
  homeDir: string
): string {
  const configured = env[RYUGI_HOSTS_CONFIG_ENV]?.trim();
  if (configured) {
    const resolved = path.resolve(configured);
    if (resolved !== path.resolve(managedPath)) {
      return resolved;
    }
  }
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  const configBase = xdgConfigHome ? xdgConfigHome : path.join(homeDir, '.config');
  const legacyPath = path.join(configBase, 'ryugi', 'config.json');
  if (fs.existsSync(legacyPath)) {
    return legacyPath;
  }
  const artideckPath = path.join(configBase, 'artideck', 'config.json');
  return fs.existsSync(artideckPath) ? artideckPath : legacyPath;
}

/**
 * Resolve the absolute delivery argv for Node, SEA, or packaged Electron runtimes.
 * Electron helpers must be wrapped with `/usr/bin/env ELECTRON_RUN_AS_NODE=1` because
 * Session shells strip `ELECTRON_RUN_AS_NODE` and Ryugi's host config accepts argv only.
 */
function resolveRyugiDeliveryCommand(options: ApplyRyugiHostsConfigOptions): string[] | undefined {
  if (options.command) {
    return options.command.length > 0 ? [...options.command] : undefined;
  }
  const socketPath = options.socketPath ?? getLocalControlSocketPath();
  const deliverArgs = [
    'session',
    'inbox',
    'deliver',
    '--source',
    'artideck',
    ...(socketPath ? ['--socket', socketPath] : []),
  ];

  const sea = options.seaContext !== undefined ? options.seaContext : getSeaContext();
  if (sea) {
    const published =
      options.publishedManagedService !== undefined
        ? options.publishedManagedService
        : resolvePublishedManagedService(
            getCliPlatformKind() === 'cloud' ? 'lody-cloud' : 'lody-oss'
          );
    if (published) {
      return [path.resolve(published), ...deliverArgs];
    }
    if (sea.capsulePath && fs.existsSync(sea.capsulePath)) {
      return [path.resolve(sea.capsulePath), ...deliverArgs];
    }
    return [path.resolve(sea.nodePath), path.resolve(sea.releaseDir, 'index.js'), ...deliverArgs];
  }

  const execPath = options.execPath ?? process.execPath;
  const rawEntry = options.cliEntry ?? resolveLodyBin();
  if (!execPath || !rawEntry || rawEntry === 'lody') {
    return undefined;
  }
  const cliEntry = path.resolve(rawEntry);
  const hostEnv = options.hostProcessEnv ?? process.env;
  const needsElectronRunAsNode =
    options.electronRunAsNode !== undefined
      ? options.electronRunAsNode
      : Boolean(hostEnv.ELECTRON_RUN_AS_NODE);

  return needsElectronRunAsNode
    ? ['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', execPath, cliEntry, ...deliverArgs]
    : [execPath, cliEntry, ...deliverArgs];
}

function readJsonObjectReadOnly(filePath: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeHostsFileIfChanged(filePath: string, content: string): void {
  try {
    if (fs.readFileSync(filePath, 'utf8') === content) return;
  } catch {}
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writePrivateCredentialFile(filePath, content);
}

/**
 * Transitional compatibility shim: prepare Lody's managed Artideck/Ryugi host file and set
 * `RYUGI_HOSTS_CONFIG` in `sessionEnv` until upstream natively supports Lody sessions.
 * Invariants: never modify the user's config; yield without writing if the user already
 * defines `hosts.lody` or another custom host whose `env` is set in `sessionEnv`; ignore
 * `managedPath` itself in `RYUGI_HOSTS_CONFIG` so nested sessions do not self-conflict.
 */
export function applyRyugiHostsConfigEnv(
  sessionEnv: NodeJS.ProcessEnv,
  options: ApplyRyugiHostsConfigOptions = {}
): string | undefined {
  try {
    if ((options.platform ?? process.platform) === 'win32') return undefined;

    const sessionId = sessionEnv.LODY_SESSION_ID;
    if (typeof sessionId !== 'string' || !isValidRyugiSession(sessionId)) return undefined;

    const command = resolveRyugiDeliveryCommand(options);
    if (!command) return undefined;

    const managedPath = path.join(options.dataDir ?? getLodyDataDir(), 'ryugi', 'hosts.json');
    const userConfigPath = resolveUserRyugiConfigPath(
      sessionEnv,
      managedPath,
      options.homeDir ?? os.homedir()
    );
    const userConfig = readJsonObjectReadOnly(userConfigPath);
    const userHosts = isPlainObject(userConfig.hosts) ? userConfig.hosts : {};

    for (const [hostName, entry] of Object.entries(userHosts)) {
      if (!RYUGI_HOST_NAME_RE.test(hostName) || RYUGI_BUILTIN_HOSTS.has(hostName)) continue;
      if (!isPlainObject(entry)) continue;
      if (typeof entry.env !== 'string' || !RYUGI_ENV_NAME_RE.test(entry.env)) continue;
      if (!hasValidRyugiCommand(entry.command)) continue;
      if (hostName === 'lody') return undefined;
      const envValue = sessionEnv[entry.env];
      if (typeof envValue === 'string' && isValidRyugiSession(envValue)) return undefined;
    }

    const mergedConfig: Record<string, unknown> = {
      ...userConfig,
      hosts: {
        ...userHosts,
        lody: {
          env: 'LODY_SESSION_ID',
          agent: 'Lody',
          command,
          timeoutMs: RYUGI_DEFAULT_TIMEOUT_MS,
        },
      },
    };

    writeHostsFileIfChanged(managedPath, `${JSON.stringify(mergedConfig, null, 2)}\n`);
    sessionEnv[RYUGI_HOSTS_CONFIG_ENV] = managedPath;
    return managedPath;
  } catch (error) {
    options.onError?.(error);
    return undefined;
  }
}
