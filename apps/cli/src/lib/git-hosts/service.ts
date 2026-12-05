import {
  DEFAULT_GITLAB_BASE_URL,
  deriveGitHostInstanceId,
  normalizeGitHostBaseUrl,
  normalizeUserGitHostUrl,
  type DiscoveredGitHostCandidate,
  type GitHostBranchListResult,
  type GitHostConnectionTestResult,
  type GitHostInstanceDescriptor,
  type GitHostMrActionInput,
  type GitHostMrActionResult,
  type GitHostMrChangesPayload,
  type GitHostMrCommitSelection,
  type GitHostMrDetailsPayload,
  type GitHostMrFileContentPayload,
  type GitHostRepositorySummary,
  type GitHubPullRequestFile,
  type GitLabRepoRef,
  type MachineGitHostControlOperation,
  type MachineGitHostControlResult,
  type MachineGitHostSummary,
} from '@lody/shared';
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
import { GitLabTransport, type GitLabTransportDeps } from './gitlab-transport';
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
    if (stored && stored.config.kind === 'gitlab') {
      return stored.config as GitLabInstanceConfig;
    }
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
    const summaries: MachineGitHostSummary[] = [];
    for (const entry of entries) {
      if (options?.probe && entry.config.kind === 'gitlab') {
        await this.probeInstance(entry.config as GitLabInstanceConfig);
      }
      summaries.push(this.toSummary(entry));
    }
    return summaries;
  }

  async probeInstance(
    instance: GitLabInstanceConfig,
    overrideToken?: string | null
  ): Promise<GitLabConnectionTestResult> {
    let token = overrideToken?.trim() || null;
    if (!token) {
      const resolved = await this.store.resolveGitLabCredential(instance, this.transport);
      token = resolved?.token ?? null;
    }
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
    if (!entry || entry.config.kind !== 'gitlab') return { found: false };
    const result = await this.probeInstance(entry.config as GitLabInstanceConfig);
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
    const candidate = this.store.buildCandidateConfig(input, previous) as GitLabInstanceConfig;
    const token =
      input.token !== undefined
        ? input.token
        : (this.store.getStoredToken(id) ??
          (await this.store.resolveGitLabCredential(candidate, this.transport))?.token ??
          null);
    return await this.transport.testConnection({ instance: candidate, token });
  }

  async upsertInstance(input: UpsertGitHostInstanceInput): Promise<MachineGitHostSummary> {
    const entry = this.store.upsertInstance(input);
    this.transport.clearInstanceState(entry.config.id);
    this.probes.delete(entry.config.id);
    if (entry.config.kind === 'gitlab') {
      await this.probeInstance(entry.config as GitLabInstanceConfig);
    }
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

  private async resolveAuthedGitLabContext(remoteRepo: GitLabRepoRef): Promise<{
    instance: GitLabInstanceConfig;
    token: string;
    viewerUserId: string | null;
  }> {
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
    const userMatch = /:user:(\d+)$/.exec(credential.credentialScope);
    return {
      instance,
      token: credential.token,
      viewerUserId: userMatch?.[1] ?? null,
    };
  }

  /**
   * Build per-call Git clone URL and scoped `GIT_CONFIG_*` environment for a
   * managed GitLab bare repo / worktree. Keeps `origin` URL secret-free and
   * scopes auth + TLS overrides strictly to `instance.baseUrl`.
   */
  async resolveGitLabGitTransport(remoteRepo: GitLabRepoRef): Promise<{
    cloneUrl: string;
    env: Record<string, string>;
  }> {
    const instance = this.resolveGitLabInstance(remoteRepo.baseUrl);
    if (!instance) {
      throw new Error(`Invalid GitLab host URL: ${remoteRepo.baseUrl}`);
    }
    const cleanPath = remoteRepo.repoPath
      .trim()
      .replace(/^\/+|\/+$/g, '')
      .replace(/\.git$/i, '');
    const cloneUrl = `${instance.baseUrl}/${cleanPath}.git`;
    const credential = await this.store
      .resolveGitLabCredential(instance, this.transport)
      .catch(() => null);

    const configEntries: Array<[string, string]> = [];
    if (credential?.token) {
      const basic = Buffer.from(`oauth2:${credential.token}`, 'utf8').toString('base64');
      configEntries.push([`http.${instance.baseUrl}.extraHeader`, `Authorization: Basic ${basic}`]);
      configEntries.push([`credential.${instance.baseUrl}.helper`, '']);
    }
    if (instance.tls?.caFile) {
      configEntries.push([`http.${instance.baseUrl}.sslCAInfo`, instance.tls.caFile]);
    }
    if (instance.tls?.insecureSkipVerify === true) {
      configEntries.push([`http.${instance.baseUrl}.sslVerify`, 'false']);
    }

    const env: Record<string, string> = {
      GIT_TERMINAL_PROMPT: '0',
    };
    if (configEntries.length > 0) {
      env.GIT_CONFIG_COUNT = String(configEntries.length);
      configEntries.forEach(([key, value], index) => {
        env[`GIT_CONFIG_KEY_${index}`] = key;
        env[`GIT_CONFIG_VALUE_${index}`] = value;
      });
    }
    return { cloneUrl, env };
  }

  async listRepos(options?: {
    instanceId?: string;
    query?: string;
    page?: number;
    perPage?: number;
  }): Promise<{ repos: GitHostRepositorySummary[]; nextPage?: number }> {
    const entries = this.store.listEntries();
    const candidates = options?.instanceId
      ? entries.filter((e) => e.config.id === options.instanceId && e.config.kind === 'gitlab')
      : entries.filter(
          (e) =>
            e.config.kind === 'gitlab' &&
            (e.source === 'manual' || e.source === 'cli' || e.hasToken)
        );
    // Fall back to built-in gitlab.com if an env/glab token is available even without manual entry.
    const targets =
      candidates.length > 0 ? candidates : entries.filter((e) => e.config.kind === 'gitlab');

    if (options?.instanceId && targets.length === 0) {
      throw new Error(`GitLab host instance not found: ${options.instanceId}`);
    }

    const allRepos: GitHostRepositorySummary[] = [];
    let nextPage: number | undefined;
    for (const entry of targets) {
      const instance = entry.config as GitLabInstanceConfig;
      const credential = await this.store
        .resolveGitLabCredential(instance, this.transport)
        .catch(() => null);
      if (!credential) continue;
      try {
        const pageRes = await listGitLabProjects(this.transport, {
          instance,
          token: credential.token,
          query: options?.query,
          page: options?.page,
          perPage: options?.perPage,
        });
        allRepos.push(...pageRes.repos);
        if (options?.instanceId && pageRes.nextPage) nextPage = pageRes.nextPage;
      } catch (error) {
        if (options?.instanceId) throw error;
      }
    }
    allRepos.sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
    return { repos: allRepos, ...(nextPage ? { nextPage } : {}) };
  }

  async listBranches(args: {
    remoteRepo: GitLabRepoRef;
    query?: string;
    page?: number;
    perPage?: number;
  }): Promise<GitHostBranchListResult> {
    const ctx = await this.resolveAuthedGitLabContext(args.remoteRepo);
    return await listGitLabBranches(this.transport, {
      ...ctx,
      repoPath: args.remoteRepo.repoPath,
      query: args.query,
      page: args.page,
      perPage: args.perPage,
    });
  }

  async getMrDetails(args: {
    remoteRepo: GitLabRepoRef;
    mrNumber: number;
  }): Promise<GitHostMrDetailsPayload> {
    const ctx = await this.resolveAuthedGitLabContext(args.remoteRepo);
    return await fetchGitLabMrDetails(this.transport, {
      ...ctx,
      repoPath: args.remoteRepo.repoPath,
      mrNumber: args.mrNumber,
    });
  }

  async getMrChanges(args: {
    remoteRepo: GitLabRepoRef;
    mrNumber: number;
    selection?: GitHostMrCommitSelection;
  }): Promise<GitHostMrChangesPayload> {
    const ctx = await this.resolveAuthedGitLabContext(args.remoteRepo);
    return await fetchGitLabMrChanges(this.transport, {
      ...ctx,
      repoPath: args.remoteRepo.repoPath,
      mrNumber: args.mrNumber,
      selection: args.selection,
    });
  }

  async getMrFileContent(args: {
    remoteRepo: GitLabRepoRef;
    path: string;
    previousPath?: string | null;
    baseSha: string;
    headSha: string;
    status: GitHubPullRequestFile['status'];
  }): Promise<GitHostMrFileContentPayload> {
    const ctx = await this.resolveAuthedGitLabContext(args.remoteRepo);
    return await fetchGitLabFilePair(this.transport, {
      ...ctx,
      repoPath: args.remoteRepo.repoPath,
      path: args.path,
      previousPath: args.previousPath,
      baseSha: args.baseSha,
      headSha: args.headSha,
      status: args.status,
    });
  }

  async performMrAction(args: {
    remoteRepo: GitLabRepoRef;
    mrNumber: number;
    mrAction: GitHostMrActionInput;
  }): Promise<GitHostMrActionResult> {
    const ctx = await this.resolveAuthedGitLabContext(args.remoteRepo);
    return await performGitLabMrAction(this.transport, {
      ...ctx,
      repoPath: args.remoteRepo.repoPath,
      mrNumber: args.mrNumber,
      mrAction: args.mrAction,
    });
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
  try {
    switch (operation.action) {
      case 'list': {
        const hosts = await service.listSummaries({
          probe: operation.probe,
          forceRefreshDiscovery: operation.forceRefresh,
        });
        return { type: 'machine/git-host-control', ok: true, hosts };
      }
      case 'discover': {
        const localProjects = (await context?.listLocalProjects?.().catch(() => [])) ?? [];
        const [discovered, hosts] = await Promise.all([
          service.discoverHosts({ localProjects, probe: operation.probe }),
          service.listSummaries(),
        ]);
        return { type: 'machine/git-host-control', ok: true, discovered, hosts };
      }
      case 'upsert': {
        const normalized = normalizeControlUpsertInput(operation.input);
        if (!normalized.ok) {
          return { type: 'machine/git-host-control', ok: false, error: normalized.error };
        }
        const host = await service.upsertInstance(normalized.input);
        const hosts = await service.listSummaries();
        return { type: 'machine/git-host-control', ok: true, host, hosts };
      }
      case 'remove': {
        const removed = service.removeInstance(operation.instanceId);
        const hosts = await service.listSummaries();
        return { type: 'machine/git-host-control', ok: true, removed, hosts };
      }
      case 'test': {
        if ('input' in operation) {
          const normalized = normalizeControlUpsertInput(operation.input);
          if (!normalized.ok) {
            return { type: 'machine/git-host-control', ok: false, error: normalized.error };
          }
          const result = await service.testConnectionInput(normalized.input);
          return {
            type: 'machine/git-host-control',
            ok: true,
            testResult: toRpcTestResult(result),
          };
        }
        const probed = await service.probeStoredInstance(operation.instanceId);
        if (!probed.found) {
          return {
            type: 'machine/git-host-control',
            ok: false,
            error: `Git host instance not found: ${operation.instanceId}`,
          };
        }
        const hosts = await service.listSummaries();
        return {
          type: 'machine/git-host-control',
          ok: true,
          testResult: toRpcTestResult(probed.result),
          hosts,
        };
      }
      case 'list-repos': {
        const res = await service.listRepos({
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
        const branches = await service.listBranches({
          remoteRepo: operation.remoteRepo,
          query: operation.query,
          page: operation.page,
          perPage: operation.perPage,
        });
        return { type: 'machine/git-host-control', ok: true, branches };
      }
      case 'mr-get-details': {
        const mrDetails = await service.getMrDetails({
          remoteRepo: operation.remoteRepo,
          mrNumber: operation.mrNumber,
        });
        return { type: 'machine/git-host-control', ok: true, mrDetails };
      }
      case 'mr-get-changes': {
        const mrChanges = await service.getMrChanges({
          remoteRepo: operation.remoteRepo,
          mrNumber: operation.mrNumber,
          selection: operation.selection,
        });
        return { type: 'machine/git-host-control', ok: true, mrChanges };
      }
      case 'mr-get-file-content': {
        const mrFileContent = await service.getMrFileContent({
          remoteRepo: operation.remoteRepo,
          path: operation.path,
          previousPath: operation.previousPath,
          baseSha: operation.baseSha,
          headSha: operation.headSha,
          status: operation.status,
        });
        return { type: 'machine/git-host-control', ok: true, mrFileContent };
      }
      case 'mr-action': {
        const mrAction = await service.performMrAction({
          remoteRepo: operation.remoteRepo,
          mrNumber: operation.mrNumber,
          mrAction: operation.mrAction,
        });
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
