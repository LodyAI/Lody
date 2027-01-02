import { normalizeGitHubRepoFullName } from './bot-watched-prs';
import {
  isPlainRecord,
  normalizeBoundedText,
  normalizeNonNegativeTimestamp,
} from './bot-normalize';
import type { BotId, SessionId } from './ids';
import type { GitHubMergeMethod } from './session-comment-types';

export const BOT_AUTO_MERGE_FENCE_VERSION = 1 as const;
export const BOT_AUTO_MERGE_FENCE_STATUSES = ['pending', 'approved', 'revoked'] as const;
export type BotAutoMergeFenceStatus = (typeof BOT_AUTO_MERGE_FENCE_STATUSES)[number];

export interface BotAutoMergeFenceDoc {
  readonly v: 1;
  readonly id: string;
  readonly botId: BotId;
  readonly sourceSessionId?: SessionId;
  readonly repoFullName: string;
  readonly baseBranch: string;
  readonly mergeMethod: GitHubMergeMethod;
  readonly requireChecksPass: true;
  readonly maxLineCount?: number;
  readonly reason?: string;
  readonly status: BotAutoMergeFenceStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly approvedAt?: number;
  readonly revokedAt?: number;
}

const FENCE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export const normalizeBotAutoMergeFenceId = (raw: unknown): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return FENCE_ID_RE.test(trimmed) ? trimmed : undefined;
};

export const buildAutoMergeFenceSubjectRef = (fenceId: string): string =>
  `auto_merge_fence:${fenceId}`;

export const parseAutoMergeFenceSubjectRef = (
  subjectRef: string | null | undefined
): string | null => {
  if (!subjectRef || !subjectRef.startsWith('auto_merge_fence:')) return null;
  const id = normalizeBotAutoMergeFenceId(subjectRef.slice('auto_merge_fence:'.length));
  return id ?? null;
};

export const normalizeBotAutoMergeFenceDoc = (
  raw: unknown,
  fallbackId?: string
): BotAutoMergeFenceDoc | undefined => {
  if (!isPlainRecord(raw)) return undefined;
  if (raw.v !== undefined && raw.v !== BOT_AUTO_MERGE_FENCE_VERSION) return undefined;
  const id = normalizeBotAutoMergeFenceId(raw.id ?? fallbackId);
  const botId = normalizeBoundedText(raw.botId, 200) as BotId | undefined;
  const repoFullName =
    typeof raw.repoFullName === 'string'
      ? normalizeGitHubRepoFullName(raw.repoFullName)
      : undefined;
  const baseBranch = normalizeBoundedText(raw.baseBranch, 200);
  const mergeMethod: GitHubMergeMethod | undefined =
    raw.mergeMethod === 'squash' || raw.mergeMethod === 'merge' || raw.mergeMethod === 'rebase'
      ? raw.mergeMethod
      : undefined;
  const status: BotAutoMergeFenceStatus | undefined =
    raw.status === 'pending' || raw.status === 'approved' || raw.status === 'revoked'
      ? raw.status
      : undefined;
  if (!id || !botId || !repoFullName || !baseBranch || !mergeMethod || !status) return undefined;

  const sourceSessionId = normalizeBoundedText(raw.sourceSessionId, 200) as SessionId | undefined;
  const maxLineCount =
    typeof raw.maxLineCount === 'number' &&
    Number.isFinite(raw.maxLineCount) &&
    raw.maxLineCount > 0
      ? Math.floor(raw.maxLineCount)
      : undefined;
  const reason = normalizeBoundedText(raw.reason, 400);
  const createdAt = normalizeNonNegativeTimestamp(raw.createdAt, 0);
  const updatedAt = normalizeNonNegativeTimestamp(raw.updatedAt, createdAt);
  const approvedAt =
    typeof raw.approvedAt === 'number' && Number.isFinite(raw.approvedAt) && raw.approvedAt > 0
      ? raw.approvedAt
      : undefined;
  const revokedAt =
    typeof raw.revokedAt === 'number' && Number.isFinite(raw.revokedAt) && raw.revokedAt > 0
      ? raw.revokedAt
      : undefined;

  return {
    v: BOT_AUTO_MERGE_FENCE_VERSION,
    id,
    botId,
    ...(sourceSessionId ? { sourceSessionId } : {}),
    repoFullName,
    baseBranch,
    mergeMethod,
    requireChecksPass: true,
    ...(maxLineCount !== undefined ? { maxLineCount } : {}),
    ...(reason ? { reason } : {}),
    status,
    createdAt,
    updatedAt,
    ...(approvedAt !== undefined ? { approvedAt } : {}),
    ...(revokedAt !== undefined ? { revokedAt } : {}),
  };
};

export interface AutoMergeFenceMatchCandidate {
  readonly repoFullName: string;
  readonly baseBranch: string;
  readonly mergeMethod: GitHubMergeMethod;
  readonly checksPassed: boolean;
  readonly lineCount?: number;
}

/**
 * Returns the first owner-approved fence matching this pull request's exact
 * repository, base branch, merge strategy, passing-CI requirement, and optional
 * diff line budget. Never matches pending or revoked fences.
 */
export function matchApprovedAutoMergeFence(
  fences: readonly BotAutoMergeFenceDoc[],
  candidate: AutoMergeFenceMatchCandidate
): BotAutoMergeFenceDoc | null {
  if (!candidate.checksPassed) return null;
  const repo = normalizeGitHubRepoFullName(candidate.repoFullName);
  const base = candidate.baseBranch.trim();
  if (!repo || !base) return null;

  for (const fence of fences) {
    if (fence.status !== 'approved') continue;
    if (fence.repoFullName.toLowerCase() !== repo.toLowerCase()) continue;
    if (fence.baseBranch !== base && fence.baseBranch !== '*') continue;
    if (fence.mergeMethod !== candidate.mergeMethod) continue;
    if (
      fence.maxLineCount !== undefined &&
      (candidate.lineCount === undefined || candidate.lineCount > fence.maxLineCount)
    ) {
      continue;
    }
    return fence;
  }
  return null;
}
