import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';
import type { PrStatus } from './schema';

export const BOT_WATCHED_PR_VERSION = 1 as const;
export const BOT_WATCHED_PR_KEY_MAX_CHARS = 320;

/**
 * External PR subscription (`['watchedPr', key]`) stored in the owning Bot's
 * lazy state Flock (`{workspaceId}:bot:{botKey}`) for `take_over_pr` /
 * `stop_watching_pr` and multi-PR stack tracking.
 */
export type BotWatchedPrDoc = {
  readonly v: 1;
  readonly key: string;
  readonly botId: BotId;
  readonly sourceSessionId: SessionId;
  readonly repoFullName: string;
  readonly prNumber: number;
  readonly url: string;
  readonly status: PrStatus;
  readonly title?: string;
  readonly headRef?: string;
  readonly baseRef?: string;
  readonly headSha?: string;
  readonly stackId?: string;
  readonly watchedAt: number;
  readonly updatedAt: number;
};

const GITHUB_REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

const isValidGitHubSegment = (segment: string): boolean =>
  segment.length > 0 &&
  segment.length <= 100 &&
  segment !== '.' &&
  segment !== '..' &&
  GITHUB_REPO_SEGMENT_RE.test(segment);

/**
 * Normalizes and strictly validates a GitHub `owner/repo` slug (rejecting path
 * traversal, query/fragment injection, percent-encoding, and non-repo paths)
 * before it is interpolated into any GitHub API URL.
 */
export const normalizeGitHubRepoFullName = (raw: string): string | null => {
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/^github\.com\//i, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const parts = cleaned.split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!owner || !repo || !isValidGitHubSegment(owner) || !isValidGitHubSegment(repo)) {
    return null;
  }
  return `${owner}/${repo}`;
};

export const buildWatchedPrKey = (repoFullName: string, prNumber: number): string =>
  `${repoFullName.trim().toLowerCase()}#${Math.floor(prNumber)}`;

export const parseGitHubPrCoordinate = (
  input: string | { readonly repo: string; readonly prNumber: number }
): { readonly repoFullName: string; readonly prNumber: number; readonly url: string } | null => {
  if (typeof input === 'object') {
    const repoFullName = normalizeGitHubRepoFullName(input.repo);
    if (!repoFullName || !Number.isSafeInteger(input.prNumber) || input.prNumber <= 0) return null;
    return {
      repoFullName,
      prNumber: input.prNumber,
      url: `https://github.com/${repoFullName}/pull/${input.prNumber}`,
    };
  }
  const match = input
    .trim()
    .match(/^https?:\/\/github\.com\/([^/\s?#]+)\/([^/\s?#]+)\/pull\/(\d+)(?:[/?#].*)?$/i);
  if (!match) return null;
  const repoFullName = normalizeGitHubRepoFullName(`${match[1]}/${match[2]}`);
  const prNumber = Number(match[3]);
  if (!repoFullName || !Number.isSafeInteger(prNumber) || prNumber <= 0) return null;
  return {
    repoFullName,
    prNumber,
    url: `https://github.com/${repoFullName}/pull/${prNumber}`,
  };
};

export const normalizeBotWatchedPrDoc = (
  raw: unknown,
  fallbackKey?: string
): BotWatchedPrDoc | undefined => {
  if (!isPlainRecord(raw) || raw.v !== BOT_WATCHED_PR_VERSION) return undefined;
  const repoFullName = normalizeBoundedText(raw.repoFullName, 200, { collapseWhitespace: true });
  const prNumber =
    typeof raw.prNumber === 'number' && Number.isSafeInteger(raw.prNumber) && raw.prNumber > 0
      ? raw.prNumber
      : undefined;
  const botId = normalizeBoundedText(raw.botId, 200, { collapseWhitespace: true });
  const sourceSessionId = normalizeBoundedText(raw.sourceSessionId, 200, {
    collapseWhitespace: true,
  });
  const url = normalizeBoundedText(raw.url, 500, { collapseWhitespace: true });
  if (!repoFullName || !prNumber || !botId || !sourceSessionId || !url) return undefined;
  const key = normalizeBoundedText(
    raw.key ?? fallbackKey ?? buildWatchedPrKey(repoFullName, prNumber),
    BOT_WATCHED_PR_KEY_MAX_CHARS,
    {
      collapseWhitespace: true,
    }
  );
  if (!key) return undefined;
  const status: PrStatus =
    raw.status === 'open' ||
    raw.status === 'draft' ||
    raw.status === 'merged' ||
    raw.status === 'closed'
      ? raw.status
      : 'open';
  const watchedAt = normalizeNonNegativeTimestamp(raw.watchedAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, watchedAt);
  const title = normalizeBoundedText(raw.title, 200, { collapseWhitespace: true });
  const headRef = normalizeBoundedText(raw.headRef, 200, { collapseWhitespace: true });
  const baseRef = normalizeBoundedText(raw.baseRef, 200, { collapseWhitespace: true });
  const headSha = normalizeBoundedText(raw.headSha, 128, { collapseWhitespace: true });
  const stackId = normalizeBoundedText(raw.stackId, 128, { collapseWhitespace: true });

  return {
    v: BOT_WATCHED_PR_VERSION,
    key,
    botId: botId as BotId,
    sourceSessionId: sourceSessionId as SessionId,
    repoFullName,
    prNumber,
    url,
    status,
    ...(title ? { title } : {}),
    ...(headRef ? { headRef } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(headSha ? { headSha } : {}),
    ...(stackId ? { stackId } : {}),
    watchedAt,
    updatedAt,
  };
};

export type BotPrStackGroup = {
  readonly repoFullName: string;
  readonly stackKey: string;
  readonly prs: readonly BotWatchedPrDoc[];
};

/**
 * Groups watched PRs into stacks using explicit `stackId` or chained
 * `baseRef -> headRef` relationships inside the same repository.
 */
export function groupWatchedPrStacks(prs: readonly BotWatchedPrDoc[]): BotPrStackGroup[] {
  const byRepo = new Map<string, BotWatchedPrDoc[]>();
  for (const pr of prs) {
    const bucket = byRepo.get(pr.repoFullName.toLowerCase()) ?? [];
    bucket.push(pr);
    byRepo.set(pr.repoFullName.toLowerCase(), bucket);
  }
  const groups: BotPrStackGroup[] = [];
  for (const repoPrs of byRepo.values()) {
    const repoFullName = repoPrs[0]!.repoFullName;
    const explicit = new Map<string, BotWatchedPrDoc[]>();
    const ungrouped: BotWatchedPrDoc[] = [];
    for (const pr of repoPrs) {
      if (pr.stackId) {
        const list = explicit.get(pr.stackId) ?? [];
        list.push(pr);
        explicit.set(pr.stackId, list);
      } else {
        ungrouped.push(pr);
      }
    }
    for (const [stackId, list] of explicit) {
      groups.push({
        repoFullName,
        stackKey: stackId,
        prs: [...list].sort((a, b) => a.prNumber - b.prNumber),
      });
    }
    if (ungrouped.length > 0) {
      const byHead = new Map<string, BotWatchedPrDoc>();
      for (const pr of ungrouped) {
        if (pr.headRef) byHead.set(pr.headRef, pr);
      }
      const rootOf = (pr: BotWatchedPrDoc): string => {
        let current = pr;
        const visited: string[] = [pr.key];
        const seen = new Set<string>([pr.key]);
        while (current.baseRef && byHead.has(current.baseRef)) {
          const parent = byHead.get(current.baseRef)!;
          if (seen.has(parent.key)) {
            // Canonicalize cycles by lexicographically smallest member key so
            // every member of a cycle maps into the same stack group.
            const cycleStart = visited.indexOf(parent.key);
            return visited.slice(cycleStart).sort()[0]!;
          }
          seen.add(parent.key);
          visited.push(parent.key);
          current = parent;
        }
        return current.baseRef || current.key;
      };
      const inferred = new Map<string, BotWatchedPrDoc[]>();
      for (const pr of ungrouped) {
        const root = rootOf(pr);
        const list = inferred.get(root) ?? [];
        list.push(pr);
        inferred.set(root, list);
      }
      for (const [stackKey, list] of inferred) {
        if (list.length === 0) continue;
        // Order bottom-to-top along base -> head chain.
        const headSet = new Set(list.map((pr) => pr.headRef).filter(Boolean));
        const ordered: BotWatchedPrDoc[] = [];
        const remaining = new Set(list);
        while (remaining.size > 0) {
          const next =
            [...remaining].find(
              (pr) =>
                !pr.baseRef ||
                !headSet.has(pr.baseRef) ||
                ordered.some((o) => o.headRef === pr.baseRef)
            ) ?? [...remaining][0]!;
          ordered.push(next);
          remaining.delete(next);
        }
        groups.push({ repoFullName, stackKey, prs: ordered });
      }
    }
  }
  return groups;
}
