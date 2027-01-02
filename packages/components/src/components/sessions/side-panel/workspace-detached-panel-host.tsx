import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import {
  getSessionRoomId,
  machineSupportsAndroidEmulatorProtocol,
  resolveProjectGitHubRepo,
  type MachineId,
  type SessionMeta,
  type WorkspaceId,
} from '@lody/shared';
import { usePlatformCapability } from '@lody/platform/react';
import {
  activeWorkspaceRuntimeAtom,
  currentWorkspaceIdAtom,
  prLinkOpenDestinationAtom,
  runtimeInitializingAtom,
  userAtom,
} from '@/atoms';
import { lodyControlConnectionStateAtom } from '@/atoms/control-connection';
import { sessionMetaAtomFamily, sessionMetaCacheSettledAtomFamily } from '@/atoms/doc-meta';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { useCodeCollabRequestedRole } from '@/hooks/use-code-collab-requested-role';
import {
  CODE_COLLAB_CHECKING_MESSAGE,
  useCodeCollabSessionFileProvider,
} from '@/hooks/use-code-collab-session-file-provider';
import { useGithubWorkspaceStatus } from '@/hooks/use-github-workspace';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { useSessionFileActions } from '@/hooks/use-session-file-actions';
import { useSessionSharing } from '@/hooks/use-session-sharing';
import { useMySessionScope } from '@/hooks/use-visible-session-metas';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { getBasename } from '@/lib';
import { writeTextToClipboard } from '@/lib/clipboard';
import { resolveEffectiveCodeCollabWorkspaceId } from '@/lib/code-collab-workspace-id';
import { getIosSimulatorPanelAvailability } from '@/lib/ios-simulator/ios-simulator-model';
import {
  resolveSessionDetailPresenceState,
  resolveSessionDetailVisibilityState,
} from '@/lib/session-detail-presence';
import {
  resolveDirectMarkdownFileOpenTarget,
  resolveSessionFileOpenTarget,
  type SessionFileOpenPathKind,
} from '@/lib/session-file-open-target';
import { canOpenHistoricalSessionDiffs } from '@/lib/session-file-provider';
import { getProviderFileViewerTabId } from '@/lib/session-file-provider-open-result';
import {
  resolveSessionFileProviderOpenPath,
  type SessionFileProviderOpenPathResolution,
} from '@/lib/session-file-provider-symlink';
import { toast } from '@/lib/toast';
import { PrLinkProvider, type PrLinkTarget } from '@/components/ai-gui/pr-link-context';
import { useMachineGitHubPrFallbackMachineId } from '@/hooks/use-machine-github-pr-fallback';
import { SessionFileAttachmentPane } from '@/components/ai-gui/session-file-attachment';
import { FileTreeView } from '../components/file-tree-view';
import { PrTabContainer } from '../pr-tab-container';
import {
  canMachineHandleGitLabMrRpc,
  canOpenPrTargetInApp,
  prTabKey,
  prTargetToSearchParams,
} from '../pr-tab-target';
import { SessionBrowserPanel } from '../session-browser-panel';
import { SessionChangesSidebar } from '../session-changes-sidebar';
import { SessionConversationDiffPanel } from '../session-conversation-diff-panel';
import { arePathsEquivalent } from '../session-conversation-diff-types';
import { SessionFileActionsMenu } from '../session-file-actions-menu';
import {
  SessionFileContentView,
  type SessionFileSaveViewState,
} from '../session-file-content-view';
import { SessionDevicePreviewPanel } from '../ios-simulator/session-ios-simulator-panel';
import { SidePanelTabIcon } from '../session-side-panel-tab-bar';
import { useSessionDiffSummary } from '../use-session-diff-summary';
import { DetachedPanelWindowPortal } from './detached-panel-window';
import {
  workspaceDetachedPanelsStore,
  type DetachedPanelScopeKey,
  type WorkspaceDetachedPanelRecord,
} from './detached-panels';
import { formatDetachedPanelWindowTitle, formatPrTabDisplayTitle, type ViewerTab } from './model';

const styles = stylex.create({
  rootFill: { width: '100%', height: '100%' },
  background: { backgroundColor: 'hsl(var(--background))' },
});

const getSortedUniquePaths = (paths: readonly string[]): string[] =>
  Array.from(new Set(paths)).sort((left, right) => left.localeCompare(right));

const sessionMetaFingerprints = new WeakMap<SessionMeta, string>();
const sessionMetaEqual = (left: SessionMeta | null, right: SessionMeta | null): boolean => {
  if (left === right) return true;
  if (!left || !right) return false;
  const fp = (meta: SessionMeta): string => {
    const cached = sessionMetaFingerprints.get(meta);
    if (cached !== undefined) return cached;
    const computed = JSON.stringify(meta);
    sessionMetaFingerprints.set(meta, computed);
    return computed;
  };
  return fp(left) === fp(right);
};

export function WorkspaceDetachedPanelHost() {
  const router = useRouter();
  const { t } = useTranslation();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const records = useSyncExternalStore(
    workspaceDetachedPanelsStore.subscribe,
    workspaceDetachedPanelsStore.getSnapshot,
    workspaceDetachedPanelsStore.getSnapshot
  );

  useEffect(() => {
    const scope =
      runtime && currentWorkspaceId && runtime.workspaceId === currentWorkspaceId
        ? { workspaceId: currentWorkspaceId, runtime }
        : null;
    workspaceDetachedPanelsStore.setWorkspaceScope(scope);
  }, [currentWorkspaceId, runtime]);

  useEffect(() => {
    const handleOpenerPageHide = () => {
      workspaceDetachedPanelsStore.closeAllForHostTeardown('opener-pagehide');
    };
    window.addEventListener('pagehide', handleOpenerPageHide);
    return () => {
      window.removeEventListener('pagehide', handleOpenerPageHide);
      workspaceDetachedPanelsStore.closeAllForHostTeardown('host-unmount');
    };
  }, []);

  useEffect(() => {
    const unsubNavigate = workspaceDetachedPanelsStore.subscribeDockNavigate(
      ({ workspaceSlug, rootSessionId, prTab }) => {
        void router.navigate({
          to: '/$workspaceName/sessions/$sessionId',
          params: { workspaceName: workspaceSlug, sessionId: rootSessionId },
          ...(prTab ? { search: prTargetToSearchParams(prTab) } : {}),
        });
      }
    );
    const unsubDirtyClose = workspaceDetachedPanelsStore.subscribeDirtyCloseNotice(
      ({ fileLabels }) => {
        const fileName = fileLabels[fileLabels.length - 1] ?? '';
        toast.info(
          fileName
            ? t(
                'sessions.sidebar.dirtyDetachedReturnedToSidebar',
                'Unsaved changes in {{fileName}} were returned to the session sidebar.',
                { fileName }
              )
            : t(
                'sessions.sidebar.dirtyDetachedReturnedToSidebarGeneric',
                'Unsaved changes were returned to the session sidebar.'
              )
        );
      }
    );
    return () => {
      unsubNavigate();
      unsubDirtyClose();
    };
  }, [router, t]);

  if (records.length === 0 || !runtime || !currentWorkspaceId) {
    return null;
  }

  return (
    <>
      {records.map((record) => {
        if (record.workspaceId !== currentWorkspaceId || record.runtime !== runtime) {
          return null;
        }
        return <WorkspaceDetachedPanelItem key={record.key} record={record} />;
      })}
    </>
  );
}

const WorkspaceDetachedPanelItem = memo(function WorkspaceDetachedPanelItem({
  record,
}: {
  record: WorkspaceDetachedPanelRecord;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const runtimeInitializing = useAtomValue(runtimeInitializingAtom);
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const controlConnectionState = useAtomValue(lodyControlConnectionStateAtom);
  const user = useAtomValue(userAtom);

  const scopeKey = useMemo<DetachedPanelScopeKey>(
    () => ({
      workspaceId: record.workspaceId,
      rootSessionId: record.rootSessionId,
      tabId: record.tabId,
    }),
    [record.rootSessionId, record.tabId, record.workspaceId]
  );

  const rootSessionMetaAtom = useMemo(
    () =>
      selectAtom(
        sessionMetaAtomFamily(getSessionRoomId(record.rootSessionId)),
        (meta) => meta ?? null,
        sessionMetaEqual
      ),
    [record.rootSessionId]
  );
  const subjectSessionMetaAtom = useMemo(
    () =>
      selectAtom(
        sessionMetaAtomFamily(getSessionRoomId(record.subjectSessionId)),
        (meta) => meta ?? null,
        sessionMetaEqual
      ),
    [record.subjectSessionId]
  );
  const rootSession = useAtomValue(rootSessionMetaAtom);
  const subjectSession = useAtomValue(subjectSessionMetaAtom);
  const hasDistinctSubject = record.subjectSessionId !== record.rootSessionId;
  const activeSession = hasDistinctSubject ? subjectSession : rootSession;
  const rootCacheSettled = useAtomValue(sessionMetaCacheSettledAtomFamily(record.rootSessionId));
  const subjectCacheSettled = useAtomValue(
    sessionMetaCacheSettledAtomFamily(record.subjectSessionId)
  );

  const {
    members: workspaceMembers,
    isLoading: sharingMembersLoading,
    error: sharingMembersError,
    retry: retrySharingMembers,
  } = useWorkspaceMembers();
  const {
    accessByMachineId: sharingMachineAccessById,
    accessByProjectKey: sharingProjectAccessByKey,
    machineVisibilityLoading,
    localProjectVisibilityLoading,
  } = useSessionSharing({
    members: workspaceMembers,
    membersLoading: sharingMembersLoading,
    membersError: sharingMembersError,
    retryMembers: retrySharingMembers,
  });
  const {
    currentUserId: myAccountId,
    ownedMachineIds,
    openLocalProjectMachineIds,
  } = useMySessionScope();
  const visibleMachineIds = useMemo(
    () => new Set(sharingMachineAccessById.keys()),
    [sharingMachineAccessById]
  );
  const visibleLocalProjectKeys = useMemo(
    () => new Set(sharingProjectAccessByKey.keys()),
    [sharingProjectAccessByKey]
  );

  const sessionRevoked = useMemo(() => {
    const check = (session: SessionMeta | null, docMetaCacheReady: boolean) =>
      resolveSessionDetailVisibilityState({
        baseState: resolveSessionDetailPresenceState({
          hasActiveSession: session !== null,
          docMetaCacheReady,
          runtimeInitializing,
          runtimeWorkspaceId: runtime?.workspaceId ?? null,
          currentWorkspaceId,
          controlConnectionState,
        }),
        session,
        visibleMachineIds,
        visibleLocalProjectKeys,
        machineVisibilityLoading,
        localProjectVisibilityLoading,
        currentUserId: myAccountId,
        ownedMachineIds,
        openLocalProjectMachineIds,
        workspaceId: currentWorkspaceId,
      }) === 'not-found';
    if (check(rootSession, rootCacheSettled)) return true;
    if (hasDistinctSubject && check(subjectSession, subjectCacheSettled)) return true;
    return false;
  }, [
    controlConnectionState,
    currentWorkspaceId,
    hasDistinctSubject,
    localProjectVisibilityLoading,
    machineVisibilityLoading,
    myAccountId,
    openLocalProjectMachineIds,
    ownedMachineIds,
    rootCacheSettled,
    rootSession,
    runtime?.workspaceId,
    runtimeInitializing,
    subjectCacheSettled,
    subjectSession,
    visibleLocalProjectKeys,
    visibleMachineIds,
  ]);

  const hasHostedGitHub = usePlatformCapability('githubIntegration');
  const prLinkOpenDestination = useAtomValue(prLinkOpenDestinationAtom);
  const previewAllowed = useWorkspaceFeature('remote-preview');
  const legacyQueryStatus = useGithubWorkspaceStatus(currentWorkspaceId);
  const machineId = (activeSession?.machineId ?? null) as MachineId | null;
  const sessionMachineAtom = useMemo(
    () => getMachineMetaByIdAtomFamily(machineId ?? undefined),
    [machineId]
  );
  const sessionMachine = useAtomValue(sessionMachineAtom);
  const machineOnlineStatus = useMachineOnlineStatus(machineId ?? undefined);
  const githubFallbackMachineId = useMachineGitHubPrFallbackMachineId({
    workspaceId: currentWorkspaceId ?? null,
    preferredMachineId: machineId,
  });
  const canUseGitHubMachinePrRpc = Boolean(githubFallbackMachineId);
  const canUseGitLabMrRpc = canMachineHandleGitLabMrRpc(
    machineId ?? undefined,
    machineOnlineStatus,
    sessionMachine
  );

  const permissionRevoked = useMemo(() => {
    if (record.payload.kind === 'pr') {
      if (
        record.payload.prTab.provider === 'github' &&
        legacyQueryStatus === 'blocked' &&
        !canUseGitHubMachinePrRpc
      ) {
        return true;
      }
      return !canOpenPrTargetInApp(record.payload.prTab, {
        hasHostedGitHub,
        canUseGitHubMachinePrRpc,
        canUseGitLabMrRpc,
      });
    }
    if (record.payload.kind === 'browser') return !previewAllowed;
    if (!sessionMachine) return false;
    if (record.payload.kind === 'ios-simulator') {
      return getIosSimulatorPanelAvailability(sessionMachine, runtime?.contentMode) === 'hidden';
    }
    if (record.payload.kind === 'android-emulator') {
      return !machineSupportsAndroidEmulatorProtocol(sessionMachine);
    }
    return false;
  }, [
    canUseGitHubMachinePrRpc,
    canUseGitLabMrRpc,
    hasHostedGitHub,
    legacyQueryStatus,
    previewAllowed,
    record.payload,
    runtime?.contentMode,
    sessionMachine,
  ]);

  const workspaceMismatch =
    !runtime ||
    !currentWorkspaceId ||
    record.runtime !== runtime ||
    record.workspaceId !== currentWorkspaceId;

  useEffect(() => {
    if (sessionRevoked) {
      workspaceDetachedPanelsStore.closeForSession(record.workspaceId, record.rootSessionId);
      return;
    }
    if (workspaceMismatch || permissionRevoked) {
      workspaceDetachedPanelsStore.closeRecord(scopeKey, 'permission-revoked');
    }
  }, [
    permissionRevoked,
    record.rootSessionId,
    record.workspaceId,
    scopeKey,
    sessionRevoked,
    workspaceMismatch,
  ]);

  const activeDrillTab =
    record.drillStack.length > 0 ? record.drillStack[record.drillStack.length - 1]! : null;
  const displayedViewerTab: ViewerTab | null =
    activeDrillTab ??
    (record.payload.kind === 'file' ||
    record.payload.kind === 'diff' ||
    record.payload.kind === 'attachment'
      ? record.payload.tab
      : null);

  const needsBrowseIndex = record.kind === 'files';
  const needsDiffIndex =
    record.kind === 'changes' ||
    displayedViewerTab?.type === 'file' ||
    (displayedViewerTab?.type === 'diff' &&
      ((displayedViewerTab.mode ?? 'conversation') === 'base' ||
        displayedViewerTab.turnId === 'all-changes'));
  const needsFileProvider =
    activeSession !== null &&
    (needsBrowseIndex || needsDiffIndex || displayedViewerTab?.type === 'diff');

  const effectiveCodeCollabWorkspaceId = resolveEffectiveCodeCollabWorkspaceId({
    currentWorkspaceId,
    runtimeWorkspaceId: runtime?.workspaceId,
  });
  const codeCollabRequestedRole = useCodeCollabRequestedRole();
  const codeCollabFiles = useCodeCollabSessionFileProvider({
    workspaceId: effectiveCodeCollabWorkspaceId,
    sessionId: activeSession?.id ?? record.subjectSessionId,
    enabled: Boolean(needsFileProvider && effectiveCodeCollabWorkspaceId),
    acquireFileIndex: needsBrowseIndex || needsDiffIndex,
    acquireBrowseIndex: needsBrowseIndex,
    acquireDiffIndex: needsDiffIndex,
    requestedRole: codeCollabRequestedRole,
    machineId: activeSession?.machineId,
    requestedByUserId: user?.id ?? activeSession?.userId,
    githubRepoFullName:
      (resolveProjectGitHubRepo(activeSession?.project) ?? activeSession?.repoFullName)?.trim() ??
      null,
    debugLabel: 'workspace-detached-panel:file-provider',
  });
  const fileProvider = codeCollabFiles.provider;
  const canOpenHistoricalDiffs = canOpenHistoricalSessionDiffs(fileProvider);
  const fileProviderBootstrapPending = Boolean(
    needsFileProvider && activeSession && !effectiveCodeCollabWorkspaceId
  );
  const fileProviderPending =
    needsFileProvider &&
    !fileProvider &&
    (fileProviderBootstrapPending ||
      codeCollabFiles.status === 'checking' ||
      codeCollabFiles.status === 'loading');
  const diffOrTreePending = fileProviderPending || Boolean(codeCollabFiles.handshakePending);
  const fileProviderMessage = fileProviderBootstrapPending
    ? CODE_COLLAB_CHECKING_MESSAGE
    : codeCollabFiles.message;

  const needsDiffSummary =
    activeSession !== null &&
    (record.kind === 'changes' ||
      record.kind === 'files' ||
      displayedViewerTab?.type === 'diff' ||
      displayedViewerTab?.type === 'file');
  const visibleFileRefreshTrigger = `${activeSession?.status?.type ?? ''}:${activeSession?.lastMessageAt ?? ''}:${machineOnlineStatus ?? ''}`;
  const {
    ready: sessionDiffReady,
    synced: sessionDiffSynced,
    unavailableMessage: sessionDiffUnavailableMessage,
    changesReady = sessionDiffReady,
    changesSynced = sessionDiffSynced,
    changesUnavailableMessage = sessionDiffUnavailableMessage,
    changesHasMore = false,
    changesLoadingMore = false,
    changesIncomplete = false,
    loadMoreChanges,
    refreshChangesNow,
    revision: allChangesRefreshToken,
    summary: { changeEntries, changeFilePaths, fileDiffsByTurn },
  } = useSessionDiffSummary(activeSession?.id ?? record.subjectSessionId, {
    enabled: needsDiffSummary,
    fileProvider,
    fileProviderPending: diffOrTreePending,
    refreshChanges: record.kind === 'changes',
    refreshTrigger: visibleFileRefreshTrigger,
  });

  const fileActions = useSessionFileActions({ session: activeSession, fileProvider });
  const drillSeqRef = useRef(0);
  const fileLinkReqSeqRef = useRef(0);

  const openFileInWindow = useCallback(
    (
      filePath: string,
      options: {
        readonly pathKind?: SessionFileOpenPathKind;
        readonly startLine?: number;
        readonly endLine?: number;
        readonly previewHtml?: boolean;
      } = {}
    ) => {
      const request = ++fileLinkReqSeqRef.current;
      const target =
        options.pathKind === 'canonical'
          ? resolveSessionFileOpenTarget({
              rawPath: filePath,
              pathKind: 'canonical',
              startLine: options.startLine,
              endLine: options.endLine,
            })
          : resolveDirectMarkdownFileOpenTarget(filePath);
      if (!target) {
        void writeTextToClipboard(filePath, record.popup).then((copied) => {
          if (request !== fileLinkReqSeqRef.current) return;
          if (copied) toast.success(t('sessions.fileViewer.pathCopied', 'File path copied'));
          else toast.error(t('sessions.fileViewer.pathCopyFailed', 'Failed to copy file path'));
        });
        return;
      }
      void (async () => {
        const resolution = await resolveSessionFileProviderOpenPath(
          fileProvider,
          target.filePath
        ).catch((): SessionFileProviderOpenPathResolution => ({
          path: target.filePath,
          redirected: false,
        }));
        if (request !== fileLinkReqSeqRef.current) return;
        const seq = ++drillSeqRef.current;
        workspaceDetachedPanelsStore.pushDrillTab(scopeKey, {
          id: getProviderFileViewerTabId(resolution.path, resolution.fileId),
          type: 'file',
          filePath: resolution.path,
          ...(resolution.fileId === undefined ? {} : { fileId: resolution.fileId }),
          label: getBasename(resolution.path),
          startLine: options.startLine ?? target.startLine,
          endLine: options.endLine ?? target.endLine,
          focusRequestSeq: seq,
          ...(options.previewHtml ? { htmlPreviewRequestSeq: seq } : {}),
        });
      })();
    },
    [fileProvider, record.popup, scopeKey, t]
  );

  const openChangesDiffInWindow = useCallback(
    (filePath: string, filePaths: string[]) => {
      const seq = ++drillSeqRef.current;
      workspaceDetachedPanelsStore.pushDrillTab(scopeKey, {
        id: 'diff:all-changes',
        type: 'diff',
        turnId: 'all-changes',
        filePaths: getSortedUniquePaths(filePaths),
        focusFilePath: filePath,
        focusComment: null,
        focusRequestSeq: seq,
        mode: 'base',
        label: t('sessions.diffTabAllChanges'),
      });
    },
    [scopeKey, t]
  );

  const handleSaveStateChange = useCallback(
    (tabId: string, state: SessionFileSaveViewState) => {
      workspaceDetachedPanelsStore.setSaveState(scopeKey, tabId, state);
    },
    [scopeKey]
  );

  const handleBack = useCallback(
    () => workspaceDetachedPanelsStore.popDrillTab(scopeKey),
    [scopeKey]
  );
  const handleDockBack = useCallback(
    () => workspaceDetachedPanelsStore.dockBack(scopeKey),
    [scopeKey]
  );

  const handleOpenPrLink = useCallback(
    (target: PrLinkTarget) => {
      const bridge = workspaceDetachedPanelsStore.getActiveBridge(
        record.workspaceId,
        record.rootSessionId
      );
      if (bridge?.openPrTab) {
        bridge.openPrTab(target);
        return;
      }
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: record.workspaceSlug, sessionId: record.rootSessionId },
        search: prTargetToSearchParams(target),
      });
    },
    [record.rootSessionId, record.workspaceId, record.workspaceSlug, router]
  );

  const canForceOpenPrLink = useCallback(
    (target: PrLinkTarget) =>
      canOpenPrTargetInApp(target, {
        hasHostedGitHub,
        canUseGitHubMachinePrRpc,
        canUseGitLabMrRpc,
      }),
    [canUseGitHubMachinePrRpc, canUseGitLabMrRpc, hasHostedGitHub]
  );

  const canOpenPrLink = useCallback(
    (target: PrLinkTarget) =>
      canOpenPrTargetInApp(target, {
        hasHostedGitHub,
        canUseGitHubMachinePrRpc,
        canUseGitLabMrRpc,
        prLinkOpenDestination,
      }),
    [canUseGitHubMachinePrRpc, canUseGitLabMrRpc, hasHostedGitHub, prLinkOpenDestination]
  );

  if (
    workspaceMismatch ||
    sessionRevoked ||
    permissionRevoked ||
    record.popup.closed ||
    !activeSession
  ) {
    return null;
  }

  const getBridge = () =>
    workspaceDetachedPanelsStore.getActiveBridge(record.workspaceId, record.rootSessionId);

  const callChatBridge = (
    invoke: (bridge: NonNullable<ReturnType<typeof getBridge>>) => boolean | undefined,
    notifyOnUnavailable = true
  ): boolean => {
    const bridge = getBridge();
    const result = bridge ? invoke(bridge) : undefined;
    if (result !== undefined) return result;
    if (notifyOnUnavailable) {
      toast.error(t('sessions.preview.annotation.chatUnavailable', 'Open the session chat first'));
    }
    return false;
  };

  let body: ReactNode = null;
  if (displayedViewerTab) {
    if (displayedViewerTab.type === 'attachment') {
      body = (
        <SessionFileAttachmentPane
          key={`${activeSession.id}:${displayedViewerTab.id}`}
          file={displayedViewerTab.file}
          sessionId={displayedViewerTab.sessionId}
          active
          className={stylex.props(styles.rootFill).className}
        />
      );
    } else if (displayedViewerTab.type === 'file') {
      const hasWorkspaceChanges = changeFilePaths.some((path) =>
        arePathsEquivalent(path, displayedViewerTab.filePath)
      );
      body = (
        <SessionFileContentView
          key={`${activeSession.id}:${displayedViewerTab.id}`}
          sessionId={activeSession.id}
          session={activeSession}
          filePath={displayedViewerTab.filePath}
          {...(displayedViewerTab.fileId === undefined
            ? {}
            : { fileId: displayedViewerTab.fileId })}
          startLine={displayedViewerTab.startLine}
          endLine={displayedViewerTab.endLine}
          focusRequestSeq={displayedViewerTab.focusRequestSeq}
          htmlPreviewRequestSeq={displayedViewerTab.htmlPreviewRequestSeq}
          sessionLinksEnabled
          defaultHtmlPreview={false}
          defaultReadOnly={false}
          preferNativeMarkdownSelection={false}
          onAddSelectionToChat={
            activeSession.isArchived
              ? undefined
              : (selection) => callChatBridge((b) => b.addDocumentSelection?.(selection))
          }
          fileProvider={fileProvider}
          fileProviderPending={fileProviderPending}
          fileProviderMessage={fileProviderMessage}
          active
          {...(codeCollabFiles.role === undefined
            ? {}
            : { fileProviderRole: codeCollabFiles.role })}
          onSaveStateChange={(state) => handleSaveStateChange(displayedViewerTab.id, state)}
          onAddVisualAnnotationToChat={(reference) =>
            callChatBridge((b) => b.addVisualAnnotationReference?.(reference))
          }
          onToggleVisualAnnotationInChat={(reference) =>
            callChatBridge((b) => b.toggleVisualAnnotationReference?.(reference), false)
          }
          onOpenFile={(target) => {
            openFileInWindow(target.filePath, {
              pathKind: 'canonical',
              ...(target.line === undefined ? {} : { startLine: target.line + 1 }),
            });
          }}
          onOpenDiff={
            hasWorkspaceChanges
              ? (targetPath) => openChangesDiffInWindow(targetPath, changeFilePaths)
              : undefined
          }
          className={stylex.props(styles.rootFill).className}
        />
      );
    } else {
      const isBaseDiff = (displayedViewerTab.mode ?? 'conversation') === 'base';
      const passFileProvider = isBaseDiff || canOpenHistoricalDiffs || needsFileProvider;
      body = (
        <SessionConversationDiffPanel
          active
          sessionId={activeSession.id}
          turnId={displayedViewerTab.turnId}
          filePaths={displayedViewerTab.filePaths}
          focusFilePath={displayedViewerTab.focusFilePath}
          focusComment={displayedViewerTab.focusComment}
          focusRequestSeq={displayedViewerTab.focusRequestSeq}
          mode={displayedViewerTab.mode ?? 'conversation'}
          allChangesScopeSupported={Boolean(fileProvider)}
          refreshToken={isBaseDiff ? allChangesRefreshToken : undefined}
          refreshTrigger={isBaseDiff ? visibleFileRefreshTrigger : undefined}
          fileDiffs={isBaseDiff ? [] : (fileDiffsByTurn[displayedViewerTab.turnId] ?? [])}
          fileDiffsPending={!sessionDiffReady}
          session={activeSession}
          workspaceSession={rootSession ?? activeSession}
          onSendToChat={(reference) => callChatBridge((b) => b.addCommentReference?.(reference))}
          fileProvider={passFileProvider ? fileProvider : null}
          fileProviderPending={passFileProvider ? diffOrTreePending : false}
          onOpenFile={(filePath) => openFileInWindow(filePath, { pathKind: 'canonical' })}
          className={stylex.props(styles.rootFill).className}
        />
      );
    }
  } else if (record.payload.kind === 'files') {
    body = (
      <FileTreeView
        session={activeSession}
        handleOpenFile={(filePath) => openFileInWindow(filePath, { pathKind: 'canonical' })}
        fileProvider={fileProvider}
        fileProviderPending={diffOrTreePending}
        fileProviderMessage={fileProviderMessage}
        autoCodeCollab={false}
        fileMenuItems={fileActions.menuItems}
        changedFilePaths={changeFilePaths}
        isVisible
        refreshTrigger={visibleFileRefreshTrigger}
        viewStateKey={`session-files:${activeSession.id}`}
      />
    );
  } else if (record.payload.kind === 'changes') {
    body = (
      <SessionChangesSidebar
        ready={changesReady}
        synced={changesSynced}
        unavailableMessage={changesUnavailableMessage}
        hasMoreChanges={changesHasMore}
        loadingMoreChanges={changesLoadingMore}
        incompleteChanges={changesIncomplete}
        onLoadMoreChanges={loadMoreChanges}
        onRefreshChanges={refreshChangesNow}
        changeEntries={changeEntries}
        changeFilePaths={changeFilePaths}
        onOpenChangesDiff={openChangesDiffInWindow}
      />
    );
  } else if (record.payload.kind === 'pr') {
    const { prTab, prSessionId, actionSessionId } = record.payload;
    body = (
      <PrTabContainer
        key={prTabKey(prTab)}
        provider={prTab.provider}
        baseUrl={prTab.provider === 'gitlab' ? prTab.baseUrl : undefined}
        machineId={activeSession.machineId}
        sessionId={prTab.isAssociated ? prSessionId : undefined}
        actionSessionId={prTab.isCurrentWorkPr ? actionSessionId : null}
        repoFullName={prTab.repoFullName}
        prNumber={prTab.prNumber}
        headCommitSha={prTab.headCommitSha}
        className={stylex.props(styles.background).className}
        visible
      />
    );
  } else if (record.payload.kind === 'browser') {
    body = (
      <SessionBrowserPanel
        session={activeSession}
        instanceId={record.tabId}
        active
        urlNavigationRequest={record.payload.urlNavigationRequest ?? null}
        onUrlNavigationRequestHandled={(requestId) =>
          workspaceDetachedPanelsStore.clearBrowserUrlNavigationRequest(scopeKey, requestId)
        }
        onTabLabelChange={(label) => workspaceDetachedPanelsStore.setDynamicLabel(scopeKey, label)}
        onAddVisualAnnotationToChat={(reference) =>
          callChatBridge((b) => b.addVisualAnnotationReference?.(reference))
        }
        onToggleVisualAnnotationInChat={(reference) =>
          callChatBridge((b) => b.toggleVisualAnnotationReference?.(reference), false)
        }
        onAddSelectionToChat={
          activeSession.isArchived
            ? undefined
            : (selection) => callChatBridge((b) => b.addDocumentSelection?.(selection), false)
        }
      />
    );
  } else if (
    record.payload.kind === 'ios-simulator' ||
    record.payload.kind === 'android-emulator'
  ) {
    body = (
      <SessionDevicePreviewPanel
        platform={record.payload.kind === 'ios-simulator' ? 'ios' : 'android'}
        session={activeSession}
        instanceId={record.tabId}
        autoAttachExisting={record.payload.isPrimary}
        onTabLabelChange={(label) => workspaceDetachedPanelsStore.setDynamicLabel(scopeKey, label)}
        active
        onAttachScreenshot={(file) =>
          callChatBridge((b) => b.attachSimulatorScreenshot?.(activeSession.id, file), false)
        }
      />
    );
  }

  if (!body) return null;

  const effectiveRootLabel = record.dynamicLabel ?? record.rootLabel;
  const activeSaveState = displayedViewerTab
    ? record.saveStates[displayedViewerTab.id]
    : record.saveStates[record.tabId];
  const prDetail =
    record.payload.kind === 'pr' ? formatPrTabDisplayTitle(record.payload.prTab) : null;
  const headerTitle = activeDrillTab
    ? activeDrillTab.type === 'diff' && activeDrillTab.focusFilePath
      ? getBasename(activeDrillTab.focusFilePath)
      : activeDrillTab.label
    : prDetail
      ? `${effectiveRootLabel} ${prDetail}`
      : effectiveRootLabel;
  const sessionTitle = activeSession.title?.trim() || record.sessionTitle;
  const windowTitle = formatDetachedPanelWindowTitle({
    panelTitle: effectiveRootLabel,
    detail: activeDrillTab ? headerTitle : prDetail,
    sessionTitle,
    repoName: record.payload.kind === 'pr' ? record.payload.prTab.repoFullName : record.repoName,
  });
  const moreFilePath = displayedViewerTab?.type === 'file' ? displayedViewerTab.filePath : null;
  const iconKind = activeDrillTab
    ? activeDrillTab.type === 'diff'
      ? 'diff'
      : 'file'
    : record.kind;
  const iconFilePath = activeDrillTab
    ? activeDrillTab.type === 'file'
      ? activeDrillTab.filePath
      : undefined
    : record.payload.kind === 'file'
      ? record.payload.tab.filePath
      : undefined;

  return (
    <PrLinkProvider
      onOpenPrTab={
        hasHostedGitHub || canUseGitHubMachinePrRpc || canUseGitLabMrRpc
          ? handleOpenPrLink
          : undefined
      }
      canOpenPrTab={canOpenPrLink}
      canForceOpenPrTab={canForceOpenPrLink}
    >
      <DetachedPanelWindowPortal
        target={record}
        title={headerTitle}
        windowTitle={windowTitle}
        subtitle={sessionTitle !== headerTitle ? sessionTitle : undefined}
        icon={<SidePanelTabIcon tab={{ kind: iconKind, filePath: iconFilePath }} />}
        dirty={activeSaveState?.dirty}
        saving={activeSaveState?.saving}
        conflict={Boolean(activeSaveState?.conflict || activeSaveState?.error)}
        moreSlot={
          moreFilePath ? (
            <SessionFileActionsMenu filePath={moreFilePath} items={fileActions.menuItems} />
          ) : undefined
        }
        onBack={activeDrillTab !== null ? handleBack : undefined}
        onDockBack={handleDockBack}
      >
        {body}
      </DetachedPanelWindowPortal>
    </PrLinkProvider>
  );
});
