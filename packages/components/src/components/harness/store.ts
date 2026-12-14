/*
 * Harness state: paired devices, provider credentials, the shared profile and
 * per-device overrides. A tiny external store persisted to localStorage, read
 * with `useSyncExternalStore`, so every panel stays in sync without a context.
 *
 * Config model: the profile applies to every device. A device can override any
 * key; the effective config is `{ ...profile, ...overrides[device] }`.
 * Credentials and endpoints belong to the machine's agent and are a live view,
 * written by `applyRemote`, never persisted.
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

/**
 * What the last machine read produced. `credentials` and `customs` belong to
 * Sorbet on the machine: they arrive over RPC and are written here by
 * `applyRemote`, never persisted — reload re-reads, it does not replay.
 */
export type HostSettingsStatus = 'idle' | 'loading' | 'ready' | 'error' | 'unsupported';

export interface HarnessState {
  version: 1;
  /**
   * The selected machine's `MachineId`. The rows themselves are a live view
   * of the workspace's machines (see machines.tsx); the store never holds
   * them — pairing surfaces a real machine rather than minting a fake row.
   */
  activeDevice: string | null;
  authenticationMethods: import('./catalog').AuthenticationMethod[];
  authenticationStatus: 'loading' | 'ready' | 'error' | 'unsupported';
  credentials: Record<string, Credential>;
  customs: CustomProvider[];
  models: SorbetModel[];
  /**
   * Sorbet's machine-wide Host settings, read with `sorbet/host-settings-get`.
   * Machine-scoped, so it does not follow the profile/device split the drawn
   * toggles pretend to have; `null` until the machine answers.
   */
  hostSettings: import('@lody/shared/local-machine-rpc').SorbetHostSettings | null;
  /**
   * `unreachable` is the one that is not about the machine at all: it speaks
   * the store protocols, but only to a client on that machine, and this
   * workspace offers no encrypted plane to ask it from. See `storeUnreachable`.
   *
   * `mirrored` is the read-only answer to the same situation: the machine's
   * daemon published what it read from its Sorbet store into its Machine Flock,
   * which this client can read, but nothing here can be written back. The lists
   * are the machine's own descriptors and `mirroredAt` says how old that read is.
   */
  status:
    | 'loading'
    | 'ready'
    | 'error'
    | 'unsupported'
    | 'unreachable'
    | 'mirrored'
    | 'no-agent'
    | 'no-runtime';
  /** When the machine last read its Sorbet store; null unless `status` is `mirrored`. */
  mirroredAt: number | null;
  /** Whether the machine spoke `sorbet/host-settings-*` on the last probe. */
  hostSettingsSupported: boolean;
  /** Lifecycle of the machine-wide `sorbet/host-settings-get` read. */
  hostSettingsStatus: HostSettingsStatus;
  /** Whether the machine advertises `harnessFeedback` support (Host settings v2+). */
  harnessFeedbackSupported: boolean;
  /** Whether the machine's Host-settings updates may null a field to clear it (v3+). */
  hostSettingsClearSupported: boolean;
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
  authenticationMethods: [],
  authenticationStatus: 'loading',
  credentials: {},
  customs: [],
  models: [],
  hostSettings: null,
  hostSettingsSupported: false,
  hostSettingsStatus: 'unsupported',
  harnessFeedbackSupported: false,
  hostSettingsClearSupported: false,
  mirroredAt: null,
  status: 'loading',
  profile: DEFAULT_PROFILE,
  overrides: {},
  setupDone: false,
  setupStep: 0,
});

let state: HarnessState = initial();
let hydrated = false;
const listeners = new Set<() => void>();
const targetClearListeners = new Set<() => void>();

export function onHarnessTargetClear(listener: () => void): () => void {
  targetClearListeners.add(listener);
  return () => targetClearListeners.delete(listener);
}

function notifyTargetClear() {
  targetClearListeners.forEach((listener) => listener());
}

function hydrate() {
  if (hydrated || typeof window === 'undefined') return;
  hydrated = true;
  try {
    const raw = window.localStorage.getItem(KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as HarnessState;
    // Credentials and endpoints live on the machine; what was stored is the
    // drawn profile, so remote-owned fields always start empty.
    if (parsed.version === 1) {
      const migratedDeviceSetup =
        parsed.deviceSetup ??
        (parsed.setupDone && parsed.activeDevice
          ? { [parsed.activeDevice]: { done: true, step: parsed.setupStep ?? 0 } }
          : undefined);
      state = {
        ...initial(),
        ...parsed,
        ...(migratedDeviceSetup ? { deviceSetup: migratedDeviceSetup } : {}),
        authenticationMethods: [],
        authenticationStatus: 'loading',
        credentials: {},
        customs: [],
        models: [],
        hostSettings: null,
        hostSettingsSupported: false,
        hostSettingsStatus: 'unsupported',
        harnessFeedbackSupported: false,
        hostSettingsClearSupported: false,
        mirroredAt: null,
        status: 'loading',
      };
    }
  } catch {}
}

function commit(next: HarnessState) {
  state = next;
  try {
    // Only what the surface owns is persisted; machine-owned lists are a view.
    const {
      authenticationMethods: _authenticationMethods,
      authenticationStatus: _authenticationStatus,
      credentials: _credentials,
      customs: _customs,
      models: _models,
      hostSettings: _hostSettings,
      hostSettingsSupported: _hostSettingsSupported,
      hostSettingsStatus: _hostSettingsStatus,
      harnessFeedbackSupported: _harnessFeedbackSupported,
      hostSettingsClearSupported: _hostSettingsClearSupported,
      mirroredAt: _mirroredAt,
      status: _status,
      ...persisted
    } = next;
    window.localStorage.setItem(KEY, JSON.stringify(persisted));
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

/** Current state, for event handlers. */
export const getHarness = () => state;

/**
 * An empty list from a store this client could not reach says nothing about the
 * machine: no claim of "no connections", and no write.
 */
export const storeUnreadable = (s: Pick<HarnessState, 'status'>): boolean =>
  s.status === 'unsupported' || s.status === 'unreachable';

/** The machine's store read through its own mirror rows: readable, never writable. */
export const storeMirrored = (s: Pick<HarnessState, 'status'>): boolean => s.status === 'mirrored';

/**
 * Whether the store's write controls must be drawn disabled. A mirrored view is
 * the machine's last read, not a channel back to it, so every write — sign-in
 * included — happens on the machine that owns the store.
 */
export const storeLocked = (s: Pick<HarnessState, 'status'>): boolean => s.status !== 'ready';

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
export function availableModels(s: HarnessState) {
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

/**
 * A model pick stays valid while its provider is still in the machine's last
 * read — the Models page's real pool comes from the capability probe, which
 * only exists because a provider signed in. Unknown ids clear; the page shows
 * the list with nothing selected rather than a pick it cannot name. Explicit
 * profile picks survive that read because another device may still serve the
 * model; deleting the Provider drops them through `forgetProviderModels`.
 */
function reconcileModels(s: HarnessState): HarnessState {
  if (s.status !== 'ready' && s.status !== 'mirrored') return s;
  const valid = new Set(availableModels(s).map((model) => model.id));
  const profile = { ...s.profile };
  if (!s.profileKeys?.includes('mainModel') && profile.mainModel && !valid.has(profile.mainModel))
    profile.mainModel = '';
  if (!s.profileKeys?.includes('subModel') && profile.subModel && !valid.has(profile.subModel))
    profile.subModel = '';
  return { ...s, profile };
}

/* ── actions ───────────────────────────────────────────────────────────── */

export const harness = {
  applyAuthentication(
    authenticationMethods: HarnessState['authenticationMethods'],
    authenticationStatus: HarnessState['authenticationStatus']
  ) {
    commit({ ...state, authenticationMethods, authenticationStatus });
  },
  /**
   * The machine's answer to a credentials/providers read. Reconciliation keeps
   * the model picks pointing at providers that still exist. Only a `mirrored`
   * patch keeps a mirror stamp; every other status is a live answer or no answer,
   * and neither may be aged by an earlier row.
   */
  applyRemote(
    patch: Pick<HarnessState, 'credentials' | 'customs' | 'models' | 'status'> &
      Partial<Pick<HarnessState, 'mirroredAt'>>
  ) {
    commit(
      reconcileModels({
        ...state,
        mirroredAt: patch.status === 'mirrored' ? (patch.mirroredAt ?? null) : null,
        ...patch,
      })
    );
  },

  /**
   * The machine's Host settings, applied separately from the credentials
   * read: it depends on the host-settings capability, not the providers one.
   */
  applyHostSettings(
    hostSettings: HarnessState['hostSettings'],
    supported: boolean,
    options?: {
      status?: HostSettingsStatus;
      feedbackSupported?: boolean;
      clearSupported?: boolean;
    }
  ) {
    commit({
      ...state,
      hostSettings,
      hostSettingsSupported: supported,
      hostSettingsStatus: options?.status ?? (supported ? 'ready' : 'unsupported'),
      harnessFeedbackSupported:
        options?.feedbackSupported ?? (supported && hostSettings?.harnessFeedback !== undefined),
      hostSettingsClearSupported: options?.clearSupported ?? false,
    });
  },

  select(device: string) {
    if (state.activeDevice === device) return;
    notifyTargetClear();
    commit({
      ...state,
      activeDevice: device,
      authenticationMethods: [],
      authenticationStatus: 'loading',
      credentials: {},
      customs: [],
      models: [],
      status: 'loading',
      mirroredAt: null,
      hostSettings: null,
      hostSettingsSupported: false,
      hostSettingsStatus: 'loading',
      harnessFeedbackSupported: false,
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
    notifyTargetClear();
    commit(initial());
  },
};
