import fs from 'node:fs';
import { Data, Effect, Semaphore } from 'effect';
import { Agent, type Dispatcher } from 'undici';
import type { GitHostInstanceConfig, GitHostTlsConfig } from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import { fetchWithUndiciDispatcher } from '@/utils/undici-fetch-compat';
import type {
  ParsedPrPollBatch,
  PrObservation,
  PrPollQueryOutcome,
} from '@/lib/pr-poller/pr-poll-provider';
import {
  buildGitLabBatchGraphQlQuery,
  classifyGitLabHttpError,
  isGraphQlSchemaIncompatibility,
  isTlsError,
  parseGitLabRateLimitHeaders,
  parseGraphQlMrNode,
  parseRestMrItem,
  type GitLabConnectionTestResult,
  type GitLabViewerInfo,
} from './gitlab-protocol';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_POLL_CONCURRENCY = 2;
const DEFAULT_INTERACTIVE_CONCURRENCY = 4;
const REST_DETAIL_CONCURRENCY = 4;

export class GitLabHttpError extends Data.TaggedError('GitLabHttpError')<{
  readonly status: number;
  readonly message: string;
  readonly headers?: Headers;
  readonly tlsError?: boolean;
}> {}

export type GitLabRestAuth = {
  instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string };
  token: string;
  signal?: AbortSignal;
};

type CachedDispatcher = {
  key: string;
  dispatcher: Dispatcher;
};

async function readGitLabHttpErrorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    const msg = parsed.message ?? parsed.error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
    if (Array.isArray(msg) && msg.length > 0) return msg.map(String).join('; ');
    if (msg && typeof msg === 'object') return JSON.stringify(msg);
  } catch {
    // Plain text fallback below.
  }
  const trimmed = text.trim();
  return trimmed
    ? `GitLab HTTP ${res.status}: ${trimmed.slice(0, 300)}`
    : `GitLab HTTP ${res.status}`;
}

export function buildGitLabProjectApiBase(
  instance: Pick<GitHostInstanceConfig, 'baseUrl'>,
  repoPath: string
): string {
  const clean = repoPath
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '');
  return `${instance.baseUrl}/api/v4/projects/${encodeURIComponent(clean)}`;
}

function computeTlsCacheKey(tls: GitHostTlsConfig | undefined): {
  key: string;
  caPem?: string;
} | null {
  if (!tls || (!tls.caFile && !tls.insecureSkipVerify)) return null;
  let mtimeMs: number | null = null;
  let caPem: string | undefined;
  if (tls.caFile) {
    const stat = fs.statSync(tls.caFile);
    mtimeMs = stat.mtimeMs;
    caPem = fs.readFileSync(tls.caFile, 'utf8');
  }
  return {
    key: JSON.stringify({
      caFile: tls.caFile ?? null,
      mtimeMs,
      insecureSkipVerify: tls.insecureSkipVerify === true,
    }),
    caPem,
  };
}

export type GitLabTransportDeps = {
  logger?: Logger;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
  concurrency?: number;
};

export class GitLabTransport {
  private readonly fetchImpl: typeof fetch;
  private readonly hasCustomFetch: boolean;
  private readonly nowMs: () => number;
  private readonly timeoutMs: number;
  /** Separate pools so background PR polling never starves interactive MR review RPCs. */
  private readonly pollSemaphore: Semaphore.Semaphore;
  private readonly interactiveSemaphore: Semaphore.Semaphore;
  private readonly dispatchers = new Map<string, CachedDispatcher>();
  private readonly pendingCloses = new Set<Promise<void>>();
  /** Instances where GraphQL failed due to schema incompatibility / disabled endpoint fall back to REST v4. */
  private readonly restFallbackInstances = new Set<string>();

  constructor(private readonly deps: GitLabTransportDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.hasCustomFetch = deps.fetchImpl !== undefined;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.pollSemaphore = Effect.runSync(
      Semaphore.make(deps.concurrency ?? DEFAULT_POLL_CONCURRENCY)
    );
    this.interactiveSemaphore = Effect.runSync(
      Semaphore.make(Math.max(deps.concurrency ?? DEFAULT_INTERACTIVE_CONCURRENCY, 2))
    );
  }

  private scheduleDispatcherClose(dispatcher: Dispatcher): void {
    const closePromise = dispatcher
      .close()
      .catch(() => undefined)
      .finally(() => {
        this.pendingCloses.delete(closePromise);
      });
    this.pendingCloses.add(closePromise);
  }

  clearInstanceState(instanceId: string): void {
    this.restFallbackInstances.delete(instanceId);
    const cached = this.dispatchers.get(instanceId);
    if (cached) {
      this.dispatchers.delete(instanceId);
      this.scheduleDispatcherClose(cached.dispatcher);
    }
  }

  private getDispatcherForInstance(
    instanceId: string | undefined,
    tls: GitHostTlsConfig | undefined
  ): Dispatcher | null {
    const resolved = computeTlsCacheKey(tls);
    if (!resolved) {
      if (instanceId) {
        const prev = this.dispatchers.get(instanceId);
        if (prev) {
          this.dispatchers.delete(instanceId);
          this.scheduleDispatcherClose(prev.dispatcher);
        }
      }
      return null;
    }

    const cacheId = instanceId ?? resolved.key;
    const existing = this.dispatchers.get(cacheId);
    if (existing && existing.key === resolved.key) {
      return existing.dispatcher;
    }
    if (existing) {
      this.scheduleDispatcherClose(existing.dispatcher);
    }

    const connect: { ca?: string; rejectUnauthorized?: boolean } = {};
    if (resolved.caPem) connect.ca = resolved.caPem;
    if (tls?.insecureSkipVerify === true) connect.rejectUnauthorized = false;

    const agent = new Agent({ connect });
    this.dispatchers.set(cacheId, { key: resolved.key, dispatcher: agent });
    return agent;
  }

  private runWithLane<A>(lane: 'poll' | 'interactive', fn: () => Promise<A>): Promise<A> {
    const sem = lane === 'poll' ? this.pollSemaphore : this.interactiveSemaphore;
    return Effect.runPromise(
      Semaphore.withPermits(
        sem,
        1
      )(
        Effect.tryPromise({
          try: fn,
          catch: (error) => error,
        })
      )
    );
  }

  async apiRequest(
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string },
    url: string,
    init: RequestInit,
    timeoutMs = this.timeoutMs,
    lane: 'poll' | 'interactive' = 'interactive'
  ): Promise<Response> {
    return await this.runWithLane(lane, () => this.request(instance, url, init, timeoutMs));
  }

  /** Interactive GitLab REST JSON request with typed `GitLabHttpError` on non-2xx responses. */
  async restJson<T = unknown>(
    auth: GitLabRestAuth,
    url: string,
    options?: { method?: string; jsonBody?: unknown; timeoutMs?: number }
  ): Promise<{ data: T; headers: Headers; status: number }> {
    const headers: Record<string, string> = {
      'PRIVATE-TOKEN': auth.token,
      Accept: 'application/json',
    };
    let body: string | undefined;
    if (options?.jsonBody !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.jsonBody);
    }
    const res = await this.apiRequest(
      auth.instance,
      url,
      { method: options?.method ?? 'GET', headers, body, signal: auth.signal },
      options?.timeoutMs,
      'interactive'
    );
    if (!res.ok) {
      const message = await readGitLabHttpErrorMessage(res);
      throw new GitLabHttpError({ status: res.status, message, headers: res.headers });
    }
    if (res.status === 204) {
      return { data: undefined as T, headers: res.headers, status: res.status };
    }
    const text = await res.text();
    const data = text.trim() ? (JSON.parse(text) as T) : (undefined as T);
    return { data, headers: res.headers, status: res.status };
  }

  /** Interactive GitLab REST raw response (e.g. raw file bytes or status probe). */
  async restRaw(
    auth: GitLabRestAuth,
    url: string,
    options?: { method?: string; accept?: string; timeoutMs?: number }
  ): Promise<Response> {
    return await this.apiRequest(
      auth.instance,
      url,
      {
        method: options?.method ?? 'GET',
        headers: {
          'PRIVATE-TOKEN': auth.token,
          ...(options?.accept ? { Accept: options.accept } : {}),
        },
        signal: auth.signal,
      },
      options?.timeoutMs,
      'interactive'
    );
  }

  private async request(
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string },
    url: string,
    init: RequestInit,
    timeoutMs = this.timeoutMs
  ): Promise<Response> {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = init.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    const mergedInit: RequestInit = { ...init, signal };
    if (!this.hasCustomFetch) {
      const dispatcher = this.getDispatcherForInstance(instance.id, instance.tls);
      if (dispatcher) {
        return await fetchWithUndiciDispatcher(url, mergedInit, dispatcher);
      }
    }
    return await this.fetchImpl(url, mergedInit);
  }

  private async fetchVersion(
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string },
    token: string | null,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<{ ok: true; serverVersion?: string } | { ok: false; status: number }> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (token) headers['PRIVATE-TOKEN'] = token;
    const res = await this.request(
      instance,
      `${instance.baseUrl}/api/v4/version`,
      { method: 'GET', headers, signal: options?.signal },
      options?.timeoutMs
    );
    if (!res.ok) return { ok: false, status: res.status };
    const body = (await res.json().catch(() => null)) as { version?: unknown } | null;
    const serverVersion =
      typeof body?.version === 'string' && body.version.trim() ? body.version.trim() : undefined;
    return { ok: true, ...(serverVersion ? { serverVersion } : {}) };
  }

  async fetchViewer(args: {
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string };
    token: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<
    | { ok: true; viewer: GitLabViewerInfo }
    | { ok: false; status?: number; error: string; tlsError: boolean }
  > {
    try {
      const res = await this.request(
        args.instance,
        `${args.instance.baseUrl}/api/v4/user`,
        {
          method: 'GET',
          headers: { 'PRIVATE-TOKEN': args.token, Accept: 'application/json' },
          signal: args.signal,
        },
        args.timeoutMs
      );
      if (!res.ok) {
        return { ok: false, status: res.status, error: `HTTP ${res.status}`, tlsError: false };
      }
      const data = (await res.json()) as { id?: unknown; username?: unknown; name?: unknown };
      const id = typeof data.id === 'number' || typeof data.id === 'string' ? String(data.id) : '';
      const username = typeof data.username === 'string' ? data.username.trim() : '';
      if (!id || !username) {
        return { ok: false, error: 'Invalid /api/v4/user response', tlsError: false };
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
      return { ok: false, error: formatErrorMessage(error), tlsError: isTlsError(error) };
    }
  }

  async testConnection(args: {
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string };
    token: string | null;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<GitLabConnectionTestResult> {
    const reqOpts = { signal: args.signal, timeoutMs: args.timeoutMs };
    if (!args.token) {
      try {
        const ver = await this.fetchVersion(args.instance, null, reqOpts);
        if (ver.ok) {
          return {
            status: 'unauthenticated',
            reason: 'missing-token',
            ...(ver.serverVersion ? { serverVersion: ver.serverVersion } : {}),
            error: 'No GitLab credential available for this instance.',
          };
        }
        if (ver.status === 401 || ver.status === 403) {
          return {
            status: 'unauthenticated',
            reason: 'missing-token',
            error: 'GitLab requires a personal access token for this instance.',
          };
        }
        return {
          status: 'unreachable',
          tlsError: false,
          error: `Endpoint returned HTTP ${ver.status}.`,
        };
      } catch (error) {
        return {
          status: 'unreachable',
          tlsError: isTlsError(error),
          error: formatErrorMessage(error),
        };
      }
    }

    const [viewer, versionRes] = await Promise.all([
      this.fetchViewer({ instance: args.instance, token: args.token, ...reqOpts }),
      this.fetchVersion(args.instance, args.token, reqOpts).catch(() => null),
    ]);
    const serverVersion = versionRes?.ok ? versionRes.serverVersion : undefined;

    if (!viewer.ok) {
      if (viewer.status === 401) {
        return {
          status: 'unauthenticated',
          reason: 'rejected-token',
          ...(serverVersion ? { serverVersion } : {}),
          error: 'GitLab rejected the token (401 Unauthorized).',
        };
      }
      return {
        status: 'unreachable',
        tlsError: viewer.tlsError,
        ...(serverVersion ? { serverVersion } : {}),
        error: viewer.status
          ? `GitLab API returned HTTP ${viewer.status}. Verify the instance URL and subpath.`
          : viewer.error,
      };
    }

    let graphqlSupported = false;
    try {
      const gqlRes = await this.request(
        args.instance,
        `${args.instance.baseUrl}/api/graphql`,
        {
          method: 'POST',
          headers: {
            'PRIVATE-TOKEN': args.token,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ query: '{ __typename }' }),
          signal: args.signal,
        },
        args.timeoutMs
      );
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
      account: viewer.viewer.username,
      userId: viewer.viewer.id,
      ...(serverVersion ? { serverVersion } : {}),
      graphqlSupported,
    };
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
      if (gqlOutcome !== 'fallback-to-rest') return gqlOutcome;
      this.restFallbackInstances.add(args.instance.id);
      this.deps.logger?.info?.(
        `[gitlab-transport] Falling back to REST v4 for instance ${args.instance.id}`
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
      res = await this.apiRequest(
        args.instance,
        `${args.instance.baseUrl}/api/graphql`,
        {
          method: 'POST',
          headers: {
            'PRIVATE-TOKEN': args.token,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ query, variables }),
          signal: args.signal,
        },
        this.timeoutMs,
        'poll'
      );
    } catch (error) {
      return { kind: 'network-error', message: formatErrorMessage(error) };
    }

    const now = this.nowMs();
    if (!res.ok) {
      return classifyGitLabHttpError(res.status, res.headers, 'GraphQL', args.repoPath, now);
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
      if (isGraphQlSchemaIncompatibility(body.errors)) return 'fallback-to-rest';
      const firstMsg = String(body.errors[0]?.message ?? 'GitLab GraphQL error');
      if (/unauthorized|invalid token|not logged in/i.test(firstMsg)) {
        return { kind: 'token-invalid', message: firstMsg };
      }
      if (!body.data?.project) {
        return { kind: 'network-error', message: firstMsg };
      }
    }

    const project = body.data?.project;
    if (!project) {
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

    const pullRequests = args.statusIids.map((iid) =>
      statusBatchOk
        ? { prNumber: iid, pr: statusByIid.get(iid) ?? null, ok: true }
        : { prNumber: iid, pr: null, ok: false }
    );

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
    const baseApi = `${args.instance.baseUrl}/api/v4/projects/${encodeURIComponent(args.repoPath)}/merge_requests`;
    const headers = { 'PRIVATE-TOKEN': args.token, Accept: 'application/json' };
    let latestRateLimit: ParsedPrPollBatch['rateLimit'] = null;

    const restGet = async (
      url: string
    ): Promise<
      | { ok: true; data: unknown }
      | { ok: false; outcome: Exclude<PrPollQueryOutcome, { kind: 'success' }> }
    > => {
      let res: Response;
      try {
        res = await this.apiRequest(
          args.instance,
          url,
          {
            method: 'GET',
            headers,
            signal: args.signal,
          },
          this.timeoutMs,
          'poll'
        );
      } catch (error) {
        return {
          ok: false,
          outcome: { kind: 'network-error', message: formatErrorMessage(error) },
        };
      }
      const now = this.nowMs();
      latestRateLimit = parseGitLabRateLimitHeaders(res.headers, now) ?? latestRateLimit;
      if (!res.ok) {
        const classified = classifyGitLabHttpError(
          res.status,
          res.headers,
          'REST',
          args.repoPath,
          now
        );
        return {
          ok: false,
          outcome:
            classified === 'fallback-to-rest'
              ? { kind: 'network-error', message: `GitLab REST HTTP ${res.status}` }
              : classified,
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
      for (const iid of args.statusIids) params.append('iids[]', String(iid));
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
      const makeParams = (state: 'opened' | 'all', perPage: string) =>
        new URLSearchParams({
          scope: 'all',
          state,
          source_branch: branch,
          order_by: 'updated_at',
          sort: 'desc',
          per_page: perPage,
        });
      const [openRes, allRes] = await Promise.all([
        restGet(`${baseApi}?${makeParams('opened', '1').toString()}`),
        restGet(`${baseApi}?${makeParams('all', '2').toString()}`),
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
    const closing = [...this.dispatchers.values()].map(({ dispatcher }) =>
      dispatcher.close().catch(() => undefined)
    );
    this.dispatchers.clear();
    this.restFallbackInstances.clear();
    await Promise.all([...closing, ...this.pendingCloses]);
    this.pendingCloses.clear();
  }
}
