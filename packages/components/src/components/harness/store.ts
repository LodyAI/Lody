/*
 * Harness local preferences: active machine selection, shared profile defaults,
 * per-device overrides, and onboarding step progress. Persisted to localStorage
 * and read via `useSyncExternalStore`.
 *
 * Remote Sorbet state (credentials, custom endpoints, models, auth catalog,
 * Host settings) belongs exclusively to TanStack Query (`queries/sorbet.ts`)
 * and Machine Flock mirrors — never stored or persisted here.
 */
import { useSyncExternalStore } from 'react';

import { type Autonomy, type Effort, type FsScope, type Network, type AuthMethod } from './catalog';

export interface HarnessConfig {
  mainModel: string;
  subModel: string;
  effort: Effort;
  autonomy: Autonomy;
  fsScope: FsScope;
  network: Network;
  guarded: string[];
}

export type ConfigKey = keyof HarnessConfig;

export interface Credential {
  provider: string;
  method: AuthMethod;
  account: string;
  addedAt: number;
}

/** The wire protocols a user-defined endpoint can speak. */
export type EndpointProtocol = 'anthropic-messages' | 'openai-responses' | 'openai-completions';

export interface EndpointModel {
  id: string;
  name?: string;
}

export interface SorbetModel {
  selector: string;
  providerId: string;
  modelId: string;
  displayName: string;
}

/** An endpoint the agent stores on the machine, read back with its models. */
export interface CustomProvider {
  id: string;
  name: string;
  protocol: EndpointProtocol;
  baseUrl: string;
  /** What the endpoint reported it serves; the agent discovers, Lody shows. */
  models: EndpointModel[];
}

/** Lifecycle of the machine-wide `sorbet/host-settings-get` read. */
export type HostSettingsStatus = 'idle' | 'loading' | 'ready' | 'error' | 'unsupported';

/** Lifecycle of the machine's Sorbet store read (RPC or read-only mirror). */
export type HarnessRemoteStatus =
  | 'loading'
  | 'ready'
  | 'error'
  | 'unsupported'
  | 'unreachable'
  | 'mirrored'
  | 'no-agent'
  | 'no-runtime';

export interface HarnessState {
  version: 1;
  /**
   * The selected machine's `MachineId`. The rows themselves are a live view
   * of the workspace's machines (see machines.tsx); the store never holds
   * them — pairing surfaces a real machine rather than minting a fake row.
   */
  activeDevice: string | null;
  profile: HarnessConfig;
  /**
   * Profile keys someone set through "Profile · all devices". Only these mark
   * a device that differs as an override; until then the profile shows the
   * selected device's own value.
   */
  profileKeys?: ConfigKey[];
  overrides: Record<string, Partial<HarnessConfig>>;
  deviceSetup?: Record<string, { done?: boolean; step?: number }>;
  setupDone: boolean;
  setupStep: number;
}

/** Where an edit lands: the shared profile, or one device. */
export type Scope = 'profile' | { device: string };

const KEY = 'lody-harness-v1';

const DEFAULT_PROFILE: HarnessConfig = {
  mainModel: '',
  subModel: '',
  effort: 'medium',
  autonomy: 'smart',
  fsScope: 'workspace',
  network: 'on',
  guarded: ['push', 'delete', 'send', 'spend', 'deploy'],
};

const initial = (): HarnessState => ({
  version: 1,
  activeDevice: null,
  profile: DEFAULT_PROFILE,
  overrides: {},
  setupDone: false,
  setupStep: 0,
});

let state: HarnessState = initial();
let hydrated = false;
const listeners = new Set<() => void>();

function hydrate() {
  if (hydrated || typeof window === 'undefined') return;
  hydrated = true;
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<HarnessState>;
    if (parsed.version === 1) {
      const migratedDeviceSetup =
        parsed.deviceSetup ??
        (parsed.setupDone && parsed.activeDevice
          ? { [parsed.activeDevice]: { done: true, step: parsed.setupStep ?? 0 } }
          : undefined);
      state = {
        ...initial(),
        activeDevice: parsed.activeDevice ?? null,
        profile: parsed.profile ? { ...DEFAULT_PROFILE, ...parsed.profile } : DEFAULT_PROFILE,
        ...(parsed.profileKeys ? { profileKeys: parsed.profileKeys } : {}),
        overrides: parsed.overrides ?? {},
        ...(migratedDeviceSetup ? { deviceSetup: migratedDeviceSetup } : {}),
        setupDone: parsed.setupDone ?? false,
        setupStep: parsed.setupStep ?? 0,
      };
    }
  } catch {}
}

function commit(next: HarnessState) {
  state = next;
  try {
    window.localStorage.setItem(KEY, JSON.stringify(next));
  } catch {}
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  hydrate();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useHarness(): HarnessState {
  return useSyncExternalStore(
    subscribe,
    () => (hydrate(), state),
    () => state
  );
}

/** Current local preference state, for event handlers and tests. */
export const getHarness = () => state;

/**
 * An empty list from a store this client could not reach says nothing about the
 * machine: no claim of "no connections", and no write.
 */
export const storeUnreadable = (s: { status: HarnessRemoteStatus }): boolean =>
  s.status === 'unsupported' || s.status === 'unreachable';

/** The machine's store read through its own mirror rows: readable, never writable. */
export const storeMirrored = (s: { status: HarnessRemoteStatus }): boolean =>
  s.status === 'mirrored';

/**
 * Whether the store's write controls must be drawn disabled. A mirrored view is
 * the machine's last read, not a channel back to it, so every write — sign-in
 * included — happens on the machine that owns the store.
 */
export const storeLocked = (s: { status: HarnessRemoteStatus }): boolean => s.status !== 'ready';

/* ── derived ───────────────────────────────────────────────────────────── */

export function effectiveConfig(s: HarnessState, device: string | null): HarnessConfig {
  return device ? { ...s.profile, ...s.overrides[device] } : s.profile;
}

export function overriddenKeys(s: HarnessState, device: string | null): ConfigKey[] {
  return device ? (Object.keys(s.overrides[device] ?? {}) as ConfigKey[]) : [];
}

export function isDeviceSetupDone(s: HarnessState, device: string | null): boolean {
  if (!device) return s.setupDone;
  const entry = s.deviceSetup?.[device];
  if (entry?.done !== undefined) return entry.done;
  return s.deviceSetup === undefined ? s.setupDone : false;
}

export function deviceSetupStep(s: HarnessState, device: string | null): number {
  if (!device) return s.setupStep;
  const entry = s.deviceSetup?.[device];
  if (entry?.step !== undefined) return entry.step;
  return s.deviceSetup === undefined ? s.setupStep : 0;
}

/** The selected machine's reported model pool; absent models are never invented. */
export function availableModels(s: { models: readonly SorbetModel[] }) {
  if (s.models.length > 0) {
    return s.models.map((model) => ({
      id: model.selector,
      provider: model.providerId,
      modelId: model.modelId,
      name: model.displayName,
      context: model.modelId,
      tier: 'balanced' as const,
    }));
  }
  return [];
}

/**
 * Whether a stored model selector names this Provider: the bare id, or the
 * canonical `providerId/modelId` selector. The slash keeps a Provider from
 * matching a longer id that merely starts with it.
 */
export function modelSelectorUsesProvider(
  selector: unknown,
  providerId: string
): selector is string {
  return (
    typeof selector === 'string' &&
    (selector === providerId || selector.startsWith(`${providerId}/`))
  );
}

/* ── actions ───────────────────────────────────────────────────────────── */

export const harness = {
  select(device: string) {
    if (state.activeDevice === device) return;
    commit({
      ...state,
      activeDevice: device,
    });
  },

  /**
   * Clears implicit (non-`profileKeys`) model picks when the selected machine's
   * latest verified model pool no longer contains them. Explicit profile picks
   * survive because another device may still serve them; deleting a Provider
   * drops them via `forgetProviderModels`.
   */
  reconcileProfileModels(validModelIds: readonly string[]) {
    const valid = new Set(validModelIds);
    const clearMain =
      !state.profileKeys?.includes('mainModel') &&
      Boolean(state.profile.mainModel) &&
      !valid.has(state.profile.mainModel);
    const clearSub =
      !state.profileKeys?.includes('subModel') &&
      Boolean(state.profile.subModel) &&
      !valid.has(state.profile.subModel);
    if (!clearMain && !clearSub) return;
    commit({
      ...state,
      profile: {
        ...state.profile,
        ...(clearMain ? { mainModel: '' } : {}),
        ...(clearSub ? { subModel: '' } : {}),
      },
    });
  },

  /**
   * Per-device overrides are keyed by `MachineId`; the machine doc owns the
   * name and the row. Call this when a machine leaves the workspace so its
   * overrides do not linger under an id another surface can no longer scope.
   */
  forgetDevice(device: string) {
    const { [device]: _gone, ...overrides } = state.overrides;
    const nextDeviceSetup = state.deviceSetup ? { ...state.deviceSetup } : undefined;
    if (nextDeviceSetup) delete nextDeviceSetup[device];
    commit({
      ...state,
      overrides,
      ...(nextDeviceSetup ? { deviceSetup: nextDeviceSetup } : {}),
      activeDevice: state.activeDevice === device ? null : state.activeDevice,
    });
  },

  /**
   * A deleted Provider cannot serve its model selectors again. Unlike a
   * machine read that may be partial, this is final, so an explicit profile
   * pick must not survive it and shadow every device's own selection.
   */
  forgetProviderModels(providerId: string) {
    const profile = { ...state.profile };
    const cleared: ConfigKey[] = [];
    if (modelSelectorUsesProvider(profile.mainModel, providerId)) {
      profile.mainModel = '';
      cleared.push('mainModel');
    }
    if (modelSelectorUsesProvider(profile.subModel, providerId)) {
      profile.subModel = '';
      cleared.push('subModel');
    }
    if (!cleared.length) return;
    const profileKeys = state.profileKeys?.filter((key) => !cleared.includes(key));
    commit({ ...state, profile, ...(profileKeys ? { profileKeys } : {}) });
  },

  set<K extends ConfigKey>(scope: Scope, key: K, value: HarnessConfig[K]) {
    if (scope === 'profile') {
      commit({ ...state, profile: { ...state.profile, [key]: value } });
      return;
    }
    const current = { ...state.overrides[scope.device] };
    // Writing the profile's own value back clears the override.
    if (JSON.stringify(state.profile[key]) === JSON.stringify(value)) delete current[key];
    else current[key] = value;
    commit({ ...state, overrides: { ...state.overrides, [scope.device]: current } });
  },

  /** A profile value that was also written to every device's Lody Agent. */
  setProfileDefault<K extends ConfigKey>(key: K, value: HarnessConfig[K]) {
    const profileKeys = state.profileKeys?.includes(key)
      ? state.profileKeys
      : [...(state.profileKeys ?? []), key];
    commit({ ...state, profile: { ...state.profile, [key]: value }, profileKeys });
  },

  resetOverride(device: string, keys: ConfigKey[]) {
    const current = { ...state.overrides[device] };
    keys.forEach((key) => delete current[key]);
    commit({ ...state, overrides: { ...state.overrides, [device]: current } });
  },

  step(index: number, device: string | null = state.activeDevice) {
    const deviceSetup = device
      ? {
          ...(state.deviceSetup ?? {}),
          [device]: { ...(state.deviceSetup?.[device] ?? {}), step: index },
        }
      : state.deviceSetup;
    commit({
      ...state,
      setupStep: index,
      ...(deviceSetup ? { deviceSetup } : {}),
    });
  },

  finish(device: string | null = state.activeDevice) {
    const deviceSetup = device
      ? {
          ...(state.deviceSetup ?? {}),
          [device]: { done: true, step: 0 },
        }
      : state.deviceSetup;
    commit({
      ...state,
      setupDone: true,
      ...(deviceSetup ? { deviceSetup } : {}),
    });
  },

  /** Replay setup without losing devices. */
  rerunSetup(device: string | null = state.activeDevice) {
    const deviceSetup = device
      ? {
          ...(state.deviceSetup ?? {}),
          [device]: { done: false, step: 0 },
        }
      : state.deviceSetup;
    commit({
      ...state,
      setupDone: false,
      setupStep: 0,
      ...(deviceSetup ? { deviceSetup } : {}),
    });
  },

  reset() {
    commit(initial());
  },
};
