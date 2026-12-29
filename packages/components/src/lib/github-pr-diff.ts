import type { GitHostKind, GitHubPullRequestCommit, GitHubPullRequestFile } from '@lody/shared';

export interface PrLineStats {
  additions: number;
  deletions: number;
}

export type PrCommitSelection =
  | { type: 'all' }
  | { type: 'commit'; sha: string }
  | { type: 'range'; startSha: string; endSha: string };

export interface PrCompareRange {
  from: string;
  to: string;
  historical: boolean;
}

/** Resolve the immutable refs used for a PR Changes selection. */
export function resolvePrCompareRange(input: {
  baseRef: string;
  baseSha?: string;
  headSha: string;
  commits: readonly GitHubPullRequestCommit[];
  selection: PrCommitSelection;
}): PrCompareRange {
  const fallback = {
    from: input.baseSha || input.baseRef,
    to: input.headSha,
    historical: false,
  };
  if (input.selection.type === 'all') return fallback;

  const findCommit = (sha: string) => input.commits.find((commit) => commit.sha === sha);
  if (input.selection.type === 'commit') {
    const commit = findCommit(input.selection.sha);
    if (!commit) return fallback;
    return {
      from: commit.parentSha || input.baseSha || input.baseRef,
      to: commit.sha,
      historical: true,
    };
  }

  const start = findCommit(input.selection.startSha);
  const end = findCommit(input.selection.endSha);
  if (!start || !end) return fallback;
  const startIndex = input.commits.indexOf(start);
  const endIndex = input.commits.indexOf(end);
  if (startIndex < 0 || endIndex < startIndex) return fallback;
  return {
    from: start.parentSha || input.baseSha || input.baseRef,
    to: end.sha,
    historical: true,
  };
}

export function sumPrFileStats(files: readonly GitHubPullRequestFile[]): PrLineStats {
  return files.reduce(
    (total, file) => ({
      additions: total.additions + file.additions,
      deletions: total.deletions + file.deletions,
    }),
    { additions: 0, deletions: 0 }
  );
}

/**
 * Resolve PR/MR-wide line stats for summary and tab headers.
 * GitLab's single-MR REST response omits line counts (kept as `0, 0` on the wire
 * for mixed-version client compatibility), so placeholder `+0 −0` is withheld
 * until all-commits diffs load and preserved while inspecting a single commit.
 */
export function resolvePrLineStats(input: {
  provider: GitHostKind;
  pr?: { additions: number | null; deletions: number | null } | null;
  changes?: {
    state: 'idle' | 'loading' | 'ready' | 'error';
    selectionType: PrCommitSelection['type'];
    files: readonly GitHubPullRequestFile[];
  } | null;
  cachedAllChangesStats?: PrLineStats | null;
}): PrLineStats | null {
  const { provider, pr, changes, cachedAllChangesStats } = input;
  if (!pr) return null;
  if (provider !== 'gitlab') {
    return pr.additions != null && pr.deletions != null
      ? { additions: pr.additions, deletions: pr.deletions }
      : null;
  }
  if (changes?.state === 'ready' && changes.selectionType === 'all') {
    return sumPrFileStats(changes.files);
  }
  if (cachedAllChangesStats) {
    return cachedAllChangesStats;
  }
  if ((pr.additions ?? 0) > 0 || (pr.deletions ?? 0) > 0) {
    return { additions: pr.additions ?? 0, deletions: pr.deletions ?? 0 };
  }
  return null;
}
