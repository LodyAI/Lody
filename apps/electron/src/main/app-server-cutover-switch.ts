import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { getLodyDataDir } from '@lody/shared/node/installation-profile'
import { readNativeMetaWriteBackMarker } from '@lody/shared/node/native-repo'
import type { PlatformKind } from '@lody/shared/platform-kind'
import { desktopInstallationProfile, mainPlatformKind } from './platform'

export type AppServerCutoverChannel = 'local' | 'stable' | 'staging' | 'nightly' | 'canary'

export type AppServerCutoverSource = 'environment' | 'cloud_kill_switch' | 'setting' | 'default'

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

export interface AppServerCloudKillSwitchState {
  readonly disabled: boolean
  readonly disabledModules?: Partial<AppServerCutoverModuleMap>
  readonly reason?: string
  readonly updatedAt?: number
}

export interface AppServerCutoverState {
  readonly setting?: boolean
  readonly modules?: Partial<AppServerCutoverModuleMap>
  readonly killSwitch?: AppServerCloudKillSwitchState
}

export interface AppServerCutoverSwitch {
  readonly enabled: boolean
  readonly source: AppServerCutoverSource
  readonly modules: AppServerCutoverModuleMap
  readonly killSwitchActive: boolean
}

export interface AppServerCutoverOptions {
  readonly channel?: AppServerCutoverChannel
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
  readonly killSwitch: AppServerCloudKillSwitchState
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
const killSwitchListeners = new Set<(state: AppServerCloudKillSwitchState) => void>()

export const appServerCutoverSwitchPath = (platform: PlatformKind = mainPlatformKind): string =>
  join(getLodyDataDir(platform), APP_SERVER_CUTOVER_SWITCH_FILE)

/**
 * Returns whether local desktop cutover settings are exposed and honored for
 * the given release channel (`nightly` and `canary` only; `stable` stays locked).
 */
export function isCutoverSettingAvailable(channel: AppServerCutoverChannel): boolean {
  return channel === 'nightly' || channel === 'canary'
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

function normalizeKillSwitch(input: unknown): AppServerCloudKillSwitchState | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  if (typeof record.disabled !== 'boolean') return undefined
  const disabledModules = normalizePartialModules(record.disabledModules)
  return {
    disabled: record.disabled,
    ...(disabledModules ? { disabledModules } : {}),
    ...(typeof record.reason === 'string' && record.reason.length > 0
      ? { reason: record.reason }
      : {}),
    ...(typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? { updatedAt: record.updatedAt }
      : {})
  }
}

/**
 * Reads persisted cutover switch and cloud kill-switch state; missing or
 * malformed files degrade safely to an empty state.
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
  const killSwitch = normalizeKillSwitch(record.killSwitch)
  return {
    ...(setting !== undefined ? { setting } : {}),
    ...(modules ? { modules } : {}),
    ...(killSwitch ? { killSwitch } : {})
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

function applyKillSwitchModuleBlocks(
  modules: AppServerCutoverModuleMap,
  killSwitch: AppServerCloudKillSwitchState | undefined
): AppServerCutoverModuleMap {
  if (!killSwitch?.disabledModules) return modules
  return {
    workspaceMeta: killSwitch.disabledModules.workspaceMeta ? false : modules.workspaceMeta,
    roostSessions: killSwitch.disabledModules.roostSessions ? false : modules.roostSessions,
    todayBridge: killSwitch.disabledModules.todayBridge ? false : modules.todayBridge,
    e2eeRuntime: killSwitch.disabledModules.e2eeRuntime ? false : modules.e2eeRuntime
  }
}

function hasAnyEnabledModule(modules: AppServerCutoverModuleMap): boolean {
  return (
    modules.workspaceMeta || modules.roostSessions || modules.todayBridge || modules.e2eeRuntime
  )
}

/**
 * Resolves the D4-A cutover switch under strict precedence:
 * 1. `LODY_DESKTOP_APP_SERVER` (`1`/`0`)
 * 2. Cloud Kill-Switch (`disabled: true` forces immediate fallback)
 * 3. Local setting (honored only on Nightly/Canary channels)
 * 4. Channel default (configurable on Nightly/Canary; always `false` on Stable)
 */
export function resolveAppServerCutoverSwitch(
  env: NodeJS.ProcessEnv,
  state: AppServerCutoverState,
  options: AppServerCutoverOptions = {}
): AppServerCutoverSwitch {
  const channel = options.channel ?? 'stable'
  const settingEnables = options.settingEnables ?? isCutoverSettingAvailable(channel)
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
      modules,
      killSwitchActive: state.killSwitch?.disabled === true
    }
  }

  if (state.killSwitch?.disabled) {
    return {
      enabled: false,
      source: 'cloud_kill_switch',
      modules: { ...ALL_MODULES_DISABLED },
      killSwitchActive: true
    }
  }

  if (settingEnables && state.setting !== undefined) {
    const rawModules = resolveBaseModules(state.setting, state.modules, options.defaultModules)
    const modules = applyKillSwitchModuleBlocks(rawModules, state.killSwitch)
    const anyModule = hasAnyEnabledModule(modules)
    const killedByModules =
      state.setting && !anyModule && Boolean(state.killSwitch?.disabledModules)
    return {
      enabled: state.setting && anyModule,
      source: killedByModules ? 'cloud_kill_switch' : 'setting',
      modules,
      killSwitchActive: killedByModules
    }
  }

  const rawModules = resolveBaseModules(defaultEnabled, undefined, options.defaultModules)
  const modules = applyKillSwitchModuleBlocks(rawModules, state.killSwitch)
  const anyModule = hasAnyEnabledModule(modules)
  const killedByModules = defaultEnabled && !anyModule && Boolean(state.killSwitch?.disabledModules)
  return {
    enabled: defaultEnabled && anyModule,
    source: killedByModules ? 'cloud_kill_switch' : 'default',
    modules,
    killSwitchActive: killedByModules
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

function resolvedChannelOptions(): Required<
  Pick<AppServerCutoverOptions, 'channel' | 'settingEnables' | 'defaultEnabled'>
> &
  Pick<AppServerCutoverOptions, 'defaultModules'> {
  const channel = channelOverride?.channel ?? desktopInstallationProfile.releaseChannel
  const settingEnables = channelOverride?.settingEnables ?? isCutoverSettingAvailable(channel)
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
  killSwitchListeners.clear()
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
    killSwitch: state.killSwitch ?? { disabled: false },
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
  writeAppServerCutoverState(statePath, (state) => ({
    ...state,
    setting: enabled,
    ...(modules ? { modules: { ...state.modules, ...modules } } : {})
  }))
  return appServerCutoverSwitchView(statePath)
}

export function setAppServerCloudKillSwitch(
  killSwitch: AppServerCloudKillSwitchState,
  statePath = appServerCutoverSwitchPath()
): AppServerCutoverView {
  const normalized: AppServerCloudKillSwitchState = {
    disabled: Boolean(killSwitch.disabled),
    ...(killSwitch.disabledModules ? { disabledModules: killSwitch.disabledModules } : {}),
    ...(killSwitch.reason ? { reason: killSwitch.reason } : {}),
    updatedAt: killSwitch.updatedAt ?? Date.now()
  }
  writeAppServerCutoverState(statePath, (state) => ({
    ...state,
    killSwitch: normalized
  }))
  if (normalized.disabled) {
    for (const listener of [...killSwitchListeners]) {
      try {
        listener(normalized)
      } catch {}
    }
  }
  return appServerCutoverSwitchView(statePath)
}

export function onAppServerCloudKillSwitch(
  listener: (state: AppServerCloudKillSwitchState) => void
): () => void {
  killSwitchListeners.add(listener)
  return () => {
    killSwitchListeners.delete(listener)
  }
}

export interface LegacyWriteBackSafetyOptions {
  readonly directory: string
  readonly nativeMetaEnabled: boolean
  readonly cutoverWorkspaceMetaEnabled: boolean
  readonly appServerReady: boolean
}

/**
 * Protects against silent state loss when rolling back from native/`app-server`
 * Workspace Meta or before `app-server` is ready: refuses legacy snapshot reads
 * while `native-meta-published` awaits `writeBackNativeWorkspaceMeta`.
 */
export async function assertLegacyWorkspaceWriteBackSafe(
  options: LegacyWriteBackSafetyOptions
): Promise<void> {
  if (options.nativeMetaEnabled) return
  if (options.cutoverWorkspaceMetaEnabled && options.appServerReady) return
  if ((await readNativeMetaWriteBackMarker(options.directory)) !== null) {
    throw new Error('native_meta_write_back_pending')
  }
}
