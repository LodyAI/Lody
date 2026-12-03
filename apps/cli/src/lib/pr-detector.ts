import { z } from 'zod';
import { Logger } from '@/utils/logger';
import { formatErrorMessage } from '@/utils/format-error';
import type { ISession } from '@/session/session-manager';
import { resolveGitBranch } from '@/lib/git/resolve-git-branch-name';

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

function parseRepoOwner(repoFullName: string): string | null {
  const match = repoFullName.trim().match(/^([^/\s]+)\/[^/\s]+$/);
  return match?.[1]?.toLowerCase() ?? null;
}

const GhPrListItemSchema = z.object({
  number: z.number(),
  url: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  headRefName: z.string(),
  baseRefName: z.string(),
  /**
   * Missing only when gh cannot resolve the head repository. A parent-repository
   * query needs it to separate this fork's PR from a same-named branch opened by
   * another fork.
   */
  headRepositoryOwner: z.object({ login: z.string() }).nullish(),
});

const GhPrListSchema = z.array(GhPrListItemSchema);

type GhPrListItem = z.infer<typeof GhPrListItemSchema>;

const GhRepoViewSchema = z.object({
  nameWithOwner: z.string().optional(),
  parent: z
    .object({
      name: z.string(),
      owner: z.object({ login: z.string() }),
    })
    .nullish(),
});

const GH_PR_FIELDS = [
  'number',
  'url',
  'state',
  'isDraft',
  'headRefName',
  'headRepositoryOwner',
  'baseRefName',
].join(',');

/**
 * Fork parent per project repository: a daemon probes each repository once.
 * `null` records "not a fork"; a failed probe stays uncached so it retries.
 */
const forkParentByRepo = new Map<string, string | null>();

/** The cache is process-wide, so tests that reuse a repo name reset it. */
export function resetPrDetectorRepoCacheForTests(): void {
  forkParentByRepo.clear();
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

async function listPullRequestsForHead(options: {
  session: ISession;
  workdir: string;
  repoFullName: string;
  branchName: string;
  logger: Logger;
}): Promise<GhPrListItem[] | null> {
  const { session, workdir, repoFullName, branchName, logger } = options;
  try {
    // Always name the repository: without `--repo`, gh answers for whatever
    // repository the local clone resolves to, which may not be the one Lody
    // tracks (a fork checkout, or a user-level `gh repo set-default`).
    const output = await session.exec(
      'gh',
      [
        'pr',
        'list',
        '--repo',
        repoFullName,
        '--head',
        branchName,
        '--json',
        GH_PR_FIELDS,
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
    return parsed.data;
  } catch (error) {
    logger.debug(
      `[pr-detector] Failed to list PRs in ${repoFullName} for branch ${branchName}: ${formatErrorMessage(error)}`
    );
    return null;
  }
}

/**
 * Resolve the parent of a fork repository from GitHub.
 *
 * A fork's pull requests live in the parent repository. `gh pr list --head`
 * cannot select them from the fork: it forwards the whole value as a branch
 * name, so a cross-repository head (`owner:branch`) matches nothing
 * (cli/cli#10945). The remaining way to ask is a query against the parent
 * itself, which needs its full name.
 */
async function resolveForkParentRepo(options: {
  session: ISession;
  workdir: string;
  repoFullName: string;
  logger: Logger;
}): Promise<string | null> {
  const { session, workdir, repoFullName, logger } = options;
  const cached = forkParentByRepo.get(repoFullName);
  if (cached !== undefined) {
    return cached;
  }

  try {
    const output = await session.exec(
      'gh',
      ['repo', 'view', repoFullName, '--json', 'nameWithOwner,parent'],
      workdir,
      false
    );
    const parsed = GhRepoViewSchema.safeParse(JSON.parse(output.trim()));
    if (!parsed.success) {
      logger.debug(`[pr-detector] Failed to parse gh repo view output: ${parsed.error.message}`);
      return null;
    }

    const parent = parsed.data.parent;
    const parentFullName = parent ? `${parent.owner.login}/${parent.name}` : null;
    const resolved =
      parentFullName && parentFullName.toLowerCase() !== repoFullName.toLowerCase()
        ? parentFullName
        : null;
    forkParentByRepo.set(repoFullName, resolved);
    return resolved;
  } catch (error) {
    logger.debug(
      `[pr-detector] Could not resolve the fork parent of ${repoFullName}: ${formatErrorMessage(error)}`
    );
    return null;
  }
}

/**
 * Collect this branch's PR candidates, preferring the project repository and
 * falling back to the fork's parent repository.
 */
async function findPrCandidates(options: {
  session: ISession;
  workdir: string;
  repoFullName: string;
  branchName: string;
  logger: Logger;
}): Promise<{ candidates: GhPrListItem[]; searchedRepos: string[] }> {
  const { session, workdir, repoFullName, branchName, logger } = options;
  const searchedRepos = [repoFullName];

  // Own PRs of the project repository always win over parent-repository ones.
  const projectCandidates = await listPullRequestsForHead({
    session,
    workdir,
    repoFullName,
    branchName,
    logger,
  });
  if (projectCandidates?.length) {
    return { candidates: projectCandidates, searchedRepos };
  }

  const parentRepoFullName = await resolveForkParentRepo({
    session,
    workdir,
    repoFullName,
    logger,
  });
  if (!parentRepoFullName) {
    return { candidates: [], searchedRepos };
  }

  searchedRepos.push(parentRepoFullName);
  const headOwners = new Set<string>();
  for (const repo of [repoFullName, parentRepoFullName]) {
    const owner = parseRepoOwner(repo);
    if (owner) {
      headOwners.add(owner);
    }
  }

  const parentCandidates = await listPullRequestsForHead({
    session,
    workdir,
    repoFullName: parentRepoFullName,
    branchName,
    logger,
  });
  // The parent receives same-named branches from unrelated forks, so keep
  // only heads that belong to this project or to the parent itself.
  return {
    candidates: (parentCandidates ?? []).filter((pr) => {
      const login = pr.headRepositoryOwner?.login?.toLowerCase();
      return login !== undefined && headOwners.has(login);
    }),
    searchedRepos,
  };
}

/**
 * Detect if the current branch has an associated PR using the `gh` CLI.
 *
 * Runs `gh pr list --repo <repo> --head <branch> --json ... --limit 5` against
 * the project repository. When that repository is a fork and holds no PR for
 * the branch, it asks the fork's parent repository, because that is where a
 * cross-repository PR from a fork lives.
 *
 * Returns the first open PR found, or null if none.
 */
export async function detectPullRequestForBranch(options: {
  session: ISession;
  workdir: string;
  repoFullName: string;
  branchName?: string;
  logger: Logger;
}): Promise<DetectedPullRequest | null> {
  const { session, workdir, logger } = options;
  const repoFullName = options.repoFullName.trim();

  // Resolve current branch name (reuse if already provided)
  const branchName = options.branchName ?? (await resolveBranchName(session, workdir, logger));

  if (!branchName) {
    return null;
  }

  const { candidates, searchedRepos } = await findPrCandidates({
    session,
    workdir,
    repoFullName,
    branchName,
    logger,
  });

  if (candidates.length === 0) {
    logger.debug(
      `[pr-detector] No PRs found for branch ${branchName} in ${searchedRepos.join(', ')}`
    );
    return null;
  }

  // Prefer open PRs, fall back to first result
  const openPr = candidates.find((pr) => pr.state === 'OPEN');
  const pr = openPr ?? candidates[0];
  if (!pr) {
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

  // Derive repo from the PR URL so a cross-repository PR records the repository
  // GitHub actually hosts it in (the parent), not the fork checkout.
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
}
