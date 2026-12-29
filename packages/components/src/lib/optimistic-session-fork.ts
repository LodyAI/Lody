import { atom } from 'jotai';
import type { createStore } from 'jotai';
import {
  LEGACY_SESSION_HISTORY_BACKEND,
  resolveProjectGitHubRepo,
  SessionStatusFactory,
  type ProjectRef,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import type { ConversationView } from '@/lib/conversation-view';

export type OptimisticForkPlacement = 'tab' | 'side-panel' | 'new-session' | 'worktree';

export function isStandaloneOptimisticForkPlacement(placement: OptimisticForkPlacement): boolean {
  return placement === 'worktree' || placement === 'new-session';
}

/** Terminal creation failures where retrying resends `session/fork`. */
export type OptimisticForkFailureOrigin = 'rpc' | 'worktree-saga';

/**
 * Type-enforced lifecycle invariants:
 * - `(docReady: true, metaReady: true)` is unrepresentable — it settles and leaves `active`.
 * - `(docReady: true, syncError: string)` is unrepresentable — real history supersedes sync errors.
 * - `failed` is strictly terminal creation failure (`rpc` | `worktree-saga`); recoverable
 *   post-commit room sync stalls live on `awaiting-ready.syncError` so `metaReady` and
 *   auto-recovery never split across parallel status variants.
 */
export type OptimisticForkStatus =
  | { readonly kind: 'requesting' }
  | {
      readonly kind: 'awaiting-ready';
      readonly docReady: false;
      readonly metaReady: boolean;
      readonly syncError: string | null;
    }
  | {
      readonly kind: 'awaiting-ready';
      readonly docReady: true;
      readonly metaReady: false;
      readonly syncError: null;
    }
  | {
      readonly kind: 'failed';
      readonly origin: OptimisticForkFailureOrigin;
      readonly errorMessage: string;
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
  readonly settled: Readonly<Record<string, boolean>>;
};

const MAX_SETTLED_OUTCOMES = 32;

const EMPTY_OPTIMISTIC_FORK_REGISTRY: OptimisticForkRegistry = {
  active: {},
  settled: {},
};

export const optimisticForkRegistryAtom = atom<OptimisticForkRegistry>(
  EMPTY_OPTIMISTIC_FORK_REGISTRY
);

export function getOptimisticForkError(status: OptimisticForkStatus): string | null {
  if (status.kind === 'failed') return status.errorMessage;
  if (status.kind === 'awaiting-ready') return status.syncError;
  return null;
}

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

function settleRecord(
  registry: OptimisticForkRegistry,
  targetSessionId: SessionId,
  ready: boolean
): OptimisticForkRegistry {
  const nextActive = { ...registry.active };
  delete nextActive[targetSessionId];
  return {
    active: nextActive,
    settled: recordSettledOutcome(registry.settled, targetSessionId, ready),
  };
}

function updateRecordStatus(
  registry: OptimisticForkRegistry,
  existing: OptimisticForkRecord,
  status: OptimisticForkStatus
): OptimisticForkRegistry {
  return {
    ...registry,
    active: {
      ...registry.active,
      [existing.targetSessionId]: { ...existing, status },
    },
  };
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
  if (!existing || existing.status.kind !== 'requesting') return registry;
  return updateRecordStatus(registry, existing, {
    kind: 'awaiting-ready',
    docReady: false,
    metaReady: options.metaReady === true,
    syncError: null,
  });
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
    return settleRecord(registry, targetSessionId, true);
  }
  return updateRecordStatus(registry, existing, {
    kind: 'awaiting-ready',
    docReady: true,
    metaReady: false,
    syncError: null,
  });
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
    return settleRecord(registry, targetSessionId, true);
  }
  return updateRecordStatus(registry, existing, {
    ...existing.status,
    metaReady: true,
  });
}

export function setOptimisticForkSyncError(
  registry: OptimisticForkRegistry,
  targetSessionId: SessionId,
  errorMessage: string | null
): OptimisticForkRegistry {
  const existing = registry.active[targetSessionId];
  if (!existing || existing.status.kind !== 'awaiting-ready' || existing.status.docReady) {
    return registry;
  }
  if (existing.status.syncError === errorMessage) {
    return registry;
  }
  return updateRecordStatus(registry, existing, {
    ...existing.status,
    syncError: errorMessage,
  });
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
  return updateRecordStatus(registry, existing, {
    kind: 'failed',
    errorMessage,
    origin,
  });
}

export function dismissOptimisticFork(
  registry: OptimisticForkRegistry,
  targetSessionId: SessionId
): OptimisticForkRegistry {
  if (!(targetSessionId in registry.active)) return registry;
  return settleRecord(registry, targetSessionId, false);
}

export function hasForkOriginNotice(
  view: Pick<ConversationView, 'indexOf'> | null | undefined,
  targetSessionId: SessionId
): boolean {
  if (!view) return false;
  return view.indexOf(`session-fork-origin:${targetSessionId}`) >= 0;
}

type JotaiStoreLike = Pick<ReturnType<typeof createStore>, 'get' | 'sub'>;

/**
 * Resolves `true` once the fork settles cleanly, or `false` immediately on any
 * visible failure (creation failure or sync error), dismiss, or abort so the
 * composer never stays wedged behind an error banner.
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
    if (getOptimisticForkError(record.status) !== null) return false;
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
  const base: SessionMeta = {
    id: options.targetSessionId,
    machineId: source.machineId,
    createdAt: new Date(now).toISOString(),
    lastMessageAt: now,
    title: source.title?.trim() || 'Untitled session',
    titleSource: 'generated',
    userId: options.requestedByUserId,
    status: SessionStatusFactory.idle(),
    isArchived: false,
    cliType: source.cliType,
    agentType: source.agentType,
    historyBackend: source.historyBackend ?? LEGACY_SESSION_HISTORY_BACKEND,
    agentConfigId: source.agentConfigId,
  };

  if (options.placement === 'worktree') {
    const targetProject: ProjectRef | undefined =
      source.project?.kind === 'local' ? { ...source.project, useWorktree: true } : source.project;
    return {
      ...base,
      project: targetProject,
      repoFullName: source.repoFullName ?? resolveProjectGitHubRepo(targetProject),
      baseBranch: source.branchName ?? source.baseBranch,
      isWorktree: true,
    };
  }

  if (options.placement === 'new-session') {
    return {
      ...base,
      ...(source.bot ? { bot: source.bot } : {}),
      project: source.project,
      repoFullName: source.repoFullName,
      baseBranch: source.baseBranch,
      branchName: source.branchName,
    };
  }

  return {
    ...base,
    project: source.project,
    repoFullName: source.repoFullName,
    baseBranch: source.baseBranch,
    branchName: source.branchName,
    isWorktree: source.isWorktree,
    parentSessionId: source.parentSessionId ?? source.id,
    ...(options.placement === 'side-panel' ? { childSessionPlacement: 'side-panel' as const } : {}),
  };
}
