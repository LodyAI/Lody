import {
  DEFAULT_GITLAB_BASE_URL,
  deriveGitHostInstanceId,
  normalizeGitHostBaseUrl,
  normalizeRepoPathSegments,
  normalizeUserGitHostUrl,
  type DiscoveredGitHostCandidate,
  type GitHostConnectionTestResult,
  type GitHostInstanceDescriptor,
  type GitHostRepositorySummary,
  type GitLabRepoRef,
  type MachineGitHostControlOperation,
  type MachineGitHostControlResult,
  type MachineGitHostSummary,
} from '@lody/shared';
import { mapWithConcurrency } from '@/lib/bounded-concurrency';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import type { PrPollQueryOutcome, ResolvedPollCredential } from '@/lib/pr-poller/pr-poll-provider';
import {
  discoverGitLabHostCandidates,
  type GitHostDiscoveryDeps,
  type LocalProjectDiscoveryHint,
} from './discovery';
import {
  fetchGitLabFilePair,
  fetchGitLabMrChanges,
  fetchGitLabMrDetails,
  listGitLabBranches,
  listGitLabProjects,
  performGitLabMrAction,
} from './gitlab-mr-api';
import type { GitLabConnectionTestResult, GitLabInstanceConfig } from './gitlab-protocol';
import { GitLabHttpError, GitLabTransport, type GitLabTransportDeps } from './gitlab-transport';
import {
  GitHostStore,
  type GitHostStoreDeps,
  type StoredGitHostEntry,
  type UpsertGitHostInstanceInput,
} from './host-store';

type CachedProbe = GitLabConnectionTestResult & { checkedAtMs: number };

export type GitHostServiceDeps = {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  nowMs?: () => number;
  store?: GitHostStoreDeps;
  discovery?: GitHostDiscoveryDeps;
  transport?: GitLabTransportDeps;
};

export type MachineGitHostControlContext = {
  listLocalProjects?: () => Promise<LocalProjectDiscoveryHint[]>;
};

function toRpcTestResult(result: GitLabConnectionTestResult): GitHostConnectionTestResult {
  if (result.status === 'connected') {
    return {
      ok: true,
      status: 'connected',
      account: result.account,
      ...(result.serverVersion ? { serverVersion: result.serverVersion } : {}),
      graphqlSupported: result.graphqlSupported,
    };
  }
  return {
    ok: false,
    status: result.status,
    ...(result.serverVersion ? { serverVersion: result.serverVersion } : {}),
    error: result.error,
  };
}

function normalizeControlUpsertInput(
  raw: Extract<MachineGitHostControlOperation, { action: 'upsert' }>['input']
): { ok: true; input: UpsertGitHostInstanceInput } | { ok: false; error: string } {
  const normalizedUrl = normalizeUserGitHostUrl(raw.baseUrl);
  if (!normalizedUrl) {
    return { ok: false, error: `Invalid Git host URL: ${raw.baseUrl}` };
  }
  return {
    ok: true,
    input: {
      kind: raw.kind ?? 'gitlab',
      baseUrl: normalizedUrl,
      ...(raw.displayName !== undefined ? { displayName: raw.displayName } : {}),
      ...(raw.sshHosts !== undefined ? { sshHosts: raw.sshHosts } : {}),
      ...(raw.authMode !== undefined ? { authMode: raw.authMode } : {}),
      ...(raw.envVar !== undefined ? { envVar: raw.envVar } : {}),
      ...(raw.tls !== undefined ? { tls: raw.tls } : {}),
      ...(raw.token !== undefined ? { token: raw.token } : {}),
    },
  };
}

/**
 * Machine-local facade for Git host instances (gitlab.com and self-hosted GitLab).
 * Encapsulates persistence, `0600` credential storage, `glab` discovery, TLS-aware
 * transport, and live connection probes behind a single narrow boundary.
 */
export class GitHostService {
  private readonly store: GitHostStore;
  private readonly transport: GitLabTransport;
  private readonly discoveryDeps?: GitHostDiscoveryDeps;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly nowMs: () => number;
  private readonly probes = new Map<string, CachedProbe>();

  constructor(deps: GitHostServiceDeps = {}) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.env = deps.env;
    this.discoveryDeps = deps.discovery;
    this.store = new GitHostStore({
      ...(deps.dataDir ? { dataDir: deps.dataDir } : {}),
      ...(deps.env ? { env: deps.env } : {}),
      ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
      ...deps.store,
    });
    this.transport = new GitLabTransport({
      ...(deps.logger ? { logger: deps.logger } : {}),
      ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
      ...deps.transport,
    });
  }

  onChange(listener: () => void): () => void {
    return this.store.onChange(listener);
  }

  listDescriptors(options?: { forceRefreshDiscovery?: boolean }): GitHostInstanceDescriptor[] {
    return this.store.listDescriptors(options);
  }

  resolveGitLabInstance(baseUrl: string): GitLabInstanceConfig | null {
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

  async resolveGitLabCredential(
    instance: GitLabInstanceConfig,
    options?: { signal?: AbortSignal }
  ): Promise<ResolvedPollCredential | null> {
    return await this.store.resolveGitLabCredential(instance, this.transport, options);
  }

  invalidateGitLabCredential(instanceId: string, token?: string): void {
    this.store.invalidateCredential(instanceId, token);
  }

  async executeGitLabBatch(args: {
    instance: GitLabInstanceConfig;
    repoPath: string;
    token: string;
    statusIids: readonly number[];
    discoveryBranches: readonly string[];
    signal?: AbortSignal;
  }): Promise<PrPollQueryOutcome> {
    return await this.transport.executeBatch(args);
  }

  private toSummary(entry: StoredGitHostEntry): MachineGitHostSummary {
    const probe = this.probes.get(entry.config.id);
    return {
      ...entry.config,
      source: entry.source,
      hasToken: entry.hasToken,
      status: probe?.status ?? 'unconfigured',
      ...(probe?.status === 'connected'
        ? { account: probe.account, graphqlSupported: probe.graphqlSupported }
        : {}),
      ...(probe?.serverVersion ? { serverVersion: probe.serverVersion } : {}),
      ...(probe && probe.status !== 'connected' ? { lastError: probe.error } : {}),
      ...(probe?.checkedAtMs ? { checkedAtMs: probe.checkedAtMs } : {}),
    };
  }

  async listSummaries(options?: {
    probe?: boolean;
    forceRefreshDiscovery?: boolean;
  }): Promise<MachineGitHostSummary[]> {
    const entries = this.store.listEntries({
      forceRefreshDiscovery: options?.forceRefreshDiscovery,
    });
    if (options?.probe) {
      await mapWithConcurrency(entries, 4, async (entry) => {
        await this.probeInstance(entry.config);
      });
    }
    return entries.map((entry) => this.toSummary(entry));
  }

  async probeInstance(
    instance: GitLabInstanceConfig,
    overrideToken?: string | null
  ): Promise<GitLabConnectionTestResult> {
    const token =
      overrideToken?.trim() || (await this.store.resolveRawToken(instance))?.token || null;
    const result = await this.transport.testConnection({ instance, token });
    this.probes.set(instance.id, { ...result, checkedAtMs: this.nowMs() });
    return result;
  }

  async probeStoredInstance(
    idOrUrl: string
  ): Promise<{ found: false } | { found: true; result: GitLabConnectionTestResult }> {
    const entry =
      this.store.findById(idOrUrl) ??
      (() => {
        const url = normalizeUserGitHostUrl(idOrUrl);
        return url ? this.store.findByBaseUrl('gitlab', url) : undefined;
      })();
    if (!entry) return { found: false };
    const result = await this.probeInstance(entry.config);
    return { found: true, result };
  }

  async testConnectionInput(
    input: UpsertGitHostInstanceInput
  ): Promise<GitLabConnectionTestResult> {
    const baseUrl = normalizeGitHostBaseUrl(input.baseUrl);
    if (!baseUrl) {
      return {
        status: 'unreachable',
        tlsError: false,
        error: `Invalid Git host URL: ${input.baseUrl}`,
      };
    }
    const id = deriveGitHostInstanceId(input.kind, baseUrl);
    const previous = this.store.findById(id)?.config;
    const candidate = this.store.buildCandidateConfig(input, previous);
    const token =
      input.token !== undefined
        ? input.token
        : (this.store.getStoredToken(id) ??
          (await this.store.resolveRawToken(candidate))?.token ??
          null);
    return await this.transport.testConnection({ instance: candidate, token });
  }

  async upsertInstance(input: UpsertGitHostInstanceInput): Promise<MachineGitHostSummary> {
    const entry = this.store.upsertInstance(input);
    this.transport.clearInstanceState(entry.config.id);
    this.probes.delete(entry.config.id);
    await this.probeInstance(entry.config);
    return this.toSummary(entry);
  }

  removeInstance(instanceId: string): boolean {
    const removed = this.store.removeInstance(instanceId);
    this.transport.clearInstanceState(instanceId);
    this.probes.delete(instanceId);
    return removed;
  }

  async discoverHosts(options?: {
    localProjects?: readonly LocalProjectDiscoveryHint[];
    probe?: boolean;
    signal?: AbortSignal;
  }): Promise<DiscoveredGitHostCandidate[]> {
    return await discoverGitLabHostCandidates({
      store: this.store,
      transport: this.transport,
      localProjects: options?.localProjects,
      probe: options?.probe,
      signal: options?.signal,
      deps: {
        ...(this.env ? { env: this.env } : {}),
        ...this.discoveryDeps,
      },
    });
  }

  private async withAuthedGitLab<T>(
    remoteRepo: GitLabRepoRef,
    fn: (ctx: {
      instance: GitLabInstanceConfig;
      token: string;
      viewerUserId: string | null;
    }) => Promise<T>
  ): Promise<T> {
    const instance = this.resolveGitLabInstance(remoteRepo.baseUrl);
    if (!instance) {
      throw new Error(`Invalid GitLab host URL: ${remoteRepo.baseUrl}`);
    }
    const credential = await this.store.resolveGitLabCredential(instance, this.transport);
    if (!credential) {
      throw new Error(
        `No GitLab credentials configured on this machine for ${instance.baseUrl}. Add a Personal Access Token in Settings → Git integrations.`
      );
    }
    try {
      return await fn({
        instance,
        token: credential.token,
        viewerUserId: credential.viewerUserId,
      });
    } catch (error) {
      if (error instanceof GitLabHttpError && error.status === 401) {
        this.store.invalidateCredential(instance.id, credential.token);
      }
      throw error;
    }
  }

  /**
   * Build per-call Git clone URL and scoped Git config entries for a managed
   * GitLab bare repo / worktree. Keeps `origin` URL secret-free and scopes
   * auth + TLS overrides strictly to `instance.baseUrl`.
   */
  async resolveGitLabRawToken(remoteRepo: GitLabRepoRef): Promise<{ token: string } | null> {
    const instance = this.resolveGitLabInstance(remoteRepo.baseUrl);
    if (!instance) return null;
    const credential = await this.store.resolveRawToken(instance).catch(() => null);
    return credential?.token ? { token: credential.token } : null;
  }

  async resolveGitLabGitTransport(remoteRepo: GitLabRepoRef): Promise<{
    baseUrl: string;
    cloneUrl: string;
    tlsConfigEntries: ReadonlyArray<readonly [string, string]>;
    configEntries: ReadonlyArray<readonly [string, string]>;
  }> {
    const instance = this.resolveGitLabInstance(remoteRepo.baseUrl);
    if (!instance) {
      throw new Error(`Invalid GitLab host URL: ${remoteRepo.baseUrl}`);
    }
    const segments = normalizeRepoPathSegments(remoteRepo.repoPath);
    if (!segments) {
      throw new Error(`Invalid GitLab repository path: ${remoteRepo.repoPath}`);
    }
    const cloneUrl = `${instance.baseUrl}/${segments.join('/')}.git`;
    const credential = await this.store.resolveRawToken(instance).catch(() => null);

    const tlsConfigEntries: Array<readonly [string, string]> = [];
    if (instance.tls?.caFile) {
      tlsConfigEntries.push([`http.${instance.baseUrl}.sslCAInfo`, instance.tls.caFile]);
    }
    if (instance.tls?.insecureSkipVerify === true) {
      tlsConfigEntries.push([`http.${instance.baseUrl}.sslVerify`, 'false']);
    }

    const configEntries: Array<readonly [string, string]> = [];
    if (credential?.token) {
      const basic = Buffer.from(`oauth2:${credential.token}`, 'utf8').toString('base64');
      configEntries.push([`http.${instance.baseUrl}.extraHeader`, `Authorization: Basic ${basic}`]);
      configEntries.push([`credential.${instance.baseUrl}.helper`, '']);
    }
    configEntries.push(...tlsConfigEntries);
    return { baseUrl: instance.baseUrl, cloneUrl, tlsConfigEntries, configEntries };
  }

  async listRepos(options?: {
    instanceId?: string;
    query?: string;
    page?: number;
    perPage?: number;
  }): Promise<{ repos: GitHostRepositorySummary[]; nextPage?: number }> {
    const entries = this.store.listEntries();
    const candidates = options?.instanceId
      ? entries.filter((e) => e.config.id === options.instanceId)
      : entries.filter((e) => e.source === 'manual' || e.source === 'cli' || e.hasToken);
    const targets = candidates.length > 0 ? candidates : entries;

    if (options?.instanceId && targets.length === 0) {
      throw new Error(`GitLab host instance not found: ${options.instanceId}`);
    }

    const perInstance = await mapWithConcurrency(targets, 4, async (entry) => {
      const instance = entry.config;
      const credential = await this.store
        .resolveGitLabCredential(instance, this.transport)
        .catch(() => null);
      if (!credential) return null;
      try {
        return await listGitLabProjects(this.transport, {
          instance,
          token: credential.token,
          query: options?.query,
          page: options?.page,
          perPage: options?.perPage,
        });
      } catch (error) {
        if (error instanceof GitLabHttpError && error.status === 401) {
          this.store.invalidateCredential(instance.id, credential.token);
        }
        if (options?.instanceId) throw error;
        return null;
      }
    });

    const allRepos: GitHostRepositorySummary[] = [];
    let nextPage: number | undefined;
    for (const pageRes of perInstance) {
      if (!pageRes) continue;
      allRepos.push(...pageRes.repos);
      if (options?.instanceId && pageRes.nextPage) nextPage = pageRes.nextPage;
    }
    allRepos.sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
    return { repos: allRepos, ...(nextPage ? { nextPage } : {}) };
  }

  async executeControlOperation(
    operation: MachineGitHostControlOperation,
    context?: MachineGitHostControlContext
  ): Promise<MachineGitHostControlResult> {
    try {
      switch (operation.action) {
        case 'list': {
          const hosts = await this.listSummaries({
            probe: operation.probe,
            forceRefreshDiscovery: operation.forceRefresh,
          });
          return { type: 'machine/git-host-control', ok: true, hosts };
        }
        case 'discover': {
          const localProjects = (await context?.listLocalProjects?.().catch(() => [])) ?? [];
          const [discovered, hosts] = await Promise.all([
            this.discoverHosts({ localProjects, probe: operation.probe }),
            this.listSummaries(),
          ]);
          return { type: 'machine/git-host-control', ok: true, discovered, hosts };
        }
        case 'upsert': {
          const normalized = normalizeControlUpsertInput(operation.input);
          if (!normalized.ok) {
            return { type: 'machine/git-host-control', ok: false, error: normalized.error };
          }
          const host = await this.upsertInstance(normalized.input);
          const hosts = await this.listSummaries();
          return { type: 'machine/git-host-control', ok: true, host, hosts };
        }
        case 'remove': {
          const removed = this.removeInstance(operation.instanceId);
          const hosts = await this.listSummaries();
          return { type: 'machine/git-host-control', ok: true, removed, hosts };
        }
        case 'test': {
          if ('input' in operation) {
            const normalized = normalizeControlUpsertInput(operation.input);
            if (!normalized.ok) {
              return { type: 'machine/git-host-control', ok: false, error: normalized.error };
            }
            const result = await this.testConnectionInput(normalized.input);
            return {
              type: 'machine/git-host-control',
              ok: true,
              testResult: toRpcTestResult(result),
            };
          }
          const probed = await this.probeStoredInstance(operation.instanceId);
          if (!probed.found) {
            return {
              type: 'machine/git-host-control',
              ok: false,
              error: `Git host instance not found: ${operation.instanceId}`,
            };
          }
          const hosts = await this.listSummaries();
          return {
            type: 'machine/git-host-control',
            ok: true,
            testResult: toRpcTestResult(probed.result),
            hosts,
          };
        }
        case 'list-repos': {
          const res = await this.listRepos({
            instanceId: operation.instanceId,
            query: operation.query,
            page: operation.page,
            perPage: operation.perPage,
          });
          return {
            type: 'machine/git-host-control',
            ok: true,
            repos: res.repos,
            ...(res.nextPage ? { nextPage: res.nextPage } : {}),
          };
        }
        case 'list-branches': {
          const branches = await this.withAuthedGitLab(operation.remoteRepo, (ctx) =>
            listGitLabBranches(this.transport, {
              ...ctx,
              repoPath: operation.remoteRepo.repoPath,
              query: operation.query,
              page: operation.page,
              perPage: operation.perPage,
            })
          );
          return { type: 'machine/git-host-control', ok: true, branches };
        }
        case 'mr-get-details': {
          const mrDetails = await this.withAuthedGitLab(operation.remoteRepo, (ctx) =>
            fetchGitLabMrDetails(this.transport, {
              ...ctx,
              repoPath: operation.remoteRepo.repoPath,
              mrNumber: operation.mrNumber,
            })
          );
          return { type: 'machine/git-host-control', ok: true, mrDetails };
        }
        case 'mr-get-changes': {
          const mrChanges = await this.withAuthedGitLab(operation.remoteRepo, (ctx) =>
            fetchGitLabMrChanges(this.transport, {
              ...ctx,
              repoPath: operation.remoteRepo.repoPath,
              mrNumber: operation.mrNumber,
              selection: operation.selection,
            })
          );
          return { type: 'machine/git-host-control', ok: true, mrChanges };
        }
        case 'mr-get-file-content': {
          const mrFileContent = await this.withAuthedGitLab(operation.remoteRepo, (ctx) =>
            fetchGitLabFilePair(this.transport, {
              ...ctx,
              repoPath: operation.remoteRepo.repoPath,
              path: operation.path,
              previousPath: operation.previousPath,
              baseSha: operation.baseSha,
              headSha: operation.headSha,
              status: operation.status,
            })
          );
          return { type: 'machine/git-host-control', ok: true, mrFileContent };
        }
        case 'mr-action': {
          const mrAction = await this.withAuthedGitLab(operation.remoteRepo, (ctx) =>
            performGitLabMrAction(this.transport, {
              ...ctx,
              repoPath: operation.remoteRepo.repoPath,
              mrNumber: operation.mrNumber,
              mrAction: operation.mrAction,
            })
          );
          return { type: 'machine/git-host-control', ok: true, mrAction };
        }
      }
    } catch (error) {
      return {
        type: 'machine/git-host-control',
        ok: false,
        error: formatErrorMessage(error),
      };
    }
  }

  async dispose(): Promise<void> {
    await this.transport.dispose();
  }
}

let defaultService: GitHostService | null = null;

export function getDefaultGitHostService(): GitHostService {
  if (!defaultService) defaultService = new GitHostService();
  return defaultService;
}

export async function disposeDefaultGitHostService(): Promise<void> {
  const current = defaultService;
  defaultService = null;
  if (current) await current.dispose();
}

/**
 * Execute a validated `machine/git-host-control` operation against the
 * machine-local `GitHostService`. Tokens are write-only and never echoed.
 */
export async function handleMachineGitHostControl(
  operation: MachineGitHostControlOperation,
  service: GitHostService = getDefaultGitHostService(),
  context?: MachineGitHostControlContext
): Promise<MachineGitHostControlResult> {
  return await service.executeControlOperation(operation, context);
}
