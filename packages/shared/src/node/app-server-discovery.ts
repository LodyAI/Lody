import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  APP_PROTOCOL_VERSION,
  APP_SERVER_TRANSPORT_RAW_PIPE_V1,
  assertLocalPipeEndpoint as assertWireLocalPipeEndpoint,
} from '../app-server-wire';
import type { PlatformKind } from '../platform-kind';
import { getInstallationProfile, getLodyDataDir } from './installation-profile';
import { nodeProcessLive } from './process';

export const APP_SERVER_METADATA_FILENAME = 'app-server.json' as const;
export const APP_SERVER_HOST_SECRET_FILENAME = 'app-server.host-secret' as const;

export const APP_SERVER_ENDPOINT_ENV = 'LODY_APP_SERVER_ENDPOINT' as const;
export const APP_SERVER_SOCKET_ENV = 'LODY_APP_SERVER_SOCKET' as const;
export const USE_APP_SERVER_ENV = 'LODY_USE_APP_SERVER' as const;
export const APP_SERVER_RUNNER_TOKEN_ENV = 'LODY_APP_SERVER_RUNNER_TOKEN' as const;
export const APP_SERVER_INVOCATION_TOKEN_ENV = 'LODY_APP_SERVER_INVOCATION_TOKEN' as const;
export const APP_SERVER_HOST_SECRET_ENV = 'LODY_APP_SERVER_HOST_SECRET' as const;
export const APP_SERVER_UI_TOKEN_ENV = 'LODY_APP_SERVER_UI_TOKEN' as const;

export const FORBIDDEN_APP_SERVER_METADATA_KEYS = new Set([
  'token',
  'hostsecret',
  'host_secret',
  'runnertoken',
  'runner_token',
  'invocationtoken',
  'invocation_token',
  'uitoken',
  'ui_token',
  'secret',
  'password',
  'apikey',
  'api_key',
]);

export const AppServerEndpointMetadataSchema = z.object({
  pid: z.number().int().positive(),
  endpoint: z.string().trim().min(1),
  protocolVersion: z.number().int().positive(),
  version: z.string().trim().min(1),
  transport: z.string().trim().min(1),
});

export type AppServerEndpointMetadata = z.infer<typeof AppServerEndpointMetadataSchema>;

export type ParsedAppServerEndpoint =
  | {
      readonly kind: 'unix';
      readonly endpoint: string;
      readonly ipcPath: string;
    }
  | {
      readonly kind: 'pipe';
      readonly endpoint: string;
      readonly ipcPath: string;
    };

export type AppServerDiscoveryErrorCode =
  | 'APP_SERVER_NOT_FOUND'
  | 'APP_SERVER_INVALID_METADATA'
  | 'APP_SERVER_INSECURE_PERMISSIONS'
  | 'APP_SERVER_INVALID_ENDPOINT'
  | 'APP_SERVER_UPGRADE_REQUIRED'
  | 'APP_SERVER_TOKEN_REQUIRED';

export type AppServerUpgradeReason =
  | 'protocol_version'
  | 'unknown_transport'
  | 'legacy_sockets_removed';

/** Typed discovery error raised when app-server endpoint, permissions, or metadata fail validation. */
export class AppServerDiscoveryError extends Error {
  readonly code: AppServerDiscoveryErrorCode;

  constructor(code: AppServerDiscoveryErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AppServerDiscoveryError';
    this.code = code;
  }
}

/** Actionable error raised when `lody-app-server` and the client have incompatible versions or shims. */
export class AppServerUpgradeRequiredError extends AppServerDiscoveryError {
  readonly cliVersion: string;
  readonly serverVersion?: string;
  readonly serverProtocolVersion?: number;
  readonly serverTransport?: string;
  readonly reason: AppServerUpgradeReason;

  constructor(args: {
    message: string;
    cliVersion: string;
    serverVersion?: string;
    serverProtocolVersion?: number;
    serverTransport?: string;
    reason: AppServerUpgradeReason;
    cause?: unknown;
  }) {
    super('APP_SERVER_UPGRADE_REQUIRED', args.message, { cause: args.cause });
    this.name = 'AppServerUpgradeRequiredError';
    this.cliVersion = args.cliVersion;
    this.serverVersion = args.serverVersion;
    this.serverProtocolVersion = args.serverProtocolVersion;
    this.serverTransport = args.serverTransport;
    this.reason = args.reason;
  }
}

export type AppServerDesktopDiscoveryResult =
  | {
      readonly status: 'absent';
      readonly dataDir: string;
      readonly metadataPath: string;
    }
  | {
      readonly status: 'ready';
      readonly source: 'env' | 'metadata';
      readonly dataDir: string;
      readonly metadataPath?: string;
      readonly endpoint: string;
      readonly ipcPath: string;
      readonly hostSecret?: string;
      readonly uiToken?: string;
      readonly metadata?: AppServerEndpointMetadata;
    }
  | {
      readonly status: 'invalid' | 'incompatible';
      readonly dataDir: string;
      readonly metadataPath: string;
      readonly reason: string;
    };

export type AppServerDiscoveryResult =
  | {
      status: 'absent';
      dataDir: string;
      metadataPath: string;
    }
  | {
      status: 'ready';
      source: 'env' | 'metadata';
      dataDir: string;
      metadataPath?: string;
      metadata?: AppServerEndpointMetadata;
      parsedEndpoint: ParsedAppServerEndpoint;
    }
  | {
      status: 'incompatible';
      dataDir: string;
      metadataPath: string;
      metadata: AppServerEndpointMetadata;
      reason: 'protocol_version' | 'unknown_transport';
      error: AppServerUpgradeRequiredError;
    };

export type DiscoverAppServerOptions = {
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  metadataPath?: string;
  platform?: NodeJS.Platform;
  platformKind?: PlatformKind;
  clientVersion?: string;
};

/** Resolve `<data_dir>` honoring explicit override, `env.LODY_DATA_DIR`, and platform profile. */
export function resolveAppServerDataDir(
  options: {
    dataDir?: string;
    env?: NodeJS.ProcessEnv;
    platformKind?: PlatformKind;
  } = {}
): string {
  if (options.dataDir) {
    return path.resolve(options.dataDir);
  }
  const env = options.env ?? process.env;
  const override = env.LODY_DATA_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  const platform =
    options.platformKind ??
    (env.LODY_PLATFORM === 'cloud' || env.LODY_PLATFORM === 'local'
      ? env.LODY_PLATFORM
      : undefined);
  return getLodyDataDir(platform);
}

/** Resolve `<data_dir>/run/app-server.json` using the active installation data dir. */
export function getAppServerMetadataPath(dataDir: string = getLodyDataDir()): string {
  return path.join(dataDir, 'run', APP_SERVER_METADATA_FILENAME);
}

/** Determine whether explicit app-server mode is requested via env vars. */
export function isExplicitAppServerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env[USE_APP_SERVER_ENV]?.trim().toLowerCase();
  if (flag === '1' || flag === 'true') {
    return true;
  }
  return Boolean(env[APP_SERVER_ENDPOINT_ENV]?.trim());
}

/** Reject empty, NUL-containing, or loopback TCP/HTTP/WebSocket endpoint strings. */
export function assertLocalPipeEndpoint(endpoint: string): void {
  assertWireLocalPipeEndpoint(
    endpoint,
    (message) => new AppServerDiscoveryError('APP_SERVER_INVALID_ENDPOINT', message)
  );
}

function normalizeWindowsPipeIpcPath(rawName: string): string {
  const trimmed = rawName.trim();
  if (trimmed.startsWith('\\\\.\\pipe\\') || trimmed.startsWith('//./pipe/')) {
    return trimmed.replaceAll('/', '\\');
  }
  const stripped = trimmed.replace(/^[/\\]+/, '');
  if (!stripped) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_ENDPOINT',
      'App-server pipe:// endpoint requires a non-empty pipe name.'
    );
  }
  return `\\\\.\\pipe\\${stripped}`;
}

/** Parse a `unix://...` or `pipe://...` endpoint string (or bare OS IPC path when allowed). */
export function parseAppServerEndpoint(
  rawEndpoint: string,
  options: { allowBarePath?: boolean } = {}
): ParsedAppServerEndpoint {
  const trimmed = rawEndpoint.trim();
  assertLocalPipeEndpoint(trimmed);

  if (trimmed.startsWith('unix://')) {
    const ipcPath = trimmed.slice('unix://'.length).trim();
    if (!ipcPath) {
      throw new AppServerDiscoveryError(
        'APP_SERVER_INVALID_ENDPOINT',
        'App-server unix:// endpoint requires a non-empty socket path.'
      );
    }
    return { kind: 'unix', endpoint: trimmed, ipcPath };
  }

  if (trimmed.startsWith('pipe://')) {
    const rawPipe = trimmed.slice('pipe://'.length);
    if (!rawPipe.trim()) {
      throw new AppServerDiscoveryError(
        'APP_SERVER_INVALID_ENDPOINT',
        'App-server pipe:// endpoint requires a non-empty pipe name.'
      );
    }
    return {
      kind: 'pipe',
      endpoint: trimmed,
      ipcPath: normalizeWindowsPipeIpcPath(rawPipe),
    };
  }

  if (trimmed.includes('://')) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_ENDPOINT',
      `Unsupported app-server endpoint scheme in "${trimmed}"; expected unix:// or pipe://.`
    );
  }

  if (options.allowBarePath) {
    if (trimmed.startsWith('\\\\.\\pipe\\') || trimmed.startsWith('//./pipe/')) {
      const ipcPath = normalizeWindowsPipeIpcPath(trimmed);
      return { kind: 'pipe', endpoint: `pipe://${ipcPath}`, ipcPath };
    }
    return { kind: 'unix', endpoint: `unix://${trimmed}`, ipcPath: trimmed };
  }

  throw new AppServerDiscoveryError(
    'APP_SERVER_INVALID_ENDPOINT',
    `Invalid app-server endpoint "${trimmed}"; expected unix://... or pipe://... URI.`
  );
}

/** Non-throwing variant of `parseAppServerEndpoint`, returning `null` for invalid endpoints. */
export function tryParseAppServerEndpoint(
  rawEndpoint: string,
  options: { allowBarePath?: boolean } = {}
): ParsedAppServerEndpoint | null {
  try {
    return parseAppServerEndpoint(rawEndpoint, options);
  } catch {
    return null;
  }
}

export type PrivateFileValidationFailure =
  | 'not_found'
  | 'stat_failed'
  | 'insecure_non_regular_file'
  | 'insecure_file_owner'
  | 'insecure_file_permissions'
  | 'run_dir_stat_failed'
  | 'insecure_run_dir'
  | 'insecure_run_dir_owner'
  | 'insecure_run_dir_permissions';

/**
 * Verify that `filePath` is a regular non-symlink file owned by the current UID
 * with mode `0600` inside a private non-symlink run directory (POSIX).
 */
export function validatePrivateRegularFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): { reason: PrivateFileValidationFailure; message: string; cause?: unknown } | null {
  let fileStat: fs.Stats;
  try {
    fileStat = fs.lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      return {
        reason: 'not_found',
        message: `App-server metadata file not found: ${filePath}`,
        cause: error,
      };
    }
    return {
      reason: 'stat_failed',
      message: `Failed to inspect app-server metadata file ${filePath}`,
      cause: error,
    };
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return {
      reason: 'insecure_non_regular_file',
      message: `Refusing non-regular or symlink app-server metadata file: ${filePath}`,
    };
  }
  if (platform === 'win32') return null;

  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && fileStat.uid !== uid) {
    return {
      reason: 'insecure_file_owner',
      message: `Refusing app-server metadata file ${filePath} owned by uid ${fileStat.uid} (expected ${uid}).`,
    };
  }
  if ((fileStat.mode & 0o077) !== 0) {
    return {
      reason: 'insecure_file_permissions',
      message: `Refusing app-server metadata file ${filePath} with permissive mode ${(fileStat.mode & 0o777).toString(8)} (expected 0600).`,
    };
  }

  const runDir = path.dirname(filePath);
  let dirStat: fs.Stats;
  try {
    dirStat = fs.lstatSync(runDir);
  } catch (error) {
    return {
      reason: 'run_dir_stat_failed',
      message: `Failed to inspect app-server run directory ${runDir}`,
      cause: error,
    };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return {
      reason: 'insecure_run_dir',
      message: `Refusing non-directory or symlink run directory: ${runDir}`,
    };
  }
  if (uid !== undefined && dirStat.uid !== uid) {
    return {
      reason: 'insecure_run_dir_owner',
      message: `Refusing app-server run directory ${runDir} owned by uid ${dirStat.uid} (expected ${uid}).`,
    };
  }
  if ((dirStat.mode & 0o022) !== 0) {
    return {
      reason: 'insecure_run_dir_permissions',
      message: `Refusing group/world-writable app-server run directory ${runDir}.`,
    };
  }
  return null;
}

function readOptionalHostSecretFile(
  runDir: string,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  const secretPath = path.join(runDir, APP_SERVER_HOST_SECRET_FILENAME);
  if (!fs.existsSync(secretPath)) return undefined;
  if (validatePrivateRegularFile(secretPath, platform) !== null) return undefined;
  try {
    const value = fs.readFileSync(secretPath, 'utf8').trim();
    return value.length > 0 ? value : undefined;
  } catch {
    return undefined;
  }
}

type InspectMetadataResult =
  | {
      ok: true;
      metadata: AppServerEndpointMetadata;
      parsedEndpoint: ParsedAppServerEndpoint;
      metadataPath: string;
    }
  | {
      ok: false;
      metadataPath: string;
      reason:
        | PrivateFileValidationFailure
        | 'read_failed'
        | 'invalid_json'
        | 'invalid_metadata_object'
        | 'forbidden_credential_in_metadata'
        | 'invalid_metadata_schema'
        | 'invalid_endpoint';
      errorCode: AppServerDiscoveryErrorCode;
      message: string;
      cause?: unknown;
    };

function inspectAppServerMetadataFile(options: {
  dataDir?: string;
  metadataPath?: string;
  platform?: NodeJS.Platform;
}): InspectMetadataResult {
  const dataDir = options.dataDir ?? getLodyDataDir();
  const metadataPath = options.metadataPath ?? getAppServerMetadataPath(dataDir);
  const permFailure = validatePrivateRegularFile(metadataPath, options.platform);
  if (permFailure) {
    const errorCode: AppServerDiscoveryErrorCode =
      permFailure.reason === 'not_found'
        ? 'APP_SERVER_NOT_FOUND'
        : permFailure.reason === 'stat_failed' || permFailure.reason === 'run_dir_stat_failed'
          ? 'APP_SERVER_INVALID_METADATA'
          : 'APP_SERVER_INSECURE_PERMISSIONS';
    return {
      ok: false,
      metadataPath,
      reason: permFailure.reason,
      errorCode,
      message: permFailure.message,
      cause: permFailure.cause,
    };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(metadataPath, 'utf8');
  } catch (error) {
    return {
      ok: false,
      metadataPath,
      reason: 'read_failed',
      errorCode: 'APP_SERVER_INVALID_METADATA',
      message: `Failed to read app-server metadata file ${metadataPath}`,
      cause: error,
    };
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    return {
      ok: false,
      metadataPath,
      reason: 'invalid_json',
      errorCode: 'APP_SERVER_INVALID_METADATA',
      message: `Corrupt JSON in app-server metadata file ${metadataPath}`,
      cause: error,
    };
  }

  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return {
      ok: false,
      metadataPath,
      reason: 'invalid_metadata_object',
      errorCode: 'APP_SERVER_INVALID_METADATA',
      message: `Invalid app-server metadata JSON object at ${metadataPath}.`,
    };
  }

  for (const key of Object.keys(decoded)) {
    if (FORBIDDEN_APP_SERVER_METADATA_KEYS.has(key.toLowerCase())) {
      return {
        ok: false,
        metadataPath,
        reason: 'forbidden_credential_in_metadata',
        errorCode: 'APP_SERVER_INVALID_METADATA',
        message: `Refusing app-server metadata at ${metadataPath}: unexpected credential field "${key}". Credentials must be supplied via environment variables or memory, never app-server.json.`,
      };
    }
  }

  const parsed = AppServerEndpointMetadataSchema.safeParse(decoded);
  if (!parsed.success) {
    return {
      ok: false,
      metadataPath,
      reason: 'invalid_metadata_schema',
      errorCode: 'APP_SERVER_INVALID_METADATA',
      message: `Invalid app-server metadata schema at ${metadataPath}: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      cause: parsed.error,
    };
  }

  const metadata = parsed.data;
  try {
    const parsedEndpoint = parseAppServerEndpoint(metadata.endpoint);
    return { ok: true, metadata, parsedEndpoint, metadataPath };
  } catch (error) {
    return {
      ok: false,
      metadataPath,
      reason: 'invalid_endpoint',
      errorCode: 'APP_SERVER_INVALID_ENDPOINT',
      message: error instanceof Error ? error.message : String(error),
      cause: error,
    };
  }
}

/** Read and strictly validate `<data_dir>/run/app-server.json` without extracting any credentials. */
export function readAppServerMetadata(
  options: {
    dataDir?: string;
    metadataPath?: string;
    platform?: NodeJS.Platform;
  } = {}
): {
  metadata: AppServerEndpointMetadata;
  parsedEndpoint: ParsedAppServerEndpoint;
  metadataPath: string;
} {
  const inspected = inspectAppServerMetadataFile(options);
  if (!inspected.ok) {
    throw new AppServerDiscoveryError(inspected.errorCode, inspected.message, {
      cause: inspected.cause,
    });
  }
  return {
    metadata: inspected.metadata,
    parsedEndpoint: inspected.parsedEndpoint,
    metadataPath: inspected.metadataPath,
  };
}

/** Build an actionable upgrade prompt for protocol, transport, or D2-A socket removal mismatches. */
export function formatAppServerUpgradePrompt(args: {
  reason: AppServerUpgradeReason;
  metadata: AppServerEndpointMetadata;
  metadataPath: string;
  currentCliVersion?: string;
}): string {
  const current = args.currentCliVersion ?? 'unknown';
  const serverInfo = `lody-app-server v${args.metadata.version} (protocol v${args.metadata.protocolVersion}, transport "${args.metadata.transport}", pid ${args.metadata.pid})`;
  const clientInfo = `lody CLI v${current} (protocol v${APP_PROTOCOL_VERSION}, transport "${APP_SERVER_TRANSPORT_RAW_PIPE_V1}")`;
  const upgradeCmd = 'npm install -g lody@latest (or run `lody daemon upgrade`)';

  if (args.reason === 'protocol_version') {
    return (
      `Incompatible lody-app-server protocol version at ${args.metadataPath}: ` +
      `running ${serverInfo}, but ${clientInfo} only supports protocol v${APP_PROTOCOL_VERSION}. ` +
      `Upgrade Lody CLI/Desktop so both sides match: ${upgradeCmd}.`
    );
  }

  if (args.reason === 'unknown_transport') {
    return (
      `Unsupported lody-app-server transport at ${args.metadataPath}: ` +
      `running ${serverInfo}, but ${clientInfo} requires "${APP_SERVER_TRANSPORT_RAW_PIPE_V1}". ` +
      `Upgrade Lody CLI/Desktop to a compatible version: ${upgradeCmd}.`
    );
  }

  return (
    `Legacy daemon sockets (p.sock/c.sock/dp.sock and daemon.json) are not available because ${serverInfo} is active at ${args.metadataPath}. ` +
    `Per D2-A, lody-app-server does not expose legacy socket shims. ` +
    `Current client: ${clientInfo}. ` +
    `Upgrade your CLI (${upgradeCmd}) or configure ${APP_SERVER_RUNNER_TOKEN_ENV} / ${USE_APP_SERVER_ENV}=1 to connect over ${APP_SERVER_TRANSPORT_RAW_PIPE_V1}.`
  );
}

/**
 * Discover `lody-app-server` endpoint and credentials for Electron Main from
 * explicit environment overrides or `<data_dir>/run/app-server.json`, enforcing
 * private permissions and rejecting any loopback TCP/WS endpoint or secret
 * embedded inside `app-server.json`.
 */
export function discoverAppServerForDesktop(
  options: {
    dataDir?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    platformKind?: PlatformKind;
  } = {}
): AppServerDesktopDiscoveryResult {
  const env = options.env ?? process.env;
  const dataDir = resolveAppServerDataDir({
    dataDir: options.dataDir,
    env,
    platformKind: options.platformKind,
  });
  const runDir = path.join(dataDir, 'run');
  const metadataPath = path.join(runDir, APP_SERVER_METADATA_FILENAME);
  const hostSecret =
    env[APP_SERVER_HOST_SECRET_ENV]?.trim() || readOptionalHostSecretFile(runDir, options.platform);
  const uiToken = env[APP_SERVER_UI_TOKEN_ENV]?.trim() || undefined;

  const explicitEndpoint =
    env[APP_SERVER_ENDPOINT_ENV]?.trim() || env[APP_SERVER_SOCKET_ENV]?.trim();
  if (explicitEndpoint) {
    const parsed = tryParseAppServerEndpoint(explicitEndpoint, { allowBarePath: true });
    if (!parsed) {
      return {
        status: 'invalid',
        dataDir,
        metadataPath,
        reason: 'invalid_endpoint',
      };
    }
    return {
      status: 'ready',
      source: 'env',
      dataDir,
      endpoint: parsed.endpoint,
      ipcPath: parsed.ipcPath,
      ...(hostSecret ? { hostSecret } : {}),
      ...(uiToken ? { uiToken } : {}),
    };
  }

  const inspected = inspectAppServerMetadataFile({
    dataDir,
    metadataPath,
    platform: options.platform,
  });
  if (!inspected.ok) {
    if (inspected.reason === 'not_found') {
      return { status: 'absent', dataDir, metadataPath };
    }
    return { status: 'invalid', dataDir, metadataPath, reason: inspected.reason };
  }

  const { metadata, parsedEndpoint } = inspected;
  if (metadata.transport !== APP_SERVER_TRANSPORT_RAW_PIPE_V1) {
    return { status: 'incompatible', dataDir, metadataPath, reason: 'unknown_transport' };
  }
  if (metadata.protocolVersion !== APP_PROTOCOL_VERSION) {
    return { status: 'incompatible', dataDir, metadataPath, reason: 'protocol_version_mismatch' };
  }

  return {
    status: 'ready',
    source: 'metadata',
    dataDir,
    metadataPath,
    endpoint: parsedEndpoint.endpoint,
    ipcPath: parsedEndpoint.ipcPath,
    ...(hostSecret ? { hostSecret } : {}),
    ...(uiToken ? { uiToken } : {}),
    metadata,
  };
}

/**
 * Safely remove `<data_dir>/run/app-server.json` only if it is still a private regular file
 * matching the exact stale `(expectedPid, expectedEndpoint)` observed earlier.
 * Never touches symlinks, foreign files, `.lock` files, or sockets (`lody-app-server` owns
 * lockfile-first stale socket takeover via `<socket>.lock`).
 */
export function removeStaleAppServerMetadata(options: {
  dataDir?: string;
  metadataPath?: string;
  expectedPid: number;
  expectedEndpoint: string;
  platform?: NodeJS.Platform;
}): boolean {
  const inspected = inspectAppServerMetadataFile({
    dataDir: options.dataDir,
    metadataPath: options.metadataPath,
    platform: options.platform,
  });
  if (!inspected.ok) {
    return false;
  }
  if (
    inspected.metadata.pid !== options.expectedPid ||
    inspected.metadata.endpoint !== options.expectedEndpoint
  ) {
    return false;
  }
  try {
    fs.unlinkSync(inspected.metadataPath);
    return true;
  } catch {
    return false;
  }
}

function buildIncompatibleDiscoveryResult(args: {
  reason: 'unknown_transport' | 'protocol_version';
  dataDir: string;
  metadataPath: string;
  metadata: AppServerEndpointMetadata;
  cliVersion: string;
}): Extract<AppServerDiscoveryResult, { status: 'incompatible' }> {
  return {
    status: 'incompatible',
    dataDir: args.dataDir,
    metadataPath: args.metadataPath,
    metadata: args.metadata,
    reason: args.reason,
    error: new AppServerUpgradeRequiredError({
      reason: args.reason,
      cliVersion: args.cliVersion,
      serverVersion: args.metadata.version,
      serverProtocolVersion: args.metadata.protocolVersion,
      serverTransport: args.metadata.transport,
      message: formatAppServerUpgradePrompt({
        reason: args.reason,
        metadata: args.metadata,
        metadataPath: args.metadataPath,
        currentCliVersion: args.cliVersion,
      }),
    }),
  };
}

/** Discover `app-server` endpoint for CLI clients from explicit env overrides or `<data_dir>/run/app-server.json`. */
export function discoverAppServer(
  options: DiscoverAppServerOptions = {}
): AppServerDiscoveryResult {
  const env = options.env ?? process.env;
  const dataDir = resolveAppServerDataDir({
    dataDir: options.dataDir,
    env,
    platformKind: options.platformKind,
  });
  const metadataPath = options.metadataPath ?? getAppServerMetadataPath(dataDir);
  const cliVersion = options.clientVersion ?? 'unknown';

  const explicitEndpoint =
    env[APP_SERVER_ENDPOINT_ENV]?.trim() ||
    (isExplicitAppServerEnabled(env) ? env[APP_SERVER_SOCKET_ENV]?.trim() : undefined);

  if (explicitEndpoint) {
    const parsedEndpoint = parseAppServerEndpoint(explicitEndpoint, { allowBarePath: true });
    return { status: 'ready', source: 'env', dataDir, parsedEndpoint };
  }

  if (!fs.existsSync(metadataPath)) {
    return { status: 'absent', dataDir, metadataPath };
  }

  const { metadata, parsedEndpoint } = readAppServerMetadata({
    dataDir,
    metadataPath,
    platform: options.platform,
  });

  if (metadata.transport !== APP_SERVER_TRANSPORT_RAW_PIPE_V1) {
    return buildIncompatibleDiscoveryResult({
      reason: 'unknown_transport',
      dataDir,
      metadataPath,
      metadata,
      cliVersion,
    });
  }

  if (metadata.protocolVersion !== APP_PROTOCOL_VERSION) {
    return buildIncompatibleDiscoveryResult({
      reason: 'protocol_version',
      dataDir,
      metadataPath,
      metadata,
      cliVersion,
    });
  }

  return {
    status: 'ready',
    source: 'metadata',
    dataDir,
    metadataPath,
    metadata,
    parsedEndpoint,
  };
}

/** Check whether any legacy daemon run-file or socket (`p.sock`/`c.sock`/`dp.sock`, `daemon.json`) exists. */
export function hasLegacyDaemonSockets(
  dataDir: string = getLodyDataDir(),
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const runDir = path.join(dataDir, 'run');
  const namespace = getInstallationProfile(
    env.LODY_PLATFORM === 'cloud' || env.LODY_PLATFORM === 'local' ? env.LODY_PLATFORM : undefined
  ).namespace;
  const legacyPaths = [
    path.join(runDir, 'daemon.json'),
    path.join(runDir, 'p.sock'),
    path.join(runDir, 'c.sock'),
    path.join(runDir, 'dp.sock'),
    path.join(runDir, `${namespace}-probe.sock`),
    path.join(runDir, `${namespace}-control.sock`),
    path.join(runDir, `${namespace}-loro-data-plane.sock`),
  ];

  return legacyPaths.some((candidate) => {
    try {
      fs.lstatSync(candidate);
      return true;
    } catch {
      return false;
    }
  });
}

function isMetadataPidAlive(pid: number): boolean {
  try {
    nodeProcessLive.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

/**
 * Inspect whether a legacy socket failure happened because `lody-app-server` is running
 * without legacy `p.sock`/`c.sock`/`dp.sock` shims (D2-A), returning an actionable upgrade error.
 */
export function detectAppServerUpgradeWhenLegacyMissing(
  options: DiscoverAppServerOptions & { isPidAlive?: (pid: number) => boolean } = {}
): AppServerUpgradeRequiredError | null {
  const dataDir = resolveAppServerDataDir(options);
  if (hasLegacyDaemonSockets(dataDir, options.env)) {
    return null;
  }

  let discovery: AppServerDiscoveryResult;
  try {
    discovery = discoverAppServer({ ...options, dataDir });
  } catch (error) {
    if (error instanceof AppServerUpgradeRequiredError) {
      return error;
    }
    return null;
  }

  if (discovery.status === 'absent') {
    return null;
  }
  if (discovery.status === 'incompatible') {
    return discovery.error;
  }
  if (discovery.source === 'metadata' && discovery.metadata && discovery.metadataPath) {
    const isAlive = options.isPidAlive ?? isMetadataPidAlive;
    if (!isAlive(discovery.metadata.pid)) {
      return null;
    }
    return new AppServerUpgradeRequiredError({
      reason: 'legacy_sockets_removed',
      cliVersion: options.clientVersion ?? 'unknown',
      serverVersion: discovery.metadata.version,
      serverProtocolVersion: discovery.metadata.protocolVersion,
      serverTransport: discovery.metadata.transport,
      message: formatAppServerUpgradePrompt({
        reason: 'legacy_sockets_removed',
        metadata: discovery.metadata,
        metadataPath: discovery.metadataPath,
        currentCliVersion: options.clientVersion,
      }),
    });
  }
  return null;
}

/** Read runner credentials strictly from explicit options or environment variables. */
export function resolveRunnerCredentials(
  options: {
    runnerToken?: string;
    invocationToken?: string;
    env?: NodeJS.ProcessEnv;
  } = {}
): {
  runnerToken: string;
  invocationToken?: string;
} {
  const env = options.env ?? process.env;
  const runnerToken = (options.runnerToken ?? env[APP_SERVER_RUNNER_TOKEN_ENV] ?? '').trim();
  if (!runnerToken) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_TOKEN_REQUIRED',
      `Missing AgentRunner credential: pass runnerToken in memory or set ${APP_SERVER_RUNNER_TOKEN_ENV}.`
    );
  }
  const rawInvocation = (
    options.invocationToken ??
    env[APP_SERVER_INVOCATION_TOKEN_ENV] ??
    ''
  ).trim();
  return {
    runnerToken,
    ...(rawInvocation ? { invocationToken: rawInvocation } : {}),
  };
}
