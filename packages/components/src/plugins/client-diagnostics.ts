import type { InstallationKey } from './client-host';
import { installationSlotKey, type InstallationSlotKey } from './identity';

const EMPTY_DIAGNOSTICS: readonly string[] = Object.freeze([]);

export class ClientDiagnosticsStore {
  private readonly records = new Map<InstallationSlotKey, readonly string[]>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private owner: object | null = null;

  constructor(private readonly onMutate?: () => void) {}

  bindOwner(owner: object): void {
    this.owner = owner;
  }

  hasOwner(): boolean {
    return this.owner !== null;
  }

  isEmpty(): boolean {
    return this.records.size === 0 && this.listeners.size === 0;
  }

  private bump(): void {
    this.version++;
    this.listeners.forEach((fn) => fn());
    this.onMutate?.();
  }

  read = (i: InstallationKey): readonly string[] =>
    this.records.get(installationSlotKey(i)) ?? EMPTY_DIAGNOSTICS;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  snapshot = (): number => this.version;

  report = (i: InstallationKey, code: string, detail: string): void => {
    const k = installationSlotKey(i);
    const row = `${code}: ${detail.slice(0, 2048)}`;
    const prior = this.records.get(k) ?? EMPTY_DIAGNOSTICS;
    if (prior.includes(row)) return;
    this.records.set(k, Object.freeze([...prior.slice(-63), row]));
    this.bump();
  };

  clear = (i: InstallationKey): void => {
    if (this.records.delete(installationSlotKey(i))) {
      this.bump();
    }
  };

  dispose(): void {
    const hadRecords = this.records.size > 0;
    this.records.clear();
    this.owner = null;
    if (hadRecords) {
      this.bump();
    }
    this.listeners.clear();
  }
}

const stores = new Map<string, ClientDiagnosticsStore>();
const facadeListeners = new Set<() => void>();
let facadeVersion = 0;

function bumpFacade(): void {
  facadeVersion++;
  facadeListeners.forEach((fn) => fn());
}

export function acquireWorkspaceDiagnosticsStore(
  workspaceId: string,
  owner: object
): ClientDiagnosticsStore {
  const existing = stores.get(workspaceId);
  if (existing && !existing.hasOwner()) {
    existing.bindOwner(owner);
    return existing;
  }
  const store = new ClientDiagnosticsStore(bumpFacade);
  store.bindOwner(owner);
  stores.set(workspaceId, store);
  return store;
}

export function releaseWorkspaceDiagnosticsStore(
  workspaceId: string,
  store: ClientDiagnosticsStore
): void {
  if (stores.get(workspaceId) === store) {
    stores.delete(workspaceId);
  }
  store.dispose();
}

export function getWorkspaceDiagnosticsStore(workspaceId: string): ClientDiagnosticsStore {
  let store = stores.get(workspaceId);
  if (!store) {
    store = new ClientDiagnosticsStore(bumpFacade);
    stores.set(workspaceId, store);
  }
  return store;
}

export function peekWorkspaceDiagnosticsStore(
  workspaceId: string
): ClientDiagnosticsStore | undefined {
  return stores.get(workspaceId);
}

export const clientDiagnostics = {
  read: (i: InstallationKey): readonly string[] =>
    peekWorkspaceDiagnosticsStore(i.workspaceId)?.read(i) ?? EMPTY_DIAGNOSTICS,
  subscribe: (listener: () => void): (() => void) => {
    facadeListeners.add(listener);
    return () => {
      facadeListeners.delete(listener);
    };
  },
  snapshot: (): number => facadeVersion,
  report: (i: InstallationKey, code: string, detail: string): void => {
    getWorkspaceDiagnosticsStore(i.workspaceId).report(i, code, detail);
  },
  clear: (i: InstallationKey): void => {
    const store = peekWorkspaceDiagnosticsStore(i.workspaceId);
    if (!store) return;
    store.clear(i);
    if (!store.hasOwner() && store.isEmpty() && stores.get(i.workspaceId) === store) {
      stores.delete(i.workspaceId);
    }
  },
};
