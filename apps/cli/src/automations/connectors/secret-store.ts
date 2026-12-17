import type { AsyncEntry } from '@napi-rs/keyring';

const KEYRING_SERVICE = 'Lody Bot Connectors';
const KEYRING_TIMEOUT_MS = 30_000;

export interface ConnectorSecretStore {
  get(connectionId: string): Promise<Record<string, string> | null>;
  set(connectionId: string, secrets: Readonly<Record<string, string>>): Promise<void>;
  delete(connectionId: string): Promise<void>;
}

/** Deterministic in-memory secret vault for unit and integration tests. */
export class InMemoryConnectorSecretStore implements ConnectorSecretStore {
  private readonly store = new Map<string, Record<string, string>>();

  async get(connectionId: string): Promise<Record<string, string> | null> {
    const entry = this.store.get(connectionId);
    return entry ? { ...entry } : null;
  }

  async set(connectionId: string, secrets: Readonly<Record<string, string>>): Promise<void> {
    this.store.set(connectionId, { ...secrets });
  }

  async delete(connectionId: string): Promise<void> {
    this.store.delete(connectionId);
  }
}

function parseSecretPayload(raw: string | undefined | null): Record<string, string> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.length > 0) {
        out[k] = v;
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * Machine-local credential vault for Bot Connector Connections.
 *
 * Uses the OS credential store (`@napi-rs/keyring`; Linux requires durable
 * Secret Service) and fails closed when unavailable or locked. Secrets never
 * enter plaintext files, SQLite tables, or synced Workspace Flock documents.
 */
export class SystemConnectorSecretStore implements ConnectorSecretStore {
  private readonly scopeKey: string;

  constructor(options: { machineId: string; workspaceId: string }) {
    this.scopeKey = `${options.machineId}:${options.workspaceId}`;
  }

  private keyringAccount(connectionId: string): string {
    return `${this.scopeKey}:${connectionId}`;
  }

  private async openKeyringEntry(connectionId: string): Promise<AsyncEntry> {
    const { AsyncEntry } = await import('@napi-rs/keyring');
    return new AsyncEntry(KEYRING_SERVICE, this.keyringAccount(connectionId), {
      linux: { store: 'secret-service' },
    });
  }

  async get(connectionId: string): Promise<Record<string, string> | null> {
    let raw: string | undefined;
    try {
      const entry = await this.openKeyringEntry(connectionId);
      raw = await entry.getPassword(AbortSignal.timeout(KEYRING_TIMEOUT_MS));
    } catch {
      throw new Error('The system credential store is unavailable or locked');
    }
    return parseSecretPayload(raw);
  }

  async set(connectionId: string, secrets: Readonly<Record<string, string>>): Promise<void> {
    const serialized = JSON.stringify(secrets);
    try {
      const entry = await this.openKeyringEntry(connectionId);
      await entry.setPassword(serialized, AbortSignal.timeout(KEYRING_TIMEOUT_MS));
    } catch {
      throw new Error('Could not save the connector credential in the system credential store');
    }
  }

  async delete(connectionId: string): Promise<void> {
    try {
      const entry = await this.openKeyringEntry(connectionId);
      await entry.deleteCredential(AbortSignal.timeout(KEYRING_TIMEOUT_MS));
    } catch {
      throw new Error('Could not remove the connector credential from the system credential store');
    }
  }
}
