import type {
  GitHostBranchListResult,
  GitHostInstanceConfig,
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
  GitHubMergeableState,
  GitHubPullRequestCommit,
  GitHubPullRequestDetails,
  GitHubPullRequestFile,
  GitHubReview,
  GitHubReviewComment,
  GitHubReviewThread,
  GitHubUser,
} from '@lody/shared';
import type { GitLabInstanceConfig } from './gitlab-protocol';

const MAX_FILE_PATCH_BYTES = 256 * 1024;
const MAX_CHANGES_TOTAL_BYTES = 1_500_000;
const MAX_RAW_FILE_BYTES = 512 * 1024;
const DRAFT_PREFIX_RE = /^(?:draft:\s*|wip:\s*|\[draft\]\s*|\(draft\)\s*|\[wip\]\s*)+/i;

export type GitLabApiRequester = {
  apiRequest(
    instance: Pick<GitHostInstanceConfig, 'baseUrl' | 'tls'> & { id?: string },
    url: string,
    init: RequestInit,
    timeoutMs?: number
  ): Promise<Response>;
};

type ApiAuth = {
  instance: GitLabInstanceConfig;
  token: string;
  viewerUserId?: string | null;
  signal?: AbortSignal;
};

function authHeaders(token: string, jsonBody = false): Record<string, string> {
  return {
    'PRIVATE-TOKEN': token,
    Accept: 'application/json',
    ...(jsonBody ? { 'Content-Type': 'application/json' } : {}),
  };
}

function projectApiBase(
  instance: Pick<GitHostInstanceConfig, 'baseUrl'>,
  repoPath: string
): string {
  return `${instance.baseUrl}/api/v4/projects/${encodeURIComponent(repoPath)}`;
}

async function readGitLabError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const parsed = JSON.parse(text) as { message?: unknown; error?: unknown };
    const msg = parsed.message ?? parsed.error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
    if (Array.isArray(msg) && msg.length > 0) return msg.map(String).join('; ');
    if (msg && typeof msg === 'object') return JSON.stringify(msg);
  } catch {
    // Plain text body.
  }
  const trimmed = text.trim();
  return trimmed
    ? `GitLab HTTP ${res.status}: ${trimmed.slice(0, 300)}`
    : `GitLab HTTP ${res.status}`;
}

async function fetchJson<T>(
  req: GitLabApiRequester,
  auth: ApiAuth,
  url: string,
  init: Omit<RequestInit, 'headers' | 'signal'> & { jsonBody?: unknown } = {}
): Promise<{ data: T; headers: Headers }> {
  const hasBody = init.jsonBody !== undefined;
  const res = await req.apiRequest(auth.instance, url, {
    method: init.method ?? 'GET',
    headers: authHeaders(auth.token, hasBody),
    ...(hasBody ? { body: JSON.stringify(init.jsonBody) } : {}),
    signal: auth.signal,
  });
  if (!res.ok) {
    throw new Error(await readGitLabError(res));
  }
  if (res.status === 204) {
    return { data: undefined as T, headers: res.headers };
  }
  const data = (await res.json().catch(() => undefined)) as T;
  return { data, headers: res.headers };
}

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

function mapDetailedMergeStatus(args: {
  state: string;
  draft: boolean;
  hasConflicts: boolean;
  detailedMergeStatus?: string | null;
  mergeStatus?: string | null;
}): { mergeable: boolean | null; mergeableState: GitHubMergeableState } {
  if (args.state === 'merged' || args.state === 'closed') {
    return { mergeable: null, mergeableState: 'unknown' };
  }
  if (args.draft) return { mergeable: false, mergeableState: 'draft' };
  if (args.hasConflicts) return { mergeable: false, mergeableState: 'dirty' };

  switch (args.detailedMergeStatus?.toLowerCase()) {
    case 'mergeable':
      return { mergeable: true, mergeableState: 'clean' };
    case 'checking':
    case 'unchecked':
    case 'preparing':
      return { mergeable: null, mergeableState: 'unknown' };
    case 'conflict':
    case 'broken_status':
      return { mergeable: false, mergeableState: 'dirty' };
    case 'draft_status':
      return { mergeable: false, mergeableState: 'draft' };
    case 'need_rebase':
      return { mergeable: false, mergeableState: 'behind' };
    case 'ci_still_running':
    case 'ci_must_pass':
      return { mergeable: true, mergeableState: 'unstable' };
    case 'not_approved':
    case 'discussions_not_resolved':
    case 'approvals_syncing':
    case 'blocked_status':
    case 'requested_changes':
    case 'not_open':
    case 'jira_association_missing':
    case 'external_status_checks':
      return { mergeable: false, mergeableState: 'blocked' };
    default:
      break;
  }

  switch (args.mergeStatus?.toLowerCase()) {
    case 'can_be_merged':
      return { mergeable: true, mergeableState: 'clean' };
    case 'cannot_be_merged':
    case 'cannot_be_merged_recheck':
      return { mergeable: false, mergeableState: 'dirty' };
    case 'checking':
    case 'unchecked':
    case 'preparing':
      return { mergeable: null, mergeableState: 'unknown' };
    default:
      return { mergeable: null, mergeableState: 'unknown' };
  }
}

function mapJobToCheckRun(raw: unknown): GitHubCheckRun | null {
  if (!raw || typeof raw !== 'object') return null;
  const j = raw as Record<string, unknown>;
  const id = typeof j.id === 'number' ? j.id : Number(j.id);
  const name = typeof j.name === 'string' ? j.name : '';
  if (!Number.isFinite(id) || !name) return null;
  const rawStatus = typeof j.status === 'string' ? j.status.toLowerCase() : '';
  const allowFailure = j.allow_failure === true;

  let status: GitHubCheckRun['status'] = 'completed';
  let conclusion: GitHubCheckRunConclusion = null;
  switch (rawStatus) {
    case 'created':
    case 'waiting_for_resource':
    case 'preparing':
    case 'pending':
    case 'scheduled':
    case 'manual':
      status = 'queued';
      break;
    case 'running':
      status = 'in_progress';
      break;
    case 'success':
      status = 'completed';
      conclusion = 'success';
      break;
    case 'failed':
      status = 'completed';
      conclusion = allowFailure ? 'neutral' : 'failure';
      break;
    case 'canceled':
    case 'cancelled':
      status = 'completed';
      conclusion = 'cancelled';
      break;
    case 'skipped':
      status = 'completed';
      conclusion = 'skipped';
      break;
    default:
      status = 'completed';
      conclusion = 'neutral';
      break;
  }
  return {
    id,
    name,
    status,
    conclusion,
    htmlUrl: typeof j.web_url === 'string' ? j.web_url : null,
    startedAt: typeof j.started_at === 'string' ? j.started_at : null,
    completedAt: typeof j.finished_at === 'string' ? j.finished_at : null,
    appName: typeof j.stage === 'string' && j.stage.trim() ? j.stage.trim() : null,
  };
}

function summarizeCheckRuns(
  runs: GitHubCheckRun[],
  fallbackPipelineStatus?: string | null
): GitHubCheckRunsSummary {
  if (runs.length === 0) {
    const raw = fallbackPipelineStatus?.toLowerCase();
    if (!raw) return { status: 'none', conclusion: null, total: 0, runs: [] };
    if (raw === 'running') return { status: 'in_progress', conclusion: null, total: 0, runs: [] };
    if (raw === 'pending' || raw === 'created' || raw === 'preparing' || raw === 'scheduled') {
      return { status: 'queued', conclusion: null, total: 0, runs: [] };
    }
    if (raw === 'success')
      return { status: 'completed', conclusion: 'success', total: 0, runs: [] };
    if (raw === 'failed') return { status: 'completed', conclusion: 'failure', total: 0, runs: [] };
    if (raw === 'canceled' || raw === 'cancelled') {
      return { status: 'completed', conclusion: 'cancelled', total: 0, runs: [] };
    }
    return { status: 'none', conclusion: null, total: 0, runs: [] };
  }
  const hasInProgress = runs.some((r) => r.status === 'in_progress');
  const hasQueued = runs.some((r) => r.status === 'queued');
  const status: GitHubCheckRunsSummary['status'] = hasInProgress
    ? 'in_progress'
    : hasQueued
      ? 'queued'
      : 'completed';
  const hasFailure = runs.some((r) => r.conclusion === 'failure' || r.conclusion === 'timed_out');
  const hasActionRequired = runs.some((r) => r.conclusion === 'action_required');
  const hasCancelled = runs.some((r) => r.conclusion === 'cancelled');
  const conclusion: GitHubCheckRunConclusion =
    status !== 'completed'
      ? null
      : hasFailure
        ? 'failure'
        : hasActionRequired
          ? 'action_required'
          : hasCancelled
            ? 'cancelled'
            : 'success';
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
          subjectType: line !== null ? 'line' : 'file',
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
        subjectType: newLine === null && oldLine === null ? 'file' : 'line',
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

export async function fetchGitLabMrDetails(
  req: GitLabApiRequester,
  args: ApiAuth & { repoPath: string; mrNumber: number }
): Promise<GitHostMrDetailsPayload> {
  const base = projectApiBase(args.instance, args.repoPath);
  const mrBase = `${base}/merge_requests/${args.mrNumber}`;

  const [mrRes, discussionsRes, approvalsRes, commitsRes] = await Promise.all([
    fetchJson<Record<string, unknown>>(req, args, mrBase),
    fetchJson<unknown[]>(req, args, `${mrBase}/discussions?per_page=100`).catch(() => ({
      data: [] as unknown[],
      headers: new Headers(),
    })),
    fetchJson<Record<string, unknown>>(req, args, `${mrBase}/approvals`).catch(() => ({
      data: null as Record<string, unknown> | null,
      headers: new Headers(),
    })),
    fetchJson<unknown[]>(req, args, `${mrBase}/commits?per_page=1`).catch(() => ({
      data: [] as unknown[],
      headers: new Headers(),
    })),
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

  let checkRuns: GitHubCheckRunsSummary = summarizeCheckRuns(
    [],
    typeof headPipeline?.status === 'string' ? headPipeline.status : null
  );
  if (headPipelineId) {
    const [jobsRes, bridgesRes] = await Promise.all([
      fetchJson<unknown[]>(
        req,
        args,
        `${base}/pipelines/${encodeURIComponent(headPipelineId)}/jobs?per_page=100`
      ).catch(() => ({ data: [] as unknown[], headers: new Headers() })),
      fetchJson<unknown[]>(
        req,
        args,
        `${base}/pipelines/${encodeURIComponent(headPipelineId)}/bridges?per_page=50`
      ).catch(() => ({ data: [] as unknown[], headers: new Headers() })),
    ]);
    const runs = [
      ...(Array.isArray(jobsRes.data) ? jobsRes.data : []),
      ...(Array.isArray(bridgesRes.data) ? bridgesRes.data : []),
    ]
      .map(mapJobToCheckRun)
      .filter((r): r is GitHubCheckRun => r !== null);
    checkRuns = summarizeCheckRuns(
      runs,
      typeof headPipeline?.status === 'string' ? headPipeline.status : null
    );
  }

  const { mergeable, mergeableState } = mapDetailedMergeStatus({
    state: rawState,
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
    state: rawState === 'opened' ? 'open' : 'closed',
    merged,
    draft,
    htmlUrl: mrUrl,
    baseRef: typeof mr.target_branch === 'string' ? mr.target_branch : '',
    baseSha: typeof diffRefs?.base_sha === 'string' ? diffRefs.base_sha : undefined,
    headRef: typeof mr.source_branch === 'string' ? mr.source_branch : '',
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
    approvedByViewer,
    approvalsCount: reviews.length,
    mergeMethods: ['merge', 'squash', 'rebase'],
  };
}

export async function fetchGitLabMrChanges(
  req: GitLabApiRequester,
  args: ApiAuth & {
    repoPath: string;
    mrNumber: number;
    selection?: GitHostMrCommitSelection;
  }
): Promise<GitHostMrChangesPayload> {
  const base = projectApiBase(args.instance, args.repoPath);
  const mrBase = `${base}/merge_requests/${args.mrNumber}`;

  const [mrRes, commitsRes] = await Promise.all([
    fetchJson<Record<string, unknown>>(req, args, mrBase),
    fetchJson<unknown[]>(req, args, `${mrBase}/commits?per_page=100`).catch(() => ({
      data: [] as unknown[],
      headers: new Headers(),
    })),
  ]);

  const mr = mrRes.data ?? {};
  const diffRefs =
    mr.diff_refs && typeof mr.diff_refs === 'object'
      ? (mr.diff_refs as Record<string, unknown>)
      : null;

  // GitLab returns commits newest-first; PrChangesView expects chronological order (oldest-first).
  const rawCommits = (Array.isArray(commitsRes.data) ? [...commitsRes.data] : []).reverse();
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
    const diffRes = await fetchJson<unknown[]>(
      req,
      args,
      `${base}/repository/commits/${encodeURIComponent(selection.sha)}/diff?per_page=100`
    );
    rawDiffs = Array.isArray(diffRes.data) ? diffRes.data : [];
    mergeBaseSha = selectedCommit?.parentSha ?? mergeBaseSha;
    headSha = selection.sha;
  } else if (selection.type === 'range') {
    const startCommit = commits.find((c) => c.sha === selection.startSha);
    const fromRef = startCommit?.parentSha ?? selection.startSha;
    const compareRes = await fetchJson<{ diffs?: unknown[] }>(
      req,
      args,
      `${base}/repository/compare?from=${encodeURIComponent(fromRef)}&to=${encodeURIComponent(selection.endSha)}`
    );
    rawDiffs = Array.isArray(compareRes.data?.diffs) ? compareRes.data.diffs : [];
    mergeBaseSha = fromRef;
    headSha = selection.endSha;
  } else {
    try {
      const diffsRes = await fetchJson<unknown[]>(req, args, `${mrBase}/diffs?per_page=100`);
      rawDiffs = Array.isArray(diffsRes.data) ? diffsRes.data : [];
    } catch {
      // Older GitLab (< 15.7) uses `/changes` instead of `/diffs`.
      const changesRes = await fetchJson<{ changes?: unknown[] }>(req, args, `${mrBase}/changes`);
      rawDiffs = Array.isArray(changesRes.data?.changes) ? changesRes.data.changes : [];
    }
  }

  const files: GitHubPullRequestFile[] = [];
  let totalBytes = 0;
  let truncated = false;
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
  req: GitLabApiRequester,
  auth: ApiAuth,
  base: string,
  filePath: string,
  sha: string
): Promise<
  { ok: true; text: string } | { ok: false; reason: 'binary' | 'large' | 'missing' | 'error' }
> {
  const url = `${base}/repository/files/${encodeURIComponent(filePath)}/raw?ref=${encodeURIComponent(sha)}`;
  const res = await req.apiRequest(auth.instance, url, {
    method: 'GET',
    headers: { 'PRIVATE-TOKEN': auth.token },
    signal: auth.signal,
  });
  if (res.status === 404) return { ok: false, reason: 'missing' };
  if (!res.ok) return { ok: false, reason: 'error' };
  const contentLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > MAX_RAW_FILE_BYTES) {
    return { ok: false, reason: 'large' };
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength > MAX_RAW_FILE_BYTES) return { ok: false, reason: 'large' };
  // Detect binary content via NUL byte in the first 8 KiB.
  const sampleEnd = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < sampleEnd; i += 1) {
    if (buf[i] === 0) return { ok: false, reason: 'binary' };
  }
  return { ok: true, text: buf.toString('utf8') };
}

export async function fetchGitLabFilePair(
  req: GitLabApiRequester,
  args: ApiAuth & {
    repoPath: string;
    path: string;
    previousPath?: string | null;
    baseSha: string;
    headSha: string;
    status: GitHubPullRequestFile['status'];
  }
): Promise<GitHostMrFileContentPayload> {
  const base = projectApiBase(args.instance, args.repoPath);
  const oldPath = args.previousPath ?? args.path;
  const [oldRes, newRes] = await Promise.all([
    args.status === 'added'
      ? Promise.resolve({ ok: true as const, text: '' })
      : fetchRawFileAtSha(req, args, base, oldPath, args.baseSha),
    args.status === 'removed'
      ? Promise.resolve({ ok: true as const, text: '' })
      : fetchRawFileAtSha(req, args, base, args.path, args.headSha),
  ]);
  if (!oldRes.ok) return { status: 'unavailable', reason: oldRes.reason };
  if (!newRes.ok) return { status: 'unavailable', reason: newRes.reason };
  return { status: 'ready', oldText: oldRes.text, newText: newRes.text };
}

export async function performGitLabMrAction(
  req: GitLabApiRequester,
  args: ApiAuth & { repoPath: string; mrNumber: number; mrAction: GitHostMrActionInput }
): Promise<GitHostMrActionResult> {
  const base = projectApiBase(args.instance, args.repoPath);
  const mrBase = `${base}/merge_requests/${args.mrNumber}`;
  const action = args.mrAction;

  switch (action.kind) {
    case 'comment': {
      await fetchJson(req, args, `${mrBase}/notes`, {
        method: 'POST',
        jsonBody: { body: action.body },
      });
      return { ok: true };
    }
    case 'reply': {
      await fetchJson(
        req,
        args,
        `${mrBase}/discussions/${encodeURIComponent(action.discussionId)}/notes`,
        { method: 'POST', jsonBody: { body: action.body } }
      );
      return { ok: true };
    }
    case 'resolve-discussion': {
      await fetchJson(
        req,
        args,
        `${mrBase}/discussions/${encodeURIComponent(action.discussionId)}`,
        { method: 'PUT', jsonBody: { resolved: action.resolved } }
      );
      return { ok: true };
    }
    case 'approve': {
      await fetchJson(req, args, `${mrBase}/approve`, { method: 'POST', jsonBody: {} });
      return { ok: true };
    }
    case 'unapprove': {
      await fetchJson(req, args, `${mrBase}/unapprove`, { method: 'POST', jsonBody: {} });
      return { ok: true };
    }
    case 'merge': {
      if (action.method === 'rebase') {
        await fetchJson(req, args, `${mrBase}/rebase`, { method: 'PUT' });
        return { ok: true, merged: false, message: 'Rebase scheduled on GitLab.' };
      }
      const { data } = await fetchJson<Record<string, unknown>>(req, args, `${mrBase}/merge`, {
        method: 'PUT',
        jsonBody: {
          squash: action.method === 'squash',
          ...(action.sha ? { sha: action.sha } : {}),
        },
      });
      const mergeSha =
        typeof data?.merge_commit_sha === 'string'
          ? data.merge_commit_sha
          : typeof data?.squash_commit_sha === 'string'
            ? data.squash_commit_sha
            : undefined;
      return { ok: true, merged: true, ...(mergeSha ? { sha: mergeSha } : {}) };
    }
    case 'set-state': {
      await fetchJson(req, args, mrBase, {
        method: 'PUT',
        jsonBody: { state_event: action.state === 'closed' ? 'close' : 'reopen' },
      });
      return { ok: true };
    }
    case 'mark-ready': {
      const current = await fetchJson<{ title?: unknown }>(req, args, mrBase);
      const currentTitle = typeof current.data?.title === 'string' ? current.data.title : '';
      const cleanedTitle = currentTitle.replace(DRAFT_PREFIX_RE, '').trim() || currentTitle;
      await fetchJson(req, args, mrBase, {
        method: 'PUT',
        jsonBody: { title: cleanedTitle },
      });
      return { ok: true };
    }
    case 'delete-branch': {
      await fetchJson(
        req,
        args,
        `${base}/repository/branches/${encodeURIComponent(action.branch)}`,
        { method: 'DELETE' }
      );
      return { ok: true };
    }
  }
}

export async function listGitLabProjects(
  req: GitLabApiRequester,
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
  const { data, headers } = await fetchJson<unknown[]>(
    req,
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
  const nextPageRaw = Number(headers.get('x-next-page'));
  const nextPage =
    Number.isInteger(nextPageRaw) && nextPageRaw > (args.page ?? 1) ? nextPageRaw : undefined;
  return { repos, ...(nextPage ? { nextPage } : {}) };
}

export async function listGitLabBranches(
  req: GitLabApiRequester,
  args: ApiAuth & { repoPath: string; query?: string; page?: number; perPage?: number }
): Promise<GitHostBranchListResult> {
  const base = projectApiBase(args.instance, args.repoPath);
  const page = args.page ?? 1;
  const params = new URLSearchParams({
    page: String(page),
    per_page: String(args.perPage ?? 50),
  });
  if (args.query?.trim()) params.set('search', args.query.trim());

  const [branchesRes, projectRes] = await Promise.all([
    fetchJson<unknown[]>(req, args, `${base}/repository/branches?${params.toString()}`),
    page === 1
      ? fetchJson<{ default_branch?: unknown }>(req, args, base).catch(() => ({
          data: null as { default_branch?: unknown } | null,
          headers: new Headers(),
        }))
      : Promise.resolve({
          data: null as { default_branch?: unknown } | null,
          headers: new Headers(),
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

  const nextPageRaw = Number(branchesRes.headers.get('x-next-page'));
  const nextPage = Number.isInteger(nextPageRaw) && nextPageRaw > page ? nextPageRaw : undefined;
  return {
    defaultBranch,
    branches: branchNames,
    ...(nextPage ? { nextPage } : {}),
  };
}
