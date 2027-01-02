import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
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

function normalizeSecretRecord(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'string' && v.length > 0) {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

type BoundConnectorSecretEnvelope = {
  readonly v: 2;
  readonly scopeKey: string;
  readonly connectionId: string;
  readonly secrets: Record<string, string>;
};

type SealedConnectorSecretEnvelope = {
  readonly v: 2;
  readonly sealed: true;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
};

function sealEnvelopePayload(
  envelope: BoundConnectorSecretEnvelope,
  key: Buffer
): SealedConnectorSecretEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${envelope.scopeKey}:${envelope.connectionId}`, 'utf8'));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(envelope), 'utf8'),
    cipher.final(),
  ]);
  return {
    v: 2,
    sealed: true,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function parseSecretPayload(
  raw: string | undefined | null,
  expected: {
    readonly scopeKey: string;
    readonly connectionId: string;
    readonly sealKey?: Buffer;
  }
): Record<string, string> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (record.v === 2 && record.sealed === true) {
      if (!expected.sealKey) return null;
      if (
        typeof record.iv !== 'string' ||
        typeof record.tag !== 'string' ||
        typeof record.ciphertext !== 'string'
      ) {
        return null;
      }
      const decipher = createDecipheriv(
        'aes-256-gcm',
        expected.sealKey,
        Buffer.from(record.iv, 'base64')
      );
      decipher.setAAD(Buffer.from(`${expected.scopeKey}:${expected.connectionId}`, 'utf8'));
      decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
      const plaintext = Buffer.concat([
        decipher.update(Buffer.from(record.ciphertext, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      const inner = JSON.parse(plaintext) as Record<string, unknown>;
      if (
        inner.v !== 2 ||
        inner.scopeKey !== expected.scopeKey ||
        inner.connectionId !== expected.connectionId
      ) {
        return null;
      }
      return normalizeSecretRecord(inner.secrets);
    }
    if (record.v === 2) {
      // Fail closed if a credential file was copied/swapped across connections or workspaces.
      if (record.scopeKey !== expected.scopeKey || record.connectionId !== expected.connectionId) {
        return null;
      }
      return normalizeSecretRecord(record.secrets);
    }
    return normalizeSecretRecord(parsed);
  } catch {
    return null;
  }
}

/**
 * Machine-local private owner-only credential vault for Bot Connector
 * Connections (`<LodyDataDir>/bot-connectors`, `0700` dir / `0600` atomic
 * files). Binds every saved record to `(machineId, workspaceId, connectionId)`
 * and supports optional AES-256-GCM authenticated sealing when a 32-byte
 * machine sealing key is provided; fails closed on tampering or scope mismatch.
 */
export class SystemConnectorSecretStore implements ConnectorSecretStore {
  private readonly scopeKey: string;
  private readonly store: PrivateSecretStore;
  private readonly sealKey?: Buffer;

  constructor(options: {
    machineId: string;
    workspaceId: string;
    directory?: string | (() => string);
    sealKey?: Buffer;
  }) {
    if (options.sealKey && options.sealKey.length !== 32) {
      throw new Error('Connector credential sealKey must be 32 bytes');
    }
    this.scopeKey = `${options.machineId}:${options.workspaceId}`;
    this.sealKey = options.sealKey;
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
    return parseSecretPayload(raw, {
      scopeKey: this.scopeKey,
      connectionId,
      sealKey: this.sealKey,
    });
  }

  async set(connectionId: string, secrets: Readonly<Record<string, string>>): Promise<void> {
    const normalized = normalizeSecretRecord(secrets) ?? {};
    const envelope: BoundConnectorSecretEnvelope = {
      v: 2,
      scopeKey: this.scopeKey,
      connectionId,
      secrets: normalized,
    };
    const serialized = JSON.stringify(
      this.sealKey ? sealEnvelopePayload(envelope, this.sealKey) : envelope
    );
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
