import { useGithubWorkspaceQuery, useGithubWorkspaceStatus } from '@/hooks/use-github-workspace';
import { cn } from '@lody/views/lib/cn';
import { useWorkspaceClientPlugins } from '../../plugins/client-host-provider';
import { usePluginSessionSwitch } from '../../plugins/use-session-events';
import { useMySessionScope } from '@/hooks/use-visible-session-metas';
import { useSessionOwnerAccess } from '@/hooks/use-session-owner-access';
import { useIosSimulatorPreviewRequest } from './ios-simulator/use-ios-simulator-preview-request';
import { machineSupportsAndroidEmulatorProtocol } from '@lody/shared';
import { copyTextToClipboard, writeTextToClipboard } from '@/lib/clipboard';
import { capturePaywallShown, capturePaywallUpgradeClicked } from '@/lib/billing-funnel-analytics';
import { SessionHistoryAccessBoundary } from './session-history-access-boundary';
import { useSessionForkCapabilities } from '@/hooks/use-session-fork-capabilities';
import { requireWorkspaceFeature } from '@/lib/workspace-feature';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { resolveLinkedWorkspaceGitHubRepo, resolveSessionRepoFullName } from '@/lib/session-repo';
import { usePlatformCapability } from '@lody/platform/react';
import {
  useArchiveConfirmationRequest,
  useArchiveSessionWithConfirmation,
} from './session-sub-conversation-confirmation';
import { buildDraftUserHistoryEntry, ownDisplayName } from '@/lib/session-attachment-draft';
import { pendingSessionLinkAtom } from '@/lib/session-deep-link';
import { windowPreparationAtom } from '@/lib/window-preparation';
import { useEmptySessionDraft } from '@/hooks/use-empty-session-draft';
import { sessionHasUnreadMessages } from '@/lib/session-read-receipt';
import {
  getEffectiveSessionActivitySummary,
  resolveSidebarLogicalParentRowId,
} from './session-list-rows';
import { MobileLaterSheet, MobileSectionNameSheet } from '../mobile/mobile-later-sheet';
import { resolveSessionPinSectionId } from '@/components/pin-section-menu';
import { useWorkspacePinSectionActions } from '@/hooks/use-pin-section-actions';
import { useOrganization } from '@/hooks/useOrganization';
import { useSessionFollowsParent } from '@/hooks/use-session-follows-parent';
import { isDefaultSessionPin } from '@/lib/sidebar-status-group';
import {
  useCanManageSessionStatus,
  useMobileStatusActions,
} from '../mobile/use-mobile-status-actions';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  CircleCheck,
  Clock,
  Ellipsis,
  Focus,
  FolderInput,
  FileText,
  Folder,
  GitBranch,
  GitBranchPlus,
  GitFork,
  Github,
  Image,
  Link,
  LockKeyhole,
  MessageSquarePlus,
  Monitor,
  Pencil,
  Pin,
  Plus,
  Search,
  Trash2,
  Unlink,
  Users,
  SquareArrowOutUpRight,
  X,
} from 'lucide-react';
import { CuidaSidebarExpandOutline } from '@lody/ui';
import { SidebarHistoryControls } from '../sidebar-history-controls';
import { Spinner } from '@lody/ui/spinner';
import { useTranslation } from 'react-i18next';
import { Button } from '@lody/ui/button';
import { PluginRoute } from '../../plugins/plugin-route';
import { MobilePluginContainer } from '../../plugins/mobile-container';
import { buildPluginPanelCloseNavigation } from '../../plugins/routed-navigation';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { useComposerNavigationFocus } from '../chat/submission/use-composer-navigation-focus';
import { usePostHog } from '@/lib/posthog-context';
import {
  getProjectRefBranch,
  getServerNow,
  statusViewTier,
  getSessionRoomId,
  isLoroRepoDocDeleted,
  isManagedRemoteProject,
  resolveProjectGitHubRepo,
  resolveProjectRemoteRepo,
  resolveProjectRepoLabel,
  resolveSessionPullRequestViews,
  MACHINE_PROTOCOL_CAPABILITIES,
  machineSupportsProtocolCapability,
  type CommentReferencePayload,
  type LocalProjectHistoryProvider,
  type LocalProjectId,
  type LocalProjectMeta,
  type SessionFilePayload,
  type SessionId,
  type SessionMeta,
  type SessionStatus,
  type ConversationMessage,
  type VisualAnnotationReferencePayload,
  type WorkspaceId,
} from '@lody/shared';
import {
  SessionChatInterface,
  type SessionChatInterfaceHandle,
  type SessionChatInterfaceProps,
  type SessionChatToolbar,
} from '@/components/sessions/session-chat-interface';
import { WorktreeIcon } from '@/components/icons/worktree-icon';
import {
  getSessionForkDestinationOptions,
  type SessionForkDestination,
  type SessionForkWorktreeAvailability,
} from '@/components/sessions/session-fork-destination-menu';
import {
  clearSessionChatInputDrafts,
  setSessionChatInputTextDraft,
} from '@/components/sessions/session-chat-input-area';
import {
  RenameSessionDialog,
  type RenameSessionDialogTarget,
} from '@/components/sessions/rename-session-dialog';
import { useOpenParentConversationPicker } from '@/components/sessions/parent-conversation-picker-dialog';
import { ChatShareImageDialog } from '@/components/sessions/chat-share-image-dialog';
import {
  DraftSessionChatInterface,
  type DraftSessionChatInterfaceHandle,
  type DraftSessionSendPayload,
} from '@/components/sessions/draft-session-chat-interface';
import { SessionMentionDropLayer } from '@/components/sessions/session-mention-drop-layer';
import { PluginSessionActions, usePluginPanelTitle } from '../../plugins/shell-surfaces';
import { eventRefs } from '../../plugins/session-events';
import { BaseHeader } from '@/components/page-headers/base-header';
import { useIsMobile } from '@/hooks/use-mobile';
import { usePublishSessionViewing } from '@/hooks/use-publish-session-viewing';
import { useFireOncePerKey } from '@/hooks/use-fire-once';
import { useMachineOnlineStatus } from '@/hooks/use-machine-online-status';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { atom, useAtomValue, useSetAtom, useStore } from 'jotai';
import {
  dismissOptimisticFork,
  isStandaloneOptimisticForkPlacement,
  optimisticForkRegistryAtom,
} from '@/lib/optimistic-session-fork';
import {
  useOptimisticForkRecord,
  useOptimisticRootForkSessions,
  useSessionForkController,
} from '@/hooks/use-optimistic-session-fork';
import { selectAtom } from 'jotai/utils';
import {
  terminalControllerAtom,
  terminalDockAvailableAtom,
  terminalDockCanCreateAtom,
  terminalDockOpenAtom,
} from '@/components/terminal/terminal-controller';
import { useMacWindowControlsOverPage } from '@/hooks/use-mac-window-controls';
import { isElectronRenderer } from '@/lib/electron';
import { useWindowsCaptionPadStyle } from '@/ui/window-drag-region';
import {
  getZenAwarePanelToggleState,
  mainPageAtWindowEdgeAtom,
  showNavigationSidebarAtom,
  zenLayoutModeAtom,
  zenRightPanelAtom,
} from '@/atoms/layout-state';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { useNativeSideRail } from '../mobile/native-side-rail';
import * as stylex from '@stylexjs/stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { useDocumentTitle } from '@/hooks/use-document-title';
import { useTabStatus, type TabStatus } from '@/hooks/use-tab-status';
import {
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  activeWorkspaceRuntimeAtom,
  runtimeInitializingAtom,
} from '@/atoms';
import { lodyControlConnectionStateAtom } from '@/atoms/control-connection';
import type { WorkspaceRuntime } from '@/atoms/runtime';
import { localHomeDirAtom, localMachineIdAtom } from '@/atoms/local-probe';
import {
  sessionMetaAtomFamily,
  childSessionsAtomFamily,
  archivedChildSessionsAtomFamily,
  archivedSideSessionsAtomFamily,
  sessionMetaCacheAtom,
  setDocMetaByRoomIdAtom,
  sideSessionsAtomFamily,
  docMetaCacheReadyAtom,
  sessionMetaCacheSettledAtomFamily,
} from '@/atoms/doc-meta';
import { sessionLiveStatusAtomFamily } from '@/atoms/presence';
import { sessionProjectMemberSelectionAtomFamily } from '@/atoms/session-project-member-selection';
import {
  BotFollowingButton,
  BotHostCrumb,
  useHostBotId,
} from '@/components/bot/bot-hosted-session';
import { SessionTabBar, type ViewerTabItem } from './session-tab-bar';
import {
  getSideChatLauncherState,
  SessionSidePanelEmptyState,
  SessionSidePanelTabBar,
  SidePanelTabIcon,
  type SessionSidePanelOption,
  type SessionSidePanelTabItem,
} from './session-side-panel-tab-bar';
import {
  alignSplitPairInTabOrder,
  createSidePanelInstance,
  DetachedPanelWindowPortal,
  formatDetachedPanelWindowTitle,
  formatPrTabDisplayTitle,
  getEffectiveSidePanelTabSplit,
  getSidePanelTabCloseFallback,
  getSidePanelTabSelection,
  getSidePanelTabStateAfterClose,
  getSideSessionPanelTabId,
  isDetachableSidePanelKind,
  isMultiInstanceSidePanelKind,
  isPersistablePanelInstanceKind,
  isPersistableSidePanelSelection,
  isSingletonSidePanelKind,
  isViewerTabId,
  isWorkspacePersistentDetachedKind,
  normalizeSidePanelInstance,
  orderSidePanelTabs,
  parseSidePanelKindFromId,
  parseSideSessionPanelTabId,
  reconcileSidePanelTabOrder,
  renameSidePanelTabIdInOrder,
  reorderSidePanelTabIds,
  SIDE_PANEL_REGISTRY,
  useSessionDetachedPanels,
  workspaceDetachedPanelsStore,
  type ActiveSessionDetachedBridge,
  type PendingSessionRedockRequest,
  type PersistablePanelInstanceKind,
  type SessionDetachedPanelWindowEntry,
  type SessionScopedDetachedKind,
  type SidePanelInstance,
  type SidePanelKind,
  type SidePanelTabSplit,
  type SingletonSidePanelKind,
  type SplittableSidePanelKind,
  type ViewerTab,
  type WorkspaceDetachedPanelPayload,
} from './side-panel';
import {
  clearFileViewerScrollTop,
  clearFileViewerUnsavedDraft,
} from './side-panel/file-viewer-view-state-cache';
import { getPublicBrowserBridge } from '@/lib/electron-ipc-client';
import { getSessionTabCloseTarget, type SessionTabFocusRegion } from './session-tab-close-target';
import {
  SIDE_PANEL_SPLIT_RATIO_DEFAULT,
  SIDE_PANEL_SPLIT_RATIO_VAR,
  SidePanelSplitHandle,
} from './side-panel-split-handle';
import {
  MobileSessionTabButton,
  MobileSessionTabSheet,
  hasBackgroundUnread,
  type ConversationTabEntry,
  type ViewerTabEntry,
} from '@/components/mobile/mobile-session-tab-sheet';
import {
  MobileSessionMenuSheet,
  type MobileSessionMenuAction,
  type MobileSessionMenuInfoRow,
} from '@/components/mobile/mobile-session-menu-sheet';
import { SessionShareMobileMenu } from '@/components/sharing/session-share-mobile-menu';
import { MobileFileViewerDrawer } from '@/components/mobile/mobile-file-viewer-drawer';
import {
  GlassIconButton,
  MobileSessionHeaderBackButton,
} from '@/components/mobile/glass-icon-button';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { toast } from '@/lib/toast';

import { SessionConversationDiffPanel } from './session-conversation-diff-panel';
import { SessionFileContentView, type SessionFileSaveViewState } from './session-file-content-view';
import { SessionFileAttachmentPane } from '../ai-gui/session-file-attachment';
import { SessionFileQuickOpen } from './session-file-quick-open';
import { PrTabContainer } from './pr-tab-container';
import { useMachineGitHubPrFallbackMachineId } from '@/hooks/use-machine-github-pr-fallback';
import {
  canMachineHandleGitLabMrRpc,
  canOpenPrTargetInApp,
  matchesPrTabUrl,
  prTabKey,
  resolveActivePrTab,
  type SelectedPrTab,
} from './pr-tab-target';
import { getGitHostPresentation } from '@/lib/git-host-presentation';
import { PrLinkProvider, type PrLinkTarget } from '@/components/ai-gui/pr-link-context';
import { resolveBuiltInBrowserLinkTarget } from '@/components/ai-gui/external-link-browser-context';
import { SessionBrowserPanel, toPublicBrowserId } from './session-browser-panel';
import {
  MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS,
  MAX_MANAGED_PREVIEW_FRAMES,
} from './managed-preview-frame-cache';
import {
  nextBackgroundBrowserExpiryDelay,
  reconcileBackgroundBrowserSessions,
  removeBackgroundBrowserSession,
  type BackgroundBrowserSessionEntry,
} from './session-browser-resume-state';
import {
  SessionDevicePreviewPanel,
  SessionIosSimulatorPanel,
} from './ios-simulator/session-ios-simulator-panel';
import { getIosSimulatorPanelAvailability } from '@/lib/ios-simulator/ios-simulator-model';
import { getMachineMetaByIdAtomFamily } from '@/atoms/machines';
import { deletePrCacheEntriesForSession } from '@/lib/github-pr-cache';
import { FileTreeView } from './components/file-tree-view';
import { useSessionFileActions } from '@/hooks/use-session-file-actions';
import { SessionFileActionsMenu } from './session-file-actions-menu';
import {
  MobileProjectFileBrowser,
  type MobileProjectFileBrowserHandle,
} from '@/components/files/mobile-project-file-browser';
import { buildSessionLink } from '@lody/shared/session-link';
import { buildAppSessionUrl } from '@/lib/session-app-url';
import { getCommandKeybindings, useCommand } from '@/lib/commands';
import { isPreviewFocusCaptured } from '@/lib/commands/preview-focus-capture';
import { useDesktopTabCloser } from '@/lib/desktop-tab-or-window-close';
import { useSemanticActionRouter } from '@/lib/commands/use-semantic-action-router';
import type { SemanticActionRouter } from '@/lib/commands/semantic-action-router';
import { prLinkOpenDestinationAtom, semanticShortcutsFeatureEnabledAtom } from '@/atoms/settings';
import { getBasename } from '@/lib';

import {
  resolveSessionFileOpenTarget,
  resolveDirectMarkdownFileOpenTarget,
  type SessionFileOpenPathKind,
} from '@/lib/session-file-open-target';
import { isSessionMarkdownPath } from '@/lib/session-file-language';
import { CollapsedSidebarShellFrame } from './collapsed-sidebar-shell-frame';
import { SessionNotFound } from './session-not-found';
import { SessionSyncingIndicator } from './session-syncing-indicator';
import { SessionMobileDiffDrawer, type MobileDiffView } from './session-mobile-diff-drawer';
import { Drawer, DrawerContent, DrawerTitle } from '@/ui/drawer';
import { VaulDrawerBody } from '@/components/mobile/vaul-drawer-edge-back-zone';
import { Dialog } from '@/ui/dialog';
import {
  isArchivedInputCleanupPendingError,
  isArchivedLocalProjectRestoreUnavailableError,
  SessionCreateBillingError,
  useSessionActions,
} from '@/hooks/use-session-actions';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { useResolvedMachineMeta } from '@/hooks/use-resolved-machine-meta';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { areStringArraysEqual } from './session-diff-summary';
import {
  areDiffCommentFocusTargetsEqual,
  arePathsEquivalent,
  getDiffCommentFocusTargetFromReference,
  type DiffCommentFocusTarget,
} from './session-conversation-diff-types';
import { useSessionDiffSummary } from './use-session-diff-summary';
import { userAtom } from '@/atoms';
import {
  appendTabOrderId,
  createDraftSessionTab,
  filterPendingPromotedChildSessions,
  getDraftTabLabel,
  isDraftSessionTabId,
  mergeTabOrderGroup,
  readPersistedDraftTabs,
  readStoredLastActiveTabState,
  readStoredTabOrder,
  removeTabOrderId,
  replaceTabOrderId,
  writePersistedDraftTabs,
  writeStoredLastActiveTabState,
  writeStoredTabOrder,
  type DraftSessionTab,
} from '@/lib/session-draft-tabs';
import {
  getPullRequestNumber,
  getPullRequestRepoFullName,
  getSessionGitHubState,
} from '@/lib/session-github-state';
import {
  buildSessionProjectMemberRows,
  resolveSessionProjectMemberRow,
} from '@/lib/session-project-members';
import {
  resolveMachineDotlodyPath,
  resolveSessionWorkspacePath,
} from '@/lib/session-workspace-path';
import { GitLabIcon } from '@/lib/git-host-presentation';
import { getSessionProjectAnalytics } from '@/lib/session-repo';
import {
  closePersistedSessionTab,
  closeSideChatSession,
  reinsertSidePanelTabOnRollback,
  shouldApplyPersistedCloseSnapshot,
} from '@/lib/session-tab-close';
import {
  isSessionDeleteDeniedError,
  useCanPermanentlyDeleteSession,
} from '@/hooks/use-session-delete-guard';
import {
  EMPTY_SESSION_TAB_ID,
  getSessionTabFallback,
  isArchivedOutsideWorkspace,
  isSessionTabClosed,
  formatExplicitSessionTabSearch,
  formatSessionTabSearch,
  parseSessionTabSearch,
  resolveActiveSessionTab,
  type ParsedSessionTabSearch,
} from '@/lib/session-tab-url';
import {
  getSessionNavigationLocation,
  resolveCurrentWorkspaceTabNavigation,
  resolveSessionTabRestoreNavigation,
  type SessionNavigationTarget,
} from '@/lib/session-navigation';
import { getSessionDetailInitialTabState } from '@/lib/session-detail-initial-state';
import { recordSessionRenderTrace, shortTraceId } from '@/lib/session-render-trace';
/* Relative, not `@/providers/*`: the Electron web tsconfig maps only an
   allowlist of `@/` subpaths and has no `@/providers/*` entry, so the alias
   spelling type-checks here but breaks `@lody/electron`. */
import { useWorkspaceRouteTargetSlug } from '../../providers/workspace-route-target';
import {
  resolveSessionFileProviderOpenPath,
  type SessionFileProviderOpenPathResolution,
} from '@/lib/session-file-provider-symlink';
import {
  getProviderFileViewerTabId as getFileViewerTabId,
  refreshPinnedProviderFileViewerTab,
} from '@/lib/session-file-provider-open-result';
import { canOpenHistoricalSessionDiffs } from '@/lib/session-file-provider';
import { useSessionDocSyncState } from '@/hooks/use-session-doc';
import { useDelayedFlag } from '@/hooks/use-delayed-flag';
import { isSyncingRoomSyncState } from '@/lib/room-sync-state';
import {
  CODE_COLLAB_CHECKING_MESSAGE,
  useCodeCollabSessionFileProvider,
} from '@/hooks/use-code-collab-session-file-provider';
import { useCodeCollabRequestedRole } from '@/hooks/use-code-collab-requested-role';
import { resolveEffectiveCodeCollabWorkspaceId } from '@/lib/code-collab-workspace-id';
import { LoadingPlaceholder } from '@/components/loading-placeholder';
import {
  DesktopSessionDetailLayout,
  useDesktopConversationHeaderStyle,
} from './desktop-session-detail-layout';
import { TerminalDockHost } from '@/components/terminal-dock-host';
import {
  resolveSessionDetailPresenceState,
  resolveSessionDetailVisibilityState,
} from '@/lib/session-detail-presence';
import { getSessionDetailSkipTargetId } from '@/lib/session-detail-a11y';
import {
  canUseProjectHistoryProjectControl,
  importProjectHistoryForLocalProject,
} from '@/lib/project-history-control-client';
import {
  getExternalHistoryProviderLabel,
  getExternalHistoryRefreshKey,
  shouldRefreshExternalHistoryOnOpen,
} from '@/lib/external-history-refresh';
import { useSessionSharing } from '@/hooks/use-session-sharing';
import {
  getSessionSharingDescription,
  getSessionSharingLabel,
  SessionShareDialog,
} from '@/components/session-sharing';
import type { SessionSharingState } from '@/lib/session-sharing';
import {
  EMPTY_COMMENT_REFERENCE_KEYS,
  getCommentReferenceKey,
} from '@/components/chat/comment-reference-state';
import {
  EMPTY_VISUAL_ANNOTATION_REFERENCE_KEYS,
  getVisualAnnotationReferenceKey,
} from '@/components/chat/visual-annotation-reference-state';
import { isNativeAppShell } from '@/lib/native-platform';
import {
  capturePostHogEvent,
  createThrottledCapture,
  getDurationSinceMs,
  getPerformanceNowMs,
} from '@/lib/posthog-analytics';
import { buildSessionCreateAcpAnalyticsProperties } from '@/lib/session-create-analytics';
import { persistAgentSessionDefaults } from '@/lib/local-storage-cache';
import { SubConversationsPanel, useHasSubConversations } from './sub-conversations-panel';
import { SessionChangesSidebar } from './session-changes-sidebar';

type ViewerOpenDestination =
  | { readonly kind: 'sidebar' }
  | { readonly kind: 'detached'; readonly windowTabId: string };

type DetachedPanelBodyHandlers = {
  readonly openInThisWindow: (filePath: string, options?: SessionDetailOpenFileOptions) => void;
  readonly openCanonicalInThisWindow: (filePath: string) => void;
  readonly openHtmlInThisWindow: (filePath: string) => void;
  readonly openChangesDiffInThisWindow: (filePath: string, filePaths: string[]) => void;
  readonly openTurnDiffInThisWindow: (turnId: string, filePath: string) => void;
};

type DetachedPanelWindowBridge = {
  openFile: (
    destination: ViewerOpenDestination,
    filePath: string,
    options?: SessionDetailOpenFileOptions
  ) => void;
  openChangesDiff: (
    destination: ViewerOpenDestination,
    filePath: string,
    filePaths: string[]
  ) => void;
  openTurnDiff: (destination: ViewerOpenDestination, turnId: string, filePath: string) => void;
  popDrill: (windowTabId: string) => void;
  dockBack: (tabId: string) => void;
  renderBody: (
    entry: SessionDetachedPanelWindowEntry,
    kind: SessionScopedDetachedKind,
    displayedViewerTab: ViewerTab | null,
    handlers: DetachedPanelBodyHandlers
  ) => ReactNode;
};

type DetachedSidePanelItemProps = {
  entry: SessionDetachedPanelWindowEntry;
  kind: SessionScopedDetachedKind;
  displayedViewerTab: ViewerTab | null;
  headerTitle: string;
  windowTitle: string;
  headerSubtitle?: string;
  iconKind: SidePanelKind;
  iconFilePath?: string;
  iconPending?: boolean;
  dirty?: boolean;
  saving?: boolean;
  conflict?: boolean;
  hasBack: boolean;
  moreFilePath: string | null;
  fileMenuItems?: ReturnType<typeof useSessionFileActions>['menuItems'];
  contentDeps: readonly unknown[];
  bridgeRef: RefObject<DetachedPanelWindowBridge | null>;
};

function areDetachedSidePanelItemPropsEqual(
  prev: DetachedSidePanelItemProps,
  next: DetachedSidePanelItemProps
): boolean {
  if (
    prev.entry !== next.entry ||
    prev.kind !== next.kind ||
    prev.displayedViewerTab !== next.displayedViewerTab ||
    prev.headerTitle !== next.headerTitle ||
    prev.windowTitle !== next.windowTitle ||
    prev.headerSubtitle !== next.headerSubtitle ||
    prev.iconKind !== next.iconKind ||
    prev.iconFilePath !== next.iconFilePath ||
    prev.iconPending !== next.iconPending ||
    prev.dirty !== next.dirty ||
    prev.saving !== next.saving ||
    prev.conflict !== next.conflict ||
    prev.hasBack !== next.hasBack ||
    prev.moreFilePath !== next.moreFilePath ||
    prev.fileMenuItems !== next.fileMenuItems ||
    prev.bridgeRef !== next.bridgeRef ||
    prev.contentDeps.length !== next.contentDeps.length
  ) {
    return false;
  }
  for (let i = 0; i < prev.contentDeps.length; i += 1) {
    if (!Object.is(prev.contentDeps[i], next.contentDeps[i])) return false;
  }
  return true;
}

const DetachedSidePanelItem = memo(function DetachedSidePanelItem({
  entry,
  kind,
  displayedViewerTab,
  headerTitle,
  windowTitle,
  headerSubtitle,
  iconKind,
  iconFilePath,
  iconPending,
  dirty,
  saving,
  conflict,
  hasBack,
  moreFilePath,
  fileMenuItems,
  bridgeRef,
}: DetachedSidePanelItemProps) {
  const { tabId } = entry;
  const openInThisWindow = useCallback(
    (filePath: string, options?: SessionDetailOpenFileOptions) => {
      bridgeRef.current?.openFile({ kind: 'detached', windowTabId: tabId }, filePath, options);
    },
    [bridgeRef, tabId]
  );
  const openCanonicalInThisWindow = useCallback(
    (filePath: string) => {
      bridgeRef.current?.openFile({ kind: 'detached', windowTabId: tabId }, filePath, {
        pathKind: 'canonical',
      });
    },
    [bridgeRef, tabId]
  );
  const openHtmlInThisWindow = useCallback(
    (filePath: string) => {
      bridgeRef.current?.openFile({ kind: 'detached', windowTabId: tabId }, filePath, {
        pathKind: 'canonical',
        source: 'html_attachment',
        previewHtml: true,
      });
    },
    [bridgeRef, tabId]
  );
  const openChangesDiffInThisWindow = useCallback(
    (filePath: string, filePaths: string[]) => {
      bridgeRef.current?.openChangesDiff(
        { kind: 'detached', windowTabId: tabId },
        filePath,
        filePaths
      );
    },
    [bridgeRef, tabId]
  );
  const openTurnDiffInThisWindow = useCallback(
    (turnId: string, filePath: string) => {
      bridgeRef.current?.openTurnDiff({ kind: 'detached', windowTabId: tabId }, turnId, filePath);
    },
    [bridgeRef, tabId]
  );
  const handleBack = useCallback(() => {
    bridgeRef.current?.popDrill(tabId);
  }, [bridgeRef, tabId]);
  const handleDockBack = useCallback(() => {
    bridgeRef.current?.dockBack(tabId);
  }, [bridgeRef, tabId]);

  const handlers = useMemo<DetachedPanelBodyHandlers>(
    () => ({
      openInThisWindow,
      openCanonicalInThisWindow,
      openHtmlInThisWindow,
      openChangesDiffInThisWindow,
      openTurnDiffInThisWindow,
    }),
    [
      openCanonicalInThisWindow,
      openChangesDiffInThisWindow,
      openHtmlInThisWindow,
      openInThisWindow,
      openTurnDiffInThisWindow,
    ]
  );

  const body = bridgeRef.current?.renderBody(entry, kind, displayedViewerTab, handlers) ?? null;
  if (!body) return null;

  return (
    <DetachedPanelWindowPortal
      target={entry}
      title={headerTitle}
      windowTitle={windowTitle}
      subtitle={headerSubtitle}
      icon={
        <SidePanelTabIcon tab={{ kind: iconKind, filePath: iconFilePath, pending: iconPending }} />
      }
      dirty={dirty}
      saving={saving}
      conflict={conflict}
      moreSlot={
        moreFilePath && fileMenuItems ? (
          <SessionFileActionsMenu filePath={moreFilePath} items={fileMenuItems} />
        ) : undefined
      }
      onBack={hasBack ? handleBack : undefined}
      onDockBack={handleDockBack}
    >
      {body}
    </DetachedPanelWindowPortal>
  );
}, areDetachedSidePanelItemPropsEqual);

const getViewerTabAnalyticsType = (tabId: string): 'file' | 'diff' | 'attachment' =>
  tabId.startsWith('file:') ? 'file' : tabId.startsWith('attachment:') ? 'attachment' : 'diff';

type SessionDetailOpenFileOptions = {
  /** Analytics only. */
  readonly source?:
    | 'file_tree'
    | 'conversation_file_diff'
    | 'lsp'
    | 'diff_header'
    | 'html_attachment';
  /** Defaults to `markdown-href`; see `lib/session-file-open-target.ts`. */
  readonly pathKind?: SessionFileOpenPathKind;
  /** Explicit 1-based anchor, for callers that have one without encoding it in the path. */
  readonly startLine?: number;
  readonly endLine?: number;
  /** Enter rendered HTML after the file snapshot becomes available. */
  readonly previewHtml?: boolean;
};

/** Mobile diff sheet state */
type MobileDiffState = {
  turnId: string;
  filePaths: string[];
  focusFilePath: string | null;
  focusComment?: DiffCommentFocusTarget | null;
  focusRequestSeq: number;
  mode?: 'conversation' | 'base';
  view?: MobileDiffView;
} | null;

type PendingSessionShare = {
  session: SessionMeta;
  sharing: SessionSharingState;
};

type ExternalHistoryRefreshViewState = {
  key: string;
  provider: LocalProjectHistoryProvider;
};

type ViewerTabSaveState = SessionFileSaveViewState & {
  readonly saveRequestSeq: number;
  readonly copyMarkdownRequestSeq: number;
};

const EMPTY_VIEWER_TAB_SAVE_STATE: ViewerTabSaveState = {
  dirty: false,
  canSave: false,
  saving: false,
  conflict: false,
  error: false,
  saveRequestSeq: 0,
  copyMarkdownRequestSeq: 0,
};

/* Top inset for mobile full-screen drawer edge-swipe strips (PR / Browser /
   Files). Sized for the tallest fixed header (`pr-tab-view.tsx` /
   Files header at `3.5rem + safe-area-top`) so the strip never covers a
   back control; shorter bars (browser toolbar) simply get a small gap. */
const MOBILE_DRAWER_HEADER_INSET = 'calc(3.5rem + var(--safe-area-top))';

/* Synthetic ids for the mobile tab sheet's Viewer group entries that aren't
   real viewer tabs — Files / PR / Browser open their own full-screen surface.
   Namespaced so they never collide with a real file/diff `ViewerTabItem.id`. */
const EMPTY_LOCAL_PROJECTS: Record<LocalProjectId, LocalProjectMeta> = {};
const MOBILE_PR_VIEWER_ID = 'mobile-viewer:pr';
const MOBILE_BROWSER_VIEWER_ID = 'mobile-viewer:browser';
const MOBILE_ANDROID_EMULATOR_VIEWER_ID = 'mobile-viewer:android-emulator';
const MOBILE_IOS_SIMULATOR_VIEWER_ID = 'mobile-viewer:ios-simulator';
const MOBILE_FILES_VIEWER_ID = 'mobile-viewer:files';

/* Minimum width the desktop right sidebar gets when the PR tab opens into a
   collapsed or empty panel — PR content (title + branch row + merge action +
   conversation) is unreadably cramped at the default ~25% split. Honored only
   when the window is wide enough; see DesktopSessionDetailLayout. */
const PR_SIDEBAR_MIN_WIDTH_PX = 500;
/** Minimum readable width when opening code, files, or diff views in the right panel. */
const CODE_DIFF_SIDEBAR_MIN_WIDTH_PX = 440;
/** Two device screens side by side need roughly two portrait phones' width. */
const DEVICE_SPLIT_SIDEBAR_MIN_WIDTH_PX = 720;

const detailStyles = stylex.create({
  muted: { color: 'hsl(var(--muted-foreground) / 1)' },
  confirmSmall: { maxWidth: '24rem' },
  confirmMedium: { maxWidth: '28rem' },
  mobileHeader: {
    position: 'absolute',
    insetInline: 'calc(var(--spacing) * 0)',
    top: 'calc(var(--spacing) * 0)',
    zIndex: 30,
    borderBottomWidth: 0,
    backgroundColor: 'color-mix(in oklab, hsl(var(--background) / 1) 55%, transparent)',
    backdropFilter: 'blur(var(--blur-xl))',
  },
  fullDrawer: {
    width: '100%',
    maxWidth: 'none',
    inset: 'calc(var(--spacing) * 0)',
    borderWidth: 0,
    borderRadius: 0,
  },
  touchBackButton: { marginLeft: 'calc(var(--spacing) * -1)', flexShrink: 0 },
  projectInfo: {
    display: 'flex',
    minWidth: 0,
    flexDirection: 'column',
    justifyContent: 'center',
    lineHeight: 1.4,
  },
  projectPrimaryRow: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    gap: space[1.5],
  },
  projectPrimary: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.95rem',
    fontWeight: 600,
    color: 'hsl(var(--foreground))',
  },
  projectSubtitle: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    gap: space[1],
    fontSize: '0.75rem',
    lineHeight: '1rem',
    color: 'hsl(var(--muted-foreground))',
  },
  inlineIcon: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
  },
  icon12: {
    width: '12px',
    height: '12px',
  },
  icon14: {
    width: '14px',
    height: '14px',
  },
  icon16: {
    width: '16px',
    height: '16px',
  },
  bottomPanelIcon: { rotate: '-90deg' },
  rightPanelIcon: { rotate: '180deg' },
  rootFill: {
    height: '100%',
  },
  shrink: {
    flexShrink: 0,
  },
  fillNoShrink: {
    height: '100%',
    flexShrink: 0,
  },
  background: {
    backgroundColor: 'hsl(var(--background))',
  },
  loading: {
    position: 'absolute',
    inset: 0,
    display: 'flex',
    height: '100%',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
  },
  loadingText: {
    fontSize: '0.875rem',
    lineHeight: '1.25rem',
    color: 'hsl(var(--muted-foreground))',
  },
  columnFill: {
    display: 'flex',
    height: '100%',
    flexDirection: 'column',
  },
  mobileDrawerHeader: {
    display: 'flex',
    height: 'calc(3.5rem + var(--safe-area-top))',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[2],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'hsl(var(--border))',
    paddingInline: space[3],
    paddingTop: 'var(--safe-area-top)',
  },
  mobileTitle: {
    minWidth: 0,
    flex: 1,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.875rem',
    lineHeight: '1.25rem',
    fontWeight: 500,
  },
  relativeFill: {
    position: 'relative',
    minHeight: 0,
    flex: 1,
  },
  conversationTopInset: (inset: string) => ({
    '--conversation-top-inset': inset,
  }),
  mobileViewerInset: {
    paddingTop: 'var(--conversation-top-inset, 0px)',
  },
  conversationPage: {
    position: 'relative',
    display: 'flex',
    height: '100%',
    flexDirection: 'column',
    backgroundColor: 'hsl(var(--background))',
  },
  mobileContent: {
    position: 'relative',
    flex: 1,
    overflow: 'hidden',
  },
  hidden: {
    display: 'none',
  },
  hiddenFill: {
    display: 'none',
    height: '100%',
  },
  desktopPanelShell: {
    display: 'flex',
    height: '100%',
    minWidth: 0,
    flexDirection: 'column',
    overflow: 'hidden',
    position: 'relative',
    isolation: 'isolate',
    // The isolated shell would otherwise rank below the window drag strip and
    // swallow clicks on its tab bar; match the tab bar's drag-header layer.
    zIndex: 20,
    backgroundColor: {
      default: themeColors.background,
      ':is([data-workspace-columns] *)': themeColors.sidebar,
    },
    // Seam hairline: Chromium rounds a 0.5px border up to 1px, so scale a 1px line.
    '::after': {
      content: '""',
      position: 'absolute',
      insetBlock: 0,
      left: 0,
      zIndex: 21,
      width: 'var(--lody-pane-divider-width, 1px)',
      pointerEvents: 'none',
      backgroundColor: 'hsl(var(--border) / 0.7)',
      transformOrigin: 'left',
      transform: { default: null, '@media (min-resolution: 2dppx)': 'scaleX(0.5)' },
    },
  },
  sidebarContentRoot: {
    position: 'relative',
    height: '100%',
    minHeight: 0,
  },
  pluginPanelHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: space[2],
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'hsl(var(--border) / 0.7)',
    flexShrink: 0,
  },
  pluginPanelTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '0.875rem',
    fontWeight: 600,
    color: 'hsl(var(--foreground))',
  },
  pluginPanelBody: {
    flex: '1 1 0%',
    minHeight: 0,
    overflowY: 'auto',
  },
  absoluteFill: {
    position: 'absolute',
    inset: 0,
  },
  conversationContainment: {
    // Absolute inset fixes the surface size; conversation content must not size the shell.
    contain: 'strict',
  },
  invisibleFill: {
    visibility: 'hidden',
    pointerEvents: 'none',
  },
  // Split device panels slide between full width and their half.
  splitSlide: {
    transitionProperty: 'left, right',
    transitionDuration: {
      default: '220ms',
      '@media (prefers-reduced-motion: reduce)': '0ms',
    },
    transitionTimingFunction: 'cubic-bezier(0.32, 0.72, 0, 1)',
  },
  splitStart: {
    // StyleX evaluates this at build time and cannot resolve a constant
    // imported from a non-`.stylex` module, so the variable name is spelled
    // out; it must match SIDE_PANEL_SPLIT_RATIO_VAR.
    right: 'calc((1 - var(--side-panel-split, 0.5)) * 100%)',
  },
  splitEnd: {
    left: 'calc(var(--side-panel-split, 0.5) * 100%)',
    borderInlineStartWidth: '1px',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: 'hsl(var(--border) / 0.7)',
  },
  sidebarBody: {
    position: 'relative',
    minHeight: 0,
    flex: 1,
    overflow: 'hidden',
  },
  parentActiveScope: {
    boxShadow: {
      default: null,
      [stylex.when.ancestor('[data-lody-action-active="true"]')]: 'inset 0 -1px 0 var(--primary)',
    },
  },
  topBarMacInset: {
    paddingInlineStart: '4.5rem',
  },
  sidebarToggleMargin: {
    marginInlineEnd: '9px',
  },
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    margin: '-1px',
    overflow: 'hidden',
    clip: 'rect(0, 0, 0, 0)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
  mobileHeaderRight: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: space[1],
    marginInlineEnd: '-8px',
  },
  contextLabel: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  iconCurrent: {
    width: '20px',
    height: '20px',
    color: 'currentColor',
  },
});

const selectSessionDetailMeta = (meta: SessionMeta | undefined): SessionMeta | undefined => meta;

/**
 * Serialized meta, memoized on the object.
 *
 * This equality gate runs on every session-meta emission, and the retained
 * previous value was re-serialized each time even though only the incoming
 * one is new.
 */
const sessionDetailMetaFingerprints = new WeakMap<SessionMeta, string>();
const sessionDetailMetaFingerprint = (meta: SessionMeta): string => {
  const cached = sessionDetailMetaFingerprints.get(meta);
  if (cached !== undefined) return cached;
  const computed = JSON.stringify(meta);
  sessionDetailMetaFingerprints.set(meta, computed);
  return computed;
};

const sessionDetailMetaEqual = (
  left: SessionMeta | undefined,
  right: SessionMeta | undefined
): boolean =>
  left === right ||
  (left !== undefined &&
    right !== undefined &&
    sessionDetailMetaFingerprint(left) === sessionDetailMetaFingerprint(right));

const areViewerTabsEquivalent = (prev: ViewerTab, next: ViewerTab): boolean => {
  if (prev.id !== next.id || prev.type !== next.type || prev.label !== next.label) {
    return false;
  }

  if (prev.type === 'file' && next.type === 'file') {
    return (
      prev.fileId === next.fileId &&
      prev.filePath === next.filePath &&
      prev.startLine === next.startLine &&
      prev.endLine === next.endLine &&
      prev.focusRequestSeq === next.focusRequestSeq &&
      prev.htmlPreviewRequestSeq === next.htmlPreviewRequestSeq
    );
  }

  if (prev.type === 'attachment' && next.type === 'attachment') {
    // A re-click hands over a fresh payload object for the same upload; keeping
    // the existing tab avoids refetching the preview it already shows.
    return (
      prev.sessionId === next.sessionId &&
      prev.file.fileId === next.file.fileId &&
      prev.file.storageSessionId === next.file.storageSessionId
    );
  }

  if (prev.type === 'diff' && next.type === 'diff') {
    return (
      prev.turnId === next.turnId &&
      prev.mode === next.mode &&
      prev.focusFilePath === next.focusFilePath &&
      areDiffCommentFocusTargetsEqual(prev.focusComment, next.focusComment) &&
      prev.focusRequestSeq === next.focusRequestSeq &&
      areStringArraysEqual(prev.filePaths, next.filePaths)
    );
  }

  return false;
};

const getSortedUniqueDiffFilePaths = (filePaths: readonly string[]): string[] =>
  Array.from(new Set(filePaths.map((filePath) => filePath.trim()).filter(Boolean))).toSorted(
    (left, right) => left.localeCompare(right)
  );

const getFileExtension = (filePath: string): string | null => {
  const basename = getBasename(filePath);
  const dotIndex = basename.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === basename.length - 1) {
    return null;
  }
  return basename.slice(dotIndex + 1).toLowerCase();
};

const MobileProjectInfo = memo(function MobileProjectInfo({
  session,
  localProjectMeta,
  isSyncing,
}: {
  session: SessionMeta;
  localProjectMeta?: { name?: string; rootPath?: string } | null;
  isSyncing?: boolean;
}) {
  const project = session.project;
  const repoLabel = resolveProjectRepoLabel(project, session.repoFullName) ?? '';
  const isGitLab = project?.kind === 'gitlab';
  const isGitHub = !isGitLab && (project?.kind === 'github' || !!repoLabel);
  const contextLabel = repoLabel || localProjectMeta?.name || '';
  const sessionTitle = session.title?.trim() ?? '';

  if (!sessionTitle && !contextLabel) {
    return isSyncing ? <SessionSyncingIndicator /> : null;
  }

  // Session title is the primary line (the header's headline); the project /
  // repo / chat identity is the muted subtitle beneath it. When there is no
  // title yet, the context label falls back up to the primary line so the
  // header is never blank.
  const primary = sessionTitle || contextLabel;
  const showSubtitle = !!sessionTitle && !!contextLabel;

  return (
    <span {...stylex.props(detailStyles.projectInfo)}>
      <span {...stylex.props(detailStyles.projectPrimaryRow)}>
        <span {...stylex.props(detailStyles.projectPrimary)}>{primary}</span>
        {isSyncing && <SessionSyncingIndicator />}
      </span>
      {showSubtitle && (
        <span {...stylex.props(detailStyles.projectSubtitle)}>
          <span {...stylex.props(detailStyles.inlineIcon)}>
            {isGitLab ? (
              <GitLabIcon {...stylex.props(detailStyles.icon12)} />
            ) : isGitHub ? (
              <Github {...stylex.props(detailStyles.icon12)} />
            ) : (
              <Folder {...stylex.props(detailStyles.icon12)} />
            )}
          </span>
          <span {...stylex.props(detailStyles.contextLabel)}>{contextLabel}</span>
        </span>
      )}
    </span>
  );
});

function AdaptiveMobileSessionHeader({
  pluginActions,
  inset,
  title,
  hasUnread,
  onBack,
  onTabs,
  onMore,
}: {
  pluginActions: ReactNode;
  inset: string;
  title: ReactNode;
  hasUnread: boolean;
  onBack: () => void;
  onTabs: () => void;
  onMore: () => void;
}) {
  const { t } = useTranslation();
  const sideRailVisible = useNativeSideRail(
    [
      { id: 'back', label: t('common.back', 'Back'), symbol: 'chevron.left', onPress: onBack },
      {
        id: 'more',
        label: t('sessions.moreActions', 'More actions'),
        symbol: 'ellipsis',
        onPress: onMore,
      },
    ],
    2
  );
  return (
    <BaseHeader
      truncateTitle={false}
      hideMenuButton
      xstyle={detailStyles.mobileHeader}
      style={{ height: inset, paddingTop: 'var(--safe-area-top, 0px)' }}
      leading={sideRailVisible ? undefined : <MobileSessionHeaderBackButton onBack={onBack} />}
      title={title}
      actions={
        <div {...stylex.props(detailStyles.mobileHeaderRight)}>
          {pluginActions}
          <MobileSessionTabButton hasUnread={hasUnread} onOpen={onTabs} />
          {!sideRailVisible && (
            <GlassIconButton label={t('sessions.moreActions', 'More actions')} onClick={onMore}>
              <Ellipsis {...stylex.props(detailStyles.iconCurrent)} strokeWidth={1.75} />
            </GlassIconButton>
          )}
        </div>
      }
    />
  );
}

// Toggles the bottom terminal dock, which is hidden by default and only mounted
// in the desktop app (Electron). Shown only when a terminal-capable local session
// is active — the dock publishes its controller only for local projects on this
// machine, which flips `terminalDockAvailableAtom`. Kept as its own small
// component so the frequent open/close state (`terminalDockOpenAtom`) re-renders
// just this button, not the large SessionDetail tree. The controller is read
// imperatively at click time, per the guidance in terminal-controller.ts.
const TerminalDockToggleButton = memo(function TerminalDockToggleButton() {
  const { t } = useTranslation();
  const store = useStore();
  const isOpen = useAtomValue(terminalDockOpenAtom);
  const isAvailable = useAtomValue(terminalDockAvailableAtom);
  const canCreate = useAtomValue(terminalDockCanCreateAtom);
  if (!isElectronRenderer() || !isAvailable) return null;
  // Visible for any local session, but disabled until a terminal can actually be
  // created (the local daemon is still starting right after launch) so the toggle
  // never silently dead-ends.
  const label = !canCreate
    ? t(
        'sessions.terminal.unavailable',
        'Terminal unavailable — the local daemon is still starting'
      )
    : isOpen
      ? t('sessions.terminal.hide', 'Hide terminal panel')
      : t('sessions.terminal.show', 'Show terminal panel');
  return (
    <Button
      type="button"
      variant="ghost"
      size="small"
      icon
      disabled={!canCreate}
      onClick={() => store.get(terminalControllerAtom)?.toggleOpen()}
      aria-label={label}
      title={label}
      className={stylex.props(detailStyles.shrink).className}
    >
      <CuidaSidebarExpandOutline
        {...stylex.props(detailStyles.icon16, detailStyles.bottomPanelIcon)}
        aria-hidden="true"
      />
    </Button>
  );
});

/** Keeps per-session imperative refs and event handlers stable across parent updates. */
function SessionChatSurface({
  registerChatRef,
  ...props
}: SessionChatInterfaceProps & {
  registerChatRef: (id: string, handle: SessionChatInterfaceHandle | null) => void;
}) {
  const id = props.session.id;
  const setChatRef = useCallback(
    (handle: SessionChatInterfaceHandle | null) => registerChatRef(id, handle),
    [id, registerChatRef]
  );
  const openBrowser = useStableCallback(() => props.onOpenBrowser?.());
  const openExistingBrowser = useStableCallback(() => props.onOpenExistingBrowser?.());
  const openBrowserUrl = useStableCallback((url: string) => props.onOpenBrowserUrl?.(url));
  const openIosSimulator = useStableCallback(() => props.onOpenIosSimulator?.());
  const openAndroidEmulator = useStableCallback(() => props.onOpenAndroidEmulator?.());
  const forkLastAssistant = useStableCallback(
    (...args: Parameters<NonNullable<SessionChatInterfaceProps['onForkLastAssistant']>>) =>
      props.onForkLastAssistant?.(...args)
  );
  const annotationReferencesSubmitted = useStableCallback(
    (
      ...args: Parameters<
        NonNullable<SessionChatInterfaceProps['onVisualAnnotationReferencesSubmitted']>
      >
    ) => props.onVisualAnnotationReferencesSubmitted?.(...args)
  );
  const navigateToComment = useStableCallback(
    (...args: Parameters<NonNullable<SessionChatInterfaceProps['onNavigateToComment']>>) =>
      props.onNavigateToComment?.(...args)
  );
  const openPrTab = useStableCallback(
    (...args: Parameters<NonNullable<SessionChatInterfaceProps['onOpenPrTab']>>) =>
      props.onOpenPrTab?.(...args)
  );
  const openAllChanges = useStableCallback(() => props.onOpenAllChanges?.());
  const navigateSession = useStableCallback(
    (...args: Parameters<NonNullable<SessionChatInterfaceProps['onNavigateSession']>>) =>
      props.onNavigateSession?.(...args)
  );
  return (
    <SessionChatInterface
      {...props}
      ref={setChatRef}
      onOpenBrowser={props.onOpenBrowser ? openBrowser : undefined}
      onOpenExistingBrowser={props.onOpenExistingBrowser ? openExistingBrowser : undefined}
      onOpenBrowserUrl={props.onOpenBrowserUrl ? openBrowserUrl : undefined}
      onOpenIosSimulator={props.onOpenIosSimulator ? openIosSimulator : undefined}
      onOpenAndroidEmulator={props.onOpenAndroidEmulator ? openAndroidEmulator : undefined}
      onForkLastAssistant={props.onForkLastAssistant ? forkLastAssistant : undefined}
      onVisualAnnotationReferencesSubmitted={
        props.onVisualAnnotationReferencesSubmitted ? annotationReferencesSubmitted : undefined
      }
      onNavigateToComment={props.onNavigateToComment ? navigateToComment : undefined}
      onOpenPrTab={props.onOpenPrTab ? openPrTab : undefined}
      onOpenAllChanges={props.onOpenAllChanges ? openAllChanges : undefined}
      onNavigateSession={props.onNavigateSession ? navigateSession : undefined}
    />
  );
}

/**
 * Isolates left-sidebar visibility and macOS titlebar inset subscriptions so
 * toggling the navigation sidebar only re-renders the tab bar instead of the
 * enclosing `SessionDetail` tree.
 */
function SessionDetailTopBar({
  hostBotId,
  xstyle,
  ...tabBarProps
}: Omit<Parameters<typeof SessionTabBar>[0], 'leftSlot'> & {
  hostBotId?: string | null;
}) {
  const isLeftSidebarHidden = useAtomValue(mainPageAtWindowEdgeAtom);
  const hasMacOSTitlebarInset = useMacWindowControlsOverPage();
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);
  const leftSidebarExpandButton = isLeftSidebarHidden ? (
    <SidebarHistoryControls onToggleSidebar={() => showNavigationSidebar()} />
  ) : null;
  return (
    <SessionTabBar
      {...tabBarProps}
      leftSlot={
        hostBotId ? (
          <>
            {leftSidebarExpandButton}
            <BotHostCrumb botId={hostBotId} />
          </>
        ) : (
          leftSidebarExpandButton
        )
      }
      xstyle={[xstyle, isLeftSidebarHidden && hasMacOSTitlebarInset && detailStyles.topBarMacInset]}
    />
  );
}

const SessionDetail = ({
  sessionId,
  urlTab,
  urlPrNumber,
  urlPrRepo,
  urlPrBaseUrl,
  urlBrowser,
  urlSimulator,
  onMobileBack,
  onMobilePresented,
}: {
  sessionId: SessionId;
  urlTab?: string;
  urlPrNumber?: number;
  urlPrRepo?: string;
  urlPrBaseUrl?: string;
  urlBrowser?: boolean;
  urlSimulator?: boolean;
  onMobileBack?: () => void;
  onMobilePresented?: (sessionId: string) => void;
}) => {
  const { t } = useTranslation();
  const router = useRouter();
  const panelSearch = useRouterState({ select: (s) => s.location.searchStr });
  const preparingWindow = useAtomValue(windowPreparationAtom);
  const claimNavigationFocus = useComposerNavigationFocus(sessionId);
  const postHog = usePostHog();
  const isMobile = useIsMobile();
  const isZenLayoutMode = useAtomValue(zenLayoutModeAtom);
  const setZenLayoutMode = useSetAtom(zenLayoutModeAtom);
  const hidesBillingUi = isMobile || isNativeAppShell();
  const { openSettings } = useOpenSettings();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const headerStyle = useDesktopConversationHeaderStyle();
  const [desktopToolbarContainer, setDesktopToolbarContainer] = useState<HTMLElement | null>(null);
  const chatRefsMap = useRef<
    Map<string, SessionChatInterfaceHandle | DraftSessionChatInterfaceHandle | null>
  >(new Map());
  const commentReferenceChangeHandlersRef = useRef<
    Map<string, (references: CommentReferencePayload[]) => void>
  >(new Map());
  const visualAnnotationReferenceChangeHandlersRef = useRef<
    Map<string, (references: VisualAnnotationReferencePayload[]) => void>
  >(new Map());
  const sendingDraftIdsRef = useRef<Set<DraftSessionTab['id']>>(new Set());
  const desktopTabFocusRegionRef = useRef<SessionTabFocusRegion>('conversation');
  const desktopActionRootRef = useRef<HTMLDivElement>(null);
  const semanticRouterRef = useRef<SemanticActionRouter | null>(null);
  const semanticShortcutsEnabled = useAtomValue(semanticShortcutsFeatureEnabledAtom);
  const initialTabStateRef = useRef<ReturnType<typeof getSessionDetailInitialTabState> | null>(
    null
  );
  const getInitialTabState = () => {
    if (initialTabStateRef.current === null) {
      initialTabStateRef.current = getSessionDetailInitialTabState(sessionId, urlTab, {
        oneActiveSurface: isMobile,
      });
    }
    return initialTabStateRef.current;
  };
  const [isSidebarOpen, setIsSidebarOpen] = useState(() => getInitialTabState().sidePanel.open);
  const isSidebarVisible = isSidebarOpen && !isZenLayoutMode;
  const revealRightSidebar = useCallback(() => {
    setZenLayoutMode(false);
    setIsSidebarOpen(true);
  }, [setZenLayoutMode]);
  /* Bumped whenever `isSidebarOpen` changes because side-panel state was
     RESTORED (session switch, `?pr=` deep link) rather than toggled by the
     user, so the desktop layout snaps the panel to its target width instead of
     animating a transition nobody asked for. See
     DesktopSessionDetailLayout.sidebarRestoreSeq. */
  const [sidebarRestoreSeq, setSidebarRestoreSeq] = useState(0);
  /* The `?pr=` restore below applies once per (session, PR number) — a STATE
     guard for a render-phase adjustment, keyed by session id so no separate
     session-switch reset is needed. */
  const [restoredPrSidebar, setRestoredPrSidebar] = useState<{
    sessionId: SessionId;
    tabKey: string;
  } | null>(null);
  const [activeSidebarTab, setActiveSidebarTab] = useState<SidePanelInstance['id'] | null>(
    () => getSidePanelTabSelection(getInitialTabState().sidePanel.activeTabId).activeSidebarTab
  );
  const [activeSideSessionId, setActiveSideSessionId] = useState<SessionId | null>(
    () => getSidePanelTabSelection(getInitialTabState().sidePanel.activeTabId).activeSideSessionId
  );
  usePublishSessionViewing(
    isSidebarVisible && activeSideSessionId ? activeSideSessionId : sessionId
  );
  const [openedPanelInstances, setOpenedPanelInstances] = useState<SidePanelInstance[]>(
    () => getInitialTabState().sidePanel.instances
  );
  const openedPanelInstancesRef = useRef<SidePanelInstance[]>(openedPanelInstances);
  openedPanelInstancesRef.current = openedPanelInstances;
  const [sidePanelTabOrder, setSidePanelTabOrder] = useState<string[]>(
    () => getInitialTabState().sidePanel.tabOrder
  );
  const [dynamicSidePanelLabels, setDynamicSidePanelLabels] = useState<Record<string, string>>({});
  const [detachedDrillStacks, setDetachedDrillStacks] = useState<Record<string, ViewerTab[]>>({});
  /* Two splittable panels the user dragged together; both render side by side
     whenever either is selected. Closing or detaching either dissolves it. */
  const [sidePanelSplit, setSidePanelSplit] = useState<SidePanelTabSplit | null>(
    () => getInitialTabState().sidePanel.split
  );
  /** The start half's share of a split; kept per member pair, not persisted. */
  const [sidePanelSplitRatio, setSidePanelSplitRatio] = useState(SIDE_PANEL_SPLIT_RATIO_DEFAULT);
  const [sidePanelSplitResizing, setSidePanelSplitResizing] = useState(false);
  /* One-shot request for DesktopSessionDetailLayout to widen the sidebar for
     the PR tab or a device split; `seq` bumps per request so repeats are not
     dropped. */
  const [sidebarWidthRequest, setSidebarWidthRequest] = useState<{
    seq: number;
    minWidthPx: number;
  } | null>(null);
  const [browserCandidateNavigationRequest, setBrowserCandidateNavigationRequest] = useState<{
    sessionId: SessionId;
    tabId: string | null;
    id: number;
  } | null>(null);
  const browserCandidateNavigationSequenceRef = useRef(0);
  const [browserUrlNavigationRequest, setBrowserUrlNavigationRequest] = useState<{
    sessionId: SessionId;
    tabId: string;
    id: number;
    url: string;
    fromPage: true;
  } | null>(null);
  const browserUrlNavigationSequenceRef = useRef(0);
  const [cachedBrowserSessions, setCachedBrowserSessions] = useState<
    BackgroundBrowserSessionEntry<SessionMeta>[]
  >([]);
  const cachedBrowserInstanceIdsRef = useRef(new Map<SessionId, readonly string[]>());
  const [viewerTabs, setViewerTabs] = useState<ViewerTab[]>(() => getInitialTabState().viewerTabs);
  const [activeViewerTabId, setActiveViewerTabId] = useState<string | null>(
    () => getInitialTabState().activeViewerTabId
  );
  const currentWorkspaceId = useAtomValue(currentWorkspaceIdAtom) as WorkspaceId | null;
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const detachedWorkspaceId = currentWorkspaceId ?? runtime?.workspaceId ?? null;
  const activeSidebarTabKind = activeSidebarTab ? parseSidePanelKindFromId(activeSidebarTab) : null;
  const detachedCloseHandlerRef = useRef<(tabId: string, kind: SessionScopedDetachedKind) => void>(
    () => {}
  );
  const activeSessionDetachedBridgeRef = useRef<ActiveSessionDetachedBridge | null>(null);
  const consumePendingRedockRef = useRef<(request: PendingSessionRedockRequest) => void>(() => {});
  const detachedPanels = useSessionDetachedPanels({
    workspaceId: isMobile ? null : detachedWorkspaceId,
    rootSessionId: sessionId,
    bridgeRef: activeSessionDetachedBridgeRef,
    onConsumePendingRedock: (request) => consumePendingRedockRef.current(request),
    onUserClosedSessionScopedWindow: (tabId, kind) => detachedCloseHandlerRef.current(tabId, kind),
  });
  const { workspaceDetachedTabIds } = detachedPanels;
  const setDynamicSidePanelLabel = useCallback((tabId: string, label: string | null) => {
    setDynamicSidePanelLabels((current) => {
      const normalized = label?.trim() || null;
      if (normalized === null) {
        if (!(tabId in current)) return current;
        const next = { ...current };
        delete next[tabId];
        return next;
      }
      if (current[tabId] === normalized) return current;
      return { ...current, [tabId]: normalized };
    });
  }, []);
  const selectSidePanelTab = useCallback((tabId: string | null) => {
    if (tabId !== null) {
      desktopTabFocusRegionRef.current = 'side-panel';
    }
    const selection = getSidePanelTabSelection(tabId);
    setActiveSidebarTab(selection.activeSidebarTab);
    setActiveSideSessionId(selection.activeSideSessionId);
    setActiveViewerTabId(selection.activeViewerTabId);
  }, []);
  const ensureSidePanelTabOrderIncludes = useCallback((tabId: string) => {
    setSidePanelTabOrder((current) => (current.includes(tabId) ? current : [...current, tabId]));
  }, []);
  const shouldExpandSidebarOnOpenRef = useRef(false);
  shouldExpandSidebarOnOpenRef.current =
    !isSidebarOpen ||
    (activeSidebarTab === null && activeSideSessionId === null && activeViewerTabId === null);
  const requestSidebarMinWidth = useCallback((minWidthPx: number) => {
    setSidebarWidthRequest((current) => ({
      seq: (current?.seq ?? 0) + 1,
      minWidthPx,
    }));
  }, []);
  const activateSidebarTab = useCallback(
    (
      target: string,
      options?: { createNew?: boolean; reveal?: boolean }
    ): { tabId: string; detached: boolean } => {
      const reveal = options?.reveal ?? true;
      const commitTarget = (tabId: string): { tabId: string; detached: boolean } => {
        if (detachedPanels.detachedTabIds.has(tabId)) {
          detachedPanels.focusDetachedTab(tabId);
          return { tabId, detached: true };
        }
        ensureSidePanelTabOrderIncludes(tabId);
        selectSidePanelTab(tabId);
        if (reveal) {
          if ((tabId === 'changes' || tabId === 'files') && shouldExpandSidebarOnOpenRef.current) {
            requestSidebarMinWidth(CODE_DIFF_SIDEBAR_MIN_WIDTH_PX);
          }
          revealRightSidebar();
          semanticRouterRef.current?.activate('side-panel');
        }
        return { tabId, detached: false };
      };

      const existingById = openedPanelInstancesRef.current.find((item) => item.id === target);
      if (existingById && !options?.createNew) {
        return commitTarget(existingById.id);
      }

      if (isPersistablePanelInstanceKind(target)) {
        const kind: PersistablePanelInstanceKind = target;
        if (isSingletonSidePanelKind(kind)) {
          if (detachedPanels.detachedTabIds.has(kind)) {
            return commitTarget(kind);
          }
          const singletonInstance = createSidePanelInstance(kind);
          if (!openedPanelInstancesRef.current.some((item) => item.id === kind)) {
            openedPanelInstancesRef.current = [
              ...openedPanelInstancesRef.current,
              singletonInstance,
            ];
          }
          setOpenedPanelInstances((current) =>
            current.some((item) => item.id === kind) ? current : [...current, singletonInstance]
          );
          return commitTarget(kind);
        }

        if (!options?.createNew) {
          const matching = openedPanelInstancesRef.current.filter((item) => item.kind === kind);
          const activeMatch = matching.find((item) => item.id === activeSidebarTab);
          const dockedMatch = matching.find((item) => !detachedPanels.detachedTabIds.has(item.id));
          const reusable = activeMatch ?? dockedMatch ?? matching[0];
          if (reusable) {
            return commitTarget(reusable.id);
          }
        }

        const existingIds = new Set(openedPanelInstancesRef.current.map((item) => item.id));
        const nextInstance = createSidePanelInstance(kind, existingIds);
        openedPanelInstancesRef.current = [...openedPanelInstancesRef.current, nextInstance];
        setOpenedPanelInstances((current) =>
          current.some((item) => item.id === nextInstance.id) ? current : [...current, nextInstance]
        );
        return commitTarget(nextInstance.id);
      }

      return commitTarget(target);
    },
    [
      activeSidebarTab,
      detachedPanels,
      ensureSidePanelTabOrderIncludes,
      requestSidebarMinWidth,
      revealRightSidebar,
      selectSidePanelTab,
    ]
  );
  const [viewerTabSaveStates, setViewerTabSaveStates] = useState<
    Record<string, ViewerTabSaveState>
  >({});
  const [isFileQuickOpenOpen, setIsFileQuickOpenOpen] = useState(false);
  const [fileProviderRequestedByInteraction, setFileProviderRequestedByInteraction] =
    useState(false);
  const [mobileDiffState, setMobileDiffState] = useState<MobileDiffState>(null);
  const [mobileFilesBrowserOpen, setMobileFilesBrowserOpen] = useState(false);
  const [mobileFileViewerTabId, setMobileFileViewerTabId] = useState<string | null>(null);
  const [mobileFileViewerOpen, setMobileFileViewerOpen] = useState(false);
  const mobileFilesBrowserRef = useRef<MobileProjectFileBrowserHandle>(null);
  const [localStateSessionId, setLocalStateSessionId] = useState(sessionId);
  const [commentReferenceKeysBySession, setCommentReferenceKeysBySession] = useState<
    Record<string, string[]>
  >({});
  const [visualAnnotationReferenceKeysBySession, setVisualAnnotationReferenceKeysBySession] =
    useState<Record<string, string[]>>({});
  const focusRequestSeqRef = useRef(0);
  const attemptedExternalHistoryRefreshKeysRef = useRef<Set<string>>(new Set());
  const [externalHistoryRefreshBySessionId, setExternalHistoryRefreshBySessionId] = useState<
    Record<string, ExternalHistoryRefreshViewState>
  >({});
  /* The render-phase route target wins over the atom. During a
     cross-workspace client navigation, `currentWorkspaceSlugAtom` still holds
     the PREVIOUS workspace's non-null slug until the ancestor `$workspaceName`
     route's own effect publishes the new one — a `?tab`/`?pr` write issued in
     that window with the atom slug navigates back into the old workspace.
     Every consumer here builds a URL for the CURRENT route, so all of them
     use the effective slug (same rule as `LoroAppSidebar`); the atom is only
     the fallback for hosts mounted without `WorkspaceRouteTargetProvider`. */
  const routeTargetWorkspaceSlug = useWorkspaceRouteTargetSlug();
  const atomWorkspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const workspaceSlug = routeTargetWorkspaceSlug ?? atomWorkspaceSlug;
  const pendingSessionLink = useAtomValue(pendingSessionLinkAtom);
  const clearPendingSessionLink = useSetAtom(pendingSessionLinkAtom);
  const exportAllowed = useWorkspaceFeature('export');
  const previewAllowed = useWorkspaceFeature('remote-preview');
  const runtimeInitializing = useAtomValue(runtimeInitializingAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const localHomeDir = useAtomValue(localHomeDirAtom);
  const user = useAtomValue(userAtom);
  const {
    members: workspaceMembers,
    isMultiMember: isMultiMemberWorkspace,
    isLoading: sharingMembersLoading,
    error: sharingMembersError,
    retry: retrySharingMembers,
  } = useWorkspaceMembers();
  const {
    accessByMachineId: sharingMachineAccessById,
    accessByProjectKey: sharingProjectAccessByKey,
    machineVisibilityLoading,
    localProjectVisibilityLoading,
    showSessionSharing,
    resolve: resolveSessionSharing,
    shareWithTeam: shareSessionWithTeam,
  } = useSessionSharing({
    members: workspaceMembers,
    membersLoading: sharingMembersLoading,
    membersError: sharingMembersError,
    retryMembers: retrySharingMembers,
  });
  const controlConnectionState = useAtomValue(lodyControlConnectionStateAtom);
  // The local-token route can render before Convex workspace access fills
  // currentWorkspaceIdAtom. The workspace runtime already resolved the same id
  // from the cached slug, so Code Collab should not stay in bootstrap checking.
  const effectiveCodeCollabWorkspaceId = resolveEffectiveCodeCollabWorkspaceId({
    currentWorkspaceId,
    runtimeWorkspaceId: runtime?.workspaceId,
  });
  const sessionRoomId = getSessionRoomId(sessionId);
  const sessionMetaAtom = useMemo(
    () =>
      selectAtom(
        sessionMetaAtomFamily(sessionRoomId),
        selectSessionDetailMeta,
        sessionDetailMetaEqual
      ),
    [sessionRoomId]
  );
  const jotaiStore = useStore();
  const session = useAtomValue(sessionMetaAtom);
  const activeOptimisticWorktreeFork = useOptimisticForkRecord(sessionId);
  const docMetaCacheReady = useAtomValue(docMetaCacheReadyAtom);
  const docMetaCacheSettled = useAtomValue(sessionMetaCacheSettledAtomFamily(sessionId));
  const activeSession =
    session ??
    (activeOptimisticWorktreeFork &&
    isStandaloneOptimisticForkPlacement(activeOptimisticWorktreeFork.placement)
      ? activeOptimisticWorktreeFork.optimisticMeta
      : null);
  const [activePluginId, activePanelId] =
    new URLSearchParams(panelSearch).get('panel')?.split(':') ?? [];
  const pluginPanelTitle = usePluginPanelTitle(
    currentWorkspaceId ?? undefined,
    activePluginId,
    activePanelId,
    activeSession?.machineId
  );
  const hasHostedGitHub = usePlatformCapability('githubIntegration');
  const prLinkOpenDestination = useAtomValue(prLinkOpenDestinationAtom);
  const legacyQueryStatus = useGithubWorkspaceStatus(currentWorkspaceId);
  const workspaceRepositories = useGithubWorkspaceQuery(
    cloudOperations.github.getWorkspaceRepositories,
    currentWorkspaceId ? { workspaceId: currentWorkspaceId } : 'skip'
  );
  const activeSessionRepoFullName = useMemo(
    () => (activeSession ? resolveSessionRepoFullName(activeSession) : ''),
    [activeSession]
  );
  const activeSessionLinkedRepo = useMemo(
    () => resolveLinkedWorkspaceGitHubRepo(activeSessionRepoFullName, workspaceRepositories),
    [activeSessionRepoFullName, workspaceRepositories]
  );
  const activeSessionIsRepoLinked = useMemo(() => {
    if (!activeSessionRepoFullName || !hasHostedGitHub || legacyQueryStatus === 'blocked') {
      return false;
    }
    if (activeSession?.project?.kind === 'local') return Boolean(activeSessionLinkedRepo);
    if (workspaceRepositories !== undefined) return Boolean(activeSessionLinkedRepo);
    return undefined;
  }, [
    activeSession?.project?.kind,
    activeSessionLinkedRepo,
    activeSessionRepoFullName,
    hasHostedGitHub,
    legacyQueryStatus,
    workspaceRepositories,
  ]);
  const activeSessionSharing = useMemo(
    () => (showSessionSharing && activeSession ? resolveSessionSharing(activeSession) : null),
    [activeSession, resolveSessionSharing, showSessionSharing]
  );
  const [pendingSessionShare, setPendingSessionShare] = useState<PendingSessionShare | null>(null);

  useEffect(() => {
    if (!showSessionSharing) setPendingSessionShare(null);
  }, [showSessionSharing]);
  const activeSessionLiveStatus = useAtomValue(
    sessionLiveStatusAtomFamily((activeSession?.id ?? '__no_session__') as SessionId)
  );
  const codeCollabRequestedRole = useCodeCollabRequestedRole();
  const hasFileProviderViewerTabs = useMemo(
    () =>
      viewerTabs.some(
        (tab) =>
          !workspaceDetachedTabIds.has(tab.id) &&
          ((tab.type === 'file' && !tab.ownerSessionId) || tab.type === 'diff') &&
          (!isMobile || tab.id === activeViewerTabId)
      ),
    [activeViewerTabId, isMobile, viewerTabs, workspaceDetachedTabIds]
  );
  const hasLiveDiffViewerTabs = useMemo(
    () =>
      viewerTabs.some(
        (tab) =>
          !workspaceDetachedTabIds.has(tab.id) &&
          tab.type === 'diff' &&
          (tab.mode === 'base' || tab.turnId === 'all-changes') &&
          (!isMobile || tab.id === activeViewerTabId)
      ),
    [activeViewerTabId, isMobile, viewerTabs, workspaceDetachedTabIds]
  );
  const isChangesSidebarActive = isSidebarVisible && activeSidebarTabKind === 'changes';
  const isFileProviderSidebarActive =
    isChangesSidebarActive || (isSidebarVisible && activeSidebarTabKind === 'files');
  const isSessionStateCurrent = localStateSessionId === sessionId;
  const activeSessionFileProviderRequested = Boolean(
    activeSession &&
    isSessionStateCurrent &&
    (isFileQuickOpenOpen ||
      hasFileProviderViewerTabs ||
      mobileDiffState !== null ||
      /* The mobile files drawer is the only tree surface on that platform:
         `isFileProviderSidebarActive` needs the desktop side panel, which
         the mobile branch never renders, so without this the drawer would
         open against a provider that was never built. */
      mobileFilesBrowserOpen ||
      isFileProviderSidebarActive ||
      fileProviderRequestedByInteraction)
  );
  const activeSessionNeedsFilesBrowse = Boolean(
    (isSidebarVisible && activeSidebarTabKind === 'files') || mobileFilesBrowserOpen
  );
  const activeSessionNeedsChangesDiff = Boolean(
    isChangesSidebarActive ||
    mobileDiffState?.mode === 'base' ||
    mobileDiffState?.turnId === 'all-changes' ||
    mobileDiffState?.view === 'files' ||
    hasLiveDiffViewerTabs
  );
  const activeSessionNeedsFileIndex =
    activeSessionNeedsFilesBrowse || activeSessionNeedsChangesDiff;
  const activeSessionFileProviderEnabled = Boolean(
    activeSessionFileProviderRequested && effectiveCodeCollabWorkspaceId
  );
  const activeSessionCodeCollabFiles = useCodeCollabSessionFileProvider({
    workspaceId: effectiveCodeCollabWorkspaceId,
    sessionId: activeSession?.id ?? sessionId,
    enabled: activeSessionFileProviderEnabled,
    acquireFileIndex: activeSessionNeedsFileIndex,
    acquireBrowseIndex: activeSessionNeedsFilesBrowse || isFileQuickOpenOpen,
    acquireDiffIndex: activeSessionNeedsChangesDiff,
    requestedRole: codeCollabRequestedRole,
    machineId: activeSession?.machineId,
    requestedByUserId: user?.id ?? activeSession?.userId,
    githubRepoFullName:
      (resolveProjectGitHubRepo(activeSession?.project) ?? activeSession?.repoFullName)?.trim() ??
      null,
    debugLabel: 'session-detail:file-provider',
  });
  const activeSessionFileProvider = activeSessionCodeCollabFiles.provider;
  const canOpenHistoricalDiffs = canOpenHistoricalSessionDiffs(activeSessionFileProvider);
  const activeSessionFileProviderBootstrapPending = Boolean(
    activeSessionFileProviderRequested && activeSession && !effectiveCodeCollabWorkspaceId
  );
  const activeSessionFileProviderPending =
    activeSessionFileProviderRequested &&
    !activeSessionFileProvider &&
    (activeSessionFileProviderBootstrapPending ||
      activeSessionCodeCollabFiles.status === 'checking' ||
      activeSessionCodeCollabFiles.status === 'loading');
  const activeSessionDiffOrTreePending =
    activeSessionFileProviderPending || Boolean(activeSessionCodeCollabFiles.handshakePending);
  const activeSessionFileProviderMessage = activeSessionFileProviderBootstrapPending
    ? CODE_COLLAB_CHECKING_MESSAGE
    : activeSessionCodeCollabFiles.message;
  const parsedUrlTab = useMemo(() => parseSessionTabSearch(urlTab), [urlTab]);

  // Multi-tab: load child sessions
  const childSessionsAtom = useMemo(() => childSessionsAtomFamily(sessionId), [sessionId]);
  const childSessions = useAtomValue(childSessionsAtom);
  const sideSessionsAtom = useMemo(() => sideSessionsAtomFamily(sessionId), [sessionId]);
  const sideSessions = useAtomValue(sideSessionsAtom);
  const archivedSideSessionsAtom = useMemo(
    () => archivedSideSessionsAtomFamily(sessionId),
    [sessionId]
  );
  const archivedSideSessions = useAtomValue(archivedSideSessionsAtom);
  const archivedChildSessionsAtom = useMemo(
    () => archivedChildSessionsAtomFamily(sessionId),
    [sessionId]
  );
  const archivedChildSessions = useAtomValue(archivedChildSessionsAtom);
  // Archive and tab closure are independent. Reviewing an archived workspace
  // shows the tabs it had open; only a live workspace keeps archived children
  // out of its strip (listed for an explicit Restore).
  const isWorkspaceArchived = activeSession?.isArchived === true;
  const tabChildSessions = useMemo(
    () =>
      isWorkspaceArchived
        ? [...childSessions, ...archivedChildSessions].sort((left, right) =>
            left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
          )
        : childSessions,
    [isWorkspaceArchived, childSessions, archivedChildSessions]
  );
  const workspaceSideSessions = useMemo(
    () =>
      isWorkspaceArchived
        ? [...sideSessions, ...archivedSideSessions].sort((left, right) =>
            left.createdAt < right.createdAt ? -1 : left.createdAt > right.createdAt ? 1 : 0
          )
        : sideSessions,
    [isWorkspaceArchived, sideSessions, archivedSideSessions]
  );
  const closedConversations = useMemo(() => {
    const mainAndTopTabs = [
      ...(activeSession ? [activeSession] : []),
      ...childSessions,
      ...archivedChildSessions,
    ];
    const conversations = [...mainAndTopTabs, ...workspaceSideSessions];
    const closed = conversations.filter((meta) => isSessionTabClosed(meta, isWorkspaceArchived));
    // An archived workspace is review-only and has no draft to fall back to:
    // with every top tab closed it still shows the main conversation.
    const closedMainAndTopTabs = mainAndTopTabs.filter((meta) =>
      isSessionTabClosed(meta, isWorkspaceArchived)
    );
    if (
      isWorkspaceArchived &&
      activeSession &&
      closedMainAndTopTabs.length === mainAndTopTabs.length
    ) {
      return closed.filter((meta) => meta.id !== activeSession.id);
    }
    return closed;
  }, [
    activeSession,
    childSessions,
    archivedChildSessions,
    workspaceSideSessions,
    isWorkspaceArchived,
  ]);
  const closedConversationIds = useMemo(
    () => new Set<string>(closedConversations.map((s) => s.id)),
    [closedConversations]
  );
  const [draftTabs, setDraftTabsState] = useState<DraftSessionTab[]>(() =>
    readPersistedDraftTabs(sessionId)
  );
  // Drafts start new work, which an archived workspace cannot host. They stay
  // stored (a restore brings them back) but are neither shown nor selectable.
  const workspaceDraftTabs = useMemo(
    () => (isWorkspaceArchived ? [] : draftTabs),
    [draftTabs, isWorkspaceArchived]
  );
  const [pendingDraftChildSessionIds, setPendingDraftChildSessionIds] = useState<
    Partial<Record<DraftSessionTab['id'], SessionId>>
  >({});
  const [worktreeAvailabilityBySessionId, setWorktreeAvailabilityBySessionId] = useState<
    Partial<Record<string, 'available' | 'unavailable' | 'checking'>>
  >({});
  const worktreeAvailabilityRequestRef = useRef<Set<string>>(new Set());
  const [closingSideSessionIds, setClosingSideSessionIds] = useState<Set<SessionId>>(
    () => new Set()
  );
  const sideChatCloseOpSeqRef = useRef(0);
  const activeSideChatCloseOpByIdRef = useRef<Map<SessionId, number>>(new Map());
  const [optimisticallyClosedSideSessions, setOptimisticallyClosedSideSessions] = useState<
    Map<SessionId, number>
  >(() => new Map());
  const activeViewContextRef = useRef<{
    sessionId: SessionId;
    runtime: typeof runtime;
    mounted: boolean;
  }>({ sessionId, runtime, mounted: true });
  activeViewContextRef.current.sessionId = sessionId;
  activeViewContextRef.current.runtime = runtime;
  useEffect(() => {
    activeViewContextRef.current.mounted = true;
    return () => {
      activeViewContextRef.current.mounted = false;
    };
  }, []);
  // Every side chat is a durable tab, so mounting them all would open one Loro
  // session doc per side chat on every session-detail mount — even for a user
  // who never expands the panel. A side chat mounts when it is first selected
  // and stays mounted afterwards, so switching panels never tears down its state.
  const [mountedSideSessionIds, setMountedSideSessionIds] = useState<Set<SessionId>>(
    () => new Set()
  );
  const [mountedChatSessionIds, setMountedChatSessionIds] = useState<Set<SessionId>>(
    () => new Set()
  );
  const [tabOrder, setTabOrderState] = useState<string[]>(() => readStoredTabOrder(sessionId));
  const tabRestoreNavigationRequestIdRef = useRef(0);
  const [pendingTabRestoreNavigation, setPendingTabRestoreNavigation] = useState<{
    requestId: number;
    tabSessionId: SessionId;
    sourceSessionId: SessionId;
    sourceUrlTab: string | undefined;
    writeCompleted: boolean;
  } | null>(null);
  const detailLoadStartMsRef = useRef(getPerformanceNowMs());
  const fireDetailNotFoundOnce = useFireOncePerKey<SessionId>();
  const fireDraftPaywallShownOnce = useFireOncePerKey();

  if (localStateSessionId !== sessionId) {
    const nextInitialTabState = getSessionDetailInitialTabState(sessionId, urlTab, {
      oneActiveSurface: isMobile,
    });
    detailLoadStartMsRef.current = getPerformanceNowMs();
    sendingDraftIdsRef.current.clear();
    desktopTabFocusRegionRef.current = 'conversation';
    setLocalStateSessionId(sessionId);
    if (isSidebarOpen !== nextInitialTabState.sidePanel.open) {
      setSidebarRestoreSeq((seq) => seq + 1);
      setIsSidebarOpen(nextInitialTabState.sidePanel.open);
    }
    const nextSelection = getSidePanelTabSelection(nextInitialTabState.sidePanel.activeTabId);
    setActiveSidebarTab(nextSelection.activeSidebarTab);
    setActiveSideSessionId(nextSelection.activeSideSessionId);
    openedPanelInstancesRef.current = nextInitialTabState.sidePanel.instances;
    setOpenedPanelInstances(nextInitialTabState.sidePanel.instances);
    setSidePanelTabOrder(nextInitialTabState.sidePanel.tabOrder);
    setDynamicSidePanelLabels({});
    setDetachedDrillStacks({});
    setSidePanelSplit(nextInitialTabState.sidePanel.split);
    setSidePanelSplitRatio(SIDE_PANEL_SPLIT_RATIO_DEFAULT);
    setDraftTabsState(readPersistedDraftTabs(sessionId));
    setPendingDraftChildSessionIds({});
    setWorktreeAvailabilityBySessionId({});
    worktreeAvailabilityRequestRef.current = new Set();
    setClosingSideSessionIds(new Set());
    activeSideChatCloseOpByIdRef.current.clear();
    setOptimisticallyClosedSideSessions(new Map());
    setMountedSideSessionIds(new Set());
    setMountedChatSessionIds(new Set());
    setTabOrderState(readStoredTabOrder(sessionId));
    setViewerTabs(nextInitialTabState.viewerTabs);
    setActiveViewerTabId(nextInitialTabState.activeViewerTabId);
    setViewerTabSaveStates({});
    setMobileDiffState(null);
    setMobileFilesBrowserOpen(false);
    setFileProviderRequestedByInteraction(false);
    setBrowserUrlNavigationRequest(null);
  }

  const setDraftTabs = useCallback(
    (
      updater: DraftSessionTab[] | ((prev: DraftSessionTab[]) => DraftSessionTab[])
    ): DraftSessionTab[] => {
      let nextDraftTabs: DraftSessionTab[] = [];
      setDraftTabsState((prev) => {
        nextDraftTabs = typeof updater === 'function' ? updater(prev) : updater;
        return nextDraftTabs;
      });
      return nextDraftTabs;
    },
    []
  );

  const realChildAndSideSessionIds = useMemo(
    () =>
      new Set([...tabChildSessions.map((s) => s.id), ...workspaceSideSessions.map((s) => s.id)]),
    [workspaceSideSessions, tabChildSessions]
  );
  const { optimisticTabSessions, optimisticSideSessions } = useOptimisticRootForkSessions(
    sessionId,
    realChildAndSideSessionIds
  );
  const visibleChildSessions = useMemo(() => {
    const base = filterPendingPromotedChildSessions(
      tabChildSessions,
      draftTabs,
      pendingDraftChildSessionIds
    );
    return optimisticTabSessions.length > 0 ? [...base, ...optimisticTabSessions] : base;
  }, [tabChildSessions, draftTabs, pendingDraftChildSessionIds, optimisticTabSessions]);
  const openSideSessions = useMemo(
    () =>
      workspaceSideSessions.filter(
        (sideSession) =>
          !optimisticallyClosedSideSessions.has(sideSession.id) &&
          !isSessionTabClosed(sideSession, isWorkspaceArchived)
      ),
    [workspaceSideSessions, optimisticallyClosedSideSessions, isWorkspaceArchived]
  );
  const visibleSideSessions = useMemo(
    () =>
      optimisticSideSessions.length > 0
        ? [...openSideSessions, ...optimisticSideSessions]
        : openSideSessions,
    [optimisticSideSessions, openSideSessions]
  );

  const sessionGroupIds = useMemo(
    () => [
      ...visibleChildSessions.map((childSession) => childSession.id),
      ...draftTabs.map((draft) => draft.id),
    ],
    [visibleChildSessions, draftTabs]
  );
  const sessionTabOrder = useMemo(
    () => tabOrder.filter((tabId) => !isViewerTabId(tabId)),
    [tabOrder]
  );
  useEffect(() => {
    setViewerTabSaveStates((prev) => {
      const liveIds = new Set(viewerTabs.map((tab) => tab.id));
      const next: Record<string, ViewerTabSaveState> = {};
      let changed = false;
      for (const [tabId, state] of Object.entries(prev)) {
        if (liveIds.has(tabId)) {
          next[tabId] = state;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [viewerTabs]);
  const allOrderedSessionTabIds = useMemo(() => {
    const orderedIds: string[] = [sessionId];
    const knownTabIds = new Set<string>([
      ...visibleChildSessions.map((childSession) => childSession.id),
      ...archivedChildSessions.map((childSession) => childSession.id),
      ...workspaceDraftTabs.map((draft) => draft.id),
    ]);
    const seen = new Set<string>(orderedIds);

    for (const tabId of sessionTabOrder) {
      if (!knownTabIds.has(tabId) || seen.has(tabId)) {
        continue;
      }
      orderedIds.push(tabId);
      seen.add(tabId);
    }

    for (const childSession of [...visibleChildSessions, ...archivedChildSessions]) {
      if (!seen.has(childSession.id)) {
        orderedIds.push(childSession.id);
        seen.add(childSession.id);
      }
    }
    for (const draft of workspaceDraftTabs) {
      if (!seen.has(draft.id)) {
        orderedIds.push(draft.id);
      }
    }

    return orderedIds;
  }, [workspaceDraftTabs, sessionId, sessionTabOrder, visibleChildSessions, archivedChildSessions]);
  const orderedSessionTabIds = useMemo(
    () => allOrderedSessionTabIds.filter((id) => !closedConversationIds.has(id)),
    [allOrderedSessionTabIds, closedConversationIds]
  );
  const allOrderedSessionTabIdSet = useMemo(
    () => new Set(allOrderedSessionTabIds),
    [allOrderedSessionTabIds]
  );

  const handleSessionTabReorder = useCallback(
    (orderedTabIds: string[]) => {
      setTabOrderState((prev) => mergeTabOrderGroup(prev, orderedTabIds, sessionGroupIds));
    },
    [sessionGroupIds]
  );

  useEffect(() => {
    writeStoredTabOrder(sessionId, tabOrder);
  }, [sessionId, tabOrder]);

  useEffect(() => {
    writePersistedDraftTabs(sessionId, draftTabs);
  }, [draftTabs, sessionId]);

  // The `?tab` search value is the single source of truth for the active
  // conversation tab; tab activation navigates instead of setting state, so
  // there is no second store to reconcile and no URL/state feedback loop
  // (#193). `resolveActiveSessionTab` owns the derivation rule: the URL is
  // taken at its word, so a named child whose meta has not reached the local
  // replica yet stays active (a pending surface renders below) instead of
  // bouncing the user back to the parent conversation.
  const requestedTabSessionId = useMemo(
    () =>
      resolveActiveSessionTab(parsedUrlTab, {
        parentSessionId: sessionId,
        // Side chats never own a top tab, so a URL addressing one (an
        // opened-by link to a side-chat session) renders the parent.
        childSessionIdsResolvedToParent: [...workspaceSideSessions.map((s) => s.id)],
        draftTabIds: workspaceDraftTabs.map((draft) => draft.id),
        promotedChildSessionIdsByDraftId: pendingDraftChildSessionIds,
      }),
    [
      parsedUrlTab,
      workspaceDraftTabs,
      pendingDraftChildSessionIds,
      sessionId,
      workspaceSideSessions,
    ]
  );
  // A draft or `empty` URL resolves to an open conversation in an archived workspace.
  const isArchivedDraftChoice =
    isWorkspaceArchived && (parsedUrlTab.kind === 'draft' || parsedUrlTab.kind === 'empty');
  const activeTabSessionId = isArchivedDraftChoice
    ? (orderedSessionTabIds[0] ?? sessionId)
    : closedConversationIds.has(requestedTabSessionId)
      ? getSessionTabFallback(
          requestedTabSessionId,
          allOrderedSessionTabIds,
          orderedSessionTabIds,
          docMetaCacheReady
        )
      : requestedTabSessionId;
  const isEmptyConversation = activeTabSessionId === EMPTY_SESSION_TAB_ID;
  // A URL-named child the meta replica has not delivered yet: keep it active
  // and render a pending surface instead of silently showing the parent.
  const activeTabIsPendingChild =
    !isEmptyConversation &&
    activeTabSessionId !== sessionId &&
    !isDraftSessionTabId(activeTabSessionId) &&
    !visibleChildSessions.some((s) => s.id === activeTabSessionId);
  // The ordinary pending window (a just-promoted draft) lasts one replica
  // tick; the delayed flag keeps that from flashing a spinner.
  const showPendingChildTabState = useDelayedFlag(activeTabIsPendingChild, 300);
  const activeSessionTabId = useMemo<SessionId | null>(() => {
    if (activeTabSessionId === sessionId) return sessionId;
    return visibleChildSessions.find((s) => s.id === activeTabSessionId)?.id ?? null;
  }, [activeTabSessionId, sessionId, visibleChildSessions]);
  const childSessionToMount =
    activeSessionTabId !== sessionId &&
    activeSessionTabId !== null &&
    !closedConversationIds.has(activeSessionTabId)
      ? activeSessionTabId
      : null;
  // Selection remains URL-owned. This set only retains bodies already visited
  // in this workspace; unopened child tabs must not acquire chat controllers.
  if (
    !isMobile &&
    ((childSessionToMount !== null && !mountedChatSessionIds.has(childSessionToMount)) ||
      [...mountedChatSessionIds].some((id) => closedConversationIds.has(id)))
  ) {
    setMountedChatSessionIds((current) => {
      const next = new Set([...current].filter((id) => !closedConversationIds.has(id)));
      if (childSessionToMount) next.add(childSessionToMount);
      return next;
    });
  }
  // The session meta for the currently active tab (may be parent or a child)
  const activeTabSession = useMemo(() => {
    if (activeTabSessionId === EMPTY_SESSION_TAB_ID) return null;
    if (activeTabSessionId === sessionId) return activeSession;
    return visibleChildSessions.find((s) => s.id === activeTabSessionId) ?? activeSession;
  }, [activeTabSessionId, sessionId, activeSession, visibleChildSessions]);
  const activeTabSessionMachineOnlineStatus = useMachineOnlineStatus(activeTabSession?.machineId);
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();

  const activeDraftTab = useMemo(
    () => draftTabs.find((draft) => draft.id === activeTabSessionId) ?? null,
    [activeTabSessionId, draftTabs]
  );
  // A draft tab is not a session: mentioning the parent there is valid. Do not
  // fall back to `activeTabSession.id` — that resolves drafts to the parent.
  const pluginWorkspace = useWorkspaceClientPlugins();
  usePluginSessionSwitch(
    pluginWorkspace,
    currentWorkspaceId,
    !activeDraftTab && activeTabSession?.id === activeTabSessionId ? activeTabSession : null
  );
  const sessionMentionExcludeId = activeDraftTab ? null : activeTabSessionId;
  const activeCommentReferenceKeys =
    commentReferenceKeysBySession[activeTabSessionId] ?? EMPTY_COMMENT_REFERENCE_KEYS;

  // Active session doc sync state for the visible top headers. The header
  // spinner only covers active catch-up (degraded states surface in the
  // composer status strip), with a short delay against session-switch flicker.
  // Match `SessionChatInterface`: never acquire or sync a fork target room
  // while its `session/fork` RPC is still in flight (`requesting`).
  const activeTabOptimisticFork = useOptimisticForkRecord(activeSessionTabId ?? sessionId);
  const isActiveTabOptimisticForkRequesting = activeTabOptimisticFork?.status.kind === 'requesting';
  const {
    syncState: activeSessionDocSyncState,
    forkBlockedByAgentSwitch: activeTabDocForkBlockedByAgentSwitch,
  } = useSessionDocSyncState(activeSessionTabId ?? sessionId, {
    enabled: activeSessionTabId !== null && !isActiveTabOptimisticForkRequesting,
  });
  const activeSessionDocIsSyncing = useDelayedFlag(
    activeSessionTabId !== null && isSyncingRoomSyncState(activeSessionDocSyncState),
    400
  );
  // Resolve local project metadata for header display
  const activeSessionMachineId = activeSession?.machineId ?? null;
  const { machine: sessionMachine, machineFlockRows } =
    useResolvedMachineMeta(activeSessionMachineId);
  const { canForkSession, canForkSessionToWorktree, canForkSessionToNewSession } =
    useSessionForkCapabilities(
      activeSessionMachineId,
      sessionMachine?.acpCapabilities,
      sessionMachine
    );
  const canForkActiveTab = Boolean(
    !activeDraftTab &&
    activeTabSession &&
    canForkSession(activeTabSession) &&
    !activeTabDocForkBlockedByAgentSwitch
  );
  // `useResolvedMachineMeta` already merged the Machine Flock local-project rows
  // (honouring deletions) into `sessionMachine`; do not re-scan the raw rows.
  const sessionMachineLocalProjects = sessionMachine?.localProjects ?? EMPTY_LOCAL_PROJECTS;
  const getSourceLocalProjectMeta = useCallback(
    (source: SessionMeta): LocalProjectMeta | null => {
      if (source.project?.kind !== 'local') return null;
      if (sessionMachine?.id === source.machineId) {
        return sessionMachineLocalProjects[source.project.localProjectId] ?? null;
      }
      return null;
    },
    [sessionMachine?.id, sessionMachineLocalProjects]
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
  const getForkNewSessionAvailable = useCallback(
    (source: SessionMeta): boolean => canForkSessionToNewSession(source, activeSession),
    [activeSession, canForkSessionToNewSession]
  );
  const resolveForkWorktreeAvailability = useCallback(
    async (source: SessionMeta) => {
      if (!canForkSessionToWorktree(source) || source.project?.kind !== 'local') return;
      if (source.isWorktree === true || source.project.useWorktree === true) return;
      const projectMeta = getSourceLocalProjectMeta(source);
      if (typeof projectMeta?.git === 'boolean') return;
      if (!runtime || !user?.id) return;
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
          user.id,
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
    [canForkSessionToWorktree, getSourceLocalProjectMeta, runtime, user?.id]
  );
  useEffect(() => {
    if (activeTabSession) void resolveForkWorktreeAvailability(activeTabSession);
  }, [activeTabSession, resolveForkWorktreeAvailability]);

  const isActiveSessionLocalMachine = !!localMachineId && activeSessionMachineId === localMachineId;
  const machineDotlodyPath = useMemo(
    () =>
      resolveMachineDotlodyPath(
        machineFlockRows,
        isActiveSessionLocalMachine ? localHomeDir : null
      ),
    [isActiveSessionLocalMachine, localHomeDir, machineFlockRows]
  );
  const sessionMachineSupportsLocalProjectHistoryRpc =
    sessionMachine?.supportsLocalProjectHistoryRpc === true;
  const resolvedLocalProjectMeta = useMemo(() => {
    const proj = activeSession?.project as { kind?: string; localProjectId?: string } | undefined;
    if (proj?.kind !== 'local' || !proj.localProjectId) return null;
    return sessionMachineLocalProjects[proj.localProjectId as LocalProjectId] ?? null;
  }, [activeSession?.project, sessionMachineLocalProjects]);

  // The session displayed in the active tab
  const visibleFileRefreshTrigger = `${activeSession?.status?.type ?? ''}:${activeSession?.lastMessageAt ?? ''}:${activeTabSessionMachineOnlineStatus ?? ''}`;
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
    liveDiffStat,
    summary: {
      changeEntries,
      changeFilePaths,
      diffFilePathsByTurn,
      diffEntriesByTurn,
      fileDiffsByTurn,
    },
  } = useSessionDiffSummary(activeSessionTabId ?? sessionId, {
    enabled:
      !isActiveTabOptimisticForkRequesting &&
      (activeSessionTabId !== null || activeDraftTab !== null || isEmptyConversation),
    fileProvider: activeSessionFileProvider,
    fileProviderPending: activeSessionDiffOrTreePending,
    refreshChanges: isChangesSidebarActive || mobileDiffState?.view === 'files',
    refreshTrigger: visibleFileRefreshTrigger,
  });
  const messageFileDiffEntriesByTurn = useMemo(
    () => (Object.keys(diffEntriesByTurn).length > 0 ? diffEntriesByTurn : undefined),
    [diffEntriesByTurn]
  );

  // A completed live Changes list supplies the same totals to the composer.
  // Memoize by primitive counts so live refreshes do not invalidate memoized tabs.
  const rawChangesDiffStat = liveDiffStat ?? activeSession?.diffStats?.allChange ?? null;
  const changesDiffStat = useMemo(
    () =>
      rawChangesDiffStat
        ? {
            add: rawChangesDiffStat.add,
            del: rawChangesDiffStat.del,
            ...(rawChangesDiffStat.files !== undefined ? { files: rawChangesDiffStat.files } : {}),
          }
        : null,
    [rawChangesDiffStat?.add, rawChangesDiffStat?.del, rawChangesDiffStat?.files]
  );
  // Closing the conversation does not close workspace tools. Keep their owner
  // explicit without making the parent an active conversation again.
  const activeBrowserSession = activeDraftTab ? null : (activeTabSession ?? activeSession);
  // Device previews belong to the main conversation, across child and draft tabs.
  const simulatorOwnerSession = activeSession;
  const iosSimulatorMachine = useAtomValue(
    getMachineMetaByIdAtomFamily(simulatorOwnerSession?.machineId)
  );
  const activeIosSimulatorSession =
    simulatorOwnerSession &&
    getIosSimulatorPanelAvailability(iosSimulatorMachine, runtime?.contentMode) !== 'hidden'
      ? simulatorOwnerSession
      : null;
  const activeAndroidEmulatorSession =
    simulatorOwnerSession && machineSupportsAndroidEmulatorProtocol(iosSimulatorMachine)
      ? simulatorOwnerSession
      : null;
  const [androidEmulatorOpen, setAndroidEmulatorOpen] = useState(false);
  useIosSimulatorPreviewRequest(
    activeAndroidEmulatorSession ? `android:${activeAndroidEmulatorSession.id}` : undefined,
    activeAndroidEmulatorSession?.androidEmulatorPreviewRequestId,
    !isMobile,
    () => {
      activateSidebarTab('android-emulator');
    },
    'device'
  );
  const workspaceOwnerSession =
    activeTabSession?.parentSessionId || isEmptyConversation ? activeSession : activeTabSession;
  const allChangesScopeSupported = machineSupportsProtocolCapability(
    sessionMachine,
    MACHINE_PROTOCOL_CAPABILITIES.codeCollabAllChangesScope
  );
  const sessionDetailProjectAnalytics = useMemo(
    () =>
      getSessionProjectAnalytics({
        project: activeSession?.project,
        repoFullName: activeSession?.repoFullName,
      }),
    [activeSession?.project, activeSession?.repoFullName]
  );
  const sessionDetailAnalyticsProperties = useMemo(
    () => ({
      workspace_id: currentWorkspaceId ?? null,
      session_id: sessionId,
      active_tab_session_id: activeTabSessionId,
      is_mobile: isMobile,
      child_session_count: childSessions.length,
      draft_tab_count: draftTabs.length,
      viewer_tab_count: viewerTabs.length,
      has_url_tab: parsedUrlTab.kind !== 'missing',
      url_tab_kind: parsedUrlTab.kind,
      ...sessionDetailProjectAnalytics,
    }),
    [
      activeTabSessionId,
      childSessions.length,
      currentWorkspaceId,
      draftTabs.length,
      isMobile,
      parsedUrlTab.kind,
      sessionDetailProjectAnalytics,
      sessionId,
      viewerTabs.length,
    ]
  );
  const captureSessionDetailEvent = useCallback(
    (event: string, properties?: Record<string, unknown>) => {
      capturePostHogEvent(postHog, event, {
        ...sessionDetailAnalyticsProperties,
        ...properties,
      });
    },
    [postHog, sessionDetailAnalyticsProperties]
  );
  const captureThrottledTabSelected = useMemo(
    () => createThrottledCapture(postHog, 'session/tab_selected', { intervalMs: 1000, tier: 'C' }),
    [postHog]
  );

  // Set document title based on session title
  useDocumentTitle(activeSession?.title);

  useEffect(() => {
    attemptedExternalHistoryRefreshKeysRef.current.clear();
  }, [sessionId]);

  useEffect(() => {
    if (preparingWindow || !activeSession || !currentWorkspaceId || !user?.id) return;
    const externalHistory = activeSession.externalHistory;
    if (!shouldRefreshExternalHistoryOnOpen(externalHistory)) {
      return;
    }
    const project = activeSession.project;
    if (project?.kind !== 'local') return;
    if (
      !canUseProjectHistoryProjectControl({
        runtime,
        localMachineId,
        machineId: activeSession.machineId,
        supportsLocalProjectHistoryRpc: sessionMachineSupportsLocalProjectHistoryRpc,
      })
    ) {
      return;
    }

    const refreshKey = getExternalHistoryRefreshKey(activeSession.id, externalHistory);
    if (externalHistoryRefreshBySessionId[activeSession.id]?.key === refreshKey) return;
    if (attemptedExternalHistoryRefreshKeysRef.current.has(refreshKey)) return;
    attemptedExternalHistoryRefreshKeysRef.current.add(refreshKey);
    setExternalHistoryRefreshBySessionId((current) => ({
      ...current,
      [activeSession.id]: {
        key: refreshKey,
        provider: externalHistory.provider,
      },
    }));

    void importProjectHistoryForLocalProject({
      provider: externalHistory.provider,
      runtime,
      localMachineId,
      machineId: activeSession.machineId,
      workspaceId: currentWorkspaceId,
      localProjectId: project.localProjectId,
      acpSessionIds: [externalHistory.sourceAcpSessionId],
      requestedByUserId: user.id,
    })
      .then((result) => {
        void result;
      })
      .catch((error: unknown) => {
        toast.error(
          t('sessions.historyLoadFailed', {
            defaultValue: 'Failed to load {{provider}} conversation',
            provider: getExternalHistoryProviderLabel(externalHistory.provider),
          }),
          {
            description: error instanceof Error ? error.message : String(error),
          }
        );
      })
      .finally(() => {
        setExternalHistoryRefreshBySessionId((current) => {
          if (current[activeSession.id]?.key !== refreshKey) {
            return current;
          }
          const next = { ...current };
          delete next[activeSession.id];
          return next;
        });
      });
  }, [
    activeSession,
    currentWorkspaceId,
    externalHistoryRefreshBySessionId,
    preparingWindow,
    localMachineId,
    runtime,
    sessionMachineSupportsLocalProjectHistoryRpc,
    t,
    user?.id,
  ]);

  // Reflect the active session's status in the favicon (web) or dock badge (electron).
  // Priority: waiting > working > unread > idle. Unread is per tab, so any tab counts.
  const tabStatus = useMemo<TabStatus>(() => {
    if (!activeSession) return null;
    const hasUnread =
      sessionHasUnreadMessages(activeSession) ||
      visibleChildSessions.some((child) => sessionHasUnreadMessages(child)) ||
      visibleSideSessions.some((child) => sessionHasUnreadMessages(child));
    const isWaiting = activeSessionLiveStatus?.type === 'requestPermission';
    // CLI-reported presence is the fact source for "working"; persistent goal
    // state and meta dispatch pointers do not imply a prompt is running.
    const isWorking = activeSessionLiveStatus != null;
    if (isWaiting) return 'waiting';
    if (isWorking) return 'working';
    if (hasUnread) return 'unread';
    return 'idle';
  }, [activeSession, activeSessionLiveStatus, visibleChildSessions, visibleSideSessions]);
  useTabStatus(tabStatus);
  // The Repositories panel in the conversation selects a Member; the PR tab,
  // URL target and header must describe that same repository.
  const projectMemberOwnerSession = workspaceOwnerSession ?? activeTabSession;
  const selectedProjectMemberId = useAtomValue(
    sessionProjectMemberSelectionAtomFamily(projectMemberOwnerSession?.id ?? ('' as SessionId))
  );
  const activeProjectScope = useMemo(() => {
    if (!projectMemberOwnerSession?.projectRun) {
      return { repository: undefined, remoteRepo: undefined };
    }
    const rows = buildSessionProjectMemberRows(projectMemberOwnerSession);
    const legacyRepoFullName =
      resolveProjectRemoteRepo(projectMemberOwnerSession.project)?.repoPath ??
      resolveProjectGitHubRepo(projectMemberOwnerSession.project) ??
      projectMemberOwnerSession.repoFullName;
    const selected = resolveSessionProjectMemberRow(
      rows,
      selectedProjectMemberId,
      legacyRepoFullName
    );
    return {
      repository: selected?.repoFullName ?? null,
      remoteRepo: selected?.remoteRepo ?? null,
    };
  }, [projectMemberOwnerSession, selectedProjectMemberId]);
  const {
    sourceSessionId: prSessionId,
    latestPr,
    repoFullName,
  } = useMemo(
    () =>
      getSessionGitHubState(
        activeTabSession,
        workspaceOwnerSession,
        activeProjectScope.repository,
        activeProjectScope.remoteRepo
      ),
    [activeProjectScope, activeTabSession, workspaceOwnerSession]
  );
  const latestPrNumber = getPullRequestNumber(latestPr);
  const latestPrRepoFullName = getPullRequestRepoFullName(latestPr) ?? repoFullName;
  const [selectedPrTab, setSelectedPrTab] = useState<
    (SelectedPrTab & { sessionId: SessionId }) | null
  >(null);
  const prOwnerSession = workspaceOwnerSession ?? activeTabSession;
  const associatedPrViews = useMemo(
    () => resolveSessionPullRequestViews(prOwnerSession),
    [prOwnerSession]
  );
  const activePrTab = useMemo(
    () =>
      resolveActivePrTab({
        selectedPrTab:
          selectedPrTab && selectedPrTab.sessionId === sessionId ? selectedPrTab : null,
        urlPrNumber,
        urlPrRepo,
        urlPrBaseUrl,
        latestPr,
        latestPrNumber,
        latestPrRepoFullName,
        associatedPrViews,
      }),
    [
      associatedPrViews,
      latestPr,
      latestPrNumber,
      latestPrRepoFullName,
      selectedPrTab,
      sessionId,
      urlPrBaseUrl,
      urlPrNumber,
      urlPrRepo,
    ]
  );
  const githubFallbackMachineId = useMachineGitHubPrFallbackMachineId({
    workspaceId: currentWorkspaceId ?? null,
    preferredMachineId: activeSessionMachineId,
  });
  const canUseGitHubMachinePrRpc = Boolean(githubFallbackMachineId);
  const canUseGitLabMrRpc = canMachineHandleGitLabMrRpc(
    activeSessionMachineId,
    activeTabSessionMachineOnlineStatus,
    sessionMachine
  );
  const canForceOpenPrTabTarget = useCallback(
    (target: PrLinkTarget) =>
      canOpenPrTargetInApp(target, {
        hasHostedGitHub,
        canUseGitHubMachinePrRpc,
        canUseGitLabMrRpc,
      }),
    [canUseGitHubMachinePrRpc, canUseGitLabMrRpc, hasHostedGitHub]
  );
  const canOpenPrTabTarget = useCallback(
    (target: PrLinkTarget) =>
      canOpenPrTargetInApp(target, {
        hasHostedGitHub,
        canUseGitHubMachinePrRpc,
        canUseGitLabMrRpc,
        prLinkOpenDestination,
      }),
    [canUseGitHubMachinePrRpc, canUseGitLabMrRpc, hasHostedGitHub, prLinkOpenDestination]
  );

  const writeSessionUrlTab = useCallback(
    (nextTab: string | undefined, { push = false }: { push?: boolean } = {}) => {
      if (!workspaceSlug) {
        return;
      }
      /* A `?tab` write is scoped to this session's route. An asynchronous
         caller resolving after the user already left (a draft send completing
         mid-switch, a queued replace) must be dropped, not allowed to yank the
         router back to the session it captured. */
      if (!router.state.location.pathname.includes(`/sessions/${sessionId}`)) {
        recordSessionRenderTrace(`nav-dropped s=${shortTraceId(sessionId)} tab=${nextTab ?? '∅'}`);
        return;
      }
      recordSessionRenderTrace(
        `nav s=${shortTraceId(sessionId)} tab=${nextTab ?? '∅'} ${push ? 'push' : 'replace'}`
      );

      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
        search: (prev) => {
          if (prev.tab === nextTab) {
            return prev;
          }

          if (nextTab === undefined) {
            if (prev.tab === undefined) {
              return prev;
            }

            const next = { ...prev };
            delete next.tab;
            return next;
          }

          return { ...prev, tab: nextTab };
        },
        replace: !push,
      });
    },
    [router, sessionId, workspaceSlug]
  );

  /* Activating a tab IS a navigation: the handlers below write the `?tab`
     search value and the active tab derives back out of it. Every in-session
     activation encodes explicitly — the parent as `session:<parentId>`, drafts
     as their full `draft:<id>` id — because the absent value is reserved for
     external entries, which the route restores from the last-active store.
     User-driven switches PUSH so tabs participate in history back; structural
     rewrites (draft promotion, closing a dead tab) replace. */
  const navigateToSessionTab = useCallback(
    (tabId: string, options?: { push?: boolean }) => {
      writeSessionUrlTab(formatExplicitSessionTabSearch(tabId), options);
    },
    [writeSessionUrlTab]
  );

  // A confirmed shared close invalidates this URL choice. Replace only that
  // exact choice, never a newer navigation, and never infer closure from a
  // missing replica row. This is not URL/local-selection mirroring. The close
  // itself is the feedback: no toast, whether this or another client closed it.
  // A draft choice in an archived workspace is replaced the same way.
  useEffect(() => {
    if (!docMetaCacheReady) return;
    if (pendingTabRestoreNavigation?.tabSessionId === requestedTabSessionId) return;
    if (
      pendingSessionLink?.workspaceId === currentWorkspaceId &&
      (pendingSessionLink.tabSessionId ?? pendingSessionLink.sessionId) === requestedTabSessionId
    )
      return;
    if (!isArchivedDraftChoice && !closedConversationIds.has(requestedTabSessionId)) return;
    if (router.state.location.search.tab !== urlTab) return;
    navigateToSessionTab(activeTabSessionId);
  }, [
    docMetaCacheReady,
    isArchivedDraftChoice,
    pendingSessionLink,
    pendingTabRestoreNavigation,
    currentWorkspaceId,
    closedConversationIds,
    requestedTabSessionId,
    activeTabSessionId,
    urlTab,
    router,
    navigateToSessionTab,
  ]);

  useEffect(() => {
    if (!docMetaCacheReady || !activeTabIsPendingChild || !runtime) return;
    if (pendingTabRestoreNavigation?.tabSessionId === requestedTabSessionId) return;
    if (
      pendingSessionLink?.workspaceId === currentWorkspaceId &&
      (pendingSessionLink.tabSessionId ?? pendingSessionLink.sessionId) === requestedTabSessionId
    )
      return;
    let cancelled = false;
    const targetTab = urlTab;
    const fallbackTabId = getSessionTabFallback(
      activeTabSessionId,
      allOrderedSessionTabIds,
      orderedSessionTabIds,
      docMetaCacheReady
    );
    if (fallbackTabId === activeTabSessionId) return;
    void runtime.repo
      .getDocMeta(getSessionRoomId(activeTabSessionId as SessionId))
      .then((entry) => {
        if (cancelled || !isLoroRepoDocDeleted(entry)) return;
        if (router.state.location.search.tab !== targetTab) return;
        navigateToSessionTab(fallbackTabId);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [
    activeTabIsPendingChild,
    activeTabSessionId,
    allOrderedSessionTabIds,
    currentWorkspaceId,
    docMetaCacheReady,
    navigateToSessionTab,
    orderedSessionTabIds,
    pendingSessionLink,
    pendingTabRestoreNavigation,
    requestedTabSessionId,
    router,
    runtime,
    urlTab,
  ]);

  const replaceSessionUrlPr = useCallback(
    (
      nextPrNumber: number | undefined,
      nextPrRepo?: string,
      { push = false, baseUrl }: { push?: boolean; baseUrl?: string } = {}
    ) => {
      if (!workspaceSlug) {
        return;
      }

      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
        search: (prev) => {
          const normalizedRepo = nextPrNumber === undefined ? undefined : nextPrRepo;
          const normalizedBaseUrl = nextPrNumber === undefined ? undefined : baseUrl;
          if (
            prev.pr === nextPrNumber &&
            prev.prRepo === normalizedRepo &&
            prev.prBaseUrl === normalizedBaseUrl
          ) {
            return prev;
          }
          if (nextPrNumber === undefined) {
            if (
              prev.pr === undefined &&
              prev.prRepo === undefined &&
              prev.prBaseUrl === undefined
            ) {
              return prev;
            }
            const next = { ...prev };
            delete next.pr;
            delete next.prRepo;
            delete next.prBaseUrl;
            return next;
          }
          const next = { ...prev, pr: nextPrNumber };
          if (normalizedRepo) {
            next.prRepo = normalizedRepo;
          } else {
            delete next.prRepo;
          }
          if (normalizedBaseUrl) {
            next.prBaseUrl = normalizedBaseUrl;
          } else {
            delete next.prBaseUrl;
          }
          return next;
        },
        replace: !push,
      });
    },
    [router, sessionId, workspaceSlug]
  );

  const replaceSessionUrlBrowser = useCallback(
    (nextBrowser: boolean, { push = false }: { push?: boolean } = {}) => {
      if (!workspaceSlug) {
        return;
      }

      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
        search: (prev) => {
          const currentBrowser = prev.browser === true;
          if (currentBrowser === nextBrowser) {
            return prev;
          }
          if (!nextBrowser) {
            if (prev.browser === undefined) {
              return prev;
            }
            const next = { ...prev };
            delete next.browser;
            return next;
          }
          return { ...prev, browser: true };
        },
        replace: !push,
      });
    },
    [router, sessionId, workspaceSlug]
  );

  const replaceSessionUrlSimulator = useCallback(
    (nextSimulator: boolean, { push = false }: { push?: boolean } = {}) => {
      if (!workspaceSlug) {
        return;
      }

      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
        search: (prev) => {
          if ((prev.simulator === true) === nextSimulator) {
            return prev;
          }
          if (!nextSimulator) {
            const next = { ...prev };
            delete next.simulator;
            return next;
          }
          return { ...prev, simulator: true };
        },
        replace: !push,
      });
    },
    [router, sessionId, workspaceSlug]
  );
  const canDeleteSession = useCanPermanentlyDeleteSession();
  const canDeleteCurrentSession = activeSession ? canDeleteSession(activeSession) : false;
  // Multi-tab: create a new child session
  const {
    startSession,
    requestSessionDispatch,
    touchSessionActivity,
    updateSessionTitle,
    archiveSession,
    setSessionTabClosed,
    restoreSession,
    deleteSessions,
    deleteArchivedSession,
    setSessionPinned,
    setSessionParentConversation,
    transferSessionOwner,
  } = useSessionActions();
  const getOwnerAccessReason = useSessionOwnerAccess();
  const handleTransferSessionOwner = useCallback(
    async (targetSessionId: SessionId, nextUserId: string) => {
      try {
        await transferSessionOwner(targetSessionId, nextUserId);
        const name =
          workspaceMembers.find((member) => member.userId === nextUserId)?.name ?? nextUserId;
        toast.success(t('sessions.owner.changed', 'Session owner is now {{name}}', { name }));
      } catch (error) {
        console.error('Failed to transfer session owner', error);
        toast.error(t('sessions.owner.changeFailed', 'Could not change the session owner'));
      }
    },
    [t, transferSessionOwner, workspaceMembers]
  );
  const setChatTabRef = useCallback(
    (tabId: string, ref: SessionChatInterfaceHandle | DraftSessionChatInterfaceHandle | null) => {
      chatRefsMap.current.set(tabId, ref);
    },
    []
  );

  const handleInsertDroppedSessionMention = useCallback(
    (droppedSessionId: string) => {
      chatRefsMap.current.get(activeTabSessionId)?.insertSessionMention(droppedSessionId);
    },
    [activeTabSessionId]
  );

  const handleSessionCommentReferencesChange = useCallback(
    (targetSessionId: string, references: CommentReferencePayload[]) => {
      const keys = references.map(getCommentReferenceKey);
      setCommentReferenceKeysBySession((prev) => {
        const previousKeys = prev[targetSessionId] ?? [];
        if (areStringArraysEqual(previousKeys, keys)) {
          return prev;
        }
        if (keys.length === 0) {
          const { [targetSessionId]: _removed, ...rest } = prev;
          return rest;
        }
        return { ...prev, [targetSessionId]: keys };
      });
    },
    []
  );

  const getCommentReferencesChangeHandler = useCallback(
    (targetSessionId: string) => {
      const cached = commentReferenceChangeHandlersRef.current.get(targetSessionId);
      if (cached) {
        return cached;
      }
      const handler = (references: CommentReferencePayload[]) => {
        handleSessionCommentReferencesChange(targetSessionId, references);
      };
      commentReferenceChangeHandlersRef.current.set(targetSessionId, handler);
      return handler;
    },
    [handleSessionCommentReferencesChange]
  );

  const handleSessionVisualAnnotationReferencesChange = useCallback(
    (targetSessionId: string, references: VisualAnnotationReferencePayload[]) => {
      const keys = references.map(getVisualAnnotationReferenceKey);
      setVisualAnnotationReferenceKeysBySession((prev) => {
        const previousKeys = prev[targetSessionId] ?? [];
        if (areStringArraysEqual(previousKeys, keys)) {
          return prev;
        }
        if (keys.length === 0) {
          const { [targetSessionId]: _removed, ...rest } = prev;
          return rest;
        }
        return { ...prev, [targetSessionId]: keys };
      });
    },
    []
  );

  const getVisualAnnotationReferencesChangeHandler = useCallback(
    (targetSessionId: string) => {
      const cached = visualAnnotationReferenceChangeHandlersRef.current.get(targetSessionId);
      if (cached) {
        return cached;
      }
      const handler = (references: VisualAnnotationReferencePayload[]) => {
        handleSessionVisualAnnotationReferencesChange(targetSessionId, references);
      };
      visualAnnotationReferenceChangeHandlersRef.current.set(targetSessionId, handler);
      return handler;
    },
    [handleSessionVisualAnnotationReferencesChange]
  );

  const markSubmittedVisualAnnotationReferences = useCallback(
    async (targetSessionId: SessionId, references: VisualAnnotationReferencePayload[]) => {
      if (references.length === 0 || !runtime) {
        return;
      }

      try {
        await runtime.writer.mutatePreviewVisualComments(targetSessionId, {
          kind: 'mark-submitted',
          commentIds: references.map((reference) => reference.commentId),
          submittedAt: getServerNow(),
        });
      } catch (error) {
        console.error('Failed to mark preview visual comments submitted', {
          sessionId: targetSessionId,
          error,
        });
        toast.error(
          t(
            'sessions.preview.annotation.submitStateFailed',
            'Failed to update preview comment status'
          )
        );
      }
    },
    [runtime, t]
  );

  const getVisualAnnotationReferencesSubmittedHandler = useCallback(
    (targetSessionId: SessionId) => {
      return (references: VisualAnnotationReferencePayload[]) => {
        void markSubmittedVisualAnnotationReferences(targetSessionId, references);
      };
    },
    [markSubmittedVisualAnnotationReferences]
  );

  const handleAddCommentReferenceToActiveChatInput = useCallback(
    (reference: CommentReferencePayload) => {
      const chatRef = chatRefsMap.current.get(activeTabSessionId);
      return chatRef && 'addCommentReference' in chatRef
        ? chatRef.addCommentReference(reference)
        : false;
    },
    [activeTabSessionId]
  );

  const handleTogglePreviewAnnotationInChat = useCallback(
    (targetSessionId: SessionId, reference: VisualAnnotationReferencePayload) => {
      const chatRef = chatRefsMap.current.get(targetSessionId);
      if (
        !closedConversationIds.has(targetSessionId) &&
        chatRef &&
        'toggleVisualAnnotationReference' in chatRef
      ) {
        return chatRef.toggleVisualAnnotationReference(reference);
      }
      toast.error(t('sessions.preview.annotation.chatUnavailable', 'Open the session chat first'));
      return false;
    },
    [closedConversationIds, t]
  );

  // A simulator screenshot joins the composer as an ordinary attachment; the
  // person decides when, and whether, it is sent.
  const handleAttachSimulatorScreenshot = useCallback(
    (targetSessionId: SessionId, file: File) => {
      const chatRef = chatRefsMap.current.get(targetSessionId);
      if (
        closedConversationIds.has(targetSessionId) ||
        !chatRef ||
        !('addAttachmentFiles' in chatRef)
      ) {
        return false;
      }
      return chatRef.addAttachmentFiles([file]);
    },
    [closedConversationIds]
  );

  const handleAddPreviewAnnotationToChat = useCallback(
    (targetSessionId: SessionId, reference: VisualAnnotationReferencePayload) => {
      const chatRef = chatRefsMap.current.get(targetSessionId);
      if (
        !closedConversationIds.has(targetSessionId) &&
        chatRef &&
        'addVisualAnnotationReference' in chatRef
      ) {
        return chatRef.addVisualAnnotationReference(reference);
      }
      toast.error(t('sessions.preview.annotation.chatUnavailable', 'Open the session chat first'));
      return false;
    },
    [closedConversationIds, t]
  );

  const handleNewTab = useCallback(() => {
    // An archived workspace is review-only; new work starts after Restore.
    if (!activeSession || activeSession.isArchived) return;
    const draft = createDraftSessionTab({
      agentConfigId: activeSession.agentConfigId,
      cliType: activeSession.cliType,
      agentType: activeSession.agentType,
      modeId: null,
      modelId: null,
    });
    setDraftTabs((prev) => [...prev, draft]);
    setTabOrderState((prev) => appendTabOrderId(prev, sessionGroupIds, draft.id));
    if (isMobile) {
      setActiveViewerTabId(null);
    }
    navigateToSessionTab(draft.id, { push: true });
    captureSessionDetailEvent('session/tab_draft_created', {
      draft_tab_id: draft.id,
      source_session_id: activeSession.id,
    });
  }, [
    activeSession,
    captureSessionDetailEvent,
    isMobile,
    navigateToSessionTab,
    sessionGroupIds,
    setDraftTabs,
  ]);

  const handleDraftChange = useCallback(
    (draftId: DraftSessionTab['id'], patch: Partial<DraftSessionTab>) => {
      setDraftTabs((prev) =>
        prev.map((draft) => (draft.id === draftId ? { ...draft, ...patch } : draft))
      );
    },
    [setDraftTabs]
  );

  useEmptySessionDraft({
    enabled: docMetaCacheReady && isEmptyConversation,
    parent: activeSession,
    drafts: draftTabs,
    onCreate: (draft) => {
      setDraftTabs((prev) => (prev.some((tab) => tab.id === draft.id) ? prev : [...prev, draft]));
      setTabOrderState((prev) => appendTabOrderId(prev, sessionGroupIds, draft.id));
    },
    onSelect: (draftId) => {
      if (router.state.location.search.tab !== urlTab) return;
      // Replace the empty sentinel without deactivating a mobile tool viewer.
      navigateToSessionTab(draftId);
    },
  });

  const closeDraftTab = useCallback(
    (draftId: DraftSessionTab['id']) => {
      setDraftTabs((prev) => prev.filter((draft) => draft.id !== draftId));
      setTabOrderState((prev) => removeTabOrderId(prev, draftId));
      if (activeTabSessionId === draftId) {
        // Replace the dead draft URL with an open neighbour or empty surface.
        navigateToSessionTab(
          getSessionTabFallback(
            draftId,
            allOrderedSessionTabIds,
            orderedSessionTabIds.filter((id) => id !== draftId)
          )
        );
      }
      captureSessionDetailEvent('session/tab_draft_closed', {
        draft_tab_id: draftId,
      });
    },
    [
      activeTabSessionId,
      captureSessionDetailEvent,
      navigateToSessionTab,
      allOrderedSessionTabIds,
      orderedSessionTabIds,
      setDraftTabs,
    ]
  );

  const handleSendDraft = useCallback(
    async (payload: DraftSessionSendPayload): Promise<boolean> => {
      const draftUserId = user?.id ?? (runtime?.contentMode === 'e2ee' ? runtime.accountId : null);
      if (!activeSession || !draftUserId) {
        toast.error(t('sessions.sendError'));
        return false;
      }
      if (sendingDraftIdsRef.current.has(payload.draftId)) {
        captureSessionDetailEvent('session/tab_draft_send_blocked', {
          draft_tab_id: payload.draftId,
          reason: 'already_sending',
        });
        return false;
      }

      sendingDraftIdsRef.current.add(payload.draftId);
      const startedAtMs = getPerformanceNowMs();
      const imageCount = payload.inputBlocks.filter((block) => block.type === 'image').length;
      const prompt = payload.inputConfig.prompt ?? '';
      const acpAnalyticsProperties = buildSessionCreateAcpAnalyticsProperties({
        cliType: payload.cliType,
        agentType: payload.agentType,
        modeId: payload.inputConfig.modeId,
        modelId: payload.inputConfig.modelId,
        configOptionValues: payload.inputConfig.configOptionValues,
        configOptionSelectors: payload.configOptionSelectors,
      });
      captureSessionDetailEvent('session/tab_draft_send_requested', {
        draft_tab_id: payload.draftId,
        prompt_length: prompt.length,
        has_preserved_input: Boolean(payload.preservedInputText?.trim()),
        cli_type: payload.cliType,
        agent_type: payload.agentType,
        agent_config_id: payload.agentConfigId ?? null,
        ...acpAnalyticsProperties,
        image_count: imageCount,
      });
      const childSessionId = payload.sessionId;
      let accepted = false;
      try {
        const draftTitle = getDraftTabLabel({ prompt }, '').trim();
        const pendingHistoryEntry = buildDraftUserHistoryEntry(
          {
            userId: draftUserId,
            userName: ownDisplayName(user, draftUserId),
            inputBlocks: payload.inputBlocks,
            timestamp: new Date().toISOString(),
            inputConfig: payload.inputConfig,
          },
          payload.attachments
        );
        if (!pendingHistoryEntry) {
          toast.error(t('sessions.sendError'));
          return false;
        }
        setPendingDraftChildSessionIds((prev) => ({
          ...prev,
          [payload.draftId]: childSessionId,
        }));

        // Meta and the first user turn are one accept unit: the draft is only
        // promoted after both are durable locally, so a half-created child (a
        // tab whose message never entered the session doc) cannot exist. The
        // dispatch RPC below only accelerates; the durable pointer written by
        // requestSessionDispatch remains recovery truth.
        void ensureCloudMachineAwake(activeSession.machineId, { reason: 'send' });
        const { historyEntry } = await startSession(
          {
            sessionId: childSessionId,
            machineId: activeSession.machineId,
            userId: draftUserId,
            cliType: payload.cliType,
            agentType: payload.agentType,
            agentConfigId: payload.agentConfigId,
            customAcp: payload.customAcp,
            runtimeOverrides: payload.runtimeOverrides,
            project: activeSession.project,
            repoFullName: activeSession.repoFullName,
            baseBranch: activeSession.baseBranch,
            parentSessionId: activeSession.id,
            title: draftTitle || undefined,
            titleSource: draftTitle ? 'draft' : undefined,
            ...(payload.agentRoleId && typeof payload.agentRoleRevision === 'number'
              ? {
                  agentRoleId: payload.agentRoleId,
                  agentRoleRevision: payload.agentRoleRevision,
                }
              : {}),
          },
          pendingHistoryEntry,
          payload.attachments
        );
        accepted = true;
        payload.onAccepted?.();
        // Marks the first message read for the sender and bubbles activity to
        // the parent session, matching the ordinary send path. The child's own
        // lastMessageAt is already durable inside the startSession accept unit.
        touchSessionActivity(childSessionId).catch((err: unknown) => {
          console.warn('Failed to update child session activity after start', err);
        });
        persistAgentSessionDefaults(payload.agentConfigId, {
          modeId: payload.inputConfig.modeId,
          modelId: payload.inputConfig.modelId,
          configOptionValues: payload.inputConfig.configOptionValues,
        });

        // Draft tabs reuse the future child session id. Clear input caches before promotion;
        // waiting for the old draft input to clear lets the newly mounted child input hydrate
        // from stale text/image drafts. Preserved text is handed over through the
        // same cache the promoted composer hydrates from on mount.
        clearSessionChatInputDrafts(childSessionId);
        if (payload.preservedInputText?.trim()) {
          setSessionChatInputTextDraft(childSessionId, payload.preservedInputText);
        }
        setDraftTabs((prev) => prev.filter((draft) => draft.id !== payload.draftId));
        setTabOrderState((prev) =>
          replaceTabOrderId(
            appendTabOrderId(prev, sessionGroupIds, payload.draftId),
            payload.draftId,
            childSessionId
          )
        );
        if (isMobile) {
          setActiveViewerTabId(null);
        }
        /* One replace navigation swaps `draft:<id>` for `session:<child>`.
           The `pendingDraftChildSessionIds` entry deliberately SURVIVES the
           promotion as a resolution alias: React commits the draft removal
           before the router commits the new `?tab`, and in that window (and
           until the child meta reaches the local replica) the URL must keep
           resolving to the new conversation, never bounce back to the parent.
           The map resets with the session-switch state reset. */
        navigateToSessionTab(childSessionId);
        void requestSessionDispatch(childSessionId, historyEntry.id, {
          inputConfig: payload.inputConfig,
          machineId: activeSession.machineId,
        }).catch((dispatchError: unknown) => {
          // The turn is already durable; the watcher retries once the machine
          // syncs. Surface the failure instead of looking stuck silently.
          console.error('Failed to request child session dispatch', dispatchError);
          toast.error(t('sessions.sendError'));
        });
        captureSessionDetailEvent('session/tab_child_created', {
          draft_tab_id: payload.draftId,
          child_session_id: childSessionId,
          duration_ms: getDurationSinceMs(startedAtMs),
          prompt_length: prompt.length,
          has_initial_prompt: Boolean(prompt.trim()),
          image_count: imageCount,
          has_restored_input: Boolean(payload.preservedInputText?.trim()),
          cli_type: payload.cliType,
          agent_type: payload.agentType,
          agent_config_id: payload.agentConfigId ?? null,
          ...acpAnalyticsProperties,
        });
        return true;
      } catch (error) {
        console.error('Failed to create child tab session', error);
        if (accepted) {
          // Keep the resolution alias and acknowledge the durable send. UI bookkeeping
          // may fail, but giving the composer a rejection would invite a duplicate.
          clearSessionChatInputDrafts(childSessionId);
          toast.error(t('sessions.sendError'));
          return true;
        }
        setPendingDraftChildSessionIds((prev) => {
          const { [payload.draftId]: _removed, ...rest } = prev;
          return rest;
        });
        captureSessionDetailEvent('session/tab_child_create_failed', {
          draft_tab_id: payload.draftId,
          duration_ms: getDurationSinceMs(startedAtMs),
          cli_type: payload.cliType,
          agent_type: payload.agentType,
          agent_config_id: payload.agentConfigId ?? null,
          ...acpAnalyticsProperties,
          error_name: error instanceof Error ? error.name : typeof error,
          error_message: error instanceof Error ? error.message : String(error),
        });
        if (error instanceof SessionCreateBillingError) {
          const wallKind =
            error.code === 'workspace_payment_required' ? 'checkout_pending' : 'free_session_limit';
          if (
            postHog &&
            fireDraftPaywallShownOnce(`${currentWorkspaceId ?? 'unknown'}:${wallKind}`)
          ) {
            capturePaywallShown(
              postHog,
              wallKind,
              error.code !== 'workspace_payment_required' && !hidesBillingUi
            );
          }
          if (error.code === 'workspace_payment_required') {
            toast.error(
              t(
                hidesBillingUi
                  ? 'sessions.workspaceUnavailableMobileTitle'
                  : 'sessions.workspaceCheckoutPendingTitle'
              ),
              {
                description: t(
                  hidesBillingUi
                    ? 'sessions.workspaceUnavailableMobileDescription'
                    : 'sessions.workspaceCheckoutPendingDescription'
                ),
              }
            );
          } else {
            toast.error(t('sessions.freeSessionLimitReachedTitle'), {
              description: t(
                hidesBillingUi
                  ? 'sessions.freeSessionLimitReachedMobileDescription'
                  : 'sessions.freeSessionLimitReachedDescription',
                {
                  limit: error.limit,
                  current: error.current,
                }
              ),
              ...(hidesBillingUi
                ? {}
                : {
                    action: {
                      label: t('billing.upgradeTitle'),
                      onClick: () => {
                        capturePaywallUpgradeClicked(postHog, 'free_session_limit');
                        openSettings('billing');
                      },
                    },
                  }),
            });
          }
        } else {
          toast.error(t('sessions.sendError'));
        }
        return false;
      } finally {
        sendingDraftIdsRef.current.delete(payload.draftId);
      }
    },
    [
      runtime?.accountId,
      runtime?.contentMode,
      activeSession,
      captureSessionDetailEvent,
      ensureCloudMachineAwake,
      hidesBillingUi,
      isMobile,
      navigateToSessionTab,
      openSettings,
      requestSessionDispatch,
      sessionGroupIds,
      setDraftTabs,
      startSession,
      t,
      touchSessionActivity,
      user,
    ]
  );

  const handleTabRename = useCallback(
    async (tabSessionId: SessionId, title: string) => {
      await updateSessionTitle(tabSessionId, title);
    },
    [updateSessionTitle]
  );

  const handleTabClose = useCallback(
    async (tabId: string) => {
      if (isDraftSessionTabId(tabId)) {
        closeDraftTab(tabId);
        return;
      }
      const optimisticRecord = jotaiStore.get(optimisticForkRegistryAtom).active[tabId];
      if (optimisticRecord) {
        jotaiStore.set(optimisticForkRegistryAtom, (prev) =>
          dismissOptimisticFork(prev, tabId as SessionId)
        );
        setTabOrderState((current) => current.filter((id) => id !== tabId));
        if (tabId === activeTabSessionId) {
          navigateToSessionTab((optimisticRecord.sourceSessionId as SessionId) || sessionId);
        }
        return;
      }
      const tabSessionId = tabId as SessionId;
      captureSessionDetailEvent('session/tab_close_requested', {
        tab_session_id: tabSessionId,
        is_active_tab: tabSessionId === activeTabSessionId,
      });
      try {
        // An unused tab is exact-deleted instead of marked closed. Judge that
        // from getDocMeta directly: the meta scan cache can still be cold
        // here, and exact deletion must bypass discovery.
        const tabEntry = runtime
          ? await runtime.repo.getDocMeta(getSessionRoomId(tabSessionId))
          : undefined;
        if (isLoroRepoDocDeleted(tabEntry)) throw new Error('Session was deleted');
        const tabMeta = tabEntry?.meta as SessionMeta | undefined;
        const outcome = await closePersistedSessionTab(tabMeta, {
          canDelete: tabMeta ? canDeleteSession(tabMeta, activeSession) : false,
          deleteSession: () => deleteSessions([tabSessionId]),
          markClosed: () => setSessionTabClosed(tabSessionId, true),
        });
        if (outcome === 'deleted') {
          captureSessionDetailEvent('session/tab_deleted_empty', {
            tab_session_id: tabSessionId,
          });
          // A deleted tab leaves no isTabClosed meta for the shared-close
          // effect to react to, and resolveActiveSessionTab keeps a
          // meta-missing tab active, so the handler must leave the dead URL
          // itself: a child close returns to the route's session tab.
          if (tabSessionId === activeTabSessionId) {
            navigateToSessionTab(sessionId);
          }
        } else {
          // The shared-close effect chooses the neighbour once hydration
          // finishes. Do not commit a fallback from this handler's partial
          // metadata snapshot.
          if (
            docMetaCacheReady &&
            tabSessionId === activeTabSessionId &&
            router.state.location.search.tab === urlTab
          ) {
            navigateToSessionTab(
              getSessionTabFallback(
                tabSessionId,
                allOrderedSessionTabIds,
                orderedSessionTabIds.filter((id) => id !== tabSessionId)
              )
            );
          }
        }
      } catch (error) {
        // A silent failure reads as "the close button does nothing" — surface
        // it and leave the tab where it was.
        console.error('Failed to close session tab', { tabSessionId, error });
        toast.error(t('sessions.tabCloseFailed', 'Could not close this tab'));
        captureSessionDetailEvent('session/tab_close_failed', {
          tab_session_id: tabSessionId,
          error_name: error instanceof Error ? error.name : typeof error,
          error_message: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [
      activeTabSessionId,
      deleteSessions,
      jotaiStore,
      setSessionTabClosed,
      docMetaCacheReady,
      captureSessionDetailEvent,
      closeDraftTab,
      navigateToSessionTab,
      allOrderedSessionTabIds,
      orderedSessionTabIds,
      router,
      runtime,
      sessionId,
      urlTab,
      t,
    ]
  );

  const handleTabRestore = useCallback(
    async (tabSessionId: SessionId) => {
      const requestId = ++tabRestoreNavigationRequestIdRef.current;
      setPendingTabRestoreNavigation({
        requestId,
        tabSessionId,
        sourceSessionId: sessionId,
        sourceUrlTab: router.state.location.search.tab,
        writeCompleted: false,
      });
      captureSessionDetailEvent('session/tab_restore_requested', {
        tab_session_id: tabSessionId,
      });
      // Reopening only clears the close flag; an archived workspace stays
      // archived. An archived child of a live workspace is listed with an
      // explicit Restore action, which unarchives it back into the strip.
      const target = closedConversations.find((meta) => meta.id === tabSessionId);
      const isSideChatTarget = target?.childSessionPlacement === 'side-panel';
      const restoresArchivedChild =
        target !== undefined && isArchivedOutsideWorkspace(target, isWorkspaceArchived);
      if (isSideChatTarget) {
        activeSideChatCloseOpByIdRef.current.delete(tabSessionId);
        setClosingSideSessionIds((current) => {
          if (!current.has(tabSessionId)) return current;
          const next = new Set(current);
          next.delete(tabSessionId);
          return next;
        });
        setOptimisticallyClosedSideSessions((current) => {
          if (!current.has(tabSessionId)) return current;
          const next = new Map(current);
          next.delete(tabSessionId);
          return next;
        });
        setPendingTabRestoreNavigation((current) =>
          current?.requestId === requestId ? null : current
        );
      }
      try {
        if (restoresArchivedChild) await restoreSession(tabSessionId);
        await setSessionTabClosed(tabSessionId, false);
        if (isSideChatTarget) {
          selectSidePanelTab(getSideSessionPanelTabId(tabSessionId));
          revealRightSidebar();
        } else {
          setPendingTabRestoreNavigation((current) =>
            current?.requestId === requestId ? { ...current, writeCompleted: true } : current
          );
        }
      } catch (error) {
        setPendingTabRestoreNavigation((current) =>
          current?.requestId === requestId ? null : current
        );
        if (isArchivedLocalProjectRestoreUnavailableError(error)) {
          toast.info(
            t(
              'archive.localProject.restoreUnavailable',
              'Re-add this local project to restore its conversations.'
            )
          );
          return;
        }
        console.error('Failed to reopen session tab', error);
        toast.error(
          isArchivedInputCleanupPendingError(error)
            ? t(
                'archive.restoreInputCleanupPending',
                'Messages queued before archiving could not be canceled yet. Try restoring again shortly.'
              )
            : restoresArchivedChild
              ? t('archive.restoreFailed', 'Failed to restore conversation.')
              : t('sessions.tabReopenFailed', 'Could not reopen this tab')
        );
      }
    },
    [
      captureSessionDetailEvent,
      closedConversations,
      isWorkspaceArchived,
      restoreSession,
      revealRightSidebar,
      router,
      selectSidePanelTab,
      sessionId,
      setSessionTabClosed,
      t,
    ]
  );

  useEffect(() => {
    if (!pendingTabRestoreNavigation) return;
    const resolution = resolveSessionTabRestoreNavigation(
      pendingTabRestoreNavigation.tabSessionId,
      pendingTabRestoreNavigation.sourceSessionId,
      sessionId,
      pendingTabRestoreNavigation.sourceUrlTab,
      urlTab,
      pendingTabRestoreNavigation.writeCompleted,
      closedConversationIds
    );
    if (resolution.kind === 'wait') return;

    setPendingTabRestoreNavigation((current) =>
      current?.requestId === pendingTabRestoreNavigation.requestId ? null : current
    );
    if (resolution.kind === 'navigate') {
      navigateToSessionTab(resolution.tabSessionId, { push: true });
    }
  }, [closedConversationIds, navigateToSessionTab, pendingTabRestoreNavigation, sessionId, urlTab]);

  // Navigate back to session list.
  const handleBackToList = useCallback(() => {
    if (!workspaceSlug) {
      return;
    }
    void router.navigate({
      to: '/$workspaceName/chat',
      params: { workspaceName: workspaceSlug },
    });
  }, [workspaceSlug, router]);

  const redirectToParentSessionUrl = useCallback(
    (parentSessionId: SessionId, childSessionId: SessionId) => {
      if (!workspaceSlug) {
        return;
      }

      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: parentSessionId },
        search: (prev) => ({
          ...prev,
          tab: formatSessionTabSearch(childSessionId, parentSessionId),
        }),
        replace: true,
      });
    },
    [router, workspaceSlug]
  );

  const confirmAndArchiveSession = useArchiveSessionWithConfirmation(archiveSession);
  const archiveSessionWithConfirmation = useCallback(
    async (...args: Parameters<typeof confirmAndArchiveSession>) => {
      try {
        return await confirmAndArchiveSession(...args);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
        return false;
      }
    },
    [confirmAndArchiveSession]
  );
  const requestArchiveConfirmation = useArchiveConfirmationRequest();
  // Archive the parent session from the header menu (desktop)
  const handleArchiveCurrentSession = useCallback(async () => {
    if (!activeSession) return;
    try {
      if (!(await archiveSessionWithConfirmation(activeSession.id))) return;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      return;
    }
    handleBackToList();
  }, [activeSession, archiveSessionWithConfirmation, handleBackToList]);

  // Archive the active tab (mobile more menu, keyboard shortcut) — archives child if
  // child is active, parent otherwise. `confirm` always asks (the shortcut is easy to
  // fire by accident); the one shared dialog then also carries the sub-conversation
  // choice, so it never stacks a second confirmation.
  const handleArchiveActiveTab = useCallback(
    async (options?: { confirm?: boolean }) => {
      if (!activeSession || isEmptyConversation) return;
      if (activeDraftTab) {
        if (options?.confirm && (await requestArchiveConfirmation()) === null) return;
        closeDraftTab(activeDraftTab.id);
        return;
      }
      try {
        if (activeTabSessionId && activeTabSessionId !== sessionId) {
          await archiveSessionWithConfirmation(activeTabSessionId as SessionId, options);
        } else {
          // Archiving the parent
          if (!(await archiveSessionWithConfirmation(activeSession.id, options))) return;
          handleBackToList();
        }
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    },
    [
      activeDraftTab,
      activeSession,
      activeTabSessionId,
      archiveSessionWithConfirmation,
      requestArchiveConfirmation,
      closeDraftTab,
      handleBackToList,
      isEmptyConversation,
      sessionId,
    ]
  );

  // Restore the current archived session from the header menu. Restore is a
  // lifecycle action only; every tab keeps its close state.
  const handleRestoreCurrentSession = useCallback(async () => {
    if (!activeSession) return;
    try {
      await restoreSession(activeSession.id);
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
  }, [activeSession, restoreSession, t]);

  // Confirmation state for permanently deleting the current archived session
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  // Rename dialog target for the mobile header more menu
  const [renameDialogTarget, setRenameDialogTarget] = useState<RenameSessionDialogTarget | null>(
    null
  );
  const openParentPicker = useOpenParentConversationPicker();

  // Share-as-image preview target: the selected tab's session plus the plain-text
  // conversation snapshot pulled from its chat surface when the menu item fires.
  const [shareImageTarget, setShareImageTarget] = useState<{
    runtime: WorkspaceRuntime;
    session: SessionMeta;
    messages: ConversationMessage[];
    agentName?: string;
  } | null>(null);

  const handleRequestDeleteCurrentSession = useCallback(() => {
    if (!activeSession || !canDeleteCurrentSession) return;
    setDeleteConfirmOpen(true);
  }, [activeSession, canDeleteCurrentSession]);

  const handleConfirmDeleteCurrentSession = useCallback(async () => {
    if (!activeSession) return;
    const sessionToDelete = activeSession.id;
    const pullRequestsToClear = activeSession.pullRequests ?? [];
    const wsId = currentWorkspaceId;
    setDeleteConfirmOpen(false);
    try {
      await deleteArchivedSession(sessionToDelete);
    } catch (error) {
      console.error('Failed to permanently delete session', error);
      toast.error(isSessionDeleteDeniedError(error) ? error.message : t('archive.deleteFailed'));
      return;
    }
    if (wsId) {
      await deletePrCacheEntriesForSession({
        workspaceId: wsId,
        prs: pullRequestsToClear.map((pr) => ({
          repository: getPullRequestRepoFullName(pr) ?? undefined,
          number: getPullRequestNumber(pr),
        })),
        defaultRepoFullName: repoFullName ?? undefined,
      });
    }
    handleBackToList();
  }, [activeSession, currentWorkspaceId, deleteArchivedSession, handleBackToList, repoFullName, t]);

  const handleCopyUrl = useCallback(
    async (
      successMessage?: string,
      failureMessage?: string,
      linkFormat: 'https' | 'deeplink' = 'https'
    ) => {
      try {
        if (!currentWorkspaceId || !workspaceSlug || !activeSessionTabId) {
          throw new Error('Session is not ready');
        }
        await copyTextToClipboard(
          linkFormat === 'deeplink'
            ? buildSessionLink({ sessionId: activeSessionTabId, workspaceId: currentWorkspaceId })
            : buildAppSessionUrl(workspaceSlug, activeSessionTabId)
        );
        captureSessionDetailEvent('session/share_link_copied');
        toast.success(successMessage ?? t('sessions.urlCopied', 'Session URL copied to clipboard'));
      } catch {
        captureSessionDetailEvent('session/share_link_copy_failed');
        toast.error(failureMessage ?? t('sessions.copyFailed', 'Unable to copy'));
      }
    },
    [captureSessionDetailEvent, t, currentWorkspaceId, activeSessionTabId, workspaceSlug]
  );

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
        await handleCopyUrl(
          t('sessions.sharing.sharedAndCopied', 'Shared with team and copied link'),
          t('sessions.sharing.sharedCopyFailed', "Shared with team, but couldn't copy the link")
        );
      },
      { failureTitle: t('sessions.sharing.shareFailed', "Couldn't share this conversation") }
    );
  }, [handleCopyUrl, pendingSessionShare, shareSessionWithTeam, showSessionSharing, t]);

  const handleCopyText = useCallback(
    (text: string, successMessage?: string) => {
      void copyTextToClipboard(text)
        .then(() => {
          if (successMessage) toast.success(successMessage);
        })
        .catch(() => toast.error(t('sessions.shareFailed', 'Unable to share link')));
    },
    [t]
  );

  // Branch info for mobile menu
  const mobileBranchInfo = useMemo(() => {
    const project = activeSession?.project;
    const isRemote = isManagedRemoteProject(project) || !!repoFullName;
    const baseBranch = activeSession?.baseBranch?.trim() || getProjectRefBranch(project) || '';
    const currentBranch = activeSession?.branchName?.trim() || '';
    const showBranchInfo = Boolean(
      (isRemote || project?.kind === 'local') && (baseBranch || currentBranch)
    );
    const localPath = resolvedLocalProjectMeta?.rootPath ?? '';
    return { showBranchInfo, baseBranch, currentBranch, localPath };
  }, [activeSession, repoFullName, resolvedLocalProjectMeta]);
  const activeSessionWorkspacePath = useMemo(() => {
    if (!activeSession) return null;
    return resolveSessionWorkspacePath({
      sessionId: activeSession.id,
      ownerSessionId: activeSession.parentSessionId,
      isWorktree: activeSession.isWorktree,
      dotlodyPath: machineDotlodyPath,
      project: activeSession.project,
      localProjectRootPath: resolvedLocalProjectMeta?.rootPath,
      repoFullName: resolveProjectGitHubRepo(activeSession.project) ?? activeSession.repoFullName,
      legacyWorkspacePath: sessionMachine?.workspacePaths?.[activeSession.id],
    });
  }, [activeSession, machineDotlodyPath, resolvedLocalProjectMeta?.rootPath, sessionMachine]);

  const handleCopyConversationHistory = useCallback(() => {
    requireWorkspaceFeature(
      { mode: runtime?.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
      'export'
    );
    if (activeDraftTab) {
      return;
    }
    const activeChatRef = chatRefsMap.current.get(activeTabSessionId);
    if (!activeChatRef || !('copyConversationHistory' in activeChatRef)) {
      captureSessionDetailEvent('session/history_copy_blocked', {
        reason: 'unavailable_tab',
        tab_session_id: activeTabSessionId,
      });
      toast.error(
        t(
          'sessions.copyConversationHistoryUnavailable',
          'Conversation history is unavailable for this tab'
        )
      );
      return;
    }
    void activeChatRef.copyConversationHistory();
  }, [runtime?.contentMode, activeDraftTab, activeTabSessionId, captureSessionDetailEvent, t]);

  const handleForkActiveTabAsText = useCallback(() => {
    const activeChatRef = chatRefsMap.current.get(activeTabSessionId);
    if (!activeChatRef || !('forkConversationAsText' in activeChatRef)) {
      toast.error(
        t(
          'sessions.copyConversationHistoryUnavailable',
          'Conversation history is unavailable for this tab'
        )
      );
      return;
    }
    void activeChatRef.forkConversationAsText();
  }, [activeTabSessionId, t]);

  const handleShareAsImage = useCallback(async () => {
    requireWorkspaceFeature(
      { mode: runtime?.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
      'export'
    );
    if (activeDraftTab || !runtime) {
      return;
    }
    const activeChatRef = chatRefsMap.current.get(activeTabSessionId);
    const shareData =
      activeChatRef && 'getShareImageData' in activeChatRef
        ? await activeChatRef.getShareImageData()
        : null;
    if (
      !activeTabSession ||
      !shareData ||
      shareData.messages.length === 0 ||
      !activeChatRef ||
      !('startShareImageSelection' in activeChatRef)
    ) {
      toast.error(t('sessions.shareImage.empty', 'No conversation to share'));
      return;
    }
    activeChatRef.startShareImageSelection(shareData.messages, (messages) => {
      setShareImageTarget({
        runtime: shareData.sourceRuntime,
        session: activeTabSession,
        messages,
        agentName: shareData.agentName,
      });
    });
  }, [runtime, activeDraftTab, activeTabSession, activeTabSessionId, t]);

  // The share is finished, so the whole flow ends: the preview closes and the
  // chat drops the selection behind it. Resolve the surface by the session the
  // card was built from rather than whatever tab is active now — the export is
  // async and the user may have moved on while the save dialog was up.
  const handleShareImageCompleted = useCallback(
    (action: 'copied' | 'saved') => {
      const targetSessionId = shareImageTarget?.session.id;
      setShareImageTarget(null);
      if (targetSessionId) {
        const chatRef = chatRefsMap.current.get(targetSessionId);
        if (chatRef && 'cancelShareImageSelection' in chatRef) chatRef.cancelShareImageSelection();
      }
      // A save announced itself through the native dialog or the browser's
      // download UI. A copy did not, and the preview that used to say so has
      // just closed, so this is the last place it can be said.
      if (action === 'copied') {
        toast.success(t('sessions.shareImage.copied', 'Image copied to clipboard'));
      }
    },
    [shareImageTarget, t]
  );

  const handleOpenSearch = useCallback(() => {
    if (activeDraftTab) {
      return;
    }
    const activeChatRef = chatRefsMap.current.get(activeTabSessionId);
    if (activeChatRef && 'openSearch' in activeChatRef) {
      activeChatRef.openSearch();
    }
  }, [activeDraftTab, activeTabSessionId]);

  useEffect(() => {
    if (activeSidebarTabKind === 'pr' && !activePrTab) {
      setActiveSidebarTab(null);
    }
  }, [activePrTab, activeSidebarTabKind]);

  const openedBrowserInstances = useMemo(
    () => openedPanelInstances.filter((item) => item.kind === 'browser'),
    [openedPanelInstances]
  );
  const openedDeviceInstances = useMemo(
    () =>
      openedPanelInstances.filter(
        (instance) => instance.kind === 'ios-simulator' || instance.kind === 'android-emulator'
      ),
    [openedPanelInstances]
  );
  const primaryIosSimulatorTabId = useMemo(
    () => openedDeviceInstances.find((instance) => instance.kind === 'ios-simulator')?.id ?? null,
    [openedDeviceInstances]
  );
  const primaryAndroidEmulatorTabId = useMemo(
    () =>
      openedDeviceInstances.find((instance) => instance.kind === 'android-emulator')?.id ?? null,
    [openedDeviceInstances]
  );
  const openDesktopBrowserSession =
    !isMobile && previewAllowed && activeBrowserSession && openedBrowserInstances.length > 0
      ? activeBrowserSession
      : null;
  if (openDesktopBrowserSession) {
    cachedBrowserInstanceIdsRef.current.set(
      openDesktopBrowserSession.id,
      openedBrowserInstances.map((item) => item.id)
    );
  }
  const browserCacheWorkspaceKey = runtime?.workspaceId ?? currentWorkspaceId ?? null;
  const browserCacheWorkspaceRef = useRef(browserCacheWorkspaceKey);

  useEffect(() => {
    if (browserCacheWorkspaceRef.current !== browserCacheWorkspaceKey) {
      browserCacheWorkspaceRef.current = browserCacheWorkspaceKey;
      setCachedBrowserSessions(
        openDesktopBrowserSession
          ? [{ session: openDesktopBrowserSession, parkedAt: null, lastActiveAt: Date.now() }]
          : []
      );
      return;
    }
    if (isMobile || !previewAllowed) {
      setCachedBrowserSessions((current) => (current.length === 0 ? current : []));
      return;
    }
    setCachedBrowserSessions((current) =>
      reconcileBackgroundBrowserSessions(current, openDesktopBrowserSession, {
        now: Date.now(),
        maxEntries: MAX_MANAGED_PREVIEW_FRAMES,
        ttlMs: MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS,
      })
    );
  }, [browserCacheWorkspaceKey, isMobile, openDesktopBrowserSession, previewAllowed]);

  useEffect(() => {
    const delay = nextBackgroundBrowserExpiryDelay(cachedBrowserSessions, {
      now: Date.now(),
      ttlMs: MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS,
    });
    if (delay === null) return undefined;
    const timer = setTimeout(() => {
      setCachedBrowserSessions((current) =>
        reconcileBackgroundBrowserSessions(current, openDesktopBrowserSession, {
          now: Date.now(),
          maxEntries: MAX_MANAGED_PREVIEW_FRAMES,
          ttlMs: MANAGED_PREVIEW_BACKGROUND_CACHE_TTL_MS,
        })
      );
    }, delay);
    return () => clearTimeout(timer);
  }, [cachedBrowserSessions, openDesktopBrowserSession]);

  // Must stay above the loading/not-found early returns: a Session that opens
  // before its metadata hydrates renders through them first, and a hook that
  // only runs afterwards changes the hook count and crashes the page.
  const renderedDesktopBrowserSessions = useMemo(() => {
    if (isMobile || !previewAllowed) return [];
    const byId = new Map<SessionId, SessionMeta>();
    if (browserCacheWorkspaceRef.current === browserCacheWorkspaceKey) {
      for (const entry of cachedBrowserSessions) {
        byId.set(entry.session.id, entry.session);
      }
    }
    if (openDesktopBrowserSession) {
      byId.set(openDesktopBrowserSession.id, openDesktopBrowserSession);
    }
    return [...byId.values()];
  }, [
    browserCacheWorkspaceKey,
    cachedBrowserSessions,
    isMobile,
    openDesktopBrowserSession,
    previewAllowed,
  ]);

  useEffect(() => {
    if (activeSidebarTabKind === 'browser' && activeDraftTab) {
      setActiveSidebarTab(null);
    }
  }, [activeDraftTab, activeSidebarTabKind]);

  // Wait for the machine's metadata before deciding it is not a Mac, so a
  // restored iOS Simulator selection survives the first render.
  useEffect(() => {
    if (
      activeSidebarTabKind === 'ios-simulator' &&
      (!activeBrowserSession || (iosSimulatorMachine && !activeIosSimulatorSession))
    ) {
      setActiveSidebarTab(null);
    }
  }, [activeBrowserSession, activeIosSimulatorSession, activeSidebarTabKind, iosSimulatorMachine]);

  // The ?browser=1 URL param is only meaningful for the mobile full-screen
  // drawer. On desktop the browser lives in the resizable sidebar (no URL
  // state), so strip the flag to keep the URL consistent and avoid a stale
  // "open" intent if the user resizes from mobile to desktop while the
  // drawer is open.
  useEffect(() => {
    if (!isMobile && urlBrowser) {
      replaceSessionUrlBrowser(false);
    }
  }, [isMobile, replaceSessionUrlBrowser, urlBrowser]);

  // Same rule for the iOS Simulator drill's `?simulator=1`.
  useEffect(() => {
    if (!isMobile && urlSimulator) {
      replaceSessionUrlSimulator(false);
    }
  }, [isMobile, replaceSessionUrlSimulator, urlSimulator]);

  /* Sync ?pr=<number> into the desktop sidebar. The mobile path reads
     `urlPrNumber` directly for its full-screen drawer.

     The restore is a RENDER-PHASE state adjustment ("adjusting state when a
     prop changes" — react.dev/learn/you-might-not-need-an-effect), not an
     effect: as a sibling effect it armed in the same commit as the clear below
     — the first where `latestPr` resolved — and the clear then read the
     restore's target state BEFORE it landed (sidebar still closed, persisted
     viewer tab still active), stripping a fresh `?pr` deep link. Adjusted
     during render, the restored sidebar state is COMMITTED before any effect
     can observe it, so the ordering race is unrepresentable — and the restore
     lands in the same commit as `sidebarRestoreSeq`, which the layout
     invariant requires anyway. Applied once per (session, PR number) via a
     STATE guard (an aborted concurrent render retries instead of consuming
     the restore); re-applying on every `latestPr` identity change would
     reopen a panel the user had closed. */
  if (!isMobile && urlPrNumber !== undefined) {
    const activeTabKey = activePrTab ? prTabKey(activePrTab) : null;
    if (
      activePrTab &&
      activeTabKey &&
      matchesPrTabUrl(activePrTab, urlPrNumber, urlPrRepo, urlPrBaseUrl) &&
      (restoredPrSidebar?.sessionId !== sessionId || restoredPrSidebar.tabKey !== activeTabKey)
    ) {
      setRestoredPrSidebar({
        sessionId,
        tabKey: activeTabKey,
      });
      setSidebarRestoreSeq((seq) => seq + 1);
      setIsSidebarOpen(true);
      setOpenedPanelInstances((current) =>
        current.some((item) => item.id === 'pr')
          ? current
          : [...current, createSidePanelInstance('pr')]
      );
      setSidePanelTabOrder((current) => (current.includes('pr') ? current : [...current, 'pr']));
      setActiveSidebarTab('pr');
      setActiveSideSessionId(null);
      setActiveViewerTabId(null);
    }
  } else if (restoredPrSidebar !== null) {
    setRestoredPrSidebar(null);
  }

  // The PR restore token is committed with the open panel and restore sequence.
  // Clear the transient Zen override before paint without writing Jotai during render.
  useLayoutEffect(() => {
    if (restoredPrSidebar !== null) setZenLayoutMode(false);
  }, [restoredPrSidebar, setZenLayoutMode]);

  // Once restored, a user switching away from the PR tab (or closing the
  // sidebar) clears `?pr` so the URL stays consistent. The URL write must be
  // an effect, but it can never observe pre-restore state: the render-phase
  // adjustment above commits the restored sidebar in the same render that
  // arms this effect.
  useEffect(() => {
    if (isMobile) return;
    if (urlPrNumber === undefined) return;
    if (!activePrTab || !matchesPrTabUrl(activePrTab, urlPrNumber, urlPrRepo, urlPrBaseUrl)) return;
    if (
      (!isSidebarOpen || activeSidebarTabKind !== 'pr' || activeViewerTabId !== null) &&
      !detachedPanels.detachedTabIds.has('pr')
    ) {
      replaceSessionUrlPr(undefined);
    }
  }, [
    activePrTab,
    activeSidebarTabKind,
    activeViewerTabId,
    detachedPanels.detachedTabIds,
    isMobile,
    isSidebarOpen,
    replaceSessionUrlPr,
    urlPrBaseUrl,
    urlPrNumber,
    urlPrRepo,
  ]);

  /* A child session's root URL redirects to its parent. Corrupted meta can
     hold a parentSessionId CYCLE (X↔P): following it unguarded redirects
     forever, remounting every chat surface per hop until React's nested
     update limit crashes the renderer (#185). A reverse hop of the redirect
     just taken is always such a cycle — a parent that is itself a child is
     invalid nesting — so it stays put (the parent-guard early return above
     renders null) instead of looping. */
  const lastParentRedirectRef = useRef<{ from: SessionId; to: SessionId } | null>(null);
  useEffect(() => {
    const parentSessionId = activeSession?.parentSessionId;
    if (!parentSessionId || parentSessionId === sessionId) {
      return;
    }
    const last = lastParentRedirectRef.current;
    if (last && last.from === parentSessionId && last.to === sessionId) {
      recordSessionRenderTrace(
        `parent-cycle s=${shortTraceId(sessionId)} parent=${shortTraceId(parentSessionId)}`
      );
      console.error('Session parentSessionId cycle detected; not following it', {
        sessionId,
        parentSessionId,
      });
      return;
    }
    lastParentRedirectRef.current = { from: sessionId, to: parentSessionId };
    recordSessionRenderTrace(
      `parent-redirect s=${shortTraceId(sessionId)} parent=${shortTraceId(parentSessionId)}`
    );
    redirectToParentSessionUrl(parentSessionId, sessionId);
  }, [activeSession?.parentSessionId, redirectToParentSessionUrl, sessionId]);

  /* Entry-scoped last-active-tab restoration lives in the session ROUTE's
     `beforeLoad` (one replace redirect before anything renders), not here:
     the route has this navigation's own params, so the workspace-slug
     staleness dance and the one-shot claim ref are gone with it. */

  /* Mobile keeps one active surface: a `?tab` change dismisses the file
     viewer, matching what explicit tab selection does. Ref-compared so the
     session-entry run cannot clobber viewer state the entry just restored. */
  const lastUrlTabSyncRef = useRef<{ sessionId: SessionId; parsed: ParsedSessionTabSearch }>({
    sessionId,
    parsed: parsedUrlTab,
  });
  useEffect(() => {
    const last = lastUrlTabSyncRef.current;
    lastUrlTabSyncRef.current = { sessionId, parsed: parsedUrlTab };
    if (last.sessionId !== sessionId || last.parsed === parsedUrlTab) {
      return;
    }
    if (isMobile) {
      setActiveViewerTabId(null);
    }
  }, [isMobile, parsedUrlTab, sessionId]);

  const resolveDiffFilePaths = useCallback(
    (turnId: string): string[] => diffFilePathsByTurn[turnId] ?? [],
    [diffFilePathsByTurn]
  );
  const resolveTurnFileDiffs = useCallback(
    (turnId: string) => fileDiffsByTurn[turnId] ?? [],
    [fileDiffsByTurn]
  );

  const upsertViewerTab = useCallback(
    (
      tab: ViewerTab,
      claimCloseTarget = () => semanticRouterRef.current?.activate('side-panel')
    ) => {
      setViewerTabs((prev) => {
        const idx = prev.findIndex((item) => item.id === tab.id);
        if (idx === -1) {
          return [...prev, tab];
        }
        const existing = prev[idx];
        if (!existing) {
          return prev;
        }
        if (areViewerTabsEquivalent(existing, tab)) {
          return prev;
        }
        const next = [...prev];
        next[idx] = tab;
        return next;
      });
      if (isMobile && tab.type === 'file') {
        setActiveViewerTabId(null);
        setMobileFileViewerTabId(tab.id);
        setMobileFileViewerOpen(true);
      } else if (isMobile) {
        setActiveViewerTabId((prevActiveId) => (prevActiveId === tab.id ? prevActiveId : tab.id));
      } else if (detachedPanels.detachedTabIds.has(tab.id)) {
        detachedPanels.focusDetachedTab(tab.id);
      } else {
        ensureSidePanelTabOrderIncludes(tab.id);
        selectSidePanelTab(tab.id);
        if ((tab.type === 'diff' || tab.type === 'file') && shouldExpandSidebarOnOpenRef.current) {
          requestSidebarMinWidth(CODE_DIFF_SIDEBAR_MIN_WIDTH_PX);
        }
        revealRightSidebar();
        claimCloseTarget();
      }
    },
    [
      detachedPanels,
      ensureSidePanelTabOrderIncludes,
      isMobile,
      requestSidebarMinWidth,
      revealRightSidebar,
      selectSidePanelTab,
    ]
  );

  const nextFocusRequestSeq = useCallback(() => {
    focusRequestSeqRef.current += 1;
    return focusRequestSeqRef.current;
  }, []);

  // Per-destination sequence guards (keyed by `'sidebar'` or detached `windowTabId`)
  // so slow file-link resolutions cancel stale clicks without cross-cancelling sibling windows.
  const fileLinkRequestSeqsRef = useRef(new Map<string, number>());
  const bumpFileLinkRequestSeq = useCallback((destinationKey: string): number => {
    const next = (fileLinkRequestSeqsRef.current.get(destinationKey) ?? 0) + 1;
    fileLinkRequestSeqsRef.current.set(destinationKey, next);
    return next;
  }, []);

  const clearDetachedDrillStack = useCallback(
    (tabId: string) => {
      bumpFileLinkRequestSeq(tabId);
      setDetachedDrillStacks((current) => {
        if (!(tabId in current)) return current;
        const next = { ...current };
        delete next[tabId];
        return next;
      });
    },
    [bumpFileLinkRequestSeq]
  );

  const pushDetachedDrillTab = useCallback((windowTabId: string, nextTab: ViewerTab) => {
    setFileProviderRequestedByInteraction(true);
    setDetachedDrillStacks((current) => {
      const stack = current[windowTabId] ?? [];
      const top = stack[stack.length - 1];
      if (top && top.id === nextTab.id) {
        return { ...current, [windowTabId]: [...stack.slice(0, -1), nextTab] };
      }
      return { ...current, [windowTabId]: [...stack, nextTab] };
    });
  }, []);

  const popDetachedDrillTab = useCallback((windowTabId: string) => {
    setDetachedDrillStacks((current) => {
      const stack = current[windowTabId];
      if (!stack || stack.length === 0) return current;
      if (stack.length === 1) {
        const next = { ...current };
        delete next[windowTabId];
        return next;
      }
      return { ...current, [windowTabId]: stack.slice(0, -1) };
    });
  }, []);

  const deliverViewerTab = useCallback(
    (destination: ViewerOpenDestination, tab: ViewerTab, claimCloseTarget?: () => void) => {
      if (destination.kind === 'detached') {
        pushDetachedDrillTab(destination.windowTabId, tab);
        return;
      }
      upsertViewerTab(tab, claimCloseTarget);
    },
    [pushDetachedDrillTab, upsertViewerTab]
  );

  const openTurnDiffWithDestination = useCallback(
    (destination: ViewerOpenDestination, turnId: string, filePath: string) => {
      setFileProviderRequestedByInteraction(true);
      const turnFilePaths = resolveDiffFilePaths(turnId);
      const filePaths = turnFilePaths.length > 0 ? turnFilePaths : [filePath];

      deliverViewerTab(destination, {
        id: `diff:${turnId}`,
        type: 'diff',
        turnId,
        filePaths,
        focusFilePath: filePath,
        focusComment: null,
        focusRequestSeq: nextFocusRequestSeq(),
        mode: 'conversation',
        label: t('sessions.diffTab'),
      });
      if (destination.kind === 'sidebar') {
        captureSessionDetailEvent('session/viewer_diff_opened', {
          source: 'conversation_file_diff',
          turn_id: turnId,
          file_count: filePaths.length,
          focus_file_extension: getFileExtension(filePath),
          surface: 'desktop',
        });
      }
    },
    [captureSessionDetailEvent, deliverViewerTab, nextFocusRequestSeq, resolveDiffFilePaths, t]
  );

  const handleOpenFileDiff = useCallback(
    (turnId: string, filePath: string) => {
      openTurnDiffWithDestination({ kind: 'sidebar' }, turnId, filePath);
    },
    [openTurnDiffWithDestination]
  );

  const handleOpenFileDiffMobile = useCallback(
    (turnId: string, filePath: string) => {
      setFileProviderRequestedByInteraction(true);
      const turnFilePaths = resolveDiffFilePaths(turnId);
      const filePaths = turnFilePaths.length > 0 ? turnFilePaths : [filePath];

      setMobileDiffState({
        turnId,
        filePaths,
        focusFilePath: filePath,
        focusComment: null,
        focusRequestSeq: nextFocusRequestSeq(),
        mode: 'conversation',
      });
      captureSessionDetailEvent('session/viewer_diff_opened', {
        source: 'conversation_file_diff',
        turn_id: turnId,
        file_count: filePaths.length,
        focus_file_extension: getFileExtension(filePath),
        surface: 'mobile_sheet',
      });
    },
    [captureSessionDetailEvent, nextFocusRequestSeq, resolveDiffFilePaths]
  );
  const handleNavigateToCommentMobile = useCallback(
    (reference: CommentReferencePayload) => {
      setFileProviderRequestedByInteraction(true);
      const mode = reference.mode ?? (reference.turnId ? 'conversation' : 'base');
      const turnId = mode === 'base' ? 'all-changes' : (reference.turnId ?? null);
      if (!turnId) return;
      const filePaths =
        mode === 'base'
          ? getSortedUniqueDiffFilePaths(changeFilePaths)
          : resolveDiffFilePaths(turnId);
      const resolvedFilePaths =
        mode === 'conversation' && filePaths.length === 0 ? [reference.path] : filePaths;

      setMobileDiffState({
        turnId,
        filePaths: resolvedFilePaths,
        focusFilePath: reference.path,
        focusComment: getDiffCommentFocusTargetFromReference(reference),
        focusRequestSeq: nextFocusRequestSeq(),
        mode,
      });
      captureSessionDetailEvent('session/viewer_diff_opened', {
        source: 'comment_reference',
        turn_id: turnId,
        mode,
        file_count: resolvedFilePaths.length,
        focus_file_extension: getFileExtension(reference.path),
        has_github_thread: Boolean(reference.githubThreadId),
        surface: 'mobile_sheet',
      });
    },
    [captureSessionDetailEvent, changeFilePaths, nextFocusRequestSeq, resolveDiffFilePaths]
  );

  const handleNavigateToComment = useCallback(
    (reference: CommentReferencePayload) => {
      setFileProviderRequestedByInteraction(true);
      const mode = reference.mode ?? (reference.turnId ? 'conversation' : 'base');
      const turnId = mode === 'base' ? 'all-changes' : (reference.turnId ?? null);
      if (!turnId) return;
      const filePaths =
        mode === 'base'
          ? getSortedUniqueDiffFilePaths(changeFilePaths)
          : resolveDiffFilePaths(turnId);
      const resolvedFilePaths =
        mode === 'conversation' && filePaths.length === 0 ? [reference.path] : filePaths;
      upsertViewerTab({
        id: mode === 'base' ? 'diff:all-changes' : `diff:${turnId}`,
        type: 'diff',
        turnId,
        filePaths: resolvedFilePaths,
        focusFilePath: reference.path,
        focusComment: getDiffCommentFocusTargetFromReference(reference),
        focusRequestSeq: nextFocusRequestSeq(),
        mode,
        label: mode === 'base' ? t('sessions.diffTabAllChanges') : t('sessions.diffTab'),
      });
      captureSessionDetailEvent('session/viewer_diff_opened', {
        source: 'comment_reference',
        turn_id: turnId,
        mode,
        file_count: resolvedFilePaths.length,
        focus_file_extension: getFileExtension(reference.path),
        has_github_thread: Boolean(reference.githubThreadId),
      });
    },
    [
      captureSessionDetailEvent,
      changeFilePaths,
      nextFocusRequestSeq,
      resolveDiffFilePaths,
      t,
      upsertViewerTab,
    ]
  );

  const handleCloseMobileDiff = useCallback(() => {
    setMobileDiffState(null);
  }, []);

  const handleSelectMobileChange = useCallback(
    (filePath: string, filePaths: string[]) => {
      const requestSeq = nextFocusRequestSeq();
      setMobileDiffState((current) =>
        current?.mode === 'base'
          ? {
              ...current,
              filePaths,
              focusFilePath: filePath,
              focusComment: null,
              focusRequestSeq: requestSeq,
              view: 'diff',
            }
          : current
      );
      captureSessionDetailEvent('session/viewer_diff_opened', {
        source: 'changes_sidebar',
        turn_id: 'all-changes',
        mode: 'base',
        file_count: filePaths.length,
        focus_file_extension: getFileExtension(filePath),
        surface: 'mobile_sheet',
      });
    },
    [captureSessionDetailEvent, nextFocusRequestSeq]
  );
  const handleBackToMobileChanges = useCallback(() => {
    setMobileDiffState((current) =>
      current?.mode === 'base' ? { ...current, view: 'files-with-diff' } : current
    );
  }, []);

  useEffect(() => {
    const nextViewerTabs = viewerTabs.map((tab) => {
      if (tab.type !== 'diff') {
        return tab;
      }

      if (tab.mode === 'base' || tab.turnId === 'all-changes') {
        const nextFilePaths = getSortedUniqueDiffFilePaths(changeFilePaths);
        if (areStringArraysEqual(tab.filePaths, nextFilePaths)) {
          return tab;
        }
        return {
          ...tab,
          filePaths: nextFilePaths,
        };
      }

      const nextFilePaths = diffFilePathsByTurn[tab.turnId] ?? [];
      if (nextFilePaths.length === 0) {
        return tab;
      }
      if (areStringArraysEqual(tab.filePaths, nextFilePaths)) {
        return tab;
      }

      return {
        ...tab,
        filePaths: nextFilePaths,
      };
    });

    const hasViewerTabUpdates = nextViewerTabs.some((tab, index) => tab !== viewerTabs[index]);
    if (hasViewerTabUpdates) {
      setViewerTabs(nextViewerTabs);
    }
  }, [changeFilePaths, diffFilePathsByTurn, viewerTabs]);

  useEffect(() => {
    if (!mobileDiffState) {
      return;
    }
    if (mobileDiffState.mode === 'base' || mobileDiffState.turnId === 'all-changes') {
      const nextFilePaths = getSortedUniqueDiffFilePaths(changeFilePaths);
      if (areStringArraysEqual(mobileDiffState.filePaths, nextFilePaths)) {
        return;
      }
      setMobileDiffState({
        ...mobileDiffState,
        filePaths: nextFilePaths,
      });
      return;
    }

    const nextFilePaths = diffFilePathsByTurn[mobileDiffState.turnId] ?? [];
    if (nextFilePaths.length === 0) {
      return;
    }
    if (areStringArraysEqual(mobileDiffState.filePaths, nextFilePaths)) {
      return;
    }

    setMobileDiffState({
      ...mobileDiffState,
      filePaths: nextFilePaths,
    });
  }, [changeFilePaths, diffFilePathsByTurn, mobileDiffState]);

  const openChangesDiffWithDestination = useCallback(
    (destination: ViewerOpenDestination, filePath: string, filePaths: string[]) => {
      setFileProviderRequestedByInteraction(true);
      const mergedFilePaths = getSortedUniqueDiffFilePaths(filePaths);
      deliverViewerTab(destination, {
        id: 'diff:all-changes',
        type: 'diff',
        turnId: 'all-changes',
        filePaths: mergedFilePaths,
        focusFilePath: filePath,
        focusComment: null,
        focusRequestSeq: nextFocusRequestSeq(),
        mode: 'base',
        label: t('sessions.diffTabAllChanges'),
      });
      if (destination.kind === 'sidebar') {
        captureSessionDetailEvent('session/viewer_diff_opened', {
          source: 'changes_sidebar',
          turn_id: 'all-changes',
          mode: 'base',
          file_count: mergedFilePaths.length,
          focus_file_extension: getFileExtension(filePath),
        });
      }
    },
    [captureSessionDetailEvent, deliverViewerTab, nextFocusRequestSeq, t]
  );

  const handleOpenChangesDiff = useCallback(
    (filePath: string, filePaths: string[]) => {
      openChangesDiffWithDestination({ kind: 'sidebar' }, filePath, filePaths);
    },
    [openChangesDiffWithDestination]
  );

  const handleOpenChangesDiffFromFile = useCallback(
    (filePath: string, filePaths: string[]) => {
      if (isMobile) {
        setMobileFileViewerOpen(false);
        setFileProviderRequestedByInteraction(true);
        setMobileDiffState({
          turnId: 'all-changes',
          filePaths: getSortedUniqueDiffFilePaths(filePaths),
          focusFilePath: filePath,
          focusComment: null,
          focusRequestSeq: nextFocusRequestSeq(),
          mode: 'base',
          view: 'diff',
        });
        return;
      }
      handleOpenChangesDiff(filePath, filePaths);
    },
    [handleOpenChangesDiff, isMobile, nextFocusRequestSeq]
  );

  const handleOpenAllChanges = useCallback(() => {
    setFileProviderRequestedByInteraction(true);
    const filePaths = getSortedUniqueDiffFilePaths(changeFilePaths);
    if (isMobile) {
      setMobileDiffState({
        turnId: 'all-changes',
        filePaths,
        focusFilePath: null,
        focusComment: null,
        focusRequestSeq: nextFocusRequestSeq(),
        mode: 'base',
        view: 'files',
      });
      captureSessionDetailEvent('session/sidebar_tab_selected', {
        source: 'info_bar_diff_stat',
        sidebar_tab: 'changes',
        change_file_count: filePaths.length,
        surface: 'mobile_sheet',
      });
    } else {
      activateSidebarTab('changes');
      captureSessionDetailEvent('session/sidebar_tab_selected', {
        source: 'info_bar_diff_stat',
        sidebar_tab: 'changes',
        change_file_count: filePaths.length,
      });
    }
  }, [
    activateSidebarTab,
    captureSessionDetailEvent,
    changeFilePaths,
    isMobile,
    nextFocusRequestSeq,
  ]);
  const stableOpenAllChanges = useStableCallback(() => handleOpenAllChanges());

  const handleOpenPrTab = useCallback(
    (args: SelectedPrTab) => {
      setSelectedPrTab({
        ...args,
        sessionId,
      });
      replaceSessionUrlPr(args.prNumber, args.repoFullName, {
        push: true,
        baseUrl: args.provider === 'gitlab' ? args.baseUrl : undefined,
      });
      if (!isMobile) {
        /* Expanding a collapsed sidebar restores the default/last panel size,
           and the empty state sits at whatever size it was left at — both are
           too narrow for PR content. Ask the layout for a real width (it
           checks the window can spare it); a panel already showing content
           keeps the user's chosen size. */
        const sidebarEmpty =
          activeSidebarTab === null && activeSideSessionId === null && activeViewerTabId === null;
        const { detached } = activateSidebarTab('pr');
        if (!detached && (!isSidebarOpen || sidebarEmpty)) {
          requestSidebarMinWidth(PR_SIDEBAR_MIN_WIDTH_PX);
        }
      }
      captureSessionDetailEvent('session/pr_tab_opened', {
        pr_number: args.prNumber,
        repo_full_name: args.repoFullName,
      });
    },
    [
      activateSidebarTab,
      activeSidebarTab,
      activeSideSessionId,
      activeViewerTabId,
      captureSessionDetailEvent,
      isMobile,
      isSidebarOpen,
      replaceSessionUrlPr,
      requestSidebarMinWidth,
      sessionId,
    ]
  );

  const handleClosePrTab = useCallback(() => {
    replaceSessionUrlPr(undefined);
    if (!activePrTab?.isAssociated) {
      setSelectedPrTab(null);
    }
  }, [activePrTab?.isAssociated, replaceSessionUrlPr]);

  const handleOpenBrowser = useCallback(
    (tabSessionId?: SessionId, navigateCandidate = isMobile) => {
      requireWorkspaceFeature(
        { mode: runtime?.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
        'remote-preview'
      );
      const browserSessionId = tabSessionId ?? activeBrowserSession?.id;
      if (tabSessionId) {
        navigateToSessionTab(tabSessionId, { push: true });
      }
      let targetBrowserTabId: string | null = null;
      if (isMobile) {
        replaceSessionUrlBrowser(true, { push: true });
      } else {
        targetBrowserTabId = activateSidebarTab('browser').tabId;
      }
      if (browserSessionId && navigateCandidate) {
        setBrowserUrlNavigationRequest((current) =>
          current &&
          current.sessionId === browserSessionId &&
          (targetBrowserTabId === null || current.tabId === targetBrowserTabId)
            ? null
            : current
        );
        setBrowserCandidateNavigationRequest({
          sessionId: browserSessionId,
          tabId: targetBrowserTabId,
          id: ++browserCandidateNavigationSequenceRef.current,
        });
      }
      captureSessionDetailEvent('session/browser_tab_opened', {
        tab_session_id: tabSessionId ?? activeTabSessionId,
      });
    },
    [
      runtime?.contentMode,
      activeBrowserSession?.id,
      activeTabSessionId,
      activateSidebarTab,
      captureSessionDetailEvent,
      isMobile,
      navigateToSessionTab,
      replaceSessionUrlBrowser,
    ]
  );

  const handleBrowserCandidateNavigationRequestHandled = useCallback((requestId: number) => {
    setBrowserCandidateNavigationRequest((current) => (current?.id === requestId ? null : current));
  }, []);

  // Stabilized so memoized detached Side Chat windows always read the current
  // `activeBrowserSession` and `activateSidebarTab` (including newly detached
  // Browser windows) without forcing full re-renders on unrelated tab switches.
  const handleOpenBrowserUrl = useStableCallback((url: string, sourceSession?: SessionMeta) => {
    requireWorkspaceFeature(
      { mode: runtime?.contentMode === 'e2ee' ? 'protected' : 'plaintext' },
      'remote-preview'
    );
    if (isMobile || !activeBrowserSession) return;
    const parsed = resolveBuiltInBrowserLinkTarget(url, {
      isElectron: isElectronRenderer(),
      canOpenManagedPreview: !sourceSession || sourceSession.id === activeBrowserSession.id,
    });
    if (!parsed) return;
    const dockedBrowsers = openedPanelInstancesRef.current.filter(
      (item) => item.kind === 'browser' && !detachedPanels.detachedTabIds.has(item.id)
    );
    const reusableDocked =
      dockedBrowsers.find((item) => item.id === activeSidebarTab) ?? dockedBrowsers[0];

    let targetTabId: string;
    if (reusableDocked) {
      targetTabId = activateSidebarTab(reusableDocked.id).tabId;
      setBrowserUrlNavigationRequest({
        sessionId: activeBrowserSession.id,
        tabId: targetTabId,
        id: ++browserUrlNavigationSequenceRef.current,
        url: parsed.logicalUrl,
        fromPage: true,
      });
    } else {
      const detachedTabId = detachedPanels.focusAndRequestBrowserUrlNavigation({
        subjectSessionId: activeBrowserSession.id,
        url: parsed.logicalUrl,
        fromPage: true,
      });
      if (detachedTabId) {
        targetTabId = detachedTabId;
      } else {
        targetTabId = activateSidebarTab('browser', { createNew: true }).tabId;
        setBrowserUrlNavigationRequest({
          sessionId: activeBrowserSession.id,
          tabId: targetTabId,
          id: ++browserUrlNavigationSequenceRef.current,
          url: parsed.logicalUrl,
          fromPage: true,
        });
      }
    }

    setBrowserCandidateNavigationRequest((current) =>
      current &&
      current.sessionId === activeBrowserSession.id &&
      (current.tabId === null || current.tabId === targetTabId)
        ? null
        : current
    );
    captureSessionDetailEvent('session/browser_tab_opened', {
      tab_session_id: sourceSession?.id ?? activeTabSessionId,
    });
  });

  const handleBrowserUrlNavigationRequestHandled = (requestId: number) => {
    setBrowserUrlNavigationRequest((current) => (current?.id === requestId ? null : current));
  };

  const handleCloseBrowserTab = useCallback(() => {
    replaceSessionUrlBrowser(false);
  }, [replaceSessionUrlBrowser]);

  const handleOpenIosSimulator = useCallback(() => {
    if (isMobile) {
      replaceSessionUrlSimulator(true, { push: true });
    } else {
      activateSidebarTab('ios-simulator');
    }
  }, [activateSidebarTab, isMobile, replaceSessionUrlSimulator]);

  const handleOpenAndroidEmulator = useCallback(() => {
    if (isMobile) {
      setAndroidEmulatorOpen(true);
    } else {
      activateSidebarTab('android-emulator');
    }
  }, [activateSidebarTab, isMobile]);

  const handleCloseIosSimulator = useCallback(() => {
    replaceSessionUrlSimulator(false);
  }, [replaceSessionUrlSimulator]);

  const fileLinkSessionKey = JSON.stringify([
    currentWorkspaceId,
    activeSessionMachineId,
    activeBrowserSession?.id,
    activeSessionWorkspacePath,
  ]);
  useEffect(
    () => () => {
      for (const [key, seq] of fileLinkRequestSeqsRef.current) {
        fileLinkRequestSeqsRef.current.set(key, seq + 1);
      }
    },
    [fileLinkSessionKey, runtime]
  );
  const openFileWithDestination = useStableCallback(
    (
      destination: ViewerOpenDestination,
      filePath: string,
      options: SessionDetailOpenFileOptions = {}
    ) => {
      const destinationKey = destination.kind === 'detached' ? destination.windowTabId : 'sidebar';
      const request = bumpFileLinkRequestSeq(destinationKey);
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
        const ownerWindow =
          destination.kind === 'detached'
            ? detachedPanels.sessionDetachedWindows.find(
                (entry) => entry.tabId === destination.windowTabId
              )?.popup
            : undefined;
        void writeTextToClipboard(filePath, ownerWindow).then((copied) => {
          if (request !== fileLinkRequestSeqsRef.current.get(destinationKey)) return;
          if (copied) toast.success(t('sessions.fileViewer.pathCopied', 'File path copied'));
          else toast.error(t('sessions.fileViewer.pathCopyFailed', 'Failed to copy file path'));
        });
        return;
      }
      const claimCloseTarget =
        destination.kind === 'sidebar'
          ? semanticRouterRef.current?.deferActivation('side-panel')
          : undefined;
      setFileProviderRequestedByInteraction(true);
      void (async () => {
        const openingPath = target.filePath;
        const resolution = await resolveSessionFileProviderOpenPath(
          activeSessionFileProvider,
          openingPath
        ).catch((): SessionFileProviderOpenPathResolution => ({
          path: openingPath,
          redirected: false,
        }));
        if (request !== fileLinkRequestSeqsRef.current.get(destinationKey)) return;
        const resolvedFilePath = resolution.path;

        const requestSeq = nextFocusRequestSeq();
        deliverViewerTab(
          destination,
          {
            id: getFileViewerTabId(resolvedFilePath, resolution.fileId),
            type: 'file',
            filePath: resolvedFilePath,
            ...(resolution.fileId === undefined ? {} : { fileId: resolution.fileId }),
            label: getBasename(resolvedFilePath),
            startLine: options.startLine ?? target.startLine,
            endLine: options.endLine ?? target.endLine,
            focusRequestSeq: requestSeq,
            ...(options.previewHtml ? { htmlPreviewRequestSeq: requestSeq } : {}),
          },
          claimCloseTarget ? () => claimCloseTarget() : undefined
        );
      })();
    }
  );
  const handleOpenFile = useStableCallback(
    (filePath: string, options: SessionDetailOpenFileOptions = {}) => {
      openFileWithDestination({ kind: 'sidebar' }, filePath, options);
    }
  );

  const handleOpenHtmlFile = useStableCallback((filePath: string) => {
    handleOpenFile(filePath, {
      pathKind: 'canonical',
      source: 'html_attachment',
      previewHtml: true,
    });
  });

  /** Desktop opens a message attachment as a side-panel tab; mobile keeps its Drawer. */
  const handleOpenFileAttachment = useStableCallback(
    (file: SessionFilePayload, chatSessionId: SessionId): boolean => {
      if (isMobile) return false;
      upsertViewerTab({
        id: `attachment:${file.storageSessionId ?? chatSessionId}:${file.fileId}`,
        type: 'attachment',
        file,
        sessionId: chatSessionId,
        label: file.fileName,
      });
      return true;
    }
  );

  /**
   * Every entry point whose path came from the file index. Kept stable so the
   * file tree's memoized rows do not re-render on each parent commit.
   */
  const handleOpenIndexedFile = useStableCallback((filePath: string) => {
    handleOpenFile(filePath, { pathKind: 'canonical' });
  });

  const handleOpenFileFromDiff = useStableCallback((filePath: string) => {
    if (isMobile) {
      handleCloseMobileDiff();
    }
    handleOpenFile(filePath, { pathKind: 'canonical', source: 'diff_header' });
  });

  const handleOpenFileDiffForChat = useStableCallback((turnId: string, filePath: string) => {
    setFileProviderRequestedByInteraction(true);
    handleOpenFileDiff(turnId, filePath);
  });

  const handleOpenFileDiffMobileForChat = useStableCallback((turnId: string, filePath: string) => {
    setFileProviderRequestedByInteraction(true);
    handleOpenFileDiffMobile(turnId, filePath);
  });

  useEffect(() => {
    if (!activeSessionFileProvider || viewerTabs.length === 0) {
      return undefined;
    }

    let cancelled = false;
    void (async () => {
      const resolutions = await Promise.all(
        viewerTabs.map(async (tab) => {
          if (tab.type !== 'file' || tab.ownerSessionId) {
            return { tab, next: tab };
          }

          if (tab.fileId) {
            const entry = await activeSessionFileProvider.getFile(tab.fileId).catch(() => null);
            return { tab, next: refreshPinnedProviderFileViewerTab(tab, entry) };
          }

          const resolution = await resolveSessionFileProviderOpenPath(
            activeSessionFileProvider,
            tab.filePath
          ).catch((): SessionFileProviderOpenPathResolution => ({
            path: tab.filePath,
            redirected: false,
          }));
          if (!resolution.redirected || resolution.path === tab.filePath) {
            return { tab, next: tab };
          }
          const next: ViewerTab = {
            ...tab,
            id: getFileViewerTabId(resolution.path, resolution.fileId ?? tab.fileId),
            filePath: resolution.path,
            ...(resolution.fileId === undefined ? {} : { fileId: resolution.fileId }),
            label: getBasename(resolution.path),
          };
          return { tab, next };
        })
      );

      if (cancelled) {
        return;
      }

      const changed = resolutions.some(({ tab, next }) => tab !== next);
      if (!changed) {
        return;
      }

      const nextIdByPreviousId = new Map(
        resolutions
          .filter(({ tab, next }) => tab.id !== next.id)
          .map(({ tab, next }) => [tab.id, next.id])
      );

      const nextTabByPreviousId = new Map(
        resolutions.map(({ tab, next }) => [tab.id, next] as const)
      );
      setViewerTabs((current) => {
        let didUpdate = false;
        const nextTabs = current.map((tab) => {
          const next = nextTabByPreviousId.get(tab.id);
          if (!next || areViewerTabsEquivalent(tab, next)) {
            return tab;
          }
          didUpdate = true;
          return next;
        });
        return didUpdate ? nextTabs : current;
      });
      setActiveViewerTabId((current) =>
        current == null ? current : (nextIdByPreviousId.get(current) ?? current)
      );
      if (nextIdByPreviousId.size > 0) {
        setSidePanelTabOrder((current) => {
          let next = current;
          for (const [fromId, toId] of nextIdByPreviousId) {
            next = renameSidePanelTabIdInOrder(next, fromId, toId);
          }
          return next;
        });
        setDynamicSidePanelLabels((current) => {
          let mutated = false;
          const next = { ...current };
          for (const [fromId, toId] of nextIdByPreviousId) {
            if (fromId in next) {
              next[toId] = next[fromId]!;
              delete next[fromId];
              mutated = true;
            }
          }
          return mutated ? next : current;
        });
        setDetachedDrillStacks((current) => {
          let mutated = false;
          const next: Record<string, ViewerTab[]> = {};
          for (const [windowTabId, stack] of Object.entries(current)) {
            const renamedKey = nextIdByPreviousId.get(windowTabId) ?? windowTabId;
            if (renamedKey !== windowTabId) mutated = true;
            const mappedStack = stack.map((item) => {
              const replacement = nextTabByPreviousId.get(item.id);
              if (!replacement || areViewerTabsEquivalent(item, replacement)) return item;
              mutated = true;
              return replacement;
            });
            next[renamedKey] = mappedStack;
          }
          return mutated ? next : current;
        });
        for (const [fromId, toId] of nextIdByPreviousId) {
          const updated = nextTabByPreviousId.get(fromId);
          detachedPanels.renameDetachedTabId(
            fromId,
            toId,
            updated?.type === 'file' ? updated : undefined
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeSessionFileProvider, viewerTabs]);

  const handleFileQuickOpenChange = useCallback((open: boolean) => {
    if (open) {
      setFileProviderRequestedByInteraction(true);
    }
    setIsFileQuickOpenOpen(open);
  }, []);

  useEffect(() => {
    if (!activeSession) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isPreviewFocusCaptured()) {
        return;
      }
      const isMod = event.metaKey || event.ctrlKey;
      if (!isMod || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'p') {
        return;
      }
      event.preventDefault();
      handleFileQuickOpenChange(true);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeSession, handleFileQuickOpenChange]);

  // Session tabs and viewer tabs are independent on desktop; mobile keeps one active surface.
  const handleSessionTabSelect = useCallback(
    (tabId: string) => {
      desktopTabFocusRegionRef.current = 'conversation';
      semanticRouterRef.current?.activate('conversation');
      // A user-driven switch PUSHES so tabs participate in history back.
      navigateToSessionTab(tabId, { push: true });
      if (isMobile) {
        setActiveViewerTabId(null);
      }
      captureThrottledTabSelected({
        ...sessionDetailAnalyticsProperties,
        tab_id: tabId,
        tab_kind: isDraftSessionTabId(tabId) ? 'draft' : tabId === sessionId ? 'parent' : 'child',
      });
    },
    [
      captureThrottledTabSelected,
      isMobile,
      navigateToSessionTab,
      sessionDetailAnalyticsProperties,
      sessionId,
    ]
  );

  const sidePanelTabIdsRef = useRef<string[]>([]);
  const forkController = useSessionForkController({
    rootSessionId: sessionId,
    hasRealRootMeta: session !== undefined && session !== null,
    realChildAndSideSessionIds,
    runtime,
    userId: user?.id,
    workspaceSlug,
    canForkSession,
    onActivateTab: (targetId) => {
      setTabOrderState((current) => appendTabOrderId(current, sessionGroupIds, targetId));
      handleSessionTabSelect(targetId);
    },
    onActivateSidePanel: (targetId) => {
      selectSidePanelTab(getSideSessionPanelTabId(targetId));
      revealRightSidebar();
    },
    onDismissTab: (sourceSessionId, targetId) => {
      setTabOrderState((current) => current.filter((id) => id !== targetId));
      if (activeTabSessionId === targetId) {
        handleSessionTabSelect(sourceSessionId || sessionId);
      }
    },
    onDismissSidePanel: (targetId) => {
      const { fallbackTabId, sidebarOpen } = getSidePanelTabStateAfterClose(
        sidePanelTabIdsRef.current,
        getSideSessionPanelTabId(targetId)
      );
      if (!sidebarOpen) {
        setIsSidebarOpen(false);
      }
      if (activeSideSessionId === targetId) {
        selectSidePanelTab(fallbackTabId);
      }
    },
    onNavigateToSession: (targetId) => {
      if (!workspaceSlug) return;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: targetId },
        search: { tab: undefined },
      });
    },
    onForkSucceeded: ({ source, placement, partial }) => {
      capturePostHogEvent(postHog, 'session/fork_succeeded', {
        workspace_id: currentWorkspaceId ?? null,
        source_session_id: source.id,
        source_is_child: Boolean(source.parentSessionId),
        destination: placement,
        partial,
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

  // Single fork entry point for every launcher: the header/footer action forks
  // into a top tab (or standalone session/worktree), the side-panel launcher forks into a right-hand panel.
  const forkActiveConversation = useCallback(
    (placement: 'tab' | 'side-panel' | 'new-session' | 'worktree' = 'tab') => {
      if (
        !canForkActiveTab ||
        !activeTabSession ||
        forkController.getForkingTurnId(activeTabSession.id)
      ) {
        return;
      }
      const activeChatRef = chatRefsMap.current.get(activeTabSessionId);
      const turnId =
        activeChatRef && 'getLastAssistantTurnId' in activeChatRef
          ? activeChatRef.getLastAssistantTurnId()
          : null;
      if (!turnId) {
        toast.error(t('sessions.forkNoAssistant', 'No assistant response is available to fork'));
        return;
      }
      void forkController.startFork(activeTabSession, turnId, placement);
    },
    [
      activeTabSession,
      activeTabSessionId,
      canForkActiveTab,
      forkController.getForkingTurnId,
      forkController.startFork,
      t,
    ]
  );
  const handleForkCurrentSession = useCallback(
    (destination?: SessionForkDestination) => {
      forkActiveConversation(
        destination === 'new-worktree'
          ? 'worktree'
          : destination === 'new-session'
            ? 'new-session'
            : 'tab'
      );
    },
    [forkActiveConversation]
  );
  const isCreatingSideSession = forkController.hasOptimisticSidePanelFork;
  const handleCreateSideSession = useCallback(
    () => forkActiveConversation('side-panel'),
    [forkActiveConversation]
  );

  const handleNavigateSession = useCallback(
    (target: SessionNavigationTarget) => {
      const currentTabNavigation = resolveCurrentWorkspaceTabNavigation(
        target,
        sessionId,
        allOrderedSessionTabIdSet,
        closedConversationIds
      );
      if (currentTabNavigation) {
        if (currentTabNavigation.shouldReopen) {
          void handleTabRestore(currentTabNavigation.tabSessionId);
        } else {
          handleSessionTabSelect(currentTabNavigation.tabSessionId);
        }
        return;
      }

      const location = getSessionNavigationLocation(target);
      if (!workspaceSlug) return;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: location.sessionId },
        search: { tab: location.tab },
      });
    },
    [
      allOrderedSessionTabIdSet,
      closedConversationIds,
      handleSessionTabSelect,
      handleTabRestore,
      router,
      sessionId,
      workspaceSlug,
    ]
  );

  useEffect(() => {
    if (
      !pendingSessionLink ||
      !docMetaCacheReady ||
      pendingSessionLink.workspaceId !== currentWorkspaceId
    )
      return;
    // A direct child URL first resolves its parent; let that existing redirect finish.
    if (!activeSession || activeSession.parentSessionId) return;
    const exactId = pendingSessionLink.tabSessionId ?? pendingSessionLink.sessionId;
    const sideTarget = workspaceSideSessions.find((item) => item.id === exactId);
    const isRootTarget = pendingSessionLink.sessionId === sessionId;
    const isChildTarget =
      !pendingSessionLink.tabSessionId &&
      (allOrderedSessionTabIdSet.has(pendingSessionLink.sessionId) || sideTarget !== undefined);
    if (!isRootTarget && !isChildTarget) return;
    if (sideTarget) {
      clearPendingSessionLink(null);
      if (isSessionTabClosed(sideTarget, isWorkspaceArchived)) {
        void setSessionTabClosed(sideTarget.id, false);
      }
      selectSidePanelTab(getSideSessionPanelTabId(sideTarget.id));
      revealRightSidebar();
      return;
    }
    const archivedTarget = closedConversations.find((item) => item.id === exactId);
    if (archivedTarget && isArchivedOutsideWorkspace(archivedTarget, isWorkspaceArchived)) {
      clearPendingSessionLink(null);
      toast.error(t('deepLink.archived', 'Restore this archived conversation before opening it.'));
      return;
    }
    if (!allOrderedSessionTabIdSet.has(exactId) && exactId !== sessionId) {
      // A ready catalog is a snapshot, not proof that this child has synced yet.
      // Keep waiting; the root request owner reports and clears a bounded timeout.
      return;
    }
    clearPendingSessionLink(null);
    handleNavigateSession({ sessionId, tabSessionId: exactId as SessionId });
  }, [
    pendingSessionLink,
    docMetaCacheReady,
    currentWorkspaceId,
    activeSession,
    sessionId,
    allOrderedSessionTabIdSet,
    clearPendingSessionLink,
    handleNavigateSession,
    workspaceSideSessions,
    selectSidePanelTab,
    revealRightSidebar,
    closedConversations,
    isWorkspaceArchived,
    t,
  ]);

  // When a viewer tab is selected, activate the viewer surface for the current session.
  const handleViewerTabSelect = useCallback(
    (tabId: string) => {
      if (isMobile) {
        setActiveViewerTabId(tabId);
      } else {
        selectSidePanelTab(tabId);
        revealRightSidebar();
        semanticRouterRef.current?.activate('side-panel');
      }
      captureSessionDetailEvent('session/viewer_tab_selected', {
        viewer_tab_type: getViewerTabAnalyticsType(tabId),
      });
    },
    [captureSessionDetailEvent, isMobile, revealRightSidebar, selectSidePanelTab]
  );

  const handleSidebarTabSelect = useCallback(
    (tabId: string, options?: { createNew?: boolean }) => {
      if (!isMobile) {
        desktopTabFocusRegionRef.current = 'side-panel';
      }
      const { tabId: activatedId } = activateSidebarTab(tabId, options);
      const kind = parseSidePanelKindFromId(activatedId);
      if (kind === 'pr' && activePrTab) {
        replaceSessionUrlPr(activePrTab.prNumber, activePrTab.repoFullName, {
          push: true,
          baseUrl: activePrTab.provider === 'gitlab' ? activePrTab.baseUrl : undefined,
        });
      }
      captureSessionDetailEvent('session/sidebar_tab_selected', {
        sidebar_tab: kind ?? activatedId,
        change_file_count: changeEntries.length,
      });
    },
    [
      activateSidebarTab,
      activePrTab,
      captureSessionDetailEvent,
      changeEntries.length,
      isMobile,
      replaceSessionUrlPr,
    ]
  );

  const hasSubConversations = useHasSubConversations(isMobile ? null : sessionId);
  // Keep an open panel closeable when its last conversation is archived.
  const showSubConversations =
    hasSubConversations ||
    openedPanelInstances.some((instance) => instance.kind === 'sub-conversations');

  // Fixed panels are persistable side-panel tabs; Side Chat is an action that
  // creates a new durable session instead, so the two lists stay separate and
  // only merge for display.
  const sidePanelFixedOptions = useMemo<
    Extract<SessionSidePanelOption, { id: PersistablePanelInstanceKind }>[]
  >(() => {
    const options: Extract<SessionSidePanelOption, { id: PersistablePanelInstanceKind }>[] = [
      {
        id: 'files',
        label: t('sessions.detailTabs.files', 'Files'),
        kind: 'files',
      },
      {
        id: 'changes',
        label: t('sessions.detailTabs.allChanges', 'All Changes'),
        kind: 'changes',
      },
    ];
    if (showSubConversations) {
      options.unshift({
        id: 'sub-conversations',
        label: t('sessions.detailTabs.subConversations', 'Sub-conversations'),
        kind: 'sub-conversations',
      });
    }
    if (activeBrowserSession) {
      options.push({
        id: 'browser',
        label: t('sessions.detailTabs.browser', 'Browser'),
        kind: 'browser',
      });
    }
    if (activeIosSimulatorSession) {
      options.push({
        id: 'ios-simulator',
        label: t('sessions.detailTabs.iosSimulator', 'iOS Simulator'),
        kind: 'ios-simulator',
      });
    }
    if (activeAndroidEmulatorSession) {
      options.push({
        id: 'android-emulator',
        label: t('sessions.detailTabs.androidEmulator', 'Android Emulator'),
        kind: 'android-emulator',
      });
    }
    if (activePrTab) {
      options.push({
        id: 'pr',
        label:
          activePrTab.provider === 'gitlab'
            ? t('sessions.detailTabs.mr', 'MR')
            : t('sessions.detailTabs.pr', 'PR'),
        kind: 'pr',
      });
    }
    return options;
  }, [
    activeBrowserSession,
    activeIosSimulatorSession,
    activeAndroidEmulatorSession,
    activePrTab,
    showSubConversations,
    t,
  ]);
  const sideChatOption = useMemo<SessionSidePanelOption | null>(() => {
    const launcherState = getSideChatLauncherState({
      providerSupportsFork: canForkActiveTab,
      machineOffline: activeTabSessionMachineOnlineStatus === 'offline',
    });
    if (launcherState === 'hidden') return null;
    return {
      id: 'side-session',
      label: t('sessions.detailTabs.sideSession', 'Side Chat'),
      kind: 'session',
      pending: isCreatingSideSession,
      disabled: launcherState === 'disabled' || isCreatingSideSession,
    };
  }, [activeTabSessionMachineOnlineStatus, canForkActiveTab, isCreatingSideSession, t]);
  const sidePanelOptions = useMemo<SessionSidePanelOption[]>(
    () => (sideChatOption ? [sideChatOption, ...sidePanelFixedOptions] : sidePanelFixedOptions),
    [sideChatOption, sidePanelFixedOptions]
  );

  const handleSidePanelOptionOpen = useCallback(
    (panelId: SessionSidePanelOption['id']) => {
      if (panelId === 'side-session') {
        handleCreateSideSession();
        return;
      }
      handleSidebarTabSelect(panelId, {
        createNew: isMultiInstanceSidePanelKind(panelId),
      });
    },
    [handleCreateSideSession, handleSidebarTabSelect]
  );

  const visibleOpenedPanelInstances = useMemo(() => {
    const availableKinds = new Set(sidePanelFixedOptions.map((option) => option.id));
    return openedPanelInstances.filter((instance) => availableKinds.has(instance.kind));
  }, [openedPanelInstances, sidePanelFixedOptions]);

  // Shared viewer metadata powers the mobile switcher and desktop side-panel tabs.
  const viewerTabItems: ViewerTabItem[] = useMemo(
    () =>
      viewerTabs.map((tab) => ({
        id: tab.id,
        // An attachment tab reads as a file tab: same glyph by name, same strip slot.
        type: tab.type === 'diff' ? 'diff' : 'file',
        label: tab.label,
        filePath:
          tab.type === 'file'
            ? tab.filePath
            : tab.type === 'attachment'
              ? tab.file.fileName
              : undefined,
        dirty: tab.type === 'file' ? viewerTabSaveStates[tab.id]?.dirty === true : false,
        saving: tab.type === 'file' ? viewerTabSaveStates[tab.id]?.saving === true : false,
        conflict:
          tab.type === 'file'
            ? viewerTabSaveStates[tab.id]?.conflict === true ||
              viewerTabSaveStates[tab.id]?.error === true
            : false,
      })),
    [viewerTabSaveStates, viewerTabs]
  );

  // Full catalog of currently open tabs (docked + detached) so labels, icons,
  // and metadata stay consistent across the strip and detached floating windows.
  const allSidePanelTabs = useMemo<SessionSidePanelTabItem[]>(() => {
    const optionByKind = new Map(sidePanelFixedOptions.map((option) => [option.id, option]));
    const countByKind = new Map<PersistablePanelInstanceKind, number>();
    for (const instance of visibleOpenedPanelInstances) {
      countByKind.set(instance.kind, (countByKind.get(instance.kind) ?? 0) + 1);
    }
    const indexByKind = new Map<PersistablePanelInstanceKind, number>();
    const instanceTabs = visibleOpenedPanelInstances.flatMap((instance) => {
      const option = optionByKind.get(instance.kind);
      if (!option) return [];
      const nextIndex = (indexByKind.get(instance.kind) ?? 0) + 1;
      indexByKind.set(instance.kind, nextIndex);
      const dynamicLabel = dynamicSidePanelLabels[instance.id];
      const baseLabel =
        dynamicLabel ??
        ((countByKind.get(instance.kind) ?? 0) > 1 ? `${option.label} ${nextIndex}` : option.label);
      return [
        {
          id: instance.id,
          label: baseLabel,
          kind: instance.kind,
          closeable: true,
        } satisfies SessionSidePanelTabItem,
      ];
    });
    const combined: SessionSidePanelTabItem[] = [
      ...instanceTabs,
      ...visibleSideSessions.map((sideSession): SessionSidePanelTabItem => ({
        id: getSideSessionPanelTabId(sideSession.id),
        label: sideSession.title?.trim() || t('sessions.detailTabs.sideSession', 'Side Chat'),
        kind: 'session',
        closeable: !isWorkspaceArchived,
        pending: closingSideSessionIds.has(sideSession.id),
      })),
      ...viewerTabItems.map((tab): SessionSidePanelTabItem => ({
        ...tab,
        kind: tab.type === 'url' ? 'browser' : tab.type,
        closeable: true,
      })),
    ];
    return orderSidePanelTabs(combined, sidePanelTabOrder);
  }, [
    closingSideSessionIds,
    dynamicSidePanelLabels,
    isWorkspaceArchived,
    sidePanelFixedOptions,
    sidePanelTabOrder,
    t,
    viewerTabItems,
    visibleOpenedPanelInstances,
    visibleSideSessions,
  ]);
  const allSidePanelTabById = useMemo(
    () => new Map(allSidePanelTabs.map((tab) => [tab.id, tab])),
    [allSidePanelTabs]
  );

  // The rendered docked side-panel tab strip in the user's unified custom order
  // (detached floating tabs leave the strip until docked back). Every close
  // handler picks its fallback neighbour from `sidePanelTabIds`.
  const sidePanelTabs = useMemo<SessionSidePanelTabItem[]>(
    () => allSidePanelTabs.filter((tab) => !detachedPanels.detachedTabIds.has(tab.id)),
    [allSidePanelTabs, detachedPanels.detachedTabIds]
  );
  const sidePanelTabIds = useMemo(() => sidePanelTabs.map((tab) => tab.id), [sidePanelTabs]);
  sidePanelTabIdsRef.current = sidePanelTabIds;
  const dockedOpenedPanelInstanceIds = useMemo(
    () =>
      visibleOpenedPanelInstances
        .filter((instance) => !detachedPanels.detachedTabIds.has(instance.id))
        .map((instance) => instance.id),
    [detachedPanels.detachedTabIds, visibleOpenedPanelInstances]
  );
  const effectiveSidePanelSplit = useMemo(
    () => getEffectiveSidePanelTabSplit(sidePanelSplit, dockedOpenedPanelInstanceIds),
    [dockedOpenedPanelInstanceIds, sidePanelSplit]
  );
  const commitDockedTabOrder = useCallback(
    (nextDockedOrder: readonly string[]) => {
      setSidePanelTabOrder((current) =>
        reconcileSidePanelTabOrder(nextDockedOrder, current, detachedPanels.detachedTabIds)
      );
    },
    [detachedPanels.detachedTabIds]
  );
  const handleSidePanelTabReorder = useCallback(
    (draggedTabId: string, targetSlotIndex: number) => {
      commitDockedTabOrder(
        reorderSidePanelTabIds({
          tabIds: sidePanelTabIds,
          draggedTabId,
          targetSlotIndex,
          split: effectiveSidePanelSplit,
        })
      );
    },
    [commitDockedTabOrder, effectiveSidePanelSplit, sidePanelTabIds]
  );
  const handleSidePanelTabsSplit = useCallback(
    (split: SidePanelTabSplit, draggedTabId: string) => {
      // A swap keeps each screen's width; a new pair starts even.
      const swapped =
        effectiveSidePanelSplit?.[0] === split[1] && effectiveSidePanelSplit[1] === split[0];
      setSidePanelSplitRatio((ratio) => (swapped ? 1 - ratio : SIDE_PANEL_SPLIT_RATIO_DEFAULT));
      setSidePanelSplit(split);
      setSidePanelTabOrder((current) => {
        const reconciled = reconcileSidePanelTabOrder(
          current,
          sidePanelTabIds,
          detachedPanels.detachedTabIds
        );
        return alignSplitPairInTabOrder(reconciled, split);
      });
      handleSidebarTabSelect(draggedTabId);
      requestSidebarMinWidth(DEVICE_SPLIT_SIDEBAR_MIN_WIDTH_PX);
    },
    [
      detachedPanels.detachedTabIds,
      effectiveSidePanelSplit,
      handleSidebarTabSelect,
      requestSidebarMinWidth,
      sidePanelTabIds,
    ]
  );
  const handleSidePanelTabUnsplit = useCallback(
    (tabId: string, targetSlotIndex?: number) => {
      if (targetSlotIndex !== undefined) {
        commitDockedTabOrder(
          reorderSidePanelTabIds({
            tabIds: sidePanelTabIds,
            draggedTabId: tabId,
            targetSlotIndex,
            split: effectiveSidePanelSplit,
            unsplit: true,
          })
        );
      }
      setSidePanelSplit(null);
      handleSidebarTabSelect(tabId);
    },
    [commitDockedTabOrder, effectiveSidePanelSplit, handleSidebarTabSelect, sidePanelTabIds]
  );

  const confirmCloseDirtyViewerTab = useCallback(
    (tabId: string, label: string): boolean => {
      if (!viewerTabSaveStates[tabId]?.dirty || typeof window === 'undefined') return true;
      return window.confirm(
        t(
          'sessions.fileViewer.closeDirtyConfirm',
          'Close {{fileName}} without saving your changes?',
          { fileName: label }
        )
      );
    },
    [t, viewerTabSaveStates]
  );

  const teardownClosedSidePanelTabs = useCallback(
    (
      closingIds: ReadonlySet<string>,
      options: { readonly alreadyReleasedDetachedResources?: boolean } = {}
    ) => {
      if (closingIds.size === 0) return;
      for (const id of closingIds) {
        const wasWorkspaceDetached = workspaceDetachedTabIds.has(id);
        if (!options.alreadyReleasedDetachedResources && detachedPanels.detachedTabIds.has(id)) {
          detachedPanels.closeDetachedTab(id);
        }
        clearDetachedDrillStack(id);
        setDynamicSidePanelLabel(id, null);
        // Workspace-detached browsers are destroyed by `workspaceDetachedPanelsStore`
        // using the record's `subjectSessionId`; only destroy docked ones here.
        if (
          !options.alreadyReleasedDetachedResources &&
          !wasWorkspaceDetached &&
          parseSidePanelKindFromId(id) === 'browser' &&
          activeBrowserSession
        ) {
          void getPublicBrowserBridge()
            ?.destroy(toPublicBrowserId(activeBrowserSession.id, id))
            .catch(() => {});
        }
      }
      if (!options.alreadyReleasedDetachedResources && activeSession) {
        for (const tab of viewerTabs) {
          if (tab.type === 'file' && closingIds.has(tab.id)) {
            clearFileViewerScrollTop(activeSession.id, tab.filePath);
            clearFileViewerUnsavedDraft(activeSession.id, tab.filePath);
          }
        }
      }
      if (closingIds.has('pr')) {
        replaceSessionUrlPr(undefined);
        if (!activePrTab?.isAssociated) setSelectedPrTab(null);
      }
      const nextInstances = openedPanelInstancesRef.current.filter(
        (candidate) => !closingIds.has(candidate.id)
      );
      if (nextInstances.length !== openedPanelInstancesRef.current.length) {
        openedPanelInstancesRef.current = nextInstances;
        setOpenedPanelInstances(nextInstances);
      }
      if (activeBrowserSession && !nextInstances.some((item) => item.kind === 'browser')) {
        cachedBrowserInstanceIdsRef.current.delete(activeBrowserSession.id);
        setCachedBrowserSessions((current) =>
          removeBackgroundBrowserSession(current, activeBrowserSession.id)
        );
      }
      setBrowserCandidateNavigationRequest((current) =>
        current?.tabId && closingIds.has(current.tabId) ? null : current
      );
      setBrowserUrlNavigationRequest((current) =>
        current && closingIds.has(current.tabId) ? null : current
      );
      setSidePanelSplit((current) =>
        current && (closingIds.has(current[0]) || closingIds.has(current[1])) ? null : current
      );
      setSidePanelTabOrder((current) => current.filter((id) => !closingIds.has(id)));
      setViewerTabs((current) => current.filter((tab) => !closingIds.has(tab.id)));
      setViewerTabSaveStates((prev) => {
        const next = { ...prev };
        let mutated = false;
        for (const id of closingIds) {
          if (Object.prototype.hasOwnProperty.call(next, id)) {
            delete next[id];
            mutated = true;
          }
        }
        return mutated ? next : prev;
      });
      setTabOrderState((prev) => prev.filter((id) => !closingIds.has(id)));
      if (mobileFileViewerTabId && closingIds.has(mobileFileViewerTabId)) {
        setMobileFileViewerOpen(false);
        setMobileFileViewerTabId(null);
      }
    },
    [
      activeBrowserSession,
      activePrTab?.isAssociated,
      activeSession,
      clearDetachedDrillStack,
      detachedPanels,
      mobileFileViewerTabId,
      replaceSessionUrlPr,
      setDynamicSidePanelLabel,
      viewerTabs,
      workspaceDetachedTabIds,
    ]
  );

  const handleCloseSidebarTab = useCallback(
    (tabId: string) => {
      if (sidePanelTabIds.includes(tabId)) {
        const { fallbackTabId, sidebarOpen } = getSidePanelTabStateAfterClose(
          sidePanelTabIds,
          tabId
        );
        const fallbackSidebarTabId = getSidePanelTabCloseFallback(
          dockedOpenedPanelInstanceIds,
          tabId
        );
        if (!sidebarOpen) {
          setIsSidebarOpen(false);
        }
        if (activeSidebarTab === tabId) {
          if (activeViewerTabId === null) {
            selectSidePanelTab(fallbackTabId);
          } else {
            setActiveSidebarTab(fallbackSidebarTabId as SidePanelInstance['id'] | null);
          }
        }
      }
      teardownClosedSidePanelTabs(new Set([tabId]));
    },
    [
      activeSidebarTab,
      activeViewerTabId,
      dockedOpenedPanelInstanceIds,
      selectSidePanelTab,
      sidePanelTabIds,
      teardownClosedSidePanelTabs,
    ]
  );

  const handleViewerTabSaveStateChange = useCallback(
    (tabId: string, state: SessionFileSaveViewState) => {
      setViewerTabSaveStates((prev) => {
        const previous = prev[tabId] ?? EMPTY_VIEWER_TAB_SAVE_STATE;
        const next: ViewerTabSaveState = {
          ...previous,
          dirty: state.dirty,
          canSave: state.canSave,
          saving: state.saving,
          conflict: state.conflict,
          error: state.error,
        };
        if (
          previous.dirty === next.dirty &&
          previous.canSave === next.canSave &&
          previous.saving === next.saving &&
          previous.conflict === next.conflict &&
          previous.error === next.error
        ) {
          return prev;
        }
        return { ...prev, [tabId]: next };
      });
    },
    []
  );

  const handleToggleSidebar = useCallback(() => {
    const next = getZenAwarePanelToggleState({
      zenMode: isZenLayoutMode,
      panelOpen: isSidebarOpen,
    });
    captureSessionDetailEvent(
      next.panelOpen ? 'session/sidebar_opened' : 'session/sidebar_closed',
      {
        default_tab: activeSidebarTab,
        change_file_count: changeEntries.length,
      }
    );
    setZenLayoutMode(next.zenMode);
    setIsSidebarOpen(next.panelOpen);
  }, [
    activeSidebarTab,
    captureSessionDetailEvent,
    changeEntries.length,
    isSidebarOpen,
    isZenLayoutMode,
    setZenLayoutMode,
  ]);

  const handleCloseViewerTab = useCallback(
    (tabId: string) => {
      const tabLabel = viewerTabs.find((tab) => tab.id === tabId)?.label ?? tabId;
      if (!confirmCloseDirtyViewerTab(tabId, tabLabel)) return;
      const existingIndex = viewerTabs.findIndex((tab) => tab.id === tabId);
      if (existingIndex >= 0) {
        const { sidebarOpen } = getSidePanelTabStateAfterClose(sidePanelTabIds, tabId);
        if (!sidebarOpen) {
          setIsSidebarOpen(false);
        }
      }
      if (activeViewerTabId === tabId) {
        selectSidePanelTab(getSidePanelTabCloseFallback(sidePanelTabIds, tabId));
      }
      teardownClosedSidePanelTabs(new Set([tabId]));
    },
    [
      activeViewerTabId,
      confirmCloseDirtyViewerTab,
      selectSidePanelTab,
      sidePanelTabIds,
      teardownClosedSidePanelTabs,
      viewerTabs,
    ]
  );

  // Fixed side-panel tabs remain selectable even while viewer tabs stay mounted.
  const effectiveActiveViewerTabId = useMemo(() => {
    if (activeViewerTabId && viewerTabs.some((tab) => tab.id === activeViewerTabId)) {
      return activeViewerTabId;
    }
    return null;
  }, [activeViewerTabId, viewerTabs]);
  const activeViewerTab = useMemo(() => {
    if (!effectiveActiveViewerTabId) {
      return null;
    }
    return viewerTabs.find((tab) => tab.id === effectiveActiveViewerTabId) ?? null;
  }, [effectiveActiveViewerTabId, viewerTabs]);
  // Mobile diff viewers replace the conversation; file drawers do not.
  const hasActiveViewerTab =
    effectiveActiveViewerTabId !== null && (!isMobile || activeViewerTab?.type !== 'file');
  const activeViewerTabSaveState = effectiveActiveViewerTabId
    ? viewerTabSaveStates[effectiveActiveViewerTabId]
    : undefined;
  // One resolver for what this client can do with the session's files, shared
  // by the Files tree's right-click menu and the side panel's ⋯ menu so the two
  // can never offer different sets. It decides local-host vs remote itself.
  const activeSessionFileActions = useSessionFileActions({
    session: activeSession,
    fileProvider: activeSessionFileProvider,
  });
  const activeViewerFilePath = activeViewerTab?.type === 'file' ? activeViewerTab.filePath : null;
  const handleSaveCurrentFile = useCallback(() => {
    if (!effectiveActiveViewerTabId || activeViewerTab?.type !== 'file') {
      return;
    }
    setViewerTabSaveStates((prev) => {
      const previous = prev[effectiveActiveViewerTabId] ?? EMPTY_VIEWER_TAB_SAVE_STATE;
      return {
        ...prev,
        [effectiveActiveViewerTabId]: {
          ...previous,
          saveRequestSeq: previous.saveRequestSeq + 1,
        },
      };
    });
  }, [activeViewerTab?.type, effectiveActiveViewerTabId]);

  const currentBranch = useMemo(() => {
    const targetSession = activeDraftTab ? null : activeTabSession;
    return targetSession?.branchName?.trim() || '';
  }, [activeDraftTab, activeTabSession]);

  const handleCopyCurrentBranch = useCallback(() => {
    if (!currentBranch) {
      toast.error(t('sessions.currentBranchUnavailable', 'No current branch to copy'));
      return;
    }
    handleCopyText(
      currentBranch,
      t('sessions.currentBranchCopied', 'Current branch name copied to clipboard')
    );
    captureSessionDetailEvent('session/current_branch_copied', {
      tab_session_id: activeTabSessionId,
    });
  }, [activeTabSessionId, captureSessionDetailEvent, currentBranch, handleCopyText, t]);

  const handleFocusActiveInput = useCallback(() => {
    if (isMobile) {
      setActiveViewerTabId(null);
    }

    requestAnimationFrame(() => {
      chatRefsMap.current.get(activeTabSessionId)?.focusInput();
    });
  }, [activeTabSessionId, isMobile]);

  const mobileStatusActions = useMobileStatusActions();
  const canManageActiveStatus = useCanManageSessionStatus(activeSession);
  const workspaceRole = useOrganization().role;
  const {
    pinSections: mobilePinSections,
    canManageSections: canManageMobilePinSections,
    moveToSection: moveMobileSessionToSection,
    createSectionAndMove: createMobileSectionAndMove,
  } = useWorkspacePinSectionActions({
    enabled: isMobile && Boolean(activeSession && !activeSession.isArchived),
    workspaceRole,
  });
  const [mobileLaterSheetOpen, setMobileLaterSheetOpen] = useState(false);
  const [mobileSectionPickerOpen, setMobileSectionPickerOpen] = useState(false);
  const [mobileNewSectionOpen, setMobileNewSectionOpen] = useState(false);

  // Drafts and pending children can resolve to the parent for display only.
  const canRenameCurrentSession =
    activeTabSession?.id === activeTabSessionId &&
    !activeTabSession.isArchived &&
    (!isMobile || !hasActiveViewerTab);
  const handleRenameCurrentSession = useCallback(() => {
    if (!canRenameCurrentSession) {
      return;
    }
    setRenameDialogTarget({
      sessionId: activeTabSession.id,
      initialTitle: activeTabSession.title ?? '',
    });
  }, [canRenameCurrentSession, activeTabSession]);

  const handleToggleCurrentSessionPinned = useCallback(() => {
    const targetSession = activeDraftTab ? null : activeTabSession;
    if (!targetSession || targetSession.isArchived) {
      return;
    }
    void setSessionPinned(targetSession.id, !isDefaultSessionPin(targetSession)).catch(
      (error: unknown) => {
        console.error('Failed to update session pin state', error);
        toast.error(t('sessions.pin.updateFailed', 'Failed to update pinned state'));
      }
    );
  }, [activeDraftTab, activeTabSession, setSessionPinned, t]);

  const handleSwitchSessionTab = useCallback(
    (direction: 1 | -1) => {
      if (orderedSessionTabIds.length <= 1) {
        return;
      }
      const currentIndex = orderedSessionTabIds.indexOf(activeTabSessionId);
      const safeCurrentIndex = currentIndex >= 0 ? currentIndex : 0;
      const nextIndex =
        (safeCurrentIndex + direction + orderedSessionTabIds.length) % orderedSessionTabIds.length;
      const nextTabId = orderedSessionTabIds[nextIndex];
      if (!nextTabId || nextTabId === activeTabSessionId) {
        return;
      }
      void handleSessionTabSelect(nextTabId);
    },
    [activeTabSessionId, handleSessionTabSelect, orderedSessionTabIds]
  );

  useCommand({
    id: 'session.archiveCurrent',
    title: t('commands.session.archiveCurrent', 'Archive Current Chat'),
    category: 'Session',
    keybindings: getCommandKeybindings('session.archiveCurrent'),
    when: () =>
      Boolean(activeTabSession) && !isEmptyConversation && activeSession?.isArchived !== true,
    run: () => {
      void handleArchiveActiveTab({ confirm: true });
    },
  });

  useCommand({
    id: 'session.toggleCurrentPinned',
    title: t('commands.session.toggleCurrentPinned', 'Toggle Current Chat Pinned'),
    category: 'Session',
    keybindings: getCommandKeybindings('session.toggleCurrentPinned'),
    /* While the URL-named child is still pending, `activeTabSession` falls
       back to the parent for display; mutating commands must not take that
       fallback as their target while the UI says a child is active. */
    when: () =>
      Boolean(activeTabSession) &&
      !activeDraftTab &&
      !activeTabIsPendingChild &&
      activeTabSession?.isArchived !== true,
    run: handleToggleCurrentSessionPinned,
  });

  useCommand({
    id: 'session.searchCurrent',
    title: t('commands.session.searchCurrent', 'Find in Current Chat'),
    category: 'Session',
    keybindings: getCommandKeybindings('session.searchCurrent'),
    when: () => Boolean(activeTabSession) && !activeDraftTab,
    run: handleOpenSearch,
  });

  useCommand({
    id: 'session.focusInput',
    title: t('commands.session.focusInput', 'Focus Current Input'),
    category: 'Editor',
    keybindings: getCommandKeybindings('session.focusInput'),
    when: () => Boolean(chatRefsMap.current.get(activeTabSessionId)),
    run: handleFocusActiveInput,
  });

  useCommand(
    {
      id: 'session.openSlashHub',
      title: t('commands.session.openSlashHub', 'Open Slash Command Hub'),
      category: 'Editor',
      keybindings: getCommandKeybindings('session.openSlashHub'),
      when: () => {
        const handle = chatRefsMap.current.get(activeTabSessionId);
        return Boolean(handle && 'canOpenSlashHub' in handle && handle.canOpenSlashHub());
      },
      run: () => {
        const handle = chatRefsMap.current.get(activeTabSessionId);
        if (handle && 'openSlashHub' in handle) {
          handle.openSlashHub();
        }
      },
    },
    !isMobile
  );

  useCommand({
    id: 'session.saveCurrentFile',
    title: t('commands.session.saveCurrentFile', 'Save Current File'),
    category: 'Editor',
    keybindings: getCommandKeybindings('session.saveCurrentFile'),
    when: () => activeViewerTab?.type === 'file' && activeViewerTabSaveState?.canSave === true,
    run: handleSaveCurrentFile,
  });

  useCommand({
    id: 'session.toggleExplorerSidebar',
    title: t('commands.session.toggleExplorerSidebar', 'Toggle Files and Changes Sidebar'),
    category: 'View',
    keybindings: getCommandKeybindings('session.toggleExplorerSidebar'),
    when: () => !isMobile && Boolean(activeSession),
    run: handleToggleSidebar,
  });

  useLayoutEffect(() => {
    if (isMobile) return undefined;
    const panel = { open: isSidebarOpen, reveal: revealRightSidebar };
    jotaiStore.set(zenRightPanelAtom, panel);
    return () => {
      if (jotaiStore.get(zenRightPanelAtom) === panel) {
        jotaiStore.set(zenRightPanelAtom, null);
      }
    };
  }, [isMobile, isSidebarOpen, jotaiStore, revealRightSidebar, sessionId]);
  useCommand({
    id: 'session.newTabOrTerminal',
    title: t('commands.session.newTabOrTerminal', 'New Tab or Terminal'),
    category: 'Session',
    keybindings: getCommandKeybindings('session.newTabOrTerminal'),
    when: () => Boolean(activeSession),
    run: () => {
      // ⌥N: a new terminal when the terminal is focused, otherwise a new tab.
      const controller = jotaiStore.get(terminalControllerAtom);
      const terminalFocused = Boolean(
        typeof document !== 'undefined' && document.activeElement?.closest('.lody-terminal-panel')
      );
      if (controller && terminalFocused) {
        controller.openNewTerminal();
      } else {
        handleNewTab();
      }
    },
  });

  useCommand({
    id: 'session.toggleTerminal',
    title: t('commands.session.toggleTerminal', 'Toggle Terminal'),
    category: 'View',
    keybindings: getCommandKeybindings('session.toggleTerminal'),
    // Only available while a terminal-capable session has published its controls.
    when: () => Boolean(jotaiStore.get(terminalControllerAtom)),
    run: () => jotaiStore.get(terminalControllerAtom)?.toggleOpen(),
  });

  useCommand({
    id: 'session.copyCurrentBranch',
    title: t('commands.session.copyCurrentBranch', 'Copy Current Branch'),
    category: 'Session',
    keybindings: getCommandKeybindings('session.copyCurrentBranch'),
    when: () => currentBranch.length > 0,
    run: handleCopyCurrentBranch,
  });

  useCommand({
    id: 'session.copyUrl',
    title: t('commands.session.copyUrl', 'Copy Current URL'),
    category: 'Session',
    keybindings: getCommandKeybindings('session.copyUrl'),
    when: () => Boolean(activeSession),
    run: () => {
      void handleCopyUrl();
    },
  });

  useCommand({
    id: 'session.renameCurrent',
    title: t('commands.session.renameCurrent', 'Rename Current Chat'),
    category: 'Session',
    keybindings: getCommandKeybindings('session.renameCurrent'),
    when: () => canRenameCurrentSession,
    run: handleRenameCurrentSession,
  });

  useCommand({
    id: 'session.nextTab',
    title: t('commands.session.nextTab', 'Switch to Next Tab'),
    category: 'Navigation',
    keybindings: getCommandKeybindings('session.nextTab'),
    when: () => orderedSessionTabIds.length > 1,
    run: () => handleSwitchSessionTab(1),
  });

  useCommand({
    id: 'session.previousTab',
    title: t('commands.session.previousTab', 'Switch to Previous Tab'),
    category: 'Navigation',
    keybindings: getCommandKeybindings('session.previousTab'),
    when: () => orderedSessionTabIds.length > 1,
    run: () => handleSwitchSessionTab(-1),
  });

  useEffect(() => {
    /* Only a RESOLVED tab is worth remembering as last-active: persisting a
       still-syncing child would make the next entry restore a tab that may
       never resolve. Panel and viewer changes made while it loads are still
       the user's, so the write happens regardless — the conversation slot
       just keeps its previously stored value until the child resolves. */
    const persistedSessionTabId =
      !docMetaCacheReady || activeTabIsPendingChild
        ? (readStoredLastActiveTabState(sessionId)?.sessionTabId ?? sessionId)
        : activeTabSessionId;
    const isPersistableViewerTab = (
      tab: ViewerTab
    ): tab is Exclude<ViewerTab, { type: 'attachment' }> =>
      tab.type !== 'attachment' &&
      !(tab.type === 'file' && Boolean(tab.ownerSessionId)) &&
      isPersistableSidePanelSelection(tab.type);
    const persistableViewerTabs = viewerTabs.filter(isPersistableViewerTab);
    const persistableActiveViewerTab =
      activeViewerTab && isPersistableViewerTab(activeViewerTab) ? activeViewerTab : null;
    const persistedActiveTabId = persistableActiveViewerTab
      ? persistableActiveViewerTab.id
      : activeSideSessionId
        ? getSideSessionPanelTabId(activeSideSessionId)
        : activeSidebarTab;
    writeStoredLastActiveTabState(sessionId, {
      sessionTabId: persistedSessionTabId,
      // Attachment and owned-session file tabs are not restored across reloads.
      viewerTab: persistableActiveViewerTab,
      viewerTabs: persistableViewerTabs,
      sidePanel: {
        open: isSidebarOpen,
        instances: openedPanelInstances,
        tabOrder: sidePanelTabOrder,
        activeTabId: persistedActiveTabId,
        split: sidePanelSplit ? [sidePanelSplit[0], sidePanelSplit[1]] : null,
      },
    });
  }, [
    activeSidebarTab,
    activeSideSessionId,
    activeTabIsPendingChild,
    docMetaCacheReady,
    activeTabSessionId,
    activeViewerTab,
    isSidebarOpen,
    openedPanelInstances,
    sessionId,
    sidePanelSplit,
    sidePanelTabOrder,
    viewerTabs,
  ]);

  // Multi-instance panels (Browser, iOS Simulator, Android Emulator) and Side Chat
  // always remain in the `+` menu so users can open as many instances as needed.
  // Singleton panels hide while already open.
  const availableSidePanelOptions = useMemo(() => {
    const openedSingletons = new Set<string>(
      openedPanelInstances
        .filter((instance) => isSingletonSidePanelKind(instance.kind))
        .map((instance) => instance.kind)
    );
    const launchable = sidePanelFixedOptions.filter(
      (option) => isMultiInstanceSidePanelKind(option.kind) || !openedSingletons.has(option.id)
    );
    return sideChatOption ? [sideChatOption, ...launchable] : launchable;
  }, [openedPanelInstances, sideChatOption, sidePanelFixedOptions]);

  const effectiveActiveSideSessionId = useMemo(
    () =>
      activeSideSessionId &&
      visibleSideSessions.some((sideSession) => sideSession.id === activeSideSessionId)
        ? activeSideSessionId
        : null,
    [activeSideSessionId, visibleSideSessions]
  );
  // Mount a newly selected Side Chat in the same commit (matching
  // `mountedChatSessionIds` for top child tabs) so opening it never paints a
  // blank frame before mounting.
  if (
    !isMobile &&
    effectiveActiveSideSessionId !== null &&
    !mountedSideSessionIds.has(effectiveActiveSideSessionId)
  ) {
    setMountedSideSessionIds((current) =>
      current.has(effectiveActiveSideSessionId)
        ? current
        : new Set(current).add(effectiveActiveSideSessionId)
    );
  }
  useEffect(() => {
    if (
      !docMetaCacheReady ||
      !activeSideSessionId ||
      effectiveActiveSideSessionId ||
      forkController.isOptimisticFork(activeSideSessionId)
    ) {
      return;
    }
    setActiveSideSessionId(null);
  }, [
    activeSideSessionId,
    docMetaCacheReady,
    effectiveActiveSideSessionId,
    forkController.isOptimisticFork,
  ]);
  const handleCloseSideSession = useCallback(
    async (sideSessionId: SessionId) => {
      if (isWorkspaceArchived) {
        return;
      }
      if (forkController.isOptimisticFork(sideSessionId)) {
        forkController.dismissFork(sideSessionId);
        return;
      }
      if (!runtime || activeSideChatCloseOpByIdRef.current.has(sideSessionId)) {
        return;
      }
      const sideSession = visibleSideSessions.find((candidate) => candidate.id === sideSessionId);
      if (!sideSession) {
        return;
      }
      const opId = ++sideChatCloseOpSeqRef.current;
      const originSessionId = sessionId;
      const originRuntime = runtime;
      const isCurrentOp = () => activeSideChatCloseOpByIdRef.current.get(sideSessionId) === opId;
      const isSameView = () =>
        activeViewContextRef.current.mounted &&
        activeViewContextRef.current.sessionId === originSessionId &&
        activeViewContextRef.current.runtime === originRuntime;
      const isSameWorkspaceMounted = () =>
        activeViewContextRef.current.mounted &&
        activeViewContextRef.current.runtime === originRuntime;

      activeSideChatCloseOpByIdRef.current.set(sideSessionId, opId);
      setClosingSideSessionIds((current) => new Set(current).add(sideSessionId));

      const sideTabId = getSideSessionPanelTabId(sideSessionId);
      const originalTabIndex = sidePanelTabOrder.indexOf(sideTabId);

      const clearOptimisticForOp = () => {
        setOptimisticallyClosedSideSessions((current) => {
          if (current.get(sideSessionId) !== opId) return current;
          const next = new Map(current);
          next.delete(sideSessionId);
          return next;
        });
      };

      const clearPendingForOp = () => {
        setClosingSideSessionIds((current) => {
          if (!current.has(sideSessionId)) return current;
          const next = new Set(current);
          next.delete(sideSessionId);
          return next;
        });
      };

      try {
        await closeSideChatSession({
          fallbackMeta: sideSession,
          canDelete: canDeleteSession(sideSession, activeSession),
          onOptimisticClose: () => {
            setOptimisticallyClosedSideSessions((current) => {
              const next = new Map(current);
              next.set(sideSessionId, opId);
              return next;
            });
            clearDetachedDrillStack(sideTabId);
            if (detachedPanels.detachedTabIds.has(sideTabId)) {
              detachedPanels.dockTab(sideTabId);
            }
            setSidePanelTabOrder((current) =>
              current.filter((candidate) => candidate !== sideTabId)
            );
            const { fallbackTabId, sidebarOpen } = getSidePanelTabStateAfterClose(
              sidePanelTabIds,
              sideTabId
            );
            if (!sidebarOpen) {
              setIsSidebarOpen(false);
            }
            if (activeSideSessionId === sideSessionId) {
              selectSidePanelTab(fallbackTabId);
            }
          },
          onClosePersisted: (snapshot) => {
            if (!isCurrentOp() || !isSameWorkspaceMounted()) return;
            const roomId = getSessionRoomId(sideSessionId);
            const cachedMeta = jotaiStore.get(sessionMetaCacheAtom)[roomId];
            if (
              shouldApplyPersistedCloseSnapshot({
                isCurrentOp: isCurrentOp(),
                snapshot,
                cachedMeta,
              }) &&
              cachedMeta &&
              snapshot?.meta
            ) {
              jotaiStore.set(setDocMetaByRoomIdAtom, roomId, {
                ...cachedMeta,
                isTabClosed: snapshot.meta.isTabClosed,
              });
            }
            if (isSameView()) {
              clearOptimisticForOp();
              clearPendingForOp();
            }
          },
          onRollback: () => {
            if (!isCurrentOp() || !isSameView()) return;
            clearOptimisticForOp();
            clearPendingForOp();
            setSidePanelTabOrder((current) =>
              reinsertSidePanelTabOnRollback(current, sideTabId, originalTabIndex)
            );
          },
          onCloseFailed: (error) => {
            console.error('Failed to close side session', { sideSessionId, error });
            if (!isCurrentOp() || !isSameWorkspaceMounted()) return;
            toast.error(t('sessions.sideSession.closeFailed', 'Unable to close side chat'));
          },
          onStopMayStillRun: () => {
            if (!isCurrentOp() || !isSameView()) return;
            toast.info(
              t(
                'sessions.sideSession.stopMayStillRun',
                'Side chat closed, but its agent may still be running.'
              )
            );
          },
          readMeta: async () => {
            const entry = await originRuntime.repo.getDocMeta(getSessionRoomId(sideSessionId));
            return {
              deleted: isLoroRepoDocDeleted(entry),
              meta: entry?.meta as SessionMeta | undefined,
            };
          },
          markClosed: () => setSessionTabClosed(sideSessionId, true),
          deleteSession: () => deleteSessions([sideSessionId]),
          terminateAgent: () =>
            originRuntime.requestSessionTerminate(sideSession.machineId, sideSessionId, {
              timeoutMs: 30_000,
            }),
        });
      } finally {
        if (isCurrentOp()) {
          activeSideChatCloseOpByIdRef.current.delete(sideSessionId);
          if (isSameView()) {
            clearOptimisticForOp();
            setClosingSideSessionIds((current) => {
              if (!current.has(sideSessionId)) return current;
              const next = new Set(current);
              next.delete(sideSessionId);
              return next;
            });
          }
        }
      }
    },
    [
      activeSession,
      activeSideSessionId,
      canDeleteSession,
      clearDetachedDrillStack,
      deleteSessions,
      detachedPanels,
      forkController.dismissFork,
      forkController.isOptimisticFork,
      isWorkspaceArchived,
      jotaiStore,
      runtime,
      selectSidePanelTab,
      sessionId,
      setSessionTabClosed,
      sidePanelTabIds,
      sidePanelTabOrder,
      t,
      visibleSideSessions,
    ]
  );

  const handleSidePanelTabSelect = useCallback(
    (tabId: string) => {
      desktopTabFocusRegionRef.current = 'side-panel';
      semanticRouterRef.current?.activate('side-panel');
      if (isViewerTabId(tabId)) {
        handleViewerTabSelect(tabId);
        return;
      }
      if (parseSideSessionPanelTabId(tabId)) {
        selectSidePanelTab(tabId);
        return;
      }
      handleSidebarTabSelect(tabId);
    },
    [handleSidebarTabSelect, handleViewerTabSelect, selectSidePanelTab]
  );

  const handleSidePanelTabClose = useCallback(
    (tabId: string) => {
      const sideSessionId = parseSideSessionPanelTabId(tabId);
      if (sideSessionId) {
        void handleCloseSideSession(sideSessionId);
        return;
      }
      if (isViewerTabId(tabId)) {
        handleCloseViewerTab(tabId);
        return;
      }
      handleCloseSidebarTab(tabId);
    },
    [handleCloseSideSession, handleCloseSidebarTab, handleCloseViewerTab]
  );

  const handleCloseOtherSidePanelTabs = useCallback(
    (keepTabId: string) => {
      const closingIds = new Set<string>();
      for (const tab of sidePanelTabs) {
        if (tab.id === keepTabId || tab.kind === 'session') continue;
        if (isViewerTabId(tab.id) && !confirmCloseDirtyViewerTab(tab.id, tab.label)) {
          continue;
        }
        closingIds.add(tab.id);
      }
      teardownClosedSidePanelTabs(closingIds);
      handleSidePanelTabSelect(keepTabId);
    },
    [
      confirmCloseDirtyViewerTab,
      handleSidePanelTabSelect,
      sidePanelTabs,
      teardownClosedSidePanelTabs,
    ]
  );

  const sessionWindowContextTitle =
    activeSession?.title?.trim() || t('sessions.untitled', 'Untitled session');
  const sessionWindowRepoName =
    resolveProjectRepoLabel(activeSession?.project, activeSession?.repoFullName) ?? null;

  const resolveDetachedWindowTitle = useCallback(
    (kind: SidePanelKind, panelTitle: string, detail?: string | null): string => {
      const resolvedDetail =
        detail ?? (kind === 'pr' && activePrTab ? formatPrTabDisplayTitle(activePrTab) : null);
      const resolvedRepo =
        kind === 'pr' && activePrTab ? activePrTab.repoFullName : sessionWindowRepoName;
      return formatDetachedPanelWindowTitle({
        panelTitle,
        detail: resolvedDetail,
        sessionTitle: sessionWindowContextTitle,
        repoName: resolvedRepo,
      });
    },
    [activePrTab, sessionWindowContextTitle, sessionWindowRepoName]
  );

  const activeSidePanelTabId =
    effectiveActiveViewerTabId ??
    (effectiveActiveSideSessionId
      ? getSideSessionPanelTabId(effectiveActiveSideSessionId)
      : activeSidebarTab);

  const activeSidePanelTabIdRef = useRef(activeSidePanelTabId);
  activeSidePanelTabIdRef.current = activeSidePanelTabId;

  const handleSidePanelTabDetach = useCallback(
    (tabId: string, coords?: { screenX?: number; screenY?: number }) => {
      const tab = allSidePanelTabById.get(tabId);
      const kind = tab?.kind ?? parseSidePanelKindFromId(tabId);
      if (!kind || !isDetachableSidePanelKind(kind)) return;
      const title = resolveDetachedWindowTitle(kind, tab?.label ?? tabId);
      const afterDetachOpened = (opened: boolean) => {
        if (!opened) return;
        const sideSessionId = parseSideSessionPanelTabId(tabId);
        if (sideSessionId) {
          setMountedSideSessionIds((current) =>
            current.has(sideSessionId) ? current : new Set(current).add(sideSessionId)
          );
        }
        setSidePanelSplit((current) =>
          current && (current[0] === tabId || current[1] === tabId) ? null : current
        );
        setBrowserCandidateNavigationRequest((current) =>
          current?.tabId === tabId ? null : current
        );
        setBrowserUrlNavigationRequest((current) => (current?.tabId === tabId ? null : current));
        const latestTabIds = sidePanelTabIdsRef.current;
        const { fallbackTabId, sidebarOpen } = getSidePanelTabStateAfterClose(latestTabIds, tabId);
        if (!sidebarOpen) {
          setIsSidebarOpen(false);
        }
        if (activeSidePanelTabIdRef.current === tabId) {
          selectSidePanelTab(fallbackTabId);
        }
      };

      if (isWorkspacePersistentDetachedKind(kind)) {
        if (!detachedWorkspaceId || !runtime || !workspaceSlug) return;
        let payload: WorkspaceDetachedPanelPayload | null = null;
        let subjectSessionId: SessionId = activeSession?.id ?? sessionId;
        if (kind === 'file' || kind === 'diff' || kind === 'attachment') {
          const viewerTab = viewerTabs.find((candidate) => candidate.id === tabId);
          if (!viewerTab) return;
          if (viewerTab.type === 'file') {
            payload = { kind: 'file', tab: viewerTab };
          } else if (viewerTab.type === 'diff') {
            payload = { kind: 'diff', tab: viewerTab };
            if ((viewerTab.mode ?? 'conversation') === 'conversation' && activeSessionTabId) {
              subjectSessionId = activeSessionTabId;
            }
          } else {
            payload = { kind: 'attachment', tab: viewerTab };
            subjectSessionId = viewerTab.sessionId;
          }
        } else if (kind === 'pr') {
          if (!activePrTab) return;
          payload = {
            kind: 'pr',
            prTab: activePrTab,
            prSessionId,
            actionSessionId: activeSessionTabId,
          };
        } else if (kind === 'files') {
          payload = { kind: 'files' };
        } else if (kind === 'changes') {
          payload = { kind: 'changes' };
        } else if (kind === 'browser') {
          if (!activeBrowserSession || !previewAllowed) return;
          subjectSessionId = activeBrowserSession.id;
          payload = { kind: 'browser' };
        } else if (kind === 'ios-simulator') {
          if (!activeIosSimulatorSession) return;
          subjectSessionId = activeIosSimulatorSession.id;
          payload = { kind: 'ios-simulator', isPrimary: tabId === primaryIosSimulatorTabId };
        } else if (kind === 'android-emulator') {
          if (!activeAndroidEmulatorSession) return;
          subjectSessionId = activeAndroidEmulatorSession.id;
          payload = { kind: 'android-emulator', isPrimary: tabId === primaryAndroidEmulatorTabId };
        }
        if (!payload) return;
        void workspaceDetachedPanelsStore
          .openPanel({
            workspaceId: detachedWorkspaceId,
            workspaceSlug,
            runtime,
            rootSessionId: sessionId,
            subjectSessionId,
            tabId,
            title,
            rootLabel: tab?.label ?? tabId,
            sessionTitle: sessionWindowContextTitle,
            repoName:
              kind === 'pr' && activePrTab ? activePrTab.repoFullName : sessionWindowRepoName,
            payload,
            coords,
          })
          .then(afterDetachOpened);
        return;
      }

      void detachedPanels
        .detachSessionScopedTab(tabId, kind, title, coords)
        .then(afterDetachOpened);
    },
    [
      activeAndroidEmulatorSession,
      activeBrowserSession,
      activeIosSimulatorSession,
      activePrTab,
      activeSession?.id,
      activeSessionTabId,
      allSidePanelTabById,
      detachedPanels,
      detachedWorkspaceId,
      prSessionId,
      previewAllowed,
      primaryAndroidEmulatorTabId,
      primaryIosSimulatorTabId,
      resolveDetachedWindowTitle,
      runtime,
      selectSidePanelTab,
      sessionId,
      sessionWindowContextTitle,
      sessionWindowRepoName,
      viewerTabs,
      workspaceSlug,
    ]
  );

  // Promote any dirty file drilled inside a detached window into docked viewerTabs
  // before clearing the drill stack so unsaved edits are never silently discarded.
  const promoteDirtyDrillFiles = useCallback(
    (windowTabId: string): string | null => {
      const drillStack = detachedDrillStacks[windowTabId] ?? [];
      const dirtyFiles = drillStack.filter(
        (drillTab) => drillTab.type === 'file' && viewerTabSaveStates[drillTab.id]?.dirty === true
      );
      clearDetachedDrillStack(windowTabId);
      if (dirtyFiles.length === 0) return null;
      setViewerTabs((current) => {
        const next = [...current];
        for (const dirtyFile of dirtyFiles) {
          const idx = next.findIndex((existing) => existing.id === dirtyFile.id);
          if (idx >= 0) next[idx] = dirtyFile;
          else next.push(dirtyFile);
        }
        return next;
      });
      setSidePanelTabOrder((current) => {
        const next = [...current];
        for (const dirtyFile of dirtyFiles) {
          if (!next.includes(dirtyFile.id)) next.push(dirtyFile.id);
        }
        return next;
      });
      return dirtyFiles[dirtyFiles.length - 1]!.id;
    },
    [clearDetachedDrillStack, detachedDrillStacks, viewerTabSaveStates]
  );

  const handleSidePanelTabDockBack = useCallback(
    (tabId: string) => {
      const promotedDirtyId = promoteDirtyDrillFiles(tabId);
      detachedPanels.dockTab(tabId);
      ensureSidePanelTabOrderIncludes(tabId);
      revealRightSidebar();
      selectSidePanelTab(promotedDirtyId ?? tabId);
      semanticRouterRef.current?.activate('side-panel');
    },
    [
      detachedPanels,
      ensureSidePanelTabOrderIncludes,
      promoteDirtyDrillFiles,
      revealRightSidebar,
      selectSidePanelTab,
    ]
  );

  detachedCloseHandlerRef.current = (tabId, kind) => {
    const promotedDirtyId = promoteDirtyDrillFiles(tabId);
    if (SIDE_PANEL_REGISTRY[kind].redockOnDetachedClose || promotedDirtyId) {
      ensureSidePanelTabOrderIncludes(tabId);
      revealRightSidebar();
      selectSidePanelTab(promotedDirtyId ?? tabId);
      return;
    }
    handleSidePanelTabClose(tabId);
  };

  const applyWorkspaceDetachedRedock = useCallback(
    (params: {
      readonly tabId: string;
      readonly kind: SidePanelKind;
      readonly selectTabId: string;
      readonly viewerTabsToUpsert: readonly ViewerTab[];
      readonly prTab?: SelectedPrTab;
    }) => {
      if (params.viewerTabsToUpsert.length > 0) {
        setViewerTabs((current) => {
          const next = [...current];
          for (const incoming of params.viewerTabsToUpsert) {
            const idx = next.findIndex((existing) => existing.id === incoming.id);
            if (idx >= 0) next[idx] = incoming;
            else next.push(incoming);
          }
          return next;
        });
      }
      if (isPersistablePanelInstanceKind(params.kind)) {
        const instance = normalizeSidePanelInstance(params.kind, params.tabId);
        if (!openedPanelInstancesRef.current.some((item) => item.id === instance.id)) {
          openedPanelInstancesRef.current = [...openedPanelInstancesRef.current, instance];
        }
        setOpenedPanelInstances((current) =>
          current.some((item) => item.id === instance.id) ? current : [...current, instance]
        );
      }
      if (params.prTab) {
        setSelectedPrTab({ ...params.prTab, sessionId });
      }
      setSidePanelTabOrder((current) => {
        const next = [...current];
        for (const id of [
          params.tabId,
          ...params.viewerTabsToUpsert.map((tab) => tab.id),
          params.selectTabId,
        ]) {
          if (!next.includes(id)) next.push(id);
        }
        return next;
      });
      revealRightSidebar();
      selectSidePanelTab(params.selectTabId);
      semanticRouterRef.current?.activate('side-panel');
    },
    [revealRightSidebar, selectSidePanelTab, sessionId]
  );

  consumePendingRedockRef.current = (pending) => {
    applyWorkspaceDetachedRedock({
      tabId: pending.ensureTabId,
      kind: pending.kind,
      selectTabId: pending.selectTabId,
      viewerTabsToUpsert: pending.viewerTabsToUpsert,
      ...(pending.prTab ? { prTab: pending.prTab } : {}),
    });
  };

  activeSessionDetachedBridgeRef.current = detachedWorkspaceId
    ? {
        workspaceId: detachedWorkspaceId,
        rootSessionId: sessionId,
        dockTab: applyWorkspaceDetachedRedock,
        onUserClosedCleanTab: (tabId) => {
          teardownClosedSidePanelTabs(new Set([tabId]), {
            alreadyReleasedDetachedResources: true,
          });
        },
        onUserClosedDirtyTab: applyWorkspaceDetachedRedock,
        addDocumentSelection: (selection) => {
          if (!activeSession || activeSession.isArchived) return false;
          const chat = chatRefsMap.current.get(activeSession.id);
          return !closedConversationIds.has(activeSession.id) &&
            chat &&
            'addDocumentSelection' in chat
            ? chat.addDocumentSelection(selection)
            : false;
        },
        addCommentReference: handleAddCommentReferenceToActiveChatInput,
        addVisualAnnotationReference: (reference) =>
          activeSession ? handleAddPreviewAnnotationToChat(activeSession.id, reference) : false,
        toggleVisualAnnotationReference: (reference) =>
          activeSession ? handleTogglePreviewAnnotationInChat(activeSession.id, reference) : false,
        attachSimulatorScreenshot: handleAttachSimulatorScreenshot,
        openPrTab: handleOpenPrTab,
        syncSaveState: handleViewerTabSaveStateChange,
        setDynamicLabel: setDynamicSidePanelLabel,
      }
    : null;
  const resolveFocusedTabCloseTarget = useCallback(
    () =>
      getSessionTabCloseTarget({
        focusRegion: desktopTabFocusRegionRef.current,
        sidePanelOpen: isSidebarVisible,
        activeSidePanelTabId,
        activeConversationTabId: activeTabSessionId,
        parentConversationTabId: sessionId,
        conversationTabCount: orderedSessionTabIds.length,
      }),
    [
      activeSidePanelTabId,
      activeTabSessionId,
      isSidebarVisible,
      orderedSessionTabIds.length,
      sessionId,
    ]
  );

  const semanticCloseEnabled =
    semanticShortcutsEnabled && isElectronRenderer() && !isMobile && Boolean(activeSession);
  useSemanticActionRouter({
    routerRef: semanticRouterRef,
    rootRef: desktopActionRootRef,
    enabled: semanticCloseEnabled,
    resetKey: sessionId,
    defaultScopeId: 'conversation',
    scopes: {
      conversation: {
        close: () => {
          const target = getSessionTabCloseTarget({
            focusRegion: 'conversation',
            sidePanelOpen: false,
            activeSidePanelTabId: null,
            activeConversationTabId: activeTabSessionId,
            parentConversationTabId: sessionId,
            conversationTabCount: orderedSessionTabIds.length,
          });
          if (target?.kind === 'window') return 'unhandled';
          if (target?.kind === 'conversation') void handleTabClose(target.tabId);
          return 'handled';
        },
      },
      'side-panel': {
        close: () => {
          if (activeSidePanelTabId) handleSidePanelTabClose(activeSidePanelTabId);
          else setIsSidebarOpen(false);
          return 'handled';
        },
      },
    },
  });
  const previousSemanticPanelRef = useRef({ sessionId, visible: isSidebarVisible });
  useLayoutEffect(() => {
    const previous = previousSemanticPanelRef.current;
    previousSemanticPanelRef.current = { sessionId, visible: isSidebarVisible };
    if (
      !semanticCloseEnabled ||
      previous.sessionId !== sessionId ||
      !previous.visible ||
      isSidebarVisible
    )
      return;
    desktopTabFocusRegionRef.current = 'conversation';
    semanticRouterRef.current?.activate('conversation');
    chatRefsMap.current.get(activeTabSessionId)?.focusInput();
  }, [sessionId, isSidebarVisible, semanticCloseEnabled, activeTabSessionId, semanticRouterRef]);

  useDesktopTabCloser(
    () => {
      if (semanticCloseEnabled) return semanticRouterRef.current?.dispatch('close') ?? 'handled';
      const target = resolveFocusedTabCloseTarget();
      if (!target) return 'handled';
      if (target.kind === 'window') {
        return 'unhandled';
      }
      if (target.kind === 'side-panel') {
        handleSidePanelTabClose(target.tabId);
        return 'handled';
      }
      void handleTabClose(target.tabId);
      return 'handled';
    },
    !isMobile && Boolean(activeSession)
  );

  useEffect(() => {
    if (
      activeSidebarTab !== null ||
      effectiveActiveSideSessionId !== null ||
      effectiveActiveViewerTabId !== null ||
      sidePanelTabs.length === 0
    ) {
      return;
    }
    selectSidePanelTab(sidePanelTabs.at(-1)?.id ?? null);
  }, [
    activeSidebarTab,
    effectiveActiveSideSessionId,
    effectiveActiveViewerTabId,
    selectSidePanelTab,
    sidePanelTabs,
  ]);

  const mobileSkipTargetId = getSessionDetailSkipTargetId(hasActiveViewerTab);

  /* ── Mobile tab-switcher sheet (replaces the mobile SessionTabBar) ──
     All hooks live here (above the `if (isMobile)` early return) and after
     every dependency they read (orderedSessionTabIds, viewerTabItems, PR /
     browser state, live status). */
  const [mobileTabSheetOpen, setMobileTabSheetOpen] = useState(false);
  const [mobileMenuSheetOpen, setMobileMenuSheetOpen] = useState(false);
  useEffect(() => {
    if (mobileMenuSheetOpen && activeTabSession) {
      void resolveForkWorktreeAvailability(activeTabSession);
    }
  }, [activeTabSession, mobileMenuSheetOpen, resolveForkWorktreeAvailability]);
  // Reactive per-conversation live status. Rules-of-hooks forbids calling
  // useAtomValue per tab in a map, so read them all through ONE derived atom
  // keyed on the (memoized) real-session id list (drafts have no live status).
  // The sheet needs the status TYPE, not just presence: a tab blocked on a
  // permission request must read as "needs you", not as one more spinner.
  const conversationSessionIds = useMemo(
    () => allOrderedSessionTabIds.filter((id) => !isDraftSessionTabId(id)),
    [allOrderedSessionTabIds]
  );
  const conversationLiveStatusAtom = useMemo(
    () =>
      atom((get) => {
        const map: Record<string, SessionStatus | null> = {};
        for (const id of conversationSessionIds) {
          map[id] = get(sessionLiveStatusAtomFamily(id as SessionId));
        }
        return map;
      }),
    [conversationSessionIds]
  );
  const conversationLiveStatusMap = useAtomValue(conversationLiveStatusAtom);
  /** The conversation's tier, from the same Tab roll-up the home list classifies with. */
  const activeStatusTier = useMemo(() => {
    if (!activeSession || activeSession.isArchived) return null;
    const live = new Map<string, SessionStatus>();
    for (const [id, status] of Object.entries(conversationLiveStatusMap))
      if (status) live.set(id, status);
    const activity = getEffectiveSessionActivitySummary(
      activeSession,
      new Map([[activeSession.id, [...visibleChildSessions, ...visibleSideSessions]]]),
      live
    );
    return statusViewTier(
      {
        activityAt: activity.latestMessageAt,
        isWorking: activity.isWorking,
        isWaitingPermission: activity.isWaitingPermission,
        snoozedUntil: activeSession.snoozedUntil ?? null,
        settledAt: activeSession.settledAt ?? null,
        focusRestoredAt: activeSession.focusRestoredAt ?? null,
      },
      getServerNow()
    );
  }, [activeSession, conversationLiveStatusMap, visibleChildSessions, visibleSideSessions]);

  const activeFollowsParent = useSessionFollowsParent(activeSession?.id);

  const mobileConversations = useMemo<ConversationTabEntry[]>(() => {
    const conversationTabActive = effectiveActiveViewerTabId == null;
    return orderedSessionTabIds.map((tabId) => {
      const meta =
        tabId === sessionId
          ? activeSession
          : (visibleChildSessions.find((s) => s.id === tabId) ?? null);
      const draft = meta ? null : (draftTabs.find((d) => d.id === tabId) ?? null);
      const lastMessageAt = typeof meta?.lastMessageAt === 'number' ? meta.lastMessageAt : null;
      const liveStatus = meta != null ? (conversationLiveStatusMap[tabId] ?? null) : null;
      return {
        id: tabId,
        title:
          meta?.title ||
          draft?.prompt?.split('\n')[0]?.trim() ||
          t('sessions.tabs.newTab', 'New Tab'),
        active: conversationTabActive && tabId === activeTabSessionId,
        main: tabId === sessionId,
        running: liveStatus != null,
        waitingPermission: liveStatus?.type === 'requestPermission',
        unread: meta != null && sessionHasUnreadMessages(meta),
        lastActivityAt: lastMessageAt,
      };
    });
  }, [
    orderedSessionTabIds,
    sessionId,
    activeSession,
    visibleChildSessions,
    draftTabs,
    activeTabSessionId,
    effectiveActiveViewerTabId,
    conversationLiveStatusMap,
    t,
  ]);

  const mobileViewers = useMemo<ViewerTabEntry[]>(() => {
    const list: ViewerTabEntry[] = [];
    /* Files leads the group and is unconditional: it is the mobile
       counterpart of the desktop Files side panel, and it is the only way
       to reach a file the conversation never mentioned. Availability is
       the browser's story to tell (loading / unavailable states), not a
       reason to hide the entry. */
    list.push({
      id: MOBILE_FILES_VIEWER_ID,
      label: t('sessions.detailTabs.files', 'Files'),
      kind: 'files',
      active: false,
    });
    if (activeBrowserSession) {
      list.push({
        id: MOBILE_BROWSER_VIEWER_ID,
        label: t('sessions.browser.title', 'Browser'),
        kind: 'browser',
        active: false,
      });
    }
    if (activeIosSimulatorSession) {
      list.push({
        id: MOBILE_IOS_SIMULATOR_VIEWER_ID,
        label: t('sessions.detailTabs.iosSimulator', 'iOS Simulator'),
        kind: 'ios-simulator',
        active: false,
      });
    }
    if (activeAndroidEmulatorSession) {
      list.push({
        id: MOBILE_ANDROID_EMULATOR_VIEWER_ID,
        label: t('sessions.detailTabs.androidEmulator', 'Android Emulator'),
        kind: 'android-emulator',
        active: false,
      });
    }
    if (activePrTab) {
      list.push({
        id: MOBILE_PR_VIEWER_ID,
        label: getGitHostPresentation(activePrTab.provider).formatNumber(activePrTab.prNumber),
        kind: 'pr',
        active: false,
      });
    }
    for (const v of viewerTabItems) {
      list.push({
        id: v.id,
        label: v.label,
        kind: v.type === 'url' ? 'browser' : v.type,
        active:
          v.type === 'file'
            ? mobileFileViewerOpen && mobileFileViewerTabId === v.id
            : effectiveActiveViewerTabId === v.id,
      });
    }
    return list;
  }, [
    activePrTab,
    activeBrowserSession,
    activeIosSimulatorSession,
    activeAndroidEmulatorSession,
    viewerTabItems,
    effectiveActiveViewerTabId,
    mobileFileViewerOpen,
    mobileFileViewerTabId,
    t,
  ]);

  // Shared closed conversations include the main tab and, in a live workspace,
  // archived children (restored rather than reopened).
  const mobileArchivedConversations = useMemo(
    () =>
      closedConversations
        .map((archivedSession) => {
          const lastMessageAt =
            typeof archivedSession.lastMessageAt === 'number'
              ? archivedSession.lastMessageAt
              : null;
          const createdAtMs = Date.parse(archivedSession.createdAt);
          return {
            id: archivedSession.id as string,
            title: archivedSession.title ?? '',
            running: conversationLiveStatusMap[archivedSession.id] != null,
            waitingPermission:
              conversationLiveStatusMap[archivedSession.id]?.type === 'requestPermission',
            unread: sessionHasUnreadMessages(archivedSession),
            lastActivityAt: lastMessageAt ?? (Number.isFinite(createdAtMs) ? createdAtMs : null),
            restoresArchive: isArchivedOutsideWorkspace(archivedSession, isWorkspaceArchived),
          };
        })
        .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)),
    [closedConversations, conversationLiveStatusMap, isWorkspaceArchived]
  );

  // Same reopen/restore dispatch as the desktop closed-conversations list.
  const handleMobileRestoreConversation = useCallback(
    (id: string) => {
      void handleTabRestore(id as SessionId);
    },
    [handleTabRestore]
  );

  const handleMobileViewerSelect = useCallback(
    (id: string) => {
      if (id === MOBILE_PR_VIEWER_ID) {
        if (activePrTab) {
          handleOpenPrTab(activePrTab);
        }
        return;
      }
      if (id === MOBILE_BROWSER_VIEWER_ID) {
        if (activeBrowserSession) handleOpenBrowser(activeBrowserSession.id);
        return;
      }
      if (id === MOBILE_ANDROID_EMULATOR_VIEWER_ID) {
        if (activeAndroidEmulatorSession) setAndroidEmulatorOpen(true);
        return;
      }
      if (id === MOBILE_IOS_SIMULATOR_VIEWER_ID) {
        if (activeIosSimulatorSession) handleOpenIosSimulator();
        return;
      }
      if (id === MOBILE_FILES_VIEWER_ID) {
        setMobileFilesBrowserOpen(true);
        return;
      }
      const viewerTab = viewerTabs.find((tab) => tab.id === id);
      if (viewerTab?.type === 'file') {
        setActiveViewerTabId(null);
        setMobileFileViewerTabId(id);
        setMobileFileViewerOpen(true);
        return;
      }
      handleViewerTabSelect(id);
    },
    [
      activePrTab,
      activeBrowserSession,
      activeIosSimulatorSession,
      activeAndroidEmulatorSession,
      handleOpenPrTab,
      handleOpenBrowser,
      handleOpenIosSimulator,
      handleViewerTabSelect,
      viewerTabs,
    ]
  );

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

  const sessionPresenceState = useMemo(() => {
    const base = resolveSessionDetailPresenceState({
      hasActiveSession: activeSession !== null,
      docMetaCacheReady: docMetaCacheSettled,
      runtimeInitializing,
      runtimeWorkspaceId: runtime?.workspaceId ?? null,
      currentWorkspaceId,
      controlConnectionState,
    });
    return resolveSessionDetailVisibilityState({
      baseState: base,
      session: activeSession,
      visibleMachineIds,
      visibleLocalProjectKeys,
      machineVisibilityLoading,
      localProjectVisibilityLoading,
      currentUserId: myAccountId,
      ownedMachineIds,
      openLocalProjectMachineIds,
      workspaceId: currentWorkspaceId,
    });
  }, [
    activeSession,
    controlConnectionState,
    currentWorkspaceId,
    localProjectVisibilityLoading,
    machineVisibilityLoading,
    docMetaCacheSettled,
    runtime?.workspaceId,
    runtimeInitializing,
    user?.id,
    visibleLocalProjectKeys,
    visibleMachineIds,
    ownedMachineIds,
    openLocalProjectMachineIds,
    myAccountId,
  ]);

  /* One compact line per SessionDetail render into the crash-report ring
     buffer (`session-render-trace.ts`): a React #185 report shows only where
     the nested-update limit tripped; this shows what oscillated. Consecutive
     identical lines collapse, so steady-state renders cost one repeat bump. */
  recordSessionRenderTrace(
    `detail s=${shortTraceId(sessionId)} tab=${urlTab ?? '∅'} active=${shortTraceId(
      activeTabSessionId
    )}${activeTabIsPendingChild ? '(pending)' : ''} children=[${visibleChildSessions
      .map((s) => shortTraceId(s.id))
      .join(
        ','
      )}] side=${workspaceSideSessions.length} archived=${archivedChildSessions.length} drafts=${
      draftTabs.length
    } meta=${activeSession ? 'y' : 'n'} presence=${sessionPresenceState} ready=${
      docMetaCacheReady ? 'y' : 'n'
    }`
  );

  const hostBotId = useHostBotId();
  const sidebarToggleButton = useMemo(
    () => (
      <Button
        type="button"
        variant="ghost"
        size="small"
        icon
        onClick={handleToggleSidebar}
        aria-label={
          isSidebarVisible
            ? t('sessions.sidebar.hide', 'Hide sidebar')
            : t('sessions.sidebar.show', 'Show sidebar')
        }
        className={
          stylex.props(detailStyles.shrink, !isSidebarVisible && detailStyles.sidebarToggleMargin)
            .className
        }
      >
        <CuidaSidebarExpandOutline
          {...stylex.props(detailStyles.icon16, detailStyles.rightPanelIcon)}
          aria-hidden="true"
        />
      </Button>
    ),
    [handleToggleSidebar, isSidebarVisible, t]
  );

  const desktopToolbar = useMemo<SessionChatToolbar | undefined>(() => {
    if (!activeSession) return undefined;
    return {
      container: desktopToolbarContainer,
      className: stylex.props(detailStyles.fillNoShrink).className,
      endSlot: (
        <>
          <TerminalDockToggleButton />
          {!isSidebarVisible ? sidebarToggleButton : null}
        </>
      ),
      actions: {
        onArchiveSession: handleArchiveCurrentSession,
        onRestoreSession: handleRestoreCurrentSession,
        onDeleteSession: canDeleteCurrentSession ? handleRequestDeleteCurrentSession : undefined,
        onOpenSearch: handleOpenSearch,
        onCopyConversationHistory: exportAllowed ? handleCopyConversationHistory : undefined,
        onForkAsText: activeDraftTab ? undefined : handleForkActiveTabAsText,
        onCopyUrl: (linkFormat) => handleCopyUrl(undefined, undefined, linkFormat),
        onRequestRename: canRenameCurrentSession ? handleRenameCurrentSession : undefined,
        onForkSession: canForkActiveTab ? handleForkCurrentSession : undefined,
        forkWorktreeAvailability: activeTabSession
          ? getForkWorktreeAvailability(activeTabSession)
          : 'hidden',
        forkNewSessionAvailable: activeTabSession
          ? getForkNewSessionAvailable(activeTabSession)
          : false,
        onForkWorktreeMenuOpen: activeTabSession
          ? () => {
              void resolveForkWorktreeAvailability(activeTabSession);
            }
          : undefined,
        forkingAssistantMessageId: activeTabSession
          ? forkController.getForkingTurnId(activeTabSession.id)
          : null,
        sharing: activeSessionSharing ?? undefined,
        onShareWithTeam: showSessionSharing
          ? () => handleRequestShareSession(activeSession)
          : undefined,
        onShareAsImage:
          activeDraftTab || !exportAllowed
            ? undefined
            : () => {
                void handleShareAsImage().catch((error: unknown) => {
                  console.error('Failed to load conversation for image sharing', error);
                  toast.error(t('sessions.shareImage.empty', 'No conversation to share'));
                });
              },
      },
    };
  }, [
    desktopToolbarContainer,
    isSidebarVisible,
    sidebarToggleButton,
    handleArchiveCurrentSession,
    handleRestoreCurrentSession,
    handleRequestDeleteCurrentSession,
    handleOpenSearch,
    exportAllowed,
    handleCopyConversationHistory,
    handleForkActiveTabAsText,
    handleCopyUrl,
    activeDraftTab,
    canRenameCurrentSession,
    handleRenameCurrentSession,
    activeTabSession,
    canForkActiveTab,
    handleForkCurrentSession,
    getForkWorktreeAvailability,
    getForkNewSessionAvailable,
    resolveForkWorktreeAvailability,
    forkController.getForkingTurnId,
    activeSessionSharing,
    showSessionSharing,
    handleRequestShareSession,
    activeSession,
    handleShareAsImage,
    t,
  ]);

  useEffect(() => {
    if (sessionPresenceState === 'loading') {
      return;
    }

    if (sessionPresenceState === 'not-found') {
      if (!fireDetailNotFoundOnce(sessionId)) {
        return;
      }
      capturePostHogEvent(postHog, 'session/detail_not_found', {
        workspace_id: currentWorkspaceId ?? null,
        session_id: sessionId,
        route_ready_ms: getDurationSinceMs(detailLoadStartMsRef.current),
        is_mobile: isMobile,
        runtime_initializing: runtimeInitializing,
        doc_meta_cache_ready: docMetaCacheReady,
      });
      return;
    }
  }, [
    currentWorkspaceId,
    docMetaCacheReady,
    fireDetailNotFoundOnce,
    isMobile,
    postHog,
    runtimeInitializing,
    sessionId,
    sessionPresenceState,
  ]);

  const mobileSurfaceResolved =
    isMobile && Boolean(activeSession) && sessionPresenceState === 'resolved';
  useLayoutEffect(() => {
    if (mobileSurfaceResolved) onMobilePresented?.(sessionId);
  }, [mobileSurfaceResolved, sessionId, onMobilePresented]);
  const detachedPanelBridgeRef = useRef<DetachedPanelWindowBridge | null>(null);

  if (sessionPresenceState === 'not-found') {
    return (
      <div {...stylex.props(detailStyles.rootFill)} data-window-session-ready={sessionId}>
        <SessionNotFound onBack={handleBackToList} />
      </div>
    );
  }

  if (sessionPresenceState === 'loading' || !activeSession) {
    const isReconnecting = controlConnectionState === 'reconnecting';
    return (
      <CollapsedSidebarShellFrame>
        <LoadingPlaceholder
          variant="content"
          title={
            isReconnecting
              ? t('sessions.route.reconnectingTitle', 'Reconnecting…')
              : t('sessions.route.loadingTitle', 'Loading session')
          }
          description={
            isReconnecting
              ? t(
                  'sessions.route.reconnectingDescription',
                  'Waiting for the workspace connection before loading this session.'
                )
              : t('sessions.route.loadingDescription', 'Preparing conversation history.')
          }
        />
      </CollapsedSidebarShellFrame>
    );
  }

  if (activeSession.parentSessionId && activeSession.parentSessionId !== sessionId) {
    return null;
  }

  /* The URL names a child tab whose meta has not reached this replica yet
     (a just-promoted draft, or a tab still syncing from another device).
     The tab STAYS active — bouncing to the parent is exactly the bug this
     replaces — and this surface holds the space until its meta arrives. */
  const pendingChildTabSurface = activeTabIsPendingChild ? (
    <div {...stylex.props(detailStyles.loading)}>
      {showPendingChildTabState ? (
        <>
          <Spinner
            diameter="calc(var(--spacing) * 5)"
            className={stylex.props(detailStyles.muted).className}
          />
          <p {...stylex.props(detailStyles.loadingText)}>
            {t('sessions.tabWaitingForSync', 'Waiting for this conversation to sync…')}
          </p>
          <Button variant="ghost" size="small" onClick={() => handleSessionTabSelect(sessionId)}>
            {t('sessions.tabBackToMain', 'Back to main conversation')}
          </Button>
        </>
      ) : null}
    </div>
  ) : null;

  const deleteConfirmDialog = (
    <Dialog.Root open={deleteConfirmOpen} onOpenChange={(open) => setDeleteConfirmOpen(open)}>
      <Dialog.Content xstyle={!isMobile && detailStyles.confirmSmall}>
        <Dialog.Header>
          <Dialog.Title>{t('archive.deleteConfirm.title', 'Delete permanently?')}</Dialog.Title>
          <Dialog.Description>
            {activeSession?.repoFullName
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
          <Button variant="secondary" onClick={() => setDeleteConfirmOpen(false)}>
            {t('common.cancel', 'Cancel')}
          </Button>
          <Button
            variant="destructive"
            onClick={() => {
              void handleConfirmDeleteCurrentSession();
            }}
          >
            {t('archive.delete', 'Delete permanently')}
          </Button>
        </Dialog.Footer>
      </Dialog.Content>
    </Dialog.Root>
  );

  const dirtyForkDialog = (
    <Dialog.Root
      open={forkController.dirtyForkConfirmation !== null}
      onOpenChange={(open) => {
        if (!open) forkController.cancelDirtyFork();
      }}
    >
      <Dialog.Content xstyle={!isMobile && detailStyles.confirmMedium}>
        <Dialog.Header>
          <Dialog.Title>{t('sessions.forkDirty.title', 'Uncommitted changes found')}</Dialog.Title>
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
  );

  const fileQuickOpenDialog = (
    <SessionFileQuickOpen
      open={isFileQuickOpenOpen}
      onOpenChange={handleFileQuickOpenChange}
      provider={activeSessionFileProvider}
      providerPending={activeSessionDiffOrTreePending}
      providerMessage={activeSessionFileProviderMessage}
      fallbackPaths={changeFilePaths}
      onOpenFile={handleOpenIndexedFile}
    />
  );

  const renderViewerTabContent = (
    tab: ViewerTab,
    className = stylex.props(detailStyles.rootFill).className,
    active = true,
    overrides?: {
      onOpenFile?: (filePath: string, options?: SessionDetailOpenFileOptions) => void;
      onOpenChangesDiff?: (filePath: string, filePaths: string[]) => void;
    }
  ) =>
    tab.type === 'attachment' ? (
      <SessionFileAttachmentPane
        key={`${activeSession.id}:${tab.id}`}
        file={tab.file}
        sessionId={tab.sessionId}
        active={active}
        className={className}
      />
    ) : tab.type === 'file' ? (
      <SessionFileContentView
        key={`${activeSession.id}:${tab.id}`}
        sessionId={activeSession.id}
        session={activeSession}
        filePath={tab.filePath}
        {...(tab.fileId === undefined ? {} : { fileId: tab.fileId })}
        startLine={tab.startLine}
        endLine={tab.endLine}
        focusRequestSeq={tab.focusRequestSeq}
        htmlPreviewRequestSeq={tab.htmlPreviewRequestSeq}
        saveRequestSeq={viewerTabSaveStates[tab.id]?.saveRequestSeq ?? 0}
        copyMarkdownRequestSeq={viewerTabSaveStates[tab.id]?.copyMarkdownRequestSeq ?? 0}
        sessionLinksEnabled={!!handleNavigateSession}
        defaultReadOnly={isMobile}
        preferNativeMarkdownSelection={isMobile}
        onAddSelectionToChat={
          activeSession.isArchived
            ? undefined
            : (selection) => {
                const chat = chatRefsMap.current.get(activeSession.id);
                return !closedConversationIds.has(activeSession.id) &&
                  chat &&
                  'addDocumentSelection' in chat
                  ? chat.addDocumentSelection(selection)
                  : false;
              }
        }
        fileProvider={activeSessionFileProvider}
        fileProviderPending={activeSessionFileProviderPending}
        fileProviderMessage={activeSessionFileProviderMessage}
        active={active}
        {...(activeSessionCodeCollabFiles.role === undefined
          ? {}
          : { fileProviderRole: activeSessionCodeCollabFiles.role })}
        onSaveStateChange={(state) => handleViewerTabSaveStateChange(tab.id, state)}
        visualAnnotationReferenceKeys={
          visualAnnotationReferenceKeysBySession[activeSession.id] ??
          EMPTY_VISUAL_ANNOTATION_REFERENCE_KEYS
        }
        onAddVisualAnnotationToChat={(reference) =>
          handleAddPreviewAnnotationToChat(activeSession.id, reference)
        }
        onToggleVisualAnnotationInChat={(reference) =>
          handleTogglePreviewAnnotationInChat(activeSession.id, reference)
        }
        onOpenDiff={
          changeFilePaths.some((changedPath) => arePathsEquivalent(changedPath, tab.filePath))
            ? (targetPath) =>
                (overrides?.onOpenChangesDiff ?? handleOpenChangesDiffFromFile)(
                  targetPath,
                  changeFilePaths
                )
            : undefined
        }
        onOpenFile={(target) => {
          const openOptions: SessionDetailOpenFileOptions = {
            pathKind: 'canonical',
            source: 'lsp',
            ...(target.line === undefined ? {} : { startLine: target.line + 1 }),
          };
          if (overrides?.onOpenFile) {
            overrides.onOpenFile(target.filePath, openOptions);
            return;
          }
          handleOpenFile(target.filePath, openOptions);
        }}
        className={className}
      />
    ) : (
      <SessionConversationDiffPanel
        active={active}
        sessionId={activeSession.id}
        turnId={tab.turnId}
        filePaths={tab.filePaths}
        focusFilePath={tab.focusFilePath}
        focusComment={tab.focusComment}
        focusRequestSeq={tab.focusRequestSeq}
        mode={tab.mode ?? 'conversation'}
        allChangesScopeSupported={allChangesScopeSupported}
        refreshToken={(tab.mode ?? 'conversation') === 'base' ? allChangesRefreshToken : undefined}
        refreshTrigger={
          (tab.mode ?? 'conversation') === 'base' ? visibleFileRefreshTrigger : undefined
        }
        fileDiffs={(tab.mode ?? 'conversation') === 'base' ? [] : resolveTurnFileDiffs(tab.turnId)}
        fileDiffsPending={!sessionDiffReady}
        session={activeSession}
        workspaceSession={workspaceOwnerSession}
        onSendToChat={handleAddCommentReferenceToActiveChatInput}
        commentReferenceKeys={activeCommentReferenceKeys}
        fileProvider={
          (tab.mode ?? 'conversation') === 'base' ||
          canOpenHistoricalDiffs ||
          activeSessionFileProviderRequested
            ? activeSessionFileProvider
            : null
        }
        fileProviderPending={
          (tab.mode ?? 'conversation') === 'base' ||
          canOpenHistoricalDiffs ||
          activeSessionFileProviderRequested
            ? activeSessionDiffOrTreePending
            : false
        }
        onOpenFile={
          overrides?.onOpenFile
            ? (filePath) =>
                overrides.onOpenFile!(filePath, {
                  pathKind: 'canonical',
                  source: 'diff_header',
                })
            : handleOpenFileFromDiff
        }
        className={className}
      />
    );

  // Mobile layout
  const panelParams = new URLSearchParams(panelSearch);
  const panelKey = panelParams.get('panel');
  const [pluginId, panelId] = panelKey?.split(':') ?? [];
  panelParams.delete('panel');
  const closePanel = () =>
    void router.navigate(
      buildPluginPanelCloseNavigation(router.state.location.pathname, panelParams)
    );
  const pluginPanel =
    workspaceSlug && currentWorkspaceId && pluginId && panelId ? (
      <PluginRoute
        workspaceName={workspaceSlug}
        pluginId={pluginId}
        id={panelId}
        kind="panel"
        machineId={activeSession.machineId}
        params={Object.fromEntries(panelParams)}
        target={{ session: eventRefs(currentWorkspaceId, activeSession).session }}
      />
    ) : null;
  if (isMobile) {
    const handleMobileSessionBack = () => {
      if (onMobileBack) {
        onMobileBack();
      } else if (workspaceSlug) {
        void router.navigate({
          to: '/$workspaceName/chat',
          params: { workspaceName: workspaceSlug },
        });
      }
    };

    // "…" menu sheet content (replaces the old dropdown; a flat sheet so the
    // Copy submenu can't overflow narrow screens). Info block first (machine +
    // branches / path — tap to copy), then the flat action list.
    const mobileMenuInfoRows: MobileSessionMenuInfoRow[] = [];
    if (sessionMachine?.name) {
      mobileMenuInfoRows.push({
        id: 'machine',
        icon: <Monitor {...stylex.props(detailStyles.icon14)} />,
        label: t('chat.mobileNewChat.machineLabel', 'Machine'),
        value: sessionMachine.name,
      });
    }
    if (mobileBranchInfo.showBranchInfo) {
      if (mobileBranchInfo.baseBranch) {
        mobileMenuInfoRows.push({
          id: 'base-branch',
          icon: <GitBranch {...stylex.props(detailStyles.icon14)} />,
          label: t('sessions.baseBranch', 'Base branch'),
          value: mobileBranchInfo.baseBranch,
          onCopy: () =>
            handleCopyText(
              mobileBranchInfo.baseBranch,
              t('sessions.baseBranchCopied', 'Base branch name copied to clipboard')
            ),
        });
      }
      if (
        mobileBranchInfo.currentBranch &&
        mobileBranchInfo.currentBranch !== mobileBranchInfo.baseBranch
      ) {
        mobileMenuInfoRows.push({
          id: 'current-branch',
          icon: <GitBranch {...stylex.props(detailStyles.icon14)} />,
          label: t('sessions.currentBranch', 'Current branch'),
          value: mobileBranchInfo.currentBranch,
          onCopy: () =>
            handleCopyText(
              mobileBranchInfo.currentBranch,
              t('sessions.currentBranchCopied', 'Current branch name copied to clipboard')
            ),
        });
      }
    } else if (mobileBranchInfo.localPath) {
      mobileMenuInfoRows.push({
        id: 'project-path',
        icon: <Folder {...stylex.props(detailStyles.icon14)} />,
        label: t('sessions.projectPath', 'Project path'),
        value: mobileBranchInfo.localPath,
        onCopy: () =>
          handleCopyText(
            mobileBranchInfo.localPath,
            t('sessions.projectPathCopied', 'Project path copied to clipboard')
          ),
      });
    }
    if (activeSessionSharing) {
      mobileMenuInfoRows.push({
        id: 'visibility',
        icon:
          activeSessionSharing.visibility === 'team' ? (
            <Users {...stylex.props(detailStyles.icon14)} />
          ) : activeSessionSharing.visibility === 'private' ? (
            <LockKeyhole {...stylex.props(detailStyles.icon14)} />
          ) : (
            <Spinner diameter="calc(var(--spacing) * 3.5)" />
          ),
        label: t('sessions.sharing.visibility', 'Visibility'),
        value: `${getSessionSharingLabel(t, activeSessionSharing)} — ${getSessionSharingDescription(t, activeSessionSharing)}`,
      });
    }

    const mobileMenuActions: MobileSessionMenuAction[] = [];
    if (!activeDraftTab) {
      mobileMenuActions.push({
        id: 'find',
        icon: <Search {...stylex.props(detailStyles.icon14)} />,
        label: t('sessions.findInConversation', 'Find in session'),
        onClick: handleOpenSearch,
      });
    }
    if (!activeSession?.isArchived) {
      if (canForkActiveTab && activeTabSession) {
        const pendingForkTurnId = forkController.getForkingTurnId(activeTabSession.id);
        const worktreeAvailability = getForkWorktreeAvailability(activeTabSession);
        const newSessionAvailable = getForkNewSessionAvailable(activeTabSession);
        if (worktreeAvailability === 'hidden' && !newSessionAvailable) {
          mobileMenuActions.push({
            id: 'fork',
            icon: pendingForkTurnId ? (
              <Spinner diameter="calc(var(--spacing) * 3.5)" />
            ) : (
              <GitFork {...stylex.props(detailStyles.icon14)} />
            ),
            label: t('sessions.forkSession', 'Fork session'),
            onClick: handleForkCurrentSession,
            disabled: pendingForkTurnId !== undefined,
          });
        } else {
          for (const option of getSessionForkDestinationOptions(t, worktreeAvailability, {
            newSessionAvailable,
          })) {
            mobileMenuActions.push({
              id: `fork-${option.id}`,
              icon:
                option.id === 'new-worktree' ? (
                  <WorktreeIcon className={stylex.props(detailStyles.icon14).className} />
                ) : option.id === 'new-session' ? (
                  <MessageSquarePlus {...stylex.props(detailStyles.icon14)} />
                ) : (
                  <Folder {...stylex.props(detailStyles.icon14)} />
                ),
              label: option.label,
              onClick: () => handleForkCurrentSession(option.id),
              disabled: pendingForkTurnId !== undefined || option.disabled,
            });
          }
        }
      }
      if (activeStatusTier && canManageActiveStatus) {
        const statusSessionId = activeSession.id;
        if (!activeFollowsParent)
          mobileMenuActions.push({
            id: 'later',
            icon: <Clock {...stylex.props(detailStyles.icon14)} />,
            label: t('sessions.contextMenu.snooze', 'Later'),
            onClick: () => setMobileLaterSheetOpen(true),
            separatorBefore: true,
          });
        if (activeStatusTier !== 'settled') {
          mobileMenuActions.push({
            id: 'settle',
            icon: <CircleCheck {...stylex.props(detailStyles.icon14)} />,
            label: t('sessions.contextMenu.settle', 'Settle'),
            onClick: () => mobileStatusActions.settle(statusSessionId),
            separatorBefore: activeFollowsParent,
          });
        }
        if (
          activeFollowsParent
            ? activeStatusTier === 'settled'
            : activeStatusTier !== 'focus' || (activeSession.isPinned && activeSession.pinSectionId)
        ) {
          mobileMenuActions.push({
            id: 'move-to-focus',
            icon: <Focus {...stylex.props(detailStyles.icon14)} />,
            label: t('sessions.contextMenu.moveToFocus', 'Move to Focus'),
            onClick: () => mobileStatusActions.moveToFocus(statusSessionId),
            separatorBefore: activeFollowsParent,
          });
        }
      }
      const canMoveMobileToSection = Boolean(
        activeSession &&
        !activeSession.isArchived &&
        !activeSession.parentSessionId &&
        !activeFollowsParent &&
        canManageMobilePinSections &&
        (canManageActiveStatus ||
          (activeSession.settledAt == null && activeSession.snoozedUntil == null))
      );
      if (canMoveMobileToSection) {
        mobileMenuActions.push({
          id: 'move-to-section',
          icon: <FolderInput {...stylex.props(detailStyles.icon14)} />,
          label: t('sidebar.pinSections.moveToSection', 'Move to Section'),
          onClick: () => setMobileSectionPickerOpen(true),
          separatorBefore: !(activeStatusTier && canManageActiveStatus),
        });
      }
      if (canRenameCurrentSession) {
        mobileMenuActions.push({
          id: 'rename',
          icon: <Pencil {...stylex.props(detailStyles.icon14)} />,
          label: t('sidebar.renameChat.title', 'Rename Chat'),
          onClick: handleRenameCurrentSession,
        });
      }
    }
    mobileMenuActions.push(
      {
        id: 'copy-path',
        icon: <Folder {...stylex.props(detailStyles.icon14)} />,
        label: t('sessions.copyPath', 'Copy path'),
        onClick: () =>
          handleCopyText(
            activeSessionWorkspacePath ?? '',
            t('sessions.workspacePathCopied', 'Session workspace path copied to clipboard')
          ),
        disabled: !activeSessionWorkspacePath,
        separatorBefore: true,
      },
      {
        id: 'copy-md',
        icon: <FileText {...stylex.props(detailStyles.icon14)} />,
        label: t('sessions.copyAsMarkdown', 'Copy as Markdown'),
        onClick: () => handleCopyConversationHistory(),
        disabled: !!activeDraftTab,
      }
    );
    mobileMenuActions.push({
      id: 'copy-url',
      icon: <Link {...stylex.props(detailStyles.icon14)} />,
      label: t('sessions.copyUrl', 'Copy URL'),
      onClick: () => {
        void handleCopyUrl();
      },
    });
    mobileMenuActions.push({
      id: 'copy-deeplink',
      icon: <SquareArrowOutUpRight {...stylex.props(detailStyles.icon14)} />,
      label: t('sessions.copyDeepLink', 'Copy deeplink'),
      onClick: () => {
        void handleCopyUrl(undefined, undefined, 'deeplink');
      },
    });
    // Share-as-image arms message selection inside the chat surface, so it is
    // only offered while that surface is the one on screen: a draft has no
    // conversation and a viewer tab covers the rows being picked.
    if (exportAllowed && !activeDraftTab && !hasActiveViewerTab) {
      mobileMenuActions.push({
        id: 'share-image',
        icon: <Image {...stylex.props(detailStyles.icon14)} />,
        label: t('sessions.shareAsImage', 'Share as image…'),
        onClick: () => {
          void handleShareAsImage().catch((error: unknown) => {
            console.error('Failed to load conversation for image sharing', error);
            toast.error(t('sessions.shareImage.empty', 'No conversation to share'));
          });
        },
      });
    }
    // Copy URL stays available for private sessions (the link still works for
    // the owner); sharing is a separate action shown only while the
    // conversation isn't team-visible.
    if (activeSessionSharing && activeSessionSharing.visibility !== 'team') {
      mobileMenuActions.push({
        id: 'share-with-team',
        icon:
          activeSessionSharing.visibility === 'unknown' ? (
            <Spinner diameter="calc(var(--spacing) * 3.5)" />
          ) : activeSessionSharing.privateReason === 'machine-not-registered' ? (
            <Monitor {...stylex.props(detailStyles.icon14)} />
          ) : activeSessionSharing.canManage ? (
            <Users {...stylex.props(detailStyles.icon14)} />
          ) : (
            <LockKeyhole {...stylex.props(detailStyles.icon14)} />
          ),
        label:
          activeSessionSharing.visibility === 'unknown'
            ? t('sessions.sharing.loadingAction', 'Checking sharing…')
            : activeSessionSharing.privateReason === 'machine-not-registered'
              ? t('sessions.sharing.registerDeviceToShare', 'Register this device before sharing')
              : activeSessionSharing.canManage
                ? t('sessions.sharing.shareWithTeam', 'Share with team…')
                : t('sessions.sharing.onlyOwnerCanShare', 'Only the device owner can share'),
        onClick: () => {
          handleRequestShareSession(activeSession);
        },
        disabled:
          activeSessionSharing.visibility === 'unknown' ||
          activeSessionSharing.privateReason === 'machine-not-registered' ||
          (activeSessionSharing.visibility === 'private' && !activeSessionSharing.canManage),
      });
    }
    if (
      activeTabSession &&
      !activeDraftTab &&
      !hasActiveViewerTab &&
      !activeTabSession.parentSessionId &&
      !activeTabSession.isArchived &&
      activeSessionSharing?.access !== 'read'
    ) {
      const currentParentId = resolveSidebarLogicalParentRowId(
        activeTabSession
      ) as SessionId | null;
      mobileMenuActions.push({
        id: 'set-parent-conversation',
        icon: <GitBranchPlus {...stylex.props(detailStyles.icon14)} />,
        label: currentParentId
          ? t('sessions.contextMenu.changeParentConversation', 'Change parent conversation…')
          : t('sessions.contextMenu.setParentConversation', 'Set parent conversation…'),
        onClick: () => {
          openParentPicker({
            sessionId: activeTabSession.id,
            sessionTitle: activeTabSession.title ?? '',
          });
        },
      });
      if (currentParentId) {
        mobileMenuActions.push({
          id: 'detach-parent-conversation',
          icon: <Unlink {...stylex.props(detailStyles.icon14)} />,
          label: t('sessions.contextMenu.detachFromParent', 'Detach as standalone'),
          onClick: () => {
            void setSessionParentConversation(activeTabSession.id, null).catch((error: unknown) =>
              toast.error(error instanceof Error ? error.message : String(error))
            );
          },
        });
      }
    }
    if (activeSession?.isArchived) {
      mobileMenuActions.push({
        id: 'restore',
        icon: <ArchiveRestore {...stylex.props(detailStyles.icon14)} />,
        label: t('archive.restore', 'Restore session'),
        onClick: () => {
          void handleRestoreCurrentSession();
        },
        separatorBefore: true,
      });
      if (canDeleteCurrentSession) {
        mobileMenuActions.push({
          id: 'delete',
          icon: <Trash2 {...stylex.props(detailStyles.icon14)} />,
          label: t('archive.delete', 'Delete permanently'),
          onClick: () => handleRequestDeleteCurrentSession(),
          destructive: true,
        });
      }
    } else {
      mobileMenuActions.push({
        id: 'archive',
        icon: <Archive {...stylex.props(detailStyles.icon14)} />,
        label: t('sessions.archive', 'Archive session'),
        onClick: () => {
          void handleArchiveActiveTab();
        },
        separatorBefore: true,
      });
    }

    // Floating frosted header: absolutely positioned over the conversation so
    // content scrolls UNDER it and gets frosted by the backdrop blur. The
    // scrim is 90% opaque: WKWebView often does not blur a sibling scroller,
    // and at 55% the transcript stayed sharp under the title. The
    // conversation scroll + viewer panels read `--conversation-top-inset` so
    // their content clears the header at rest (see ai-gui/view.tsx VList).
    const mobileHeaderInset = isNativeAppShell()
      ? 'calc(3rem + var(--safe-area-top, 0px))'
      : '3rem';
    return (
      // The slide / swipe-to-dismiss and the base layer beneath are owned by
      // `MobileWorkspaceStack` (this renders inside its Vaul right-drawer), so
      // here we only need the session's own flex column.
      <PrLinkProvider
        onOpenPrTab={
          hasHostedGitHub || canUseGitHubMachinePrRpc || canUseGitLabMrRpc
            ? handleOpenPrTab
            : undefined
        }
        canOpenPrTab={canOpenPrTabTarget}
        canForceOpenPrTab={canForceOpenPrTabTarget}
      >
        <div
          {...stylex.props(
            detailStyles.conversationPage,
            detailStyles.conversationTopInset(mobileHeaderInset)
          )}
        >
          <AdaptiveMobileSessionHeader
            pluginActions={
              <>
                {currentWorkspaceId && (
                  <PluginSessionActions
                    session={eventRefs(currentWorkspaceId, activeSession).session}
                  />
                )}
                {pluginPanel && (
                  <MobilePluginContainer close={closePanel} title={pluginPanelTitle}>
                    {pluginPanel}
                  </MobilePluginContainer>
                )}
              </>
            }
            inset={mobileHeaderInset}
            onBack={handleMobileSessionBack}
            onTabs={() => setMobileTabSheetOpen(true)}
            onMore={() => setMobileMenuSheetOpen(true)}
            hasUnread={hasBackgroundUnread(mobileConversations)}
            title={
              <MobileProjectInfo
                session={activeSession}
                localProjectMeta={resolvedLocalProjectMeta}
                isSyncing={activeSessionDocIsSyncing}
              />
            }
          />
          <MobileSessionTabSheet
            open={mobileTabSheetOpen}
            onOpenChange={setMobileTabSheetOpen}
            conversations={mobileConversations}
            archivedConversations={mobileArchivedConversations}
            viewers={mobileViewers}
            onSelectConversation={handleSessionTabSelect}
            onNewConversation={isWorkspaceArchived ? undefined : handleNewTab}
            onSelectViewer={handleMobileViewerSelect}
            onRestoreConversation={handleMobileRestoreConversation}
            onCloseConversation={(id) => {
              void handleTabClose(id);
            }}
          />
          <MobileLaterSheet
            open={mobileLaterSheetOpen}
            onOpenChange={setMobileLaterSheetOpen}
            title={activeSession.title ?? undefined}
            nowMs={getServerNow()}
            onPick={(until) => mobileStatusActions.snooze(activeSession.id, until)}
          />
          {!activeSession.isArchived ? (
            <>
              <MobileSessionMenuSheet
                open={mobileSectionPickerOpen}
                onOpenChange={setMobileSectionPickerOpen}
                title={t('sidebar.pinSections.moveToSection', 'Move to Section')}
                infoRows={[]}
                actions={(() => {
                  const currentSectionId = resolveSessionPinSectionId(
                    activeSession,
                    mobilePinSections
                  );
                  return [
                    {
                      id: 'section:default',
                      icon: <Pin {...stylex.props(detailStyles.icon14)} />,
                      label: t('chat.mobileHome.groupLabels.pinned', 'Pinned'),
                      disabled: currentSectionId === null,
                      onClick: () => {
                        void moveMobileSessionToSection(activeSession.id, null).catch(
                          mobileStatusActions.report
                        );
                      },
                    },
                    ...mobilePinSections.map((section) => ({
                      id: `section:${section.id}`,
                      icon: <FolderInput {...stylex.props(detailStyles.icon14)} />,
                      label: section.name,
                      disabled: currentSectionId === section.id,
                      onClick: () => {
                        void moveMobileSessionToSection(activeSession.id, section.id).catch(
                          mobileStatusActions.report
                        );
                      },
                    })),
                    ...(canManageMobilePinSections
                      ? [
                          {
                            id: 'section:new',
                            icon: <Plus {...stylex.props(detailStyles.icon14)} />,
                            label: t('sidebar.pinSections.newSection', 'New Section…'),
                            onClick: () => setMobileNewSectionOpen(true),
                            separatorBefore: true,
                          },
                        ]
                      : []),
                  ];
                })()}
              />
              <MobileSectionNameSheet
                open={mobileNewSectionOpen}
                onOpenChange={setMobileNewSectionOpen}
                heading={t('sidebar.pinSections.createTitle', 'New Section')}
                initialName=""
                onSubmit={(name) => {
                  void createMobileSectionAndMove(activeSession.id, name).catch(
                    mobileStatusActions.report
                  );
                }}
              />
            </>
          ) : null}
          <SessionShareMobileMenu
            key={`${currentWorkspaceId}:${activeTabSessionId}`}
            workspaceId={currentWorkspaceId}
            session={activeDraftTab || hasActiveViewerTab ? null : activeTabSession}
            open={mobileMenuSheetOpen}
            onOpenChange={setMobileMenuSheetOpen}
            infoRows={mobileMenuInfoRows}
            actions={
              exportAllowed
                ? mobileMenuActions
                : mobileMenuActions.filter(
                    (action) => action.id !== 'copy-md' && action.id !== 'share-image'
                  )
            }
            owner={
              isMultiMemberWorkspace && !activeSession.isArchived
                ? {
                    members: workspaceMembers,
                    getDisabledReason: (userId) => getOwnerAccessReason(activeSession, userId),
                    ownerUserId: activeSession.userId,
                    onSelect: (userId) => {
                      void handleTransferSessionOwner(activeSession.id, userId);
                    },
                  }
                : undefined
            }
          />
          <div
            id={mobileSkipTargetId}
            role="main"
            tabIndex={-1}
            className={stylex.props(detailStyles.mobileContent).className}
          >
            {/* Keep inactive tabs mounted for fast switching; only the active tab holds room sync. */}
            {[activeSession, ...visibleChildSessions].map((tabSession) => {
              const isActive = !hasActiveViewerTab && tabSession.id === activeTabSessionId;
              const isOptimisticTarget = forkController.isOptimisticFork(tabSession.id);
              const externalHistoryRefresh = externalHistoryRefreshBySessionId[tabSession.id];
              const externalHistoryProviderLabel = externalHistoryRefresh
                ? getExternalHistoryProviderLabel(externalHistoryRefresh.provider)
                : undefined;
              return (
                <div
                  key={tabSession.id}
                  className={
                    stylex.props(isActive ? detailStyles.rootFill : detailStyles.hiddenFill)
                      .className
                  }
                  aria-hidden={!isActive}
                >
                  <SessionChatSurface
                    registerChatRef={setChatTabRef}
                    claimNavigationFocus={
                      isActive && tabSession.id === sessionId ? claimNavigationFocus : undefined
                    }
                    session={tabSession}
                    workspaceSession={activeSession}
                    className={stylex.props(detailStyles.rootFill).className}
                    hideHeader
                    syncEnabled={isActive || isOptimisticTarget}
                    isVisible={isActive}
                    isChildTab={tabSession.id !== sessionId}
                    isExternalHistoryRefreshing={externalHistoryRefresh !== undefined}
                    externalHistoryProviderLabel={externalHistoryProviderLabel}
                    messageFileDiffEntriesByTurn={
                      tabSession.id === activeSessionTabId
                        ? messageFileDiffEntriesByTurn
                        : undefined
                    }
                    onFileDiffClick={handleOpenFileDiffMobileForChat}
                    onFilePathClick={handleOpenFile}
                    onOpenHtmlFile={handleOpenHtmlFile}
                    onNavigateToComment={handleNavigateToCommentMobile}
                    onCommentReferencesChange={getCommentReferencesChangeHandler(tabSession.id)}
                    onVisualAnnotationReferencesChange={getVisualAnnotationReferencesChangeHandler(
                      tabSession.id
                    )}
                    onVisualAnnotationReferencesSubmitted={getVisualAnnotationReferencesSubmittedHandler(
                      tabSession.id
                    )}
                    onOpenPrTab={handleOpenPrTab}
                    onOpenAllChanges={handleOpenAllChanges}
                    onOpenIosSimulator={() => handleOpenIosSimulator()}
                    onOpenAndroidEmulator={() => handleOpenAndroidEmulator()}
                    onOpenBrowser={
                      previewAllowed ? () => handleOpenBrowser(tabSession.id, true) : undefined
                    }
                    onOpenExistingBrowser={() => handleOpenBrowser(tabSession.id, false)}
                    changesDiffStat={changesDiffStat}
                    onForkLastAssistant={
                      canForkSession(tabSession) && !isOptimisticTarget
                        ? (turnId, destination, draft) =>
                            handleForkDestination(tabSession, turnId, destination, draft)
                        : undefined
                    }
                    forkWorktreeAvailability={getForkWorktreeAvailability(tabSession)}
                    forkNewSessionAvailable={getForkNewSessionAvailable(tabSession)}
                    forkingAssistantMessageId={forkController.getForkingTurnId(tabSession.id)}
                    onNavigateSession={handleNavigateSession}
                    onRetryOptimisticFork={forkController.retryFork}
                    onDismissOptimisticFork={forkController.dismissFork}
                  />
                </div>
              );
            })}
            {draftTabs.map((draft) => {
              const isActive = !hasActiveViewerTab && draft.id === activeTabSessionId;
              return (
                <div
                  key={draft.id}
                  className={
                    stylex.props(isActive ? detailStyles.rootFill : detailStyles.hiddenFill)
                      .className
                  }
                  aria-hidden={!isActive}
                >
                  <DraftSessionChatInterface
                    ref={(el) => setChatTabRef(draft.id, el)}
                    draft={draft}
                    parentSession={activeSession}
                    isRepoPublic={activeSessionLinkedRepo?.isPublic}
                    isRepoLinked={activeSessionIsRepoLinked}
                    changesDiffStat={changesDiffStat}
                    onOpenAllChanges={stableOpenAllChanges}
                    commandsEnabled={isActive}
                    onDraftChange={handleDraftChange}
                    onSendDraft={handleSendDraft}
                    onCommentReferencesChange={getCommentReferencesChangeHandler(draft.id)}
                  />
                </div>
              );
            })}
            {!hasActiveViewerTab ? pendingChildTabSurface : null}
            {/* Viewer content — shown when a viewer tab is active (mobile). Solid
              top padding (not scroll-under) so viewer toolbars clear the
              floating frosted header. */}
            {viewerTabs
              .filter((tab) => tab.type !== 'file')
              .map((tab) => {
                const isActive = tab.id === effectiveActiveViewerTabId;
                return (
                  <div
                    key={tab.id}
                    {...stylex.props(
                      isActive ? detailStyles.rootFill : detailStyles.hiddenFill,
                      detailStyles.mobileViewerInset
                    )}
                    aria-hidden={!isActive}
                  >
                    {renderViewerTabContent(
                      tab,
                      stylex.props(detailStyles.rootFill).className,
                      isActive
                    )}
                  </div>
                );
              })}
          </div>

          {/* Mobile diff sheet */}
          <SessionMobileDiffDrawer
            open={mobileDiffState !== null}
            onOpenChange={(open) => !open && handleCloseMobileDiff()}
            view={mobileDiffState?.view}
            onBackToFiles={mobileDiffState?.mode === 'base' ? handleBackToMobileChanges : undefined}
            changes={{
              ready: changesReady,
              synced: changesSynced,
              unavailableMessage: changesUnavailableMessage,
              hasMoreChanges: changesHasMore,
              loadingMoreChanges: changesLoadingMore,
              incompleteChanges: changesIncomplete,
              onLoadMoreChanges: loadMoreChanges,
              onRefreshChanges: refreshChangesNow,
              changeEntries,
              changeFilePaths,
              onOpenChangesDiff: handleSelectMobileChange,
            }}
          >
            {mobileDiffState && (
              <SessionConversationDiffPanel
                active={mobileDiffState.view === undefined || mobileDiffState.view === 'diff'}
                sessionId={activeSession.id}
                turnId={mobileDiffState.turnId}
                filePaths={mobileDiffState.filePaths}
                focusFilePath={mobileDiffState.focusFilePath}
                focusComment={mobileDiffState.focusComment}
                focusRequestSeq={mobileDiffState.focusRequestSeq}
                mode={mobileDiffState.mode ?? 'conversation'}
                allChangesScopeSupported={allChangesScopeSupported}
                refreshToken={
                  (mobileDiffState.mode ?? 'conversation') === 'base'
                    ? allChangesRefreshToken
                    : undefined
                }
                refreshTrigger={
                  (mobileDiffState.mode ?? 'conversation') === 'base'
                    ? visibleFileRefreshTrigger
                    : undefined
                }
                fileDiffs={
                  (mobileDiffState.mode ?? 'conversation') === 'base'
                    ? []
                    : resolveTurnFileDiffs(mobileDiffState.turnId)
                }
                fileDiffsPending={!sessionDiffReady}
                session={activeSession}
                workspaceSession={workspaceOwnerSession}
                onSendToChat={handleAddCommentReferenceToActiveChatInput}
                commentReferenceKeys={activeCommentReferenceKeys}
                fileProvider={
                  (mobileDiffState.mode ?? 'conversation') === 'base' ||
                  canOpenHistoricalDiffs ||
                  activeSessionFileProviderRequested
                    ? activeSessionFileProvider
                    : null
                }
                fileProviderPending={
                  (mobileDiffState.mode ?? 'conversation') === 'base' ||
                  canOpenHistoricalDiffs ||
                  activeSessionFileProviderRequested
                    ? activeSessionDiffOrTreePending
                    : false
                }
                onOpenFile={handleOpenFileFromDiff}
                className={stylex.props(detailStyles.rootFill).className}
              />
            )}
          </SessionMobileDiffDrawer>
          {viewerTabs
            .filter((tab): tab is Extract<ViewerTab, { type: 'file' }> => tab.type === 'file')
            .map((tab) => {
              const open = mobileFileViewerOpen && mobileFileViewerTabId === tab.id;
              return (
                <MobileFileViewerDrawer
                  key={tab.id}
                  open={open}
                  onOpenChange={(nextOpen) => {
                    if (mobileFileViewerTabId === tab.id) {
                      setMobileFileViewerOpen(nextOpen);
                    }
                  }}
                  filePath={tab.filePath}
                  onCopyPath={() =>
                    handleCopyText(
                      tab.filePath,
                      t('sessions.fileViewer.pathCopied', 'File path copied')
                    )
                  }
                  onCopyMarkdown={
                    isSessionMarkdownPath(tab.filePath)
                      ? () => {
                          setViewerTabSaveStates((prev) => {
                            const previous = prev[tab.id] ?? EMPTY_VIEWER_TAB_SAVE_STATE;
                            return {
                              ...prev,
                              [tab.id]: {
                                ...previous,
                                copyMarkdownRequestSeq: previous.copyMarkdownRequestSeq + 1,
                              },
                            };
                          });
                        }
                      : undefined
                  }
                >
                  {renderViewerTabContent(tab, stylex.props(detailStyles.rootFill).className, open)}
                </MobileFileViewerDrawer>
              );
            })}
          {/* Mobile Files full-screen drawer — the counterpart of the desktop
           Files side panel, which the mobile branch never renders. Opened from
           the tab sheet's Files viewer entry.

           Back layering (deliberate, and it falls out of the z-indexes): inside
           a folder the browser mounts its own edge zone at z-60, so an edge
           swipe pops one directory level; at the root it mounts none, leaving
           only `VaulDrawerBody`'s z-30 strip, so the same gesture closes the
           drawer. That is the iOS drill-out order — keep the two z values apart
           if either zone moves.

           Files open through `handleOpenFile` (the browser's `onOpenFile`
           delegate) rather than the browser's built-in preview, so a file
           reached from the tree lands in the same viewer tab — with save, LSP
           and tab persistence — as one tapped in the conversation. */}
          <Drawer
            direction="right"
            repositionInputs={isNativeAppShell()}
            open={mobileFilesBrowserOpen}
            onOpenChange={setMobileFilesBrowserOpen}
          >
            <DrawerContent
              nativeKeyboardInset
              width="full"
              xstyle={detailStyles.fullDrawer}
              data-sidebar-swipe-open-disabled
            >
              <DrawerTitle className={stylex.props(detailStyles.srOnly).className}>
                {t('sessions.detailTabs.files', 'Files')}
              </DrawerTitle>
              <VaulDrawerBody topInset={MOBILE_DRAWER_HEADER_INSET}>
                <div {...stylex.props(detailStyles.columnFill)}>
                  <header {...stylex.props(detailStyles.mobileDrawerHeader)}>
                    <Button
                      type="button"
                      variant="ghost"
                      icon
                      width="calc(var(--spacing) * 11)"
                      height="calc(var(--spacing) * 11)"
                      xstyle={detailStyles.touchBackButton}
                      /* Same order as the edge swipe: pop a directory level
                       first, close the drawer only at the root. */
                      onClick={() => {
                        if (mobileFilesBrowserRef.current?.canGoBack()) {
                          mobileFilesBrowserRef.current.goBack();
                          return;
                        }
                        setMobileFilesBrowserOpen(false);
                      }}
                      aria-label={t('common.back', 'Back')}
                    >
                      <ArrowLeft {...stylex.props(detailStyles.icon16)} />
                    </Button>
                    <span {...stylex.props(detailStyles.mobileTitle)}>
                      {t('sessions.detailTabs.files', 'Files')}
                    </span>
                  </header>
                  <div {...stylex.props(detailStyles.relativeFill)}>
                    <MobileProjectFileBrowser
                      ref={mobileFilesBrowserRef}
                      provider={activeSessionFileProvider}
                      pending={activeSessionDiffOrTreePending}
                      message={activeSessionFileProviderMessage}
                      onOpenFile={(filePath) => {
                        setMobileFilesBrowserOpen(false);
                        handleOpenIndexedFile(filePath);
                      }}
                      /* No bottom tab bar over this drawer — only the safe area
                       needs clearing. */
                      bottomTabBarVisible={false}
                    />
                  </div>
                </div>
              </VaulDrawerBody>
            </DrawerContent>
          </Drawer>
          {/* Mobile PR full-screen drawer. Edge-only interactive back: Vaul drives
           the drag but only from the left-edge zone (the body is wrapped in
           `data-vaul-no-drag`), so PR diffs scroll horizontally without dragging
           the drawer toward dismissal. The zone clears the fixed header so the
           back button stays tappable. See mobile-workspace-stack.tsx. */}
          {/* Keyboard handling is owned by ui/drawer.tsx: a native keyboard
           inset on iOS and the live viewport inset on other shells. Mobile web
           uses browser resizing; see mobile-workspace-stack.tsx. */}
          <Drawer
            direction="right"
            repositionInputs={isNativeAppShell()}
            open={Boolean(
              urlPrNumber &&
              activePrTab &&
              matchesPrTabUrl(activePrTab, urlPrNumber, urlPrRepo, urlPrBaseUrl)
            )}
            onOpenChange={(open) => {
              if (!open) handleClosePrTab();
            }}
          >
            <DrawerContent
              nativeKeyboardInset
              width="full"
              xstyle={detailStyles.fullDrawer}
              data-sidebar-swipe-open-disabled
            >
              <DrawerTitle className={stylex.props(detailStyles.srOnly).className}>
                {activePrTab?.provider === 'gitlab'
                  ? t('sessions.detailTabs.mergeRequest', 'Merge Request')
                  : t('sessions.detailTabs.pullRequest', 'Pull Request')}
              </DrawerTitle>
              <VaulDrawerBody topInset={MOBILE_DRAWER_HEADER_INSET}>
                {activePrTab &&
                  matchesPrTabUrl(activePrTab, urlPrNumber, urlPrRepo, urlPrBaseUrl) && (
                    <PrTabContainer
                      key={prTabKey(activePrTab)}
                      provider={activePrTab.provider}
                      baseUrl={activePrTab.provider === 'gitlab' ? activePrTab.baseUrl : undefined}
                      machineId={activeSessionMachineId}
                      sessionId={activePrTab.isAssociated ? prSessionId : undefined}
                      actionSessionId={activePrTab.isCurrentWorkPr ? activeSessionTabId : null}
                      repoFullName={activePrTab.repoFullName}
                      prNumber={activePrTab.prNumber}
                      headCommitSha={activePrTab.headCommitSha}
                      className={stylex.props(detailStyles.rootFill).className}
                      leadingSlot={
                        <Button
                          type="button"
                          variant="ghost"
                          icon
                          width="calc(var(--spacing) * 11)"
                          height="calc(var(--spacing) * 11)"
                          xstyle={detailStyles.touchBackButton}
                          onClick={handleClosePrTab}
                          aria-label={t('common.back', 'Back')}
                        >
                          <ArrowLeft {...stylex.props(detailStyles.icon16)} />
                        </Button>
                      }
                    />
                  )}
              </VaulDrawerBody>
            </DrawerContent>
          </Drawer>
          {/* Mobile Browser full-screen drawer — same stack as session ↔ PR:
           right-sliding Vaul surface over the conversation, edge-swipe / back
           to reveal the layer beneath. Do NOT portal a sibling `fixed z-50`
           panel to `document.body`: the session itself is already a Vaul
           drawer at the same z-index, so the browser ends up underneath the
           conversation (invisible until the session drawer closes and flashes
           a few frames). Managed preview iframes survive remount via
           `managed-preview-frame-cache.ts`. */}
          {/* Keyboard handling is owned by ui/drawer.tsx: a native keyboard
           inset on iOS and the live viewport inset on other shells. Mobile web
           uses browser resizing; see mobile-workspace-stack.tsx. */}
          <Drawer
            direction="right"
            repositionInputs={isNativeAppShell()}
            open={Boolean(previewAllowed && urlBrowser && activeBrowserSession)}
            onOpenChange={(open) => {
              if (!open) handleCloseBrowserTab();
            }}
          >
            <DrawerContent
              nativeKeyboardInset
              width="full"
              xstyle={detailStyles.fullDrawer}
              data-sidebar-swipe-open-disabled
            >
              <DrawerTitle className={stylex.props(detailStyles.srOnly).className}>
                {t('sessions.browser.title', 'Browser')}
              </DrawerTitle>
              <VaulDrawerBody topInset={MOBILE_DRAWER_HEADER_INSET}>
                {activeBrowserSession && (
                  <SessionBrowserPanel
                    session={activeBrowserSession}
                    active={Boolean(urlBrowser)}
                    className={stylex.props(detailStyles.rootFill).className}
                    candidateNavigationRequestId={
                      browserCandidateNavigationRequest?.sessionId === activeBrowserSession.id
                        ? browserCandidateNavigationRequest.id
                        : 0
                    }
                    onCandidateNavigationRequestHandled={
                      handleBrowserCandidateNavigationRequestHandled
                    }
                    visualAnnotationReferenceKeys={
                      visualAnnotationReferenceKeysBySession[activeBrowserSession.id] ??
                      EMPTY_VISUAL_ANNOTATION_REFERENCE_KEYS
                    }
                    onAddVisualAnnotationToChat={(reference) =>
                      handleAddPreviewAnnotationToChat(activeBrowserSession.id, reference)
                    }
                    onToggleVisualAnnotationInChat={(reference) =>
                      handleTogglePreviewAnnotationInChat(activeBrowserSession.id, reference)
                    }
                    onAddSelectionToChat={
                      activeBrowserSession.isArchived
                        ? undefined
                        : (selection) => {
                            const chat = chatRefsMap.current.get(activeBrowserSession.id);
                            return !closedConversationIds.has(activeBrowserSession.id) &&
                              chat &&
                              'addDocumentSelection' in chat
                              ? chat.addDocumentSelection(selection)
                              : false;
                          }
                    }
                    leadingSlot={
                      <Button
                        type="button"
                        variant="ghost"
                        icon
                        width="calc(var(--spacing) * 11)"
                        height="calc(var(--spacing) * 11)"
                        xstyle={detailStyles.touchBackButton}
                        onClick={handleCloseBrowserTab}
                        aria-label={t('common.back', 'Back')}
                      >
                        <ArrowLeft {...stylex.props(detailStyles.icon16)} />
                      </Button>
                    }
                  />
                )}
              </VaulDrawerBody>
            </DrawerContent>
          </Drawer>
          {/* Mobile iOS Simulator drill: the same right-sliding layer as Browser,
           with its own `?simulator=1` state. */}
          <Drawer
            direction="right"
            repositionInputs={isNativeAppShell()}
            open={Boolean(urlSimulator && activeIosSimulatorSession)}
            onOpenChange={(open) => {
              if (!open) handleCloseIosSimulator();
            }}
          >
            <DrawerContent
              nativeKeyboardInset
              width="full"
              xstyle={detailStyles.fullDrawer}
              data-sidebar-swipe-open-disabled
            >
              <DrawerTitle className={stylex.props(detailStyles.srOnly).className}>
                {t('sessions.detailTabs.iosSimulator', 'iOS Simulator')}
              </DrawerTitle>
              <VaulDrawerBody topInset={MOBILE_DRAWER_HEADER_INSET}>
                {activeIosSimulatorSession && (
                  <SessionIosSimulatorPanel
                    session={activeIosSimulatorSession}
                    active={Boolean(urlSimulator)}
                    controlsLayout="menu"
                    onAttachScreenshot={(file) =>
                      handleAttachSimulatorScreenshot(activeIosSimulatorSession.id, file)
                    }
                    leadingSlot={
                      <Button
                        type="button"
                        variant="ghost"
                        icon
                        width="calc(var(--spacing) * 11)"
                        height="calc(var(--spacing) * 11)"
                        xstyle={detailStyles.touchBackButton}
                        onClick={handleCloseIosSimulator}
                        aria-label={t('common.back', 'Back')}
                      >
                        <ArrowLeft {...stylex.props(detailStyles.icon16)} />
                      </Button>
                    }
                  />
                )}
              </VaulDrawerBody>
            </DrawerContent>
          </Drawer>
          {/* Android owns its mobile drawer independently of iOS and Browser. */}
          <Drawer
            direction="right"
            repositionInputs={isNativeAppShell()}
            open={Boolean(androidEmulatorOpen && activeAndroidEmulatorSession)}
            onOpenChange={(open) => {
              if (!open) setAndroidEmulatorOpen(false);
            }}
          >
            <DrawerContent
              nativeKeyboardInset
              width="full"
              xstyle={detailStyles.fullDrawer}
              data-sidebar-swipe-open-disabled
            >
              <DrawerTitle className={stylex.props(detailStyles.srOnly).className}>
                {t('sessions.detailTabs.androidEmulator', 'Android Emulator')}
              </DrawerTitle>
              <VaulDrawerBody topInset={MOBILE_DRAWER_HEADER_INSET}>
                {activeAndroidEmulatorSession && (
                  <SessionDevicePreviewPanel
                    platform="android"
                    session={activeAndroidEmulatorSession}
                    active={Boolean(androidEmulatorOpen)}
                    controlsLayout="menu"
                    onAttachScreenshot={(file) =>
                      handleAttachSimulatorScreenshot(activeAndroidEmulatorSession.id, file)
                    }
                    leadingSlot={
                      <Button
                        type="button"
                        variant="ghost"
                        icon
                        width="calc(var(--spacing) * 11)"
                        height="calc(var(--spacing) * 11)"
                        xstyle={detailStyles.touchBackButton}
                        onClick={() => setAndroidEmulatorOpen(false)}
                        aria-label={t('common.back', 'Back')}
                      >
                        <ArrowLeft {...stylex.props(detailStyles.icon16)} />
                      </Button>
                    }
                  />
                )}
              </VaulDrawerBody>
            </DrawerContent>
          </Drawer>
          {fileQuickOpenDialog}
          {deleteConfirmDialog}
          {dirtyForkDialog}
          <SessionShareDialog
            open={showSessionSharing && pendingSessionShare != null}
            sessionTitle={
              pendingSessionShare?.session.title?.trim() ||
              t('sessions.untitled', 'Untitled session')
            }
            state={showSessionSharing ? (pendingSessionShare?.sharing ?? null) : null}
            onOpenChange={(open) => {
              if (!open) setPendingSessionShare(null);
            }}
            onConfirm={handleConfirmSessionShare}
          />
          <RenameSessionDialog
            target={renameDialogTarget}
            onClose={() => setRenameDialogTarget(null)}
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
        </div>
      </PrLinkProvider>
    );
  }

  // Viewers and side chats render their own absolutely positioned surfaces on
  // top; the fixed-panel body only shows when neither owns the panel.
  const showFixedSidePanelBody =
    effectiveActiveViewerTabId === null && effectiveActiveSideSessionId === null;

  const renderSingletonPanelContent = (
    kind: SingletonSidePanelKind,
    visible: boolean,
    overrides?: {
      onOpenFile?: (filePath: string) => void;
      onOpenChangesDiff?: (filePath: string, filePaths: string[]) => void;
    }
  ): ReactNode => {
    if (kind === 'sub-conversations') {
      return visible ? (
        <SubConversationsPanel sessionId={sessionId} onOpenSession={handleNavigateSession} />
      ) : null;
    }
    if (kind === 'files') {
      return (
        <FileTreeView
          session={activeSession}
          handleOpenFile={overrides?.onOpenFile ?? handleOpenIndexedFile}
          fileProvider={activeSessionFileProvider}
          fileProviderPending={activeSessionDiffOrTreePending}
          fileProviderMessage={activeSessionFileProviderMessage}
          autoCodeCollab={false}
          fileMenuItems={activeSessionFileActions.menuItems}
          changedFilePaths={changeFilePaths}
          isVisible={visible}
          refreshTrigger={visibleFileRefreshTrigger}
          // Opening a file selects its viewer tab, which unmounts this tree. Key
          // its expanded folders per session so returning to Files restores them.
          viewStateKey={`session-files:${activeSession.id}`}
        />
      );
    }
    if (kind === 'pr' && activePrTab) {
      return (
        <PrTabContainer
          key={prTabKey(activePrTab)}
          provider={activePrTab.provider}
          baseUrl={activePrTab.provider === 'gitlab' ? activePrTab.baseUrl : undefined}
          machineId={activeSessionMachineId}
          sessionId={activePrTab.isAssociated ? prSessionId : undefined}
          actionSessionId={activePrTab.isCurrentWorkPr ? activeSessionTabId : null}
          repoFullName={activePrTab.repoFullName}
          prNumber={activePrTab.prNumber}
          headCommitSha={activePrTab.headCommitSha}
          className={stylex.props(detailStyles.background).className}
          // The side panel stays mounted while collapsed, so GitHub polling has
          // to be paused explicitly — same signal SessionBrowserPanel takes.
          visible={visible}
        />
      );
    }
    if (kind === 'changes') {
      return (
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
          onOpenChangesDiff={overrides?.onOpenChangesDiff ?? handleOpenChangesDiff}
        />
      );
    }
    return null;
  };

  const nonBrowserSidebarContent =
    activeSidebarTabKind && isSingletonSidePanelKind(activeSidebarTabKind)
      ? renderSingletonPanelContent(
          activeSidebarTabKind,
          showFixedSidePanelBody && isSidebarVisible
        )
      : null;

  const fixedPanelSplitVisible =
    effectiveSidePanelSplit !== null &&
    activeSidebarTab !== null &&
    (effectiveSidePanelSplit[0] === activeSidebarTab ||
      effectiveSidePanelSplit[1] === activeSidebarTab);
  const getFixedPanelPlacement = (tabId: string): 'full' | 'start' | 'end' | 'hidden' => {
    if (
      fixedPanelSplitVisible &&
      effectiveSidePanelSplit !== null &&
      (effectiveSidePanelSplit[0] === tabId || effectiveSidePanelSplit[1] === tabId)
    ) {
      return effectiveSidePanelSplit[0] === tabId ? 'start' : 'end';
    }
    return activeSidebarTab === tabId ? 'full' : 'hidden';
  };
  const getFixedPanelFillClassName = (placement: ReturnType<typeof getFixedPanelPlacement>) =>
    stylex.props(
      detailStyles.absoluteFill,
      !sidePanelSplitResizing && detailStyles.splitSlide,
      placement === 'start' && detailStyles.splitStart,
      placement === 'end' && detailStyles.splitEnd,
      placement === 'hidden' && detailStyles.invisibleFill
    ).className;

  const renderDevicePreviewSurface = (
    kind: SplittableSidePanelKind,
    instanceId: string,
    active: boolean
  ): ReactNode => {
    const isIos = kind === 'ios-simulator';
    const deviceSession = isIos ? activeIosSimulatorSession : activeAndroidEmulatorSession;
    if (!deviceSession) return null;
    const isPrimary = isIos
      ? instanceId === primaryIosSimulatorTabId
      : instanceId === primaryAndroidEmulatorTabId;
    return (
      <SessionDevicePreviewPanel
        platform={isIos ? 'ios' : 'android'}
        session={deviceSession}
        instanceId={instanceId}
        autoAttachExisting={isPrimary}
        onTabLabelChange={(label) => setDynamicSidePanelLabel(instanceId, label)}
        active={active}
        onAttachScreenshot={(file) => handleAttachSimulatorScreenshot(deviceSession.id, file)}
      />
    );
  };

  const renderBrowserSurface = (
    browserSession: SessionMeta,
    instanceId: string,
    active: boolean,
    reportLabel: boolean
  ): ReactNode => {
    const matchesCandidateRequest =
      browserCandidateNavigationRequest?.sessionId === browserSession.id &&
      (browserCandidateNavigationRequest.tabId === null ||
        browserCandidateNavigationRequest.tabId === instanceId);
    const matchesUrlRequest =
      browserUrlNavigationRequest?.sessionId === browserSession.id &&
      browserUrlNavigationRequest.tabId === instanceId;
    return (
      <SessionBrowserPanel
        session={browserSession}
        instanceId={instanceId}
        active={active}
        candidateNavigationRequestId={
          matchesCandidateRequest ? browserCandidateNavigationRequest.id : 0
        }
        onCandidateNavigationRequestHandled={handleBrowserCandidateNavigationRequestHandled}
        urlNavigationRequest={matchesUrlRequest ? browserUrlNavigationRequest : null}
        onUrlNavigationRequestHandled={handleBrowserUrlNavigationRequestHandled}
        onTabLabelChange={
          reportLabel ? (label) => setDynamicSidePanelLabel(instanceId, label) : undefined
        }
        visualAnnotationReferenceKeys={
          visualAnnotationReferenceKeysBySession[browserSession.id] ??
          EMPTY_VISUAL_ANNOTATION_REFERENCE_KEYS
        }
        onAddVisualAnnotationToChat={(reference) =>
          handleAddPreviewAnnotationToChat(browserSession.id, reference)
        }
        onToggleVisualAnnotationInChat={(reference) =>
          handleTogglePreviewAnnotationInChat(browserSession.id, reference)
        }
        onAddSelectionToChat={
          browserSession.isArchived
            ? undefined
            : (selection) => {
                const chat = chatRefsMap.current.get(browserSession.id);
                return !closedConversationIds.has(browserSession.id) &&
                  chat &&
                  'addDocumentSelection' in chat
                  ? chat.addDocumentSelection(selection)
                  : false;
              }
        }
      />
    );
  };

  const sidebarContent = (
    <div
      {...stylex.props(detailStyles.sidebarContentRoot)}
      style={{ [SIDE_PANEL_SPLIT_RATIO_VAR]: sidePanelSplitRatio } as CSSProperties}
    >
      {fixedPanelSplitVisible ? (
        <SidePanelSplitHandle
          ratio={sidePanelSplitRatio}
          label={t('sessions.sidebar.resizeSplit', 'Resize split view')}
          onRatioChange={setSidePanelSplitRatio}
          onDraggingChange={setSidePanelSplitResizing}
        />
      ) : null}
      {openedDeviceInstances.map((instance) => {
        if (detachedPanels.detachedTabIds.has(instance.id)) return null;
        const placement = getFixedPanelPlacement(instance.id);
        const surface = renderDevicePreviewSurface(
          instance.kind,
          instance.id,
          showFixedSidePanelBody && placement !== 'hidden' && isSidebarVisible
        );
        if (!surface) return null;
        return (
          <div
            key={instance.id}
            className={getFixedPanelFillClassName(placement)}
            aria-hidden={placement === 'hidden'}
          >
            {surface}
          </div>
        );
      })}
      {showFixedSidePanelBody &&
      activeSidebarTabKind !== null &&
      !isMultiInstanceSidePanelKind(activeSidebarTabKind) ? (
        <div {...stylex.props(detailStyles.absoluteFill)}>{nonBrowserSidebarContent}</div>
      ) : null}
    </div>
  );
  const defaultSizes = showFixedSidePanelBody
    ? { main: 64, sidebar: 36 }
    : { main: 56, sidebar: 44 };

  const desktopHeaderToolbar = (
    <>
      <BotFollowingButton session={activeSession} />
      <div ref={setDesktopToolbarContainer} />
      {currentWorkspaceId && (
        <PluginSessionActions session={eventRefs(currentWorkspaceId, activeSession).session} />
      )}
    </>
  );

  /* Single-row desktop top bar: [sidebar expand] [session tabs …] [toolbar].
     Replaces the old two-row header (repo title row + tab bar) — repo identity
     lives in the context strip above the composer and in the "…" menu. */
  // The main tab shown by an all-closed archived workspace reads as open.
  const tabBarParentSession =
    activeSession.isTabClosed === true && !closedConversationIds.has(activeSession.id)
      ? { ...activeSession, isTabClosed: false }
      : activeSession;
  const tabBar = (
    <SessionDetailTopBar
      variant="session"
      parentSession={tabBarParentSession}
      childSessions={visibleChildSessions}
      draftTabs={workspaceDraftTabs}
      tabOrder={sessionTabOrder}
      activeTabSessionId={activeTabSessionId}
      onTabSelect={handleSessionTabSelect}
      onNewTab={handleNewTab}
      onTabRename={handleTabRename}
      onTabClose={handleTabClose}
      archivedChildSessions={closedConversations}
      onTabRestore={handleTabRestore}
      onTabReorder={handleSessionTabReorder}
      onMentionSession={handleInsertDroppedSessionMention}
      hostBotId={hostBotId}
      rightSlot={desktopHeaderToolbar}
      xstyle={[
        headerStyle,
        detailStyles.parentActiveScope,
        !isSidebarVisible && windowsCaptionPadStyle,
      ]}
    />
  );
  // Props every mounted conversation surface needs, whether it renders as a top
  // tab or as a right-panel side chat. Surface-specific props stay at the call
  // site so what each variant deliberately omits is visible there.
  const getSharedChatSurfaceProps = (
    chatSession: SessionMeta,
    isActive: boolean,
    // Selected is not the same as on screen: a side chat stays mounted while the
    // whole right panel is collapsed. Only a visible surface may clear unread.
    isVisible: boolean = isActive
  ) => {
    const isOptimisticTarget = forkController.isOptimisticFork(chatSession.id);
    return {
      registerChatRef: setChatTabRef,
      claimNavigationFocus:
        isActive && chatSession.id === sessionId ? claimNavigationFocus : undefined,
      session: chatSession,
      workspaceSession: activeSession,
      onRestoreSession: handleRestoreCurrentSession,
      className: stylex.props(detailStyles.rootFill).className,
      hideHeader: true,
      toolbar: chatSession.id === sessionId ? desktopToolbar : undefined,
      syncEnabled: isActive || isOptimisticTarget,
      isVisible,
      onFileDiffClick: handleOpenFileDiffForChat,
      onFilePathClick: handleOpenFile,
      onOpenHtmlFile: handleOpenHtmlFile,
      onOpenFileAttachment: handleOpenFileAttachment,
      onOpenIosSimulator: () => handleOpenIosSimulator(),
      onOpenAndroidEmulator: () => handleOpenAndroidEmulator(),
      onOpenBrowser: previewAllowed ? () => handleOpenBrowser(chatSession.id, true) : undefined,
      onOpenExistingBrowser: () => handleOpenBrowser(chatSession.id, false),
      onOpenBrowserUrl:
        !isMobile && previewAllowed && activeBrowserSession
          ? (url: string) => handleOpenBrowserUrl(url, chatSession)
          : undefined,
      canOpenBrowserLoopbackUrl:
        !isMobile && previewAllowed && activeBrowserSession?.id === chatSession.id,
      onNavigateToComment: handleNavigateToComment,
      onCommentReferencesChange: getCommentReferencesChangeHandler(chatSession.id),
      onVisualAnnotationReferencesChange: getVisualAnnotationReferencesChangeHandler(
        chatSession.id
      ),
      onVisualAnnotationReferencesSubmitted: getVisualAnnotationReferencesSubmittedHandler(
        chatSession.id
      ),
      onOpenPrTab: handleOpenPrTab,
      onOpenAllChanges: handleOpenAllChanges,
      onNavigateSession: handleNavigateSession,
      onRetryOptimisticFork: forkController.retryFork,
      onDismissOptimisticFork: forkController.dismissFork,
    };
  };

  const desktopChatSurfaces = (
    <SessionMentionDropLayer
      enabled={!isEmptyConversation}
      excludeSessionId={sessionMentionExcludeId}
      onDropSessionId={handleInsertDroppedSessionMention}
    >
      {[activeSession, ...visibleChildSessions]
        .filter(
          (tabSession) =>
            tabSession.id === sessionId ||
            tabSession.id === activeTabSessionId ||
            mountedChatSessionIds.has(tabSession.id) ||
            forkController.isOptimisticFork(tabSession.id)
        )
        .map((tabSession) => {
          const isActive = tabSession.id === activeTabSessionId;
          const externalHistoryRefresh = externalHistoryRefreshBySessionId[tabSession.id];
          const externalHistoryProviderLabel = externalHistoryRefresh
            ? getExternalHistoryProviderLabel(externalHistoryRefresh.provider)
            : undefined;
          return (
            <div
              key={tabSession.id}
              className={
                stylex.props(
                  detailStyles.absoluteFill,
                  detailStyles.conversationContainment,
                  !isActive && detailStyles.hidden
                ).className
              }
              aria-hidden={!isActive}
            >
              <SessionChatSurface
                {...getSharedChatSurfaceProps(tabSession, isActive)}
                paintSessionMentionOverlay={false}
                isChildTab={tabSession.id !== sessionId}
                isExternalHistoryRefreshing={externalHistoryRefresh !== undefined}
                externalHistoryProviderLabel={externalHistoryProviderLabel}
                messageFileDiffEntriesByTurn={
                  tabSession.id === activeSessionTabId ? messageFileDiffEntriesByTurn : undefined
                }
                onOpenBrowser={
                  previewAllowed ? () => handleOpenBrowser(tabSession.id, true) : undefined
                }
                changesDiffStat={changesDiffStat}
                onForkLastAssistant={
                  canForkSession(tabSession) && !forkController.isOptimisticFork(tabSession.id)
                    ? (turnId, destination, draft) =>
                        handleForkDestination(tabSession, turnId, destination, draft)
                    : undefined
                }
                forkWorktreeAvailability={getForkWorktreeAvailability(tabSession)}
                forkNewSessionAvailable={getForkNewSessionAvailable(tabSession)}
                forkingAssistantMessageId={forkController.getForkingTurnId(tabSession.id)}
              />
            </div>
          );
        })}
      {draftTabs.map((draft) => {
        const isActive = draft.id === activeTabSessionId;
        return (
          <div
            key={draft.id}
            className={
              stylex.props(
                detailStyles.absoluteFill,
                detailStyles.conversationContainment,
                !isActive && detailStyles.hidden
              ).className
            }
            aria-hidden={!isActive}
          >
            <DraftSessionChatInterface
              ref={(el) => setChatTabRef(draft.id, el)}
              draft={draft}
              parentSession={activeSession}
              isRepoPublic={activeSessionLinkedRepo?.isPublic}
              isRepoLinked={activeSessionIsRepoLinked}
              changesDiffStat={changesDiffStat}
              onOpenAllChanges={stableOpenAllChanges}
              commandsEnabled={isActive}
              onDraftChange={handleDraftChange}
              onSendDraft={handleSendDraft}
              onCommentReferencesChange={getCommentReferencesChangeHandler(draft.id)}
            />
          </div>
        );
      })}
      {pendingChildTabSurface}
    </SessionMentionDropLayer>
  );

  const desktopViewerSurfaces = viewerTabs.map((tab) => {
    if (detachedPanels.detachedTabIds.has(tab.id)) return null;
    const isActive = tab.id === effectiveActiveViewerTabId;
    return (
      <div
        key={tab.id}
        className={
          stylex.props(isActive ? detailStyles.rootFill : detailStyles.hiddenFill).className
        }
        inert={!isActive || !isSidebarVisible}
        aria-hidden={!isActive || !isSidebarVisible}
      >
        {renderViewerTabContent(
          tab,
          stylex.props(detailStyles.rootFill).className,
          isActive && isSidebarVisible
        )}
      </div>
    );
  });

  const desktopSideSessionSurfaces = visibleSideSessions
    .filter(
      (sideSession) =>
        !detachedPanels.detachedTabIds.has(getSideSessionPanelTabId(sideSession.id)) &&
        (mountedSideSessionIds.has(sideSession.id) ||
          forkController.isOptimisticFork(sideSession.id))
    )
    .map((sideSession) => {
      const isActive = sideSession.id === effectiveActiveSideSessionId;
      return (
        <div
          key={sideSession.id}
          className={
            stylex.props(
              detailStyles.absoluteFill,
              detailStyles.conversationContainment,
              !isActive && detailStyles.hidden
            ).className
          }
          aria-hidden={!isActive}
        >
          <SessionChatSurface
            {...getSharedChatSurfaceProps(sideSession, isActive, isActive && isSidebarVisible)}
            isChildTab
          />
        </div>
      );
    });

  const desktopBrowserSurfaces = renderedDesktopBrowserSessions.flatMap((browserSession) => {
    const isCurrentSession = openDesktopBrowserSession?.id === browserSession.id;
    const instanceIdsToRender = isCurrentSession
      ? openedBrowserInstances.map((instance) => instance.id)
      : (cachedBrowserInstanceIdsRef.current.get(browserSession.id) ?? ['browser']);
    return instanceIdsToRender.map((instanceId) => {
      if (
        (isCurrentSession && detachedPanels.detachedTabIds.has(instanceId)) ||
        detachedPanels.detachedBrowserIds.has(toPublicBrowserId(browserSession.id, instanceId))
      ) {
        return null;
      }
      const isCurrentBrowserActive =
        isCurrentSession && showFixedSidePanelBody && activeSidebarTab === instanceId;
      return (
        <div
          key={`${browserSession.id}:${instanceId}`}
          className={
            stylex.props(
              detailStyles.absoluteFill,
              !isCurrentBrowserActive && detailStyles.invisibleFill
            ).className
          }
          inert={!isCurrentBrowserActive}
          aria-hidden={!isCurrentBrowserActive}
        >
          {renderBrowserSurface(
            browserSession,
            instanceId,
            isCurrentBrowserActive && isSidebarVisible,
            isCurrentSession
          )}
        </div>
      );
    });
  });

  detachedPanelBridgeRef.current = {
    openFile: openFileWithDestination,
    openChangesDiff: openChangesDiffWithDestination,
    openTurnDiff: openTurnDiffWithDestination,
    popDrill: popDetachedDrillTab,
    dockBack: handleSidePanelTabDockBack,
    renderBody: (entry, _kind, displayedViewerTab, handlers) => {
      if (displayedViewerTab) {
        return renderViewerTabContent(
          displayedViewerTab,
          stylex.props(detailStyles.rootFill).className,
          true,
          {
            onOpenFile: handlers.openInThisWindow,
            onOpenChangesDiff: handlers.openChangesDiffInThisWindow,
          }
        );
      }
      const sideSessionId = parseSideSessionPanelTabId(entry.tabId);
      const sideSession = sideSessionId
        ? visibleSideSessions.find((candidate) => candidate.id === sideSessionId)
        : undefined;
      if (!sideSession) return null;
      return (
        <SessionChatSurface
          {...getSharedChatSurfaceProps(sideSession, true, true)}
          onFilePathClick={handlers.openInThisWindow}
          onOpenHtmlFile={handlers.openHtmlInThisWindow}
          onFileDiffClick={handlers.openTurnDiffInThisWindow}
          isChildTab
        />
      );
    },
  };

  const detachedPanelPortals = detachedPanels.sessionDetachedWindows.map((entry) => {
    const tabMeta = allSidePanelTabById.get(entry.tabId);
    const kind = entry.kind;
    const drillStack = detachedDrillStacks[entry.tabId] ?? [];
    const activeDrillTab = drillStack[drillStack.length - 1] ?? null;
    const displayedViewerTab = activeDrillTab;

    let contentDeps: readonly unknown[];
    if (displayedViewerTab) {
      if (displayedViewerTab.type === 'attachment') {
        contentDeps = [displayedViewerTab, activeSession.id];
      } else if (displayedViewerTab.type === 'file') {
        contentDeps = [
          displayedViewerTab,
          activeSession,
          viewerTabSaveStates[displayedViewerTab.id],
          activeSessionFileProvider,
          activeSessionFileProviderPending,
          activeSessionFileProviderMessage,
          activeSessionCodeCollabFiles.role,
          changeFilePaths,
          visualAnnotationReferenceKeysBySession[activeSession.id],
          closedConversationIds.has(activeSession.id),
        ];
      } else {
        const isBaseDiff = (displayedViewerTab.mode ?? 'conversation') === 'base';
        const needsFileProvider =
          isBaseDiff || canOpenHistoricalDiffs || activeSessionFileProviderRequested;
        contentDeps = [
          displayedViewerTab,
          activeSession,
          workspaceOwnerSession,
          allChangesScopeSupported,
          isBaseDiff ? allChangesRefreshToken : resolveTurnFileDiffs(displayedViewerTab.turnId),
          isBaseDiff ? visibleFileRefreshTrigger : undefined,
          sessionDiffReady,
          activeCommentReferenceKeys,
          needsFileProvider ? activeSessionFileProvider : null,
          needsFileProvider ? activeSessionDiffOrTreePending : false,
        ];
      }
    } else {
      const sideSessionId = parseSideSessionPanelTabId(entry.tabId);
      const sideSession = sideSessionId
        ? visibleSideSessions.find((candidate) => candidate.id === sideSessionId)
        : undefined;
      contentDeps = [
        sideSession,
        activeSession,
        Boolean(activeBrowserSession),
        Boolean(activeBrowserSession && sideSession && activeBrowserSession.id === sideSession.id),
        sideSession ? forkController.isOptimisticFork(sideSession.id) : false,
        sideSession ? forkController.getForkingTurnId(sideSession.id) : undefined,
        previewAllowed,
      ];
    }

    const rootLabel = tabMeta?.label ?? entry.tabId;
    const drillSaveState =
      activeDrillTab?.type === 'file' ? viewerTabSaveStates[activeDrillTab.id] : undefined;
    const headerTitle = activeDrillTab
      ? activeDrillTab.type === 'diff' && activeDrillTab.focusFilePath
        ? getBasename(activeDrillTab.focusFilePath)
        : activeDrillTab.label
      : rootLabel;
    const windowTitle = resolveDetachedWindowTitle(
      kind,
      rootLabel,
      activeDrillTab ? headerTitle : null
    );
    const headerSubtitle =
      sessionWindowContextTitle !== headerTitle ? sessionWindowContextTitle : undefined;
    const moreFilePath = displayedViewerTab?.type === 'file' ? displayedViewerTab.filePath : null;

    return (
      <DetachedSidePanelItem
        key={entry.tabId}
        entry={entry}
        kind={kind}
        displayedViewerTab={displayedViewerTab}
        headerTitle={headerTitle}
        windowTitle={windowTitle}
        headerSubtitle={headerSubtitle}
        iconKind={activeDrillTab ? (activeDrillTab.type === 'diff' ? 'diff' : 'file') : kind}
        iconFilePath={
          activeDrillTab
            ? activeDrillTab.type === 'file'
              ? activeDrillTab.filePath
              : undefined
            : tabMeta?.filePath
        }
        iconPending={activeDrillTab ? undefined : tabMeta?.pending}
        dirty={activeDrillTab ? drillSaveState?.dirty : tabMeta?.dirty}
        saving={activeDrillTab ? drillSaveState?.saving : tabMeta?.saving}
        conflict={
          activeDrillTab
            ? Boolean(drillSaveState?.conflict || drillSaveState?.error)
            : tabMeta?.conflict
        }
        hasBack={activeDrillTab !== null}
        moreFilePath={moreFilePath}
        fileMenuItems={moreFilePath ? activeSessionFileActions.menuItems : undefined}
        contentDeps={contentDeps}
        bridgeRef={detachedPanelBridgeRef}
      />
    );
  });

  // White reading surface (not bg-sidebar): the file editor/monaco canvas is
  // pure white, so a gray panel shell left a two-tone mismatch.
  const desktopSecondaryPanel = (
    <div
      data-lody-session-tab-region="side-panel"
      data-lody-action-scope="side-panel"
      className={cn(
        'group/close-scope',
        stylex.props(stylex.defaultMarker(), detailStyles.desktopPanelShell).className
      )}
    >
      <SessionSidePanelTabBar
        scopeKey={activeSession.id}
        tabs={sidePanelTabs}
        activeTabId={activeSidePanelTabId}
        availablePanels={availableSidePanelOptions}
        onTabSelect={handleSidePanelTabSelect}
        onTabClose={handleSidePanelTabClose}
        onPanelOpen={handleSidePanelOptionOpen}
        onTabReorder={handleSidePanelTabReorder}
        onTabDetach={handleSidePanelTabDetach}
        onCloseOtherTabs={handleCloseOtherSidePanelTabs}
        addPanelLabel={t('sessions.sidebar.addPanel', 'Add panel')}
        closeTabLabel={(tabLabel) =>
          t('sessions.fileViewer.closeTab', 'Close {{fileName}}', { fileName: tabLabel })
        }
        detachHintLabel={t('sessions.sidebar.releaseToOpenWindow', 'Release to open in new window')}
        openInNewWindowLabel={t('sessions.sidebar.openInNewWindow', 'Open in new window')}
        closeOtherTabsLabel={t('sessions.sidebar.closeOtherTabs', 'Close other tabs')}
        duplicatePanelLabel={(panelLabel) =>
          t('sessions.sidebar.newPanelInstance', 'New {{panel}}', { panel: panelLabel })
        }
        split={effectiveSidePanelSplit}
        onTabsSplit={handleSidePanelTabsSplit}
        onTabUnsplit={handleSidePanelTabUnsplit}
        moreSlot={
          <SessionFileActionsMenu
            filePath={activeViewerFilePath}
            items={activeSessionFileActions.menuItems}
          />
        }
        endSlot={sidebarToggleButton}
        xstyle={[headerStyle, detailStyles.parentActiveScope, windowsCaptionPadStyle]}
      />
      <div {...stylex.props(detailStyles.sidebarBody)}>
        {openedPanelInstances.length > 0 ? (
          <div
            className={
              stylex.props(
                detailStyles.absoluteFill,
                (!showFixedSidePanelBody ||
                  activeSidebarTab === null ||
                  activeSidebarTabKind === 'browser') &&
                  detailStyles.invisibleFill
              ).className
            }
            inert={
              !showFixedSidePanelBody ||
              activeSidebarTab === null ||
              activeSidebarTabKind === 'browser'
            }
            aria-hidden={
              !showFixedSidePanelBody ||
              activeSidebarTab === null ||
              activeSidebarTabKind === 'browser'
            }
          >
            {sidebarContent}
          </div>
        ) : null}
        {desktopBrowserSurfaces}
        {showFixedSidePanelBody && activeSidebarTab === null && sidePanelTabs.length === 0 ? (
          <SessionSidePanelEmptyState
            panels={sidePanelOptions}
            onPanelOpen={handleSidePanelOptionOpen}
            title={t('sessions.sidebar.emptyTitle', 'Open a panel')}
          />
        ) : null}
        {desktopSideSessionSurfaces}
        {desktopViewerSurfaces}
      </div>
    </div>
  );

  // Pointer capture is required because clicking non-focusable panel content leaves
  // document.activeElement in the previous region and would close the wrong tab.
  const handleDesktopTabRegionInteraction = (target: EventTarget | null, root: HTMLElement) => {
    if (!(target instanceof Element) || !root.contains(target)) return;
    desktopTabFocusRegionRef.current = target.closest('[data-lody-session-tab-region="side-panel"]')
      ? 'side-panel'
      : 'conversation';
  };

  return (
    <PrLinkProvider
      onOpenPrTab={
        hasHostedGitHub || canUseGitHubMachinePrRpc || canUseGitLabMrRpc
          ? handleOpenPrTab
          : undefined
      }
      canOpenPrTab={canOpenPrTabTarget}
      canForceOpenPrTab={canForceOpenPrTabTarget}
    >
      <div
        ref={desktopActionRootRef}
        className={stylex.props(detailStyles.rootFill).className}
        onPointerDownCapture={(event) =>
          handleDesktopTabRegionInteraction(event.target, event.currentTarget)
        }
        onFocusCapture={(event) =>
          handleDesktopTabRegionInteraction(event.target, event.currentTarget)
        }
      >
        <DesktopSessionDetailLayout
          defaultSizes={defaultSizes}
          topBar={tabBar}
          chatSurfaces={desktopChatSurfaces}
          terminalDock={<TerminalDockHost />}
          secondaryPanel={
            pluginPanel ? (
              <div {...stylex.props(detailStyles.desktopPanelShell)}>
                <header {...stylex.props(detailStyles.pluginPanelHeader)}>
                  <span {...stylex.props(detailStyles.pluginPanelTitle)}>{pluginPanelTitle}</span>
                  <Button
                    type="button"
                    size="mini"
                    variant="ghost"
                    icon
                    aria-label={t('common.close')}
                    onClick={closePanel}
                  >
                    <X size={14} />
                  </Button>
                </header>
                <div {...stylex.props(detailStyles.pluginPanelBody)}>{pluginPanel}</div>
              </div>
            ) : (
              desktopSecondaryPanel
            )
          }
          sidebarOpen={!!pluginPanel || isSidebarVisible}
          onSidebarCollapse={handleToggleSidebar}
          deleteConfirmDialog={deleteConfirmDialog}
          sidebarMinWidthRequest={sidebarWidthRequest}
          sidebarRestoreSeq={sidebarRestoreSeq}
        />
        {detachedPanelPortals}
        {/* These dialogs live at the desktop root too (the mobile branch renders its own
          copies) so keyboard shortcuts such as `session.renameCurrent` have a mounted
          target on desktop. They portal out, so tree position
          doesn't matter. */}
        {dirtyForkDialog}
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
        <RenameSessionDialog
          target={renameDialogTarget}
          onClose={() => setRenameDialogTarget(null)}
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
      </div>
    </PrLinkProvider>
  );
};

export default function SessionDetailWithHistoryAccess(props: Parameters<typeof SessionDetail>[0]) {
  return (
    <SessionHistoryAccessBoundary
      sessionId={props.sessionId}
      urlTab={props.urlTab}
      onMobileBack={props.onMobileBack}
      onMobilePresented={props.onMobilePresented}
    >
      <SessionDetail {...props} />
    </SessionHistoryAccessBoundary>
  );
}
