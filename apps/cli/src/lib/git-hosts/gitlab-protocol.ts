import type {
  GitHostInstanceConfig,
  GitHubCheckRun,
  GitHubMergeableState,
  PrStatus,
  SessionPullRequestCiState,
  SessionPullRequestMergeState,
} from '@lody/shared';
import type { PrObservation, PrPollQueryOutcome } from '@/lib/pr-poller/pr-poll-provider';

export type GitLabInstanceConfig = GitHostInstanceConfig & { kind: 'gitlab' };

export type GitLabViewerInfo = {
  id: string;
  username: string;
  name?: string;
};

export type GitLabConnectionTestResult =
  | {
      status: 'connected';
      account: string;
      userId: string;
      serverVersion?: string;
      graphqlSupported: boolean;
    }
  | {
      status: 'unauthenticated';
      reason: 'missing-token' | 'rejected-token';
      serverVersion?: string;
      error: string;
    }
  | {
      status: 'unreachable';
      tlsError: boolean;
      serverVersion?: string;
      error: string;
    };

const TLS_ERROR_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
]);

const TLS_ERROR_MSG_RE =
  /(SELF_SIGNED_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_GET_ISSUER_CERT|self[- ]signed)/i;

export function isTlsError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const rec = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof rec.code === 'string' && TLS_ERROR_CODES.has(rec.code)) return true;
    if (typeof rec.message === 'string' && TLS_ERROR_MSG_RE.test(rec.message)) return true;
    current = rec.cause;
  }
  return typeof error === 'string' && TLS_ERROR_MSG_RE.test(error);
}

/**
 * Map GitLab MR state (`opened` | `closed` | `merged`) + draft flags to Lody `PrStatus`.
 * Older self-hosted GitLab (< 13.12) uses `work_in_progress` instead of `draft`.
 */
export function mapGitLabMergeRequestStatus(
  state: string | null | undefined,
  draft?: boolean | null,
  workInProgress?: boolean | null
): PrStatus | null {
  switch (state?.toLowerCase()) {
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

export type GitLabCiClassification = {
  status: GitHubCheckRun['status'];
  conclusion: GitHubCheckRun['conclusion'];
  compactState: SessionPullRequestCiState | null;
};

/**
 * Single source of truth mapping a GitLab pipeline/job/bridge status to both
 * the full `GitHubCheckRun` shape (MR tab) and the compact Info Bar rollup.
 */
export function classifyGitLabCiStatus(
  rawStatus: string | null | undefined,
  allowFailure = false
): GitLabCiClassification | null {
  switch (rawStatus?.toLowerCase()) {
    case 'success':
      return { status: 'completed', conclusion: 'success', compactState: 's' };
    case 'failed':
      return allowFailure
        ? { status: 'completed', conclusion: 'neutral', compactState: 's' }
        : { status: 'completed', conclusion: 'failure', compactState: 'f' };
    case 'canceled':
    case 'cancelled':
      return { status: 'completed', conclusion: 'cancelled', compactState: 'f' };
    case 'skipped':
      return { status: 'completed', conclusion: 'skipped', compactState: null };
    case 'running':
      return { status: 'in_progress', conclusion: null, compactState: 'p' };
    case 'pending':
    case 'created':
    case 'preparing':
    case 'waiting_for_resource':
    case 'scheduled':
      return { status: 'queued', conclusion: null, compactState: 'p' };
    case 'manual':
      return { status: 'completed', conclusion: 'action_required', compactState: null };
    default:
      return null;
  }
}

export type GitLabMergeabilityClassification = {
  mergeable: boolean | null;
  mergeableState: GitHubMergeableState;
  compactState: SessionPullRequestMergeState | null;
};

/**
 * Single source of truth mapping GitLab `detailed_merge_status` / legacy
 * `merge_status` / `has_conflicts` into MR tab mergeability and Info Bar compact state.
 */
export function classifyGitLabMergeability(args: {
  detailedMergeStatus?: string | null;
  mergeStatus?: string | null;
  hasConflicts?: boolean | null;
  draft?: boolean | null;
}): GitLabMergeabilityClassification {
  if (args.draft === true) {
    return { mergeable: false, mergeableState: 'draft', compactState: null };
  }
  if (args.hasConflicts === true) {
    return { mergeable: false, mergeableState: 'dirty', compactState: 'd' };
  }

  const detailed = args.detailedMergeStatus?.trim().toLowerCase() ?? '';
  if (detailed) {
    switch (detailed) {
      case 'mergeable':
        return { mergeable: true, mergeableState: 'clean', compactState: 'c' };
      case 'conflict':
      case 'broken_status':
        return { mergeable: false, mergeableState: 'dirty', compactState: 'd' };
      case 'need_rebase':
        return { mergeable: false, mergeableState: 'behind', compactState: 'h' };
      case 'not_approved':
      case 'discussions_not_resolved':
      case 'ci_must_pass':
      case 'requested_changes':
      case 'blocked_status':
      case 'approvals_syncing':
      case 'external_status_checks':
      case 'status_checks_must_pass':
      case 'security_policy_violations':
      case 'jira_association_missing':
      case 'commits_status':
      case 'merge_time':
      case 'locked_paths':
      case 'locked_lfs_files':
      case 'title_regex':
      case 'merge_request_blocked':
      case 'merge_request_blocked_by_other_mrs':
      case 'need_rebase_after_conflict':
        return { mergeable: false, mergeableState: 'blocked', compactState: 'b' };
      case 'draft_status':
        return { mergeable: false, mergeableState: 'draft', compactState: null };
      case 'ci_still_running':
      case 'checking':
      case 'unchecked':
      case 'preparing':
      case 'cannot_be_merged_recheck':
      case 'not_open':
      default:
        // Never fall through to legacy `merge_status: 'can_be_merged'` when
        // `detailed_merge_status` is present: GitLab can still report legacy
        // `can_be_merged` alongside a newer merge-blocking detailed status.
        return { mergeable: null, mergeableState: 'unknown', compactState: null };
    }
  }

  switch (args.mergeStatus?.toLowerCase()) {
    case 'can_be_merged':
      return { mergeable: true, mergeableState: 'clean', compactState: 'c' };
    case 'cannot_be_merged':
      return { mergeable: false, mergeableState: 'dirty', compactState: 'd' };
    default:
      return { mergeable: null, mergeableState: 'unknown', compactState: null };
  }
}

export function parseResetOrRetryAfterMs(headers: Headers, nowMs: number): number | null {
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

export function parseGitLabRateLimitHeaders(
  headers: Headers,
  nowMs: number
): { cost: number; remaining: number; limit: number; resetAtMs: number | null } | null {
  const remainingRaw = headers.get('ratelimit-remaining');
  const limitRaw = headers.get('ratelimit-limit');
  const remaining = remainingRaw !== null ? Number(remainingRaw) : NaN;
  const limit = limitRaw !== null ? Number(limitRaw) : NaN;
  if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) return null;
  return { cost: 1, remaining, limit, resetAtMs: parseResetOrRetryAfterMs(headers, nowMs) };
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
  autoMergeEnabled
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

  return {
    query: `query LodyGitLabPoll(${variableDecls.join(', ')}) {
    project(fullPath: $fullPath) {
      fullPath
      ${selections.join('\n      ')}
    }
  }`,
    variables,
  };
}

type NormalizedMrFields = {
  iid: unknown;
  url: unknown;
  state: unknown;
  draft: unknown;
  wip?: unknown;
  sourceBranch: unknown;
  updatedAt: unknown;
  headSha: unknown;
  hasConflicts: unknown;
  autoMergeEnabled?: unknown;
  mergeStatus: unknown;
  detailedMergeStatus: unknown;
  pipelineStatus: unknown;
};

function buildMrObservation(fields: NormalizedMrFields): PrObservation | null {
  const iid =
    typeof fields.iid === 'string'
      ? Number(fields.iid)
      : typeof fields.iid === 'number'
        ? fields.iid
        : NaN;
  const url = typeof fields.url === 'string' ? fields.url.trim() : '';
  const state = typeof fields.state === 'string' ? fields.state : '';
  const draft = typeof fields.draft === 'boolean' ? fields.draft : false;
  const wip = typeof fields.wip === 'boolean' ? fields.wip : false;
  const headRefName = typeof fields.sourceBranch === 'string' ? fields.sourceBranch : '';
  const updatedAt = typeof fields.updatedAt === 'string' ? fields.updatedAt : '';
  if (!Number.isSafeInteger(iid) || iid <= 0 || !url || !headRefName || !updatedAt) return null;

  const status = mapGitLabMergeRequestStatus(state, draft, wip);
  if (!status) return null;

  const headSha =
    typeof fields.headSha === 'string' && fields.headSha.trim() ? fields.headSha.trim() : undefined;

  return {
    number: iid,
    url,
    status,
    headRefName,
    ...(headSha ? { headSha } : {}),
    updatedAt,
    ciState:
      classifyGitLabCiStatus(
        typeof fields.pipelineStatus === 'string' ? fields.pipelineStatus : null
      )?.compactState ?? null,
    ...(status === 'open' && fields.autoMergeEnabled === true
      ? { queuedForMerge: true as const }
      : {}),
    mergeState: classifyGitLabMergeability({
      detailedMergeStatus:
        typeof fields.detailedMergeStatus === 'string' ? fields.detailedMergeStatus : null,
      mergeStatus: typeof fields.mergeStatus === 'string' ? fields.mergeStatus : null,
      hasConflicts: typeof fields.hasConflicts === 'boolean' ? fields.hasConflicts : null,
      draft: draft || wip,
    }).compactState,
  };
}

export function parseGraphQlMrNode(raw: unknown): PrObservation | null {
  if (!raw || typeof raw !== 'object') return null;
  const node = raw as Record<string, unknown>;
  const pipeline = node.headPipeline as { status?: unknown } | null | undefined;
  return buildMrObservation({
    iid: node.iid,
    url: node.webUrl,
    state: node.state,
    draft: node.draft,
    sourceBranch: node.sourceBranch,
    updatedAt: node.updatedAt,
    headSha: node.diffHeadSha,
    hasConflicts: node.conflicts,
    autoMergeEnabled: node.autoMergeEnabled,
    mergeStatus: node.mergeStatus,
    detailedMergeStatus: node.detailedMergeStatus,
    pipelineStatus: pipeline?.status,
  });
}

export function parseRestMrItem(raw: unknown): PrObservation | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const pipeline = item.head_pipeline as { status?: unknown } | null | undefined;
  return buildMrObservation({
    iid: item.iid,
    url: item.web_url,
    state: item.state,
    draft: item.draft,
    wip: item.work_in_progress,
    sourceBranch: item.source_branch,
    updatedAt: item.updated_at,
    headSha: item.sha,
    hasConflicts: item.has_conflicts,
    autoMergeEnabled:
      item.auto_merge_enabled === true || item.merge_when_pipeline_succeeds === true,
    mergeStatus: item.merge_status,
    detailedMergeStatus: item.detailed_merge_status,
    pipelineStatus: pipeline?.status,
  });
}

export function isGraphQlSchemaIncompatibility(
  errors: ReadonlyArray<{ message?: unknown }>
): boolean {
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

export function classifyGitLabHttpError(
  status: number,
  headers: Headers,
  mode: 'GraphQL' | 'REST',
  repoPath: string,
  nowMs: number
): Exclude<PrPollQueryOutcome, { kind: 'success' }> | 'fallback-to-rest' {
  if (status === 401) {
    return { kind: 'token-invalid', message: `GitLab ${mode} returned 401 Unauthorized` };
  }
  if (status === 429) {
    return {
      kind: 'rate-limited',
      resetAtMs: parseResetOrRetryAfterMs(headers, nowMs),
      message: `GitLab ${mode} rate limited (429)`,
    };
  }
  if (mode === 'GraphQL' && (status === 404 || status === 405)) {
    return 'fallback-to-rest';
  }
  if (status === 403 || status === 404) {
    return {
      kind: 'repo-not-found-or-forbidden',
      message: `GitLab ${mode} returned ${status} for ${repoPath}`,
    };
  }
  return { kind: 'network-error', message: `GitLab ${mode} HTTP ${status}` };
}
