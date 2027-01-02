import {
  githubCreatePRIssueComment,
  githubFetchPullRequestDetails,
  githubFetchRepoPullRequests,
  githubMarkPullRequestReadyForReview,
  githubMergePullRequest,
  githubSetPullRequestState,
  normalizeGitHubRepoFullName,
  type GitHubMergeMethod,
  type GitHubMergeResult,
  type GitHubPullRequestDetails,
  type PrStatus,
  type RemotePullRequestSummary,
} from '@lody/shared';
import { runCommandTextLegacy } from '@lody/shared/node/process';
import { toShared } from '@/platform/process-options';

const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

function assertValidRepoFullName(repoFullName: string): string {
  const normalized = normalizeGitHubRepoFullName(repoFullName);
  if (!normalized) {
    throw new Error(`Invalid GitHub repository slug: ${repoFullName}`);
  }
  return normalized;
}

/**
 * Resolves a GitHub token for owner-initiated PR maintenance calls:
 * reuses the workspace's PR poller credential resolver (managed App token cache
 * with ambient `gh auth token` fallback) when available, otherwise falls back
 * directly to the local `gh` CLI. Never fabricates credentials.
 */
export async function resolveBotGitHubToken(options?: {
  readonly repoFullName?: string;
  readonly resolveWorkspaceCredential?: (
    repoFullName: string
  ) => Promise<{ readonly token: string } | null>;
}): Promise<string> {
  if (options?.repoFullName && options.resolveWorkspaceCredential) {
    try {
      const resolved = await options.resolveWorkspaceCredential(options.repoFullName);
      if (resolved?.token?.trim()) return resolved.token.trim();
    } catch {
      // Fall through to direct ambient gh CLI lookup below.
    }
  }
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
    if (token) return token;
  } catch {
    // Fall through to explicit error below.
  }
  throw new Error(
    'GitHub token unavailable on this machine. Sign in with `gh auth login` or configure GitHub credentials.'
  );
}

async function githubJsonRequest(token: string, url: string, init: RequestInit): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      ...(init.headers ?? {}),
    },
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`GitHub API ${response.status}: ${body.slice(0, 300) || response.statusText}`);
  }
  if (response.status === 204) return null;
  return await response.json();
}

export async function botFetchPrDetails(
  token: string,
  repoFullName: string,
  prNumber: number
): Promise<GitHubPullRequestDetails> {
  const repo = assertValidRepoFullName(repoFullName);
  return await githubFetchPullRequestDetails(token, repo, prNumber);
}

export async function botListRepoPrs(
  token: string,
  repoFullName: string,
  state: 'open' | 'closed' | 'all' = 'open'
): Promise<readonly RemotePullRequestSummary[]> {
  const repo = assertValidRepoFullName(repoFullName);
  return await githubFetchRepoPullRequests(token, repo, { states: state });
}

export async function botUpdatePr(
  token: string,
  repoFullName: string,
  prNumber: number,
  patch: { readonly title?: string; readonly body?: string; readonly base?: string }
): Promise<unknown> {
  const repo = assertValidRepoFullName(repoFullName);
  return await githubJsonRequest(token, `https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export async function botCommentOnPr(
  token: string,
  repoFullName: string,
  prNumber: number,
  body: string
): Promise<unknown> {
  const repo = assertValidRepoFullName(repoFullName);
  return await githubCreatePRIssueComment(token, repo, prNumber, body);
}

export async function botUpdatePrComment(
  token: string,
  repoFullName: string,
  commentId: number,
  body: string
): Promise<unknown> {
  const repo = assertValidRepoFullName(repoFullName);
  return await githubJsonRequest(
    token,
    `https://api.github.com/repos/${repo}/issues/comments/${commentId}`,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body }),
    }
  );
}

export async function botDeletePrComment(
  token: string,
  repoFullName: string,
  commentId: number
): Promise<void> {
  const repo = assertValidRepoFullName(repoFullName);
  await githubJsonRequest(
    token,
    `https://api.github.com/repos/${repo}/issues/comments/${commentId}`,
    { method: 'DELETE' }
  );
}

export async function botSubmitPrReview(
  token: string,
  repoFullName: string,
  prNumber: number,
  input: {
    readonly event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
    readonly body?: string;
    readonly commitId?: string;
  }
): Promise<unknown> {
  const repo = assertValidRepoFullName(repoFullName);
  const payload: Record<string, unknown> = { event: input.event };
  if (input.body?.trim()) payload.body = input.body;
  if (input.commitId?.trim()) payload.commit_id = input.commitId.trim();
  return await githubJsonRequest(
    token,
    `https://api.github.com/repos/${repo}/pulls/${prNumber}/reviews`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }
  );
}

export async function botMergePr(
  token: string,
  repoFullName: string,
  prNumber: number,
  input: {
    readonly method: GitHubMergeMethod;
    readonly sha?: string;
    readonly commitTitle?: string;
    readonly commitMessage?: string;
  }
): Promise<GitHubMergeResult> {
  const repo = assertValidRepoFullName(repoFullName);
  return await githubMergePullRequest(token, repo, prNumber, input);
}

export async function botRerunWorkflow(
  token: string,
  repoFullName: string,
  runId: number,
  failedOnly = false
): Promise<void> {
  const repo = assertValidRepoFullName(repoFullName);
  const suffix = failedOnly ? 'rerun-failed-jobs' : 'rerun';
  await githubJsonRequest(
    token,
    `https://api.github.com/repos/${repo}/actions/runs/${runId}/${suffix}`,
    { method: 'POST' }
  );
}

export async function botAddPrLabels(
  token: string,
  repoFullName: string,
  prNumber: number,
  labels: readonly string[]
): Promise<unknown> {
  const repo = assertValidRepoFullName(repoFullName);
  return await githubJsonRequest(
    token,
    `https://api.github.com/repos/${repo}/issues/${prNumber}/labels`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ labels }),
    }
  );
}

export async function botRemovePrLabel(
  token: string,
  repoFullName: string,
  prNumber: number,
  label: string
): Promise<void> {
  const repo = assertValidRepoFullName(repoFullName);
  await githubJsonRequest(
    token,
    `https://api.github.com/repos/${repo}/issues/${prNumber}/labels/${encodeURIComponent(label)}`,
    { method: 'DELETE' }
  );
}

export async function botRequestPrReviewers(
  token: string,
  repoFullName: string,
  prNumber: number,
  reviewers: readonly string[]
): Promise<unknown> {
  const repo = assertValidRepoFullName(repoFullName);
  return await githubJsonRequest(
    token,
    `https://api.github.com/repos/${repo}/pulls/${prNumber}/requested_reviewers`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewers }),
    }
  );
}

export async function botSetPrState(
  token: string,
  repoFullName: string,
  prNumber: number,
  state: 'open' | 'closed'
): Promise<GitHubPullRequestDetails> {
  const repo = assertValidRepoFullName(repoFullName);
  return await githubSetPullRequestState(token, repo, prNumber, state);
}

export async function botSetPrDraft(
  token: string,
  repoFullName: string,
  prNumber: number,
  draft: boolean
): Promise<void> {
  const repo = assertValidRepoFullName(repoFullName);
  const details = await githubFetchPullRequestDetails(token, repo, prNumber);
  if (!details.nodeId) {
    throw new Error('Pull request GraphQL node id unavailable');
  }
  if (!draft) {
    await githubMarkPullRequestReadyForReview(token, details.nodeId);
    return;
  }
  const response = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      query: `mutation ConvertDraft($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { id isDraft } } }`,
      variables: { id: details.nodeId },
    }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`GitHub GraphQL ${response.status}: ${body.slice(0, 300)}`);
  }
  const payload = (await response.json()) as { errors?: Array<{ message?: string }> };
  if (payload.errors?.length) {
    throw new Error(payload.errors.map((e) => e.message ?? 'GraphQL error').join('; '));
  }
}

export function deriveWatchedPrStatus(details: {
  readonly state: string;
  readonly draft?: boolean;
  readonly merged?: boolean;
}): PrStatus {
  if (details.merged) return 'merged';
  if (details.state === 'closed') return 'closed';
  if (details.draft) return 'draft';
  return 'open';
}
