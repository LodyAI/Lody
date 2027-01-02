import {
  DEFAULT_GITLAB_BASE_URL,
  GitHubAuthError,
  GitHubFileNotFoundError,
  GitHubFileTooLargeError,
  GitHubPermissionError,
  deriveGitHostInstanceId,
  githubCompareCommits,
  githubFetchCheckRuns,
  githubFetchFileBytesAtCommit,
  githubFetchPRIssueComments,
  githubFetchPRReviewComments,
  githubFetchPullRequestCommits,
  githubFetchPullRequestDetails,
  githubFetchPullRequestReviews,
  githubFetchRepoPullRequests,
  normalizeGitHostBaseUrl,
  normalizeRepoPathSegments,
  normalizeUserGitHostUrl,
  resolveGitHubMergeQueueCheckRef,
  type DiscoveredGitHostCandidate,
  type GitHostConnectionTestResult,
  type GitHostInstanceDescriptor,
  type GitHostMrChangesPayload,
  type GitHostMrDetailsPayload,
  type GitHostMrFileContentPayload,
  type GitHostRepositorySummary,
  type GitHubCheckRunsSummary,
  type GitHubPullRequestCommit,
  type GitLabRepoRef,
  type MachineGitHostControlOperation,
  type MachineGitHostControlResult,
  type MachineGitHostSummary,
  type RemotePullRequestSummary,
} from '@lody/shared';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';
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
  listGitLabMergeRequests,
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

const GH_TOKEN_CACHE_TTL_MS = 60_000;
const GH_UNAVAILABLE_CACHE_TTL_MS = 5_000;

export type GhTokenHarvestResult =
  | { outcome: 'token'; token: string }
  | { outcome: 'gh_missing' }
  | { outcome: 'gh_not_authenticated' };

async function defaultHarvestGitHubToken(): Promise<GhTokenHarvestResult> {
  try {
    const { stdout } = await runCommandTextLegacy(
      {
        command: 'gh',
        args: ['auth', 'token', '--hostname', 'github.com'],
        timeout: 5000,
        check: 'exit-0',
      },
      toShared()
    );
    const token = stdout.trim();
    return token ? { outcome: 'token', token } : { outcome: 'gh_not_authenticated' };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { outcome: code === 'ENOENT' ? 'gh_missing' : 'gh_not_authenticated' };
  }
}

function sanitizeSecretError(error: unknown, secretToken?: string | null): string {
  const message = formatErrorMessage(error);
  if (!secretToken) return message;
  return message.split(secretToken).join('[REDACTED]');
}

function sanitizeHttpUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return trimmed.slice(0, 1024);
  } catch {
    return undefined;
  }
}

function clampPullRequestSummary(pr: RemotePullRequestSummary): RemotePullRequestSummary {
  const safeAvatarUrl = sanitizeHttpUrl(pr.authorAvatarUrl);
  const { authorAvatarUrl: _ignored, ...rest } = pr;
  return {
    ...rest,
    key: pr.key.slice(0, 1024),
    url: pr.url.slice(0, 1024),
    title: pr.title.slice(0, 1024),
    ...(pr.authorLogin ? { authorLogin: pr.authorLogin.slice(0, 256) } : {}),
    ...(safeAvatarUrl ? { authorAvatarUrl: safeAvatarUrl } : {}),
    ...(pr.headRefName ? { headRefName: pr.headRefName.slice(0, 512) } : {}),
    ...(pr.baseRefName ? { baseRefName: pr.baseRefName.slice(0, 512) } : {}),
  };
}

function decodeGitHubFileUtf8(bytes: Uint8Array): string {
  if (bytes.includes(0)) throw new Error('binary');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('binary');
  }
}

function resolveLocalGitHubCompareRange(input: {
  baseRef: string;
  baseSha?: string;
  headSha: string;
  commits: readonly GitHubPullRequestCommit[];
  selection:
    | { type: 'all' }
    | { type: 'commit'; sha: string }
    | { type: 'range'; startSha: string; endSha: string };
}): { from: string; to: string } {
  const fallback = { from: input.baseSha || input.baseRef, to: input.headSha };
  const { selection } = input;
  if (selection.type === 'all') return fallback;
  if (selection.type === 'commit') {
    const commitSha = selection.sha;
    const commit = input.commits.find((item) => item.sha === commitSha);
    if (!commit) return fallback;
    return { from: commit.parentSha || input.baseSha || input.baseRef, to: commit.sha };
  }
  const { startSha, endSha } = selection;
  const start = input.commits.find((item) => item.sha === startSha);
  const end = input.commits.find((item) => item.sha === endSha);
  if (!start || !end) return fallback;
  const startIndex = input.commits.indexOf(start);
  const endIndex = input.commits.indexOf(end);
  if (startIndex < 0 || endIndex < startIndex) return fallback;
  return { from: start.parentSha || input.baseSha || input.baseRef, to: end.sha };
}

export type GitHostServiceDeps = {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  nowMs?: () => number;
  store?: GitHostStoreDeps;
  discovery?: GitHostDiscoveryDeps;
  transport?: GitLabTransportDeps;
  harvestGitHubToken?: () => Promise<GhTokenHarvestResult>;
  fetchGitHubRepoPullRequests?: typeof githubFetchRepoPullRequests;
  githubPrApi?: {
    fetchPullRequestDetails?: typeof githubFetchPullRequestDetails;
    fetchPRReviewComments?: typeof githubFetchPRReviewComments;
    fetchPullRequestReviews?: typeof githubFetchPullRequestReviews;
    fetchPRIssueComments?: typeof githubFetchPRIssueComments;
    fetchCheckRuns?: typeof githubFetchCheckRuns;
    fetchPullRequestCommits?: typeof githubFetchPullRequestCommits;
    compareCommits?: typeof githubCompareCommits;
    fetchFileBytesAtCommit?: typeof githubFetchFileBytesAtCommit;
  };
};

export type MachineGitHostControlContext = {
  listLocalProjects?: () => Promise<LocalProjectDiscoveryHint[]>;
  /**
   * Required opt-in for `list-github-prs`: grants read-only access to the
   * machine owner's local `gh` CLI credentials. Must ONLY be `true` on local
   * IPC or verified E2EE machine-owner requests.
   */
  allowMachineOwnerGitHubCredentials?: boolean;
  signal?: AbortSignal;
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
  const serverVersion = 'serverVersion' in result ? result.serverVersion : undefined;
  return {
    ok: false,
    status: result.status,
    ...(serverVersion ? { serverVersion } : {}),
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
  private readonly harvestGitHubToken: () => Promise<GhTokenHarvestResult>;
  private readonly fetchGitHubRepoPullRequests: typeof githubFetchRepoPullRequests;
  private readonly githubPrApi: {
    fetchPullRequestDetails: typeof githubFetchPullRequestDetails;
    fetchPRReviewComments: typeof githubFetchPRReviewComments;
    fetchPullRequestReviews: typeof githubFetchPullRequestReviews;
    fetchPRIssueComments: typeof githubFetchPRIssueComments;
    fetchCheckRuns: typeof githubFetchCheckRuns;
    fetchPullRequestCommits: typeof githubFetchPullRequestCommits;
    compareCommits: typeof githubCompareCommits;
    fetchFileBytesAtCommit: typeof githubFetchFileBytesAtCommit;
  };
  private cachedGhHarvest: { result: GhTokenHarvestResult; expiresAtMs: number } | null = null;
  private ghHarvestInFlight: Promise<GhTokenHarvestResult> | null = null;

  constructor(deps: GitHostServiceDeps = {}) {
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.env = deps.env;
    this.discoveryDeps = deps.discovery;
    this.harvestGitHubToken = deps.harvestGitHubToken ?? defaultHarvestGitHubToken;
    this.fetchGitHubRepoPullRequests =
      deps.fetchGitHubRepoPullRequests ?? githubFetchRepoPullRequests;
    this.githubPrApi = {
      fetchPullRequestDetails:
        deps.githubPrApi?.fetchPullRequestDetails ?? githubFetchPullRequestDetails,
      fetchPRReviewComments: deps.githubPrApi?.fetchPRReviewComments ?? githubFetchPRReviewComments,
      fetchPullRequestReviews:
        deps.githubPrApi?.fetchPullRequestReviews ?? githubFetchPullRequestReviews,
      fetchPRIssueComments: deps.githubPrApi?.fetchPRIssueComments ?? githubFetchPRIssueComments,
      fetchCheckRuns: deps.githubPrApi?.fetchCheckRuns ?? githubFetchCheckRuns,
      fetchPullRequestCommits:
        deps.githubPrApi?.fetchPullRequestCommits ?? githubFetchPullRequestCommits,
      compareCommits: deps.githubPrApi?.compareCommits ?? githubCompareCommits,
      fetchFileBytesAtCommit:
        deps.githubPrApi?.fetchFileBytesAtCommit ?? githubFetchFileBytesAtCommit,
    };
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
    const serverVersion = probe && 'serverVersion' in probe ? probe.serverVersion : undefined;
    return {
      ...entry.config,
      source: entry.source,
      hasToken: entry.hasToken,
      status: probe?.status ?? 'unconfigured',
      ...(probe?.status === 'connected'
        ? { account: probe.account, graphqlSupported: probe.graphqlSupported }
        : {}),
      ...(serverVersion ? { serverVersion } : {}),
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
        reason: 'network-or-http',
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
  async resolveGitLabGitTransport(remoteRepo: GitLabRepoRef): Promise<{
    cloneUrl: string;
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

    const configEntries: Array<readonly [string, string]> = [];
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
    return { cloneUrl, configEntries };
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

  private async resolveLocalGitHubToken(forceRefresh = false): Promise<GhTokenHarvestResult> {
    const now = this.nowMs();
    if (!forceRefresh && this.cachedGhHarvest && this.cachedGhHarvest.expiresAtMs > now) {
      return this.cachedGhHarvest.result;
    }
    if (!forceRefresh && this.ghHarvestInFlight) {
      return await this.ghHarvestInFlight;
    }
    const flight = this.harvestGitHubToken().then((result) => {
      const ttlMs =
        result.outcome === 'token' ? GH_TOKEN_CACHE_TTL_MS : GH_UNAVAILABLE_CACHE_TTL_MS;
      this.cachedGhHarvest = {
        result,
        expiresAtMs: this.nowMs() + ttlMs,
      };
      return result;
    });
    this.ghHarvestInFlight = flight;
    try {
      return await flight;
    } finally {
      if (this.ghHarvestInFlight === flight) {
        this.ghHarvestInFlight = null;
      }
    }
  }

  private invalidateLocalGitHubToken(token?: string): void {
    if (
      !token ||
      (this.cachedGhHarvest?.result.outcome === 'token' &&
        this.cachedGhHarvest.result.token === token)
    ) {
      this.cachedGhHarvest = null;
    }
  }

  private async listGitHubPullRequestsWithLocalGh(
    operation: Extract<MachineGitHostControlOperation, { action: 'list-github-prs' }>,
    context?: MachineGitHostControlContext
  ): Promise<MachineGitHostControlResult> {
    if (context?.allowMachineOwnerGitHubCredentials !== true) {
      return {
        type: 'machine/git-host-control',
        ok: false,
        error: 'Verified machine owner required',
      };
    }

    let harvest = await this.resolveLocalGitHubToken(false);
    if (harvest.outcome !== 'token') {
      return {
        type: 'machine/git-host-control',
        ok: true,
        pullRequests: [],
        pullRequestsUnavailableReason: harvest.outcome,
      };
    }

    const fetchOptions = {
      states: operation.states ?? ('open' as const),
      limit: operation.limit ?? 50,
      ...(context.signal ? { signal: context.signal } : {}),
    };

    const runOnce = async (token: string) =>
      (await this.fetchGitHubRepoPullRequests(token, operation.repoFullName, fetchOptions))
        .slice(0, 50)
        .map(clampPullRequestSummary);

    let activeToken = harvest.token;
    try {
      const pullRequests = await runOnce(activeToken);
      return { type: 'machine/git-host-control', ok: true, pullRequests };
    } catch (error) {
      if (error instanceof GitHubAuthError) {
        this.invalidateLocalGitHubToken(activeToken);
        harvest = await this.resolveLocalGitHubToken(true);
        if (harvest.outcome !== 'token') {
          return {
            type: 'machine/git-host-control',
            ok: true,
            pullRequests: [],
            pullRequestsUnavailableReason: harvest.outcome,
          };
        }
        activeToken = harvest.token;
        try {
          const pullRequests = await runOnce(activeToken);
          return { type: 'machine/git-host-control', ok: true, pullRequests };
        } catch (retryError) {
          if (retryError instanceof GitHubAuthError) {
            this.invalidateLocalGitHubToken(activeToken);
            return {
              type: 'machine/git-host-control',
              ok: true,
              pullRequests: [],
              pullRequestsUnavailableReason: 'gh_not_authenticated',
            };
          }
          if (retryError instanceof GitHubPermissionError) {
            return {
              type: 'machine/git-host-control',
              ok: true,
              pullRequests: [],
              pullRequestsUnavailableReason: 'permission_denied',
            };
          }
          return {
            type: 'machine/git-host-control',
            ok: false,
            error: sanitizeSecretError(retryError, activeToken),
          };
        }
      }
      if (error instanceof GitHubPermissionError) {
        return {
          type: 'machine/git-host-control',
          ok: true,
          pullRequests: [],
          pullRequestsUnavailableReason: 'permission_denied',
        };
      }
      return {
        type: 'machine/git-host-control',
        ok: false,
        error: sanitizeSecretError(error, activeToken),
      };
    }
  }

  private async runWithLocalGitHubToken<T>(
    context: MachineGitHostControlContext | undefined,
    run: (token: string) => Promise<T>,
    onSuccess: (value: T) => MachineGitHostControlResult
  ): Promise<MachineGitHostControlResult> {
    if (context?.allowMachineOwnerGitHubCredentials !== true) {
      return {
        type: 'machine/git-host-control',
        ok: false,
        error: 'Verified machine owner required',
      };
    }

    let harvest = await this.resolveLocalGitHubToken(false);
    if (harvest.outcome !== 'token') {
      return {
        type: 'machine/git-host-control',
        ok: true,
        pullRequestsUnavailableReason: harvest.outcome,
      };
    }

    const isGitHubDenied = (err: unknown): boolean =>
      err instanceof GitHubPermissionError ||
      (err instanceof Error && /\bGitHub API error: (403|404)\b/.test(err.message));

    let activeToken = harvest.token;
    try {
      return onSuccess(await run(activeToken));
    } catch (error) {
      if (error instanceof GitHubAuthError) {
        this.invalidateLocalGitHubToken(activeToken);
        harvest = await this.resolveLocalGitHubToken(true);
        if (harvest.outcome !== 'token') {
          return {
            type: 'machine/git-host-control',
            ok: true,
            pullRequestsUnavailableReason: harvest.outcome,
          };
        }
        activeToken = harvest.token;
        try {
          return onSuccess(await run(activeToken));
        } catch (retryError) {
          if (retryError instanceof GitHubAuthError) {
            this.invalidateLocalGitHubToken(activeToken);
            return {
              type: 'machine/git-host-control',
              ok: true,
              pullRequestsUnavailableReason: 'gh_not_authenticated',
            };
          }
          if (isGitHubDenied(retryError)) {
            return {
              type: 'machine/git-host-control',
              ok: true,
              pullRequestsUnavailableReason: 'permission_denied',
            };
          }
          return {
            type: 'machine/git-host-control',
            ok: false,
            error: sanitizeSecretError(retryError, activeToken),
          };
        }
      }
      if (isGitHubDenied(error)) {
        return {
          type: 'machine/git-host-control',
          ok: true,
          pullRequestsUnavailableReason: 'permission_denied',
        };
      }
      return {
        type: 'machine/git-host-control',
        ok: false,
        error: sanitizeSecretError(error, activeToken),
      };
    }
  }

  private async getGitHubPullRequestDetailsWithLocalGh(
    operation: Extract<MachineGitHostControlOperation, { action: 'github-pr-get-details' }>,
    context?: MachineGitHostControlContext
  ): Promise<MachineGitHostControlResult> {
    const emptyCheckRuns: GitHubCheckRunsSummary = {
      status: 'none',
      conclusion: null,
      total: 0,
      runs: [],
    };
    return await this.runWithLocalGitHubToken(
      context,
      async (token): Promise<GitHostMrDetailsPayload> => {
        const pullRequest = await this.githubPrApi.fetchPullRequestDetails(
          token,
          operation.repoFullName,
          operation.prNumber
        );
        const mqCheckRef = resolveGitHubMergeQueueCheckRef(pullRequest);
        const results = await Promise.all([
          this.githubPrApi
            .fetchPRReviewComments(token, operation.repoFullName, operation.prNumber)
            .catch((err) => {
              if (err instanceof GitHubAuthError) throw err;
              return [];
            }),
          this.githubPrApi
            .fetchPullRequestReviews(token, operation.repoFullName, operation.prNumber)
            .catch((err) => {
              if (err instanceof GitHubAuthError) throw err;
              return [];
            }),
          this.githubPrApi
            .fetchPRIssueComments(token, operation.repoFullName, operation.prNumber)
            .catch((err) => {
              if (err instanceof GitHubAuthError) throw err;
              return [];
            }),
          pullRequest.headSha
            ? this.githubPrApi
                .fetchCheckRuns(token, operation.repoFullName, pullRequest.headSha)
                .catch((err) => {
                  if (err instanceof GitHubAuthError) throw err;
                  return emptyCheckRuns;
                })
            : Promise.resolve(emptyCheckRuns),
          mqCheckRef
            ? this.githubPrApi
                .fetchCheckRuns(token, operation.repoFullName, mqCheckRef)
                .catch((err) => {
                  if (err instanceof GitHubAuthError) throw err;
                  return null;
                })
            : Promise.resolve(null),
        ]);
        const [reviewThreads, reviews, issueComments, checkRuns, mergeQueueCheckRuns] = results;
        return {
          pullRequest,
          reviewThreads,
          reviews,
          issueComments,
          checkRuns,
          ...(mergeQueueCheckRuns ? { mergeQueueCheckRuns } : {}),
        };
      },
      (mrDetails) => ({
        type: 'machine/git-host-control',
        ok: true,
        mrDetails,
      })
    );
  }

  private async getGitHubPullRequestChangesWithLocalGh(
    operation: Extract<MachineGitHostControlOperation, { action: 'github-pr-get-changes' }>,
    context?: MachineGitHostControlContext
  ): Promise<MachineGitHostControlResult> {
    return await this.runWithLocalGitHubToken(
      context,
      async (token): Promise<GitHostMrChangesPayload> => {
        const commits = await this.githubPrApi.fetchPullRequestCommits(
          token,
          operation.repoFullName,
          operation.prNumber
        );
        const selection = operation.selection ?? { type: 'all' as const };
        const range = resolveLocalGitHubCompareRange({
          baseRef: operation.baseRef,
          baseSha: operation.baseSha,
          headSha: operation.headSha,
          commits,
          selection,
        });
        const comparison = await this.githubPrApi.compareCommits(
          token,
          operation.repoFullName,
          range.from,
          range.to
        );
        return {
          commits,
          files: comparison.files,
          mergeBaseSha: comparison.mergeBaseSha,
          headSha: range.to,
        };
      },
      (mrChanges) => ({
        type: 'machine/git-host-control',
        ok: true,
        mrChanges,
      })
    );
  }

  private async getGitHubFileContentWithLocalGh(
    operation: Extract<MachineGitHostControlOperation, { action: 'github-pr-get-file-content' }>,
    context?: MachineGitHostControlContext
  ): Promise<MachineGitHostControlResult> {
    return await this.runWithLocalGitHubToken(
      context,
      async (token): Promise<GitHostMrFileContentPayload> => {
        try {
          const [oldBytes, newBytes] = await Promise.all([
            operation.status === 'added'
              ? Promise.resolve(new Uint8Array())
              : this.githubPrApi.fetchFileBytesAtCommit(
                  token,
                  operation.repoFullName,
                  operation.previousPath ?? operation.path,
                  operation.baseSha
                ),
            operation.status === 'removed'
              ? Promise.resolve(new Uint8Array())
              : this.githubPrApi.fetchFileBytesAtCommit(
                  token,
                  operation.repoFullName,
                  operation.path,
                  operation.headSha
                ),
          ]);
          return {
            status: 'ready',
            oldText: decodeGitHubFileUtf8(oldBytes),
            newText: decodeGitHubFileUtf8(newBytes),
          };
        } catch (caught) {
          if (caught instanceof GitHubAuthError) throw caught;
          const reason =
            caught instanceof GitHubFileTooLargeError
              ? 'large'
              : caught instanceof GitHubFileNotFoundError
                ? 'missing'
                : caught instanceof Error && caught.message === 'binary'
                  ? 'binary'
                  : 'error';
          return { status: 'unavailable', reason };
        }
      },
      (mrFileContent) => ({
        type: 'machine/git-host-control',
        ok: true,
        mrFileContent,
      })
    );
  }

  private async listGitLabMergeRequestsForOverview(
    operation: Extract<MachineGitHostControlOperation, { action: 'list-gitlab-mrs' }>,
    context?: MachineGitHostControlContext
  ): Promise<MachineGitHostControlResult> {
    const instance = this.resolveGitLabInstance(operation.remoteRepo.baseUrl);
    if (!instance) {
      return {
        type: 'machine/git-host-control',
        ok: false,
        error: `Invalid GitLab host URL: ${operation.remoteRepo.baseUrl}`,
      };
    }
    const credential = await this.store.resolveGitLabCredential(instance, this.transport, {
      ...(context?.signal ? { signal: context.signal } : {}),
    });
    if (!credential) {
      const configured = Boolean(this.store.findByBaseUrl('gitlab', instance.baseUrl));
      return {
        type: 'machine/git-host-control',
        ok: true,
        pullRequests: [],
        pullRequestsUnavailableReason: configured
          ? 'gitlab_unauthenticated'
          : 'gitlab_unconfigured',
      };
    }

    try {
      const pullRequests = await listGitLabMergeRequests(this.transport, {
        instance,
        token: credential.token,
        viewerUserId: credential.viewerUserId,
        ...(context?.signal ? { signal: context.signal } : {}),
        repoPath: operation.remoteRepo.repoPath,
        states: operation.states,
        limit: operation.limit,
      });
      return {
        type: 'machine/git-host-control',
        ok: true,
        pullRequests: pullRequests.slice(0, 50).map(clampPullRequestSummary),
      };
    } catch (error) {
      if (error instanceof GitLabHttpError) {
        if (error.status === 401) {
          this.store.invalidateCredential(instance.id, credential.token);
          return {
            type: 'machine/git-host-control',
            ok: true,
            pullRequests: [],
            pullRequestsUnavailableReason: 'gitlab_unauthenticated',
          };
        }
        if (error.status === 403 || error.status === 404) {
          return {
            type: 'machine/git-host-control',
            ok: true,
            pullRequests: [],
            pullRequestsUnavailableReason: 'permission_denied',
          };
        }
      }
      return {
        type: 'machine/git-host-control',
        ok: false,
        error: sanitizeSecretError(error, credential.token),
      };
    }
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
        case 'list-github-prs': {
          return await this.listGitHubPullRequestsWithLocalGh(operation, context);
        }
        case 'github-pr-get-details': {
          return await this.getGitHubPullRequestDetailsWithLocalGh(operation, context);
        }
        case 'github-pr-get-changes': {
          return await this.getGitHubPullRequestChangesWithLocalGh(operation, context);
        }
        case 'github-pr-get-file-content': {
          return await this.getGitHubFileContentWithLocalGh(operation, context);
        }
        case 'list-gitlab-mrs': {
          return await this.listGitLabMergeRequestsForOverview(operation, context);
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
