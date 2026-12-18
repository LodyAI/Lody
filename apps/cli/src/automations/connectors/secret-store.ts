import path from 'node:path';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { PrivateSecretStore, redactedStorageErrorDetails } from '@/lib/private-secret-store';
import { getLogger } from '@/utils/logger';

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
 * Machine-local private owner-only file-backed credential vault for Bot
 * Connector Connections (`<LodyDataDir>/bot-connectors`, `0700` dir / `0600`
 * atomic files). Fails closed when unavailable or misconfigured; secrets never
 * enter SQLite tables, logs, or synced Workspace Flock documents.
 */
export class SystemConnectorSecretStore implements ConnectorSecretStore {
  private readonly scopeKey: string;
  private readonly store: PrivateSecretStore;

  constructor(options: {
    machineId: string;
    workspaceId: string;
    directory?: string | (() => string);
  }) {
    this.scopeKey = `${options.machineId}:${options.workspaceId}`;
    this.store = new PrivateSecretStore(
      options.directory ?? (() => path.join(getLodyDataDir(), 'bot-connectors'))
    );
  }

  private secretKey(connectionId: string): string {
    return `${this.scopeKey}:${connectionId}`;
  }

  async get(connectionId: string): Promise<Record<string, string> | null> {
    let raw: string | undefined;
    try {
      raw = await this.store.read(this.secretKey(connectionId));
    } catch (error) {
      getLogger().error(
        'Connector credential store read failed',
        redactedStorageErrorDetails(error)
      );
      throw new Error('The local credential store is unavailable', { cause: error });
    }
    return parseSecretPayload(raw);
  }

  async set(connectionId: string, secrets: Readonly<Record<string, string>>): Promise<void> {
    const serialized = JSON.stringify(secrets);
    try {
      await this.store.write(this.secretKey(connectionId), serialized);
    } catch (error) {
      getLogger().error(
        'Connector credential store write failed',
        redactedStorageErrorDetails(error)
      );
      throw new Error('Could not save the connector credential in the local credential store', {
        cause: error,
      });
    }
  }

  async delete(connectionId: string): Promise<void> {
    try {
      await this.store.remove(this.secretKey(connectionId));
    } catch (error) {
      getLogger().error(
        'Connector credential store delete failed',
        redactedStorageErrorDetails(error)
      );
      throw new Error('Could not remove the connector credential from the local credential store', {
        cause: error,
      });
    }
  }
}
