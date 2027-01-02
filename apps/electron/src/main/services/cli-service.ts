import {
  LocalE2eePairingFailureSchema,
  LocalE2eeRecoveryFailureSchema,
  type LocalE2eeResetRequest
} from '@lody/shared/e2ee-local-pairing'
import {
  extractIncompatibleE2eeWorkspaces,
  type IncompatibleE2eeWorkspace
} from '../../shared/rust-e2ee-incompatibility'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { totalmem } from 'node:os'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { app, powerSaveBlocker, type WebContents } from 'electron'
import { Effect, Layer, Logger, LogLevel, References } from 'effect'
import type { AutomationControlRequest } from '@lody/shared/automations'
import type { LocalWorkspaceControlRequest } from '@lody/shared/local-workspaces'
import {
  signalChildTreeNowLegacy,
  startProcessLegacy,
  type ProcessFacadeOptions,
  type ProcessHandleLegacy,
  type TerminationPolicy
} from '@lody/shared/node/process'
import type {
  LocalE2eePrepareRequestV2 as LocalE2eePrepareRequest,
  LocalE2eeActivateRequestV2 as LocalE2eeActivateRequest
} from '@lody/shared/e2ee-local-pairing'
import { isLocalSessionControlRequest } from '@lody/shared/node/local-session-control'
import type { NativeRepoHostLauncher } from '@lody/shared/node/native-repo'
import { isLocalProjectControlRequest } from '@lody/shared/node/local-project-control'
import {
  CLI_EXIT_CODE_AUTH_FAILURE,
  CLI_EXIT_CODE_RETRYABLE_STARTUP,
  CLI_EXIT_CODE_SUPERVISOR_CONTRACT_MISMATCH,
  LOCAL_CLI_SUPERVISOR_CONTRACT_VERSION,
  LODY_SUPERVISOR_CONTRACT_ENV,
  LODY_SUPERVISOR_INSTANCE_ID_ENV,
  LODY_SUPERVISOR_PID_ENV,
  LODY_SUPERVISOR_TOKEN_ENV
} from '@lody/shared/node/local-cli-supervisor'
import {
  acquireLocalCliHostLease,
  getLocalCliHostEndpoint,
  inspectLocalCliHost,
  type LocalCliHostLease
} from '@lody/shared/node/local-cli-host-lease'
import { isLocalCliWorkerAlive } from '@lody/shared/node/local-cli-worker-lease'
import {
  CODE_COLLAB_V3_MAX_MESSAGE_BYTES,
  LocalMachineRpcRequestSchema,
  isCodeCollabV3Method,
  measureCodeCollabV3MessageBytes,
  type LocalMachineRpcRequest
} from '@lody/shared/local-machine-rpc'
import {
  getLocalDaemonRunFilePath,
  makeLocalControlClientAuto,
  makeLocalProbeClientAuto
} from '@lody/shared/node/local-ipc'
import type {
  WorkspaceBundleControlRequest,
  WorkspaceBundleControlResponse
} from '@lody/shared/workspace-bundle-control'
import { getLodyDataDir } from '@lody/shared/node/installation-profile'
import type {
  LocalProjectControlRequest,
  LocalProjectControlResponse,
  LocalSessionControlRequest,
  LocalSessionControlResponse
} from '@lody/shared/message'
import type {
  CliRuntimeState,
  ElectronCliState,
  RestartCliResult,
  SendLocalMachineRpcResult,
  SendLocalProjectControlResult,
  SendLocalSessionControlResult,
  TerminateCliResult
} from '@lody/shared/electron-ipc'
import {
  appendOutputTail,
  calculateWorkerMaxOldSpaceMiB,
  CliSupervisor,
  formatCommandForDisplay,
  isV8OutOfMemoryExit,
  type LaunchHandle,
  type PreparedLaunch,
  type SupervisorExitDecision,
  type SupervisorState
} from '@lody/cli-supervisor'
import type { BootstrapSession } from './auth-service'
import { desktopInstallationProfile, isLocalPlatform, mainPlatformKind } from '../platform'
import { getDesktopLog } from '../desktop-log'
import { appServerCutoverChildEnv } from '../app-server-cutover-switch'
import { nativeEngineDaemonEnv } from '../native-engine-switch'
import { desktopIrohConfig } from './e2ee-iroh-config'
import { createCliProbeTrace } from '../desktop-log-core'
import { desktopHostAccessDeniedMessage, type DesktopExecutionHost } from './desktop-execution-host'
import { getUserShellEnvCachedLegacy, shouldUseWindowsShell } from './shell-env'
import { applyProxyEnvFallback, hasProxyEnv, resolveSystemProxyEnvCached } from './system-proxy-env'
import type { CliOutputEvent, CliRunResult } from '../types'
import { isWebContentsUnavailable, removeWebContentsListener, sendToWebContents } from '../utils'
import { resolveLocalSessionControlTimeoutMs } from './local-session-control-budget'

const CLI_OUTPUT_BUFFER_MAX_EVENTS = 2000
const WORKSPACE_BUNDLE_TIMEOUT_MS = 60 * 60 * 1000
// How long to wait for the embedded CLI to exit on SIGTERM during app quit before
// force-killing it after the CLI's seven-second budget. Early exit finishes the wait.
const CLI_QUIT_GRACE_MS = 10_000
// How long a SIGKILLed embedded CLI may take to be reaped before quit reports it.
const CLI_FORCE_KILL_WAIT_MS = 5000
// The embedded CLI shares Electron's process group: it is not spawned detached,
// so termination reaches it (and on Windows its tree) through its own pid. The
// supervisor must be told the same thing through `LaunchHandle.processGroup`.
const EMBEDDED_CLI_PROCESS_GROUP = false
// Process-layer diagnostics (a tree that survived termination) go to the daily log.
const CLI_PROCESS_OPTIONS: ProcessFacadeOptions = {
  loggerLayer: Layer.merge(
    Logger.layer([
      Logger.make(({ logLevel, message }) => {
        const text = (Array.isArray(message) ? message : [message]).map(String).join(' ')
        if (LogLevel.isGreaterThanOrEqualTo(logLevel, 'Warn')) {
          getDesktopLog().warn('cli-process', text)
        } else {
          getDesktopLog().debug('cli-process', text)
        }
      }),
      Logger.tracerLogger
    ]),
    // The desktop log applies its own level; keep the escalation diagnostics.
    Layer.succeed(References.MinimumLogLevel, 'Debug')
  )
}
const CLI_ELECTRON_BOOTSTRAP_ENV = 'LODY_ELECTRON_BOOTSTRAP'
const CLI_ELECTRON_SESSION_TOKEN_ENV = 'LODY_ELECTRON_SESSION_TOKEN'
// See apps/cli/src/commands/start.ts:ELECTRON_SESSION_USER_ID_ENV for rationale.
const CLI_ELECTRON_SESSION_USER_ID_ENV = 'LODY_ELECTRON_SESSION_USER_ID'
const LOCAL_PROJECT_CONTROL_TIMEOUT_MS = 20_000
const LOCAL_PROJECT_CONTROL_LIST_FILES_TIMEOUT_MS = 120_000
const LOCAL_PROBE_TIMEOUT_MS = 3000
const LODY_DATA_DIR = getLodyDataDir(mainPlatformKind)
const LOCAL_DAEMON_RUN_FILE = getLocalDaemonRunFilePath(mainPlatformKind)
const LOCAL_CLI_HOST_ENDPOINT = getLocalCliHostEndpoint(mainPlatformKind)
const CLI_CREDENTIALS_PATH = join(LODY_DATA_DIR, 'credentials.json')
const ELECTRON_SETTINGS_PATH = join(LODY_DATA_DIR, 'electron-settings.json')
const BUNDLED_CLI_ENTRY_FILE = 'index.js'
const BUNDLED_RUST_CLI_BINARY = process.platform === 'win32' ? 'lody.exe' : 'lody'
const RUST_CLI_BACKUP_DIR_NAME = 'repair-backups'
const RUST_CLI_BACKUP_PREFIX = 'rust-cli-pre-cutover-'
const RUST_CLI_BACKUP_RETENTION_LIMIT = 3
const RUST_CLI_BACKUP_RECENT_WINDOW_MS = 5 * 60_000
const RUST_CLI_CRASH_GUARD_FILE = 'rust-cli-crash-guard.json'
const RUST_CLI_CRASH_WINDOW_MS = 60_000
const RUST_CLI_CRASH_THRESHOLD = 3
const RUST_CLI_STABILITY_WINDOW_MS = 15_000
const RUST_CLI_CRASH_GUARD_RESET_ENV = 'LODY_RUST_CLI_CRASH_GUARD_RESET'
const RUST_CLI_STRICT_ENV = 'LODY_RUST_CLI_STRICT'
const CLI_NO_FALLBACK_ENV = 'LODY_CLI_NO_FALLBACK'
const RUST_CLI_MANAGED_EOF_FLAG = '--exit-on-stdin-eof'
const SHARED_SQLITE_ROOT_FILES = ['schedules.sqlite', 'pr-poller-state.sqlite3'] as const
const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm'] as const
const consumedEnvResetGuardPaths = new Set<string>()

export type BundledCliLaunchTarget =
  | { kind: 'rust'; binaryPath: string }
  | { kind: 'node'; entryPath: string }

export type BundledCliResolutionOptions = {
  env?: NodeJS.ProcessEnv
  resourcesPath?: string
  appPath?: string
  platform?: NodeJS.Platform
  existsSync?: (path: string) => boolean
  dataDir?: string
  now?: () => number
}

function isAsarPath(targetPath: string): boolean {
  return /(?:^|[\\/])[^\\/]+\.asar(?:$|[\\/])/iu.test(targetPath)
}

type CliGuardLog = {
  info: (scope: string, message: string) => void
  warn: (scope: string, message: string) => void
}

export type RustCliBackupOptions = {
  dataDir?: string
  now?: () => number
  recentWindowMs?: number
  retentionLimit?: number
  log?: CliGuardLog
}

export type RustCliBackupResult = {
  status: 'created' | 'skipped_recent' | 'skipped_empty' | 'failed'
  snapshotDir?: string
  copiedFiles: string[]
  prunedDirs: string[]
  error?: string
}

export type RustCliCrashGuardState = {
  schemaVersion: 1
  binaryPath: string | null
  binaryFingerprint: string | null
  crashTimestampsMs: number[]
  trippedAtMs: number | null
  reason: string | null
}

export type RustCliCrashGuardOptions = {
  dataDir?: string
  env?: NodeJS.ProcessEnv
  now?: () => number
  log?: CliGuardLog
}

export type RustCliCrashGuardDecision =
  | { allowed: true; binaryFingerprint: string | null }
  | {
      allowed: false
      binaryFingerprint: string | null
      reason: string
      state: RustCliCrashGuardState
    }

type ActiveRustRun = {
  child: ChildProcess
  binaryPath: string
  binaryFingerprint: string | null
  startedAtMs: number
  confirmedHealthy: boolean
  verifiedPid: number | null
  stabilityTimer: ReturnType<typeof setTimeout> | null
}

function decideEmbeddedCliExit(result: CliRunResult): SupervisorExitDecision {
  if (result.code === CLI_EXIT_CODE_AUTH_FAILURE) {
    return {
      action: 'fatal' as const,
      message: 'CLI authentication failed; sign in again to restart the local agent'
    }
  }
  if (result.code === CLI_EXIT_CODE_SUPERVISOR_CONTRACT_MISMATCH) {
    return {
      action: 'fatal' as const,
      message: 'Embedded CLI rejected the supervisor contract; update the desktop app'
    }
  }
  if (isV8OutOfMemoryExit(result)) {
    return {
      action: 'retry' as const,
      countFailure: true,
      failureClass: 'v8_oom' as const,
      message: 'Electron-managed CLI exhausted its V8 heap'
    }
  }
  return {
    action: 'retry' as const,
    countFailure: result.code !== CLI_EXIT_CODE_RETRYABLE_STARTUP,
    message:
      result.code === 0
        ? 'Electron-managed CLI exited unexpectedly'
        : `Electron-managed CLI exited with code ${result.code ?? 'signal'}`
  }
}

function traceEmbeddedCliExitDecision(
  result: CliRunResult,
  decision: SupervisorExitDecision
): SupervisorExitDecision {
  const counted = 'countFailure' in decision ? ` countFailure=${decision.countFailure}` : ''
  const failureClass =
    'failureClass' in decision && decision.failureClass
      ? ` failureClass=${decision.failureClass}`
      : ''
  getDesktopLog().warn(
    'cli-supervisor',
    `exit decision action=${decision.action}${counted}${failureClass} code=${
      result.code ?? 'null'
    } signal=${result.signal ?? 'none'} terminationKind=${
      result.terminationKind ?? 'unknown'
    } message=${decision.message ?? ''}`
  )
  return decision
}

const CLI_STDERR_TRACE_MAX_CHARS = 8_000

/**
 * Daily-log trace of one embedded CLI process: spawn, every stderr line (a V8
 * out-of-memory abort or native crash writes only there; the CLI's own logger
 * never sees it), and how it ended.
 */
function traceEmbeddedCliProcess(
  handle: LaunchHandle,
  meta: {
    subcommand: string
    argCount: number
    maxOldSpaceMiB?: number
    runtime?: BundledCliLaunchTarget['kind']
  }
): LaunchHandle {
  const log = getDesktopLog()
  const { child } = handle
  const pid = child.pid ?? '?'
  const spawnedAtMs = Date.now()
  log.info(
    'cli',
    `spawned embedded CLI pid=${pid} runtime=${meta.runtime ?? 'unknown'} subcommand=${meta.subcommand} argCount=${meta.argCount}${
      meta.maxOldSpaceMiB ? ` maxOldSpaceMiB=${meta.maxOldSpaceMiB}` : ''
    }`
  )
  child.stderr?.on('data', (chunk: Buffer | string) => {
    const text = String(chunk).slice(0, CLI_STDERR_TRACE_MAX_CHARS)
    for (const line of text.split('\n')) {
      if (line.trim()) log.debug('cli', `pid=${pid} stderr: ${line}`)
    }
  })
  void handle.result.then(
    (result) => {
      const abnormal = result.terminationKind !== 'exit' || result.code !== 0
      log[abnormal ? 'warn' : 'info'](
        'cli',
        `embedded CLI pid=${pid} subcommand=${meta.subcommand} ended code=${
          result.code ?? 'null'
        } signal=${result.signal ?? 'none'} terminationKind=${
          result.terminationKind ?? 'unknown'
        } uptimeMs=${Date.now() - spawnedAtMs}`
      )
    },
    (error: unknown) => {
      log.error(
        'cli',
        `embedded CLI pid=${pid} subcommand=${meta.subcommand} failed after ${
          Date.now() - spawnedAtMs
        }ms: ${formatUnknownError(error)}`
      )
    }
  )
  return handle
}

type CliRunOptions = {
  envOverrides?: NodeJS.ProcessEnv
  maxOldSpaceMiB?: number
  signal?: AbortSignal
  preResolvedShellEnv?: NodeJS.ProcessEnv | null
  preResolvedProxyEnv?: NodeJS.ProcessEnv
  supervisorControl?: {
    instanceId: string
    token: string
  }
  shutdownStrategy?: 'node-ipc' | 'stdin-eof'
  onSpawn?: (child: ChildProcess) => void
  onClose?: (payload: {
    child: ChildProcess
    code: number | null
    signal: NodeJS.Signals | null
    stdout: string
    stderr: string
  }) => void
}

type MachineIdLookupOptions = {
  forceRefresh?: boolean
}

type CliServiceOptions = {
  resolveBootstrapSession?: () => Promise<BootstrapSession | null>
  executionHost?: DesktopExecutionHost
  /** Every runtime-state snapshot the Supervisor observes. */
  onRuntimeState?: (runtime: CliRuntimeState) => void
  dataDir?: string
  now?: () => number
}

function resolveLocalProjectControlTimeoutMs(type: LocalProjectControlRequest['type']): number {
  if (
    type === 'local-project/list-files' ||
    type === 'local-project/search-files' ||
    type === 'local-project/list-skills' ||
    type === 'local-project/list-global-skills' ||
    type === 'worktree/list-files' ||
    type === 'local-project/sync-history' ||
    type === 'local-project/import-history' ||
    type === 'local-project/resolve-history-conflict'
  ) {
    return LOCAL_PROJECT_CONTROL_LIST_FILES_TIMEOUT_MS
  }
  return LOCAL_PROJECT_CONTROL_TIMEOUT_MS
}

function isTruthyEnvFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

export function isRustCliRuntimeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const runtime = env.LODY_CLI_RUNTIME?.trim().toLowerCase()
  if (runtime === 'node') {
    return false
  }
  return runtime === 'rust' || runtime === 'rust-strict' || runtime === 'rust-only'
}

export function isStrictRustCliRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!isRustCliRuntimeEnabled(env)) {
    return false
  }
  const runtime = env.LODY_CLI_RUNTIME?.trim().toLowerCase()
  return (
    runtime === 'rust-strict' ||
    runtime === 'rust-only' ||
    isTruthyEnvFlag(env[RUST_CLI_STRICT_ENV]) ||
    isTruthyEnvFlag(env[CLI_NO_FALLBACK_ENV]) ||
    isTruthyEnvFlag(env.LODY_E2E) ||
    Boolean(env.LODY_RUST_CLI_BIN?.trim())
  )
}

export function resolveBundledRustCliBinary(
  options: BundledCliResolutionOptions = {}
): string | null {
  const env = options.env ?? process.env
  if (!isRustCliRuntimeEnabled(env)) {
    return null
  }
  const existsSync = options.existsSync ?? fs.existsSync
  const resourcesPath = options.resourcesPath ?? process.resourcesPath
  const appPath = options.appPath ?? app.getAppPath()
  const binaryName = (options.platform ?? process.platform) === 'win32' ? 'lody.exe' : 'lody'

  const envOverride = env.LODY_RUST_CLI_BIN?.trim()
  if (envOverride) {
    return existsSync(envOverride) ? envOverride : null
  }

  if (resourcesPath) {
    const packagedBin = join(resourcesPath, 'app.asar.unpacked', 'resources', 'cli', binaryName)
    if (existsSync(packagedBin)) {
      return packagedBin
    }
  }

  const repoRoot = resolveRepoRoot(appPath, existsSync)
  if (repoRoot) {
    const repoStagedBin = join(repoRoot, 'apps', 'electron', 'resources', 'cli', binaryName)
    if (existsSync(repoStagedBin)) {
      return repoStagedBin
    }

    const repoReleaseBin = join(repoRoot, 'apps', 'cli-rs', 'target', 'release', binaryName)
    if (existsSync(repoReleaseBin)) {
      return repoReleaseBin
    }

    const repoDebugBin = join(repoRoot, 'apps', 'cli-rs', 'target', 'debug', binaryName)
    if (existsSync(repoDebugBin)) {
      return repoDebugBin
    }
  }

  if (appPath && !isAsarPath(appPath)) {
    const devBin = join(appPath, 'resources', 'cli', binaryName)
    if (existsSync(devBin)) {
      return devBin
    }
  }

  return null
}

/**
 * Formats a UTC ISO-8601 timestamp safe for cross-platform backup directory names.
 */
function formatBackupTimestamp(nowMs: number): string {
  return new Date(nowMs).toISOString().replace(/[:.]/g, '-')
}

/**
 * Parses a snapshot timestamp from its directory name, falling back to mtime.
 */
function parseBackupTimestampMs(dirName: string, dirPath: string): number {
  const suffix = dirName.slice(RUST_CLI_BACKUP_PREFIX.length)
  const isoMatch = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z(?:-\d+)?$/.exec(suffix)
  if (isoMatch) {
    const parsed = Date.parse(
      `${isoMatch[1]}T${isoMatch[2]}:${isoMatch[3]}:${isoMatch[4]}.${isoMatch[5]}Z`
    )
    if (Number.isFinite(parsed)) return parsed
  }
  const numericMatch = /^(\d+)(?:-\d+)?$/.exec(suffix)
  if (numericMatch) {
    const parsed = Number(numericMatch[1])
    if (Number.isFinite(parsed)) return parsed
  }
  try {
    return fs.statSync(dirPath).mtimeMs
  } catch {
    return 0
  }
}

function listRustBackupSnapshots(
  backupsRoot: string
): Array<{ name: string; path: string; timestampMs: number }> {
  if (!fs.existsSync(backupsRoot)) return []
  const entries = fs.readdirSync(backupsRoot, { withFileTypes: true })
  const snapshots: Array<{ name: string; path: string; timestampMs: number }> = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(RUST_CLI_BACKUP_PREFIX)) continue
    const fullPath = join(backupsRoot, entry.name)
    snapshots.push({
      name: entry.name,
      path: fullPath,
      timestampMs: parseBackupTimestampMs(entry.name, fullPath)
    })
  }
  snapshots.sort((a, b) => a.timestampMs - b.timestampMs || a.name.localeCompare(b.name))
  return snapshots
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

function discoverSharedSqliteFiles(dataDir: string): string[] {
  const candidates: string[] = [...SHARED_SQLITE_ROOT_FILES]
  const orchestrationRoot = join(dataDir, 'orchestration')
  if (isRegularFile(join(orchestrationRoot, 'operations.sqlite3'))) {
    candidates.push(join('orchestration', 'operations.sqlite3'))
  }
  try {
    if (fs.existsSync(orchestrationRoot) && fs.statSync(orchestrationRoot).isDirectory()) {
      for (const entry of fs.readdirSync(orchestrationRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const rel = join('orchestration', entry.name, 'operations.sqlite3')
        if (isRegularFile(join(dataDir, rel))) {
          candidates.push(rel)
        }
      }
    }
  } catch {}

  const existing: string[] = []
  for (const relPath of candidates) {
    if (!isRegularFile(join(dataDir, relPath))) continue
    existing.push(relPath)
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const sidecarRel = `${relPath}${suffix}`
      if (isRegularFile(join(dataDir, sidecarRel))) {
        existing.push(sidecarRel)
      }
    }
  }
  return existing
}

function allocateUniqueBackupDirName(backupsRoot: string, nowMs: number): string {
  const baseName = `${RUST_CLI_BACKUP_PREFIX}${formatBackupTimestamp(nowMs)}`
  if (!fs.existsSync(join(backupsRoot, baseName))) {
    return baseName
  }
  for (let suffix = 1; suffix < 1000; suffix += 1) {
    const candidate = `${baseName}-${suffix}`
    if (!fs.existsSync(join(backupsRoot, candidate))) {
      return candidate
    }
  }
  return `${baseName}-${randomUUID()}`
}

/**
 * Best-effort snapshot of shared SQLite databases before cutting over to the Rust CLI.
 * Retains at most `retentionLimit` snapshots and never throws so daemon startup is never blocked.
 */
export function backupSqliteBeforeRustCutover(
  options: RustCliBackupOptions = {}
): RustCliBackupResult {
  const dataDir = options.dataDir ?? LODY_DATA_DIR
  const nowMs = (options.now ?? Date.now)()
  const recentWindowMs = options.recentWindowMs ?? RUST_CLI_BACKUP_RECENT_WINDOW_MS
  const retentionLimit = Math.max(1, options.retentionLimit ?? RUST_CLI_BACKUP_RETENTION_LIMIT)
  const log = options.log ?? getDesktopLog()
  const backupsRoot = join(dataDir, RUST_CLI_BACKUP_DIR_NAME)
  let stagingDir: string | null = null

  try {
    const existingSnapshots = listRustBackupSnapshots(backupsRoot)
    const newest = existingSnapshots[existingSnapshots.length - 1]
    if (
      newest &&
      recentWindowMs > 0 &&
      nowMs - newest.timestampMs >= 0 &&
      nowMs - newest.timestampMs < recentWindowMs
    ) {
      return {
        status: 'skipped_recent',
        snapshotDir: newest.path,
        copiedFiles: [],
        prunedDirs: []
      }
    }

    const filesToCopy = discoverSharedSqliteFiles(dataDir)
    if (filesToCopy.length === 0) {
      return {
        status: 'skipped_empty',
        copiedFiles: [],
        prunedDirs: []
      }
    }

    fs.mkdirSync(backupsRoot, { recursive: true, mode: 0o700 })
    fs.chmodSync(backupsRoot, 0o700)

    const snapshotName = allocateUniqueBackupDirName(backupsRoot, nowMs)
    const finalDir = join(backupsRoot, snapshotName)
    stagingDir = join(backupsRoot, `.tmp-${snapshotName}-${randomUUID()}`)
    fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 })
    fs.chmodSync(stagingDir, 0o700)

    for (const relPath of filesToCopy) {
      const dstPath = join(stagingDir, relPath)
      const dstParent = dirname(dstPath)
      fs.mkdirSync(dstParent, { recursive: true, mode: 0o700 })
      fs.chmodSync(dstParent, 0o700)
      fs.copyFileSync(join(dataDir, relPath), dstPath)
      fs.chmodSync(dstPath, 0o600)
    }

    fs.chmodSync(stagingDir, 0o700)
    fs.renameSync(stagingDir, finalDir)
    stagingDir = null
    fs.chmodSync(finalDir, 0o700)

    const prunedDirs: string[] = []
    const allSnapshots = listRustBackupSnapshots(backupsRoot)
    while (allSnapshots.length > retentionLimit) {
      const oldest = allSnapshots.shift()
      if (!oldest) break
      try {
        fs.rmSync(oldest.path, { recursive: true, force: true })
        prunedDirs.push(oldest.name)
      } catch (pruneError) {
        log.warn(
          'cli-backup',
          `failed to prune old Rust CLI backup ${oldest.name}: ${formatUnknownError(pruneError)}`
        )
      }
    }

    log.info(
      'cli-backup',
      `created pre-cutover SQLite snapshot dir=${finalDir} files=${filesToCopy.length} pruned=${prunedDirs.length}`
    )
    return {
      status: 'created',
      snapshotDir: finalDir,
      copiedFiles: filesToCopy,
      prunedDirs
    }
  } catch (error) {
    if (stagingDir) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true })
      } catch {}
    }
    const message = formatUnknownError(error)
    log.warn('cli-backup', `pre-cutover SQLite backup failed (continuing startup): ${message}`)
    return {
      status: 'failed',
      copiedFiles: [],
      prunedDirs: [],
      error: message
    }
  }
}

/**
 * Computes a fingerprint (`sha256:size:mtimeMs`) for a Rust CLI binary without spawning it.
 */
export function computeRustBinaryFingerprint(binaryPath: string): string | null {
  let fd: number | null = null
  try {
    const stat = fs.statSync(binaryPath)
    if (!stat.isFile()) return null
    const hash = createHash('sha256')
    const buffer = Buffer.allocUnsafe(256 * 1024)
    fd = fs.openSync(binaryPath, 'r')
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)
      if (bytesRead <= 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
    return `sha256:${hash.digest('hex')}:${stat.size}:${Math.trunc(stat.mtimeMs)}`
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

function emptyRustCliCrashGuardState(): RustCliCrashGuardState {
  return {
    schemaVersion: 1,
    binaryPath: null,
    binaryFingerprint: null,
    crashTimestampsMs: [],
    trippedAtMs: null,
    reason: null
  }
}

function rustCrashGuardFilePath(dataDir: string): string {
  return join(dataDir, RUST_CLI_CRASH_GUARD_FILE)
}

function isRustCrashGuardResetRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[RUST_CLI_CRASH_GUARD_RESET_ENV]?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

/**
 * Reads the persisted Rust CLI crash-guard state file, returning a clean default on missing or corrupt data.
 */
export function readRustCliCrashGuardState(
  dataDir: string = LODY_DATA_DIR
): RustCliCrashGuardState {
  const filePath = rustCrashGuardFilePath(dataDir)
  try {
    if (!fs.existsSync(filePath)) return emptyRustCliCrashGuardState()
    const raw = fs.readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return emptyRustCliCrashGuardState()
    }
    const obj = parsed as Record<string, unknown>
    const crashTimestampsMs = Array.isArray(obj.crashTimestampsMs)
      ? obj.crashTimestampsMs.filter(
          (ts): ts is number => typeof ts === 'number' && Number.isFinite(ts)
        )
      : []
    return {
      schemaVersion: 1,
      binaryPath: typeof obj.binaryPath === 'string' ? obj.binaryPath : null,
      binaryFingerprint: typeof obj.binaryFingerprint === 'string' ? obj.binaryFingerprint : null,
      crashTimestampsMs,
      trippedAtMs:
        typeof obj.trippedAtMs === 'number' && Number.isFinite(obj.trippedAtMs)
          ? obj.trippedAtMs
          : null,
      reason: typeof obj.reason === 'string' ? obj.reason : null
    }
  } catch {
    return emptyRustCliCrashGuardState()
  }
}

function writeRustCliCrashGuardState(
  dataDir: string,
  state: RustCliCrashGuardState,
  log: CliGuardLog = getDesktopLog()
): void {
  const filePath = rustCrashGuardFilePath(dataDir)
  let tmpPath: string | null = null
  try {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    tmpPath = join(dataDir, `.tmp-${RUST_CLI_CRASH_GUARD_FILE}-${randomUUID()}`)
    fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    fs.chmodSync(tmpPath, 0o600)
    fs.renameSync(tmpPath, filePath)
    tmpPath = null
    fs.chmodSync(filePath, 0o600)
  } catch (error) {
    if (tmpPath) {
      try {
        fs.rmSync(tmpPath, { force: true })
      } catch {}
    }
    log.warn('cli-crash-guard', `failed to persist crash guard state: ${formatUnknownError(error)}`)
  }
}

/**
 * Clears the persisted Rust CLI crash-guard state file so the next launch can retry Rust CLI.
 */
export function resetRustCliCrashGuard(
  options: { dataDir?: string; log?: CliGuardLog } = {}
): void {
  const dataDir = options.dataDir ?? LODY_DATA_DIR
  const log = options.log ?? getDesktopLog()
  const filePath = rustCrashGuardFilePath(dataDir)
  consumedEnvResetGuardPaths.delete(filePath)
  try {
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true })
      log.info('cli-crash-guard', `cleared Rust CLI crash guard at ${filePath}`)
    }
  } catch (error) {
    log.warn('cli-crash-guard', `failed to clear crash guard: ${formatUnknownError(error)}`)
  }
}

/**
 * Evaluates whether launching the given Rust CLI binary is allowed by the local crash guard.
 * Automatically clears tripped state when the binary fingerprint changes or reset env override is set.
 */
export function evaluateRustCliCrashGuard(
  options: RustCliCrashGuardOptions & { binaryPath: string }
): RustCliCrashGuardDecision {
  const dataDir = options.dataDir ?? LODY_DATA_DIR
  const env = options.env ?? process.env
  const log = options.log ?? getDesktopLog()
  const guardPath = rustCrashGuardFilePath(dataDir)
  const currentFingerprint = computeRustBinaryFingerprint(options.binaryPath)
  const state = readRustCliCrashGuardState(dataDir)

  const fingerprintChanged =
    currentFingerprint !== null &&
    state.binaryFingerprint !== null &&
    currentFingerprint !== state.binaryFingerprint

  if (fingerprintChanged) {
    consumedEnvResetGuardPaths.delete(guardPath)
    if (state.trippedAtMs !== null || state.crashTimestampsMs.length > 0) {
      writeRustCliCrashGuardState(
        dataDir,
        {
          schemaVersion: 1,
          binaryPath: options.binaryPath,
          binaryFingerprint: currentFingerprint,
          crashTimestampsMs: [],
          trippedAtMs: null,
          reason: null
        },
        log
      )
      log.info(
        'cli-crash-guard',
        `Rust CLI binary changed; cleared crash guard for ${options.binaryPath}`
      )
    }
    return { allowed: true, binaryFingerprint: currentFingerprint }
  }

  if (state.trippedAtMs !== null) {
    if (isRustCrashGuardResetRequested(env) && !consumedEnvResetGuardPaths.has(guardPath)) {
      consumedEnvResetGuardPaths.add(guardPath)
      writeRustCliCrashGuardState(
        dataDir,
        {
          schemaVersion: 1,
          binaryPath: options.binaryPath,
          binaryFingerprint: currentFingerprint,
          crashTimestampsMs: [],
          trippedAtMs: null,
          reason: null
        },
        log
      )
      log.info(
        'cli-crash-guard',
        `Rust CLI crash guard reset by ${RUST_CLI_CRASH_GUARD_RESET_ENV}; allowing launch`
      )
      return { allowed: true, binaryFingerprint: currentFingerprint }
    }

    return {
      allowed: false,
      binaryFingerprint: currentFingerprint,
      reason:
        state.reason ??
        `Rust CLI crash guard tripped at ${new Date(state.trippedAtMs).toISOString()}; falling back to Node CLI`,
      state
    }
  }

  return { allowed: true, binaryFingerprint: currentFingerprint }
}

/**
 * Records a Rust CLI daemon launch or startup-window crash and trips the circuit breaker
 * once 3 crashes occur within a 60-second sliding window.
 */
export function recordRustCliCrashFailure(
  options: RustCliCrashGuardOptions & {
    binaryPath: string
    binaryFingerprint?: string | null
    reason: string
  }
): RustCliCrashGuardState {
  const dataDir = options.dataDir ?? LODY_DATA_DIR
  const nowMs = (options.now ?? Date.now)()
  const log = options.log ?? getDesktopLog()
  const binaryFingerprint =
    options.binaryFingerprint !== undefined
      ? options.binaryFingerprint
      : computeRustBinaryFingerprint(options.binaryPath)
  const prev = readRustCliCrashGuardState(dataDir)
  const sameBinary =
    binaryFingerprint === null ||
    prev.binaryFingerprint === null ||
    binaryFingerprint === prev.binaryFingerprint
  const windowStart = nowMs - RUST_CLI_CRASH_WINDOW_MS
  const recentCrashes = (sameBinary ? prev.crashTimestampsMs : []).filter(
    (ts) => ts >= windowStart && ts <= nowMs
  )
  recentCrashes.push(nowMs)

  const tripped = recentCrashes.length >= RUST_CLI_CRASH_THRESHOLD
  const nextState: RustCliCrashGuardState = {
    schemaVersion: 1,
    binaryPath: options.binaryPath,
    binaryFingerprint,
    crashTimestampsMs: recentCrashes,
    trippedAtMs: tripped
      ? sameBinary && prev.trippedAtMs !== null
        ? prev.trippedAtMs
        : nowMs
      : null,
    reason: tripped
      ? `Rust CLI crashed ${recentCrashes.length} times within ${RUST_CLI_CRASH_WINDOW_MS / 1000}s (${options.reason}); falling back to Node CLI`
      : null
  }
  writeRustCliCrashGuardState(dataDir, nextState, log)

  if (tripped) {
    log.warn(
      'cli-crash-guard',
      `TRIPPED Rust CLI crash guard (${recentCrashes.length}/${RUST_CLI_CRASH_THRESHOLD} crashes within ${RUST_CLI_CRASH_WINDOW_MS / 1000}s) binary=${options.binaryPath} fingerprint=${binaryFingerprint ?? 'unknown'}: ${options.reason}`
    )
  } else {
    log.warn(
      'cli-crash-guard',
      `Rust CLI startup failure recorded (${recentCrashes.length}/${RUST_CLI_CRASH_THRESHOLD} within ${RUST_CLI_CRASH_WINDOW_MS / 1000}s): ${options.reason}`
    )
  }
  return nextState
}

/**
 * Clears any accumulated Rust CLI crash streak once the daemon confirms healthy startup.
 */
export function recordRustCliHealthyRun(
  options: RustCliCrashGuardOptions & {
    binaryPath: string
    binaryFingerprint?: string | null
  }
): RustCliCrashGuardState {
  const dataDir = options.dataDir ?? LODY_DATA_DIR
  const log = options.log ?? getDesktopLog()
  const current = readRustCliCrashGuardState(dataDir)
  if (current.trippedAtMs === null && current.crashTimestampsMs.length === 0) {
    return current
  }
  const binaryFingerprint =
    options.binaryFingerprint !== undefined
      ? options.binaryFingerprint
      : computeRustBinaryFingerprint(options.binaryPath)
  const nextState: RustCliCrashGuardState = {
    schemaVersion: 1,
    binaryPath: options.binaryPath,
    binaryFingerprint,
    crashTimestampsMs: [],
    trippedAtMs: null,
    reason: null
  }
  writeRustCliCrashGuardState(dataDir, nextState, log)
  log.info(
    'cli-crash-guard',
    `Rust CLI confirmed healthy; cleared ${current.crashTimestampsMs.length} recorded crash(es)`
  )
  return nextState
}

function resolveBundledCliTargetWithGuard(options: BundledCliResolutionOptions = {}): {
  target: BundledCliLaunchTarget | null
  guardFallbackReason?: string
  strictRustError?: string
} {
  const env = options.env ?? process.env
  let guardFallbackReason: string | undefined
  if (isRustCliRuntimeEnabled(env)) {
    const strictRust = isStrictRustCliRuntime(env)
    const envOverride = env.LODY_RUST_CLI_BIN?.trim()
    const rustBin = resolveBundledRustCliBinary(options)
    if (rustBin) {
      const decision = evaluateRustCliCrashGuard({
        binaryPath: rustBin,
        dataDir: options.dataDir ?? LODY_DATA_DIR,
        env,
        now: options.now
      })
      if (decision.allowed) {
        return { target: { kind: 'rust', binaryPath: rustBin } }
      }
      if (strictRust) {
        return {
          target: null,
          strictRustError: `${decision.reason} (Node CLI fallback disabled in strict Rust CLI mode)`
        }
      }
      guardFallbackReason = decision.reason
    } else if (strictRust) {
      return {
        target: null,
        strictRustError: envOverride
          ? `Configured LODY_RUST_CLI_BIN does not exist: ${envOverride} (Node CLI fallback disabled)`
          : `Bundled Rust CLI binary (${BUNDLED_RUST_CLI_BINARY}) not found (Node CLI fallback disabled in strict Rust CLI mode)`
      }
    }
  }
  const nodeEntry = resolveBundledCliEntry(options)
  if (nodeEntry) {
    return { target: { kind: 'node', entryPath: nodeEntry }, guardFallbackReason }
  }
  return { target: null, guardFallbackReason }
}

/**
 * Selects the embedded CLI launch target. Defaults to the Node CLI entry unless
 * `isRustCliRuntimeEnabled` enables Rust, a Rust binary is available, and the
 * local crash guard has not tripped for that binary.
 */
export function resolveBundledCliTarget(
  options: BundledCliResolutionOptions = {}
): BundledCliLaunchTarget | null {
  return resolveBundledCliTargetWithGuard(options).target
}

function resolveBundledCliEntry(options: BundledCliResolutionOptions = {}): string | null {
  const existsSync = options.existsSync ?? fs.existsSync
  const resourcesPath = options.resourcesPath ?? process.resourcesPath
  const appPath = options.appPath ?? app.getAppPath()

  if (resourcesPath) {
    const packagedEntry = join(
      resourcesPath,
      'app.asar.unpacked',
      'resources',
      'cli',
      BUNDLED_CLI_ENTRY_FILE
    )
    if (existsSync(packagedEntry)) {
      return packagedEntry
    }
  }

  const repoRoot = resolveRepoRoot(appPath, existsSync)
  if (repoRoot) {
    const repoEmbeddedEntry = join(
      repoRoot,
      'apps',
      'electron',
      'resources',
      'cli',
      BUNDLED_CLI_ENTRY_FILE
    )
    if (existsSync(repoEmbeddedEntry)) {
      return repoEmbeddedEntry
    }

    const repoDistEntry = join(repoRoot, 'apps', 'cli', 'dist', BUNDLED_CLI_ENTRY_FILE)
    if (existsSync(repoDistEntry)) {
      return repoDistEntry
    }
  }

  if (appPath && !isAsarPath(appPath)) {
    const devEntry = join(appPath, 'resources', 'cli', BUNDLED_CLI_ENTRY_FILE)
    if (existsSync(devEntry)) {
      return devEntry
    }
  }

  return null
}

/** The part of `@loro-dev/loro-repo-engine` main uses; main's bundle does not ship it. */
interface EmbeddedEngine {
  spawnDetachedHost(
    command: string,
    args: string[],
    options: { env: Record<string, string> }
  ): number
}

/**
 * The embedded CLI's separate engine host entry, run as Node. The engine package
 * that starts it is the embedded CLI's own, resolved from its entry: staged under
 * `resources/cli/node_modules` when packaged or synced, the CLI workspace's
 * dependency for a bare `apps/cli/dist` build.
 */
export async function bundledNativeRepoHostLauncher(): Promise<NativeRepoHostLauncher> {
  const entry = resolveBundledCliEntry()
  if (!entry) throw new Error(`Bundled CLI not found (${BUNDLED_CLI_ENTRY_FILE})`)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_NO_ASAR: '1'
  }
  const proxyEnv = hasProxyEnv(env)
    ? {}
    : await resolveSystemProxyEnvCached(buildSystemProxyProbeUrls())
  applyProxyEnvFallback(env, proxyEnv)
  return {
    command: resolveBundledCliRuntime(),
    args: [join(dirname(entry), 'native-repo-host.js')],
    env,
    spawn: (command, args, spawnEnv) =>
      (createRequire(entry)('@loro-dev/loro-repo-engine') as EmbeddedEngine).spawnDetachedHost(
        command,
        args,
        { env: spawnEnv }
      )
  }
}

function resolveBundledCliRuntime(): string {
  if (process.platform !== 'darwin' || !app.isPackaged) {
    return process.execPath
  }

  const executableName = basename(process.execPath)
  const helperExecutable = `${executableName} Helper`
  // Use Electron's signed helper for the packaged CLI so macOS does not create
  // a transient Dock tile for the foreground Lody.app executable.
  const helperPath = resolvePath(
    process.resourcesPath,
    '..',
    'Frameworks',
    `${helperExecutable}.app`,
    'Contents',
    'MacOS',
    helperExecutable
  )

  if (fs.existsSync(helperPath)) {
    return helperPath
  }

  console.warn(
    `[embedded-cli] macOS helper executable not found, falling back to ${process.execPath}`
  )
  return process.execPath
}

function resolveRepoRoot(
  appPath = app.getAppPath(),
  existsSync: (path: string) => boolean = fs.existsSync
): string | null {
  let candidate = appPath
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(candidate, 'pnpm-workspace.yaml'))) {
      return candidate
    }

    const parent = resolvePath(candidate, '..')
    if (parent === candidate) {
      break
    }
    candidate = parent
  }

  return null
}

/**
 * Best-effort signal from `process.on('exit')`, where no later tick runs, so it
 * must be delivered synchronously and cannot escalate or wait. Like Node's
 * default child kill, it asks POSIX trees to exit and force-kills on Windows,
 * where a console-less CLI refuses a graceful `taskkill`.
 */
function signalCliTreeOnExit(child: ChildProcess): void {
  signalChildTreeNowLegacy(
    child,
    process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM',
    { processGroup: EMBEDDED_CLI_PROCESS_GROUP },
    CLI_PROCESS_OPTIONS
  )
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return
  throw new DOMException('CLI launch preparation was canceled', 'AbortError')
}

function assignEnvIfPresent(env: NodeJS.ProcessEnv, key: string, value: string | undefined): void {
  const trimmed = value?.trim()
  if (trimmed) {
    env[key] = trimmed
  }
}

function buildCliRuntimeEnvOverrides(dataDir: string = LODY_DATA_DIR): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    // The public source is shared by local and cloud composition roots. Make
    // the selected platform explicit because the standalone source defaults
    // to local when no selector is present.
    LODY_PLATFORM: mainPlatformKind,
    ...(process.argv.includes('--safe-mode') ? { LODY_PLUGIN_SAFE_MODE: '1' } : {})
  }

  if (isLocalPlatform()) {
    env.LODY_DATA_DIR = dataDir
    return env
  }

  assignEnvIfPresent(env, 'LODY_AUTH_URL', import.meta.env.VITE_CONVEX_DEPLOY_URL)
  assignEnvIfPresent(env, 'LODY_AUTH_SITE_URL', import.meta.env.VITE_CONVEX_SITE_URL)
  assignEnvIfPresent(env, 'LODY_SERVER_URL', import.meta.env.VITE_SERVER_URL)
  assignEnvIfPresent(env, 'SITE_URL', import.meta.env.VITE_SITE_URL)
  assignEnvIfPresent(env, 'LODY_LORO_STREAMS_BASE_URL', import.meta.env.VITE_LORO_STREAMS_BASE_URL)
  assignEnvIfPresent(env, 'LODY_POSTHOG_KEY', import.meta.env.VITE_PUBLIC_POSTHOG_KEY)
  assignEnvIfPresent(env, 'POSTHOG_HOST', import.meta.env.VITE_PUBLIC_POSTHOG_HOST)
  env.LODY_LORO_STREAMS_WS_ENABLED = import.meta.env.VITE_LORO_STREAMS_WS_ENABLED ?? '0'
  // The embedded CLI serves encrypted RPC over iroh only with the same relays and
  // a native module that exists on this host; otherwise it keeps Streams RPC.
  const iroh = desktopIrohConfig({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    env: import.meta.env
  })
  if (iroh) {
    env.LODY_IROH_RELAYS = iroh.relays.urls.join(',')
    if (iroh.relays.token) env.LODY_IROH_RELAY_TOKEN = iroh.relays.token
    env.LODY_IROH_NATIVE_PATH = iroh.file
  }

  return env
}

function buildSystemProxyProbeUrls(): string[] {
  const urls = new Set<string>(['https://registry.npmjs.org'])
  if (!isLocalPlatform()) {
    const serverUrl = import.meta.env.VITE_SERVER_URL?.trim()
    if (serverUrl) {
      urls.add(serverUrl)
    }
    const streamsUrl = (
      import.meta.env.VITE_LORO_STREAMS_BASE_URL ?? process.env.VITE_LORO_STREAMS_BASE_URL
    )?.trim()
    if (streamsUrl) {
      urls.add(streamsUrl)
    }
  }
  return [...urls]
}

/** This process's environment plus the login shell's and the system proxy, for lody-app-server. */
export async function resolveUserProcessEnv(): Promise<NodeJS.ProcessEnv> {
  const [shellEnv, proxyEnv] = await Promise.all([
    getUserShellEnvCachedLegacy().catch((error: unknown) => {
      getDesktopLog().warn('app-server', `login-shell env failed: ${formatUnknownError(error)}`)
      return null
    }),
    hasProxyEnv(process.env) ? {} : resolveSystemProxyEnvCached(buildSystemProxyProbeUrls())
  ])
  const env = { ...process.env, ...shellEnv }
  if (shellEnv !== null && env.LODY_DISABLE_SHELL_ENV === undefined) {
    // Electron already merged the login-shell environment; prevent a second probe in lody-app-server.
    env.LODY_DISABLE_SHELL_ENV = '1'
  }
  applyProxyEnvFallback(env, proxyEnv)
  return env
}

function readElectronSettings(): Record<string, unknown> {
  try {
    if (!fs.existsSync(ELECTRON_SETTINGS_PATH)) {
      return {}
    }
    const raw = fs.readFileSync(ELECTRON_SETTINGS_PATH, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    return parsed as Record<string, unknown>
  } catch {
    return {}
  }
}

function writeElectronSettings(settings: Record<string, unknown>): void {
  try {
    if (!fs.existsSync(LODY_DATA_DIR)) {
      fs.mkdirSync(LODY_DATA_DIR, { recursive: true })
    }
    fs.writeFileSync(ELECTRON_SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf8')
  } catch {
    // best effort
  }
}

function readMachineIdFromCliCredentials(): string | null {
  try {
    if (!fs.existsSync(CLI_CREDENTIALS_PATH)) {
      return null
    }

    const raw = fs.readFileSync(CLI_CREDENTIALS_PATH, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') {
      return null
    }

    const machine = (parsed as { machine?: unknown }).machine
    if (!machine || typeof machine !== 'object') {
      return null
    }

    const machineId = (machine as { machineId?: unknown }).machineId
    if (typeof machineId !== 'string' || !machineId.trim()) {
      return null
    }

    return machineId
  } catch {
    return null
  }
}

export class CliService {
  private readonly trackedCliChildren = new Map<ChildProcess, ProcessHandleLegacy>()
  private readonly cliOutputBuffer: CliOutputEvent[] = []
  private readonly cliStateSenders = new Set<WebContents>()
  private cliStateSenderCleanups?: Map<WebContents, () => void>
  private cliState: ElectronCliState = {
    phase: 'stopped',
    desiredState: 'stopped',
    localAgentEnabled: true,
    updatedAtMs: Date.now(),
    preventSleepEnabled: true
  }
  private cachedMachineId: string | null = null
  // Reused across requests: the clients cache the resolved socket path, so
  // constructing one per call would re-read + re-parse the daemon run file on
  // every request (the renderer data-plane poll issues these continuously).
  private readonly localProbeClient = makeLocalProbeClientAuto({
    runFilePath: LOCAL_DAEMON_RUN_FILE
  })
  private readonly localControlClient = makeLocalControlClientAuto({
    runFilePath: LOCAL_DAEMON_RUN_FILE
  })
  private readonly resolveBootstrapSession: (() => Promise<BootstrapSession | null>) | undefined
  private preventSleepEnabled = true
  // When false, the desktop shell never auto-launches the embedded CLI: it runs
  // purely as a control UI for agents on other machines. Persisted so the choice
  // survives restarts. Defaults to true to preserve the "runs the CLI" behavior.
  private cliAutoStartEnabled = true
  // When true, the managed standalone daemon hosts agents instead of the embedded
  // CLI, so they outlive this process. The Supervisor only attaches to it.
  private keepAgentsRunning = false
  private daemonUpdateChecked = false
  private powerSaveBlockerId: number | null = null
  private supervisor: CliSupervisor | null = null
  private readonly supervisorInstanceId: string
  private readonly executionHost: DesktopExecutionHost | undefined
  private readonly onRuntimeState: ((runtime: CliRuntimeState) => void) | undefined
  private readonly dataDir: string
  private readonly now: () => number
  private readonly supervisorToken = `${randomUUID()}${randomUUID()}`
  private hostLease: LocalCliHostLease | null = null
  /** The last Host acquisition was refused by an endpoint this process may not open. */
  private hostAccessDenied = false
  private lastTracedSupervisorState = ''
  private preCutoverBackupAttempted = false
  private activeRustRun: ActiveRustRun | null = null
  private lastLaunchTarget: BundledCliLaunchTarget | null = null
  private lastLoggedGuardFallbackReason: string | null = null
  private latestProbedRuntime: CliRuntimeState | null = null
  private bindingConflictWorkspaces?: Map<string, IncompatibleE2eeWorkspace>
  private externalCliStateProvider:
    | ((options: {
        readonly localAgentEnabled: boolean
        readonly preventSleepEnabled: boolean
      }) => ElectronCliState | null)
    | null = null
  private readonly cliProbeTrace = createCliProbeTrace({
    getLog: getDesktopLog,
    getChildPid: () => this.supervisor?.getActiveChild()?.pid
  })

  constructor(options: CliServiceOptions = {}) {
    this.resolveBootstrapSession = options.resolveBootstrapSession
    this.executionHost = options.executionHost
    this.onRuntimeState = options.onRuntimeState
    this.dataDir = options.dataDir ?? LODY_DATA_DIR
    this.now = options.now ?? Date.now
    this.supervisorInstanceId = options.executionHost?.instanceId ?? randomUUID()
    const settings = readElectronSettings()
    if (typeof settings.preventSleepEnabled === 'boolean') {
      this.preventSleepEnabled = settings.preventSleepEnabled
    }
    if (typeof settings.cliAutoStartEnabled === 'boolean') {
      this.cliAutoStartEnabled = settings.cliAutoStartEnabled
    }
    this.keepAgentsRunning = settings.keepAgentsRunning === true
    this.cliState.localAgentEnabled = this.cliAutoStartEnabled
    this.cliState.preventSleepEnabled = this.preventSleepEnabled
    this.updatePowerSaveBlocker()
  }

  private ensureSupervisor(): CliSupervisor {
    if (this.supervisor) return this.supervisor

    this.supervisor = new CliSupervisor({
      prepareLaunch: async (signal) => await this.buildLaunchPreparation(signal),
      fetchRuntimeState: async ({ timeoutMs, onTimeout }) => {
        const startedAt = performance.now()
        try {
          const runtime = await Effect.runPromise(
            this.localProbeClient.state({ timeoutMs }).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (error._tag === 'IpcTimeoutError') onTimeout?.()
                  this.cliProbeTrace.failure(error, timeoutMs, performance.now() - startedAt)
                })
              )
            )
          )
          this.latestProbedRuntime = runtime
          this.reconcileBindingConflictsWithRuntime(runtime)
          this.cliProbeTrace.success(runtime, performance.now() - startedAt)
          this.observeRuntimeHealthForRustGuard(runtime)
          return runtime
        } catch {
          return null
        }
      },
      isWorkerAlive: async ({ timeoutMs }) =>
        await isLocalCliWorkerAlive({ timeoutMs, platform: mainPlatformKind }),
      startupProbeIntervalMs: 75,
      decideExit: (result) => {
        const guardState = this.handleActiveRustRunExit(result)
        if (isStrictRustCliRuntime(process.env) && guardState?.trippedAtMs !== null && guardState) {
          return traceEmbeddedCliExitDecision(result, {
            action: 'fatal' as const,
            message: `${guardState.reason ?? 'Rust CLI crashed repeatedly'} (Node CLI fallback disabled in strict Rust CLI mode)`
          })
        }
        return traceEmbeddedCliExitDecision(result, decideEmbeddedCliExit(result))
      },
      processOptions: CLI_PROCESS_OPTIONS,
      existingRuntimePolicy:
        desktopInstallationProfile.releaseChannel === 'nightly' ||
        isStrictRustCliRuntime(process.env)
          ? 'reject'
          : 'attach',
      ownership: this.executionHost?.ownership ?? {
        acquire: async (signal) => {
          if (this.getKeepAgentsRunning()) await this.ensureBackgroundDaemon(signal)
          const result = await acquireLocalCliHostLease({
            instanceId: this.supervisorInstanceId,
            mode: 'electron',
            signal,
            endpoint: LOCAL_CLI_HOST_ENDPOINT
          })
          this.hostAccessDenied = result.status === 'occupied' && result.accessDenied === true
          if (this.hostAccessDenied) {
            return {
              status: 'inaccessible' as const,
              description: desktopHostAccessDeniedMessage()
            }
          }
          if (result.status === 'occupied') {
            return {
              status: 'occupied' as const,
              owner: result.record ?? undefined,
              description: result.record
                ? `Local CLI host is owned by ${result.record.mode} process ${result.record.pid}`
                : 'Another local CLI host owns the runtime'
            }
          }
          this.hostLease = result.lease
          return { status: 'acquired' as const }
        },
        inspect: async () => await inspectLocalCliHost(LOCAL_CLI_HOST_ENDPOINT),
        release: async () => {
          const lease = this.hostLease
          this.hostLease = null
          await lease?.close()
        }
      },
      onStateChange: (state) => {
        this.traceSupervisorState(state)
        const runtime = state.runtime
        if (runtime?.machineId) {
          this.cachedMachineId = runtime.machineId
        }
        if (runtime) {
          this.reconcileBindingConflictsWithRuntime(runtime)
          this.observeRuntimeHealthForRustGuard(runtime)
          this.onRuntimeState?.(runtime)
        }
        this.publishCliState()
        this.updatePowerSaveBlocker()
      }
    })

    return this.supervisor
  }

  /**
   * Records Supervisor transitions in the daily log. A reconnecting runtime can
   * retain its identity; a missing snapshot needs probe or lifecycle evidence.
   */
  private traceSupervisorState(state: SupervisorState): void {
    const runtime = state.runtime
    const summary = `phase=${state.phase} desired=${state.desiredState}${
      runtime
        ? ` runtimePid=${runtime.pid} ownership=${state.runtimeOwnership ?? 'unknown'} hasMachineId=${Boolean(runtime.machineId?.trim())}`
        : ''
    }${state.retryAttempt !== undefined ? ` retryAttempt=${state.retryAttempt}` : ''}${
      state.retryInMs !== undefined ? ` retryInMs=${state.retryInMs}` : ''
    }${state.lastExitCode !== undefined ? ` lastExitCode=${state.lastExitCode}` : ''} message=${
      state.message ?? ''
    }`
    if (summary === this.lastTracedSupervisorState) return
    this.lastTracedSupervisorState = summary
    const level = state.phase === 'fatal' || state.phase === 'offline' ? 'warn' : 'info'
    getDesktopLog()[level]('cli-supervisor', `state ${summary}`)
  }

  private async buildLaunchPreparation(signal: AbortSignal): Promise<PreparedLaunch> {
    this.recordCliMeta('[electron] Preparing CLI autostart\n')
    throwIfAborted(signal)

    // Overlap cloud session bootstrap with the login-shell and system-proxy probes
    // instead of waiting sequentially behind auth HTTP.
    const shellEnvPromise = getUserShellEnvCachedLegacy()
    void shellEnvPromise.catch(() => {})
    const proxyEnvPromise = hasProxyEnv(process.env)
      ? Promise.resolve<NodeJS.ProcessEnv>({})
      : resolveSystemProxyEnvCached(buildSystemProxyProbeUrls())
    void proxyEnvPromise.catch(() => {})

    let bootstrapSession: BootstrapSession | null
    try {
      bootstrapSession = await this.resolveBootstrapSessionForAutoStart()
      throwIfAborted(signal)
    } catch (error) {
      this.recordCliMeta(
        `[electron] Failed to prepare CLI autostart: ${formatUnknownError(error)}\n`
      )
      throw error
    }

    const finalArgs = ['start']
    const envOverrides: NodeJS.ProcessEnv = {
      ...buildCliRuntimeEnvOverrides(this.dataDir),
      [CLI_ELECTRON_BOOTSTRAP_ENV]: '1',
      [LODY_SUPERVISOR_CONTRACT_ENV]: LOCAL_CLI_SUPERVISOR_CONTRACT_VERSION,
      [LODY_SUPERVISOR_PID_ENV]: String(process.pid),
      [LODY_SUPERVISOR_INSTANCE_ID_ENV]: this.supervisorInstanceId,
      [LODY_SUPERVISOR_TOKEN_ENV]: this.supervisorToken
    }
    if (bootstrapSession?.token) {
      envOverrides[CLI_ELECTRON_SESSION_TOKEN_ENV] = bootstrapSession.token
    }
    if (bootstrapSession?.userId) {
      envOverrides[CLI_ELECTRON_SESSION_USER_ID_ENV] = bootstrapSession.userId
    }

    const [shellEnv, proxyEnv] = await Promise.all([shellEnvPromise, proxyEnvPromise])
    throwIfAborted(signal)
    const prepared = await this.prepareBundledCli(finalArgs, {
      envOverrides,
      maxOldSpaceMiB: calculateWorkerMaxOldSpaceMiB(totalmem()),
      signal,
      preResolvedShellEnv: shellEnv,
      preResolvedProxyEnv: proxyEnv,
      supervisorControl: {
        instanceId: this.supervisorInstanceId,
        token: this.supervisorToken
      }
    })
    throwIfAborted(signal)
    return prepared
  }

  setPreventSleepEnabled(enabled: boolean): void {
    this.preventSleepEnabled = enabled
    this.updatePowerSaveBlocker()
    const settings = readElectronSettings()
    settings.preventSleepEnabled = enabled
    writeElectronSettings(settings)
    this.publishCliState()
  }

  getPreventSleepEnabled(): boolean {
    return this.preventSleepEnabled
  }

  getCliAutoStartEnabled(): boolean {
    return this.cliAutoStartEnabled
  }

  /** Display only: lets machine lists name this computer while **Run local agent** is off. */
  getDisabledLocalMachineId(): string | null {
    return this.cliAutoStartEnabled ? null : readMachineIdFromCliCredentials()
  }

  /**
   * Updates and persists the `Run local agent` preference without starting or
   * stopping the legacy supervisor (used when `DesktopHost` owns `lody-daemon`).
   */
  setCliAutoStartPreference(enabled: boolean): void {
    this.cliAutoStartEnabled = enabled
    this.cliState = {
      ...this.cliState,
      localAgentEnabled: enabled,
      updatedAtMs: Date.now()
    }
    const settings = readElectronSettings()
    settings.cliAutoStartEnabled = enabled
    writeElectronSettings(settings)
    this.publishCliState()
  }

  setCliAutoStartEnabled(enabled: boolean): void {
    this.cliAutoStartEnabled = enabled
    const settings = readElectronSettings()
    settings.cliAutoStartEnabled = enabled
    writeElectronSettings(settings)
    this.publishCliState()

    if (enabled) {
      // Re-enabling brings the embedded CLI back up immediately (and on the next
      // launch), so the user doesn't have to restart the app to get a local agent.
      this.startSupervisorIfNeeded()
    } else {
      // Control-only mode: stop the embedded CLI now and keep it stopped on the
      // next launch. The desktop app keeps working as a UI for remote agents.
      void this.terminateAutoStart()
    }
  }

  /** False where this desktop never attaches to a daemon or no daemon release exists. */
  isKeepAgentsRunningSupported(): boolean {
    return (
      process.platform !== 'win32' &&
      !this.executionHost &&
      desktopInstallationProfile.releaseChannel !== 'nightly' &&
      !isStrictRustCliRuntime(process.env) &&
      (!isLocalPlatform() || Boolean(process.env.LODY_RUNTIME_BASE_URL?.trim()))
    )
  }

  getKeepAgentsRunning(): boolean {
    return this.keepAgentsRunning && this.isKeepAgentsRunningSupported()
  }

  /** Rejects, leaving the setting unchanged, when the daemon cannot be downloaded or stopped. */
  async setKeepAgentsRunning(enabled: boolean): Promise<void> {
    if (!this.isKeepAgentsRunningSupported() || enabled === this.keepAgentsRunning) return
    // Agents keep running in the embedded CLI until the download has succeeded.
    if (enabled) await this.runDaemonCommand(['ensure', '--download-only'])
    const supervisor = this.ensureSupervisor()
    try {
      await supervisor.stop()
      if (!enabled) await this.runDaemonCommand(['stop'])
      const settings = readElectronSettings()
      settings.keepAgentsRunning = enabled
      writeElectronSettings(settings)
      this.keepAgentsRunning = enabled
    } finally {
      if (this.cliAutoStartEnabled) await supervisor.start()
    }
  }

  /**
   * Starts the managed daemon when no Host runs, for the Supervisor to attach to.
   * On failure the Supervisor goes on to run the embedded CLI, so agents still work.
   */
  private async ensureBackgroundDaemon(signal: AbortSignal): Promise<void> {
    const report = (error: unknown): void =>
      getDesktopLog().warn('cli-daemon', `daemon ensure failed: ${formatUnknownError(error)}`)
    try {
      if (!(await inspectLocalCliHost(LOCAL_CLI_HOST_ENDPOINT))) {
        await this.runDaemonCommand(['ensure'], signal)
      }
    } catch (error) {
      report(error)
      return
    }
    // A daemon that outlived an app update still runs the old release. This queues
    // its update, which waits for active work.
    if (this.daemonUpdateChecked || signal.aborted) return
    this.daemonUpdateChecked = true
    void this.runDaemonCommand(['ensure']).catch(report)
  }

  private async runDaemonCommand(args: string[], signal?: AbortSignal): Promise<void> {
    const envOverrides = buildCliRuntimeEnvOverrides(this.dataDir)
    // The daemon outlives this app bundle, which an update replaces.
    delete envOverrides.LODY_IROH_NATIVE_PATH
    if (args[0] === 'ensure') {
      const session = await this.resolveBootstrapSessionForAutoStart()
      if (session?.token) envOverrides[CLI_ELECTRON_SESSION_TOKEN_ENV] = session.token
      if (session?.userId) envOverrides[CLI_ELECTRON_SESSION_USER_ID_ENV] = session.userId
    }
    const result = await this.run(['daemon', ...args], {
      envOverrides,
      signal,
      onSpawn: (child) => {
        const stop = () =>
          this.trackedCliChildren.get(child)?.terminate({ graceMs: 2_000, killWaitMs: 5_000 })
        signal?.addEventListener('abort', () => void stop()?.catch(() => {}), { once: true })
      }
    })
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || `lody daemon ${args[0]} exited with ${result.code}`)
    }
  }

  setExternalCliStateProvider(
    provider:
      | ((options: {
          readonly localAgentEnabled: boolean
          readonly preventSleepEnabled: boolean
        }) => ElectronCliState | null)
      | null
  ): void {
    this.externalCliStateProvider = provider
    this.publishCliState()
  }

  syncExternalCliState(): void {
    this.publishCliState()
  }

  getCliState(): ElectronCliState {
    return (
      this.externalCliStateProvider?.({
        localAgentEnabled: this.cliAutoStartEnabled,
        preventSleepEnabled: this.preventSleepEnabled
      }) ?? this.cliState
    )
  }

  getActiveLaunchTarget(): BundledCliLaunchTarget | null {
    return this.lastLaunchTarget
  }

  isActiveRustRunHealthConfirmed(): boolean {
    return this.activeRustRun?.confirmedHealthy === true
  }

  attachCliStateSender(sender: WebContents | undefined): void {
    if (!sender) return
    if (isWebContentsUnavailable(sender)) {
      this.detachCliStateSender(sender)
      return
    }

    if (!this.cliStateSenders.has(sender)) {
      this.cliStateSenders.add(sender)
      const onDestroyed = (): void => this.detachCliStateSender(sender)
      const cleanups = (this.cliStateSenderCleanups ??= new Map())
      cleanups.set(sender, () => removeWebContentsListener(sender, 'destroyed', onDestroyed))
      try {
        sender.once('destroyed', onDestroyed)
      } catch {
        this.detachCliStateSender(sender)
        return
      }
    }

    this.deliverCliState(sender, this.getCliState())
  }

  private detachCliStateSender(sender: WebContents): void {
    this.cliStateSenders.delete(sender)
    const cleanup = this.cliStateSenderCleanups?.get(sender)
    if (cleanup) {
      this.cliStateSenderCleanups?.delete(sender)
      cleanup()
    }
  }

  private deliverCliState(sender: WebContents, state: ElectronCliState): void {
    const result = sendToWebContents(sender, 'cli.state', state)
    if (result.status === 'disposed') {
      this.detachCliStateSender(sender)
      return
    }
    if (result.status === 'failed') {
      console.error('[CLI] failed to send cli.state to renderer', result.error)
    }
  }

  async restartAutoStart(): Promise<RestartCliResult> {
    if (!this.cliAutoStartEnabled) {
      return { ok: false }
    }
    this.clearActiveRustRun()
    this.latestProbedRuntime = null
    this.bindingConflictWorkspaces?.clear()
    const supervisor = this.ensureSupervisor()
    try {
      if (this.getKeepAgentsRunning()) {
        try {
          await supervisor.stop()
          await this.runDaemonCommand(['stop'])
        } finally {
          await supervisor.start()
        }
      } else {
        await supervisor.restart()
      }
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  async terminateAutoStart(): Promise<TerminateCliResult> {
    const supervisor = this.supervisor
    this.clearActiveRustRun()
    this.latestProbedRuntime = null
    this.bindingConflictWorkspaces?.clear()
    this.clearMachineIdCache()

    if (!supervisor) {
      this.publishCliState()
      return { ok: true }
    }

    try {
      this.recordCliMeta('[electron] CLI terminate requested\n')
      await supervisor.stop()
      try {
        if (this.getKeepAgentsRunning()) await this.runDaemonCommand(['stop'])
      } finally {
        // Manual termination keeps observing an external CLI only while local
        // agents remain enabled. Disabling the setting is an explicit
        // control-only mode and must not retain a background probe loop.
        if (this.cliAutoStartEnabled) {
          supervisor.startProbing()
        }
        this.updatePowerSaveBlocker()
        this.publishCliState()
      }
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  getOutputBacklog(): CliOutputEvent[] {
    return this.cliOutputBuffer
  }

  private clearMachineIdCache(): void {
    this.cachedMachineId = null
  }

  async getLocalMachineId(options?: MachineIdLookupOptions): Promise<string | null> {
    if (!this.cliAutoStartEnabled) {
      return null
    }
    if (!options?.forceRefresh && this.cachedMachineId) {
      return this.cachedMachineId
    }

    try {
      const health = await Effect.runPromise(
        this.localProbeClient.health({ timeoutMs: LOCAL_PROBE_TIMEOUT_MS })
      )
      this.cachedMachineId = health.machineId
      return health.machineId
    } catch {
      const fallbackMachineId = readMachineIdFromCliCredentials()
      if (fallbackMachineId) {
        this.cachedMachineId = fallbackMachineId
      }
      return fallbackMachineId
    }
  }

  async resetLocalE2eeIdentity(message: LocalE2eeResetRequest) {
    if (!this.cliAutoStartEnabled) throw new Error('e2ee_local_agent_disabled')
    const response = await Effect.runPromise(
      this.localControlClient.e2eeReset(message, { timeoutMs: 30_000 })
    )
    this.bindingConflictWorkspaces?.delete(message.workspaceId)
    await this.refreshRuntimeState?.()
    return response
  }

  async prepareLocalE2eeDevice(message: LocalE2eePrepareRequest) {
    if (!this.cliAutoStartEnabled) throw new Error('e2ee_local_agent_disabled')
    return Effect.runPromise(
      this.localControlClient.e2eePrepare(message, { timeoutMs: 30_000 }).pipe(
        Effect.mapError((error) => {
          if (error.message === 'e2ee_binding_conflict') {
            this.recordBindingConflictWorkspace(message.workspaceId, error.message)
          }
          const recognized =
            LocalE2eeRecoveryFailureSchema.safeParse({ ok: false, error: error.message }).success ||
            LocalE2eePairingFailureSchema.safeParse({ ok: false, error: error.message }).success
          return new Error(
            recognized
              ? error.message
              : error._tag === 'IpcTimeoutError'
                ? 'e2ee_local_agent_pending'
                : 'e2ee_local_agent_unavailable',
            { cause: error }
          )
        })
      )
    )
  }

  async sendRemoteSessionControl(
    request: Extract<LocalMachineRpcRequest, { method: 'session/cancel' | 'session/steer' }>
  ) {
    const denied = { ok: false as const, error: 'session_control_unavailable' }
    if (isLocalPlatform() || !this.cliAutoStartEnabled) return denied
    try {
      const machineId = await this.getLocalMachineId()
      if (!machineId || machineId === request.machineId) return denied
      const session = await this.resolveBootstrapSessionForAutoStart()
      if (
        !this.cliAutoStartEnabled ||
        !session?.userId ||
        (request.method === 'session/steer' && request.params.userId !== session.userId)
      )
        return denied
      const response = await Effect.runPromise(
        this.localControlClient.machineRpcProxy(
          {
            requesterMachineId: machineId,
            requesterUserId: session.userId,
            verifiedSessionControl: true,
            request
          },
          { timeoutMs: 40_000 }
        )
      )
      if (!response.ok) return denied
      const result = response.result
      if (!result || typeof result !== 'object' || !('type' in result)) return denied
      if (
        request.method === 'session/cancel' &&
        result.type === 'session/cancel_response' &&
        result.sessionId === request.params.sessionId
      )
        return {
          ok: true as const,
          result: result.error ? { ...result, error: 'session_control_unconfirmed' } : result
        }
      if (
        request.method === 'session/steer' &&
        result.type === 'session/steer_response' &&
        result.sessionId === request.params.sessionId &&
        result.userTurnId === request.params.userTurnId
      )
        return {
          ok: true as const,
          result: result.error ? { ...result, error: 'session_control_unconfirmed' } : result
        }
    } catch {
      return denied
    }
    return denied
  }

  async sendLocalWorkspaceControl(message: LocalWorkspaceControlRequest) {
    return await Effect.runPromise(
      this.localControlClient.localWorkspaceControl(message, { timeoutMs: 30_000 })
    )
  }

  async sendLocalAutomationControl(message: AutomationControlRequest) {
    return await Effect.runPromise(this.localControlClient.automationControl(message))
  }

  async activateLocalE2eeDevice(message: LocalE2eeActivateRequest) {
    if (!this.cliAutoStartEnabled) throw new Error('e2ee_local_agent_disabled')
    const response = await Effect.runPromise(
      this.localControlClient.e2eeActivate(message, { timeoutMs: 45_000 }).pipe(
        Effect.mapError((error) => {
          if (error.message === 'e2ee_binding_conflict') {
            this.recordBindingConflictWorkspace(message.workspaceId, error.message)
          }
          const recognized = LocalE2eePairingFailureSchema.safeParse({
            ok: false,
            error: error.message
          }).success
          return new Error(
            recognized
              ? error.message
              : error._tag === 'IpcTimeoutError'
                ? 'e2ee_local_agent_pending'
                : 'e2ee_local_agent_unavailable',
            { cause: error }
          )
        })
      )
    )
    this.bindingConflictWorkspaces?.delete(message.workspaceId)
    void this.refreshRuntimeState?.()
    return response
  }

  getIncompatibleE2eeWorkspaces(): IncompatibleE2eeWorkspace[] {
    return extractIncompatibleE2eeWorkspaces(this.cliState)
  }

  async probeLocalDaemonState(): Promise<CliRuntimeState | null> {
    if (!this.localProbeClient) return null
    try {
      return await Effect.runPromise(
        this.localProbeClient.state({ timeoutMs: LOCAL_PROBE_TIMEOUT_MS })
      )
    } catch {
      return null
    }
  }

  async refreshRuntimeState(): Promise<CliRuntimeState | null> {
    if (!this.cliAutoStartEnabled || !this.localProbeClient) return null
    try {
      const runtime = await Effect.runPromise(
        this.localProbeClient.state({ timeoutMs: LOCAL_PROBE_TIMEOUT_MS })
      )
      this.latestProbedRuntime = runtime
      this.reconcileBindingConflictsWithRuntime(runtime)
      this.observeRuntimeHealthForRustGuard(runtime)
      this.onRuntimeState?.(runtime)
      this.publishCliState()
      return runtime
    } catch {
      return null
    }
  }

  private recordBindingConflictWorkspace(workspaceId: string, detail: string): void {
    const conflicts = (this.bindingConflictWorkspaces ??= new Map())
    conflicts.set(workspaceId, {
      workspaceId,
      detail,
      source: 'pairing_conflict'
    })
    this.publishCliState()
    void this.refreshRuntimeState?.()
  }

  private reconcileBindingConflictsWithRuntime(runtime: CliRuntimeState): void {
    const conflicts = this.bindingConflictWorkspaces
    if (!conflicts || conflicts.size === 0) return
    const e2ee = (runtime as { e2ee?: { workspaces?: unknown } }).e2ee
    if (!e2ee || !Array.isArray(e2ee.workspaces)) return
    for (const item of e2ee.workspaces) {
      if (!item || typeof item !== 'object') continue
      const ws = item as { workspaceId?: unknown; state?: unknown }
      if (typeof ws.workspaceId !== 'string') continue
      if (ws.state && ws.state !== 'local_data_incompatible') {
        conflicts.delete(ws.workspaceId)
      }
    }
  }

  async sendLocalSessionControl(
    message: LocalSessionControlRequest,
    options: {
      onResponse?: (response: LocalSessionControlResponse) => void
    } = {}
  ): Promise<SendLocalSessionControlResult> {
    if (!isLocalSessionControlRequest(message)) {
      return { ok: false, error: 'invalid_request' }
    }

    const timeoutMs = resolveLocalSessionControlTimeoutMs(message)

    try {
      return await Effect.runPromise(
        this.localControlClient
          .sessionControl(message, { timeoutMs, onResponse: options.onResponse })
          .pipe(
            Effect.map((responses): SendLocalSessionControlResult => ({
              ok: true,
              responses
            })),
            Effect.catchTag('IpcTimeoutError', () =>
              Effect.succeed({ ok: false as const, error: 'request_timeout' })
            ),
            Effect.catchTag('IpcProtocolError', (error) =>
              Effect.succeed({
                ok: false as const,
                error: error.errorCode ?? 'invalid_response'
              })
            )
          )
      )
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  async sendLocalMachineRpc(message: LocalMachineRpcRequest): Promise<SendLocalMachineRpcResult> {
    if (!LocalMachineRpcRequestSchema.safeParse(message).success) {
      return { ok: false, error: 'invalid_request' }
    }
    const isCodeCollabV3 = isCodeCollabV3Method(message.method)
    if (isCodeCollabV3) {
      if (!this.cliAutoStartEnabled) {
        return { ok: false, error: 'local_agent_disabled' }
      }
      if (measureCodeCollabV3MessageBytes(message) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES) {
        return { ok: false, error: 'invalid_request' }
      }
    }

    try {
      const result = await Effect.runPromise(
        this.localControlClient
          .machineRpc(message, { timeoutMs: message.timeoutMs ?? 30_000 })
          .pipe(
            Effect.catchTag('IpcTimeoutError', () =>
              Effect.succeed({ ok: false as const, error: 'request_timeout' })
            ),
            Effect.catchTag('IpcProtocolError', (error) =>
              Effect.succeed({ ok: false as const, error: error.message })
            )
          )
      )

      if (!result.ok && result.error === 'machine_mismatch') {
        this.clearMachineIdCache()
      }
      if (
        isCodeCollabV3 &&
        measureCodeCollabV3MessageBytes(result) > CODE_COLLAB_V3_MAX_MESSAGE_BYTES
      ) {
        return { ok: false, error: 'response_too_large' }
      }

      return result
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  /** Workspace bundles can take as long as the whole workspace; the daemon replies once. */
  async sendWorkspaceBundleControl(
    message: WorkspaceBundleControlRequest
  ): Promise<WorkspaceBundleControlResponse> {
    const response = await Effect.runPromise(
      this.localControlClient.workspaceBundleControl(message, {
        timeoutMs: WORKSPACE_BUNDLE_TIMEOUT_MS
      })
    )
    if (!response.ok && response.error === 'machine_mismatch') this.clearMachineIdCache()
    return response
  }

  async sendLocalProjectControl(
    message: LocalProjectControlRequest
  ): Promise<SendLocalProjectControlResult> {
    const requestType = message.type
    if (!isLocalProjectControlRequest(message)) {
      return {
        ok: false,
        type: requestType,
        error: 'invalid_request',
        message: 'Invalid local project control request payload'
      }
    }

    const timeoutMs = resolveLocalProjectControlTimeoutMs(message.type)

    try {
      const payload = await Effect.runPromise(
        this.localControlClient.projectControl(message, { timeoutMs }).pipe(
          Effect.catchTag('IpcTimeoutError', () =>
            Effect.succeed({
              ok: false,
              type: message.type,
              error: 'daemon_unavailable',
              message: `Local project control request timed out after ${timeoutMs}ms`
            } satisfies LocalProjectControlResponse)
          ),
          Effect.catchTag('IpcProtocolError', (error) =>
            Effect.succeed({
              ok: false,
              type: message.type,
              error: 'invalid_response',
              message: error.message
            } satisfies LocalProjectControlResponse)
          )
        )
      )

      if (!payload.ok && payload.error === 'machine_mismatch') {
        this.clearMachineIdCache()
      }

      return payload as LocalProjectControlResponse
    } catch (error) {
      return {
        ok: false,
        type: message.type,
        error: 'daemon_unavailable',
        message: error instanceof Error ? error.message : String(error)
      }
    }
  }

  killAllProcesses(): void {
    this.clearActiveRustRun()
    this.latestProbedRuntime = null
    this.bindingConflictWorkspaces?.clear()
    if (this.supervisor) {
      void this.supervisor.stop()
      this.supervisor = null
    }
    this.clearMachineIdCache()
    for (const child of this.trackedCliChildren.keys()) {
      try {
        child.stdin?.destroy()
      } catch {}
      signalCliTreeOnExit(child)
    }
    this.trackedCliChildren.clear()
    this.updatePowerSaveBlocker()
    this.publishCliState()
  }

  /**
   * Gracefully terminate the embedded CLI for app quit, then guarantee it is dead.
   *
   * `killAllProcesses()` never waits, so on Command+Q the app would exit while
   * the CLI was still shutting down — orphaning it holding the local
   * probe/session-control ports and the terminal socket, which then breaks the
   * next launch. Here every tracked CLI process tree gets SIGTERM, up to
   * `graceMs` for a clean exit, then SIGKILL; a tree that is still running
   * after that bounded wait fails quit instead of being orphaned.
   */
  async shutdownForQuit(graceMs = CLI_QUIT_GRACE_MS): Promise<void> {
    this.clearActiveRustRun()
    this.latestProbedRuntime = null
    this.bindingConflictWorkspaces?.clear()
    let supervisorFailure: unknown
    if (this.supervisor) {
      // Stop polling/retry first so the supervisor does not relaunch the child
      // after we signal it. (This also asks its active child to shut down.)
      // A failed stop keeps the supervisor: it still owns the child and host
      // lease, so quit fails and recovery retries this same owner.
      try {
        await this.supervisor.stop({ terminationGraceMs: graceMs })
        this.supervisor = null
      } catch (error) {
        console.error('[Electron] Supervisor shutdown barrier failed', error)
        supervisorFailure = error
      }
    }
    this.clearMachineIdCache()

    const survivors = await this.terminateTrackedCliChildren({
      graceMs,
      killWaitMs: CLI_FORCE_KILL_WAIT_MS
    })
    this.updatePowerSaveBlocker()
    this.publishCliState()
    if (supervisorFailure !== undefined) throw supervisorFailure
    if (survivors.length > 0) {
      const error = new Error(
        `Embedded CLI did not confirm exit after SIGKILL (${survivors.join('; ')})`
      )
      console.error('[Electron]', error.message)
      throw error
    }
  }

  /** Terminate every tracked CLI tree in parallel; resolves with each survivor's reason. */
  private async terminateTrackedCliChildren(policy: TerminationPolicy): Promise<string[]> {
    const outcomes = await Promise.allSettled(
      Array.from(this.trackedCliChildren.values(), (handle) => handle.terminate(policy))
    )
    const survivors = outcomes.flatMap((outcome) =>
      outcome.status === 'rejected' ? [formatUnknownError(outcome.reason)] : []
    )
    for (const survivor of survivors) {
      getDesktopLog().warn('cli', `embedded CLI survived termination: ${survivor}`)
    }
    return survivors
  }

  autoStart(sender: WebContents | undefined): void {
    this.attachCliStateSender(sender)

    // Control-only mode deliberately ignores even an externally started CLI.
    // The renderer switches to its cloud transport, so retaining a supervisor
    // probe here only creates a false reconnecting state and background work.
    if (!this.cliAutoStartEnabled) {
      return
    }

    this.startSupervisorIfNeeded()
  }

  private startSupervisorIfNeeded(): void {
    const supervisor = this.ensureSupervisor()
    void supervisor.start()
  }

  async run(args: string[], options?: CliRunOptions): Promise<CliRunResult> {
    const prepared = await this.prepareBundledCli(args, options)
    throwIfAborted(options?.signal)
    return await prepared.spawn().result
  }

  /** Retained only for `getOutputBacklog`; no renderer subscribes to CLI output. */
  private recordCliOutput(event: CliOutputEvent): void {
    this.cliOutputBuffer.push(event)
    if (this.cliOutputBuffer.length > CLI_OUTPUT_BUFFER_MAX_EVENTS) {
      this.cliOutputBuffer.splice(0, this.cliOutputBuffer.length - CLI_OUTPUT_BUFFER_MAX_EVENTS)
    }
  }

  private recordCliMeta(chunk: string): void {
    this.recordCliOutput({ runId: randomUUID(), stream: 'meta', chunk })
  }

  private spawnCli(
    command: string,
    args: string[],
    spawnOptions: SpawnOptions,
    options?: CliRunOptions
  ): LaunchHandle {
    throwIfAborted(options?.signal)
    const runId = randomUUID()
    this.recordCliOutput({
      runId,
      stream: 'meta',
      chunk: `$ ${formatCommandForDisplay(command, args)}\n`
    })

    const processHandle = startProcessLegacy(
      {
        command,
        args,
        options: { ...spawnOptions, shell: shouldUseWindowsShell(command) },
        processGroup: EMBEDDED_CLI_PROCESS_GROUP
      },
      CLI_PROCESS_OPTIONS
    )
    const { child } = processHandle
    this.trackedCliChildren.set(child, processHandle)
    options?.onSpawn?.(child)

    const result = new Promise<CliRunResult>((resolvePromise, reject) => {
      let stdout = ''
      let stderr = ''
      let processError: Error | null = null

      child.stdout?.on('data', (chunk) => {
        const text = String(chunk)
        stdout = appendOutputTail(stdout, text)
        this.recordCliOutput({ runId, stream: 'stdout', chunk: text })
      })

      child.stderr?.on('data', (chunk) => {
        const text = String(chunk)
        stderr = appendOutputTail(stderr, text)
        this.recordCliOutput({ runId, stream: 'stderr', chunk: text })
      })

      child.once('error', (error) => {
        processError = error
      })
      child.once('close', (code, signal) => {
        this.trackedCliChildren.delete(child)
        this.recordCliOutput({
          runId,
          stream: 'meta',
          chunk: `\n[cli exited: ${code ?? 'null'}]\n`
        })
        options?.onClose?.({
          child,
          code,
          signal: signal ?? null,
          stdout,
          stderr
        })
        if (processError) {
          reject(processError)
        } else {
          const exitResult: CliRunResult = {
            code,
            signal: signal ?? null,
            stdout,
            stderr
          }
          exitResult.terminationKind = isV8OutOfMemoryExit(exitResult)
            ? 'v8_oom'
            : signal
              ? 'signal'
              : 'exit'
          resolvePromise(exitResult)
        }
      })
    })

    const shutdownStrategy =
      options?.shutdownStrategy ?? (options?.supervisorControl ? 'node-ipc' : undefined)

    return {
      child,
      result,
      processGroup: EMBEDDED_CLI_PROCESS_GROUP,
      ...(shutdownStrategy === 'stdin-eof'
        ? {
            requestShutdown: async () => {
              const stdin = child.stdin
              if (!stdin || stdin.destroyed || stdin.writableEnded) {
                throw new Error('CLI managed stdin channel is unavailable')
              }
              await new Promise<void>((resolve, reject) => {
                let settled = false
                const finish = (error?: Error | null) => {
                  if (settled) return
                  settled = true
                  stdin.off('error', onError)
                  if (error) reject(error)
                  else resolve()
                }
                const onError = (error: Error) => finish(error)
                stdin.once('error', onError)
                stdin.end(() => finish())
              })
            }
          }
        : shutdownStrategy === 'node-ipc' && options?.supervisorControl
          ? {
              requestShutdown: async () => {
                if (!child.connected) {
                  throw new Error('CLI supervisor IPC channel is not connected')
                }
                await new Promise<void>((resolve, reject) => {
                  child.send(
                    {
                      type: 'lody/supervisor-shutdown',
                      instanceId: options.supervisorControl?.instanceId,
                      token: options.supervisorControl?.token
                    },
                    (error) => (error ? reject(error) : resolve())
                  )
                })
              }
            }
          : {})
    }
  }

  private clearActiveRustRun(): void {
    const run = this.activeRustRun
    if (!run) return
    if (run.stabilityTimer) {
      clearTimeout(run.stabilityTimer)
      run.stabilityTimer = null
    }
    this.activeRustRun = null
  }

  private confirmActiveRustRunHealthy(run: ActiveRustRun): void {
    if (this.activeRustRun !== run || run.confirmedHealthy) return
    run.confirmedHealthy = true
    if (run.stabilityTimer) {
      clearTimeout(run.stabilityTimer)
      run.stabilityTimer = null
    }
    this.lastLoggedGuardFallbackReason = null
    recordRustCliHealthyRun({
      binaryPath: run.binaryPath,
      binaryFingerprint: run.binaryFingerprint,
      dataDir: this.dataDir,
      now: this.now,
      log: getDesktopLog()
    })
  }

  private observeRuntimeHealthForRustGuard(runtime: CliRuntimeState): void {
    const run = this.activeRustRun
    if (!run || run.confirmedHealthy) return
    if (run.child.pid !== undefined && runtime.pid !== run.child.pid) {
      getDesktopLog().warn(
        'cli-crash-guard',
        `probe observed pid=${runtime.pid} while active Rust CLI pid=${run.child.pid}; waiting for target process`
      )
      return
    }
    if (
      runtime.pid === run.child.pid &&
      (runtime.phase === 'running' || runtime.startupStage === 'ready')
    ) {
      run.verifiedPid = runtime.pid
      this.confirmActiveRustRunHealthy(run)
    }
  }

  private handleActiveRustRunExit(result: CliRunResult): RustCliCrashGuardState | null {
    const run = this.activeRustRun
    if (!run) return null
    this.clearActiveRustRun()
    if (
      result.code === CLI_EXIT_CODE_AUTH_FAILURE ||
      result.code === CLI_EXIT_CODE_RETRYABLE_STARTUP
    ) {
      return null
    }
    const uptimeMs = Math.max(0, this.now() - run.startedAtMs)
    if (uptimeMs >= RUST_CLI_STABILITY_WINDOW_MS) {
      return null
    }
    const reason =
      result.signal !== undefined && result.signal !== null
        ? `signal ${result.signal}`
        : result.code !== null
          ? `exit code ${result.code}`
          : result.stderr.trim() || 'spawn error'
    const state = recordRustCliCrashFailure({
      binaryPath: run.binaryPath,
      binaryFingerprint: run.binaryFingerprint,
      dataDir: this.dataDir,
      reason,
      now: this.now,
      log: getDesktopLog()
    })
    if (state.trippedAtMs !== null && state.reason) {
      this.recordCliMeta(`[electron] ${state.reason}\n`)
    }
    return state
  }

  private async prepareBundledCli(
    args: string[],
    options?: CliRunOptions
  ): Promise<PreparedLaunch> {
    throwIfAborted(options?.signal)
    const { target, guardFallbackReason, strictRustError } = resolveBundledCliTargetWithGuard({
      dataDir: this.dataDir,
      now: this.now
    })
    if (strictRustError) {
      getDesktopLog().error('cli-crash-guard', strictRustError)
      this.recordCliMeta(`[electron] ${strictRustError}\n`)
      throw new Error(strictRustError)
    }
    if (
      guardFallbackReason &&
      args[0] === 'start' &&
      guardFallbackReason !== this.lastLoggedGuardFallbackReason
    ) {
      this.lastLoggedGuardFallbackReason = guardFallbackReason
      getDesktopLog().warn('cli-crash-guard', guardFallbackReason)
      this.recordCliMeta(`[electron] ${guardFallbackReason}\n`)
    }
    if (!target) {
      throw new Error(
        isRustCliRuntimeEnabled()
          ? `Bundled CLI not found (${BUNDLED_RUST_CLI_BINARY} / ${BUNDLED_CLI_ENTRY_FILE}). Build the Rust CLI with \`cargo build --manifest-path apps/cli-rs/Cargo.toml --bin lody\` or build the Node CLI with \`pnpm --dir apps/cli run build\`.`
          : `Bundled CLI not found (${BUNDLED_CLI_ENTRY_FILE}). Build the CLI with \`pnpm --dir apps/cli run build\`, then sync it with \`pnpm --dir apps/electron run sync:cli\`.`
      )
    }
    this.lastLaunchTarget = target

    const shellEnvPromise =
      options?.preResolvedShellEnv !== undefined
        ? Promise.resolve(options.preResolvedShellEnv)
        : getUserShellEnvCachedLegacy()
    const proxyEnvPromise =
      options?.preResolvedProxyEnv !== undefined
        ? Promise.resolve(options.preResolvedProxyEnv)
        : hasProxyEnv(process.env)
          ? Promise.resolve<NodeJS.ProcessEnv>({})
          : resolveSystemProxyEnvCached(buildSystemProxyProbeUrls())
    const [shellEnv, proxyEnv] = await Promise.all([shellEnvPromise, proxyEnvPromise])
    throwIfAborted(options?.signal)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(shellEnv ?? {}),
      ...nativeEngineDaemonEnv(),
      ...appServerCutoverChildEnv(),
      ...(options?.envOverrides ?? {}),
      ...(target.kind === 'node' ? { ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1' } : {})
    }
    if (shellEnv !== null && env.LODY_DISABLE_SHELL_ENV === undefined) {
      // Electron already resolved and merged the user's login-shell environment;
      // avoid spawning a redundant second interactive shell inside the embedded CLI.
      env.LODY_DISABLE_SHELL_ENV = '1'
    }
    delete env.LODY_DAEMON_SUPERVISED
    applyProxyEnvFallback(env, proxyEnv)
    throwIfAborted(options?.signal)

    if (target.kind === 'rust') {
      const isDaemonStart = args[0] === 'start'
      const isManagedDaemonStart = isDaemonStart && Boolean(options?.supervisorControl)
      const launchArgs =
        isManagedDaemonStart && !args.includes(RUST_CLI_MANAGED_EOF_FLAG)
          ? [...args, RUST_CLI_MANAGED_EOF_FLAG]
          : args
      if (isDaemonStart && !this.preCutoverBackupAttempted) {
        this.preCutoverBackupAttempted = true
        backupSqliteBeforeRustCutover({
          dataDir: this.dataDir,
          now: this.now,
          log: getDesktopLog()
        })
      }
      const binaryFingerprint = isDaemonStart
        ? computeRustBinaryFingerprint(target.binaryPath)
        : null
      return {
        spawn: () => {
          if (!isDaemonStart) {
            return traceEmbeddedCliProcess(
              this.spawnCli(
                target.binaryPath,
                launchArgs,
                {
                  env,
                  windowsHide: true,
                  stdio: ['ignore', 'pipe', 'pipe']
                },
                options
              ),
              {
                runtime: 'rust',
                subcommand: args[0] ?? '(none)',
                argCount: launchArgs.length
              }
            )
          }

          this.clearActiveRustRun()
          let activeRun: ActiveRustRun | null = null
          const wrappedOptions: CliRunOptions = {
            ...options,
            shutdownStrategy: isManagedDaemonStart ? 'stdin-eof' : undefined,
            onClose: (payload) => {
              if (activeRun?.stabilityTimer) {
                clearTimeout(activeRun.stabilityTimer)
                activeRun.stabilityTimer = null
              }
              options?.onClose?.(payload)
            }
          }
          let handle: LaunchHandle
          try {
            handle = this.spawnCli(
              target.binaryPath,
              launchArgs,
              {
                env,
                windowsHide: true,
                stdio: isManagedDaemonStart ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe']
              },
              wrappedOptions
            )
          } catch (error) {
            recordRustCliCrashFailure({
              binaryPath: target.binaryPath,
              binaryFingerprint,
              dataDir: this.dataDir,
              reason: formatUnknownError(error),
              now: this.now,
              log: getDesktopLog()
            })
            throw error
          }

          activeRun = {
            child: handle.child,
            binaryPath: target.binaryPath,
            binaryFingerprint,
            startedAtMs: this.now(),
            confirmedHealthy: false,
            verifiedPid: null,
            stabilityTimer: null
          }
          const stabilityTimer = setTimeout(() => {
            if (
              activeRun &&
              activeRun.child.exitCode == null &&
              activeRun.child.signalCode == null
            ) {
              this.confirmActiveRustRunHealthy(activeRun)
            }
          }, RUST_CLI_STABILITY_WINDOW_MS)
          stabilityTimer.unref?.()
          activeRun.stabilityTimer = stabilityTimer
          this.activeRustRun = activeRun

          if (!options?.supervisorControl) {
            void handle.result.then(
              (result) => {
                if (result.code !== 0 || result.signal) {
                  this.handleActiveRustRunExit(result)
                } else {
                  this.clearActiveRustRun()
                }
              },
              (error: unknown) => {
                this.handleActiveRustRunExit({
                  code: null,
                  stdout: '',
                  stderr: formatUnknownError(error)
                })
              }
            )
          }

          return traceEmbeddedCliProcess(handle, {
            runtime: 'rust',
            subcommand: args[0] ?? '(none)',
            argCount: launchArgs.length
          })
        }
      }
    }

    return {
      spawn: () =>
        traceEmbeddedCliProcess(
          this.spawnCli(
            resolveBundledCliRuntime(),
            [
              ...(options?.maxOldSpaceMiB
                ? [`--max-old-space-size=${options.maxOldSpaceMiB}`]
                : []),
              target.entryPath,
              ...args
            ],
            {
              env,
              windowsHide: true,
              ...(options?.supervisorControl ? { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] } : {})
            },
            {
              ...options,
              shutdownStrategy: options?.supervisorControl ? 'node-ipc' : undefined
            }
          ),
          // Only the subcommand: renderer-supplied arguments may carry credentials.
          {
            runtime: 'node',
            subcommand: args[0] ?? '(none)',
            argCount: args.length,
            maxOldSpaceMiB: options?.maxOldSpaceMiB
          }
        )
    }
  }

  private updatePowerSaveBlocker(): void {
    const shouldBlock = this.preventSleepEnabled

    if (shouldBlock) {
      if (
        this.powerSaveBlockerId === null ||
        !powerSaveBlocker.isStarted(this.powerSaveBlockerId)
      ) {
        this.powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension')
      }
    } else {
      if (this.powerSaveBlockerId !== null && powerSaveBlocker.isStarted(this.powerSaveBlockerId)) {
        powerSaveBlocker.stop(this.powerSaveBlockerId)
      }
      this.powerSaveBlockerId = null
    }
  }

  private attachBindingConflicts(
    baseRuntime: CliRuntimeState | undefined
  ): CliRuntimeState | undefined {
    if (!baseRuntime || (this.bindingConflictWorkspaces?.size ?? 0) === 0) {
      return baseRuntime
    }
    return {
      ...baseRuntime,
      e2eeBindingConflicts: Array.from(this.bindingConflictWorkspaces!.values())
    }
  }

  private buildCliState(): ElectronCliState {
    const external = this.externalCliStateProvider?.({
      localAgentEnabled: this.cliAutoStartEnabled,
      preventSleepEnabled: this.preventSleepEnabled
    })
    if (external) {
      return external
    }
    if (!this.supervisor) {
      const runtime = this.attachBindingConflicts(this.latestProbedRuntime ?? undefined)
      return {
        phase: 'stopped',
        desiredState: 'stopped',
        localAgentEnabled: this.cliAutoStartEnabled,
        updatedAtMs: this.cliState.updatedAtMs,
        preventSleepEnabled: this.preventSleepEnabled,
        ...(runtime ? { runtime } : {})
      }
    }

    const supervisorState = this.supervisor.getState()
    const baseRuntime =
      this.latestProbedRuntime &&
      (!supervisorState.runtime ||
        this.latestProbedRuntime.updatedAtMs >= supervisorState.runtime.updatedAtMs)
        ? this.latestProbedRuntime
        : supervisorState.runtime
    const runtime = this.attachBindingConflicts(baseRuntime)
    return {
      phase: supervisorState.phase,
      desiredState: supervisorState.desiredState,
      localAgentEnabled: this.cliAutoStartEnabled,
      updatedAtMs: this.cliState.updatedAtMs,
      preventSleepEnabled: this.preventSleepEnabled,
      startupStage: runtime?.startupStage,
      connectivity: runtime?.connectivity,
      runtime,
      runtimeOwnership: supervisorState.runtimeOwnership,
      ...(supervisorState.probeUnavailable ? { probeUnavailable: true as const } : {}),
      message: supervisorState.message,
      ...(supervisorState.phase === 'fatal' && this.hostAccessDenied
        ? { hostAccessDenied: true as const }
        : {}),
      retryAttempt: supervisorState.retryAttempt,
      retryInMs: supervisorState.retryInMs,
      lastExitCode: supervisorState.lastExitCode,
      lastExitAtMs: supervisorState.lastExitAtMs
    }
  }

  private publishCliState(): void {
    const nextState = this.buildCliState()
    const previous = JSON.stringify(this.cliState)
    const next = JSON.stringify(nextState)
    if (previous === next) return

    nextState.updatedAtMs = Date.now()
    this.cliState = nextState
    for (const sender of [...this.cliStateSenders]) {
      this.deliverCliState(sender, nextState)
    }
  }

  private async resolveBootstrapSessionForAutoStart(): Promise<BootstrapSession | null> {
    if (isLocalPlatform()) {
      // Local platform: the CLI needs no credentials, so don't touch the auth
      // service (its client is inert without cloud env).
      return null
    }
    if (!this.resolveBootstrapSession) {
      return null
    }
    return await this.resolveBootstrapSession()
  }
}
