import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';
import type { PrStatus } from './schema';

export const BOT_WATCHED_PR_VERSION = 1 as const;
export const BOT_WATCHED_PR_KEY_MAX_CHARS = 320;
export const DEFAULT_BOT_PR_WATCH_MAX_CI_CONFLICT_CYCLES = 3;
export const DEFAULT_BOT_PR_WATCH_MAX_COMMENT_WAKES = 10;

export type BotPrCommentPolicy = 'none' | 'allowlist' | 'all';
export type BotPrWatchPauseReason = 'human_takeover' | 'ci_conflict_cap' | 'comment_cap' | 'manual';

export type BotPrWatchGuard = {
  readonly enabled: boolean;
  readonly draftFailClosed: true;
  readonly botCommentPolicy: BotPrCommentPolicy;
  readonly botAllowlist?: readonly string[];
  readonly maxCiConflictCycles: number;
  readonly ciConflictCyclesUsed: number;
  readonly maxCommentWakes: number;
  readonly commentWakesUsed: number;
  readonly awaitingPush: boolean;
  readonly pausedReason?: BotPrWatchPauseReason;
  readonly pausedAt?: number;
};

export function createDefaultBotPrWatchGuard(
  overrides?: Partial<Omit<BotPrWatchGuard, 'draftFailClosed'>>
): BotPrWatchGuard {
  const maxCi =
    typeof overrides?.maxCiConflictCycles === 'number' &&
    Number.isFinite(overrides.maxCiConflictCycles) &&
    overrides.maxCiConflictCycles > 0
      ? Math.min(20, Math.floor(overrides.maxCiConflictCycles))
      : DEFAULT_BOT_PR_WATCH_MAX_CI_CONFLICT_CYCLES;
  const maxComment =
    typeof overrides?.maxCommentWakes === 'number' &&
    Number.isFinite(overrides.maxCommentWakes) &&
    overrides.maxCommentWakes > 0
      ? Math.min(50, Math.floor(overrides.maxCommentWakes))
      : DEFAULT_BOT_PR_WATCH_MAX_COMMENT_WAKES;
  const botCommentPolicy: BotPrCommentPolicy =
    overrides?.botCommentPolicy === 'all' ||
    overrides?.botCommentPolicy === 'allowlist' ||
    overrides?.botCommentPolicy === 'none'
      ? overrides.botCommentPolicy
      : 'none';
  const allowlist = overrides?.botAllowlist
    ?.map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return {
    enabled: overrides?.enabled ?? true,
    draftFailClosed: true,
    botCommentPolicy,
    ...(allowlist && allowlist.length > 0 ? { botAllowlist: [...new Set(allowlist)] } : {}),
    maxCiConflictCycles: maxCi,
    ciConflictCyclesUsed: Math.max(0, Math.floor(overrides?.ciConflictCyclesUsed ?? 0)),
    maxCommentWakes: maxComment,
    commentWakesUsed: Math.max(0, Math.floor(overrides?.commentWakesUsed ?? 0)),
    awaitingPush: overrides?.awaitingPush === true,
    ...(overrides?.pausedReason ? { pausedReason: overrides.pausedReason } : {}),
    ...(typeof overrides?.pausedAt === 'number' && overrides.pausedAt > 0
      ? { pausedAt: Math.floor(overrides.pausedAt) }
      : {}),
  };
}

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
  readonly watchGuard?: BotPrWatchGuard;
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
  const rawGuard = isPlainRecord(raw.watchGuard) ? raw.watchGuard : undefined;
  const pausedReason: BotPrWatchPauseReason | undefined =
    rawGuard?.pausedReason === 'human_takeover' ||
    rawGuard?.pausedReason === 'ci_conflict_cap' ||
    rawGuard?.pausedReason === 'comment_cap' ||
    rawGuard?.pausedReason === 'manual'
      ? rawGuard.pausedReason
      : undefined;
  const watchGuard = rawGuard
    ? createDefaultBotPrWatchGuard({
        enabled: typeof rawGuard.enabled === 'boolean' ? rawGuard.enabled : true,
        botCommentPolicy:
          rawGuard.botCommentPolicy === 'all' ||
          rawGuard.botCommentPolicy === 'allowlist' ||
          rawGuard.botCommentPolicy === 'none'
            ? rawGuard.botCommentPolicy
            : 'none',
        botAllowlist: Array.isArray(rawGuard.botAllowlist)
          ? rawGuard.botAllowlist.filter((v): v is string => typeof v === 'string')
          : undefined,
        maxCiConflictCycles:
          typeof rawGuard.maxCiConflictCycles === 'number'
            ? rawGuard.maxCiConflictCycles
            : undefined,
        ciConflictCyclesUsed:
          typeof rawGuard.ciConflictCyclesUsed === 'number'
            ? rawGuard.ciConflictCyclesUsed
            : undefined,
        maxCommentWakes:
          typeof rawGuard.maxCommentWakes === 'number' ? rawGuard.maxCommentWakes : undefined,
        commentWakesUsed:
          typeof rawGuard.commentWakesUsed === 'number' ? rawGuard.commentWakesUsed : undefined,
        awaitingPush: rawGuard.awaitingPush === true,
        pausedReason,
        pausedAt: typeof rawGuard.pausedAt === 'number' ? rawGuard.pausedAt : undefined,
      })
    : undefined;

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
    ...(watchGuard ? { watchGuard } : {}),
    watchedAt,
    updatedAt,
  };
};

const KNOWN_REVIEW_BOT_LOGINS = new Set([
  'github-actions[bot]',
  'dependabot[bot]',
  'renovate[bot]',
  'codecov[bot]',
  'vercel[bot]',
  'coderabbitai[bot]',
  'copilot[bot]',
  'devin-ai-integration[bot]',
  'cursor[bot]',
  'greptile-apps[bot]',
  'sonarcloud[bot]',
]);

export function isLikelyAutomatedReviewBot(author: string, isBotAccount?: boolean): boolean {
  if (isBotAccount === true) return true;
  const normalized = author.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.endsWith('[bot]')) return true;
  return KNOWN_REVIEW_BOT_LOGINS.has(normalized);
}

export type BotPrWatchDecision = {
  readonly shouldWake: boolean;
  readonly reason:
    | 'ok'
    | 'paused'
    | 'draft_fail_closed'
    | 'terminal_status'
    | 'bot_comment_ignored'
    | 'human_takeover'
    | 'ci_conflict_cap'
    | 'comment_cap';
  readonly nextGuard: BotPrWatchGuard;
};

/**
 * Pure 4-layer circuit breaker for automatic PR watching:
 * 1. Draft fail-closed (`status !== 'open'` never wakes; draft -> open resets comment wakes)
 * 2. External push detection (`headSha` changed while `!awaitingPush` -> `human_takeover` pause)
 * 3. CI / conflict cycle cap (default 3 cycles -> `ci_conflict_cap` pause)
 * 4. Comment-only wake cap (see `evaluateBotPrCommentEvent`, default 10 wakes -> `comment_cap`)
 */
export function evaluateBotPrWatchObservation(
  doc: Pick<BotWatchedPrDoc, 'status' | 'headSha' | 'watchGuard'>,
  obs: {
    readonly status: PrStatus;
    readonly headSha?: string;
    readonly hasConflict?: boolean;
    readonly ciFailed?: boolean;
  },
  now: number
): BotPrWatchDecision {
  const guard = doc.watchGuard ?? createDefaultBotPrWatchGuard();
  if (obs.status === 'merged' || obs.status === 'closed') {
    return { shouldWake: false, reason: 'terminal_status', nextGuard: guard };
  }
  if (!guard.enabled) {
    return { shouldWake: false, reason: 'paused', nextGuard: guard };
  }
  if (obs.status !== 'open') {
    return { shouldWake: false, reason: 'draft_fail_closed', nextGuard: guard };
  }

  let nextGuard: BotPrWatchGuard = guard;
  if (doc.status === 'draft') {
    nextGuard = { ...nextGuard, commentWakesUsed: 0 };
  }

  const headChanged = Boolean(obs.headSha && doc.headSha && obs.headSha !== doc.headSha);
  if (headChanged) {
    if (!nextGuard.awaitingPush) {
      return {
        shouldWake: false,
        reason: 'human_takeover',
        nextGuard: {
          ...nextGuard,
          enabled: false,
          pausedReason: 'human_takeover',
          pausedAt: now,
        },
      };
    }
    nextGuard = {
      ...nextGuard,
      awaitingPush: false,
      commentWakesUsed: 0,
    };
  }

  if (obs.hasConflict || obs.ciFailed) {
    const nextCycles = nextGuard.ciConflictCyclesUsed + 1;
    if (nextCycles > nextGuard.maxCiConflictCycles) {
      return {
        shouldWake: false,
        reason: 'ci_conflict_cap',
        nextGuard: {
          ...nextGuard,
          enabled: false,
          ciConflictCyclesUsed: nextCycles,
          pausedReason: 'ci_conflict_cap',
          pausedAt: now,
        },
      };
    }
    nextGuard = {
      ...nextGuard,
      ciConflictCyclesUsed: nextCycles,
    };
  }

  return { shouldWake: true, reason: 'ok', nextGuard };
}

export function evaluateBotPrCommentEvent(
  doc: Pick<BotWatchedPrDoc, 'status' | 'watchGuard'>,
  comment: { readonly author: string; readonly isBotAccount?: boolean },
  now: number
): BotPrWatchDecision {
  const guard = doc.watchGuard ?? createDefaultBotPrWatchGuard();
  if (doc.status === 'merged' || doc.status === 'closed') {
    return { shouldWake: false, reason: 'terminal_status', nextGuard: guard };
  }
  if (!guard.enabled) {
    return { shouldWake: false, reason: 'paused', nextGuard: guard };
  }
  if (doc.status !== 'open') {
    return { shouldWake: false, reason: 'draft_fail_closed', nextGuard: guard };
  }
  if (isLikelyAutomatedReviewBot(comment.author, comment.isBotAccount)) {
    const normalizedAuthor = comment.author.trim().toLowerCase();
    const allowed =
      guard.botCommentPolicy === 'all' ||
      (guard.botCommentPolicy === 'allowlist' &&
        (guard.botAllowlist?.includes(normalizedAuthor) ?? false));
    if (!allowed) {
      return { shouldWake: false, reason: 'bot_comment_ignored', nextGuard: guard };
    }
  }
  const nextWakes = guard.commentWakesUsed + 1;
  if (nextWakes > guard.maxCommentWakes) {
    return {
      shouldWake: false,
      reason: 'comment_cap',
      nextGuard: {
        ...guard,
        enabled: false,
        commentWakesUsed: nextWakes,
        pausedReason: 'comment_cap',
        pausedAt: now,
      },
    };
  }
  return {
    shouldWake: true,
    reason: 'ok',
    nextGuard: {
      ...guard,
      commentWakesUsed: nextWakes,
    },
  };
}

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
