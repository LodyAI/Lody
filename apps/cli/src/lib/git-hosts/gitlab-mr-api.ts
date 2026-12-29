import {
  formatPullRequestUrl,
  normalizeRepoPathSegments,
  parsePullRequestUrl,
  remoteRepoKey,
  sniffLooksLikeText,
  type GitHostBranchListResult,
  type GitHostDeploymentStatus,
  type GitHostEnvironmentDeployment,
  type GitHostPullRequestListState,
  GitHostMrActionInput,
  GitHostMrActionResult,
  GitHostMrChangesPayload,
  GitHostMrCommitSelection,
  GitHostMrDetailsPayload,
  GitHostMrFileContentPayload,
  GitHostRepositorySummary,
  GitHubCheckRun,
  GitHubCheckRunConclusion,
  GitHubCheckRunsSummary,
  GitHubIssueComment,
  GitHubPullRequestCommit,
  GitHubPullRequestDetails,
  GitHubPullRequestFile,
  GitHubReview,
  GitHubReviewComment,
  GitHubReviewThread,
  GitHubUser,
  type RemotePullRequestSummary,
} from '@lody/shared';
import {
  classifyGitLabCiStatus,
  classifyGitLabMergeability,
  mapGitLabMergeRequestStatus,
  parseNextPageHeader,
  type GitLabInstanceConfig,
} from './gitlab-protocol';
import {
  buildGitLabProjectApiBase,
  GitLabHttpError,
  type GitLabTransport,
} from './gitlab-transport';

const MAX_FILE_PATCH_BYTES = 256 * 1024;
const MAX_CHANGES_TOTAL_BYTES = 1_500_000;
const MAX_RAW_FILE_BYTES = 512 * 1024;
const MAX_PIPELINE_JOB_PAGES = 5;
const DEFAULT_MR_DIFFS_PER_PAGE = 100;
const FALLBACK_MR_DIFFS_PER_PAGE = 20;
const MAX_MR_DIFF_PAGES = 20;
const MAX_MR_COMMIT_PAGES = 5;
const MAX_MR_DEPLOYMENT_PAGES = 2;
const MAX_MR_ENVIRONMENTS = 5;
const DRAFT_PREFIX_RE = /^(?:draft:\s*|wip:\s*|\[draft\]\s*|\(draft\)\s*|\[wip\]\s*)+/i;
const GITLAB_INTERNAL_JOB_URL_RE = /\/-\/jobs\/\d+(?:[/?#]|$)/i;
const DEPLOYMENT_STATUSES: ReadonlySet<GitHostDeploymentStatus> = new Set([
  'created',
  'running',
  'success',
  'failed',
  'canceled',
  'skipped',
  'blocked',
]);

type ApiAuth = {
  instance: GitLabInstanceConfig;
  token: string;
  viewerUserId?: string | null;
  signal?: AbortSignal;
};

function mapGitLabUser(raw: unknown): GitHubUser | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const login = typeof u.username === 'string' ? u.username.trim() : '';
  if (!login) return null;
  const id = typeof u.id === 'number' ? u.id : Number(u.id ?? 0) || 0;
  return {
    login,
    id,
    avatarUrl: typeof u.avatar_url === 'string' ? u.avatar_url : '',
    htmlUrl: typeof u.web_url === 'string' ? u.web_url : '',
  };
}

function mapJobToCheckRun(raw: unknown): GitHubCheckRun | null {
  if (!raw || typeof raw !== 'object') return null;
  const j = raw as Record<string, unknown>;
  const id = typeof j.id === 'number' ? j.id : Number(j.id);
  const name = typeof j.name === 'string' ? j.name : '';
  if (!Number.isFinite(id) || !name) return null;
  const rawStatus = typeof j.status === 'string' ? j.status : '';
  const allowFailure = j.allow_failure === true;
  const classified = classifyGitLabCiStatus(rawStatus, allowFailure) ?? {
    status: 'completed' as const,
    conclusion: 'neutral' as const,
  };
  const downstream =
    j.downstream_pipeline && typeof j.downstream_pipeline === 'object'
      ? (j.downstream_pipeline as Record<string, unknown>)
      : null;
  const htmlUrl =
    (typeof j.web_url === 'string' && j.web_url) ||
    (typeof downstream?.web_url === 'string' && downstream.web_url) ||
    null;
  return {
    id,
    name,
    status: classified.status,
    conclusion: classified.conclusion,
    htmlUrl,
    startedAt: typeof j.started_at === 'string' ? j.started_at : null,
    completedAt: typeof j.finished_at === 'string' ? j.finished_at : null,
    appName: typeof j.stage === 'string' && j.stage.trim() ? j.stage.trim() : null,
  };
}

function mapCommitStatusToCheckRun(raw: unknown): GitHubCheckRun | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Record<string, unknown>;
  // `/repository/commits/:sha/statuses` includes internal GitLab CI jobs from every
  // pipeline on that SHA (including unrelated branch pipelines). Keep only external
  // CI statuses here; native MR head-pipeline jobs come from `/pipelines/:id/jobs`.
  if (typeof s.target_url === 'string' && GITLAB_INTERNAL_JOB_URL_RE.test(s.target_url)) {
    return null;
  }
  const id = typeof s.id === 'number' ? s.id : Number(s.id);
  const name = typeof s.name === 'string' ? s.name : '';
  if (!Number.isFinite(id) || !name) return null;
  const rawStatus = typeof s.status === 'string' ? s.status : '';
  const allowFailure = s.allow_failure === true;
  const classified = classifyGitLabCiStatus(rawStatus, allowFailure) ?? {
    status: 'completed' as const,
    conclusion: 'neutral' as const,
  };
  return {
    id,
    name,
    status: classified.status,
    conclusion: classified.conclusion,
    htmlUrl: typeof s.target_url === 'string' && s.target_url ? s.target_url : null,
    startedAt: typeof s.started_at === 'string' ? s.started_at : null,
    completedAt: typeof s.finished_at === 'string' ? s.finished_at : null,
    appName:
      typeof s.description === 'string' && s.description.trim() ? s.description.trim() : null,
  };
}

function resolvePositiveProjectId(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return raw;
  return null;
}

function resolveSourceProjectApiBase(
  instance: Pick<GitLabInstanceConfig, 'baseUrl'>,
  defaultBase: string,
  rawSourceProjectId: unknown,
  rawTargetProjectId?: unknown
): string | null {
  // Explicit `null` means the source fork project was deleted.
  if (rawSourceProjectId === null) return null;
  const sourceId = resolvePositiveProjectId(rawSourceProjectId);
  if (sourceId === null) return defaultBase;
  const targetId = resolvePositiveProjectId(rawTargetProjectId);
  if (targetId !== null && sourceId === targetId) return defaultBase;
  return `${instance.baseUrl}/api/v4/projects/${sourceId}`;
}

async function optionalRestJson<T>(
  transport: GitLabTransport,
  auth: ApiAuth,
  url: string,
  fallback: T
): Promise<{ data: T; headers: Headers; status: number }> {
  try {
    return await transport.restJson<T>(auth, url);
  } catch (error) {
    if (auth.signal?.aborted) throw error;
    if (error instanceof GitLabHttpError && error.status === 401) throw error;
    return { data: fallback, headers: new Headers(), status: 200 };
  }
}

async function fetchPaginatedRestArray(
  transport: GitLabTransport,
  auth: ApiAuth,
  endpointBase: string,
  options: { perPage: number; maxPages: number; optional?: boolean }
): Promise<{ items: unknown[]; truncated: boolean }> {
  const items: unknown[] = [];
  let page: number | undefined = 1;
  let truncated = false;
  const separator = endpointBase.includes('?') ? '&' : '?';
  for (let fetched = 0; page !== undefined; fetched += 1) {
    if (fetched >= options.maxPages) {
      truncated = true;
      break;
    }
    const url =
      page === 1
        ? `${endpointBase}${separator}per_page=${options.perPage}`
        : `${endpointBase}${separator}per_page=${options.perPage}&page=${page}`;
    const res = options.optional
      ? await optionalRestJson<unknown[]>(transport, auth, url, [])
      : await transport.restJson<unknown[]>(auth, url);
    if (!Array.isArray(res.data) || res.data.length === 0) break;
    items.push(...res.data);
    page = parseNextPageHeader(res.headers, page);
  }
  return { items, truncated };
}

async function fetchGitLabDiffsWithSmallPageFallback(
  transport: GitLabTransport,
  auth: ApiAuth,
  endpointBase: string
): Promise<{ items: unknown[]; truncated: boolean }> {
  try {
    return await fetchPaginatedRestArray(transport, auth, endpointBase, {
      perPage: DEFAULT_MR_DIFFS_PER_PAGE,
      maxPages: MAX_MR_DIFF_PAGES,
    });
  } catch (error) {
    if (!(error instanceof GitLabHttpError) || error.status !== 500) {
      throw error;
    }
    // Some GitLab/Gitaly instances 500 on large `per_page=100` diff batches while
    // serving the full diff cleanly with GitLab's default `per_page=20` pagination.
    return await fetchPaginatedRestArray(transport, auth, endpointBase, {
      perPage: FALLBACK_MR_DIFFS_PER_PAGE,
      maxPages: MAX_MR_DIFF_PAGES,
    });
  }
}

function summarizeCheckRuns(
  runs: GitHubCheckRun[],
  fallbackPipelineStatus?: string | null
): GitHubCheckRunsSummary {
  if (runs.length === 0) {
    const classified = classifyGitLabCiStatus(fallbackPipelineStatus);
    if (!classified || classified.conclusion === 'skipped') {
      return { status: 'none', conclusion: null, total: 0, runs: [] };
    }
    return { status: classified.status, conclusion: classified.conclusion, total: 0, runs: [] };
  }
  const hasInProgress = runs.some((r) => r.status === 'in_progress');
  const hasQueued = runs.some((r) => r.status === 'queued');
  let status: GitHubCheckRunsSummary['status'] = hasInProgress
    ? 'in_progress'
    : hasQueued
      ? 'queued'
      : 'completed';
  const decisive = runs.filter(
    (r) => r.conclusion !== 'skipped' && r.conclusion !== 'neutral' && r.conclusion !== 'cancelled'
  );
  const pool = decisive.length > 0 ? decisive : runs;
  const hasFailure = pool.some((r) => r.conclusion === 'failure' || r.conclusion === 'timed_out');
  const hasActionRequired = pool.some((r) => r.conclusion === 'action_required');
  const hasCancelled = pool.some((r) => r.conclusion === 'cancelled');
  let conclusion: GitHubCheckRunConclusion =
    status !== 'completed'
      ? null
      : hasFailure
        ? 'failure'
        : hasActionRequired
          ? 'action_required'
          : hasCancelled
            ? 'cancelled'
            : 'success';

  // Reconcile against authoritative pipeline status so truncated job pages or
  // failing child/downstream pipelines never falsely summarize as `success`.
  const pipelineClass = classifyGitLabCiStatus(fallbackPipelineStatus);
  if (pipelineClass) {
    if (
      status === 'completed' &&
      (pipelineClass.status === 'in_progress' || pipelineClass.status === 'queued')
    ) {
      status = pipelineClass.status;
      conclusion = null;
    } else if (
      status === 'completed' &&
      conclusion === 'success' &&
      (pipelineClass.conclusion === 'failure' || pipelineClass.conclusion === 'action_required')
    ) {
      conclusion = pipelineClass.conclusion;
    }
  }
  return { status, conclusion, total: runs.length, runs };
}

function countDiffPatchStats(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) additions += 1;
    else if (line.startsWith('-')) deletions += 1;
  }
  return { additions, deletions };
}

function mapGitLabDiffFile(raw: unknown): GitHubPullRequestFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const f = raw as Record<string, unknown>;
  const newPath = typeof f.new_path === 'string' ? f.new_path : '';
  const oldPath = typeof f.old_path === 'string' ? f.old_path : '';
  const path = newPath || oldPath;
  if (!path) return null;
  const status: GitHubPullRequestFile['status'] =
    f.new_file === true
      ? 'added'
      : f.deleted_file === true
        ? 'removed'
        : f.renamed_file === true
          ? 'renamed'
          : 'modified';
  const rawDiff = typeof f.diff === 'string' ? f.diff : null;
  const patch =
    rawDiff !== null && Buffer.byteLength(rawDiff, 'utf8') <= MAX_FILE_PATCH_BYTES ? rawDiff : null;
  const stats = rawDiff ? countDiffPatchStats(rawDiff) : { additions: 0, deletions: 0 };
  return {
    path,
    previousPath: status === 'renamed' && oldPath && oldPath !== newPath ? oldPath : null,
    status,
    additions: stats.additions,
    deletions: stats.deletions,
    changes: stats.additions + stats.deletions,
    sha: null,
    blobUrl: null,
    rawUrl: null,
    patch,
  };
}

function parseDiscussions(
  discussions: unknown[],
  mrUrl: string
): { issueComments: GitHubIssueComment[]; reviewThreads: GitHubReviewThread[] } {
  const issueComments: GitHubIssueComment[] = [];
  const reviewThreads: GitHubReviewThread[] = [];

  for (const rawDiscussion of discussions) {
    if (!rawDiscussion || typeof rawDiscussion !== 'object') continue;
    const disc = rawDiscussion as Record<string, unknown>;
    const discussionId = typeof disc.id === 'string' ? disc.id : String(disc.id ?? '');
    const rawNotes = Array.isArray(disc.notes) ? disc.notes : [];
    const notes = rawNotes.filter((n): n is Record<string, unknown> => {
      if (!n || typeof n !== 'object') return false;
      const rec = n as Record<string, unknown>;
      return rec.system !== true && typeof rec.body === 'string';
    });
    if (notes.length === 0) continue;

    const first = notes[0]!;
    const position =
      first.position && typeof first.position === 'object'
        ? (first.position as Record<string, unknown>)
        : null;

    if (
      position &&
      (typeof position.new_path === 'string' || typeof position.old_path === 'string')
    ) {
      const filePath =
        (typeof position.new_path === 'string' && position.new_path) ||
        (typeof position.old_path === 'string' && position.old_path) ||
        '';
      const newLine = typeof position.new_line === 'number' ? position.new_line : null;
      const oldLine = typeof position.old_line === 'number' ? position.old_line : null;
      const side: 'LEFT' | 'RIGHT' = newLine !== null ? 'RIGHT' : 'LEFT';
      const line = newLine ?? oldLine ?? 1;
      const firstId = typeof first.id === 'number' ? first.id : Number(first.id ?? 0) || 0;
      const resolvable = notes.some((n) => n.resolvable === true);
      const resolved =
        resolvable && notes.every((n) => n.resolvable !== true || n.resolved === true);

      const subjectType: 'file' | 'line' = newLine === null && oldLine === null ? 'file' : 'line';
      const comments: GitHubReviewComment[] = notes.map((note, idx) => {
        const noteId = typeof note.id === 'number' ? note.id : Number(note.id ?? 0) || idx + 1;
        return {
          id: noteId,
          nodeId: discussionId || String(noteId),
          pullRequestReviewId: null,
          path: filePath,
          diffHunk: '',
          body: String(note.body ?? ''),
          user: mapGitLabUser(note.author),
          authorAssociation: 'NONE',
          createdAt: typeof note.created_at === 'string' ? note.created_at : '',
          updatedAt: typeof note.updated_at === 'string' ? note.updated_at : '',
          htmlUrl: `${mrUrl}#note_${noteId}`,
          ...(idx > 0 ? { inReplyToId: firstId } : {}),
          commitId: typeof position.head_sha === 'string' ? position.head_sha : '',
          originalCommitId: typeof position.base_sha === 'string' ? position.base_sha : '',
          line: newLine ?? oldLine,
          originalLine: oldLine,
          side,
          startLine: null,
          originalStartLine: null,
          startSide: null,
          subjectType,
        };
      });

      reviewThreads.push({
        id: firstId,
        discussionId: discussionId || undefined,
        resolvable,
        resolved,
        anchor: { path: filePath, line, side },
        comments,
        outdated: false,
        diffHunk: '',
        subjectType,
      });
      continue;
    }

    for (const note of notes) {
      const noteId = typeof note.id === 'number' ? note.id : Number(note.id ?? 0) || 0;
      issueComments.push({
        id: noteId,
        nodeId: discussionId || String(noteId),
        body: String(note.body ?? ''),
        user: mapGitLabUser(note.author),
        authorAssociation: 'NONE',
        createdAt: typeof note.created_at === 'string' ? note.created_at : '',
        updatedAt: typeof note.updated_at === 'string' ? note.updated_at : '',
        htmlUrl: `${mrUrl}#note_${noteId}`,
        issueUrl: mrUrl,
      });
    }
  }

  return { issueComments, reviewThreads };
}

function normalizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeDeploymentStatus(raw: unknown): GitHostDeploymentStatus | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase() as GitHostDeploymentStatus;
  return DEPLOYMENT_STATUSES.has(normalized) ? normalized : null;
}

type MrDeploymentCandidate = {
  envId: number;
  name: string;
  url: string | null;
  status: GitHostDeploymentStatus | null;
  updatedAt: string | null;
};

type MrDeploymentMatcher = {
  headPipelineId: string | null;
  headPipelineJobIds: ReadonlySet<number>;
  matchingShas: ReadonlySet<string>;
  matchingRefs: ReadonlySet<string>;
};

function extractMrDeploymentCandidates(
  deployments: readonly unknown[],
  matcher: MrDeploymentMatcher
): MrDeploymentCandidate[] {
  const candidates: MrDeploymentCandidate[] = [];
  const seenEnvIds = new Set<number>();

  for (const raw of deployments) {
    if (candidates.length >= MAX_MR_ENVIRONMENTS) break;
    if (!raw || typeof raw !== 'object') continue;
    const d = raw as Record<string, unknown>;
    const env =
      d.environment && typeof d.environment === 'object'
        ? (d.environment as Record<string, unknown>)
        : null;
    if (!env) continue;
    const envId = resolvePositiveProjectId(env.id);
    const name = typeof env.name === 'string' ? env.name.trim() : '';
    if (envId === null || !name || seenEnvIds.has(envId)) continue;

    const status = normalizeDeploymentStatus(d.status);
    if (status === 'canceled' || status === 'skipped') continue;

    const deployable =
      d.deployable && typeof d.deployable === 'object'
        ? (d.deployable as Record<string, unknown>)
        : null;
    const deployableId =
      typeof deployable?.id === 'number' ? deployable.id : Number(deployable?.id);
    const deployablePipeline =
      deployable?.pipeline && typeof deployable.pipeline === 'object'
        ? (deployable.pipeline as Record<string, unknown>)
        : null;
    const deployablePipelineId =
      typeof deployablePipeline?.id === 'number' || typeof deployablePipeline?.id === 'string'
        ? String(deployablePipeline.id)
        : null;

    const sha = typeof d.sha === 'string' ? d.sha : '';
    const ref = typeof d.ref === 'string' ? d.ref : '';

    const matches =
      (matcher.headPipelineId !== null && deployablePipelineId === matcher.headPipelineId) ||
      (Number.isFinite(deployableId) && matcher.headPipelineJobIds.has(deployableId)) ||
      (sha !== '' && matcher.matchingShas.has(sha)) ||
      (ref !== '' && matcher.matchingRefs.has(ref));
    if (!matches) continue;

    seenEnvIds.add(envId);
    candidates.push({
      envId,
      name,
      url: normalizeHttpUrl(env.external_url),
      status,
      updatedAt:
        (typeof d.updated_at === 'string' && d.updated_at) ||
        (typeof d.created_at === 'string' && d.created_at) ||
        null,
    });
  }

  return candidates;
}

async function resolveGitLabMrEnvironments(
  transport: GitLabTransport,
  auth: ApiAuth,
  deploymentsBase: string,
  candidates: readonly MrDeploymentCandidate[]
): Promise<GitHostEnvironmentDeployment[]> {
  if (candidates.length === 0) return [];
  const resolved = await Promise.all(
    candidates.map(async (candidate): Promise<GitHostEnvironmentDeployment | null> => {
      const envRes = await optionalRestJson<Record<string, unknown> | null>(
        transport,
        auth,
        `${deploymentsBase}/environments/${candidate.envId}`,
        null
      );
      const envDetail =
        envRes.data && !Array.isArray(envRes.data) && typeof envRes.data === 'object'
          ? envRes.data
          : null;
      if (typeof envDetail?.state === 'string' && envDetail.state.toLowerCase() === 'stopped') {
        return null;
      }
      const url = normalizeHttpUrl(envDetail?.external_url) ?? candidate.url;
      if (!url) return null;
      const name =
        typeof envDetail?.name === 'string' && envDetail.name.trim()
          ? envDetail.name.trim()
          : candidate.name;
      return {
        id: candidate.envId,
        name,
        url,
        status: candidate.status,
        updatedAt: candidate.updatedAt,
      };
    })
  );
  return resolved.filter((item): item is GitHostEnvironmentDeployment => item !== null);
}

export async function fetchGitLabMrDetails(
  transport: GitLabTransport,
  args: ApiAuth & { repoPath: string; mrNumber: number }
): Promise<GitHostMrDetailsPayload> {
  const base = transport.resolveProjectApiBase(args.instance, args.repoPath);
  const mrBase = `${base}/merge_requests/${args.mrNumber}`;

  const [mrRes, discussionsRes, approvalsRes, commitsRes] = await Promise.all([
    transport.restJson<Record<string, unknown>>(args, mrBase),
    optionalRestJson<unknown[]>(transport, args, `${mrBase}/discussions?per_page=100`, []),
    optionalRestJson<Record<string, unknown> | null>(transport, args, `${mrBase}/approvals`, null),
    optionalRestJson<unknown[]>(transport, args, `${mrBase}/commits?per_page=1`, []),
  ]);

  const mr = mrRes.data ?? {};
  const rawState = typeof mr.state === 'string' ? mr.state.toLowerCase() : 'opened';
  const merged = rawState === 'merged';
  const draft = mr.draft === true || mr.work_in_progress === true;
  const mrUrl =
    typeof mr.web_url === 'string' && mr.web_url
      ? mr.web_url
      : `${args.instance.baseUrl}/${args.repoPath}/-/merge_requests/${args.mrNumber}`;
  const diffRefs =
    mr.diff_refs && typeof mr.diff_refs === 'object'
      ? (mr.diff_refs as Record<string, unknown>)
      : null;
  const headPipeline =
    mr.head_pipeline && typeof mr.head_pipeline === 'object'
      ? (mr.head_pipeline as Record<string, unknown>)
      : null;
  const headPipelineId =
    typeof headPipeline?.id === 'number' || typeof headPipeline?.id === 'string'
      ? String(headPipeline.id)
      : null;

  const headRef = typeof mr.source_branch === 'string' ? mr.source_branch : '';
  const targetRef = typeof mr.target_branch === 'string' ? mr.target_branch : '';
  const commitSha =
    (typeof diffRefs?.head_sha === 'string' && diffRefs.head_sha) ||
    (typeof mr.sha === 'string' && mr.sha) ||
    '';
  const headPipelineProjectId = resolvePositiveProjectId(headPipeline?.project_id);
  const targetProjectId = resolvePositiveProjectId(mr.target_project_id);
  const deploymentsBase =
    headPipelineProjectId !== null &&
    targetProjectId !== null &&
    headPipelineProjectId !== targetProjectId
      ? `${args.instance.baseUrl}/api/v4/projects/${headPipelineProjectId}`
      : base;

  const matchingShas = new Set<string>();
  if (commitSha) matchingShas.add(commitSha);
  if (typeof headPipeline?.sha === 'string' && headPipeline.sha) {
    matchingShas.add(headPipeline.sha);
  }
  if (merged) {
    if (typeof mr.merge_commit_sha === 'string' && mr.merge_commit_sha) {
      matchingShas.add(mr.merge_commit_sha);
    }
    if (typeof mr.squash_commit_sha === 'string' && mr.squash_commit_sha) {
      matchingShas.add(mr.squash_commit_sha);
    }
  }
  const mrIid = typeof mr.iid === 'number' ? mr.iid : args.mrNumber;
  const matchingRefs = new Set<string>([
    `refs/merge-requests/${mrIid}/head`,
    `refs/merge-requests/${mrIid}/merge`,
    `refs/merge-requests/${mrIid}/train`,
  ]);
  if (!merged && headRef && headRef !== targetRef) {
    matchingRefs.add(headRef);
  }

  const [{ checkRuns, headPipelineJobIds }, branchExists, deploymentsPage1Res] = await Promise.all([
    (async (): Promise<{
      checkRuns: GitHubCheckRunsSummary;
      headPipelineJobIds: ReadonlySet<number>;
    }> => {
      const fallbackStatus = typeof headPipeline?.status === 'string' ? headPipeline.status : null;
      const [jobsAndBridges, externalStatusesRes] = await Promise.all([
        (async (): Promise<GitHubCheckRun[]> => {
          if (!headPipelineId) return [];
          const [jobsRes, bridgesRes] = await Promise.all([
            fetchPaginatedRestArray(
              transport,
              args,
              `${base}/pipelines/${encodeURIComponent(headPipelineId)}/jobs`,
              {
                perPage: DEFAULT_MR_DIFFS_PER_PAGE,
                maxPages: MAX_PIPELINE_JOB_PAGES,
                optional: true,
              }
            ),
            optionalRestJson<unknown[]>(
              transport,
              args,
              `${base}/pipelines/${encodeURIComponent(headPipelineId)}/bridges?per_page=50`,
              []
            ),
          ]);
          return [...jobsRes.items, ...(Array.isArray(bridgesRes.data) ? bridgesRes.data : [])]
            .map(mapJobToCheckRun)
            .filter((r): r is GitHubCheckRun => r !== null);
        })(),
        commitSha
          ? optionalRestJson<unknown[]>(
              transport,
              args,
              `${base}/repository/commits/${encodeURIComponent(commitSha)}/statuses?per_page=100`,
              []
            )
          : Promise.resolve({ data: [] as unknown[], headers: new Headers(), status: 200 }),
      ]);
      const headPipelineJobIds = new Set(jobsAndBridges.map((r) => r.id));
      const seenIds = new Set(headPipelineJobIds);
      const seenNames = new Set(jobsAndBridges.map((r) => r.name.toLowerCase()));
      const externalRuns = (Array.isArray(externalStatusesRes.data) ? externalStatusesRes.data : [])
        .map(mapCommitStatusToCheckRun)
        .filter((r): r is GitHubCheckRun => {
          if (!r) return false;
          if (seenIds.has(r.id) || seenNames.has(r.name.toLowerCase())) return false;
          seenIds.add(r.id);
          seenNames.add(r.name.toLowerCase());
          return true;
        });
      return {
        checkRuns: summarizeCheckRuns([...jobsAndBridges, ...externalRuns], fallbackStatus),
        headPipelineJobIds,
      };
    })(),
    (async (): Promise<boolean | null> => {
      if (!merged || !headRef) return null;
      const sourceBase = resolveSourceProjectApiBase(
        args.instance,
        base,
        mr.source_project_id,
        mr.target_project_id
      );
      if (!sourceBase) return false;
      try {
        const res = await transport.restRaw(
          args,
          `${sourceBase}/repository/branches/${encodeURIComponent(headRef)}`
        );
        if (res.status === 200) return true;
        if (res.status === 404) return false;
        return null;
      } catch {
        return null;
      }
    })(),
    optionalRestJson<unknown[]>(
      transport,
      args,
      `${deploymentsBase}/deployments?order_by=id&sort=desc&per_page=${DEFAULT_MR_DIFFS_PER_PAGE}`,
      []
    ),
  ]);

  const deploymentMatcher: MrDeploymentMatcher = {
    headPipelineId,
    headPipelineJobIds,
    matchingShas,
    matchingRefs,
  };
  let deploymentCandidates = extractMrDeploymentCandidates(
    Array.isArray(deploymentsPage1Res.data) ? deploymentsPage1Res.data : [],
    deploymentMatcher
  );
  if (deploymentCandidates.length === 0 && MAX_MR_DEPLOYMENT_PAGES > 1) {
    let nextPage = parseNextPageHeader(deploymentsPage1Res.headers, 1);
    for (
      let fetched = 1;
      nextPage !== undefined && fetched < MAX_MR_DEPLOYMENT_PAGES;
      fetched += 1
    ) {
      const nextRes = await optionalRestJson<unknown[]>(
        transport,
        args,
        `${deploymentsBase}/deployments?order_by=id&sort=desc&per_page=${DEFAULT_MR_DIFFS_PER_PAGE}&page=${nextPage}`,
        []
      );
      if (!Array.isArray(nextRes.data) || nextRes.data.length === 0) break;
      deploymentCandidates = extractMrDeploymentCandidates(nextRes.data, deploymentMatcher);
      if (deploymentCandidates.length > 0) break;
      nextPage = parseNextPageHeader(nextRes.headers, nextPage);
    }
  }
  const environments = await resolveGitLabMrEnvironments(
    transport,
    args,
    deploymentsBase,
    deploymentCandidates
  );

  const { mergeable, mergeableState } =
    rawState === 'merged' || rawState === 'closed'
      ? { mergeable: null, mergeableState: 'unknown' as const }
      : classifyGitLabMergeability({
          draft,
          hasConflicts: mr.has_conflicts === true,
          detailedMergeStatus:
            typeof mr.detailed_merge_status === 'string' ? mr.detailed_merge_status : null,
          mergeStatus: typeof mr.merge_status === 'string' ? mr.merge_status : null,
        });

  const totalCommitsHeader = Number(commitsRes.headers.get('x-total'));
  const commitsCount =
    Number.isFinite(totalCommitsHeader) && totalCommitsHeader >= 0
      ? totalCommitsHeader
      : Array.isArray(commitsRes.data)
        ? commitsRes.data.length
        : 0;

  const changedFilesCount =
    typeof mr.changes_count === 'string'
      ? Number.parseInt(mr.changes_count, 10) || 0
      : typeof mr.changes_count === 'number'
        ? mr.changes_count
        : 0;

  const pullRequest: GitHubPullRequestDetails = {
    number: typeof mr.iid === 'number' ? mr.iid : args.mrNumber,
    nodeId: String(mr.id ?? args.mrNumber),
    title: typeof mr.title === 'string' ? mr.title : `!${args.mrNumber}`,
    body: typeof mr.description === 'string' ? mr.description : '',
    state: rawState === 'opened' || rawState === 'locked' ? 'open' : 'closed',
    merged,
    draft,
    htmlUrl: mrUrl,
    baseRef: typeof mr.target_branch === 'string' ? mr.target_branch : '',
    baseSha: typeof diffRefs?.base_sha === 'string' ? diffRefs.base_sha : undefined,
    headRef,
    headSha:
      (typeof diffRefs?.head_sha === 'string' && diffRefs.head_sha) ||
      (typeof mr.sha === 'string' && mr.sha) ||
      '',
    user: mapGitLabUser(mr.author),
    createdAt: typeof mr.created_at === 'string' ? mr.created_at : '',
    updatedAt: typeof mr.updated_at === 'string' ? mr.updated_at : '',
    mergedAt: typeof mr.merged_at === 'string' ? mr.merged_at : null,
    closedAt: typeof mr.closed_at === 'string' ? mr.closed_at : null,
    additions: 0,
    deletions: 0,
    changedFiles: changedFilesCount,
    commits: commitsCount,
    mergeable,
    mergeableState,
  };

  const { issueComments, reviewThreads } = parseDiscussions(
    Array.isArray(discussionsRes.data) ? discussionsRes.data : [],
    mrUrl
  );

  const approvalsData = approvalsRes.data;
  const approvedByRaw = Array.isArray(approvalsData?.approved_by) ? approvalsData.approved_by : [];
  const reviews: GitHubReview[] = [];
  let approvedByViewer = false;
  for (let i = 0; i < approvedByRaw.length; i += 1) {
    const entry = approvedByRaw[i] as { user?: unknown } | null;
    const user = mapGitLabUser(entry?.user ?? entry);
    if (!user) continue;
    if (args.viewerUserId && String(user.id) === String(args.viewerUserId)) {
      approvedByViewer = true;
    }
    reviews.push({
      id: user.id || i + 1,
      nodeId: `approval-${user.id || i + 1}`,
      body: '',
      state: 'approved',
      user,
      authorAssociation: 'NONE',
      commitId: pullRequest.headSha || null,
      submittedAt: pullRequest.updatedAt || null,
      htmlUrl: mrUrl,
    });
  }

  return {
    pullRequest,
    reviewThreads,
    reviews,
    issueComments,
    checkRuns,
    ...(environments.length > 0 ? { environments } : {}),
    approvedByViewer,
    approvalsCount: reviews.length,
    mergeMethods: ['merge', 'squash', 'rebase'],
    ...(branchExists !== null ? { branchExists } : {}),
  };
}

export async function fetchGitLabMrChanges(
  transport: GitLabTransport,
  args: ApiAuth & {
    repoPath: string;
    mrNumber: number;
    selection?: GitHostMrCommitSelection;
  }
): Promise<GitHostMrChangesPayload> {
  const base = transport.resolveProjectApiBase(args.instance, args.repoPath);
  const mrBase = `${base}/merge_requests/${args.mrNumber}`;

  const [mrRes, commitsRes] = await Promise.all([
    transport.restJson<Record<string, unknown>>(args, mrBase),
    fetchPaginatedRestArray(transport, args, `${mrBase}/commits`, {
      perPage: DEFAULT_MR_DIFFS_PER_PAGE,
      maxPages: MAX_MR_COMMIT_PAGES,
      optional: true,
    }),
  ]);

  const mr = mrRes.data ?? {};
  const diffRefs =
    mr.diff_refs && typeof mr.diff_refs === 'object'
      ? (mr.diff_refs as Record<string, unknown>)
      : null;

  // GitLab returns commits newest-first; PrChangesView expects chronological order (oldest-first).
  const rawCommits = [...commitsRes.items].reverse();
  const commits: GitHubPullRequestCommit[] = rawCommits
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
    .map((c) => {
      const parents = Array.isArray(c.parent_ids) ? c.parent_ids : [];
      return {
        sha: typeof c.id === 'string' ? c.id : '',
        message:
          (typeof c.message === 'string' && c.message) ||
          (typeof c.title === 'string' && c.title) ||
          '',
        authorLogin:
          (typeof c.author_name === 'string' && c.author_name) ||
          (typeof c.committer_name === 'string' && c.committer_name) ||
          null,
        authoredAt:
          (typeof c.authored_date === 'string' && c.authored_date) ||
          (typeof c.created_at === 'string' && c.created_at) ||
          null,
        htmlUrl: typeof c.web_url === 'string' ? c.web_url : null,
        parentSha: typeof parents[0] === 'string' ? parents[0] : null,
      };
    })
    .filter((c) => Boolean(c.sha));

  const selection = args.selection ?? { type: 'all' as const };
  let rawDiffs: unknown[] = [];
  let truncated = false;
  let mergeBaseSha: string | null =
    (typeof diffRefs?.base_sha === 'string' && diffRefs.base_sha) ||
    (typeof diffRefs?.start_sha === 'string' && diffRefs.start_sha) ||
    null;
  let headSha: string | null =
    (typeof diffRefs?.head_sha === 'string' && diffRefs.head_sha) ||
    (typeof mr.sha === 'string' && mr.sha) ||
    null;

  if (selection.type === 'commit') {
    const selectedCommit = commits.find((c) => c.sha === selection.sha);
    const diffRes = await fetchGitLabDiffsWithSmallPageFallback(
      transport,
      args,
      `${base}/repository/commits/${encodeURIComponent(selection.sha)}/diff`
    );
    rawDiffs = diffRes.items;
    if (diffRes.truncated) truncated = true;
    mergeBaseSha = selectedCommit?.parentSha ?? mergeBaseSha;
    headSha = selection.sha;
  } else if (selection.type === 'range') {
    const startCommit = commits.find((c) => c.sha === selection.startSha);
    const fromRef = startCommit?.parentSha ?? selection.startSha;
    const compareRes = await transport.restJson<{ diffs?: unknown[] }>(
      args,
      `${base}/repository/compare?from=${encodeURIComponent(fromRef)}&to=${encodeURIComponent(selection.endSha)}`
    );
    rawDiffs = Array.isArray(compareRes.data?.diffs) ? compareRes.data.diffs : [];
    mergeBaseSha = fromRef;
    headSha = selection.endSha;
  } else {
    try {
      const diffsRes = await fetchGitLabDiffsWithSmallPageFallback(
        transport,
        args,
        `${mrBase}/diffs`
      );
      rawDiffs = diffsRes.items;
      if (diffsRes.truncated) truncated = true;
    } catch (error) {
      // Older GitLab (< 15.7) uses `/changes` instead of `/diffs`; never mask auth/rate-limit errors.
      if (!(error instanceof GitLabHttpError) || (error.status !== 404 && error.status !== 405)) {
        throw error;
      }
      const changesRes = await transport.restJson<{ changes?: unknown[] }>(
        args,
        `${mrBase}/changes`
      );
      rawDiffs = Array.isArray(changesRes.data?.changes) ? changesRes.data.changes : [];
    }
  }

  const files: GitHubPullRequestFile[] = [];
  let totalBytes = 0;
  for (const rawFile of rawDiffs) {
    const mapped = mapGitLabDiffFile(rawFile);
    if (!mapped) continue;
    const patchBytes = mapped.patch ? Buffer.byteLength(mapped.patch, 'utf8') : 0;
    if (totalBytes + patchBytes > MAX_CHANGES_TOTAL_BYTES) {
      files.push({ ...mapped, patch: null });
      truncated = true;
    } else {
      totalBytes += patchBytes;
      files.push(mapped);
    }
  }

  return { commits, files, mergeBaseSha, headSha, ...(truncated ? { truncated: true } : {}) };
}

async function fetchRawFileAtSha(
  transport: GitLabTransport,
  auth: ApiAuth,
  base: string,
  filePath: string,
  sha: string
): Promise<
  { ok: true; text: string } | { ok: false; reason: 'binary' | 'large' | 'missing' | 'error' }
> {
  const url = `${base}/repository/files/${encodeURIComponent(filePath)}/raw?ref=${encodeURIComponent(sha)}`;
  const res = await transport.restRaw(auth, url);
  if (res.status === 404) return { ok: false, reason: 'missing' };
  if (!res.ok) return { ok: false, reason: 'error' };
  const contentLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RAW_FILE_BYTES) {
    return { ok: false, reason: 'large' };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_RAW_FILE_BYTES) return { ok: false, reason: 'large' };
  if (!sniffLooksLikeText(buf.subarray(0, 8192))) return { ok: false, reason: 'binary' };
  return { ok: true, text: buf.toString('utf8') };
}

export async function fetchGitLabFilePair(
  transport: GitLabTransport,
  args: ApiAuth & {
    repoPath: string;
    path: string;
    previousPath?: string | null;
    baseSha: string;
    headSha: string;
    status: GitHubPullRequestFile['status'];
  }
): Promise<GitHostMrFileContentPayload> {
  const base = transport.resolveProjectApiBase(args.instance, args.repoPath);
  const oldPath = args.previousPath ?? args.path;
  const [oldRes, newRes] = await Promise.all([
    args.status === 'added'
      ? Promise.resolve({ ok: true as const, text: '' })
      : fetchRawFileAtSha(transport, args, base, oldPath, args.baseSha),
    args.status === 'removed'
      ? Promise.resolve({ ok: true as const, text: '' })
      : fetchRawFileAtSha(transport, args, base, args.path, args.headSha),
  ]);
  if (!oldRes.ok) return { status: 'unavailable', reason: oldRes.reason };
  if (!newRes.ok) return { status: 'unavailable', reason: newRes.reason };
  return { status: 'ready', oldText: oldRes.text, newText: newRes.text };
}

function isEligibleForMergeTrainRetry(
  project: Record<string, unknown> | null,
  mr: Record<string, unknown> | null
): boolean {
  if (project?.merge_trains_enabled !== true || !mr) return false;
  const state = typeof mr.state === 'string' ? mr.state.toLowerCase() : '';
  if (state !== 'opened') return false;
  if (mr.draft === true || mr.work_in_progress === true || mr.has_conflicts === true) return false;
  const detailed =
    typeof mr.detailed_merge_status === 'string' ? mr.detailed_merge_status.toLowerCase() : '';
  if (detailed) {
    return detailed === 'mergeable' || detailed === 'ci_still_running';
  }
  return typeof mr.merge_status === 'string' && mr.merge_status.toLowerCase() === 'can_be_merged';
}

export async function performGitLabMrAction(
  transport: GitLabTransport,
  args: ApiAuth & { repoPath: string; mrNumber: number; mrAction: GitHostMrActionInput }
): Promise<GitHostMrActionResult> {
  // Always target the canonical repo path for mutating actions so a cached numeric
  // project ID can never hit a renamed project that previously held this path.
  const base = buildGitLabProjectApiBase(args.instance, args.repoPath);
  const mrBase = `${base}/merge_requests/${args.mrNumber}`;
  const action = args.mrAction;

  switch (action.kind) {
    case 'comment': {
      await transport.restJson(args, `${mrBase}/notes`, {
        method: 'POST',
        jsonBody: { body: action.body },
      });
      return { ok: true };
    }
    case 'reply': {
      await transport.restJson(
        args,
        `${mrBase}/discussions/${encodeURIComponent(action.discussionId)}/notes`,
        { method: 'POST', jsonBody: { body: action.body } }
      );
      return { ok: true };
    }
    case 'resolve-discussion': {
      await transport.restJson(
        args,
        `${mrBase}/discussions/${encodeURIComponent(action.discussionId)}`,
        { method: 'PUT', jsonBody: { resolved: action.resolved } }
      );
      return { ok: true };
    }
    case 'approve': {
      await transport.restJson(args, `${mrBase}/approve`, { method: 'POST', jsonBody: {} });
      return { ok: true };
    }
    case 'unapprove': {
      await transport.restJson(args, `${mrBase}/unapprove`, { method: 'POST', jsonBody: {} });
      return { ok: true };
    }
    case 'merge': {
      if (action.method === 'rebase') {
        await transport.restJson(args, `${mrBase}/rebase`, { method: 'PUT' });
        return { ok: true, merged: false, message: 'Rebase scheduled on GitLab.' };
      }
      const mergeBody: Record<string, unknown> = {
        squash: action.method === 'squash',
        ...(action.sha ? { sha: action.sha } : {}),
      };
      let data: Record<string, unknown> | undefined;
      let retriedForMergeTrain = false;
      try {
        const res = await transport.restJson<Record<string, unknown>>(args, `${mrBase}/merge`, {
          method: 'PUT',
          jsonBody: mergeBody,
        });
        data = res.data;
      } catch (error) {
        if (!(error instanceof GitLabHttpError) || error.status !== 405) {
          throw error;
        }
        // GitLab returns 405 for Draft, missing approvals, unresolved threads, failed CI,
        // AND required Merge Trains. Only retry with `auto_merge` when the project actually
        // has Merge Trains enabled and the MR itself is ready rather than blocked.
        const [projectRes, mrRes] = await Promise.all([
          optionalRestJson<Record<string, unknown> | null>(transport, args, base, null),
          optionalRestJson<Record<string, unknown> | null>(transport, args, mrBase, null),
        ]);
        if (!isEligibleForMergeTrainRetry(projectRes.data, mrRes.data)) {
          throw error;
        }
        const retryRes = await transport.restJson<Record<string, unknown>>(
          args,
          `${mrBase}/merge`,
          {
            method: 'PUT',
            jsonBody: {
              ...mergeBody,
              auto_merge: true,
              merge_when_pipeline_succeeds: true,
            },
          }
        );
        data = retryRes.data;
        retriedForMergeTrain = true;
      }
      const rawState = typeof data?.state === 'string' ? data.state.toLowerCase() : '';
      const isMerged = rawState ? rawState === 'merged' : true;
      const queued = !isMerged && (retriedForMergeTrain || data?.auto_merge_enabled === true);
      const mergeSha =
        typeof data?.merge_commit_sha === 'string'
          ? data.merge_commit_sha
          : typeof data?.squash_commit_sha === 'string'
            ? data.squash_commit_sha
            : undefined;
      return {
        ok: true,
        merged: isMerged,
        ...(queued ? { queued: true } : {}),
        ...(mergeSha ? { sha: mergeSha } : {}),
        ...(queued ? { message: 'Merge queued on GitLab (merge train).' } : {}),
      };
    }
    case 'set-state': {
      await transport.restJson(args, mrBase, {
        method: 'PUT',
        jsonBody: { state_event: action.state === 'closed' ? 'close' : 'reopen' },
      });
      return { ok: true };
    }
    case 'mark-ready': {
      const current = await transport.restJson<{ title?: unknown }>(args, mrBase);
      const currentTitle = typeof current.data?.title === 'string' ? current.data.title : '';
      const cleanedTitle = currentTitle.replace(DRAFT_PREFIX_RE, '').trim() || currentTitle;
      await transport.restJson(args, mrBase, {
        method: 'PUT',
        jsonBody: { title: cleanedTitle },
      });
      return { ok: true };
    }
    case 'delete-branch': {
      const mrRes = await transport.restJson<Record<string, unknown>>(args, mrBase);
      const sourceBase = resolveSourceProjectApiBase(
        args.instance,
        base,
        mrRes.data?.source_project_id,
        mrRes.data?.target_project_id
      );
      if (!sourceBase) {
        throw new Error('Source fork project for this merge request no longer exists.');
      }
      await transport.restJson(
        args,
        `${sourceBase}/repository/branches/${encodeURIComponent(action.branch)}`,
        { method: 'DELETE' }
      );
      return { ok: true };
    }
  }
}

export async function listGitLabProjects(
  transport: GitLabTransport,
  args: ApiAuth & { query?: string; page?: number; perPage?: number }
): Promise<{ repos: GitHostRepositorySummary[]; nextPage?: number }> {
  const params = new URLSearchParams({
    membership: 'true',
    simple: 'true',
    order_by: 'last_activity_at',
    sort: 'desc',
    page: String(args.page ?? 1),
    per_page: String(args.perPage ?? 30),
  });
  if (args.query?.trim()) params.set('search', args.query.trim());
  const { data, headers } = await transport.restJson<unknown[]>(
    args,
    `${args.instance.baseUrl}/api/v4/projects?${params.toString()}`
  );
  const repos: GitHostRepositorySummary[] = [];
  for (const raw of Array.isArray(data) ? data : []) {
    if (!raw || typeof raw !== 'object') continue;
    const p = raw as Record<string, unknown>;
    const repoPath = typeof p.path_with_namespace === 'string' ? p.path_with_namespace.trim() : '';
    if (!repoPath) continue;
    repos.push({
      instanceId: args.instance.id,
      remoteRepo: {
        provider: 'gitlab',
        baseUrl: args.instance.baseUrl,
        repoPath,
      },
      name:
        typeof p.name === 'string' && p.name.trim()
          ? p.name.trim()
          : (repoPath.split('/').pop() ?? repoPath),
      defaultBranch:
        typeof p.default_branch === 'string' && p.default_branch.trim()
          ? p.default_branch.trim()
          : null,
      ...(typeof p.visibility === 'string' && p.visibility.trim()
        ? { visibility: p.visibility.trim() }
        : {}),
      ...(typeof p.last_activity_at === 'string' && p.last_activity_at.trim()
        ? { lastActivityAt: p.last_activity_at.trim() }
        : {}),
      ...(typeof p.web_url === 'string' && p.web_url.trim() ? { webUrl: p.web_url.trim() } : {}),
    });
  }
  const nextPage = parseNextPageHeader(headers, args.page ?? 1);
  return { repos, ...(nextPage ? { nextPage } : {}) };
}

export async function listGitLabBranches(
  transport: GitLabTransport,
  args: ApiAuth & { repoPath: string; query?: string; page?: number; perPage?: number }
): Promise<GitHostBranchListResult> {
  const base = transport.resolveProjectApiBase(args.instance, args.repoPath);
  const page = args.page ?? 1;
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(args.perPage ?? 50),
  });
  if (args.query?.trim()) params.set('search', args.query.trim());

  const [branchesRes, projectRes] = await Promise.all([
    transport.restJson<unknown[]>(args, `${base}/repository/branches?${params.toString()}`),
    page === 1
      ? optionalRestJson<{ default_branch?: unknown } | null>(transport, args, base, null)
      : Promise.resolve({
          data: null as { default_branch?: unknown } | null,
          headers: new Headers(),
          status: 200,
        }),
  ]);

  const rawBranches = Array.isArray(branchesRes.data) ? branchesRes.data : [];
  const defaultFromBranches =
    rawBranches
      .find(
        (b): b is { name: string; default: true } =>
          Boolean(b) &&
          typeof b === 'object' &&
          (b as { default?: unknown }).default === true &&
          typeof (b as { name?: unknown }).name === 'string' &&
          Boolean((b as { name: string }).name.trim())
      )
      ?.name.trim() ?? null;
  const defaultBranch =
    typeof projectRes.data?.default_branch === 'string' && projectRes.data.default_branch.trim()
      ? projectRes.data.default_branch.trim()
      : defaultFromBranches;

  const branchNames: string[] = [];
  const seen = new Set<string>();
  if (
    defaultBranch &&
    (!args.query?.trim() || defaultBranch.toLowerCase().includes(args.query.trim().toLowerCase()))
  ) {
    seen.add(defaultBranch);
    branchNames.push(defaultBranch);
  }
  for (const raw of Array.isArray(branchesRes.data) ? branchesRes.data : []) {
    if (!raw || typeof raw !== 'object') continue;
    const name =
      typeof (raw as { name?: unknown }).name === 'string'
        ? (raw as { name: string }).name.trim()
        : '';
    if (!name || seen.has(name)) continue;
    seen.add(name);
    branchNames.push(name);
  }

  const nextPage = parseNextPageHeader(branchesRes.headers, page);
  return {
    defaultBranch,
    branches: branchNames,
    ...(nextPage ? { nextPage } : {}),
  };
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function resolveSafeGitLabAvatarUrl(raw: unknown, instanceBaseUrl: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const resolved =
      trimmed.startsWith('/') && !trimmed.startsWith('//')
        ? new URL(trimmed, new URL(instanceBaseUrl).origin)
        : new URL(trimmed);
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
      return undefined;
    }
    return resolved.toString().slice(0, 1024);
  } catch {
    return undefined;
  }
}

/**
 * List read-only Merge Request summaries for one GitLab repository using the
 * interactive transport lane and canonical `gitlab-protocol` classifiers.
 */
export async function listGitLabMergeRequests(
  transport: GitLabTransport,
  args: ApiAuth & {
    repoPath: string;
    states?: GitHostPullRequestListState;
    limit?: number;
  }
): Promise<RemotePullRequestSummary[]> {
  const base = transport.resolveProjectApiBase(args.instance, args.repoPath);
  const gitlabState =
    args.states === 'merged'
      ? 'merged'
      : args.states === 'closed'
        ? 'closed'
        : args.states === 'all'
          ? 'all'
          : 'opened';
  const perPage = Math.max(1, Math.min(50, Math.trunc(args.limit ?? 50)));
  const params = new URLSearchParams({
    state: gitlabState,
    order_by: 'updated_at',
    sort: 'desc',
    per_page: String(perPage),
    with_merge_status_recheck: 'false',
  });

  const { data } = await transport.restJson<unknown[]>(
    args,
    `${base}/merge_requests?${params.toString()}`
  );

  const canonicalRepoPath =
    normalizeRepoPathSegments(args.repoPath)?.join('/') ??
    args.repoPath.trim().replace(/^\/+|\/+$/g, '');
  const repoKey = remoteRepoKey({
    provider: 'gitlab',
    baseUrl: args.instance.baseUrl,
    repoPath: canonicalRepoPath,
  });

  const summaries: RemotePullRequestSummary[] = [];
  for (const raw of Array.isArray(data) ? data : []) {
    if (!raw || typeof raw !== 'object') continue;
    const mr = raw as Record<string, unknown>;
    const iid = typeof mr.iid === 'number' ? mr.iid : Number(mr.iid);
    if (!Number.isSafeInteger(iid) || iid <= 0) continue;

    const status = mapGitLabMergeRequestStatus(
      typeof mr.state === 'string' ? mr.state : null,
      mr.draft === true,
      mr.work_in_progress === true
    );
    if (!status) continue;

    const canonicalUrl = formatPullRequestUrl({
      provider: 'gitlab',
      baseUrl: args.instance.baseUrl,
      repoFullName: canonicalRepoPath,
      number: iid,
    });
    const url = canonicalUrl.slice(0, 1024);
    const key = (parsePullRequestUrl(canonicalUrl)?.key ?? canonicalUrl.toLowerCase()).slice(
      0,
      1024
    );

    const headPipeline =
      mr.head_pipeline && typeof mr.head_pipeline === 'object'
        ? (mr.head_pipeline as Record<string, unknown>)
        : null;
    const ci =
      classifyGitLabCiStatus(typeof headPipeline?.status === 'string' ? headPipeline.status : null)
        ?.compactState ?? null;

    const isOpen = status === 'open' || status === 'draft';
    const merge = isOpen
      ? classifyGitLabMergeability({
          detailedMergeStatus:
            typeof mr.detailed_merge_status === 'string' ? mr.detailed_merge_status : null,
          mergeStatus: typeof mr.merge_status === 'string' ? mr.merge_status : null,
          hasConflicts: mr.has_conflicts === true,
          draft: status === 'draft',
        }).compactState
      : null;

    const author =
      mr.author && typeof mr.author === 'object' ? (mr.author as Record<string, unknown>) : null;
    const authorLogin =
      typeof author?.username === 'string' && author.username.trim()
        ? author.username.trim().slice(0, 256)
        : undefined;
    const authorAvatarUrl = resolveSafeGitLabAvatarUrl(author?.avatar_url, args.instance.baseUrl);
    const headRefName =
      typeof mr.source_branch === 'string' && mr.source_branch.trim()
        ? mr.source_branch.trim().slice(0, 512)
        : undefined;
    const baseRefName =
      typeof mr.target_branch === 'string' && mr.target_branch.trim()
        ? mr.target_branch.trim().slice(0, 512)
        : undefined;
    const createdAtMs = parseTimestampMs(mr.created_at) ?? undefined;
    const updatedAtMs = parseTimestampMs(mr.updated_at) ?? createdAtMs ?? 0;
    const commentCount =
      typeof mr.user_notes_count === 'number' &&
      Number.isInteger(mr.user_notes_count) &&
      mr.user_notes_count >= 0
        ? mr.user_notes_count
        : undefined;

    summaries.push({
      key,
      provider: 'gitlab',
      baseUrl: args.instance.baseUrl,
      repoFullName: canonicalRepoPath,
      repoKey,
      number: iid,
      url,
      title: (typeof mr.title === 'string' ? mr.title.trim() : '').slice(0, 1024),
      status,
      displayStatus: status,
      ...(authorLogin ? { authorLogin } : {}),
      ...(authorAvatarUrl ? { authorAvatarUrl } : {}),
      ...(headRefName ? { headRefName } : {}),
      ...(baseRefName ? { baseRefName } : {}),
      updatedAtMs,
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      ci,
      merge,
      reviewDecision: null,
      ...(commentCount !== undefined ? { commentCount } : {}),
    });
  }

  return summaries;
}
