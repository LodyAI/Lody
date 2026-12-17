import { Effect } from 'effect';
import { WorktreeGit, worktreeGitLayer } from '@/session/worktree/git-execution';

const WORKDIR_GIT_PROBE_TIMEOUT_MS = 1_500;

export type WorkdirGitStatus = {
  readonly branchName?: string;
  readonly detached: boolean;
  readonly headCommit?: string;
  readonly remoteBranch?: string;
  readonly aheadCount?: number;
  readonly dirty: boolean;
  readonly dirtyFileCount: number;
};

/** Pure parser for `git status --porcelain=v2 --branch`. */
export function parseGitStatusPorcelainV2Branch(stdout: string): WorkdirGitStatus {
  let branchName: string | undefined;
  let detached = false;
  let headCommit: string | undefined;
  let remoteBranch: string | undefined;
  let aheadCount: number | undefined;
  let dirtyFileCount = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (rawLine.startsWith('# ')) {
      if (rawLine.startsWith('# branch.oid ')) {
        const oid = rawLine.slice('# branch.oid '.length).trim();
        if (oid && oid !== '(initial)') headCommit = oid.slice(0, 7);
      } else if (rawLine.startsWith('# branch.head ')) {
        const head = rawLine.slice('# branch.head '.length).trim();
        if (head === '(detached)') detached = true;
        else if (head) branchName = head;
      } else if (rawLine.startsWith('# branch.upstream ')) {
        const upstream = rawLine.slice('# branch.upstream '.length).trim();
        if (upstream) remoteBranch = upstream;
      } else if (rawLine.startsWith('# branch.ab ')) {
        const match = /^# branch\.ab \+(\d+) -\d+/.exec(rawLine);
        if (match) aheadCount = Number.parseInt(match[1]!, 10);
      }
      continue;
    }
    dirtyFileCount += 1;
  }

  return {
    ...(branchName ? { branchName } : {}),
    detached,
    ...(headCommit ? { headCommit } : {}),
    ...(remoteBranch ? { remoteBranch } : {}),
    ...(aheadCount !== undefined ? { aheadCount } : {}),
    dirty: dirtyFileCount > 0,
    dirtyFileCount,
  };
}

export const probeWorkdirGitStatusEffect = (
  workdir: string | undefined
): Effect.Effect<WorkdirGitStatus | undefined, never, WorktreeGit> => {
  if (!workdir) return Effect.succeed(undefined);
  return Effect.gen(function* () {
    const git = yield* WorktreeGit;
    const stdout = yield* git.run({
      cwd: workdir,
      args: ['status', '--porcelain=v2', '--branch'],
      timeout: WORKDIR_GIT_PROBE_TIMEOUT_MS,
    });
    return parseGitStatusPorcelainV2Branch(stdout);
  }).pipe(
    // Catch only typed Git command/execution failures; preserve ProcessReleaseFailed defects.
    Effect.catchTags({
      WorktreeGitCommandFailed: () => Effect.succeed(undefined),
      WorktreeGitExecutionFailed: () => Effect.succeed(undefined),
    })
  );
};

/**
 * Observe live git state of a Session working directory in a single bounded
 * subprocess over `WorktreeGit` (preserving `ProcessReleaseFailed` defects).
 */
export const probeWorkdirGitStatus = (
  workdir: string | undefined
): Promise<WorkdirGitStatus | undefined> =>
  workdir
    ? Effect.runPromise(
        probeWorkdirGitStatusEffect(workdir).pipe(Effect.provide(worktreeGitLayer()))
      )
    : Promise.resolve(undefined);
