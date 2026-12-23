import { useGithubWorkspaceQuery, useGithubWorkspaceStatus } from '@/hooks/use-github-workspace';
import { radius as sharedRadius, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { colors, colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import { button as buttonTokens } from '@lody/ui/button/button.tokens.stylex';
import { tooltip, tooltip as searchTooltipTokens } from '@lody/ui/tooltip/tooltip.tokens.stylex';
import { field as searchFieldTokens } from '@lody/ui/field/field.tokens.stylex';
import { usePluginTurnEvents } from '../../plugins/use-session-events';
import { clientPluginEvents } from '../../plugins/client-events';
import { eventRefs, pluginInteractionOutcome } from '../../plugins/session-events';
import { useSessionOwnerAccess } from '@/hooks/use-session-owner-access';
import { useFireOncePerKey } from '@/hooks/use-fire-once';
import { capturePaywallShown, capturePaywallUpgradeClicked } from '@/lib/billing-funnel-analytics';
import { MessageQuoteAction } from '../ai-gui/message-quote-action';
import { reportMcpDefaultsBlocked } from '../chat/mcp-defaults-recovery';
import { usePlaintextCopy } from '@/hooks/use-plaintext-copy';
import { useHorizontalFoldLayout } from '../mobile/use-horizontal-fold-layout';
import { WorkspaceFeatureReasonText } from '@/components/workspace-feature-notice';
import {
  useWorkspaceFeature,
  useWorkspaceFeatureReason,
  useMachineRpcFeatureReason,
} from '@/hooks/use-workspace-feature';
import { resolveLinkedWorkspaceGitHubRepo } from '@/lib/session-repo';
import { useIosSimulatorPreviewRequest } from './ios-simulator/use-ios-simulator-preview-request';
import { useLocalSessionContinuation } from './use-local-session-continuation';
import { sessionContinuationTarget } from './session-continuation-target';
import { SessionContinuationNote } from './session-continuation-note';
import {
  SESSION_CONTINUATION_TWEAK_ROWS,
  SessionContinuationTweaks,
} from './session-continuation-tweaks';
import {
  AutoDeliveryDialog,
  formatAutoDeliveryDisabledReason,
  SessionAutoDeliveryNote,
} from './session-auto-delivery';
import { useStableNow } from '@/hooks/use-stable-now';
import type { DocumentSelection } from '@/lib/document-selection';
import { createLoroSyncErrorTools } from '@lody/shared/loro-sync-errors';
import { getAutomationProofIssuer } from '@/lib/cloud-http-port';
import { useSessionPendingMessages } from '@/components/chat/session-pending-messages';
import {
  buildDraftUserHistoryEntry,
  ownDisplayName,
  type SessionAttachmentDraft,
} from '@/lib/session-attachment-draft';
import { formatAttachmentWorkspaceAccessError } from '@/lib/attachment-workspace-access';
import { useSchedules } from '@/hooks/use-schedules';
import { ScheduledMessageEditDialog } from '../schedules/scheduled-message-edit-dialog';
import { ScheduledMessageTimeDialog } from '../schedules/scheduled-message-time';
import { useScheduledMessageContents } from '../schedules/use-scheduled-message-content';
import { saveScheduledMessage } from '../schedules/scheduled-message-write';
import { windowPreparationAtom } from '@/lib/window-preparation';
import { conversationCopyRange } from '@/lib/conversation-copy-range';
import { readConversationCopySource } from '@/lib/conversation-copy-source';
import {
  buildForkedConversationDraft,
  findForkedConversationBlock,
  getForkedConversationSelection,
  readForkedConversationText,
} from '@/lib/forked-conversation';
import { attachForkedConversationAtom, buildChatLandingDraftKey } from '@/atoms/chat-landing-draft';
import { getChatLandingSelectionSearch } from '@/components/chat/chat-landing-derived';
import { describeCopiedConversation } from '@/lib/describe-copied-conversation';
import { SessionShareRequestCards } from '../sharing/session-share-request-cards';
import {
  MessageSelectionContext,
  MessageSelectionToolbar,
  useMessageSelection,
} from '@/components/ai-gui/message-selection';
import {
  startTransition,
  forwardRef,
  memo,
  useDeferredValue,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { useOpenSettings } from '../../hooks/use-open-settings';
import { v4 as uuidv4 } from 'uuid';
import {
  AlarmClock,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  Archive,
  ArchiveRestore,
  CheckCircle2,
  ChevronDown,
  Copy,
  CircleDot,
  CornerLeftUp,
  Ellipsis,
  FileText,
  Folder,
  FolderOpen,
  GitBranch,
  GitBranchPlus,
  GitFork,
  MessageSquareShare,
  Github,
  History,
  Image,
  Info,
  Link,
  LockKeyhole,
  Mail,
  MessageCircle,
  Monitor,
  MoveHorizontal,
  Pencil,
  Pin,
  PinOff,
  Play,
  Plus,
  Search,
  Share2,
  SlidersHorizontal,
  SquareArrowOutUpRight,
  Timer,
  Trash2,
  Unlink,
  Users,
  X,
} from 'lucide-react';
import {
  expiredSnoozeTimestamp,
  getServerTimeOffset,
  isAgentIdentityDifferent,
  resolveSessionPresenceLastOutputAtMs,
  resolveSessionPullRequests,
} from '@lody/shared';
import {
  buildLocalizedSnoozePresets,
  isDefaultSessionPin,
  resolveSessionStatusGroup,
} from '@/lib/sidebar-status-group';
import { useStatusViewWritable } from '@/hooks/use-status-view-writable';
import { useOrganization } from '@/hooks/useOrganization';
import { CustomSnoozeDialog, type CustomSnoozeDialogTarget } from '../sidebar-status-snooze-dialog';
import { useRouter } from '@tanstack/react-router';
import { Spinner } from '@lody/ui/spinner';
import { Switch } from '@lody/ui/switch';
import { Button } from '@lody/ui/button';
import { isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { WINDOW_DRAG_EXEMPT_CLASS } from '@/ui/window-drag-region';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { matchesKeyboardEvent } from '@/lib/commands/key-matcher';
import { isPreviewFocusCaptured } from '@/lib/commands/preview-focus-capture';
import { isSessionContextCompacting, canStopAgentEnabled } from '@/lib/session-context-compaction';
import { hasFileTransfer, readDroppedTransfer } from '@/lib/file-drop';
import { resolveProgrammaticTurnAgentRole } from '@/lib/composer-agent-roles';
import { mergeDropZoneHandlers, useDropZone } from '@/hooks/use-drop-zone';
import { useSessionMentionDropZone } from '@/hooks/use-session-mention-drag';
import {
  SessionChatInputArea,
  checkPendingSendRestoreCapacity,
  finishQueuedMessageEditDraft,
  restorePendingSendDraftToSessionCaches,
  type SessionChatInputAreaHandle,
  type SessionTurnAgentRoleSelection,
} from './session-chat-input-area';
import {
  extractPendingSendComposerDraft,
  revokeRestoredDraftPreviews,
} from '@/lib/pending-send-draft-restore';
import type { PendingSessionSend } from '@/lib/session-pending-sends';
import { getComposerInlineAttachmentsPolicy } from '../../plugins/composer-contributions';
import { queueTask } from './message-queue/queue-task';
import { useSessionMcpSelection } from '@/hooks/use-session-mcp-selection';
import {
  MessageQueueDisplay,
  resolveNativeSteerSupport,
  type ScheduledQueueItem,
  useHasPendingQueueRecords,
} from './message-queue';
import {
  e2eeSendErrorKey,
  prepareUserTurnWrite,
  type HistorySendDelivery,
} from '@/lib/session-send-delivery';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import type {
  ACPSessionId,
  LocalProjectId,
  LineChange,
  MessageContent,
  MessageQueueItemInput,
  MessageQueueItem,
  PrDisplayStatus,
  PrStatus,
  ProjectRef,
  SessionHistory,
  SessionHistoryParsed,
  SessionFilePayload,
  SessionId,
  SessionInputBlock,
  SessionLegacyMetaFields,
  SessionMeta,
  SessionPreviewDocState,
  SessionStatus,
  SessionTurnInputConfig,
  CommentReferencePayload,
  GitHubMergeMethod,
  VisualAnnotationReferencePayload,
} from '@lody/shared';
import {
  buildConversationMarkdown,
  buildSessionTurnInputConfig,
  countPendingQueuedUserTurns,
  collectConversationMessages,
  type ConversationMessage,
  evaluateBillingQuota,
  FREE_SESSION_TURN_LIMIT,
  FREE_SESSION_TURN_WARNING_REMAINING,
  getAcpCapabilityCacheKey,
  getDeviceTimeZone,
  getMachineFlockLocalProjects,
  getProjectRefBranch,
  getSessionPullRequestLegacyFields,
  extractPromptPreviewFromInputBlocks,
  getServerNow,
  getSessionRoomId,
  historyItemsToInputBlocks,
  hasReportedPreviewTarget,
  isAgentSwitchedEntry,
  isSessionGoalCleared,
  isSessionGoalActive,
  machineSupportsInlineAttachments,
  machineSupportsScheduledMessagesProtocol,
  machineSupportsMessageQuotes,
  formatPullRequestUrl,
  formatPullRequestShortLabel,
  knownGitHostInstancesFromSession,
  parsePullRequestUrl,
  DEFAULT_GITLAB_BASE_URL,
  SESSION_FILE_MAX_COUNT,
  SESSION_IMAGE_MAX_COUNT,
  normalizeSessionInputBlocks,
  normalizeSessionTurnInputConfig,
  resolveSessionAcpRuntimeConfig,
  resolveSessionConversationConfig,
  resolveSessionConversationSourceFence,
  stripInlineAttachmentSpansFromInputBlocks,
  resolveVisibleSessionGoal,
  resolveBaseBranchPreference,
  resolveProjectGitHubRepo,
  resolveProjectRepoLabel,
  decodeProjectPreparationProgress,
  type McpServerId,
  type ScheduleDocument,
  type WorkspaceId,
  type SessionPullRequestView,
  type SessionPullRequestLinkListItem,
  isHumanOrLegacyMessageAuthor,
  readMessageAuthor,
  buildCreateDraftPrBasePrompt,
  buildCreatePrBasePrompt,
  isAcpPlanModeConfigOption,
  resolveSessionPullRequestLinkList,
} from '@lody/shared';
import {
  encryptedRemoteEditAndResendAvailable,
  encryptedRemoteSteerAvailable,
} from '../../lib/encrypted-machine-controls';
import type { SessionTurnAgentOverride } from '../../lib/session-agent-switch';
import { useSessionAgentSwitch } from '@/hooks/use-session-agent-switch';
import { useIsMobile } from '../../hooks/use-mobile';
import { useStableCallback } from '@/hooks/use-stable-callback';
import { useAppCapability } from '@/lib/app-platform';
import { SessionShareDialog } from '@/components/sharing/session-share-dialog';
import { SessionShareEditorPanel } from '@/components/sharing/session-share-panel';
import { useSessionShareStatus } from '@/hooks/use-session-share-management';
import {
  conversationFontSizeAtom,
  conversationWideModeAtom,
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  queuedMessageBehaviorAtom,
  steerForceInterruptAtom,
  userAtom,
} from '@/atoms';
import { activeWorkspaceRuntimeAtom, authTokenAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { browserOnlineAtom } from '@/atoms/control-connection';
import {
  docMetaCacheReadyAtom,
  openedSessionsAtomFamily,
  sessionMetaAtomFamily,
  setDocMetaByRoomIdAtom,
} from '@/atoms/doc-meta';
import { useMachineOnlineStatus, useRealOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useObserveWakeTurn } from '@/hooks/use-cloud-wake-milestones';
import { useWorkspaceCloudMachines } from '@/hooks/use-workspace-cloud-machines';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import {
  CloudMachineScheduleAlarmError,
  useCloudMachineScheduleAlarms,
} from '@/hooks/use-cloud-machine-schedule-alarms';
import {
  buildCloudMachineDisplayInfo,
  canMachineRunScheduledMessages,
  canUserRunScheduleOnMachine,
  canWakeCloudMachineDisplayState,
  isHostedCloudMachineTarget,
} from '@/lib/cloud-machines';
import {
  buildSlashHubCloudMachinePower,
  useCloudMachinePowerActions,
} from '@/hooks/use-cloud-machine-power';
import { useDelayedFlag } from '@/hooks/use-delayed-flag';
import { resolveSessionStatusStripState } from './session-status-strip';
import { isSyncingRoomSyncState } from '@/lib/room-sync-state';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import {
  clearSessionPrMergeStatus,
  sessionPrMergeStatusAtomFamily,
} from '@/atoms/session-pr-merge-status';
import { isGitHubOperationTokenConnectionLostError } from '@/lib/github-token';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useCloudQuery, usePlatformCapability } from '@lody/platform/react';
import { openExternalUrl } from '@/lib/native-browser';
import { ReadyForReviewStillDraftError, useGitHubPrDetails } from '@/hooks/use-github-pr-details';
import { useGitLabMrDetails } from '@/hooks/use-gitlab-mr-details';
import { useAwaitedPrStatus } from '@/hooks/use-awaited-pr-status';
import SessionChatStream, {
  type AssistantMessageAction,
  type GoalCommand,
  type MessageFileDiffEntriesByTurn,
  type SessionChatStreamHandle,
  type UnreadEntryAnchor,
  type UserMessageEditMentionContext,
  type UserMessageEditSubmission,
} from '../ai-gui';
import { createGenuiCapabilities } from '../ai-gui/genui/genui-capabilities';
import { GenuiCapabilitiesContext } from '../ai-gui/genui/genui-capabilities-context';
import {
  appendGenuiDiagnosticsNote,
  createGenuiDiagnosticsQueue,
  createStoredGenuiFingerprintStore,
} from '../ai-gui/genui/genui-diagnostics';
import { GenuiDiagnosticsContext } from '../ai-gui/genui/genui-diagnostics-context';
import { GenuiStateContext } from '../ai-gui/genui/genui-state-context';
import {
  appendGenuiStateNote,
  createGenuiStateTracker,
} from '../ai-gui/genui/genui-state-feedback';
import { MessageSendStatusContext } from '../ai-gui/message-send-status-context';
import { format, formatDistanceToNow } from 'date-fns';
import type { Locale } from 'date-fns';
import { getDateFnsLocale } from '@/lib/date-fns-locale';
import { buildSessionLink } from '@lody/shared/session-link';
import { buildAppSessionUrl } from '@/lib/session-app-url';
import { openSessionDeepLink, openTodayDeepLink } from '@/lib/session-deep-link';
import { resolveSessionOpenInIdePathTarget } from '@/lib/session-open-in-ide-path';
import {
  normalizeSessionFileActionPlatform,
  resolveOpenFolderInFileManagerLabel,
} from '@/lib/session-file-actions';
import {
  buildPathLauncherLaunchInput,
  executePathLauncher,
  buildPathLauncherProbes,
  getAvailablePathLauncherOptions,
  getPathLauncherId,
  peekAvailablePathLaunchers,
  probePathLaunchersCached,
  PATH_LAUNCHER_PREFERENCE_CHANGED_EVENT,
  PATH_LAUNCHER_PREFERENCE_STORAGE_KEY,
  readStoredPathLauncherPreference,
  resolveSelectedPathLauncher,
  writeStoredPathLauncherPreference,
  type PathLauncherOption,
} from '@/lib/session-path-launchers';
import { withClassName } from '@/lib/stylex';
import {
  messageActionButtonTheme,
  messageActionInkTheme,
  messageActionLabelTheme,
  messageActionMutedInkTheme,
} from '../../style/message-action-button.stylex';
import { themeColors } from '../../style/theme-colors.stylex';
import { themeFontSize, themeLineHeight, themeSpace } from '../../style/theme-scale.stylex';
import * as stylex from '@stylexjs/stylex';
import type { SessionSharingState } from '@/lib/session-sharing';
import {
  SessionAccessControl,
  SessionArchivedBadge,
  type SessionAccessAction,
  type SessionShareEditorContext,
  getSessionSharingDescription,
  type SessionSharingTranslator,
} from '@/components/session-sharing';

import { Drawer } from '@lody/ui/drawer';
import { Badge } from '@lody/ui/badge';
import { Input } from '@lody/ui/input';
import { Separator } from '@lody/ui/separator';
import { Tooltip } from '@lody/ui/tooltip';
import { useSessionDoc } from '@/hooks/use-session-doc';
import { useSessionPendingConfig } from '@/hooks/use-session-pending-config';
import { getSessionRunConfigDraftTargetKey } from '@/atoms/session-run-config-drafts';
import { sessionProjectMemberSelectionAtomFamily } from '@/atoms/session-project-member-selection';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import type { WorkspaceMember } from '@/hooks/use-workspace-members';
import { useWorkspaceSenderProfile } from '@/hooks/use-workspace-sender-profile';
import { RenameSessionDialog, type RenameSessionDialogTarget } from './rename-session-dialog';
import { formatAiTitleCatchError, resolveSessionAiTitleAction } from '@/lib/session-ai-title';
import type { SlashHubSessionActions } from '@/components/mentions/slash-hub-types';
import { useOpenParentConversationPicker } from './parent-conversation-picker-dialog';
import { resolveSidebarLogicalParentRowId } from '@/lib/session-opened-by-tree';
import {
  unlinkSessionPullRequestFromUi,
  type SessionPullRequestLinksProps,
} from './session-pr-links';
import { useResolvedTheme } from '../../theme-provider';
import { PullRequestBadge } from './pull-request-badge';
import { SessionInfoDialog, type SessionInfoPullRequest } from './session-info-dialog';
import { getMachineMetaMapAtom } from '@/atoms/machines';
import { SessionInfoBar } from './session-info-bar';
import {
  resolveSessionScheduleSource,
  selectSessionAssociatedSchedules,
} from './session-associated-schedules';
import { SessionPreviewPreload } from './session-preview-preload';
import { CurrentSessionRelationsChip, useHasSessionRelations } from './session-relations-chip';
import { SessionProjectMembersChip } from './session-project-members-chip';
import {
  useMoveToFocusWithConfirmation,
  useSettleSessionWithConfirmation,
  useSnoozeSessionWithConfirmation,
} from './session-sub-conversation-confirmation';
import {
  buildSessionProjectMemberRows,
  resolveSessionProjectMemberRow,
} from '@/lib/session-project-members';
import {
  mapGitHubCheckRunToPrCiRun,
  type ContextChipAction,
  type ContextChipAutoDeliveryAction,
  type PrCiRun,
  type WorkspaceLocationKind,
} from './session-info-chips';
import {
  resolveSessionInfoBarAutoDeliveryAction,
  resolveSessionInfoBarGitHubActionIds,
  shouldDisableSessionInfoBarGitHubActionForHydration,
} from './session-info-action-state';
import {
  getSessionGoalCommands,
  GOAL_COMMAND_PENDING_TIMEOUT_MS,
  isSessionPromptBusy,
} from './session-goal-control';
import { resolveSessionMessageSubmitRoute } from './session-message-submit-route';
import {
  CAPACITY_RETRY_CONTINUATION_PROMPT,
  resolveCapacityRetryRunConfig,
  useCapacityAutoRetry,
} from './use-capacity-auto-retry';
import { useSessionDocStaleReport } from './use-session-doc-stale-report';
import { buildFixCiErrorsPrompt, buildResolvePrConflictsPrompt } from './session-pr-prompts';
import { resolveConflictsActionAtomFamily } from './session-pr-agent-action';
import {
  notifyPrAutoMergeOutcome,
  notifyPrMergeError,
  setPreferredPrMergeMethod,
  usePreferredPrMergeMethod,
} from './pr-merge-method';
import {
  canMachineHandleGitLabMrRpc,
  canOpenPrTargetInApp,
  prTabKey,
  prViewToSelectedTab,
  type SelectedPrTab,
} from './pr-tab-target';
import {
  PrLinkProvider,
  parsePrLinkTarget,
  type PrLinkTarget,
} from '@/components/ai-gui/pr-link-context';
import { ExternalLinkBrowserProvider } from '@/components/ai-gui/external-link-browser-context';
import { SessionLinkProvider } from '@/components/ai-gui/session-link-context';
import {
  COMMIT_AND_PUSH_PROMPT,
  CREATE_DRAFT_PR_BASE_PROMPT,
  CREATE_DRAFT_PR_ORIGIN_PROMPT,
  CREATE_PR_BASE_PROMPT,
  CREATE_PR_ORIGIN_PROMPT,
  PR_BRANCH_UPKEEP_PROMPT,
  withPrBranchUpkeep,
  withProjectGroupPrScope,
  withQuickActionOrigin,
} from './create-pr-prompt';
import { WorktreeIcon } from '@/components/icons/worktree-icon';
import {
  getSessionForkDestinationOptions,
  SessionForkOptionTooltip,
  type SessionForkDestination,
  type SessionForkWorktreeAvailability,
} from './session-fork-destination-menu';
import { SessionAgentFileLinkMenuProvider } from './session-agent-file-link-menu';
import { ConversationColumn } from '@/components/shared/conversation-column';
import { SessionRelationCard } from '@/components/shared/session-relation-card';
import {
  resolveOpenedByNavigationTarget,
  type SessionNavigationTarget,
} from '@/lib/session-navigation';
import { Menu } from '@/ui/menu';
import {
  isThoughtLevelSelector,
  type AcpBooleanConfigOptionSelector,
  type AcpConfigOptionValue,
  type AcpSelectConfigOptionSelector,
} from '@/components/shared/acp-selector-options';
import { useComposerCycleCommands } from '@/hooks/use-composer-cycle-commands';
import { useSessionAcpSelectorContext } from '@/hooks/use-session-acp-selector-context';
import { useDocumentVisible } from '@/hooks/use-document-visible';
import { useWorkspaceAgentRoles } from '@/hooks/use-workspace-agent-roles';
import { describeRunConfigSelection } from '@/lib/recent-run-configs';
import {
  queuedMessageEditAtomFamily,
  queuedRunConfigDifferences,
  queuedRunConfigOf,
} from './message-queue/queued-message-edit';
import {
  queuedEditRoleScope,
  useQueuedMessageComposerEdit,
} from './message-queue/use-queued-message-composer-edit';
import type { QueuedRunConfigSummary } from './message-queue/queued-message-details';
import { QueueSenderAvatar } from './message-queue/queue-sender-avatar';
import {
  useAcpSessionConfigSelectionState,
  useResolvedAcpSessionConfigSelection,
} from '@/hooks/use-acp-session-config-selection';
import { ErrorBoundary } from '@/components/error-boundary';
import { MessageListErrorFallback } from './message-list-error-fallback';
import { FamiconsCloudOfflineOutline } from '@/components/icons/famicons-cloud-offline-outline';
import { NotificationPermissionPrompt } from './notification-permission-prompt';
import { useAppStoreReviewPrompt } from '@/hooks/use-app-store-review-prompt';
import {
  FloatingPermissionRequest,
  hasPendingPermissionRequest,
  hasPendingAskUserQuestion,
} from './floating-permission-request';
import { SessionPin } from './session-pin';
import { SessionPinContext, type SessionPinContextValue } from './session-pin-context';
import { SessionSyncingIndicator } from './session-syncing-indicator';
import { ConversationSkeleton } from '@/components/ai-gui/conversation-sync-placeholders';
import {
  resolveHistoryLiveSync,
  type LiveTurnActivity,
} from '@/components/ai-gui/assistant-turn-timing';
import { useHistoryLiveWindow } from '@/hooks/use-history-live-window';
import { sessionUnsentNewConversationAtomFamily } from '@/atoms/session-send-status';
import { useDisplayedContentSyncState } from '@/hooks/use-displayed-content-sync-state';
import { resolveSessionContentSyncState } from '@/lib/session-content-sync-state';
import { ChildTabEmptyState } from './child-tab-empty-state';
import {
  SessionConversationPage,
  SessionConversationPageHeader,
} from './session-conversation-page';
import {
  lastKnownLocalMachineIdAtom,
  localHomeDirAtom,
  localMachineIdAtom,
} from '@/atoms/local-probe';
import { sessionLivePresenceAtomFamily } from '@/atoms/presence';
import {
  resolveUnstartedTrailingDispatchAtMs,
  isUnstartedTrailingDispatchPreStart,
  UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS,
} from '@/lib/session-dispatch-state';
import {
  getEffectiveSessionLastMessageAt,
  resolveManualUnreadLatch,
  sessionHasUnreadMessages,
  shouldAcknowledgeSessionFailure,
  shouldMarkSessionRead,
  type ReadReceiptSnapshot,
} from '@/lib/session-read-receipt';
import { useWindowReadEngagement } from '@/lib/window-read-engagement';
import { recordSessionRenderTrace, shortTraceId } from '@/lib/session-render-trace';
import { getPathLauncherIcon } from '@/components/icons/path-launcher-icon';
import {
  extractIssuePRMentionsFromText,
  useKnownIssuePrItems,
} from '@/components/mentions/issue-pr-hash-mention';
import { SessionSearchProvider } from './session-search-context';
import {
  buildSessionSearchResults,
  normalizeSessionSearchQuery,
  type SessionSearchBlock,
  type SessionSearchResult,
} from '@/lib/session-chat-search';
import { useIncrementalSearchBlocks } from '@/hooks/use-incremental-search-blocks';
import { useConversationSearchJump } from '@/hooks/use-conversation-search-jump';
import {
  useConversationTail,
  useConversationVersion,
  useTurn,
} from '@/hooks/use-conversation-view';
import {
  collectConversationConfigSources,
  countUserTurns,
  isLatestAssistantForkBlockedByAgentSwitch,
  resolveInFlightTurnAgentConfigId,
  resolveLastAssistantTurnIds,
  resolveActiveAssistantTurnIdFromIndex,
} from '@/lib/conversation-view';
import {
  useOptimisticForkChatSurface,
  useOptimisticForkRecord,
} from '@/hooks/use-optimistic-session-fork';
import {
  latestGoalFromFacts,
  latestProposedPlanFromFacts,
  permissionRequestsFromFacts,
  schedulingEntriesFromFacts,
  useSessionTurnFacts,
} from './session-turn-facts';
import { AlertDialog } from '@/ui/dialog';
import { resolveSessionHtmlAttachmentAction } from './session-html-attachment-action';

// loro-repo stays out of the session route chunk: its error classes resolve in
// the background and start formatting once loaded. Errors that arrive before
// the chunk resolves fall through to the generic Error formatting, matching
// what non-repo failures already produced.
let loroSyncErrorTools: ReturnType<typeof createLoroSyncErrorTools> | null = null;
void import('loro-repo')
  .then(({ RepoSyncError, RepoTransportError }) => {
    loroSyncErrorTools = createLoroSyncErrorTools({ RepoSyncError, RepoTransportError });
  })
  .catch(() => {});

const styles = stylex.create({
  shrink: { flexShrink: 0 },
  muted: { color: 'hsl(var(--muted-foreground) / 1)' },
  badgeEnd: { marginLeft: 'auto' },
  historyDrawer: {
    maxWidth: { default: null, '@media (min-width: 40rem)': '28rem' },
  },
  continuationMenu: { width: '290px', padding: '12px' },
  headerMenuItem: {
    minHeight: 'calc(var(--spacing) * 8)',
    paddingBlock: 'calc(var(--spacing) * 1.5)',
  },
  searchButton: {
    borderRadius: 'var(--radius-md)',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: 'var(--default-transition-duration, 150ms)',
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
  },
  searchButtonDisabled: {
    color: {
      default: buttonTokens.ghostLabel,
      ':disabled': 'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 40%, transparent)',
    },
    // The 40%-alpha ink already reads as disabled; stacking the Button's own
    // `:disabled` opacity on top dims it twice. Neutralize the element opacity.
    opacity: { default: null, ':disabled': 1 },
  },
  searchInput: {
    borderWidth: 0,
    borderStyle: 'solid',
    paddingBlock: 'calc(var(--spacing) * 0)',
    letterSpacing: 'var(--tracking-tight)',
    boxShadow: { default: 'none', ':focus-visible': 'none', ':focus-within': 'none' },
    '::-webkit-search-cancel-button': { display: 'none' },
  },
  searchSeparator: {
    marginInline: 'calc(var(--spacing) * 0.5)',
    backgroundColor: 'color-mix(in oklab, hsl(var(--border) / 1) 60%, transparent)',
  },
  tooltipPadding: {
    [tooltip.text]: 'var(--text-xs)',
    [tooltip.leading]: 'var(--text-xs--line-height)',
    [tooltip.maxWidth]: 'calc(var(--spacing) * 64)',
    [tooltip.paddingX]: 'calc(var(--spacing) * 2.5)',
    [tooltip.paddingY]: 'calc(var(--spacing) * 2)',
  },
  historyTriggerIcon: { width: 'calc(var(--spacing) * 4)', height: 'calc(var(--spacing) * 4)' },
  historyTriggerIconSpaced: { marginRight: 'calc(var(--spacing) * 2)' },
  historySubtitle: {
    color: colors.secondaryLabel,
    fontSize: '0.875rem',
    lineHeight: '1.25rem',
  },
  historyList: { marginTop: 'calc(var(--spacing) * 6)' },
  historyEmpty: {
    color: colors.secondaryLabel,
    fontSize: '0.875rem',
    lineHeight: '1.25rem',
  },
  historyRow: {
    width: '100%',
    paddingBlock: 'calc(var(--spacing) * 2)',
    paddingInline: 'calc(var(--spacing) * 3)',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.separator,
    borderRadius: 'var(--radius-lg)',
    backgroundColor: {
      default: 'transparent',
      '@media (hover: hover)': {
        ':hover': 'hsl(var(--hover))',
      },
    },
    color: 'inherit',
    textAlign: 'left',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: 'var(--default-transition-duration, 150ms)',
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
    marginBlockStart: {
      default: null,
      ':not(:last-child)': 0,
    },
    marginBlockEnd: {
      default: null,
      ':not(:last-child)': 'calc(var(--spacing) * 2)',
    },
  },
  historyRowSelected: {
    borderColor: 'hsl(var(--border) / 0.7)',
    backgroundColor: 'hsl(var(--selection))',
    color: 'hsl(var(--selection-foreground))',
  },
  historyRowBody: { display: 'flex', alignItems: 'flex-start', gap: 'calc(var(--spacing) * 3)' },
  historyStatusDot: {
    width: 'calc(var(--spacing) * 2.5)',
    height: 'calc(var(--spacing) * 2.5)',
    marginTop: 'calc(var(--spacing) * 1)',
    borderRadius: sharedRadius.full,
  },
  statusDotInfo: { backgroundColor: colors.accent },
  statusDotWarning: { backgroundColor: colors.warning },
  statusDotSuccess: { backgroundColor: colors.success },
  statusDotError: { backgroundColor: colors.destructive },
  statusDotNeutral: { backgroundColor: colors.secondaryLabel },
  historyTextColumn: { minWidth: 0, flex: '1 1 0%' },
  historyTitle: {
    overflow: 'hidden',
    fontSize: '0.875rem',
    lineHeight: '1.25rem',
    fontWeight: 500,
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  historyMeta: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 2)',
    marginTop: 'calc(var(--spacing) * 1)',
    color: colors.secondaryLabel,
    fontSize: '0.75rem',
    lineHeight: '1rem',
  },
  historyMetaText: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  historySeparator: {
    width: 'var(--spacing)',
    height: 'var(--spacing)',
    borderRadius: sharedRadius.full,
    backgroundColor: colors.separator,
  },
  projectRoot: { minWidth: 0 },
  projectLine: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    fontSize: '0.875rem',
    lineHeight: 1.25,
  },
  projectIcon: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    color: colors.secondaryLabel,
  },
  projectIconGlyph: { width: 'calc(var(--spacing) * 3.5)', height: 'calc(var(--spacing) * 3.5)' },
  projectTitle: {
    overflow: 'hidden',
    fontWeight: 500,
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  projectStatus: {
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1)',
    color: colors.secondaryLabel,
    fontSize: '0.75rem',
    lineHeight: '1rem',
  },
  openedByColumn: {
    paddingBlock: {
      default: 'calc(var(--spacing) * 2)',
      '@media (min-width: 640px)': 'calc(var(--spacing) * 3)',
    },
  },
  continuationNotesColumn: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 'calc(var(--spacing) * 1.5)',
  },
  pageOutlineOverlay: {
    position: 'absolute',
    inset: 0,
    pointerEvents: 'none',
    containerType: 'inline-size',
  },
  toolbarHeader: {
    display: 'flex',
    height: '100%',
    flexShrink: 0,
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1)',
    paddingLeft: 'calc(var(--spacing) * 1)',
    paddingRight: 'calc(var(--spacing) * 2)',
  },
  desktopHeaderActions: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 2)',
  },
  hiddenHeaderActions: { display: 'none' },
  messageArea: { position: 'relative', minHeight: 0, flex: '1 1 0%' },
  stream: { height: '100%' },
  shareRequestsScroller: { maxHeight: '35vh', flexShrink: 0, overflowY: 'auto' },
  shareRequestsColumn: { paddingInline: 'calc(var(--spacing) * 3)' },
  menuIcon: { width: 'calc(var(--spacing) * 3.5)', height: 'calc(var(--spacing) * 3.5)' },
  menuIconFixed: { flexShrink: 0 },
  menuTrailingIcon: { marginLeft: 'auto' },
  menuCopyIcon: { width: 'calc(var(--spacing) * 3)', height: 'calc(var(--spacing) * 3)' },
  menuBranchIcon: { marginTop: 'calc(var(--spacing) * 0.5)' },
  menuText: { minWidth: 0, flex: '1 1 0%' },
  menuTextTruncated: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  menuTextBlock: { display: 'block' },
  menuTextNormal: { fontWeight: 400 },
  menuBranchValue: {
    display: 'block',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  menuBaseBranch: {
    fontSize: '0.68rem',
    lineHeight: 'calc(var(--spacing) * 4)',
    color: colors.secondaryLabel,
  },
  menuForkStatus: {
    flexShrink: 0,
    fontSize: '0.75rem',
    lineHeight: '1rem',
    color: colors.secondaryLabel,
  },
  searchShortcut: {
    borderRadius: 'var(--radius-sm)',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.7)',
    backgroundColor: 'hsl(var(--muted))',
    paddingInline: 'var(--spacing)',
    fontFamily: 'var(--font-mono)',
    fontSize: '10px',
    lineHeight: 1,
    color: colors.secondaryLabel,
  },
  searchOverlay: {
    pointerEvents: 'auto',
    position: 'absolute',
    right: {
      default: 'calc(var(--spacing) * 3)',
      '@media (min-width: 640px)': 'calc(var(--spacing) * 4)',
    },
    top: {
      default: 'calc(var(--spacing) * 3)',
      '@media (min-width: 640px)': 'calc(var(--spacing) * 4)',
    },
    zIndex: 20,
    width: {
      default: 'min(360px, calc(100% - 1.5rem))',
      '@media (min-width: 640px)': 'min(360px, calc(100% - 2rem))',
    },
  },
  searchSurface: {
    display: 'flex',
    height: 'calc(var(--spacing) * 9)',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 0.5)',
    borderRadius: 'var(--radius-lg)',
    borderWidth: '0.5px',
    borderStyle: 'solid',
    borderColor: colors.separator,
    backgroundColor: {
      default: 'hsl(var(--background) / 0.95)',
      '@supports (backdrop-filter: var(--tw))': 'hsl(var(--background) / 0.85)',
    },
    paddingLeft: 'calc(var(--spacing) * 2.5)',
    paddingRight: 'var(--spacing)',
    boxShadow: '0 4px 12px -4px rgba(15,23,42,0.16), 0 1px 2px rgba(15,23,42,0.06)',
    backdropFilter: 'blur(var(--blur-md))',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: 'var(--default-transition-duration, 150ms)',
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
    ':focus-within': { borderColor: 'hsl(var(--ring) / 0.6)' },
  },
  searchSurfaceNoResults: {
    borderColor: {
      default: 'hsl(var(--destructive) / 0.3)',
      ':focus-within': 'hsl(var(--destructive) / 0.6)',
    },
  },
  searchIcon: {
    color: 'hsl(var(--muted-foreground) / 0.8)',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: 'var(--default-transition-duration, 150ms)',
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
  },
  searchIconQuery: { color: colors.label },
  searchIconNoResults: { color: 'hsl(var(--destructive) / 0.8)' },
  searchCount: {
    flexShrink: 0,
    userSelect: 'none',
    paddingInline: 'var(--spacing)',
    fontSize: '11.5px',
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    letterSpacing: 'var(--tracking-tight)',
    color: colors.secondaryLabel,
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: 'var(--default-transition-duration, 150ms)',
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
  },
  searchCountNoResults: { color: 'hsl(var(--destructive) / 0.9)' },
  searchActions: { display: 'flex', alignItems: 'center', gap: '1px' },
  searchInputLayout: { minWidth: 0, flex: '1 1 0%' },
  searchInputTokens: {
    [searchFieldTokens.background]: 'transparent',
    [searchFieldTokens.paddingXMedium]: 'calc(var(--spacing) * 1.5)',
    [searchFieldTokens.text]: '13px',
    [searchFieldTokens.placeholder]: {
      default: 'hsl(var(--muted-foreground) / 1)',
      '@supports (color: color-mix(in lab, red, red))':
        'color-mix(in oklab, hsl(var(--muted-foreground) / 1) 70%, transparent)',
    },
  },
  searchTooltipTokens: {
    [searchTooltipTokens.paddingX]: 'calc(var(--spacing) * 2)',
    [searchTooltipTokens.paddingY]: 'calc(var(--spacing) * 1)',
    [searchTooltipTokens.text]: '11px',
  },
  searchTooltipLayout: { display: 'flex', alignItems: 'center', gap: themeSpace[1.5] },
  searchSeparatorLayout: { height: themeSpace[4] },
  forkWorktreeGlyph: { width: '100%', height: '100%' },
  forkStatus: {
    flexShrink: 0,
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: themeColors.mutedForeground,
  },
  optimisticForkErrorBanner: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[2],
    marginBottom: themeSpace[2],
    paddingBlock: themeSpace[2],
    paddingInline: themeSpace[3],
    borderRadius: sharedRadius.large,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--destructive) / 0.35)',
    backgroundColor: 'hsl(var(--destructive) / 0.08)',
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    color: 'hsl(var(--destructive))',
  },
  optimisticForkErrorText: {
    minWidth: 0,
    flex: '1 1 0%',
  },
  optimisticForkErrorActions: {
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1.5],
    flexShrink: 0,
  },
  headerPills: {
    display: {
      default: 'none',
      '@container session-page (min-width: 800px)': 'flex',
    },
    alignItems: 'center',
  },
  headerLauncher: {
    display: 'inline-flex',
    height: 'calc(var(--spacing) * 6)',
    flexShrink: 0,
    userSelect: 'none',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    borderRadius: 'var(--radius-md)',
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: {
      default: 'hsl(var(--foreground) / 0.16)',
      '@media (hover: hover)': {
        ':hover': 'hsl(var(--foreground) / 0.28)',
      },
    },
    backgroundColor: 'transparent',
    paddingInline: 'calc(var(--spacing) * 2)',
    fontSize: '0.7rem',
    fontWeight: 500,
    lineHeight: 'normal',
    color: {
      default: 'hsl(var(--foreground) / 0.8)',
      '@media (hover: hover)': {
        ':hover': colors.label,
      },
    },
    outlineStyle: 'none',
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: 'var(--default-transition-duration, 150ms)',
    transitionTimingFunction:
      'var(--default-transition-timing-function, cubic-bezier(0.4, 0, 0.2, 1))',
    outline: {
      default: null,
      '@media (forced-colors: active)': '2px solid transparent',
    },
    outlineOffset: {
      default: null,
      '@media (forced-colors: active)': '2px',
    },
    boxShadow: {
      default: null,
      ':focus-visible': 'none',
    },
  },
  headerLauncherPrimary: {
    gap: 'var(--spacing)',
    borderTopRightRadius: 0,
    borderBottomRightRadius: 0,
    borderRightWidth: 0,
  },
  headerLauncherSelect: {
    borderTopLeftRadius: 0,
    borderBottomLeftRadius: 0,
    paddingInline: 'var(--spacing)',
  },
  headerLauncherLabel: { fontSize: '0.75rem', lineHeight: '1rem' },
  composerContents: { display: 'contents' },
  composerHidden: { display: 'none' },
});

function reportStatusActionError(error: unknown): void {
  toast.error(error instanceof Error ? error.message : String(error));
}

function getErrorMessage(err: unknown): string {
  const attachmentError = formatAttachmentWorkspaceAccessError(err);
  if (attachmentError) return attachmentError;
  const syncError = loroSyncErrorTools?.formatLoroSyncError(err);
  if (syncError) return syncError;
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return String(err);
}

import { usePostHog } from '@/lib/posthog-context';
import {
  capturePostHogEvent,
  capturePostHogOutcome,
  getDurationSinceMs,
  getPerformanceNowMs,
} from '@/lib/posthog-analytics';
import type { AnalyticsOutcome } from '@lody/shared';
import { collectPendingScheduledTasksFromHistory, type PendingScheduledTask } from '@lody/shared';
import {
  getPullRequestNumber,
  getPullRequestRepoFullName,
  getSessionGitHubState,
} from '@/lib/session-github-state';
import {
  resolveMachineDotlodyPath,
  resolveSessionWorkspacePath,
} from '@/lib/session-workspace-path';
import { GitLabIcon } from '@/lib/git-host-presentation';
import { getSessionProjectAnalytics } from '@/lib/session-repo';
import { isNativeAppShell } from '@/lib/native-platform';
import { shouldShowCodexProposedPlanDecision } from '@/lib/codex-plan-decision';
import { buildExecutionTurnConfigOverrides } from '@/lib/execution-turn-config';
import { canShowSubscriptionRateLimits } from '@/lib/session-usage';
import { useWindowClipboard } from '@/lib/popup-window-context';

type ActionId = 'copy-path';

interface ActionOption {
  id: ActionId;
  label: string;
  Icon: React.ComponentType<React.SVGProps<SVGSVGElement>>;
}

const ACTION_OPTIONS: ActionOption[] = [{ id: 'copy-path', label: 'Copy Path', Icon: Copy }];

const EMPTY_ASSISTANT_QUICK_ACTIONS: AssistantMessageAction[] = [];
const DISPATCHING_TIMEOUT_MS = 15_000;
/** Grace before the header "Syncing" spinner appears (kills session-switch flicker). */
const TITLE_SYNCING_INDICATOR_DELAY_MS = 400;

/** Exact ⌘F / Ctrl+F — no Alt/Shift/secondary primary mod. See find keydown handler. */
const FIND_IN_CHAT_BINDING = 'Mod+F';

const summarizeInputBlocksForAnalytics = (inputBlocks: readonly SessionInputBlock[]) => {
  let textBlockCount = 0;
  let imageCount = 0;
  let commentReferenceCount = 0;
  let visualAnnotationReferenceCount = 0;
  let textLength = 0;

  for (const block of inputBlocks) {
    if (block.type === 'text') {
      textBlockCount += 1;
      textLength += block.text.length;
    } else if (block.type === 'image') {
      imageCount += 1;
    } else if (block.type === 'comment_reference') {
      commentReferenceCount += 1;
    } else if (block.type === 'visual_annotation_reference') {
      visualAnnotationReferenceCount += 1;
    }
  }

  return {
    text_block_count: textBlockCount,
    image_count: imageCount,
    comment_reference_count: commentReferenceCount,
    visual_annotation_reference_count: visualAnnotationReferenceCount,
    text_length: textLength,
    has_text: textBlockCount > 0,
    has_images: imageCount > 0,
    has_comment_references: commentReferenceCount > 0,
    has_visual_annotation_references: visualAnnotationReferenceCount > 0,
  };
};

// Session-end timing rolled up from history (spec §5.5 / §3.2). The schema
// already stores per-turn start (`timestamp`/`startedAt`), `endedAt`, and
// `permissionWaitMs` — these are aggregated here rather than tracked live so a
// late client (resume/refresh) still reports a meaningful duration. `turn_count`
// counts assistant turns; `duration_ms` spans the first turn start to the last
// turn end; `permission_wait_ms` sums the per-turn waits.
const summarizeSessionEndTiming = (
  history:
    | readonly Pick<
        SessionHistory,
        'role' | 'startedAt' | 'timestamp' | 'endedAt' | 'permissionWaitMs'
      >[]
    | undefined
): {
  turn_count: number;
  duration_ms: number | null;
  first_to_last_turn_ms: number | null;
  permission_wait_ms: number | null;
} => {
  if (!history?.length) {
    return {
      turn_count: 0,
      duration_ms: null,
      first_to_last_turn_ms: null,
      permission_wait_ms: null,
    };
  }

  let turnCount = 0;
  let firstTurnStart: number | null = null;
  let lastTurnStart: number | null = null;
  let lastTurnEnd: number | null = null;
  let permissionWaitTotal = 0;
  let sawPermissionWait = false;

  for (const entry of history) {
    if (entry.role !== 'assistant') {
      continue;
    }
    turnCount += 1;
    const start = parseTimestamp(entry.startedAt ?? entry.timestamp ?? null);
    const end = parseTimestamp(entry.endedAt ?? null);
    if (start != null) {
      if (firstTurnStart == null) {
        firstTurnStart = start;
      }
      lastTurnStart = start;
    }
    if (end != null) {
      lastTurnEnd = end;
    }
    if (typeof entry.permissionWaitMs === 'number' && Number.isFinite(entry.permissionWaitMs)) {
      permissionWaitTotal += entry.permissionWaitMs;
      sawPermissionWait = true;
    }
  }

  const positiveOrNull = (value: number | null): number | null =>
    value != null && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

  const durationMs =
    firstTurnStart != null && lastTurnEnd != null ? lastTurnEnd - firstTurnStart : null;
  const firstToLastTurnMs =
    firstTurnStart != null && lastTurnStart != null ? lastTurnStart - firstTurnStart : null;

  return {
    turn_count: turnCount,
    duration_ms: positiveOrNull(durationMs),
    first_to_last_turn_ms: positiveOrNull(firstToLastTurnMs),
    permission_wait_ms: sawPermissionWait ? Math.round(permissionWaitTotal) : null,
  };
};

const countSearchBlockTypes = (blocks: readonly SessionSearchBlock[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const block of blocks) {
    counts[block.blockType] = (counts[block.blockType] ?? 0) + 1;
  }
  return counts;
};

const formatSessionDate = (value?: string, localeObj?: Locale) => {
  if (!value) return '';
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return value;
  return format(new Date(parsed), 'PPpp', { locale: localeObj });
};

const parseTimestamp = (value?: number | string | null): number | null => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const asNumber = Number(trimmed);
  if (Number.isFinite(asNumber)) return asNumber;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
};

const isTrackableRunningStatusType = (statusType: SessionStatus['type'] | undefined): boolean => {
  return statusType === 'running' || statusType === 'requestPermission';
};

const STATUS_TONE_STYLES = {
  info: styles.statusDotInfo,
  warn: styles.statusDotWarning,
  success: styles.statusDotSuccess,
  error: styles.statusDotError,
  neutral: styles.statusDotNeutral,
} as const;

type ToolCallMessage = Extract<MessageContent, { type: 'tool_call' }>;
type ToolKind = NonNullable<ToolCallMessage['kind']>;
type AgentActivity = 'thinking' | 'exploring' | 'writing' | 'imageGenerating';

const WRITING_TOOL_KINDS = new Set<ToolKind>(['edit', 'write', 'delete', 'move']);
const EXPLORING_TOOL_KINDS = new Set<ToolKind>([
  'read',
  'search',
  'fetch',
  'execute',
  'bash',
  'computer',
  'mcp',
]);
const THINKING_TOOL_KINDS = new Set<ToolKind>(['think', 'switch_mode', 'other']);

const isToolCallItem = (item: MessageContent): item is ToolCallMessage => item.type === 'tool_call';

const resolveActivityFromToolKind = (kind?: ToolKind | null): AgentActivity => {
  if (kind && WRITING_TOOL_KINDS.has(kind)) {
    return 'writing';
  }
  if (kind && EXPLORING_TOOL_KINDS.has(kind)) {
    return 'exploring';
  }
  if (kind && THINKING_TOOL_KINDS.has(kind)) {
    return 'thinking';
  }
  return 'thinking';
};

const resolveActivityFromItems = (items: MessageContent[]): AgentActivity => {
  let lastToolKind: ToolKind | null = null;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item || !isToolCallItem(item)) {
      continue;
    }
    if (item.status === 'in_progress' || item.status === 'pending' || item.status === 'completed') {
      return resolveActivityFromToolKind(item.kind ?? null);
    }
    if (lastToolKind == null && item.kind) {
      lastToolKind = item.kind;
    }
  }
  return resolveActivityFromToolKind(lastToolKind);
};

const resolveActivityFromHistory = (history?: readonly SessionHistory[]): AgentActivity => {
  if (!history?.length) {
    return 'thinking';
  }
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index];
    if (entry?.role !== 'assistant') {
      continue;
    }
    const items = Array.isArray(entry.items) ? (entry.items as unknown as MessageContent[]) : [];
    return resolveActivityFromItems(items);
  }
  return 'thinking';
};

const resolveActivityFromSessionStatus = (
  status: SessionStatus | undefined
): AgentActivity | null => {
  if (status?.type === 'running' && status.activity === 'image_generation') {
    return 'imageGenerating';
  }
  return null;
};

/**
 * History and presence arrive independently. A finished assistant row cannot
 * distinguish finalization from a new running goal prompt. Only the execution
 * owner's finalizing phase selects the finalization label; the session stays busy.
 */
export const isSessionFinalizing = (liveStatus: SessionStatus | null | undefined): boolean =>
  liveStatus?.type === 'running' && liveStatus.phase === 'finalizing';

const resolveToneByStatus = (status: SessionStatus['type']) => {
  switch (status) {
    case 'running':
      return 'info';
    case 'initializing':
      return 'info';
    case 'requestPermission':
      return 'warn';
    case 'idle':
      return 'neutral';
  }
  return 'neutral';
};

interface SessionHistoryButtonProps {
  sessions: SessionMeta[];
  activeSessionId: SessionId;
  onSelectSession?: (sessionId: SessionId) => void;
  compact?: boolean;
}

export function SessionHistoryButton({
  sessions,
  activeSessionId,
  onSelectSession,
  compact = false,
}: SessionHistoryButtonProps) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const [open, setOpen] = useState(false);
  const localeObj = getDateFnsLocale(i18n.resolvedLanguage ?? i18n.language);
  const defaultSessionTitle = t('sessions.untitled', 'Untitled session');

  const historySessions = useMemo(() => {
    const map = new Map<SessionId, SessionMeta>();
    sessions.forEach((session) => {
      map.set(session.id, session);
    });
    return Array.from(map.values()).sort((a, b) => {
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
  }, [sessions]);

  const handleSelect = useCallback(
    (sessionId: SessionId) => {
      if (sessionId === activeSessionId) {
        setOpen(false);
        return;
      }
      onSelectSession?.(sessionId);
      setOpen(false);
    },
    [activeSessionId, onSelectSession]
  );

  const trigger = (
    <Button
      variant={compact ? 'ghost' : 'secondary'}
      size="small"
      icon={compact}

      disabled={historySessions.length === 0}
    >
      <History
        {...stylex.props(styles.historyTriggerIcon, !compact && styles.historyTriggerIconSpaced)}
      />
      {!compact && <span>{t('sessions.history', 'History')}</span>}
    </Button>
  );

  return (
    <Drawer.Root side={isMobile ? 'bottom' : 'end'} open={open} onOpenChange={setOpen}>
      <Drawer.Trigger render={trigger} />
      <Drawer.Content side={isMobile ? 'bottom' : 'end'} xstyle={styles.historyDrawer}>
        <Drawer.Header>
          <Drawer.Title>{t('sessions.history', 'History')}</Drawer.Title>
          <p {...stylex.props(styles.historySubtitle)}>{t('sessions.newSession.title')}</p>
        </Drawer.Header>
        <div {...stylex.props(styles.historyList)}>
          {historySessions.length === 0 ? (
            <div {...stylex.props(styles.historyEmpty)}>{t('sessions.noSessions')}</div>
          ) : (
            historySessions.map((session) => {
              const sessionTitle = (session.title ?? '').trim() || defaultSessionTitle;
              const createdAtLabel = (() => {
                const parsed = Date.parse(session.createdAt);
                if (Number.isNaN(parsed)) return session.createdAt;
                return formatDistanceToNow(parsed, {
                  addSuffix: true,
                  locale: localeObj,
                });
              })();
              const tone = resolveToneByStatus(session.status?.type ?? 'running');
              const statusLabel = t(
                `sessions.status.${session.status?.type ?? 'running'}` as const
              );
              const isActive = session.id === activeSessionId;

              return (
                <button
                  key={session.id}
                  {...stylex.props(styles.historyRow, isActive && styles.historyRowSelected)}
                  onClick={() => handleSelect(session.id as SessionId)}
                >
                  <div {...stylex.props(styles.historyRowBody)}>
                    <div
                      {...stylex.props(styles.historyStatusDot, STATUS_TONE_STYLES[tone ?? 'info'])}
                    />
                    <div {...stylex.props(styles.historyTextColumn)}>
                      <p {...stylex.props(styles.historyTitle)}>{sessionTitle}</p>
                      <div {...stylex.props(styles.historyMeta)}>
                        <span {...stylex.props(styles.historyMetaText)}>{createdAtLabel}</span>
                        <span {...stylex.props(styles.historySeparator)} />
                        <span {...stylex.props(styles.historyMetaText)}>{statusLabel}</span>
                      </div>
                    </div>
                    {isActive && <Badge>{t('common.current', 'Current')}</Badge>}
                  </div>
                </button>
              );
            })
          )}
        </div>
      </Drawer.Content>
    </Drawer.Root>
  );
}

/** Compact project/repo + branch info for the session header */
export function SessionProjectInfo({
  session,
  isLoading,
  isSyncing,
  isMachineOffline,
  t,
  localProjectMeta,
}: {
  session: SessionMeta;
  isLoading?: boolean;
  isSyncing?: boolean;
  isMachineOffline?: boolean;
  t: (key: string, fallback: string) => string;
  localProjectMeta?: { name?: string; rootPath?: string } | null;
}) {
  const project = session.project;
  const repoLabel = resolveProjectRepoLabel(project, session.repoFullName) ?? '';
  const branch =
    session.branchName?.trim() || getProjectRefBranch(project) || session.baseBranch?.trim() || '';
  const isGitLab = project?.kind === 'gitlab';
  const isGitHub = !isGitLab && (project?.kind === 'github' || !!repoLabel);
  const projectLabel = repoLabel;
  // Local projects: resolve name/path from machine metadata
  const localProjectName = localProjectMeta?.name ?? '';

  const hasProjectInfo = !!(projectLabel || localProjectName || branch);

  if (!hasProjectInfo) {
    return (
      <div {...stylex.props(styles.projectRoot)}>
        <div {...stylex.props(styles.projectLine)}>
          <span {...stylex.props(styles.projectIcon)}>
            <MessageCircle {...stylex.props(styles.projectIconGlyph)} />
          </span>
          <span {...stylex.props(styles.projectTitle)}>{t('sessions.chat', 'Chat')}</span>
          {isLoading && (
            <span {...stylex.props(styles.projectStatus)}>{t('common.loading', 'Loading')}</span>
          )}
          {isSyncing && <SessionSyncingIndicator />}
          {isMachineOffline && (
            <span
              {...stylex.props(styles.projectStatus)}
              title={t('sessions.machineOffline', 'Machine is offline')}
            >
              <FamiconsCloudOfflineOutline {...stylex.props(styles.projectIconGlyph)} />
            </span>
          )}
        </div>
      </div>
    );
  }

  return (
    <div {...stylex.props(styles.projectRoot)}>
      <div {...stylex.props(styles.projectLine)}>
        {(projectLabel || localProjectName) && (
          <span {...stylex.props(styles.projectIcon)}>
            {isGitLab ? (
              <GitLabIcon {...stylex.props(styles.projectIconGlyph)} />
            ) : isGitHub ? (
              <Github {...stylex.props(styles.projectIconGlyph)} />
            ) : (
              <Folder {...stylex.props(styles.projectIconGlyph)} />
            )}
          </span>
        )}
        <span {...stylex.props(styles.projectTitle)}>{projectLabel || localProjectName || ''}</span>
        {isLoading && (
          <span {...stylex.props(styles.projectStatus)}>{t('common.loading', 'Loading')}</span>
        )}
        {isSyncing && <SessionSyncingIndicator />}
        {isMachineOffline && (
          <span
            {...stylex.props(styles.projectStatus)}
            title={t('sessions.machineOffline', 'Machine is offline')}
          >
            <FamiconsCloudOfflineOutline {...stylex.props(styles.projectIconGlyph)} />
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * Owner-transfer state for the "···" menu. Only resolved on multi-member
 * workspaces — a solo workspace has nobody to hand the session to, so the
 * caller passes `undefined` and the submenu never renders.
 */
export type SessionOwnerMenuState = {
  members: WorkspaceMember[];
  getDisabledReason?: (userId: string) => string | null;
  /** Current `SessionMeta.userId`; may name someone who already left. */
  ownerUserId: string;
  onChangeOwner: (userId: string) => void | Promise<void>;
  /** Member whose write is still in flight — keeps the row from looking inert. */
  pendingUserId?: string | null;
};

/**
 * Navigation across the presentation-only "opened by" relationship (see
 * `lib/session-opened-by-tree.ts`). Both directions live here so an
 * MCP-opened independent Session can walk back to the Session that created it,
 * and an opener can reach every Session it opened, from inside the
 * conversation — not only from the sidebar tree.
 */
export type SessionOpenedByMenuState = {
  /** The Session that created this one; navigation exists only while it resolves. */
  openedBy?: {
    sessionId: SessionId;
    title: string;
    target: SessionNavigationTarget | null;
  } | null;
  /** Independent Sessions this Session opened, oldest first. */
  opened?: Array<{ sessionId: SessionId; title: string; target: SessionNavigationTarget }>;
  onOpenSession: (target: SessionNavigationTarget) => void;
};

/** Session header "···" menu — context, visibility, sharing, and session actions. */
export function resolveSessionInfoFields({
  session,
  localProjectRootPath,
  workspacePath,
  machineName,
  hasPullRequest,
  hasSharing,
  hasOwner,
}: {
  session: SessionMeta;
  localProjectRootPath?: string | null;
  workspacePath?: string | null;
  machineName?: string | null;
  hasPullRequest: boolean;
  hasSharing: boolean;
  hasOwner: boolean;
}) {
  const project = session.project;
  const repoFullName = resolveProjectRepoLabel(project, session.repoFullName) ?? '';
  const isRemoteRepo =
    project?.kind === 'github' || project?.kind === 'gitlab' || Boolean(repoFullName);
  const baseBranch = session.baseBranch?.trim() || getProjectRefBranch(project) || '';
  const currentBranch = session.branchName?.trim() || '';
  const localPath = localProjectRootPath ?? '';
  const trimmedWorkspacePath = workspacePath?.trim() || '';
  const showBaseBranchContext = Boolean(
    currentBranch && baseBranch && currentBranch !== baseBranch
  );
  const hasSessionInfo = Boolean(
    (isRemoteRepo && repoFullName) ||
    currentBranch ||
    baseBranch ||
    hasPullRequest ||
    machineName ||
    trimmedWorkspacePath ||
    localPath ||
    hasSharing ||
    hasOwner
  );
  return {
    project,
    repoFullName,
    isRemoteRepo,
    baseBranch,
    currentBranch,
    localPath,
    trimmedWorkspacePath,
    showBaseBranchContext,
    hasSessionInfo,
  };
}

function resolveTeamShareState(
  sharing: SessionSharingState,
  onShareWithTeam: (() => void | Promise<void>) | undefined,
  t: SessionSharingTranslator
) {
  const disabled =
    !onShareWithTeam ||
    sharing.visibility === 'unknown' ||
    (sharing.visibility === 'private' &&
      (sharing.privateReason === 'machine-not-registered' || !sharing.canManage));
  if (sharing.visibility === 'unknown') {
    return {
      disabled,
      iconKind: 'loading' as const,
      label: t('sessions.sharing.loadingAction', 'Checking sharing…'),
    };
  }
  if (sharing.privateReason === 'machine-not-registered') {
    return {
      disabled,
      iconKind: 'register' as const,
      label: t('sessions.sharing.registerDeviceToShare', 'Register this device before sharing'),
    };
  }
  if (sharing.canManage) {
    return {
      disabled,
      iconKind: 'manage' as const,
      label: t('sessions.sharing.shareWithTeam', 'Share with team…'),
    };
  }
  return {
    disabled,
    iconKind: 'locked' as const,
    label: t('sessions.sharing.onlyOwnerCanShare', 'Only the device owner can share'),
  };
}

function copySessionValueWithToast(
  copyTextToClipboard: (text: string) => Promise<void>,
  text: string,
  successMessage: string,
  t: SessionSharingTranslator
) {
  void copyTextToClipboard(text)
    .then(() => toast.success(successMessage))
    .catch(() => toast.error(t('sessions.copyFailed', 'Unable to copy')));
}

export function SessionHeaderMenu({
  session,
  localProjectMeta,
  workspacePath,
  machineName,
  onForkAsText,
  onCopyConversationHistory,
  onCopyUrl,
  onCopyDeepLink,
  onOpenPublicShare,
  sharing,
  onShareWithTeam,
  onShareAsImage,
  onOpenSearch,
  onFork: requestedFork,
  isForking = false,
  forkWorktreeAvailability = 'hidden',
  onForkMenuOpen,
  onRename,
  onSetParentConversation,
  onSnooze,
  onSettle,
  onMoveToFocus,
  owner,
  openedByRelations,
  onArchive,
  onRestore,
  onDelete,
  pinned = false,
  onTogglePin,
  onMarkUnread,
  readOnly = false,
  compact = false,
  openInIde,
  openInFileManager,
  isLauncherPillVisible,
  pullRequest,
  continuationTweaks,
  infoOpen: controlledInfoOpen,
  onInfoOpenChange: controlledOnInfoOpenChange,
  onRequestCustomSnooze,
  t,
}: {
  session: SessionMeta;
  localProjectMeta?: { name?: string; rootPath?: string } | null;
  workspacePath?: string | null;
  /** Session machine display name — shown as an info row (moved here from the
   * old composer bottom bar so the composer stays a single footer row). */
  machineName?: string | null;
  onForkAsText?: () => void | Promise<void>;
  onCopyConversationHistory?: () => void | Promise<void>;
  onCopyUrl?: () => void | Promise<void>;
  onCopyDeepLink?: () => void | Promise<void>;
  /** Opens the page-owned static-share editor. Omitted when publishing is unavailable. */
  onOpenPublicShare?: () => void;
  sharing?: SessionSharingState;
  onShareWithTeam?: () => void | Promise<void>;
  /** Opens the share-as-image preview dialog. Pure local feature; no gating. */
  onShareAsImage?: () => void;
  onOpenSearch?: () => void | Promise<void>;
  onFork?: (destination?: SessionForkDestination) => void | Promise<void>;
  isForking?: boolean;
  forkWorktreeAvailability?: SessionForkWorktreeAvailability;
  onForkMenuOpen?: () => void;
  onRename?: () => void | Promise<void>;
  /** Attach, reparent, or detach (`null`) a root conversation's logical parent. */
  onSetParentConversation?: (parentConversationId: SessionId | null) => void | Promise<void>;
  onSnooze?: (snoozedUntil: number) => void | Promise<void>;
  onSettle?: () => void | Promise<void>;
  onMoveToFocus?: () => void | Promise<void>;
  /** Multi-member workspaces only; omitted elsewhere. */
  owner?: SessionOwnerMenuState;
  /** Omitted when this Session neither opened nor was opened by another. */
  openedByRelations?: SessionOpenedByMenuState;
  onArchive?: () => void | Promise<void>;
  onRestore?: () => void | Promise<void>;
  onDelete?: () => void | Promise<void>;
  pinned?: boolean;
  onTogglePin?: () => void | Promise<void>;
  onMarkUnread?: () => void | Promise<void>;
  readOnly?: boolean;
  compact?: boolean;
  continuationTweaks?: React.ReactNode;
  /** Electron path launchers; always listed in `⋯` so CSS-hidden pills stay reachable. */
  openInIde?: {
    options: PathLauncherOption[];
    selected: PathLauncherOption;
    onOpen: () => void;
    onSelect: (launcher: PathLauncherOption) => void;
  };
  /**
   * Opens this session's directory in Finder, File Explorer, or the host file
   * manager. Stays in `⋯` even when the editor pill is on screen — it is not
   * one of the editor choices.
   */
  openInFileManager?: {
    label: string;
    onOpen: () => void;
  };
  /** Whether the header's launcher pill is on screen; read when the menu opens. */
  isLauncherPillVisible?: () => boolean;
  /** The session's current pull request, listed in the info dialog. */
  pullRequest?: SessionInfoPullRequest;
  infoOpen?: boolean;
  onInfoOpenChange?: (open: boolean) => void;
  onRequestCustomSnooze?: (target: CustomSnoozeDialogTarget) => void;
  t: SessionSharingTranslator;
}) {
  const { copyTextToClipboard } = useWindowClipboard();
  const rpcReason = useMachineRpcFeatureReason(session.machineId);
  const onFork = rpcReason ? undefined : requestedFork;
  const exportReason = useWorkspaceFeatureReason('export');
  const sharingReason = useWorkspaceFeatureReason('sharing');
  const previewReason = useWorkspaceFeatureReason('remote-preview');
  const isArchived = !!session.isArchived;
  const [internalCustomSnoozeTarget, setInternalCustomSnoozeTarget] =
    useState<CustomSnoozeDialogTarget | null>(null);
  const requestCustomSnooze = onRequestCustomSnooze ?? setInternalCustomSnoozeTarget;
  const openParentPicker = useOpenParentConversationPicker();
  const currentParentId = resolveSidebarLogicalParentRowId(session) as SessionId | null;
  const canEditParentConversation = Boolean(
    !readOnly && !isArchived && !session.parentSessionId && onSetParentConversation
  );
  const statusNow = new Date(getServerNow());
  const statusGroup = resolveSessionStatusGroup(session, statusNow.getTime());
  const infoOwner = isArchived ? undefined : owner;
  const {
    project,
    repoFullName,
    isRemoteRepo,
    baseBranch,
    currentBranch,
    localPath,
    trimmedWorkspacePath,
    showBaseBranchContext,
    hasSessionInfo,
  } = resolveSessionInfoFields({
    session,
    localProjectRootPath: localProjectMeta?.rootPath,
    workspacePath,
    machineName,
    hasPullRequest: Boolean(pullRequest),
    hasSharing: Boolean(sharing),
    hasOwner: Boolean(infoOwner),
  });
  const teamShareState =
    sharing && !sharingReason && sharing.visibility !== 'team'
      ? resolveTeamShareState(sharing, onShareWithTeam, t)
      : null;
  const conversationWide = useAtomValue(conversationWideModeAtom);
  const setConversationWide = useSetAtom(conversationWideModeAtom);
  const [internalInfoOpen, setInternalInfoOpen] = useState(false);
  const infoOpen = controlledInfoOpen ?? internalInfoOpen;
  const setInfoOpen = controlledOnInfoOpenChange ?? setInternalInfoOpen;
  const [launcherPillVisible, setLauncherPillVisible] = useState(false);
  const sessionPlacement =
    machineName && project?.kind === 'local'
      ? session.isWorktree
        ? ('worktree' as const)
        : ('local' as const)
      : undefined;
  const showStatusMenu =
    !isArchived &&
    Boolean(
      onSnooze ||
      (statusGroup !== 'settled' && onSettle) ||
      (statusGroup !== 'focus' && onMoveToFocus)
    );

  const openedBySession = openedByRelations?.openedBy ?? null;
  const openedSessions = openedByRelations?.opened ?? [];
  const openedByRelationRows =
    openedByRelations && (openedBySession || openedSessions.length > 0) ? (
      <>
        {openedBySession ? (
          <Menu.Item
            xstyle={styles.headerMenuItem}
            disabled={!openedBySession.target}
            onClick={() => {
              if (openedBySession.target) {
                openedByRelations.onOpenSession(openedBySession.target);
              }
            }}
            title={openedBySession.title}
            icon={CornerLeftUp}
          >
            {t('sessions.openedBy.openOpener', 'Opened by')}: {openedBySession.title}
          </Menu.Item>
        ) : null}
        {openedSessions.length > 0 ? (
          <Menu.Submenu>
            <Menu.SubmenuTrigger xstyle={styles.headerMenuItem} icon={GitBranchPlus}>
              {t('sessions.openedBy.openedSessions', 'Opened sessions')} ({openedSessions.length})
            </Menu.SubmenuTrigger>
            <Menu.Content maxHeight="calc(var(--spacing) * 72)" minWidth={200} maxWidth={280}>
              {openedSessions.map((opened) => (
                <Menu.Item
                  key={opened.sessionId}
                  onClick={() => {
                    openedByRelations.onOpenSession(opened.target);
                  }}
                  title={opened.title}
                >
                  {opened.title}
                </Menu.Item>
              ))}
            </Menu.Content>
          </Menu.Submenu>
        ) : null}
      </>
    ) : null;

  const openInIdeMenu = (() => {
    if (!openInIde || openInIde.options.length === 0) return null;
    const SelectedIcon = getPathLauncherIcon(openInIde.selected);
    const openLabel = t('sessions.openInIde', 'Open in {{name}}', {
      name: openInIde.selected.label,
    });
    if (openInIde.options.length === 1) {
      return (
        <Menu.Item xstyle={styles.headerMenuItem} icon={SelectedIcon} onClick={openInIde.onOpen}>
          {openLabel}
        </Menu.Item>
      );
    }
    return (
      <Menu.Submenu>
        <Menu.SubmenuTrigger xstyle={styles.headerMenuItem} icon={SelectedIcon}>
          {openLabel}
        </Menu.SubmenuTrigger>
        <Menu.Content>
          <Menu.RadioGroup
            value={getPathLauncherId(openInIde.selected)}
            onValueChange={(launcherId) => {
              const target = openInIde.options.find(
                (option) => getPathLauncherId(option) === launcherId
              );
              if (target) openInIde.onSelect(target);
            }}
          >
            {openInIde.options.map((launcher) => {
              const launcherId = getPathLauncherId(launcher);
              const LauncherIcon = getPathLauncherIcon(launcher);
              return (
                <Menu.RadioItem
                  key={launcherId}
                  value={launcherId}
                  icon={LauncherIcon}
                  indicator="check"
                  indicatorSide="end"
                >
                  {launcher.label}
                </Menu.RadioItem>
              );
            })}
          </Menu.RadioGroup>
        </Menu.Content>
      </Menu.Submenu>
    );
  })();

  const copyToClipboard = useCallback(
    (text: string, successMessage: string) =>
      copySessionValueWithToast(copyTextToClipboard, text, successMessage, t),
    [copyTextToClipboard, t]
  );

  return (
    <>
      <Menu.Root
        onOpenChange={(open) => {
          if (!open) return;
          onForkMenuOpen?.();
          setLauncherPillVisible(isLauncherPillVisible?.() ?? false);
        }}
      >
        <Menu.Trigger
          render={
            <Button
              variant="ghost"
              icon
              height="calc(var(--spacing) * 7)"
              width="calc(var(--spacing) * 7)"
              className={[
                stylex.props(messageActionLabelTheme, messageActionMutedInkTheme).className,
                WINDOW_DRAG_EXEMPT_CLASS,
              ]
                .filter(Boolean)
                .join(' ')}
              aria-label={t('sessions.moreActions', 'More actions')}
            >
              <Ellipsis {...stylex.props(styles.historyTriggerIcon)} />
            </Button>
          }
        >
          <Button
            variant="ghost"
            icon
            height="calc(var(--spacing) * 7)"
            width="calc(var(--spacing) * 7)"
            className={WINDOW_DRAG_EXEMPT_CLASS}
            xstyle={[styles.shrink, styles.muted]}
            aria-label={t('sessions.moreActions', 'More actions')}
          >
            <Ellipsis {...stylex.props(styles.historyTriggerIcon)} />
          </Button>
        </Menu.Trigger>
        <Menu.Content align="end" minWidth={200} maxWidth={290}>
          {/* Where the session lives (repository, branch, PR, machine, path,
              access, owner) opens in one dialog instead of stacking rows here. */}
          {!compact && hasSessionInfo ? (
            <Menu.Item icon={Info} onClick={() => setInfoOpen(true)}>
              {t('sessions.info.menu', 'Session info…')}
            </Menu.Item>
          ) : null}

          {/* View preference, not a session action: device-local toggle mirrored
              from Settings > Appearance. It sits with "Session info…" above the
              actions — the page's own display option, like Notion's page
              controls. A trailing Switch, not a checkmark; the row stays open
              so the flip is visible. */}
          <Menu.Item
            xstyle={styles.headerMenuItem}
            closeOnClick={false}
            onClick={() => setConversationWide(!conversationWide)}
            icon={MoveHorizontal}
            endContent={
              <Switch
                // The menu row owns keyboard focus. A tabbable nested switch
                // otherwise receives initial focus even when opened by mouse.
                tabIndex={-1}
                checked={conversationWide}
                onCheckedChange={(checked) => setConversationWide(checked === true)}
                onClick={(event) => event.stopPropagation()}
                aria-label={t('sessions.fullWidth', 'Full width')}
                className={stylex.props(styles.shrink).className}
              />
            }
          >
            {t('sessions.fullWidth', 'Full width')}
          </Menu.Item>

          <Menu.Separator />

          {onTogglePin ? (
            <Menu.Item
              xstyle={styles.headerMenuItem}
              icon={pinned ? PinOff : Pin}
              onClick={() => {
                void onTogglePin();
              }}
            >
              {t(
                pinned ? 'sessions.contextMenu.unpin' : 'sessions.contextMenu.pin',
                pinned ? 'Unpin Session' : 'Pin Session'
              )}
            </Menu.Item>
          ) : null}

          {onMarkUnread ? (
            <Menu.Item
              xstyle={styles.headerMenuItem}
              icon={Mail}
              onClick={() => {
                void onMarkUnread();
              }}
            >
              {t('sessions.contextMenu.markUnread', 'Mark as unread')}
            </Menu.Item>
          ) : null}

          {onRename && !isArchived && (
            <Menu.Item
              icon={Pencil}
              onClick={() => {
                void onRename();
              }}
            >
              {t('sidebar.renameChat.title', 'Rename Chat')}
            </Menu.Item>
          )}

          {onOpenSearch && (
            <Menu.Item
              xstyle={styles.headerMenuItem}
              icon={Search}
              onClick={() => {
                void onOpenSearch();
              }}
            >
              {t('sessions.findInConversation', 'Find in session')}
            </Menu.Item>
          )}

          {!readOnly && (onFork || onForkAsText || (onCopyConversationHistory && !exportReason)) ? (
            <Menu.Submenu>
              <Menu.SubmenuTrigger
                xstyle={styles.headerMenuItem}
                icon={isForking ? <Spinner size="small" label={null} /> : GitFork}
              >
                {t('sessions.forkSession', 'Fork session')}
              </Menu.SubmenuTrigger>
              <Menu.Content minWidth="13rem">
                {onFork &&
                  !isArchived &&
                  getSessionForkDestinationOptions(t, forkWorktreeAvailability).map((option) => {
                    const disabled = option.disabled || isForking;
                    const item = (
                      <Menu.Item
                        key={option.id}
                        disabled={disabled}
                        onClick={() => {
                          void onFork(option.id);
                        }}
                        icon={
                          option.id === 'new-worktree' ? (
                            <WorktreeIcon {...stylex.props(styles.forkWorktreeGlyph)} />
                          ) : (
                            <Folder size="100%" />
                          )
                        }
                        endContent={
                          option.status ? (
                            <span {...stylex.props(styles.forkStatus)}>{option.status}</span>
                          ) : undefined
                        }
                      >
                        {option.label}
                      </Menu.Item>
                    );
                    // The submenu usually opens toward the conversation, so the
                    // explanation sits on that side instead of over the parent menu.
                    return disabled ? (
                      item
                    ) : (
                      <SessionForkOptionTooltip
                        key={option.id}
                        description={option.description}
                        side="left"
                      >
                        {item}
                      </SessionForkOptionTooltip>
                    );
                  })}
                {onForkAsText && (
                  <Menu.Item
                    icon={MessageSquareShare}
                    onClick={() => {
                      void onForkAsText();
                    }}
                  >
                    {t('sessions.forkAsText.action', 'Fork conversation as text')}
                  </Menu.Item>
                )}
                {onCopyConversationHistory && !exportReason && (
                  <Menu.Item
                    icon={Copy}
                    onClick={() => {
                      void onCopyConversationHistory();
                    }}
                  >
                    {t('sessions.copyContextMarkdown', 'Copy context as Markdown')}
                  </Menu.Item>
                )}
              </Menu.Content>
            </Menu.Submenu>
          ) : null}

          {continuationTweaks && (
            <Menu.Submenu>
              <Menu.SubmenuTrigger icon={SlidersHorizontal}>
                {t('sessions.continuation.tweaks.title', '自动化设置')}
              </Menu.SubmenuTrigger>
              <Menu.Content xstyle={themeStyles.glyph}>{continuationTweaks}</Menu.Content>
            </Menu.Submenu>
          )}

          {openedByRelationRows}

          {canEditParentConversation ? (
            <>
              <Menu.Item
                xstyle={styles.headerMenuItem}
                icon={GitBranchPlus}
                onClick={() =>
                  openParentPicker({
                    sessionId: session.id,
                    sessionTitle: session.title ?? '',
                    onSelectParent: onSetParentConversation
                      ? async (_id, parentId) => {
                          await onSetParentConversation(parentId);
                        }
                      : undefined,
                  })
                }
              >
                {currentParentId
                  ? t(
                      'sessions.contextMenu.changeParentConversation',
                      'Change parent conversation…'
                    )
                  : t('sessions.contextMenu.setParentConversation', 'Set parent conversation…')}
              </Menu.Item>
              {currentParentId ? (
                <Menu.Item
                  xstyle={styles.headerMenuItem}
                  icon={Unlink}
                  onClick={() => {
                    void Promise.resolve(onSetParentConversation?.(null)).catch((error: unknown) =>
                      toast.error(error instanceof Error ? error.message : String(error))
                    );
                  }}
                >
                  {t('sessions.contextMenu.detachFromParent', 'Detach as standalone')}
                </Menu.Item>
              ) : null}
            </>
          ) : null}

          {/* The header pill is the primary launcher; the menu lists it only
              while the narrow-page container query hides that pill. Opening the
              folder in Finder / Explorer stays here either way. */}
          {launcherPillVisible ? null : openInIdeMenu}
          {openInFileManager ? (
            <Menu.Item icon={FolderOpen} onClick={() => void openInFileManager.onOpen()}>
              {openInFileManager.label}
            </Menu.Item>
          ) : null}

          {!readOnly || onTogglePin || onMarkUnread || openedByRelationRows ? (
            <Menu.Separator />
          ) : null}

          {showStatusMenu ? (
            <Menu.Submenu>
              <Menu.SubmenuTrigger icon={CircleDot}>
                {t('sessions.status.change', 'Change status')}
              </Menu.SubmenuTrigger>
              <Menu.Content xstyle={themeStyles.glyph2}>
                {onSnooze ? (
                  <Menu.Submenu>
                    <Menu.SubmenuTrigger icon={AlarmClock}>
                      {t('sessions.contextMenu.snooze', 'Later')}
                    </Menu.SubmenuTrigger>
                    <Menu.Content xstyle={themeStyles.glyph2}>
                      {buildLocalizedSnoozePresets(statusNow, t).map((preset) => (
                        <Menu.Item key={preset.id} onClick={() => void onSnooze(preset.timestamp)}>
                          <span {...stylex.props(themeStyles.row)}>
                            <span>{preset.label}</span>
                            <span {...stylex.props(themeStyles.hint)}>{preset.countdown}</span>
                          </span>
                        </Menu.Item>
                      ))}
                      <Menu.Separator />
                      <Menu.Item
                        icon={Timer}
                        onClick={() =>
                          requestCustomSnooze({
                            sessionId: session.id,
                            title: session.title ?? '',
                          })
                        }
                      >
                        {t('sessions.contextMenu.snoozeCustom', 'Custom time…')}
                      </Menu.Item>
                    </Menu.Content>
                  </Menu.Submenu>
                ) : null}
                {statusGroup !== 'settled' && onSettle ? (
                  <Menu.Item icon={CheckCircle2} onClick={() => void onSettle()}>
                    {t('sessions.contextMenu.settle', 'Settle')}
                  </Menu.Item>
                ) : null}
                {statusGroup !== 'focus' && onMoveToFocus ? (
                  <Menu.Item icon={ArrowUpCircle} onClick={() => void onMoveToFocus()}>
                    {t('sessions.contextMenu.moveToFocus', 'Move to Focus')}
                  </Menu.Item>
                ) : null}
              </Menu.Content>
            </Menu.Submenu>
          ) : null}

          {!readOnly ? (
            <Menu.Submenu>
              <Menu.SubmenuTrigger icon={Share2}>
                {t('sharing.manager.title', 'Share')}
              </Menu.SubmenuTrigger>
              <Menu.Content xstyle={themeStyles.glyph2}>
                {onOpenPublicShare && !sharingReason && (
                  <Menu.Item icon={Link} onClick={onOpenPublicShare}>
                    {t('sessions.share.publicLink', 'Public link…')}
                  </Menu.Item>
                )}
                {/* Copy URL stays in the Copy submenu even for private sessions (the
                link still works for the owner); sharing is a separate action that
                only appears while the conversation isn't team-visible. */}
                {teamShareState ? (
                  <Menu.Item
                    disabled={teamShareState.disabled}
                    onClick={() => {
                      void onShareWithTeam?.();
                    }}
                    icon={
                      teamShareState.iconKind === 'loading' ? (
                        <Spinner size="small" label={null} />
                      ) : teamShareState.iconKind === 'register' ? (
                        <Monitor size="100%" />
                      ) : teamShareState.iconKind === 'manage' ? (
                        Users
                      ) : (
                        LockKeyhole
                      )
                    }
                  >
                    {teamShareState.label}
                  </Menu.Item>
                ) : null}
                {sharingReason ? (
                  <Menu.Item disabled icon={Share2}>
                    <WorkspaceFeatureReasonText reason={sharingReason} />
                  </Menu.Item>
                ) : null}
                <Menu.Item
                  disabled={!!exportReason || !onShareAsImage}
                  title={exportReason}
                  onClick={() => {
                    onShareAsImage?.();
                  }}
                  icon={Image}
                >
                  {exportReason ? (
                    <WorkspaceFeatureReasonText reason={exportReason} />
                  ) : (
                    t('sessions.shareAsImage', 'Share as image…')
                  )}
                </Menu.Item>
              </Menu.Content>
            </Menu.Submenu>
          ) : null}

          <Menu.Submenu>
            <Menu.SubmenuTrigger xstyle={styles.headerMenuItem} icon={Copy}>
              {t('sessions.copy', 'Copy')}
            </Menu.SubmenuTrigger>
            <Menu.Content minWidth={200}>
              {showBaseBranchContext ? (
                <>
                  <Menu.Item
                    onClick={() =>
                      copyToClipboard(
                        baseBranch,
                        t('sessions.baseBranchCopied', 'Base branch name copied to clipboard')
                      )
                    }
                    title={baseBranch}
                    icon={GitBranch}
                  >
                    {t('sessions.copyBaseBranch', 'Copy base branch')}
                  </Menu.Item>
                  <Menu.Separator />
                </>
              ) : null}
              {!readOnly || trimmedWorkspacePath ? (
                <Menu.Item
                  onClick={() =>
                    copyToClipboard(
                      trimmedWorkspacePath,
                      t(
                        'sessions.workspacePathCopied',
                        'Session workspace path copied to clipboard'
                      )
                    )
                  }
                  disabled={!trimmedWorkspacePath}
                  title={
                    trimmedWorkspacePath ||
                    t('sessions.copyPathUnavailable', 'Workspace path unavailable')
                  }
                  icon={Folder}
                >
                  {t('sessions.copyPath', 'Copy path')}
                </Menu.Item>
              ) : null}
              <Menu.Item
                onClick={() => {
                  void onCopyConversationHistory?.();
                }}
                disabled={!!exportReason || !onCopyConversationHistory}
                title={
                  exportReason ??
                  (onCopyConversationHistory
                    ? undefined
                    : t(
                        'sessions.copyConversationHistoryUnavailable',
                        'Conversation history is unavailable for this tab'
                      ))
                }
                icon={FileText}
              >
                {t('sessions.copyAsMarkdown', 'Copy as Markdown')}
              </Menu.Item>
              {onCopyUrl ? (
                <Menu.Item
                  onClick={() => {
                    void onCopyUrl();
                  }}
                  icon={Link}
                >
                  {t('sessions.copyUrl', 'Copy URL')}
                </Menu.Item>
              ) : null}
              {onCopyDeepLink ? (
                <Menu.Item onClick={() => void onCopyDeepLink()} icon={SquareArrowOutUpRight}>
                  {t('sessions.copyDeepLink', 'Copy deeplink')}
                </Menu.Item>
              ) : null}
            </Menu.Content>
          </Menu.Submenu>

          {!readOnly ? (
            <Menu.Item
              xstyle={styles.headerMenuItem}
              disabled={!!exportReason || !onShareAsImage}
              title={exportReason}
              onClick={() => {
                onShareAsImage?.();
              }}
              icon={Image}
            >
              {exportReason ? (
                <WorkspaceFeatureReasonText reason={exportReason} />
              ) : (
                t('sessions.shareAsImage', 'Share as image…')
              )}
            </Menu.Item>
          ) : null}

          {!readOnly && rpcReason ? (
            <Menu.Item disabled>
              <WorkspaceFeatureReasonText reason={rpcReason} />
            </Menu.Item>
          ) : null}
          {!readOnly && previewReason ? (
            <Menu.Item disabled>
              <WorkspaceFeatureReasonText reason={previewReason} />
            </Menu.Item>
          ) : null}

          {/* Archive / Restore + Delete */}
          {isArchived
            ? (onRestore || onDelete) && (
                <>
                  <Menu.Separator />
                  {onRestore && (
                    <Menu.Item
                      xstyle={styles.headerMenuItem}
                      onClick={() => {
                        void onRestore();
                      }}
                      icon={ArchiveRestore}
                    >
                      {t('archive.restore', 'Restore session')}
                    </Menu.Item>
                  )}
                  {onDelete && (
                    <Menu.Item
                      xstyle={styles.headerMenuItem}
                      tone="destructive"
                      onClick={() => {
                        void onDelete();
                      }}
                      icon={Trash2}
                    >
                      {t('archive.delete', 'Delete permanently')}
                    </Menu.Item>
                  )}
                </>
              )
            : onArchive && (
                <>
                  <Menu.Separator />
                  <Menu.Item
                    xstyle={styles.headerMenuItem}
                    onClick={() => {
                      void onArchive();
                    }}
                    icon={Archive}
                  >
                    {t('sessions.archive', 'Archive session')}
                  </Menu.Item>
                </>
              )}
        </Menu.Content>
      </Menu.Root>
      {onSnooze && !onRequestCustomSnooze ? (
        <CustomSnoozeDialog
          target={internalCustomSnoozeTarget}
          now={statusNow}
          onClose={() => setInternalCustomSnoozeTarget(null)}
          onConfirm={(_sessionId, snoozedUntil) => void onSnooze(snoozedUntil)}
        />
      ) : null}
      <SessionInfoDialog
        open={infoOpen}
        onOpenChange={setInfoOpen}
        repoFullName={isRemoteRepo ? repoFullName || undefined : undefined}
        currentBranch={currentBranch || undefined}
        baseBranch={baseBranch || undefined}
        pullRequest={pullRequest}
        machineName={machineName}
        placement={sessionPlacement}
        workspacePath={trimmedWorkspacePath || localPath || undefined}
        sharing={sharing}
        owner={infoOwner}
        t={t}
      />
    </>
  );
}

export function SessionSearchBar({
  query,
  currentIndex,
  totalCount,
  inputRef,
  onQueryChange,
  onPrevious,
  onNext,
  onClose,
  t,
}: {
  query: string;
  currentIndex: number;
  totalCount: number;
  inputRef: { current: HTMLInputElement | null };
  onQueryChange: (value: string) => void;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
  t: (key: string, fallback: string, vars?: Record<string, unknown>) => string;
}) {
  const hasQuery = query.length > 0;
  const hasResults = totalCount > 0;
  const noResults = hasQuery && !hasResults;

  const countLabel = hasResults
    ? t('sessions.searchResultPosition', '{{current}} / {{total}}', {
        current: currentIndex + 1,
        total: totalCount,
      })
    : hasQuery
      ? t('sessions.searchNoResults', 'No results')
      : '';

  const renderNavButton = (
    Icon: typeof ArrowUp,
    label: string,
    shortcut: string,
    onClick: () => void
  ) => {
    const button = (
      <Button
        type="button"
        variant="ghost"
        icon
        height="calc(var(--spacing) * 6)"
        width="calc(var(--spacing) * 6)"
        className={stylex.props(messageActionButtonTheme, messageActionInkTheme).className}
        xstyle={[styles.searchButton, styles.searchButtonDisabled]}
        disabled={!hasResults}
        onClick={onClick}
        aria-label={label}
      >
        <Icon {...stylex.props(styles.menuIcon)} strokeWidth={2} />
      </Button>
    );
    if (!hasResults) return button;
    return (
      <Tooltip.Root>
        <Tooltip.Trigger delay={400} render={button} />
        <Tooltip.Content
          side="bottom"
          className={stylex.props(styles.searchTooltipLayout, styles.searchTooltipTokens).className}
        >
          <span>{label}</span>
          <span {...stylex.props(styles.searchShortcut)}>{shortcut}</span>
        </Tooltip.Content>
      </Tooltip.Root>
    );
  };

  return (
    <div {...stylex.props(styles.searchOverlay)}>
      <div
        role="search"
        {...withClassName(
          stylex.props(styles.searchSurface, noResults && styles.searchSurfaceNoResults),
          'group/search'
        )}
      >
        <Search
          {...stylex.props(
            styles.menuIcon,
            styles.menuIconFixed,
            styles.searchIcon,
            hasQuery && styles.searchIconQuery,
            noResults && styles.searchIconNoResults
          )}
          strokeWidth={2}
        />
        <Input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={t('sessions.findInConversation', 'Find in session')}
          aria-label={t('sessions.findInConversation', 'Find in session')}
          controlHeight="calc(var(--spacing) * 7)"
          xstyle={[styles.searchInputLayout, styles.searchInputTokens, styles.searchInput]}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              if (event.shiftKey) {
                onPrevious();
              } else {
                onNext();
              }
              return;
            }
            if (event.key === 'Escape') {
              event.preventDefault();
              if (query) {
                onQueryChange('');
                return;
              }
              onClose();
            }
          }}
        />

        {hasQuery && (
          <span
            {...stylex.props(styles.searchCount, !hasResults && styles.searchCountNoResults)}
            aria-live="polite"
          >
            {countLabel}
          </span>
        )}

        <Separator
          orientation="vertical"
          xstyle={[styles.searchSeparatorLayout, styles.searchSeparator]}
        />

        <div {...stylex.props(styles.searchActions)}>
          {renderNavButton(
            ArrowUp,
            t('sessions.previousResult', 'Previous result'),
            '⇧↵',
            onPrevious
          )}
          {renderNavButton(ArrowDown, t('sessions.nextResult', 'Next result'), '↵', onNext)}
          <Tooltip.Root>
            <Tooltip.Trigger
              delay={400}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  icon
                  height="calc(var(--spacing) * 6)"
                  width="calc(var(--spacing) * 6)"
                  className={
                    stylex.props(messageActionButtonTheme, messageActionInkTheme).className
                  }
                  xstyle={styles.searchButton}
                  onClick={onClose}
                  aria-label={t('common.close', 'Close')}
                >
                  <X {...stylex.props(styles.menuIcon)} strokeWidth={2} />
                </Button>
              }
            />
            <Tooltip.Content
              side="bottom"
              className={
                stylex.props(styles.searchTooltipLayout, styles.searchTooltipTokens).className
              }
            >
              <span>{t('common.close', 'Close')}</span>
              <span {...stylex.props(styles.searchShortcut)}>Esc</span>
            </Tooltip.Content>
          </Tooltip.Root>
        </div>
      </div>
    </div>
  );
}

export interface SessionChatInterfaceProps {
  claimNavigationFocus?: () => boolean;
  session: SessionMeta;
  workspaceSession?: SessionMeta | null;
  className?: string;
  hideHeader?: boolean;
  /** Renders the root conversation's existing header controller in the desktop tab row. */
  toolbar?: SessionChatToolbar;
  onFileDiffClick?: (turnId: string, filePath: string) => void;
  onFilePathClick?: (filePath: string) => void;
  /** Opens an agent-uploaded HTML source path directly in rendered file preview. */
  onOpenHtmlFile?: (filePath: string) => void;
  /** Opens an attachment preview as a side-panel tab; false when there is no panel. */
  onOpenFileAttachment?: (file: SessionFilePayload, sessionId: SessionId) => boolean;
  messageFileDiffEntriesByTurn?: MessageFileDiffEntriesByTurn;
  /** Optional replacement for the GitHub badge area in the header. */
  headerActionsSlot?: React.ReactNode;
  /** Optional action rendered after the session menu at the far right of the header. */
  headerEndSlot?: React.ReactNode;
  /** Optional action rendered before the session title at the far left of the header. */
  headerStartSlot?: React.ReactNode;
  /** Optional override for split header/message layouts where another surface owns doc sync. */
  titleSyncing?: boolean;
  /** Content rendered between the header and message area (e.g. tab bar) */
  subHeader?: React.ReactNode;
  /** When true, hide the message area and input but keep the header and subHeader visible */
  hideMessageArea?: boolean;
  /** When false, keep the local doc mounted without holding the remote room subscription. */
  syncEnabled?: boolean;
  /**
   * Whether this mounted surface is actually on screen. Session tabs and side
   * chats stay mounted while hidden, so the read receipt must be gated on real
   * visibility: otherwise opening a parent session marks every one of its
   * sub-sessions read without the user ever seeing them.
   */
  isVisible?: boolean;
  /** External imported history is refreshing; input remains editable but sending is blocked. */
  isExternalHistoryRefreshing?: boolean;
  /** Display label for the external history provider currently refreshing. */
  externalHistoryProviderLabel?: string;
  /** Called when a comment reference chip is clicked to navigate to the comment in diff */
  onNavigateToComment?: (reference: CommentReferencePayload) => void;
  /** Called whenever comment references attached to the input change. */
  onCommentReferencesChange?: (references: CommentReferencePayload[]) => void;
  /** Called whenever visual annotation references attached to the input change. */
  onVisualAnnotationReferencesChange?: (references: VisualAnnotationReferencePayload[]) => void;
  /** Called after a send containing visual annotation references is accepted. */
  onVisualAnnotationReferencesSubmitted?: (
    references: VisualAnnotationReferencePayload[]
  ) => void | Promise<void>;
  /** Explicitly marks this as a child tab session (shows guided landing instead of empty state) */
  isChildTab?: boolean;
  /** Title of the parent session, used in child tab empty state */
  parentSessionTitle?: string;
  /** Called to archive the current session */
  onArchiveSession?: () => void | Promise<void>;
  /** Called to restore the current session when it is archived */
  onRestoreSession?: () => void | Promise<void>;
  /** Called to permanently delete the current session when it is archived */
  onDeleteSession?: () => void | Promise<void>;
  /** External callback for opening search (used when header and message area are split) */
  onOpenSearch?: () => void | Promise<void>;
  /** External callback for copying conversation history (used when header and message area are split) */
  onCopyConversationHistory?: () => void | Promise<void>;
  /** External fork-as-text callback (used when header and message area are split) */
  onForkAsText?: () => void | Promise<void>;
  /** External rename request for split header/message layouts. */
  onRequestRename?: () => void | Promise<void>;
  /** External latest-assistant fork callback for split header/message layouts. */
  onForkSession?: (destination?: SessionForkDestination) => void | Promise<void>;
  /** Effective team/private visibility for the session shown in the header menu. */
  sharing?: SessionSharingState;
  /** Request the parent-owned confirmation flow for a private session. */
  onShareWithTeam?: () => void | Promise<void>;
  /** Opens the parent-owned share-as-image preview dialog. */
  onShareAsImage?: () => void;
  /** Called when the user clicks the PR badge and wants to open the in-app PR tab. */
  onOpenPrTab?: (args: SelectedPrTab) => void;
  /** Session associated with the header Browser button. Defaults to `session`. */
  browserActionSession?: SessionMeta | null;
  /** Called when the user wants to open the Browser panel. */
  onOpenBrowser?: () => void;
  onOpenIosSimulator?: () => void;
  onOpenAndroidEmulator?: () => void;
  /** Opens Browser without forcing a newly reported candidate navigation. */
  onOpenExistingBrowser?: () => void;
  /** Opens a chat external link in the session's built-in Browser panel. */
  onOpenBrowserUrl?: (url: string) => void;
  /** Whether loopback (`managed-preview`) links in this chat may target the Browser panel. */
  canOpenBrowserLoopbackUrl?: boolean;
  /**
   * 'page' renders the full header; 'toolbar' renders compact controls inline.
   * Desktop SessionDetail uses `toolbar.container` to portal those controls from
   * the conversation's existing controller into its tab row.
   */
  headerVariant?: 'page' | 'toolbar';
  /**
   * When false, this surface still accepts a session-mention drop but does not
   * paint the page mask. Used under `SessionMentionDropLayer`, which owns one
   * overlay for the whole keep-alive tab stack.
   */
  paintSessionMentionOverlay?: boolean;
  /** All-Changes totals for the context strip; null/undefined hides the diffstat. */
  changesDiffStat?: LineChange | null;
  /** Called when the context strip's diffstat is clicked. */
  onOpenAllChanges?: () => void;
  /** Native ACP fork action for the latest completed assistant turn. */
  onForkLastAssistant?: (
    turnId: string,
    destination?: SessionForkDestination,
    draft?: string
  ) => void;
  forkWorktreeAvailability?: SessionForkWorktreeAvailability;
  onForkWorktreeMenuOpen?: () => void;
  forkingAssistantMessageId?: string | null;
  /** Opens another session from an in-conversation link (e.g. a fork's origin). */
  onNavigateSession?: (target: SessionNavigationTarget) => void;
  onRetryOptimisticFork?: (targetSessionId: SessionId) => void;
  onDismissOptimisticFork?: (targetSessionId: SessionId) => void;
}

function SpinningLoaderIcon({ className }: { className?: string }) {
  return <Spinner className={className} />;
}

const EMPTY_CHAT_STREAM_EMPTY_STATE = <></>;

export type SessionChatToolbar = {
  container: HTMLElement | null;
  className?: string;
  endSlot?: React.ReactNode;
  actions: Pick<
    SessionChatInterfaceProps,
    | 'onArchiveSession'
    | 'onRestoreSession'
    | 'onDeleteSession'
    | 'onOpenSearch'
    | 'onCopyConversationHistory'
    | 'onForkAsText'
    | 'onRequestRename'
    | 'onForkSession'
    | 'forkWorktreeAvailability'
    | 'onForkWorktreeMenuOpen'
    | 'forkingAssistantMessageId'
    | 'sharing'
    | 'onShareWithTeam'
    | 'onShareAsImage'
  > & {
    /** Copies the active tab's session link; the tab row reuses the root header menu. */
    onCopyUrl: (linkFormat: 'https' | 'deeplink') => void | Promise<void>;
  };
};

export type SessionChatInterfaceHandle = {
  addDocumentSelection: (selection: DocumentSelection) => boolean;
  focusInput: () => void;
  canOpenSlashHub: () => boolean;
  openSlashHub: () => boolean;
  addCommentReference: (reference: CommentReferencePayload) => boolean;
  toggleCommentReference: (reference: CommentReferencePayload) => boolean;
  addVisualAnnotationReference: (reference: VisualAnnotationReferencePayload) => boolean;
  toggleVisualAnnotationReference: (reference: VisualAnnotationReferencePayload) => boolean;
  /**
   * Adds files to the composer as attachments, the way a drop does. It never
   * sends; false when the composer is not mounted to take them.
   */
  addAttachmentFiles: (files: File[]) => boolean;
  copyConversationHistory: () => Promise<void>;
  /** Attach the whole conversation to a new-chat draft and open it. */
  forkConversationAsText: () => Promise<void>;
  /** Plain-text conversation snapshot for the share-as-image card; null while
   * durable history has not loaded. */
  getShareImageData: () => Promise<{
    messages: ConversationMessage[];
    sourceRuntime: WorkspaceRuntime;
    agentName?: string;
  } | null>;
  startShareImageSelection: (
    messages: ConversationMessage[],
    onConfirm: (messages: ConversationMessage[]) => void
  ) => void;
  /** Drops the share selection and restores the composer. Confirming does not:
   *  the preview can be reopened against the same selection, so only finishing
   *  the share or an explicit Cancel ends it. */
  cancelShareImageSelection: () => void;
  openSearch: () => void;
  getLastAssistantTurnId: () => string | null;
  insertSessionMention: (
    sessionId: string,
    options?: { at?: number; replaceEnd?: number }
  ) => boolean;
};

export type DispatchInputBlocksOptions = {
  attachments?: SessionAttachmentDraft[];
  forceQueue?: boolean;
  forceDirect?: boolean;
  /** Swaps the configured busy-send behavior (queue <-> steer) for this send. */
  invertSubmitBehavior?: boolean;
  modeIdOverride?: string | null;
  modelIdOverride?: string | null;
  configOptionValuesOverride?: Record<string, AcpConfigOptionValue>;
  /** Explicit committed-agent override for background retries that must bypass staged switches. */
  agentConfigOverride?: SessionTurnAgentOverride;
  /** Role identity frozen beside this Turn's run config; null is explicit None. */
  agentRole?: SessionTurnAgentRoleSelection;
  /** The MCP selection captured when the user pressed send. */
  mcpServerIds?: readonly McpServerId[];
  skipMcpOnce?: boolean;
};

const EMPTY_CONFIG_OPTION_VALUES: Record<string, AcpConfigOptionValue> = {};

/**
 * Session chat interface component
 * Only loads the active session document; allows switching history from the header.
 */
export const SessionChatInterface = memo(
  forwardRef<SessionChatInterfaceHandle, SessionChatInterfaceProps>(function SessionChatInterface(
    {
      session,
      workspaceSession,
      className,
      hideHeader = false,
      toolbar,
      onFileDiffClick,
      onFilePathClick,
      onOpenHtmlFile,
      onOpenFileAttachment,
      messageFileDiffEntriesByTurn,
      headerActionsSlot,
      headerEndSlot,
      headerStartSlot,
      titleSyncing,
      subHeader,
      hideMessageArea = false,
      syncEnabled = !hideMessageArea,
      isVisible = true,
      claimNavigationFocus,
      isExternalHistoryRefreshing = false,
      externalHistoryProviderLabel,
      onNavigateToComment,
      onCommentReferencesChange,
      onVisualAnnotationReferencesChange,
      onVisualAnnotationReferencesSubmitted,
      isChildTab = false,
      onArchiveSession,
      onRestoreSession,
      onDeleteSession,
      onOpenSearch: onOpenSearchExternal,
      onCopyConversationHistory: onCopyConversationHistoryExternal,
      onForkAsText: onForkAsTextExternal,
      onRequestRename,
      onForkSession: onForkSessionExternal,
      sharing,
      onShareWithTeam,
      onShareAsImage,
      onOpenPrTab,
      browserActionSession,
      onOpenBrowser,
      onOpenIosSimulator,
      onOpenAndroidEmulator,
      onOpenExistingBrowser,
      onOpenBrowserUrl,
      canOpenBrowserLoopbackUrl = false,
      headerVariant = 'page',
      paintSessionMentionOverlay = true,
      changesDiffStat,
      onOpenAllChanges,
      onForkLastAssistant,
      forkWorktreeAvailability = 'hidden',
      onForkWorktreeMenuOpen,
      forkingAssistantMessageId,
      onNavigateSession,
      onRetryOptimisticFork,
      onDismissOptimisticFork,
    },
    ref
  ) {
    const { copyTextToClipboard } = useWindowClipboard();
    /* Mount/unmount into the crash-report render trace. The 0.89.x #185 crash
       ends in this component's mount layout effects — a LAYOUT effect (passive
       ones may never flush inside the crashing cascade) is what proves whether
       the loop is remounting this surface or lives elsewhere. */
    useLayoutEffect(() => {
      recordSessionRenderTrace(`surface mount ${shortTraceId(session.id)}`);
      return () => {
        recordSessionRenderTrace(`surface unmount ${shortTraceId(session.id)}`);
      };
    }, [session.id]);
    const { t, i18n } = useTranslation();
    const preparingWindow = useAtomValue(windowPreparationAtom);
    const isMobile = useIsMobile();
    const isNativeApp = isNativeAppShell();
    const hidesBillingUi = isMobile || isNativeApp;
    const isElectronFullscreen = useElectronFullscreen();
    const resolvedTheme = useResolvedTheme();
    const isDark = resolvedTheme === 'dark';
    const postHog = usePostHog();
    const localeObj = getDateFnsLocale(i18n.resolvedLanguage ?? i18n.language);
    const workspaceId = useAtomValue(currentWorkspaceIdAtom);
    const rpcReason = useMachineRpcFeatureReason(session.machineId);
    const sharingAllowed = useWorkspaceFeature('sharing');
    const publicSharingAvailable = useAppCapability('teamSharing') && sharingAllowed;
    // One owner for the static-share editor, because both the header control
    // and the "…" menu open the same one.
    const publicShareWorkspaceId = publicSharingAvailable && workspaceId ? workspaceId : undefined;
    // Keyed by session id, not a boolean: a tab that switches underneath an
    // open editor must not retarget it at the newly shown conversation.
    const [publicShareSessionId, setPublicShareSessionId] = useState<string | null>(null);
    const publicShareStatus = useSessionShareStatus(publicShareWorkspaceId ?? null, session.id);
    const currentUser = useAtomValue(userAtom);
    const { openSettings } = useOpenSettings();
    const billingEntitlement = useCloudQuery(
      cloudOperations.billing.getWorkspaceBillingEntitlement,
      workspaceId ? { workspaceId } : 'skip'
    );
    const conversationFontSize = useAtomValue(conversationFontSizeAtom);
    const sessionAnalyticsProject = useMemo(
      () =>
        getSessionProjectAnalytics({
          project: session.project,
          repoFullName: session.repoFullName,
        }),
      [session.project, session.repoFullName]
    );
    const sessionAnalyticsProperties = useMemo(
      () => ({
        session_id: session.id,
        workspace_id: workspaceId ?? null,
        machine_id: session.machineId,
        agent_config_id: session.agentConfigId ?? null,
        cli_type: session.cliType,
        agent_type: session.agentType,
        is_mobile: isMobile,
        is_child_session: isChildTab || Boolean(session.parentSessionId),
        parent_session_id: session.parentSessionId ?? null,
        ...sessionAnalyticsProject,
      }),
      [
        isChildTab,
        isMobile,
        session.agentConfigId,
        session.agentType,
        session.cliType,
        session.id,
        session.machineId,
        session.parentSessionId,
        sessionAnalyticsProject,
        workspaceId,
      ]
    );
    const captureSessionEvent = useCallback(
      (event: string, properties?: Record<string, unknown>) => {
        capturePostHogEvent(postHog, event, {
          ...sessionAnalyticsProperties,
          ...properties,
        });
      },
      [postHog, sessionAnalyticsProperties]
    );

    const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
    const { run: runPlaintextCopy, confirmation: plaintextCopyConfirmation } = usePlaintextCopy(
      runtime,
      session.id
    );
    const localMachineId = useAtomValue(localMachineIdAtom);
    const lastKnownLocalMachineId = useAtomValue(lastKnownLocalMachineIdAtom);
    const localHomeDir = useAtomValue(localHomeDirAtom);
    const liveSessionPresence = useAtomValue(sessionLivePresenceAtomFamily(session.id));
    const liveSessionStatus = liveSessionPresence?.status ?? null;
    const isLocalSession = !!localMachineId && session.machineId === localMachineId;
    const continuation = useLocalSessionContinuation(
      sessionContinuationTarget({
        runtime,
        workspaceId,
        machineId: session.machineId,
        sessionId: session.id,
        localMachineId,
        lastKnownLocalMachineId,
        requesterUserId: currentUser?.id,
        hasAutomationProofIssuer: !!getAutomationProofIssuer(),
      }),
      isVisible
    );
    const continuationNow = useStableNow(10_000).getTime();
    const [autoDeliveryDialogOpen, setAutoDeliveryDialogOpen] = useState(false);
    const autoDeliveryStatus = session.autoDelivery ?? null;
    const autoDeliveryActiveKey =
      autoDeliveryStatus === null
        ? 'none'
        : autoDeliveryStatus.state === 'merged'
          ? 'merged'
          : 'active';
    const previousAutoDeliveryKeyRef = useRef(autoDeliveryActiveKey);
    useEffect(() => {
      if (previousAutoDeliveryKeyRef.current !== autoDeliveryActiveKey) {
        previousAutoDeliveryKeyRef.current = autoDeliveryActiveKey;
        continuation.refresh();
      }
    }, [autoDeliveryActiveKey, continuation.refresh]);
    // Session-scoped UI state below stores the session it belongs to and is read
    // only for that session: this instance can outlive a switch (the desktop
    // toolbar is not keyed), and a late async write must not reach the next one.
    const [pendingRemoteHtmlFile, setPendingRemoteHtmlFile] = useState<{
      sessionId: SessionId;
      fileName: string;
    } | null>(null);
    const pendingRemoteHtmlFileName =
      pendingRemoteHtmlFile?.sessionId === session.id ? pendingRemoteHtmlFile.fileName : null;
    // Set by the confirm action so the dialog's close does not also count as a deny.
    const remotePortAllowedRef = useRef(false);
    // Settled `genui` render failures for this session, deduplicated and bounded.
    // They ride the next turn's execution prompt; authored input blocks stay as typed.
    const genuiDiagnostics = useMemo(
      () =>
        createGenuiDiagnosticsQueue({
          fingerprintStore: createStoredGenuiFingerprintStore(
            `lody:genui-diagnostics:v1:${session.id}`
          ),
        }),
      [session.id]
    );
    // User-modified `genui` surface state for this session; only changed slots ride
    // the next turn's execution prompt so follow-up questions see adjusted controls.
    const genuiStateTracker = useMemo(() => createGenuiStateTracker(), [session.id]);
    const optimisticFork = useOptimisticForkRecord(session.id);
    const isOptimisticForkRequesting = optimisticFork?.status.kind === 'requesting';
    const {
      doc: sessionDoc,
      history: rawConversationView,
      addHistory: addSessionHistory,
      pushMessageQueue,
      saveMessageQueueEdit,
      removeMessageQueueItem,
      updateMessageQueueItem,
      reorderMessageQueueItem,
      updateHistoryEntry,
      waitUntilSynced,
      ready: sessionDocReady,
      synced: sessionDocSynced,
      syncState: sessionDocSyncState,
      historySync,
    } = useSessionDoc(session.id, {
      enabled: !hideMessageArea && !isOptimisticForkRequesting,
      syncEnabled: !hideMessageArea && !isOptimisticForkRequesting && syncEnabled,
    });
    const forkSurface = useOptimisticForkChatSurface({
      sessionId: session.id,
      runtime,
      optimisticFork,
      rawConversationView,
      sessionDoc,
      sessionDocReady,
      sessionDocSyncState,
      t,
    });
    const conversationView = forkSurface.conversationView;
    const effectiveDocReady = forkSurface.effectiveDocReady;
    // History is read through the conversation view: the hydrated tail (which
    // always reaches the latest user turn) for every "latest turn" reader, the
    // index for counts and timing, and the per-turn fact table for the few
    // readers that need something from anywhere in the conversation.
    const conversationVersion = useConversationVersion(conversationView);
    const {
      turns: sessionTailHistory,
      availableTurns: availableSessionTailHistory,
      from: sessionTailFrom,
    } = useConversationTail(conversationView, { extendToLastUserTurn: true });
    const conversationConfigSources = useMemo(
      () =>
        conversationView ? collectConversationConfigSources(conversationView, sessionTailFrom) : [],
      // `conversationVersion` is the change signal for the view's contents.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [conversationVersion, conversationView, sessionTailFrom]
    );
    const durableConversationConfig = useMemo(
      () => resolveSessionConversationConfig(conversationConfigSources, sessionDoc?.mq ?? []),
      [conversationConfigSources, sessionDoc?.mq]
    );
    const durableConversationSourceFence = useMemo(
      () => resolveSessionConversationSourceFence(conversationConfigSources, sessionDoc?.mq ?? []),
      [conversationConfigSources, sessionDoc?.mq]
    );
    const {
      config: sessionConversationConfig,
      sourceFence: sessionConversationSourceFence,
      hasPendingConfig,
    } = useSessionPendingConfig({
      sessionId: session.id,
      pendingSends: runtime?.pendingSends,
      history: conversationView,
      config: durableConversationConfig,
      sourceFence: durableConversationSourceFence,
      documentReady: effectiveDocReady,
    });
    // Runtime attribution needs turn identity, which the index already has;
    // waiting for bodies would temporarily revive the turn's old Plan request.
    const sessionRuntimeConfig = useMemo(
      () =>
        resolveSessionAcpRuntimeConfig(
          conversationConfigSources,
          sessionDoc?.mq ?? [],
          sessionDoc?.acpRuntimeConfig
        ),
      [sessionDoc?.acpRuntimeConfig, conversationConfigSources, sessionDoc?.mq]
    );
    const sessionHistoryLength = conversationView?.turnCount ?? 0;
    const isEmptyConversation = useMemo(() => {
      if (!effectiveDocReady) return false;
      return sessionHistoryLength === 0;
    }, [effectiveDocReady, sessionHistoryLength]);
    const isChildSession = isChildTab || !!session.parentSessionId;
    const inFlightHistoryAgentConfigId = useMemo(
      () =>
        conversationView ? resolveInFlightTurnAgentConfigId(conversationView, session) : undefined,
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [conversationVersion, conversationView, session]
    );
    const agentSwitch = useSessionAgentSwitch({
      session,
      pendingSendAgentConfigId: hasPendingConfig
        ? sessionConversationConfig.agentConfigId
        : undefined,
      mq: sessionDoc?.mq,
      inFlightHistoryAgentConfigId,
      hasPendingConfig,
      conversationConfig: sessionConversationConfig,
      sessionRuntimeConfig,
      sessionRuntimeAvailableCommands: sessionDoc?.acpRuntimeConfig?.availableCommands,
      isEmptyConversation,
      isChildSession,
      hasRuntime: Boolean(runtime),
      onUpdateEmptyChildAgent: (config) => {
        void updateSessionMetadata(session.id, {
          agentConfigId: config.id,
          cliType: config.cliType,
          agentType: config.agentType,
        } as Partial<SessionMeta>).catch((error: unknown) =>
          toast.error(error instanceof Error ? error.message : String(error))
        );
      },
    });
    const {
      committedAgentConfig: committedSessionAgentConfig,
      machineAgentConfigs,
      switchesCommittedAgent,
      activeTarget: {
        agentConfigId: effectiveAgentConfigId,
        cliType: effectiveCliType,
        agentType: effectiveAgentType,
      },
    } = agentSwitch;

    // A local send and its history/queue row share one fence, so landing the
    // send cannot consume edits made for the next draft during its upload.
    const sessionConversationConfigRevision = `${session.id}:${
      sessionConversationSourceFence.currentTurnKey ?? ''
    }`;
    const sessionRunConfigTargetKey = getSessionRunConfigDraftTargetKey({
      agentConfigId: effectiveAgentConfigId,
      cliType: effectiveCliType,
      agentType: effectiveAgentType,
    });
    /* User edits are the only stored selection state, scoped to this session;
       effective values derive per render. The UNVALIDATED candidates feed the
       capability lookup so the catalog can depend on the selection (Codex
       reasoning tiers, provisional menu enrichment) without feeding back into
       the values it validates — the #185 reconcile loop is unrepresentable. */
    const {
      selection: sessionConfigSelection,
      candidates: sessionConfigCandidates,
      hasUserEdits: sessionRunConfigHasUserEdits,
      selectMode: handleModeChange,
      selectModel: handleModelChange,
      selectConfigOption: handleConfigOptionChange,
      captureForSend: captureRunConfigForSend,
    } = useAcpSessionConfigSelectionState({
      enabled: !hideMessageArea && (effectiveDocReady || hasPendingConfig),
      targetKey: sessionRunConfigTargetKey,
      preferenceRevision: sessionConversationConfigRevision,
      preferences: agentSwitch.preferences,
      runtimePreferences: agentSwitch.runtimePreferences,
      storage: {
        kind: 'session-draft',
        scope:
          runtime?.accountId && runtime.workspaceId
            ? {
                accountId: runtime.accountId,
                workspaceId: runtime.workspaceId,
                sessionId: session.id,
              }
            : undefined,
      },
    });
    const {
      availableCommands,
      capabilityAuthority,
      configOptionSelectors,
      defaultModeId,
      machineFlockRows,
      modeOptions,
      modelOptions,
      selectorOptions,
      sessionMachine,
    } = useSessionAcpSelectorContext({
      machineId: session.machineId,
      configId: effectiveAgentConfigId,
      cliType: effectiveCliType,
      agentType: effectiveAgentType,
      selectedModeId: sessionConfigCandidates.modeId,
      selectedModelId: sessionConfigCandidates.modelId,
      configOptionValues: sessionConfigCandidates.configOptionValues,
      sessionCommands: agentSwitch.sessionCommands,
    });
    const steerCapability = effectiveAgentConfigId
      ? sessionMachine?.acpCapabilities?.[getAcpCapabilityCacheKey(effectiveAgentConfigId)]
      : undefined;
    // Encrypted remote machines cannot take ordinary RPC, but `session/steer`
    // rides the signed feature channel once this host has encrypted RPC ready
    // and the machine advertises `e2eeRemoteControl`.
    const steerRpcReason = encryptedRemoteSteerAvailable({
      contentMode: runtime?.contentMode,
      protectedRpcAvailable: runtime?.protectedRpcAvailable,
      machine: sessionMachine,
    })
      ? undefined
      : rpcReason;
    const nativeSteerSupport =
      !switchesCommittedAgent && !steerRpcReason
        ? resolveNativeSteerSupport(capabilityAuthority, steerCapability)
        : 'unknown';
    const nativeSteerAvailable = nativeSteerSupport === 'supported';
    const { selectedModeId, selectedModelId, configOptionValues } =
      useResolvedAcpSessionConfigSelection(sessionConfigSelection, selectorOptions, {
        cliType: effectiveCliType,
        agentType: effectiveAgentType,
      });
    /* A queued-message edit selects its own run config, seeded from the row's
       frozen values and keyed by the row, so the Session's unsent choices stay
       untouched. The same pure derivation as the Session's selection. */
    const queuedEdit = useAtomValue(queuedMessageEditAtomFamily(session.id));
    const queuedEditTarget = agentSwitch.resolveTarget(queuedEdit);
    const queuedEditTargetKey = `${getSessionRunConfigDraftTargetKey({
      agentConfigId: queuedEditTarget.agentConfigId,
      cliType: queuedEditTarget.cliType,
      agentType: queuedEditTarget.agentType,
    })}#queue-edit:${queuedEdit?.cid ?? ''}`;
    const queuedEditPreferences = useMemo(() => {
      const frozen = queuedEdit ? queuedRunConfigOf(queuedEdit.original) : null;
      return {
        modeId: frozen?.modeId ?? null,
        modelId: frozen?.modelId ?? null,
        configOptionValues: frozen?.configOptionValues ?? EMPTY_CONFIG_OPTION_VALUES,
      };
    }, [queuedEdit]);
    const queuedEditDraftScope = useMemo(
      () =>
        queuedEdit && runtime?.accountId && runtime.workspaceId
          ? {
              accountId: runtime.accountId,
              workspaceId: runtime.workspaceId,
              sessionId: session.id,
              targetKey: queuedEditTargetKey,
            }
          : undefined,
      [queuedEdit, queuedEditTargetKey, runtime?.accountId, runtime?.workspaceId, session.id]
    );
    const {
      selection: queuedEditSelection,
      candidates: queuedEditCandidates,
      hasUserEdits: queuedEditHasUserEdits,
      selectMode: handleQueuedEditModeChange,
      selectModel: handleQueuedEditModelChange,
      selectConfigOption: handleQueuedEditConfigOptionChange,
    } = useAcpSessionConfigSelectionState({
      enabled: queuedEdit !== undefined && !hideMessageArea,
      targetKey: queuedEditTargetKey,
      preferenceRevision: `queue-edit:${queuedEdit?.cid ?? ''}`,
      preferences: queuedEditPreferences,
      runtimePreferences: null,
      storage: { kind: 'session-draft', scope: queuedEditDraftScope },
    });
    const queuedEditSelector = useSessionAcpSelectorContext({
      machineId: queuedEdit ? session.machineId : null,
      configId: queuedEditTarget.agentConfigId,
      cliType: queuedEditTarget.cliType,
      agentType: queuedEditTarget.agentType,
      selectedModeId: queuedEditCandidates.modeId,
      selectedModelId: queuedEditCandidates.modelId,
      configOptionValues: queuedEditCandidates.configOptionValues,
      sessionCommands:
        queuedEdit && !isAgentIdentityDifferent({ base: session, candidate: queuedEditTarget })
          ? sessionDoc?.acpRuntimeConfig?.availableCommands
          : undefined,
    });
    const queuedEditResolved = useResolvedAcpSessionConfigSelection(
      queuedEditSelection,
      queuedEditSelector.selectorOptions,
      { cliType: queuedEditTarget.cliType, agentType: queuedEditTarget.agentType }
    );
    const machineDotlodyPath = useMemo(
      () => resolveMachineDotlodyPath(machineFlockRows, isLocalSession ? localHomeDir : null),
      [isLocalSession, localHomeDir, machineFlockRows]
    );
    const sessionMachineLocalProjects = useMemo(
      () => ({
        ...(sessionMachine?.localProjects ?? {}),
        ...getMachineFlockLocalProjects(machineFlockRows),
      }),
      [machineFlockRows, sessionMachine?.localProjects]
    );
    // Two distinct machine states, previously conflated:
    // - removed: machine meta no longer exists (deleted from the workspace).
    //   Blocks sending. Gated on doc-meta cache readiness so a cold start
    //   never mistakes "meta not loaded yet" for "machine gone".
    // - offline: presence heartbeat missing. Informational only — the turn is
    //   written durably and runs when the machine reconnects.
    const docMetaCacheReady = useAtomValue(docMetaCacheReadyAtom);
    const isMachineRemoved = !sessionMachine && docMetaCacheReady;
    const sessionMachineOnlineStatus = useMachineOnlineStatus(session.machineId);
    const realOnlineMachineIds = useRealOnlineMachineIds();
    const { machinesById: cloudMachinesById, wakingMachineIds: wakingCloudMachineIds } =
      useWorkspaceCloudMachines();
    const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
    const cloudMachinePowerActions = useCloudMachinePowerActions();
    const handleWakeSessionCloudMachine = cloudMachinePowerActions.wake;
    const { syncUpsertScheduleAlarm } = useCloudMachineScheduleAlarms();
    const sessionCloudMachine = cloudMachinesById.get(session.machineId);
    const sessionCloudDisplay = sessionCloudMachine
      ? buildCloudMachineDisplayInfo({
          cloudMachine: sessionCloudMachine,
          isRealOnline: realOnlineMachineIds.has(session.machineId),
          isWaking: wakingCloudMachineIds.has(session.machineId),
        })
      : null;
    const isSessionCloudMachineWaking =
      sessionCloudDisplay?.displayState === 'waking' ||
      sessionCloudDisplay?.displayState === 'updating_spec';
    const isSessionCloudMachineSleeping = sessionCloudDisplay
      ? canWakeCloudMachineDisplayState(sessionCloudDisplay.displayState)
      : false;

    const browserOnline = useAtomValue(browserOnlineAtom);
    const externalHistorySyncLabel = isExternalHistoryRefreshing
      ? t('sessions.externalHistorySyncing', {
          defaultValue: 'Syncing {{provider}} history',
          provider: externalHistoryProviderLabel ?? 'external',
        })
      : undefined;
    // Resolve local project metadata for header display
    const resolvedLocalProjectMeta = useMemo(() => {
      const proj = session.project as { kind?: string; localProjectId?: string } | undefined;
      if (proj?.kind !== 'local' || !proj.localProjectId) return null;
      return sessionMachineLocalProjects[proj.localProjectId as LocalProjectId] ?? null;
    }, [session.project, sessionMachineLocalProjects]);
    const sessionWorkspacePath = useMemo(() => {
      return resolveSessionWorkspacePath({
        sessionId: session.id,
        ownerSessionId: session.parentSessionId,
        isWorktree: session.isWorktree,
        dotlodyPath: machineDotlodyPath,
        project: session.project,
        localProjectRootPath: resolvedLocalProjectMeta?.rootPath,
        repoFullName: resolveProjectGitHubRepo(session.project) ?? session.repoFullName,
        legacyWorkspacePath: sessionMachine?.workspacePaths?.[session.id],
      });
    }, [
      machineDotlodyPath,
      resolvedLocalProjectMeta?.rootPath,
      session.id,
      session.isWorktree,
      session.parentSessionId,
      session.project,
      session.repoFullName,
      sessionMachine,
    ]);
    const composerAgent = useMemo(
      () => agentSwitch.resolveComposerAgent(queuedEdit),
      [agentSwitch.resolveComposerAgent, queuedEdit]
    );
    const composerTarget = composerAgent.target;
    const sessionRateLimits =
      (!composerTarget.agentConfigId || composerTarget.agentConfig) &&
      canShowSubscriptionRateLimits({
        cliType: composerTarget.cliType,
        agentType: composerTarget.agentType,
        config: composerTarget.agentConfig,
        capability: composerTarget.agentConfigId
          ? sessionMachine?.acpCapabilities?.[composerTarget.agentConfigId]?.rateLimits
          : undefined,
      })
        ? sessionMachine?.raceLimits
        : undefined;
    const sessionDividerLabel = useMemo(() => {
      if (!session) return '';
      return formatSessionDate(session.createdAt, localeObj) || session.id;
    }, [session, localeObj]);

    // A Project group freezes its Member forest on the workspace-owner
    // Session; a child tab reads the same snapshot. The selection is keyed by
    // that owner so the tab and its root describe the same repository.
    const projectMemberOwnerSession = workspaceSession ?? session;
    const sessionProjectRun = projectMemberOwnerSession.projectRun;
    const projectMemberRows = useMemo(
      () =>
        buildSessionProjectMemberRows(projectMemberOwnerSession, {
          machineId: session.machineId,
          localProjects: sessionMachineLocalProjects,
        }),
      [projectMemberOwnerSession, session.machineId, sessionMachineLocalProjects]
    );
    const selectedProjectMemberId = useAtomValue(
      sessionProjectMemberSelectionAtomFamily(projectMemberOwnerSession.id)
    );
    const setSelectedProjectMemberId = useSetAtom(
      sessionProjectMemberSelectionAtomFamily(projectMemberOwnerSession.id)
    );
    const legacyRepoFullName =
      resolveProjectGitHubRepo(projectMemberOwnerSession.project) ??
      projectMemberOwnerSession.repoFullName;
    const selectedProjectMemberRow = useMemo(
      () =>
        resolveSessionProjectMemberRow(
          projectMemberRows,
          selectedProjectMemberId,
          legacyRepoFullName
        ),
      [legacyRepoFullName, projectMemberRows, selectedProjectMemberId]
    );
    // `undefined` keeps the single-repository projection; `null` says the
    // selected Member has no GitHub remote, so it must not borrow the first
    // Member's PR. An explicit repository describes that Member.
    const activeProjectRepository = sessionProjectRun
      ? (selectedProjectMemberRow?.repoFullName ?? null)
      : undefined;

    const {
      sourceSessionId: prSessionId,
      repoFullName,
      provider: gitHostProvider,
      latestPrView,
      latestPr,
      latestPrState,
      pullRequestHistory,
      canShowGitHubActions,
      hasExistingPr,
      workspaceDirty,
      workspaceUnpushed,
      hasChanges,
    } = useMemo(
      () => getSessionGitHubState(session, workspaceSession, activeProjectRepository),
      [activeProjectRepository, session, workspaceSession]
    );
    const hasHostedGitHub = usePlatformCapability('githubIntegration');
    const canUseGitLabMrRpc = canMachineHandleGitLabMrRpc(
      session.machineId,
      sessionMachineOnlineStatus,
      sessionMachine
    );
    const latestPrNumber = latestPrView?.number ?? getPullRequestNumber(latestPr);
    const latestPrRepoFullName =
      latestPrView?.repoFullName ?? getPullRequestRepoFullName(latestPr) ?? repoFullName;
    const latestPrIsGitLab = latestPrView?.provider === 'gitlab';
    const latestPrBaseUrl = latestPrIsGitLab
      ? (latestPrView?.baseUrl ??
        (latestPr?.url ? parsePullRequestUrl(latestPr.url)?.baseUrl : undefined) ??
        DEFAULT_GITLAB_BASE_URL)
      : undefined;
    const isGitLabContext = gitHostProvider === 'gitlab';
    const canOpenTargetInApp = useCallback(
      (target: PrLinkTarget) =>
        Boolean(
          onOpenPrTab && canOpenPrTargetInApp(target, { hasHostedGitHub, canUseGitLabMrRpc })
        ),
      [canUseGitLabMrRpc, hasHostedGitHub, onOpenPrTab]
    );
    const openLatestPr = useStableCallback(() => {
      if (!latestPr) return;
      const target = latestPrView ? prViewToSelectedTab(latestPrView) : null;
      if (target && canOpenTargetInApp(target) && onOpenPrTab) {
        onOpenPrTab(target);
        return;
      }
      if (!target && latestPrRepoFullName && latestPrNumber && onOpenPrTab) {
        const fallbackTarget: SelectedPrTab = latestPrIsGitLab
          ? {
              provider: 'gitlab',
              baseUrl: latestPrBaseUrl ?? DEFAULT_GITLAB_BASE_URL,
              prNumber: latestPrNumber,
              repoFullName: latestPrRepoFullName,
              headCommitSha: getSessionPullRequestLegacyFields(latestPr).headCommitSha,
            }
          : {
              provider: 'github',
              prNumber: latestPrNumber,
              repoFullName: latestPrRepoFullName,
              headCommitSha: getSessionPullRequestLegacyFields(latestPr).headCommitSha,
            };
        if (canOpenTargetInApp(fallbackTarget)) {
          onOpenPrTab(fallbackTarget);
          return;
        }
      }
      void openExternalUrl(latestPr.url);
    });
    const prLinkHandler = latestPr ? openLatestPr : undefined;
    // Stable identity: it is the PrLinkProvider value over the whole
    // conversation, and a new function per render re-propagated that context
    // through every row. Opens GitHub PRs via hosted integration or GitLab MRs
    // via machine RPC when available.
    const openAnyPrTarget = useStableCallback((target: PrLinkTarget) => {
      const fallbackExternalUrl = formatPullRequestUrl(
        target.provider === 'gitlab'
          ? {
              provider: 'gitlab',
              baseUrl: target.baseUrl,
              repoFullName: target.repoFullName,
              number: target.prNumber,
            }
          : {
              provider: 'github',
              repoFullName: target.repoFullName,
              number: target.prNumber,
            }
      );
      if (!canOpenTargetInApp(target) || !onOpenPrTab) {
        void openExternalUrl(fallbackExternalUrl);
        return;
      }
      const targetKey = prTabKey(target);
      const latestTab = latestPrView ? prViewToSelectedTab(latestPrView) : null;
      const matchedLatest = latestTab && prTabKey(latestTab) === targetKey ? latestTab : null;
      const matchedHistory = !matchedLatest
        ? pullRequestHistory
            .map(prViewToSelectedTab)
            .find((tab): tab is SelectedPrTab => tab !== null && prTabKey(tab) === targetKey)
        : undefined;
      const matched = matchedLatest ?? matchedHistory;
      onOpenPrTab({
        ...target,
        repoFullName: matched?.repoFullName ?? target.repoFullName,
        ...(matched?.headCommitSha ? { headCommitSha: matched.headCommitSha } : {}),
      });
    });
    const markdownPrLinkHandler =
      (hasHostedGitHub || canUseGitLabMrRpc) && onOpenPrTab ? openAnyPrTarget : undefined;
    const launcherPillRef = useRef<HTMLDivElement>(null);
    // Open any associated PR/MR in the in-app tab when its host integration is available;
    // otherwise fall back to opening externally.
    const openHistoryPr = useStableCallback((view: SessionPullRequestView) => {
      const target = prViewToSelectedTab(view);
      if (target && canOpenTargetInApp(target) && onOpenPrTab) {
        onOpenPrTab(target);
        return;
      }
      void openExternalUrl(view.url);
    });
    const preferredMergeMethod = usePreferredPrMergeMethod();
    const activeGitHubPrDetails = useGitHubPrDetails({
      sessionId: prSessionId,
      workspaceId,
      repoFullName: latestPrIsGitLab ? null : latestPrRepoFullName,
      prNumber: latestPrIsGitLab ? null : latestPrNumber,
      headCommitSha: getSessionPullRequestLegacyFields(latestPr).headCommitSha,
      enabled:
        hasHostedGitHub && !latestPrIsGitLab && Boolean(latestPrRepoFullName && latestPrNumber),
    });
    const activeGitLabMrDetails = useGitLabMrDetails({
      sessionId: prSessionId,
      machineId: latestPrIsGitLab ? session.machineId : null,
      baseUrl: latestPrBaseUrl,
      repoPath: latestPrIsGitLab ? latestPrRepoFullName : null,
      mrNumber: latestPrIsGitLab ? latestPrNumber : null,
      enabled:
        canUseGitLabMrRpc && latestPrIsGitLab && Boolean(latestPrRepoFullName && latestPrNumber),
    });
    const activePrDetails = latestPrIsGitLab ? activeGitLabMrDetails : activeGitHubPrDetails;
    const {
      data: activePrData,
      state: activePrState,
      mergePullRequest: mergeActivePullRequest,
      isMerging: isActivePrMerging,
      markReadyForReview: markActivePrReadyForReview,
      isMarkingReady: isActivePrMarkingReady,
    } = activePrDetails;
    const enableActivePrAutoMerge = latestPrIsGitLab
      ? undefined
      : activeGitHubPrDetails.enableAutoMerge;
    const isActivePrUpdatingMergeQueue = latestPrIsGitLab
      ? false
      : activeGitHubPrDetails.isUpdatingMergeQueue;
    const [prActionPendingSessionId, setPrActionPendingSessionId] = useState<SessionId | null>(
      null
    );
    const isPrActionPending = prActionPendingSessionId === session.id;
    // Shared with the PR-tab "Resolve conflicts" button through
    // `resolveConflictsActionAtomFamily`; both surfaces block re-clicks + show
    // loading off this one flag while the prompt dispatch is in flight.
    const [resolvingConflictsSessionId, setResolvingConflictsSessionId] =
      useState<SessionId | null>(null);
    const isResolvingConflicts = resolvingConflictsSessionId === session.id;
    const legacyQueryStatus = useGithubWorkspaceStatus(workspaceId);
    const repositories = useGithubWorkspaceQuery(
      cloudOperations.github.getWorkspaceRepositories,
      workspaceId ? { workspaceId } : 'skip'
    );
    const linkedRepo = useMemo(
      () => (isGitLabContext ? null : resolveLinkedWorkspaceGitHubRepo(repoFullName, repositories)),
      [isGitLabContext, repoFullName, repositories]
    );
    const isRepoPublic = linkedRepo?.isPublic;
    const isRepoLinked = useMemo(() => {
      if (isGitLabContext || !repoFullName || !hasHostedGitHub || legacyQueryStatus === 'blocked') {
        return false;
      }
      if (session.project?.kind === 'local') return Boolean(linkedRepo);
      if (repositories !== undefined) return Boolean(linkedRepo);
      return undefined;
    }, [
      hasHostedGitHub,
      isGitLabContext,
      legacyQueryStatus,
      linkedRepo,
      repoFullName,
      repositories,
      session.project?.kind,
    ]);

    const { knownItems: knownIssuePrItems } = useKnownIssuePrItems(
      isRepoLinked === false ? undefined : (linkedRepo?.fullName ?? repoFullName),
      isRepoPublic
    );

    type InputActionState = 'ready' | 'dispatching';
    const [inputActionState, setInputActionState] = useState<InputActionState>('ready');
    const directDispatchInFlightRef = useRef(false);
    const previousStatusTypeRef = useRef<SessionStatus['type'] | undefined>(session.status?.type);
    const pendingUserInterruptRef = useRef(false);
    const steeringQueueItemIdsRef = useRef(new Set<string>());
    // requestId -> { shownAtMs, requestKind, toolKind }. Tracks permission
    // requests already observed so the diff effect emits shown/responded exactly
    // once per request. shownAtMs uses performance.now() (local-only wait timing).
    const permissionRequestStateRef = useRef<
      Map<
        string,
        {
          shownAtMs: number;
          requestKind: 'ask_user_question' | 'tool_permission';
          toolKind: ToolKind | null;
          responded: boolean;
        }
      >
    >(new Map());
    const isArchivedSession = session.isArchived === true;
    const editSkillAgent = useMemo(
      () =>
        !isArchivedSession && session.cliType && session.agentType
          ? {
              magpieGatewayUrl: committedSessionAgentConfig?.magpieGatewayUrl,
              cliType: session.cliType,
              agentType: session.agentType,
              machineId: session.machineId,
            }
          : undefined,
      [
        committedSessionAgentConfig?.magpieGatewayUrl,
        isArchivedSession,
        session.agentType,
        session.cliType,
        session.machineId,
      ]
    );
    const editMentionContext = useMemo<UserMessageEditMentionContext>(
      () => ({
        sessionSource: isArchivedSession
          ? undefined
          : {
              session,
              sessionLocalProjectRootPath: resolvedLocalProjectMeta?.rootPath ?? null,
              isRepoPublic,
              isRepoLinked,
            },
        availableCommands,
        skillAgent: editSkillAgent,
      }),
      [
        availableCommands,
        editSkillAgent,
        isArchivedSession,
        isRepoLinked,
        isRepoPublic,
        resolvedLocalProjectMeta?.rootPath,
        session,
      ]
    );
    const [pendingGoalCommand, setPendingGoalCommand] = useState<{
      threadId: string;
      command: GoalCommand;
    } | null>(null);
    const chatStreamRef = useRef<SessionChatStreamHandle>(null);
    const shareSelection = useMessageSelection(session.id);
    const inputAreaRef = useRef<SessionChatInputAreaHandle>(null);
    const queuedEditorUserId =
      (runtime?.contentMode === 'e2ee' ? runtime.accountId : null) ??
      currentUser?.id ??
      session.userId;
    const queuedEditEditor = useMemo(
      () => ({
        userId: queuedEditorUserId,
        userName: ownDisplayName(currentUser, queuedEditorUserId),
      }),
      [currentUser, queuedEditorUserId]
    );
    const handleAnnotateImage = useCallback(
      (selection: DocumentSelection) =>
        inputAreaRef.current?.addDocumentSelection(selection) ?? false,
      []
    );
    const searchInputRef = useRef<HTMLInputElement>(null);
    const messageAreaRef = useRef<HTMLDivElement>(null);
    const [foldMessageArea, setFoldMessageArea] = useState<HTMLDivElement | null>(null);
    const setMessageArea = useCallback((node: HTMLDivElement | null) => {
      messageAreaRef.current = node;
      setFoldMessageArea(node);
    }, []);
    const horizontalFold = useHorizontalFoldLayout(foldMessageArea, isMobile);
    const [outlineOverlayRoot, setOutlineOverlayRoot] = useState<HTMLDivElement | null>(null);
    const suppressStickyAutoScrollRef = useRef(false);
    const [isSearchOpen, setIsSearchOpen] = useState(false);
    const [searchQuery, setSearchQuery] = useState('');
    const deferredSearchQuery = useDeferredValue(searchQuery);
    const [activeSearchResultIndex, setActiveSearchResultIndex] = useState(0);
    const lastSearchAnalyticsKeyRef = useRef<string | null>(null);

    const queuedMessageBehavior = useAtomValue(queuedMessageBehaviorAtom);
    const steerForceInterrupt = useAtomValue(steerForceInterruptAtom);
    const {
      markSessionRead,
      markSessionUnread,
      acknowledgeSessionFailure,
      requestSessionCancel,
      requestSessionDispatch,
      requestSessionGoal,
      requestSessionSteer,
      touchSessionActivity,
      transferSessionOwner,
      setSessionParentConversation,
      setSessionPinned,
      setTreeCollaborationStopped,
      updateSessionMetadata,
      updateSessionTitle,
      snoozeSession,
      settleSession,
      moveSessionToFocus,
    } = useSessionActions();
    const workspaceRole = useOrganization().role;
    const statusViewWritable = useStatusViewWritable(workspaceRole);
    const openParentPickerForSlash = useOpenParentConversationPicker();
    const slashExportReason = useWorkspaceFeatureReason('export');
    const slashSharingReason = useWorkspaceFeatureReason('sharing');
    const slashRpcReason = useMachineRpcFeatureReason(session.machineId);
    const conversationWide = useAtomValue(conversationWideModeAtom);
    const setConversationWide = useSetAtom(conversationWideModeAtom);
    const [sessionInfoOpen, setSessionInfoOpen] = useState(false);
    const aiRenamingSessionIdsRef = useRef<Set<SessionId>>(new Set());
    const latestSessionRef = useRef(session);
    latestSessionRef.current = session;
    // Linked pull requests: the user unlinks through their own records (the reconciler
    // alone publishes `pullRequests`). Rows open the primary PR's tab, others on GitHub.
    const prOwnerMeta = workspaceSession ?? session;
    const prLinkItems = useMemo(
      () => resolveSessionPullRequestLinkList(prOwnerMeta, activeProjectRepository),
      [prOwnerMeta, activeProjectRepository]
    );
    const writePrLink = useStableCallback(async (patch: Record<string, unknown>) => {
      if (!prSessionId) throw new Error('Session is not ready');
      await updateSessionMetadata(prSessionId, patch);
    });
    const unlinkPrFromUi = useStableCallback(async (url: string) => {
      await unlinkSessionPullRequestFromUi(prOwnerMeta, url, writePrLink).catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error))
      );
    });
    const openLinkedPr = useStableCallback((item: SessionPullRequestLinkListItem) => {
      if (onOpenPrTab) {
        if (item.kind === 'associated') {
          const target = prViewToSelectedTab(item.view);
          if (target && canOpenTargetInApp(target)) {
            onOpenPrTab(target);
            return;
          }
        }
        const parsed = parsePrLinkTarget(item.url);
        if (parsed && canOpenTargetInApp(parsed)) {
          onOpenPrTab(parsed);
          return;
        }
      }
      void openExternalUrl(item.url);
    });
    const prLinks = useMemo<SessionPullRequestLinksProps>(
      () => ({
        items: prLinkItems,
        onOpen: openLinkedPr,
        onUnlink: unlinkPrFromUi,
      }),
      [prLinkItems, openLinkedPr, unlinkPrFromUi]
    );
    const settleSessionWithConfirmation = useSettleSessionWithConfirmation(settleSession);
    const snoozeSessionWithConfirmation = useSnoozeSessionWithConfirmation(snoozeSession);
    const moveToFocusWithConfirmation = useMoveToFocusWithConfirmation(moveSessionToFocus);
    const [renameDialogTarget, setRenameDialogTarget] = useState<RenameSessionDialogTarget | null>(
      null
    );
    const [slashCustomSnoozeTarget, setSlashCustomSnoozeTarget] =
      useState<CustomSnoozeDialogTarget | null>(null);
    const { members: workspaceMembers, isMultiMember } = useWorkspaceMembers();
    const [pendingOwner, setPendingOwner] = useState<{
      sessionId: SessionId;
      userId: string;
    } | null>(null);
    const pendingOwnerUserId = pendingOwner?.sessionId === session.id ? pendingOwner.userId : null;
    const handleChangeOwner = useCallback(
      async (nextUserId: string) => {
        const target = { sessionId: session.id, userId: nextUserId };
        setPendingOwner(target);
        try {
          await transferSessionOwner(session.id, nextUserId);
          const name =
            workspaceMembers.find((member) => member.userId === nextUserId)?.name ?? nextUserId;
          toast.success(t('sessions.owner.changed', 'Session owner is now {{name}}', { name }));
        } catch (error) {
          console.error('Failed to transfer session owner', error);
          toast.error(t('sessions.owner.changeFailed', 'Could not change the session owner'));
        } finally {
          setPendingOwner((current) => (current === target ? null : current));
        }
      },
      [session.id, t, transferSessionOwner, workspaceMembers]
    );
    const getOwnerAccessReason = useSessionOwnerAccess();
    const ownerMenuState = useMemo<SessionOwnerMenuState | undefined>(
      () =>
        isMultiMember
          ? {
              members: workspaceMembers,
              getDisabledReason: (userId) => getOwnerAccessReason(session, userId),
              ownerUserId: session.userId,
              onChangeOwner: handleChangeOwner,
              pendingUserId: pendingOwnerUserId,
            }
          : undefined,
      [
        handleChangeOwner,
        isMultiMember,
        pendingOwnerUserId,
        session,
        workspaceMembers,
        getOwnerAccessReason,
      ]
    );
    const [sendingMessageIds, setSendingMessageIds] = useState<ReadonlySet<string>>(new Set());
    const [dismissedProposedPlanDecisionKeys, setDismissedProposedPlanDecisionKeys] = useState<
      ReadonlySet<string>
    >(new Set());
    const [pendingProposedPlanDecisionKey, setPendingProposedPlanDecisionKey] = useState<
      string | null
    >(null);
    const pendingProposedPlanDecisionKeyRef = useRef<string | null>(null);
    // Reset per-session transient UI state on session change.
    useEffect(() => {
      setSendingMessageIds(new Set());
      setDismissedProposedPlanDecisionKeys(new Set());
      setPendingProposedPlanDecisionKey(null);
      pendingProposedPlanDecisionKeyRef.current = null;
    }, [session.id]);

    const trackMessageSend = useCallback(
      (messageId: string) => {
        setSendingMessageIds((prev) => new Set(prev).add(messageId));
        waitUntilSynced()
          .then(() => {
            setSendingMessageIds((prev) => {
              const next = new Set(prev);
              next.delete(messageId);
              return next;
            });
          })
          .catch(() => {
            // On error, remove from sending set — transport will retry automatically
            setSendingMessageIds((prev) => {
              const next = new Set(prev);
              next.delete(messageId);
              return next;
            });
          });
      },
      [waitUntilSynced]
    );

    const shouldShowTitleLoading = isEmptyConversation && !sessionDocSynced;
    // The header spinner only means "actively catching up". Degraded states
    // (disconnected/error) escalate to the status strip instead of spinning
    // forever, and a ~400ms delay keeps routine session switches flicker-free.
    const shouldShowTitleSyncing =
      !isEmptyConversation && sessionDocReady && isSyncingRoomSyncState(sessionDocSyncState);
    const effectiveTitleSyncing = useDelayedFlag(
      titleSyncing ?? shouldShowTitleSyncing,
      TITLE_SYNCING_INDICATOR_DELAY_MS
    );

    // How current the shown conversation is: a skeleton while nothing is cached,
    // "Syncing" in the info bar while a cached copy catches up. "Caught up"
    // is sticky per open, so later sync blips (live output) stay quiet.
    const contentCaughtUpRef = useRef({ sessionId: session.id, caughtUp: false });
    if (contentCaughtUpRef.current.sessionId !== session.id) {
      contentCaughtUpRef.current = { sessionId: session.id, caughtUp: false };
    }
    if (sessionDocSyncState === 'synced') contentCaughtUpRef.current.caughtUp = true;
    const contentSyncState = useDisplayedContentSyncState(
      resolveSessionContentSyncState({
        docReady: effectiveDocReady,
        historyLength: sessionHistoryLength,
        syncState: forkSurface.isShowingPreview ? 'synced' : sessionDocSyncState,
        hasCaughtUp: contentCaughtUpRef.current.caughtUp || forkSurface.isShowingPreview,
        knownToHaveMessages: session.lastMessageAt != null,
      })
    );

    const mcpSelection = useSessionMcpSelection(sessionConversationConfig.mcpServerIds, {
      agent: composerTarget,
      existingSession: true,
      disabled: isArchivedSession,
      scopeKey: session.id,
      defaultsTarget: { project: session.project, machineId: session.machineId },
    });
    const {
      send: sendWithMcpSelection,
      retryDefaults: retryMcpDefaults,
      recoveryGeneration,
    } = mcpSelection;
    const executionTurnConfigOverrides = useMemo(
      () =>
        buildExecutionTurnConfigOverrides({
          selectedModeId,
          defaultModeId,
          modeOptions,
          configOptionSelectors,
          configOptionValues,
        }),
      [configOptionSelectors, configOptionValues, defaultModeId, modeOptions, selectedModeId]
    );

    // Session status strip above the composer: one priority-ordered slot for
    // "will my message run?" (self offline > machine removed > machine offline).
    const presenceAvailable = useWorkspaceFeature('presence');
    const sessionMachineVisible = Boolean(sessionMachine);
    const statusStripState = useMemo(
      () =>
        resolveSessionStatusStripState({
          browserOnline,
          presenceAvailable,
          machineRemoved: isMachineRemoved,
          machineOnlineStatus: sessionMachineOnlineStatus,
          cloudMachineWaking: isSessionCloudMachineWaking,
          cloudMachineSleeping: isSessionCloudMachineSleeping,
          machineName: sessionMachine?.name ?? null,
          machineId: sessionMachineVisible ? session.machineId : undefined,
        }),
      [
        browserOnline,
        presenceAvailable,
        isMachineRemoved,
        sessionMachineOnlineStatus,
        isSessionCloudMachineSleeping,
        isSessionCloudMachineWaking,
        sessionMachine?.name,
        sessionMachineVisible,
        session.machineId,
      ]
    );

    // Keyboard cyclers (⇧Tab mode + rebindable model / thinking). The agent provider is
    // fixed once a session exists, so it isn't cyclable here (only on the chat landing).
    const thinkEffortSelector = useMemo(
      () =>
        configOptionSelectors.find(
          (selector): selector is AcpSelectConfigOptionSelector =>
            selector.type === 'select' && isThoughtLevelSelector(selector)
        ),
      [configOptionSelectors]
    );
    const thinkEffortCurrent = thinkEffortSelector
      ? configOptionValues[thinkEffortSelector.configId]
      : undefined;
    const planModeSelector = useMemo(
      () =>
        configOptionSelectors.find(
          (selector): selector is AcpBooleanConfigOptionSelector =>
            selector.type === 'boolean' &&
            isAcpPlanModeConfigOption({ id: selector.configId, category: selector.category })
        ),
      [configOptionSelectors]
    );
    useComposerCycleCommands({
      // Session detail keeps its toolbar and inactive tabs mounted. Only the active
      // conversation may own these duplicate command ids.
      enabled: !hideMessageArea && syncEnabled,
      plan: hideMessageArea
        ? null
        : planModeSelector
          ? {
              current:
                typeof configOptionValues[planModeSelector.configId] === 'boolean'
                  ? (configOptionValues[planModeSelector.configId] as boolean)
                  : planModeSelector.currentValue,
              onSelect: (value) => handleConfigOptionChange(planModeSelector.configId, value),
            }
          : null,
      mode: hideMessageArea
        ? null
        : {
            values: modeOptions.map((option) => option.value),
            current: selectedModeId,
            onSelect: handleModeChange,
          },
      model: hideMessageArea
        ? null
        : {
            values: modelOptions.map((option) => option.value),
            current: selectedModelId,
            onSelect: handleModelChange,
          },
      thinkEffort:
        !hideMessageArea && thinkEffortSelector
          ? {
              values: thinkEffortSelector.options.map((option) => option.value),
              current:
                typeof thinkEffortCurrent === 'string'
                  ? thinkEffortCurrent
                  : thinkEffortSelector.currentValue,
              onSelect: (value) => handleConfigOptionChange(thinkEffortSelector.configId, value),
            }
          : null,
      provider: null,
    });

    const initStatusLabel = useMemo<string | null>(() => {
      const heartbeatStepMs = 20_000;
      const heartbeatWindowMs = 120_000;
      const heartbeatBucketCount = 6;

      const createdAtMs = Date.parse(session.createdAt);
      const fallbackElapsedMs = Number.isFinite(createdAtMs)
        ? Math.max(0, Date.now() - createdAtMs)
        : 0;
      const elapsedMs = fallbackElapsedMs;
      const isSlow = elapsedMs >= heartbeatWindowMs;
      const bucket = Math.min(
        heartbeatBucketCount - 1,
        Math.max(0, Math.floor(elapsedMs / heartbeatStepMs))
      );
      const variantKey = isSlow ? 'slow' : (`h${bucket}` as const);

      const tHeartbeat = (baseKey: string, vars?: Record<string, unknown>) =>
        String(
          (t as unknown as (key: string, options?: Record<string, unknown>) => string)(
            `${baseKey}.${variantKey}`,
            vars
          )
        );

      if (liveSessionStatus == null) {
        return null;
      }

      switch (liveSessionStatus.type) {
        case 'initializing': {
          const stage = liveSessionStatus.stage;
          switch (stage) {
            case 'git-clone': {
              // A Project group says which step it is on; anything else keeps
              // the plain clone heartbeat.
              const progress = decodeProjectPreparationProgress(liveSessionStatus.detail);
              switch (progress?.step) {
                case 'resolve':
                  return t(
                    'sessions.statusIndicator.projectPrep.resolve',
                    'Finding the group’s repositories on this machine'
                  );
                case 'member':
                  return t(
                    'sessions.statusIndicator.projectPrep.member',
                    'Preparing repositories {{done}}/{{total}} · {{path}}',
                    progress
                  );
                case 'submodules':
                  return t(
                    'sessions.statusIndicator.projectPrep.submodules',
                    'Checking out submodules'
                  );
                case 'setup':
                  return t(
                    'sessions.statusIndicator.projectPrep.setup',
                    'Running setup for {{path}}',
                    progress
                  );
                default:
                  return tHeartbeat('sessions.statusIndicator.gitClone', {
                    repo: '',
                  });
              }
            }
            case 'managed-runtime':
              return (
                liveSessionStatus.detail ??
                t('sessions.statusIndicator.managedRuntime', 'Preparing agent runtime')
              );
            case 'acp':
              return tHeartbeat('sessions.statusIndicator.acpInitialize', {
                agent: 'ACP',
              });
            case 'resuming':
              return t('sessions.statusIndicator.resuming');
            default:
              return tHeartbeat('sessions.statusIndicator.created');
          }
        }
        case 'running':
        case 'requestPermission':
          return null;
      }
      return null;
    }, [liveSessionStatus, session.createdAt, t]);

    /** The contiguous hydrated tail. Use the index for Stop even when bodies are missing. */
    const sessionHistory = sessionTailHistory;
    useObserveWakeTurn(session.id, sessionHistory);
    usePluginTurnEvents(
      workspaceId,
      session,
      !hideMessageArea &&
        isVisible &&
        sessionDocSynced &&
        !!conversationView &&
        sessionHistory.length === conversationView.turnCount - sessionTailFrom,
      sessionHistory
    );
    const turnFacts = useSessionTurnFacts(conversationView, isVisible && !hideMessageArea);
    // Read the same index-only result as the stream; no child effect/state mirror.
    const lastCompletedAssistantMessageId = useMemo(
      () =>
        conversationView
          ? resolveLastAssistantTurnIds(conversationView).lastCompletedAssistantMessageId
          : null,
      // `conversationVersion` is the change signal for index facts, including completion.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [conversationView, conversationVersion]
    );
    const hasAgentSwitchedAfterLastCompletedAssistant = useMemo(
      () =>
        conversationView ? isLatestAssistantForkBlockedByAgentSwitch(conversationView) : false,
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [conversationView, conversationVersion]
    );
    const forkableLastAssistantMessageId = hasAgentSwitchedAfterLastCompletedAssistant
      ? null
      : lastCompletedAssistantMessageId;
    const handleForkFromMenu = useCallback(
      (destination?: SessionForkDestination) => {
        if (hasAgentSwitchedAfterLastCompletedAssistant) return;
        if (onForkSessionExternal) {
          void onForkSessionExternal(destination);
          return;
        }
        if (forkableLastAssistantMessageId && onForkLastAssistant) {
          onForkLastAssistant(forkableLastAssistantMessageId, destination);
        }
      },
      [
        forkableLastAssistantMessageId,
        hasAgentSwitchedAfterLastCompletedAssistant,
        onForkLastAssistant,
        onForkSessionExternal,
      ]
    );
    const canForkFromMenu = Boolean(
      !hasAgentSwitchedAfterLastCompletedAssistant &&
      (onForkSessionExternal || (forkableLastAssistantMessageId && onForkLastAssistant))
    );
    const isContextCompacting = useMemo(
      () => isSessionContextCompacting(sessionHistory),
      [sessionHistory]
    );
    // Pending scheduled tasks (cron / wakeup) are derived on the fly from the
    // Cron*/ScheduleWakeup tool_call items already in history — nothing extra is
    // persisted. Serialize to a key so the input area only re-renders when the
    // derived set actually changes (not on every streaming token).
    const scheduledTasksKey = useMemo(
      () =>
        JSON.stringify(
          collectPendingScheduledTasksFromHistory(schedulingEntriesFromFacts(turnFacts.ordered))
        ),
      [turnFacts.ordered]
    );
    const pendingScheduledTasks = useMemo(
      () => JSON.parse(scheduledTasksKey) as PendingScheduledTask[],
      [scheduledTasksKey]
    );
    const legacySession = session as SessionLegacyMetaFields;
    const latestGoal = useMemo(() => {
      const goalItem = latestGoalFromFacts(turnFacts.ordered);
      return resolveVisibleSessionGoal(
        goalItem ? [{ items: [goalItem] as never }] : [],
        legacySession.latestGoal,
        session.dismissedGoalThreadId
      );
    }, [legacySession.latestGoal, session.dismissedGoalThreadId, turnFacts.ordered]);
    const isGoalActive = isSessionGoalActive(latestGoal);
    // Goal control is an ACP extension, so the runtime's advertised actions
    // decide which buttons exist. A runtime with no goal extension stays
    // read-only rather than being guessed at from the agent's name.
    const goalCapability = session.agentConfigId
      ? sessionMachine?.acpCapabilities?.[getAcpCapabilityCacheKey(session.agentConfigId)]
      : undefined;
    const goalCommands = useMemo(
      () => (rpcReason ? [] : getSessionGoalCommands(goalCapability)),
      [rpcReason, goalCapability]
    );
    const canPauseGoal = goalCommands.includes('pause');

    useEffect(() => {
      if (!pendingGoalCommand) {
        return;
      }

      if (pendingGoalCommand.command === 'clear') {
        // Clear now lands as a 'cleared' status (not a delete), so treat either
        // a missing goal, a thread switch, or the cleared status as success.
        if (
          !latestGoal ||
          latestGoal.threadId !== pendingGoalCommand.threadId ||
          isSessionGoalCleared(latestGoal)
        ) {
          setPendingGoalCommand(null);
        }
        return;
      }

      if (latestGoal?.threadId !== pendingGoalCommand.threadId) {
        return;
      }
      if (pendingGoalCommand.command === 'pause' && latestGoal.status === 'paused') {
        setPendingGoalCommand(null);
        return;
      }
      if (pendingGoalCommand.command === 'resume' && latestGoal.status === 'active') {
        setPendingGoalCommand(null);
      }
    }, [latestGoal, pendingGoalCommand]);

    useEffect(() => {
      if (!pendingGoalCommand) {
        return undefined;
      }
      // The agent's own goal snapshot is the completion signal, and a queued
      // action waits for a running turn to drain. Stop waiting eventually so a
      // command that never lands cannot leave every goal button disabled.
      const timer = setTimeout(() => {
        setPendingGoalCommand((current) => (current === pendingGoalCommand ? null : current));
      }, GOAL_COMMAND_PENDING_TIMEOUT_MS);
      return () => clearTimeout(timer);
    }, [pendingGoalCommand]);

    const isSessionActive = liveSessionStatus != null;
    // CLI-reported presence is the fact source for "working now". The only
    // frontend-derived state is the dispatched-but-not-started window, read
    // from the trailing pending user turn in history — never from meta
    // dispatch pointers, which can be stale in this client.
    //
    // That optimism is time-bounded: it is anchored on the turn's own durable
    // dispatch timestamp and expires after
    // `UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS` if the CLI never publishes
    // presence. Without the bound a crashed daemon / desynced dispatch left
    // "Starting…" showing forever, reading as a stuck-busy agent. Anchoring on
    // the durable timestamp (not mount time) makes a stalled turn report its
    // full age immediately after a reload instead of restarting the clock.
    // A gap in the hydrated bodies must neither resurrect an older pending
    // user turn nor hide a new one. Keep the legacy read flag when available.
    const tailIndex = (conversationView?.turnCount ?? 0) - 1;
    const lastTurn =
      tailIndex >= 0
        ? (conversationView?.turn(tailIndex) ?? conversationView?.index(tailIndex))
        : undefined;
    const dispatchTail = lastTurn ? [lastTurn] : undefined;
    const pendingDispatchAtMs = resolveUnstartedTrailingDispatchAtMs(dispatchTail);
    const [expiredDispatch, setExpiredDispatch] = useState<number | null>(null);
    useEffect(() => {
      if (pendingDispatchAtMs == null) return;
      const remaining =
        pendingDispatchAtMs + UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS - getServerNow();
      if (remaining <= 0 || remaining > UNSTARTED_TRAILING_USER_TURN_TIMEOUT_MS) {
        setExpiredDispatch(pendingDispatchAtMs);
        return;
      }
      // A timer can fire slightly early or after a clock correction. Its
      // completion must still retire this dispatch without another event.
      const timer = setTimeout(() => setExpiredDispatch(pendingDispatchAtMs), remaining);
      return () => clearTimeout(timer);
    }, [pendingDispatchAtMs]);
    const hasPendingDispatch =
      pendingDispatchAtMs != null &&
      expiredDispatch !== pendingDispatchAtMs &&
      isUnstartedTrailingDispatchPreStart(dispatchTail, getServerNow());
    const isSessionWorking = isSessionActive || hasPendingDispatch;

    useAppStoreReviewPrompt({
      sessionId: session.id,
      sessionOwnerId: session.userId,
      currentUserId: currentUser?.id,
      history: sessionHistory,
      historyHydrated: sessionDocReady && sessionDocSynced,
      sessionCompleted: session.status?.type === 'idle' && !isSessionWorking,
      lastCompletedAssistantMessageId,
    });

    const runningActivity = useMemo<AgentActivity | null>(() => {
      if (liveSessionStatus == null) {
        return null;
      }
      const statusActivity = resolveActivityFromSessionStatus(liveSessionStatus);
      if (statusActivity) {
        return statusActivity;
      }
      return resolveActivityFromHistory(sessionHistory);
    }, [liveSessionStatus, sessionHistory]);

    // An earlier body may still be loading. Stop and send must target the
    // actual last assistant, even if the contiguous hydrated tail ends earlier.
    const activeAssistantTurnId = useMemo(
      () =>
        conversationView ? resolveActiveAssistantTurnIdFromIndex(conversationView) : undefined,
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [conversationView, conversationVersion]
    );
    const messageQueue = useMemo(
      () => (sessionDoc?.mq ?? []) as MessageQueueItem[],
      [sessionDoc?.mq]
    );
    const hasPendingQueueRecords = useHasPendingQueueRecords(session.id, messageQueue);
    const documentVisible = useDocumentVisible();
    const queuedMessageEdit = useQueuedMessageComposerEdit({
      sessionId: session.id,
      items: messageQueue,
      ready: sessionDocReady,
      visible: isVisible && documentVisible && !hideMessageArea,
      composerRef: inputAreaRef,
      updateMessageQueueItem,
      saveMessageQueueEdit,
      editor: queuedEditEditor,
      runConfigDraftScope: queuedEditDraftScope,
      finishDraftWithoutComposer: finishQueuedMessageEditDraft,
      onEvent: captureSessionEvent,
    });
    const focusQueuedEditComposer = useCallback(() => {
      inputAreaRef.current?.focusInput();
    }, []);
    const handleQueuedEditCancel = queuedMessageEdit.cancel;
    const queuedEditComposer = useMemo(
      () =>
        queuedMessageEdit.edit
          ? {
              cid: queuedMessageEdit.edit.cid,
              position: queuedMessageEdit.position,
              keptBlocks: queuedMessageEdit.edit.keptBlocks,
              onRemoveKeptBlock: queuedMessageEdit.removeKeptBlock,
            }
          : null,
      [queuedMessageEdit.edit, queuedMessageEdit.position, queuedMessageEdit.removeKeptBlock]
    );
    // Faces only when someone else has queued here; one sender needs no column.
    const showQueueSenderAvatars =
      isMultiMember &&
      messageQueue.some(
        (item) =>
          Boolean(item.userId) &&
          item.userId !== queuedEditorUserId &&
          isHumanOrLegacyMessageAuthor(item.author)
      );
    const renderQueueSenderAvatar = useMemo(
      () =>
        showQueueSenderAvatars
          ? (item: MessageQueueItem) =>
              isHumanOrLegacyMessageAuthor(item.author) ? (
                <QueueSenderAvatar
                  userId={item.userId}
                  userName={item.userName}
                  workspaceId={workspaceId as WorkspaceId | null}
                />
              ) : null
          : undefined,
      [showQueueSenderAvatars, workspaceId]
    );
    const { roles: queueAgentRoles } = useWorkspaceAgentRoles();
    const describeQueuedRunConfig = useCallback(
      (item: MessageQueueItem): QueuedRunConfigSummary => {
        const frozen = queuedRunConfigOf(item);
        const face = describeRunConfigSelection({
          modelOptions,
          selectedModelId: frozen.modelId ?? selectedModelId,
          configOptionSelectors: configOptionSelectors ?? [],
          configOptionValues: { ...configOptionValues, ...frozen.configOptionValues },
        });
        const modeLabel = frozen.modeId
          ? (modeOptions.find((option) => option.value === frozen.modeId)?.label ?? frozen.modeId)
          : null;
        const roleName = frozen.agentRoleId
          ? (queueAgentRoles.find((role) => role.id === frozen.agentRoleId)?.name ?? null)
          : null;
        const differs = queuedRunConfigDifferences(frozen, {
          modeId: selectedModeId,
          modelId: selectedModelId,
          configOptionValues,
          agentRoleId: sessionConversationConfig.agentRoleId,
        });
        const tag =
          differs.role && roleName
            ? roleName
            : [
                differs.model ? face.modelLabel : null,
                differs.mode ? modeLabel : null,
                differs.options && !differs.model ? (face.reasoningLabel ?? null) : null,
                differs.options && face.planOn
                  ? t('sessions.messageQueue.details.plan', 'Plan')
                  : null,
              ]
                .filter(Boolean)
                .join(' · ') || null;
        const itemAgentConfigId = item.acpSessionConfig?.agentConfigId ?? session.agentConfigId;
        const itemAgentConfig = itemAgentConfigId
          ? (machineAgentConfigs.find((cfg) => cfg.id === itemAgentConfigId) ?? null)
          : null;
        return {
          agentLabel: (itemAgentConfig ?? committedSessionAgentConfig)?.name ?? null,
          roleName,
          modelLabel: face.modelLabel,
          reasoningLabel: face.reasoningLabel,
          modeLabel,
          planOn: face.planOn,
          fastOn: face.fastOn,
          differenceTag: tag,
        };
      },
      [
        committedSessionAgentConfig,
        configOptionSelectors,
        configOptionValues,
        machineAgentConfigs,
        modeOptions,
        modelOptions,
        queueAgentRoles,
        selectedModeId,
        selectedModelId,
        session.agentConfigId,
        sessionConversationConfig.agentRoleId,
        t,
      ]
    );
    const billableSessionTurnCount = useMemo(
      () =>
        (conversationView ? countUserTurns(conversationView) : 0) +
        countPendingQueuedUserTurns(messageQueue),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [conversationVersion, conversationView, messageQueue]
    );
    const fireTurnPaywallShownOnce = useFireOncePerKey();
    const handleOpenBillingSettings = useCallback(() => {
      capturePaywallUpgradeClicked(
        postHog,
        billableSessionTurnCount >= FREE_SESSION_TURN_LIMIT
          ? 'free_turn_limit'
          : 'free_turn_warning'
      );
      openSettings('billing');
    }, [billableSessionTurnCount, openSettings, postHog]);
    const freeSessionTurnNotice = useMemo(() => {
      if (billingEntitlement?.effectivePlanTier !== 'free') {
        return null;
      }
      const remaining = FREE_SESSION_TURN_LIMIT - billableSessionTurnCount;
      if (remaining > FREE_SESSION_TURN_WARNING_REMAINING) {
        return null;
      }
      return {
        current: billableSessionTurnCount,
        limit: FREE_SESSION_TURN_LIMIT,
        onUpgrade: hidesBillingUi ? undefined : handleOpenBillingSettings,
      };
    }, [
      billableSessionTurnCount,
      billingEntitlement?.effectivePlanTier,
      handleOpenBillingSettings,
      hidesBillingUi,
    ]);
    const activeTurnWallKind = freeSessionTurnNotice
      ? freeSessionTurnNotice.current >= freeSessionTurnNotice.limit
        ? 'free_turn_limit'
        : 'free_turn_warning'
      : null;
    useEffect(() => {
      if (!postHog || !activeTurnWallKind) return;
      if (!fireTurnPaywallShownOnce(`${session.id}:${activeTurnWallKind}`)) return;
      capturePaywallShown(postHog, activeTurnWallKind, !hidesBillingUi);
    }, [activeTurnWallKind, fireTurnPaywallShownOnce, hidesBillingUi, postHog, session.id]);
    const showTurnBlockToast = useCallback(
      (kind: 'turn_limit' | 'checkout_pending', current: number, limit: number) => {
        if (kind === 'checkout_pending') {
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
          return;
        }
        toast.error(t('sessions.freeTurnLimitReachedTitle'), {
          description: t('sessions.freeTurnLimitReachedDescription', { current, limit }),
        });
      },
      [hidesBillingUi, t]
    );

    /**
     * Synchronous, local-only send gate. Per the send hot-path invariant the
     * local history write is the accept boundary, so this must never await
     * the network. The reactive entitlement query selects the plan while the
     * Flock document supplies the current turn count.
     */
    const guardNewBillableTurn = useCallback((): boolean => {
      if (!workspaceId) {
        toast.error(t('sessions.sendError'), {
          description: t(
            'sessions.billingWorkspaceUnavailable',
            'Workspace billing state is not ready.'
          ),
        });
        return false;
      }
      const admission = evaluateBillingQuota({
        effectivePlanTier: billingEntitlement?.effectivePlanTier,
        checkoutPending: billingEntitlement?.checkoutPending,
        current: billableSessionTurnCount,
        limit: FREE_SESSION_TURN_LIMIT,
      });
      if (!admission.allowed && admission.reason === 'checkout_pending') {
        if (postHog && fireTurnPaywallShownOnce(`${session.id}:checkout_pending`)) {
          capturePaywallShown(postHog, 'checkout_pending', false);
        }
        captureSessionEvent('session/input_blocked', {
          reason: 'workspace_payment_required',
          entrypoint: 'session_chat',
        });
        showTurnBlockToast('checkout_pending', 0, 0);
        return false;
      }
      if (!admission.allowed) {
        if (postHog && fireTurnPaywallShownOnce(`${session.id}:free_turn_limit`)) {
          capturePaywallShown(postHog, 'free_turn_limit', !hidesBillingUi);
        }
        captureSessionEvent('session/input_blocked', {
          reason: 'free_session_turn_limit_reached',
          entrypoint: 'session_chat',
          current_turn_count: admission.current,
          turn_limit: admission.limit,
        });
        showTurnBlockToast('turn_limit', admission.current, admission.limit);
        return false;
      }
      return true;
    }, [
      billableSessionTurnCount,
      billingEntitlement?.checkoutPending,
      billingEntitlement?.effectivePlanTier,
      captureSessionEvent,
      fireTurnPaywallShownOnce,
      hidesBillingUi,
      postHog,
      session.id,
      showTurnBlockToast,
      t,
      workspaceId,
    ]);
    // Encrypted remote machines cannot take ordinary RPC, but their owner reaches edit and
    // resend through the signed feature channel once the machine supports it.
    const encryptedRemoteEditAvailable = encryptedRemoteEditAndResendAvailable({
      contentMode: runtime?.contentMode,
      accountId: runtime?.accountId,
      machine: sessionMachine,
    });
    const editRpcReason = encryptedRemoteEditAvailable ? undefined : rpcReason;
    const editableLastUserMessageId = useMemo(() => {
      if (
        editRpcReason ||
        session.isArchived ||
        isGoalActive ||
        session.cliType !== 'builtin' ||
        (session.agentType !== 'codex' && session.agentType !== 'claude')
      ) {
        return null;
      }
      let userIndex = -1;
      for (let index = sessionHistory.length - 1; index >= 0; index -= 1) {
        if (sessionHistory[index]?.role === 'user') {
          userIndex = index;
          break;
        }
      }
      const userMessage = sessionHistory[userIndex];
      if (
        !userMessage ||
        userMessage.status === 'pending_apply' ||
        userMessage.status === 'delivery_unknown' ||
        (userMessage.inputConfig as Record<string, unknown> | undefined)?._lodyDeliveryKind ===
          'steer'
      ) {
        return null;
      }

      for (let index = userIndex - 1; index >= 0; index -= 1) {
        const entry = sessionHistory[index];
        if (!entry) continue;
        if (entry.role === 'user') return null;
        if (isAgentSwitchedEntry(entry)) return null;
        if (entry.role !== 'assistant') continue;
        if (entry.finished !== true || !entry.acpTurnId || !session.agentConfigId) return null;
        const capability =
          sessionMachine?.acpCapabilities?.[getAcpCapabilityCacheKey(session.agentConfigId)];
        return capabilityAuthority === 'authoritative' && capability?.sessionFork === true
          ? userMessage.id
          : null;
      }

      // The first user message uses session/new and therefore has no fork boundary.
      return userMessage.id;
    }, [
      capabilityAuthority,
      editRpcReason,
      isGoalActive,
      session.agentConfigId,
      session.agentType,
      session.cliType,
      session.isArchived,
      sessionHistory,
      sessionMachine?.acpCapabilities,
    ]);
    const messageQuotesSupported = machineSupportsMessageQuotes(sessionMachine);
    const handleEditLastUser = useCallback(
      async (
        message: SessionHistoryParsed,
        submission: UserMessageEditSubmission
      ): Promise<boolean> => {
        // `submission.text` is already expanded (session/skill/agent-role tokens
        // rewritten to their agent-facing forms) and trimmed; `submission.spans`
        // records where each mention landed so the transcript paints the user's
        // own wording back over it — identical to a fresh send.
        const nextText = submission.text;
        if (
          submission.spans?.some((span) => span.kind === 'message_quote') &&
          !messageQuotesSupported
        ) {
          toast.error(
            t(
              'composer.messageQuotesUpgrade',
              'Update the target machine to use message quotes. Your draft is preserved.'
            )
          );
          return false;
        }
        const requesterUserId =
          (runtime?.contentMode === 'e2ee' ? runtime.accountId : null) ??
          currentUser?.id ??
          session.userId;
        if (
          !runtime ||
          !requesterUserId ||
          message.id !== editableLastUserMessageId ||
          !nextText ||
          !guardNewBillableTurn()
        ) {
          return false;
        }

        const originalBlocks = historyItemsToInputBlocks(message.items);
        const rawInputBlocks: SessionInputBlock[] = [];
        let replacedText = false;
        for (const block of originalBlocks) {
          if (block.type === 'text') {
            if (!replacedText) {
              rawInputBlocks.push({
                type: 'text',
                text: nextText,
                ...(submission.spans ? { spans: submission.spans } : {}),
              });
              replacedText = true;
            }
            continue;
          }
          rawInputBlocks.push(block);
        }
        if (!replacedText) {
          rawInputBlocks.push({
            type: 'text',
            text: nextText,
            ...(submission.spans ? { spans: submission.spans } : {}),
          });
        }
        const inputBlocks = !machineSupportsInlineAttachments(sessionMachine)
          ? stripInlineAttachmentSpansFromInputBlocks(rawInputBlocks)
          : rawInputBlocks;

        const originalConfig = normalizeSessionTurnInputConfig(message.inputConfig) ?? {};
        const inputConfig: SessionTurnInputConfig = {
          ...originalConfig,
          prompt: extractPromptPreviewFromInputBlocks(inputBlocks),
          inputBlocks,
          cliType: session.cliType,
          agentType: session.agentType,
        };
        const replacementUserTurnId = uuidv4();
        void ensureCloudMachineAwake(session.machineId, {
          reason: 'send',
          telemetryTurn: { sessionId: session.id, userTurnId: replacementUserTurnId },
        });
        try {
          const response = await runtime.requestSessionEditAndResend(
            session.machineId,
            {
              sessionId: session.id,
              expectedUserTurnId: message.id,
              replacementUserTurnId,
              requestedByUserId: requesterUserId,
              timestamp: new Date(getServerNow()).toISOString(),
              inputConfig,
            },
            { timeoutMs: 120_000 }
          );
          if (!response?.success) {
            toast.error(
              response?.error?.message ??
                t('sessions.editAndResendFailed', 'Unable to edit and resend this message')
            );
            return false;
          }
        } catch (error) {
          console.warn('Edit and resend RPC failed', error);
          toast.error(t('sessions.editAndResendFailed', 'Unable to edit and resend this message'));
          return false;
        }
        captureSessionEvent('session/edit_and_resend_succeeded', {
          replaced_user_turn_id: message.id,
          replacement_user_turn_id: replacementUserTurnId,
        });
        return true;
      },
      [
        captureSessionEvent,
        currentUser?.id,
        editableLastUserMessageId,
        ensureCloudMachineAwake,
        guardNewBillableTurn,
        runtime,
        session.agentType,
        session.cliType,
        session.id,
        session.machineId,
        session.userId,
        messageQuotesSupported,
        t,
      ]
    );
    const searchBlocks = useIncrementalSearchBlocks(conversationView, isSearchOpen);
    const normalizedSearchQuery = useMemo(
      () => normalizeSessionSearchQuery(deferredSearchQuery),
      [deferredSearchQuery]
    );
    const searchResults = useMemo<SessionSearchResult[]>(
      () => buildSessionSearchResults(searchBlocks, normalizedSearchQuery),
      [normalizedSearchQuery, searchBlocks]
    );
    const activeSearchResult = searchResults[activeSearchResultIndex] ?? null;
    const searchBlockMatches = useMemo(() => {
      const next = new Map<
        string,
        {
          blockId: string;
          resultIds: string[];
          activeResultId: string | null;
          activeOccurrenceIndex: number | null;
        }
      >();

      searchResults.forEach((result) => {
        const existing = next.get(result.blockId);
        if (existing) {
          existing.resultIds.push(result.resultId);
          if (activeSearchResult?.resultId === result.resultId) {
            existing.activeResultId = result.resultId;
            existing.activeOccurrenceIndex = result.localIndex;
          }
          return;
        }

        next.set(result.blockId, {
          blockId: result.blockId,
          resultIds: [result.resultId],
          activeResultId: activeSearchResult?.resultId === result.resultId ? result.resultId : null,
          activeOccurrenceIndex:
            activeSearchResult?.resultId === result.resultId ? result.localIndex : null,
        });
      });

      return next;
    }, [activeSearchResult?.resultId, searchResults]);
    const searchContextValue = useMemo(() => {
      const isSearchActive = isSearchOpen && normalizedSearchQuery.length > 0;
      const matchedBlockIds = isSearchActive ? Array.from(searchBlockMatches.keys()) : [];
      const activeBlockId = isSearchActive ? (activeSearchResult?.blockId ?? null) : null;
      return {
        isOpen: isSearchActive,
        query: isSearchActive ? normalizedSearchQuery : '',
        activeBlockId,
        activeResultId: isSearchActive ? (activeSearchResult?.resultId ?? null) : null,
        blockMatches: isSearchActive ? searchBlockMatches : new Map(),
        hasMatchedPrefix: (prefix: string) =>
          matchedBlockIds.some((blockId) => blockId === prefix || blockId.startsWith(`${prefix}:`)),
        hasActivePrefix: (prefix: string) =>
          activeBlockId !== null &&
          (activeBlockId === prefix || activeBlockId.startsWith(`${prefix}:`)),
      };
    }, [
      activeSearchResult?.blockId,
      activeSearchResult?.resultId,
      isSearchOpen,
      normalizedSearchQuery,
      searchBlockMatches,
    ]);

    const focusSearchInput = useCallback(() => {
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    }, []);

    const openSearch = useCallback(() => {
      if (!isSearchOpen) {
        captureSessionEvent('session/search_opened', {
          history_count: sessionHistoryLength,
          searchable_block_count: searchBlocks.length,
          source: 'conversation',
        });
      }
      setIsSearchOpen(true);
      focusSearchInput();
    }, [
      captureSessionEvent,
      focusSearchInput,
      isSearchOpen,
      searchBlocks.length,
      sessionHistoryLength,
    ]);

    const closeSearch = useCallback(() => {
      captureSessionEvent('session/search_closed', {
        had_query: normalizedSearchQuery.length > 0,
        query_length: searchQuery.trim().length,
        result_count: searchResults.length,
      });
      setIsSearchOpen(false);
    }, [captureSessionEvent, normalizedSearchQuery.length, searchQuery, searchResults.length]);

    const moveToSearchResult = useCallback(
      (direction: 'previous' | 'next') => {
        if (searchResults.length === 0) {
          return;
        }
        captureSessionEvent('session/search_navigated', {
          direction,
          result_count: searchResults.length,
          current_index: activeSearchResultIndex,
        });
        startTransition(() => {
          setActiveSearchResultIndex((previousIndex) => {
            if (direction === 'previous') {
              return previousIndex <= 0 ? searchResults.length - 1 : previousIndex - 1;
            }
            return previousIndex >= searchResults.length - 1 ? 0 : previousIndex + 1;
          });
        });
      },
      [activeSearchResultIndex, captureSessionEvent, searchResults.length]
    );

    useEffect(() => {
      if (!isSearchOpen || normalizedSearchQuery.length === 0) {
        return undefined;
      }

      const analyticsKey = `${session.id}:${normalizedSearchQuery}:${searchResults.length}`;
      const timeoutId = window.setTimeout(() => {
        if (lastSearchAnalyticsKeyRef.current === analyticsKey) {
          return;
        }
        lastSearchAnalyticsKeyRef.current = analyticsKey;
        captureSessionEvent('session/search_performed', {
          query_length: searchQuery.trim().length,
          result_count: searchResults.length,
          searchable_block_count: searchBlocks.length,
          searchable_block_type_counts: countSearchBlockTypes(searchBlocks),
          matched_block_count: searchBlockMatches.size,
        });
      }, 750);

      return () => window.clearTimeout(timeoutId);
    }, [
      captureSessionEvent,
      isSearchOpen,
      normalizedSearchQuery,
      searchBlockMatches.size,
      searchBlocks,
      searchQuery,
      searchResults.length,
      session.id,
    ]);

    useEffect(() => {
      setIsSearchOpen(false);
      setSearchQuery('');
      setActiveSearchResultIndex(0);
    }, [session.id]);

    const handleSearchQueryChange = useCallback((next: string) => {
      setSearchQuery(next);
      setActiveSearchResultIndex(0);
    }, []);

    // Two kinds land on the whole conversation, not just on the composer: image
    // and file attachments, and a session dragged out of the sidebar, which
    // becomes a mention of that conversation. Each zone ignores the other's
    // transfer, so they share the container without competing for it.
    const canHandlePageDrop = !isArchivedSession && !isMobile && !hideMessageArea;
    const imageDropZone = useDropZone({
      enabled: canHandlePageDrop,
      accepts: hasFileTransfer,
      onDrop: useCallback((dataTransfer: DataTransfer) => {
        const { files, directories } = readDroppedTransfer(dataTransfer);
        if (files.length > 0) {
          inputAreaRef.current?.handleImageDrop(files);
        }
        if (directories.length > 0) {
          inputAreaRef.current?.handleDirectoryDrop(directories);
        }
      }, []),
    });
    const { dropZone: sessionMentionDropZone, overlayActive: sessionMentionOverlay } =
      useSessionMentionDropZone({
        enabled: canHandlePageDrop,
        excludeSessionId: session.id,
        observeInFlight: paintSessionMentionOverlay && isVisible,
        onDropSessionId: useCallback((droppedSessionId: string) => {
          inputAreaRef.current?.insertSessionMention(droppedSessionId);
        }, []),
      });
    const pageDropHandlers = mergeDropZoneHandlers(imageDropZone, sessionMentionDropZone);

    useEffect(() => {
      if (searchResults.length === 0) {
        if (activeSearchResultIndex !== 0) {
          setActiveSearchResultIndex(0);
        }
        return;
      }
      if (activeSearchResultIndex < searchResults.length) {
        return;
      }
      setActiveSearchResultIndex(searchResults.length - 1);
    }, [activeSearchResultIndex, searchResults.length]);

    useEffect(() => {
      if (hideMessageArea) {
        return undefined;
      }
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || isPreviewFocusCaptured()) {
          return;
        }
        // Exact chord only: ⌘F (macOS) / Ctrl+F (Windows/Linux). Refuse any extra
        // modifier (Shift/Alt/the other primary mod) so chords like ⌘⌥F, ⌘⇧F, or
        // ⌘⌃F keep their other meanings and are not stolen via preventDefault.
        // Matches the command registry's Mod+F matcher (primary-mod exclusive).
        if (!matchesKeyboardEvent(event, FIND_IN_CHAT_BINDING)) {
          return;
        }
        event.preventDefault();
        openSearch();
      };

      window.addEventListener('keydown', handleKeyDown);
      return () => window.removeEventListener('keydown', handleKeyDown);
    }, [hideMessageArea, openSearch]);

    useEffect(() => {
      if (!isSearchOpen || !activeSearchResult) {
        return undefined;
      }

      // Disable smooth scrolling and sticky auto-scroll during search navigation
      // to prevent virtua animation from fighting scrollIntoView and causing freezes.
      suppressStickyAutoScrollRef.current = true;
      chatStreamRef.current?.scrollToIndex(activeSearchResult.messageIndex, false);

      let cancelled = false;
      let attempts = 0;
      const maxAttempts = 12;

      const tryReveal = () => {
        if (cancelled) {
          // Don't reset suppressStickyAutoScrollRef here — cleanup already handles it.
          // Resetting here would race with a newer effect instance that has already
          // set it back to true.
          return;
        }
        const root = messageAreaRef.current;
        if (!root) {
          return;
        }

        const byResult = root.querySelector(
          `[data-search-result-id="${activeSearchResult.resultId}"]`
        );
        const byBlock = root.querySelector(
          `[data-search-block-id="${activeSearchResult.blockId}"]`
        );
        const target = (byResult ?? byBlock) as HTMLElement | null;

        if (target) {
          target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
          suppressStickyAutoScrollRef.current = false;
          return;
        }

        if (attempts >= maxAttempts) {
          suppressStickyAutoScrollRef.current = false;
          return;
        }
        attempts += 1;
        setTimeout(() => {
          requestAnimationFrame(tryReveal);
        }, 50);
      };

      // Give the instant scroll + virtual-list render a short buffer before revealing.
      const timeoutId = window.setTimeout(() => {
        requestAnimationFrame(tryReveal);
      }, 100);

      return () => {
        cancelled = true;
        window.clearTimeout(timeoutId);
        suppressStickyAutoScrollRef.current = false;
      };
    }, [activeSearchResult, isSearchOpen]);

    useConversationSearchJump({
      sessionId: session.id,
      conversationView,
      chatStreamRef,
      messageAreaRef,
      suppressStickyAutoScrollRef,
    });

    // Pasting a transcript elsewhere loses the session it came from, so the export
    // header carries the repo and branch. Names only reach turn headings when the
    // conversation has more than one human in it; the builder makes that call.
    const conversationCopySource = useMemo(() => {
      const repo = (resolveProjectGitHubRepo(session.project) ?? session.repoFullName)?.trim();
      const branch = session.branchName?.trim();
      return [repo, branch].filter(Boolean).join(' \u00b7 ') || undefined;
    }, [session.branchName, session.project, session.repoFullName]);

    const conversationCopyParticipants = useMemo(() => {
      const names: Record<string, string> = {};
      for (const member of workspaceMembers) {
        names[member.userId] = member.name;
      }
      return names;
    }, [workspaceMembers]);

    const handleCopyConversationHistory = useCallback(
      async (throughMessageId?: string) => {
        if (!conversationView?.turnCount) {
          captureSessionEvent('session/history_copy_failed', {
            reason: 'empty_history',
            history_count: 0,
          });
          toast.error(
            t('sessions.copyConversationHistoryEmpty', 'No conversation history to copy')
          );
          return;
        }

        const turnCount = conversationView.turnCount;
        try {
          await runPlaintextCopy(async (assertCurrent, admitOutput) => {
            if (!runtime) throw new Error('Workspace runtime unavailable');
            const history = conversationCopyRange(
              await readConversationCopySource(runtime, session.id, conversationView),
              throughMessageId
            );
            assertCurrent();
            const last = history.at(-1);
            const { markdown, stats } = buildConversationMarkdown({
              workspaceId: workspaceId ?? undefined,
              history: history as Parameters<typeof buildConversationMarkdown>[0]['history'],
              title: session.title ?? undefined,
              source: conversationCopySource,
              participants: conversationCopyParticipants,
              // Header, not a trailing line: whoever reads this next has to know the
              // last turn is cut short before reading it. See the builder's option.
              incompleteFinalResponse:
                last?.role === 'assistant' && !last.finished
                  ? t(
                      'sessions.copyContextIncomplete',
                      'The last response was still generating when copied.'
                    )
                  : undefined,
            });
            await admitOutput();
            assertCurrent();
            await copyTextToClipboard(markdown);
            assertCurrent();
            captureSessionEvent('session/history_copy_succeeded', {
              history_count: turnCount,
              prompt_length: stats.chars,
              estimated_tokens: stats.estimatedTokens,
              over_budget: stats.overBudget,
              thinking_truncated: stats.thinkingTruncated,
              terminal_omitted: stats.terminalOutputOmitted,
              tool_calls_collapsed: stats.toolCallsCollapsed,
              tool_results_truncated: stats.toolResultsTruncated,
            });
            capturePostHogEvent(postHog, 'export/context_markdown_copied', {
              scope: throughMessageId ? 'through_message' : 'full',
              history_count: turnCount,
            });
            toast.success(describeCopiedConversation(stats, t));
          });
        } catch (error) {
          console.error('Failed to copy conversation history', error);
          captureSessionEvent('session/history_copy_failed', {
            reason: 'clipboard_error',
            history_count: turnCount,
            error_name: error instanceof Error ? error.name : typeof error,
            error_message: error instanceof Error ? error.message : String(error),
          });
          toast.error(
            t('sessions.copyConversationHistoryFailed', 'Failed to copy conversation history')
          );
        }
      },
      [
        copyTextToClipboard,
        captureSessionEvent,
        conversationCopyParticipants,
        conversationCopySource,
        workspaceId,
        session.title,
        conversationView,
        runtime,
        session.id,
        runPlaintextCopy,
        postHog,
        t,
      ]
    );

    // Inactive tabs and collapsed side chats stay mounted for fast switching, so
    // being mounted is not evidence the user saw this conversation: only a
    // visible surface inside an active foreground window that has received page
    // interaction may clear unread state.
    const {
      isWindowActive: isWindowReadActive,
      hasPageInteraction: hasWindowReadInteraction,
      engagementRevision: windowReadEngagementRevision,
      getLatestState: getLatestWindowReadEngagement,
    } = useWindowReadEngagement();
    const prevReadReceiptSnapshotRef = useRef<ReadReceiptSnapshot | null>(null);
    const manualUnreadAtMessageRef = useRef<number | null>(null);

    useEffect(() => {
      const surfaceVisible = isVisible && !preparingWindow;
      const lastMessageAt = getEffectiveSessionLastMessageAt({
        lastMessageAt: parseTimestamp(session.lastMessageAt),
        unreadMessageAt: parseTimestamp(session.unreadMessageAt),
        snoozedUntil: parseTimestamp(session.snoozedUntil),
      });
      const lastReadAt = parseTimestamp(session.lastReadAt);
      const snapshot: ReadReceiptSnapshot = {
        sessionId: session.id,
        isVisible: surfaceVisible,
        lastMessageAt,
        lastReadAt,
      };
      const manualUnreadAt = resolveManualUnreadLatch(
        prevReadReceiptSnapshotRef.current,
        snapshot,
        manualUnreadAtMessageRef.current
      );
      prevReadReceiptSnapshotRef.current = snapshot;
      manualUnreadAtMessageRef.current = manualUnreadAt;

      const manualUnreadLatched =
        manualUnreadAt !== null && lastMessageAt !== null && lastMessageAt <= manualUnreadAt;

      const liveEngagement = getLatestWindowReadEngagement();
      const readGate = {
        rendersConversation: !hideMessageArea,
        isVisible: surfaceVisible,
        isWindowActive: isWindowReadActive && liveEngagement.isWindowActive,
        hasPageInteraction: hasWindowReadInteraction && liveEngagement.hasPageInteraction,
      };
      const rootWokeAt =
        session.parentSessionId && workspaceSession
          ? expiredSnoozeTimestamp(parseTimestamp(workspaceSession.snoozedUntil), getServerNow())
          : null;
      const needsRead =
        !manualUnreadLatched &&
        (shouldMarkSessionRead({ ...readGate, lastMessageAt, lastReadAt }) ||
          (rootWokeAt !== null &&
            shouldMarkSessionRead({
              ...readGate,
              lastMessageAt: rootWokeAt,
              lastReadAt: parseTimestamp(workspaceSession?.lastReadAt),
            })));
      const needsFailureAck = shouldAcknowledgeSessionFailure({
        ...readGate,
        isTabClosed: session.isTabClosed,
        isArchived: session.isArchived,
        lastFailedUserMsgId: session.lastFailedUserMsgId,
        lastHandledUserMsgId: session.lastHandledUserMsgId,
        lastSeenFailedUserMsgId: session.lastSeenFailedUserMsgId,
      });
      if (needsRead) {
        void markSessionRead(session.id, lastMessageAt).catch((error: unknown) => {
          console.warn('Failed to mark session as read', error);
        });
      } else if (needsFailureAck && session.lastFailedUserMsgId) {
        void acknowledgeSessionFailure(session.id, session.lastFailedUserMsgId).catch(
          (error: unknown) => {
            console.warn('Failed to acknowledge session failure', error);
          }
        );
      }
    }, [
      acknowledgeSessionFailure,
      getLatestWindowReadEngagement,
      hasWindowReadInteraction,
      hideMessageArea,
      isVisible,
      isWindowReadActive,
      markSessionRead,
      preparingWindow,
      session.id,
      session.isArchived,
      session.isTabClosed,
      session.lastFailedUserMsgId,
      session.lastHandledUserMsgId,
      session.lastMessageAt,
      session.unreadMessageAt,
      session.lastReadAt,
      session.lastSeenFailedUserMsgId,
      session.parentSessionId,
      session.snoozedUntil,
      windowReadEngagementRevision,
      workspaceSession,
    ]);

    const isDispatching = inputActionState === 'dispatching';
    const isAgentBusy = isSessionPromptBusy({
      isDispatching,
      isSessionWorking,
      isGoalActive,
    });
    const peekSessionStore = useCallback(
      () => runtime?.peekSessionStore?.(session.id),
      [runtime, session.id]
    );
    useSessionDocStaleReport({
      sessionId: session.id,
      docReady: sessionDocReady && !hideMessageArea,
      syncEnabled: !hideMessageArea && syncEnabled,
      machineOnlineStatus: sessionMachineOnlineStatus,
      agentBusy: isAgentBusy,
      activeAssistantTurnId: activeAssistantTurnId ?? null,
      lastMessageAt: session.lastMessageAt,
      peekStore: peekSessionStore,
    });
    const canStopAgent = canStopAgentEnabled({
      activeAssistantTurnId: activeAssistantTurnId ?? null,
      isGoalActive,
      canPauseGoal,
    });
    const latestCompletedProposedPlan = useMemo(
      () => latestProposedPlanFromFacts(turnFacts.ordered),
      [turnFacts.ordered]
    );
    const isCodexPlanSession = session.agentType === 'codex';
    const isProposedPlanDecisionPending =
      latestCompletedProposedPlan !== null &&
      pendingProposedPlanDecisionKey === latestCompletedProposedPlan.key;
    const shouldShowProposedPlanDecisionPrompt = shouldShowCodexProposedPlanDecision({
      plan: latestCompletedProposedPlan,
      dismissed:
        latestCompletedProposedPlan !== null &&
        dismissedProposedPlanDecisionKeys.has(latestCompletedProposedPlan.key),
      pending: isProposedPlanDecisionPending,
      isCodexSession: isCodexPlanSession,
      isSessionIdle: session.status?.type === 'idle',
      isSessionActive,
      isAgentBusy,
    });
    const isProposedPlanDecisionReady =
      !isMachineRemoved && !isArchivedSession && !isExternalHistoryRefreshing;

    const sessionBranch = useMemo(
      () =>
        resolveBaseBranchPreference({
          preferredBranch: getProjectRefBranch(session.project),
          baseBranch: session.baseBranch,
        }),
      [session.baseBranch, session.project]
    );
    const sessionProject = useMemo<ProjectRef | undefined>(() => {
      const rawProject = session.project as
        | (
            | { kind: 'github'; repoFullName?: unknown; branch?: unknown }
            | {
                kind: 'local';
                localProjectId?: unknown;
                branch?: unknown;
                githubRepoFullName?: unknown;
                useWorktree?: unknown;
              }
          )
        | undefined;
      if (rawProject?.kind === 'github') {
        const projectRepoFullName =
          typeof rawProject.repoFullName === 'string'
            ? rawProject.repoFullName.trim()
            : (session.repoFullName?.trim() ?? '');
        if (!projectRepoFullName) {
          return undefined;
        }
        const branch =
          typeof rawProject.branch === 'string' && rawProject.branch.trim()
            ? rawProject.branch.trim()
            : sessionBranch;
        return { kind: 'github', repoFullName: projectRepoFullName, branch };
      }
      if (rawProject?.kind === 'local') {
        if (typeof rawProject.localProjectId !== 'string' || !rawProject.localProjectId.trim()) {
          return undefined;
        }
        const branch =
          typeof rawProject.branch === 'string' && rawProject.branch.trim()
            ? rawProject.branch.trim()
            : undefined;
        return {
          kind: 'local',
          localProjectId: rawProject.localProjectId as LocalProjectId,
          githubRepoFullName:
            typeof rawProject.githubRepoFullName === 'string' &&
            rawProject.githubRepoFullName.trim()
              ? rawProject.githubRepoFullName.trim()
              : (session.repoFullName?.trim() ?? undefined),
          ...(branch ? { branch } : {}),
          ...(typeof rawProject.useWorktree === 'boolean'
            ? { useWorktree: rawProject.useWorktree }
            : session.isWorktree
              ? { useWorktree: true }
              : {}),
        };
      }
      const fallbackRepo = session.repoFullName?.trim();
      if (!fallbackRepo) {
        return undefined;
      }
      return { kind: 'github', repoFullName: fallbackRepo, branch: sessionBranch };
    }, [session.isWorktree, session.project, session.repoFullName, sessionBranch]);
    const trackUserInterruptEnd = useCallback(() => {
      const loadedIndexRows: Array<
        Pick<SessionHistory, 'role' | 'startedAt' | 'timestamp' | 'endedAt' | 'permissionWaitMs'>
      > = [];
      if (conversationView) {
        for (let i = 0; i < conversationView.turnCount; i += 1) {
          const row = conversationView.index(i);
          if (row) loadedIndexRows.push(row);
        }
      }
      const timing = summarizeSessionEndTiming(loadedIndexRows);
      capturePostHogEvent(postHog, 'session/end_user_interrupt', {
        session_id: session.id,
        workspace_id: workspaceId ?? null,
        machine_id: session.machineId,
        agent_config_id: session.agentConfigId ?? null,
        cli_type: session.cliType,
        agent_type: session.agentType,
        project_kind: sessionProject?.kind ?? 'none',
        repo_full_name: resolveProjectGitHubRepo(sessionProject) ?? session.repoFullName ?? null,
        duration_ms: timing.duration_ms,
        turn_count: timing.turn_count,
        first_to_last_turn_ms: timing.first_to_last_turn_ms,
        permission_wait_ms: timing.permission_wait_ms,
      });
    }, [
      postHog,
      session.agentConfigId,
      session.cliType,
      session.agentType,
      session.id,
      session.machineId,
      session.repoFullName,
      conversationView,
      sessionProject,
      workspaceId,
    ]);
    const isFinalizing = isSessionFinalizing(liveSessionStatus);
    const pendingSenderUserId =
      (runtime?.contentMode === 'e2ee' ? runtime.accountId : null) ?? currentUser?.id ?? null;
    const pendingSender = useWorkspaceSenderProfile({
      userId: pendingSenderUserId,
      workspaceId,
    });
    const setDocMetaByRoomId = useSetAtom(setDocMetaByRoomIdAtom);
    const handleEditPendingSend = useCallback(
      async (send: PendingSessionSend): Promise<boolean> => {
        if (session.isArchived || !runtime?.pendingSends) return false;
        if (queuedMessageEdit.edit) {
          toast.info(
            t(
              'sessions.editPendingSendBlockedByQueueEdit',
              'Finish or cancel your current queued message edit first.'
            )
          );
          return false;
        }
        const restored = extractPendingSendComposerDraft(send, {
          restoreInlineAttachments: Boolean(getComposerInlineAttachmentsPolicy(workspaceId)),
        });
        const capacity = checkPendingSendRestoreCapacity(session.id, restored);
        if (!capacity.ok) {
          revokeRestoredDraftPreviews(restored);
          toast.error(
            capacity.reason === 'images'
              ? t('sessions.imageCountLimit', 'At most {{count}} images are allowed', {
                  count: SESSION_IMAGE_MAX_COUNT,
                })
              : t('sessions.fileCountLimit', 'At most {{count}} files are allowed', {
                  count: SESSION_FILE_MAX_COUNT,
                })
          );
          return false;
        }
        try {
          if (send.creation) {
            await prepareUserTurnWrite(runtime, send);
            setDocMetaByRoomId(getSessionRoomId(send.sessionId), send.creation);
          }
          await runtime.pendingSends.cancel(send.id);
        } catch (error) {
          revokeRestoredDraftPreviews(restored);
          throw error;
        }
        const applied = inputAreaRef.current
          ? inputAreaRef.current.restorePendingSendDraft(restored)
          : false;
        if (!applied) {
          restorePendingSendDraftToSessionCaches(session.id, restored);
        }
        return true;
      },
      [
        queuedMessageEdit.edit,
        runtime,
        session.id,
        session.isArchived,
        setDocMetaByRoomId,
        t,
        workspaceId,
      ]
    );
    const pendingMessages = useSessionPendingMessages({
      sessionId: session.id,
      history: conversationView,
      user: pendingSender,
      showSenderIdentity: isMultiMember,
      conversationFontSize,
      onNavigateSession,
      onEditPendingSend: session.isArchived ? undefined : handleEditPendingSend,
    });
    // Presence owns liveness; the same pending queue as the composer supplies
    // the kind of human input. Core metadata works for every ACP provider.
    const permissionSessionHistory = availableSessionTailHistory as unknown as Parameters<
      typeof FloatingPermissionRequest
    >[0]['sessionHistory'];
    const isAwaitingQuestion = hasPendingAskUserQuestion(
      liveSessionStatus ?? undefined,
      permissionSessionHistory
    );
    const agentActivityLabel = forkSurface.isWaitingForSend
      ? t('sessions.forkFinishing', 'Finishing fork…')
      : initStatusLabel && !isEmptyConversation
        ? initStatusLabel
        : isSessionActive
          ? isAwaitingQuestion
            ? t('sessions.statusIndicator.waitingForAnswer')
            : liveSessionStatus?.type === 'requestPermission'
              ? t('sessions.statusIndicator.requestPermission')
              : isFinalizing
                ? t('sessions.statusIndicator.finalizing')
                : runningActivity === 'imageGenerating'
                  ? t('sessions.statusIndicator.imageGenerating')
                  : // Reading, running and editing all read as "Working"; the
                    // collapsed tool groups above already say which.
                    runningActivity === 'exploring' || runningActivity === 'writing'
                    ? t('sessions.working', 'Working')
                    : t('sessions.statusIndicator.thinking')
          : hasPendingDispatch && statusStripState == null
            ? // Pre-start only while the turn can actually start: any
              // connection/machine problem (browser offline, machine removed or
              // offline) hands the story to the status chip instead.
              t('sessions.statusIndicator.pendingDispatch')
            : pendingMessages.isSending && statusStripState == null
              ? t('sessions.sendStatus.sendingWithoutSize')
              : null;
    const agentActivityTone =
      isSessionActive && (isAwaitingQuestion || liveSessionStatus?.type === 'requestPermission')
        ? 'warning'
        : 'primary';
    // Waiting on the user is not work in progress: that status does not shimmer.
    const agentActivityShimmer = agentActivityTone !== 'warning';
    // Presence, not the history's `finished` flag: a turn whose daemon died
    // before finalizing stays unfinished forever but is not running.
    const liveTurnActivity: LiveTurnActivity | null = isSessionActive
      ? isAwaitingQuestion || liveSessionStatus?.type === 'requestPermission'
        ? 'awaitingUser'
        : 'working'
      : null;
    const historyLive = useHistoryLiveWindow(
      resolveHistoryLiveSync(sessionDocSyncState, browserOnline),
      session.id
    );
    const presenceLastOutputAtServerMs = resolveSessionPresenceLastOutputAtMs(liveSessionPresence);
    const presenceLastOutputAt =
      presenceLastOutputAtServerMs !== null
        ? presenceLastOutputAtServerMs - getServerTimeOffset()
        : null;
    const streamSurfaceVisible = isVisible && !preparingWindow && !hideMessageArea;
    const [unreadEntryState, setUnreadEntryState] = useState<{
      sessionId: SessionId;
      wasVisible: boolean;
      token: number;
      active: boolean;
    }>(() => ({
      sessionId: session.id,
      wasVisible: streamSurfaceVisible,
      token: streamSurfaceVisible ? 1 : 0,
      active: streamSurfaceVisible && sessionHasUnreadMessages(session),
    }));
    if (
      unreadEntryState.sessionId !== session.id ||
      unreadEntryState.wasVisible !== streamSurfaceVisible
    ) {
      const becameVisible =
        streamSurfaceVisible &&
        (unreadEntryState.sessionId !== session.id || !unreadEntryState.wasVisible);
      setUnreadEntryState({
        sessionId: session.id,
        wasVisible: streamSurfaceVisible,
        token: becameVisible ? unreadEntryState.token + 1 : unreadEntryState.token,
        active: becameVisible
          ? sessionHasUnreadMessages(session)
          : unreadEntryState.sessionId === session.id
            ? unreadEntryState.active
            : false,
      });
    }
    const unreadEntry = useMemo<UnreadEntryAnchor | null>(
      () =>
        unreadEntryState.active && unreadEntryState.token > 0
          ? {
              token: unreadEntryState.token,
              active: true,
              synced: historyLive.sync === 'live',
            }
          : null,
      [historyLive.sync, unreadEntryState.active, unreadEntryState.token]
    );

    /**
     * A direct send holds its message at the top of the viewport while the
     * reply streams into the room below it. A guide (sent while the agent is
     * working) leaves the reader's position alone, as a queued message does.
     */
    const anchorChatToMessage = useCallback((messageId: string) => {
      chatStreamRef.current?.anchorMessage(messageId);
    }, []);

    const guideHistoryEntry = useCallback(
      async (userTurnId: string, expectedTurnId: string): Promise<boolean> => {
        return await requestSessionSteer(session.id, expectedTurnId, userTurnId, {
          machineId: session.machineId,
        });
      },
      [requestSessionSteer, session.id, session.machineId]
    );

    /** One Turn's frozen config, shared across direct dispatch, steer, and queue rows. */
    const buildTurnInputConfig = useCallback(
      (
        inputBlocks: SessionInputBlock[],
        options?: Pick<
          DispatchInputBlocksOptions,
          | 'modeIdOverride'
          | 'modelIdOverride'
          | 'configOptionValuesOverride'
          | 'agentConfigOverride'
          | 'agentRole'
          | 'mcpServerIds'
        >
      ) => {
        const turnModeId =
          options?.modeIdOverride !== undefined ? options.modeIdOverride : selectedModeId;
        const turnModelId =
          options?.modelIdOverride !== undefined ? options.modelIdOverride : selectedModelId;
        const turnConfigOptionValues = options?.configOptionValuesOverride ?? configOptionValues;
        const prompt = extractPromptPreviewFromInputBlocks(inputBlocks);
        const executionPrompt = appendGenuiStateNote(
          appendGenuiDiagnosticsNote(prompt, genuiDiagnostics.formatNote()),
          genuiStateTracker.formatNote()
        );
        const issuePRMentions = prompt
          ? extractIssuePRMentionsFromText(prompt, knownIssuePrItems, repoFullName)
          : undefined;
        const turnPlan = agentSwitch.prepareTurnSend(options?.agentConfigOverride);
        const mcpIds = [...(options?.mcpServerIds ?? mcpSelection.selectedIds)];
        const inputConfig = buildSessionTurnInputConfig({
          inputBlocks,
          prompt: executionPrompt,
          ...(turnPlan.fields.agentConfigId
            ? { agentConfigId: turnPlan.fields.agentConfigId }
            : {}),
          cliType: turnPlan.fields.cliType,
          agentType: turnPlan.fields.agentType,
          modeId: turnModeId,
          modelId: turnModelId,
          configOptionValues: turnConfigOptionValues,
          issuePRMentions,
          mcpServerIds: mcpIds,
          agentRoleId:
            options?.agentRole?.agentRoleId ?? (options?.agentRole === null ? null : undefined),
          agentRoleRevision: options?.agentRole?.agentRoleRevision,
          memory:
            options?.agentRole === undefined
              ? sessionConversationConfig.memory
              : options.agentRole?.memory,
          agentRoleSnapshot: options?.agentRole?.agentRoleSnapshot,
          resume: turnPlan.fields.resume,
        });
        const runConfigOnAccepted =
          turnPlan.kind === 'composer-turn' ? captureRunConfigForSend(inputConfig) : undefined;
        const onAccepted = () => {
          if (turnPlan.kind === 'composer-turn') {
            runConfigOnAccepted?.();
            turnPlan.onAccepted();
          }
          genuiDiagnostics.clear();
          genuiStateTracker.markSent();
        };
        const queuedInputConfig: MessageQueueItemInput['acpSessionConfig'] = {
          prompt: inputConfig.prompt,
          inputBlocks,
          ...(inputConfig.agentConfigId ? { agentConfigId: inputConfig.agentConfigId } : {}),
          cliType: inputConfig.cliType,
          agentType: inputConfig.agentType,
          modeId: inputConfig.modeId ?? undefined,
          modelId: inputConfig.modelId ?? undefined,
          configOptionValues: inputConfig.configOptionValues ?? undefined,
          issuePRMentions: inputConfig.issuePRMentions ?? undefined,
          mcpServerIds: mcpIds,
          agentRoleId: inputConfig.agentRoleId,
          agentRoleRevision: inputConfig.agentRoleRevision,
          memory: inputConfig.memory,
          agentRoleSnapshot: inputConfig.agentRoleSnapshot,
          resume: inputConfig.resume ?? undefined,
          chainDepth: 0,
        };
        return { inputConfig, queuedInputConfig, onAccepted };
      },
      [
        agentSwitch.prepareTurnSend,
        captureRunConfigForSend,
        configOptionValues,
        genuiDiagnostics,
        genuiStateTracker,
        knownIssuePrItems,
        mcpSelection.selectedIds,
        repoFullName,
        selectedModeId,
        selectedModelId,
        sessionConversationConfig.memory,
      ]
    );

    const enqueueInputBlocks = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        options: {
          delivery: HistorySendDelivery;
          userTurnId?: string;
          attachments?: SessionAttachmentDraft[];
          modeIdOverride?: string | null;
          modelIdOverride?: string | null;
          configOptionValuesOverride?: Record<string, AcpConfigOptionValue>;
          agentConfigOverride?: SessionTurnAgentOverride;
          agentRole?: SessionTurnAgentRoleSelection;
          mcpServerIds?: readonly McpServerId[];
        }
      ): Promise<boolean> => {
        try {
          const { delivery } = options;
          const { inputConfig, onAccepted } = buildTurnInputConfig(inputBlocks, options);
          const derivedUserId =
            (runtime?.contentMode === 'e2ee' ? runtime.accountId : null) ??
            currentUser?.id ??
            session.userId;

          const pendingHistoryEntry = buildDraftUserHistoryEntry(
            {
              userId: derivedUserId,
              userName: ownDisplayName(currentUser, derivedUserId),
              inputBlocks,
              timestamp: new Date().toISOString(),
              inputConfig,
              status: delivery.kind === 'guide' ? 'pending_apply' : 'pending',
            },
            options.attachments
          );
          if (!pendingHistoryEntry) {
            return false;
          }
          if (!guardNewBillableTurn()) {
            return false;
          }
          const { entry: historyEntry, accepted } = await addSessionHistory(
            { ...pendingHistoryEntry, id: options.userTurnId },
            {
              delivery,
              attachments: options.attachments,
              onAccepted,
            }
          );
          const userTurnId = historyEntry.id;
          touchSessionActivity(session.id).catch((err: unknown) => {
            console.warn('Failed to update session lastMessageAt/lastReadAt', err);
          });

          // Track CRDT sync to server for this message
          trackMessageSend(userTurnId);

          if (delivery.kind === 'dispatch') {
            if (delivery.interruptTurnId && accepted !== 'pending') {
              setInputActionState('ready');
              pendingUserInterruptRef.current = true;
              try {
                await requestSessionCancel(session.id, delivery.interruptTurnId, {
                  interrupt: true,
                });
                captureSessionEvent('session/message_interrupt_and_queue_requested', {
                  active_assistant_turn_id: delivery.interruptTurnId,
                  user_turn_id: userTurnId,
                });
              } catch (error) {
                console.error('Failed to interrupt active turn for follow-up', error);
                pendingUserInterruptRef.current = false;
                captureSessionEvent('session/message_interrupt_and_queue_failed', {
                  active_assistant_turn_id: delivery.interruptTurnId,
                  user_turn_id: userTurnId,
                  error_name: error instanceof Error ? error.name : typeof error,
                  error_message: getErrorMessage(error),
                });
                toast.error(t('sessions.interruptFailed', 'Failed to interrupt current task'), {
                  description: getErrorMessage(error),
                });
              }
            }
            void requestSessionDispatch(session.id, userTurnId, {
              inputConfig,
              machineId: session.machineId,
            }).catch((err: unknown) => {
              console.error('Failed to request session dispatch', err);
              captureSessionEvent('session/message_dispatch_failed', {
                route: 'direct_dispatch',
                error_name: err instanceof Error ? err.name : typeof err,
                error_message: getErrorMessage(err),
              });
              // A failed dispatch must unblock resend right away; otherwise the
              // composer stays locked until DISPATCHING_TIMEOUT_MS expires.
              directDispatchInFlightRef.current = false;
              setInputActionState('ready');
              const sendErrorKey = e2eeSendErrorKey(err);
              toast.error(t('sessions.sendError'), {
                description: sendErrorKey ? t(sendErrorKey) : getErrorMessage(err),
              });
            });
          } else if (delivery.kind === 'guide') {
            void guideHistoryEntry(userTurnId, delivery.expectedTurnId)
              .then((applied) => {
                captureSessionEvent('session/message_guide_result', {
                  user_turn_id: userTurnId,
                  applied,
                });
              })
              .catch((error: unknown) => {
                console.error('Failed to apply guide message', error);
                const sendErrorKey = e2eeSendErrorKey(error);
                toast.error(t('sessions.sendError'), {
                  description: sendErrorKey ? t(sendErrorKey) : getErrorMessage(error),
                });
              });
          }

          if (delivery.kind !== 'guide') anchorChatToMessage(userTurnId);
          return true;
        } catch (err) {
          console.error('Failed to queue session message', err);
          captureSessionEvent('session/message_enqueue_failed', {
            route: 'direct_dispatch',
            error_name: err instanceof Error ? err.name : typeof err,
            error_message: getErrorMessage(err),
          });
          const sendErrorKey = e2eeSendErrorKey(err);
          toast.error(t('sessions.sendError'), {
            description: sendErrorKey ? t(sendErrorKey) : getErrorMessage(err),
          });
          return false;
        }
      },
      [
        runtime?.accountId,
        runtime?.contentMode,
        addSessionHistory,
        anchorChatToMessage,
        buildTurnInputConfig,
        captureSessionEvent,
        currentUser,
        guardNewBillableTurn,
        guideHistoryEntry,
        requestSessionCancel,
        requestSessionDispatch,
        session.id,
        session.machineId,
        session.userId,
        touchSessionActivity,
        trackMessageSend,
        t,
      ]
    );

    const queueInputBlocks = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        options?: Pick<
          DispatchInputBlocksOptions,
          | 'modeIdOverride'
          | 'modelIdOverride'
          | 'configOptionValuesOverride'
          | 'agentConfigOverride'
          | 'agentRole'
          | 'attachments'
          | 'mcpServerIds'
        >
      ): Promise<boolean> => {
        try {
          if (!guardNewBillableTurn()) {
            return false;
          }
          const { queuedInputConfig, onAccepted } = buildTurnInputConfig(inputBlocks, options);
          const derivedUserId =
            (runtime?.contentMode === 'e2ee' ? runtime.accountId : null) ??
            currentUser?.id ??
            session.userId;
          const userTurnId = uuidv4();
          await pushMessageQueue(
            {
              task: queueTask(inputBlocks, options?.attachments),
              project: sessionProject,
              userId: derivedUserId,
              userName: ownDisplayName(currentUser, derivedUserId),
              userTurnId,
              acpSessionConfig: queuedInputConfig,
              attachments: options?.attachments,
            },
            { onAccepted }
          );
          return true;
        } catch (err) {
          console.error('Failed to queue session message', err);
          captureSessionEvent('session/message_enqueue_failed', {
            route: 'queue',
            error_name: err instanceof Error ? err.name : typeof err,
            error_message: getErrorMessage(err),
          });
          toast.error(t('sessions.queueError', 'Failed to queue message'), {
            description: getErrorMessage(err),
          });
          return false;
        }
      },
      [
        runtime?.accountId,
        runtime?.contentMode,
        buildTurnInputConfig,
        captureSessionEvent,
        currentUser,
        guardNewBillableTurn,
        pushMessageQueue,
        session.userId,
        sessionProject,
        t,
      ]
    );

    const dispatchInputBlocksUnchecked = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        options?: DispatchInputBlocksOptions
      ): Promise<boolean> => {
        const normalized = normalizeSessionInputBlocks(inputBlocks, '');
        if (normalized.length === 0 && !options?.attachments?.length) {
          return false;
        }
        if (!sessionDocReady) {
          return false;
        }

        const turnModeId =
          options?.modeIdOverride !== undefined ? options.modeIdOverride : selectedModeId;
        const turnModelId =
          options?.modelIdOverride !== undefined ? options.modelIdOverride : selectedModelId;
        const turnConfigOptionValues = options?.configOptionValuesOverride ?? configOptionValues;
        const forceDirect = options?.forceDirect === true;
        const submitRoute = resolveSessionMessageSubmitRoute({
          forceDirect,
          forceQueue: options?.forceQueue === true,
          invertBehavior: options?.invertSubmitBehavior === true,
          isPromptBusy: isAgentBusy,
          hasUnfinishedAssistantTurn: activeAssistantTurnId != null,
          queuedMessageBehavior,
          // Dispatch optimism can require queuing, but cannot identify a live target.
          nativeSteerSupport: isSessionActive ? nativeSteerSupport : 'unknown',
          steerForceInterrupt,
        });
        const startedAtMs = getPerformanceNowMs();
        const inputSummary = summarizeInputBlocksForAnalytics(normalized);
        if (isArchivedSession) {
          captureSessionEvent('session/input_blocked', {
            reason: 'session_archived',
            entrypoint: 'session_chat',
            has_pending_images: inputSummary.has_images,
          });
          return false;
        }
        if (isExternalHistoryRefreshing) {
          captureSessionEvent('session/input_blocked', {
            reason: 'external_history_syncing',
            entrypoint: 'session_chat',
            has_pending_images: inputSummary.has_images,
          });
          return false;
        }
        captureSessionEvent('session/message_submit_requested', {
          ...inputSummary,
          force_queue: Boolean(options?.forceQueue),
          force_direct: forceDirect,
          invert_behavior: Boolean(options?.invertSubmitBehavior),
          submit_route: submitRoute.type,
          is_agent_busy: isAgentBusy,
          mode_id: turnModeId ?? null,
          model_id: turnModelId ?? null,
          config_option_count: Object.keys(turnConfigOptionValues).length,
        });
        const userTurnId =
          submitRoute.type === 'direct_dispatch' || submitRoute.type === 'interrupt_and_queue'
            ? uuidv4()
            : undefined;
        void ensureCloudMachineAwake(session.machineId, {
          reason: 'send',
          telemetryTurn: userTurnId ? { sessionId: session.id, userTurnId } : undefined,
        });
        const sharedTurnOptions = {
          userTurnId,
          modeIdOverride: turnModeId,
          modelIdOverride: turnModelId,
          configOptionValuesOverride: turnConfigOptionValues,
          agentConfigOverride: options?.agentConfigOverride,
          agentRole: options?.agentRole,
          attachments: options?.attachments,
          mcpServerIds: options?.mcpServerIds,
        };
        if (submitRoute.type === 'queue') {
          const accepted = await queueInputBlocks(normalized, sharedTurnOptions);
          captureSessionEvent(
            accepted ? 'session/message_queued' : 'session/message_submit_failed',
            {
              ...inputSummary,
              submit_route: 'queue',
              duration_ms: getDurationSinceMs(startedAtMs),
              queue_reason: submitRoute.reason,
            }
          );
          return accepted;
        }

        if (submitRoute.type === 'interrupt_and_queue' && activeAssistantTurnId) {
          const accepted = await enqueueInputBlocks(normalized, {
            delivery: { kind: 'dispatch', interruptTurnId: activeAssistantTurnId },
            ...sharedTurnOptions,
          });
          captureSessionEvent(
            accepted
              ? 'session/message_interrupt_and_queue_dispatched'
              : 'session/message_submit_failed',
            {
              ...inputSummary,
              submit_route: 'interrupt_and_queue',
              active_assistant_turn_id: activeAssistantTurnId,
              duration_ms: getDurationSinceMs(startedAtMs),
            }
          );
          return accepted;
        }

        if (submitRoute.type === 'guide' && activeAssistantTurnId) {
          const accepted = await enqueueInputBlocks(normalized, {
            delivery: { kind: 'guide', expectedTurnId: activeAssistantTurnId },
            ...sharedTurnOptions,
          });
          captureSessionEvent(
            accepted ? 'session/message_guide_requested' : 'session/message_submit_failed',
            {
              ...inputSummary,
              submit_route: 'guide',
              duration_ms: getDurationSinceMs(startedAtMs),
            }
          );
          return accepted;
        }

        if (directDispatchInFlightRef.current) {
          captureSessionEvent('session/input_blocked', {
            reason: 'direct_dispatch_in_flight',
            entrypoint: 'session_chat',
            has_pending_images: inputSummary.has_images,
          });
          return false;
        }

        directDispatchInFlightRef.current = true;
        setInputActionState('dispatching');

        const accepted = await enqueueInputBlocks(normalized, {
          delivery: { kind: 'dispatch' },
          ...sharedTurnOptions,
        });
        // A held send (attachments still preparing) dispatches itself later;
        // the composer is free again now.
        if (accepted && runtime?.pendingSends?.hasSession(session.id)) {
          directDispatchInFlightRef.current = false;
          setInputActionState('ready');
        }
        if (!accepted) {
          captureSessionEvent('session/message_submit_failed', {
            ...inputSummary,
            submit_route: 'direct_dispatch',
            duration_ms: getDurationSinceMs(startedAtMs),
          });
          directDispatchInFlightRef.current = false;
          setInputActionState('ready');
        }
        return accepted;
      },
      [
        runtime?.pendingSends,
        session.id,
        session.machineId,
        captureSessionEvent,
        configOptionValues,
        activeAssistantTurnId,
        enqueueInputBlocks,
        ensureCloudMachineAwake,
        isExternalHistoryRefreshing,
        isArchivedSession,
        isAgentBusy,
        queueInputBlocks,
        queuedMessageBehavior,
        nativeSteerSupport,
        isSessionActive,
        sessionDocReady,
        selectedModeId,
        selectedModelId,
        steerForceInterrupt,
        t,
      ]
    );

    const dispatchInputBlocksCore = useCallback(
      async function dispatchWithMcpGuard(
        inputBlocks: SessionInputBlock[],
        options?: DispatchInputBlocksOptions
      ): Promise<boolean> {
        const accepted = await sendWithMcpSelection(
          session.id,
          options,
          (ids) => dispatchInputBlocksUnchecked(inputBlocks, { ...options, mcpServerIds: ids }),
          (failed) =>
            reportMcpDefaultsBlocked(
              t,
              failed,
              retryMcpDefaults,
              () => {
                void dispatchWithMcpGuard(inputBlocks, {
                  ...options,
                  mcpServerIds: [],
                  skipMcpOnce: true,
                });
              },
              session.id,
              recoveryGeneration
            )
        );
        if (accepted) toast.dismiss(`mcp-defaults:${session.id}`);
        return accepted;
      },
      [
        dispatchInputBlocksUnchecked,
        recoveryGeneration,
        retryMcpDefaults,
        sendWithMcpSelection,
        session.id,
        t,
      ]
    );
    const dispatchInputBlocksCoreRef = useRef(dispatchInputBlocksCore);
    dispatchInputBlocksCoreRef.current = dispatchInputBlocksCore;

    const dispatchInputBlocks = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        options?: DispatchInputBlocksOptions
      ): Promise<boolean> => {
        if (optimisticFork) {
          const ready = await forkSurface.gateSend();
          if (!ready) return false;
          return await dispatchInputBlocksCoreRef.current(inputBlocks, options);
        }
        return await dispatchInputBlocksCore(inputBlocks, options);
      },
      [dispatchInputBlocksCore, forkSurface.gateSend, optimisticFork]
    );

    useEffect(() => () => toast.dismiss(`mcp-defaults:${session.id}`), [session.id]);

    const dispatchPrompt = useCallback(
      async (prompt: string, options?: DispatchInputBlocksOptions): Promise<boolean> => {
        const inputArea = inputAreaRef.current;
        const hasRunConfigOverride =
          options?.modeIdOverride !== undefined ||
          options?.modelIdOverride !== undefined ||
          options?.configOptionValuesOverride !== undefined;
        const agentRole = resolveProgrammaticTurnAgentRole({
          requested: options?.agentRole,
          composer: options?.agentConfigOverride
            ? undefined
            : inputArea
              ? inputArea.getAgentRoleSelection(options)
              : hasRunConfigOverride
                ? null
                : undefined,
          durableRoleId: sessionConversationConfig.agentRoleId,
          durableRoleRevision: sessionConversationConfig.agentRoleRevision,
          durableMemory: sessionConversationConfig.memory,
        });
        return await dispatchInputBlocks(
          [{ type: 'text', text: prompt }],
          agentRole === undefined ? options : { ...options, agentRole }
        );
      },
      [
        dispatchInputBlocks,
        sessionConversationConfig.agentRoleId,
        sessionConversationConfig.agentRoleRevision,
        sessionConversationConfig.memory,
      ]
    );

    const saveQueuedMessageEdit = queuedMessageEdit.save;
    const handleSendMessage = useCallback(
      async (
        inputBlocks: SessionInputBlock[],
        agentRole?: SessionTurnAgentRoleSelection,
        options?: Omit<DispatchInputBlocksOptions, 'agentRole'>
      ): Promise<boolean> => {
        const editing = queuedEdit;
        if (editing) {
          // Saving an edit replaces its row; it never dispatches, queues or steers.
          const frozen = editing.original.acpSessionConfig;
          const runConfig = {
            modeId: queuedEditResolved.selectedModeId,
            modelId: queuedEditResolved.selectedModelId,
            configOptionValues: queuedEditResolved.configOptionValues,
            agentRoleId:
              agentRole === undefined
                ? queuedRunConfigOf(editing.original).agentRoleId
                : (agentRole?.agentRoleId ?? null),
          };
          return await saveQueuedMessageEdit({
            composerBlocks: normalizeSessionInputBlocks(inputBlocks, ''),
            attachments: options?.attachments ?? [],
            runConfig,
            buildConfig: (blocks) => {
              const { queuedInputConfig } = buildTurnInputConfig(blocks, {
                modeIdOverride: runConfig.modeId,
                modelIdOverride: runConfig.modelId,
                configOptionValuesOverride: runConfig.configOptionValues,
                agentRole,
                // MCP selection is not part of the edit: the row keeps its own.
                mcpServerIds: (frozen?.mcpServerIds as McpServerId[] | undefined) ?? [],
                agentConfigOverride: {
                  agentConfigId: frozen?.agentConfigId,
                  cliType: frozen?.cliType ?? session.cliType,
                  agentType: frozen?.agentType ?? session.agentType,
                  resume: frozen?.resume as ACPSessionId | undefined,
                },
              });
              return {
                ...queuedInputConfig,
                chainDepth: frozen?.chainDepth ?? 0,
                ...(frozen?.resume ? { resume: frozen.resume } : {}),
              } as NonNullable<MessageQueueItem['acpSessionConfig']>;
            },
          });
        }
        return await dispatchInputBlocks(inputBlocks, { ...options, agentRole });
      },
      [
        buildTurnInputConfig,
        dispatchInputBlocks,
        queuedEdit,
        queuedEditResolved.configOptionValues,
        queuedEditResolved.selectedModeId,
        queuedEditResolved.selectedModelId,
        saveQueuedMessageEdit,
        session.agentType,
        session.cliType,
      ]
    );

    /**
     * The `lody.*` manifest surfaces expose to genui programs. Every member is
     * fire-and-forget (the confined evaluator is synchronous) and gated by
     * `GenuiSurface` to run only inside user-triggered event handlers.
     */
    const genuiCapabilities = useMemo<Record<string, unknown>>(
      () =>
        ({
          ...createGenuiCapabilities({
            workspaceId,
            currentUserId: currentUser?.id ?? session.userId,
            sendPrompt: (prompt) => {
              void dispatchPrompt(prompt).catch((error: unknown) => {
                console.warn('genui lody.sendPrompt failed', { sessionId: session.id, error });
              });
            },
            fillPrompt: isArchivedSession
              ? undefined
              : (text) => {
                  inputAreaRef.current?.setInputText(text);
                  inputAreaRef.current?.focusInput();
                },
            copyText: copyTextToClipboard,
            openFile: onFilePathClick ? (filePath) => onFilePathClick(filePath) : undefined,
            openSession: onNavigateSession
              ? (target) => {
                  if (target.workspaceId && target.workspaceId !== workspaceId) {
                    openSessionDeepLink(target);
                    return;
                  }
                  onNavigateSession(target);
                }
              : undefined,
            openToday: onNavigateSession ? openTodayDeepLink : undefined,
            showToast: (message, tone) => {
              if (tone === 'success') toast.success(message);
              else if (tone === 'warning') toast.warning(message);
              else if (tone === 'danger') toast.error(message);
              else toast.info(message);
            },
            copiedLabel: t('common.copied', 'Copied'),
            copyFailedLabel: t('sessions.copyFailed', 'Unable to copy'),
            downloadTooLargeLabel: t(
              'sessions.genui.downloadTooLarge',
              'Download content exceeds size limit'
            ),
          }),
        }) satisfies Record<string, unknown>,
      [
        copyTextToClipboard,
        currentUser?.id,
        dispatchPrompt,
        isArchivedSession,
        onFilePathClick,
        onNavigateSession,
        session.id,
        session.userId,
        t,
        workspaceId,
      ]
    );

    const capacityRetry = useCapacityAutoRetry({
      sessionId: session.id,
      history: sessionHistory,
      hostRecoveryEnabled:
        isLocalSession && continuation.supported && continuation.recoveryEnabled !== false,
      canRetry:
        !continuation.recoveryEnabled &&
        sessionDocReady &&
        !isAgentBusy &&
        !isMachineRemoved &&
        !isArchivedSession &&
        !isExternalHistoryRefreshing,
      onRetry: async () =>
        await dispatchPrompt(
          t('sessions.capacityRetry.continuationPrompt', CAPACITY_RETRY_CONTINUATION_PROMPT),
          resolveCapacityRetryRunConfig({
            session,
            history: sessionHistory,
          })
        ),
      onRetryAttempt: ({ trigger, attempt }) =>
        captureSessionEvent('session/agent_busy_retry', { trigger, attempt }),
      onAutoRetryCancelled: ({ pendingAttempt }) =>
        captureSessionEvent('session/agent_busy_retry_cancelled', {
          pending_attempt: pendingAttempt,
        }),
    });

    // Resend a user turn the missing-history recovery negatively acknowledged:
    // the row's "Not delivered" label opens a confirmation dialog that calls
    // this with the turn's exact content. It rides the ordinary send path as a
    // NEW message — the old turn is never revived.
    const handleResendUndelivered = useCallback(
      async (userTurnId: string, inputBlocks: SessionInputBlock[]): Promise<boolean> => {
        // This is a new Turn with the old content, not a replay of the old run:
        // freeze the currently committed composer Role beside the current run
        // config. Copying only the original Role would pair it with unrelated
        // current mode/model values.
        const currentAgentRole = resolveProgrammaticTurnAgentRole({
          composer: inputAreaRef.current?.getAgentRoleSelection(),
          durableRoleId: sessionConversationConfig.agentRoleId,
          durableRoleRevision: sessionConversationConfig.agentRoleRevision,
          durableMemory: sessionConversationConfig.memory,
        });
        const accepted = await handleSendMessage(inputBlocks, currentAgentRole);
        if (accepted) {
          // The marker stays as a tombstone; terminalize the abandoned entry.
          try {
            await updateHistoryEntry(userTurnId, (entry) =>
              entry.status === 'delivery_unknown'
                ? entry
                : {
                    ...entry,
                    status: 'canceled',
                    read: true,
                  }
            );
          } catch (error) {
            console.warn('Failed to supersede the undelivered user turn', {
              userTurnId,
              error,
            });
          }
        }
        return accepted;
      },
      [
        handleSendMessage,
        sessionConversationConfig.agentRoleId,
        sessionConversationConfig.agentRoleRevision,
        sessionConversationConfig.memory,
        updateHistoryEntry,
      ]
    );

    const handleContinueDiscussingProposedPlan = useCallback(() => {
      if (!latestCompletedProposedPlan) {
        return;
      }
      setDismissedProposedPlanDecisionKeys((prev) => {
        const next = new Set(prev);
        next.add(latestCompletedProposedPlan.key);
        return next;
      });
    }, [latestCompletedProposedPlan]);

    const handleExecuteProposedPlan = useCallback(async () => {
      if (!latestCompletedProposedPlan || pendingProposedPlanDecisionKeyRef.current) {
        return;
      }

      const decisionKey = latestCompletedProposedPlan.key;
      pendingProposedPlanDecisionKeyRef.current = decisionKey;
      setPendingProposedPlanDecisionKey(decisionKey);

      const accepted = await dispatchPrompt(
        t('sessions.proposedPlanDecision.executePrompt', 'Implement the plan'),
        {
          ...executionTurnConfigOverrides,
          forceDirect: true,
        }
      );

      if (accepted) {
        setDismissedProposedPlanDecisionKeys((prev) => {
          const next = new Set(prev);
          next.add(decisionKey);
          return next;
        });
      } else {
        toast.error(t('sessions.proposedPlanDecision.executeError', 'Failed to execute plan'));
      }

      pendingProposedPlanDecisionKeyRef.current = null;
      setPendingProposedPlanDecisionKey(null);
    }, [dispatchPrompt, executionTurnConfigOverrides, latestCompletedProposedPlan, t]);

    const handleGoalCommand = useCallback(
      async (
        command: GoalCommand,
        goal: Extract<MessageContent, { type: 'goal' }> | null = latestGoal,
        options?: { showPending?: boolean }
      ): Promise<boolean> => {
        if (!goalCommands.includes(command)) {
          captureSessionEvent('session/goal_command_failed', {
            command,
            goal_thread_id: goal?.threadId ?? null,
            error_name: 'UnsupportedGoalCommand',
            error_message: 'Goal command is unavailable for this agent transport',
          });
          toast.error(t('sessions.goal.commandError', 'Failed to send goal command'));
          return false;
        }

        if (!goal) {
          toast.error(t('sessions.goal.commandError', 'Failed to send goal command'));
          return false;
        }

        if (options?.showPending !== false) {
          setPendingGoalCommand({ threadId: goal.threadId, command });
        }

        try {
          const response = await requestSessionGoal(session.id, command, {
            userId:
              (runtime?.contentMode === 'e2ee' ? runtime.accountId : null) ??
              currentUser?.id ??
              session.userId,
            machineId: session.machineId,
          });
          if (!response?.accepted) {
            throw new Error(
              response?.error ?? `Goal command was ${response?.disposition ?? 'not delivered'}`
            );
          }
          captureSessionEvent('session/goal_command_dispatched', {
            command,
            goal_thread_id: goal.threadId,
            disposition: response.disposition,
          });
          return true;
        } catch (error) {
          if (options?.showPending !== false) {
            setPendingGoalCommand((current) =>
              current?.threadId === goal.threadId && current.command === command ? null : current
            );
          }
          captureSessionEvent('session/goal_command_failed', {
            command,
            goal_thread_id: goal.threadId,
            error_name: error instanceof Error ? error.name : typeof error,
            error_message: getErrorMessage(error),
          });
          toast.error(t('sessions.goal.commandError', 'Failed to send goal command'), {
            description: getErrorMessage(error),
          });
          return false;
        }
      },
      [
        runtime?.accountId,
        runtime?.contentMode,
        captureSessionEvent,
        currentUser?.id,
        goalCommands,
        latestGoal,
        requestSessionGoal,
        session.id,
        session.machineId,
        session.userId,
        t,
      ]
    );

    const handleGoalCardCommand = useCallback(
      (command: GoalCommand, goal: Extract<MessageContent, { type: 'goal' }>) => {
        if (command === 'resume' || command === 'clear') {
          captureSessionEvent(
            command === 'resume' ? 'session/goal_resume_requested' : 'session/goal_clear_requested',
            { goal_thread_id: goal.threadId, cancel_turn_id: null }
          );
        }
        void handleGoalCommand(command, goal);
      },
      [captureSessionEvent, handleGoalCommand]
    );

    const handleDismissGoalBanner = useCallback(
      (goal: Extract<MessageContent, { type: 'goal' }>) => {
        if (!runtime) return;
        if (session.dismissedGoalThreadId === goal.threadId) return;
        void updateSessionMetadata(session.id, {
          dismissedGoalThreadId: goal.threadId,
        } as Partial<SessionMeta>).catch((error: unknown) =>
          toast.error(error instanceof Error ? error.message : String(error))
        );
        captureSessionEvent('session/goal_banner_dismissed', {
          goal_thread_id: goal.threadId,
          goal_status: goal.status,
        });
      },
      [
        captureSessionEvent,
        runtime,
        session.id,
        session.dismissedGoalThreadId,
        updateSessionMetadata,
      ]
    );

    const handleChildEmptyStateSuggest = useCallback((text: string) => {
      inputAreaRef.current?.setInputText(text);
    }, []);
    // A first message still uploading is the conversation's only content: it
    // takes the top of the empty stream (where its committed turn will land)
    // instead of a loading skeleton with the pending row pinned under it.
    const hasUnsentNewConversation = useAtomValue(
      sessionUnsentNewConversationAtomFamily(session.id)
    );
    const unsentFirstMessage =
      hasUnsentNewConversation &&
      sessionHistoryLength === 0 &&
      pendingMessages.localUserMessages.length === 0;
    const chatStreamEmptyState = useMemo(
      () =>
        unsentFirstMessage ? (
          pendingMessages.trailingContent
        ) : contentSyncState === 'cold' ? (
          <ConversationSkeleton />
        ) : isChildSession ? (
          <ChildTabEmptyState onSuggest={handleChildEmptyStateSuggest} />
        ) : (
          EMPTY_CHAT_STREAM_EMPTY_STATE
        ),
      [
        contentSyncState,
        handleChildEmptyStateSuggest,
        isChildSession,
        pendingMessages.trailingContent,
        unsentFirstMessage,
      ]
    );
    const handlePinMessage = useCallback(
      (historyId: string | null) => {
        if (!runtime) {
          captureSessionEvent('session/message_pin_failed', {
            reason: 'missing_runtime',
            action: historyId ? 'pin' : 'unpin',
          });
          return;
        }
        const historyIndex =
          historyId && conversationView ? conversationView.indexOf(historyId) : -1;
        // Use empty string as "cleared" — undefined is skipped by upsertDocMeta merge
        void updateSessionMetadata(session.id, {
          pinnedHistoryId: historyId ?? '',
        } as Partial<SessionMeta>).catch((error: unknown) =>
          toast.error(error instanceof Error ? error.message : String(error))
        );
        captureSessionEvent(historyId ? 'session/message_pinned' : 'session/message_unpinned', {
          history_id: historyId ?? null,
          history_index: historyIndex >= 0 ? historyIndex : null,
          previous_pinned_history_id: session.pinnedHistoryId || null,
        });
      },
      [
        captureSessionEvent,
        conversationView,
        runtime,
        session.id,
        session.pinnedHistoryId,
        updateSessionMetadata,
      ]
    );

    const pinnedHistoryId = session.pinnedHistoryId || null;

    const handleUnpin = useCallback(() => {
      handlePinMessage(null);
    }, [handlePinMessage]);

    // The pin context wraps the whole conversation; keep its handler stable.
    const pinMessage = useStableCallback(handlePinMessage);
    const pinContextValue = useMemo<SessionPinContextValue>(
      () => ({
        pinnedHistoryId,
        onPin: pinMessage,
      }),
      [pinnedHistoryId, pinMessage]
    );

    // The pinned turn is hydrated on demand through the view; nothing else
    // needs the whole history for the pin banner.
    const pinnedTurn = useTurn(conversationView, pinnedHistoryId);
    const pinnedMessage = useMemo<SessionHistoryParsed | null>(() => {
      if (!pinnedTurn) return null;
      const rawItems: unknown = pinnedTurn.items;
      return {
        ...pinnedTurn,
        items: Array.isArray(rawItems) ? rawItems : [],
        read: pinnedTurn.read ?? false,
      } as SessionHistoryParsed;
    }, [pinnedTurn]);

    const handleScrollToMessage = useCallback(
      (historyId: string) => {
        const index = conversationView?.indexOf(historyId) ?? -1;
        if (index >= 0) {
          chatStreamRef.current?.scrollToIndex(index);
        }
      },
      [conversationView]
    );

    // The origin line tells the user, reading back, that this message came from
    // the button rather than from something they typed.
    // A Project group conversation publishes every repository it changed, so the
    // same actions carry the group facts.
    const scopeToProjectGroup = (prompt: string) =>
      session.projectRun ? withProjectGroupPrScope(prompt) : prompt;
    const prBranchUpkeep = t('sessions.prompts.prBranchUpkeep', PR_BRANCH_UPKEEP_PROMPT);
    const createPrBasePrompt = isGitLabContext
      ? t('sessions.prompts.createMr', buildCreatePrBasePrompt('gitlab'))
      : t('sessions.prompts.createPr', CREATE_PR_BASE_PROMPT);
    const createDraftPrBasePrompt = isGitLabContext
      ? t('sessions.prompts.createDraftMr', buildCreateDraftPrBasePrompt('gitlab'))
      : t('sessions.prompts.createDraftPr', CREATE_DRAFT_PR_BASE_PROMPT);
    const createPrPrompt = withQuickActionOrigin(
      isGitLabContext
        ? t('sessions.prompts.createMrOrigin', 'The user clicked "Create MR".')
        : t('sessions.prompts.createPrOrigin', CREATE_PR_ORIGIN_PROMPT),
      scopeToProjectGroup(withPrBranchUpkeep(createPrBasePrompt, prBranchUpkeep))
    );
    const createDraftPrPrompt = withQuickActionOrigin(
      isGitLabContext
        ? t('sessions.prompts.createDraftMrOrigin', 'The user clicked "Create Draft MR".')
        : t('sessions.prompts.createDraftPrOrigin', CREATE_DRAFT_PR_ORIGIN_PROMPT),
      scopeToProjectGroup(withPrBranchUpkeep(createDraftPrBasePrompt, prBranchUpkeep))
    );
    const commitAndPushPrompt = scopeToProjectGroup(
      t('sessions.prompts.commitAndPush', COMMIT_AND_PUSH_PROMPT)
    );

    const handleCreatePr = useCallback(() => {
      captureSessionEvent('session/quick_action_selected', {
        action_id: 'create-pr',
        has_existing_pr: hasExistingPr,
        workspace_dirty: workspaceDirty,
      });
      void dispatchPrompt(createPrPrompt, executionTurnConfigOverrides);
    }, [
      captureSessionEvent,
      createPrPrompt,
      dispatchPrompt,
      executionTurnConfigOverrides,
      hasExistingPr,
      workspaceDirty,
    ]);

    const handleCreateDraftPr = useCallback(() => {
      captureSessionEvent('session/quick_action_selected', {
        action_id: 'create-draft-pr',
        has_existing_pr: hasExistingPr,
        workspace_dirty: workspaceDirty,
      });
      void dispatchPrompt(createDraftPrPrompt, executionTurnConfigOverrides);
    }, [
      captureSessionEvent,
      createDraftPrPrompt,
      dispatchPrompt,
      executionTurnConfigOverrides,
      hasExistingPr,
      workspaceDirty,
    ]);

    const handleCommitAndPush = useCallback(() => {
      captureSessionEvent('session/quick_action_selected', {
        action_id: 'commit-and-push',
        has_existing_pr: hasExistingPr,
        workspace_dirty: workspaceDirty,
      });
      void dispatchPrompt(commitAndPushPrompt, executionTurnConfigOverrides);
    }, [
      captureSessionEvent,
      commitAndPushPrompt,
      dispatchPrompt,
      executionTurnConfigOverrides,
      hasExistingPr,
      workspaceDirty,
    ]);

    const handleResolveConflicts = useCallback(async () => {
      if (isResolvingConflicts || !latestPr?.url) return;
      const targetSessionId = session.id;
      setResolvingConflictsSessionId(targetSessionId);
      captureSessionEvent('session/quick_action_selected', {
        action_id: 'resolve-conflicts',
        has_existing_pr: true,
        workspace_dirty: workspaceDirty,
      });
      try {
        await dispatchPrompt(
          buildResolvePrConflictsPrompt(
            {
              provider: latestPrView?.provider ?? gitHostProvider,
              repoFullName: latestPrRepoFullName,
              prNumber: latestPrNumber,
              prUrl: latestPr.url,
            },
            t
          ),
          executionTurnConfigOverrides
        );
      } finally {
        setResolvingConflictsSessionId((current) => (current === targetSessionId ? null : current));
      }
    }, [
      captureSessionEvent,
      dispatchPrompt,
      executionTurnConfigOverrides,
      gitHostProvider,
      isResolvingConflicts,
      latestPr,
      latestPrNumber,
      latestPrRepoFullName,
      latestPrView?.provider,
      session.id,
      t,
      workspaceDirty,
    ]);

    // The CI verdict already comes from Session metadata, so the action sends only
    // the PR identity; the agent reads the failing checks itself.
    const handleFixCiErrors = useCallback(async () => {
      if (isPrActionPending || !latestPr?.url) return;
      const targetSessionId = session.id;
      setPrActionPendingSessionId(targetSessionId);
      captureSessionEvent('session/quick_action_selected', {
        action_id: 'fix-ci-errors',
        has_existing_pr: true,
        workspace_dirty: workspaceDirty,
      });
      try {
        const accepted = await dispatchPrompt(
          buildFixCiErrorsPrompt(
            {
              provider: latestPrView?.provider ?? gitHostProvider,
              repoFullName: latestPrRepoFullName,
              prNumber: latestPrNumber,
              prUrl: latestPr.url,
            },
            t
          ),
          executionTurnConfigOverrides
        );
        if (!accepted) {
          toast.error(t('sessions.fixCiErrors.sendError', 'Failed to send the CI fix request'));
        }
      } finally {
        setPrActionPendingSessionId((current) => (current === targetSessionId ? null : current));
      }
    }, [
      captureSessionEvent,
      dispatchPrompt,
      executionTurnConfigOverrides,
      gitHostProvider,
      isPrActionPending,
      latestPr,
      latestPrNumber,
      latestPrRepoFullName,
      latestPrView?.provider,
      session.id,
      t,
      workspaceDirty,
    ]);

    const jotaiStore = useStore();
    const prMergeStatus = useAtomValue(sessionPrMergeStatusAtomFamily(prSessionId ?? ''));
    const effectivePrStatus: PrStatus | null =
      latestPr?.status === 'merged'
        ? 'merged'
        : prMergeStatus?.phase === 'merged' &&
            (!prMergeStatus.prNumber || prMergeStatus.prNumber === latestPrNumber)
          ? 'merged'
          : (latestPr?.status ?? null);
    const effectivePrDisplayStatus: PrDisplayStatus | null =
      effectivePrStatus === 'merged'
        ? 'merged'
        : effectivePrStatus === 'open' &&
            prMergeStatus?.phase === 'queued' &&
            (!prMergeStatus.prNumber || prMergeStatus.prNumber === latestPrNumber)
          ? 'queued'
          : (latestPrView?.displayStatus ?? effectivePrStatus);

    useEffect(() => {
      if (prSessionId) {
        clearSessionPrMergeStatus(jotaiStore, prSessionId, 'failed');
      }
    }, [jotaiStore, prSessionId]);

    useEffect(() => {
      if (prSessionId && latestPr?.status === 'merged') {
        clearSessionPrMergeStatus(jotaiStore, prSessionId, 'merged');
      }
    }, [jotaiStore, latestPr?.status, prSessionId]);

    useEffect(() => {
      if (
        prSessionId &&
        (latestPrView?.displayStatus === 'queued' ||
          latestPr?.status === 'merged' ||
          latestPr?.status === 'closed')
      ) {
        clearSessionPrMergeStatus(jotaiStore, prSessionId, 'queued');
      }
    }, [jotaiStore, latestPr?.status, latestPrView?.displayStatus, prSessionId]);

    const { awaiting: awaitedPrStatus, awaitStatus: awaitPrStatus } = useAwaitedPrStatus(
      latestPr?.url ?? null,
      effectivePrStatus
    );
    const isMergeSettling =
      isActivePrMerging ||
      prMergeStatus?.phase === 'merging' ||
      !!awaitedPrStatus?.includes('merged');
    const isReadySettling = isActivePrMarkingReady || !!awaitedPrStatus?.includes('open');

    const handleMergePullRequest = useCallback(
      async (method: GitHubMergeMethod) => {
        const targetPrNumber = latestPrNumber;
        captureSessionEvent('session/quick_action_selected', {
          action_id: 'merge',
          merge_method: method,
          has_existing_pr: true,
          workspace_dirty: workspaceDirty,
        });
        try {
          const result = await mergeActivePullRequest(method);
          if (result === 'enqueued') {
            toast.success(t('sessions.prTab.mergeEnqueued', 'Added to the merge queue'));
            return;
          }
          if (result) {
            awaitPrStatus(['merged']);
          } else if (latestPrIsGitLab && method === 'rebase') {
            toast.info(t('sessions.prTab.rebaseScheduled', 'Rebase scheduled on GitLab'));
          }
        } catch (error) {
          if (!latestPrIsGitLab && isGitHubOperationTokenConnectionLostError(error)) return;
          notifyPrMergeError(latestPrIsGitLab ? 'gitlab' : 'github', targetPrNumber, error, t);
        }
      },
      [
        awaitPrStatus,
        captureSessionEvent,
        latestPrIsGitLab,
        latestPrNumber,
        mergeActivePullRequest,
        t,
        workspaceDirty,
      ]
    );

    const handleEnableAutoMerge = useCallback(
      async (method: GitHubMergeMethod) => {
        if (!enableActivePrAutoMerge) return;
        try {
          const result = await enableActivePrAutoMerge(method);
          if (result === 'merged') {
            awaitPrStatus(['merged']);
            return;
          }
          notifyPrAutoMergeOutcome(
            result,
            Boolean(activePrData?.pullRequest.mergeQueue?.enabled),
            t
          );
        } catch (error) {
          if (isGitHubOperationTokenConnectionLostError(error)) return;
          toast.error(t('sessions.prTab.autoMergeError', 'Failed to enable auto-merge'), {
            description: getErrorMessage(error),
          });
        }
      },
      [activePrData?.pullRequest.mergeQueue?.enabled, awaitPrStatus, enableActivePrAutoMerge, t]
    );

    const handleMarkReadyForReview = useCallback(async () => {
      captureSessionEvent('session/quick_action_selected', {
        action_id: 'ready-for-review',
        has_existing_pr: true,
        workspace_dirty: workspaceDirty,
      });
      try {
        if (await markActivePrReadyForReview()) awaitPrStatus(['open']);
      } catch (error) {
        const description =
          error instanceof ReadyForReviewStillDraftError
            ? t(
                'sessions.prTab.readyForReviewStillDraft',
                'GitHub is still reporting this pull request as a draft. Try again in a moment.'
              )
            : getErrorMessage(error);
        toast.error(t('sessions.prTab.readyForReviewError', 'Failed to mark as ready for review'), {
          description,
        });
      }
    }, [awaitPrStatus, captureSessionEvent, markActivePrReadyForReview, t, workspaceDirty]);

    const infoBarPrCiRuns = useMemo(
      () => activePrData?.checkRuns.runs.map(mapGitHubCheckRunToPrCiRun),
      [activePrData?.checkRuns.runs]
    );
    const handleOpenPrCiRun = useCallback((run: PrCiRun) => {
      if (run.url) window.open(run.url, '_blank', 'noopener,noreferrer');
    }, []);

    const router = useRouter();
    const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
    const machineMetaMap = useAtomValue(getMachineMetaMapAtom);
    const scheduleRegistry = useSchedules();
    const handleOpenSchedule = useCallback(
      (scheduleId: string) => {
        if (!workspaceSlug) return;
        void router.navigate({
          to: '/$workspaceName/schedules/$scheduleId',
          params: { workspaceName: workspaceSlug, scheduleId },
        });
      },
      [router, workspaceSlug]
    );
    const forkingAsTextRef = useRef(false);
    const handleForkAsText = useCallback(
      async (throughMessageId?: string) => {
        if (forkingAsTextRef.current || !runtime || !workspaceSlug) return;
        if (!conversationView?.turnCount) {
          toast.error(t('sessions.forkAsText.empty', 'No conversation history to fork'));
          return;
        }
        forkingAsTextRef.current = true;
        try {
          const history = conversationCopyRange(
            await readConversationCopySource(runtime, session.id, conversationView),
            throughMessageId
          );
          const forkedBlock = findForkedConversationBlock(history);
          let forkedHistory: string | undefined;
          if (forkedBlock) {
            try {
              forkedHistory = await readForkedConversationText(runtime, {
                block: forkedBlock,
                sessionId: session.id,
                ownerSessionId: (session.parentSessionId as SessionId | undefined) ?? session.id,
                localMachineId,
                token: jotaiStore.get(authTokenAtom),
              });
            } catch (error) {
              console.warn('Forked conversation history unavailable', error);
              toast.warning(
                t(
                  'sessions.forkAsText.earlierUnavailable',
                  'The history this conversation was forked from could not be read, so it isn’t included.'
                )
              );
            }
          }
          // The read can outlive a workspace switch; the draft belongs to this one.
          if (jotaiStore.get(activeWorkspaceRuntimeAtom) !== runtime) return;
          const last = history.at(-1);
          const { file, context } = buildForkedConversationDraft(
            {
              workspaceId: workspaceId ?? undefined,
              history: history as Parameters<typeof buildConversationMarkdown>[0]['history'],
              title: session.title?.trim() || t('sessions.untitled', 'Untitled session'),
              source: conversationCopySource,
              participants: conversationCopyParticipants,
              incompleteFinalResponse:
                last?.role === 'assistant' && !last.finished
                  ? t(
                      'sessions.copyContextIncomplete',
                      'The last response was still generating when copied.'
                    )
                  : undefined,
              forkedHistory,
            },
            { sessionId: session.id, throughTurnId: throughMessageId }
          );
          // Same owner as `chatLandingStateOwnerKey` on the landing.
          const ownerKey =
            currentUser?.id ?? (runtime.contentMode === 'e2ee' ? runtime.accountId : null);
          const attached = jotaiStore.set(attachForkedConversationAtom, {
            draftKey: buildChatLandingDraftKey(ownerKey, workspaceSlug),
            localId: uuidv4(),
            file,
            context,
          });
          if (!attached) {
            toast.error(
              t('sessions.fileCountLimit', 'At most {{count}} files are allowed', {
                count: SESSION_FILE_MAX_COUNT,
              })
            );
            return;
          }
          capturePostHogEvent(postHog, 'session/fork_as_text_prepared', {
            scope: throughMessageId ? 'through_message' : 'full',
            estimated_tokens: context.estimatedTokens,
            over_budget: context.overBudget === true,
            nested: forkedBlock !== undefined,
          });
          await router.navigate({
            to: '/$workspaceName/chat',
            params: { workspaceName: workspaceSlug },
            search: getChatLandingSelectionSearch(getForkedConversationSelection(session)),
          });
        } catch (error) {
          console.error('Failed to fork conversation as text', error);
          toast.error(t('sessions.forkAsText.failed', 'Failed to fork the conversation'));
        } finally {
          forkingAsTextRef.current = false;
        }
      },
      [
        conversationCopyParticipants,
        conversationCopySource,
        conversationView,
        currentUser?.id,
        jotaiStore,
        localMachineId,
        postHog,
        router,
        runtime,
        session,
        t,
        workspaceId,
        workspaceSlug,
      ]
    );
    const associatedSchedules = useMemo(
      () =>
        selectSessionAssociatedSchedules({
          sessionId: session.id,
          rows: scheduleRegistry.rows,
          runtimes: scheduleRegistry.runtimes,
          machines: machineMetaMap,
          now: getServerNow(),
          onOpenSchedule: workspaceSlug ? handleOpenSchedule : undefined,
        }),
      [
        handleOpenSchedule,
        machineMetaMap,
        scheduleRegistry.rows,
        scheduleRegistry.runtimes,
        session.id,
        workspaceSlug,
      ]
    );
    const sessionScheduleSource = useMemo(
      () =>
        resolveSessionScheduleSource({
          sessionScheduleId: session.scheduleId,
          rows: scheduleRegistry.rows,
          associatedSchedules,
          fallbackTitle: t('schedules.source', 'Scheduled task'),
          onOpenSchedule: handleOpenSchedule,
        }),
      [associatedSchedules, handleOpenSchedule, scheduleRegistry.rows, session.scheduleId, t]
    );
    const scheduledSessionRows = useMemo(
      () =>
        scheduleRegistry.rows.filter(
          (row) =>
            row.scheduledMessage &&
            row.enabled &&
            row.ownerId === currentUser?.id &&
            row.destination.kind === 'existing_session' &&
            row.destination.sessionId === session.id &&
            row.trigger.kind === 'once'
        ),
      [currentUser?.id, scheduleRegistry.rows, session.id]
    );
    const scheduledMessageContents = useScheduledMessageContents(scheduledSessionRows);
    const scheduledQueueItems = useMemo<ScheduledQueueItem[]>(() => {
      const runtimeFor = (row: (typeof scheduleRegistry.rows)[number]) =>
        scheduleRegistry.runtimes.find(
          (candidate) =>
            candidate.scheduleId === row.scheduleId &&
            candidate.machineId === row.machineId &&
            candidate.activationId === row.activationId &&
            candidate.observedDefinitionFingerprint === row.definitionFingerprint
        );
      const timeZone = getDeviceTimeZone(sessionMachine?.timeZone);
      return scheduledSessionRows
        .map((row) => ({ row, scheduledRuntime: runtimeFor(row) }))
        .filter(
          ({ scheduledRuntime }) =>
            !['sent', 'cancelled'].includes(scheduledRuntime?.messageState ?? '')
        )
        .map(({ row, scheduledRuntime }) => ({
          scheduleId: row.scheduleId,
          content: scheduledMessageContents.get(row.scheduleId)?.trim() || row.title,
          at: Date.parse(row.trigger.kind === 'once' ? row.trigger.at : ''),
          timeZone,
          state:
            scheduledRuntime?.messageState === 'failed'
              ? ('failed' as const)
              : ('pending' as const),
        }))
        .filter((item) => Number.isFinite(item.at))
        .sort((a, b) => a.at - b.at);
    }, [
      scheduleRegistry.runtimes,
      scheduledMessageContents,
      scheduledSessionRows,
      sessionMachine?.timeZone,
    ]);

    const [scheduledTimeEdit, setScheduledTimeEdit] = useState<{
      item: ScheduledQueueItem;
      document: ScheduleDocument;
    } | null>(null);
    const [scheduledMessageEdit, setScheduledMessageEdit] = useState<{
      item: ScheduledQueueItem;
      document: ScheduleDocument;
    } | null>(null);

    useEffect(() => {
      setScheduledTimeEdit(null);
      setScheduledMessageEdit(null);
    }, [session.id]);

    const readScheduledMessage = useCallback(
      async (scheduleId: string) => {
        if (!runtime) return null;
        // loro-mirror keeps loro-crdt (WASM) in whichever chunk imports it;
        // this route file is on the boot path, so construct lazily.
        const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
        return new ScheduleRepository(runtime.repo, runtime.workspaceId, {
          protectedContent: runtime.contentMode === 'e2ee',
          signDeclaration: runtime.signScheduleDeclaration,
        }).read(scheduleId);
      },
      [runtime]
    );

    const openScheduledTimeEditor = useCallback(
      async (item: ScheduledQueueItem) => {
        if (!runtime || !currentUser) return;
        try {
          const document = await readScheduledMessage(item.scheduleId);
          if (!document?.message) throw new Error('Scheduled message unavailable');
          setScheduledMessageEdit(null);
          setScheduledTimeEdit({ item, document });
        } catch {
          toast.error(t('scheduledMessage.loadError'));
        }
      },
      [currentUser, readScheduledMessage, runtime, t]
    );

    const openScheduledMessageEditor = useCallback(
      async (item: ScheduledQueueItem) => {
        if (!runtime || !currentUser) return;
        try {
          const document = await readScheduledMessage(item.scheduleId);
          if (!document?.message) throw new Error('Scheduled message unavailable');
          setScheduledTimeEdit(null);
          setScheduledMessageEdit({ item, document });
        } catch {
          toast.error(t('scheduledMessage.loadError'));
        }
      },
      [currentUser, readScheduledMessage, runtime, t]
    );

    const applyScheduledTime = useCallback(
      async (at: string) => {
        if (!scheduledTimeEdit || !runtime || !currentUser) return;
        const { document, item } = scheduledTimeEdit;
        setScheduledTimeEdit(null);
        const definition = document.definition;
        try {
          const savedWorkspaceId = runtime.workspaceId;
          const isEncrypted = runtime.contentMode === 'e2ee';
          const nextTrigger = { kind: 'once' as const, at };
          const nextActiveFrom = Date.parse(at);
          const didSyncAlarm = !isEncrypted
            ? await syncUpsertScheduleAlarm({
                workspaceId: savedWorkspaceId,
                isEncryptedWorkspace: false,
                lodyMachineId: definition.machineId,
                machineOwnerUserId: sessionMachine?.ownerUserId,
                scheduleId: item.scheduleId,
                enabled: definition.enabled,
                trigger: nextTrigger,
                activeFrom: nextActiveFrom,
              })
            : false;
          try {
            await saveScheduledMessage({
              runtime,
              actorId: currentUser.id,
              scheduleId: item.scheduleId,
              activationId: uuidv4(),
              activityId: uuidv4(),
              create: false,
              draft: {
                title: definition.title,
                machineId: definition.machineId,
                agent: definition.agent,
                destination: definition.destination,
                misfirePolicy: definition.misfirePolicy,
                overlapPolicy: definition.overlapPolicy,
                retryPolicy: definition.retryPolicy,
                prompt: document.prompt,
                ...(document.message ? { message: document.message } : {}),
                trigger: nextTrigger,
              },
            });
          } catch (saveError) {
            if (didSyncAlarm) {
              void syncUpsertScheduleAlarm({
                workspaceId: savedWorkspaceId,
                isEncryptedWorkspace: false,
                lodyMachineId: definition.machineId,
                machineOwnerUserId: sessionMachine?.ownerUserId,
                scheduleId: item.scheduleId,
                enabled: definition.enabled,
                trigger: definition.trigger,
                activeFrom: definition.activeFrom,
              }).catch(() => {});
            }
            throw saveError;
          }
        } catch (err) {
          toast.error(
            err instanceof CloudMachineScheduleAlarmError
              ? err.message
              : t('scheduledMessage.saveError')
          );
        }
      },
      [
        currentUser,
        runtime,
        scheduledTimeEdit,
        sessionMachine?.ownerUserId,
        syncUpsertScheduleAlarm,
        t,
      ]
    );

    const cancelScheduledMessage = useCallback(
      async (item: ScheduledQueueItem) => {
        if (!runtime || !currentUser) return false;
        const savedWorkspaceId = runtime.workspaceId;
        const isEncrypted = runtime.contentMode === 'e2ee';
        try {
          const { ScheduleRepository } = await import('@lody/shared/schedule-repository');
          const now = getServerNow();
          const activeFrom = item.at || now;
          const trigger = { kind: 'once' as const, at: new Date(item.at).toISOString() };
          const didSyncAlarm = !isEncrypted
            ? await syncUpsertScheduleAlarm({
                workspaceId: savedWorkspaceId,
                isEncryptedWorkspace: false,
                lodyMachineId: session.machineId,
                machineOwnerUserId: sessionMachine?.ownerUserId,
                scheduleId: item.scheduleId,
                enabled: false,
                trigger,
                activeFrom,
              })
            : false;
          try {
            await runtime.withScheduleStore(item.scheduleId, () =>
              new ScheduleRepository(runtime.repo, runtime.workspaceId, {
                protectedContent: runtime.contentMode === 'e2ee',
                signDeclaration: runtime.signScheduleDeclaration,
              }).setEnabled({
                scheduleId: item.scheduleId,
                actorId: currentUser.id,
                enabled: false,
                now,
                activationId: uuidv4(),
                requestId: uuidv4(),
              })
            );
          } catch (saveError) {
            if (didSyncAlarm) {
              void syncUpsertScheduleAlarm({
                workspaceId: savedWorkspaceId,
                isEncryptedWorkspace: false,
                lodyMachineId: session.machineId,
                machineOwnerUserId: sessionMachine?.ownerUserId,
                scheduleId: item.scheduleId,
                enabled: true,
                trigger,
                activeFrom,
              }).catch(() => {});
            }
            throw saveError;
          }
          return true;
        } catch (err) {
          toast.error(
            err instanceof CloudMachineScheduleAlarmError
              ? err.message
              : t('scheduledMessage.saveError')
          );
          return false;
        }
      },
      [
        currentUser,
        runtime,
        session.machineId,
        sessionMachine?.ownerUserId,
        syncUpsertScheduleAlarm,
        t,
      ]
    );

    const scheduledMessageDisabledReason =
      !currentUser || session.userId !== currentUser.id
        ? t('scheduledMessage.ownMachine')
        : !sessionMachine
          ? t('scheduledMessage.waiting')
          : !canUserRunScheduleOnMachine({
                machine: sessionMachine,
                userId: currentUser.id,
                cloudMachinesById,
                isE2eeWorkspace: runtime?.contentMode === 'e2ee',
              })
            ? t('scheduledMessage.ownMachine')
            : !canMachineRunScheduledMessages({
                  machine: sessionMachine,
                  workspaceId: runtime?.workspaceId,
                  cloudMachinesById,
                })
              ? isHostedCloudMachineTarget({
                  machine: sessionMachine,
                  workspaceId: runtime?.workspaceId,
                  cloudMachinesById,
                }) && machineSupportsScheduledMessagesProtocol(sessionMachine)
                ? t(
                    'cloudMachines.schedules.upgrade',
                    'Update this Cloud Machine to use schedules.'
                  )
                : t('scheduledMessage.upgrade')
              : session.isArchived
                ? t('scheduledMessage.archived')
                : undefined;

    // Presentation-only "opened by" provenance (MCP `lody_session_create`).
    // Read from the already-loaded session meta cache, so it costs no extra
    // document. `parentSessionId` children are excluded by the atom — they are
    // child tabs / side chats and must keep their own semantics.
    const openerSessionId = session.openedBySessionId ?? null;
    const openerSessionMeta = useAtomValue(
      sessionMetaAtomFamily(openerSessionId ? getSessionRoomId(openerSessionId) : '')
    );
    const openerRootSessionId = openerSessionId
      ? (session.openedByRootSessionId ?? openerSessionMeta?.parentSessionId ?? openerSessionId)
      : null;
    const openerRootSessionMeta = useAtomValue(
      sessionMetaAtomFamily(openerRootSessionId ? getSessionRoomId(openerRootSessionId) : '')
    );
    const openedSessions = useAtomValue(openedSessionsAtomFamily(session.id));
    const openerNavigationTarget = useMemo(
      () =>
        resolveOpenedByNavigationTarget(session, {
          metadataReady: docMetaCacheReady,
          openerSession: openerSessionMeta,
          rootSession: openerRootSessionMeta,
        }),
      [docMetaCacheReady, openerRootSessionMeta, openerSessionMeta, session]
    );
    const handleOpenRelatedSession = useCallback(
      (target: SessionNavigationTarget & { workspaceId?: string }) => {
        if (target.workspaceId && target.workspaceId !== workspaceId) {
          openSessionDeepLink(target);
          return;
        }
        onNavigateSession?.(target);
      },
      [onNavigateSession, workspaceId]
    );
    const openedByRelations = useMemo<SessionOpenedByMenuState | undefined>(() => {
      const opened = openedSessions.map((item) => ({
        sessionId: item.id,
        title: (item.title ?? '').trim() || t('sessions.untitled', 'Untitled session'),
        target: { sessionId: item.id },
      }));
      const openedBy = openerSessionId
        ? {
            sessionId: openerSessionId,
            title:
              (openerSessionMeta?.title ?? '').trim() ||
              (docMetaCacheReady
                ? t('sessions.openedBy.deletedSession', 'Deleted session')
                : t('sessions.untitled', 'Untitled session')),
            target: openerNavigationTarget,
          }
        : null;
      if (!openedBy && opened.length === 0) return undefined;
      return { openedBy, opened, onOpenSession: handleOpenRelatedSession };
    }, [
      handleOpenRelatedSession,
      docMetaCacheReady,
      openedSessions,
      openerNavigationTarget,
      openerSessionId,
      openerSessionMeta?.title,
      t,
    ]);
    const hasSessionRelations = useHasSessionRelations(session.id);
    const openedByConversationStart = useMemo(() => {
      const openedBy = openedByRelations?.openedBy;
      if (!openedBy) return undefined;
      const target = openedBy.target;
      return (
        <ConversationColumn {...stylex.props(styles.openedByColumn)}>
          <SessionRelationCard
            relation="opened-by"
            label={t(
              'sessions.openedBy.createdAutomaticallyBy',
              'This session was automatically created by'
            )}
            sessionTitle={openedBy.title}
            actionLabel={t('sessions.openedBy.backToOpener', 'Back to session')}
            actionIcon={CornerLeftUp}
            onAction={target ? () => openedByRelations.onOpenSession(target) : undefined}
          />
        </ConversationColumn>
      );
    }, [openedByRelations, t]);

    // A Project group's GitHub actions stay conversation-scoped (Create PR
    // publishes every changed Member). `getSessionGitHubState` already reads
    // the workspace-owner fields that `projectRunMetaPatch` aggregates across
    // every Member, including its committed-diff fallback for mixed groups.
    const selectedMemberInPlace =
      selectedProjectMemberRow?.access === 'additional' ||
      selectedProjectMemberRow?.access === 'link';
    const infoBarProjectName = sessionProjectRun
      ? repoFullName || selectedProjectMemberRow?.path || null
      : repoFullName || resolvedLocalProjectMeta?.name || null;
    const infoBarBranch = sessionProjectRun
      ? (selectedProjectMemberRow?.branch ?? null)
      : session.branchName?.trim() || null;
    const infoBarWorkspaceLocation = useMemo<{
      kind: WorkspaceLocationKind;
      path?: string | null;
    } | null>(() => {
      if (sessionProjectRun && selectedProjectMemberRow) {
        const base = sessionWorkspacePath?.replace(/[\\/]+$/, '');
        return {
          kind: selectedMemberInPlace
            ? 'folder'
            : repoFullName && !isGitLabContext
              ? 'github-worktree'
              : 'worktree',
          // A Member used in place lives outside the conversation's main
          // directory; the snapshot does not carry its host path, so do not
          // pretend the mount path is copyable.
          path: selectedMemberInPlace || !base ? null : `${base}/${selectedProjectMemberRow.path}`,
        };
      }
      if (session.isWorktree) {
        return {
          kind: repoFullName && !isGitLabContext ? 'github-worktree' : 'worktree',
          path: sessionWorkspacePath,
        };
      }
      return resolvedLocalProjectMeta ? { kind: 'folder', path: sessionWorkspacePath } : null;
    }, [
      isGitLabContext,
      repoFullName,
      resolvedLocalProjectMeta,
      selectedMemberInPlace,
      selectedProjectMemberRow,
      session.isWorktree,
      sessionProjectRun,
      sessionWorkspacePath,
    ]);
    const infoBarDiffStat = sessionProjectRun
      ? (selectedProjectMemberRow?.diff ?? null)
      : changesDiffStat;

    const activePrMergeQueueEnabled = Boolean(activePrData?.pullRequest.mergeQueue?.enabled);
    const activePrQueuedForMerge = Boolean(activePrData?.pullRequest.mergeQueue?.inQueue);
    const activePrAutoMergeEnabled = Boolean(activePrData?.pullRequest.autoMerge?.enabled);
    const activePrCanEnableAutoMerge = Boolean(
      activePrData?.pullRequest.autoMerge?.viewerCanEnable && !activePrData?.pullRequest.stack
    );

    const infoBarContextActions = useMemo<ContextChipAction[]>(() => {
      return resolveSessionInfoBarGitHubActionIds({
        canShowGitHubActions,
        canMutatePr:
          (hasHostedGitHub && !latestPrIsGitLab && !isGitLabContext) ||
          (canUseGitLabMrRpc && latestPrIsGitLab),
        hasExistingPr,
        workspaceDirty,
        workspaceUnpushed,
        hasChanges,
        isAgentBusy,
        prCiState: latestPrState?.s,
        prMergeState: latestPrState?.m,
        prStatus: effectivePrStatus,
        prMergeQueueEnabled: activePrMergeQueueEnabled,
        prQueuedForMerge:
          activePrQueuedForMerge ||
          Boolean(latestPrView?.queued) ||
          effectivePrDisplayStatus === 'queued',
        prAutoMergeEnabled: activePrAutoMergeEnabled,
        canEnableAutoMerge: activePrCanEnableAutoMerge,
      }).map((actionId) => {
        const disabledForHydration = shouldDisableSessionInfoBarGitHubActionForHydration(
          actionId,
          sessionDocReady
        );
        switch (actionId) {
          case 'create-pr':
            return {
              id: actionId,
              label: isGitLabContext
                ? t('sessions.createMr', 'Create MR')
                : t('sessions.createPr', 'Create PR'),
              onClick: handleCreatePr,
              disabled: disabledForHydration,
            };
          case 'create-draft-pr':
            return {
              id: actionId,
              label: isGitLabContext
                ? t('sessions.createDraftMr', 'Create Draft MR')
                : t('sessions.createDraftPr', 'Create Draft PR'),
              onClick: handleCreateDraftPr,
              disabled: disabledForHydration,
            };
          case 'commit-and-push':
            return {
              id: actionId,
              label: t('sessions.commitAndPush', 'Commit & Push'),
              onClick: handleCommitAndPush,
              disabled: disabledForHydration,
            };
          case 'resolve-conflicts':
            return {
              id: actionId,
              label: t('sessions.resolveConflicts', 'Resolve Conflicts'),
              onClick: () => void handleResolveConflicts(),
              disabled: disabledForHydration || isResolvingConflicts,
            };
          case 'fix-ci-errors':
            return {
              id: actionId,
              label: t('sessions.fixCiErrors', 'Fix CI Errors'),
              onClick: () => void handleFixCiErrors(),
              disabled: disabledForHydration || isPrActionPending,
            };
          case 'ready-for-review':
            return {
              id: actionId,
              label: isReadySettling
                ? t('sessions.prTab.markingReadyForReview', 'Marking ready…')
                : t('sessions.prTab.readyForReview', 'Ready for review'),
              onClick: () => void handleMarkReadyForReview(),
              disabled: activePrState !== 'ready' || isReadySettling,
            };
          case 'merge':
            return {
              kind: 'merge' as const,
              id: 'merge' as const,
              method: preferredMergeMethod,
              mode: activePrMergeQueueEnabled ? ('merge-queue' as const) : ('merge' as const),
              isMerging: isMergeSettling,
              disabled: activePrState !== 'ready',
              onMerge: handleMergePullRequest,
              onSelectMethod: setPreferredPrMergeMethod,
            };
          case 'merge-when-ready':
            return {
              kind: 'merge' as const,
              id: 'merge' as const,
              method: preferredMergeMethod,
              mode: activePrMergeQueueEnabled ? ('merge-queue' as const) : ('auto-merge' as const),
              isMerging: isActivePrUpdatingMergeQueue,
              disabled: activePrState !== 'ready',
              onMerge: handleEnableAutoMerge,
              onSelectMethod: setPreferredPrMergeMethod,
            };
          default: {
            const unsupportedActionId: never = actionId;
            throw new Error(`Unsupported Info Bar action: ${unsupportedActionId}`);
          }
        }
      });
    }, [
      activePrAutoMergeEnabled,
      activePrCanEnableAutoMerge,
      activePrMergeQueueEnabled,
      activePrQueuedForMerge,
      canShowGitHubActions,
      hasHostedGitHub,
      handleCommitAndPush,
      handleCreateDraftPr,
      handleCreatePr,
      handleEnableAutoMerge,
      handleFixCiErrors,
      handleMarkReadyForReview,
      handleMergePullRequest,
      handleResolveConflicts,
      hasExistingPr,
      effectivePrDisplayStatus,
      effectivePrStatus,
      isActivePrUpdatingMergeQueue,
      isAgentBusy,
      isGitLabContext,
      isPrActionPending,
      isResolvingConflicts,
      latestPrIsGitLab,
      latestPrState,
      latestPrView?.queued,
      activePrState,
      isReadySettling,
      preferredMergeMethod,
      isMergeSettling,
      sessionDocReady,
      t,
      workspaceDirty,
      workspaceUnpushed,
      hasChanges,
    ]);
    const autoDeliveryOpenPullRequests = useMemo(() => {
      const ownerSession = workspaceSession ?? session;
      const knownInstances = knownGitHostInstancesFromSession(ownerSession);
      return resolveSessionPullRequests(ownerSession)
        .filter((pr) => pr.status === 'open' || pr.status === 'draft')
        .map((pr) => ({
          url: pr.url,
          label: formatPullRequestShortLabel(pr.url, knownInstances),
        }));
    }, [session, workspaceSession]);
    const autoDeliveryActionState = resolveSessionInfoBarAutoDeliveryAction({
      canShowRemoteActions: canShowGitHubActions,
      gitHostProvider,
      continuationAutoDeliver: continuation.value ? continuation.value.autoDeliver : null,
      autoDeliveryStatusState: autoDeliveryStatus?.state ?? null,
      isEncryptedWorkspace: runtime?.contentMode === 'e2ee',
      settingsUnavailable: continuation.settingsUnavailable,
    });
    const autoDeliveryOn = autoDeliveryActionState?.active ?? false;
    const autoDeliveryProvider = isGitLabContext ? ('gitlab' as const) : ('github' as const);
    const infoBarAutoDeliveryAction = useMemo<ContextChipAutoDeliveryAction | null>(() => {
      if (!autoDeliveryActionState) return null;
      if (!autoDeliveryActionState.available) {
        return {
          active: autoDeliveryActionState.active,
          disabledReason: autoDeliveryActionState.disabledReason,
        };
      }
      if (autoDeliveryActionState.active) {
        return {
          active: true,
          busy: continuation.busy,
          onOpen: () => setAutoDeliveryDialogOpen(true),
        };
      }
      return {
        active: false,
        hasOpenPr: autoDeliveryOpenPullRequests.length > 0,
        provider: autoDeliveryProvider,
        busy: continuation.busy,
        onOpen: () => setAutoDeliveryDialogOpen(true),
      };
    }, [
      autoDeliveryActionState,
      autoDeliveryOpenPullRequests.length,
      autoDeliveryProvider,
      continuation.busy,
    ]);

    // Bridge the "Resolve conflicts" action to the PR tab (a separate subtree).
    // It is offerable exactly when the info bar would show it, so both buttons
    // appear, disable, and disappear together.
    const resolveConflictsAvailable = useMemo(
      () => infoBarContextActions.some((action) => action.id === 'resolve-conflicts'),
      [infoBarContextActions]
    );
    const setResolveConflictsAction = useSetAtom(resolveConflictsActionAtomFamily(session.id));
    useEffect(() => {
      setResolveConflictsAction({
        run: () => void handleResolveConflicts(),
        pending: !sessionDocReady || isResolvingConflicts,
        available: resolveConflictsAvailable,
      });
      return () => setResolveConflictsAction(null);
    }, [
      setResolveConflictsAction,
      handleResolveConflicts,
      isResolvingConflicts,
      resolveConflictsAvailable,
      sessionDocReady,
    ]);

    useIosSimulatorPreviewRequest(
      session.id,
      session.iosSimulatorPreviewRequestId,
      isVisible && !hideMessageArea && !isMobile && Boolean(onOpenIosSimulator),
      onOpenIosSimulator
    );

    const headerBrowserSession =
      browserActionSession === undefined ? session : browserActionSession;
    // Agent-driven action: it appears only once the session actually has a
    // preview target, i.e. after `lody_report_preview_candidate` reported a
    // url+port (or a connection from an earlier report is still live). Showing
    // it on every session promised a preview that did not exist.
    const browserActionAvailable = Boolean(
      onOpenBrowser &&
      headerBrowserSession &&
      hasReportedPreviewTarget({
        candidateStatus: headerBrowserSession.previewCandidate?.status,
        connectionStatus: headerBrowserSession.previewConnection?.status,
      })
    );

    const handleOpenBrowser = useCallback(() => {
      const browserSession = headerBrowserSession ?? session;
      captureSessionEvent('session/quick_action_selected', {
        action_id: 'browser',
        preview_status:
          browserSession.previewConnection?.status ??
          browserSession.previewCandidate?.status ??
          null,
      });
      onOpenBrowser?.();
    }, [captureSessionEvent, headerBrowserSession, onOpenBrowser, session]);

    const assistantQuickActions = useMemo<AssistantMessageAction[]>(() => {
      const actions: AssistantMessageAction[] = [];

      if (shouldShowProposedPlanDecisionPrompt) {
        actions.push(
          {
            id: 'codex-implement-plan',
            label: isProposedPlanDecisionPending
              ? t('sessions.proposedPlanDecision.executing', 'Implementing plan...')
              : t('sessions.proposedPlanDecision.execute', 'Implement plan'),
            onClick: () => {
              void handleExecuteProposedPlan();
            },
            disabled: !isProposedPlanDecisionReady || isProposedPlanDecisionPending,
            icon: isProposedPlanDecisionPending ? SpinningLoaderIcon : Play,
            tone: 'accent',
          },
          {
            id: 'codex-continue-discussing',
            label: t('sessions.proposedPlanDecision.continue', 'Continue discussing'),
            onClick: handleContinueDiscussingProposedPlan,
            disabled: isProposedPlanDecisionPending,
            icon: MessageCircle,
          }
        );
      }

      // Identity matters downstream: this array invalidates the last assistant
      // turn's cached virtual rows (view.tsx assistantTurnRowsCache), and the
      // memo deps churn on every history change. Hand back a stable empty so
      // the common no-actions case never busts that cache.
      return actions.length > 0 ? actions : EMPTY_ASSISTANT_QUICK_ACTIONS;
    }, [
      handleContinueDiscussingProposedPlan,
      handleExecuteProposedPlan,
      isProposedPlanDecisionPending,
      isProposedPlanDecisionReady,
      shouldShowProposedPlanDecisionPrompt,
      t,
    ]);

    useImperativeHandle(
      ref,
      () => ({
        addDocumentSelection: (selection) =>
          inputAreaRef.current?.addDocumentSelection(selection) ?? false,
        focusInput: () => {
          inputAreaRef.current?.focusInput();
        },
        canOpenSlashHub: () => inputAreaRef.current?.canOpenSlashHub() ?? false,
        openSlashHub: () => inputAreaRef.current?.openSlashHub() ?? false,
        addCommentReference: (reference) => {
          return inputAreaRef.current?.addCommentReference(reference) ?? false;
        },
        toggleCommentReference: (reference) => {
          return inputAreaRef.current?.toggleCommentReference(reference) ?? false;
        },
        addVisualAnnotationReference: (reference) => {
          return inputAreaRef.current?.addVisualAnnotationReference(reference) ?? false;
        },
        toggleVisualAnnotationReference: (reference) => {
          return inputAreaRef.current?.toggleVisualAnnotationReference(reference) ?? false;
        },
        addAttachmentFiles: (files) => {
          const inputArea = inputAreaRef.current;
          if (!inputArea) return false;
          inputArea.handleImageDrop(files);
          return true;
        },
        copyConversationHistory: handleCopyConversationHistory,
        forkConversationAsText: handleForkAsText,
        getShareImageData: async () => {
          if (!conversationView?.turnCount) return null;
          if (!runtime) throw new Error('Workspace runtime unavailable');
          await runtime.waitForContentAdmission?.();
          return {
            messages: collectConversationMessages(
              await readConversationCopySource(runtime, session.id, conversationView)
            ),
            sourceRuntime: runtime,
            agentName: session.cliType === 'custom' ? committedSessionAgentConfig?.name : undefined,
          };
        },
        startShareImageSelection: shareSelection.start,
        cancelShareImageSelection: shareSelection.cancel,
        openSearch,
        getLastAssistantTurnId: () => forkableLastAssistantMessageId,
        insertSessionMention: (sessionId, options) => {
          return inputAreaRef.current?.insertSessionMention(sessionId, options) ?? false;
        },
      }),
      [
        handleCopyConversationHistory,
        handleForkAsText,
        shareSelection.start,
        shareSelection.cancel,
        forkableLastAssistantMessageId,
        openSearch,
        session.cliType,
        session.id,
        committedSessionAgentConfig?.name,
        conversationView,
        runtime,
      ]
    );

    const [prevSessionIdForActionReset, setPrevSessionIdForActionReset] = useState(session.id);
    if (prevSessionIdForActionReset !== session.id) {
      setPrevSessionIdForActionReset(session.id);
      setInputActionState('ready');
      directDispatchInFlightRef.current = false;
      previousStatusTypeRef.current = undefined;
      pendingUserInterruptRef.current = false;
      permissionRequestStateRef.current = new Map();
      setPendingGoalCommand(null);
    }

    useEffect(() => {
      const dispatchWaitStatusType = liveSessionStatus?.type ?? null;
      if (inputActionState !== 'dispatching') {
        directDispatchInFlightRef.current = false;
        return undefined;
      }

      if (isSessionWorking) {
        setInputActionState('ready');
        return undefined;
      }

      const timeoutId = window.setTimeout(() => {
        captureSessionEvent('session/message_dispatch_wait_timeout', {
          timeout_ms: DISPATCHING_TIMEOUT_MS,
          status_type: dispatchWaitStatusType,
        });
        setInputActionState('ready');
      }, DISPATCHING_TIMEOUT_MS);

      return () => window.clearTimeout(timeoutId);
    }, [captureSessionEvent, inputActionState, isSessionWorking, liveSessionStatus]);

    useEffect(() => {
      if (hideMessageArea) return undefined;
      const previousStatusType = previousStatusTypeRef.current;
      const currentStatusType = session.status?.type;

      const transitionedToIdle =
        isTrackableRunningStatusType(previousStatusType) && currentStatusType === 'idle';

      if (transitionedToIdle) {
        if (pendingUserInterruptRef.current) {
          trackUserInterruptEnd();
        }
        pendingUserInterruptRef.current = false;
      }

      previousStatusTypeRef.current = currentStatusType;
      return undefined;
    }, [hideMessageArea, session.status?.type, trackUserInterruptEnd]);

    // Permission funnel (spec §5.5): emit shown/responded by diffing the set of
    // tool-call permission requests in history. A request seen without an outcome
    // emits `_shown`; the same request later carrying an outcome emits
    // `_responded` with the local wait_ms. An outcome that appears for a request
    // we never saw pending is treated as resolved elsewhere and never surfaced
    // a card to this client.
    useEffect(() => {
      if (hideMessageArea) return undefined;
      const scanned = permissionRequestsFromFacts(turnFacts.ordered);
      if (scanned.length === 0) return undefined;
      const state = permissionRequestStateRef.current;

      for (const entry of scanned) {
        const tracked = state.get(entry.requestId);
        if (!tracked) {
          if (entry.hasOutcome) {
            state.set(entry.requestId, {
              shownAtMs: getPerformanceNowMs(),
              requestKind: entry.requestKind,
              toolKind: entry.toolKind,
              responded: true,
            });
            continue;
          }
          capturePostHogEvent(postHog, 'session/permission_request_shown', {
            ...sessionAnalyticsProperties,
            request_kind: entry.requestKind,
            tool_kind: entry.toolKind,
          });
          state.set(entry.requestId, {
            shownAtMs: getPerformanceNowMs(),
            requestKind: entry.requestKind,
            toolKind: entry.toolKind,
            responded: false,
          });
          continue;
        }

        if (entry.hasOutcome && !tracked.responded) {
          tracked.responded = true;
          const outcome: AnalyticsOutcome = entry.decision === 'allow' ? 'success' : 'blocked';
          capturePostHogOutcome(postHog, 'session/permission_request_responded', outcome, {
            ...sessionAnalyticsProperties,
            request_kind: tracked.requestKind,
            tool_kind: tracked.toolKind,
            decision: entry.decision,
            wait_ms: getDurationSinceMs(tracked.shownAtMs),
          });
        }
      }
      return undefined;
    }, [hideMessageArea, postHog, sessionAnalyticsProperties, turnFacts.ordered]);

    const handleStop = useCallback(async () => {
      if (!workspaceId) {
        captureSessionEvent('session/stop_blocked', {
          reason: 'missing_workspace',
        });
        toast.error(t('sessions.stopError'));
        return;
      }

      const goalToPause = isGoalActive && canPauseGoal ? latestGoal : null;
      const goalTurnId = goalToPause?.turnId?.trim() || null;
      const turnIdToCancel = activeAssistantTurnId ?? goalTurnId;

      if (goalToPause) {
        setInputActionState('ready');
        captureSessionEvent('session/goal_pause_requested', {
          goal_thread_id: goalToPause.threadId,
          cancel_turn_id: turnIdToCancel,
        });
      }

      if (!turnIdToCancel) {
        if (goalToPause) {
          await handleGoalCommand('pause', goalToPause, { showPending: false });
          return;
        }
        captureSessionEvent('session/stop_blocked', {
          reason: 'missing_active_turn',
        });
        toast.error(t('sessions.stopError'));
        return;
      }

      setInputActionState('ready');
      pendingUserInterruptRef.current = true;
      const stopAnalyticsProperties = {
        active_assistant_turn_id: activeAssistantTurnId ?? null,
        cancel_turn_id: turnIdToCancel,
        goal_thread_id: goalToPause?.threadId ?? null,
      };
      const stopStartedAtMs = getPerformanceNowMs();
      try {
        await requestSessionCancel(session.id, turnIdToCancel);
        // The request helper resolved; this does not acknowledge a stopped turn.
        captureSessionEvent('session/stop_request_succeeded', {
          ...stopAnalyticsProperties,
          duration_ms: getDurationSinceMs(stopStartedAtMs),
        });
      } catch (error) {
        console.error('Failed to request session cancel', error);
        pendingUserInterruptRef.current = false;
        captureSessionEvent('session/stop_request_failed', {
          ...stopAnalyticsProperties,
          duration_ms: getDurationSinceMs(stopStartedAtMs),
          error_name: error instanceof Error ? error.name : typeof error,
          error_message: getErrorMessage(error),
        });
        toast.error(t('sessions.stopError'), { description: getErrorMessage(error) });
        return;
      }

      // Cancel first so Stop stays immediate; the pause that follows is an
      // out-of-band control request and no longer waits for a free prompt slot.
      if (goalToPause) {
        await handleGoalCommand('pause', goalToPause, { showPending: false });
      }
    }, [
      activeAssistantTurnId,
      canPauseGoal,
      captureSessionEvent,
      handleGoalCommand,
      isGoalActive,
      latestGoal,
      requestSessionCancel,
      session.id,
      t,
      workspaceId,
    ]);

    const handleSteerQueuedMessage = useCallback(
      async (item: MessageQueueItem, forceInterrupt = false) => {
        if (isExternalHistoryRefreshing || steeringQueueItemIdsRef.current.has(item.$cid)) return;
        const targetTurnId = activeAssistantTurnId;
        const guide = Boolean(
          !forceInterrupt && isSessionActive && targetTurnId && nativeSteerAvailable
        );
        if (targetTurnId && !guide && !item.paused && messageQueue[0]?.$cid !== item.$cid) return;
        steeringQueueItemIdsRef.current.add(item.$cid);
        try {
          if (runtime) {
            const current = await runtime.sendResources.withSessionStore(session.id, (store) => {
              const queue = store.getState().mq ?? [];
              const row = queue.find((candidate) => candidate.$cid === item.$cid);
              if (targetTurnId && !guide && !row?.paused && queue[0]?.$cid !== item.$cid) return;
              return row;
            });
            if (!current) return;
            item = current as MessageQueueItem;
          }
          if (targetTurnId && !guide && !item.paused) {
            // The head is already durable. Leave it available for retry if the
            // machine is offline or never confirms release. Only the owner
            // promotes this row, using the same ID, after the old turn exits.
            void ensureCloudMachineAwake(session.machineId, { reason: 'send' });
            await requestSessionCancel(session.id, targetTurnId, {
              interrupt: true,
              confirm: true,
            });
            return;
          }
          const inputConfig = normalizeSessionTurnInputConfig(item.acpSessionConfig);
          if (!inputConfig) throw new Error('Queued message input config is invalid');
          const inputBlocks = normalizeSessionInputBlocks(
            inputConfig.inputBlocks,
            inputConfig.prompt ?? item.task
          );
          const promotedUserId = item.paused
            ? ((runtime?.contentMode === 'e2ee' ? runtime.accountId : null) ??
              currentUser?.id ??
              session.userId)
            : item.userId;
          const pendingHistoryEntry = buildDraftUserHistoryEntry({
            userId: promotedUserId,
            userName: item.paused ? ownDisplayName(currentUser, promotedUserId) : item.userName,
            inputBlocks,
            timestamp: item.paused ? new Date().toISOString() : item.timestamp,
            inputConfig,
            status: guide ? 'pending_apply' : 'pending',
          });
          if (!pendingHistoryEntry) throw new Error('Queued message is empty');
          const originalTurnId = item.userTurnId?.trim() || `queued-${item.$cid}`;
          // Stop's cancellation receipt stays final. An explicit resend owns a
          // distinct, stable id so retries cannot revive or duplicate the old input.
          const userTurnId = item.paused ? `queue-resend:${originalTurnId}` : originalTurnId;
          const queuedAuthor = !item.paused ? readMessageAuthor(item.author) : undefined;
          const delivery: HistorySendDelivery =
            guide && targetTurnId
              ? { kind: 'guide', expectedTurnId: targetTurnId }
              : {
                  kind: 'dispatch',
                  ...(targetTurnId ? { interruptTurnId: targetTurnId } : {}),
                };
          const { entry, accepted } = await addSessionHistory(
            {
              ...pendingHistoryEntry,
              id: userTurnId,
              ...(queuedAuthor ? { author: queuedAuthor } : {}),
            },
            { delivery }
          );
          await removeMessageQueueItem(item.$cid);
          trackMessageSend(entry.id);
          void touchSessionActivity(session.id).catch((error: unknown) => {
            console.warn('Failed to update session activity for queued send', error);
          });
          void ensureCloudMachineAwake(session.machineId, {
            reason: 'send',
            telemetryTurn:
              delivery.kind === 'dispatch'
                ? { sessionId: session.id, userTurnId: entry.id }
                : undefined,
          });
          if (delivery.kind === 'guide') {
            await guideHistoryEntry(entry.id, delivery.expectedTurnId);
          } else {
            if (delivery.interruptTurnId && accepted !== 'pending') {
              pendingUserInterruptRef.current = true;
              await requestSessionCancel(session.id, delivery.interruptTurnId, { interrupt: true });
            }
            await requestSessionDispatch(session.id, entry.id, {
              inputConfig,
              machineId: session.machineId,
            });
            anchorChatToMessage(entry.id);
          }
        } catch (error) {
          pendingUserInterruptRef.current = false;
          console.error('Failed to send queued message', error);
          toast.error(t('sessions.sendError'), { description: getErrorMessage(error) });
        } finally {
          steeringQueueItemIdsRef.current.delete(item.$cid);
        }
      },
      [
        activeAssistantTurnId,
        addSessionHistory,
        anchorChatToMessage,
        currentUser?.id,
        ensureCloudMachineAwake,
        guideHistoryEntry,
        isExternalHistoryRefreshing,
        isSessionActive,
        messageQueue,
        nativeSteerAvailable,
        removeMessageQueueItem,
        requestSessionCancel,
        requestSessionDispatch,
        runtime,
        session.id,
        session.machineId,
        session.userId,
        t,
        trackMessageSend,
        touchSessionActivity,
      ]
    );

    const handleReorderQueueItem = useCallback(
      async (activeCid: string, overCid: string) => {
        const startedAtMs = getPerformanceNowMs();
        try {
          await reorderMessageQueueItem(activeCid, overCid);
          captureSessionEvent('session/queue_item_reordered', {
            duration_ms: getDurationSinceMs(startedAtMs),
            queue_item_id: activeCid,
            over_queue_item_id: overCid,
          });
        } catch (error) {
          console.error('Failed to reorder queued message', error);
          captureSessionEvent('session/queue_item_reorder_failed', {
            duration_ms: getDurationSinceMs(startedAtMs),
            queue_item_id: activeCid,
            over_queue_item_id: overCid,
            error_name: error instanceof Error ? error.name : typeof error,
            error_message: getErrorMessage(error),
          });
          toast.error(t('sessions.queueReorderError', 'Failed to reorder messages'), {
            description: getErrorMessage(error),
          });
          throw error;
        }
      },
      [captureSessionEvent, reorderMessageQueueItem, t]
    );

    const tryRemoveQueueItem = useCallback(
      async (itemId: string) => {
        try {
          await removeMessageQueueItem(itemId);
          captureSessionEvent('session/queue_item_removed', {
            queue_item_id: itemId,
          });
          return true;
        } catch (error) {
          console.error('Failed to remove queued message', error);
          captureSessionEvent('session/queue_item_remove_failed', {
            queue_item_id: itemId,
            error_name: error instanceof Error ? error.name : typeof error,
            error_message: getErrorMessage(error),
          });
          toast.error(t('sessions.queueRemoveError', 'Failed to remove message'), {
            description: getErrorMessage(error),
          });
          return false;
        }
      },
      [captureSessionEvent, removeMessageQueueItem, t]
    );

    const handleRemoveQueueItem = useCallback(
      async (cid: string) => {
        await tryRemoveQueueItem(cid);
      },
      [tryRemoveQueueItem]
    );

    const shouldHideHeader = hideHeader;

    const prBadge =
      canShowGitHubActions && latestPr ? (
        <PullRequestBadge
          pr={
            effectivePrDisplayStatus ? { ...latestPr, status: effectivePrDisplayStatus } : latestPr
          }
          size="md"
          onOpenTab={prLinkHandler}
        />
      ) : null;

    const localProjectId = useMemo(() => {
      const rawSessionProject = session.project;
      if (!rawSessionProject || rawSessionProject.kind !== 'local') {
        return null;
      }
      if (typeof rawSessionProject.localProjectId !== 'string') {
        return null;
      }
      const trimmed = rawSessionProject.localProjectId.trim();
      return trimmed ? (trimmed as LocalProjectId) : null;
    }, [session.project]);

    const localProjectRootPath = useMemo(() => {
      if (!isLocalSession || !localProjectId) {
        return null;
      }
      const rawPath = sessionMachineLocalProjects[localProjectId]?.rootPath;
      if (typeof rawPath !== 'string') {
        return null;
      }
      const trimmed = rawPath.trim();
      return trimmed || null;
    }, [isLocalSession, localProjectId, sessionMachineLocalProjects]);

    const worktreePath = useMemo(() => {
      if (!isLocalSession || !session.isWorktree) return null;
      return resolveSessionWorkspacePath({
        sessionId: session.id,
        ownerSessionId: session.parentSessionId,
        isWorktree: true,
        dotlodyPath: machineDotlodyPath,
        project: session.project,
        localProjectRootPath,
        repoFullName,
      });
    }, [
      isLocalSession,
      localProjectRootPath,
      machineDotlodyPath,
      repoFullName,
      session.id,
      session.isWorktree,
      session.parentSessionId,
      session.project,
    ]);
    const handleFilePathClick = useStableCallback((filePath: string) => {
      onFilePathClick?.(filePath);
    });
    const handleOpenHtmlAttachment = useStableCallback((file: SessionFilePayload): boolean => {
      const action = resolveSessionHtmlAttachmentAction({
        isLocalSession,
        sourcePath: file.sourcePath,
        connectionStatus: session.previewConnection?.status,
        candidateStatus: session.previewCandidate?.status,
      });
      switch (action.kind) {
        case 'open-local-file':
          if (!onOpenHtmlFile) return false;
          onOpenHtmlFile(action.sourcePath);
          return true;
        case 'open-existing-browser':
          if (!onOpenExistingBrowser) return false;
          onOpenExistingBrowser();
          return true;
        case 'confirm-reported-port':
          if (!onOpenBrowser) return false;
          remotePortAllowedRef.current = false;
          setPendingRemoteHtmlFile({ sessionId: session.id, fileName: file.fileName });
          return true;
        case 'fallback':
          return false;
      }
      return false;
    });
    const openInIdeTarget = useMemo(
      () =>
        resolveSessionOpenInIdePathTarget({
          worktreePath,
          localProjectRootPath,
        }),
      [localProjectRootPath, worktreePath]
    );
    const openInIdePath = openInIdeTarget?.path ?? null;
    const openInIdePathSource = openInIdeTarget?.source ?? null;
    const resolveOpenInIdePath = useCallback(async (): Promise<string | null> => {
      return openInIdePath;
    }, [openInIdePath]);

    const [pathLauncherPreference, setPathLauncherPreference] = useState(
      readStoredPathLauncherPreference
    );
    useEffect(() => {
      if (typeof window === 'undefined') return undefined;

      const refreshPreference = () => {
        setPathLauncherPreference(readStoredPathLauncherPreference());
      };
      const handleStorage = (event: StorageEvent) => {
        if (event.key === PATH_LAUNCHER_PREFERENCE_STORAGE_KEY) {
          refreshPreference();
        }
      };

      window.addEventListener(PATH_LAUNCHER_PREFERENCE_CHANGED_EVENT, refreshPreference);
      window.addEventListener('storage', handleStorage);
      return () => {
        window.removeEventListener(PATH_LAUNCHER_PREFERENCE_CHANGED_EVENT, refreshPreference);
        window.removeEventListener('storage', handleStorage);
      };
    }, []);

    const isElectronRendererForPathLaunch =
      typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;
    const electronPathLauncherPlatform =
      typeof window !== 'undefined' ? window.__LODY_PLATFORM__?.os : undefined;
    const launcherCandidates = useMemo(
      () =>
        getAvailablePathLauncherOptions({
          customLaunchers: pathLauncherPreference.customLaunchers,
          isElectron: isElectronRendererForPathLaunch,
          platform: electronPathLauncherPlatform,
        }),
      [
        electronPathLauncherPlatform,
        isElectronRendererForPathLaunch,
        pathLauncherPreference.customLaunchers,
      ]
    );
    const launcherProbes = useMemo(
      () =>
        isElectronRendererForPathLaunch && openInIdePath
          ? buildPathLauncherProbes(launcherCandidates, openInIdePath, electronPathLauncherPlatform)
          : null,
      [
        electronPathLauncherPlatform,
        isElectronRendererForPathLaunch,
        launcherCandidates,
        openInIdePath,
      ]
    );
    const [availableLauncherIds, setAvailableLauncherIds] = useState<ReadonlySet<string>>(
      () => (launcherProbes ? peekAvailablePathLaunchers(launcherProbes) : undefined) ?? new Set()
    );
    useEffect(() => {
      if (!launcherProbes) {
        setAvailableLauncherIds((prev) => (prev.size === 0 ? prev : new Set()));
        return undefined;
      }
      const cached = peekAvailablePathLaunchers(launcherProbes);
      if (cached) {
        setAvailableLauncherIds((prev) => (prev === cached ? prev : cached));
        return undefined;
      }
      const services = getIpcServices();
      if (!services) return undefined;

      let cancelled = false;
      void probePathLaunchersCached(
        (payload) => services.app.probePathLaunchers(payload),
        launcherProbes
      ).then(
        (availableIds) => {
          if (!cancelled) {
            setAvailableLauncherIds(availableIds);
          }
        },
        () => {
          // A failed probe must not advertise launchers whose presence could
          // not be established.
          if (!cancelled) setAvailableLauncherIds((prev) => (prev.size === 0 ? prev : new Set()));
        }
      );
      return () => {
        cancelled = true;
      };
    }, [launcherProbes]);
    const pathLauncherOptions = useMemo(
      () =>
        launcherCandidates.filter(
          (launcher) =>
            launcher.kind === 'custom' || availableLauncherIds.has(getPathLauncherId(launcher))
        ),
      [availableLauncherIds, launcherCandidates]
    );
    const shouldShowOpenInIdeButton = Boolean(openInIdePath) && pathLauncherOptions.length > 0;
    const selectedPathLauncher = useMemo(
      () =>
        resolveSelectedPathLauncher(pathLauncherPreference.selectedLauncherId, pathLauncherOptions),
      [pathLauncherOptions, pathLauncherPreference.selectedLauncherId]
    );
    const SelectedPathLauncherIcon = getPathLauncherIcon(selectedPathLauncher);

    const persistSelectedPathLauncher = useCallback(
      (launcherId: string) => {
        const nextPreference = { ...pathLauncherPreference, selectedLauncherId: launcherId };
        setPathLauncherPreference(nextPreference);
        writeStoredPathLauncherPreference(nextPreference);
      },
      [pathLauncherPreference]
    );

    const launchPathWithLauncher = useCallback(
      async (launcher: PathLauncherOption, analyticsEvent: string) => {
        const path = await resolveOpenInIdePath();
        if (!path) return;

        const launcherId = getPathLauncherId(launcher);
        try {
          const request = buildPathLauncherLaunchInput(
            launcher,
            path,
            electronPathLauncherPlatform
          );
          const analyticsProperties = {
            // Custom launcher ids are random uuids, so collapse them to a single
            // `custom` value to keep `ide_id` low-cardinality in analytics;
            // `launcher_kind` already distinguishes builtin vs custom.
            ide_id: launcher.kind === 'custom' ? 'custom' : launcherId,
            launcher_kind: launcher.kind,
            launch_method: request.kind,
            path_source: openInIdePathSource,
          };
          captureSessionEvent(analyticsEvent, analyticsProperties);

          // Launchers run entirely through the desktop bridge now (CLI spawn with
          // native protocol fallbacks); web no longer probes local apps.
          if (!getIpcServices()) {
            captureSessionEvent('session/open_in_ide_failed', {
              ...analyticsProperties,
              reason: 'native_bridge_unavailable',
            });
            toast.error(
              t(
                'sessions.pathLaunchUnsupported',
                'This launcher is only available in the desktop app'
              )
            );
            return;
          }

          const result = await executePathLauncher(launcher, path);
          if (!result.launched && result.error === 'launcher_not_approved') return;
          if (!result.launched) {
            captureSessionEvent('session/open_in_ide_failed', {
              ...analyticsProperties,
              error_message: result.error,
            });
            toast.error(t('sessions.pathLaunchFailed', 'Failed to open path'));
          }
        } catch (error) {
          captureSessionEvent('session/open_in_ide_failed', {
            ide_id: launcher.kind === 'custom' ? 'custom' : launcherId,
            launcher_kind: launcher.kind,
            path_source: openInIdePathSource,
            error_message: getErrorMessage(error),
          });
          toast.error(t('sessions.pathLaunchFailed', 'Failed to open path'));
        }
      },
      [
        captureSessionEvent,
        electronPathLauncherPlatform,
        openInIdePathSource,
        resolveOpenInIdePath,
        t,
      ]
    );

    const handleSelectPathLauncher = useCallback(
      async (launcher: PathLauncherOption) => {
        persistSelectedPathLauncher(getPathLauncherId(launcher));
        await launchPathWithLauncher(launcher, 'session/open_in_ide_selected');
      },
      [launchPathWithLauncher, persistSelectedPathLauncher]
    );

    const handleOpenInIde = useCallback(() => {
      void launchPathWithLauncher(selectedPathLauncher, 'session/open_in_ide_clicked');
    }, [launchPathWithLauncher, selectedPathLauncher]);

    const openInFileManagerLabel = resolveOpenFolderInFileManagerLabel(
      normalizeSessionFileActionPlatform(electronPathLauncherPlatform),
      t
    );
    const canOpenInFileManager = Boolean(openInIdePath) && isElectronRendererForPathLaunch;
    const handleOpenInFileManager = useCallback(async () => {
      const path = await resolveOpenInIdePath();
      if (!path) {
        toast.error(t('sessions.openFolder.failed', 'Could not open that folder'));
        return;
      }
      const analyticsProperties = { path_source: openInIdePathSource };
      captureSessionEvent('session/open_in_file_manager_clicked', analyticsProperties);
      const services = getIpcServices();
      if (!services) {
        captureSessionEvent('session/open_in_file_manager_failed', {
          ...analyticsProperties,
          reason: 'native_bridge_unavailable',
        });
        toast.error(
          t('sessions.pathLaunchUnsupported', 'This launcher is only available in the desktop app')
        );
        return;
      }
      try {
        const result = await services.app.openLocalPath(path);
        if (!result.opened) {
          captureSessionEvent('session/open_in_file_manager_failed', {
            ...analyticsProperties,
            error_message: result.error,
          });
          toast.error(t('sessions.openFolder.failed', 'Could not open that folder'));
        }
      } catch (error) {
        captureSessionEvent('session/open_in_file_manager_failed', {
          ...analyticsProperties,
          error_message: getErrorMessage(error),
        });
        toast.error(t('sessions.openFolder.failed', 'Could not open that folder'));
      }
    }, [captureSessionEvent, openInIdePathSource, resolveOpenInIdePath, t]);

    const handleCopyPath = useCallback(async () => {
      const path = await resolveOpenInIdePath();
      if (!path) {
        captureSessionEvent('session/path_copy_failed', {
          reason: 'missing_path',
        });
        toast.error(t('sessions.pathCopyFailed', 'Failed to copy path'));
        return;
      }
      try {
        await copyTextToClipboard(path);
        captureSessionEvent('session/path_copied', {
          path_source: openInIdePathSource,
        });
      } catch {
        captureSessionEvent('session/path_copy_failed', {
          reason: 'clipboard_error',
        });
        toast.error(t('sessions.pathCopyFailed', 'Failed to copy path'));
      }
    }, [copyTextToClipboard, captureSessionEvent, openInIdePathSource, resolveOpenInIdePath, t]);

    const handleOpenPathLauncherSettings = useCallback(() => {
      captureSessionEvent('session/open_in_ide_manage_clicked');
      openSettings('preferences');
    }, [captureSessionEvent, openSettings]);

    const handleCopySessionLink = useCallback(
      async (linkFormat: 'https' | 'deeplink' = 'https') => {
        try {
          if (!workspaceId || !workspaceSlug) throw new Error('Workspace is not ready');
          await copyTextToClipboard(
            linkFormat === 'deeplink'
              ? buildSessionLink({ sessionId: session.id, workspaceId })
              : buildAppSessionUrl(workspaceSlug, session.id)
          );
          captureSessionEvent('session/share_link_copied');
          toast.success(t('sessions.urlCopied', 'Session URL copied to clipboard'));
        } catch {
          captureSessionEvent('session/share_link_copy_failed');
          toast.error(t('sessions.shareFailed', 'Unable to share link'));
        }
      },
      [copyTextToClipboard, captureSessionEvent, t, session.id, workspaceId, workspaceSlug]
    );

    const headerGitHubActions = headerActionsSlot !== undefined ? headerActionsSlot : prBadge;

    const shouldReplaceComposerWithPermission = hasPendingPermissionRequest(
      liveSessionStatus ?? undefined,
      permissionSessionHistory
    );

    /* Shared header pieces used by both header variants. */
    const isLauncherPillVisible = () => (launcherPillRef.current?.getClientRects().length ?? 0) > 0;
    const headerLauncherActions = (
      <>
        {shouldShowOpenInIdeButton && isElectronRendererForPathLaunch && (
          <div ref={launcherPillRef} {...stylex.props(styles.headerPills)}>
            <button
              type="button"
              {...stylex.props(styles.headerLauncher, styles.headerLauncherPrimary)}
              onClick={handleOpenInIde}
            >
              <SelectedPathLauncherIcon {...stylex.props(styles.menuIcon)} />
              <span {...stylex.props(styles.headerLauncherLabel)}>
                {selectedPathLauncher.label}
              </span>
            </button>
            <Menu.Root>
              <Menu.Trigger
                render={
                  <button
                    type="button"
                    {...stylex.props(styles.headerLauncher, styles.headerLauncherSelect)}
                    aria-label={t('sessions.selectPathLauncher', 'Select launcher')}
                  >
                    <ChevronDown {...stylex.props(styles.menuCopyIcon)} />
                  </button>
                }
              />
              <Menu.Content align="end">
                <Menu.RadioGroup
                  value={getPathLauncherId(selectedPathLauncher)}
                  onValueChange={(launcherId) => {
                    const target = pathLauncherOptions.find(
                      (option) => getPathLauncherId(option) === launcherId
                    );
                    if (target) void handleSelectPathLauncher(target);
                  }}
                >
                  {pathLauncherOptions.map((launcher) => {
                    const launcherId = getPathLauncherId(launcher);
                    const LauncherIcon = getPathLauncherIcon(launcher);
                    return (
                      <Menu.RadioItem
                        key={launcherId}
                        value={launcherId}
                        icon={LauncherIcon}
                        indicator="check"
                        indicatorSide="end"
                      >
                        {launcher.label}
                      </Menu.RadioItem>
                    );
                  })}
                </Menu.RadioGroup>
                <Menu.Separator />
                <Menu.Item icon={FolderOpen} onClick={() => void handleOpenInFileManager()}>
                  {openInFileManagerLabel}
                </Menu.Item>
                {ACTION_OPTIONS.map((action) => (
                  <Menu.Item
                    key={action.id}
                    icon={action.Icon}
                    onClick={
                      action.id === 'copy-path'
                        ? () => {
                            void handleCopyPath();
                          }
                        : undefined
                    }
                  >
                    {t('sessions.copyPath', action.label)}
                  </Menu.Item>
                ))}
                {isElectronRendererForPathLaunch && (
                  <Menu.Item icon={Plus} onClick={handleOpenPathLauncherSettings}>
                    {t('sessions.managePathLaunchers', 'Add more…')}
                  </Menu.Item>
                )}
              </Menu.Content>
            </Menu.Root>
          </div>
        )}
      </>
    );
    const toolbarActions = toolbar?.actions;
    const headerSharing = toolbarActions ? toolbarActions.sharing : sharing;
    const headerShareWithTeam = toolbarActions ? toolbarActions.onShareWithTeam : onShareWithTeam;
    const headerShareAsImage = toolbarActions ? toolbarActions.onShareAsImage : onShareAsImage;
    const headerCopyConversation = toolbarActions
      ? toolbarActions.onCopyConversationHistory
      : hideMessageArea && onCopyConversationHistoryExternal
        ? onCopyConversationHistoryExternal
        : handleCopyConversationHistory;
    const headerForkAsText = toolbarActions
      ? toolbarActions.onForkAsText
      : hideMessageArea
        ? onForkAsTextExternal
        : handleForkAsText;
    const headerRenameAction = toolbarActions
      ? toolbarActions.onRequestRename
      : headerVariant === 'toolbar'
        ? onRequestRename
        : () => {
            setRenameDialogTarget({
              sessionId: session.id,
              initialTitle: session.title ?? '',
            });
          };
    const headerArchiveAction = toolbarActions ? toolbarActions.onArchiveSession : onArchiveSession;
    const headerRestoreAction = toolbarActions ? toolbarActions.onRestoreSession : onRestoreSession;
    const headerDeleteAction = toolbarActions ? toolbarActions.onDeleteSession : onDeleteSession;
    const headerOpenSearchAction = toolbarActions
      ? toolbarActions.onOpenSearch
      : hideMessageArea
        ? onOpenSearchExternal
        : openSearch;
    const headerForkAction = toolbarActions
      ? hasAgentSwitchedAfterLastCompletedAssistant
        ? undefined
        : toolbarActions.onForkSession
      : canForkFromMenu
        ? handleForkFromMenu
        : undefined;
    const headerIsForking = toolbarActions
      ? toolbarActions.forkingAssistantMessageId != null
      : forkingAssistantMessageId != null;
    const headerForkWorktreeAvailability = toolbarActions
      ? toolbarActions.forkWorktreeAvailability
      : forkWorktreeAvailability;
    const headerForkMenuOpen = toolbarActions
      ? toolbarActions.onForkWorktreeMenuOpen
      : onForkWorktreeMenuOpen;
    const headerCopyUrlAction = useCallback(() => {
      void (toolbarActions ? toolbarActions.onCopyUrl('https') : handleCopySessionLink('https'));
    }, [handleCopySessionLink, toolbarActions]);
    const headerCopyDeepLinkAction = useCallback(() => {
      void (toolbarActions
        ? toolbarActions.onCopyUrl('deeplink')
        : handleCopySessionLink('deeplink'));
    }, [handleCopySessionLink, toolbarActions]);
    const recoverCapacitySupported =
      Boolean(continuation.value?.recoverCapacity) ||
      session.agentType === 'codex' ||
      Boolean(
        session.agentConfigId &&
        committedSessionAgentConfig &&
        sessionMachine?.acpCapabilities?.[session.agentConfigId]?.rateLimits?.query === true &&
        canShowSubscriptionRateLimits({
          cliType: session.cliType,
          agentType: session.agentType,
          config: committedSessionAgentConfig,
          capability: sessionMachine?.acpCapabilities?.[session.agentConfigId]?.rateLimits,
        })
      );
    const sessionStatusHandlers = useMemo(() => {
      const canMutateStatus = statusViewWritable && headerSharing?.access !== 'read';
      if (!canMutateStatus) return null;
      return {
        onSettle: () =>
          settleSessionWithConfirmation(session.id).then(() => undefined, reportStatusActionError),
        onMoveToFocus: () =>
          moveToFocusWithConfirmation(session.id).then(() => undefined, reportStatusActionError),
        onSnooze: (snoozedUntil: number) =>
          snoozeSessionWithConfirmation(session.id, snoozedUntil).then(
            () => undefined,
            reportStatusActionError
          ),
      };
    }, [
      headerSharing?.access,
      moveToFocusWithConfirmation,
      session.id,
      settleSessionWithConfirmation,
      snoozeSessionWithConfirmation,
      statusViewWritable,
    ]);
    const slashHubSessionActions = useMemo<SlashHubSessionActions>(() => {
      const readOnlySession = headerSharing?.access === 'read';
      const onCopyMarkdown =
        !slashExportReason && headerCopyConversation ? headerCopyConversation : undefined;
      if (session.isArchived) {
        return {
          isArchived: true,
          onCopyMarkdown,
          onUnarchive: !readOnlySession ? headerRestoreAction : undefined,
          onDelete: !readOnlySession ? headerDeleteAction : undefined,
        };
      }

      const currentParentId = resolveSidebarLogicalParentRowId(session);
      const aiTitleAction = !readOnlySession
        ? resolveSessionAiTitleAction({
            runtime,
            machineId: session.machineId,
            machineMeta: sessionMachine,
            machineOnlineStatus: sessionMachineOnlineStatus,
            fallbackUserId: session.userId,
            isArchived: false,
            t,
          })
        : undefined;
      const aiRename =
        aiTitleAction?.status === 'unavailable'
          ? { status: 'unavailable' as const, reason: aiTitleAction.reason }
          : aiTitleAction?.status === 'available'
            ? {
                status: 'available' as const,
                onRun: async () => {
                  const targetSessionId = session.id;
                  const initialTitle = session.title ?? '';
                  if (aiRenamingSessionIdsRef.current.has(targetSessionId)) return;
                  aiRenamingSessionIdsRef.current.add(targetSessionId);
                  const toastId = toast.info(
                    t('slashHub.session.aiRenaming', 'Generating conversation title…')
                  );
                  try {
                    const nextTitle = await aiTitleAction.onGenerate(targetSessionId);
                    const latest = latestSessionRef.current;
                    if (
                      latest.id === targetSessionId &&
                      (latest.isArchived || (latest.title ?? '') !== initialTitle)
                    ) {
                      toast.dismiss(toastId);
                      return;
                    }
                    await updateSessionTitle(targetSessionId, nextTitle);
                    toast.success(
                      t('slashHub.session.aiRenameSuccess', 'Renamed to "{{title}}"', {
                        title: nextTitle,
                      }),
                      { id: toastId }
                    );
                  } catch (error) {
                    toast.error(formatAiTitleCatchError(error, t), { id: toastId });
                  } finally {
                    aiRenamingSessionIdsRef.current.delete(targetSessionId);
                  }
                },
              }
            : undefined;

      const parent =
        !readOnlySession && !session.parentSessionId
          ? {
              onOpenPicker: () =>
                openParentPickerForSlash({
                  sessionId: session.id,
                  sessionTitle: session.title ?? '',
                  onSelectParent: async (_id, parentId) => {
                    await setSessionParentConversation(session.id, parentId);
                  },
                }),
              ...(currentParentId
                ? {
                    onDetach: () =>
                      Promise.resolve(setSessionParentConversation(session.id, null)).catch(
                        (error: unknown) => {
                          toast.error(error instanceof Error ? error.message : String(error));
                        }
                      ),
                  }
                : {}),
            }
          : undefined;

      const autoDelivery =
        autoDeliveryActionState && !readOnlySession
          ? !autoDeliveryActionState.available || continuation.busy
            ? {
                status: 'disabled' as const,
                enabled: autoDeliveryActionState.active,
                reason: !autoDeliveryActionState.available
                  ? formatAutoDeliveryDisabledReason(autoDeliveryActionState.disabledReason, t)
                  : undefined,
              }
            : autoDeliveryActionState.active
              ? {
                  status: 'on' as const,
                  onDisable: () => {
                    void continuation.setAutoDeliver(false);
                  },
                }
              : {
                  status: 'off' as const,
                  onStart: () => setAutoDeliveryDialogOpen(true),
                }
          : undefined;

      const { baseBranch, trimmedWorkspacePath, showBaseBranchContext, hasSessionInfo } =
        resolveSessionInfoFields({
          session,
          localProjectRootPath: resolvedLocalProjectMeta?.rootPath,
          workspacePath: sessionWorkspacePath,
          machineName: sessionMachine?.name,
          hasPullRequest: Boolean(latestPr),
          hasSharing: Boolean(headerSharing),
          hasOwner: Boolean(ownerMenuState),
        });

      const fork =
        !readOnlySession && !slashRpcReason && headerForkAction
          ? {
              isForking: headerIsForking,
              options: getSessionForkDestinationOptions(
                t,
                headerForkWorktreeAvailability ?? 'hidden'
              ).map((opt) => ({
                id: opt.id,
                label: opt.label,
                description: opt.description,
                disabled: opt.disabled,
                status: opt.status,
              })),
              onPrepare: headerForkMenuOpen,
              onFork: headerForkAction,
            }
          : undefined;

      const automation =
        !readOnlySession && continuation.value
          ? {
              disabled: continuation.busy || continuation.settingsUnavailable,
              items: SESSION_CONTINUATION_TWEAK_ROWS.flatMap((row) => {
                if (row.key === 'autoDeliver') return [];
                const tweakKey = row.key;
                return [
                  {
                    key: tweakKey,
                    label: t(row.titleKey, row.title),
                    description: t(row.descriptionKey, row.description),
                    enabled: continuation.value![tweakKey],
                    disabledReason:
                      tweakKey === 'recoverCapacity' && !recoverCapacitySupported
                        ? t(
                            'sessions.continuation.quotaUnavailable',
                            'Quota recovery support could not be confirmed for this provider.'
                          )
                        : undefined,
                    onToggle: (next: boolean) => continuation.setTweak(tweakKey, next),
                  },
                ];
              }),
            }
          : undefined;

      const teamShareState =
        !readOnlySession &&
        headerSharing &&
        !slashSharingReason &&
        headerSharing.visibility !== 'team'
          ? resolveTeamShareState(headerSharing, headerShareWithTeam, t)
          : null;
      const share = !readOnlySession
        ? {
            onPublicLink:
              publicShareWorkspaceId && !slashSharingReason
                ? () => setPublicShareSessionId(session.id)
                : undefined,
            team: teamShareState
              ? teamShareState.disabled || !headerShareWithTeam
                ? { status: 'disabled' as const, label: teamShareState.label }
                : {
                    status: 'available' as const,
                    label: teamShareState.label,
                    onShare: headerShareWithTeam,
                  }
              : undefined,
            image: slashExportReason
              ? { status: 'unavailable' as const, reason: slashExportReason }
              : headerShareAsImage
                ? { status: 'available' as const, onRun: headerShareAsImage }
                : undefined,
          }
        : undefined;

      const copy = {
        onCopyMarkdown,
        path: trimmedWorkspacePath
          ? {
              status: 'available' as const,
              onRun: () =>
                copySessionValueWithToast(
                  copyTextToClipboard,
                  trimmedWorkspacePath,
                  t('sessions.workspacePathCopied', 'Session workspace path copied to clipboard'),
                  t
                ),
            }
          : !readOnlySession
            ? {
                status: 'unavailable' as const,
                reason: t('sessions.copyPathUnavailable', 'Workspace path unavailable'),
              }
            : undefined,
        onCopyBaseBranch: showBaseBranchContext
          ? () =>
              copySessionValueWithToast(
                copyTextToClipboard,
                baseBranch,
                t('sessions.baseBranchCopied', 'Base branch name copied to clipboard'),
                t
              )
          : undefined,
        onCopyUrl: headerCopyUrlAction,
        onCopyDeepLink: headerCopyDeepLinkAction,
      };

      const openInIdeOptions =
        shouldShowOpenInIdeButton && isElectronRendererForPathLaunch
          ? pathLauncherOptions.map((launcher) => ({
              id: getPathLauncherId(launcher),
              label: t('sessions.openInIde', 'Open in {{name}}', { name: launcher.label }),
              onOpen: () => {
                void handleSelectPathLauncher(launcher);
              },
            }))
          : undefined;
      const openIn =
        (openInIdeOptions && openInIdeOptions.length > 0) || canOpenInFileManager
          ? {
              ideOptions: openInIdeOptions,
              fileManager: canOpenInFileManager
                ? {
                    label: openInFileManagerLabel,
                    onOpen: () => {
                      void handleOpenInFileManager();
                    },
                  }
                : undefined,
            }
          : undefined;

      const openedChildren = openedByRelations?.opened ?? [];
      const relations =
        openedByRelations && (openedByRelations.openedBy || openedChildren.length > 0)
          ? {
              openedBy: openedByRelations.openedBy
                ? {
                    title: openedByRelations.openedBy.title,
                    onOpen: openedByRelations.openedBy.target
                      ? () => openedByRelations.onOpenSession(openedByRelations.openedBy!.target!)
                      : undefined,
                  }
                : undefined,
              opened: openedChildren.map((child) => ({
                id: child.sessionId,
                title: child.title,
                onOpen: child.target
                  ? () => openedByRelations.onOpenSession(child.target!)
                  : undefined,
              })),
            }
          : undefined;

      return {
        isArchived: false,
        getStatusGroup: () => resolveSessionStatusGroup(session),
        onSettle: sessionStatusHandlers?.onSettle,
        onMoveToFocus: sessionStatusHandlers?.onMoveToFocus,
        snooze: sessionStatusHandlers
          ? {
              onSnooze: sessionStatusHandlers.onSnooze,
              onOpenCustom: () =>
                setSlashCustomSnoozeTarget({
                  sessionId: session.id,
                  title: session.title ?? '',
                }),
            }
          : undefined,
        onOpenInfo:
          !shouldHideHeader && hasSessionInfo ? () => setSessionInfoOpen(true) : undefined,
        fullWidth: {
          enabled: conversationWide,
          onToggle: () => setConversationWide(!conversationWide),
        },
        pin: sessionStatusHandlers
          ? {
              enabled: isDefaultSessionPin(session),
              onToggle: () =>
                setSessionPinned(session.id, !isDefaultSessionPin(session)).catch(
                  reportStatusActionError
                ),
            }
          : undefined,
        onMarkUnread: !readOnlySession
          ? () => markSessionUnread(session.id).catch(reportStatusActionError)
          : undefined,
        onOpenSearch: headerOpenSearchAction,
        fork,
        automation,
        share,
        copy,
        openIn,
        relations,
        parent,
        onArchive: !readOnlySession ? headerArchiveAction : undefined,
        onRename:
          !readOnlySession && headerRenameAction ? () => void headerRenameAction() : undefined,
        aiRename,
        autoDelivery,
      };
    }, [
      autoDeliveryActionState,
      canOpenInFileManager,
      continuation,
      conversationWide,
      copyTextToClipboard,
      handleOpenInFileManager,
      handleSelectPathLauncher,
      headerArchiveAction,
      headerCopyConversation,
      headerCopyDeepLinkAction,
      headerCopyUrlAction,
      headerDeleteAction,
      headerForkAction,
      headerForkMenuOpen,
      headerForkWorktreeAvailability,
      headerIsForking,
      headerOpenSearchAction,
      headerRenameAction,
      headerRestoreAction,
      headerShareAsImage,
      headerShareWithTeam,
      headerSharing,
      isElectronRendererForPathLaunch,
      latestPr,
      markSessionUnread,
      openInFileManagerLabel,
      openParentPickerForSlash,
      openedByRelations,
      ownerMenuState,
      pathLauncherOptions,
      publicShareWorkspaceId,
      recoverCapacitySupported,
      resolvedLocalProjectMeta?.rootPath,
      runtime,
      session,
      sessionMachine,
      sessionMachineOnlineStatus,
      sessionStatusHandlers,
      sessionWorkspacePath,
      setConversationWide,
      setSessionParentConversation,
      setSessionPinned,
      shouldHideHeader,
      shouldShowOpenInIdeButton,
      slashExportReason,
      slashRpcReason,
      slashSharingReason,
      t,
      updateSessionTitle,
    ]);
    const slashHubCloudMachine = useMemo(
      () =>
        buildSlashHubCloudMachinePower({
          machineId: session.machineId,
          machineName: sessionMachine?.name,
          cloudMachine: sessionCloudMachine,
          displayState: sessionCloudDisplay?.displayState,
          workspaceRole,
          powerActions: cloudMachinePowerActions,
          disabled: headerSharing?.access === 'read',
        }),
      [
        cloudMachinePowerActions,
        headerSharing?.access,
        session.machineId,
        sessionCloudDisplay?.displayState,
        sessionCloudMachine,
        sessionMachine?.name,
        workspaceRole,
      ]
    );
    const headerMenuNode = (
      <SessionHeaderMenu
        key={`${workspaceId}:${session.id}`}
        infoOpen={sessionInfoOpen}
        onInfoOpenChange={setSessionInfoOpen}
        onRequestCustomSnooze={setSlashCustomSnoozeTarget}
        onOpenPublicShare={
          publicShareWorkspaceId ? () => setPublicShareSessionId(session.id) : undefined
        }
        session={session}
        continuationTweaks={
          continuation.value ? (
            <SessionContinuationTweaks
              value={continuation.value}
              onChange={continuation.setTweak}
              disabled={continuation.busy || continuation.settingsUnavailable}
              unavailable={continuation.settingsUnavailable}
              capabilities={{
                recoverCapacity: {
                  supported: recoverCapacitySupported,
                  reason: t(
                    'sessions.continuation.quotaUnavailable',
                    'Quota recovery support could not be confirmed for this provider.'
                  ),
                },
                autoDeliver: {
                  supported: true,
                },
              }}
              autoDeliverOptions={continuation.autoDeliverOptions}
              onAutoDeliverOptionsChange={continuation.setAutoDeliver}
            />
          ) : undefined
        }
        localProjectMeta={resolvedLocalProjectMeta}
        workspacePath={sessionWorkspacePath}
        machineName={sessionMachine?.name}
        onForkAsText={headerForkAsText}
        onCopyConversationHistory={headerCopyConversation}
        onCopyUrl={headerCopyUrlAction}
        onCopyDeepLink={headerCopyDeepLinkAction}
        sharing={headerSharing}
        onShareWithTeam={headerShareWithTeam}
        onShareAsImage={headerShareAsImage}
        onOpenSearch={headerOpenSearchAction}
        onFork={headerForkAction}
        isForking={headerIsForking}
        forkWorktreeAvailability={headerForkWorktreeAvailability}
        onForkMenuOpen={headerForkMenuOpen}
        onRename={headerRenameAction}
        onSetParentConversation={
          headerSharing?.access !== 'read' && !session.parentSessionId && !session.isArchived
            ? (parentConversationId) =>
                setSessionParentConversation(session.id, parentConversationId)
            : undefined
        }
        onSnooze={sessionStatusHandlers?.onSnooze}
        onSettle={sessionStatusHandlers?.onSettle}
        onMoveToFocus={sessionStatusHandlers?.onMoveToFocus}
        owner={ownerMenuState}
        openedByRelations={openedByRelations}
        onArchive={headerArchiveAction}
        onRestore={headerRestoreAction}
        onDelete={headerDeleteAction}
        isLauncherPillVisible={isLauncherPillVisible}
        pullRequest={
          latestPr
            ? {
                url: latestPr.url,
                number: latestPrNumber ?? null,
                status: effectivePrDisplayStatus ?? latestPr.status,
                onOpen: openLatestPr,
              }
            : undefined
        }
        openInIde={
          shouldShowOpenInIdeButton && isElectronRendererForPathLaunch
            ? {
                options: pathLauncherOptions,
                selected: selectedPathLauncher,
                onOpen: handleOpenInIde,
                onSelect: (launcher) => {
                  void handleSelectPathLauncher(launcher);
                },
              }
            : undefined
        }
        openInFileManager={
          canOpenInFileManager
            ? {
                label: openInFileManagerLabel,
                onOpen: () => {
                  void handleOpenInFileManager();
                },
              }
            : undefined
        }
        t={t}
      />
    );
    // One header control carries both access axes. It survives an absent
    // `sharing` — a solo workspace resolves no team visibility but can still
    // publish — and an absent editor, which is the local build.
    const headerPublicShare = publicShareWorkspaceId
      ? {
          status: publicShareStatus,
          // The panel hosts the editor itself; the `⋯` menu's "Share" still opens the dialog.
          renderEditor: ({ onClose, onBusyChange }: SessionShareEditorContext) => (
            <SessionShareEditorPanel
              workspaceId={publicShareWorkspaceId}
              session={session}
              onClose={onClose}
              onBusyChange={onBusyChange}
            />
          ),
        }
      : undefined;
    // What leaves the conversation: the same handlers as the `⋯` menu's Copy
    // submenu and "Share as image…". Path and base branch describe the working
    // directory, not the conversation, so they stay in `⋯` only.
    const headerExportActions: SessionAccessAction[] = [
      {
        id: 'copy-markdown',
        label: t('sessions.copyAsMarkdown', 'Copy as Markdown'),
        icon: Copy,
        onSelect: () => headerCopyConversation?.(),
      },
      ...(headerShareAsImage
        ? [
            {
              id: 'share-image',
              label: t('sessions.shareAsImage', 'Share as image…'),
              icon: Image,
              onSelect: headerShareAsImage,
            },
          ]
        : []),
    ];
    const headerAccessNode =
      !isMobile && (headerSharing || headerPublicShare) ? (
        <div {...stylex.props(styles.headerPills)}>
          <SessionAccessControl
            state={headerSharing}
            onShareWithTeam={headerShareWithTeam}
            publicShare={headerPublicShare}
            onCopyLink={() => handleCopySessionLink()}
            exportActions={headerExportActions}
          />
        </div>
      ) : null;
    const headerArchivedNode = session.isArchived === true ? <SessionArchivedBadge /> : null;

    const toolbarNode = (
      <ErrorBoundary name="SessionChatHeader" variant="inline" resetKeys={[session.id]}>
        <div {...stylex.props(styles.toolbarHeader)}>
          {headerLauncherActions}
          {headerArchivedNode}
          {headerAccessNode}
          {headerMenuNode}
          {toolbar ? toolbar.endSlot : headerEndSlot}
        </div>
      </ErrorBoundary>
    );

    return (
      <PrLinkProvider onOpenPrTab={markdownPrLinkHandler} canOpenPrTab={canOpenTargetInApp}>
        <SessionLinkProvider enabled={!!onNavigateSession}>
          {plaintextCopyConfirmation}
          {autoDeliveryOn ? (
            <AutoDeliveryDialog
              open={autoDeliveryDialogOpen}
              mode="manage"
              provider={autoDeliveryProvider}
              initialOptions={continuation.autoDeliverOptions}
              openPullRequests={autoDeliveryOpenPullRequests}
              busy={continuation.busy}
              onOpenChange={setAutoDeliveryDialogOpen}
              onSave={(options) => continuation.setAutoDeliver(options)}
              onTurnOff={() => continuation.setAutoDeliver(false)}
            />
          ) : (
            <AutoDeliveryDialog
              open={autoDeliveryDialogOpen}
              mode="start"
              provider={autoDeliveryProvider}
              initialOptions={continuation.autoDeliverOptions}
              prState={
                autoDeliveryOpenPullRequests.length > 0
                  ? {
                      kind: 'linked',
                      openPullRequests: autoDeliveryOpenPullRequests as [
                        (typeof autoDeliveryOpenPullRequests)[number],
                        ...(typeof autoDeliveryOpenPullRequests)[number][],
                      ],
                    }
                  : hasChanges
                    ? {
                        kind: 'no-pr-has-changes',
                        onCreatePrOnly: handleCreatePr,
                        createPrDisabled: !sessionDocReady || isAgentBusy,
                      }
                    : { kind: 'no-pr-no-changes' }
              }
              busy={continuation.busy}
              onOpenChange={setAutoDeliveryDialogOpen}
              onStart={(options) => continuation.setAutoDeliver(options)}
            />
          )}
          {toolbar?.container &&
            createPortal(
              <SessionConversationPage className={toolbar.className} hideMessageArea>
                {toolbarNode}
              </SessionConversationPage>,
              toolbar.container
            )}
          {isVisible &&
            !preparingWindow &&
            onOpenBrowser &&
            (!browserActionSession || browserActionSession.id === session.id) && (
              <SessionPreviewPreload
                session={session}
                preview={sessionDoc.preview as SessionPreviewDocState | undefined}
              />
            )}
          {isVisible &&
            sessionDocReady &&
            (sessionHistory.length > 0 || (sessionHistoryLength === 0 && sessionDocSynced)) && (
              <span
                hidden
                data-window-session-ready={session.id}
                data-window-requires-stream={sessionHistoryLength > 0 ? 'true' : undefined}
              />
            )}
          <SessionConversationPage
            className={className}
            dropActive={imageDropZone.isActive || sessionMentionOverlay}
            dropKind={sessionMentionOverlay ? 'session-mention' : 'files'}
            hideMessageArea={hideMessageArea}
            {...pageDropHandlers}
          >
            {/* The outline must centre in the whole conversation page, not only
              the flex area left after the composer takes its height. */}
            <div ref={setOutlineOverlayRoot} {...stylex.props(styles.pageOutlineOverlay)} />
            {!shouldHideHeader &&
              (headerVariant === 'toolbar' ? (
                /* Compact toolbar for the merged desktop tab row: right-side
                 controls only — no title (the context strip owns identity) and
                 no PR badge (the strip owns PR). */
                toolbarNode
              ) : (
                <ErrorBoundary name="SessionChatHeader" variant="inline" resetKeys={[session.id]}>
                  <SessionConversationPageHeader
                    startSlot={headerStartSlot}
                    titleSlot={
                      <SessionProjectInfo
                        session={session}
                        isLoading={shouldShowTitleLoading}
                        isSyncing={effectiveTitleSyncing}
                        isMachineOffline={sessionMachineOnlineStatus === 'offline'}
                        t={t}
                        localProjectMeta={resolvedLocalProjectMeta}
                      />
                    }
                    desktopActionsSlot={
                      <div
                        {...stylex.props(
                          styles.desktopHeaderActions,
                          isMobile && styles.hiddenHeaderActions
                        )}
                      >
                        {headerLauncherActions}
                        {headerGitHubActions}
                        {headerArchivedNode}
                        {headerAccessNode}
                      </div>
                    }
                    menuSlot={headerMenuNode}
                    endSlot={headerEndSlot}
                    nativeApp={isNativeApp}
                    reserveMacTrafficLightInset={
                      !isNativeApp &&
                      Boolean(headerStartSlot) &&
                      isMacOSElectronRenderer() &&
                      !isElectronFullscreen
                    }
                  />
                </ErrorBoundary>
              ))}
            {subHeader}
            {hideMessageArea ? null : (
              <>
                <SessionPin
                  pinnedHistoryId={pinnedHistoryId}
                  pinnedMessage={pinnedMessage}
                  onUnpin={handleUnpin}
                  onScrollToMessage={handleScrollToMessage}
                />
                <SessionSearchProvider value={searchContextValue}>
                  <SessionPinContext.Provider value={pinContextValue}>
                    {/* Message area */}
                    <MessageQuoteAction
                      root={foldMessageArea}
                      enabled={
                        isVisible &&
                        !session.isArchived &&
                        !shareSelection.active &&
                        !shouldReplaceComposerWithPermission
                      }
                      onQuote={(text) => inputAreaRef.current?.addMessageQuote(text) ?? false}
                    />
                    <div
                      ref={setMessageArea}
                      {...stylex.props(styles.messageArea)}
                      style={
                        horizontalFold ? { maxHeight: horizontalFold.messageHeight } : undefined
                      }
                    >
                      {isSearchOpen ? (
                        <SessionSearchBar
                          query={searchQuery}
                          currentIndex={activeSearchResultIndex}
                          totalCount={searchResults.length}
                          inputRef={searchInputRef}
                          onQueryChange={handleSearchQueryChange}
                          onPrevious={() => moveToSearchResult('previous')}
                          onNext={() => moveToSearchResult('next')}
                          onClose={closeSearch}
                          t={t}
                        />
                      ) : null}
                      <ErrorBoundary
                        name="SessionChatStream"
                        variant="section"
                        resetKeys={[session.id]}
                        fallbackRender={(props) => <MessageListErrorFallback {...props} />}
                      >
                        {/* Key forces remount on session change, preventing scroll state bleed between sessions */}
                        <MessageSendStatusContext.Provider value={sendingMessageIds}>
                          <MessageSelectionContext.Provider value={shareSelection.context}>
                            <SessionAgentFileLinkMenuProvider
                              session={session}
                              workspaceId={workspaceId}
                              isVisible={isVisible}
                            >
                              <ExternalLinkBrowserProvider
                                onOpenUrl={onOpenBrowserUrl}
                                canOpenManagedPreview={canOpenBrowserLoopbackUrl}
                              >
                                <GenuiDiagnosticsContext.Provider value={genuiDiagnostics.record}>
                                  <GenuiStateContext.Provider value={genuiStateTracker.record}>
                                    <GenuiCapabilitiesContext.Provider value={genuiCapabilities}>
                                    <SessionChatStream
                                      key={session.id}
                                      ref={chatStreamRef}
                                      sessionId={session?.id}
                                      workspaceId={workspaceId}
                                      showSenderIdentity={isMultiMember}
                                      view={conversationView}
                                      isVisible={isVisible}
                                      unreadEntry={unreadEntry}
                                      sessionCreatedAt={session?.createdAt}
                                      dividerLabel={sessionDividerLabel}
                                      {...stylex.props(styles.stream)}
                                      leadingContent={openedByConversationStart}
                                      emptyState={chatStreamEmptyState}
                                      trailingContent={
                                        unsentFirstMessage ? undefined : (
                                          <>
                                            {pendingMessages.trailingContent}
                                            {autoDeliveryStatus || continuation.views.length > 0 ? (
                                              // The stream's trailing row is full-bleed, so the
                                              // automation notes mount one shared conversation column.
                                              <ConversationColumn
                                                {...stylex.props(styles.continuationNotesColumn)}
                                              >
                                                {autoDeliveryStatus ? (
                                                  <SessionAutoDeliveryNote
                                                    status={autoDeliveryStatus}
                                                    now={continuationNow}
                                                    compact={isMobile}
                                                    busy={continuation.busy}
                                                    options={continuation.autoDeliverOptions}
                                                    onOptionsChange={
                                                      continuation.supported
                                                        ? (next) =>
                                                            void continuation.setAutoDeliver(next)
                                                        : undefined
                                                    }
                                                    onTurnOff={
                                                      continuation.supported
                                                        ? () =>
                                                            void continuation.setAutoDeliver(false)
                                                        : undefined
                                                    }
                                                    onDismiss={
                                                      continuation.supported
                                                        ? () =>
                                                            void continuation.setAutoDeliver(false)
                                                        : undefined
                                                    }
                                                    onResume={() => {
                                                      void setTreeCollaborationStopped(
                                                        session.id,
                                                        false
                                                      )
                                                        .then(continuation.refresh)
                                                        .catch(() =>
                                                          toast.error(
                                                            t('sessions.relations.controlFailed')
                                                          )
                                                        );
                                                    }}
                                                  />
                                                ) : null}
                                                {continuation.views.map((view) => (
                                                  <SessionContinuationNote
                                                    key={view.id}
                                                    view={
                                                      continuation.error
                                                        ? { ...view, block: 'unavailable' }
                                                        : view
                                                    }
                                                    now={continuationNow}
                                                    compact={isMobile}
                                                    statusUnavailable={continuation.error}
                                                    onCancel={continuation.cancel}
                                                    onResume={() => {
                                                      void setTreeCollaborationStopped(
                                                        session.id,
                                                        false
                                                      )
                                                        .then(continuation.refresh)
                                                        .catch(() =>
                                                          toast.error(
                                                            t('sessions.relations.controlFailed')
                                                          )
                                                        );
                                                    }}
                                                  />
                                                ))}
                                              </ConversationColumn>
                                            ) : null}
                                          </>
                                        )
                                      }
                                      localUserMessages={pendingMessages.localUserMessages}
                                      agentActivityLabel={agentActivityLabel}
                                      agentActivityTone={agentActivityTone}
                                      agentActivityShimmer={agentActivityShimmer}
                                      liveTurnActivity={liveTurnActivity}
                                      historyLive={historyLive}
                                      presenceLastOutputAt={presenceLastOutputAt}
                                      onFileDiffClick={onFileDiffClick}
                                      onFilePathClick={
                                        onFilePathClick ? handleFilePathClick : undefined
                                      }
                                      onOpenHtmlFile={handleOpenHtmlAttachment}
                                      onOpenFileAttachment={onOpenFileAttachment}
                                      onAnnotateImage={
                                        isArchivedSession ? undefined : handleAnnotateImage
                                      }
                                      messageFileDiffEntriesByTurn={messageFileDiffEntriesByTurn}
                                      assistantActions={assistantQuickActions}
                                      assistantActionsMessageId={
                                        latestCompletedProposedPlan?.entryId
                                      }
                                      onCopyContext={(messageId) => {
                                        void handleCopyConversationHistory(messageId);
                                      }}
                                      onForkAsText={(messageId) => {
                                        void handleForkAsText(messageId);
                                      }}
                                      onForkLastAssistant={onForkLastAssistant}
                                      forkDraftUserId={currentUser?.id}
                                      forkWorktreeAvailability={forkWorktreeAvailability}
                                      onForkWorktreeMenuOpen={onForkWorktreeMenuOpen}
                                      onEditLastUser={
                                        editableLastUserMessageId ? handleEditLastUser : undefined
                                      }
                                      editMentionContext={editMentionContext}
                                      onResendUndelivered={handleResendUndelivered}
                                      capacityRetry={capacityRetry ?? undefined}
                                      forkingAssistantMessageId={forkingAssistantMessageId}
                                      onNavigateSession={onNavigateSession}
                                      conversationFontSize={conversationFontSize}
                                      suppressStickyAutoScrollRef={suppressStickyAutoScrollRef}
                                      outlineOverlayRoot={outlineOverlayRoot}
                                    />
                                    </GenuiCapabilitiesContext.Provider>
                                  </GenuiStateContext.Provider>
                                </GenuiDiagnosticsContext.Provider>
                              </ExternalLinkBrowserProvider>
                            </SessionAgentFileLinkMenuProvider>
                          </MessageSelectionContext.Provider>
                        </MessageSendStatusContext.Provider>
                      </ErrorBoundary>
                    </div>

                    <div
                      data-horizontal-fold-lower
                      style={
                        horizontalFold
                          ? {
                              position: 'absolute',
                              left: 0,
                              right: 0,
                              bottom: 0,
                              top: horizontalFold.lowerTop,
                              display: 'flex',
                              flexDirection: 'column',
                              justifyContent: 'flex-end',
                              minHeight: 0,
                            }
                          : { display: 'contents' }
                      }
                    >
                      {/* Requests and their editor must survive virtual row eviction. */}
                      {workspaceId && (
                        <div {...stylex.props(styles.shareRequestsScroller)}>
                          <ConversationColumn xstyle={styles.shareRequestsColumn}>
                            <SessionShareRequestCards
                              workspaceId={workspaceId}
                              session={session}
                              isVisible={isVisible}
                            />
                          </ConversationColumn>
                        </div>
                      )}

                      {/* The one place a pending permission request is answered; it stands in for the composer. */}
                      <FloatingPermissionRequest
                        onRespond={() => {
                          void ensureCloudMachineAwake(session.machineId, { reason: 'send' });
                        }}
                        onResolved={(requestId, kind, outcome, turnId) => {
                          if (workspaceId) {
                            const { workspace, session: ref } = eventRefs(workspaceId, session);
                            clientPluginEvents.publish('session.interaction.resolved', {
                              ...eventRefs(workspaceId, session),
                              requestId,
                              kind,
                              outcome: pluginInteractionOutcome(outcome),
                              turnId,
                            });
                            clientPluginEvents.publish('ui.interaction.resolved', {
                              workspace,
                              session: ref,
                              requestId,
                              kind,
                            });
                          }
                        }}
                        liftAboveKeyboard={isMobile}
                        sessionId={session.id}
                        sessionStatus={liveSessionStatus ?? undefined}
                        sessionHistory={permissionSessionHistory}
                        onStop={() => {
                          void handleStop();
                        }}
                      />

                      {/* Notification permission prompt - shown when session becomes idle (turn completed) */}
                      {/* TODO(analytics): session/notification_prompt_shown|_permission_granted|_permission_denied.
                      Visibility + enable/dismiss live inside NotificationPermissionPrompt (owned elsewhere)
                      and the actual grant/deny resolves on the settings page, so these must be emitted from
                      that component via onShown/onEnableClicked/onDismissed callbacks (see crossFileNeeds). */}
                      <NotificationPermissionPrompt
                        sessionCompleted={session.status?.type === 'idle' && !isSessionWorking}
                      />

                      {/* Session info bar (desktop AND mobile): the canonical
                      cluster + fixed stage row merging status, goal, schedule,
                      and work context, glued to the composer shell. It
                      replaced the mobile status strip / goal banner /
                      in-composer scheduled panel. */}
                      <SessionInfoBar
                        status={statusStripState}
                        machine={
                          sessionMachine
                            ? {
                                machineId: session.machineId,
                                name: sessionMachine.name,
                                ownerName: workspaceMembers.find(
                                  (member) => member.userId === sessionMachine.ownerUserId
                                )?.name,
                                isOwn:
                                  !!currentUser?.id &&
                                  sessionMachine.ownerUserId === currentUser.id,
                                isCurrent: localMachineId ? isLocalSession : undefined,
                                onlineStatus: sessionMachineOnlineStatus,
                                cloud: sessionCloudDisplay,
                              }
                            : null
                        }
                        compactMachineInfo={isMobile}
                        onWakeCloudMachine={
                          sessionCloudMachine ? handleWakeSessionCloudMachine : undefined
                        }
                        goal={latestGoal}
                        goalCommands={goalCommands}
                        goalPendingCommand={
                          pendingGoalCommand && pendingGoalCommand.threadId === latestGoal?.threadId
                            ? pendingGoalCommand.command
                            : null
                        }
                        onGoalCommand={handleGoalCardCommand}
                        onGoalDismiss={handleDismissGoalBanner}
                        scheduleSource={sessionScheduleSource}
                        scheduledTasks={pendingScheduledTasks}
                        associatedSchedules={associatedSchedules}
                        prCiRuns={infoBarPrCiRuns}
                        onOpenPrCiRun={handleOpenPrCiRun}
                        prCiState={latestPrState?.s}
                        projectName={infoBarProjectName}
                        branch={isMobile ? null : infoBarBranch}
                        workspaceLocation={infoBarWorkspaceLocation}
                        pr={
                          latestPr && effectivePrDisplayStatus
                            ? { ...latestPr, status: effectivePrDisplayStatus }
                            : latestPr
                        }
                        onOpenPr={prLinkHandler}
                        prHistory={pullRequestHistory.length > 0 ? pullRequestHistory : undefined}
                        onOpenHistoryPr={openHistoryPr}
                        prLinks={prLinkItems.length > 0 ? prLinks : undefined}
                        contextActions={infoBarContextActions}
                        autoDeliveryAction={infoBarAutoDeliveryAction}
                        onOpenAllChanges={onOpenAllChanges}
                        projectMembers={
                          sessionProjectRun && projectMemberRows.length > 0 ? (
                            <SessionProjectMembersChip
                              groupName={sessionProjectRun.name}
                              rows={projectMemberRows}
                              selectedMemberId={selectedProjectMemberRow?.id}
                              onSelectMember={setSelectedProjectMemberId}
                              onOpenPullRequest={(url) => {
                                const parsed = parsePrLinkTarget(url);
                                if (parsed && canOpenTargetInApp(parsed)) {
                                  openAnyPrTarget(parsed);
                                  return;
                                }
                                void openExternalUrl(url);
                              }}
                            />
                          ) : undefined
                        }
                        relations={
                          hasSessionRelations ? (
                            <CurrentSessionRelationsChip
                              sessionId={session.id}
                              readOnly={headerSharing?.access === 'read'}
                              onOpenSession={handleOpenRelatedSession}
                            />
                          ) : undefined
                        }
                        onOpenBrowser={browserActionAvailable ? handleOpenBrowser : undefined}
                        onOpenIosSimulator={
                          session.iosSimulatorPreviewRequestId ? onOpenIosSimulator : undefined
                        }
                        onOpenAndroidEmulator={
                          session.androidEmulatorPreviewRequestId
                            ? onOpenAndroidEmulator
                            : undefined
                        }
                        privateAccessStatus={
                          isMobile && sharing?.visibility === 'private'
                            ? {
                                label: t('sharing.privateOnlyYou', 'Private · Only you'),
                                description: getSessionSharingDescription(t, sharing),
                                onAction:
                                  sharing.canManage && onShareWithTeam
                                    ? () => {
                                        void onShareWithTeam();
                                      }
                                    : undefined,
                              }
                            : undefined
                        }
                        diffStat={infoBarDiffStat}
                        historySync={historySync}
                        // Desktop only: mobile already shows catch-up in its header.
                        syncStatus={
                          isMobile
                            ? null
                            : contentSyncState === 'catching-up'
                              ? 'updating'
                              : effectiveTitleSyncing
                                ? 'syncing'
                                : null
                        }
                        // Mobile keeps the bar above the session drawer's z-30
                        // edge-back strip so its leading chip stays tappable.
                        protectFromEdgeBackZone={isMobile}
                        // Queued turns stack on the bar (or on the composer when the
                        // bar is empty). Hidden with the composer: a pending
                        // permission bypasses the queue, as does share selection.
                        queue={
                          (messageQueue.length > 0 ||
                            hasPendingQueueRecords ||
                            scheduledQueueItems.length > 0) &&
                          !shouldReplaceComposerWithPermission &&
                          !shareSelection.active ? (
                            <MessageQueueDisplay
                              sessionId={session.id}
                              items={messageQueue}
                              scheduledItems={scheduledQueueItems}
                              onOpenScheduled={(item) => {
                                void openScheduledMessageEditor(item);
                              }}
                              onEditScheduledTime={(item) => {
                                void openScheduledTimeEditor(item);
                              }}
                              onCancelScheduled={(item) => {
                                void cancelScheduledMessage(item);
                              }}
                              onRemove={handleRemoveQueueItem}
                              onReorder={handleReorderQueueItem}
                              onEditStart={queuedMessageEdit.start}
                              editingCid={queuedMessageEdit.edit?.cid ?? null}
                              onFocusEdit={focusQueuedEditComposer}
                              onPendingEditDiscarded={queuedMessageEdit.discardPendingSave}
                              onEditPendingEdit={
                                session.isArchived ? undefined : queuedMessageEdit.resumeFailedSave
                              }
                              onEditPendingSend={
                                session.isArchived ? undefined : handleEditPendingSend
                              }
                              renderSenderAvatar={renderQueueSenderAvatar}
                              describeRunConfig={describeQueuedRunConfig}
                              onSteer={handleSteerQueuedMessage}
                              showSteerAction={!isExternalHistoryRefreshing}
                              nativeSteerAvailable={isSessionActive && nativeSteerAvailable}
                              sendWhileIdle={!activeAssistantTurnId}
                              roomy={isMobile}
                              footerPosition={isMobile ? 'inline' : 'below'}
                            />
                          ) : undefined
                        }
                      />

                      {/* Input area - isolated component to prevent full re-renders on typing.
                      Hidden while a permission is pending so the response buttons claim
                      the bottom surface; chat queue is bypassed for the same reason. */}
                      {scheduledTimeEdit ? (
                        <ScheduledMessageTimeDialog
                          at={
                            scheduledTimeEdit.document.definition.trigger.kind === 'once'
                              ? scheduledTimeEdit.document.definition.trigger.at
                              : null
                          }
                          timeZone={getDeviceTimeZone(sessionMachine?.timeZone)}
                          now={getServerNow()}
                          onClose={() => setScheduledTimeEdit(null)}
                          onApply={({ at }) => {
                            void applyScheduledTime(at);
                          }}
                        />
                      ) : null}
                      {scheduledMessageEdit ? (
                        <ScheduledMessageEditDialog
                          document={scheduledMessageEdit.document}
                          state={
                            scheduledMessageEdit.item.state === 'failed' ? 'failed' : undefined
                          }
                          disabledReason={scheduledMessageDisabledReason}
                          onClose={() => setScheduledMessageEdit(null)}
                          onCancel={async () => {
                            if (await cancelScheduledMessage(scheduledMessageEdit.item))
                              setScheduledMessageEdit(null);
                          }}
                          onSaved={() => setScheduledMessageEdit(null)}
                        />
                      ) : null}
                      <MessageSelectionToolbar selection={shareSelection} />
                      {forkSurface.failedErrorMessage !== null ? (
                        <div role="alert" {...stylex.props(styles.optimisticForkErrorBanner)}>
                          <span {...stylex.props(styles.optimisticForkErrorText)}>
                            {forkSurface.failedErrorMessage ||
                              t('sessions.forkFailed', 'Unable to fork session')}
                          </span>
                          <div {...stylex.props(styles.optimisticForkErrorActions)}>
                            {onRetryOptimisticFork ? (
                              <Button
                                variant="secondary"
                                size="small"
                                onClick={() => onRetryOptimisticFork(session.id)}
                              >
                                {t('common.retry', 'Retry')}
                              </Button>
                            ) : null}
                            {onDismissOptimisticFork ? (
                              <Button
                                variant="ghost"
                                size="small"
                                onClick={() => onDismissOptimisticFork(session.id)}
                              >
                                {t('common.close', 'Close')}
                              </Button>
                            ) : null}
                          </div>
                        </div>
                      ) : null}
                      <div
                        {...stylex.props(
                          styles.composerContents,
                          shareSelection.active && styles.composerHidden
                        )}
                      >
                        {shouldReplaceComposerWithPermission ? null : (
                          <SessionChatInputArea
                            isVisible={isVisible && !shareSelection.active}
                            claimNavigationFocus={
                              isVisible && !preparingWindow ? claimNavigationFocus : undefined
                            }
                            ref={inputAreaRef}
                            session={session}
                            queueEdit={queuedEditComposer}
                            onQueueEditCancel={handleQueuedEditCancel}
                            agentRoleSelectionScope={
                              queuedEdit
                                ? queuedEditRoleScope(session.id, queuedEdit.cid)
                                : switchesCommittedAgent
                                  ? `${session.id}:switch:${sessionRunConfigTargetKey}`
                                  : undefined
                            }
                            messageHistory={conversationView}
                            sessionLocalProjectRootPath={resolvedLocalProjectMeta?.rootPath ?? null}
                            isMachineRemoved={isMachineRemoved}
                            isAgentBusy={isAgentBusy}
                            canStopAgent={canStopAgent}
                            isExternalHistoryRefreshing={isExternalHistoryRefreshing}
                            externalHistorySyncLabel={externalHistorySyncLabel}
                            isDark={isDark}
                            isEmptyConversation={isEmptyConversation}
                            {...(queuedEdit
                              ? {
                                  // The edit shows and changes the row's own frozen run config.
                                  selectedModeId: queuedEditResolved.selectedModeId,
                                  selectedModelId: queuedEditResolved.selectedModelId,
                                  durableAgentRoleId: queuedRunConfigOf(queuedEdit.original)
                                    .agentRoleId,
                                  durableAgentRoleRevision:
                                    queuedEdit.original.acpSessionConfig?.agentRoleRevision,
                                  durableAgentRoleSourceTurnKey: queuedEditTargetKey,
                                  durableAgentRoleKnownTurnKeys: [queuedEditTargetKey],
                                  durableAgentRoleReady: true,
                                  runConfigHasUserEdits: queuedEditHasUserEdits,
                                  modeOptions: queuedEditSelector.modeOptions,
                                  modelOptions: queuedEditSelector.modelOptions,
                                }
                              : {
                                  selectedModeId,
                                  selectedModelId,
                                  durableAgentRoleId: sessionConversationConfig.agentRoleId,
                                  durableAgentRoleRevision:
                                    sessionConversationConfig.agentRoleRevision,
                                  durableAgentRoleSourceTurnKey:
                                    sessionConversationSourceFence.currentTurnKey,
                                  durableAgentRoleKnownTurnKeys:
                                    sessionConversationSourceFence.knownTurnKeys,
                                  durableAgentRoleReady: effectiveDocReady || hasPendingConfig,
                                  runConfigHasUserEdits: sessionRunConfigHasUserEdits,
                                  modeOptions,
                                  modelOptions,
                                })}
                            rateLimits={sessionRateLimits}
                            quotaConfig={composerTarget.agentConfig}
                            isContextCompacting={isContextCompacting}
                            configOptionSelectors={
                              queuedEdit
                                ? queuedEditSelector.configOptionSelectors
                                : configOptionSelectors
                            }
                            configOptionValues={
                              queuedEdit
                                ? queuedEditResolved.configOptionValues
                                : configOptionValues
                            }
                            isRepoPublic={isRepoPublic}
                            isRepoLinked={isRepoLinked}
                            availableCommands={
                              queuedEdit ? queuedEditSelector.availableCommands : availableCommands
                            }
                            commandsEnabled={isVisible}
                            freeTurnLimitNotice={freeSessionTurnNotice}
                            mcp={mcpSelection.menu}
                            mcpSelectionReady={mcpSelection.ready}
                            mcpAttention={mcpSelection.attention}
                            mcpDefaultsFailed={mcpSelection.defaultsFailed}
                            onRetryMcpDefaults={mcpSelection.retryDefaults}
                            // The info bar above owns this gap (and seats the queue).
                            hideTopSpacer
                            onModeChange={
                              queuedEdit ? handleQueuedEditModeChange : handleModeChange
                            }
                            onModelChange={
                              queuedEdit ? handleQueuedEditModelChange : handleModelChange
                            }
                            onConfigOptionChange={
                              queuedEdit
                                ? handleQueuedEditConfigOptionChange
                                : handleConfigOptionChange
                            }
                            onSendMessage={handleSendMessage}
                            onRestoreSession={onRestoreSession ?? toolbarActions?.onRestoreSession}
                            onStop={() => {
                              void handleStop();
                            }}
                            onRemoveQueueItem={handleRemoveQueueItem}
                            onQueueEditDelete={() => queuedMessageEdit.remove(tryRemoveQueueItem)}
                            composerAgent={composerAgent}
                            onNavigateToComment={onNavigateToComment}
                            onCommentReferencesChange={onCommentReferencesChange}
                            onVisualAnnotationReferencesChange={onVisualAnnotationReferencesChange}
                            onVisualAnnotationReferencesSubmitted={
                              onVisualAnnotationReferencesSubmitted
                            }
                            slashHubSessionActions={slashHubSessionActions}
                            slashHubCloudMachine={slashHubCloudMachine}
                          />
                        )}
                      </div>
                    </div>
                  </SessionPinContext.Provider>
                </SessionSearchProvider>
              </>
            )}
            <RenameSessionDialog
              target={renameDialogTarget?.sessionId === session.id ? renameDialogTarget : null}
              onClose={() => setRenameDialogTarget(null)}
            />
            {sessionStatusHandlers && slashCustomSnoozeTarget?.sessionId === session.id ? (
              <CustomSnoozeDialog
                target={slashCustomSnoozeTarget}
                now={new Date(getServerNow())}
                onClose={() => setSlashCustomSnoozeTarget(null)}
                onConfirm={(_sessionId, snoozedUntil) =>
                  void sessionStatusHandlers.onSnooze(snoozedUntil)
                }
              />
            ) : null}
            {publicShareWorkspaceId && publicShareSessionId === session.id && (
              <SessionShareDialog
                workspaceId={publicShareWorkspaceId}
                session={session}
                onClose={() => setPublicShareSessionId(null)}
              />
            )}
            <AlertDialog.Root
              open={pendingRemoteHtmlFileName !== null}
              onOpenChange={(open) => {
                if (open) return;
                if (!remotePortAllowedRef.current && pendingRemoteHtmlFileName !== null) {
                  captureSessionEvent('file_preview/remote_port_confirmed', { decision: 'deny' });
                }
                remotePortAllowedRef.current = false;
                setPendingRemoteHtmlFile(null);
              }}
            >
              <AlertDialog.Content>
                <AlertDialog.Header>
                  <AlertDialog.Title>
                    {t('sessions.htmlAttachment.openReportedPortTitle', 'Open the reported port?')}
                  </AlertDialog.Title>
                  <AlertDialog.Description>
                    {t(
                      'sessions.htmlAttachment.openReportedPortDescription',
                      'To preview {{name}}, Lody will connect to the local port reported by the Agent and open it in Browser.',
                      { name: pendingRemoteHtmlFileName ?? '' }
                    )}
                  </AlertDialog.Description>
                </AlertDialog.Header>
                <AlertDialog.Footer>
                  <AlertDialog.Cancel>{t('common.cancel', 'Cancel')}</AlertDialog.Cancel>
                  <AlertDialog.Action
                    onClick={() => {
                      remotePortAllowedRef.current = true;
                      captureSessionEvent('file_preview/remote_port_confirmed', {
                        decision: 'allow',
                      });
                      setPendingRemoteHtmlFile(null);
                      onOpenBrowser?.();
                    }}
                  >
                    {t('sessions.htmlAttachment.openReportedPortAction', 'Connect and open')}
                  </AlertDialog.Action>
                </AlertDialog.Footer>
              </AlertDialog.Content>
            </AlertDialog.Root>
          </SessionConversationPage>
        </SessionLinkProvider>
      </PrLinkProvider>
    );
  })
);

SessionChatInterface.displayName = 'SessionChatInterface';

const themeStyles = stylex.create({
  glyph: { width: '290px', padding: themeSpace[3] },
  glyph2: { minWidth: '200px' },
  row: {
    display: 'flex',
    width: '100%',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: themeSpace[4],
  },
  hint: {
    fontSize: uiText.captionSize,
    lineHeight: uiText.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    color: uiColors.secondaryLabel,
  },
});
