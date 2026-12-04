import {
  DEFAULT_GITLAB_BASE_URL,
  deriveGitHostInstanceId,
  normalizeGitHostBaseUrl,
  type GitHostInstanceConfig,
  type GitHostInstanceDescriptor,
  type MachineGitHostSummary,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { GlabDiscovery, type GlabDiscoveryDeps } from './glab-discovery';
import {
  GitHostInstanceStore,
  type GitHostInstanceStoreDeps,
  type UpsertGitHostInstanceInput,
} from './instance-store';
import {
  GitLabClient,
  type GitLabClientDeps,
  type GitLabConnectionTestResult,
} from './gitlab-client';
import { GitLabCredentialResolver } from './gitlab-credential-resolver';

export * from './glab-discovery';
export * from './instance-store';
export * from './gitlab-client';
export * from './gitlab-credential-resolver';
export * from './control';

type CachedProbe = GitLabConnectionTestResult & { checkedAtMs: number };

export type GitHostServiceDeps = {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  nowMs?: () => number;
  glabDiscovery?: GlabDiscoveryDeps;
  client?: GitLabClientDeps;
  store?: GitHostInstanceStoreDeps;
};

/**
 * Machine-local coordinator for Git host instances (first-class self-hosted
 * GitLab + gitlab.com). Owns instance persistence, glab discovery, TLS-aware
 * API transport, credential resolution, and live connection probes.
 */
export class GitHostService {
  readonly store: GitHostInstanceStore;
  readonly client: GitLabClient;
  readonly gitlabCredentials: GitLabCredentialResolver;
  private readonly nowMs: () => number;
  private readonly probes = new Map<string, CachedProbe>();

  constructor(deps: GitHostServiceDeps = {}) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    const glabDiscovery = new GlabDiscovery({
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
      ...deps.glabDiscovery,
    });
    this.store = new GitHostInstanceStore({
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
      glabDiscovery,
      ...deps.store,
    });
    this.client = new GitLabClient({
      ...(deps.logger ? { logger: deps.logger } : {}),
      ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
      ...deps.client,
    });
    this.gitlabCredentials = new GitLabCredentialResolver({
      instanceStore: this.store,
      client: this.client,
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
      ...(deps.logger ? { logger: deps.logger } : {}),
    });
  }

  onChange(listener: () => void): () => void {
    return this.store.onChange(listener);
  }

  listDescriptors(options?: { forceRefreshDiscovery?: boolean }): GitHostInstanceDescriptor[] {
    return this.store.listDescriptors(options);
  }

  /**
   * Resolve the effective `GitHostInstanceConfig` for a GitLab `baseUrl`.
   * Falls back to an ephemeral auto-auth instance when a remote matched via
   * hostname heuristic (e.g. `https://gitlab.company.com`) without manual setup.
   */
  resolveGitLabInstance(baseUrl: string): GitHostInstanceConfig | null {
    const normalized = normalizeGitHostBaseUrl(baseUrl);
    if (!normalized) return null;
    const stored = this.store.findByBaseUrl('gitlab', normalized);
    if (stored) return stored.config;
    return {
      id: deriveGitHostInstanceId('gitlab', normalized),
      kind: 'gitlab',
      ...(normalized === DEFAULT_GITLAB_BASE_URL ? { displayName: 'GitLab' } : {}),
      baseUrl: normalized,
      authMode: 'auto',
    };
  }

  async listSummaries(options?: {
    probe?: boolean;
    forceRefreshDiscovery?: boolean;
  }): Promise<MachineGitHostSummary[]> {
    const entries = this.store.listEntries({
      forceRefreshDiscovery: options?.forceRefreshDiscovery,
    });

    const summaries: MachineGitHostSummary[] = [];
    for (const entry of entries) {
      if (options?.probe && entry.config.kind === 'gitlab') {
        await this.probeInstance(entry.config);
      }
      const probe = this.probes.get(entry.config.id);
      summaries.push({
        ...entry.config,
        source: entry.source,
        hasToken: entry.hasToken,
        status: probe?.status ?? (entry.hasToken ? 'unconfigured' : 'unconfigured'),
        ...(probe?.account ? { account: probe.account } : {}),
        ...(probe?.serverVersion ? { serverVersion: probe.serverVersion } : {}),
        ...(probe?.graphqlSupported !== undefined
          ? { graphqlSupported: probe.graphqlSupported }
          : {}),
        ...(probe?.error ? { lastError: probe.error } : {}),
        ...(probe?.checkedAtMs ? { checkedAtMs: probe.checkedAtMs } : {}),
      });
    }
    return summaries;
  }

  async probeInstance(
    instance: GitHostInstanceConfig,
    overrideToken?: string | null
  ): Promise<GitLabConnectionTestResult> {
    let token = overrideToken?.trim() || null;
    if (!token) {
      const resolved = await this.gitlabCredentials.resolve(instance);
      token = resolved?.token ?? null;
    }
    const result = await this.client.testConnection({ instance, token });
    this.probes.set(instance.id, { ...result, checkedAtMs: this.nowMs() });
    return result;
  }

  async testConnectionInput(
    input: UpsertGitHostInstanceInput
  ): Promise<GitLabConnectionTestResult> {
    const baseUrl = normalizeGitHostBaseUrl(input.baseUrl);
    if (!baseUrl) {
      return { status: 'unreachable', error: `Invalid Git host URL: ${input.baseUrl}` };
    }
    const id = deriveGitHostInstanceId(input.kind, baseUrl);
    const existing = this.store.findById(id)?.config;
    const candidate: GitHostInstanceConfig = {
      id,
      kind: input.kind,
      baseUrl,
      authMode: input.authMode ?? existing?.authMode ?? 'auto',
      ...(input.envVar?.trim() ? { envVar: input.envVar.trim() } : {}),
      ...(input.tls === null
        ? {}
        : input.tls
          ? { tls: input.tls }
          : existing?.tls
            ? { tls: existing.tls }
            : {}),
    };
    const token =
      input.token !== undefined
        ? input.token
        : (this.store.getStoredToken(id) ??
          (await this.gitlabCredentials.resolve(candidate))?.token ??
          null);
    return await this.client.testConnection({ instance: candidate, token });
  }

  async upsertInstance(input: UpsertGitHostInstanceInput): Promise<MachineGitHostSummary> {
    const entry = this.store.upsertInstance(input);
    this.gitlabCredentials.invalidate(entry.config.id);
    this.probes.delete(entry.config.id);
    if (entry.config.kind === 'gitlab') {
      await this.probeInstance(entry.config);
    }
    const summaries = await this.listSummaries();
    return summaries.find((s) => s.id === entry.config.id)!;
  }

  removeInstance(instanceId: string): boolean {
    const removed = this.store.removeInstance(instanceId);
    this.gitlabCredentials.invalidate(instanceId);
    this.probes.delete(instanceId);
    return removed;
  }

  async dispose(): Promise<void> {
    await this.client.dispose();
  }
}

let defaultService: GitHostService | null = null;

export function getDefaultGitHostService(): GitHostService {
  if (!defaultService) {
    defaultService = new GitHostService();
  }
  return defaultService;
}
