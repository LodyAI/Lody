import fs from 'node:fs';
import path from 'node:path';
import { getInstallationProfile, getLodyDataDir } from '@lody/shared/node/installation-profile';
import { z } from 'zod';
import { version as cliVersion } from '@/pkg';

export const APP_PROTOCOL_NAME = 'lody-app-protocol' as const;
export const APP_PROTOCOL_VERSION = 1 as const;
export const APP_SERVER_TRANSPORT_RAW_PIPE_V1 = 'raw-pipe-v1' as const;
export const APP_SERVER_METADATA_FILENAME = 'app-server.json' as const;

export const APP_SERVER_ENDPOINT_ENV = 'LODY_APP_SERVER_ENDPOINT' as const;
export const APP_SERVER_SOCKET_ENV = 'LODY_APP_SERVER_SOCKET' as const;
export const USE_APP_SERVER_ENV = 'LODY_USE_APP_SERVER' as const;
export const APP_SERVER_RUNNER_TOKEN_ENV = 'LODY_APP_SERVER_RUNNER_TOKEN' as const;
export const APP_SERVER_INVOCATION_TOKEN_ENV = 'LODY_APP_SERVER_INVOCATION_TOKEN' as const;

const FORBIDDEN_METADATA_KEYS = new Set([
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

const AppServerEndpointMetadataSchema = z.object({
  pid: z.number().int().positive(),
  endpoint: z.string().trim().min(1),
  protocolVersion: z.number().int().positive(),
  version: z.string().trim().min(1),
  transport: z.string().trim().min(1),
});

export type AppServerEndpointMetadata = z.infer<typeof AppServerEndpointMetadataSchema>;

export type ParsedAppServerEndpoint =
  | {
      kind: 'unix';
      endpoint: string;
      ipcPath: string;
    }
  | {
      kind: 'pipe';
      endpoint: string;
      ipcPath: string;
    };

export type AppServerDiscoveryErrorCode =
  | 'APP_SERVER_NOT_FOUND'
  | 'APP_SERVER_INVALID_METADATA'
  | 'APP_SERVER_INSECURE_PERMISSIONS'
  | 'APP_SERVER_INVALID_ENDPOINT'
  | 'APP_SERVER_UPGRADE_REQUIRED'
  | 'APP_SERVER_TOKEN_REQUIRED';

export class AppServerDiscoveryError extends Error {
  readonly code: AppServerDiscoveryErrorCode;

  constructor(code: AppServerDiscoveryErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AppServerDiscoveryError';
    this.code = code;
  }
}

export class AppServerUpgradeRequiredError extends AppServerDiscoveryError {
  readonly cliVersion: string;
  readonly serverVersion?: string;
  readonly serverProtocolVersion?: number;
  readonly serverTransport?: string;
  readonly reason: 'protocol_version' | 'unknown_transport' | 'legacy_sockets_removed';

  constructor(args: {
    message: string;
    cliVersion: string;
    serverVersion?: string;
    serverProtocolVersion?: number;
    serverTransport?: string;
    reason: 'protocol_version' | 'unknown_transport' | 'legacy_sockets_removed';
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
};

/** Resolve `<data_dir>` honoring explicit override, `env.LODY_DATA_DIR`, and `LODY_PLATFORM`. */
export function resolveAppServerDataDir(
  options: {
    dataDir?: string;
    env?: NodeJS.ProcessEnv;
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
    env.LODY_PLATFORM === 'cloud' || env.LODY_PLATFORM === 'local' ? env.LODY_PLATFORM : undefined;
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

/** Normalize a Windows named pipe identifier (`pipe://name` or `\\\\.\\pipe\\name`). */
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

function rejectDisallowedTransportEndpoint(raw: string): void {
  const lower = raw.toLowerCase();
  if (
    lower.startsWith('ws://') ||
    lower.startsWith('wss://') ||
    lower.startsWith('http://') ||
    lower.startsWith('https://') ||
    lower.startsWith('tcp://')
  ) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_ENDPOINT',
      `Unsupported app-server endpoint "${raw}": loopback TCP/HTTP/WebSocket endpoints are forbidden; use unix:// or pipe://.`
    );
  }
  if (/(?:^|[:/])(127\.0\.0\.1|localhost)(?:[:/]|$)/i.test(lower)) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_ENDPOINT',
      `Unsupported app-server endpoint "${raw}": loopback host addresses are forbidden; use unix:// or pipe://.`
    );
  }
}

/** Parse a `unix://...` or `pipe://...` endpoint string (or bare OS IPC path when allowed). */
export function parseAppServerEndpoint(
  rawEndpoint: string,
  options: { allowBarePath?: boolean } = {}
): ParsedAppServerEndpoint {
  const trimmed = rawEndpoint.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_ENDPOINT',
      'App-server endpoint must be a non-empty unix:// or pipe:// URI without NUL bytes.'
    );
  }
  rejectDisallowedTransportEndpoint(trimmed);

  if (trimmed.startsWith('unix://')) {
    const ipcPath = trimmed.slice('unix://'.length);
    if (!ipcPath.trim()) {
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

function assertPrivateMetadataFilePermissions(metadataPath: string): void {
  let fileStat: fs.Stats;
  try {
    fileStat = fs.lstatSync(metadataPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new AppServerDiscoveryError(
        'APP_SERVER_NOT_FOUND',
        `App-server metadata file not found: ${metadataPath}`,
        { cause: error }
      );
    }
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_METADATA',
      `Failed to inspect app-server metadata file ${metadataPath}`,
      { cause: error }
    );
  }

  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INSECURE_PERMISSIONS',
      `Refusing non-regular or symlink app-server metadata file: ${metadataPath}`
    );
  }

  if (process.platform === 'win32') {
    return;
  }

  if (typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (fileStat.uid !== uid) {
      throw new AppServerDiscoveryError(
        'APP_SERVER_INSECURE_PERMISSIONS',
        `Refusing app-server metadata file ${metadataPath} owned by uid ${fileStat.uid} (expected ${uid}).`
      );
    }
  }

  if ((fileStat.mode & 0o077) !== 0) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INSECURE_PERMISSIONS',
      `Refusing app-server metadata file ${metadataPath} with permissive mode ${(fileStat.mode & 0o777).toString(8)} (expected 0600).`
    );
  }

  const runDir = path.dirname(metadataPath);
  const dirStat = fs.lstatSync(runDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INSECURE_PERMISSIONS',
      `Refusing non-directory or symlink run directory: ${runDir}`
    );
  }
  if (typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (dirStat.uid !== uid) {
      throw new AppServerDiscoveryError(
        'APP_SERVER_INSECURE_PERMISSIONS',
        `Refusing app-server run directory ${runDir} owned by uid ${dirStat.uid} (expected ${uid}).`
      );
    }
  }
  if ((dirStat.mode & 0o022) !== 0) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INSECURE_PERMISSIONS',
      `Refusing group/world-writable app-server run directory ${runDir}.`
    );
  }
}

function assertNoSecretFieldsInMetadata(decoded: unknown, metadataPath: string): void {
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_METADATA',
      `Invalid app-server metadata JSON object at ${metadataPath}.`
    );
  }
  for (const key of Object.keys(decoded)) {
    if (FORBIDDEN_METADATA_KEYS.has(key.toLowerCase())) {
      throw new AppServerDiscoveryError(
        'APP_SERVER_INVALID_METADATA',
        `Refusing app-server metadata at ${metadataPath}: unexpected credential field "${key}". Credentials must be supplied via environment variables or memory, never app-server.json.`
      );
    }
  }
}

/** Build an actionable upgrade prompt for protocol, transport, or D2-A socket removal mismatches. */
export function formatAppServerUpgradePrompt(args: {
  reason: 'protocol_version' | 'unknown_transport' | 'legacy_sockets_removed';
  metadata: AppServerEndpointMetadata;
  metadataPath: string;
  currentCliVersion?: string;
}): string {
  const current = args.currentCliVersion ?? cliVersion;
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

/** Read and strictly validate `<data_dir>/run/app-server.json` without extracting any credentials. */
export function readAppServerMetadata(
  options: {
    dataDir?: string;
    metadataPath?: string;
  } = {}
): {
  metadata: AppServerEndpointMetadata;
  parsedEndpoint: ParsedAppServerEndpoint;
  metadataPath: string;
} {
  const dataDir = options.dataDir ?? getLodyDataDir();
  const metadataPath = options.metadataPath ?? getAppServerMetadataPath(dataDir);
  assertPrivateMetadataFilePermissions(metadataPath);

  let raw: string;
  try {
    raw = fs.readFileSync(metadataPath, 'utf8');
  } catch (error) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_METADATA',
      `Failed to read app-server metadata file ${metadataPath}`,
      { cause: error }
    );
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_METADATA',
      `Corrupt JSON in app-server metadata file ${metadataPath}`,
      { cause: error }
    );
  }

  assertNoSecretFieldsInMetadata(decoded, metadataPath);

  const parsed = AppServerEndpointMetadataSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new AppServerDiscoveryError(
      'APP_SERVER_INVALID_METADATA',
      `Invalid app-server metadata schema at ${metadataPath}: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      { cause: parsed.error }
    );
  }

  const metadata = parsed.data;
  const parsedEndpoint = parseAppServerEndpoint(metadata.endpoint);
  return { metadata, parsedEndpoint, metadataPath };
}

/** Discover `app-server` endpoint from explicit env overrides or `<data_dir>/run/app-server.json`. */
export function discoverAppServer(
  options: DiscoverAppServerOptions = {}
): AppServerDiscoveryResult {
  const env = options.env ?? process.env;
  const dataDir = resolveAppServerDataDir({ dataDir: options.dataDir, env });
  const metadataPath = options.metadataPath ?? getAppServerMetadataPath(dataDir);

  const explicitEndpoint =
    env[APP_SERVER_ENDPOINT_ENV]?.trim() ||
    (isExplicitAppServerEnabled(env) ? env[APP_SERVER_SOCKET_ENV]?.trim() : undefined);

  if (explicitEndpoint) {
    const parsedEndpoint = parseAppServerEndpoint(explicitEndpoint, { allowBarePath: true });
    return {
      status: 'ready',
      source: 'env',
      dataDir,
      parsedEndpoint,
    };
  }

  if (!fs.existsSync(metadataPath)) {
    return {
      status: 'absent',
      dataDir,
      metadataPath,
    };
  }

  const { metadata, parsedEndpoint } = readAppServerMetadata({ dataDir, metadataPath });

  if (metadata.transport !== APP_SERVER_TRANSPORT_RAW_PIPE_V1) {
    return {
      status: 'incompatible',
      dataDir,
      metadataPath,
      metadata,
      reason: 'unknown_transport',
      error: new AppServerUpgradeRequiredError({
        reason: 'unknown_transport',
        cliVersion,
        serverVersion: metadata.version,
        serverProtocolVersion: metadata.protocolVersion,
        serverTransport: metadata.transport,
        message: formatAppServerUpgradePrompt({
          reason: 'unknown_transport',
          metadata,
          metadataPath,
        }),
      }),
    };
  }

  if (metadata.protocolVersion !== APP_PROTOCOL_VERSION) {
    return {
      status: 'incompatible',
      dataDir,
      metadataPath,
      metadata,
      reason: 'protocol_version',
      error: new AppServerUpgradeRequiredError({
        reason: 'protocol_version',
        cliVersion,
        serverVersion: metadata.version,
        serverProtocolVersion: metadata.protocolVersion,
        serverTransport: metadata.transport,
        message: formatAppServerUpgradePrompt({
          reason: 'protocol_version',
          metadata,
          metadataPath,
        }),
      }),
    };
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

/**
 * Inspect whether a legacy socket failure happened because `lody-app-server` is running
 * without legacy `p.sock`/`c.sock`/`dp.sock` shims (D2-A), returning an actionable upgrade error.
 */
export function detectAppServerUpgradeWhenLegacyMissing(
  options: DiscoverAppServerOptions = {}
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
    return new AppServerUpgradeRequiredError({
      reason: 'legacy_sockets_removed',
      cliVersion,
      serverVersion: discovery.metadata.version,
      serverProtocolVersion: discovery.metadata.protocolVersion,
      serverTransport: discovery.metadata.transport,
      message: formatAppServerUpgradePrompt({
        reason: 'legacy_sockets_removed',
        metadata: discovery.metadata,
        metadataPath: discovery.metadataPath,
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
