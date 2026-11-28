import { z } from 'zod';
import { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import type { ISession } from '@/session/session-manager';
import { resolveGitBranch } from '@/lib/git/resolve-git-branch-name';
import { normalizeGitHubRepo } from '@/utils/github';

/**
 * Result of a PR detection for the current branch.
 */
export type DetectedPullRequest = {
  repoFullName: string;
  prNumber: number;
  prUrl: string;
  branch: string;
  baseBranch: string;
  status: 'open' | 'closed' | 'merged' | 'draft';
};

const PR_URL_REGEX = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/\d+/i;

function parseRepoFromPrUrl(url: string): string | null {
  const match = url.match(PR_URL_REGEX);
  if (!match || !match[1] || !match[2]) {
    return null;
  }
  return `${match[1]}/${match[2]}`;
}

const GhPrListItemSchema = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  headRefName: z.string(),
  baseRefName: z.string(),
  headRepository: z.object({ name: z.string() }).nullable().optional(),
  headRepositoryOwner: z.object({ login: z.string() }).nullable().optional(),
});

const GhPrListSchema = z.array(GhPrListItemSchema);

const GhRepoViewSchema = z.object({
  nameWithOwner: z.string(),
  defaultBranchRef: z.object({ name: z.string() }).nullable(),
});

type BranchPushTarget = {
  remoteName: string;
  repoFullName: string;
};

async function tryExecTrimmed(
  session: ISession,
  command: string,
  args: string[],
  workdir: string
): Promise<string | null> {
  try {
    const output = await session.exec(command, args, workdir, false);
    const trimmed = output.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

function parseGitHubRepoFullName(remoteUrl: string): string | null {
  try {
    return normalizeGitHubRepo(remoteUrl).toLowerCase();
  } catch {
    return null;
  }
}

async function resolveBranchPushTarget(
  session: ISession,
  workdir: string,
  branchName: string
): Promise<BranchPushTarget | null> {
  const configured =
    (await tryExecTrimmed(
      session,
      'git',
      ['config', '--get', `branch.${branchName}.pushRemote`],
      workdir
    )) ??
    (await tryExecTrimmed(session, 'git', ['config', '--get', 'remote.pushDefault'], workdir)) ??
    (await tryExecTrimmed(
      session,
      'git',
      ['config', '--get', `branch.${branchName}.remote`],
      workdir
    ));
  let remoteName = configured;
  if (!remoteName) {
    const remotesOutput = await tryExecTrimmed(session, 'git', ['remote'], workdir);
    const remotes =
      remotesOutput
        ?.split('\n')
        .map((remote) => remote.trim())
        .filter(Boolean) ?? [];
    if (remotes.includes('origin')) remoteName = 'origin';
    else if (remotes.length === 1) remoteName = remotes[0] ?? null;
    else remoteName = null;
  }
  if (!remoteName || remoteName === '.') return null;
  const remoteUrl = await tryExecTrimmed(
    session,
    'git',
    ['remote', 'get-url', '--push', remoteName],
    workdir
  );
  if (!remoteUrl) return null;
  const repoFullName = parseGitHubRepoFullName(remoteUrl);
  return repoFullName ? { remoteName, repoFullName } : null;
}

function pullRequestHeadRepoFullName(pr: z.infer<typeof GhPrListItemSchema>): string | null {
  const owner = pr.headRepositoryOwner?.login;
  const name = pr.headRepository?.name;
  return owner && name ? `${owner}/${name}`.toLowerCase() : null;
}

async function resolveBranchName(
  session: ISession,
  workdir: string,
  logger: Logger
): Promise<string | null> {
  const resolution = await resolveGitBranch(session.exec.bind(session), workdir);
  if (resolution.kind === 'branch') {
    return resolution.branch;
  }
  if (resolution.kind === 'detached') {
    logger.debug('[pr-detector] Not on a named branch (detached HEAD)');
    return null;
  }
  // Not "no PR" — we could not ask git. Say so, otherwise this is
  // indistinguishable from a branch that genuinely has no PR.
  logger.warn('[pr-detector] Could not resolve the current branch; skipping PR detection');
  return null;
}

/**
 * Detect if the current branch has an associated PR using the `gh` CLI.
 *
 * Verifies the branch's Git push target, skips same-repository default-branch
 * checkouts, then runs open-only `gh pr list --head <branch>` and accepts only
 * a PR whose head repository matches that push target.
 *
 * Returns the first matching open PR, or null if none is evidenced.
 */
export async function detectPullRequestForBranch(options: {
  session: ISession;
  workdir: string;
  repoFullName: string;
  branchName?: string;
  logger: Logger;
}): Promise<DetectedPullRequest | null> {
  const { session, workdir, repoFullName, logger } = options;

  // Resolve current branch name (reuse if already provided)
  const branchName = options.branchName ?? (await resolveBranchName(session, workdir, logger));

  if (!branchName) {
    return null;
  }

  try {
    const pushTarget = await resolveBranchPushTarget(session, workdir, branchName);
    if (!pushTarget) {
      logger.debug(`[pr-detector] Could not resolve a GitHub push target for branch ${branchName}`);
      return null;
    }

    const repoViewOutput = await session.exec(
      'gh',
      ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'],
      workdir,
      false
    );
    const repoView = GhRepoViewSchema.safeParse(JSON.parse(repoViewOutput.trim()));
    if (!repoView.success) {
      logger.debug(`[pr-detector] Failed to parse gh repo view output: ${repoView.error.message}`);
      return null;
    }
    const defaultBranch = repoView.data.defaultBranchRef?.name ?? null;
    if (!defaultBranch) {
      logger.debug(`[pr-detector] Could not resolve the repository default branch`);
      return null;
    }
    const baseRepoFullName = repoView.data.nameWithOwner.toLowerCase();
    if (branchName === defaultBranch && pushTarget.repoFullName === baseRepoFullName) {
      logger.debug(
        `[pr-detector] Skipping automatic PR detection on repository default branch ${branchName}`
      );
      return null;
    }

    const output = await session.exec(
      'gh',
      [
        'pr',
        'list',
        '--state',
        'open',
        '--head',
        branchName,
        '--json',
        'number,url,state,isDraft,headRefName,baseRefName,headRepository,headRepositoryOwner',
        '--limit',
        '5',
      ],
      workdir,
      false
    );

    const parsed = GhPrListSchema.safeParse(JSON.parse(output.trim()));
    if (!parsed.success) {
      logger.debug(`[pr-detector] Failed to parse gh pr list output: ${parsed.error.message}`);
      return null;
    }

    if (parsed.data.length === 0) {
      logger.debug(`[pr-detector] No PRs found for branch ${branchName}`);
      return null;
    }

    const pr = parsed.data.find(
      (candidate) =>
        candidate.state === 'OPEN' &&
        pullRequestHeadRepoFullName(candidate) === pushTarget.repoFullName
    );
    if (!pr) {
      logger.debug(
        `[pr-detector] No PRs for branch ${branchName} match push target ${pushTarget.repoFullName}`
      );
      return null;
    }

    // A draft PR is still `OPEN` in the GraphQL state; `isDraft` is the separate
    // flag GitHub uses to distinguish it, so check it before falling back to open.
    const status =
      pr.state === 'MERGED'
        ? 'merged'
        : pr.state === 'CLOSED'
          ? 'closed'
          : pr.isDraft
            ? 'draft'
            : 'open';

    // Derive repo from the PR URL to handle fork/upstream workflows correctly.
    // URL format: https://github.com/owner/repo/pull/123
    const derivedRepo = parseRepoFromPrUrl(pr.url);

    logger.debug(`[pr-detector] Found PR #${pr.number} (${status}) for branch ${branchName}`);

    return {
      repoFullName: derivedRepo ?? repoFullName,
      prNumber: pr.number,
      prUrl: pr.url,
      branch: branchName,
      baseBranch: pr.baseRefName,
      status,
    };
  } catch (error) {
    logger.debug(
      `[pr-detector] Failed to detect PR for branch ${branchName}: ${formatErrorMessage(error)}`
    );
    return null;
  }
}
