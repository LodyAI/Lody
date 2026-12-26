import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useAtomValue } from 'jotai';
import type { MachineId, SessionId, SessionMeta } from '@lody/shared';
import { activeWorkspaceRuntimeAtom } from '@/atoms/runtime';
import { useSessionFileActions } from '@/hooks/use-session-file-actions';
import { useStableCallback } from '@/hooks/use-stable-callback';
import type { LocalFileLinkModifierClickEvent } from '@/lib/session-file-actions';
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
import { checkV3MultiRootSessionPaths, CodeCollabV3ContextClient } from '@/lib/code-collab-v3';
import { describeCodeCollabError, warnCodeCollab } from '@/lib/code-collab-debug';
import { AgentFileLinkContextMenuItemsContext } from '../ai-gui/markdown-renderer';
import {
  AgentFileLinkIndexContext,
  AgentFileLinkModifierClickContext,
} from '../ai-gui/agent-file-link-context';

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
  const { buildMarkdownLinkMenuItems, handleMarkdownLinkModifierClick } = useSessionFileActions({
    session,
  });
  const stableHandleMarkdownLinkModifierClick = useStableCallback(
    (href: string, event: LocalFileLinkModifierClickEvent) =>
      handleMarkdownLinkModifierClick?.(href, event) ?? false
  );
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const machineId = session.machineId as MachineId | undefined;
  const sessionId = session.id as SessionId;
  const ownerSessionId = (session.parentSessionId ?? session.id) as SessionId;
  const machineOnDemandSupported = useMachineOnDemandQueriesSupported(machineId);
  const supportsV3Probe = Boolean(
    isVisible &&
    machineId &&
    runtime?.requestLocalCodeCollabV3Context &&
    runtime?.requestLocalCodeCollabV3Query
  );
  const probeScope = useMemo(
    () => ({ workspaceId, sessionId, machineId, ownerSessionId, runtime, supportsV3Probe }),
    [workspaceId, sessionId, machineId, ownerSessionId, runtime, supportsV3Probe]
  );
  const [v3ClientState, setV3ClientState] = useState<{
    readonly scope: object;
    readonly status: 'checking' | 'ready' | 'unsupported' | 'error';
    readonly client: CodeCollabV3ContextClient | null;
  }>(() => ({
    scope: probeScope,
    status: supportsV3Probe ? 'checking' : 'unsupported',
    client: null,
  }));

  useEffect(() => {
    if (!supportsV3Probe || !machineId || !runtime?.requestLocalCodeCollabV3Context) {
      setV3ClientState({ scope: probeScope, status: 'unsupported', client: null });
      return undefined;
    }
    let cancelled = false;
    setV3ClientState({ scope: probeScope, status: 'checking', client: null });
    void (async () => {
      try {
        const plane = await runtime.prepareSessionTarget(ownerSessionId, machineId);
        if (cancelled || plane !== 'local') {
          if (!cancelled) {
            setV3ClientState({ scope: probeScope, status: 'unsupported', client: null });
          }
          return;
        }
        const ctx = await runtime.requestLocalCodeCollabV3Context!(
          machineId,
          { sessionId },
          { ownerSessionId }
        );
        if (cancelled) return;
        if (ctx?.status === 'error') throw new Error(ctx.code);
        if (ctx?.status === 'ok' && ctx.capabilities.codeCollabV3LocalBrowse === 1) {
          const client = new CodeCollabV3ContextClient({
            sessionId,
            initialContext: ctx,
            transport: {
              requestContext: async (params) =>
                (await runtime.requestLocalCodeCollabV3Context?.(machineId, params, {
                  ownerSessionId,
                })) ?? null,
              query: async (params) =>
                (await runtime.requestLocalCodeCollabV3Query?.(machineId, params, {
                  ownerSessionId,
                })) ?? null,
              diff: async (params) =>
                (await runtime.requestLocalCodeCollabV3Diff?.(machineId, params, {
                  ownerSessionId,
                })) ?? null,
            },
          });
          setV3ClientState({ scope: probeScope, status: 'ready', client });
          return;
        }
        setV3ClientState({ scope: probeScope, status: 'unsupported', client: null });
      } catch {
        if (!cancelled) {
          setV3ClientState({ scope: probeScope, status: 'error', client: null });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [machineId, ownerSessionId, probeScope, runtime, sessionId, supportsV3Probe]);

  const activeV3Client =
    v3ClientState.scope === probeScope && v3ClientState.status === 'ready'
      ? v3ClientState.client
      : null;
  const v3ProbePending =
    supportsV3Probe &&
    (v3ClientState.scope !== probeScope ||
      v3ClientState.status === 'checking' ||
      v3ClientState.status === 'error');
  const canCheckPathsV3 = Boolean(isVisible && activeV3Client);
  const canCheckPathsOnDemand = Boolean(
    canCheckPathsV3 ||
    (!v3ProbePending &&
      isVisible &&
      machineId &&
      machineOnDemandSupported &&
      runtime?.requestCodeCollabCheckPaths)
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
  const v3ProbePendingRef = useRef(v3ProbePending);
  v3ProbePendingRef.current = v3ProbePending;
  const observedFileLinkRef = useRef(false);
  const checkDepsRef = useRef({
    runtime,
    machineId,
    sessionId,
    ownerSessionId,
    mounts,
    v3Client: activeV3Client,
  });
  checkDepsRef.current = {
    runtime,
    machineId,
    sessionId,
    ownerSessionId,
    mounts,
    v3Client: activeV3Client,
  };

  const { index, controller } = useMemo(() => {
    let nextIndex!: AgentFileLinkIndex;
    const nextController = createFileLinkPathCheckController({
      canCheckOnDemand: () => canCheckOnDemandRef.current,
      checkPaths: async (batch) => {
        const {
          runtime: activeRuntime,
          machineId: activeMachineId,
          sessionId: activeSessionId,
          ownerSessionId: activeOwnerSessionId,
          mounts: activeMounts,
          v3Client,
        } = checkDepsRef.current;
        if (v3Client) {
          return await checkV3MultiRootSessionPaths({
            client: v3Client,
            sessionId: activeSessionId,
            paths: batch,
            mounts: activeMounts,
            onRootError: (_rootId, error) => {
              warnCodeCollab('conversation file-link v3 check-paths failed', {
                sessionId: activeSessionId,
                error: describeCodeCollabError(error),
              });
            },
          });
        }
        const checkFn = activeRuntime?.requestCodeCollabCheckPaths;
        if (!activeMachineId || !checkFn) return { existing: [], checkedMissing: [] };
        return await checkMultiRootSessionPaths({
          paths: batch,
          mounts: activeMounts,
          checkRoot: (rootId, requestPaths) =>
            checkFn(
              activeMachineId,
              {
                sessionId: activeSessionId,
                ...(rootId === undefined ? {} : { rootId }),
                paths: [...requestPaths],
              },
              { ownerSessionId: activeOwnerSessionId }
            ),
          onRootError: (_rootId, error) => {
            warnCodeCollab('conversation file-link check-paths failed', {
              sessionId: activeSessionId,
              error: describeCodeCollabError(error),
            });
          },
        });
      },
      onConfirmed: (verified) => nextIndex.addExistingPaths(verified),
      onRequireLegacyFallback: () => {
        if (!v3ProbePendingRef.current) {
          setRequestedScope(scope);
        }
      },
    });
    nextIndex = createAgentFileLinkIndex((relativePath) => {
      observedFileLinkRef.current = true;
      nextController.observe(relativePath);
    });
    return { index: nextIndex, controller: nextController };
  }, [scope]);

  useEffect(() => () => controller.dispose(), [controller]);

  useEffect(() => {
    if (canCheckPathsOnDemand) {
      controller.scheduleUnchecked();
    } else if (isVisible && !v3ProbePending && observedFileLinkRef.current) {
      setRequestedScope(scope);
    }
  }, [canCheckPathsOnDemand, controller, isVisible, scope, v3ProbePending]);

  const shouldMountLegacyFlockSource =
    isVisible && requestedScope === scope && !canCheckPathsOnDemand && !v3ProbePending;

  return (
    <AgentFileLinkContextMenuItemsContext.Provider value={buildMarkdownLinkMenuItems}>
      <AgentFileLinkModifierClickContext.Provider value={stableHandleMarkdownLinkModifierClick}>
        <AgentFileLinkIndexContext.Provider value={index}>
          {children}
          {shouldMountLegacyFlockSource ? (
            <FileLinkIndexSource session={session} workspaceId={workspaceId} index={index} />
          ) : null}
        </AgentFileLinkIndexContext.Provider>
      </AgentFileLinkModifierClickContext.Provider>
    </AgentFileLinkContextMenuItemsContext.Provider>
  );
}
