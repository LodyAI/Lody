import fs from 'node:fs';
import { Agent, type Dispatcher } from 'undici';
import type {
  GitHostInstanceConfig,
  GitHostTlsConfig,
  PrStatus,
  SessionPullRequestCiState,
  SessionPullRequestMergeState,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import { fetchWithUndiciDispatcher } from '@/utils/undici-fetch-compat';
import type {
  ParsedPrPollBatch,
  PrObservation,
  PrPollQueryOutcome,
} from '@/lib/pr-poller/pr-poll-provider';

const DEFAULT_TIMEOUT_MS = 20_000;
const REST_DETAIL_CONCURRENCY = 4;

export type GitLabViewerInfo = {
  id: string;
  username: string;
  name?: string;
};

export type GitLabConnectionTestResult = {
  status: 'connected' | 'unauthenticated' | 'unreachable';
  serverVersion?: string;
  account?: string;
  userId?: string;
  graphqlSupported?: boolean;
  error?: string;
};

/**
 * Map GitLab MR state (`opened` | `closed` | `merged`) + draft flags to Lody `PrStatus`.
 * Older self-hosted GitLab (< 13.12) uses `work_in_progress` instead of `draft`.
 */
export function mapGitLabMergeRequestStatus(
  state: string | null | undefined,
  draft?: boolean | null,
  workInProgress?: boolean | null
): PrStatus | null {
  const normalized = state?.toLowerCase();
  switch (normalized) {
    case 'merged':
      return 'merged';
    case 'closed':
      return 'closed';
    case 'opened':
      return draft === true || workInProgress === true ? 'draft' : 'open';
    default:
      return null;
  }
}

/**
 * Map GitLab `head_pipeline.status` / `headPipeline.status` to Lody compact CI state.
 */
export function mapGitLabPipelineStatus(
  status: string | null | undefined
): SessionPullRequestCiState | null {
  const normalized = status?.toLowerCase();
  switch (normalized) {
    case 'success':
      return 's';
    case 'failed':
    case 'canceled':
    case 'cancelled':
      return 'f';
    case 'running':
    case 'pending':
    case 'created':
    case 'preparing':
    case 'waiting_for_resource':
    case 'scheduled':
    case 'manual':
      return 'p';
    default:
      return null;
  }
}

/**
 * Map GitLab `detailed_merge_status` (15.6+) with fallback to `merge_status` & `conflicts`
 * into Lody compact merge state.
 */
export function mapGitLabMergeState(args: {
  detailedMergeStatus?: string | null;
  mergeStatus?: string | null;
  hasConflicts?: boolean | null;
  draft?: boolean | null;
}): SessionPullRequestMergeState | null {
  if (args.draft === true) return null;
  if (args.hasConflicts === true) return 'd';

  const detailed = args.detailedMergeStatus?.toLowerCase();
  if (detailed) {
    switch (detailed) {
      case 'mergeable':
        return 'c';
      case 'conflict':
        return 'd';
      case 'need_rebase':
        return 'h';
      case 'ci_still_running':
        return 'u';
      case 'not_approved':
      case 'discussions_not_resolved':
      case 'ci_must_pass':
      case 'requested_changes':
      case 'blocked_status':
      case 'approvals_syncing':
      case 'external_status_checks':
      case 'jira_association_missing':
      case 'commits_status':
        return 'b';
      case 'draft_status':
      case 'checking':
      case 'unchecked':
      case 'preparing':
      case 'not_open':
        return null;
      default:
        break;
    }
  }

  const legacy = args.mergeStatus?.toLowerCase();
  switch (legacy) {
    case 'can_be_merged':
      return 'c';
    case 'cannot_be_merged':
      return 'd';
    case 'cannot_be_merged_recheck':
    case 'checking':
    case 'unchecked':
    case 'preparing':
    default:
      return null;
  }
}

export function parseGitLabRateLimitHeaders(
  headers: Headers,
  nowMs: number
): { cost: number; remaining: number; limit: number; resetAtMs: number | null } | null {
  const remainingRaw = headers.get('ratelimit-remaining');
  const limitRaw = headers.get('ratelimit-limit');
  const resetRaw = headers.get('ratelimit-reset');
  const retryAfterRaw = headers.get('retry-after');

  const remaining = remainingRaw !== null ? Number(remainingRaw) : NaN;
  const limit = limitRaw !== null ? Number(limitRaw) : NaN;
  const resetSec = resetRaw !== null ? Number(resetRaw) : NaN;
  const retryAfterSec = retryAfterRaw !== null ? Number(retryAfterRaw) : NaN;

  let resetAtMs: number | null = null;
  if (Number.isFinite(resetSec) && resetSec > 0) {
    resetAtMs = resetSec > 1e12 ? resetSec : resetSec * 1000;
  } else if (Number.isFinite(retryAfterSec) && retryAfterSec >= 0) {
    resetAtMs = nowMs + retryAfterSec * 1000;
  }

  if (Number.isFinite(remaining) && Number.isFinite(limit) && limit > 0) {
    return { cost: 1, remaining, limit, resetAtMs };
  }
  return null;
}

function parseRetryAfterMs(headers: Headers, nowMs: number): number | null {
  const resetRaw = headers.get('ratelimit-reset');
  if (resetRaw !== null) {
    const n = Number(resetRaw);
    if (Number.isFinite(n) && n > 0) return n > 1e12 ? n : n * 1000;
  }
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null) {
    const n = Number(retryAfter);
    if (Number.isFinite(n) && n >= 0) return nowMs + n * 1000;
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) return dateMs;
  }
  return null;
}

const MR_GRAPHQL_FIELDS = `
  iid
  webUrl
  state
  draft
  sourceBranch
  updatedAt
  diffHeadSha
  conflicts
  mergeStatus
  detailedMergeStatus
  headPipeline { status }
`;

export function buildGitLabBatchGraphQlQuery(args: {
  statusIids: readonly number[];
  discoveryBranches: readonly string[];
}): { query: string; variables: Record<string, unknown> } {
  const variableDecls: string[] = ['$fullPath: ID!'];
  const variables: Record<string, unknown> = {};
  const selections: string[] = [];

  if (args.statusIids.length > 0) {
    variableDecls.push('$statusIids: [String!]');
    variables.statusIids = args.statusIids.map(String);
    selections.push(
      `statusMrs: mergeRequests(iids: $statusIids, first: 100) { nodes { ${MR_GRAPHQL_FIELDS} } }`
    );
  }

  args.discoveryBranches.forEach((branch, index) => {
    const varName = `branch${index}`;
    variableDecls.push(`$${varName}: [String!]`);
    variables[varName] = [branch];
    selections.push(
      `dOpen${index}: mergeRequests(sourceBranches: $${varName}, state: opened, first: 1, sort: UPDATED_DESC) { nodes { ${MR_GRAPHQL_FIELDS} } }`,
      `dMerged${index}: mergeRequests(sourceBranches: $${varName}, state: merged, first: 1, sort: UPDATED_DESC) { nodes { ${MR_GRAPHQL_FIELDS} } }`,
      `dClosed${index}: mergeRequests(sourceBranches: $${varName}, state: closed, first: 1, sort: UPDATED_DESC) { nodes { ${MR_GRAPHQL_FIELDS} } }`
    );
  });

  const query = `query LodyGitLabPoll(${variableDecls.join(', ')}) {
    project(fullPath: $fullPath) {
      fullPath
      ${selections.join('\n      ')}
    }
  }`;
  return { query, variables };
}

type RawGitLabGraphQlMr = {
  iid?: unknown;
  webUrl?: unknown;
  state?: unknown;
  draft?: unknown;
  sourceBranch?: unknown;
  updatedAt?: unknown;
  diffHeadSha?: unknown;
  conflicts?: unknown;
  mergeStatus?: unknown;
  detailedMergeStatus?: unknown;
  headPipeline?: { status?: unknown } | null;
};

type RawGitLabRestMr = {
  iid?: unknown;
  web_url?: unknown;
  state?: unknown;
  draft?: unknown;
  work_in_progress?: unknown;
  source_branch?: unknown;
  updated_at?: unknown;
  sha?: unknown;
  has_conflicts?: unknown;
  merge_status?: unknown;
  detailed_merge_status?: unknown;
  head_pipeline?: { status?: unknown } | null;
};

function parseGraphQlMrNode(raw: unknown): PrObservation | null {
  if (!raw || typeof raw !== 'object') return null;
  const node = raw as RawGitLabGraphQlMr;
  const iid =
    typeof node.iid === 'string' ? Number(node.iid) : typeof node.iid === 'number' ? node.iid : NaN;
  const url = typeof node.webUrl === 'string' ? node.webUrl.trim() : '';
  const state = typeof node.state === 'string' ? node.state : '';
  const draft = typeof node.draft === 'boolean' ? node.draft : false;
  const headRefName = typeof node.sourceBranch === 'string' ? node.sourceBranch : '';
  const updatedAt = typeof node.updatedAt === 'string' ? node.updatedAt : '';
  if (!Number.isSafeInteger(iid) || iid <= 0 || !url || !headRefName || !updatedAt) return null;

  const status = mapGitLabMergeRequestStatus(state, draft);
  if (!status) return null;

  const headSha =
    typeof node.diffHeadSha === 'string' && node.diffHeadSha.trim()
      ? node.diffHeadSha.trim()
      : undefined;
  const pipelineStatus =
    node.headPipeline && typeof node.headPipeline.status === 'string'
      ? node.headPipeline.status
      : null;

  return {
    number: iid,
    url,
    status,
    headRefName,
    ...(headSha ? { headSha } : {}),
    updatedAt,
    ciState: mapGitLabPipelineStatus(pipelineStatus),
    mergeState: mapGitLabMergeState({
      detailedMergeStatus:
        typeof node.detailedMergeStatus === 'string' ? node.detailedMergeStatus : null,
      mergeStatus: typeof node.mergeStatus === 'string' ? node.mergeStatus : null,
      hasConflicts: typeof node.conflicts === 'boolean' ? node.conflicts : null,
      draft,
    }),
  };
}

function parseRestMrItem(raw: unknown): PrObservation | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as RawGitLabRestMr;
  const iid = typeof item.iid === 'number' ? item.iid : Number(item.iid);
  const url = typeof item.web_url === 'string' ? item.web_url.trim() : '';
  const state = typeof item.state === 'string' ? item.state : '';
  const draft = typeof item.draft === 'boolean' ? item.draft : false;
  const wip = typeof item.work_in_progress === 'boolean' ? item.work_in_progress : false;
  const headRefName = typeof item.source_branch === 'string' ? item.source_branch : '';
  const updatedAt = typeof item.updated_at === 'string' ? item.updated_at : '';
  if (!Number.isSafeInteger(iid) || iid <= 0 || !url || !headRefName || !updatedAt) return null;

  const status = mapGitLabMergeRequestStatus(state, draft, wip);
  if (!status) return null;

  const headSha = typeof item.sha === 'string' && item.sha.trim() ? item.sha.trim() : undefined;
  const pipelineStatus =
    item.head_pipeline && typeof item.head_pipeline.status === 'string'
      ? item.head_pipeline.status
      : null;

  return {
    number: iid,
    url,
    status,
    headRefName,
    ...(headSha ? { headSha } : {}),
    updatedAt,
    ciState: mapGitLabPipelineStatus(pipelineStatus),
    mergeState: mapGitLabMergeState({
      detailedMergeStatus:
        typeof item.detailed_merge_status === 'string' ? item.detailed_merge_status : null,
      mergeStatus: typeof item.merge_status === 'string' ? item.merge_status : null,
      hasConflicts: typeof item.has_conflicts === 'boolean' ? item.has_conflicts : null,
      draft: draft || wip,
    }),
  };
}

function isGraphQlSchemaIncompatibility(errors: ReadonlyArray<{ message?: unknown }>): boolean {
  return errors.some((err) => {
    const msg = typeof err.message === 'string' ? err.message.toLowerCase() : '';
    return (
      msg.includes("doesn't exist on type") ||
      msg.includes('unknown argument') ||
      msg.includes('graphql is disabled') ||
      msg.includes('introspection')
    );
  });
}

function buildTlsKey(tls: GitHostTlsConfig | undefined): string {
  if (!tls) return '';
  return JSON.stringify({
    caFile: tls.caFile ?? null,
    insecureSkipVerify: tls.insecureSkipVerify === true,
  });
}

export type GitLabClientDeps = {
  logger?: Logger;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
};

export class GitLabClient {
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;
  private readonly nowMs: () => number;
  private readonly timeoutMs: number;
  private readonly dispatchers = new Map<string, Dispatcher>();
  /** Instances where GraphQL failed due to version/disablement fall back to REST v4. */
  private readonly restFallbackInstances = new Set<string>();

  constructor(private readonly deps: GitLabClientDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.hasCustomFetch = deps.fetchImpl !== undefined;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private getDispatcherForTls(tls: GitHostTlsConfig | undefined): Dispatcher | null {
    if (!tls || (!tls.caFile && !tls.insecureSkipVerify)) return null;
    const key = buildTlsKey(tls);
    const existing = this.dispatchers.get(key);
    if (existing) return existing;

    const connect: { ca?: string; rejectUnauthorized?: boolean } = {};
    if (tls.caFile) {
      connect.ca = fs.readFileSync(tls.caFile, 'utf8');
    }
    if (tls.insecureSkipVerify === true) {
      connect.rejectUnauthorized = false;
    }
    const agent = new Agent({ connect });
    this.dispatchers.set(key, agent);
    return agent;
  }

  private async request(
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'>,
    url: string,
    init: RequestInit
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const externalSignal = init.signal;
    const onExternalAbort = () => controller.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const mergedInit: RequestInit = { ...init, signal: controller.signal };
      if (!this.hasCustomFetch) {
        const dispatcher = this.getDispatcherForTls(instance.tls);
        if (dispatcher) {
          return await fetchWithUndiciDispatcher(url, mergedInit, dispatcher);
        }
      }
      return await this.fetchImpl(url, mergedInit);
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  async fetchViewer(args: {
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'>;
    token: string;
    signal?: AbortSignal;
  }): Promise<
    { ok: true; viewer: GitLabViewerInfo } | { ok: false; status?: number; error: string }
  > {
    try {
      const res = await this.request(args.instance, `${args.instance.baseUrl}/api/v4/user`, {
        method: 'GET',
        headers: {
          'PRIVATE-TOKEN': args.token,
          Accept: 'application/json',
        },
        signal: args.signal,
      });
      if (!res.ok) {
        return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      }
      const data = (await res.json()) as { id?: unknown; username?: unknown; name?: unknown };
      const id = typeof data.id === 'number' || typeof data.id === 'string' ? String(data.id) : '';
      const username = typeof data.username === 'string' ? data.username.trim() : '';
      if (!id || !username) {
        return { ok: false, error: 'Invalid /api/v4/user response' };
      }
      return {
        ok: true,
        viewer: {
          id,
          username,
          ...(typeof data.name === 'string' && data.name.trim() ? { name: data.name.trim() } : {}),
        },
      };
    } catch (error) {
      return { ok: false, error: formatErrorMessage(error) };
    }
  }

  async testConnection(args: {
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'>;
    token: string | null;
    signal?: AbortSignal;
  }): Promise<GitLabConnectionTestResult> {
    if (!args.token) {
      try {
        const versionRes = await this.request(
          args.instance,
          `${args.instance.baseUrl}/api/v4/version`,
          {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: args.signal,
          }
        );
        if (versionRes.ok) {
          const versionData = (await versionRes.json().catch(() => null)) as {
            version?: unknown;
          } | null;
          const serverVersion =
            typeof versionData?.version === 'string' && versionData.version.trim()
              ? versionData.version.trim()
              : undefined;
          return {
            status: 'unauthenticated',
            ...(serverVersion ? { serverVersion } : {}),
            error: 'No GitLab credential available for this instance.',
          };
        }
        if (versionRes.status === 401 || versionRes.status === 403) {
          return {
            status: 'unauthenticated',
            error: 'GitLab requires a personal access token for this instance.',
          };
        }
        return {
          status: 'unreachable',
          error: `Endpoint returned HTTP ${versionRes.status}.`,
        };
      } catch (error) {
        return {
          status: 'unreachable',
          error: formatErrorMessage(error),
        };
      }
    }

    const headers = {
      'PRIVATE-TOKEN': args.token,
      Accept: 'application/json',
    };

    try {
      const [userRes, versionRes] = await Promise.all([
        this.request(args.instance, `${args.instance.baseUrl}/api/v4/user`, {
          method: 'GET',
          headers,
          signal: args.signal,
        }),
        this.request(args.instance, `${args.instance.baseUrl}/api/v4/version`, {
          method: 'GET',
          headers,
          signal: args.signal,
        }).catch(() => null),
      ]);

      let serverVersion: string | undefined;
      if (versionRes?.ok) {
        const versionData = (await versionRes.json().catch(() => null)) as {
          version?: unknown;
        } | null;
        if (typeof versionData?.version === 'string' && versionData.version.trim()) {
          serverVersion = versionData.version.trim();
        }
      }

      if (userRes.status === 401) {
        return {
          status: 'unauthenticated',
          ...(serverVersion ? { serverVersion } : {}),
          error: 'GitLab rejected the token (401 Unauthorized).',
        };
      }
      if (!userRes.ok) {
        return {
          status: 'unreachable',
          ...(serverVersion ? { serverVersion } : {}),
          error: `GitLab API returned HTTP ${userRes.status}. Verify the instance URL and subpath.`,
        };
      }

      const userData = (await userRes.json().catch(() => null)) as {
        id?: unknown;
        username?: unknown;
      } | null;
      const username =
        typeof userData?.username === 'string' ? userData.username.trim() : undefined;
      const userId =
        typeof userData?.id === 'number' || typeof userData?.id === 'string'
          ? String(userData.id)
          : undefined;

      let graphqlSupported = false;
      try {
        const gqlRes = await this.request(args.instance, `${args.instance.baseUrl}/api/graphql`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '{ __typename }' }),
          signal: args.signal,
        });
        if (gqlRes.ok) {
          const gqlBody = (await gqlRes.json().catch(() => null)) as {
            data?: { __typename?: unknown };
          } | null;
          graphqlSupported = typeof gqlBody?.data?.__typename === 'string';
        }
      } catch {
        graphqlSupported = false;
      }

      return {
        status: 'connected',
        ...(serverVersion ? { serverVersion } : {}),
        ...(username ? { account: username } : {}),
        ...(userId ? { userId } : {}),
        graphqlSupported,
      };
    } catch (error) {
      return {
        status: 'unreachable',
        error: formatErrorMessage(error),
      };
    }
  }

  async executeBatch(args: {
    instance: Pick<GitHostInstanceConfig, 'id' | 'baseUrl' | 'tls'>;
    repoPath: string;
    token: string;
    statusIids: readonly number[];
    discoveryBranches: readonly string[];
    signal?: AbortSignal;
  }): Promise<PrPollQueryOutcome> {
    if (args.statusIids.length === 0 && args.discoveryBranches.length === 0) {
      return {
        kind: 'success',
        batch: { pullRequests: [], discoveries: [], rateLimit: null },
      };
    }

    if (!this.restFallbackInstances.has(args.instance.id)) {
      const gqlOutcome = await this.executeBatchGraphQl(args);
      if (gqlOutcome !== 'fallback-to-rest') {
        return gqlOutcome;
      }
      this.restFallbackInstances.add(args.instance.id);
      this.deps.logger?.info?.(
        `[gitlab-client] Falling back to REST v4 for instance ${args.instance.id}`
      );
    }

    return await this.executeBatchRest(args);
  }

  private async executeBatchGraphQl(args: {
    instance: Pick<GitHostInstanceConfig, 'id' | 'baseUrl' | 'tls'>;
    repoPath: string;
    token: string;
    statusIids: readonly number[];
    discoveryBranches: readonly string[];
    signal?: AbortSignal;
  }): Promise<PrPollQueryOutcome | 'fallback-to-rest'> {
    const { query, variables } = buildGitLabBatchGraphQlQuery({
      statusIids: args.statusIids,
      discoveryBranches: args.discoveryBranches,
    });
    variables.fullPath = args.repoPath;

    let res: Response;
    try {
      res = await this.request(args.instance, `${args.instance.baseUrl}/api/graphql`, {
        method: 'POST',
        headers: {
          'PRIVATE-TOKEN': args.token,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ query, variables }),
        signal: args.signal,
      });
    } catch (error) {
      return { kind: 'network-error', message: formatErrorMessage(error) };
    }

    const now = this.nowMs();
    if (res.status === 401) {
      return { kind: 'token-invalid', message: 'GitLab GraphQL returned 401 Unauthorized' };
    }
    if (res.status === 429) {
      return {
        kind: 'rate-limited',
        resetAtMs: parseRetryAfterMs(res.headers, now),
        message: 'GitLab GraphQL rate limited (429)',
      };
    }
    if (res.status === 404 || res.status === 405 || res.status === 403) {
      return 'fallback-to-rest';
    }
    if (!res.ok) {
      return { kind: 'network-error', message: `GitLab GraphQL HTTP ${res.status}` };
    }

    let body: {
      data?: { project?: Record<string, unknown> | null };
      errors?: Array<{ message?: unknown }>;
    };
    try {
      body = (await res.json()) as typeof body;
    } catch (error) {
      return {
        kind: 'network-error',
        message: `Invalid GitLab GraphQL JSON: ${formatErrorMessage(error)}`,
      };
    }

    if (Array.isArray(body.errors) && body.errors.length > 0) {
      if (isGraphQlSchemaIncompatibility(body.errors)) {
        return 'fallback-to-rest';
      }
      const firstMsg = String(body.errors[0]?.message ?? 'GitLab GraphQL error');
      if (/unauthorized|invalid token|not logged in/i.test(firstMsg)) {
        return { kind: 'token-invalid', message: firstMsg };
      }
      if (!body.data?.project) {
        return { kind: 'network-error', message: firstMsg };
      }
    }

    const project = body.data?.project;
    if (project === null || project === undefined) {
      return {
        kind: 'repo-not-found-or-forbidden',
        message: `GitLab project not found or inaccessible: ${args.repoPath}`,
      };
    }

    const statusByIid = new Map<number, PrObservation>();
    let statusBatchOk = true;
    if (args.statusIids.length > 0) {
      const statusNodes = (project.statusMrs as { nodes?: unknown } | undefined)?.nodes;
      if (!Array.isArray(statusNodes)) {
        statusBatchOk = false;
      } else {
        for (const node of statusNodes) {
          const parsed = parseGraphQlMrNode(node);
          if (parsed) statusByIid.set(parsed.number, parsed);
        }
      }
    }

    const pullRequests = args.statusIids.map((iid) => {
      if (!statusBatchOk) return { prNumber: iid, pr: null, ok: false };
      return { prNumber: iid, pr: statusByIid.get(iid) ?? null, ok: true };
    });

    const discoveries = args.discoveryBranches.map((branch, index) => {
      const openNodes = (project[`dOpen${index}`] as { nodes?: unknown } | undefined)?.nodes;
      const mergedNodes = (project[`dMerged${index}`] as { nodes?: unknown } | undefined)?.nodes;
      const closedNodes = (project[`dClosed${index}`] as { nodes?: unknown } | undefined)?.nodes;
      if (!Array.isArray(openNodes) || !Array.isArray(mergedNodes) || !Array.isArray(closedNodes)) {
        return { branch, prs: [], ok: false };
      }
      const openPr = openNodes
        .map(parseGraphQlMrNode)
        .find((item): item is PrObservation => item !== null);
      const terminalCandidates = [...mergedNodes, ...closedNodes]
        .map(parseGraphQlMrNode)
        .filter((item): item is PrObservation => item !== null)
        .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      const prs: PrObservation[] = [];
      if (openPr) prs.push(openPr);
      if (terminalCandidates[0] && terminalCandidates[0].url !== openPr?.url) {
        prs.push(terminalCandidates[0]);
      }
      return { branch, prs, ok: true };
    });

    return {
      kind: 'success',
      batch: {
        pullRequests,
        discoveries,
        rateLimit: parseGitLabRateLimitHeaders(res.headers, now),
      },
    };
  }

  private async executeBatchRest(args: {
    instance: Pick<GitHostInstanceConfig, 'id' | 'baseUrl' | 'tls'>;
    repoPath: string;
    token: string;
    statusIids: readonly number[];
    discoveryBranches: readonly string[];
    signal?: AbortSignal;
  }): Promise<PrPollQueryOutcome> {
    const encodedProject = encodeURIComponent(args.repoPath);
    const baseApi = `${args.instance.baseUrl}/api/v4/projects/${encodedProject}/merge_requests`;
    const headers = {
      'PRIVATE-TOKEN': args.token,
      Accept: 'application/json',
    };
    let latestRateLimit: ParsedPrPollBatch['rateLimit'] = null;

    const restGet = async (
      url: string
    ): Promise<
      | { ok: true; data: unknown }
      | { ok: false; outcome: Exclude<PrPollQueryOutcome, { kind: 'success' }> }
    > => {
      let res: Response;
      try {
        res = await this.request(args.instance, url, {
          method: 'GET',
          headers,
          signal: args.signal,
        });
      } catch (error) {
        return {
          ok: false,
          outcome: { kind: 'network-error', message: formatErrorMessage(error) },
        };
      }
      const now = this.nowMs();
      latestRateLimit = parseGitLabRateLimitHeaders(res.headers, now) ?? latestRateLimit;
      if (res.status === 401) {
        return {
          ok: false,
          outcome: { kind: 'token-invalid', message: 'GitLab REST returned 401' },
        };
      }
      if (res.status === 403 || res.status === 404) {
        return {
          ok: false,
          outcome: {
            kind: 'repo-not-found-or-forbidden',
            message: `GitLab REST returned ${res.status} for ${args.repoPath}`,
          },
        };
      }
      if (res.status === 429) {
        return {
          ok: false,
          outcome: {
            kind: 'rate-limited',
            resetAtMs: parseRetryAfterMs(res.headers, now),
            message: 'GitLab REST rate limited (429)',
          },
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          outcome: { kind: 'network-error', message: `GitLab REST HTTP ${res.status}` },
        };
      }
      try {
        return { ok: true, data: await res.json() };
      } catch (error) {
        return {
          ok: false,
          outcome: {
            kind: 'network-error',
            message: `Invalid GitLab REST JSON: ${formatErrorMessage(error)}`,
          },
        };
      }
    };

    const statusByIid = new Map<number, PrObservation>();
    if (args.statusIids.length > 0) {
      const params = new URLSearchParams({ scope: 'all', per_page: '100' });
      for (const iid of args.statusIids) {
        params.append('iids[]', String(iid));
      }
      const listRes = await restGet(`${baseApi}?${params.toString()}`);
      if (!listRes.ok) return listRes.outcome;
      if (!Array.isArray(listRes.data)) {
        return { kind: 'network-error', message: 'GitLab REST MR list was not an array' };
      }
      const openIidsNeedingPipeline: number[] = [];
      for (const item of listRes.data) {
        const parsed = parseRestMrItem(item);
        if (parsed) {
          statusByIid.set(parsed.number, parsed);
          if ((parsed.status === 'open' || parsed.status === 'draft') && parsed.ciState === null) {
            openIidsNeedingPipeline.push(parsed.number);
          }
        }
      }
      // REST list responses omit `head_pipeline`; hydrate open/draft MRs in small chunks.
      for (let i = 0; i < openIidsNeedingPipeline.length; i += REST_DETAIL_CONCURRENCY) {
        const chunk = openIidsNeedingPipeline.slice(i, i + REST_DETAIL_CONCURRENCY);
        const details = await Promise.all(chunk.map((iid) => restGet(`${baseApi}/${iid}`)));
        for (const detail of details) {
          if (!detail.ok) {
            if (detail.outcome.kind === 'rate-limited' || detail.outcome.kind === 'token-invalid') {
              return detail.outcome;
            }
            continue;
          }
          const parsed = parseRestMrItem(detail.data);
          if (parsed) statusByIid.set(parsed.number, parsed);
        }
      }
    }

    const discoveries: ParsedPrPollBatch['discoveries'] = [];
    for (const branch of args.discoveryBranches) {
      const openParams = new URLSearchParams({
        scope: 'all',
        state: 'opened',
        source_branch: branch,
        order_by: 'updated_at',
        sort: 'desc',
        per_page: '1',
      });
      const allParams = new URLSearchParams({
        scope: 'all',
        state: 'all',
        source_branch: branch,
        order_by: 'updated_at',
        sort: 'desc',
        per_page: '2',
      });
      const [openRes, allRes] = await Promise.all([
        restGet(`${baseApi}?${openParams.toString()}`),
        restGet(`${baseApi}?${allParams.toString()}`),
      ]);
      if (!openRes.ok) return openRes.outcome;
      if (!allRes.ok) return allRes.outcome;
      if (!Array.isArray(openRes.data) || !Array.isArray(allRes.data)) {
        discoveries.push({ branch, prs: [], ok: false });
        continue;
      }
      const prs: PrObservation[] = [];
      const seen = new Set<string>();
      for (const item of [...openRes.data, ...allRes.data]) {
        const parsed = parseRestMrItem(item);
        if (parsed && !seen.has(parsed.url)) {
          seen.add(parsed.url);
          prs.push(parsed);
        }
      }
      discoveries.push({ branch, prs, ok: true });
    }

    return {
      kind: 'success',
      batch: {
        pullRequests: args.statusIids.map((iid) => ({
          prNumber: iid,
          pr: statusByIid.get(iid) ?? null,
          ok: true,
        })),
        discoveries,
        rateLimit: latestRateLimit,
      },
    };
  }

  async dispose(): Promise<void> {
    const closing = [...this.dispatchers.values()].map((dispatcher) =>
      dispatcher.close().catch(() => undefined)
    );
    this.dispatchers.clear();
    await Promise.all(closing);
  }
}
