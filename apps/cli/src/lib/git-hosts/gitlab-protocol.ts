import type {
  GitHostInstanceConfig,
  GitHubCheckRun,
  GitHubMergeableState,
  PrStatus,
  SessionPullRequestCiState,
  SessionPullRequestMergeState,
} from '@lody/shared';
import type {
  PrMergeQueueFailure,
  PrObservation,
  PrPollQueryOutcome,
} from '@/lib/pr-poller/pr-poll-provider';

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
      reason: 'tls-error' | 'not-gitlab';
      error: string;
    }
  | {
      status: 'unreachable';
      reason: 'network-or-http';
      serverVersion?: string;
      error: string;
    };

export type GitLabVersionProbeOutcome =
  | { kind: 'gitlab-version'; serverVersion: string }
  | { kind: 'gitlab-auth-required'; status: 401 | 403 }
  | { kind: 'not-gitlab'; status: number }
  | { kind: 'http-error'; status: number };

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

/**
 * Pure fingerprint classifier for `GET /api/v4/version`.
 * Requires a real GitLab signature (semver JSON on 2xx, or GitLab headers /
 * Grape `401 Unauthorized` / `403 Forbidden` JSON on 401/403) so non-GitLab
 * servers returning HTML login pages or generic auth JSON are never misidentified
 * as GitLab instances needing a PAT.
 */
export function classifyGitLabVersionResponse(input: {
  status: number;
  headers: Headers;
  bodyText: string;
}): GitLabVersionProbeOutcome {
  const { status, headers, bodyText } = input;
  const isHtml = (headers.get('content-type') ?? '').toLowerCase().includes('text/html');

  if (status >= 200 && status < 300) {
    if (isHtml) return { kind: 'not-gitlab', status };
    try {
      const parsed = JSON.parse(bodyText) as { version?: unknown } | null;
      const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
      if (version && GITLAB_VERSION_RE.test(version)) {
        return { kind: 'gitlab-version', serverVersion: version };
      }
    } catch {}
    return { kind: 'not-gitlab', status };
  }

  if (status === 401 || status === 403) {
    if (hasGitLabResponseHeaders(headers)) {
      return { kind: 'gitlab-auth-required', status };
    }
    if (!isHtml && bodyText.trim()) {
      try {
        const parsed = JSON.parse(bodyText) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const record = parsed as Record<string, unknown>;
          if (
            !isNonGitLabErrorEnvelope(record) &&
            typeof record.message === 'string' &&
            GITLAB_API_AUTH_MESSAGE_RE.test(record.message.trim())
          ) {
            return { kind: 'gitlab-auth-required', status };
          }
        }
      } catch {}
    }
    return { kind: 'not-gitlab', status };
  }

  if (status === 404 || status === 405 || status === 410) {
    return { kind: 'not-gitlab', status };
  }
  return { kind: 'http-error', status };
}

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
 * Map GitLab MR state (`opened` | `locked` | `closed` | `merged`) + draft flags to Lody `PrStatus`.
 * `locked` is GitLab's transient state while a merge transaction is committing (`opened -> locked -> merged`).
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
    case 'locked':
      return 'open';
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
      // Auto-canceled redundant pipelines (on new push) and manually canceled runs
      // are not code test failures and must not trigger autonomous `fix_ci` edits.
      return { status: 'completed', conclusion: 'cancelled', compactState: null };
    case 'skipped':
      return { status: 'completed', conclusion: 'skipped', compactState: null };
    case 'running':
    case 'canceling':
      return { status: 'in_progress', conclusion: null, compactState: 'p' };
    case 'pending':
    case 'created':
    case 'preparing':
    case 'waiting_for_resource':
    case 'waiting_for_callback':
    case 'scheduled':
      return { status: 'queued', conclusion: null, compactState: 'p' };
    case 'manual':
      return allowFailure
        ? { status: 'completed', conclusion: 'neutral', compactState: null }
        : { status: 'completed', conclusion: 'action_required', compactState: null };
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

  // Evaluate `detailedMergeStatus` before `hasConflicts`: GitLab's `has_conflicts`
  // (`cannot_be_merged?`) is also true for empty or missing source branches (`commits_status`).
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
      case 'external_status_checks':
      case 'status_checks_must_pass':
      case 'security_policy_violations':
      case 'security_policies_violations':
      case 'security_policy_pipeline_check':
      case 'jira_association_missing':
      case 'jira_association':
      case 'commits_status':
      case 'merge_time':
      case 'locked_paths':
      case 'locked_lfs_files':
      case 'title_regex':
      case 'title_not_matching':
      case 'missing_linked_work_item':
      case 'merge_request_blocked':
      case 'merge_request_blocked_by_other_mrs':
      case 'need_rebase_after_conflict':
        return { mergeable: false, mergeableState: 'blocked', compactState: 'b' };
      case 'draft_status':
        return { mergeable: false, mergeableState: 'draft', compactState: null };
      case 'approvals_syncing':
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

  if (args.hasConflicts === true) {
    return { mergeable: false, mergeableState: 'dirty', compactState: 'd' };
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
  // Prefer relative `Retry-After` first because it is immune to client/server clock skew.
  const retryAfter = headers.get('retry-after');
  if (retryAfter !== null) {
    const n = Number(retryAfter);
    if (Number.isFinite(n) && n >= 0) return nowMs + n * 1000;
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) return dateMs;
  }
  const serverDateRaw = headers.get('date');
  const serverDateMs = serverDateRaw ? Date.parse(serverDateRaw) : NaN;
  const clockSkewMs = Number.isFinite(serverDateMs) ? nowMs - serverDateMs : 0;
  const resetRaw = headers.get('ratelimit-reset');
  if (resetRaw !== null) {
    const n = Number(resetRaw);
    if (Number.isFinite(n) && n > 0) {
      const resetMs = n > 1e12 ? n : n * 1000;
      return resetMs + clockSkewMs;
    }
  }
  const resetTimeRaw = headers.get('ratelimit-resettime');
  if (resetTimeRaw !== null) {
    const dateMs = Date.parse(resetTimeRaw);
    if (Number.isFinite(dateMs)) return dateMs + clockSkewMs;
  }
  return null;
}

export function parseNextPageHeader(headers: Headers, currentPage: number): number | undefined {
  const nextPageRaw = Number(headers.get('x-next-page'));
  return Number.isInteger(nextPageRaw) && nextPageRaw > currentPage ? nextPageRaw : undefined;
}

export function parseGitLabRateLimitHeaders(
  headers: Headers,
  nowMs: number,
  cost = 1
): { cost: number; remaining: number; limit: number; resetAtMs: number | null } | null {
  const remainingRaw = headers.get('ratelimit-remaining');
  const limitRaw = headers.get('ratelimit-limit');
  const remaining = remainingRaw !== null ? Number(remainingRaw) : NaN;
  const limit = limitRaw !== null ? Number(limitRaw) : NaN;
  if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) return null;
  return { cost, remaining, limit, resetAtMs: parseResetOrRetryAfterMs(headers, nowMs) };
}

/** Optional MergeRequest GraphQL fields that can be stripped per-instance on older self-hosted GitLab. */
export const OPTIONAL_GITLAB_GRAPHQL_MR_FIELDS: ReadonlySet<string> = new Set([
  'detailedMergeStatus',
  'autoMergeEnabled',
  'autoMergeStrategy',
  'mergeOngoing',
  'mergeError',
  'sourceProject',
  'mergeRequestEventType',
]);

function buildMrGraphQlFields(omitFields?: ReadonlySet<string>): string {
  const omit = (field: string) => omitFields?.has(field) === true;
  const pipelineFields = [
    'id',
    'sha',
    'ref',
    'status',
    ...(!omit('mergeRequestEventType') ? ['mergeRequestEventType'] : []),
    'createdAt',
  ].join(' ');
  const lines = [
    'iid',
    'webUrl',
    'state',
    'draft',
    'sourceBranch',
    'updatedAt',
    'diffHeadSha',
    'conflicts',
    ...(!omit('autoMergeEnabled') ? ['autoMergeEnabled'] : []),
    ...(!omit('autoMergeStrategy') ? ['autoMergeStrategy'] : []),
    ...(!omit('mergeOngoing') ? ['mergeOngoing'] : []),
    ...(!omit('mergeError') ? ['mergeError'] : []),
    ...(!omit('sourceProject') ? ['sourceProject { fullPath }'] : []),
    'mergeStatus',
    ...(!omit('detailedMergeStatus') ? ['detailedMergeStatus'] : []),
    `headPipeline { ${pipelineFields} }`,
  ];
  return lines.join('\n  ');
}

export function buildGitLabBatchGraphQlQuery(args: {
  statusIids: readonly number[];
  discoveryBranches: readonly string[];
  omitFields?: ReadonlySet<string>;
}): { query: string; variables: Record<string, unknown> } {
  const variableDecls: string[] = ['$fullPath: ID!'];
  const variables: Record<string, unknown> = {};
  const selections: string[] = [];
  const mrFields = buildMrGraphQlFields(args.omitFields);

  if (args.statusIids.length > 0) {
    variableDecls.push('$statusIids: [String!]');
    variables.statusIids = args.statusIids.map(String);
    const statusLimit = Math.min(100, args.statusIids.length);
    selections.push(
      `statusMrs: mergeRequests(iids: $statusIids, first: ${statusLimit}) { nodes { ${mrFields} } }`
    );
  }

  if (args.discoveryBranches.length > 0) {
    // Batch all discovery branches into 3 fixed aliases instead of 3*N aliases so
    // query complexity stays well under GitLab's 250 authenticated complexity ceiling.
    variableDecls.push('$discoveryBranches: [String!]');
    variables.discoveryBranches = [...args.discoveryBranches];
    const openLimit = Math.min(40, args.discoveryBranches.length * 3);
    const terminalLimit = Math.min(20, args.discoveryBranches.length * 2);
    selections.push(
      `dOpen: mergeRequests(sourceBranches: $discoveryBranches, state: opened, first: ${openLimit}, sort: UPDATED_DESC) { nodes { ${mrFields} } }`,
      `dMerged: mergeRequests(sourceBranches: $discoveryBranches, state: merged, first: ${terminalLimit}, sort: UPDATED_DESC) { nodes { ${mrFields} } }`,
      `dClosed: mergeRequests(sourceBranches: $discoveryBranches, state: closed, first: ${terminalLimit}, sort: UPDATED_DESC) { nodes { ${mrFields} } }`
    );
  }

  return {
    query: `query LodyGitLabPoll(${variableDecls.join(', ')}) {
    project(fullPath: $fullPath) {
      id
      fullPath
      ${selections.join('\n      ')}
    }
  }`,
    variables,
  };
}

const MERGED_RESULTS_OR_TRAIN_REF_RE = /^refs\/merge-requests\/\d+\/(merge|train)$/i;
const MERGE_TRAIN_REF_RE = /^refs\/merge-requests\/\d+\/train$/i;

type NormalizedMrFields = {
  iid: unknown;
  url: unknown;
  state: unknown;
  draft: unknown;
  wip?: unknown;
  sourceBranch: unknown;
  sourceProjectFullPath?: unknown;
  updatedAt: unknown;
  headSha: unknown;
  hasConflicts: unknown;
  autoMergeEnabled?: unknown;
  autoMergeStrategy?: unknown;
  mergeOngoing?: unknown;
  mergeError?: unknown;
  mergeStatus: unknown;
  detailedMergeStatus: unknown;
  pipelineStatus: unknown;
  pipelineSha?: unknown;
  pipelineRef?: unknown;
  pipelineEventType?: unknown;
};

function isMergedResultsOrTrainPipeline(eventType: unknown, ref: unknown): boolean {
  if (typeof eventType === 'string') {
    const normalized = eventType.trim().toLowerCase();
    if (normalized === 'merged_result' || normalized === 'merge_train') return true;
  }
  return typeof ref === 'string' && MERGED_RESULTS_OR_TRAIN_REF_RE.test(ref.trim());
}

function isMergeTrainPipeline(eventType: unknown, ref: unknown): boolean {
  if (typeof eventType === 'string' && eventType.trim().toLowerCase() === 'merge_train') {
    return true;
  }
  return typeof ref === 'string' && MERGE_TRAIN_REF_RE.test(ref.trim());
}

function normalizeMergeError(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  return normalized.length > 200 ? normalized.slice(0, 200) : normalized;
}

function buildMrObservation(fields: NormalizedMrFields): PrObservation | null {
  const iid =
    typeof fields.iid === 'string'
      ? Number(fields.iid)
      : typeof fields.iid === 'number'
        ? fields.iid
        : NaN;
  const url = typeof fields.url === 'string' ? fields.url.trim() : '';
  const state = typeof fields.state === 'string' ? fields.state.trim() : '';
  const isLocked = state.toLowerCase() === 'locked';
  const draft = typeof fields.draft === 'boolean' ? fields.draft : false;
  const wip = typeof fields.wip === 'boolean' ? fields.wip : false;
  const headRefName = typeof fields.sourceBranch === 'string' ? fields.sourceBranch : '';
  const updatedAt = typeof fields.updatedAt === 'string' ? fields.updatedAt : '';
  if (!Number.isSafeInteger(iid) || iid <= 0 || !url || !headRefName || !updatedAt) return null;

  const status = mapGitLabMergeRequestStatus(state, draft, wip);
  if (!status) return null;

  const isTerminal = status === 'merged' || status === 'closed';
  const headSha =
    typeof fields.headSha === 'string' && fields.headSha.trim() ? fields.headSha.trim() : undefined;
  const headRepository =
    typeof fields.sourceProjectFullPath === 'string' && fields.sourceProjectFullPath.trim()
      ? fields.sourceProjectFullPath.trim().toLowerCase()
      : undefined;
  const detailedRaw =
    typeof fields.detailedMergeStatus === 'string' ? fields.detailedMergeStatus : null;
  const detailedNormalized = detailedRaw?.trim().toLowerCase() ?? '';

  const rawPipelineStatus =
    typeof fields.pipelineStatus === 'string' ? fields.pipelineStatus.trim() : null;
  const pipelineSha =
    typeof fields.pipelineSha === 'string' && fields.pipelineSha.trim()
      ? fields.pipelineSha.trim()
      : undefined;
  const mergedResultsPipeline = isMergedResultsOrTrainPipeline(
    fields.pipelineEventType,
    fields.pipelineRef
  );
  // Only compare `pipelineSha` against `headSha` for branch/detached/external pipelines:
  // Merged Results and Merge Train pipelines run on a synthetic merge commit SHA.
  const pipelineStale =
    !mergedResultsPipeline &&
    Boolean(headSha && pipelineSha && pipelineSha.toLowerCase() !== headSha.toLowerCase());

  let ciState: SessionPullRequestCiState | null = pipelineStale
    ? null
    : (classifyGitLabCiStatus(rawPipelineStatus)?.compactState ?? null);
  if (!isTerminal && detailedNormalized === 'ci_still_running' && ciState === null) {
    ciState = 'p';
  }

  let mergeState: SessionPullRequestMergeState | null = isTerminal
    ? null
    : classifyGitLabMergeability({
        detailedMergeStatus: detailedRaw,
        mergeStatus: typeof fields.mergeStatus === 'string' ? fields.mergeStatus : null,
        hasConflicts: typeof fields.hasConflicts === 'boolean' ? fields.hasConflicts : null,
        draft: draft || wip,
      }).compactState;

  // A blocking `manual` or `canceled` head pipeline requires human action; do not let
  // it fall into unreported-CI auto-merge when the repo omits "Pipelines must succeed".
  const normalizedPipelineStatus = rawPipelineStatus?.toLowerCase();
  if (
    !isTerminal &&
    !pipelineStale &&
    (normalizedPipelineStatus === 'manual' ||
      normalizedPipelineStatus === 'canceled' ||
      normalizedPipelineStatus === 'cancelled') &&
    (mergeState === 'c' || mergeState === null)
  ) {
    mergeState = 'b';
  }

  const baseCiState = ciState;
  const trainPipeline = isMergeTrainPipeline(fields.pipelineEventType, fields.pipelineRef);
  const mergeError = normalizeMergeError(fields.mergeError);
  let mergeQueueFailure: PrMergeQueueFailure | undefined;
  if (!isTerminal) {
    if (mergeError && /conflict/i.test(mergeError)) {
      mergeState = 'd';
    } else if (
      (!pipelineStale && ciState === 'f' && trainPipeline) ||
      (mergeError !== undefined && mergeState !== 'd' && mergeState !== 'b')
    ) {
      ciState = 'f';
      const commitSha = pipelineSha && trainPipeline ? pipelineSha : undefined;
      mergeQueueFailure = {
        ...(commitSha ? { commitSha } : {}),
        ...(mergeError ? { reason: mergeError } : {}),
      };
    }
  }

  const autoMergeStrategy =
    typeof fields.autoMergeStrategy === 'string'
      ? fields.autoMergeStrategy.trim().toLowerCase()
      : '';
  const isMergeTrainStrategy =
    autoMergeStrategy === 'merge_train' || autoMergeStrategy.includes('merge_train');
  // GitLab keeps `auto_merge_enabled: true` across CI failures, conflicts, and missing
  // approvals in MWPS / `merge_when_checks_pass`. Only treat the MR as actively queued
  // for merge when a merge/train is running or no actionable blocker/failure exists.
  const queuedForMerge =
    status === 'open' &&
    (isLocked ||
      fields.mergeOngoing === true ||
      ((fields.autoMergeEnabled === true ||
        (isMergeTrainStrategy && fields.autoMergeEnabled !== false)) &&
        ciState !== 'f' &&
        mergeState !== 'd' &&
        mergeState !== 'b' &&
        mergeState !== 'h' &&
        !mergeError));

  return {
    number: iid,
    url,
    status,
    headRefName,
    ...(headSha ? { headSha } : {}),
    ...(headRepository ? { headRepository } : {}),
    updatedAt,
    ciState,
    ...(mergeQueueFailure
      ? { mergeQueueFailure, headCiState: trainPipeline ? ('p' as const) : baseCiState }
      : {}),
    ...(queuedForMerge ? { queuedForMerge: true as const } : {}),
    mergeState,
  };
}

export function parseGraphQlMrNode(raw: unknown): PrObservation | null {
  if (!raw || typeof raw !== 'object') return null;
  const node = raw as Record<string, unknown>;
  const pipeline = node.headPipeline as
    | { status?: unknown; sha?: unknown; ref?: unknown; mergeRequestEventType?: unknown }
    | null
    | undefined;
  const sourceProject = node.sourceProject as { fullPath?: unknown } | null | undefined;
  return buildMrObservation({
    iid: node.iid,
    url: node.webUrl,
    state: node.state,
    draft: node.draft,
    sourceBranch: node.sourceBranch,
    sourceProjectFullPath: sourceProject?.fullPath,
    updatedAt: node.updatedAt,
    headSha: node.diffHeadSha,
    hasConflicts: node.conflicts,
    autoMergeEnabled: node.autoMergeEnabled,
    autoMergeStrategy: node.autoMergeStrategy,
    mergeOngoing: node.mergeOngoing,
    mergeError: node.mergeError,
    mergeStatus: node.mergeStatus,
    detailedMergeStatus: node.detailedMergeStatus,
    pipelineStatus: pipeline?.status,
    pipelineSha: pipeline?.sha,
    pipelineRef: pipeline?.ref,
    pipelineEventType: pipeline?.mergeRequestEventType,
  });
}

export function parseRestMrItem(raw: unknown): PrObservation | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const pipeline = item.head_pipeline as
    | { status?: unknown; sha?: unknown; ref?: unknown }
    | null
    | undefined;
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
    mergeError: item.merge_error,
    mergeStatus: item.merge_status,
    detailedMergeStatus: item.detailed_merge_status,
    pipelineStatus: pipeline?.status,
    pipelineSha: pipeline?.sha,
    pipelineRef: pipeline?.ref,
  });
}

export function extractMissingGraphQlOptionalFields(
  errors: ReadonlyArray<{ message?: unknown }>
): string[] {
  const missing = new Set<string>();
  for (const err of errors) {
    const msg = typeof err.message === 'string' ? err.message : '';
    const match = msg.match(/Field '([A-Za-z0-9_]+)' doesn't exist on type/i);
    if (match?.[1] && OPTIONAL_GITLAB_GRAPHQL_MR_FIELDS.has(match[1])) {
      missing.add(match[1]);
    }
  }
  return [...missing];
}

export function isGraphQlComplexityError(errors: ReadonlyArray<{ message?: unknown }>): boolean {
  return errors.some((err) => {
    const msg = typeof err.message === 'string' ? err.message.toLowerCase() : '';
    return msg.includes('exceeds max complexity') || msg.includes('query has complexity');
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

export function parseGitLabProjectGid(gid: unknown): number | null {
  if (typeof gid === 'number' && Number.isSafeInteger(gid) && gid > 0) return gid;
  if (typeof gid !== 'string') return null;
  const match = gid.trim().match(/^(?:gid:\/\/gitlab\/Project\/)?(\d+)$/);
  if (!match?.[1]) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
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
