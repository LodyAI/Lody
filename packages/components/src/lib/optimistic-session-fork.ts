import { atom } from 'jotai';
import type { createStore } from 'jotai';
import {
  LEGACY_SESSION_HISTORY_BACKEND,
  SessionStatusFactory,
  type ProjectRef,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import type { ConversationView } from '@/lib/conversation-view';

export type OptimisticForkPlacement = 'tab' | 'side-panel' | 'worktree';

export type OptimisticForkFailureOrigin = 'rpc' | 'worktree-saga' | 'sync';

export type OptimisticForkStatus =
  | { readonly kind: 'requesting' }
  | { readonly kind: 'awaiting-ready'; readonly docReady: boolean; readonly metaReady: boolean }
  | {
      readonly kind: 'failed';
      readonly errorMessage: string;
      readonly origin: OptimisticForkFailureOrigin;
    };

export type OptimisticForkRecord = {
  readonly targetSessionId: SessionId;
  readonly sourceSessionId: SessionId;
  readonly sourceRootSessionId: SessionId;
  readonly sourceTurnId: string;
  readonly sourceTitle: string;
  readonly source: SessionMeta;
  readonly placement: OptimisticForkPlacement;
  readonly optimisticMeta: SessionMeta;
  readonly status: OptimisticForkStatus;
};

export type OptimisticForkRegistry = {
  readonly active: Readonly<Record<string, OptimisticForkRecord>>;
  /** Bounded terminal outcomes so Send Gate distinguishes completed (true) from dismissed (false). */
  readonly settled: Readonly<Record<string, boolean>>;
};

const MAX_SETTLED_OUTCOMES = 32;

export const EMPTY_OPTIMISTIC_FORK_REGISTRY: OptimisticForkRegistry = {
  active: {},
  settled: {},
};

export const optimisticForkRegistryAtom = atom<OptimisticForkRegistry>(
  EMPTY_OPTIMISTIC_FORK_REGISTRY
);

function recordSettledOutcome(
  settled: Readonly<Record<string, boolean>>,
  targetSessionId: SessionId,
  ready: boolean
): Record<string, boolean> {
  const entries = Object.entries(settled).filter(([id]) => id !== targetSessionId);
  entries.push([targetSessionId, ready]);
  const trimmed =
    entries.length > MAX_SETTLED_OUTCOMES ? entries.slice(-MAX_SETTLED_OUTCOMES) : entries;
  return Object.fromEntries(trimmed);
}

export function startOptimisticFork(
  registry: OptimisticForkRegistry,
  input: Omit<OptimisticForkRecord, 'status'>
): OptimisticForkRegistry {
  const settled = { ...registry.settled };
  delete settled[input.targetSessionId];
  return {
    active: {
      ...registry.active,
      [input.targetSessionId]: {
        ...input,
        status: { kind: 'requesting' },
      },
    },
    settled,
  };
}

export function acceptOptimisticFork(
  registry: OptimisticForkRegistry,
  targetSessionId: SessionId,
  options: { metaReady?: boolean } = {}
): OptimisticForkRegistry {
  const existing = registry.active[targetSessionId];
  if (!existing) return registry;
  const docReady =
    existing.status.kind === 'awaiting-ready' ? existing.status.docReady : false;
  const metaReady =
    options.metaReady === true ||
    (existing.status.kind === 'awaiting-ready' && existing.status.metaReady);
  if (docReady && metaReady) {
    const nextActive = { ...registry.active };
    delete nextActive[targetSessionId];
    return {
      active: nextActive,
      settled: recordSettledOutcome(registry.settled, targetSessionId, true),
    };
  }
  return {
    ...registry,
    active: {
      ...registry.active,
      [targetSessionId]: {
        ...existing,
        status: { kind: 'awaiting-ready', docReady, metaReady },
      },
    },
  };
}

export function markOptimisticForkDocReady(
  registry: OptimisticForkRegistry,
  targetSessionId: SessionId
): OptimisticForkRegistry {
  const existing = registry.active[targetSessionId];
  if (!existing || existing.status.kind !== 'awaiting-ready' || existing.status.docReady) {
    return registry;
  }
  if (existing.status.metaReady) {
    const nextActive = { ...registry.active };
    delete nextActive[targetSessionId];
    return {
      active: nextActive,
      settled: recordSettledOutcome(registry.settled, targetSessionId, true),
    };
  }
  return {
    ...registry,
    active: {
      ...registry.active,
      [targetSessionId]: {
        ...existing,
        status: { kind: 'awaiting-ready', docReady: true, metaReady: false },
      },
    },
  };
}

export function markOptimisticForkMetaReady(
  registry: OptimisticForkRegistry,
  targetSessionId: SessionId
): OptimisticForkRegistry {
  const existing = registry.active[targetSessionId];
  if (!existing || existing.status.kind !== 'awaiting-ready' || existing.status.metaReady) {
    return registry;
  }
  if (existing.status.docReady) {
    const nextActive = { ...registry.active };
    delete nextActive[targetSessionId];
    return {
      active: nextActive,
      settled: recordSettledOutcome(registry.settled, targetSessionId, true),
    };
  }
  return {
    ...registry,
    active: {
      ...registry.active,
      [targetSessionId]: {
        ...existing,
        status: { kind: 'awaiting-ready', docReady: false, metaReady: true },
      },
    },
  };
}

export function failOptimisticFork(
  registry: OptimisticForkRegistry,
  targetSessionId: SessionId,
  errorMessage: string,
  origin: OptimisticForkFailureOrigin
): OptimisticForkRegistry {
  const existing = registry.active[targetSessionId];
  if (!existing) return registry;
  if (
    existing.status.kind === 'failed' &&
    existing.status.errorMessage === errorMessage &&
    existing.status.origin === origin
  ) {
    return registry;
  }
  return {
    ...registry,
    active: {
      ...registry.active,
      [targetSessionId]: {
        ...existing,
        status: { kind: 'failed', errorMessage, origin },
      },
    },
  };
}

export function dismissOptimisticFork(
  registry: OptimisticForkRegistry,
  targetSessionId: SessionId
): OptimisticForkRegistry {
  if (!(targetSessionId in registry.active)) return registry;
  const nextActive = { ...registry.active };
  delete nextActive[targetSessionId];
  return {
    active: nextActive,
    settled: recordSettledOutcome(registry.settled, targetSessionId, false),
  };
}

/** O(1) completion check: `SessionForkService` appends `session-fork-origin:<id>` last. */
export function hasForkOriginNotice(
  view: Pick<ConversationView, 'indexOf'> | null | undefined,
  targetSessionId: SessionId
): boolean {
  if (!view) return false;
  return view.indexOf(`session-fork-origin:${targetSessionId}`) >= 0;
}

type JotaiStoreLike = Pick<ReturnType<typeof createStore>, 'get' | 'sub'>;

/**
 * Wait until an optimistic fork settles (both doc history and session meta ready)
 * or fails/dismisses/aborts. Subscribes directly to the Jotai store with zero
 * module-level Maps so unmount/abort leaves no retained listeners.
 */
export function waitForOptimisticForkSettlement(
  store: JotaiStoreLike,
  targetSessionId: SessionId,
  signal?: AbortSignal
): Promise<boolean> {
  const readTerminal = (): boolean | null => {
    const registry = store.get(optimisticForkRegistryAtom);
    const record = registry.active[targetSessionId];
    if (!record) return registry.settled[targetSessionId] ?? true;
    if (record.status.kind === 'failed') return false;
    return null;
  };

  const immediate = readTerminal();
  if (immediate !== null) return Promise.resolve(immediate);
  if (signal?.aborted) return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ready: boolean) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      resolve(ready);
    };
    const onAbort = () => finish(false);
    const unsubscribe = store.sub(optimisticForkRegistryAtom, () => {
      const terminal = readTerminal();
      if (terminal !== null) finish(terminal);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    const recheck = readTerminal();
    if (recheck !== null) finish(recheck);
  });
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
