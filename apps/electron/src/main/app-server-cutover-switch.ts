import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { getLodyDataDir } from '@lody/shared/node/installation-profile'
import { readNativeMetaWriteBackMarker } from '@lody/shared/node/native-repo'
import type { PlatformKind } from '@lody/shared/platform-kind'
import { desktopInstallationProfile, isLocalPlatform, mainPlatformKind } from './platform'
import { resolveBundledAppServerBinary } from './services/app-server-binary'

export type AppServerCutoverChannel =
  | 'local'
  | 'stable'
  | 'staging'
  | 'nightly'
  | 'canary'
  | 'next-test'

export type AppServerCutoverSource = 'environment' | 'setting' | 'default'

export interface AppServerCutoverState {
  readonly setting?: boolean
}

export interface AppServerCutoverSwitch {
  readonly enabled: boolean
  readonly source: AppServerCutoverSource
}

export interface AppServerCutoverOptions {
  readonly channel?: AppServerCutoverChannel
  readonly platform?: NodeJS.Platform
  readonly settingEnables?: boolean
  readonly defaultEnabled?: boolean
}

export interface AppServerCutoverView {
  readonly enabled: boolean
  readonly source: AppServerCutoverSource
  readonly channel: AppServerCutoverChannel
  readonly setting: boolean | null
  readonly settingAvailable: boolean
  readonly nextSource: AppServerCutoverSource
  readonly nextEnabled: boolean
  readonly restartRequired: boolean
  readonly localCanonicalEnabled?: boolean
  readonly cloudCanonicalEnabled?: boolean
}

const DEFAULT_LODY_DATA_DIR_NAMES = [
  '.lody',
  '.lody-oss',
  '.lody-staging',
  '.lody-nightly',
  '.lody-canary'
] as const

function canonicalizePathForIsolation(targetPath: string): string {
  const absolute = resolve(targetPath)
  try {
    return realpathSync(absolute)
  } catch {
    const suffix: string[] = []
    let cursor = absolute
    while (true) {
      const parent = dirname(cursor)
      if (parent === cursor) return absolute
      suffix.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ''))
      cursor = parent
      try {
        return join(realpathSync(cursor), ...suffix)
      } catch {
        // Keep walking up to the nearest existing ancestor.
      }
    }
  }
}

function pathsOverlap(left: string, right: string): boolean {
  const leftRel = relative(left, right)
  if (leftRel === '' || (!leftRel.startsWith('..') && leftRel !== '..')) {
    return true
  }
  const rightRel = relative(right, left)
  return rightRel === '' || (!rightRel.startsWith('..') && rightRel !== '..')
}

/**
 * Plaintext cloud canonical mode stays closed in default user data directories
 * (`~/.lody`, `~/.lody-oss`, etc.) until explicitly promoted. Only an explicit
 * isolated `LODY_DATA_DIR` outside every default directory unlocks it.
 */
export function isCloudCanonicalDataDirIsolated(
  env: NodeJS.ProcessEnv = process.env,
  homeDir?: string
): boolean {
  const explicitDir = env.LODY_DATA_DIR?.trim()
  if (!explicitDir || !isAbsolute(explicitDir)) return false
  const resolvedHome = (homeDir ?? env.HOME ?? '').trim() || homedir()
  if (!resolvedHome) return false
  const candidate = canonicalizePathForIsolation(explicitDir)
  const canonicalHome = canonicalizePathForIsolation(resolvedHome)
  if (candidate === canonicalHome) return false
  for (const name of DEFAULT_LODY_DATA_DIR_NAMES) {
    const defaultDir = canonicalizePathForIsolation(join(canonicalHome, name))
    if (pathsOverlap(candidate, defaultDir)) {
      return false
    }
  }
  return true
}

export const APP_SERVER_CUTOVER_SWITCH_FILE = 'app-server-cutover.json'
export const APP_SERVER_DESKTOP_ENV = 'LODY_DESKTOP_APP_SERVER'
export const APP_SERVER_DESKTOP_SOURCE_ENV = 'LODY_DESKTOP_APP_SERVER_SOURCE'

let running: AppServerCutoverSwitch | undefined
let launchEnv: NodeJS.ProcessEnv = {}
let channelOverride: AppServerCutoverOptions | undefined

export const appServerCutoverSwitchPath = (platform: PlatformKind = mainPlatformKind): string =>
  join(getLodyDataDir(platform), APP_SERVER_CUTOVER_SWITCH_FILE)

/**
 * Platforms where Nightly/Canary packages `lody-app-server`
 * (`scripts/app-server-packaging.mjs` ships the same set). Windows has no
 * binary, so the setting is neither offered nor honored there.
 */
const CUTOVER_SETTING_PLATFORMS: readonly NodeJS.Platform[] = ['darwin', 'linux']

/**
 * Returns whether local desktop cutover settings are exposed and honored for
 * the given release channel (`nightly` and `canary` only; `stable` stays locked)
 * on a platform that ships the app-server.
 */
export function isCutoverSettingAvailable(
  channel: AppServerCutoverChannel,
  platform: NodeJS.Platform = process.platform
): boolean {
  return (
    (channel === 'nightly' || channel === 'canary' || channel === 'next-test') &&
    CUTOVER_SETTING_PLATFORMS.includes(platform)
  )
}

/**
 * Reads persisted local cutover switch state; missing, malformed, or legacy
 * fields degrade safely to a clean local state.
 */
export function readAppServerCutoverState(path: string): AppServerCutoverState {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const record = parsed as Record<string, unknown>
  const setting = typeof record.setting === 'boolean' ? record.setting : undefined
  return setting !== undefined ? { setting } : {}
}

function writeAppServerCutoverState(path: string, setting: boolean): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify({ setting })}\n`, { mode: 0o600 })
  renameSync(temp, path)
}

/**
 * Resolves the D4-A cutover switch under strict local precedence:
 * 1. `LODY_DESKTOP_APP_SERVER` (`1`/`0`)
 * 2. Local setting (honored only on Nightly/Canary channels)
 * 3. Channel default (configurable on Nightly/Canary; always `false` on Stable)
 */
export function resolveAppServerCutoverSwitch(
  env: NodeJS.ProcessEnv,
  state: AppServerCutoverState,
  options: AppServerCutoverOptions = {}
): AppServerCutoverSwitch {
  const channel = options.channel ?? 'stable'
  const settingEnables =
    options.settingEnables ?? isCutoverSettingAvailable(channel, options.platform)
  const defaultEnabled =
    channel === 'stable'
      ? false
      : (options.defaultEnabled ?? (channel === 'next-test' && settingEnables))

  const envFlag = env[APP_SERVER_DESKTOP_ENV]?.trim()
  if (envFlag === '1' || envFlag === '0') {
    return { enabled: envFlag === '1', source: 'environment' }
  }
  if (settingEnables && state.setting !== undefined) {
    return { enabled: state.setting, source: 'setting' }
  }
  return { enabled: defaultEnabled, source: 'default' }
}

/**
 * Formats resolved cutover flags for child daemon processes without altering
 * `nativeEngineDaemonEnv()`.
 */
export function appServerCutoverDaemonEnv(resolved: AppServerCutoverSwitch): NodeJS.ProcessEnv {
  return {
    [APP_SERVER_DESKTOP_ENV]: resolved.enabled ? '1' : '0',
    [APP_SERVER_DESKTOP_SOURCE_ENV]: resolved.source
  }
}

/**
 * Flags for the embedded daemon's own environment. They belong in that child's env only:
 * Main's `process.env` is what `app.relaunch()` inherits, and a derived `LODY_DESKTOP_APP_SERVER=1`
 * there would outrank, as an environment override, the setting the user changes next.
 */
export function appServerCutoverChildEnv(): NodeJS.ProcessEnv {
  const resolved = initAppServerCutoverSwitch()
  return resolved.enabled ? appServerCutoverDaemonEnv(resolved) : {}
}

function resolvedChannelOptions(): Required<
  Pick<AppServerCutoverOptions, 'channel' | 'settingEnables' | 'defaultEnabled'>
> {
  const channel = channelOverride?.channel ?? desktopInstallationProfile.releaseChannel
  // A build whose lody-app-server failed to compile still ships (availability first), so the
  // switch exists only where the binary it would start is actually present.
  const settingEnables =
    channelOverride?.settingEnables ??
    (isCutoverSettingAvailable(channel, channelOverride?.platform ?? process.platform) &&
      resolveBundledAppServerBinary() !== null)
  const defaultEnabled =
    channel === 'stable'
      ? false
      : (channelOverride?.defaultEnabled ?? (channel === 'next-test' && settingEnables))
  return { channel, settingEnables, defaultEnabled }
}

/**
 * Resolves the cutover switch once per desktop launch and caches it for the
 * lifetime of the main process.
 */
export function initAppServerCutoverSwitch(
  options?: AppServerCutoverOptions,
  statePath = appServerCutoverSwitchPath()
): AppServerCutoverSwitch {
  if (options) {
    channelOverride = options
  }
  if (!running) {
    launchEnv = { [APP_SERVER_DESKTOP_ENV]: process.env[APP_SERVER_DESKTOP_ENV] }
    const resolvedOpts = resolvedChannelOptions()
    running = resolveAppServerCutoverSwitch(
      process.env,
      readAppServerCutoverState(statePath),
      resolvedOpts
    )
  }
  return running
}

/** Whether this launch offers local workspaces beside the account's cloud ones. */
export function localWorkspacesAvailable(): boolean {
  return !isLocalPlatform() && initAppServerCutoverSwitch().enabled
}

/**
 * Resets cached launch state for isolated unit tests.
 */
export function resetAppServerCutoverSwitchForTests(): void {
  running = undefined
  launchEnv = {}
  channelOverride = undefined
}

export function appServerCutoverSwitchView(
  statePath = appServerCutoverSwitchPath()
): AppServerCutoverView {
  const current = initAppServerCutoverSwitch(undefined, statePath)
  const state = readAppServerCutoverState(statePath)
  const options = resolvedChannelOptions()
  const next = resolveAppServerCutoverSwitch(launchEnv, state, options)
  return {
    enabled: current.enabled,
    source: current.source,
    channel: options.channel,
    setting: state.setting ?? null,
    settingAvailable: options.settingEnables,
    nextSource: next.source,
    nextEnabled: next.enabled,
    restartRequired: next.enabled !== current.enabled,
    localCanonicalEnabled: current.enabled && mainPlatformKind === 'local',
    cloudCanonicalEnabled:
      current.enabled &&
      mainPlatformKind !== 'local' &&
      isCloudCanonicalDataDirIsolated(process.env)
  }
}

export function setAppServerCutoverSetting(
  enabled: boolean,
  statePath = appServerCutoverSwitchPath()
): AppServerCutoverView {
  const options = resolvedChannelOptions()
  if (!options.settingEnables) {
    return appServerCutoverSwitchView(statePath)
  }
  writeAppServerCutoverState(statePath, enabled)
  return appServerCutoverSwitchView(statePath)
}

export interface LegacyWriteBackSafetyOptions {
  readonly directory: string
  readonly workspaceId?: string
  readonly nativeMetaEnabled: boolean
  readonly cutoverWorkspaceMetaEnabled: boolean
  readonly appServerReady: boolean
  readonly workspaceWriteBackConfirmed?: boolean
}

/**
 * Protects against silent state loss when rolling back from native/`app-server`
 * Workspace Meta or before per-workspace write-back completes: refuses legacy
 * snapshot reads while `native-meta-published` awaits `writeBackNativeWorkspaceMeta`.
 */
export async function assertLegacyWorkspaceWriteBackSafe(
  options: LegacyWriteBackSafetyOptions
): Promise<void> {
  if (options.nativeMetaEnabled) return
  if ((await readNativeMetaWriteBackMarker(options.directory)) === null) return
  if (
    options.cutoverWorkspaceMetaEnabled &&
    options.appServerReady &&
    options.workspaceWriteBackConfirmed === true
  ) {
    return
  }
  throw new Error('native_meta_write_back_pending')
}
