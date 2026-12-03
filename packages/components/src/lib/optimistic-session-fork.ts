import { atom } from 'jotai';
import {
  LEGACY_SESSION_HISTORY_BACKEND,
  SessionStatusFactory,
  type ProjectRef,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';

export type OptimisticForkPlacement = 'tab' | 'side-panel' | 'worktree';
export type OptimisticForkPhase = 'requesting' | 'awaiting-history' | 'failed';

export type OptimisticForkHandle = {
  readonly targetSessionId: SessionId;
  readonly sourceSessionId: SessionId;
  readonly sourceTurnId: string;
  readonly sourceTitle: string;
  readonly placement: OptimisticForkPlacement;
  readonly phase: OptimisticForkPhase;
  readonly optimisticMeta: SessionMeta;
  readonly errorMessage?: string;
  waitUntilReady(): Promise<boolean>;
  onRetry(): void;
  onDismiss(): void;
};

export type OptimisticWorktreeForkRecord = {
  readonly targetSessionId: SessionId;
  readonly sourceSessionId: SessionId;
  readonly sourceRootSessionId: SessionId;
  readonly sourceTurnId: string;
  readonly sourceTitle: string;
  readonly source: SessionMeta;
  readonly phase: OptimisticForkPhase;
  readonly optimisticMeta: SessionMeta;
  readonly errorMessage?: string;
};

export const optimisticWorktreeForksAtom = atom<Record<string, OptimisticWorktreeForkRecord>>({});

type DeferredResolver = {
  readonly promise: Promise<boolean>;
  resolve(ready: boolean): void;
  settled: boolean;
};

const forkReadyWaiters = new Map<SessionId, DeferredResolver>();

export function createForkReadyWaiter(targetSessionId: SessionId): Promise<boolean> {
  const existing = forkReadyWaiters.get(targetSessionId);
  if (existing && !existing.settled) {
    return existing.promise;
  }
  let resolveFn!: (ready: boolean) => void;
  const promise = new Promise<boolean>((resolve) => {
    resolveFn = resolve;
  });
  const entry: DeferredResolver = {
    promise,
    settled: false,
    resolve(ready: boolean) {
      if (entry.settled) return;
      entry.settled = true;
      resolveFn(ready);
    },
  };
  forkReadyWaiters.set(targetSessionId, entry);
  return promise;
}

export function getForkReadyWaiter(targetSessionId: SessionId): Promise<boolean> {
  return forkReadyWaiters.get(targetSessionId)?.promise ?? Promise.resolve(true);
}

export function settleForkReadyWaiter(targetSessionId: SessionId, ready: boolean): void {
  const entry = forkReadyWaiters.get(targetSessionId);
  if (!entry) return;
  entry.resolve(ready);
  forkReadyWaiters.delete(targetSessionId);
}

export function buildOptimisticForkMeta(
  source: SessionMeta,
  options: {
    targetSessionId: SessionId;
    placement: OptimisticForkPlacement;
    requestedByUserId: string;
    now?: number;
  }
): SessionMeta {
  const now = options.now ?? Date.now();
  const title = source.title?.trim() || 'Untitled session';
  const historyBackend = source.historyBackend ?? LEGACY_SESSION_HISTORY_BACKEND;

  if (options.placement === 'worktree') {
    const targetProject: ProjectRef | undefined =
      source.project?.kind === 'local' ? { ...source.project, useWorktree: true } : source.project;
    const targetRepoFullName =
      source.repoFullName ??
      (targetProject?.kind === 'github'
        ? targetProject.repoFullName
        : targetProject?.githubRepoFullName);
    return {
      id: options.targetSessionId,
      machineId: source.machineId,
      createdAt: new Date(now).toISOString(),
      lastMessageAt: now,
      title,
      titleSource: 'generated',
      userId: options.requestedByUserId,
      status: SessionStatusFactory.idle(),
      isArchived: false,
      cliType: source.cliType,
      agentType: source.agentType,
      historyBackend,
      agentConfigId: source.agentConfigId,
      project: targetProject,
      repoFullName: targetRepoFullName,
      baseBranch: source.branchName ?? source.baseBranch,
      isWorktree: true,
    };
  }

  const parentSessionId = source.parentSessionId ?? source.id;
  return {
    id: options.targetSessionId,
    machineId: source.machineId,
    createdAt: new Date(now).toISOString(),
    lastMessageAt: now,
    title,
    titleSource: 'generated',
    userId: options.requestedByUserId,
    status: SessionStatusFactory.idle(),
    isArchived: false,
    cliType: source.cliType,
    agentType: source.agentType,
    historyBackend,
    agentConfigId: source.agentConfigId,
    project: source.project,
    repoFullName: source.repoFullName,
    baseBranch: source.baseBranch,
    branchName: source.branchName,
    isWorktree: source.isWorktree,
    parentSessionId,
    ...(options.placement === 'side-panel' ? { childSessionPlacement: 'side-panel' as const } : {}),
  };
}
