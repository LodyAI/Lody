import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getLodyDataDir } from './installation-profile';
import type { PlatformKind } from '../platform-kind';

/**
 * The native engine switch (specs/native-engine-cloud-e2ee.md, rollback). One
 * user-facing switch drives both internal flags: Workspace Meta, and on cloud
 * builds encrypted workspaces. Desktop main resolves it once at startup and hands
 * the result to every daemon it launches, so both processes agree until restart.
 */
export type NativeEngineSwitchSource = 'environment' | 'setting' | 'default';

export interface NativeEngineSwitchState {
  /** The desktop setting; absent until the user chooses. */
  readonly setting?: boolean;
}

export interface NativeEngineSwitch {
  readonly workspaceMeta: boolean;
  readonly encrypted: boolean;
  readonly source: NativeEngineSwitchSource;
}

export interface NativeEngineSwitchOptions {
  /** Whether the persisted local setting is honored for this channel (Nightly only). */
  readonly settingEnables?: boolean;
  /** Default engine state when neither environment variables nor an active setting applies. */
  readonly defaultEnabled?: boolean;
}

export const NATIVE_ENGINE_SWITCH_FILE = 'native-engine.json';
/** Set by desktop main on its own and its daemons' environment: the switch is already resolved. */
export const NATIVE_ENGINE_SOURCE_ENV = 'LODY_NATIVE_ENGINE_SOURCE';
const META_ENV = 'LODY_NATIVE_WORKSPACE_META';
const E2EE_ENV = 'LODY_NATIVE_E2EE';
const SOURCES: readonly NativeEngineSwitchSource[] = ['environment', 'setting', 'default'];

/**
 * Whether non-Nightly channels honor the stored desktop setting. Off so a
 * Nightly choice in shared `~/.lody/native-engine.json` never turns the engine
 * on in Stable/Staging/Local.
 */
export const NATIVE_ENGINE_SETTING_ENABLES = false;

export const nativeEngineSwitchPath = (platform: PlatformKind) =>
  join(getLodyDataDir(platform), NATIVE_ENGINE_SWITCH_FILE);

/** A missing or malformed file reads as no setting; stale fields (e.g. `remote`) are ignored. */
export function readNativeEngineSwitchState(path: string): NativeEngineSwitchState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object') return {};
  const { setting } = parsed as Record<string, unknown>;
  return typeof setting === 'boolean' ? { setting } : {};
}

function update(path: string, change: (state: NativeEngineSwitchState) => NativeEngineSwitchState) {
  const next = change(readNativeEngineSwitchState(path));
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
  renameSync(temp, path);
  return next;
}

export const writeNativeEngineSetting = (path: string, enabled: boolean) =>
  update(path, (state) => ({ ...state, setting: enabled }));

/**
 * Precedence: environment variables (`LODY_NATIVE_WORKSPACE_META`,
 * `LODY_NATIVE_E2EE`); then the local setting, only while `settingEnables`;
 * otherwise `defaultEnabled`.
 */
export function resolveNativeEngineSwitch(
  env: NodeJS.ProcessEnv,
  state: NativeEngineSwitchState,
  options: NativeEngineSwitchOptions = {}
): NativeEngineSwitch {
  const { settingEnables = NATIVE_ENGINE_SETTING_ENABLES, defaultEnabled = false } = options;
  if (env[META_ENV] !== undefined || env[E2EE_ENV] !== undefined)
    return {
      workspaceMeta: env[META_ENV] === '1',
      encrypted: env[E2EE_ENV] === '1',
      source: 'environment',
    };
  if (settingEnables && state.setting !== undefined)
    return { workspaceMeta: state.setting, encrypted: state.setting, source: 'setting' };
  return { workspaceMeta: defaultEnabled, encrypted: defaultEnabled, source: 'default' };
}

/** The switch this process runs with, as the environment carries it. */
export function nativeEngineSwitchFromEnv(env: NodeJS.ProcessEnv): NativeEngineSwitch {
  const source = env[NATIVE_ENGINE_SOURCE_ENV] as NativeEngineSwitchSource | undefined;
  const workspaceMeta = env[META_ENV] === '1';
  const encrypted = env[E2EE_ENV] === '1';
  if (source && SOURCES.includes(source)) return { workspaceMeta, encrypted, source };
  return {
    workspaceMeta,
    encrypted,
    source: env[META_ENV] !== undefined || env[E2EE_ENV] !== undefined ? 'environment' : 'default',
  };
}

/** The variables that carry a resolved switch into this process and its children. */
export const nativeEngineSwitchEnv = (resolved: NativeEngineSwitch): NodeJS.ProcessEnv => ({
  [META_ENV]: resolved.workspaceMeta ? '1' : '0',
  [E2EE_ENV]: resolved.encrypted ? '1' : '0',
  [NATIVE_ENGINE_SOURCE_ENV]: resolved.source,
});

/**
 * Resolves the switch from `env` and the persisted state and writes the result
 * into `env`. Desktop main calls this once before anything reads the flags; an
 * already resolved environment (a daemon main launched) is left unchanged.
 */
export function applyNativeEngineSwitch(
  env: NodeJS.ProcessEnv,
  statePath: string,
  options: NativeEngineSwitchOptions = {}
) {
  if (env[NATIVE_ENGINE_SOURCE_ENV]) return nativeEngineSwitchFromEnv(env);
  const resolved = resolveNativeEngineSwitch(env, readNativeEngineSwitchState(statePath), options);
  Object.assign(env, nativeEngineSwitchEnv(resolved));
  return resolved;
}
