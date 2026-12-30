import type { useStore } from 'jotai';
import {
  getSessionRoomId,
  isLoroRepoDocDeleted,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import type { RepoArchiveTreeTargets } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { toast } from '@/lib/toast';

type JotaiStore = Pick<ReturnType<typeof useStore>, 'get'>;

/** Duration (ms) for one-click Settle / Archive undo toasts. */
export const SETTLE_UNDO_TOAST_DURATION_MS = 5_000;

/**
 * The fields Later, Settle and Move to Focus write; Undo puts them back. Settling
 * a pinned conversation also unpins it, so the pin travels with them.
 */
export type StatusFields = Pick<
  SessionMeta,
  'snoozedUntil' | 'settledAt' | 'focusRestoredAt' | 'isPinned' | 'pinSectionId'
>;

export const statusFieldsOf = (meta: Partial<SessionMeta> | undefined): StatusFields => ({
  snoozedUntil: typeof meta?.snoozedUntil === 'number' ? meta.snoozedUntil : undefined,
  settledAt: typeof meta?.settledAt === 'number' ? meta.settledAt : undefined,
  focusRestoredAt: typeof meta?.focusRestoredAt === 'number' ? meta.focusRestoredAt : undefined,
  isPinned: meta?.isPinned === true ? true : undefined,
  pinSectionId: meta?.isPinned === true ? (meta.pinSectionId ?? undefined) : undefined,
});

const sameFields = (a: StatusFields, b: StatusFields) =>
  a.snoozedUntil === b.snoozedUntil &&
  a.settledAt === b.settledAt &&
  a.focusRestoredAt === b.focusRestoredAt &&
  a.isPinned === b.isPinned &&
  a.pinSectionId === b.pinSectionId;

/** Undo writes back only the conversations whose status fields the action changed. */
export function planStatusUndo(
  before: ReadonlyMap<string, StatusFields>,
  after: ReadonlyMap<string, StatusFields>
): Array<{ sessionId: string; patch: StatusFields }> {
  const writes: Array<{ sessionId: string; patch: StatusFields }> = [];
  for (const [sessionId, prior] of before) {
    const current = after.get(sessionId);
    if (current && !sameFields(prior, current)) writes.push({ sessionId, patch: prior });
  }
  return writes;
}

const reportToastError = (error: unknown) => {
  toast.error(error instanceof Error ? error.message : String(error));
};

async function readSingleSessionMeta(
  runtime: WorkspaceRuntime,
  sessionId: SessionId
): Promise<SessionMeta | undefined> {
  const entry = await runtime.repo.getDocMeta(getSessionRoomId(sessionId));
  if (isLoroRepoDocDeleted(entry)) return undefined;
  const meta = entry?.meta as SessionMeta | undefined;
  return meta?.id ? meta : undefined;
}

async function readScopedSessionTargets(
  runtime: WorkspaceRuntime,
  sessionId: SessionId,
  includeOpenedSessions: boolean,
  prefetchedTargets?: RepoArchiveTreeTargets
): Promise<readonly SessionMeta[]> {
  if (runtime.pendingSends?.hasPendingCreation(sessionId) === true) {
    const existing = await readSingleSessionMeta(runtime, sessionId);
    if (!existing) return [];
    if (!includeOpenedSessions) return [existing];
  }
  if (!includeOpenedSessions) {
    if (
      prefetchedTargets &&
      prefetchedTargets.runtime === runtime &&
      prefetchedTargets.rootId === sessionId
    ) {
      const root = prefetchedTargets.targets.find((meta) => meta.id === sessionId);
      return root ? [root] : [];
    }
    const existing = await readSingleSessionMeta(runtime, sessionId);
    return existing ? [existing] : [];
  }
  return runtime.readSessionOperationTargets(sessionId, 'archive-tree');
}

async function rereadStatusFields(
  runtime: WorkspaceRuntime,
  ids: Iterable<string>
): Promise<Map<string, StatusFields>> {
  const entries = await Promise.all(
    [...ids].map(async (id) => {
      const entry = await runtime.repo.getDocMeta(getSessionRoomId(id as SessionId));
      return [
        id,
        isLoroRepoDocDeleted(entry) ? undefined : statusFieldsOf(entry?.meta as SessionMeta),
      ] as const;
    })
  );
  return new Map(
    entries.filter((entry): entry is readonly [string, StatusFields] => entry[1] !== undefined)
  );
}

/**
 * Returns the subset of pre-captured unarchived root/opened sessions that the
 * Archive action actually marked archived, with the target root first so Undo
 * restores them all.
 */
export async function resolveArchivedUndoIds(
  runtime: WorkspaceRuntime,
  rootSessionId: SessionId,
  candidateIds: readonly SessionId[]
): Promise<SessionId[]> {
  if (candidateIds.length === 0) return [];
  const archived = await Promise.all(
    candidateIds.map(async (id) => {
      const entry = await runtime.repo.getDocMeta(getSessionRoomId(id));
      if (isLoroRepoDocDeleted(entry)) return undefined;
      return (entry?.meta as SessionMeta | undefined)?.isArchived === true ? id : undefined;
    })
  );
  const confirmed = archived.filter((id): id is SessionId => id !== undefined);
  if (confirmed.length === 0) return [];
  const ordered = confirmed.filter((id) => id !== rootSessionId);
  return confirmed.includes(rootSessionId) ? [rootSessionId, ...ordered] : ordered;
}

async function runUndoWrites<T>({
  items,
  store,
  runtime,
  apply,
}: {
  items: readonly T[];
  store: JotaiStore;
  runtime: WorkspaceRuntime;
  apply: (item: T) => Promise<void>;
}): Promise<void> {
  let firstError: unknown;
  for (const item of items) {
    if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
    try {
      await apply(item);
    } catch (error: unknown) {
      if (firstError === undefined) firstError = error;
    }
  }
  if (firstError !== undefined && store.get(activeWorkspaceRuntimeAtom) === runtime) {
    throw firstError;
  }
}

function showSessionUndoToast({
  id,
  notice,
  undoLabel,
  store,
  runtime,
  onUndo,
  onError = reportToastError,
}: {
  id: string;
  notice: string;
  undoLabel: string;
  store: JotaiStore;
  runtime: WorkspaceRuntime;
  onUndo: () => Promise<void>;
  onError?: (error: unknown) => void;
}): void {
  if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
  let undoing = false;
  toast(notice, {
    id,
    duration: SETTLE_UNDO_TOAST_DURATION_MS,
    action: {
      label: undoLabel,
      onClick: () => {
        if (undoing) return;
        undoing = true;
        toast.dismiss(id);
        if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
        void onUndo().catch(onError);
      },
    },
  });
}

/**
 * Wraps a confirmed Settle / Snooze action so Undo captures the exact post-modal
 * scope, guards workspace switches, and rolls back every changed status/pin field.
 */
export async function runStatusActionWithUndo({
  store,
  sessionId,
  includeOpenedSessions,
  run,
  updateSessionMetadata,
  notice,
  undoLabel,
  onError,
}: {
  store: JotaiStore;
  sessionId: SessionId;
  includeOpenedSessions: boolean;
  run: () => Promise<void>;
  updateSessionMetadata: (sessionId: SessionId, patch: Record<string, unknown>) => Promise<void>;
  notice: string;
  undoLabel: string;
  onError?: (error: unknown) => void;
}): Promise<void> {
  const currentRuntime = store.get(activeWorkspaceRuntimeAtom);
  let before = new Map<string, StatusFields>();
  if (currentRuntime) {
    try {
      const targets = await readScopedSessionTargets(
        currentRuntime,
        sessionId,
        includeOpenedSessions
      );
      before = new Map(targets.map((meta) => [meta.id, statusFieldsOf(meta)]));
    } catch {
      // Undo snapshot failures must never block the primary status action.
      before = new Map();
    }
  }
  await run();
  if (
    !currentRuntime ||
    before.size === 0 ||
    store.get(activeWorkspaceRuntimeAtom) !== currentRuntime
  ) {
    return;
  }
  try {
    const after = await rereadStatusFields(currentRuntime, before.keys());
    if (store.get(activeWorkspaceRuntimeAtom) !== currentRuntime) return;
    const undo = planStatusUndo(before, after);
    if (undo.length === 0) return;
    showSessionUndoToast({
      id: `status-undo:${sessionId}`,
      notice,
      undoLabel,
      store,
      runtime: currentRuntime,
      onError,
      onUndo: () =>
        runUndoWrites({
          items: undo,
          store,
          runtime: currentRuntime,
          apply: (write) => updateSessionMetadata(write.sessionId as SessionId, write.patch),
        }),
    });
  } catch {
    // Post-action undo inspection is best-effort once the status update succeeded.
  }
}

/**
 * Wraps a confirmed Archive action so Undo captures the exact post-modal
 * unarchived root/opened sessions (excluding direct child tabs restored with their
 * root), guards workspace switches, and never blocks post-archive navigation.
 */
export async function runArchiveActionWithUndo({
  store,
  sessionId,
  options,
  archiveSession,
  restoreSession,
  notice,
  undoLabel,
  onError,
}: {
  store: JotaiStore;
  sessionId: SessionId;
  options?: { includeOpenedSessions?: boolean; prefetchedTargets?: RepoArchiveTreeTargets };
  archiveSession: (
    sessionId: SessionId,
    options?: { includeOpenedSessions?: boolean; prefetchedTargets?: RepoArchiveTreeTargets }
  ) => Promise<void>;
  restoreSession: (sessionId: SessionId) => Promise<void>;
  notice: string;
  undoLabel: string;
  onError?: (error: unknown) => void;
}): Promise<void> {
  const currentRuntime = store.get(activeWorkspaceRuntimeAtom);
  let candidateIds: SessionId[] = [];
  if (currentRuntime) {
    try {
      const targets = await readScopedSessionTargets(
        currentRuntime,
        sessionId,
        options?.includeOpenedSessions === true,
        options?.prefetchedTargets
      );
      for (const meta of targets) {
        if (meta.isArchived === true) continue;
        if (meta.id !== sessionId && meta.parentSessionId) continue;
        candidateIds.push(meta.id);
      }
    } catch {
      // Undo snapshot failures must never block archiving.
      candidateIds = [];
    }
  }
  await archiveSession(sessionId, options);
  if (
    !currentRuntime ||
    candidateIds.length === 0 ||
    store.get(activeWorkspaceRuntimeAtom) !== currentRuntime
  ) {
    return;
  }
  try {
    const restoreIds = await resolveArchivedUndoIds(currentRuntime, sessionId, candidateIds);
    if (restoreIds.length === 0 || store.get(activeWorkspaceRuntimeAtom) !== currentRuntime) {
      return;
    }
    showSessionUndoToast({
      id: `archive-undo:${sessionId}`,
      notice,
      undoLabel,
      store,
      runtime: currentRuntime,
      onError,
      onUndo: () =>
        runUndoWrites({
          items: restoreIds,
          store,
          runtime: currentRuntime,
          apply: (id) => restoreSession(id),
        }),
    });
  } catch {
    // Post-archive undo lookup is best-effort and must never prevent caller navigation.
  }
}
