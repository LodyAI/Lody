import { lstatSync, readFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { getLodyDataDir } from '@lody/shared/node/installation-profile'
import { APP_PROTOCOL_VERSION } from '../../shared/app-server-wire'
import { assertLocalPipeEndpoint } from '../app-server-bridge'
import { mainPlatformKind } from '../platform'

export const APP_SERVER_METADATA_FILENAME = 'app-server.json'
export const APP_SERVER_HOST_SECRET_FILENAME = 'app-server.host-secret'
export const APP_SERVER_TRANSPORT_RAW_PIPE_V1 = 'raw-pipe-v1'

export interface DiscoveredAppServerMetadata {
  readonly pid: number
  readonly endpoint: string
  readonly protocolVersion: number
  readonly version: string
  readonly transport: string
}

export type AppServerDesktopDiscoveryResult =
  | {
      readonly status: 'absent'
      readonly dataDir: string
      readonly metadataPath: string
    }
  | {
      readonly status: 'ready'
      readonly source: 'env' | 'metadata'
      readonly dataDir: string
      readonly endpoint: string
      readonly ipcPath: string
      readonly hostSecret?: string
      readonly uiToken?: string
      readonly metadata?: DiscoveredAppServerMetadata
    }
  | {
      readonly status: 'invalid' | 'incompatible'
      readonly dataDir: string
      readonly metadataPath: string
      readonly reason: string
    }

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
  'api_key'
])

function normalizeWindowsPipePath(rawName: string): string | null {
  const trimmed = rawName.trim()
  if (trimmed.startsWith('\\\\.\\pipe\\') || trimmed.startsWith('//./pipe/')) {
    return trimmed.replaceAll('/', '\\')
  }
  const stripped = trimmed.replace(/^[/\\]+/, '')
  if (!stripped) return null
  return `\\\\.\\pipe\\${stripped}`
}

export function parseAppServerIpcPath(
  rawEndpoint: string,
  options: { allowBarePath?: boolean } = {}
): { endpoint: string; ipcPath: string } | null {
  const trimmed = rawEndpoint.trim()
  if (!trimmed || trimmed.includes('\0')) return null
  try {
    assertLocalPipeEndpoint(trimmed)
  } catch {
    return null
  }
  if (/(?:^|[:/])(127\.0\.0\.1|localhost|\[::1\])(?:[:/]|$)/i.test(trimmed)) {
    return null
  }

  if (trimmed.startsWith('unix://')) {
    const ipcPath = trimmed.slice('unix://'.length).trim()
    return ipcPath ? { endpoint: trimmed, ipcPath } : null
  }
  if (trimmed.startsWith('pipe://')) {
    const ipcPath = normalizeWindowsPipePath(trimmed.slice('pipe://'.length))
    return ipcPath ? { endpoint: trimmed, ipcPath } : null
  }
  if (trimmed.includes('://')) {
    return null
  }
  if (options.allowBarePath) {
    if (trimmed.startsWith('\\\\.\\pipe\\') || trimmed.startsWith('//./pipe/')) {
      const ipcPath = normalizeWindowsPipePath(trimmed)
      return ipcPath ? { endpoint: `pipe://${ipcPath}`, ipcPath } : null
    }
    return { endpoint: `unix://${trimmed}`, ipcPath: trimmed }
  }
  return null
}

function validatePrivateRegularFile(filePath: string, platform = process.platform): string | null {
  let fileStat
  try {
    fileStat = lstatSync(filePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'ENOENT' ? 'not_found' : 'stat_failed'
  }
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return 'insecure_non_regular_file'
  }
  if (platform === 'win32') return null

  if (typeof process.getuid === 'function' && fileStat.uid !== process.getuid()) {
    return 'insecure_file_owner'
  }
  if ((fileStat.mode & 0o077) !== 0) {
    return 'insecure_file_permissions'
  }

  const runDir = resolve(filePath, '..')
  let dirStat
  try {
    dirStat = lstatSync(runDir)
  } catch {
    return 'run_dir_stat_failed'
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return 'insecure_run_dir'
  }
  if (typeof process.getuid === 'function' && dirStat.uid !== process.getuid()) {
    return 'insecure_run_dir_owner'
  }
  if ((dirStat.mode & 0o022) !== 0) {
    return 'insecure_run_dir_permissions'
  }
  return null
}

function readOptionalHostSecretFile(runDir: string): string | undefined {
  const secretPath = join(runDir, APP_SERVER_HOST_SECRET_FILENAME)
  if (!existsSync(secretPath)) return undefined
  if (validatePrivateRegularFile(secretPath) !== null) return undefined
  try {
    const value = readFileSync(secretPath, 'utf8').trim()
    return value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

export interface DiscoverAppServerForDesktopOptions {
  readonly dataDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
}

/**
 * Discovers `lody-app-server` endpoint and credentials for Electron Main from
 * explicit environment overrides or `<data_dir>/run/app-server.json`, enforcing
 * private permissions and rejecting any loopback TCP/WS endpoint or secret
 * embedded inside `app-server.json`.
 */
export function discoverAppServerForDesktop(
  options: DiscoverAppServerForDesktopOptions = {}
): AppServerDesktopDiscoveryResult {
  const env = options.env ?? process.env
  const dataDir = options.dataDir
    ? resolve(options.dataDir)
    : env.LODY_DATA_DIR?.trim()
      ? resolve(env.LODY_DATA_DIR.trim())
      : getLodyDataDir(mainPlatformKind)
  const runDir = join(dataDir, 'run')
  const metadataPath = join(runDir, APP_SERVER_METADATA_FILENAME)
  const hostSecret = env.LODY_APP_SERVER_HOST_SECRET?.trim() || readOptionalHostSecretFile(runDir)
  const uiToken = env.LODY_APP_SERVER_UI_TOKEN?.trim() || undefined

  const explicitEndpoint =
    env.LODY_APP_SERVER_ENDPOINT?.trim() || env.LODY_APP_SERVER_SOCKET?.trim()
  if (explicitEndpoint) {
    const parsed = parseAppServerIpcPath(explicitEndpoint, { allowBarePath: true })
    if (!parsed) {
      return {
        status: 'invalid',
        dataDir,
        metadataPath,
        reason: 'invalid_endpoint'
      }
    }
    return {
      status: 'ready',
      source: 'env',
      dataDir,
      endpoint: parsed.endpoint,
      ipcPath: parsed.ipcPath,
      ...(hostSecret ? { hostSecret } : {}),
      ...(uiToken ? { uiToken } : {})
    }
  }

  const permFailure = validatePrivateRegularFile(metadataPath, options.platform)
  if (permFailure === 'not_found') {
    return { status: 'absent', dataDir, metadataPath }
  }
  if (permFailure !== null) {
    return { status: 'invalid', dataDir, metadataPath, reason: permFailure }
  }

  let decoded: unknown
  try {
    decoded = JSON.parse(readFileSync(metadataPath, 'utf8'))
  } catch {
    return { status: 'invalid', dataDir, metadataPath, reason: 'invalid_json' }
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    return { status: 'invalid', dataDir, metadataPath, reason: 'invalid_metadata_object' }
  }
  const record = decoded as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_METADATA_KEYS.has(key.toLowerCase())) {
      return {
        status: 'invalid',
        dataDir,
        metadataPath,
        reason: 'forbidden_credential_in_metadata'
      }
    }
  }

  const pid = record.pid
  const endpoint = record.endpoint
  const protocolVersion = record.protocolVersion
  const version = record.version
  const transport = record.transport
  if (
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 0 ||
    typeof endpoint !== 'string' ||
    typeof protocolVersion !== 'number' ||
    !Number.isInteger(protocolVersion) ||
    protocolVersion <= 0 ||
    typeof version !== 'string' ||
    version.trim().length === 0 ||
    typeof transport !== 'string' ||
    transport.trim().length === 0
  ) {
    return { status: 'invalid', dataDir, metadataPath, reason: 'invalid_metadata_schema' }
  }

  if (transport !== APP_SERVER_TRANSPORT_RAW_PIPE_V1) {
    return { status: 'incompatible', dataDir, metadataPath, reason: 'unknown_transport' }
  }
  if (protocolVersion !== APP_PROTOCOL_VERSION) {
    return { status: 'incompatible', dataDir, metadataPath, reason: 'protocol_version_mismatch' }
  }

  const parsed = parseAppServerIpcPath(endpoint)
  if (!parsed) {
    return { status: 'invalid', dataDir, metadataPath, reason: 'invalid_endpoint' }
  }

  return {
    status: 'ready',
    source: 'metadata',
    dataDir,
    endpoint: parsed.endpoint,
    ipcPath: parsed.ipcPath,
    ...(hostSecret ? { hostSecret } : {}),
    ...(uiToken ? { uiToken } : {}),
    metadata: {
      pid,
      endpoint: parsed.endpoint,
      protocolVersion,
      version: version.trim(),
      transport
    }
  }
}
