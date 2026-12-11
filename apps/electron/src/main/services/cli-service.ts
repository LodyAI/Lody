import {
  LocalE2eeRecoveryFailureSchema,
  type LocalE2eeResetRequest
} from '@lody/shared/e2ee-local-pairing'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { totalmem } from 'node:os'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'
import { app, powerSaveBlocker, type WebContents } from 'electron'
import { Effect, Layer, Logger, LogLevel, References } from 'effect'
import type { AutomationControlRequest } from '@lody/shared/automations'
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
  LocalMachineRpcRequestSchema,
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
import { nativeEngineDaemonEnv } from '../native-engine-switch'
import { desktopIrohConfig } from './e2ee-iroh-config'
import { createCliProbeTrace } from '../desktop-log-core'
import {
  DESKTOP_HOST_ACCESS_DENIED_MESSAGE,
  type DesktopExecutionHost
} from './desktop-execution-host'
import { getUserShellEnvCachedLegacy, shouldUseWindowsShell } from './shell-env'
import { applyProxyEnvFallback, hasProxyEnv, resolveSystemProxyEnvCached } from './system-proxy-env'
import type { CliOutputEvent, CliRunResult } from '../types'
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

export type BundledCliLaunchTarget =
  | { kind: 'rust'; binaryPath: string }
  | { kind: 'node'; entryPath: string }

export type BundledCliResolutionOptions = {
  env?: NodeJS.ProcessEnv
  resourcesPath?: string
  appPath?: string
  existsSync?: (path: string) => boolean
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
  meta: { subcommand: string; argCount: number; maxOldSpaceMiB?: number }
): LaunchHandle {
  const log = getDesktopLog()
  const { child } = handle
  const pid = child.pid ?? '?'
  const spawnedAtMs = Date.now()
  log.info(
    'cli',
    `spawned embedded CLI pid=${pid} subcommand=${meta.subcommand} argCount=${meta.argCount}${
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

/**
 * Determines whether the embedded CLI launcher may select the bundled Rust CLI
 * binary instead of the Node CLI (`index.js`).
 *
 * Defaults to `false` so Stable and production launches keep using the Node CLI
 * even when a Rust binary exists on disk. Only explicit `LODY_CLI_RUNTIME=rust`
 * enables Rust (`LODY_CLI_RUNTIME=node` forces Node fallback). Once merged with
 * `main`'s `app-server-cutover-switch`, channel/setting policy can plug into
 * this gate while keeping `LODY_CLI_RUNTIME=node` as a hard override.
 */
export function isRustCliRuntimeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const runtime = env.LODY_CLI_RUNTIME?.trim().toLowerCase()
  if (runtime === 'node') {
    return false
  }
  return runtime === 'rust'
}

/**
 * Resolves the bundled Rust CLI binary only when `isRustCliRuntimeEnabled`
 * explicitly enables Rust; otherwise returns `null` so launches stay on Node.
 */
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

  const envOverride = env.LODY_RUST_CLI_BIN?.trim()
  if (envOverride && existsSync(envOverride)) {
    return envOverride
  }

  if (resourcesPath) {
    const packagedBin = join(
      resourcesPath,
      'app.asar.unpacked',
      'resources',
      'cli',
      BUNDLED_RUST_CLI_BINARY
    )
    if (existsSync(packagedBin)) {
      return packagedBin
    }
  }

  const repoRoot = resolveRepoRoot(appPath, existsSync)
  if (repoRoot) {
    const repoStagedBin = join(
      repoRoot,
      'apps',
      'electron',
      'resources',
      'cli',
      BUNDLED_RUST_CLI_BINARY
    )
    if (existsSync(repoStagedBin)) {
      return repoStagedBin
    }

    const repoReleaseBin = join(
      repoRoot,
      'apps',
      'cli-rs',
      'target',
      'release',
      BUNDLED_RUST_CLI_BINARY
    )
    if (existsSync(repoReleaseBin)) {
      return repoReleaseBin
    }

    const repoDebugBin = join(
      repoRoot,
      'apps',
      'cli-rs',
      'target',
      'debug',
      BUNDLED_RUST_CLI_BINARY
    )
    if (existsSync(repoDebugBin)) {
      return repoDebugBin
    }
  }

  if (appPath) {
    const devBin = join(appPath, 'resources', 'cli', BUNDLED_RUST_CLI_BINARY)
    if (existsSync(devBin)) {
      return devBin
    }
  }

  return null
}

/**
 * Selects the embedded CLI launch target. Defaults to the Node CLI entry unless
 * `isRustCliRuntimeEnabled` enables Rust and a Rust binary is available.
 */
export function resolveBundledCliTarget(
  options: BundledCliResolutionOptions = {}
): BundledCliLaunchTarget | null {
  const env = options.env ?? process.env
  if (isRustCliRuntimeEnabled(env)) {
    const rustBin = resolveBundledRustCliBinary(options)
    if (rustBin) {
      return { kind: 'rust', binaryPath: rustBin }
    }
  }
  const nodeEntry = resolveBundledCliEntry(options)
  if (nodeEntry) {
    return { kind: 'node', entryPath: nodeEntry }
  }
  return null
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

  if (appPath) {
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
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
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

function buildCliRuntimeEnvOverrides(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    // The public source is shared by local and cloud composition roots. Make
    // the selected platform explicit because the standalone source defaults
    // to local when no selector is present.
    LODY_PLATFORM: mainPlatformKind,
    ...(process.argv.includes('--safe-mode') ? { LODY_PLUGIN_SAFE_MODE: '1' } : {})
  }

  if (isLocalPlatform()) {
    env.LODY_DATA_DIR = LODY_DATA_DIR
    return env
  }

  assignEnvIfPresent(env, 'LODY_AUTH_URL', import.meta.env.VITE_CONVEX_DEPLOY_URL)
  assignEnvIfPresent(env, 'LODY_AUTH_SITE_URL', import.meta.env.VITE_CONVEX_SITE_URL)
  assignEnvIfPresent(env, 'LODY_SERVER_URL', import.meta.env.VITE_SERVER_URL)
  assignEnvIfPresent(env, 'SITE_URL', import.meta.env.VITE_SITE_URL)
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
  private powerSaveBlockerId: number | null = null
  private supervisor: CliSupervisor | null = null
  private readonly supervisorInstanceId: string
  private readonly executionHost: DesktopExecutionHost | undefined
  private readonly onRuntimeState: ((runtime: CliRuntimeState) => void) | undefined
  private readonly supervisorToken = `${randomUUID()}${randomUUID()}`
  private hostLease: LocalCliHostLease | null = null
  /** The last Host acquisition was refused by an endpoint this process may not open. */
  private hostAccessDenied = false
  private lastTracedSupervisorState = ''
  private readonly cliProbeTrace = createCliProbeTrace({
    getLog: getDesktopLog,
    getChildPid: () => this.supervisor?.getActiveChild()?.pid
  })

  constructor(options: CliServiceOptions = {}) {
    this.resolveBootstrapSession = options.resolveBootstrapSession
    this.executionHost = options.executionHost
    this.onRuntimeState = options.onRuntimeState
    this.supervisorInstanceId = options.executionHost?.instanceId ?? randomUUID()
    const settings = readElectronSettings()
    if (typeof settings.preventSleepEnabled === 'boolean') {
      this.preventSleepEnabled = settings.preventSleepEnabled
    }
    if (typeof settings.cliAutoStartEnabled === 'boolean') {
      this.cliAutoStartEnabled = settings.cliAutoStartEnabled
    }
    this.cliState.localAgentEnabled = this.cliAutoStartEnabled
    this.cliState.preventSleepEnabled = this.preventSleepEnabled
    this.updatePowerSaveBlocker()
  }

  private ensureSupervisor(): CliSupervisor {
    if (this.supervisor) return this.supervisor

    this.supervisor = new CliSupervisor({
      prepareLaunch: async (signal) => await this.buildLaunchPreparation(signal),
      fetchRuntimeState: async ({ timeoutMs }) => {
        const startedAt = performance.now()
        try {
          const runtime = await Effect.runPromise(
            this.localProbeClient
              .state({ timeoutMs })
              .pipe(
                Effect.tapError((error) =>
                  Effect.sync(() =>
                    this.cliProbeTrace.failure(error, timeoutMs, performance.now() - startedAt)
                  )
                )
              )
          )
          this.cliProbeTrace.success(runtime, performance.now() - startedAt)
          return runtime
        } catch {
          return null
        }
      },
      isWorkerAlive: async ({ timeoutMs }) =>
        await isLocalCliWorkerAlive({ timeoutMs, platform: mainPlatformKind }),
      startupProbeIntervalMs: 75,
      decideExit: (result) => traceEmbeddedCliExitDecision(result, decideEmbeddedCliExit(result)),
      processOptions: CLI_PROCESS_OPTIONS,
      existingRuntimePolicy:
        desktopInstallationProfile.releaseChannel === 'nightly' ? 'reject' : 'attach',
      ownership: this.executionHost?.ownership ?? {
        acquire: async (signal) => {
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
              description: DESKTOP_HOST_ACCESS_DENIED_MESSAGE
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
        if (runtime) this.onRuntimeState?.(runtime)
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
      ...buildCliRuntimeEnvOverrides(),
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

  getCliState(): ElectronCliState {
    return this.cliState
  }

  attachCliStateSender(sender: WebContents | undefined): void {
    if (!sender || sender.isDestroyed()) return

    if (!this.cliStateSenders.has(sender)) {
      this.cliStateSenders.add(sender)
      sender.once('destroyed', () => {
        this.cliStateSenders.delete(sender)
      })
    }

    sender.send('cli.state', this.cliState)
  }

  async restartAutoStart(): Promise<RestartCliResult> {
    if (!this.cliAutoStartEnabled) {
      return { ok: false }
    }
    const supervisor = this.ensureSupervisor()
    try {
      await supervisor.restart()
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
    this.clearMachineIdCache()

    if (!supervisor) {
      this.publishCliState()
      return { ok: true }
    }

    try {
      this.recordCliMeta('[electron] CLI terminate requested\n')
      await supervisor.stop()
      // Manual termination keeps observing an external CLI only while local
      // agents remain enabled. Disabling the setting is an explicit
      // control-only mode and must not retain a background probe loop.
      if (this.cliAutoStartEnabled) {
        supervisor.startProbing()
      }
      this.updatePowerSaveBlocker()
      this.publishCliState()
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
    return Effect.runPromise(this.localControlClient.e2eeReset(message, { timeoutMs: 30_000 }))
  }

  async prepareLocalE2eeDevice(message: LocalE2eePrepareRequest) {
    if (!this.cliAutoStartEnabled) throw new Error('e2ee_local_agent_disabled')
    return Effect.runPromise(
      this.localControlClient
        .e2eePrepare(message, { timeoutMs: 30_000 })
        .pipe(
          Effect.mapError(
            (error) =>
              new Error(
                LocalE2eeRecoveryFailureSchema.safeParse({ ok: false, error: error.message })
                  .success
                  ? error.message
                  : error._tag === 'IpcTimeoutError'
                    ? 'e2ee_local_agent_pending'
                    : 'e2ee_local_agent_unavailable',
                { cause: error }
              )
          )
        )
    )
  }

  async sendLocalAutomationControl(message: AutomationControlRequest) {
    return await Effect.runPromise(this.localControlClient.automationControl(message))
  }

  async activateLocalE2eeDevice(message: LocalE2eeActivateRequest) {
    if (!this.cliAutoStartEnabled) throw new Error('e2ee_local_agent_disabled')
    return Effect.runPromise(
      this.localControlClient
        .e2eeActivate(message, { timeoutMs: 45_000 })
        .pipe(
          Effect.mapError(
            (error) =>
              new Error(
                error._tag === 'IpcTimeoutError'
                  ? 'e2ee_local_agent_pending'
                  : 'e2ee_local_agent_unavailable',
                { cause: error }
              )
          )
        )
    )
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
    if (this.supervisor) {
      void this.supervisor.stop()
      this.supervisor = null
    }
    this.clearMachineIdCache()
    for (const child of this.trackedCliChildren.keys()) {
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

    return {
      child,
      result,
      processGroup: EMBEDDED_CLI_PROCESS_GROUP,
      ...(options?.supervisorControl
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

  private async prepareBundledCli(
    args: string[],
    options?: CliRunOptions
  ): Promise<PreparedLaunch> {
    throwIfAborted(options?.signal)
    const target = resolveBundledCliTarget()
    if (!target) {
      throw new Error(
        isRustCliRuntimeEnabled()
          ? `Bundled CLI not found (${BUNDLED_RUST_CLI_BINARY} / ${BUNDLED_CLI_ENTRY_FILE}). Build the Rust CLI with \`cargo build --manifest-path apps/cli-rs/Cargo.toml --bin lody\` or build the Node CLI with \`pnpm --dir apps/cli run build\`.`
          : `Bundled CLI not found (${BUNDLED_CLI_ENTRY_FILE}). Build the CLI with \`pnpm --dir apps/cli run build\`, then sync it with \`pnpm --dir apps/electron run sync:cli\`.`
      )
    }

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
      ...(options?.envOverrides ?? {}),
      ...(target.kind === 'node' ? { ELECTRON_RUN_AS_NODE: '1' } : {})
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
      return {
        spawn: () =>
          traceEmbeddedCliProcess(
            this.spawnCli(
              target.binaryPath,
              args,
              {
                env,
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe']
              },
              options
            ),
            {
              subcommand: args[0] ?? '(none)',
              argCount: args.length
            }
          )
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
            options
          ),
          // Only the subcommand: renderer-supplied arguments may carry credentials.
          {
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

  private buildCliState(): ElectronCliState {
    if (!this.supervisor) {
      return {
        phase: 'stopped',
        desiredState: 'stopped',
        localAgentEnabled: this.cliAutoStartEnabled,
        updatedAtMs: this.cliState.updatedAtMs,
        preventSleepEnabled: this.preventSleepEnabled
      }
    }

    const supervisorState = this.supervisor.getState()
    return {
      phase: supervisorState.phase,
      desiredState: supervisorState.desiredState,
      localAgentEnabled: this.cliAutoStartEnabled,
      updatedAtMs: this.cliState.updatedAtMs,
      preventSleepEnabled: this.preventSleepEnabled,
      startupStage: supervisorState.runtime?.startupStage,
      connectivity: supervisorState.runtime?.connectivity,
      runtime: supervisorState.runtime,
      runtimeOwnership: supervisorState.runtimeOwnership,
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
    for (const sender of this.cliStateSenders) {
      if (sender.isDestroyed()) {
        this.cliStateSenders.delete(sender)
        continue
      }
      sender.send('cli.state', nextState)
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
