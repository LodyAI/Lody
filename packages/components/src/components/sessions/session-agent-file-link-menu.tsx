import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import type { MachineId, SessionId, SessionMeta } from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useSessionFileActions } from '@/hooks/use-session-file-actions';
import { useCodeCollabRequestedRole } from '@/hooks/use-code-collab-requested-role';
import {
  useCodeCollabSessionFileProvider,
  useMachineOnDemandQueriesSupported,
} from '@/hooks/use-code-collab-session-file-provider';
import { createAgentFileLinkIndex, type AgentFileLinkIndex } from '@/lib/agent-file-link-index';
import type { SessionFileProviderEntry } from '@/lib/session-file-provider';
import { buildSessionFileRootMounts } from '@/lib/session-file-root-mounts';
import {
  checkMultiRootSessionPaths,
  createFileLinkPathCheckController,
} from '@/lib/code-collab-on-demand';
import { describeCodeCollabError, warnCodeCollab } from '@/lib/code-collab-debug';
import { AgentFileLinkContextMenuItemsContext } from '../ai-gui/markdown-renderer';
import { AgentFileLinkIndexContext } from '../ai-gui/agent-file-link-context';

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
  const machineOnDemandSupported = useMachineOnDemandQueriesSupported(machineId);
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
  const canCheckOnDemandRef = useRef(canCheckPathsOnDemand);
  canCheckOnDemandRef.current = canCheckPathsOnDemand;
  const checkDepsRef = useRef({
    runtime,
    machineId,
    sessionId: session.id as SessionId,
    ownerSessionId: (session.parentSessionId ?? session.id) as SessionId,
    mounts,
  });
  checkDepsRef.current = {
    runtime,
    machineId,
    sessionId: session.id as SessionId,
    ownerSessionId: (session.parentSessionId ?? session.id) as SessionId,
    mounts,
  };

  const { index, controller } = useMemo(() => {
    let nextIndex!: AgentFileLinkIndex;
    const nextController = createFileLinkPathCheckController({
      canCheckOnDemand: () => canCheckOnDemandRef.current,
      checkPaths: async (batch) => {
        const {
          runtime: activeRuntime,
          machineId: activeMachineId,
          sessionId,
          ownerSessionId,
          mounts: activeMounts,
        } = checkDepsRef.current;
        const checkFn = activeRuntime?.requestCodeCollabCheckPaths;
        if (!activeMachineId || !checkFn) return { existing: [], checkedMissing: [] };
        return await checkMultiRootSessionPaths({
          paths: batch,
          mounts: activeMounts,
          checkRoot: (rootId, requestPaths) =>
            checkFn(
              activeMachineId,
              {
                sessionId,
                ...(rootId === undefined ? {} : { rootId }),
                paths: [...requestPaths],
              },
              { ownerSessionId }
            ),
          onRootError: (_rootId, error) => {
            warnCodeCollab('conversation file-link check-paths failed', {
              sessionId,
              error: describeCodeCollabError(error),
            });
          },
        });
      },
      onConfirmed: (verified) => nextIndex.addExistingPaths(verified),
      onRequireLegacyFallback: () => setRequestedScope(scope),
    });
    nextIndex = createAgentFileLinkIndex((relativePath) => nextController.observe(relativePath));
    return { index: nextIndex, controller: nextController };
  }, [scope]);

  useEffect(() => () => controller.dispose(), [controller]);

  useEffect(() => {
    if (canCheckPathsOnDemand) {
      controller.scheduleUnchecked();
    }
  }, [canCheckPathsOnDemand, controller]);

  const shouldMountLegacyFlockSource =
    isVisible && requestedScope === scope && !canCheckPathsOnDemand;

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
