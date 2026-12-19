import fs from 'node:fs';
import tls from 'node:tls';
import { Data, Effect, Exit, Option, Scope, Semaphore } from 'effect';
import { Agent, ProxyAgent, type Dispatcher } from 'undici';
import {
  normalizeRepoPathSegments,
  type GitHostInstanceConfig,
  type GitHostTlsConfig,
} from '@lody/shared';
import { mapWithConcurrency } from '@/lib/bounded-concurrency';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import { resolveProxyUrl } from '@/utils/proxy';
import { fetchWithUndiciDispatcher } from '@/utils/undici-fetch-compat';
import type {
  ParsedPrPollBatch,
  PrObservation,
  PrPollQueryOutcome,
} from '@/lib/pr-poller/pr-poll-provider';
import {
  buildGitLabBatchGraphQlQuery,
  classifyGitLabHttpError,
  extractMissingGraphQlOptionalFields,
  isGraphQlComplexityError,
  isGraphQlSchemaIncompatibility,
  isTlsError,
  parseGitLabProjectGid,
  parseGitLabRateLimitHeaders,
  parseGraphQlMrNode,
  parseRestMrItem,
  type GitLabConnectionTestResult,
  type GitLabViewerInfo,
} from './gitlab-protocol';

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_POLL_CONCURRENCY = 2;
const DEFAULT_INTERACTIVE_CONCURRENCY = 4;
const DISPATCHER_CLOSE_TIMEOUT = '5 seconds';
const MAX_PROJECT_ID_CACHE_ENTRIES = 500;
const PROJECT_ID_CACHE_TTL_MS = 10 * 60_000;
const MAX_RECHECK_STATE_ENTRIES = 500;
const MAX_RECHECK_NUDGES_PER_BATCH = 2;
const RECHECK_COOLDOWN_MS = 2 * 60_000;
const MAX_RECHECK_ATTEMPTS_PER_SHA = 3;
const MAX_GRAPHQL_COMPLEXITY_SPLIT_DEPTH = 3;
const GITLAB_VERSION_RE = /^\d+\.\d+(?:\.\d+)?(?:[-+][A-Za-z0-9._-]+)?$/;
const GITLAB_API_AUTH_MESSAGE_RE = /^(?:401\s+unauthorized|403\s+forbidden)(?:\b|$)/i;

function hasGitLabResponseHeaders(headers: Headers): boolean {
  for (const [key, value] of headers.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('x-gitlab-')) return true;
    if (lowerKey === 'set-cookie' && /\b_gitlab_session=/i.test(value)) return true;
  }
  return false;
}

function isNonGitLabErrorEnvelope(record: Record<string, unknown>): boolean {
  return (
    'errorCode' in record || 'errorMessage' in record || 'success' in record || 'errors' in record
  );
}

async function isGitLabAuthChallengeResponse(res: Response): Promise<boolean> {
  if (hasGitLabResponseHeaders(res.headers)) return true;
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/html')) return false;
  const text = await res.text().catch(() => '');
  if (!text.trim()) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (isNonGitLabErrorEnvelope(record)) return false;
  return (
    typeof record.message === 'string' && GITLAB_API_AUTH_MESSAGE_RE.test(record.message.trim())
  );
}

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
  scope: Scope.Closeable;
};

function gitlabHeaders(
  token: string | null,
  extra?: Record<string, string>
): Record<string, string> {
  return {
    Accept: 'application/json',
    // Bearer works uniformly for PATs, Project/Group Access Tokens, and OAuth2 tokens (`glab auth login`).
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

const closeDispatcherBounded = (dispatcher: Dispatcher): Effect.Effect<void> =>
  Effect.tryPromise(() => dispatcher.close()).pipe(
    Effect.timeoutOption(DISPATCHER_CLOSE_TIMEOUT),
    Effect.flatMap((closed) =>
      Option.isNone(closed)
        ? Effect.tryPromise(() => dispatcher.destroy()).pipe(Effect.ignore)
        : Effect.void
    ),
    Effect.ignore
  );

async function readGitLabHttpErrorMessage(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    const msg = parsed.message ?? parsed.error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
    if (Array.isArray(msg) && msg.length > 0) return msg.map(String).join('; ');
    if (msg && typeof msg === 'object') return JSON.stringify(msg);
  } catch {}
  const trimmed = text.trim();
  return trimmed
    ? `GitLab HTTP ${res.status}: ${trimmed.slice(0, 300)}`
    : `GitLab HTTP ${res.status}`;
}

function normalizeProjectPath(repoPath: string): string {
  const segments = normalizeRepoPathSegments(repoPath);
  return (
    segments
      ? segments.join('/')
      : repoPath
          .trim()
          .replace(/^\/+|\/+$/g, '')
          .replace(/\.git$/i, '')
  ).toLowerCase();
}

export function buildGitLabProjectApiBase(
  instance: Pick<GitHostInstanceConfig, 'baseUrl'>,
  repoPath: string
): string {
  const segments = normalizeRepoPathSegments(repoPath);
  const clean = segments
    ? segments.join('/')
    : repoPath
        .trim()
        .replace(/^\/+|\/+$/g, '')
        .replace(/\.git$/i, '');
  return `${instance.baseUrl}/api/v4/projects/${encodeURIComponent(clean)}`;
}

function computeTlsCacheKey(
  baseUrl: string,
  tlsConfig: GitHostTlsConfig | undefined
): { key: string; proxyUrl: string | null } | null {
  if (!tlsConfig || (!tlsConfig.caFile && !tlsConfig.insecureSkipVerify)) return null;
  let mtimeMs: number | null = null;
  if (tlsConfig.caFile) {
    try {
      mtimeMs = fs.statSync(tlsConfig.caFile).mtimeMs;
    } catch (error) {
      throw new Error(
        `Custom GitLab CA file is not readable (${tlsConfig.caFile}): ${formatErrorMessage(error)}`
      );
    }
  }
  const proxyUrl = resolveProxyUrl(baseUrl).proxyUrl ?? null;
  return {
    key: JSON.stringify({
      caFile: tlsConfig.caFile ?? null,
      mtimeMs,
      insecureSkipVerify: tlsConfig.insecureSkipVerify === true,
      proxyUrl,
    }),
    proxyUrl,
  };
}

function getDefaultCaCertificates(): readonly string[] {
  const getCa = (tls as { getCACertificates?: (type: 'default') => readonly string[] })
    .getCACertificates;
  if (typeof getCa === 'function') {
    try {
      const certs = getCa('default');
      if (certs.length > 0) return certs;
    } catch {}
  }
  return tls.rootCertificates;
}

function isUncheckedMergeStatus(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;
  const detailed =
    typeof rec.detailedMergeStatus === 'string'
      ? rec.detailedMergeStatus
      : typeof rec.detailed_merge_status === 'string'
        ? rec.detailed_merge_status
        : '';
  const candidate = (
    detailed ||
    (typeof rec.mergeStatus === 'string'
      ? rec.mergeStatus
      : typeof rec.merge_status === 'string'
        ? rec.merge_status
        : '')
  )
    .trim()
    .toLowerCase();
  return candidate === 'unchecked' || candidate === 'cannot_be_merged_recheck';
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
  private readonly scope: Scope.Closeable;
  private readonly dispatchers = new Map<string, CachedDispatcher>();
  private readonly pendingScopeCloses = new Set<Promise<void>>();
  private disposePromise: Promise<void> | null = null;
  private disposed = false;
  /** Instances where GraphQL failed due to schema incompatibility / disabled endpoint fall back to REST v4. */
  private readonly restFallbackInstances = new Set<string>();
  /** Optional MR GraphQL fields rejected by an older self-hosted instance, omitted on subsequent polls. */
  private readonly omittedGraphQlFields = new Map<string, Set<string>>();
  /** Cached numeric GitLab project IDs keyed by `${instanceId}|${normalizedRepoPath}` for read paths (bounded TTL). */
  private readonly projectIdCache = new Map<string, { id: number; cachedAtMs: number }>();
  /** Bounded cooldown/attempt tracker for `with_merge_status_recheck=true` nudges per MR. */
  private readonly recheckState = new Map<
    string,
    { headSha: string; lastNudgedAtMs: number; attempts: number }
  >();

  constructor(private readonly deps: GitLabTransportDeps = {}) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch;
    this.hasCustomFetch = deps.fetchImpl !== undefined;
    this.nowMs = deps.nowMs ?? (() => Date.now());
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.scope = Effect.runSync(Scope.make());
    this.pollSemaphore = Effect.runSync(
      Semaphore.make(deps.concurrency ?? DEFAULT_POLL_CONCURRENCY)
    );
    this.interactiveSemaphore = Effect.runSync(
      Semaphore.make(Math.max(deps.concurrency ?? DEFAULT_INTERACTIVE_CONCURRENCY, 2))
    );
  }

  private releaseCachedDispatcher(cached: CachedDispatcher): void {
    const closePromise = Effect.runPromise(Scope.close(cached.scope, Exit.void))
      .catch(() => undefined)
      .finally(() => {
        this.pendingScopeCloses.delete(closePromise);
      });
    this.pendingScopeCloses.add(closePromise);
  }

  clearInstanceState(instanceId: string): void {
    this.restFallbackInstances.delete(instanceId);
    this.omittedGraphQlFields.delete(instanceId);
    const prefix = `${instanceId}|`;
    for (const key of this.projectIdCache.keys()) {
      if (key.startsWith(prefix)) this.projectIdCache.delete(key);
    }
    for (const key of this.recheckState.keys()) {
      if (key.startsWith(prefix)) this.recheckState.delete(key);
    }
    const cached = this.dispatchers.get(instanceId);
    if (cached) {
      this.dispatchers.delete(instanceId);
      this.releaseCachedDispatcher(cached);
    }
  }

  /** Returns numeric `/api/v4/projects/:id` when cached and fresh, avoiding reverse-proxy `%2F` issues on nested subgroups. */
  resolveProjectApiBase(
    instance: Pick<GitHostInstanceConfig, 'baseUrl'> & { id?: string },
    repoPath: string
  ): string {
    if (instance.id) {
      const key = `${instance.id}|${normalizeProjectPath(repoPath)}`;
      const cached = this.projectIdCache.get(key);
      if (cached !== undefined) {
        if (this.nowMs() - cached.cachedAtMs < PROJECT_ID_CACHE_TTL_MS) {
          return `${instance.baseUrl}/api/v4/projects/${cached.id}`;
        }
        this.projectIdCache.delete(key);
      }
    }
    return buildGitLabProjectApiBase(instance, repoPath);
  }

  private rememberProjectId(
    instanceId: string | undefined,
    repoPath: string,
    rawId: unknown
  ): void {
    if (!instanceId) return;
    const projectId = parseGitLabProjectGid(rawId);
    if (projectId === null) return;
    const key = `${instanceId}|${normalizeProjectPath(repoPath)}`;
    if (!this.projectIdCache.has(key) && this.projectIdCache.size >= MAX_PROJECT_ID_CACHE_ENTRIES) {
      const oldest = this.projectIdCache.keys().next().value;
      if (oldest !== undefined) this.projectIdCache.delete(oldest);
    }
    this.projectIdCache.set(key, { id: projectId, cachedAtMs: this.nowMs() });
  }

  private getDispatcherForInstance(
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string }
  ): Dispatcher | null {
    if (this.disposed) return null;
    const resolved = computeTlsCacheKey(instance.baseUrl, instance.tls);
    if (!resolved) {
      if (instance.id) {
        const prev = this.dispatchers.get(instance.id);
        if (prev) {
          this.dispatchers.delete(instance.id);
          this.releaseCachedDispatcher(prev);
        }
      }
      return null;
    }

    const cacheId = instance.id ?? resolved.key;
    const existing = this.dispatchers.get(cacheId);
    if (existing && existing.key === resolved.key) {
      return existing.dispatcher;
    }
    if (existing) {
      this.dispatchers.delete(cacheId);
      this.releaseCachedDispatcher(existing);
    }

    const connect: {
      ca?: string[];
      rejectUnauthorized?: boolean;
      autoSelectFamily: boolean;
    } = {
      autoSelectFamily: true,
    };
    if (instance.tls?.caFile) {
      const customCa = fs.readFileSync(instance.tls.caFile, 'utf8');
      connect.ca = [...getDefaultCaCertificates(), customCa];
    }
    if (instance.tls?.insecureSkipVerify === true) connect.rejectUnauthorized = false;

    const agent: Dispatcher = resolved.proxyUrl
      ? new ProxyAgent({
          uri: resolved.proxyUrl,
          proxyTunnel: true,
          requestTls: connect,
          proxyTls: connect,
        })
      : new Agent({ connect });

    const entryScope = Effect.runSync(Scope.fork(this.scope));
    Effect.runSync(Scope.addFinalizer(entryScope, closeDispatcherBounded(agent)));
    this.dispatchers.set(cacheId, { key: resolved.key, dispatcher: agent, scope: entryScope });
    return agent;
  }

  private runWithLane<A>(
    lane: 'poll' | 'interactive',
    fn: (signal: AbortSignal) => Promise<A>
  ): Promise<A> {
    const sem = lane === 'poll' ? this.pollSemaphore : this.interactiveSemaphore;
    return Effect.runPromise(
      Semaphore.withPermits(
        sem,
        1
      )(
        Effect.tryPromise({
          try: (signal) => fn(signal),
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
    return await this.runWithLane(lane, (fiberSignal) => {
      const signals: AbortSignal[] = [fiberSignal, AbortSignal.timeout(timeoutMs)];
      if (init.signal) signals.push(init.signal);
      return this.request(instance, url, { ...init, signal: AbortSignal.any(signals) });
    });
  }

  /** Interactive GitLab REST JSON request with typed `GitLabHttpError` on non-2xx responses. */
  async restJson<T = unknown>(
    auth: GitLabRestAuth,
    url: string,
    options?: { method?: string; jsonBody?: unknown; timeoutMs?: number }
  ): Promise<{ data: T; headers: Headers; status: number }> {
    const body = options?.jsonBody !== undefined ? JSON.stringify(options.jsonBody) : undefined;
    const headers = gitlabHeaders(
      auth.token,
      body !== undefined ? { 'Content-Type': 'application/json' } : undefined
    );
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
          Authorization: `Bearer ${auth.token}`,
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
    init: RequestInit
  ): Promise<Response> {
    if (!this.hasCustomFetch) {
      const dispatcher = this.getDispatcherForInstance(instance);
      if (dispatcher) {
        return await fetchWithUndiciDispatcher(url, init, dispatcher);
      }
    }
    return await this.fetchImpl(url, init);
  }

  private async fetchVersion(
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string },
    token: string | null,
    options?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<
    | { ok: true; serverVersion: string }
    | { ok: false; status: number; gitlabAuthChallenge?: boolean; notGitLab?: boolean }
  > {
    const res = await this.apiRequest(
      instance,
      `${instance.baseUrl}/api/v4/version`,
      { method: 'GET', headers: gitlabHeaders(token), signal: options?.signal },
      options?.timeoutMs,
      'interactive'
    );
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        const gitlabAuthChallenge = await isGitLabAuthChallengeResponse(res);
        return {
          ok: false,
          status: res.status,
          gitlabAuthChallenge,
          ...(!gitlabAuthChallenge ? { notGitLab: true } : {}),
        };
      }
      const notGitLab = res.status === 404 || res.status === 405 || res.status === 410;
      return { ok: false, status: res.status, ...(notGitLab ? { notGitLab: true } : {}) };
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/html')) {
      return { ok: false, status: res.status, notGitLab: true };
    }
    const body = (await res.json().catch(() => null)) as { version?: unknown } | null;
    const rawVersion = typeof body?.version === 'string' ? body.version.trim() : '';
    if (!rawVersion || !GITLAB_VERSION_RE.test(rawVersion)) {
      return { ok: false, status: res.status, notGitLab: true };
    }
    return { ok: true, serverVersion: rawVersion };
  }

  async fetchViewer(args: {
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string };
    token: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<
    | { ok: true; viewer: GitLabViewerInfo }
    | { ok: false; status?: number; insufficientScope?: boolean; error: string; tlsError: boolean }
  > {
    try {
      const res = await this.apiRequest(
        args.instance,
        `${args.instance.baseUrl}/api/v4/user`,
        {
          method: 'GET',
          headers: gitlabHeaders(args.token),
          signal: args.signal,
        },
        args.timeoutMs,
        'interactive'
      );
      if (!res.ok) {
        const wwwAuth = res.headers.get('www-authenticate') ?? '';
        const insufficientScope = res.status === 403 && /insufficient_scope/i.test(wwwAuth);
        return {
          ok: false,
          status: res.status,
          ...(insufficientScope ? { insufficientScope: true } : {}),
          error: `HTTP ${res.status}`,
          tlsError: false,
        };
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
            serverVersion: ver.serverVersion,
            error: 'No GitLab credential available for this instance.',
          };
        }
        if ((ver.status === 401 || ver.status === 403) && ver.gitlabAuthChallenge) {
          return {
            status: 'unauthenticated',
            reason: 'missing-token',
            error: 'GitLab requires a personal access token for this instance.',
          };
        }
        return {
          status: 'unreachable',
          tlsError: false,
          ...(ver.notGitLab ? { notGitLab: true } : {}),
          error: ver.notGitLab
            ? `Endpoint does not appear to be a GitLab API server (HTTP ${ver.status}).`
            : `Endpoint returned HTTP ${ver.status}.`,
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
      if (viewer.insufficientScope) {
        return {
          status: 'unauthenticated',
          reason: 'rejected-token',
          ...(serverVersion ? { serverVersion } : {}),
          error: 'GitLab token is missing required API scopes (grant api or read_api).',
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

    // Verify PAT scopes via `/personal_access_tokens/self` (GitLab 16.0+) so a
    // `read_user`-only token fails fast instead of reporting Connected and 403-ing on polls.
    try {
      const patRes = await this.apiRequest(
        args.instance,
        `${args.instance.baseUrl}/api/v4/personal_access_tokens/self`,
        {
          method: 'GET',
          headers: gitlabHeaders(args.token),
          signal: args.signal,
        },
        args.timeoutMs,
        'interactive'
      );
      if (patRes.ok) {
        const patBody = (await patRes.json().catch(() => null)) as { scopes?: unknown } | null;
        if (Array.isArray(patBody?.scopes)) {
          const scopes = patBody.scopes
            .filter((s): s is string => typeof s === 'string')
            .map((s) => s.trim().toLowerCase());
          if (!scopes.includes('api') && !scopes.includes('read_api')) {
            return {
              status: 'unauthenticated',
              reason: 'rejected-token',
              ...(serverVersion ? { serverVersion } : {}),
              error: `GitLab token is missing required API scopes (grant api or read_api; current: ${scopes.join(', ') || 'none'}).`,
            };
          }
        }
      }
    } catch {
      // Endpoint unavailable on GitLab < 16.0 or non-PAT OAuth2 tokens; continue.
    }

    let graphqlSupported = false;
    try {
      const gqlRes = await this.apiRequest(
        args.instance,
        `${args.instance.baseUrl}/api/graphql`,
        {
          method: 'POST',
          headers: gitlabHeaders(args.token, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({ query: '{ __typename }' }),
          signal: args.signal,
        },
        args.timeoutMs,
        'interactive'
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

  private async nudgeUncheckedMrs(args: {
    instance: Pick<GitHostInstanceConfig, 'id' | 'baseUrl' | 'tls'>;
    repoPath: string;
    token: string;
    candidates: ReadonlyArray<{ iid: number; headSha: string }>;
    statusByIid: Map<number, PrObservation>;
    signal?: AbortSignal;
  }): Promise<number> {
    if (args.candidates.length === 0) return 0;
    const now = this.nowMs();
    const normRepo = normalizeProjectPath(args.repoPath);
    const toNudge: Array<{ iid: number; headSha: string; key: string; nextAttempts: number }> = [];

    for (const candidate of args.candidates) {
      if (toNudge.length >= MAX_RECHECK_NUDGES_PER_BATCH) break;
      const key = `${args.instance.id}|${normRepo}#${candidate.iid}`;
      const prev = this.recheckState.get(key);
      if (prev && prev.headSha === candidate.headSha) {
        if (
          prev.attempts >= MAX_RECHECK_ATTEMPTS_PER_SHA ||
          now - prev.lastNudgedAtMs < RECHECK_COOLDOWN_MS
        ) {
          continue;
        }
        toNudge.push({ ...candidate, key, nextAttempts: prev.attempts + 1 });
      } else {
        toNudge.push({ ...candidate, key, nextAttempts: 1 });
      }
    }

    let requestsMade = 0;
    const baseApi = `${this.resolveProjectApiBase(args.instance, args.repoPath)}/merge_requests`;
    const headers = gitlabHeaders(args.token);

    for (const item of toNudge) {
      if (!this.recheckState.has(item.key) && this.recheckState.size >= MAX_RECHECK_STATE_ENTRIES) {
        const oldest = this.recheckState.keys().next().value;
        if (oldest !== undefined) this.recheckState.delete(oldest);
      }
      this.recheckState.set(item.key, {
        headSha: item.headSha,
        lastNudgedAtMs: now,
        attempts: item.nextAttempts,
      });
      requestsMade += 1;
      try {
        const res = await this.apiRequest(
          args.instance,
          `${baseApi}/${item.iid}?with_merge_status_recheck=true`,
          { method: 'GET', headers, signal: args.signal },
          this.timeoutMs,
          'poll'
        );
        if (res.status === 401 || res.status === 429) break;
        if (!res.ok) continue;
        const data = (await res.json().catch(() => null)) as unknown;
        const parsed = parseRestMrItem(data);
        if (parsed) {
          const prevObs = args.statusByIid.get(parsed.number);
          args.statusByIid.set(parsed.number, {
            ...parsed,
            ...(prevObs?.headRepository && !parsed.headRepository
              ? { headRepository: prevObs.headRepository }
              : {}),
          });
        }
      } catch {
        // Non-fatal background nudge; keep the primary observation.
      }
    }
    return requestsMade;
  }

  private async executeBatchGraphQl(args: {
    instance: Pick<GitHostInstanceConfig, 'id' | 'baseUrl' | 'tls'>;
    repoPath: string;
    token: string;
    statusIids: readonly number[];
    discoveryBranches: readonly string[];
    signal?: AbortSignal;
    retriedOmit?: boolean;
    splitDepth?: number;
  }): Promise<PrPollQueryOutcome | 'fallback-to-rest'> {
    const omitFields = this.omittedGraphQlFields.get(args.instance.id);
    const { query, variables } = buildGitLabBatchGraphQlQuery({
      statusIids: args.statusIids,
      discoveryBranches: args.discoveryBranches,
      omitFields,
    });
    variables.fullPath = args.repoPath;

    let res: Response;
    try {
      res = await this.apiRequest(
        args.instance,
        `${args.instance.baseUrl}/api/graphql`,
        {
          method: 'POST',
          headers: gitlabHeaders(args.token, { 'Content-Type': 'application/json' }),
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
      const missingOptional = extractMissingGraphQlOptionalFields(body.errors);
      if (missingOptional.length > 0 && !args.retriedOmit) {
        let omitted = this.omittedGraphQlFields.get(args.instance.id);
        if (!omitted) {
          omitted = new Set();
          this.omittedGraphQlFields.set(args.instance.id, omitted);
        }
        for (const field of missingOptional) omitted.add(field);
        return await this.executeBatchGraphQl({ ...args, retriedOmit: true });
      }
      if (isGraphQlComplexityError(body.errors)) {
        const splitDepth = args.splitDepth ?? 0;
        if (
          splitDepth < MAX_GRAPHQL_COMPLEXITY_SPLIT_DEPTH &&
          args.statusIids.length + args.discoveryBranches.length > 1
        ) {
          let left: { statusIids: readonly number[]; discoveryBranches: readonly string[] };
          let right: { statusIids: readonly number[]; discoveryBranches: readonly string[] };
          if (args.statusIids.length > 0 && args.discoveryBranches.length > 0) {
            left = { statusIids: args.statusIids, discoveryBranches: [] };
            right = { statusIids: [], discoveryBranches: args.discoveryBranches };
          } else if (args.statusIids.length > 1) {
            const mid = Math.ceil(args.statusIids.length / 2);
            left = { statusIids: args.statusIids.slice(0, mid), discoveryBranches: [] };
            right = { statusIids: args.statusIids.slice(mid), discoveryBranches: [] };
          } else {
            const mid = Math.ceil(args.discoveryBranches.length / 2);
            left = { statusIids: [], discoveryBranches: args.discoveryBranches.slice(0, mid) };
            right = { statusIids: [], discoveryBranches: args.discoveryBranches.slice(mid) };
          }
          const first = await this.executeBatchGraphQl({
            ...args,
            ...left,
            splitDepth: splitDepth + 1,
          });
          if (first === 'fallback-to-rest' || first.kind !== 'success') return first;
          const second = await this.executeBatchGraphQl({
            ...args,
            ...right,
            splitDepth: splitDepth + 1,
          });
          if (second === 'fallback-to-rest' || second.kind !== 'success') return second;
          const mergedRateLimit = second.batch.rateLimit ?? first.batch.rateLimit;
          return {
            kind: 'success',
            batch: {
              pullRequests: [...first.batch.pullRequests, ...second.batch.pullRequests],
              discoveries: [...first.batch.discoveries, ...second.batch.discoveries],
              rateLimit: mergedRateLimit
                ? {
                    ...mergedRateLimit,
                    cost: (first.batch.rateLimit?.cost ?? 1) + (second.batch.rateLimit?.cost ?? 1),
                  }
                : null,
            },
          };
        }
        return 'fallback-to-rest';
      }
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
    this.rememberProjectId(args.instance.id, args.repoPath, project.id);

    const statusByIid = new Map<number, PrObservation>();
    const uncheckedCandidates: Array<{ iid: number; headSha: string }> = [];
    let statusBatchOk = true;
    if (args.statusIids.length > 0) {
      const statusNodes = (project.statusMrs as { nodes?: unknown } | undefined)?.nodes;
      if (!Array.isArray(statusNodes)) {
        statusBatchOk = false;
      } else {
        for (const node of statusNodes) {
          const parsed = parseGraphQlMrNode(node);
          if (parsed) {
            statusByIid.set(parsed.number, parsed);
            if (parsed.status === 'open' && isUncheckedMergeStatus(node)) {
              uncheckedCandidates.push({
                iid: parsed.number,
                headSha: parsed.headSha ?? parsed.updatedAt,
              });
            }
          }
        }
      }
    }

    const nudgeRequests = await this.nudgeUncheckedMrs({
      instance: args.instance,
      repoPath: args.repoPath,
      token: args.token,
      candidates: uncheckedCandidates,
      statusByIid,
      signal: args.signal,
    });

    const pullRequests = args.statusIids.map((iid) =>
      statusBatchOk
        ? { prNumber: iid, pr: statusByIid.get(iid) ?? null, ok: true }
        : { prNumber: iid, pr: null, ok: false }
    );

    let discoveries: ParsedPrPollBatch['discoveries'] = [];
    if (args.discoveryBranches.length > 0) {
      const openNodes = (project.dOpen as { nodes?: unknown } | undefined)?.nodes;
      const mergedNodes = (project.dMerged as { nodes?: unknown } | undefined)?.nodes;
      const closedNodes = (project.dClosed as { nodes?: unknown } | undefined)?.nodes;
      if (!Array.isArray(openNodes) || !Array.isArray(mergedNodes) || !Array.isArray(closedNodes)) {
        discoveries = args.discoveryBranches.map((branch) => ({ branch, prs: [], ok: false }));
      } else {
        const expectedRepoPath = normalizeProjectPath(args.repoPath);
        const matchesSameRepo = (obs: PrObservation): boolean =>
          !obs.headRepository || obs.headRepository === expectedRepoPath;
        const openByBranch = new Map<string, PrObservation[]>();
        for (const node of openNodes) {
          const parsed = parseGraphQlMrNode(node);
          if (!parsed || !matchesSameRepo(parsed)) continue;
          const list = openByBranch.get(parsed.headRefName);
          if (list) list.push(parsed);
          else openByBranch.set(parsed.headRefName, [parsed]);
        }
        const terminalByBranch = new Map<string, PrObservation[]>();
        for (const node of [...mergedNodes, ...closedNodes]) {
          const parsed = parseGraphQlMrNode(node);
          if (!parsed || !matchesSameRepo(parsed)) continue;
          const list = terminalByBranch.get(parsed.headRefName);
          if (list) list.push(parsed);
          else terminalByBranch.set(parsed.headRefName, [parsed]);
        }
        discoveries = args.discoveryBranches.map((branch) => {
          const openList = (openByBranch.get(branch) ?? []).sort(
            (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
          );
          const openPr = openList[0];
          const terminalCandidates = (terminalByBranch.get(branch) ?? []).sort(
            (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
          );
          const prs: PrObservation[] = [];
          if (openPr) prs.push(openPr);
          if (terminalCandidates[0] && terminalCandidates[0].url !== openPr?.url) {
            prs.push(terminalCandidates[0]);
          }
          return { branch, prs, ok: true };
        });
      }
    }

    return {
      kind: 'success',
      batch: {
        pullRequests,
        discoveries,
        rateLimit: parseGitLabRateLimitHeaders(res.headers, now, 1 + nudgeRequests),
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
    const baseApi = `${this.resolveProjectApiBase(args.instance, args.repoPath)}/merge_requests`;
    const headers = gitlabHeaders(args.token);
    const rateLimitRef: { current: ParsedPrPollBatch['rateLimit'] } = { current: null };
    let httpRequestCount = 0;

    const restGet = async (
      url: string
    ): Promise<
      | { ok: true; data: unknown }
      | { ok: false; outcome: Exclude<PrPollQueryOutcome, { kind: 'success' }> }
    > => {
      httpRequestCount += 1;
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
      rateLimitRef.current = parseGitLabRateLimitHeaders(res.headers, now) ?? rateLimitRef.current;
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
    const uncheckedCandidates: Array<{ iid: number; headSha: string }> = [];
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
        if (item && typeof item === 'object') {
          this.rememberProjectId(
            args.instance.id,
            args.repoPath,
            (item as Record<string, unknown>).project_id
          );
        }
        const parsed = parseRestMrItem(item);
        if (parsed) {
          statusByIid.set(parsed.number, parsed);
          const lacksPipelineField = !(item && typeof item === 'object' && 'head_pipeline' in item);
          if ((parsed.status === 'open' || parsed.status === 'draft') && lacksPipelineField) {
            openIidsNeedingPipeline.push(parsed.number);
          } else if (parsed.status === 'open' && isUncheckedMergeStatus(item)) {
            uncheckedCandidates.push({
              iid: parsed.number,
              headSha: parsed.headSha ?? parsed.updatedAt,
            });
          }
        }
      }
      const details = await mapWithConcurrency(
        openIidsNeedingPipeline,
        DEFAULT_POLL_CONCURRENCY,
        (iid) => restGet(`${baseApi}/${iid}`)
      );
      for (const detail of details) {
        if (!detail.ok) {
          if (detail.outcome.kind === 'rate-limited' || detail.outcome.kind === 'token-invalid') {
            return detail.outcome;
          }
          continue;
        }
        const parsed = parseRestMrItem(detail.data);
        if (parsed) {
          statusByIid.set(parsed.number, parsed);
          if (parsed.status === 'open' && isUncheckedMergeStatus(detail.data)) {
            uncheckedCandidates.push({
              iid: parsed.number,
              headSha: parsed.headSha ?? parsed.updatedAt,
            });
          }
        }
      }
    }

    const nudgeRequests = await this.nudgeUncheckedMrs({
      instance: args.instance,
      repoPath: args.repoPath,
      token: args.token,
      candidates: uncheckedCandidates,
      statusByIid,
      signal: args.signal,
    });
    httpRequestCount += nudgeRequests;

    const discoveries: ParsedPrPollBatch['discoveries'] = [];
    const discoveryIidsNeedingPipeline = new Set<number>();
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
        if (item && typeof item === 'object') {
          this.rememberProjectId(
            args.instance.id,
            args.repoPath,
            (item as Record<string, unknown>).project_id
          );
        }
        const parsed = parseRestMrItem(item);
        if (parsed && !seen.has(parsed.url)) {
          seen.add(parsed.url);
          const resolved = statusByIid.get(parsed.number) ?? parsed;
          prs.push(resolved);
          const lacksPipelineField = !(item && typeof item === 'object' && 'head_pipeline' in item);
          if (
            (resolved.status === 'open' || resolved.status === 'draft') &&
            lacksPipelineField &&
            !statusByIid.has(resolved.number)
          ) {
            discoveryIidsNeedingPipeline.add(resolved.number);
          }
        }
      }
      discoveries.push({ branch, prs, ok: true });
    }

    if (discoveryIidsNeedingPipeline.size > 0) {
      const enriched = new Map<number, PrObservation>();
      const details = await mapWithConcurrency(
        [...discoveryIidsNeedingPipeline],
        DEFAULT_POLL_CONCURRENCY,
        (iid) => restGet(`${baseApi}/${iid}`)
      );
      for (const detail of details) {
        if (!detail.ok) {
          if (detail.outcome.kind === 'rate-limited' || detail.outcome.kind === 'token-invalid') {
            return detail.outcome;
          }
          continue;
        }
        const parsed = parseRestMrItem(detail.data);
        if (parsed) enriched.set(parsed.number, parsed);
      }
      if (enriched.size > 0) {
        for (const entry of discoveries) {
          entry.prs = entry.prs.map((pr) => enriched.get(pr.number) ?? pr);
        }
      }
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
        rateLimit: rateLimitRef.current
          ? { ...rateLimitRef.current, cost: Math.max(1, httpRequestCount) }
          : null,
      },
    };
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) return await this.disposePromise;
    this.disposed = true;
    this.dispatchers.clear();
    this.restFallbackInstances.clear();
    this.omittedGraphQlFields.clear();
    this.projectIdCache.clear();
    this.recheckState.clear();
    this.disposePromise = (async () => {
      await Promise.all([
        Effect.runPromise(Scope.close(this.scope, Exit.void)).catch(() => undefined),
        ...this.pendingScopeCloses,
      ]);
      this.pendingScopeCloses.clear();
    })();
    return await this.disposePromise;
  }
}
