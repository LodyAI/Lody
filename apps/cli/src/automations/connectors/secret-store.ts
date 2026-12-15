import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { writePrivateCredentialFile } from '@/lib/private-credential-file';

const KEYRING_SERVICE = 'Lody Bot Connectors';
const KEYRING_TIMEOUT_MS = 10_000;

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
 * Uses the OS credential store (`@napi-rs/keyring`) when available and falls back
 * transparently to an owner-only (`0o600`) atomic file under the local Lody data
 * directory in headless/locked-keychain environments. Secrets never enter SQLite
 * tables or synced Workspace Flock documents.
 */
export class SystemConnectorSecretStore implements ConnectorSecretStore {
  private readonly scopeKey: string;
  private readonly fallbackFilePath: string;

  constructor(options: { machineId: string; workspaceId: string; dataDir?: string }) {
    this.scopeKey = `${options.machineId}:${options.workspaceId}`;
    const hash = createHash('sha256')
      .update(JSON.stringify([options.machineId, options.workspaceId]))
      .digest('hex')
      .slice(0, 24);
    const baseDir = options.dataDir ?? getLodyDataDir();
    this.fallbackFilePath = path.join(baseDir, 'automations', `connector-secrets-${hash}.json`);
  }

  private keyringAccount(connectionId: string): string {
    return `${this.scopeKey}:${connectionId}`;
  }

  private async openKeyringEntry(connectionId: string) {
    const { AsyncEntry } = await import('@napi-rs/keyring');
    return new AsyncEntry(KEYRING_SERVICE, this.keyringAccount(connectionId), {
      linux: { store: 'secret-service' },
    });
  }

  private readFallbackMap(): Record<string, Record<string, string>> {
    try {
      const raw = fs.readFileSync(this.fallbackFilePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const out: Record<string, Record<string, string>> = {};
      for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
        const normalized = parseSecretPayload(JSON.stringify(entry));
        if (normalized) out[id] = normalized;
      }
      return out;
    } catch {
      return {};
    }
  }

  private writeFallbackMap(map: Record<string, Record<string, string>>): void {
    fs.mkdirSync(path.dirname(this.fallbackFilePath), { recursive: true, mode: 0o700 });
    writePrivateCredentialFile(this.fallbackFilePath, JSON.stringify(map, null, 2));
  }

  async get(connectionId: string): Promise<Record<string, string> | null> {
    try {
      const entry = await this.openKeyringEntry(connectionId);
      const raw = await entry.getPassword(AbortSignal.timeout(KEYRING_TIMEOUT_MS));
      const parsed = parseSecretPayload(raw);
      if (parsed) return parsed;
    } catch {
      // Keyring unavailable or locked; fall through to owner-only local file.
    }
    const fallback = this.readFallbackMap();
    return fallback[connectionId] ? { ...fallback[connectionId] } : null;
  }

  async set(connectionId: string, secrets: Readonly<Record<string, string>>): Promise<void> {
    const serialized = JSON.stringify(secrets);
    try {
      const entry = await this.openKeyringEntry(connectionId);
      await entry.setPassword(serialized, AbortSignal.timeout(KEYRING_TIMEOUT_MS));
      // Remove any older fallback entry once keyring storage succeeds.
      const fallback = this.readFallbackMap();
      if (connectionId in fallback) {
        delete fallback[connectionId];
        this.writeFallbackMap(fallback);
      }
      return;
    } catch {
      // Fall back to atomic owner-only 0o600 local credential file.
    }
    const fallback = this.readFallbackMap();
    fallback[connectionId] = { ...secrets };
    this.writeFallbackMap(fallback);
  }

  async delete(connectionId: string): Promise<void> {
    try {
      const entry = await this.openKeyringEntry(connectionId);
      await entry.deleteCredential(AbortSignal.timeout(KEYRING_TIMEOUT_MS));
    } catch {
      // Best-effort keyring removal.
    }
    const fallback = this.readFallbackMap();
    if (connectionId in fallback) {
      delete fallback[connectionId];
      this.writeFallbackMap(fallback);
    }
  }
}
