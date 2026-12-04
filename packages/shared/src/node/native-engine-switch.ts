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
export type NativeEngineSwitchSource = 'remote' | 'environment' | 'setting' | 'default';

export interface NativeEngineSwitchState {
  /** The desktop setting; absent until the user chooses. */
  readonly setting?: boolean;
  /** The last remote switch value a cloud build received (cached for offline starts). */
  readonly remote?: { readonly disabled: boolean; readonly receivedAt: number };
}

export interface NativeEngineSwitch {
  readonly workspaceMeta: boolean;
  readonly encrypted: boolean;
  readonly source: NativeEngineSwitchSource;
}

export const NATIVE_ENGINE_SWITCH_FILE = 'native-engine.json';
/** Set by desktop main on its own and its daemons' environment: the switch is already resolved. */
export const NATIVE_ENGINE_SOURCE_ENV = 'LODY_NATIVE_ENGINE_SOURCE';
const META_ENV = 'LODY_NATIVE_WORKSPACE_META';
const E2EE_ENV = 'LODY_NATIVE_E2EE';
const SOURCES: readonly NativeEngineSwitchSource[] = [
  'remote',
  'environment',
  'setting',
  'default',
];

/**
 * Whether the stored desktop setting turns the engine on. Off by the owner's
 * decision (2026-12-04): the setting is hidden from everyone, so a value saved
 * earlier must not keep the engine on where nobody can see it. Only the
 * environment variables enable it; a remote "disabled" still wins.
 */
export const NATIVE_ENGINE_SETTING_ENABLES = false;

export const nativeEngineSwitchPath = (platform: PlatformKind) =>
  join(getLodyDataDir(platform), NATIVE_ENGINE_SWITCH_FILE);

/** A missing or malformed file reads as no setting and no remote value. */
export function readNativeEngineSwitchState(path: string): NativeEngineSwitchState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object') return {};
  const { setting, remote } = parsed as Record<string, unknown>;
  const cached = remote as { disabled?: unknown; receivedAt?: unknown } | undefined;
  return {
    ...(typeof setting === 'boolean' ? { setting } : {}),
    ...(cached && typeof cached.disabled === 'boolean' && typeof cached.receivedAt === 'number'
      ? { remote: { disabled: cached.disabled, receivedAt: cached.receivedAt } }
      : {}),
  };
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

export const writeNativeEngineRemote = (path: string, disabled: boolean, receivedAt = Date.now()) =>
  update(path, (state) => ({ ...state, remote: { disabled, receivedAt } }));

/**
 * Precedence: a remote "disabled" overrides everything; then either environment
 * variable (tests and development); then the setting, only while
 * `settingEnables`; otherwise off. A remote value that does not disable leaves
 * the rest unchanged.
 */
export function resolveNativeEngineSwitch(
  env: NodeJS.ProcessEnv,
  state: NativeEngineSwitchState,
  settingEnables = NATIVE_ENGINE_SETTING_ENABLES
): NativeEngineSwitch {
  if (state.remote?.disabled) return { workspaceMeta: false, encrypted: false, source: 'remote' };
  if (env[META_ENV] !== undefined || env[E2EE_ENV] !== undefined)
    return {
      workspaceMeta: env[META_ENV] === '1',
      encrypted: env[E2EE_ENV] === '1',
      source: 'environment',
    };
  if (settingEnables && state.setting !== undefined)
    return { workspaceMeta: state.setting, encrypted: state.setting, source: 'setting' };
  return { workspaceMeta: false, encrypted: false, source: 'default' };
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
  settingEnables = NATIVE_ENGINE_SETTING_ENABLES
) {
  if (env[NATIVE_ENGINE_SOURCE_ENV]) return nativeEngineSwitchFromEnv(env);
  const resolved = resolveNativeEngineSwitch(
    env,
    readNativeEngineSwitchState(statePath),
    settingEnables
  );
  Object.assign(env, nativeEngineSwitchEnv(resolved));
  return resolved;
}
