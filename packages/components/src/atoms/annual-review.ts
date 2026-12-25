import { atom } from 'jotai';
import { resolveSessionPullRequests, type SessionMeta } from '@lody/shared';
import type { AnnualReviewSessionInput } from '@/lib/annual-review';
import { isSessionInMyScope } from '@/lib/session-visibility';
import { docMetaCacheReadyAtom } from './doc-meta';
import { createSessionListAtom } from './session-meta-cache';

/** Bumped whenever an arrival card is dismissed so mounted prompts sync immediately. */
export const annualReviewDismissedVersionAtom = atom(0);

const EMPTY_SESSIONS: readonly AnnualReviewSessionInput[] = [];

function annualReviewSessionEqual(left: SessionMeta, right: SessionMeta): boolean {
  if (left === right) return true;
  return (
    left.id === right.id &&
    left.title === right.title &&
    left.createdAt === right.createdAt &&
    left.lastMessageAt === right.lastMessageAt &&
    left.machineId === right.machineId &&
    left.cliType === right.cliType &&
    left.agentType === right.agentType &&
    left.agentConfigId === right.agentConfigId &&
    left.parentSessionId === right.parentSessionId &&
    left.openedBySessionId === right.openedBySessionId &&
    left.scheduleId === right.scheduleId &&
    left.isWorktree === right.isWorktree &&
    left.isArchived === right.isArchived &&
    left.repoFullName === right.repoFullName &&
    left.lastModel?.modelId === right.lastModel?.modelId &&
    left.lastModel?.name === right.lastModel?.name &&
    left.diffStats?.allChange?.add === right.diffStats?.allChange?.add &&
    left.diffStats?.allChange?.del === right.diffStats?.allChange?.del &&
    left.pullRequests?.length === right.pullRequests?.length
  );
}

function projectAnnualReviewSession(
  _roomId: string,
  session: SessionMeta
): AnnualReviewSessionInput {
  const resolvedPrs = resolveSessionPullRequests(session);
  let mergedPrs = 0;
  let openPrs = 0;
  for (const pr of resolvedPrs) {
    if (pr.status === 'merged') mergedPrs += 1;
    else if (pr.status === 'open' || pr.status === 'draft') openPrs += 1;
  }
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    lastMessageAt: session.lastMessageAt,
    machineId: session.machineId,
    cliType: session.cliType,
    agentType: session.agentType,
    agentConfigId: session.agentConfigId,
    lastModel: session.lastModel,
    parentSessionId: session.parentSessionId,
    openedBySessionId: session.openedBySessionId,
    scheduleId: session.scheduleId,
    isWorktree: session.isWorktree,
    isArchived: session.isArchived,
    repoFullName: session.repoFullName,
    project: session.project,
    diffStats: session.diffStats,
    projectRun: session.projectRun,
    mergedPrs,
    openPrs,
    totalPrs: resolvedPrs.length,
  };
}

/**
 * Collects all non-pending sessions in the signed-in user's scope (including
 * child sessions so parallel delegation and fleet orchestration are represented).
 */
export const createAnnualReviewSessionsAtom = (userId: string | null) => {
  const listAtom = createSessionListAtom(
    (session) => isSessionInMyScope(session, userId),
    projectAnnualReviewSession,
    annualReviewSessionEqual,
    { includePending: false }
  );
  return atom((get): readonly AnnualReviewSessionInput[] => {
    if (!userId || !get(docMetaCacheReadyAtom)) return EMPTY_SESSIONS;
    return get(listAtom);
  });
};
