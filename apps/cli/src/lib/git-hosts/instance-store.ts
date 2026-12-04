import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_GITHUB_BASE_URL,
  DEFAULT_GITLAB_BASE_URL,
  deriveGitHostInstanceId,
  normalizeGitHostBaseUrl,
  type GitHostAuthMode,
  type GitHostInstanceConfig,
  type GitHostInstanceDescriptor,
  type GitHostInstanceSource,
  type GitHostKind,
  type GitHostTlsConfig,
} from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { writePrivateCredentialFile } from '@/lib/private-credential-file';
import { GlabDiscovery } from './glab-discovery';

const CONFIG_FILE_NAME = 'git-hosts.json';
const CREDENTIALS_FILE_NAME = 'git-host-credentials.json';
const STORE_VERSION = 1;

type PersistedGitHostsFile = {
  version: 1;
  instances: GitHostInstanceConfig[];
};

type PersistedGitHostCredentialsFile = {
  version: 1;
  tokens: Record<string, string>;
};

export type StoredGitHostEntry = {
  config: GitHostInstanceConfig;
  source: GitHostInstanceSource;
  hasToken: boolean;
};

export type UpsertGitHostInstanceInput = {
  kind: GitHostKind;
  baseUrl: string;
  displayName?: string;
  sshHosts?: string[];
  authMode?: GitHostAuthMode;
  envVar?: string;
  tls?: GitHostTlsConfig | null;
  /** `string` stores/replaces the PAT, `null` clears it, `undefined` keeps any existing PAT. */
  token?: string | null;
};

const BUILTIN_INSTANCES: readonly GitHostInstanceConfig[] = [
  {
    id: 'gitlab.com',
    kind: 'gitlab',
    displayName: 'GitLab',
    baseUrl: DEFAULT_GITLAB_BASE_URL,
    authMode: 'auto',
  },
];

function sanitizeSshHosts(raw: readonly string[] | undefined): string[] | undefined {
  if (!raw) return undefined;
  const cleaned = [...new Set(raw.map((entry) => entry.trim().toLowerCase()).filter(Boolean))];
  return cleaned.length > 0 ? cleaned : undefined;
}

function sanitizeTls(raw: GitHostTlsConfig | null | undefined): GitHostTlsConfig | undefined {
  if (!raw) return undefined;
  const caFile = raw.caFile?.trim() || undefined;
  const insecureSkipVerify = raw.insecureSkipVerify === true ? true : undefined;
  if (!caFile && !insecureSkipVerify) return undefined;
  return {
    ...(caFile ? { caFile } : {}),
    ...(insecureSkipVerify ? { insecureSkipVerify } : {}),
  };
}

function normalizePersistedConfig(value: unknown): GitHostInstanceConfig | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== 'github' && kind !== 'gitlab') return null;
  if (typeof record.baseUrl !== 'string') return null;
  const baseUrl = normalizeGitHostBaseUrl(record.baseUrl);
  if (!baseUrl) return null;
  const id = deriveGitHostInstanceId(kind, baseUrl);
  const authMode =
    record.authMode === 'pat' ||
    record.authMode === 'env' ||
    record.authMode === 'cli' ||
    record.authMode === 'auto'
      ? record.authMode
      : 'auto';
  const displayName =
    typeof record.displayName === 'string' && record.displayName.trim()
      ? record.displayName.trim()
      : undefined;
  const envVar =
    typeof record.envVar === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(record.envVar.trim())
      ? record.envVar.trim()
      : undefined;
  const sshHosts = Array.isArray(record.sshHosts)
    ? sanitizeSshHosts(record.sshHosts.filter((item): item is string => typeof item === 'string'))
    : undefined;
  const tls =
    record.tls && typeof record.tls === 'object'
      ? sanitizeTls(record.tls as GitHostTlsConfig)
      : undefined;

  return {
    id,
    kind,
    ...(displayName ? { displayName } : {}),
    baseUrl,
    ...(sshHosts ? { sshHosts } : {}),
    authMode,
    ...(envVar ? { envVar } : {}),
    ...(tls ? { tls } : {}),
  };
}

function writeJsonAtomic(filePath: string, payload: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, payload, 'utf8');
  fs.renameSync(tmp, filePath);
}

export type GitHostInstanceStoreDeps = {
  dataDir?: string;
  glabDiscovery?: GlabDiscovery;
};

/**
 * Machine-local store for Git host instances (manual + glab-discovered + built-in).
 *
 * Non-secret config lives in `<dataDir>/git-hosts.json`; PAT tokens live in
 * `<dataDir>/git-host-credentials.json` written atomically with 0600 permissions.
 */
export class GitHostInstanceStore {
  private readonly dataDir: string;
  private readonly configPath: string;
  private readonly credentialsPath: string;
  private readonly glabDiscovery: GlabDiscovery;
  private readonly listeners = new Set<() => void>();

  constructor(deps: GitHostInstanceStoreDeps = {}) {
    this.dataDir = deps.dataDir ?? getLodyDataDir();
    this.configPath = path.join(this.dataDir, CONFIG_FILE_NAME);
    this.credentialsPath = path.join(this.dataDir, CREDENTIALS_FILE_NAME);
    this.glabDiscovery = deps.glabDiscovery ?? new GlabDiscovery();
  }

  getGlabDiscovery(): GlabDiscovery {
    return this.glabDiscovery;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Keep listener failures isolated.
      }
    }
  }

  private readManualConfigs(): GitHostInstanceConfig[] {
    try {
      const raw = fs.readFileSync(this.configPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedGitHostsFile>;
      if (!Array.isArray(parsed.instances)) return [];
      const deduped = new Map<string, GitHostInstanceConfig>();
      for (const item of parsed.instances) {
        const normalized = normalizePersistedConfig(item);
        if (normalized) {
          deduped.set(normalized.id, normalized);
        }
      }
      return [...deduped.values()];
    } catch {
      return [];
    }
  }

  private writeManualConfigs(instances: GitHostInstanceConfig[]): void {
    const file: PersistedGitHostsFile = {
      version: STORE_VERSION,
      instances,
    };
    writeJsonAtomic(this.configPath, `${JSON.stringify(file, null, 2)}\n`);
  }

  private readStoredTokens(): Record<string, string> {
    try {
      const raw = fs.readFileSync(this.credentialsPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedGitHostCredentialsFile>;
      if (!parsed.tokens || typeof parsed.tokens !== 'object') return {};
      const clean: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed.tokens)) {
        if (typeof value === 'string' && value.trim()) {
          clean[key] = value.trim();
        }
      }
      return clean;
    } catch {
      return {};
    }
  }

  private writeStoredTokens(tokens: Record<string, string>): void {
    const dir = path.dirname(this.credentialsPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    const file: PersistedGitHostCredentialsFile = {
      version: STORE_VERSION,
      tokens,
    };
    writePrivateCredentialFile(this.credentialsPath, `${JSON.stringify(file, null, 2)}\n`);
  }

  getStoredToken(instanceId: string): string | null {
    return this.readStoredTokens()[instanceId] ?? null;
  }

  listEntries(options?: { forceRefreshDiscovery?: boolean }): StoredGitHostEntry[] {
    const tokens = this.readStoredTokens();
    const byId = new Map<string, StoredGitHostEntry>();

    for (const builtin of BUILTIN_INSTANCES) {
      byId.set(builtin.id, {
        config: builtin,
        source: 'builtin',
        hasToken: Boolean(tokens[builtin.id]),
      });
    }

    for (const discovered of this.glabDiscovery.listDiscoveredHosts(
      options?.forceRefreshDiscovery === true
    )) {
      if (!byId.has(discovered.config.id)) {
        byId.set(discovered.config.id, {
          config: discovered.config,
          source: 'cli',
          hasToken: Boolean(tokens[discovered.config.id]),
        });
      }
    }

    for (const manual of this.readManualConfigs()) {
      const isBuiltin = BUILTIN_INSTANCES.some((b) => b.id === manual.id);
      byId.set(manual.id, {
        config: manual,
        source: isBuiltin ? 'manual' : 'manual',
        hasToken: Boolean(tokens[manual.id]),
      });
    }

    return [...byId.values()];
  }

  listDescriptors(options?: { forceRefreshDiscovery?: boolean }): GitHostInstanceDescriptor[] {
    const entries = this.listEntries(options).map((entry) => entry.config);
    // Ensure default github.com is always represented in descriptors.
    if (!entries.some((entry) => entry.id === 'github.com')) {
      entries.push({
        id: 'github.com',
        kind: 'github',
        baseUrl: DEFAULT_GITHUB_BASE_URL,
        authMode: 'auto',
      });
    }
    return entries;
  }

  findById(instanceId: string): StoredGitHostEntry | undefined {
    return this.listEntries().find((entry) => entry.config.id === instanceId);
  }

  findByBaseUrl(kind: GitHostKind, baseUrl: string): StoredGitHostEntry | undefined {
    const normalized = normalizeGitHostBaseUrl(baseUrl);
    if (!normalized) return undefined;
    const id = deriveGitHostInstanceId(kind, normalized);
    return this.findById(id);
  }

  upsertInstance(input: UpsertGitHostInstanceInput): StoredGitHostEntry {
    const baseUrl = normalizeGitHostBaseUrl(input.baseUrl);
    if (!baseUrl) {
      throw new Error(`Invalid Git host URL: ${JSON.stringify(input.baseUrl)}`);
    }
    const id = deriveGitHostInstanceId(input.kind, baseUrl);
    const existingManual = this.readManualConfigs();
    const previous = existingManual.find((item) => item.id === id);

    const envVarRaw = input.envVar?.trim();
    if (envVarRaw && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envVarRaw)) {
      throw new Error(`Invalid environment variable name: ${JSON.stringify(envVarRaw)}`);
    }

    const nextConfig: GitHostInstanceConfig = {
      id,
      kind: input.kind,
      ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
      baseUrl,
      ...(sanitizeSshHosts(input.sshHosts) ? { sshHosts: sanitizeSshHosts(input.sshHosts) } : {}),
      authMode: input.authMode ?? previous?.authMode ?? 'auto',
      ...(envVarRaw ? { envVar: envVarRaw } : {}),
      ...(sanitizeTls(input.tls === undefined ? previous?.tls : input.tls)
        ? { tls: sanitizeTls(input.tls === undefined ? previous?.tls : input.tls) }
        : {}),
    };

    const nextManual = existingManual.filter((item) => item.id !== id);
    nextManual.push(nextConfig);
    this.writeManualConfigs(nextManual);

    if (input.token !== undefined) {
      const tokens = this.readStoredTokens();
      if (input.token === null || !input.token.trim()) {
        delete tokens[id];
      } else {
        tokens[id] = input.token.trim();
      }
      this.writeStoredTokens(tokens);
    }

    this.glabDiscovery.invalidate(id);
    this.emitChange();
    return this.findById(id)!;
  }

  removeInstance(instanceId: string): boolean {
    const existingManual = this.readManualConfigs();
    const nextManual = existingManual.filter((item) => item.id !== instanceId);
    const tokens = this.readStoredTokens();
    const hadToken = Object.hasOwn(tokens, instanceId);
    const hadManual = nextManual.length !== existingManual.length;

    if (!hadManual && !hadToken) return false;

    if (hadManual) {
      this.writeManualConfigs(nextManual);
    }
    if (hadToken) {
      delete tokens[instanceId];
      this.writeStoredTokens(tokens);
    }

    this.glabDiscovery.invalidate(instanceId);
    this.emitChange();
    return true;
  }
}
