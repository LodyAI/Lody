import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getLodyDataDir } from '@lody/shared/node/installation-profile'
import { readNativeMetaWriteBackMarker } from '@lody/shared/node/native-repo'
import type { PlatformKind } from '@lody/shared/platform-kind'
import { desktopInstallationProfile, mainPlatformKind } from './platform'
import { resolveBundledAppServerBinary } from './services/app-server-binary'

export type AppServerCutoverChannel = 'local' | 'stable' | 'staging' | 'nightly' | 'canary'

export type AppServerCutoverSource = 'environment' | 'setting' | 'default'

export type AppServerCutoverModule =
  | 'workspaceMeta'
  | 'roostSessions'
  | 'todayBridge'
  | 'e2eeRuntime'

export const APP_SERVER_CUTOVER_MODULES = [
  'workspaceMeta',
  'roostSessions',
  'todayBridge',
  'e2eeRuntime'
] as const satisfies readonly AppServerCutoverModule[]

export interface AppServerCutoverModuleMap {
  readonly workspaceMeta: boolean
  readonly roostSessions: boolean
  readonly todayBridge: boolean
  readonly e2eeRuntime: boolean
}

export interface AppServerCutoverState {
  readonly setting?: boolean
  readonly modules?: Partial<AppServerCutoverModuleMap>
}

export interface AppServerCutoverSwitch {
  readonly enabled: boolean
  readonly source: AppServerCutoverSource
  readonly modules: AppServerCutoverModuleMap
}

export interface AppServerCutoverOptions {
  readonly channel?: AppServerCutoverChannel
  readonly platform?: NodeJS.Platform
  readonly settingEnables?: boolean
  readonly defaultEnabled?: boolean
  readonly defaultModules?: Partial<AppServerCutoverModuleMap>
}

export interface AppServerCutoverView {
  readonly enabled: boolean
  readonly source: AppServerCutoverSource
  readonly modules: AppServerCutoverModuleMap
  readonly channel: AppServerCutoverChannel
  readonly setting: boolean | null
  readonly settingAvailable: boolean
  readonly nextSource: AppServerCutoverSource
  readonly nextEnabled: boolean
  readonly nextModules: AppServerCutoverModuleMap
  readonly restartRequired: boolean
}

export const APP_SERVER_CUTOVER_SWITCH_FILE = 'app-server-cutover.json'
export const APP_SERVER_DESKTOP_ENV = 'LODY_DESKTOP_APP_SERVER'
export const APP_SERVER_DESKTOP_MODULES_ENV = 'LODY_DESKTOP_APP_SERVER_MODULES'
export const APP_SERVER_DESKTOP_SOURCE_ENV = 'LODY_DESKTOP_APP_SERVER_SOURCE'

const ALL_MODULES_DISABLED: AppServerCutoverModuleMap = {
  workspaceMeta: false,
  roostSessions: false,
  todayBridge: false,
  e2eeRuntime: false
}

const ALL_MODULES_ENABLED: AppServerCutoverModuleMap = {
  workspaceMeta: true,
  roostSessions: true,
  todayBridge: true,
  e2eeRuntime: true
}

const STEP_PRESETS: Record<0 | 1 | 2 | 3, AppServerCutoverModuleMap> = {
  0: ALL_MODULES_DISABLED,
  1: { workspaceMeta: true, roostSessions: false, todayBridge: false, e2eeRuntime: false },
  2: { workspaceMeta: true, roostSessions: true, todayBridge: true, e2eeRuntime: false },
  3: ALL_MODULES_ENABLED
}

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
    (channel === 'nightly' || channel === 'canary') && CUTOVER_SETTING_PLATFORMS.includes(platform)
  )
}

/**
 * Builds the module gating map for D4-A Steps 0–3.
 */
export function modulesForCutoverStep(step: 0 | 1 | 2 | 3): AppServerCutoverModuleMap {
  return { ...STEP_PRESETS[step] }
}

function normalizePartialModules(input: unknown): Partial<AppServerCutoverModuleMap> | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const out: { [K in AppServerCutoverModule]?: boolean } = {}
  let hasAny = false
  for (const mod of APP_SERVER_CUTOVER_MODULES) {
    if (typeof record[mod] === 'boolean') {
      out[mod] = record[mod]
      hasAny = true
    }
  }
  return hasAny ? out : undefined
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
  const modules = normalizePartialModules(record.modules)
  return {
    ...(setting !== undefined ? { setting } : {}),
    ...(modules ? { modules } : {})
  }
}

function writeAppServerCutoverState(
  path: string,
  change: (current: AppServerCutoverState) => AppServerCutoverState
): AppServerCutoverState {
  const next = change(readAppServerCutoverState(path))
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(next)}\n`, { mode: 0o600 })
  renameSync(temp, path)
  return next
}

function parseModulesEnv(raw: string | undefined): AppServerCutoverModuleMap {
  if (!raw || !raw.trim()) return { ...ALL_MODULES_ENABLED }
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'all' || normalized === 'step3') return { ...ALL_MODULES_ENABLED }
  if (normalized === 'none' || normalized === 'step0') return { ...ALL_MODULES_DISABLED }
  if (normalized === 'step1') return modulesForCutoverStep(1)
  if (normalized === 'step2') return modulesForCutoverStep(2)

  const selected = new Set(
    raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  )
  return {
    workspaceMeta: selected.has('workspaceMeta'),
    roostSessions: selected.has('roostSessions'),
    todayBridge: selected.has('todayBridge'),
    e2eeRuntime: selected.has('e2eeRuntime')
  }
}

function resolveBaseModules(
  enabled: boolean,
  overrides: Partial<AppServerCutoverModuleMap> | undefined,
  defaults: Partial<AppServerCutoverModuleMap> | undefined
): AppServerCutoverModuleMap {
  if (!enabled) return { ...ALL_MODULES_DISABLED }
  return {
    workspaceMeta: overrides?.workspaceMeta ?? defaults?.workspaceMeta ?? true,
    roostSessions: overrides?.roostSessions ?? defaults?.roostSessions ?? true,
    todayBridge: overrides?.todayBridge ?? defaults?.todayBridge ?? true,
    e2eeRuntime: overrides?.e2eeRuntime ?? defaults?.e2eeRuntime ?? true
  }
}

function hasAnyEnabledModule(modules: AppServerCutoverModuleMap): boolean {
  return (
    modules.workspaceMeta || modules.roostSessions || modules.todayBridge || modules.e2eeRuntime
  )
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
  const defaultEnabled = channel === 'stable' ? false : (options.defaultEnabled ?? false)

  const envFlag = env[APP_SERVER_DESKTOP_ENV]?.trim()
  if (envFlag === '1' || envFlag === '0') {
    const enabled = envFlag === '1'
    const modules = enabled
      ? parseModulesEnv(env[APP_SERVER_DESKTOP_MODULES_ENV])
      : { ...ALL_MODULES_DISABLED }
    return {
      enabled: enabled && hasAnyEnabledModule(modules),
      source: 'environment',
      modules
    }
  }

  if (settingEnables && state.setting !== undefined) {
    const modules = resolveBaseModules(state.setting, state.modules, options.defaultModules)
    return {
      enabled: state.setting && hasAnyEnabledModule(modules),
      source: 'setting',
      modules
    }
  }

  const modules = resolveBaseModules(defaultEnabled, undefined, options.defaultModules)
  return {
    enabled: defaultEnabled && hasAnyEnabledModule(modules),
    source: 'default',
    modules
  }
}

/**
 * Formats resolved cutover flags for child daemon processes without altering
 * `nativeEngineDaemonEnv()`.
 */
export function appServerCutoverDaemonEnv(resolved: AppServerCutoverSwitch): NodeJS.ProcessEnv {
  const enabledMods = APP_SERVER_CUTOVER_MODULES.filter((mod) => resolved.modules[mod])
  return {
    [APP_SERVER_DESKTOP_ENV]: resolved.enabled ? '1' : '0',
    [APP_SERVER_DESKTOP_MODULES_ENV]: enabledMods.length ? enabledMods.join(',') : 'none',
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
> &
  Pick<AppServerCutoverOptions, 'defaultModules'> {
  const channel = channelOverride?.channel ?? desktopInstallationProfile.releaseChannel
  // A build whose lody-app-server failed to compile still ships (availability first), so the
  // switch exists only where the binary it would start is actually present.
  const settingEnables =
    channelOverride?.settingEnables ??
    (isCutoverSettingAvailable(channel, channelOverride?.platform ?? process.platform) &&
      resolveBundledAppServerBinary() !== null)
  const defaultEnabled = channel === 'stable' ? false : (channelOverride?.defaultEnabled ?? false)
  return {
    channel,
    settingEnables,
    defaultEnabled,
    ...(channelOverride?.defaultModules ? { defaultModules: channelOverride.defaultModules } : {})
  }
}

function cutoverModulesEqual(
  left: AppServerCutoverModuleMap,
  right: AppServerCutoverModuleMap
): boolean {
  return (
    left.workspaceMeta === right.workspaceMeta &&
    left.roostSessions === right.roostSessions &&
    left.todayBridge === right.todayBridge &&
    left.e2eeRuntime === right.e2eeRuntime
  )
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
    launchEnv = {
      [APP_SERVER_DESKTOP_ENV]: process.env[APP_SERVER_DESKTOP_ENV],
      [APP_SERVER_DESKTOP_MODULES_ENV]: process.env[APP_SERVER_DESKTOP_MODULES_ENV]
    }
    for (const key of Object.keys(launchEnv)) {
      if (launchEnv[key] === undefined) delete launchEnv[key]
    }
    const resolvedOpts = resolvedChannelOptions()
    running = resolveAppServerCutoverSwitch(
      process.env,
      readAppServerCutoverState(statePath),
      resolvedOpts
    )
  }
  return running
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
    modules: current.modules,
    channel: options.channel,
    setting: state.setting ?? null,
    settingAvailable: options.settingEnables,
    nextSource: next.source,
    nextEnabled: next.enabled,
    nextModules: next.modules,
    restartRequired:
      next.enabled !== current.enabled || !cutoverModulesEqual(next.modules, current.modules)
  }
}

export function setAppServerCutoverSetting(
  enabled: boolean,
  modules?: Partial<AppServerCutoverModuleMap>,
  statePath = appServerCutoverSwitchPath()
): AppServerCutoverView {
  const options = resolvedChannelOptions()
  if (!options.settingEnables) {
    return appServerCutoverSwitchView(statePath)
  }
  initAppServerCutoverSwitch(undefined, statePath)
  // The environment decides every launch while it is set, so the view shows the switch locked;
  // a stored value would silently change what happens once the variable goes away.
  if (
    resolveAppServerCutoverSwitch(launchEnv, readAppServerCutoverState(statePath), options)
      .source === 'environment'
  ) {
    return appServerCutoverSwitchView(statePath)
  }
  writeAppServerCutoverState(statePath, (state) => ({
    ...state,
    setting: enabled,
    ...(modules ? { modules: { ...state.modules, ...modules } } : {})
  }))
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
