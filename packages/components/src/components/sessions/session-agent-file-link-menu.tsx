import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import {
  CODE_COLLAB_ON_DEMAND_QUERY_LIMITS,
  getMachineRoomId,
  machineSupportsCodeCollabOnDemandQueries,
  type MachineId,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { machineMetaAtomFamily } from '@/atoms/doc-meta';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useSessionFileActions } from '@/hooks/use-session-file-actions';
import { useCodeCollabRequestedRole } from '@/hooks/use-code-collab-requested-role';
import { useCodeCollabSessionFileProvider } from '@/hooks/use-code-collab-session-file-provider';
import { createAgentFileLinkIndex, type AgentFileLinkIndex } from '@/lib/agent-file-link-index';
import type { SessionFileProviderEntry } from '@/lib/session-file-provider';
import {
  buildSessionFileRootMounts,
  toSessionFileRequestPath,
} from '@/lib/session-file-root-mounts';
import { describeCodeCollabError, warnCodeCollab } from '@/lib/code-collab-debug';
import { AgentFileLinkContextMenuItemsContext } from '../ai-gui/markdown-renderer';
import { AgentFileLinkIndexContext } from '../ai-gui/agent-file-link-context';

const CHECK_PATHS_BATCH_DELAY_MS = 16;
const NEGATIVE_CHECK_TTL_MS = 10_000;

function FileLinkIndexSource({
  session,
  workspaceId,
  index,
}: {
  session: SessionMeta;
  workspaceId?: string | null;
  index: AgentFileLinkIndex;
}) {
  const requestedRole = useCodeCollabRequestedRole();
  const [failed, setFailed] = useState(false);
  const { provider, status, error } = useCodeCollabSessionFileProvider({
    sessionId: session.id,
    machineId: session.machineId,
    workspaceId,
    requestedRole,
    enabled: !failed,
    debugLabel: 'conversation:file-links',
  });
  useEffect(() => {
    if (status === 'error') {
      // This optional borrower must not pin a failed resource for Files/Changes.
      // Hiding and showing the conversation mounts a fresh attempt.
      warnCodeCollab('conversation file-link index unavailable', {
        sessionId: session.id,
        error: describeCodeCollabError(error),
      });
      setFailed(true);
    }
    if (!provider || (status !== 'ready' && status !== 'empty')) {
      index.setFiles([]);
      return undefined;
    }
    let active = true;
    const update = (files: readonly SessionFileProviderEntry[]) => {
      if (active) index.setFiles(files);
    };
    const unsubscribe = provider.subscribeFiles?.(update);
    if (!provider.subscribeFiles) void provider.listFiles().then(update, () => update([]));
    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [error, index, provider, session.id, status]);
  return null;
}

/**
 * Gives one conversation surface only the Markdown file-link actions its own
 * Session authorizes. In particular, a side Session must never inherit its
 * opener's local Electron capability or workspace path.
 */
export function SessionAgentFileLinkMenuProvider({
  session,
  workspaceId,
  isVisible = true,
  children,
}: {
  readonly session: SessionMeta;
  readonly workspaceId?: string | null;
  readonly isVisible?: boolean;
  readonly children: ReactNode;
}) {
  const { buildMarkdownLinkMenuItems } = useSessionFileActions({ session });
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const machineId = session.machineId as MachineId | undefined;
  const machineOnDemandSupported = useAtomValue(
    useMemo(
      () =>
        selectAtom(
          machineMetaAtomFamily(machineId ? getMachineRoomId(machineId) : '__none__'),
          (meta) => Boolean(meta && machineSupportsCodeCollabOnDemandQueries(meta))
        ),
      [machineId]
    )
  );
  const canCheckPathsOnDemand = Boolean(
    isVisible && machineId && machineOnDemandSupported && runtime?.requestCodeCollabCheckPaths
  );
  const mounts = useMemo(
    () => buildSessionFileRootMounts(session.projectRun),
    [session.projectRun]
  );
  const scope = JSON.stringify([
    workspaceId,
    session.id,
    session.machineId,
    session.parentSessionId,
  ]);
  const [requestedScope, setRequestedScope] = useState<string>();
  const [fallbackToFlockScope, setFallbackToFlockScope] = useState<string>();
  const canCheckOnDemandRef = useRef(canCheckPathsOnDemand);
  canCheckOnDemandRef.current = canCheckPathsOnDemand;
  const checkDepsRef = useRef({
    runtime,
    machineId,
    sessionId: session.id as SessionId,
    ownerSessionId: (session.parentSessionId ?? session.id) as SessionId,
    mounts,
    scope,
  });
  checkDepsRef.current = {
    runtime,
    machineId,
    sessionId: session.id as SessionId,
    ownerSessionId: (session.parentSessionId ?? session.id) as SessionId,
    mounts,
    scope,
  };

  const { index, scheduleUnchecked, disposeIndex } = useMemo(() => {
    let disposed = false;
    const seenPaths = new Set<string>();
    const pendingPaths = new Set<string>();
    const inFlightPaths = new Set<string>();
    const confirmedPaths = new Set<string>();
    const negativeCheckedAt = new Map<string, number>();
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let nextIndex!: AgentFileLinkIndex;

    const flushPendingChecks = () => {
      flushTimer = null;
      if (disposed) return;
      const {
        runtime: activeRuntime,
        machineId: activeMachineId,
        sessionId,
        ownerSessionId,
        mounts: activeMounts,
        scope: activeScope,
      } = checkDepsRef.current;
      const checkFn = activeRuntime?.requestCodeCollabCheckPaths;
      if (!canCheckOnDemandRef.current || !activeMachineId || !checkFn) return;
      const batch = [...pendingPaths];
      pendingPaths.clear();
      if (batch.length === 0) return;
      for (const displayPath of batch) {
        inFlightPaths.add(displayPath);
      }

      const maxPerRpc = CODE_COLLAB_ON_DEMAND_QUERY_LIMITS.maxCheckPaths;
      const chunks: string[][] = [];
      for (let offset = 0; offset < batch.length; offset += maxPerRpc) {
        chunks.push(batch.slice(offset, offset + maxPerRpc));
      }

      void (async () => {
        try {
          for (const chunk of chunks) {
            const byRoot = new Map<
              string | undefined,
              { readonly requestPaths: string[]; readonly displayByRequest: Map<string, string[]> }
            >();
            for (const displayPath of chunk) {
              const target = toSessionFileRequestPath(displayPath, activeMounts);
              let group = byRoot.get(target.rootId);
              if (!group) {
                group = { requestPaths: [], displayByRequest: new Map() };
                byRoot.set(target.rootId, group);
              }
              let list = group.displayByRequest.get(target.path);
              if (!list) {
                list = [];
                group.displayByRequest.set(target.path, list);
                group.requestPaths.push(target.path);
              }
              list.push(displayPath);
            }

            let sawUnsupported = false;
            const verified: string[] = [];
            const checkedNegative: string[] = [];
            await Promise.all(
              [...byRoot.entries()].map(async ([rootId, group]) => {
                try {
                  const response = await checkFn(
                    activeMachineId,
                    {
                      sessionId,
                      ...(rootId === undefined ? {} : { rootId }),
                      paths: group.requestPaths,
                    },
                    { ownerSessionId }
                  );
                  if (response === null) {
                    // Timeout or temporarily unreachable while capability is known: leave paths retryable.
                    return;
                  }
                  if (response.status !== 'ok') {
                    const code = String(response.code);
                    if (code === 'unsupported' || code === 'method_unavailable') {
                      sawUnsupported = true;
                    }
                    return;
                  }
                  const existingSet = new Set(response.existing);
                  for (const [reqPath, displayPaths] of group.displayByRequest) {
                    if (existingSet.has(reqPath)) {
                      for (const displayPath of displayPaths) verified.push(displayPath);
                    } else {
                      for (const displayPath of displayPaths) checkedNegative.push(displayPath);
                    }
                  }
                } catch (error: unknown) {
                  warnCodeCollab('conversation file-link check-paths failed', {
                    sessionId,
                    error: describeCodeCollabError(error),
                  });
                }
              })
            );
            if (disposed || checkDepsRef.current.scope !== activeScope) return;
            const checkedAtMs = Date.now();
            for (const displayPath of verified) {
              confirmedPaths.add(displayPath);
              negativeCheckedAt.delete(displayPath);
            }
            for (const displayPath of checkedNegative) {
              if (!confirmedPaths.has(displayPath)) {
                negativeCheckedAt.set(displayPath, checkedAtMs);
              }
            }
            if (verified.length > 0) {
              nextIndex.addExistingPaths(verified);
            }
            if (sawUnsupported) {
              setFallbackToFlockScope(activeScope);
              setRequestedScope(activeScope);
              return;
            }
          }
        } finally {
          for (const displayPath of batch) {
            inFlightPaths.delete(displayPath);
          }
        }
      })();
    };

    const enqueuePath = (relativePath: string) => {
      if (confirmedPaths.has(relativePath) || inFlightPaths.has(relativePath)) return;
      const lastNegativeAt = negativeCheckedAt.get(relativePath);
      if (lastNegativeAt !== undefined && Date.now() - lastNegativeAt < NEGATIVE_CHECK_TTL_MS) {
        return;
      }
      pendingPaths.add(relativePath);
      if (flushTimer === null) {
        flushTimer = setTimeout(flushPendingChecks, CHECK_PATHS_BATCH_DELAY_MS);
      }
    };

    nextIndex = createAgentFileLinkIndex((relativePath) => {
      if (relativePath) seenPaths.add(relativePath);
      if (canCheckOnDemandRef.current && relativePath) {
        enqueuePath(relativePath);
        return;
      }
      setRequestedScope(scope);
    });

    return {
      index: nextIndex,
      scheduleUnchecked: () => {
        if (!canCheckOnDemandRef.current || disposed) return;
        for (const relativePath of seenPaths) {
          enqueuePath(relativePath);
        }
      },
      disposeIndex: () => {
        disposed = true;
        pendingPaths.clear();
        inFlightPaths.clear();
        if (flushTimer !== null) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
      },
    };
  }, [scope]);

  useEffect(() => disposeIndex, [disposeIndex]);

  useEffect(() => {
    if (canCheckPathsOnDemand) {
      scheduleUnchecked();
    }
  }, [canCheckPathsOnDemand, scheduleUnchecked]);

  const shouldMountLegacyFlockSource =
    isVisible &&
    requestedScope === scope &&
    (!canCheckPathsOnDemand || fallbackToFlockScope === scope);

  return (
    <AgentFileLinkContextMenuItemsContext.Provider value={buildMarkdownLinkMenuItems}>
      <AgentFileLinkIndexContext.Provider value={index}>
        {children}
        {shouldMountLegacyFlockSource ? (
          <FileLinkIndexSource session={session} workspaceId={workspaceId} index={index} />
        ) : null}
      </AgentFileLinkIndexContext.Provider>
    </AgentFileLinkContextMenuItemsContext.Provider>
  );
}
