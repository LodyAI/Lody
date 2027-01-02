/*
 * Harness local preferences: active machine selection and per-device onboarding
 * step progress. Persisted to localStorage and read via `useSyncExternalStore`.
 *
 * Remote Sorbet state (credentials, custom endpoints, models, auth catalog,
 * Host settings) belongs exclusively to TanStack Query (`queries/sorbet.ts`)
 * and Machine Flock mirrors — never stored or persisted here.
 */
import { useSyncExternalStore } from 'react';

import type { AuthMethod } from './catalog';

export interface Credential {
  provider: string;
  method: AuthMethod;
  account: string;
  addedAt: number;
}

/** The wire protocols a user-defined endpoint can speak. */
export type EndpointProtocol = 'anthropic-messages' | 'openai-responses' | 'openai-completions';
export type EndpointAuthMode = 'api_key' | 'optional' | 'none';
export type EndpointKind = 'custom' | 'local';
export type EndpointModelSelection = 'all' | 'selected';

export interface EndpointModel {
  id: string;
  name?: string;
  ownedBy?: string;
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
  authMode?: EndpointAuthMode;
  kind?: EndpointKind;
  presetId?: string;
  modelSelection?: EndpointModelSelection;
  /** User-configured / selected models stored on the definition. */
  models: EndpointModel[];
  /** Full discovered `/v1/models` pool cached on the machine for curation UI. */
  discoveredModels?: EndpointModel[];
}

export interface ConfigurableEndpoint {
  providerId: string;
  supported: string[];
  required: boolean;
  current: { apiType: string; baseUrl: string } | null;
  defaultConfiguration?: { apiType: string; baseUrl: string };
  overridden?: boolean;
}

export interface LocalGatewayProbeResult {
  presetId: string;
  name: string;
  category: 'runtime' | 'gateway';
  defaultProtocol: EndpointProtocol;
  defaultBaseUrl: string;
  protocolOptions: { protocol: EndpointProtocol; baseUrl: string }[];
  defaultAuthMode: EndpointAuthMode;
  status: 'online' | 'requires_auth' | 'offline';
  discoveredModelCount?: number;
  sampleModels?: string[];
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
  deviceSetup?: Record<string, { done?: boolean; step?: number }>;
  setupDone: boolean;
  setupStep: number;
}

const KEY = 'lody-harness-v1';

const initial = (): HarnessState => ({
  version: 1,
  activeDevice: null,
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
   * Drop local setup progress and selection for a departed machine.
   */
  forgetDevice(device: string) {
    const nextDeviceSetup = state.deviceSetup ? { ...state.deviceSetup } : undefined;
    if (nextDeviceSetup) delete nextDeviceSetup[device];
    commit({
      ...state,
      ...(nextDeviceSetup ? { deviceSetup: nextDeviceSetup } : {}),
      activeDevice: state.activeDevice === device ? null : state.activeDevice,
    });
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
