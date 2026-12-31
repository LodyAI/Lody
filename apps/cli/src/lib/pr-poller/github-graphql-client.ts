import { parseWorkflowRuns, type WorkflowRunObservation } from './workflow-runs';
import { Effect, Semaphore, Result, Schema } from 'effect';
import {
  getServerNow,
  type PrStatus,
  type SessionPullRequestCiState,
  type SessionPullRequestMergeState,
} from '@lody/shared';
import type { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import type { PrPollBatchQuery } from './graphql-batch-builder';

/**
 * GitHub GraphQL transport + pure provider projection (spec
 * `specs/pr-status-reconciler.md` — Provider 投影).
 *
 * The exported mapping/parsing functions are pure; the client class is a thin
 * fetch adapter. Deliberately `fetch`-based rather than a `gh` subprocess:
 * headers are directly readable (rate-limit signals), there is no process
 * management, and full error bodies are available for the error taxonomy.
 */

import type {
  ParsedPrPollBatch,
  PrMergeQueueFailure,
  PrObservation,
  PrPollErrorKind,
  PrPollQueryOutcome,
} from './pr-poll-provider';

export type { ParsedPrPollBatch, PrObservation, PrPollErrorKind, PrPollQueryOutcome };

/** Identical mapping to `pr-detector.ts`: MERGED→merged, CLOSED→closed, isDraft→draft, else open. */
export function mapPullRequestStatus(state: string, isDraft: boolean): PrStatus | null {
  switch (state) {
    case 'MERGED':
      return 'merged';
    case 'CLOSED':
      return 'closed';
    case 'OPEN':
      return isDraft ? 'draft' : 'open';
    default:
      return null;
  }
}

/** statusCheckRollup.state → compact CI code; unknown/absent → null (no CI record). */
export function mapStatusCheckRollupState(
  state: string | null | undefined
): SessionPullRequestCiState | null {
  switch (state) {
    case 'SUCCESS':
      return 's';
    case 'FAILURE':
      return 'f';
    case 'PENDING':
      return 'p';
    case 'ERROR':
      return 'e';
    case 'EXPECTED':
      return 'x';
    default:
      return null;
  }
}

/**
 * mergeStateStatus (+ lazily-computed `mergeable` fallback) → compact merge
 * code. A known `mergeStateStatus` always wins; only when the detailed state
 * is UNKNOWN/absent does `mergeable=CONFLICTING` map to `d`. DRAFT and the
 * remaining unknowns → null ("no merge record", refreshed next poll).
 */
export function mapMergeState(args: {
  mergeStateStatus: string | null | undefined;
  mergeable: string | null | undefined;
}): SessionPullRequestMergeState | null {
  switch (args.mergeStateStatus) {
    case 'CLEAN':
      return 'c';
    case 'BLOCKED':
      return 'b';
    case 'DIRTY':
      return 'd';
    case 'BEHIND':
      return 'h';
    case 'UNSTABLE':
    case 'HAS_HOOKS':
      return 'u';
    case 'DRAFT':
      return null;
    default:
      return args.mergeable === 'CONFLICTING' ? 'd' : null;
  }
}

const RateLimitSchema = Schema.Struct({
  cost: Schema.Number,
  remaining: Schema.Number,
  limit: Schema.Number,
  resetAt: Schema.String,
});

const StatusCheckRollupSchema = Schema.Struct({ state: Schema.String });

const CommitCheckRollupSchema = Schema.Struct({
  oid: Schema.optional(Schema.NullOr(Schema.String)),
  statusCheckRollup: Schema.optional(Schema.NullOr(StatusCheckRollupSchema)),
});

const PullRequestNodeSchema = Schema.Struct({
  number: Schema.Number,
  url: Schema.String,
  state: Schema.String,
  isDraft: Schema.Boolean,
  updatedAt: Schema.String,
  headRefName: Schema.String,
  baseRefName: Schema.optional(Schema.String),
  headRefOid: Schema.optional(Schema.String),
  headRepository: Schema.optional(Schema.NullOr(Schema.Struct({ nameWithOwner: Schema.String }))),
  mergeable: Schema.NullOr(Schema.String),
  mergeStateStatus: Schema.NullOr(Schema.String),
  isMergeQueueEnabled: Schema.optional(Schema.Boolean),
  isInMergeQueue: Schema.optional(Schema.Boolean),
  mergeQueueEntry: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        state: Schema.optional(Schema.NullOr(Schema.String)),
        headCommit: Schema.optional(Schema.NullOr(CommitCheckRollupSchema)),
      })
    )
  ),
  commits: Schema.Struct({
    nodes: Schema.Array(
      Schema.Struct({
        commit: Schema.Struct({
          statusCheckRollup: Schema.NullOr(StatusCheckRollupSchema),
        }),
      })
    ),
  }),
  timelineItems: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        nodes: Schema.Array(
          Schema.NullOr(
            Schema.Struct({
              __typename: Schema.optional(Schema.String),
              reason: Schema.optional(Schema.NullOr(Schema.String)),
              beforeCommit: Schema.optional(Schema.NullOr(CommitCheckRollupSchema)),
            })
          )
        ),
      })
    )
  ),
});

const DiscoveryAliasSchema = Schema.Struct({
  nodes: Schema.Array(PullRequestNodeSchema),
});

const GraphQlErrorSchema = Schema.Struct({
  message: Schema.String,
  type: Schema.optional(Schema.String),
});

const BatchResponseSchema = Schema.Struct({
  data: Schema.NullOr(
    Schema.Struct({
      // Alias keys are dynamic (`p0`, `d0o`, ...), validated per alias below.
      repository: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
      rateLimit: Schema.NullOr(RateLimitSchema),
    })
  ),
  errors: Schema.optional(Schema.Array(GraphQlErrorSchema)),
});

const BODY_LOG_LIMIT = 200;

function truncateBody(bodyText: string): string {
  return bodyText.length > BODY_LOG_LIMIT ? `${bodyText.slice(0, BODY_LOG_LIMIT)}…` : bodyText;
}

function parseResetAtMs(resetAt: string): number | null {
  const parsed = Date.parse(resetAt);
  return Number.isFinite(parsed) ? parsed : null;
}

const NON_FAILURE_REMOVAL_REASONS: ReadonlySet<string> = new Set([
  'merged',
  'already_merged',
  'manual',
  'dequeued',
  'removed_by_user',
  'closed',
  'converted_to_draft',
  'head_ref_updated',
  'head_ref_deleted',
  'base_ref_changed',
  'reviews_changed',
  'review_required',
  'missing_approvals',
  'branch_protection',
  'stack_out_of_order',
  'stack_invalidated',
]);

function classifyMergeQueueRemoval(
  reason: string | null | undefined,
  beforeCommitRollup: SessionPullRequestCiState | null,
  baseMergeState: SessionPullRequestMergeState | null
): 'failed_checks' | 'conflicts' | null {
  const normalized = reason?.trim().toLowerCase() ?? '';
  if (NON_FAILURE_REMOVAL_REASONS.has(normalized)) return null;
  if (normalized === 'invalid_merge_commit' || normalized.includes('conflict')) return 'conflicts';
  if (normalized === 'unmergeable') {
    return baseMergeState === 'b' || baseMergeState === 'h' ? null : 'failed_checks';
  }
  if (
    normalized === 'ci_failed' ||
    normalized.includes('ci_fail') ||
    normalized.includes('ci_error') ||
    normalized.includes('failed_check') ||
    normalized.includes('check_fail') ||
    normalized.includes('checks_fail') ||
    normalized.includes('required_status_checks') ||
    normalized.includes('build_fail') ||
    normalized === 'timeout' ||
    normalized.includes('timed_out') ||
    normalized.includes('timeout') ||
    normalized === 'failed_to_merge' ||
    normalized === 'merge_failed' ||
    beforeCommitRollup === 'f' ||
    beforeCommitRollup === 'e'
  ) {
    return 'failed_checks';
  }
  return null;
}

function resolveMergeQueueProjection(
  node: Schema.Schema.Type<typeof PullRequestNodeSchema>,
  status: PrStatus,
  baseCiState: SessionPullRequestCiState | null,
  baseMergeState: SessionPullRequestMergeState | null
): {
  ciState: SessionPullRequestCiState | null;
  mergeState: SessionPullRequestMergeState | null;
  queuedForMerge: boolean;
  mergeQueueFailure?: PrMergeQueueFailure;
} {
  if (status !== 'open') {
    return { ciState: baseCiState, mergeState: baseMergeState, queuedForMerge: false };
  }
  if (node.isInMergeQueue || node.mergeQueueEntry) {
    // Conflicts take precedence over queued state so auto-delivery resolves them instead of waiting.
    if (baseMergeState === 'd') {
      return { ciState: baseCiState, mergeState: 'd', queuedForMerge: false };
    }
    const mqState = node.mergeQueueEntry?.state ?? null;
    const mqRollup = mapStatusCheckRollupState(
      node.mergeQueueEntry?.headCommit?.statusCheckRollup?.state
    );
    if (mqRollup === 'f' || mqRollup === 'e' || mqState === 'UNMERGEABLE') {
      const commitSha = node.mergeQueueEntry?.headCommit?.oid ?? undefined;
      return {
        ciState: mqRollup === 'e' ? 'e' : 'f',
        mergeState: baseMergeState,
        queuedForMerge: true,
        mergeQueueFailure: commitSha ? { commitSha } : {},
      };
    }
    return { ciState: baseCiState, mergeState: baseMergeState, queuedForMerge: true };
  }

  const timelineNodes = node.timelineItems?.nodes ?? [];
  const latestEvent = timelineNodes[timelineNodes.length - 1];
  if (latestEvent?.__typename === 'RemovedFromMergeQueueEvent') {
    const beforeRollup = mapStatusCheckRollupState(
      latestEvent.beforeCommit?.statusCheckRollup?.state
    );
    const normalizedReason = latestEvent.reason?.trim().toLowerCase() ?? '';
    const classification = classifyMergeQueueRemoval(
      latestEvent.reason,
      beforeRollup,
      baseMergeState
    );
    if (classification === 'conflicts') {
      return { ciState: baseCiState, mergeState: 'd', queuedForMerge: false };
    }
    if (classification === 'failed_checks') {
      const commitSha = latestEvent.beforeCommit?.oid ?? undefined;
      const mqReason =
        normalizedReason && normalizedReason !== 'failed_checks' && normalizedReason !== 'ci_failed'
          ? normalizedReason
          : undefined;
      return {
        ciState: beforeRollup === 'e' ? 'e' : 'f',
        mergeState: baseMergeState,
        queuedForMerge: false,
        mergeQueueFailure: {
          ...(commitSha ? { commitSha } : {}),
          ...(mqReason ? { reason: mqReason } : {}),
        },
      };
    }
  }
  return { ciState: baseCiState, mergeState: baseMergeState, queuedForMerge: false };
}

function projectPullRequestNode(
  node: Schema.Schema.Type<typeof PullRequestNodeSchema>
): PrObservation | null {
  const status = mapPullRequestStatus(node.state, node.isDraft);
  const updatedAtMs = Date.parse(node.updatedAt);
  if (!status || !Number.isFinite(updatedAtMs) || updatedAtMs <= 0) {
    return null;
  }
  const baseCiState = mapStatusCheckRollupState(
    node.commits.nodes[0]?.commit.statusCheckRollup?.state
  );
  const baseMergeState = mapMergeState({
    mergeStateStatus: node.mergeStateStatus,
    mergeable: node.mergeable,
  });
  const projected = resolveMergeQueueProjection(node, status, baseCiState, baseMergeState);

  return {
    number: node.number,
    url: node.url,
    status,
    headRefName: node.headRefName,
    baseRefName: node.baseRefName,
    headSha: node.headRefOid,
    headRepository: node.headRepository?.nameWithOwner.toLowerCase(),
    updatedAt: node.updatedAt,
    ciState: projected.ciState,
    ...(node.isMergeQueueEnabled === true ? { mergeQueueEnabled: true as const } : {}),
    ...(projected.queuedForMerge ? { queuedForMerge: true as const } : {}),
    ...(projected.mergeQueueFailure
      ? { mergeQueueFailure: projected.mergeQueueFailure, headCiState: baseCiState }
      : {}),
    mergeState: projected.mergeState,
  };
}

/**
 * Classify a non-2xx HTTP response into the error taxonomy. 403 is
 * overloaded by GitHub: it carries primary/secondary rate limits (remaining
 * 0, Retry-After, or a rate-limit message) as well as genuine permission
 * denials — inspect headers and body before deciding.
 */
export function classifyGraphQlHttpError(args: {
  status: number;
  headers: { get(name: string): string | null };
  bodyText: string;
  nowMs: number;
}): Exclude<PrPollQueryOutcome, { kind: 'success' }> {
  const { status, headers, bodyText, nowMs } = args;
  const body = truncateBody(bodyText);

  if (status === 401) {
    return { kind: 'token-invalid', message: `HTTP 401: ${body}` };
  }

  if (status === 403) {
    const retryAfterSec = Number.parseInt(headers.get('retry-after') ?? '', 10);
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      return {
        kind: 'rate-limited',
        resetAtMs: nowMs + retryAfterSec * 1000,
        message: `HTTP 403 with Retry-After ${retryAfterSec}s: ${body}`,
      };
    }
    if (headers.get('x-ratelimit-remaining') === '0') {
      const resetEpochSec = Number.parseInt(headers.get('x-ratelimit-reset') ?? '', 10);
      return {
        kind: 'rate-limited',
        resetAtMs: Number.isFinite(resetEpochSec) ? resetEpochSec * 1000 : null,
        message: `HTTP 403 with rate limit exhausted: ${body}`,
      };
    }
    if (/rate limit|abuse/i.test(bodyText)) {
      return {
        kind: 'rate-limited',
        resetAtMs: null,
        message: `HTTP 403 secondary limit: ${body}`,
      };
    }
    return { kind: 'repo-not-found-or-forbidden', message: `HTTP 403: ${body}` };
  }

  if (status === 404) {
    return { kind: 'repo-not-found-or-forbidden', message: `HTTP 404: ${body}` };
  }

  return { kind: 'network-error', message: `HTTP ${status}: ${body}` };
}

/**
 * Parse a 200 GraphQL response body. GraphQL can return 200 WITH an errors
 * array — notably `errors[].type === 'RATE_LIMITED'` — so the errors array
 * is inspected before any data is trusted. Per-alias `NOT_FOUND` errors
 * with a non-null repository are tolerated (that alias decodes to null).
 * A malformed alias fails only its own target; other aliases still apply.
 */
export function parsePrPollBatchResponse(
  body: unknown,
  batch: Pick<PrPollBatchQuery, 'statusAliases' | 'discoveryAliases'>
): PrPollQueryOutcome {
  const decoded = Schema.decodeUnknownResult(BatchResponseSchema)(body);
  if (Result.isFailure(decoded)) {
    return { kind: 'network-error', message: 'Malformed GraphQL response body' };
  }
  const response = decoded.success;
  const errors = response.errors ?? [];

  const rateLimited = errors.find((error) => error.type === 'RATE_LIMITED');
  if (rateLimited) {
    return {
      kind: 'rate-limited',
      resetAtMs: response.data?.rateLimit ? parseResetAtMs(response.data.rateLimit.resetAt) : null,
      message: rateLimited.message,
    };
  }

  const authError = errors.find(
    (error) => error.type === 'BAD_CREDENTIALS' || error.type === 'UNAUTHENTICATED'
  );
  if (authError) {
    return { kind: 'token-invalid', message: authError.message };
  }

  const forbidden = errors.find((error) => error.type === 'FORBIDDEN');
  if (forbidden) {
    return { kind: 'repo-not-found-or-forbidden', message: forbidden.message };
  }

  const repository = response.data?.repository;
  if (!repository) {
    const notFound = errors.find((error) => error.type === 'NOT_FOUND');
    return {
      kind: 'repo-not-found-or-forbidden',
      message: notFound?.message ?? 'GraphQL response has no repository data',
    };
  }

  const pullRequests: ParsedPrPollBatch['pullRequests'] = [];
  for (const { alias, prNumber } of batch.statusAliases) {
    const value = repository[alias];
    if (value === null || value === undefined) {
      // GitHub-null = confirmed missing; absent key = malformed response.
      pullRequests.push({ prNumber, pr: null, ok: value === null });
      continue;
    }
    const node = Schema.decodeUnknownResult(PullRequestNodeSchema)(value);
    const pr = Result.isSuccess(node) ? projectPullRequestNode(node.success) : null;
    pullRequests.push({ prNumber, pr, ok: pr !== null });
  }

  const discoveriesByBranch = new Map<string, { prs: PrObservation[]; ok: boolean }>();
  for (const { alias, branch } of batch.discoveryAliases) {
    let entry = discoveriesByBranch.get(branch);
    if (!entry) {
      entry = { prs: [], ok: true };
      discoveriesByBranch.set(branch, entry);
    }
    const value = repository[alias];
    if (value === null || value === undefined) {
      entry.ok = false;
      continue;
    }
    const list = Schema.decodeUnknownResult(DiscoveryAliasSchema)(value);
    if (Result.isFailure(list)) {
      entry.ok = false;
      continue;
    }
    for (const node of list.success.nodes) {
      const pr = projectPullRequestNode(node);
      if (pr) {
        entry.prs.push(pr);
      } else {
        entry.ok = false;
      }
    }
  }
  const discoveries: ParsedPrPollBatch['discoveries'] = Array.from(
    discoveriesByBranch.entries()
    // A partially-failed branch keeps no candidates: acting on only one of
    // the two buckets could crown the wrong current PR.
  ).map(([branch, { prs, ok }]) => ({ branch, prs: ok ? prs : [], ok }));

  const rateLimit = response.data?.rateLimit;
  return {
    kind: 'success',
    batch: {
      pullRequests,
      discoveries,
      rateLimit: rateLimit
        ? {
            cost: rateLimit.cost,
            remaining: rateLimit.remaining,
            limit: rateLimit.limit,
            resetAtMs: parseResetAtMs(rateLimit.resetAt),
          }
        : null,
    },
  };
}

export const GITHUB_GRAPHQL_ENDPOINT = 'https://api.github.com/graphql';

export type GitHubGraphQlClientOptions = {
  logger: Logger;
  timeoutMs?: number;
  concurrency?: number;
  /** Injectable for tests. */
  fetchFn?: typeof fetch;
  endpoint?: string;
  /** Injectable clock (rate-limit reset math); defaults to server time. */
  nowMs?: () => number;
};

export class GitHubGraphQlClient {
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly endpoint: string;
  private readonly nowMs: () => number;
  private readonly semaphore: Semaphore.Semaphore;

  constructor(private readonly options: GitHubGraphQlClientOptions) {
    this.fetchFn = options.fetchFn ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.endpoint = options.endpoint ?? GITHUB_GRAPHQL_ENDPOINT;
    this.nowMs = options.nowMs ?? getServerNow;
    this.semaphore = Effect.runSync(Semaphore.make(options.concurrency ?? 2));
  }

  async executeBatch(batch: PrPollBatchQuery, token: string): Promise<PrPollQueryOutcome> {
    return await Effect.runPromise(
      Semaphore.withPermits(this.semaphore, 1)(Effect.promise(() => this.doFetch(batch, token)))
    );
  }

  async executeWorkflows(
    repoFullName: string,
    headSha: string,
    token: string
  ): Promise<PrPollQueryOutcome> {
    return Effect.runPromise(
      Semaphore.withPermits(
        this.semaphore,
        1
      )(
        Effect.tryPromise(async (): Promise<PrPollQueryOutcome> => {
          if (
            !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repoFullName) ||
            !/^[a-f0-9]{40,64}$/i.test(headSha)
          )
            return { kind: 'network-error', message: 'Invalid workflow repository' } as const;
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), this.timeoutMs);
          try {
            const response = await this.fetchFn(
              `https://api.github.com/repos/${repoFullName}/actions/runs?per_page=100&head_sha=${headSha}`,
              {
                headers: {
                  Authorization: `Bearer ${token}`,
                  Accept: 'application/vnd.github+json',
                },
                signal: controller.signal,
                redirect: 'error',
              }
            );
            if (response.status === 401)
              return { kind: 'token-invalid', message: 'Workflow credential rejected' } as const;
            if (response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0')
              return {
                kind: 'rate-limited',
                resetAtMs: Number(response.headers.get('x-ratelimit-reset')) * 1000 || null,
                message: 'Workflow observation rate limited',
              } as const;
            if (response.status === 403 || response.status === 404)
              return {
                kind: 'repo-not-found-or-forbidden',
                message: 'Workflow observation unavailable',
              } as const;
            if (!response.ok)
              return { kind: 'network-error', message: 'Workflow request failed' } as const;
            const result = parseWorkflowRuns(await response.json(), repoFullName);
            return {
              kind: 'success',
              batch: {
                pullRequests: [],
                discoveries: [],
                workflowRuns: result.runs,
                workflowGap: result.gap,
                rateLimit: {
                  cost: 1,
                  remaining: Number(response.headers.get('x-ratelimit-remaining') ?? 0),
                  limit: Number(response.headers.get('x-ratelimit-limit') ?? 5000),
                  resetAtMs: Number(response.headers.get('x-ratelimit-reset')) * 1000 || null,
                },
              },
            } as const;
          } finally {
            clearTimeout(timer);
          }
        }).pipe(
          Effect.catch(() =>
            Effect.succeed({
              kind: 'network-error',
              message: 'Workflow transport unavailable',
            } as const)
          )
        )
      )
    );
  }

  private async doFetch(batch: PrPollBatchQuery, token: string): Promise<PrPollQueryOutcome> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: {
          authorization: `bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/vnd.github+json',
          'user-agent': 'lody-cli-pr-poller',
        },
        body: JSON.stringify({ query: batch.query, variables: batch.variables }),
        signal: controller.signal,
      });
      const bodyText = await response.text();
      if (!response.ok) {
        return classifyGraphQlHttpError({
          status: response.status,
          headers: response.headers,
          bodyText,
          nowMs: this.nowMs(),
        });
      }
      let body: unknown;
      try {
        body = JSON.parse(bodyText);
      } catch {
        return { kind: 'network-error', message: 'GraphQL response is not valid JSON' };
      }
      return parsePrPollBatchResponse(body, batch);
    } catch (error) {
      if (controller.signal.aborted) {
        return { kind: 'network-error', message: `Request timed out after ${this.timeoutMs}ms` };
      }
      return { kind: 'network-error', message: formatErrorMessage(error) };
    } finally {
      clearTimeout(timeout);
    }
  }
}
