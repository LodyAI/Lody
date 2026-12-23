import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  DEFAULT_GITHUB_BASE_URL,
  DEFAULT_GITLAB_BASE_URL,
  deriveGitHostInstanceId,
  normalizeGitHostBaseUrl,
  normalizeUserGitHostUrl,
  type GitHostAuthMode,
  type GitHostInstanceConfig,
  type GitHostInstanceDescriptor,
  type GitHostInstanceSource,
  type GitHostKind,
  type GitHostTlsConfig,
} from '@lody/shared';
import { getLodyDataDir } from '@lody/shared/node/installation-profile';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { writeFileAtomicSync, writePrivateCredentialFile } from '@/lib/private-credential-file';
import type { ResolvedPollCredential } from '@/lib/pr-poller/pr-poll-provider';
import { toShared } from '@/platform/process-options';
import type { GitLabInstanceConfig } from './gitlab-protocol';
import type { GitLabTransport } from './gitlab-transport';

export type ResolvedGitLabCredential = ResolvedPollCredential & {
  readonly viewerUserId: string | null;
};

const CONFIG_FILE_NAME = 'git-hosts.json';
const CREDENTIALS_FILE_NAME = 'git-host-credentials.json';
const STORE_VERSION = 1;
const GLAB_REFRESH_MS = 60_000;
const VIEWER_CACHE_TTL_MS = 5 * 60_000;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

type PersistedGitHostsFile = { version: 1; instances: GitLabInstanceConfig[] };
type PersistedGitHostCredentialsFile = { version: 1; tokens: Record<string, string> };

export type StoredGitHostEntry = {
  config: GitLabInstanceConfig;
  source: GitHostInstanceSource;
  hasToken: boolean;
};

export type DiscoveredGlabHost = {
  rawHost: string;
  config: GitLabInstanceConfig;
  inlineToken?: string;
};

export type UpsertGitHostInstanceInput = {
  kind: 'gitlab';
  baseUrl: string;
  displayName?: string;
  sshHosts?: string[];
  authMode?: GitHostAuthMode;
  envVar?: string;
  tls?: GitHostTlsConfig | null;
  /** `string` stores/replaces the PAT, `null` clears it, `undefined` keeps any existing PAT. */
  token?: string | null;
};

export type GitHostStoreDeps = {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  nowMs?: () => number;
  readGlabConfigText?: (filePath: string) => string | null;
  fetchGlabCliToken?: (
    host: string
  ) => Promise<{ outcome: 'token'; token: string } | { outcome: 'missing' | 'not-authed' }>;
};

const BUILTIN_INSTANCES: readonly GitLabInstanceConfig[] = [
  {
    id: 'gitlab.com',
    kind: 'gitlab',
    displayName: 'GitLab',
    baseUrl: DEFAULT_GITLAB_BASE_URL,
    authMode: 'auto',
  },
];

export function parseGlabConfigYaml(content: string): DiscoveredGlabHost[] {
  let doc: unknown;
  try {
    doc = parseYaml(content);
  } catch {
    return [];
  }
  if (!doc || typeof doc !== 'object') return [];
  const hosts = (doc as { hosts?: unknown }).hosts;
  if (!hosts || typeof hosts !== 'object' || Array.isArray(hosts)) return [];

  const results: DiscoveredGlabHost[] = [];
  for (const [rawHostKey, rawProps] of Object.entries(hosts as Record<string, unknown>)) {
    const rawHost = rawHostKey.trim();
    if (!rawHost || !rawProps || typeof rawProps !== 'object' || Array.isArray(rawProps)) continue;
    const props = rawProps as Record<string, unknown>;
    const str = (key: string): string => (typeof props[key] === 'string' ? props[key].trim() : '');
    const protocol = str('api_protocol').toLowerCase() === 'http' ? 'http' : 'https';
    const apiHost = (str('api_host') || rawHost).replace(/^https?:\/\//i, '').replace(/\/+$/g, '');
    const subfolder = str('subfolder').replace(/^\/+|\/+$/g, '');
    const baseUrl = normalizeGitHostBaseUrl(
      subfolder ? `${protocol}://${apiHost}/${subfolder}` : `${protocol}://${apiHost}`
    );
    if (!baseUrl) continue;

    const sshHosts =
      rawHost.toLowerCase() !== apiHost.toLowerCase() ? [rawHost.toLowerCase()] : undefined;
    const token = str('token');
    results.push({
      rawHost,
      config: {
        id: deriveGitHostInstanceId('gitlab', baseUrl),
        kind: 'gitlab',
        ...(baseUrl === DEFAULT_GITLAB_BASE_URL ? { displayName: 'GitLab' } : {}),
        baseUrl,
        ...(sshHosts ? { sshHosts } : {}),
        authMode: 'cli',
      },
      ...(token ? { inlineToken: token } : {}),
    });
  }
  return results;
}

export function getDefaultGlabConfigPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir()
): string[] {
  const paths: string[] = [];
  if (env.GLAB_CONFIG_DIR?.trim()) paths.push(path.join(env.GLAB_CONFIG_DIR.trim(), 'config.yml'));
  if (env.XDG_CONFIG_HOME?.trim()) {
    paths.push(path.join(env.XDG_CONFIG_HOME.trim(), 'glab-cli', 'config.yml'));
  }
  if (platform === 'darwin') {
    paths.push(path.join(homeDir, 'Library', 'Application Support', 'glab-cli', 'config.yml'));
  } else if (platform === 'win32') {
    if (env.APPDATA?.trim()) paths.push(path.join(env.APPDATA.trim(), 'glab-cli', 'config.yml'));
    if (env.LOCALAPPDATA?.trim()) {
      paths.push(path.join(env.LOCALAPPDATA.trim(), 'glab-cli', 'config.yml'));
    }
  }
  paths.push(path.join(homeDir, '.config', 'glab-cli', 'config.yml'));
  return [...new Set(paths)];
}

export function resolveEnvGitLabToken(
  instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'envVar'>,
  env: NodeJS.ProcessEnv
): string | null {
  if (instance.envVar) {
    return env[instance.envVar]?.trim() || null;
  }
  const configuredHost = env.GITLAB_HOST?.trim() || env.GITLAB_API_HOST?.trim();
  const hostMatches = !configuredHost
    ? instance.baseUrl.toLowerCase() === DEFAULT_GITLAB_BASE_URL
    : normalizeUserGitHostUrl(configuredHost)?.toLowerCase() === instance.baseUrl.toLowerCase();
  if (!hostMatches) return null;
  return (
    env.GITLAB_TOKEN?.trim() ||
    env.GITLAB_ACCESS_TOKEN?.trim() ||
    env.OAUTH_TOKEN?.trim() ||
    env.GL_TOKEN?.trim() ||
    null
  );
}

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

function normalizePersistedConfig(value: unknown): GitLabInstanceConfig | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.kind !== 'gitlab') return null;
  if (typeof record.baseUrl !== 'string') return null;
  const baseUrl = normalizeGitHostBaseUrl(record.baseUrl);
  if (!baseUrl) return null;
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
    typeof record.envVar === 'string' && ENV_VAR_NAME_RE.test(record.envVar.trim())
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
    id: deriveGitHostInstanceId('gitlab', baseUrl),
    kind: 'gitlab',
    ...(displayName ? { displayName } : {}),
    baseUrl,
    ...(sshHosts ? { sshHosts } : {}),
    authMode,
    ...(envVar ? { envVar } : {}),
    ...(tls ? { tls } : {}),
  };
}

function writeConfigFileAtomic(filePath: string, payload: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileAtomicSync(filePath, payload, 0o644);
}

const defaultReadFileText = (filePath: string): string | null => {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
};

const defaultFetchGlabCliToken = async (
  host: string
): Promise<{ outcome: 'token'; token: string } | { outcome: 'missing' | 'not-authed' }> => {
  try {
    const { stdout } = await runCommandTextLegacy(
      {
        command: 'glab',
        args: ['config', 'get', 'token', '--host', host],
        timeout: 5_000,
        check: 'exit-0',
      },
      toShared()
    );
    const token = stdout.trim();
    return token ? { outcome: 'token', token } : { outcome: 'not-authed' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { outcome: code === 'ENOENT' ? 'missing' : 'not-authed' };
  }
};

type CachedFile<T> = { mtimeMs: number | null; data: T };

function readMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Machine-local store for Git host instances, `0600` PAT credentials, `glab` CLI
 * discovery, and per-instance GitLab credential resolution.
 */
export class GitHostStore {
  private readonly configPath: string;
  private readonly credentialsPath: string;
  private readonly nowMs: () => number;
  private readonly readGlabConfigText: (filePath: string) => string | null;
  private readonly fetchGlabCliToken: NonNullable<GitHostStoreDeps['fetchGlabCliToken']>;
  private readonly listeners = new Set<() => void>();

  private configCache: CachedFile<GitLabInstanceConfig[]> | null = null;
  private tokensCache: CachedFile<Record<string, string>> | null = null;
  private glabHostsCache: DiscoveredGlabHost[] = [];
  private glabLoadedAtMs = 0;
  private readonly glabTokenCache = new Map<string, { token: string | null; atMs: number }>();
  private readonly viewerCache = new Map<
    string,
    { token: string; userId: string | null; atMs: number }
  >();

  constructor(private readonly deps: GitHostStoreDeps = {}) {
    const dataDir = deps.dataDir ?? getLodyDataDir();
    this.configPath = path.join(dataDir, CONFIG_FILE_NAME);
    this.credentialsPath = path.join(dataDir, CREDENTIALS_FILE_NAME);
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.readGlabConfigText = deps.readGlabConfigText ?? defaultReadFileText;
    this.fetchGlabCliToken = deps.fetchGlabCliToken ?? defaultFetchGlabCliToken;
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
      } catch {}
    }
  }

  private readCachedJsonFile<T>(
    filePath: string,
    cache: CachedFile<T> | null,
    setCache: (next: CachedFile<T>) => void,
    empty: () => T,
    parse: (raw: unknown) => T
  ): T {
    const mtimeMs = readMtimeMs(filePath);
    if (cache && cache.mtimeMs === mtimeMs) return cache.data;
    if (mtimeMs === null) {
      const data = empty();
      setCache({ mtimeMs: null, data });
      return data;
    }
    try {
      const data = parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
      setCache({ mtimeMs, data });
      return data;
    } catch {
      const data = empty();
      setCache({ mtimeMs, data });
      return data;
    }
  }

  private readManualConfigs(): GitLabInstanceConfig[] {
    return this.readCachedJsonFile(
      this.configPath,
      this.configCache,
      (next) => {
        this.configCache = next;
      },
      () => [],
      (raw) => {
        const parsed = raw as Partial<PersistedGitHostsFile>;
        const deduped = new Map<string, GitLabInstanceConfig>();
        if (Array.isArray(parsed.instances)) {
          for (const item of parsed.instances) {
            const normalized = normalizePersistedConfig(item);
            if (normalized) deduped.set(normalized.id, normalized);
          }
        }
        return [...deduped.values()];
      }
    );
  }

  private writeManualConfigs(instances: GitLabInstanceConfig[]): void {
    const payload = `${JSON.stringify({ version: STORE_VERSION, instances } satisfies PersistedGitHostsFile, null, 2)}\n`;
    writeConfigFileAtomic(this.configPath, payload);
    this.configCache = { mtimeMs: readMtimeMs(this.configPath), data: instances };
  }

  private readStoredTokens(): Record<string, string> {
    return this.readCachedJsonFile(
      this.credentialsPath,
      this.tokensCache,
      (next) => {
        this.tokensCache = next;
      },
      () => ({}),
      (raw) => {
        const parsed = raw as Partial<PersistedGitHostCredentialsFile>;
        const clean: Record<string, string> = {};
        if (parsed.tokens && typeof parsed.tokens === 'object') {
          for (const [key, value] of Object.entries(parsed.tokens)) {
            if (typeof value === 'string' && value.trim()) clean[key] = value.trim();
          }
        }
        return clean;
      }
    );
  }

  private writeStoredTokens(tokens: Record<string, string>): void {
    const dir = path.dirname(this.credentialsPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload = `${JSON.stringify({ version: STORE_VERSION, tokens } satisfies PersistedGitHostCredentialsFile, null, 2)}\n`;
    writePrivateCredentialFile(this.credentialsPath, payload);
    this.tokensCache = { mtimeMs: readMtimeMs(this.credentialsPath), data: { ...tokens } };
  }

  getStoredToken(instanceId: string): string | null {
    return this.readStoredTokens()[instanceId] ?? null;
  }

  listGlabHosts(forceRefresh = false): DiscoveredGlabHost[] {
    const now = this.nowMs();
    if (!forceRefresh && this.glabLoadedAtMs > 0 && now - this.glabLoadedAtMs < GLAB_REFRESH_MS) {
      return this.glabHostsCache;
    }
    const candidates = getDefaultGlabConfigPaths(
      this.deps.env ?? process.env,
      this.deps.platform ?? process.platform,
      this.deps.homeDir ?? os.homedir()
    );
    const merged = new Map<string, DiscoveredGlabHost>();
    for (const filePath of candidates) {
      const text = this.readGlabConfigText(filePath);
      if (!text) continue;
      for (const entry of parseGlabConfigYaml(text)) {
        if (!merged.has(entry.config.id)) merged.set(entry.config.id, entry);
      }
    }
    this.glabHostsCache = [...merged.values()];
    this.glabLoadedAtMs = now;
    return this.glabHostsCache;
  }

  private mergeConfiguredInstances(forceRefreshDiscovery = false): Array<{
    config: GitLabInstanceConfig;
    source: GitHostInstanceSource;
  }> {
    const byId = new Map<string, { config: GitLabInstanceConfig; source: GitHostInstanceSource }>();
    for (const builtin of BUILTIN_INSTANCES)
      byId.set(builtin.id, { config: builtin, source: 'builtin' });
    for (const discovered of this.listGlabHosts(forceRefreshDiscovery)) {
      if (!byId.has(discovered.config.id)) {
        byId.set(discovered.config.id, { config: discovered.config, source: 'cli' });
      }
    }
    for (const manual of this.readManualConfigs()) {
      byId.set(manual.id, { config: manual, source: 'manual' });
    }
    return [...byId.values()];
  }

  /** Non-secret host list; never reads `git-host-credentials.json`. */
  listDescriptors(options?: { forceRefreshDiscovery?: boolean }): GitHostInstanceDescriptor[] {
    const descriptors: GitHostInstanceDescriptor[] = this.mergeConfiguredInstances(
      options?.forceRefreshDiscovery === true
    ).map((item) => item.config);
    if (!descriptors.some((item) => item.id === 'github.com')) {
      descriptors.push({
        id: 'github.com',
        kind: 'github',
        baseUrl: DEFAULT_GITHUB_BASE_URL,
      });
    }
    return descriptors;
  }

  listEntries(options?: { forceRefreshDiscovery?: boolean }): StoredGitHostEntry[] {
    const tokens = this.readStoredTokens();
    return this.mergeConfiguredInstances(options?.forceRefreshDiscovery === true).map(
      ({ config, source }) => ({
        config,
        source,
        hasToken: Boolean(tokens[config.id]),
      })
    );
  }

  findById(instanceId: string): StoredGitHostEntry | undefined {
    return this.listEntries().find((entry) => entry.config.id === instanceId);
  }

  findByBaseUrl(kind: GitHostKind, baseUrl: string): StoredGitHostEntry | undefined {
    const normalized = normalizeGitHostBaseUrl(baseUrl);
    if (!normalized) return undefined;
    return this.findById(deriveGitHostInstanceId(kind, normalized));
  }

  buildCandidateConfig(
    input: UpsertGitHostInstanceInput,
    previous?: GitLabInstanceConfig
  ): GitLabInstanceConfig {
    if (input.kind !== 'gitlab') {
      throw new Error(`Unsupported locally stored Git host kind: ${JSON.stringify(input.kind)}`);
    }
    const baseUrl = normalizeGitHostBaseUrl(input.baseUrl);
    if (!baseUrl) {
      throw new Error(`Invalid Git host URL: ${JSON.stringify(input.baseUrl)}`);
    }
    const envVarRaw = input.envVar?.trim();
    if (envVarRaw && !ENV_VAR_NAME_RE.test(envVarRaw)) {
      throw new Error(`Invalid environment variable name: ${JSON.stringify(envVarRaw)}`);
    }
    const sshHosts = sanitizeSshHosts(input.sshHosts);
    const tls = sanitizeTls(input.tls === undefined ? previous?.tls : input.tls);
    return {
      id: deriveGitHostInstanceId('gitlab', baseUrl),
      kind: 'gitlab',
      ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
      baseUrl,
      ...(sshHosts ? { sshHosts } : {}),
      authMode: input.authMode ?? previous?.authMode ?? 'auto',
      ...(envVarRaw ? { envVar: envVarRaw } : {}),
      ...(tls ? { tls } : {}),
    };
  }

  upsertInstance(input: UpsertGitHostInstanceInput): StoredGitHostEntry {
    const existingManual = this.readManualConfigs();
    const baseUrl = normalizeGitHostBaseUrl(input.baseUrl);
    if (!baseUrl) {
      throw new Error(`Invalid Git host URL: ${JSON.stringify(input.baseUrl)}`);
    }
    const id = deriveGitHostInstanceId(input.kind, baseUrl);
    const previous = existingManual.find((item) => item.id === id);
    const nextConfig = this.buildCandidateConfig(input, previous);

    this.writeManualConfigs([...existingManual.filter((item) => item.id !== id), nextConfig]);

    if (input.token !== undefined) {
      const tokens = { ...this.readStoredTokens() };
      if (input.token === null || !input.token.trim()) {
        delete tokens[id];
      } else {
        tokens[id] = input.token.trim();
      }
      this.writeStoredTokens(tokens);
    }

    this.invalidateCredential(id);
    this.emitChange();
    return this.findById(id)!;
  }

  removeInstance(instanceId: string): boolean {
    const existingManual = this.readManualConfigs();
    const nextManual = existingManual.filter((item) => item.id !== instanceId);
    const tokens = { ...this.readStoredTokens() };
    const hadToken = Object.hasOwn(tokens, instanceId);
    const hadManual = nextManual.length !== existingManual.length;
    if (!hadManual && !hadToken) return false;

    if (hadManual) this.writeManualConfigs(nextManual);
    if (hadToken) {
      delete tokens[instanceId];
      this.writeStoredTokens(tokens);
    }
    this.invalidateCredential(instanceId);
    this.emitChange();
    return true;
  }

  private async resolveGlabToken(
    instance: Pick<GitHostInstanceConfig, 'id' | 'baseUrl'>
  ): Promise<string | null> {
    const now = this.nowMs();
    const cached = this.glabTokenCache.get(instance.id);
    if (cached && now - cached.atMs < GLAB_REFRESH_MS) return cached.token;

    const matched = this.listGlabHosts().find((entry) => entry.config.id === instance.id);
    if (matched?.inlineToken) {
      this.glabTokenCache.set(instance.id, { token: matched.inlineToken, atMs: now });
      return matched.inlineToken;
    }

    let cliHost = matched?.rawHost;
    if (!cliHost) {
      try {
        cliHost = new URL(instance.baseUrl).host;
      } catch {
        return null;
      }
    }
    const harvested = await this.fetchGlabCliToken(cliHost);
    const token = harvested.outcome === 'token' ? harvested.token : null;
    this.glabTokenCache.set(instance.id, { token, atMs: now });
    return token;
  }

  /** Resolve the local token without performing any network `/api/v4/user` probe. */
  async resolveRawToken(
    instance: GitLabInstanceConfig
  ): Promise<{ token: string; source: 'pat' | 'env' | 'glab' } | null> {
    const env = this.deps.env ?? process.env;
    if (instance.authMode === 'pat' || instance.authMode === 'auto') {
      const stored = this.getStoredToken(instance.id);
      if (stored) return { token: stored, source: 'pat' };
    }
    if (instance.authMode === 'env' || instance.authMode === 'auto') {
      const fromEnv = resolveEnvGitLabToken(instance, env);
      if (fromEnv) return { token: fromEnv, source: 'env' };
    }
    if (instance.authMode === 'cli' || instance.authMode === 'auto') {
      const fromGlab = await this.resolveGlabToken(instance);
      if (fromGlab) return { token: fromGlab, source: 'glab' };
    }
    return null;
  }

  async resolveGitLabCredential(
    instance: GitLabInstanceConfig,
    transport: GitLabTransport,
    options?: { signal?: AbortSignal }
  ): Promise<ResolvedGitLabCredential | null> {
    const raw = await this.resolveRawToken(instance);
    if (!raw) return null;
    const { token, source } = raw;

    const now = this.nowMs();
    const cachedViewer = this.viewerCache.get(instance.id);
    let userId: string | null;
    if (
      cachedViewer &&
      cachedViewer.token === token &&
      now - cachedViewer.atMs < VIEWER_CACHE_TTL_MS
    ) {
      userId = cachedViewer.userId;
    } else {
      const viewer = await transport.fetchViewer({ instance, token, signal: options?.signal });
      userId = viewer.ok ? viewer.viewer.id : null;
      this.viewerCache.set(instance.id, { token, userId, atMs: now });
    }

    const scopePrefix = instance.id.startsWith('gitlab:') ? instance.id : `gitlab:${instance.id}`;
    return {
      token,
      source,
      credentialScope: userId ? `${scopePrefix}:user:${userId}` : `${scopePrefix}:unidentified`,
      viewerUserId: userId,
    };
  }

  invalidateCredential(instanceId: string, token?: string): void {
    const cached = this.viewerCache.get(instanceId);
    if (!token || (cached?.token === token && cached.userId !== null)) {
      this.viewerCache.delete(instanceId);
    }
    this.glabLoadedAtMs = 0;
    this.glabTokenCache.delete(instanceId);
  }
}
