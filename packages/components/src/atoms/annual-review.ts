import { atom } from 'jotai';
import { resolveSessionPullRequests, type SessionMeta } from '@lody/shared';
import type { StorySessionInput } from '@/lib/annual-review';
import { isSessionInMyScope } from '@/lib/session-visibility';
import { docMetaCacheReadyAtom } from './doc-meta';
import { createSessionListAtom } from './session-meta-cache';

/** Whether the story lies open over the workspace. */
export const annualReviewOpenAtom = atom(false);

/** Middle of what was pressed to open it, in window pixels. The story comes out of there. */
export const annualReviewOriginAtom = atom<{ readonly x: number; readonly y: number } | null>(null);

/** Opens the story from the pressed element, or from nowhere in particular. */
export const openAnnualReviewAtom = atom(null, (_get, set, pressed?: Element) => {
  const rect = pressed?.getBoundingClientRect();
  set(
    annualReviewOriginAtom,
    rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : null
  );
  set(annualReviewOpenAtom, true);
});

/** Bumped whenever an arrival card is dismissed so mounted prompts sync immediately. */
export const annualReviewDismissedVersionAtom = atom(0);

const EMPTY_SESSIONS: readonly StorySessionInput[] = [];

function sameStoryInput(left: SessionMeta, right: SessionMeta): boolean {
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
    left.repoFullName === right.repoFullName &&
    left.project === right.project &&
    left.projectRun === right.projectRun &&
    left.lastModel?.modelId === right.lastModel?.modelId &&
    left.diffStats?.allChange?.add === right.diffStats?.allChange?.add &&
    left.diffStats?.allChange?.del === right.diffStats?.allChange?.del &&
    left.pullRequests === right.pullRequests
  );
}

function projectRunMembers(session: SessionMeta) {
  return Object.values(session.projectRun?.members ?? {});
}

function projectName(session: SessionMeta): string | undefined {
  const { project } = session;
  const fullName =
    session.repoFullName ||
    projectRunMembers(session).find((member) => member.repoFullName)?.repoFullName ||
    (project?.kind === 'github' && project.repoFullName) ||
    (project?.kind === 'local' && project.githubRepoFullName) ||
    (project && project.kind !== 'github' && project.remoteRepo?.repoPath);
  return (fullName || '').trim().split('/').pop() || undefined;
}

function changedLines(session: SessionMeta): number {
  const all = session.diffStats?.allChange;
  const total = (all?.add ?? 0) + (all?.del ?? 0);
  if (total > 0) return total;
  return projectRunMembers(session).reduce(
    (sum, member) => sum + (member.diff?.add ?? 0) + (member.diff?.del ?? 0),
    0
  );
}

function toStoryInput(_roomId: string, session: SessionMeta): StorySessionInput {
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    lastMessageAt: session.lastMessageAt,
    machineId: session.machineId,
    cliType: session.cliType,
    agentType: session.agentType,
    agentConfigId: session.agentConfigId,
    modelId: session.lastModel?.modelId,
    parentSessionId: session.parentSessionId,
    openedBySessionId: session.openedBySessionId,
    scheduleId: session.scheduleId,
    isWorktree: session.isWorktree,
    project: projectName(session),
    localProjectId: session.project?.kind === 'local' ? session.project.localProjectId : undefined,
    lines: changedLines(session),
    mergedPrUrls: resolveSessionPullRequests(session)
      .filter((pr) => pr.status === 'merged')
      .map((pr) => pr.url),
  };
}

/** Every session of the signed-in user, including the ones agents and schedules opened. */
export const createStorySessionsAtom = (userId: string | null) => {
  const listAtom = createSessionListAtom(
    (session) => isSessionInMyScope(session, userId),
    toStoryInput,
    sameStoryInput,
    { includePending: false }
  );
  return atom((get): readonly StorySessionInput[] => {
    if (!userId || !get(docMetaCacheReadyAtom)) return EMPTY_SESSIONS;
    return get(listAtom);
  });
};
