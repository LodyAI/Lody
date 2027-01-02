import * as stylex from '@stylexjs/stylex';
import {
  type ConversationMessage,
  type LocalProjectMeta,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms';
import { activeWorkspaceRuntimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { ChatShareImageDialog } from '@/components/sessions/chat-share-image-dialog';
import type {
  SessionChatInterfaceHandle,
  SessionChatInterfaceProps,
} from '@/components/sessions/session-chat-interface';
import type {
  SessionForkDestination,
  SessionForkWorktreeAvailability,
} from '@/components/sessions/session-fork-destination-menu';
import { useArchiveSessionWithConfirmation } from '@/components/sessions/session-sub-conversation-confirmation';
import { SessionShareDialog } from '@/components/session-sharing';
import {
  useOptimisticForkRecord,
  useSessionForkController,
} from '@/hooks/use-optimistic-session-fork';
import { useResolvedMachineMeta } from '@/hooks/use-resolved-machine-meta';
import {
  isArchivedInputCleanupPendingError,
  isArchivedLocalProjectRestoreUnavailableError,
  useSessionActions,
} from '@/hooks/use-session-actions';
import {
  isSessionDeleteDeniedError,
  useCanPermanentlyDeleteSession,
} from '@/hooks/use-session-delete-guard';
import { useSessionDocSyncState } from '@/hooks/use-session-doc';
import { useSessionForkCapabilities } from '@/hooks/use-session-fork-capabilities';
import { useSessionSharing } from '@/hooks/use-session-sharing';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { writeTextToClipboard } from '@/lib/clipboard';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { deletePrCacheEntriesForSession } from '@/lib/github-pr-cache';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { buildAppSessionUrl } from '@/lib/session-app-url';
import { getPullRequestNumber, getPullRequestRepoFullName } from '@/lib/session-github-state';
import { resolveSessionRepoFullName } from '@/lib/session-repo';
import type { SessionSharingState } from '@/lib/session-sharing';
import { toast } from '@/lib/toast';
import { requireWorkspaceFeature } from '@/lib/workspace-feature';
import { Dialog } from '@/ui/dialog';

const EMPTY_LOCAL_PROJECTS: Record<string, LocalProjectMeta> = {};

const styles = stylex.create({
  confirmSmall: { maxWidth: '24rem' },
  confirmMedium: { maxWidth: '28rem' },
});

type PendingSessionShare = {
  session: SessionMeta;
  sharing: SessionSharingState;
};

type ShareImageTarget = {
  runtime: WorkspaceRuntime;
  session: SessionMeta;
  messages: ConversationMessage[];
  agentName?: string;
};

export type UseBotPanelSessionActionsOptions = {
  activePanelSession: SessionMeta | null;
  realPanelSessionIds: ReadonlySet<SessionId>;
  getChatRef: (sessionId: string) => SessionChatInterfaceHandle | null;
  onOpenPanelSession: (sessionId: string) => void;
  onClosePanelSessionTab: (sessionId: SessionId) => void;
};

export type BotPanelSessionSurfaceProps = Pick<
  SessionChatInterfaceProps,
  | 'headerMenuContainer'
  | 'onArchiveSession'
  | 'onRestoreSession'
  | 'onDeleteSession'
  | 'sharing'
  | 'onShareWithTeam'
  | 'onShareAsImage'
  | 'onForkSession'
  | 'onForkLastAssistant'
  | 'forkWorktreeAvailability'
  | 'forkNewSessionAvailable'
  | 'onForkWorktreeMenuOpen'
  | 'forkingAssistantMessageId'
  | 'onRetryOptimisticFork'
  | 'onDismissOptimisticFork'
>;

export type UseBotPanelSessionActionsResult = {
  isOptimisticFork: (sessionId: string) => boolean;
  getSessionProps: (
    panelSession: SessionMeta,
    options: { isActive: boolean; menuContainer: HTMLElement | null }
  ) => BotPanelSessionSurfaceProps;
  dialogs: ReactNode;
};

/**
 * Wires the full desktop `SessionHeaderMenu` actions, permissions, and
 * confirmation dialogs for conversations opened inside a Bot's side panel.
 */
export function useBotPanelSessionActions({
  activePanelSession,
  realPanelSessionIds,
  getChatRef,
  onOpenPanelSession,
  onClosePanelSessionTab,
}: UseBotPanelSessionActionsOptions): UseBotPanelSessionActionsResult {
  const { t } = useTranslation();
  const router = useRouter();
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentUserId = useWorkspaceLocalAccountId();
  const exportAllowed = useWorkspaceFeature('export');

  const {
    members: workspaceMembers,
    isLoading: sharingMembersLoading,
    error: sharingMembersError,
    retry: retrySharingMembers,
  } = useWorkspaceMembers();
  const {
    showSessionSharing,
    resolve: resolveSessionSharing,
    shareWithTeam: shareSessionWithTeam,
  } = useSessionSharing({
    members: workspaceMembers,
    membersLoading: sharingMembersLoading,
    membersError: sharingMembersError,
    retryMembers: retrySharingMembers,
  });

  const canDeleteSession = useCanPermanentlyDeleteSession();
  const { archiveSession, restoreSession, deleteArchivedSession } = useSessionActions();
  const confirmAndArchiveSession = useArchiveSessionWithConfirmation(archiveSession);

  const [pendingDeleteSession, setPendingDeleteSession] = useState<SessionMeta | null>(null);
  const [pendingSessionShare, setPendingSessionShare] = useState<PendingSessionShare | null>(null);
  const [shareImageTarget, setShareImageTarget] = useState<ShareImageTarget | null>(null);

  useEffect(() => {
    if (!showSessionSharing) setPendingSessionShare(null);
  }, [showSessionSharing]);

  const activeSessionId = activePanelSession?.id ?? null;
  const activeSessionMachineId = activePanelSession?.machineId ?? null;
  const { machine: activeSessionMachine } = useResolvedMachineMeta(activeSessionMachineId);
  const { canForkSession, canForkSessionToWorktree, canForkSessionToNewSession } =
    useSessionForkCapabilities(
      activeSessionMachineId,
      activeSessionMachine?.acpCapabilities,
      activeSessionMachine
    );

  const activeOptimisticFork = useOptimisticForkRecord(
    (activeSessionId ?? '__no_session__') as SessionId
  );
  const isActiveOptimisticForkRequesting = activeOptimisticFork?.status.kind === 'requesting';
  const { forkBlockedByAgentSwitch } = useSessionDocSyncState((activeSessionId ?? '') as SessionId, {
    enabled: activeSessionId !== null && !isActiveOptimisticForkRequesting,
  });

  const [worktreeAvailabilityBySessionId, setWorktreeAvailabilityBySessionId] = useState<
    Record<string, 'checking' | 'available' | 'unavailable'>
  >({});
  const worktreeAvailabilityRequestRef = useRef<Set<string>>(new Set());

  const sessionMachineLocalProjects = activeSessionMachine?.localProjects ?? EMPTY_LOCAL_PROJECTS;
  const getSourceLocalProjectMeta = useCallback(
    (source: SessionMeta): LocalProjectMeta | null => {
      if (source.project?.kind !== 'local') return null;
      if (activeSessionMachine?.id === source.machineId) {
        return sessionMachineLocalProjects[source.project.localProjectId] ?? null;
      }
      return null;
    },
    [activeSessionMachine?.id, sessionMachineLocalProjects]
  );

  const getForkWorktreeAvailability = useCallback(
    (source: SessionMeta): SessionForkWorktreeAvailability => {
      if (!canForkSessionToWorktree(source)) return 'hidden';
      if (source.project?.kind === 'github' || source.project?.kind === 'gitlab') {
        return 'available';
      }
      if (source.project?.kind === 'local') {
        if (source.isWorktree === true || source.project.useWorktree === true) {
          return 'available';
        }
        const projectMeta = getSourceLocalProjectMeta(source);
        if (projectMeta?.git === true) return 'available';
        if (projectMeta?.git === false) return 'hidden';
      }
      const cached = worktreeAvailabilityBySessionId[source.id];
      if (cached === 'unavailable') return 'hidden';
      if (cached === 'available') return 'available';
      return 'checking';
    },
    [canForkSessionToWorktree, getSourceLocalProjectMeta, worktreeAvailabilityBySessionId]
  );

  const resolveForkWorktreeAvailability = useCallback(
    async (source: SessionMeta) => {
      if (!canForkSessionToWorktree(source) || source.project?.kind !== 'local') return;
      if (source.isWorktree === true || source.project.useWorktree === true) return;
      const projectMeta = getSourceLocalProjectMeta(source);
      if (typeof projectMeta?.git === 'boolean') return;
      if (!runtime || !currentUserId) return;
      if (worktreeAvailabilityRequestRef.current.has(source.id)) return;
      worktreeAvailabilityRequestRef.current.add(source.id);
      setWorktreeAvailabilityBySessionId((current) => ({
        ...current,
        [source.id]: 'checking',
      }));
      try {
        const response = await runtime.requestLocalProjectBranches(
          source.machineId,
          source.project.localProjectId,
          currentUserId,
          { limit: 1, timeoutMs: 15_000 }
        );
        const available = response?.success === true && response.result.git === true;
        setWorktreeAvailabilityBySessionId((current) => ({
          ...current,
          [source.id]: available ? 'available' : 'unavailable',
        }));
      } catch {
        worktreeAvailabilityRequestRef.current.delete(source.id);
        setWorktreeAvailabilityBySessionId((current) => {
          const next = { ...current };
          delete next[source.id];
          return next;
        });
      }
    },
    [canForkSessionToWorktree, currentUserId, getSourceLocalProjectMeta, runtime]
  );

  const forkController = useSessionForkController({
    rootSessionId: (activeSessionId ?? '') as SessionId,
    hasRealRootMeta: Boolean(activeSessionId && realPanelSessionIds.has(activeSessionId)),
    realChildAndSideSessionIds: realPanelSessionIds,
    runtime,
    userId: currentUserId ?? undefined,
    workspaceSlug,
    canForkSession,
    onActivateTab: (targetId) => {
      onOpenPanelSession(targetId);
    },
    onActivateSidePanel: (targetId) => {
      onOpenPanelSession(targetId);
    },
    onDismissTab: (_sourceSessionId, targetId) => {
      onClosePanelSessionTab(targetId);
    },
    onDismissSidePanel: (targetId) => {
      onClosePanelSessionTab(targetId);
    },
    onNavigateToSession: (targetId) => {
      if (!workspaceSlug) return;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: targetId },
        search: { tab: undefined },
      });
    },
    t,
  });

  const handleForkDestination = useCallback(
    (
      source: SessionMeta,
      turnId: string,
      destination: SessionForkDestination = 'shared',
      draft?: string
    ) => {
      void forkController.startFork(
        source,
        turnId,
        destination === 'new-worktree'
          ? 'worktree'
          : destination === 'new-session'
            ? 'new-session'
            : 'tab',
        { draft }
      );
    },
    [forkController.startFork]
  );

  const handleForkSession = useCallback(
    (targetSession: SessionMeta, destination?: SessionForkDestination) => {
      if (
        !canForkSession(targetSession) ||
        forkController.getForkingTurnId(targetSession.id)
      ) {
        return;
      }
      const chatRef = getChatRef(targetSession.id);
      const turnId = chatRef?.getLastAssistantTurnId() ?? null;
      if (!turnId) {
        toast.error(t('sessions.forkNoAssistant', 'No assistant response is available to fork'));
        return;
      }
      handleForkDestination(targetSession, turnId, destination ?? 'shared');
    },
    [canForkSession, forkController.getForkingTurnId, getChatRef, handleForkDestination, t]
  );

  const handleArchiveSession = useCallback(
    async (targetSession: SessionMeta) => {
      try {
        if (!(await confirmAndArchiveSession(targetSession.id))) return;
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return;
      }
      onClosePanelSessionTab(targetSession.id);
    },
    [confirmAndArchiveSession, onClosePanelSessionTab]
  );

  const handleRestoreSession = useCallback(
    async (targetSession: SessionMeta) => {
      try {
        await restoreSession(targetSession.id);
      } catch (error) {
        if (isArchivedLocalProjectRestoreUnavailableError(error)) {
          toast.info(
            t(
              'archive.localProject.restoreUnavailable',
              'Re-add this local project to restore its conversations.'
            )
          );
          return;
        }
        console.error('Failed to restore archived conversation', error);
        toast.error(
          isArchivedInputCleanupPendingError(error)
            ? t(
                'archive.restoreInputCleanupPending',
                'Messages queued before archiving could not be canceled yet. Try restoring again shortly.'
              )
            : t('archive.restoreFailed', 'Failed to restore conversation.')
        );
      }
    },
    [restoreSession, t]
  );

  const handleConfirmDeleteSession = useCallback(async () => {
    const targetSession = pendingDeleteSession;
    if (!targetSession) return;
    const pullRequestsToClear = targetSession.pullRequests ?? [];
    const defaultRepoFullName = resolveSessionRepoFullName(targetSession) || undefined;
    const wsId = currentWorkspaceId;
    setPendingDeleteSession(null);
    try {
      await deleteArchivedSession(targetSession.id);
    } catch (error) {
      console.error('Failed to permanently delete session', error);
      toast.error(
        isSessionDeleteDeniedError(error)
          ? error.message
          : t('archive.deleteFailed', 'Failed to delete session')
      );
      return;
    }
    if (wsId) {
      await deletePrCacheEntriesForSession({
        workspaceId: wsId,
        prs: pullRequestsToClear.map((pr) => ({
          repository: getPullRequestRepoFullName(pr) ?? undefined,
          number: getPullRequestNumber(pr),
        })),
        defaultRepoFullName,
      });
    }
    onClosePanelSessionTab(targetSession.id);
  }, [
    currentWorkspaceId,
    deleteArchivedSession,
    onClosePanelSessionTab,
    pendingDeleteSession,
    t,
  ]);

  const handleRequestShareSession = useCallback(
    (targetSession: SessionMeta) => {
      if (!showSessionSharing) return;
      const sharing = resolveSessionSharing(targetSession);
      if (sharing.visibility !== 'private') return;
      if (sharing.privateReason === 'machine-not-registered') {
        toast.error(
          t('sessions.sharing.registerDeviceToShare', 'Register this device before sharing')
        );
        return;
      }
      if (!sharing.canManage) {
        toast.error(t('sessions.sharing.onlyOwnerCanShare', 'Only the device owner can share'));
        return;
      }
      setPendingSessionShare({ session: targetSession, sharing });
    },
    [resolveSessionSharing, showSessionSharing, t]
  );

  const handleConfirmSessionShare = useCallback(() => {
    const pending = pendingSessionShare;
    if (!showSessionSharing || !pending) return;
    setPendingSessionShare(null);
    void runConfirmedAction(
      t,
      async () => {
        await shareSessionWithTeam(pending.sharing);
        const copied = workspaceSlug
          ? await writeTextToClipboard(buildAppSessionUrl(workspaceSlug, pending.session.id))
          : false;
        if (copied) {
          toast.success(t('sessions.sharing.sharedAndCopied', 'Shared with team and copied link'));
        } else {
          toast.error(
            t('sessions.sharing.sharedCopyFailed', "Shared with team, but couldn't copy the link")
          );
        }
      },
      { failureTitle: t('sessions.sharing.shareFailed', "Couldn't share this conversation") }
    );
  }, [pendingSessionShare, shareSessionWithTeam, showSessionSharing, t, workspaceSlug]);

  const handleShareAsImage = useCallback(
    async (targetSession: SessionMeta) => {
      requireWorkspaceFeature(
        { mode: runtime?.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
        'export'
      );
      if (!runtime) return;
      const chatRef = getChatRef(targetSession.id);
      const shareData = chatRef ? await chatRef.getShareImageData() : null;
      if (!shareData || shareData.messages.length === 0 || !chatRef) {
        toast.error(t('sessions.shareImage.empty', 'No conversation to share'));
        return;
      }
      chatRef.startShareImageSelection(shareData.messages, (messages) => {
        setShareImageTarget({
          runtime: shareData.sourceRuntime,
          session: targetSession,
          messages,
          agentName: shareData.agentName,
        });
      });
    },
    [getChatRef, runtime, t]
  );

  const handleShareImageCompleted = useCallback(
    (action: 'copied' | 'saved') => {
      const targetSessionId = shareImageTarget?.session.id;
      setShareImageTarget(null);
      if (targetSessionId) {
        getChatRef(targetSessionId)?.cancelShareImageSelection();
      }
      if (action === 'copied') {
        toast.success(t('sessions.shareImage.copied', 'Image copied to clipboard'));
      }
    },
    [getChatRef, shareImageTarget, t]
  );

  const getSessionProps = useCallback(
    (
      panelSession: SessionMeta,
      { isActive, menuContainer }: { isActive: boolean; menuContainer: HTMLElement | null }
    ): BotPanelSessionSurfaceProps => {
      const sharing = showSessionSharing ? resolveSessionSharing(panelSession) : undefined;
      const isReadOnly = sharing?.access === 'read';
      const canDelete = !isReadOnly && canDeleteSession(panelSession);
      const isForkable =
        isActive &&
        !isReadOnly &&
        !forkBlockedByAgentSwitch &&
        canForkSession(panelSession) &&
        !forkController.isOptimisticFork(panelSession.id);

      return {
        headerMenuContainer: isActive ? menuContainer : null,
        sharing,
        onShareWithTeam:
          showSessionSharing && !isReadOnly
            ? () => handleRequestShareSession(panelSession)
            : undefined,
        onShareAsImage:
          exportAllowed && !isReadOnly
            ? () => {
                void handleShareAsImage(panelSession).catch((error: unknown) => {
                  console.error('Failed to load conversation for image sharing', error);
                  toast.error(t('sessions.shareImage.empty', 'No conversation to share'));
                });
              }
            : undefined,
        onArchiveSession: !isReadOnly ? () => handleArchiveSession(panelSession) : undefined,
        onRestoreSession: !isReadOnly ? () => handleRestoreSession(panelSession) : undefined,
        onDeleteSession: canDelete ? () => setPendingDeleteSession(panelSession) : undefined,
        onForkSession: isForkable
          ? (destination) => handleForkSession(panelSession, destination)
          : undefined,
        onForkLastAssistant: isForkable
          ? (turnId, destination, draft) =>
              handleForkDestination(panelSession, turnId, destination, draft)
          : undefined,
        forkWorktreeAvailability: isActive ? getForkWorktreeAvailability(panelSession) : 'hidden',
        forkNewSessionAvailable: isActive
          ? canForkSessionToNewSession(panelSession, panelSession)
          : false,
        onForkWorktreeMenuOpen: isActive
          ? () => {
              void resolveForkWorktreeAvailability(panelSession);
            }
          : undefined,
        forkingAssistantMessageId: forkController.getForkingTurnId(panelSession.id) ?? null,
        onRetryOptimisticFork: forkController.retryFork,
        onDismissOptimisticFork: forkController.dismissFork,
      };
    },
    [
      canDeleteSession,
      canForkSession,
      canForkSessionToNewSession,
      exportAllowed,
      forkBlockedByAgentSwitch,
      forkController.dismissFork,
      forkController.getForkingTurnId,
      forkController.isOptimisticFork,
      forkController.retryFork,
      getForkWorktreeAvailability,
      handleArchiveSession,
      handleForkDestination,
      handleForkSession,
      handleRequestShareSession,
      handleRestoreSession,
      handleShareAsImage,
      resolveForkWorktreeAvailability,
      resolveSessionSharing,
      showSessionSharing,
      t,
    ]
  );

  const dialogs = useMemo(
    () => (
      <>
        <Dialog.Root
          open={pendingDeleteSession !== null}
          onOpenChange={(open) => {
            if (!open) setPendingDeleteSession(null);
          }}
        >
          <Dialog.Content xstyle={styles.confirmSmall}>
            <Dialog.Header>
              <Dialog.Title>
                {t('archive.deleteConfirm.title', 'Delete permanently?')}
              </Dialog.Title>
              <Dialog.Description>
                {pendingDeleteSession?.repoFullName
                  ? t(
                      'archive.deleteConfirm.description.codeSession',
                      'This conversation will disappear from all devices and cannot be restored, and the worktree directory on the computer it ran on will be removed. Images in it are not removed.'
                    )
                  : t(
                      'archive.deleteConfirm.description.chatSession',
                      'This conversation will disappear from all devices and cannot be restored. Images in it are not removed.'
                    )}
              </Dialog.Description>
            </Dialog.Header>
            <Dialog.Footer>
              <Button variant="secondary" onClick={() => setPendingDeleteSession(null)}>
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button
                variant="destructive"
                onClick={() => {
                  void handleConfirmDeleteSession();
                }}
              >
                {t('archive.delete', 'Delete permanently')}
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Root>

        <Dialog.Root
          open={forkController.dirtyForkConfirmation !== null}
          onOpenChange={(open) => {
            if (!open) forkController.cancelDirtyFork();
          }}
        >
          <Dialog.Content xstyle={styles.confirmMedium}>
            <Dialog.Header>
              <Dialog.Title>
                {t('sessions.forkDirty.title', 'Uncommitted changes found')}
              </Dialog.Title>
              <Dialog.Description>
                {t(
                  'sessions.forkDirty.description',
                  'The new worktree starts from the latest committed HEAD. Uncommitted and untracked files will not be copied.'
                )}
              </Dialog.Description>
            </Dialog.Header>
            <Dialog.Footer>
              <Button variant="secondary" onClick={forkController.cancelDirtyFork}>
                {t('common.cancel', 'Cancel')}
              </Button>
              <Button onClick={forkController.confirmDirtyFork}>
                {t('sessions.forkDirty.confirm', 'Continue from committed HEAD')}
              </Button>
            </Dialog.Footer>
          </Dialog.Content>
        </Dialog.Root>

        <SessionShareDialog
          open={showSessionSharing && pendingSessionShare != null}
          sessionTitle={
            pendingSessionShare?.session.title?.trim() || t('sessions.untitled', 'Untitled session')
          }
          state={showSessionSharing ? (pendingSessionShare?.sharing ?? null) : null}
          onOpenChange={(open) => {
            if (!open) setPendingSessionShare(null);
          }}
          onConfirm={handleConfirmSessionShare}
        />

        <ChatShareImageDialog
          open={shareImageTarget != null}
          onOpenChange={(open) => {
            if (!open) setShareImageTarget(null);
          }}
          onCompleted={handleShareImageCompleted}
          session={shareImageTarget?.session ?? null}
          sourceRuntime={shareImageTarget?.runtime ?? null}
          messages={shareImageTarget?.messages ?? []}
          agentName={shareImageTarget?.agentName}
        />
      </>
    ),
    [
      forkController.cancelDirtyFork,
      forkController.confirmDirtyFork,
      forkController.dirtyForkConfirmation,
      handleConfirmDeleteSession,
      handleConfirmSessionShare,
      handleShareImageCompleted,
      pendingDeleteSession,
      pendingSessionShare,
      shareImageTarget,
      showSessionSharing,
      t,
    ]
  );

  return {
    isOptimisticFork: forkController.isOptimisticFork,
    getSessionProps,
    dialogs,
  };
}
