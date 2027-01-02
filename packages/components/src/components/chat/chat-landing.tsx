import { McpSendAttentionDialog, type McpSendAttentionRequest } from './mcp-send-attention';
import { v4 as uuidv4 } from 'uuid';
import {
  useWorkspaceNotificationQuery,
  useWorkspaceNotificationMutation,
} from '@/hooks/use-workspace-notifications';
import { useGithubWorkspaceQuery, useGithubWorkspaceStatus } from '@/hooks/use-github-workspace';
import { text } from '@lody/ui/tokens/scales.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { field } from '@lody/ui/field/field.tokens.stylex';
import { SessionLimitNotice } from './session-limit-notice';
import { preloadSessionDetail } from '@/components/session-detail-code';
import { capturePaywallShown, capturePaywallUpgradeClicked } from '@/lib/billing-funnel-analytics';
import { prepareFirstComposerInput } from '../../plugins/composer-before-send';
import { pluginLandingDraftAtom, pluginAttachmentFile } from '../../plugins/workspace-drafts';
import { messageSubmitted } from '../../plugins/session-events';
import { buildDaemonInstallCommands } from '@/lib/daemon-installation';
import { useMySessionScope } from '@/hooks/use-visible-session-metas';
import { isSessionInMyScope } from '@/lib/session-visibility';
import { McpDefaultsRecovery } from './mcp-defaults-recovery';
import { useLegacyWorkspaceMutation } from '@/hooks/use-legacy-workspace-query';
import { useLegacyWorkspaceQueryStatus } from '@/hooks/use-workspace-feature';
import { E2eeLocalAgentApproval, localAgentRunsWorkspace } from '../e2ee-local-agent-approval';
import { useIsMoveTarget } from '../local-workspaces/local-workspace-notices';
import { E2eeRecoveryNotice } from '../e2ee-recovery-notice';
import { E2eeAddPhoneNotice } from '../e2ee-add-phone-notice';
import { E2eeNewDeviceNotice } from '../e2ee-new-device-notice';
import { useScanToJoinEntry } from '../e2ee-scan-to-join-entry';
import { useElectronCliDaemon } from '@/hooks/use-electron-cli-daemon';
import { useProviderQuotaRefresh } from '@/hooks/use-provider-quota-refresh';
import {
  bindAgentRoleTarget,
  isAcpPlanModeConfigOption,
  isAttachedConversation,
  snapshotAgentRole,
} from '@lody/shared';
import { buildDraftUserHistoryEntry, ownDisplayName } from '@/lib/session-attachment-draft';
import { formatAttachmentWorkspaceAccessError } from '@/lib/attachment-workspace-access';
import { sessionHasUnreadMessages } from '@/lib/session-read-receipt';
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { atom, useAtom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { RESET } from 'jotai/utils';
import {
  ACP_CAPABILITY_ROW_FAMILIES,
  buildSessionTurnInputConfig,
  evaluateSessionCreateQuota,
  extractPromptPreviewFromInputBlocks,
  FREE_SESSION_LIMIT_PER_WORKSPACE,
  getServerNow,
  isLegacyPiProvider,
  machineOwnsAgentConfig,
  machineSupportsProtocolCapability,
  MACHINE_PROTOCOL_CAPABILITIES,
  hashAnalyticsId,
  type SessionStartFailureReason,
  InFlightDedupe,
  normalizeSessionInputBlocks,
  type AgentConfigMeta,
  type AgentRoleId,
  type LocalProjectId,
  type LocalProjectMeta,
  type MachineId,
  type MachineViewMeta,
  type ProjectMember,
  type ProjectMemberId,
  type ProjectRef,
  type SessionId,
  type SessionProjectRun,
  machineSupportsMultiRepoProject,
  machineSupportsProjectRepositoryMembers,
  buildSessionProjectRun,
  type WorkspaceId,
  deriveDraftSessionTitle,
  type McpServerId,
} from '@lody/shared';
import { useCloudQuery, usePlatform } from '@lody/platform/react';
import { usePostHog } from '@/lib/posthog-context';
import {
  ArrowUp,
  ChevronsUpDown,
  Cloud,
  Folders,
  FolderOpen,
  CircleSlash2,
  FolderPlus,
  ArrowUpRight,
  GitBranch,
  LockKeyhole,
  Monitor,
  RefreshCw,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { Spinner } from '@lody/ui/spinner';
import { Button } from '@lody/ui/button';
import { CollapsedSidebarHistoryControls } from '../sidebar-history-controls';
import { PiProviderMigrationCard } from './pi-provider-migration-card';

import {
  type AgentSelection,
  type AcpSessionSelectOption,
  WorktreeCheckboxPill,
  type WorkdirMode,
} from '@/components/shared';
import { getIpcServices, onIpcEvent, sendIpc } from '@/lib/electron-ipc-client';
import {
  bugReportDialogOpenAtom,
  chatLandingSessionStateAtomFamily,
  cmdPatchAgentConfigAtom,
  getAllAgentConfigAtom,
  getAllProviderSetupsAtom,
  getRunnableAgentConfigsAtom,
  inboxFeatureEnabledAtom,
  lodyAgentFeatureEnabledAtom,
  mobileKeyboardActionAtom,
  runtimeInitializingAtom,
  setMobileDrawerOpenAtom,
  userAtom,
  workspaceReposCacheAtomFamily,
} from '@/atoms';
import { useOpenToday } from '@/components/today/use-open-today';
import { appendSessionToToday } from '@/lib/today/append-session-to-today';
import { docMetaCacheReadyAtom, sessionMetaCountAtom } from '@/atoms/doc-meta';
import { projectEditorRequestAtom } from '@/atoms/project-editor';
import {
  localAgentEnabledAtom,
  localProbeAttemptedAtom,
  localProbeResultAtom,
} from '@/atoms/local-probe';
import {
  lodyPresenceSyncStateAtom,
  noLiveSessionStatusesAtom,
  onlineMachineResourcesAtom,
  sessionLiveStatusesAtom,
} from '@/atoms/presence';
import { formatMachineResourceText } from '@/components/shared/machine-resource-summary';
import { getAppCurrentPathWithSearch } from '@/lib/app-location';
import { isImeComposingKeyboardEvent } from '@/lib/ime';
import { useNavigate } from '@tanstack/react-router';
import { activeWorkspaceRuntimeAtom, authTokenAtom, runtimeAtom } from '@/atoms/runtime';

import { toast } from '@/lib/toast';
import { useIsMobile } from '@/hooks/use-mobile';
import { useOpenSettings } from '@/hooks/use-open-settings';
import {
  focusFirstChatLandingOption,
  useChatLandingKeyboardNav,
} from '@/hooks/use-chat-landing-keyboard-nav';
import { useFireOncePerKey } from '@/hooks/use-fire-once';
import {
  isArchivedInputCleanupPendingError,
  isArchivedLocalProjectRestoreUnavailableError,
  SessionCreateBillingError,
  useSessionActions,
} from '@/hooks/use-session-actions';
import {
  isSessionDeleteDeniedError,
  useCanPermanentlyDeleteSession,
} from '@/hooks/use-session-delete-guard';
import { useChatLandingDefaults } from '@/hooks/use-chat-landing-defaults';
import { useGitHubRepoBranches } from '@/hooks/use-github-repo-branches';
import {
  useAcpSessionConfigSelectionState,
  useResolvedAcpSessionConfigSelection,
} from '@/hooks/use-acp-session-config-selection';
import {
  useMachineOnlineStatus,
  useOnlineMachineIds,
  useRealOnlineMachineIds,
} from '@/hooks/use-machine-online-status';
import { useWorkspaceCloudMachines } from '@/hooks/use-workspace-cloud-machines';
import { useEnsureCloudMachineAwake } from '@/hooks/use-ensure-cloud-machine-awake';
import {
  buildSlashHubCloudMachinePower,
  useCloudMachinePowerActions,
} from '@/hooks/use-cloud-machine-power';
import {
  buildDesktopMachineOptions,
  buildMobileProjectMachines,
  formatCloudMachineDisplayStateLabel,
  formatCloudMachineShapeCompactLabel,
  isPendingCloudMachineReadyForAutoSelect,
  resolveCloudMachineDisplayState,
} from '@/lib/cloud-machines';
import { useResolvedWorkspaceScope } from '@/hooks/use-resolved-workspace-scope';
import {
  getChatLandingAgentSelectionsForMachine,
  readChatLandingDefaults,
  recordChatLandingProjectUse,
  resolvePreferredChatLandingAgentSelection,
  writeChatLandingDefaults,
} from '@/lib/chat-landing-defaults';
import { readAgentStartDefaults, learnAgentStartDefaults } from '@/lib/local-storage-cache';
import { useAgentPermissionDefault } from '@/hooks/use-agent-permission-default';
import { filterAcpSessionConfigOptionValues } from '@/lib/acp-session-config-selection';
import {
  buildRecentRunConfigItems,
  describeRunConfigSelection,
  getRecentRunConfigKey,
  readRecentRunConfigs,
  recordRecentRunConfig,
  resolveApplicableConfigOptionValues,
  sanitizeConfigOptionValues,
  type RecentRunConfigRecord,
} from '@/lib/recent-run-configs';
import {
  buildComposerAgentRoleItems,
  isComposerAgentRoleApplied,
  isPermissionModePinnedByRole,
} from '@/lib/composer-agent-roles';
import { AgentRoleEditorDialog } from '@/components/settings/agent-role-editor-dialog';
import { useComposerAgentRoleEditor } from '@/hooks/use-composer-agent-role-editor';
import { useAcpSelectorOptions } from '@/hooks/use-acp-selector-options';
import {
  useAgentRoleAvailability,
  useWorkspaceAgentRoles,
} from '@/hooks/use-workspace-agent-roles';
import { useAvailableCommands } from '@/hooks/use-available-commands';
import { useOrganization } from '@/hooks/useOrganization';
import { useStatusViewWritable } from '@/hooks/use-status-view-writable';
import { useResolvedTheme } from '../../theme-provider';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { resolveLinkedWorkspaceGitHubRepo } from '@/lib/session-repo';
import {
  LOCAL_PROJECT_BRANCH_PAGE_SIZE,
  LocalProjectBranchSwrCache,
  deriveLocalProjectGitStateFromMeta,
  getLocalProjectBranchLabel,
  getLocalProjectGitStateLoadKey,
  getLocalProjectWorktreeAvailability,
  isLocalProjectMachineOffline,
  normalizeOrderedLocalProjectBranches,
  resolveLocalProjectBranchSelection,
  toObservedLocalProjectGitState,
  type LocalProjectObservedGitState,
} from '@/lib/chat-landing-git-state';
import { getGitHubOwnerAvatarUrl } from '@/lib/github-avatar';
import {
  capturePostHogEvent,
  detectAppLaunchMode,
  getDurationSinceMs,
  getPerformanceNowMs,
} from '@/lib/posthog-analytics';
import {
  captureAgentRoleApplied,
  captureAgentRoleMentionsApplied,
} from '@/lib/agent-role-analytics';
import { buildSessionCreateAcpAnalyticsProperties } from '@/lib/session-create-analytics';
import { toIntlLocale } from '@/lib/intl-locale';
import {
  arePastedTextDraftsEqual,
  createPastedTextFile,
  getPastedTextCharacterCount,
  insertPastedTextDraft,
  isPastedTextTooLarge,
  normalizePastedTextDraft,
  sanitizePastedTextDrafts,
  shouldCapturePastedTextDraft,
  toPastedTextMentionMeta,
  type PastedTextDraft,
} from '@/lib/pasted-text-draft';
import type { CombinedMentionTextareaHandle } from '@/components/mentions/combined-mention-textarea';
import { wrapPastedTextChipLabel } from '@/components/mentions/mention-chips';

import { ErrorBoundary } from '@/components/error-boundary';
import {
  AnnualReviewCompactPillHost,
  LandingCornerAccessoryHost,
} from '@/components/annual-review/annual-review-prompt';
import { ChatLandingView, type ChatLandingHintType } from './chat-landing-view';
import { HomeDashboardHost } from './home/home-dashboard-host';
import {
  getSessionCreationNavigation,
  MOBILE_NEW_CHAT_PROMPT_ID,
} from './submission/use-composer-navigation-focus';
import { BranchSelector } from './chat-landing-selectors';
import { composerSurface } from '@/components/shared/composer-surface';
import { themeColors } from '../../style/theme-colors.stylex';
import {
  themeFontSize,
  themeFontWeight,
  themeLineHeight,
  themeRadius,
  themeShadow,
  themeSpace,
} from '../../style/theme-scale.stylex';

const landingStyles = stylex.create({
  e2eeNotices: {
    display: { default: 'flex', ':empty': 'none' },
    flexDirection: 'column',
    gap: themeSpace[3],
    marginBottom: themeSpace[3],
  },
  inlineValue: {
    display: 'flex',
    minWidth: 0,
    width: '100%',
    alignItems: 'center',
    gap: themeSpace[2],
    textAlign: 'start',
  },
  inlineIcon: { flexShrink: 0, color: colors.tertiaryLabel },
  inlineValueText: {
    minWidth: 0,
    flex: '1 1 0%',
    overflowWrap: 'anywhere',
    fontSize: field.text,
    lineHeight: text.subheadlineLeading,
    color: field.value,
  },
  inlineChevron: {
    width: themeSpace[4],
    height: themeSpace[4],
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  inlineTrigger: {
    minHeight: themeSpace[11],
    borderRadius: field.radiusMedium,
    backgroundColor: field.background,
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2],
    boxShadow: field.well,
  },
  inlinePanel: {
    borderColor: colors.separator,
    backgroundColor: colors.secondaryBackground,
    boxShadow: 'none',
  },
  inlineSummary: {
    display: 'flex',
    flexDirection: 'column',
    gap: themeSpace[2],
    paddingBlock: themeSpace[3],
  },
  inlineBranchRow: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'flex-start',
    gap: themeSpace[2],
    paddingInline: themeSpace[1],
  },
  inlineWorktree: { paddingTop: themeSpace[1] },
  inlineBranchBody: { minWidth: 0, flex: '1 1 0%' },
  inlineBranchTrigger: {
    height: themeSpace[8],
    borderRadius: field.radiusMedium,
    backgroundColor: { default: 'transparent', ':hover': 'transparent' },
    paddingInline: themeSpace[2],
  },
  inlineBranchGlyph: {
    width: themeSpace[4],
    height: themeSpace[4],
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  inlineBranchLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  inlineBranchChevron: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  inlineComposer: { display: 'flex', minHeight: 0, flexDirection: 'column' },
  inlineNotice: {
    paddingInline: themeSpace[4],
    paddingTop: themeSpace[2],
  },
  embeddedPinTarget: { display: 'flex', minWidth: '4.5rem', flexShrink: 1 },
  minHeightZero: { minHeight: 0 },
  branchTrigger: { minWidth: 0, maxWidth: '100%' },
  nonShrinking: { flexShrink: 0 },
  usageTrigger: { height: themeSpace[8], flexShrink: 0 },
  branchSlot: { display: 'inline-flex', minWidth: 0, alignItems: 'center', gap: themeSpace[1] },
  topSelectorRow: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: themeSpace[2],
    rowGap: themeSpace[1],
  },
  topSelectorRowEmbedded: { display: 'contents' },
  footerSlot: { display: 'contents' },
  footerDesktopRow: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    flex: '1 1 auto',
    flexWrap: 'nowrap',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    overflow: 'hidden',
  },
  footerDesktopControls: {
    display: 'flex',
    minWidth: 0,
    flex: '1 1 0%',
    flexWrap: 'nowrap',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 1.5)',
    overflow: 'hidden',
  },
  glyph14: { width: themeSpace[3.5], height: themeSpace[3.5] },
  glyph14Muted: {
    width: themeSpace[3.5],
    height: themeSpace[3.5],
    flexShrink: 0,
    color: colors.tertiaryLabel,
  },
  glyph16: { width: themeSpace[4], height: themeSpace[4] },
  glyph20: { width: themeSpace[5], height: themeSpace[5] },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  mobileFooterRow: {
    display: 'flex',
    width: '100%',
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    flexWrap: 'nowrap',
    alignItems: 'center',
    columnGap: themeSpace[1.5],
    overflow: 'hidden',
  },
  mobileFooterRunConfig: {
    minWidth: 0,
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: '0%',
    overflow: 'hidden',
  },
  hidden: { display: 'none' },
  topSelector: { width: '100%', minWidth: 0 },

  /* The sharing-review notice. */
  sharingReviewNotice: {
    marginBottom: themeSpace[2],
    display: 'flex',
    alignItems: 'flex-start',
    gap: themeSpace[2.5],
    borderRadius: themeRadius.lg,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'hsl(var(--border) / 0.7)',
    backgroundColor: 'hsl(var(--muted) / 0.35)',
    paddingInline: themeSpace[3],
    paddingBlock: themeSpace[2.5],
    fontSize: themeFontSize.sm,
    lineHeight: themeLineHeight.sm,
    color: themeColors.foreground,
    boxShadow: themeShadow.xs,
  },
  sharingReviewGlyph: {
    marginTop: '0.5px',
    width: themeSpace[4],
    height: themeSpace[4],
    flexShrink: 0,
    color: themeColors.mutedForeground,
  },
  sharingReviewBody: { minWidth: 0, flexGrow: 1, flexShrink: 1, flexBasis: '0%' },
  sharingReviewTitle: { fontWeight: themeFontWeight.medium },
  sharingReviewText: {
    marginTop: themeSpace[0.5],
    fontSize: themeFontSize.xs,
    lineHeight: '1.625',
    color: themeColors.mutedForeground,
  },
  sharingReviewActions: {
    marginTop: themeSpace[1.5],
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: themeSpace[3],
    rowGap: themeSpace[1],
  },
  sharingReviewPrimary: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    fontWeight: themeFontWeight.semibold,
    color: themeColors.primary,
    textDecorationLine: { default: 'none', ':hover': 'underline' },
  },
  sharingReviewSecondary: {
    fontSize: themeFontSize.xs,
    lineHeight: themeLineHeight.xs,
    fontWeight: themeFontWeight.medium,
    color: { default: themeColors.mutedForeground, ':hover': themeColors.foreground },
    textDecorationLine: { default: 'none', ':hover': 'underline' },
  },
  sharingReviewDismiss: {
    display: 'flex',
    height: themeSpace[7],
    width: themeSpace[7],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: themeRadius.md,
    color: { default: themeColors.mutedForeground, ':hover': themeColors.foreground },
    backgroundColor: { default: 'transparent', ':hover': themeColors.hover },
  },
});
import { PinSectionTarget } from '@/components/chat/pin-section-target-pill';

import {
  extractIssuePRMentionsFromText,
  useKnownIssuePrItems,
} from '@/components/mentions/issue-pr-hash-mention';
import { useMentionPromptExpansion } from '@/components/mentions/mention-expansion';
import {
  buildComposerAttachmentMentionItems,
  isPureAttachmentMentionDraft,
} from '@/components/mentions/mention-attachment-source';
import { getComposerInlineAttachmentsPolicy } from '../../plugins/composer-contributions';
import {
  machineSupportsInlineAttachments,
  machineSupportsProviderSetupProtocol,
  stripInlineAttachmentSpansFromInputBlocks,
} from '@lody/shared';
import type { Mention as MentionRange } from '@/ui/mention/index';
import {
  arePersistedMentionRangesEqual,
  toPersistedMentionRanges,
} from '@/components/mentions/mention-persistence';
import {
  firstChatIntentAtom,
  privateDraftAtomFamily,
  buildChatLandingDraftKey,
  buildChatLandingSurfaceDraftKey,
  chatLandingOpenRequestAtom,
  chatLandingRunConfigDraftsAtom,
  updateChatLandingRunConfigDraftAtom,
  type ChatLandingSurface,
} from '@/atoms/chat-landing-draft';
import { useChatLandingImageDraft } from '@/hooks/use-chat-landing-image-draft';
import { useChatLandingFileDraft } from '@/hooks/use-chat-landing-file-draft';
import { useChatLandingDraftSession } from '@/hooks/use-chat-landing-draft-session';
import { getCommandKeybindings, useCommand } from '@/lib/commands';
import { isElectronRenderer } from '@/lib/electron';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useVisibleLocalProjectsFromMachineIndex } from '@/hooks/use-visible-local-projects';
import {
  isLocalProjectRemovalCompletionSuppressed,
  useLocalProjectRemovalResultNotifications,
  usePendingLocalProjectRemovals,
} from '@/hooks/use-remove-local-project';
import { useConvexErrorMessage } from '@/hooks/use-convex-error-message';
import {
  useVisibleArchivedSessionMetas,
  useVisibleSessionMetas,
} from '@/hooks/use-visible-session-metas';
import { useReportVisibleSessionsForEagerSync } from '@/hooks/use-report-visible-sessions-for-eager-sync';
import { useLatestRef } from '@/hooks/use-latest-ref';
import { getLocalProjectVisibilityKey } from '@/lib/visible-local-project-index';
import { shouldShowSessionSharing } from '@/lib/session-sharing';
import { isNativeAppShell } from '@/lib/native-platform';
import { openExternalUrl } from '@/lib/native-browser';
import { getDownloadPageUrl } from '@/lib/lody-urls';
import { useAppCapability } from '@/lib/app-platform';
import { resolveWorkspaceIdentityLogo } from '@/lib/workspace-identity';
import {
  readWorkdirModePreference,
  writeWorkdirModePreference,
} from '@/lib/workdir-mode-preferences';
import {
  resolveMobileKeyboardEnterKeyHint,
  shouldSubmitOnEnterForMobileKeyboardAction,
} from '@/lib/mobile-keyboard-action';
import { getChatComposerPromptPlaceholderKey } from '@/lib/chat-composer-placeholder';
import { selectPastedClipboardFiles, splitImageAndFileAttachments } from '@/lib/file-drop';
import { canShowSubscriptionRateLimits } from '@/lib/session-usage';
import { canShowCodexResetForecast } from '@/lib/codex-reset-forecast';
import { buildHomeWeekUsage, type HomeWeekUsageOption } from '@/lib/home-week-usage';
import type { SessionContextType } from './context-switch';
import {
  UNIFIED_PROJECT_OPTION_RENDER_LIMIT,
  getUnifiedProjectSelectionValue,
  UnifiedProjectSelectorView,
  GitHubOwnerAvatarIcon,
  buildUnifiedLocalProjectOptions,
  type LocalProjectSelection,
  type UnifiedProjectGroupOption,
  type UnifiedProjectSelection,
} from './unified-project-selector';
import { ProjectGroupMemberList } from './project-group-member-list';
import { MobileProjectEditSection } from '@/components/mobile/mobile-project-edit-section';
import { useWorkspaceProjects } from '@/hooks/use-workspace-projects';
import {
  DEFAULT_GITLAB_BASE_URL,
  machineSupportsGitHostControl,
  remoteRepoKey,
  remoteReposEqual,
} from '@lody/shared';
import {
  useSelectedGitLabProjectsState,
  useGitLabRepoBranches,
} from '@/hooks/use-gitlab-machine-repos';
import { GitLabIcon } from '@/lib/git-host-presentation';
import {
  buildProjectGroupProjectRef,
  buildProjectRepositoryCopyIndex,
  getProjectGroupMachineAvailability,
  resolveProjectGroupLaunchTarget,
} from '@/lib/project-group-launch';

const EMPTY_PROJECT_MEMBER_IDS: ReadonlySet<ProjectMemberId> = new Set();
import {
  DesktopMachineMenu,
  DesktopPermissionModeButton,
  DesktopRunConfigMenu,
} from '@/components/sessions/desktop-run-config-menu';
import { SessionUsagePopover } from '@/components/sessions/session-usage-popover';
import { DesktopComposerFooterStrip } from '@/components/sessions/desktop-composer-footer-strip';
import {
  canOpenDesktopSlashHubForElement,
  openDesktopSlashHubForElement,
} from '@/components/mentions/desktop-slash-command-hub';
import {
  buildMachineAgentQuotaSummaryText,
  buildSlashHubAgentOptions,
  buildSlashHubRoleItems,
  buildSlashHubRunConfigParts,
} from '@/components/mentions/slash-hub-controller-helpers';
import type {
  SlashHubController,
  SlashHubMachineOption,
  SlashHubProjectOption,
  SlashHubRoleItem,
} from '@/components/mentions/slash-hub-types';
import { resolveAgentQuotaSummary } from '@/lib/session-usage';
import { useArchiveSessionWithConfirmation } from '@/components/sessions/session-sub-conversation-confirmation';
import { useMachinePairingEntry, usePairedMachineAutoSelect } from './use-machine-pairing-flow';
import {
  DATE_BUCKET_THIS_MONTH,
  DATE_BUCKET_THIS_WEEK,
  DATE_BUCKET_TODAY,
  DATE_BUCKET_UNKNOWN,
  DATE_BUCKET_YESTERDAY,
  NO_PROJECT_BUCKET_ID,
  PINNED_BUCKET_ID,
  type MobileChatSectionProjectTarget,
} from '@/components/mobile/mobile-chat-list';
import { mobileStatusFieldsOf } from '@/components/mobile/mobile-status-view';
import { useMobileStatusActions } from '@/components/mobile/use-mobile-status-actions';
import type { MobileStatusCommands } from '@/components/mobile/use-mobile-status-list';
import { Tooltip } from '@lody/ui/tooltip';
import {
  MobileHomeScreen,
  type MobileChatGroupBy,
  type MobileHomeGitHubRepository,
  type MobileInboxItem,
  type MobileHomeLocalProject,
  type MobileHomeMachine,
  type MobileHomeRecentLocalProject,
  type MobileHomeRecentRepo,
  type MobileHomeTab,
  type MobileProjectsSubTab,
} from '@/components/mobile/mobile-home-screen';
import type { FilterPill, MultiSelectPill } from '@/components/mobile/mobile-filter-pill-bar';
import type { MobileConversationKind } from '@/components/mobile/mobile-project-screen';
import {
  MobileProjectScreen,
  type MobileConversationItem,
  type MobileProjectContext,
} from '@/components/mobile/mobile-project-screen';
import { MobileLocalProjectSettings } from '@/components/mobile/mobile-local-project-settings';
import { MobileGithubProjectSettings } from '@/components/mobile/mobile-github-project-settings';
import {
  MobileNewChatSheet,
  type MobileNewChatSheetContentProps,
} from '@/components/mobile/mobile-new-chat-sheet';
import { MobileFooterRail } from '@/components/mobile/mobile-footer-rail';
import {
  MobileInlinePicker,
  MobileInlinePickerCoordinator,
} from '@/components/mobile/mobile-inline-picker';
import {
  getMobileProjectOptions,
  resolveMobileNewChatDefaultProject,
} from '@/components/mobile/mobile-new-chat-project-options';
import { MobileSessionRunConfig } from '@/components/mobile/mobile-session-run-config';
import {
  resolveMobileNewChatBranchLabel,
  resolveMobileNewChatTargetLabel,
} from '@/components/mobile/mobile-new-chat-target';
import { MobileWorkspaceSwitcherSheet } from '@/components/mobile/mobile-workspace-switcher-sheet';
import { isListedEncryptedWorkspace } from '@/components/e2ee/encrypted-workspace-mark';
import { MobileCreateWorkspaceSheet } from '@/components/mobile/mobile-create-workspace-sheet';
import { ChatComposer } from '@/components/chat/chat-composer';
import { useSessionMcpSelection } from '@/hooks/use-session-mcp-selection';
/* The files tab only renders in a mobile project context, but `chat-landing`
   is on the desktop boot path — and the browser pulls `SessionMonacoTextViewer`
   (the whole monaco editor). Keep the type eager, defer the implementation. */
const MobileProjectFileBrowser = lazy(() =>
  import('@/components/files/mobile-project-file-browser').then((module) => ({
    default: module.MobileProjectFileBrowser,
  }))
);
import type { MobileProjectFileBrowserHandle } from '@/components/files/mobile-project-file-browser';
import {
  createLocalProjectIpcFileTransport,
  createLocalProjectRpcFileTransport,
  LocalProjectRpcFileProvider,
} from '@/lib/local-project-rpc-file-provider';
import { GitHubRepoFileProvider } from '@/lib/github-repo-file-provider';
import type { FileWorkspaceProvider } from '@/lib/file-workspace-provider';
import { AddLocalProjectDialogContainer } from '@/components/local-projects/add-local-project-dialog-container';
import type { MobileNativeSelectOption } from '@/components/mobile/mobile-native-select';
import {
  buildChildSessionsByParent,
  getEffectiveSessionActivitySummary,
  getLatestPullRequestInfo,
  planSidebarMarkAllRead,
  resolveSidebarLogicalParentRowId,
} from '@/components/sessions/session-list-rows';
import {
  ALL_PARENT_RECORDS_ARE_ROWS,
  buildSidebarParentLookup,
} from '@/lib/session-opened-by-tree';
import { useOnlineMachines } from '@/hooks/use-online-machines';
import { getLocalProjectVisibilityKey as buildLocalProjectKey } from '@/lib/visible-local-project-index';
import {
  isThoughtLevelSelector,
  type AcpBooleanConfigOptionSelector,
  type AcpSelectConfigOptionSelector,
} from '@/components/shared/acp-selector-options';
import { useComposerCycleCommands } from '@/hooks/use-composer-cycle-commands';
import { chatScopeAtom } from '@/atoms/sidebar-state';
import {
  lodyConnectionUiStateAtom,
  lodyControlConnectionStateAtom,
} from '@/atoms/control-connection';
import {
  mobileHomeChatExcludedMachinesAtom,
  mobileHomeChatExcludedPrAtom,
  mobileHomeChatExcludedProjectsAtom,
  mobileHomeChatExcludedReposAtom,
  mobileHomeChatExcludedRunningAtom,
  mobileHomeChatViewModeAtom,
  mobileHomeProjectsSubTabAtom,
  mobileHomeReturnTabAtom,
  useMobileHomeExcludedSetAtom,
} from '@/atoms/mobile-home-state';
import {
  buildChatLandingPreSelectionKey,
  compareChatLandingLocalProjectByRecency,
  getChatLandingSelectionSearch,
  getChatLandingSelectionSyncDecision,
  hasChatLandingSelectionParams,
  type ChatLandingEffectiveSelection,
  type ChatLandingSearch,
  type ChatLandingSelectionParams,
  compareChatLandingRepositoryByRecency,
  getChatLandingBranchSelectorState,
  getChatLandingHasAnyOnlineMachine,
  getChatLandingHintType,
  getChatLandingInitialDataLoading,
  getChatLandingLocalProjectAvailability,
  getChatLandingProjectRecency,
  getChatLandingSelectedMachineProjectStatus,
  getEmptyLocalProjectsMessageKey,
  getSharingReviewActionTarget,
  getChatLandingSharingReviewActionTarget,
  getSharingReviewSourceRevision,
  getSharingReviewSourcesReady,
  getSharingReviewTeamHasNoVisibleLocalResources,
  getSharingReviewTeamLooksEmpty,
  shouldRetrySharingReviewConflict,
  shouldReportLocalProjectUnavailable,
  getChatLandingSelectedMachineState,
  getChatLandingSubmitDisabled,
  getChatLandingVisibleComposerStatus,
  isChatLandingMachineReachable,
} from './chat-landing-derived';
import {
  type ComposerInputElement,
  getComposerSelection,
  getComposerText,
  setComposerSelection,
} from '@/ui/mention/composer-input';

type GitLabRepoSelection = Omit<Extract<UnifiedProjectSelection, { kind: 'gitlab' }>, 'kind'>;
type GitLabSelectionState = {
  repo: GitLabRepoSelection | null;
  branch: string | null;
  branchQuery: string;
};
const EMPTY_GITLAB_SELECTION: GitLabSelectionState = {
  repo: null,
  branch: null,
  branchQuery: '',
};

interface ChatLandingProps {
  /** Committed mobile session surface; route completion alone is not presentation. */
  mobilePresentedSessionId?: string;
  workspaceSlug: string;
  /** URL-driven initial/pre-selected context and target parameters. */
  preSelection?: ChatLandingSelectionParams;
  pinSectionId?: string;
  onClearPinSection?: () => void;
  /**
   * Mirrors the composer's effective selection back into the chat-route URL
   * (with `replace`) once the URL names a selection. Passed by the desktop
   * chat route only; mobile keeps its base-context model.
   */
  onSelectionUrlSync?: (search: ChatLandingSearch) => void;
  /**
   * Renders the landing inside another surface (Today's "Convert to task"
   * dialog) instead of as the new-chat page. Absent on the page, whose
   * behaviour does not change.
   */
  embedding?: ChatLandingEmbedding;
}

export type ChatLandingEmbedding = {
  /** Selects the separate draft, prompt id, analytics entrypoint and eager-sync source. */
  surface: ChatLandingSurface;
  /** Replaces the page's navigation once `startSession` has accepted the first turn. */
  onSessionAccepted: (result: { sessionId: SessionId }) => void;
  /**
   * Called once the input is complete and only remote work is left. The host may
   * unmount the landing here: the send goes on without it, still reports
   * `onSessionAccepted`, and offers a failure as a toast that retries the same input.
   */
  onSubmitStarted?: () => void;
  /** The host's words for the submit button, which the dialog layout labels. */
  submitLabel?: string;
  /** Dismisses the host; the dialog layout shows Cancel only when given. */
  onCancel?: () => void;
  title?: string;
  accessory?: ReactNode;
  onPresented?: () => void;
  /** Told the machine the new conversation would run on, whenever it changes. */
  onMachineChange?: (machineId: MachineId | null) => void;
  /** Filled with the landing's own machine switch, so the host can offer "use that machine". */
  machineControl?: { current: ((machineId: MachineId) => void) | null };
};

/** Everything an embedded landing does differently, derived in one place. */
const CHAT_LANDING_EMBEDDED_SURFACES: Record<
  ChatLandingSurface,
  { entrypoint: string; eagerSyncSourceId: string; promptId: string }
> = {
  'today-convert': {
    entrypoint: 'today_convert',
    eagerSyncSourceId: 'chat-landing:today-convert',
    promptId: 'today-convert-prompt',
  },
};

const getGitHubOwnerHandle = (fullName: string): string => {
  const [owner] = fullName.split('/');
  return owner?.trim() || 'GitHub';
};

const getGitHubRepoName = (fullName: string, fallback?: string): string => {
  const [, repoName] = fullName.split('/');
  return fallback?.trim() || repoName?.trim() || fullName;
};

/* Compact relative-time label used by the mobile project screen rows
   (e.g. "5m", "2h", "3d"). Mirrors the shape rendered by archive-view's
   local helper but stays inline so we don't add a dep on that file. */
function formatMobileAgeLabel(dateValue: number | string | undefined | null): string {
  if (dateValue == null) return '';
  const ts = typeof dateValue === 'number' ? dateValue : Date.parse(String(dateValue));
  if (!Number.isFinite(ts)) return '';
  const diffMs = Date.now() - ts;
  if (diffMs < 60_000) return 'now';
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.floor(months / 12)}y`;
}

function createSharingReviewWriterId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/* Bucket-id helpers shared by the mobile home Chat-tab filter predicates
   and (implicitly) by `MobileHomeScreen`'s grouping logic — both must
   classify items the same way for "filter out the open-PR bucket" to
   line up with "the bucket labelled Open". Keep these in sync with
   `bucketIdFor` in mobile-home-screen.tsx. */
function runningBucketIdFor(item: MobileConversationItem): string {
  if (item.isWorking) return 'working';
  if (item.isWaitingPermission) return 'waiting';
  if (item.isOffline) return 'offline';
  return 'idle';
}
function prBucketIdFor(item: MobileConversationItem): string {
  if (typeof item.prNumber !== 'number' || item.prNumber <= 0) return 'no-pr';
  return item.prStatus ?? 'open';
}

const getSessionGitHubRepoFullName = (session: { project?: ProjectRef; repoFullName?: string }) => {
  if (session.project?.kind === 'github') {
    return session.project.repoFullName;
  }
  return session.repoFullName?.trim() || null;
};

const getSessionLocalProjectKey = (session: {
  machineId: MachineId;
  project?: ProjectRef;
}): string | null => {
  if (session.project?.kind !== 'local') {
    return null;
  }
  return getLocalProjectVisibilityKey(session.machineId, session.project.localProjectId);
};

const isWorkspaceRuntimeUnavailableMessage = (message: string): boolean => {
  const normalized = message.trim().toLowerCase();
  return (
    normalized.includes('workspace_runtime_unavailable') ||
    normalized.includes('workspace runtime is unavailable') ||
    normalized.includes('local workspace runtime is unavailable')
  );
};

/** Detect transient errors caused by CLI daemon not being ready yet (e.g. during Electron startup). */
const isDaemonUnavailableMessage = (message: string): boolean => {
  const normalized = message.trim().toLowerCase();
  return (
    normalized.includes('fetch failed') ||
    normalized.includes('econnrefused') ||
    normalized.includes('daemon is unavailable') ||
    normalized.includes('cli daemon is unavailable')
  );
};

const warnWorkspaceRuntimeUnavailable = (message: string, context: string): void => {
  console.warn(`[chat-landing] ${context}: ${message}`);
};

const resolveLocalProjectGithubRepoFullName = (
  gitState: { git: boolean; githubRepoFullName?: string | null } | null | undefined,
  meta?: LocalProjectMeta | null
): string | null => {
  if (gitState?.git === false) return null;
  return (
    (gitState?.git ? gitState.githubRepoFullName?.trim() : null) ||
    meta?.githubRepoFullName?.trim() ||
    null
  );
};

type LocalProjectGitStateEntry = {
  machineId: MachineId;
  localProjectId: LocalProjectId;
  query: string;
  state: LocalProjectObservedGitState;
};

type LocalProjectBranchSelection = {
  localProjectId: LocalProjectId;
  branch: string | null;
};

type LocalProjectWorkdirModeSelection = {
  localProjectId: LocalProjectId;
  mode: WorkdirMode;
};

const LOCAL_PROJECT_GIT_STATE_RPC_TIMEOUT_MS = 30_000;
const LOCAL_PROJECT_BRANCH_SEARCH_DEBOUNCE_MS = 150;
const CHAT_LANDING_MACHINE_FLOCK_FAMILIES = [
  'localProject',
  'deleteLocalProjectCommand',
  ...ACP_CAPABILITY_ROW_FAMILIES,
  'rateLimit',
  'agentConfig',
  'providerSetup',
] as const;
const localProjectBranchSwrCache = new LocalProjectBranchSwrCache();
const localProjectBranchDedupe = new InFlightDedupe<
  string,
  import('@lody/shared').LocalProjectBranchListResult
>();

const getLocalProjectBranchCacheKey = (
  workspaceId: WorkspaceId,
  machineId: MachineId,
  localProjectId: LocalProjectId,
  query: string,
  cursor?: string
): string =>
  `${workspaceId}:${machineId}:${localProjectId}:${query.trim().toLowerCase()}:${cursor ?? ''}`;

export function ChatLanding(props: ChatLandingProps) {
  return <WorkspaceChatLanding key={props.workspaceSlug} {...props} />;
}

function WorkspaceChatLanding({
  mobilePresentedSessionId,
  workspaceSlug,
  preSelection,
  pinSectionId: pinSectionIdProp,
  onClearPinSection,
  onSelectionUrlSync,
  embedding,
}: ChatLandingProps) {
  const preSelectedContextProp = preSelection?.context;
  const preSelectedMachine = preSelection?.machine;
  const preSelectedProject = preSelection?.project;
  const preSelectedRepo = preSelection?.repo;
  const preSelectedBaseUrl = preSelection?.baseUrl;
  const preSelectedGroup = preSelection?.group;
  const embeddedSurface = embedding ? CHAT_LANDING_EMBEDDED_SURFACES[embedding.surface] : null;
  const isEmbedded = embeddedSurface != null;
  const pinSectionId = isEmbedded ? undefined : pinSectionIdProp;
  const sessionEntrypoint = embeddedSurface?.entrypoint ?? 'chat_landing';
  const embeddingRef = useLatestRef(embedding);
  // Project groups and GitLab repos run on top of the plain chat context:
  // every existing local/GitHub branch below sees `chat`, and the active group
  // or GitLab repo overrides the picker value, context pill, machine and submit payload.
  const preSelectedContext =
    preSelectedContextProp === 'group' || preSelectedContextProp === 'gitlab'
      ? 'chat'
      : preSelectedContextProp;
  const preSelectedProjectGroupId =
    preSelectedContextProp === 'group' ? (preSelectedGroup ?? null) : null;
  const preSelectedGitLabTarget = useMemo(() => {
    if (preSelectedContextProp !== 'gitlab') return null;
    const repoPath = preSelectedRepo?.trim();
    if (!repoPath) return null;
    return {
      repoPath,
      baseUrl: preSelectedBaseUrl?.trim() || DEFAULT_GITLAB_BASE_URL,
      machineId: (preSelectedMachine?.trim() as MachineId | undefined) || null,
    };
  }, [preSelectedBaseUrl, preSelectedContextProp, preSelectedMachine, preSelectedRepo]);
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { openSettings } = useOpenSettings();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const isE2eeWorkspace = runtime?.contentMode === 'e2ee';
  const localAgentEnabled = useAtomValue(localAgentEnabledAtom);
  const e2eeWorkspacesPort = usePlatform().e2eeWorkspaces;
  const nativeE2ee = e2eeWorkspacesPort?.runtime;
  const scanToJoin = useScanToJoinEntry();
  const { state: localCliState } = useElectronCliDaemon();
  const isMoveTarget = useIsMoveTarget(runtime?.workspaceId ?? null);
  const workspaceRuntime = useAtomValue(runtimeAtom);
  const postHog = usePostHog();
  const multiWorkspaceAvailable = useAppCapability('multiWorkspace');
  const currentUser = useAtomValue(userAtom);
  const userId =
    currentUser?.id ??
    (runtime?.contentMode === 'e2ee' ? (runtime.accountId ?? undefined) : undefined);
  const {
    activeOrganization,
    organizations,
    switchOrganization,
    role: workspaceRole,
  } = useOrganization({
    targetSlug: workspaceSlug,
  });
  const statusViewWritable = useStatusViewWritable(workspaceRole);
  /** An encrypted workspace's read role cannot seal a pin either; elsewhere pins are preferences. */
  const statusViewPreferable = runtime?.contentMode === 'e2ee' ? statusViewWritable : true;
  const viewportIsMobile = useIsMobile();
  const isMobile = viewportIsMobile && !isEmbedded;
  const embeddedMobile = isEmbedded && viewportIsMobile;
  const openToday = useOpenToday();
  const mobileKeyboardAction = useAtomValue(mobileKeyboardActionAtom);
  const usesMobileKeyboardAction = isMobile || embeddedMobile || isNativeAppShell();
  const hidesBillingUi = usesMobileKeyboardAction;
  const promptEnterKeyHint = resolveMobileKeyboardEnterKeyHint(
    mobileKeyboardAction,
    usesMobileKeyboardAction
  );
  const resolvedTheme = useResolvedTheme();
  const isDark = resolvedTheme === 'dark';
  const tone = isDark ? 'dark' : 'light';
  const intlLocale = useMemo(
    () => toIntlLocale(i18n.resolvedLanguage ?? i18n.language),
    [i18n.language, i18n.resolvedLanguage]
  );
  const numberFormatter = useMemo(() => new Intl.NumberFormat(intlLocale), [intlLocale]);
  const authToken = useAtomValue(authTokenAtom);
  const pendingCloudMachineSelectRef = useRef<MachineId | null>(null);
  const {
    machines: cloudMachines,
    machinesById: cloudMachinesById,
    wakingMachineIds: wakingCloudMachineIds,
  } = useWorkspaceCloudMachines();
  const realOnlineMachineIds = useRealOnlineMachineIds();
  const ensureCloudMachineAwake = useEnsureCloudMachineAwake();
  const runtimeInitializing = useAtomValue(runtimeInitializingAtom);
  const controlConnectionState = useAtomValue(lodyControlConnectionStateAtom);
  // The durable meta-room first remote sync (which carries machine docs and
  // their `localProjects`) has not completed until the control state reaches
  // 'online'. 'idle'/'connecting'/'syncing' are the pre-first-sync states;
  // post-'online' reconnects keep the already-synced machine docs in cache, so
  // they don't need this gate.
  const isMetaRoomFirstSyncPending =
    controlConnectionState === 'idle' ||
    controlConnectionState === 'connecting' ||
    controlConnectionState === 'syncing';
  const allExecutorConfigs = useAtomValue(getRunnableAgentConfigsAtom);
  const { workspaceId } = useResolvedWorkspaceScope();
  const legacyQueryStatus = useLegacyWorkspaceQueryStatus(workspaceId);
  const notificationQueryStatus = useLegacyWorkspaceQueryStatus(workspaceId, true);
  const legacyQueriesEnabled = legacyQueryStatus === 'allowed';
  const githubQueryStatus = useGithubWorkspaceStatus(workspaceId);
  const githubQueriesEnabled = githubQueryStatus === 'allowed';
  const setLocalProjectSharedWithTeam = useLegacyWorkspaceMutation(
    cloudOperations.localProjects.setLocalProjectSharedWithTeam
  );
  const cachedRepositories = useAtomValue(workspaceReposCacheAtomFamily(workspaceId));
  const { currentUserId: myAccountId } = useMySessionScope();
  const visibleMachineIndex = useVisibleMachineMetas({
    machineFlockFamilies: CHAT_LANDING_MACHINE_FLOCK_FAMILIES,
  });
  const {
    machines,
    accessByMachineId,
    machineFlockRemoteSyncedMachineIds,
    isLoading: visibleMachinesLoading,
  } = visibleMachineIndex;
  const visibleMachineIds = useMemo(() => Array.from(machines.keys()), [machines]);
  const executorConfigs = allExecutorConfigs;
  const pendingLocalProjectRemovals = usePendingLocalProjectRemovals(visibleMachineIds);
  useLocalProjectRemovalResultNotifications(visibleMachineIds);
  const visibleLocalProjects = useVisibleLocalProjectsFromMachineIndex(visibleMachineIndex);
  const {
    projects: visibleLocalProjectMap,
    accessByProjectKey: visibleLocalProjectAccess,
    isLoading: visibleLocalProjectsLoading,
  } = visibleLocalProjects;
  const getProjectShareErrorMessage = useConvexErrorMessage();
  const {
    sessions: visibleActiveSessions,
    allActiveSessions: visibleAllActiveSessions,
    historyOnlySessionIds: activeReadOnlyIds,
  } = useVisibleSessionMetas();
  useReportVisibleSessionsForEagerSync(
    embeddedSurface?.eagerSyncSourceId ?? 'chat-landing',
    visibleActiveSessions,
    visibleAllActiveSessions
  );
  const { archivedSessions: visibleArchivedSessions, historyOnlySessionIds: archivedReadOnlyIds } =
    useVisibleArchivedSessionMetas();
  const showProjectSharing =
    legacyQueriesEnabled &&
    shouldShowSessionSharing({
      workspaceId,
      activeWorkspaceId: activeOrganization?.id ?? null,
      memberCount: activeOrganization?.members.length ?? null,
    });
  const inboxRows = useWorkspaceNotificationQuery(
    cloudOperations.inbox.listMine,
    workspaceId ? { workspaceId } : 'skip'
  );
  const sharingReviewServerState = useWorkspaceNotificationQuery(
    cloudOperations.inbox.getSharingReviewState,
    workspaceId ? { workspaceId } : 'skip'
  );
  const sharingReviewInboxRevisionRef = useRef<string | null>(null);
  const sharingReviewReconcileRef = useRef({
    workspaceId: null as string | null,
    writerId: createSharingReviewWriterId(),
    attempt: 0,
  });
  const sharingReviewInboxReady = sharingReviewServerState !== undefined;
  if (sharingReviewInboxReady) {
    sharingReviewInboxRevisionRef.current = sharingReviewServerState?.sourceRevision ?? null;
  }
  const reconcileSharingReview = useWorkspaceNotificationMutation(
    cloudOperations.inbox.reconcileSharingReview
  );
  const markInboxItemRead = useWorkspaceNotificationMutation(cloudOperations.inbox.markRead);
  const dismissInboxItem = useWorkspaceNotificationMutation(cloudOperations.inbox.dismiss);
  const suppressSharingReview = useWorkspaceNotificationMutation(
    cloudOperations.inbox.suppressSharingReview
  );
  const handleShareLocalProjectWithTeam = useCallback(
    async (selection: LocalProjectSelection) => {
      if (!workspaceId) throw new Error('Workspace is not ready');
      await setLocalProjectSharedWithTeam({
        workspaceId,
        machineId: selection.machineId,
        localProjectId: selection.localProjectId,
        sharedWithTeam: true,
      });
    },
    [setLocalProjectSharedWithTeam, workspaceId]
  );
  /* Default cross-feature `visibleSessions` reference stays mapped to
     the *active* list — that's what every existing consumer (desktop
     sidebar, project pickers, analytics, etc.) wants. The mobile
     archive toggle picks the archived list explicitly when needed
     (see `mobileHomeChats` / `mobileProjectConversations`). */
  const visibleSessions = visibleActiveSessions;
  // Only the mobile lists show live status; desktop must not re-render on presence changes.
  const liveSessionStatuses = useAtomValue(
    isMobile ? sessionLiveStatusesAtom : noLiveSessionStatusesAtom
  );
  // Best-effort count of sessions this user has already created (active +
  // archived), used to derive `session_number`/`is_first_session_ever` for the
  // activation anchor (spec §3.1). Client-side CRDT visibility is not an
  // authoritative cross-client/CLI count — the server-side union anchor (§3.4)
  // remains the source of truth; this only lets the Web funnel define "first".
  const ownPriorSessionCount = useMemo(() => {
    if (!userId) return 0;
    let count = 0;
    for (const session of visibleActiveSessions) {
      if (session.userId === userId) count += 1;
    }
    for (const session of visibleArchivedSessions) {
      if (session.userId === userId) count += 1;
    }
    return count;
  }, [userId, visibleActiveSessions, visibleArchivedSessions]);
  const ownPriorSessionCountRef = useRef(ownPriorSessionCount);
  ownPriorSessionCountRef.current = ownPriorSessionCount;
  const docMetaCacheReady = useAtomValue(docMetaCacheReadyAtom);
  const localSessionCount = useAtomValue(sessionMetaCountAtom);
  const localProbeResult = useAtomValue(localProbeResultAtom);
  const localProbeAttempted = useAtomValue(localProbeAttemptedAtom);
  const onlineMachineIds = useOnlineMachineIds();
  const presenceSynced = useAtomValue(lodyPresenceSyncStateAtom) === 'synced';
  const presenceSyncedRef = useRef(presenceSynced);
  presenceSyncedRef.current = presenceSynced;
  const realOnlineMachineIdsRef = useRef(realOnlineMachineIds);
  realOnlineMachineIdsRef.current = realOnlineMachineIds;
  const isPresenceMachineOnline = useCallback(
    (machineId: string) => onlineMachineIds.has(machineId as MachineId),
    [onlineMachineIds]
  );
  const isRealPresenceMachineOnline = useCallback(
    (machineId: string) => realOnlineMachineIds.has(machineId as MachineId),
    [realOnlineMachineIds]
  );
  const freshRepositories = useGithubWorkspaceQuery(
    cloudOperations.github.getWorkspaceRepositories,
    githubQueriesEnabled && workspaceId ? { workspaceId } : 'skip'
  );
  const billingEntitlement = useCloudQuery(
    cloudOperations.billing.getWorkspaceBillingEntitlement,
    workspaceId ? { workspaceId } : 'skip'
  );
  const repositories = useMemo(
    () =>
      githubQueriesEnabled
        ? (freshRepositories ?? cachedRepositories ?? undefined)
        : githubQueryStatus === 'blocked'
          ? []
          : undefined,
    [githubQueriesEnabled, githubQueryStatus, freshRepositories, cachedRepositories]
  );
  const isElectron = isElectronRenderer();
  const launchMode = useMemo(() => detectAppLaunchMode(isElectron), [isElectron]);
  const hasGitHubRepos = (repositories?.length ?? 0) > 0;
  const repositoriesReady =
    githubQueryStatus === 'blocked' || (githubQueriesEnabled && freshRepositories !== undefined);
  const sharingReviewState = useMemo(() => {
    const privateMachineIds = Array.from(accessByMachineId.values())
      .filter((access) => access.ownerUserId === userId && !access.sharedWithTeam)
      .map((access) => access.machineId)
      .sort();
    const privateProjectKeys = Array.from(visibleLocalProjectAccess.entries())
      .filter(([, access]) => {
        if (access.ownerUserId !== userId) return false;
        const machineAccess = accessByMachineId.get(access.machineId as MachineId);
        return !access.sharedWithTeam || machineAccess?.sharedWithTeam !== true;
      })
      .map(([key]) => key)
      .sort();
    const sourcesReady = getSharingReviewSourcesReady({
      docMetaCacheReady,
      visibleMachinesLoading,
      visibleLocalProjectsLoading,
      repositoriesReady,
      isMetaRoomFirstSyncPending,
    });
    const teamLooksEmpty = getSharingReviewTeamLooksEmpty({
      sourcesReady,
      machineCount: machines.size,
      localProjectCount: visibleLocalProjectMap.size,
      activeSessionCount: visibleActiveSessions.length,
      archivedSessionCount: visibleArchivedSessions.length,
      githubRepositoryCount: repositories?.length ?? 0,
    });
    const teamHasNoVisibleLocalResources = getSharingReviewTeamHasNoVisibleLocalResources({
      sourcesReady,
      machineCount: machines.size,
      localProjectCount: visibleLocalProjectMap.size,
    });
    const memberRevision = (activeOrganization?.members ?? [])
      .map((member) => member.userId)
      .sort()
      .join(',');
    const privateMachineCount = privateMachineIds.length;
    const privateProjectCount = privateProjectKeys.length;
    return {
      active:
        showProjectSharing &&
        sourcesReady &&
        (privateMachineCount > 0 || privateProjectCount > 0 || teamHasNoVisibleLocalResources),
      ready: sourcesReady,
      privateMachineCount,
      privateProjectCount,
      actionTarget: getSharingReviewActionTarget({ privateMachineCount, privateProjectCount }),
      teamHasNoVisibleLocalResources,
      teamLooksEmpty,
      revision: getSharingReviewSourceRevision([
        `members:${memberRevision}`,
        `machines:${privateMachineIds.join(',')}`,
        `projects:${privateProjectKeys.join(',')}`,
        `no-local:${teamHasNoVisibleLocalResources ? 1 : 0}`,
        `empty:${teamLooksEmpty ? 1 : 0}`,
      ]),
    };
  }, [
    accessByMachineId,
    activeOrganization?.members,
    docMetaCacheReady,
    isMetaRoomFirstSyncPending,
    machines.size,
    repositories,
    repositoriesReady,
    showProjectSharing,
    userId,
    visibleActiveSessions.length,
    visibleArchivedSessions.length,
    visibleLocalProjectAccess,
    visibleLocalProjectMap.size,
    visibleLocalProjectsLoading,
    visibleMachinesLoading,
  ]);
  useEffect(() => {
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
    };
    if (!workspaceId || activeOrganization?.id !== workspaceId) return cancel;
    if (!sharingReviewInboxReady) return cancel;
    const isTeamWorkspace = (activeOrganization?.members.length ?? 0) > 1;
    if (isTeamWorkspace && !sharingReviewState.ready) return cancel;
    const tracker = sharingReviewReconcileRef.current;
    if (tracker.workspaceId !== workspaceId) {
      tracker.workspaceId = workspaceId;
      tracker.writerId = createSharingReviewWriterId();
      tracker.attempt = 0;
    }
    const attempt = ++tracker.attempt;
    const writerId = tracker.writerId;
    const desiredRevision = sharingReviewState.revision;
    const desiredActive = isTeamWorkspace && sharingReviewState.active;
    const expectedSourceRevision = sharingReviewInboxRevisionRef.current;
    void (async () => {
      const result = await reconcileSharingReview({
        workspaceId,
        active: desiredActive,
        sourceRevision: desiredRevision,
        expectedSourceRevision,
        reconcileWriterId: writerId,
        reconcileAttempt: attempt,
      });
      if (
        !result.conflict ||
        !shouldRetrySharingReviewConflict({
          writerId,
          attempt,
          serverWriterId: result.reconcileWriterId,
          serverAttempt: result.reconcileAttempt,
          isLatestAttempt:
            !cancelled &&
            tracker.workspaceId === workspaceId &&
            tracker.writerId === writerId &&
            tracker.attempt === attempt,
        })
      ) {
        return;
      }
      await reconcileSharingReview({
        workspaceId,
        active: desiredActive,
        sourceRevision: desiredRevision,
        expectedSourceRevision: result.sourceRevision,
        reconcileWriterId: writerId,
        reconcileAttempt: attempt,
      });
    })().catch((error) => console.error('Failed to reconcile sharing review', error));
    return cancel;
  }, [
    activeOrganization?.id,
    activeOrganization?.members.length,
    reconcileSharingReview,
    sharingReviewInboxReady,
    sharingReviewState.active,
    sharingReviewState.ready,
    sharingReviewState.revision,
    workspaceId,
  ]);
  const {
    startSession,
    requestSessionDispatch,
    setSessionPinned,
    markSessionRead,
    archiveSession,
    archiveSettledSessions,
    archiveSessions,
    restoreSession,
    deleteArchivedSessions,
    runStatusViewCommand,
    setSessionParentConversation,
  } = useSessionActions();
  const canDeleteSession = useCanPermanentlyDeleteSession();
  const openMobileDrawer = useSetAtom(setMobileDrawerOpenAtom);
  const setBugReportDialogOpen = useSetAtom(bugReportDialogOpenAtom);
  const visibleLocalMachineId = useMemo(() => {
    const machineId = localProbeResult?.machineId as MachineId | undefined;
    return machineId && machines.has(machineId) ? machineId : null;
  }, [localProbeResult?.machineId, machines]);

  const isOwnVisibleMachine = useCallback(
    (machineId: MachineId) => {
      if (visibleLocalMachineId === machineId) return true;
      const access = accessByMachineId.get(machineId);
      return Boolean(userId && access?.ownerUserId === userId);
    },
    [accessByMachineId, userId, visibleLocalMachineId]
  );

  const hasLocalProjects = visibleLocalProjectMap.size > 0;
  const localProjectCount = visibleLocalProjectMap.size;

  const [contextType, setContextType] = useState<SessionContextType>(
    () =>
      preSelectedContext ??
      readChatLandingDefaults(workspaceId)?.contextType ??
      (isMobile ? 'github' : 'chat')
  );
  const analyticsProjectKind = contextType === 'chat' ? null : contextType;

  const { projects: workspaceProjects } = useWorkspaceProjects();
  const [selectedProjectGroupId, setSelectedProjectGroupId] = useState<string | null>(
    preSelectedProjectGroupId
  );
  const selectProjectGroup = useCallback((projectId: string | null) => {
    setSelectedProjectGroupId(projectId);
  }, []);
  const selectedProjectGroup = useMemo(
    () =>
      selectedProjectGroupId
        ? (workspaceProjects.find((project) => project.id === selectedProjectGroupId) ?? null)
        : null,
    [selectedProjectGroupId, workspaceProjects]
  );

  const chatLandingStateOwnerKey = userId ?? null;
  const chatLandingDraftKey = embedding
    ? buildChatLandingSurfaceDraftKey(chatLandingStateOwnerKey, embedding.surface, workspaceSlug)
    : buildChatLandingDraftKey(chatLandingStateOwnerKey, workspaceSlug);
  const draftPromptStore = useStore();
  const [sessionState, setSessionState] = useAtom(
    chatLandingSessionStateAtomFamily(chatLandingDraftKey)
  );
  const [draftPrompt, setDraftPrompt] = useState(sessionState.prompt);
  const currentDraftKeyRef = useRef(chatLandingDraftKey);
  currentDraftKeyRef.current = chatLandingDraftKey;
  const pendingPromptPersistRef = useRef<{ draftKey: string; value: string } | null>(null);
  const promptPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSyncedStoragePromptRef = useRef({
    draftKey: chatLandingDraftKey,
    value: sessionState.prompt,
  });
  const cancelPendingPromptPersist = useCallback(() => {
    if (promptPersistTimerRef.current !== null) {
      clearTimeout(promptPersistTimerRef.current);
      promptPersistTimerRef.current = null;
    }
    pendingPromptPersistRef.current = null;
  }, []);
  const [renderedPromptDraftKey, setRenderedPromptDraftKey] = useState(chatLandingDraftKey);
  if (renderedPromptDraftKey !== chatLandingDraftKey) {
    setRenderedPromptDraftKey(chatLandingDraftKey);
    setDraftPrompt(sessionState.prompt);
    lastSyncedStoragePromptRef.current = {
      draftKey: chatLandingDraftKey,
      value: sessionState.prompt,
    };
  } else if (
    lastSyncedStoragePromptRef.current.draftKey === chatLandingDraftKey &&
    lastSyncedStoragePromptRef.current.value !== sessionState.prompt
  ) {
    // Any storage change that differs from our last synced write is an external
    // mutation (e.g. TodayConvertDialog or session mention append); adopt it and
    // cancel any pending local debounce so it cannot overwrite the external edit.
    cancelPendingPromptPersist();
    lastSyncedStoragePromptRef.current = {
      draftKey: chatLandingDraftKey,
      value: sessionState.prompt,
    };
    if (draftPrompt !== sessionState.prompt) {
      setDraftPrompt(sessionState.prompt);
    }
  }
  const flushPendingPromptPersist = useCallback(() => {
    if (promptPersistTimerRef.current !== null) {
      clearTimeout(promptPersistTimerRef.current);
      promptPersistTimerRef.current = null;
    }
    const pending = pendingPromptPersistRef.current;
    if (!pending) return;
    pendingPromptPersistRef.current = null;
    if (pending.draftKey === currentDraftKeyRef.current) {
      lastSyncedStoragePromptRef.current = { draftKey: pending.draftKey, value: pending.value };
    }
    draftPromptStore.set(chatLandingSessionStateAtomFamily(pending.draftKey), (prev) =>
      prev.prompt === pending.value ? prev : { ...prev, prompt: pending.value }
    );
  }, [draftPromptStore]);
  const takePendingPromptForCurrentDraft = useCallback((): string | null => {
    const pending = pendingPromptPersistRef.current;
    if (!pending || pending.draftKey !== chatLandingDraftKey) return null;
    if (promptPersistTimerRef.current !== null) {
      clearTimeout(promptPersistTimerRef.current);
      promptPersistTimerRef.current = null;
    }
    pendingPromptPersistRef.current = null;
    lastSyncedStoragePromptRef.current = { draftKey: pending.draftKey, value: pending.value };
    return pending.value;
  }, [chatLandingDraftKey]);
  const prompt = draftPrompt;
  const submittingRef = useRef(false);
  const restoreFocusAfterSubmitRef = useRef(false);
  const pastedTextDrafts = useMemo(
    () => sanitizePastedTextDrafts(sessionState.pastedTextDrafts),
    [sessionState.pastedTextDrafts]
  );
  /**
   * Committed mention ranges, kept for the before-send rewrite. `@path` and
   * `#123` survive into the sent text unchanged, so the range is the only
   * record that the region was ever a mention.
   *
   * The persisted copy is the only copy. It is narrower than the live range —
   * no `pasted_text`, no kindless range — and neither rewrite builder wants
   * either of those: pasted text is rebuilt from `pastedTextDrafts`, and a
   * range with no kind has nothing to dispatch on. Holding a second live list
   * beside it would be two states updated from one callback that must not
   * drift, which is the bug `session-chat-input-area.tsx` documents.
   */
  const persistedMentionRanges = sessionState.mentionRanges;
  const handleMentionRangesChange = useCallback(
    (ranges: MentionRange[]) => {
      if (submittingRef.current) return;
      // Stored with the prompt so a returning draft does not have to have its
      // mentions recognised again from the text — which only works once each
      // source has loaded, and not at all for one that never does.
      const persisted = toPersistedMentionRanges(ranges);
      const pendingPrompt = takePendingPromptForCurrentDraft();
      setSessionState((prev) => {
        const nextPrompt = pendingPrompt ?? prev.prompt;
        if (
          prev.prompt === nextPrompt &&
          arePersistedMentionRangesEqual(prev.mentionRanges ?? [], persisted)
        ) {
          return prev;
        }
        return { ...prev, prompt: nextPrompt, mentionRanges: persisted };
      });
    },
    [setSessionState, takePendingPromptForCurrentDraft]
  );
  const [composerStatus, setComposerStatus] = useState<{
    message: ReactNode;
    tone: 'error' | 'warning' | 'info';
  } | null>(null);
  const setPrompt = useCallback(
    (value: string) => {
      setDraftPrompt(value);
      setComposerStatus(null);
      pendingPromptPersistRef.current = { draftKey: chatLandingDraftKey, value };
      if (promptPersistTimerRef.current !== null) {
        clearTimeout(promptPersistTimerRef.current);
      }
      promptPersistTimerRef.current = setTimeout(() => {
        promptPersistTimerRef.current = null;
        flushPendingPromptPersist();
      }, 300);
    },
    [chatLandingDraftKey, flushPendingPromptPersist]
  );
  const setComposerError = useCallback((message: string) => {
    setComposerStatus({ message, tone: 'error' });
  }, []);
  const setPastedTextDrafts = useCallback(
    (drafts: PastedTextDraft[]) => {
      const pendingPrompt = takePendingPromptForCurrentDraft();
      setSessionState((prev) => {
        const nextPrompt = pendingPrompt ?? prev.prompt;
        const sanitizedDrafts = sanitizePastedTextDrafts(drafts);
        if (
          prev.prompt === nextPrompt &&
          arePastedTextDraftsEqual(sanitizePastedTextDrafts(prev.pastedTextDrafts), sanitizedDrafts)
        ) {
          return prev;
        }
        return { ...prev, prompt: nextPrompt, pastedTextDrafts: sanitizedDrafts };
      });
      setComposerStatus(null);
    },
    [setSessionState, takePendingPromptForCurrentDraft]
  );

  const [selectedMachineId, setSelectedMachineId] = useState<MachineId | null>(null);

  // Which machines hold a copy of each repository, as their daemons publish it.
  const projectRepositoryCopies = useMemo(
    () => buildProjectRepositoryCopyIndex(visibleLocalProjects.registeredProjects.values()),
    [visibleLocalProjects.registeredProjects]
  );
  // Without GitHub integration (local-only) a repository Member the machine
  // has no copy of cannot be cloned. A conversation always gets the whole
  // group, so such a group cannot start on this machine.
  const canCloneProjectRepositories = useAppCapability('githubIntegration');
  const selectedProjectGroupAvailability = useMemo(
    () =>
      selectedProjectGroup
        ? getProjectGroupMachineAvailability(
            selectedProjectGroup,
            selectedMachineId,
            projectRepositoryCopies
          )
        : null,
    [projectRepositoryCopies, selectedMachineId, selectedProjectGroup]
  );
  const projectGroupMissingMemberIds =
    selectedProjectGroupAvailability?.kind === 'available'
      ? selectedProjectGroupAvailability.missing
      : EMPTY_PROJECT_MEMBER_IDS;
  const projectGroupLacksLocalCopies =
    !canCloneProjectRepositories && projectGroupMissingMemberIds.size > 0;
  const projectGroupLaunchTarget = useMemo(
    () => (selectedProjectGroup ? resolveProjectGroupLaunchTarget(selectedProjectGroup) : null),
    [selectedProjectGroup]
  );
  const projectGroupUsesRepositoryMembers =
    projectGroupLaunchTarget?.kind === 'ready' &&
    projectGroupLaunchTarget.members.some(
      (member) => member.source.kind === 'github' && member.source.preferLocal === true
    );
  const projectGroupPinnedMachineId =
    projectGroupLaunchTarget?.kind === 'ready' ? projectGroupLaunchTarget.machineId : null;
  const projectGroupPinnedMachineIdRef = useRef(projectGroupPinnedMachineId);
  projectGroupPinnedMachineIdRef.current = projectGroupPinnedMachineId;
  // Workspace defaults restore independently of a one-draft target from setup.
  const [ordinaryAgent, setOrdinaryAgent] = useState<AgentSelection | null>(null);
  const [reservingPrivate, setReservingPrivate] = useState(false);
  const [privateDraft, setPrivateDraft] = useAtom(privateDraftAtomFamily(chatLandingDraftKey));
  const selectedAgent = ordinaryAgent;
  const selectedConfig = useMemo<AgentConfigMeta | undefined>(
    () =>
      selectedAgent ? executorConfigs.find((cfg) => cfg.id === selectedAgent.agentId) : undefined,
    [executorConfigs, selectedAgent]
  );
  const clearAutomaticAgentFallbackRef = useRef<
    (explicitOrdinary?: AgentSelection | null) => void
  >(() => {});
  const setSelectedAgent = useCallback((value: AgentSelection | null) => {
    clearAutomaticAgentFallbackRef.current(value);
    setOrdinaryAgent(value);
  }, []);
  const preparingPrompt = useRef<AbortController | null>(null);
  const sendDetached = useRef(false);
  useLayoutEffect(
    () => () => {
      if (!sendDetached.current) preparingPrompt.current?.abort();
    },
    [workspaceId]
  );
  const [submitting, setSubmitting] = useState(false);
  useLayoutEffect(() => {
    if (!submitting && restoreFocusAfterSubmitRef.current) {
      restoreFocusAfterSubmitRef.current = false;
      promptTextareaRef.current?.focus({ preventScroll: true });
    }
  }, [submitting]);
  // The project selector always uses the machine-aware picker so multi-machine
  // workspaces can choose the target explicitly. Standalone Electron entry
  // points such as the sidebar and onboarding may still use the native dialog.
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectInitialMachineId, setAddProjectInitialMachineId] = useState<MachineId | null>(
    null
  );
  const openAddProjectDialog = useCallback((initialMachineId?: MachineId | null) => {
    setAddProjectInitialMachineId(initialMachineId ?? null);
    setAddProjectOpen(true);
  }, []);
  const handleAddProjectOpenChange = useCallback((open: boolean) => {
    setAddProjectOpen(open);
    if (!open) {
      setAddProjectInitialMachineId(null);
    }
  }, []);
  /* The new-chat page sits over the mounted home or project screen. */
  const [mobileNewChatOpen, setMobileNewChatOpen] = useState(false);
  const [restoreMobileProject, setRestoreMobileProject] = useState(false);
  const [mobileCreatedSessionId, setMobileCreatedSessionId] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (mobileCreatedSessionId && mobilePresentedSessionId === mobileCreatedSessionId) {
      setMobileNewChatOpen(false);
      setMobileCreatedSessionId(null);
    }
  }, [mobileCreatedSessionId, mobilePresentedSessionId]);

  /* Mobile-only: controls the bottom-sheet workspace switcher launched
     from the home screen's workspace pill. Replaces the inline dropdown
     so the switcher can host create / invite actions in a layout that
     matches the rest of the mobile chrome. */
  const [mobileWorkspaceSheetOpen, setMobileWorkspaceSheetOpen] = useState(false);
  /* Standalone "create workspace" bottom-sheet. We open this from the
     workspace switcher's create-row instead of routing to
     /settings/account — that destination was a relic from before the
     mobile create flow existed and was an actively confusing UX
     (settings ≠ where you go to create something new). */
  const [mobileCreateWorkspaceOpen, setMobileCreateWorkspaceOpen] = useState(false);
  const [selectedRepo, setSelectedRepo] = useState<string | undefined>(undefined);
  const selectedRepoWorktreeSetup = useMemo(() => {
    if (!selectedRepo) return undefined;
    return freshRepositories?.find((repo) => repo.fullName === selectedRepo)?.worktreeSetup;
  }, [selectedRepo, freshRepositories]);
  const selectedRepoWorktreeCleanup = useMemo(() => {
    if (!selectedRepo) return undefined;
    return freshRepositories?.find((repo) => repo.fullName === selectedRepo)?.worktreeCleanup;
  }, [selectedRepo, freshRepositories]);
  const [selectedBranch, setSelectedBranch] = useState<string | null>(null);

  const [selectedLocalProject, setSelectedLocalProject] = useState<LocalProjectSelection | null>(
    null
  );
  const [gitLabSelection, setGitLabSelection] =
    useState<GitLabSelectionState>(EMPTY_GITLAB_SELECTION);
  const selectedGitLabRepo = gitLabSelection.repo;
  const selectedGitLabBranch = gitLabSelection.branch;
  const gitlabBranchQuery = gitLabSelection.branchQuery;
  const selectGitLabRepo = useCallback(
    (repo: GitLabRepoSelection, branch: string | null = repo.defaultBranch ?? null) => {
      setGitLabSelection({ repo, branch, branchQuery: '' });
    },
    []
  );
  const clearGitLabSelection = useCallback(() => {
    setGitLabSelection(EMPTY_GITLAB_SELECTION);
  }, []);
  const setSelectedGitLabBranch = useCallback((branch: string | null) => {
    setGitLabSelection((prev) => (prev.branch === branch ? prev : { ...prev, branch }));
  }, []);
  const setGitLabBranchQuery = useCallback((branchQuery: string) => {
    setGitLabSelection((prev) =>
      prev.branchQuery === branchQuery ? prev : { ...prev, branchQuery }
    );
  }, []);
  const activeGitLabRepo =
    contextType === 'chat' &&
    !selectedProjectGroupId &&
    selectedGitLabRepo &&
    (!selectedMachineId || selectedGitLabRepo.machineId === selectedMachineId)
      ? selectedGitLabRepo
      : null;
  const [localGitState, setLocalGitState] = useState<LocalProjectGitStateEntry | null>(null);
  const [localGitStateError, setLocalGitStateError] = useState<string | null>(null);
  const [localGitStateRetryNonce, setLocalGitStateRetryNonce] = useState(0);
  const [selectedLocalBranchState, setSelectedLocalBranchState] =
    useState<LocalProjectBranchSelection | null>(null);
  const [selectedWorkdirModeState, setSelectedWorkdirModeState] =
    useState<LocalProjectWorkdirModeSelection | null>(null);
  const [loadingLocalGitState, setLoadingLocalGitState] = useState(false);
  const [loadingMoreLocalBranches, setLoadingMoreLocalBranches] = useState(false);
  const [branchPickerOpen, setBranchPickerOpen] = useState(false);
  const [branchSearchInput, setBranchSearchInput] = useState('');
  const [debouncedBranchQuery, setDebouncedBranchQuery] = useState('');

  const promptTextareaRef = useRef<ComposerInputElement>(null);
  const mentionActionsRef = useRef<CombinedMentionTextareaHandle | null>(null);
  // Scope root for the keyboard-nav controller (arrow roving over the desktop landing's
  // config + composer column). Mobile/touch keeps native focus behavior.
  const keyboardNavRef = useRef<HTMLDivElement>(null);
  const keyboardNavEnabled = !isMobile;
  useChatLandingKeyboardNav(keyboardNavRef, {
    enabled: keyboardNavEnabled,
  });

  // Focus the new-chat composer with ⌘L on the landing. Shares the `session.focusInput`
  // command id (and binding) with the in-session composer; the two surfaces don't both
  // "win" the shortcut — on desktop only one mounts at a time, and on mobile the registry
  // stack lets the most-recently-mounted (the open session) take the binding.
  useCommand({
    id: 'session.focusInput',
    title: t('commands.session.focusInput', 'Focus Current Input'),
    category: 'Editor',
    keybindings: getCommandKeybindings('session.focusInput'),
    when: () => Boolean(promptTextareaRef.current),
    run: () => {
      const el = promptTextareaRef.current;
      if (!el) return;
      // Where keyboard nav is on, ⌘L is a toggle: focus the composer, or — when it's
      // already focused — leave its focus mode and hand control to the option ring (Esc
      // does the same from the keyboard-nav controller).
      if (keyboardNavEnabled && document.activeElement === el) {
        focusFirstChatLandingOption(keyboardNavRef.current, el);
        return;
      }
      el.focus();
    },
  });
  useCommand(
    {
      id: 'session.openSlashHub',
      title: t('commands.session.openSlashHub', 'Open Slash Command Hub'),
      category: 'Editor',
      keybindings: getCommandKeybindings('session.openSlashHub'),
      when: () => canOpenDesktopSlashHubForElement(promptTextareaRef.current),
      run: () => {
        openDesktopSlashHubForElement(promptTextareaRef.current);
      },
    },
    !isMobile && !isEmbedded
  );
  const firePaywallShownOnce = useFireOncePerKey();
  const previousContextTypeRef = useRef(contextType);
  const preSelectionAppliedRef = useRef<string | null>(null);
  const previousPreSelectionKeyRef = useRef<string | null>(null);
  // False while a just-applied URL intent has not rendered yet; the selection
  // mirror must not compare against that pre-application state.
  const selectionSyncArmedRef = useRef(false);
  const selectedLocalProjectRef = useRef<LocalProjectSelection | null>(null);
  selectedLocalProjectRef.current = selectedLocalProject;
  // `machines` is read inside fetchLocalGitState only for an offline pre-check.
  // Read it through a ref so the heartbeat-driven identity churn of `machines`
  // (lastSeen is rewritten every ~20s per online machine) does not re-create
  // fetchLocalGitState and needlessly re-run the git-state loading effect every
  // few seconds. Online↔offline transitions that *should* re-trigger a load are
  // tracked separately via `selectedLocalProjectMachineOnline`.
  const machinesRef = useRef(machines);
  machinesRef.current = machines;
  const selectedLocalProjectMachineId = selectedLocalProject?.machineId ?? null;
  const activeLocalProjectId = selectedLocalProject?.localProjectId ?? null;
  const defaultMcpMachineId =
    contextType === 'local'
      ? (selectedLocalProjectMachineId ?? selectedMachineId ?? selectedAgent?.machineId ?? null)
      : (selectedMachineId ?? selectedAgent?.machineId ?? null);
  // A new conversation starts from its target project's or machine's defaults.
  // Branch and worktree are not part of the project's identity, so they are left out.
  const [mcpAttentionRequest, setMcpAttentionRequest] = useState<
    (McpSendAttentionRequest & { ids: McpServerId[] }) | null
  >(null);
  const mcpSelection = useSessionMcpSelection(undefined, {
    disabled: submitting,
    defaultsTarget:
      contextType === 'local' && activeLocalProjectId
        ? {
            project: { kind: 'local', localProjectId: activeLocalProjectId },
            machineId: defaultMcpMachineId,
          }
        : contextType === 'github' && selectedRepo
          ? {
              project: { kind: 'github', repoFullName: selectedRepo, branch: '' },
              machineId: defaultMcpMachineId,
            }
          : activeGitLabRepo
            ? {
                project: { kind: 'gitlab', remoteRepo: activeGitLabRepo.remoteRepo, branch: '' },
                machineId: activeGitLabRepo.machineId,
              }
            : { project: null, machineId: defaultMcpMachineId },
  });
  const hasWorkspaceRuntime = Boolean(runtime);
  const canUseSelectedLocalProjectDesktopControl = useMemo(
    () =>
      isElectron &&
      selectedLocalProjectMachineId !== null &&
      visibleLocalMachineId === selectedLocalProjectMachineId,
    [isElectron, selectedLocalProjectMachineId, visibleLocalMachineId]
  );
  const selectedLocalProjectMeta = useMemo<LocalProjectMeta | null>(() => {
    if (!selectedLocalProject) return null;
    const key = getLocalProjectVisibilityKey(
      selectedLocalProject.machineId,
      selectedLocalProject.localProjectId
    );
    return (
      visibleLocalProjectMap.get(key)?.project ??
      machines.get(selectedLocalProject.machineId)?.localProjects?.[
        selectedLocalProject.localProjectId
      ] ??
      null
    );
  }, [machines, selectedLocalProject, visibleLocalProjectMap]);
  const syncedLocalGitSummary = useMemo(
    () => deriveLocalProjectGitStateFromMeta(selectedLocalProjectMeta),
    [selectedLocalProjectMeta]
  );
  const activeFetchedLocalGitState = useMemo(() => {
    if (
      !selectedLocalProject ||
      localGitState?.machineId !== selectedLocalProject.machineId ||
      localGitState?.localProjectId !== selectedLocalProject.localProjectId
    ) {
      return null;
    }
    return localGitState.state;
  }, [localGitState, selectedLocalProject]);
  const activeLocalGitState = useMemo<LocalProjectObservedGitState | null>(() => {
    if (activeFetchedLocalGitState) {
      if (!activeFetchedLocalGitState.git) return activeFetchedLocalGitState;
      return {
        ...activeFetchedLocalGitState,
        githubRepoFullName:
          activeFetchedLocalGitState.githubRepoFullName ??
          selectedLocalProjectMeta?.githubRepoFullName?.trim() ??
          null,
        remoteRepo:
          activeFetchedLocalGitState.remoteRepo ?? selectedLocalProjectMeta?.remoteRepo ?? null,
      };
    }
    return syncedLocalGitSummary;
  }, [activeFetchedLocalGitState, selectedLocalProjectMeta, syncedLocalGitSummary]);
  const selectedLocalBranch = useMemo(() => {
    if (!activeLocalProjectId) return null;
    const explicitBranch =
      selectedLocalBranchState?.localProjectId === activeLocalProjectId
        ? selectedLocalBranchState.branch
        : null;
    if (!activeLocalGitState) return explicitBranch;
    return resolveLocalProjectBranchSelection(activeLocalGitState, explicitBranch);
  }, [activeLocalGitState, activeLocalProjectId, selectedLocalBranchState]);
  const selectedWorkdirMode = useMemo<WorkdirMode>(() => {
    if (
      !activeLocalProjectId ||
      selectedWorkdirModeState?.localProjectId !== activeLocalProjectId
    ) {
      return 'local';
    }
    return selectedWorkdirModeState.mode;
  }, [activeLocalProjectId, selectedWorkdirModeState]);
  const worktreeAvailable = getLocalProjectWorktreeAvailability(activeLocalGitState);
  const effectiveWorkdirMode: WorkdirMode =
    selectedWorkdirMode === 'worktree' && worktreeAvailable ? 'worktree' : 'local';
  const handleWorkdirModeChange = useCallback(
    (mode: WorkdirMode) => {
      if (!activeLocalProjectId) return;
      setSelectedWorkdirModeState({ localProjectId: activeLocalProjectId, mode });
    },
    [activeLocalProjectId]
  );
  useEffect(() => {
    setBranchPickerOpen(false);
    setBranchSearchInput('');
    setDebouncedBranchQuery('');
  }, [activeLocalProjectId, selectedLocalProjectMachineId]);
  useEffect(() => {
    const trimmed = branchSearchInput.trim();
    if (!trimmed) {
      setDebouncedBranchQuery('');
      return undefined;
    }
    const timer = setTimeout(() => {
      setDebouncedBranchQuery(trimmed);
    }, LOCAL_PROJECT_BRANCH_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [branchSearchInput]);
  useEffect(() => {
    setComposerStatus(null);
  }, [
    activeLocalProjectId,
    contextType,
    selectedAgent?.agentId,
    selectedBranch,
    selectedLocalBranch,
    effectiveWorkdirMode,
    selectedMachineId,
    selectedRepo,
  ]);
  useEffect(() => {
    if (contextType !== 'local' || !activeLocalProjectId) {
      setSelectedWorkdirModeState(null);
      return;
    }
    setSelectedWorkdirModeState({
      localProjectId: activeLocalProjectId,
      mode: readWorkdirModePreference(activeLocalProjectId),
    });
  }, [activeLocalProjectId, contextType]);
  const handleSelectedLocalProjectChange = useCallback(
    (nextProject: LocalProjectSelection | null) => {
      selectedLocalProjectRef.current = nextProject;
      setSelectedLocalProject(nextProject);
      if (nextProject) {
        setSelectedMachineId((current) =>
          current === nextProject.machineId ? current : nextProject.machineId
        );
      }
      setLoadingLocalGitState(Boolean(nextProject));
    },
    []
  );
  const getFirstVisibleLocalProjectForMachine = useCallback(
    (machineId: MachineId): LocalProjectSelection | null => {
      for (const entry of visibleLocalProjectMap.values()) {
        if (entry.machineId === machineId) {
          return {
            machineId,
            localProjectId: entry.project.id,
          };
        }
      }
      return null;
    },
    [visibleLocalProjectMap]
  );
  const handleSelectedLocalBranchChange = useCallback((nextBranch: string | null) => {
    const currentProject = selectedLocalProjectRef.current;
    if (!currentProject) {
      setSelectedLocalBranchState(null);
      return;
    }
    setSelectedLocalBranchState({
      localProjectId: currentProject.localProjectId,
      branch: nextBranch?.trim() || null,
    });
  }, []);
  const handleLocalGitStateRetry = useCallback(() => {
    setLocalGitStateError(null);
    setLocalGitStateRetryNonce((value) => value + 1);
  }, []);

  const urlNamesSelection = hasChatLandingSelectionParams(preSelection);
  const shouldRestoreContextType = !urlNamesSelection;
  const {
    sessionId: draftSessionId,
    ensureSessionId: ensureDraftSessionId,
    resetSessionId: resetDraftSessionId,
    reserveSessionId: reservePrivateId,
  } = useChatLandingDraftSession(chatLandingDraftKey);
  const attachmentInputRef = useRef<HTMLInputElement>(null);
  const {
    imageItems,
    attachments: imageDraftAttachments,
    hasBlockingImages,
    hasUploadedImages,
    canAddMoreImages,
    addFiles,
    handlePromptPaste: handleImagePromptPaste,
    handleRemoveImage,
    handleRetryImage,
    clearPendingImages,
    buildInputBlocks,
  } = useChatLandingImageDraft({
    draftKey: chatLandingDraftKey,
    workspaceId: (workspaceId as WorkspaceId | null) ?? null,
    authToken,
    isMobile,
    projectKind: contextType === 'chat' ? null : contextType,
    sessionId: draftSessionId,
    ensureSessionId: ensureDraftSessionId,
  });
  const {
    fileItems,
    attachments: fileDraftAttachments,
    forkContext,
    hasBlockingFiles,
    hasUploadedFiles,
    canAddMoreFiles,
    addFiles: addFileAttachments,
    handleRemoveFile,
    handleRetryFile,
    clearPendingFiles,
    buildFileInputBlocks,
  } = useChatLandingFileDraft({
    draftKey: chatLandingDraftKey,
    workspaceId: (workspaceId as WorkspaceId | null) ?? null,
    authToken,
    machineId: selectedMachineId,
    sessionId: draftSessionId,
    ensureSessionId: ensureDraftSessionId,
  });
  const updateLandingRunConfigDraft = useSetAtom(updateChatLandingRunConfigDraftAtom);
  // The page keeps its draft across route unmounts; an embedded landing's
  // draft lives only as long as its host, so closing it releases previews,
  // uploads, the reserved id and the stored text.
  useEffect(() => {
    const onFocusOut = (event: FocusEvent) => {
      if (event.target === promptTextareaRef.current) {
        flushPendingPromptPersist();
      }
    };
    const onPageHide = () => {
      flushPendingPromptPersist();
    };
    document.addEventListener('focusout', onFocusOut);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    return () => {
      document.removeEventListener('focusout', onFocusOut);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      flushPendingPromptPersist();
    };
  }, [chatLandingDraftKey, flushPendingPromptPersist]);

  const releaseEmbeddedDraftRef = useLatestRef(() => {
    cancelPendingPromptPersist();
    clearPendingImages();
    clearPendingFiles();
    resetDraftSessionId();
    setPrivateDraft(null);
    updateLandingRunConfigDraft({ type: 'clear-draft', draftKey: chatLandingDraftKey });
    setSessionState(RESET);
  });
  useLayoutEffect(() => {
    if (!isEmbedded) return undefined;
    const release = releaseEmbeddedDraftRef;
    return () => release.current();
  }, [isEmbedded, releaseEmbeddedDraftRef]);
  const insertLargePastedTextAtSelection = useCallback(
    (text: string) => {
      const normalizedText = normalizePastedTextDraft(text).trim();
      if (!normalizedText) {
        return false;
      }

      const promptInput = promptTextareaRef.current;
      const currentValue = promptInput ? getComposerText(promptInput) : prompt;
      const promptSelection = promptInput ? getComposerSelection(promptInput) : null;
      const selectionStart = promptSelection?.start ?? null;
      const selectionEnd = promptSelection?.end ?? null;
      const result = insertPastedTextDraft({
        currentValue,
        drafts: pastedTextDrafts,
        pastedText: normalizedText,
        displayText: wrapPastedTextChipLabel(
          t('composer.pastedTextInlineLabel', '[Pasted {{charCount}} chars]', {
            charCount: numberFormatter.format(getPastedTextCharacterCount(normalizedText)),
          })
        ),
        selectionStart,
        selectionEnd,
      });

      if (!result) {
        return false;
      }

      const editEnd = Math.max(
        result.draft.start,
        Math.min(selectionEnd ?? result.draft.start, currentValue.length)
      );

      if (
        mentionActionsRef.current?.insertExternalMention({
          text: result.draft.displayText,
          id: result.draft.id,
          at: result.draft.start,
          replaceEnd: editEnd,
          meta: toPastedTextMentionMeta(result.draft),
        })
      ) {
        setComposerStatus(null);
        return true;
      }

      cancelPendingPromptPersist();
      setDraftPrompt(result.nextValue);
      lastSyncedStoragePromptRef.current = {
        draftKey: chatLandingDraftKey,
        value: result.nextValue,
      };
      setSessionState((prev) => ({
        ...prev,
        prompt: result.nextValue,
        pastedTextDrafts: result.nextDrafts,
      }));
      setComposerStatus(null);

      requestAnimationFrame(() => {
        promptTextareaRef.current?.focus();
        setComposerSelection(promptTextareaRef.current, result.caret, result.caret);
      });

      return true;
    },
    [
      cancelPendingPromptPersist,
      chatLandingDraftKey,
      numberFormatter,
      pastedTextDrafts,
      prompt,
      setSessionState,
      t,
    ]
  );

  useEffect(() => {
    if (!embeddedMobile) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLTextAreaElement ||
      active?.closest('[contenteditable]:not([contenteditable="false"])')
    ) {
      promptTextareaRef.current?.focus({ preventScroll: true });
    }
    embeddingRef.current?.onPresented?.();
  }, [embeddedMobile, embeddingRef]);

  // Auto-focus textarea on mount (desktop only)
  const mobileKeyboardRef = useRef(usesMobileKeyboardAction);
  mobileKeyboardRef.current = usesMobileKeyboardAction;
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      if (!mobileKeyboardRef.current) {
        promptTextareaRef.current?.focus();
      }
    });
    return () => cancelAnimationFrame(id);
  }, []);

  const preSelectionKey = buildChatLandingPreSelectionKey({
    context: preSelectedProjectGroupId
      ? 'group'
      : preSelectedGitLabTarget
        ? 'gitlab'
        : preSelectedContext,
    machine: preSelectedMachine,
    project: preSelectedProject,
    repo: preSelectedRepo,
    baseUrl: preSelectedGitLabTarget ? preSelectedGitLabTarget.baseUrl : preSelectedBaseUrl,
    group: preSelectedProjectGroupId ?? undefined,
  });
  useEffect(() => {
    const previousPreSelectionKey = previousPreSelectionKeyRef.current;
    if (preSelectionAppliedRef.current === preSelectionKey) return;

    if (preSelectedGitLabTarget) {
      const targetMachineId =
        preSelectedGitLabTarget.machineId ??
        selectedMachineId ??
        selectedAgent?.machineId ??
        visibleLocalMachineId ??
        null;
      // Wait for a machine identity if the URL omitted `machine=` so we never
      // drop a GitLab pre-selection into plain chat.
      if (!targetMachineId) return;
      previousPreSelectionKeyRef.current = preSelectionKey;
      preSelectionAppliedRef.current = preSelectionKey;
      selectionSyncArmedRef.current = false;
      selectProjectGroup(null);
      setContextType('chat');
      if (selectedMachineId !== targetMachineId) {
        setSelectedMachineId(targetMachineId);
      }
      selectGitLabRepo(
        {
          machineId: targetMachineId,
          remoteRepo: {
            provider: 'gitlab',
            baseUrl: preSelectedGitLabTarget.baseUrl,
            repoPath: preSelectedGitLabTarget.repoPath,
          },
        },
        null
      );
      return;
    }

    previousPreSelectionKeyRef.current = preSelectionKey;
    preSelectionAppliedRef.current = preSelectionKey;
    // The applied selection reaches state next render; disarm the mirror so it
    // cannot race this intent with the still-stale selection (see the mirror
    // effect below, which must run after this one).
    selectionSyncArmedRef.current = false;

    if (preSelectedProjectGroupId) {
      setContextType('chat');
      clearGitLabSelection();
      selectProjectGroup(preSelectedProjectGroupId);
      return;
    }
    if (preSelectedContext || preSelectedRepo) {
      selectProjectGroup(null);
      clearGitLabSelection();
    }
    if (preSelectedContext === 'chat') {
      setContextType('chat');
    } else if (preSelectedContext === 'local' && preSelectedMachine && preSelectedProject) {
      setContextType('local');
      const currentProject = selectedLocalProjectRef.current;
      if (
        currentProject?.machineId !== preSelectedMachine ||
        currentProject?.localProjectId !== preSelectedProject
      ) {
        handleSelectedLocalProjectChange({
          machineId: preSelectedMachine as MachineId,
          localProjectId: preSelectedProject as LocalProjectId,
        });
      }
    } else if (preSelectedRepo) {
      setContextType('github');
      setSelectedRepo(preSelectedRepo);
    } else if (previousPreSelectionKey?.startsWith('local|')) {
      // A sidebar removal navigates from a URL-named local project to plain
      // `/chat` while this landing stays mounted. Clear the stale local
      // selection before the optimistic Flock overlay can report it missing.
      handleSelectedLocalProjectChange(null);
    }
  }, [
    preSelectionKey,
    preSelectedContext,
    preSelectedMachine,
    preSelectedProject,
    preSelectedRepo,
    preSelectedProjectGroupId,
    preSelectedGitLabTarget,
    selectedMachineId,
    selectedAgent?.machineId,
    visibleLocalMachineId,
    selectProjectGroup,
    selectGitLabRepo,
    clearGitLabSelection,
    handleSelectedLocalProjectChange,
  ]);

  // The composer owns the selection once pre-selection is applied. When the
  // URL names a selection, it must keep telling the truth: steering or
  // clearing the composer would otherwise leave a stale project in the URL,
  // and re-activating that project's sidebar row would be an identical-URL
  // no-op. A plain /chat URL names nothing and stays plain, so restored
  // defaults and auto-selection never rewrite the home landing's address.
  const selectionSearch = useMemo(() => {
    const effective: ChatLandingEffectiveSelection = selectedProjectGroupId
      ? { kind: 'group', projectId: selectedProjectGroupId }
      : activeGitLabRepo
        ? {
            kind: 'gitlab',
            machineId: activeGitLabRepo.machineId,
            remoteRepo: activeGitLabRepo.remoteRepo,
          }
        : contextType === 'chat'
          ? { kind: 'chat' }
          : contextType === 'local' && selectedLocalProject
            ? {
                kind: 'local',
                machineId: selectedLocalProject.machineId,
                localProjectId: selectedLocalProject.localProjectId,
              }
            : contextType === 'github' && selectedRepo
              ? { kind: 'github', repoFullName: selectedRepo }
              : { kind: 'incomplete' };
    return getChatLandingSelectionSearch(effective);
  }, [activeGitLabRepo, contextType, selectedLocalProject, selectedProjectGroupId, selectedRepo]);
  useEffect(() => {
    if (!onSelectionUrlSync) return;
    const selectionKey = buildChatLandingPreSelectionKey({
      context: selectionSearch.context,
      machine: selectionSearch.machine,
      project: selectionSearch.project,
      repo: selectionSearch.repo,
      baseUrl: selectionSearch.baseUrl,
      group: selectionSearch.group,
    });
    const decision = getChatLandingSelectionSyncDecision({
      urlNamesSelection,
      intentApplied: preSelectionAppliedRef.current === preSelectionKey,
      armed: selectionSyncArmedRef.current,
      urlKey: preSelectionKey,
      selectionKey,
    });
    if (decision === 'arm') {
      selectionSyncArmedRef.current = true;
      return;
    }
    if (decision !== 'sync') return;
    // The URL will soon name this state-originated selection; stamp it as
    // already applied so the pre-selection effect does not re-apply it.
    preSelectionAppliedRef.current = selectionKey;
    onSelectionUrlSync(selectionSearch);
  }, [onSelectionUrlSync, urlNamesSelection, preSelectionKey, selectionSearch]);

  useEffect(() => {
    if (contextType !== 'local' || !selectedLocalProject) return;
    const machineMeta = machines.get(selectedLocalProject.machineId);
    const machineAccess = accessByMachineId.get(selectedLocalProject.machineId);
    const machineOwnerUserId = machineAccess?.ownerUserId ?? machineMeta?.ownerUserId;
    const projectAccess = visibleLocalProjectAccess.get(
      getLocalProjectVisibilityKey(
        selectedLocalProject.machineId,
        selectedLocalProject.localProjectId
      )
    );
    const localProjectAvailability = getChatLandingLocalProjectAvailability({
      currentUserId: userId ?? null,
      selectedLocalProjectId: selectedLocalProject.localProjectId,
      machine: machineMeta,
      machineOwnerUserId,
      isMachineSharedWithTeam: machineAccess?.sharedWithTeam ?? false,
      isProjectShared: projectAccess?.sharedWithTeam ?? false,
      isVisibleMachinesLoading: visibleMachinesLoading,
      isMachineFlockRemoteSynced: machineFlockRemoteSyncedMachineIds.has(
        selectedLocalProject.machineId
      ),
      isVisibleLocalProjectsLoading: visibleLocalProjectsLoading,
      isDocMetaCacheReady: docMetaCacheReady,
      isMetaRoomFirstSyncPending,
    });
    const localProjectKey = buildLocalProjectKey(
      selectedLocalProject.machineId,
      selectedLocalProject.localProjectId
    );
    const removalInProgress =
      pendingLocalProjectRemovals.has(localProjectKey) ||
      isLocalProjectRemovalCompletionSuppressed(
        selectedLocalProject.machineId,
        selectedLocalProject.localProjectId
      );
    if (
      !shouldReportLocalProjectUnavailable({
        availability: localProjectAvailability,
        removalInProgress,
      })
    ) {
      return;
    }
    toast.error(t('sidebar.localProjects.forbidden', 'Local project is not available'));
    handleSelectedLocalProjectChange(null);
    setContextType(hasGitHubRepos ? 'github' : 'chat');
  }, [
    contextType,
    accessByMachineId,
    docMetaCacheReady,
    machines,
    machineFlockRemoteSyncedMachineIds,
    selectedLocalProject,
    userId,
    visibleMachinesLoading,
    visibleLocalProjectAccess,
    visibleLocalProjectsLoading,
    isMetaRoomFirstSyncPending,
    pendingLocalProjectRemovals,
    hasGitHubRepos,
    t,
    handleSelectedLocalProjectChange,
  ]);

  useEffect(() => {
    if (repositories === undefined) return; // Wait for repos to load
    if (machines.size === 0) return; // Wait for machine data to load
    // `hasLocalProjects` derives from `useVisibleLocalProjects`; switching
    // before its query resolves would kick teammates whose only local access
    // is through shared projects.
    if (visibleLocalProjectsLoading) return;
    // Don't auto-switch away from a URL-pre-selected context
    if (preSelectedContext === 'local' && contextType === 'local') return;
    if (contextType === 'local' && !hasLocalProjects) {
      setContextType(hasGitHubRepos ? 'github' : 'chat');
    } else if (contextType === 'github' && !hasGitHubRepos) {
      setContextType(hasLocalProjects ? 'local' : 'chat');
    }
  }, [
    contextType,
    hasLocalProjects,
    hasGitHubRepos,
    repositories,
    machines.size,
    preSelectedContext,
    visibleLocalProjectsLoading,
  ]);

  const selectedMachine = useMemo(
    () => (selectedAgent ? machines.get(selectedAgent.machineId) : undefined),
    [machines, selectedAgent]
  );
  /* ── Agent Role selection ──
     A Role is one packaged run configuration, so picking one flows through the
     SAME preference channel as this agent's remembered defaults rather than a
     second apply path: the derivation seeds mode/model/options from the Role,
     and an option the agent no longer supports falls back to the agent's own
     value there — visibly — instead of being forced in.

     `token` makes re-picking the same Role after hand-editing a knob a new
     preference, and the preference deliberately OUTLIVES `activeAgentRole`
     below: clearing it on a hand edit would re-seed the very value the user
     just changed. */
  const { roles: workspaceAgentRoles, synced: agentRolesSynced } = useWorkspaceAgentRoles();
  /* Whether the stored Role has been resolved yet. Until it has, the composer
     has no opinion to persist — see `selectedAgentRoleId` on the defaults hook. */
  const [agentRoleRestored, setAgentRoleRestored] = useState(false);
  const { resolve: resolveAgentRoleAvailability } = useAgentRoleAvailability(workspaceAgentRoles);
  useEffect(() => {
    setAgentRoleRestored(false);
  }, [workspaceId]);
  /* The preference NAMES a Role; it does not hold a copy of one. Editing a Role
     bumps its `revision`, which rides in `preferenceRevision` below, so the
     composer re-seeds from what the Role says NOW — a captured copy would keep
     running the old values under the edited Role's name. A deleted Role simply
     stops resolving. Held in the landing draft store so switching to another
     session and back preserves both Role selection and hand edits on top of it. */
  const agentRoleDraftSelector = useMemo(
    () => atom((get) => get(chatLandingRunConfigDraftsAtom).get(chatLandingDraftKey)?.role),
    [chatLandingDraftKey]
  );
  const storedAgentRoleDraft = useAtomValue(agentRoleDraftSelector);
  const agentRolePreference =
    storedAgentRoleDraft?.kind === 'selected' ? storedAgentRoleDraft : null;
  /* A Role binds `machineId + agentConfigId` exactly, so its preference applies
     only while the composer is on that agent. Derived rather than cleared: a
     Role never re-points at whichever agent happens to be selected. */
  const activeAgentRolePreference = useMemo(() => {
    if (!agentRolePreference || !selectedAgent) return null;
    const role = workspaceAgentRoles.find((entry) => entry.id === agentRolePreference.roleId);
    // The Role as the selected machine runs it; a Role with no target there,
    // or a different agent there, does not apply.
    const bound = role && bindAgentRoleTarget(role, selectedAgent.machineId);
    return bound && bound.agentConfigId === selectedAgent.agentId
      ? { role: bound, token: agentRolePreference.token }
      : null;
  }, [agentRolePreference, selectedAgent, workspaceAgentRoles]);
  const selectedAgentDefaults = useMemo(() => {
    const roleRunConfig = activeAgentRolePreference?.role.runConfig;
    if (roleRunConfig) {
      return {
        modeId: roleRunConfig.modeId ?? null,
        modelId: roleRunConfig.modelId ?? null,
        configOptionValues: roleRunConfig.configOptionValues,
        preserveUnlistedModel: true,
      };
    }
    return selectedAgent ? (readAgentStartDefaults(selectedConfig) ?? {}) : {};
  }, [activeAgentRolePreference, selectedAgent, selectedConfig]);
  /* No effects: user edits are the only stored selection state; the effective
     values derive per render. Candidates feed the capability lookup so the
     catalog can depend on the selection without feeding back into it. */
  const {
    selection: sessionConfigSelection,
    candidates: sessionConfigCandidates,
    appliedTargetKey: appliedSessionConfigTargetKey,
    selectMode: setSelectedModeId,
    selectModel: setSelectedModelName,
    selectConfigOption: handleConfigOptionChange,
  } = useAcpSessionConfigSelectionState({
    targetKey: selectedAgent ? `${selectedAgent.machineId}:${selectedAgent.agentId}` : null,
    preferenceRevision: activeAgentRolePreference
      ? `role:${activeAgentRolePreference.role.id}:${activeAgentRolePreference.role.revision}:${activeAgentRolePreference.token}`
      : (selectedAgent?.agentId ?? 'none'),
    preferences: selectedAgentDefaults,
    storage: { kind: 'landing-draft', draftKey: chatLandingDraftKey },
  });
  const selectorOptions = useAcpSelectorOptions({
    configId: selectedConfig?.id,
    cliType: selectedConfig?.cliType,
    agentType: selectedConfig?.agentType,
    selectedModeId: sessionConfigCandidates.modeId,
    selectedModelId: sessionConfigCandidates.modelId,
    configOptionValues: sessionConfigCandidates.configOptionValues,
    runtimeOverrides: selectedConfig?.runtimeOverrides,
    machine: selectedMachine,
  });
  const { modeOptions } = selectorOptions;
  const {
    selectedModeId,
    selectedModelId,
    modelOptions,
    configOptionValues,
    configOptionSelectors,
  } = useResolvedAcpSessionConfigSelection(sessionConfigSelection, selectorOptions, {
    cliType: selectedConfig?.cliType,
    agentType: selectedConfig?.agentType,
  });
  const permissionDefault = useAgentPermissionDefault(selectedConfig?.id);
  const dispatchConfigOptionValues = useMemo(
    () =>
      filterAcpSessionConfigOptionValues(configOptionValues, configOptionSelectors, {
        preserveUnlistedModel: selectorOptions.capabilityAuthority === 'authoritative',
        preserveUnlistedPerModelValues: selectorOptions.capabilityAuthority === 'authoritative',
      }),
    [configOptionValues, configOptionSelectors, selectorOptions.capabilityAuthority]
  );
  const refreshQuota = useProviderQuotaRefresh(
    selectedMachine?.id,
    selectedConfig?.id,
    !!selectedConfig &&
      selectedMachine?.acpCapabilities?.[selectedConfig.id]?.rateLimits?.query === true &&
      canShowSubscriptionRateLimits({
        cliType: selectedConfig.cliType,
        agentType: selectedConfig.agentType,
        config: selectedConfig,
        capability: selectedMachine?.acpCapabilities?.[selectedConfig.id]?.rateLimits,
      })
  );
  const selectedRateLimits =
    selectedConfig &&
    canShowSubscriptionRateLimits({
      cliType: selectedConfig.cliType,
      agentType: selectedConfig.agentType,
      config: selectedConfig,
      capability: selectedMachine?.acpCapabilities?.[selectedConfig.id]?.rateLimits,
    })
      ? selectedMachine?.raceLimits
      : undefined;
  // The landing knows the picked provider's full config, so eligibility is
  // decided here rather than from `cliType`/`agentType` further down.
  const showCodexResetForecast =
    !!selectedConfig &&
    canShowCodexResetForecast({
      cliType: selectedConfig.cliType,
      agentType: selectedConfig.agentType,
      config: selectedConfig,
    });
  // A row on the new-chat page's "now" board opens its session, as a sidebar row does.
  const handleOpenHomeSession = useCallback(
    (sessionId: string) => {
      void navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: sessionId as SessionId },
      });
    },
    [navigate, workspaceSlug]
  );
  // The new-chat page's usage tile: every provider on the selected machine that reports a
  // plan, each read the way the composer's usage popover reads it. The composer's own
  // provider uses the selected model; the others have none selected.
  const homeWeekUsageOptions = useMemo<HomeWeekUsageOption[]>(() => {
    if (!selectedMachine) return [];
    return executorConfigs.flatMap((config) => {
      if (config.machineId !== selectedMachine.id) return [];
      if (
        !canShowSubscriptionRateLimits({
          cliType: config.cliType,
          agentType: config.agentType,
          config,
          capability: selectedMachine.acpCapabilities?.[config.id]?.rateLimits,
        })
      ) {
        return [];
      }
      const usage = buildHomeWeekUsage({
        rateLimits: selectedMachine.raceLimits,
        agentType: config.agentType,
        agentConfigId: config.id,
        modelId: config.id === selectedConfig?.id ? selectedModelId : null,
      });
      return usage
        ? [
            {
              source: {
                id: config.id,
                cliType: config.cliType,
                agentType: config.agentType,
                name: config.name,
              },
              usage,
              codexForecast: canShowCodexResetForecast({
                cliType: config.cliType,
                agentType: config.agentType,
                config,
              }),
            },
          ]
        : [];
    });
  }, [executorConfigs, selectedMachine, selectedConfig?.id, selectedModelId]);
  const selectedModelLabel = modelOptions.find((option) => option.value === selectedModelId)?.label;
  /* The Role the composer IS, not the one last clicked. The footer names a Role
     only while every value that Role pins is still what will run, so moving a
     knob — or an unsupported pin falling back — takes the name away instead of
     leaving it claiming a configuration that is no longer the Role's. */
  const activeAgentRole = useMemo(() => {
    const role = activeAgentRolePreference?.role;
    if (!role) return null;
    return isComposerAgentRoleApplied(role, {
      agentSelection: selectedAgent,
      modeId: selectedModeId,
      modelId: selectedModelId,
      configOptionValues,
    })
      ? role
      : null;
  }, [
    activeAgentRolePreference,
    configOptionValues,
    selectedAgent,
    selectedModeId,
    selectedModelId,
  ]);

  /* ── Recently used run configurations ──
     Device-local history of whole combinations (agent + model + every config
     option) the user has actually started a chat with, surfaced at the top of
     the desktop run-config menu. */
  const [recentRunConfigRecords, setRecentRunConfigRecords] = useState<RecentRunConfigRecord[]>([]);
  useEffect(() => {
    setRecentRunConfigRecords(readRecentRunConfigs(workspaceId));
  }, [workspaceId]);
  const currentRunConfigFace = useMemo(
    () =>
      describeRunConfigSelection({
        modelOptions,
        selectedModelId,
        configOptionSelectors,
        configOptionValues,
      }),
    [configOptionSelectors, configOptionValues, modelOptions, selectedModelId]
  );
  const currentRunConfigKey = useMemo(
    () =>
      selectedAgent
        ? getRecentRunConfigKey({
            agentId: selectedAgent.agentId,
            machineId: selectedAgent.machineId,
            modelId: currentRunConfigFace.modelId,
            configOptionValues: sanitizeConfigOptionValues(dispatchConfigOptionValues),
            agentRoleId: activeAgentRole?.id ?? null,
          })
        : null,
    [activeAgentRole, currentRunConfigFace.modelId, dispatchConfigOptionValues, selectedAgent]
  );
  /* Picking an entry switches the agent first; its model and options can only
     be applied after that agent's own reconcile pass has seeded the selection
     state, or the seeded defaults would overwrite them. */
  const [pendingRecentRunConfig, setPendingRecentRunConfig] =
    useState<RecentRunConfigRecord | null>(null);
  useEffect(() => {
    if (!pendingRecentRunConfig || !selectedAgent) return;
    if (
      selectedAgent.agentId !== pendingRecentRunConfig.agentId ||
      selectedAgent.machineId !== pendingRecentRunConfig.machineId
    ) {
      setPendingRecentRunConfig(null);
      return;
    }
    if (appliedSessionConfigTargetKey !== `${selectedAgent.machineId}:${selectedAgent.agentId}`) {
      return;
    }
    // A cold agent reports no models until its capabilities resolve; applying
    // then would silently drop the recorded model. Wait — unless the user has
    // meanwhile picked a model themselves, which outranks the entry.
    if (pendingRecentRunConfig.modelId && modelOptions.length === 0) {
      if (sessionConfigSelection.edits.model !== undefined) {
        setPendingRecentRunConfig(null);
      }
      return;
    }
    setPendingRecentRunConfig(null);
    const appliedModelId =
      pendingRecentRunConfig.modelId &&
      modelOptions.some((option) => option.value === pendingRecentRunConfig.modelId)
        ? pendingRecentRunConfig.modelId
        : undefined;
    if (appliedModelId) {
      setSelectedModelName(appliedModelId);
    }
    for (const { configId, value } of resolveApplicableConfigOptionValues(
      pendingRecentRunConfig,
      configOptionSelectors,
      // The selectors still describe the model this entry replaces, so its
      // effort must not be validated against the outgoing model's ladder.
      { switchesModel: appliedModelId !== undefined && appliedModelId !== selectedModelId }
    )) {
      handleConfigOptionChange(configId, value);
    }
  }, [
    appliedSessionConfigTargetKey,
    configOptionSelectors,
    handleConfigOptionChange,
    modelOptions,
    pendingRecentRunConfig,
    selectedAgent,
    selectedModelId,
    sessionConfigSelection.edits.model,
    setSelectedModelName,
  ]);
  const availableCommands = useAvailableCommands({
    configId: selectedConfig?.id,
    cliType: selectedConfig?.cliType,
    agentType: selectedConfig?.agentType,
    runtimeOverrides: selectedConfig?.runtimeOverrides,
    machine: selectedMachine,
  });
  // Filters the `$` skill mention to the selected provider's skill directories.
  const skillAgent = useMemo(
    () =>
      selectedConfig?.cliType && selectedConfig.agentType
        ? {
            magpieGatewayUrl: selectedConfig.magpieGatewayUrl,
            cliType: selectedConfig.cliType,
            agentType: selectedConfig.agentType,
            // The selected agent's machine — lets the `$` menu surface that
            // machine's global skills even for GitHub / plain (chat) contexts.
            ...(selectedAgent?.machineId ? { machineId: selectedAgent.machineId } : {}),
          }
        : undefined,
    [
      selectedConfig?.magpieGatewayUrl,
      selectedConfig?.cliType,
      selectedConfig?.agentType,
      selectedAgent?.machineId,
    ]
  );

  // Keyboard cyclers shared with the in-session composer. The chat landing is also where
  // the agent provider can be cycled (it's fixed once a session exists).
  const cycleThinkEffortSelector = useMemo(
    () =>
      configOptionSelectors.find(
        (selector): selector is AcpSelectConfigOptionSelector =>
          selector.type === 'select' && isThoughtLevelSelector(selector)
      ),
    [configOptionSelectors]
  );
  const cycleThinkEffortCurrent = cycleThinkEffortSelector
    ? configOptionValues[cycleThinkEffortSelector.configId]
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
  const cycleProviderSelections = useMemo(
    () =>
      getChatLandingAgentSelectionsForMachine(executorConfigs, selectedAgent?.machineId ?? null),
    [executorConfigs, selectedAgent?.machineId]
  );
  useComposerCycleCommands({
    mode: {
      values: modeOptions.map((option) => option.value),
      current: selectedModeId,
      onSelect: (value) => setSelectedModeId(value),
    },
    model: {
      values: modelOptions.map((option) => option.value),
      current: selectedModelId,
      onSelect: (value) => setSelectedModelName(value),
    },
    thinkEffort: cycleThinkEffortSelector
      ? {
          values: cycleThinkEffortSelector.options.map((option) => option.value),
          current:
            typeof cycleThinkEffortCurrent === 'string'
              ? cycleThinkEffortCurrent
              : cycleThinkEffortSelector.currentValue,
          onSelect: (value) => handleConfigOptionChange(cycleThinkEffortSelector.configId, value),
        }
      : null,
    plan: planModeSelector
      ? {
          current:
            typeof configOptionValues[planModeSelector.configId] === 'boolean'
              ? (configOptionValues[planModeSelector.configId] as boolean)
              : planModeSelector.currentValue,
          onSelect: (value) => handleConfigOptionChange(planModeSelector.configId, value),
        }
      : null,
    provider: selectedAgent
      ? {
          values: cycleProviderSelections.map((selection) => selection.agentId),
          current: selectedAgent.agentId,
          onSelect: (agentId) => {
            const nextSelection = cycleProviderSelections.find(
              (selection) => selection.agentId === agentId
            );
            if (nextSelection) setSelectedAgent(nextSelection);
          },
        }
      : null,
  });

  const hasAnyOnlineMachine = useMemo(() => {
    return getChatLandingHasAnyOnlineMachine({
      localMachineId: visibleLocalMachineId,
      machines,
      isMachineOnline: isPresenceMachineOnline,
    });
  }, [visibleLocalMachineId, machines, isPresenceMachineOnline]);
  const onlineMachineCount = useMemo(() => {
    let count = 0;
    for (const machineId of machines.keys()) {
      if (onlineMachineIds.has(machineId)) {
        count += 1;
      }
    }
    return count;
  }, [machines, onlineMachineIds]);
  const hasNoMachine = !hasAnyOnlineMachine;

  // Skip sync when the machine was explicitly changed by the user via handleMachineChange.
  const machineChangedByUserRef = useRef(false);
  // Machine-bound selections (local projects and GitLab repos) pin both
  // `selectedMachineId` and agent resolution so presence fallback or sidebar
  // pre-selection never drifts onto another machine and downgrades to plain chat.
  const pinnedProjectMachineId =
    contextType === 'local' && selectedLocalProjectMachineId
      ? selectedLocalProjectMachineId
      : contextType === 'chat' && !selectedProjectGroupId && selectedGitLabRepo
        ? selectedGitLabRepo.machineId
        : null;

  useEffect(() => {
    if (machineChangedByUserRef.current) {
      machineChangedByUserRef.current = false;
      return;
    }
    if (pinnedProjectMachineId) {
      if (pinnedProjectMachineId !== selectedMachineId) {
        setSelectedMachineId(pinnedProjectMachineId);
      }
      return;
    }
    if (selectedAgent?.machineId && selectedAgent.machineId !== selectedMachineId) {
      setSelectedMachineId(selectedAgent.machineId);
    }
  }, [pinnedProjectMachineId, selectedAgent?.machineId, selectedMachineId]);

  const handleMachineChange = useCallback(
    (machineId: MachineId) => {
      machineChangedByUserRef.current = true;
      setSelectedMachineId(machineId);
      // A group whose local repositories live on another machine cannot run
      // here; leaving that machine leaves the group.
      const pinnedMachineId = projectGroupPinnedMachineIdRef.current;
      if (pinnedMachineId && pinnedMachineId !== machineId) selectProjectGroup(null);
      setGitLabSelection((prev) =>
        !prev.repo || prev.repo.machineId === machineId ? prev : EMPTY_GITLAB_SELECTION
      );
      if (contextType === 'local') {
        const currentProject = selectedLocalProjectRef.current;
        if (currentProject?.machineId !== machineId) {
          handleSelectedLocalProjectChange(null);
          setContextType('chat');
        }
      }
      if (selectedAgent?.machineId === machineId) return;

      // Agent configs are per-machine: only configs owned by the new machine
      // are valid choices here.
      const configsOnMachine = executorConfigs.filter((cfg) => cfg.machineId === machineId);

      // Prefer a config with the same agentType as the previously selected one.
      const previousConfig = selectedAgent
        ? executorConfigs.find((cfg) => cfg.id === selectedAgent.agentId)
        : undefined;
      const matchByType = previousConfig
        ? configsOnMachine.find((cfg) => cfg.agentType === previousConfig.agentType)
        : undefined;

      const nextConfig = matchByType ?? configsOnMachine[0];
      if (nextConfig) {
        setSelectedAgent({ agentId: nextConfig.id, machineId });
      } else {
        setSelectedAgent(null);
      }
    },
    [
      contextType,
      executorConfigs,
      handleSelectedLocalProjectChange,
      selectProjectGroup,
      selectedAgent,
    ]
  );

  // The group's local repositories decide the machine.
  useEffect(() => {
    if (!projectGroupPinnedMachineId || projectGroupPinnedMachineId === selectedMachineId) return;
    if (!machines.has(projectGroupPinnedMachineId as MachineId)) return;
    handleMachineChange(projectGroupPinnedMachineId as MachineId);
  }, [handleMachineChange, machines, projectGroupPinnedMachineId, selectedMachineId]);

  const machinePairing = useMachinePairingEntry();
  const {
    unavailableReason: machinePairingUnavailableReason,
    open: openMachinePairing,
    provisionedCloudMachine,
  } = machinePairing;
  const handleAddMachine = useCallback(() => openMachinePairing(), [openMachinePairing]);
  const handledCloudProvisionSeqRef = useRef(provisionedCloudMachine?.seq ?? 0);
  useEffect(() => {
    if (
      !provisionedCloudMachine ||
      provisionedCloudMachine.seq <= handledCloudProvisionSeqRef.current
    )
      return;
    handledCloudProvisionSeqRef.current = provisionedCloudMachine.seq;
    const newMachineId = provisionedCloudMachine.lodyMachineId as MachineId;
    if (
      isPendingCloudMachineReadyForAutoSelect({
        pendingId: newMachineId,
        machines,
        cloudMachinesById,
      })
    ) {
      handleMachineChange(newMachineId);
    } else {
      pendingCloudMachineSelectRef.current = newMachineId;
    }
  }, [cloudMachinesById, handleMachineChange, machines, provisionedCloudMachine]);

  const isPairedMachineSelectable = useCallback(
    (machineId: MachineId) => machines.has(machineId),
    [machines]
  );
  usePairedMachineAutoSelect(machinePairing, isPairedMachineSelectable, handleMachineChange);
  useEffect(() => {
    embeddingRef.current?.onMachineChange?.(defaultMcpMachineId);
  }, [defaultMcpMachineId, embeddingRef]);
  const machineControl = embedding?.machineControl;
  useEffect(() => {
    if (!machineControl) return undefined;
    machineControl.current = handleMachineChange;
    return () => {
      if (machineControl.current === handleMachineChange) machineControl.current = null;
    };
  }, [handleMachineChange, machineControl]);

  useEffect(() => {
    const pendingId = pendingCloudMachineSelectRef.current;
    if (
      !isPendingCloudMachineReadyForAutoSelect({
        pendingId,
        machines,
        cloudMachinesById,
      })
    ) {
      return;
    }
    pendingCloudMachineSelectRef.current = null;
    handleMachineChange(pendingId!);
  }, [cloudMachinesById, handleMachineChange, machines]);

  // Reachable machines (online machines and ready cloud machines) always appear
  // in the machine selector even before any agent configs are registered on them.
  const reachableMachines = useMemo(() => {
    const next = new Map<MachineId, MachineViewMeta>();
    for (const [machineId, machine] of machines) {
      if (
        !isChatLandingMachineReachable({
          machineId,
          localMachineId: visibleLocalMachineId,
          machines,
          isMachineOnline: isPresenceMachineOnline,
        })
      ) {
        continue;
      }
      next.set(machineId, machine);
    }
    return next;
  }, [isPresenceMachineOnline, machines, visibleLocalMachineId]);

  // The hook uses this to ensure the current selection still resolves; falling
  // back to a valid default when machines stream in late (e.g. relogin) or go
  // offline.
  const selectableMachines = useMemo(() => {
    const machineIdsWithConfigs = new Set<MachineId>();
    for (const config of executorConfigs) {
      machineIdsWithConfigs.add(config.machineId);
    }
    const next = new Map<MachineId, MachineViewMeta>();
    for (const [machineId, machine] of reachableMachines) {
      if (!machineIdsWithConfigs.has(machineId)) continue;
      next.set(machineId, machine);
    }
    return next;
  }, [executorConfigs, reachableMachines]);

  // Suppress empty-state flashes during cold start, but do not let a stalled
  // Convex visibility query mask machine/agent data already available from the
  // local CRDT cache. This is the idle-resume path: local repo is usable while
  // remote visibility/auth may still be reconnecting.
  const isInitialDataLoading = getChatLandingInitialDataLoading({
    isRuntimeInitializing: runtimeInitializing,
    isVisibleMachinesLoading: visibleMachinesLoading,
    isDocMetaCacheReady: docMetaCacheReady,
    localMachineStateAttempted: localProbeAttempted,
    hasSelectableMachine: reachableMachines.size > 0,
  });

  const prevActiveRoleRef = useRef<typeof activeAgentRole>(null);
  useLayoutEffect(() => {
    const prevRole = prevActiveRoleRef.current;
    prevActiveRoleRef.current = activeAgentRole;
    if (!prevRole || activeAgentRole || !workspaceId) return;
    if (storedAgentRoleDraft?.kind !== 'cleared') return;
    if (
      ordinaryAgent?.agentId !== prevRole.agentConfigId ||
      ordinaryAgent?.machineId !== prevRole.machineId
    ) {
      return;
    }
    const stored = readChatLandingDefaults(workspaceId);
    if (
      !stored?.ordinaryAgentId ||
      (stored.ordinaryAgentId === prevRole.agentConfigId &&
        (stored.ordinaryMachineId ?? stored.machineId) === prevRole.machineId)
    ) {
      return;
    }
    const requiredMachineId =
      pinnedProjectMachineId ??
      (contextType === 'local' ? (selectedLocalProject?.machineId ?? null) : null);
    const restored = resolvePreferredChatLandingAgentSelection({
      preferredAgentId: stored.ordinaryAgentId,
      preferredMachineId: stored.ordinaryMachineId ?? stored.machineId ?? null,
      requiredMachineId,
      executorConfigs,
      machines,
    });
    if (!restored) return;
    clearAutomaticAgentFallbackRef.current(restored);
    if (!requiredMachineId) {
      setSelectedMachineId(restored.machineId);
    }
    setOrdinaryAgent(restored);
  }, [
    activeAgentRole,
    contextType,
    executorConfigs,
    machines,
    ordinaryAgent,
    pinnedProjectMachineId,
    selectedLocalProject?.machineId,
    storedAgentRoleDraft?.kind,
    workspaceId,
  ]);

  const { defaultsReady, repoDefaultsReady, clearAutomaticFallback } = useChatLandingDefaults({
    workspaceId,
    shouldRestoreContextType,
    contextType,
    setContextType,
    executorConfigs,
    machines,
    reachableMachines,
    selectableMachines,
    presenceSynced,
    visibleMachinesLoading,
    docMetaCacheReady,
    repositories,
    selectedAgent: ordinaryAgent,
    setSelectedAgent: setOrdinaryAgent,
    selectedMachineId,
    pinnedMachineId: pinnedProjectMachineId,
    selectedRepo,
    setSelectedRepo,
    selectedBranch,
    setSelectedBranch,
    selectedLocalProject,
    setSelectedLocalProject: handleSelectedLocalProjectChange,
    selectedLocalBranch,
    setSelectedLocalBranch: handleSelectedLocalBranchChange,
    selectedAgentRoleId: agentRoleRestored ? (activeAgentRole?.id ?? null) : undefined,
  });
  clearAutomaticAgentFallbackRef.current = clearAutomaticFallback;

  useEffect(() => {
    if (!repoDefaultsReady) return;
    if (contextType !== 'github' || selectedRepo) return;
    const firstRepo = repositories?.[0];
    if (firstRepo) setSelectedRepo(firstRepo.fullName);
  }, [contextType, repoDefaultsReady, repositories, selectedRepo]);

  useEffect(() => {
    if (!defaultsReady) return;
    if (contextType !== 'local' || selectedLocalProject) return;
    if (selectedMachineId) {
      const machineProject = getFirstVisibleLocalProjectForMachine(selectedMachineId);
      if (machineProject) {
        handleSelectedLocalProjectChange(machineProject);
      }
      return;
    }
    // Bias the default to an own-machine project when one exists, falling
    // back to the first shared project so teammates still get a selection.
    let fallback: { machineId: MachineId; localProjectId: LocalProjectId } | null = null;
    for (const entry of visibleLocalProjectMap.values()) {
      const candidate = {
        machineId: entry.machineId,
        localProjectId: entry.project.id,
      };
      if (isOwnVisibleMachine(entry.machineId)) {
        handleSelectedLocalProjectChange(candidate);
        return;
      }
      if (!fallback) fallback = candidate;
    }
    if (fallback) {
      handleSelectedLocalProjectChange(fallback);
    }
  }, [
    contextType,
    defaultsReady,
    getFirstVisibleLocalProjectForMachine,
    isOwnVisibleMachine,
    selectedMachineId,
    visibleLocalProjectMap,
    selectedLocalProject,
    handleSelectedLocalProjectChange,
  ]);

  // Keep local project selection as the source of truth for its machine.
  // Explicit machine changes update/clear the project in `handleMachineChange`;
  // async agent/default fallback must not clear an offline project's selection.
  useEffect(() => {
    if (!defaultsReady || visibleLocalProjectsLoading) return;
    if (contextType !== 'local' || !selectedMachineId || !selectedLocalProject) return;
    if (selectedLocalProject.machineId === selectedMachineId) return;
    setSelectedMachineId(selectedLocalProject.machineId);
  }, [
    contextType,
    defaultsReady,
    selectedLocalProject,
    selectedMachineId,
    visibleLocalProjectsLoading,
  ]);

  useEffect(() => {
    if (!pinnedProjectMachineId) return;

    const currentConfig = selectedAgent
      ? executorConfigs.find((cfg) => cfg.id === selectedAgent.agentId)
      : undefined;
    if (selectedAgent?.machineId === pinnedProjectMachineId && currentConfig) {
      return;
    }

    const storedDefaults = readChatLandingDefaults(workspaceId);
    const nextSelection = resolvePreferredChatLandingAgentSelection({
      preferredAgentId: selectedAgent?.agentId ?? storedDefaults?.agentId ?? null,
      preferredMachineId: selectedAgent?.machineId ?? storedDefaults?.machineId ?? null,
      requiredMachineId: pinnedProjectMachineId,
      executorConfigs,
      machines,
    });
    if (
      nextSelection &&
      (nextSelection.agentId !== selectedAgent?.agentId ||
        nextSelection.machineId !== selectedAgent?.machineId)
    ) {
      setOrdinaryAgent(nextSelection);
    }
  }, [executorConfigs, machines, pinnedProjectMachineId, selectedAgent, workspaceId]);

  useEffect(() => {
    const previousContextType = previousContextTypeRef.current;
    if (previousContextType === contextType) return;
    previousContextTypeRef.current = contextType;
    capturePostHogEvent(postHog, 'chat_landing/context_changed', {
      user_id: userId ?? null,
      workspace_id: workspaceId ?? null,
      previous_context_type: previousContextType,
      context_type: contextType,
      github_repo_count: repositories?.length ?? null,
      local_project_count: localProjectCount,
      online_machine_count: onlineMachineCount,
    });
  }, [
    contextType,
    localProjectCount,
    onlineMachineCount,
    postHog,
    repositories?.length,
    userId,
    workspaceId,
  ]);

  const {
    branches: repoBranches,
    defaultBranch: repoDefaultBranch,
    hasMore: repoBranchesHasMore,
    loadingMore: loadingMoreRepoBranches,
    searching: searchingRepoBranches,
    onSearchQueryChange: handleRepoBranchSearchQueryChange,
    onReachEnd: handleRepoBranchListEnd,
  } = useGitHubRepoBranches({
    enabled: contextType === 'github',
    workspaceId,
    repoFullName: selectedRepo,
    selectedBranch,
    setSelectedBranch,
  });

  const applyLocalBranchListResult = useCallback(
    (
      machineId: MachineId,
      localProjectId: LocalProjectId,
      query: string,
      result: import('@lody/shared').LocalProjectBranchListResult
    ) => {
      const observed = toObservedLocalProjectGitState(result);
      setLocalGitState({
        machineId,
        localProjectId,
        query,
        state: observed,
      });
      setLocalGitStateError(null);
      if (!observed.git) {
        setSelectedLocalBranchState({
          localProjectId,
          branch: null,
        });
        return;
      }

      if (!query) {
        setSelectedLocalBranchState((prev) => {
          const previousBranch = prev?.localProjectId === localProjectId ? prev.branch : null;
          return {
            localProjectId,
            branch: resolveLocalProjectBranchSelection(observed, previousBranch),
          };
        });
      }
    },
    []
  );

  const fetchLocalProjectBranchesPage = useCallback(
    async (
      targetWorkspaceId: WorkspaceId,
      project: LocalProjectSelection,
      options: { query?: string; cursor?: string; forceNetwork?: boolean } = {}
    ): Promise<import('@lody/shared').LocalProjectBranchListResult> => {
      const normalizedQuery = options.query?.trim() ?? '';
      const cacheKey = getLocalProjectBranchCacheKey(
        targetWorkspaceId,
        project.machineId,
        project.localProjectId,
        normalizedQuery,
        options.cursor
      );
      if (!options.forceNetwork && !options.cursor) {
        const cached = localProjectBranchSwrCache.get(cacheKey);
        if (cached?.isFresh) {
          return cached.result;
        }
      }

      if (
        isLocalProjectMachineOffline({
          projectMachineId: project.machineId,
          visibleLocalMachineId,
          targetMachine: machinesRef.current.get(project.machineId),
          presenceSynced: presenceSyncedRef.current,
          isMachineOnline: (machineId) => realOnlineMachineIdsRef.current.has(machineId),
        })
      ) {
        throw new Error(
          t('chat.localGitStateMachineOffline', {
            defaultValue:
              'Target machine is offline. Start the CLI on that machine to load branches.',
          })
        );
      }

      const fallbackMessage = t('chat.localGitStateFailed', {
        defaultValue: 'Failed to load local project Git state',
      });

      return await localProjectBranchDedupe.run(cacheKey, async () => {
        let fastPathError: string | null = null;
        const canUseElectronFastPath = isElectron && visibleLocalMachineId === project.machineId;

        if (canUseElectronFastPath && window.__LODY_ELECTRON__ && getIpcServices()) {
          const result = await getIpcServices()!.localProjects.listBranches(
            targetWorkspaceId,
            project.localProjectId,
            {
              ...(normalizedQuery ? { query: normalizedQuery } : {}),
              limit: LOCAL_PROJECT_BRANCH_PAGE_SIZE,
              ...(options.cursor ? { cursor: options.cursor } : {}),
            }
          );
          if (result && !('error' in result)) {
            if (!options.cursor) {
              localProjectBranchSwrCache.set(cacheKey, result);
            }
            return result;
          }
          fastPathError = result?.error?.trim() || fallbackMessage;
        }

        if (!runtime || !userId) {
          throw new Error(fastPathError ?? fallbackMessage);
        }

        const response = await runtime.requestLocalProjectBranches(
          project.machineId,
          project.localProjectId,
          userId,
          {
            ...(normalizedQuery ? { query: normalizedQuery } : {}),
            limit: LOCAL_PROJECT_BRANCH_PAGE_SIZE,
            ...(options.cursor ? { cursor: options.cursor } : {}),
            timeoutMs: LOCAL_PROJECT_GIT_STATE_RPC_TIMEOUT_MS,
          }
        );
        if (!response) {
          throw new Error(
            fastPathError ?? t('chat.localGitStateTimeout', 'Timed out loading branches.')
          );
        }
        if (!response.success) {
          throw new Error(
            response.error === 'unsupported_protocol'
              ? t(
                  'chat.localBranchesUnsupported',
                  'Update Lody on this machine to load branches in an encrypted workspace.'
                )
              : response.message?.trim() || response.error || fastPathError || fallbackMessage
          );
        }

        if (!options.cursor) {
          localProjectBranchSwrCache.set(cacheKey, response.result);
        }
        return response.result;
      });
    },
    [isElectron, runtime, t, userId, visibleLocalMachineId]
  );

  // Collapse the machine map down to a single boolean: is the selected
  // project's machine currently reachable? The git-state effect depends on
  // this instead of `machines`, so it reloads branches when the target machine
  // flips online↔offline (e.g. CLI reconnects) but not on unrelated meta churn.
  const selectedLocalProjectMachineOnline = useMemo(() => {
    if (!selectedLocalProjectMachineId) return false;
    return !isLocalProjectMachineOffline({
      projectMachineId: selectedLocalProjectMachineId,
      visibleLocalMachineId,
      targetMachine: machines.get(selectedLocalProjectMachineId),
      presenceSynced,
      isMachineOnline: isRealPresenceMachineOnline,
    });
  }, [
    isRealPresenceMachineOnline,
    machines,
    presenceSynced,
    selectedLocalProjectMachineId,
    visibleLocalMachineId,
  ]);
  const shouldLoadLocalBranchPage = useMemo(() => {
    if (contextType !== 'local' || !selectedLocalProject) return false;
    if (syncedLocalGitSummary === null) return true;
    if (syncedLocalGitSummary.git === false) return false;
    if (effectiveWorkdirMode === 'worktree' && branchPickerOpen) return true;
    if (selectedWorkdirMode === 'worktree' && !selectedLocalBranch) return true;
    return localGitStateRetryNonce > 0 && effectiveWorkdirMode === 'worktree';
  }, [
    branchPickerOpen,
    contextType,
    effectiveWorkdirMode,
    localGitStateRetryNonce,
    selectedLocalBranch,
    selectedLocalProject,
    selectedWorkdirMode,
    syncedLocalGitSummary,
  ]);
  const activeBranchQuery = branchPickerOpen ? debouncedBranchQuery : '';
  const localGitStateLoadKey = useMemo(() => {
    const baseKey = getLocalProjectGitStateLoadKey({
      workspaceId,
      machineId: selectedLocalProjectMachineId,
      localProjectId: activeLocalProjectId,
      userId: userId ?? null,
      machineOnline: selectedLocalProjectMachineOnline,
      retryNonce: localGitStateRetryNonce,
      hasRuntime: hasWorkspaceRuntime,
      hasDesktopControl: canUseSelectedLocalProjectDesktopControl,
    });
    if (!baseKey || !shouldLoadLocalBranchPage) return null;
    return `${baseKey}:${activeBranchQuery}`;
  }, [
    activeBranchQuery,
    activeLocalProjectId,
    canUseSelectedLocalProjectDesktopControl,
    hasWorkspaceRuntime,
    localGitStateRetryNonce,
    selectedLocalProjectMachineOnline,
    selectedLocalProjectMachineId,
    shouldLoadLocalBranchPage,
    userId,
    workspaceId,
  ]);

  const gitStateLoadInputs = {
    workspaceId,
    machineId: selectedLocalProjectMachineId,
    localProjectId: activeLocalProjectId,
    canLoad: hasWorkspaceRuntime || canUseSelectedLocalProjectDesktopControl,
    machineOnline: selectedLocalProjectMachineOnline,
    query: activeBranchQuery,
    hasUsableFallback: Boolean(syncedLocalGitSummary?.git && selectedLocalBranch),
    fetchLocalProjectBranchesPage,
    applyLocalBranchListResult,
    t,
  };
  const gitStateLoadInputsRef = useRef(gitStateLoadInputs);
  gitStateLoadInputsRef.current = gitStateLoadInputs;

  useEffect(() => {
    if (contextType !== 'local') return undefined;
    const load = gitStateLoadInputsRef.current;
    if (!shouldLoadLocalBranchPage) {
      setLoadingLocalGitState(false);
      setLoadingMoreLocalBranches(false);
      if (syncedLocalGitSummary !== null) {
        setLocalGitStateError(null);
      }
      return undefined;
    }
    if (
      !localGitStateLoadKey ||
      !load.canLoad ||
      !load.workspaceId ||
      !load.machineId ||
      !load.localProjectId
    ) {
      if (!load.hasUsableFallback) setLocalGitState(null);
      setLocalGitStateError(null);
      setLoadingLocalGitState(false);
      return undefined;
    }

    const targetWorkspaceId = load.workspaceId;
    const localProject: LocalProjectSelection = {
      machineId: load.machineId,
      localProjectId: load.localProjectId,
    };
    const cacheKey = getLocalProjectBranchCacheKey(
      targetWorkspaceId,
      localProject.machineId,
      localProject.localProjectId,
      load.query
    );
    const swrHit = localProjectBranchSwrCache.get(cacheKey);
    if (swrHit) {
      load.applyLocalBranchListResult(
        localProject.machineId,
        localProject.localProjectId,
        load.query,
        swrHit.result
      );
      if (swrHit.isFresh && localGitStateRetryNonce === 0) {
        setLoadingLocalGitState(false);
        return undefined;
      }
    }

    if (!load.machineOnline) {
      if (!swrHit && !load.hasUsableFallback) {
        setLocalGitState(null);
      }
      setLocalGitStateError(
        load.t('chat.localGitStateMachineOffline', {
          defaultValue:
            'Target machine is offline. Start the CLI on that machine to load branches.',
        })
      );
      setLoadingLocalGitState(false);
      return undefined;
    }

    let cancelled = false;
    let unsubscribeCliState: (() => void) | null = null;
    let retryCount = 0;
    const MAX_DAEMON_RETRIES = 5;
    const isBackgroundRevalidate = Boolean(swrHit || load.hasUsableFallback);

    const attemptLoad = async () => {
      let pendingRetry = false;
      setLoadingLocalGitState(true);
      setLocalGitStateError(null);
      try {
        const result = await load.fetchLocalProjectBranchesPage(targetWorkspaceId, localProject, {
          query: load.query,
          forceNetwork: !swrHit?.isFresh || localGitStateRetryNonce > 0,
        });
        if (cancelled) return;
        load.applyLocalBranchListResult(
          localProject.machineId,
          localProject.localProjectId,
          load.query,
          result
        );
      } catch (error) {
        if (cancelled) return;
        const errorMessage =
          (error instanceof Error ? error.message : String(error)).trim() ||
          load.t('chat.localGitStateFailed', {
            defaultValue: 'Failed to load local project Git state',
          });
        if (isWorkspaceRuntimeUnavailableMessage(errorMessage)) {
          warnWorkspaceRuntimeUnavailable(errorMessage, 'local git state unavailable');
          if (!isBackgroundRevalidate) setLocalGitState(null);
          setLocalGitStateError(null);
          return;
        }
        // Daemon not ready yet (CLI still starting) — wait for it silently
        if (isDaemonUnavailableMessage(errorMessage)) {
          retryCount += 1;
          if (retryCount > MAX_DAEMON_RETRIES) {
            console.warn('[chat-landing] CLI daemon retry limit reached', errorMessage);
            if (!isBackgroundRevalidate) setLocalGitState(null);
            setLocalGitStateError(null);
            return;
          }
          console.debug(
            `[chat-landing] CLI daemon not ready (attempt ${retryCount}/${MAX_DAEMON_RETRIES}), waiting…`,
            errorMessage
          );
          if (!isBackgroundRevalidate) setLocalGitState(null);
          setLocalGitStateError(null);
          pendingRetry = true;
          waitForCliReady();
          return;
        }
        console.warn('Failed to load local project branches', error, {
          loadKey: localGitStateLoadKey,
        });
        if (!isBackgroundRevalidate) {
          setLocalGitState(null);
        }
        setLocalGitStateError(errorMessage);
      } finally {
        if (!cancelled && !pendingRetry) setLoadingLocalGitState(false);
      }
    };

    /** Subscribe to CLI state changes and retry once CLI reaches 'running' phase. */
    const waitForCliReady = () => {
      if (cancelled || unsubscribeCliState) return;
      const services = getIpcServices();
      if (!services) {
        setLoadingLocalGitState(false);
        return;
      }

      const scheduleRetry = () => {
        if (cancelled) return;
        const delay = Math.min(1000 * 2 ** (retryCount - 1), 5000);
        setTimeout(() => {
          if (!cancelled) void attemptLoad();
        }, delay);
      };

      const subscribeUntilRunning = () => {
        if (cancelled || unsubscribeCliState) return;
        sendIpc('cli.subscribe', null);
        unsubscribeCliState = onIpcEvent('cli.state', (s) => {
          if (cancelled) return;
          if (s.phase === 'running') {
            unsubscribeCliState?.();
            unsubscribeCliState = null;
            // CLI is already running; retry immediately instead of sleeping 1,000ms.
            void attemptLoad();
          }
        });
      };

      void services.cli
        .getState()
        .then((state) => {
          if (cancelled) return;
          if (state.phase === 'running') {
            scheduleRetry();
            return;
          }
          subscribeUntilRunning();
        })
        .catch(() => {
          subscribeUntilRunning();
        });
    };

    void attemptLoad();
    return () => {
      cancelled = true;
      unsubscribeCliState?.();
    };
  }, [
    contextType,
    localGitStateLoadKey,
    localGitStateRetryNonce,
    shouldLoadLocalBranchPage,
    syncedLocalGitSummary,
  ]);

  const handleLoadMoreLocalBranches = useCallback(async () => {
    if (
      contextType !== 'local' ||
      !workspaceId ||
      !selectedLocalProject ||
      loadingLocalGitState ||
      loadingMoreLocalBranches ||
      !activeLocalGitState?.git ||
      !activeLocalGitState.truncated ||
      !activeLocalGitState.nextCursor
    ) {
      return;
    }
    const queryAtStart = activeBranchQuery;
    const cursor = activeLocalGitState.nextCursor;
    const targetProject = selectedLocalProject;
    setLoadingMoreLocalBranches(true);
    try {
      const nextPage = await fetchLocalProjectBranchesPage(workspaceId, targetProject, {
        query: queryAtStart,
        cursor,
      });
      if (!nextPage.git) return;
      setLocalGitState((prev) => {
        if (
          !prev ||
          !prev.state.git ||
          prev.machineId !== targetProject.machineId ||
          prev.localProjectId !== targetProject.localProjectId ||
          prev.query !== queryAtStart
        ) {
          return prev;
        }
        const mergedBranches = normalizeOrderedLocalProjectBranches({
          branches: [...prev.state.branches, ...nextPage.branches],
        });
        return {
          ...prev,
          state: {
            ...prev.state,
            branches: mergedBranches,
            truncated: nextPage.truncated,
            nextCursor: nextPage.nextCursor,
            totalCount: nextPage.totalCount,
            summaryOnly: false,
          },
        };
      });
    } catch (error) {
      console.warn('Failed to load next branch page', error);
    } finally {
      setLoadingMoreLocalBranches(false);
    }
  }, [
    activeBranchQuery,
    activeLocalGitState,
    contextType,
    fetchLocalProjectBranchesPage,
    loadingLocalGitState,
    loadingMoreLocalBranches,
    selectedLocalProject,
    workspaceId,
  ]);

  const resolveSelectedLocalProjectGitHubRepo = useCallback(
    (
      gitStateOverride?: { git: boolean; githubRepoFullName?: string | null } | null
    ): string | null => {
      const effectiveLocalGitState = gitStateOverride ?? activeLocalGitState;
      if (!selectedLocalProject) return null;
      return resolveLocalProjectGithubRepoFullName(
        effectiveLocalGitState,
        selectedLocalProjectMeta
      );
    },
    [activeLocalGitState, selectedLocalProject, selectedLocalProjectMeta]
  );

  const branchOptions = useMemo<AcpSessionSelectOption[]>(() => {
    if (contextType === 'local') {
      if (!activeLocalGitState?.git) {
        return [];
      }
      const orderedBranches = activeBranchQuery
        ? normalizeOrderedLocalProjectBranches({
            branches: activeLocalGitState.branches,
          })
        : normalizeOrderedLocalProjectBranches({
            pinnedBranches: activeLocalGitState.pinnedBranches,
            selectedBranch: selectedLocalBranch,
            branches: activeLocalGitState.branches,
          });
      return orderedBranches.map((branch) => ({
        value: branch,
        label: getLocalProjectBranchLabel(branch, {
          local: t('chat.branchLocal'),
          remote: t('chat.branchRemote'),
        }),
      }));
    }
    // If no branches loaded (e.g. empty repo), show empty list instead of a fake "main"
    if (repoBranches.length === 0) return [];
    return repoBranches.map((b) => ({ value: b, label: b }));
  }, [activeBranchQuery, activeLocalGitState, contextType, repoBranches, selectedLocalBranch, t]);

  const currentBranch = contextType === 'local' ? selectedLocalBranch : selectedBranch;
  const setCurrentBranch =
    contextType === 'local' ? handleSelectedLocalBranchChange : setSelectedBranch;

  const handlePromptKeyDown = (event: KeyboardEvent<ComposerInputElement>) => {
    if (event.key !== 'Enter' || isImeComposingKeyboardEvent(event)) return;
    if (
      !shouldSubmitOnEnterForMobileKeyboardAction({
        action: mobileKeyboardAction,
        isMobile: usesMobileKeyboardAction,
        shiftKey: event.shiftKey,
      })
    ) {
      return;
    }
    event.preventDefault();
    void handleSubmit();
  };

  const attachPastedFiles = useCallback(
    (files: File[]) => {
      const { images, attachments } = splitImageAndFileAttachments(files);
      if (images.length > 0) {
        addFiles(images, 'paste');
      }
      if (attachments.length > 0) {
        addFileAttachments(attachments, 'paste');
      }
    },
    [addFileAttachments, addFiles]
  );
  const handlePromptPaste = useCallback(
    (event: ClipboardEvent<ComposerInputElement>) => {
      const text = event.clipboardData.getData('text/plain');

      const pastedTextFile = text && isPastedTextTooLarge(text) ? createPastedTextFile(text) : null;

      if (pastedTextFile) {
        event.preventDefault();
      } else if (text && shouldCapturePastedTextDraft(text)) {
        event.preventDefault();
        insertLargePastedTextAtSelection(text);
      }

      const clipboardFiles = Array.from(event.clipboardData.items)
        .filter((item) => item.kind === 'file')
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      // A Word or PowerPoint copy carries a picture of the selection beside the
      // text, so attaching every clipboard file turned those pastes into a
      // screenshot of themselves.
      const { files: pastedFiles, renderedImages } = selectPastedClipboardFiles({
        text,
        files: clipboardFiles,
      });

      if (renderedImages.length > 0) {
        toast(t('composer.pastedRichTextAsText', 'Pasted as text'), {
          // One id, so pasting repeatedly replaces the hint instead of stacking it.
          id: 'composer-pasted-rich-text-as-text',
          action: {
            label: t('composer.pastedRichTextAttachImage', 'Attach image'),
            onClick: () => attachPastedFiles(renderedImages),
          },
        });
      }

      const filesToAttach = pastedTextFile ? [pastedTextFile, ...pastedFiles] : pastedFiles;
      if (filesToAttach.length > 0) {
        event.preventDefault();
        attachPastedFiles(filesToAttach);
        return;
      }

      if (pastedTextFile) return;

      handleImagePromptPaste(event);
    },
    [attachPastedFiles, handleImagePromptPaste, insertLargePastedTextAtSelection, t]
  );
  const handleImageDrop = useCallback(
    (files: File[]) => {
      const { images, attachments } = splitImageAndFileAttachments(files);
      if (images.length > 0) {
        addFiles(images, 'drop');
      }
      if (attachments.length > 0) {
        addFileAttachments(attachments, 'drop');
      }
    },
    [addFileAttachments, addFiles]
  );
  const handleAttachmentInputChange = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.target.files ?? []);
      if (files.length > 0) {
        const { images, attachments } = splitImageAndFileAttachments(files);
        if (images.length > 0) {
          addFiles(images, 'picker');
        }
        if (attachments.length > 0) {
          addFileAttachments(attachments, 'picker');
        }
      }
      event.target.value = '';
    },
    [addFileAttachments, addFiles]
  );
  const handleOpenAttachmentPicker = useCallback(() => {
    attachmentInputRef.current?.click();
  }, []);

  const handleConnectGitRepo = useCallback(() => {
    openSettings('github');
  }, [openSettings]);

  const handleAddLocalProject = useCallback(() => {
    openAddProjectDialog();
  }, [openAddProjectDialog]);

  const requestProjectEditor = useSetAtom(projectEditorRequestAtom);

  const handleLocalProjectAdded = useCallback(
    (info: { machineId: MachineId; localProjectId: LocalProjectId }) => {
      handleSelectedLocalProjectChange({
        machineId: info.machineId,
        localProjectId: info.localProjectId,
      });
      setContextType('local');
    },
    [handleSelectedLocalProjectChange]
  );

  const captureSessionInputBlocked = useCallback(
    (
      reason:
        | 'image_upload_in_progress'
        | 'empty_input'
        | 'missing_agent_config'
        | 'missing_machine'
        | 'missing_context'
        | 'local_project_git_state_failed'
        | 'missing_branch'
        | 'missing_project'
        | 'mcp_defaults_not_ready',
      extra?: Record<string, unknown>
    ) => {
      capturePostHogEvent(postHog, 'session/input_blocked', {
        reason,
        entrypoint: sessionEntrypoint,
        project_kind: analyticsProjectKind,
        has_pending_images: hasBlockingImages,
        workspace_id: workspaceId ?? null,
        machine_id:
          contextType === 'local'
            ? (selectedLocalProject?.machineId ?? selectedAgent?.machineId ?? null)
            : (selectedAgent?.machineId ?? null),
        agent_config_id: selectedAgent?.agentId ?? null,
        repo_id_hash: contextType === 'github' ? hashAnalyticsId(selectedRepo) : null,
        local_project_id:
          contextType === 'local' ? (selectedLocalProject?.localProjectId ?? null) : null,
        ...extra,
      });
    },
    [
      analyticsProjectKind,
      contextType,
      hasBlockingImages,
      postHog,
      selectedAgent,
      selectedLocalProject,
      selectedRepo,
      sessionEntrypoint,
      workspaceId,
    ]
  );

  const handleSubmit = async (
    withoutMcp = false,
    mcpChoice: { acknowledged?: boolean; ids?: readonly McpServerId[]; sessionId?: SessionId } = {}
  ) => {
    if (submittingRef.current || submitting || reservingPrivate || preparingPrompt.current) return;
    flushPendingPromptPersist();
    const submitStartedAtMs = getPerformanceNowMs();
    if (hasBlockingImages || hasBlockingFiles) {
      captureSessionInputBlocked('image_upload_in_progress');
      return;
    }

    const inlinePolicy = getComposerInlineAttachmentsPolicy(workspaceId);
    const sendAttachmentItems = inlinePolicy
      ? buildComposerAttachmentMentionItems(imageItems, fileItems)
      : undefined;
    const pureAttachmentDraft =
      Boolean(inlinePolicy) &&
      (imageItems.length > 0 || fileItems.length > 0) &&
      isPureAttachmentMentionDraft(prompt, persistedMentionRanges ?? []);
    // One pass: pasted placeholders, `$skill`, `@session:`, and the mentions
    // that need no rewrite all resolve against the same original text, and the
    // spans record where each landed. `normalizeSessionInputBlocks` re-anchors
    // them across its trim.
    const expandedPrompt = pureAttachmentDraft
      ? { text: '', spans: undefined }
      : expandSkillMentionsForPrompt({
          text: prompt,
          mentions: persistedMentionRanges ?? [],
          pastedTextDrafts,
          attachmentItems: sendAttachmentItems,
        });
    let inputBlocks = normalizeSessionInputBlocks(
      buildInputBlocks(expandedPrompt.text, buildFileInputBlocks(), expandedPrompt.spans),
      ''
    );
    const attachments = [...imageDraftAttachments, ...fileDraftAttachments];
    let promptText = extractPromptPreviewFromInputBlocks(inputBlocks);
    if (inputBlocks.length === 0 && attachments.length === 0) {
      captureSessionInputBlocked('empty_input');
      setComposerError(t('chat.validation.missingPrompt'));
      return;
    }
    if (!selectedAgent || !selectedConfig) {
      captureSessionInputBlocked('missing_agent_config');
      setComposerError(t('chat.validation.missingAgent'));
      return;
    }
    // The selection still comes from defaults that were never read; sending now
    // would create the conversation with no MCP servers instead of its defaults.
    if (!mcpSelection.ready && !withoutMcp) {
      captureSessionInputBlocked('mcp_defaults_not_ready');
      if (!mcpSelection.defaultsFailed) {
        setComposerError(
          t('chat.validation.mcpDefaultsLoading', 'Loading this project’s default MCP servers…')
        );
      }
      return;
    }
    const scopedMachineId =
      contextType === 'local'
        ? selectedMachineId && isSelectedMachineValid
          ? selectedMachineId
          : (selectedLocalProject?.machineId ?? null)
        : selectedMachineId && isSelectedMachineValid
          ? selectedMachineId
          : null;
    if (!scopedMachineId || selectedAgent.machineId !== scopedMachineId) {
      captureSessionInputBlocked('missing_machine');
      setComposerError(
        selectedMachineState === 'offline'
          ? t('chat.validation.machineOffline', 'The selected machine is offline.')
          : t('chat.validation.missingMachine')
      );
      return;
    }
    const machine = machines.get(scopedMachineId);
    if (!machine) {
      captureSessionInputBlocked('missing_machine');
      setComposerError(t('chat.validation.missingMachine'));
      return;
    }
    if (!withoutMcp && !mcpChoice.acknowledged && mcpSelection.attention) {
      const ids = [...(mcpChoice.ids ?? mcpSelection.selectedIds)];
      const issues = mcpSelection.attention.issuesFor(ids);
      if (issues.length > 0) {
        setMcpAttentionRequest({
          machineName: mcpSelection.attention.machineName,
          remote: mcpSelection.attention.remote,
          issues,
          ids,
        });
        return;
      }
    }
    if (!machineSupportsInlineAttachments(machine)) {
      inputBlocks = stripInlineAttachmentSpansFromInputBlocks(inputBlocks);
      promptText = extractPromptPreviewFromInputBlocks(inputBlocks);
    }
    if ((!currentUser && runtime?.contentMode !== 'e2ee') || !userId || !workspaceId) {
      captureSessionInputBlocked('missing_context');
      setComposerError(t('chat.validation.missingContext'));
      return;
    }
    if (!runtime) {
      captureSessionInputBlocked('missing_context');
      setComposerError(t('chat.validation.missingContext'));
      return;
    }
    const githubBranch = selectedBranch?.trim() || '';
    const localWorktreeBranch =
      effectiveWorkdirMode === 'worktree' ? selectedLocalBranch?.trim() || undefined : undefined;
    if (
      contextType === 'local' &&
      selectedWorkdirMode === 'worktree' &&
      localGitStateError &&
      !localWorktreeBranch
    ) {
      captureSessionInputBlocked('local_project_git_state_failed', {
        error_message: localGitStateError,
      });
      return;
    }
    // Only require branch selection when the repo actually has branches.
    // Empty repos have no branches, but sessions can still be created.
    if (contextType === 'github' && !githubBranch && repoBranches.length > 0) {
      captureSessionInputBlocked('missing_branch');
      setComposerError(t('chat.validation.missingBranch'));
      return;
    }

    // Tracks the dispatch phase so the catch block can emit a structured
    // failure_reason (spec §5.4) instead of a flat "unknown". Each phase sets
    // this immediately before the awaited call that owns it.
    let startFailureReason: SessionStartFailureReason = 'unknown';
    let reservedSessionId = mcpChoice.sessionId;
    const reportDetachedFailure = (description: string) =>
      toast.error(t('chat.failed'), {
        id: `embedded-start:${reservedSessionId}`,
        description,
        duration: 0,
        action: {
          label: t('common.retry', 'Retry'),
          onClick: () => {
            toast.dismiss(`embedded-start:${reservedSessionId}`);
            void handleSubmit(withoutMcp, { ...mcpChoice, sessionId: reservedSessionId });
          },
        },
      });
    const acpAnalyticsProperties = buildSessionCreateAcpAnalyticsProperties({
      cliType: selectedConfig?.cliType,
      agentType: selectedConfig?.agentType,
      modeId: modeOptions.length > 0 ? selectedModeId : null,
      modelId: modelOptions.length > 0 ? selectedModelId : null,
      configOptionValues,
      configOptionSelectors,
    });
    const inputEl = promptTextareaRef.current;
    const restoreFocusOnFailure =
      !usesMobileKeyboardAction &&
      !sendDetached.current &&
      Boolean(inputEl && inputEl.ownerDocument.activeElement === inputEl);
    let focusRelinquished = false;
    const relinquishFocus = () => {
      focusRelinquished = true;
    };
    const onFocusIn = (event: FocusEvent) => {
      if (event.target !== promptTextareaRef.current && event.target !== document.body) {
        relinquishFocus();
      }
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.target !== promptTextareaRef.current) {
        relinquishFocus();
      }
    };
    let submissionAccepted = false;
    submittingRef.current = true;
    if (restoreFocusOnFailure) {
      document.addEventListener('focusin', onFocusIn, true);
      document.addEventListener('pointerdown', onPointerDown, true);
      window.addEventListener('blur', relinquishFocus);
    }
    try {
      setSubmitting(true);
      setComposerStatus(null);
      let sessionIdForStart: SessionId;
      if (privateDraft) {
        if (
          !isE2eeWorkspace ||
          !nativeE2ee?.preparePrivateConversation ||
          !machine?.protocolCapabilities?.e2eePrivateSessions
        ) {
          setComposerError(
            t('privateChat.unavailable', 'Private chat is unavailable here. Your draft is saved.')
          );
          return;
        }
        if (draftSessionId?.startsWith('ps1_') && privateDraft === selectedAgent.machineId) {
          sessionIdForStart = draftSessionId;
        } else if (attachments.length) {
          setComposerError(
            t(
              'privateChat.attachments',
              'Remove attachments before switching chat privacy. Your draft is saved.'
            )
          );
          return;
        } else
          try {
            const id = await nativeE2ee.preparePrivateConversation(
              workspaceId,
              selectedAgent.machineId
            );
            if (!reservePrivateId(id as SessionId, selectedAgent.machineId, draftSessionId))
              throw new Error('private_route_unavailable');
            sessionIdForStart = id as SessionId;
          } catch {
            setComposerError(
              t(
                'privateChat.pending',
                'Private keys are not ready. Your draft is saved. Retry when connected.'
              )
            );
            return;
          }
      } else sessionIdForStart = mcpChoice.sessionId ?? draftSessionId ?? ensureDraftSessionId();
      reservedSessionId = sessionIdForStart;

      let project: ProjectRef | undefined;
      let repoFullNameForMentions: string | undefined;
      let projectRun: SessionProjectRun | undefined;

      if (selectedProjectGroupId) {
        if (
          !selectedProjectGroup ||
          projectGroupLaunchTarget?.kind !== 'ready' ||
          projectGroupLacksLocalCopies
        ) {
          captureSessionInputBlocked('missing_project');
          setComposerError(
            projectGroupStatusMessage ??
              t('chat.validation.missingProject', 'Please select a project')
          );
          return;
        }
        const groupMembers = projectGroupLaunchTarget.members;
        const projectUsesRepositoryMembers = projectGroupUsesRepositoryMembers;
        projectRun = buildSessionProjectRun(
          selectedProjectGroup,
          groupMembers.map((member) => member.id)
        );
        if (projectRun && !machineSupportsMultiRepoProject(machine)) {
          captureSessionInputBlocked('missing_machine');
          setComposerError(
            t(
              'chat.projectGroup.unsupportedMachine',
              'Update Lody on this machine to start project group conversations.'
            )
          );
          return;
        }
        // An older daemon would clone a repository Member instead of using
        // this machine's copy.
        if (projectUsesRepositoryMembers && !machineSupportsProjectRepositoryMembers(machine)) {
          captureSessionInputBlocked('missing_machine');
          setComposerError(
            t(
              'chat.projectGroup.unsupportedRepositoryMembers',
              'Update Lody on this machine to use its copies of these repositories.'
            )
          );
          return;
        }
        // The legacy fields describe the first member, so older clients still
        // show a repository, a branch and a PR for the conversation.
        const firstMember = groupMembers[0]!;
        project = buildProjectGroupProjectRef(firstMember);
        const githubMember = groupMembers.find((member) => member.source.kind === 'github');
        repoFullNameForMentions =
          githubMember?.source.kind === 'github' ? githubMember.source.repoFullName : undefined;
      } else if (contextType === 'local' && !selectedLocalProject) {
        captureSessionInputBlocked('missing_project');
        setComposerError(t('chat.validation.missingProject', 'Please select a project'));
        return;
      }
      if (pinnedProjectMachineId && pinnedProjectMachineId !== scopedMachineId) {
        captureSessionInputBlocked('missing_project');
        setComposerError(t('chat.validation.missingProject', 'Please select a project'));
        return;
      }

      if (contextType === 'local' && selectedLocalProject) {
        const githubRepoFullName = resolveSelectedLocalProjectGitHubRepo(activeLocalGitState);
        const remoteRepo =
          (activeLocalGitState?.git ? activeLocalGitState.remoteRepo : null) ??
          selectedLocalProjectMeta?.remoteRepo ??
          null;
        project = {
          kind: 'local',
          localProjectId: selectedLocalProject.localProjectId,
          ...(localWorktreeBranch ? { branch: localWorktreeBranch } : {}),
          ...(githubRepoFullName ? { githubRepoFullName } : {}),
          ...(remoteRepo ? { remoteRepo } : {}),
          ...(effectiveWorkdirMode === 'worktree' ? { useWorktree: true } : {}),
        };
        repoFullNameForMentions = githubRepoFullName ?? undefined;
      } else if (contextType === 'github' && selectedRepo) {
        project = { kind: 'github', repoFullName: selectedRepo, branch: githubBranch };
        repoFullNameForMentions = selectedRepo;
      } else if (activeGitLabRepo) {
        const gitlabBranch =
          selectedGitLabBranch?.trim() ||
          gitlabRepoBranches.defaultBranch ||
          activeGitLabRepo.defaultBranch ||
          'main';
        project = {
          kind: 'gitlab',
          remoteRepo: activeGitLabRepo.remoteRepo,
          branch: gitlabBranch,
        };
      }

      // A fork sent without a message has nothing else to be named after.
      const draftTitle = privateDraft
        ? undefined
        : deriveDraftSessionTitle(promptText || forkContext?.sourceTitle || '');
      if (embeddingRef.current?.onSubmitStarted && !sendDetached.current) {
        sendDetached.current = true;
        embeddingRef.current.onSubmitStarted();
      }
      const controller = new AbortController();
      preparingPrompt.current = controller;
      let promptPayload: string;
      try {
        const result = await prepareFirstComposerInput({
          workspace: workspaceId,
          inputBlocks,
          configPrompt: selectedConfig.prompt ?? undefined,
          rolePrompt: activeAgentRole?.promptPrefix,
          signal: controller.signal,
          isCurrent: () =>
            !promptTextareaRef.current || getComposerText(promptTextareaRef.current) === prompt,
        });
        if (controller.signal.aborted) return;
        if (!result) {
          if (sendDetached.current) reportDetachedFailure('');
          return;
        }
        promptPayload = result.prompt;
        inputBlocks = result.inputBlocks;
        promptText = extractPromptPreviewFromInputBlocks(inputBlocks);
        if (!inputBlocks.length && !attachments.length) return;
      } catch (error) {
        if (!controller.signal.aborted) {
          const message = error instanceof Error ? error.message : 'Plugin action failed';
          if (sendDetached.current) reportDetachedFailure(message);
          else setComposerError(message);
        }
        return;
      } finally {
        preparingPrompt.current = null;
      }
      const issuePRMentions = extractIssuePRMentionsFromText(
        promptText,
        knownIssuePrItems,
        repoFullNameForMentions
      );
      const turnConfig = buildSessionTurnInputConfig({
        inputBlocks,
        prompt: promptPayload,
        cliType: selectedConfig.cliType,
        agentType: selectedConfig.agentType,
        modeId: modeOptions.length > 0 ? (selectedModeId ?? undefined) : undefined,
        modelId: modelOptions.length > 0 ? (selectedModelId ?? undefined) : undefined,
        configOptionValues: dispatchConfigOptionValues,
        issuePRMentions,
        mcpServerIds: withoutMcp ? [] : [...(mcpChoice.ids ?? mcpSelection.selectedIds)],
        agentRoleId: activeAgentRole?.id ?? null,
        agentRoleRevision: activeAgentRole?.revision,
        memory: activeAgentRole?.runConfig.memory,
        agentRoleSnapshot: activeAgentRole ? snapshotAgentRole(activeAgentRole) : undefined,
      });
      const inputConfig = forkContext ? { ...turnConfig, forkContext } : turnConfig;
      const pendingHistoryEntry = buildDraftUserHistoryEntry(
        {
          userId,
          userName: ownDisplayName(currentUser, userId),
          inputBlocks,
          timestamp: new Date().toISOString(),
          inputConfig,
        },
        attachments
      );
      if (!pendingHistoryEntry) {
        throw new Error('Initial session history missing effective items');
      }
      startFailureReason = 'session_create_failed';
      const userTurnId = uuidv4();
      void ensureCloudMachineAwake(selectedAgent.machineId, {
        reason: 'send',
        telemetryTurn: { sessionId: sessionIdForStart, userTurnId },
      });
      const { sessionId, historyEntry } = await startSession(
        {
          sessionId: sessionIdForStart,
          userId,
          cliType: selectedConfig.cliType,
          agentType: selectedConfig.agentType,
          customAcp: selectedConfig.customAcp,
          runtimeOverrides: selectedConfig.runtimeOverrides,
          machineId: selectedAgent.machineId,
          agentConfigId: selectedAgent.agentId,
          env: selectedConfig.env,
          repoFullName: repoFullNameForMentions,
          project,
          ...(projectRun ? { projectRun } : {}),
          worktreeSetup:
            contextType === 'github' && selectedRepoWorktreeSetup
              ? selectedRepoWorktreeSetup
              : undefined,
          worktreeCleanup:
            contextType === 'github' && selectedRepoWorktreeCleanup
              ? selectedRepoWorktreeCleanup
              : undefined,
          branchName: projectRun
            ? undefined
            : contextType === 'github'
              ? githubBranch
              : localWorktreeBranch,
          title: draftTitle,
          titleSource: draftTitle ? 'draft' : undefined,
          // Provenance only: the dispatch config above is already frozen, so a
          // Role edited or deleted later cannot change how this session runs.
          ...(activeAgentRole
            ? { agentRoleId: activeAgentRole.id, agentRoleRevision: activeAgentRole.revision }
            : {}),
          ...(pinSectionId ? { isPinned: true, pinSectionId } : {}),
        },
        { ...pendingHistoryEntry, id: userTurnId },
        attachments
      );
      messageSubmitted(workspaceId, { id: sessionId, machineId: selectedAgent.machineId, project });
      mcpSelection.acceptSend(sessionId, withoutMcp);
      if (mobileNewChatOpen) {
        setMobileCreatedSessionId(sessionId);
        setRestoreMobileProject(false);
      }
      submissionAccepted = true;
      // Admission owns the snapshot now; later preference/navigation failures must not resend it.
      // A detached send released its draft when its host closed; the surface may already
      // hold the next one.
      if (!sendDetached.current) {
        cancelPendingPromptPersist();
        setDraftPrompt('');
        lastSyncedStoragePromptRef.current = { draftKey: chatLandingDraftKey, value: '' };
        setSessionState((prev) =>
          prev.prompt === '' &&
          sanitizePastedTextDrafts(prev.pastedTextDrafts).length === 0 &&
          (prev.mentionRanges?.length ?? 0) === 0
            ? prev
            : { prompt: '', pastedTextDrafts: [], mentionRanges: [] }
        );
        clearPendingImages();
        clearPendingFiles();
        resetDraftSessionId();
        setPrivateDraft(null);
        updateLandingRunConfigDraft({
          type: 'clear-draft',
          draftKey: chatLandingDraftKey,
          preserveRole: activeAgentRole != null,
        });
      }
      if (embeddingRef.current) {
        // The host's handoff runs once the turn is accepted; its failure is
        // not a start failure, so it must not reach the catch below.
        try {
          embeddingRef.current.onSessionAccepted({ sessionId });
        } catch (handoffError) {
          console.error('Embedded landing failed to hand off the new session', handoffError);
          toast.error(
            t(
              'chat.embeddedHandoffFailed',
              'The conversation was created, but this view could not be updated.'
            )
          );
        }
      }
      if (!historyEntry || typeof historyEntry !== 'object' || !('id' in historyEntry)) {
        throw new Error(`Initial session history missing entry id (sessionId=${sessionId})`);
      }
      recordChatLandingProjectUse(workspaceId, desktopProjectSelection);
      learnAgentStartDefaults(selectedAgent.agentId, {
        modeId: modeOptions.length > 0 ? selectedModeId : null,
        modelId: modelOptions.length > 0 ? selectedModelId : null,
        configOptionValues: dispatchConfigOptionValues,
      });
      // A recent entry is a configuration the user actually RAN, so it is
      // recorded here — after the session was accepted — not when a knob moves.
      setRecentRunConfigRecords(
        recordRecentRunConfig(
          workspaceId,
          {
            agentId: selectedAgent.agentId,
            machineId: selectedAgent.machineId,
            modelId: currentRunConfigFace.modelId,
            modelLabel: currentRunConfigFace.modelLabel,
            reasoningLabel: currentRunConfigFace.reasoningLabel,
            planOn: currentRunConfigFace.planOn,
            fastOn: currentRunConfigFace.fastOn,
            configOptionValues: sanitizeConfigOptionValues(dispatchConfigOptionValues),
            // A Role is one of these combinations, so it is recorded as one —
            // as the Role, not as the values it happened to set.
            agentRoleId: activeAgentRole?.id ?? null,
          },
          Date.now()
        )
      );
      if (activeAgentRole) {
        // The composer's Role picker only offers Roles bound to the machine the
        // chat starts on, so a new-chat Role is never cross-machine.
        captureAgentRoleApplied(postHog, activeAgentRole, {
          source: 'new_chat',
          crossMachine: false,
        });
      }
      captureAgentRoleMentionsApplied(postHog, {
        spans: expandedPrompt.spans,
        roles: workspaceAgentRoles,
        executionMachineId: selectedAgent.machineId,
      });

      const dispatchStartedAtMs = getPerformanceNowMs();
      void requestSessionDispatch(sessionId, historyEntry.id, {
        entry: historyEntry,
        inputConfig,
        machineId: selectedAgent.machineId,
        receiptPersisted: true,
      }).catch((dispatchError: unknown) => {
        const errorMessage =
          dispatchError instanceof Error ? dispatchError.message : String(dispatchError);
        capturePostHogEvent(postHog, 'session/start_dispatch_failed', {
          user_id: userId,
          workspace_id: workspaceId,
          session_id: sessionId,
          machine_id: selectedAgent.machineId,
          agent_config_id: selectedAgent.agentId,
          cli_type: selectedConfig.cliType,
          agent_type: selectedConfig.agentType,
          ...acpAnalyticsProperties,
          repo_id_hash: hashAnalyticsId(repoFullNameForMentions),
          project_kind: analyticsProjectKind,
          local_project_id: selectedLocalProject?.localProjectId ?? null,
          workdir_mode: contextType === 'local' ? effectiveWorkdirMode : null,
          entrypoint: sessionEntrypoint,
          launch_mode: launchMode,
          duration_ms: getDurationSinceMs(dispatchStartedAtMs),
          error_message: errorMessage,
        });
        console.error('Failed to request session dispatch', dispatchError);
        toast.error(t('chat.failed'), { description: errorMessage });
      });
      if (contextType === 'local' && selectedLocalProject) {
        writeWorkdirModePreference(selectedLocalProject.localProjectId, effectiveWorkdirMode);
      }

      // session_number is derived from the user's own prior sessions counted at
      // submit start (ref snapshot avoids races with the just-created session
      // streaming into the visible list). 1 = first-ever, which drives the
      // activation anchor below (spec §3.1).
      const sessionNumber = ownPriorSessionCountRef.current + 1;
      const isFirstSessionEver = sessionNumber === 1;

      capturePostHogEvent(postHog, 'session/start_success', {
        user_id: userId,
        workspace_id: workspaceId,
        session_id: sessionId,
        machine_id: selectedAgent.machineId,
        agent_config_id: selectedAgent.agentId,
        cli_type: selectedConfig.cliType,
        agent_type: selectedConfig.agentType,
        ...acpAnalyticsProperties,
        repo_id_hash: hashAnalyticsId(repoFullNameForMentions),
        project_kind: analyticsProjectKind,
        local_project_id: selectedLocalProject?.localProjectId ?? null,
        workdir_mode: contextType === 'local' ? effectiveWorkdirMode : null,
        session_number: sessionNumber,
        launch_mode: launchMode,
        dispatch_duration_ms: getDurationSinceMs(submitStartedAtMs),
      });

      // Unified activation anchor (spec §3.1/§3.4). Web fires it for the user's
      // first-ever successful start; the CLI fires the same anchor for CLI-first
      // users so the D1/D7/D30 cohort is the Web ∪ CLI union. signup_at /
      // days_since_signup are sent only when available (not surfaced client-side
      // today) so the property stays absent rather than wrong.
      if (isFirstSessionEver) {
        capturePostHogEvent(postHog, 'activation/first_session_succeeded', {
          user_id: userId,
          workspace_id: workspaceId,
          session_id: sessionId,
          machine_id: selectedAgent.machineId,
          agent_config_id: selectedAgent.agentId,
          cli_type: selectedConfig.cliType,
          agent_type: selectedConfig.agentType,
          project_kind: analyticsProjectKind,
          is_first_session_ever: true,
          created_via: 'web',
          launch_mode: launchMode,
        });
      }

      // Local session creation and history write succeeded; a later navigate()
      // throw is not a session-start failure, so reset the phase before it can
      // be misattributed.
      startFailureReason = 'unknown';

      // An embedded landing handed the session to its host above; it stays put.
      if (embeddingRef.current) return;
      // The mobile host acknowledges its committed session surface before
      // dismissing the new-chat page; navigation may resolve before portals paint.
      await navigate(
        getSessionCreationNavigation(
          workspaceSlug,
          sessionId,
          usesMobileKeyboardAction,
          promptTextareaRef.current != null && promptTextareaRef.current === document.activeElement
        )
      );
    } catch (error) {
      capturePostHogEvent(postHog, 'session/start_failed', {
        user_id: userId ?? null,
        workspace_id: workspaceId ?? null,
        machine_id: selectedAgent?.machineId ?? null,
        agent_config_id: selectedAgent?.agentId ?? null,
        cli_type: selectedConfig?.cliType ?? null,
        agent_type: selectedConfig?.agentType ?? null,
        ...acpAnalyticsProperties,
        repo_id_hash: contextType === 'github' ? hashAnalyticsId(selectedRepo) : null,
        project_kind: analyticsProjectKind,
        local_project_id: selectedLocalProject?.localProjectId ?? null,
        failure_reason: startFailureReason,
        entrypoint: sessionEntrypoint,
        launch_mode: launchMode,
        duration_ms: getDurationSinceMs(submitStartedAtMs),
        error_message: error instanceof Error ? error.message : String(error),
      });
      console.error('Failed to start session', error);
      if (error instanceof SessionCreateBillingError) {
        const wallKind =
          error.code === 'workspace_payment_required' ? 'checkout_pending' : 'free_session_limit';
        if (postHog && firePaywallShownOnce(`${workspaceId ?? 'unknown'}:${wallKind}`)) {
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
        const errMsg =
          formatAttachmentWorkspaceAccessError(error, t) ??
          (error instanceof Error ? error.message : String(error));
        if (sendDetached.current) reportDetachedFailure(errMsg);
        else toast.error(t('chat.failed'), { description: errMsg });
      }
    } finally {
      if (restoreFocusOnFailure) {
        document.removeEventListener('focusin', onFocusIn, true);
        document.removeEventListener('pointerdown', onPointerDown, true);
        window.removeEventListener('blur', relinquishFocus);
      }
      if (
        !submissionAccepted &&
        restoreFocusOnFailure &&
        !focusRelinquished &&
        !sendDetached.current
      ) {
        restoreFocusAfterSubmitRef.current = true;
      }
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  // Only constrain to selectedMachineId unless it is definitely offline or gone.
  const selectedMachineOnlineStatus = useMachineOnlineStatus(selectedMachineId);
  const selectedMachineState = useMemo(
    () =>
      getChatLandingSelectedMachineState({
        machineId: selectedMachineId,
        localMachineId: visibleLocalMachineId,
        machines,
        isMachineOnline: isPresenceMachineOnline,
        onlineStatus: selectedMachineOnlineStatus,
      }),
    [
      selectedMachineId,
      machines,
      visibleLocalMachineId,
      isPresenceMachineOnline,
      selectedMachineOnlineStatus,
    ]
  );
  const isSelectedMachineValid =
    selectedMachineState === 'available' || selectedMachineState === 'unknown';

  // The agent selector must always be scoped to exactly one machine.
  const localProjectMachineId =
    contextType === 'local' && selectedLocalProject ? selectedLocalProject.machineId : null;
  const scopedMachineId = useMemo(
    () => (selectedMachineId && isSelectedMachineValid ? selectedMachineId : localProjectMachineId),
    [localProjectMachineId, selectedMachineId, isSelectedMachineValid]
  );
  const gitlabMachineMeta = scopedMachineId ? (machines.get(scopedMachineId) ?? null) : null;
  const scopedMachineOnlineStatus = useMachineOnlineStatus(scopedMachineId);
  const gitlabSupported =
    machineSupportsGitHostControl(gitlabMachineMeta, 2) && scopedMachineOnlineStatus !== 'offline';
  const {
    projects: gitlabProjects,
    scopeKey: gitlabProjectsScopeKey,
    scopeReady: gitlabProjectsScopeReady,
  } = useSelectedGitLabProjectsState(scopedMachineId, isE2eeWorkspace);
  const addGitLabProject = () =>
    openSettings('github', { machineId: scopedMachineId ?? undefined, projectKey: 'gitlab:' });
  // Only clear a selected GitLab repo when it was previously enabled in this
  // exact `(user, workspace, machine)` scope and then removed in Settings.
  // Never wipe a sidebar/URL-selected GitLab repo or a selection during
  // user/workspace hydration just because device-local storage hasn't listed it.
  const seenGitLabSelectionInProjectsRef = useRef<{ scopeKey: string; repoKey: string } | null>(
    null
  );
  useEffect(() => {
    if (
      !selectedGitLabRepo ||
      selectedGitLabRepo.machineId !== scopedMachineId ||
      !gitlabProjectsScopeKey
    ) {
      seenGitLabSelectionInProjectsRef.current = null;
      return;
    }
    if (!gitlabProjectsScopeReady) return;
    const repoKey = remoteRepoKey(selectedGitLabRepo.remoteRepo);
    const present = gitlabProjects.some((repo) =>
      remoteReposEqual(repo.remoteRepo, selectedGitLabRepo.remoteRepo)
    );
    if (present) {
      seenGitLabSelectionInProjectsRef.current = { scopeKey: gitlabProjectsScopeKey, repoKey };
      return;
    }
    if (
      seenGitLabSelectionInProjectsRef.current?.scopeKey === gitlabProjectsScopeKey &&
      seenGitLabSelectionInProjectsRef.current?.repoKey === repoKey
    ) {
      seenGitLabSelectionInProjectsRef.current = null;
      clearGitLabSelection();
    }
  }, [
    clearGitLabSelection,
    gitlabProjects,
    gitlabProjectsScopeKey,
    gitlabProjectsScopeReady,
    scopedMachineId,
    selectedGitLabRepo,
  ]);
  const gitlabRepoBranches = useGitLabRepoBranches({
    machineId: activeGitLabRepo?.machineId ?? null,
    remoteRepo: activeGitLabRepo?.remoteRepo ?? null,
    query: gitlabBranchQuery,
    enabled: Boolean(activeGitLabRepo),
  });
  const desktopGitLabRestoredWorkspaceRef = useRef<string | null>(null);
  useEffect(() => {
    if (isMobile || !workspaceId || !defaultsReady || !gitlabProjectsScopeReady) return;
    if (desktopGitLabRestoredWorkspaceRef.current === workspaceId) return;
    if (!scopedMachineId) return;
    // Wait for selectedMachineId to catch up with the restored agent's machine
    // before latching restoration; otherwise the first frame compares against
    // the fallback local machine and abandons a remote machine's GitLab repo.
    if (selectedAgent?.machineId && selectedMachineId !== selectedAgent.machineId) return;
    desktopGitLabRestoredWorkspaceRef.current = workspaceId;
    if (
      urlNamesSelection ||
      contextType !== 'chat' ||
      selectedProjectGroupId ||
      selectedGitLabRepo
    ) {
      return;
    }
    const remembered = readChatLandingDefaults(workspaceId)?.lastUsedProject;
    if (remembered?.kind !== 'gitlab') return;
    if (
      remembered.machineId !== scopedMachineId ||
      !gitlabProjects.some((repo) => remoteReposEqual(repo.remoteRepo, remembered.remoteRepo))
    )
      return;
    selectGitLabRepo({
      machineId: remembered.machineId as MachineId,
      remoteRepo: remembered.remoteRepo,
      defaultBranch: remembered.defaultBranch,
    });
  }, [
    contextType,
    defaultsReady,
    gitlabProjects,
    gitlabProjectsScopeReady,
    isMobile,
    scopedMachineId,
    selectGitLabRepo,
    selectedAgent?.machineId,
    selectedGitLabRepo,
    selectedMachineId,
    selectedProjectGroupId,
    urlNamesSelection,
    workspaceId,
  ]);

  const isBlockingLocalGitLoading =
    contextType === 'local' && loadingLocalGitState && !worktreeAvailable;
  const {
    showBranchSelector: baseShowBranchSelector,
    isBranchDisabled: baseIsBranchDisabled,
    branchSelectorKey: baseBranchSelectorKey,
  } = getChatLandingBranchSelectorState({
    contextType,
    workdirMode: effectiveWorkdirMode,
    selectedRepo,
    repoBranchesCount: repoBranches.length,
    hasRepoDefaultBranch: Boolean(repoDefaultBranch),
    hasSelectedLocalProject: Boolean(selectedLocalProject),
    selectedLocalProjectId: selectedLocalProject?.localProjectId ?? null,
    isRuntimeInitializing: runtimeInitializing,
    isLoadingLocalGitState: isBlockingLocalGitLoading,
    hasLocalGit: activeLocalGitState?.git === true,
    branchOptionsCount:
      contextType === 'local' && activeLocalGitState?.git
        ? Math.max(branchOptions.length, selectedLocalBranch ? 1 : 0)
        : branchOptions.length,
  });

  const isGitLabBranchMode = Boolean(activeGitLabRepo);
  const showBranchSelector = isGitLabBranchMode || baseShowBranchSelector;
  const isBranchDisabled = isGitLabBranchMode
    ? gitlabRepoBranches.isLoading && gitlabRepoBranches.branches.length === 0
    : baseIsBranchDisabled;
  const branchSelectorKey = activeGitLabRepo
    ? `gitlab:${activeGitLabRepo.remoteRepo.baseUrl}:${activeGitLabRepo.remoteRepo.repoPath}`
    : baseBranchSelectorKey;
  const effectiveBranchValue = isGitLabBranchMode
    ? (selectedGitLabBranch ??
      gitlabRepoBranches.defaultBranch ??
      activeGitLabRepo?.defaultBranch ??
      null)
    : currentBranch;
  const effectiveBranchValueLabel = useMemo(() => {
    if (!effectiveBranchValue) return undefined;
    if (isGitLabBranchMode || contextType !== 'local') return effectiveBranchValue;
    return getLocalProjectBranchLabel(effectiveBranchValue, {
      local: t('chat.branchLocal'),
      remote: t('chat.branchRemote'),
    });
  }, [contextType, effectiveBranchValue, isGitLabBranchMode, t]);
  const effectiveBranchOptions = useMemo(() => {
    if (!activeGitLabRepo) return branchOptions;
    const names =
      gitlabRepoBranches.branches.length > 0
        ? gitlabRepoBranches.branches
        : effectiveBranchValue
          ? [effectiveBranchValue]
          : [];
    return names.map((b) => ({ value: b, label: b }));
  }, [activeGitLabRepo, branchOptions, effectiveBranchValue, gitlabRepoBranches.branches]);

  const isGitHubBranchList = contextType === 'github';
  const localBranchesHaveMore = Boolean(
    contextType === 'local' && activeLocalGitState?.git && activeLocalGitState.truncated
  );
  const branchListHasMore = isGitLabBranchMode
    ? false
    : isGitHubBranchList
      ? repoBranchesHasMore
      : localBranchesHaveMore;
  const onBranchSearchQueryChange = isGitLabBranchMode
    ? setGitLabBranchQuery
    : isGitHubBranchList
      ? handleRepoBranchSearchQueryChange
      : setBranchSearchInput;
  const onBranchListEnd = isGitLabBranchMode
    ? undefined
    : isGitHubBranchList
      ? handleRepoBranchListEnd
      : () => void handleLoadMoreLocalBranches();
  const branchListFooter = isGitLabBranchMode
    ? gitlabRepoBranches.isLoading
      ? t('chat.branchLoading', { defaultValue: 'Loading branches...' })
      : null
    : contextType === 'local' && (loadingLocalGitState || loadingMoreLocalBranches)
      ? t('chat.branchLoading', { defaultValue: 'Loading branches...' })
      : isGitHubBranchList && loadingMoreRepoBranches
        ? t('chat.branchLoadingMore', { defaultValue: 'Loading more branches...' })
        : null;

  const handleEffectiveBranchChange = isGitLabBranchMode
    ? setSelectedGitLabBranch
    : setCurrentBranch;

  const branchSelectorNode = showBranchSelector ? (
    <span {...stylex.props(landingStyles.branchSlot)}>
      <BranchSelector
        key={branchSelectorKey}
        value={effectiveBranchValue}
        valueLabel={effectiveBranchValueLabel}
        onChange={handleEffectiveBranchChange}
        options={effectiveBranchOptions}
        placeholder={t('chat.branchPlaceholder')}
        searchPlaceholder={t('chat.branchSearchPlaceholder', { defaultValue: 'Search branches' })}
        emptyText={
          (isGitHubBranchList && searchingRepoBranches) ||
          (isGitLabBranchMode && gitlabRepoBranches.isLoading)
            ? t('chat.branchSearching', { defaultValue: 'Searching branches...' })
            : t('chat.branchEmpty', { defaultValue: 'No branches found' })
        }
        loading={
          isGitLabBranchMode
            ? gitlabRepoBranches.isLoading
            : contextType === 'local'
              ? loadingLocalGitState || runtimeInitializing
              : undefined
        }
        loadingText={t('chat.branchLoading', { defaultValue: 'Loading branches...' })}
        xstyle={landingStyles.branchTrigger}
        hasMore={branchListHasMore}
        onOpenChange={contextType === 'local' ? setBranchPickerOpen : undefined}
        onSearchQueryChange={onBranchSearchQueryChange}
        remoteSearchable={contextType === 'local' || isGitLabBranchMode}
        disableClientFilter={contextType === 'local' && Boolean(activeBranchQuery)}
        onReachEnd={onBranchListEnd}
        footer={branchListFooter}
        disabled={isBranchDisabled}
      />
    </span>
  ) : null;
  const localGitStateRetryNode =
    contextType === 'local' &&
    selectedLocalProject &&
    localGitStateError &&
    !loadingLocalGitState ? (
      <Tooltip.Root>
        <Tooltip.Trigger
          delay={300}
          render={
            <Button
              type="button"
              variant="ghost"
              size="mini"
              tone="destructive"
              icon
              onClick={handleLocalGitStateRetry}
              aria-label={t('chat.localGitStateRetry', 'Retry loading branches')}
            >
              <RefreshCw {...stylex.props(composerSurface.glyph14)} aria-hidden="true" />
            </Button>
          }
        />
        <Tooltip.Content side="bottom">
          {t('chat.localGitStateRetry', 'Retry loading branches')}
        </Tooltip.Content>
      </Tooltip.Root>
    ) : null;

  const worktreeLoading = Boolean(
    contextType === 'local' &&
    selectedLocalProject &&
    activeLocalGitState === null &&
    (loadingLocalGitState || runtimeInitializing)
  );
  const worktreeUnavailableReason = worktreeLoading
    ? t('chat.workdir.loading', 'Loading Git status…')
    : activeLocalGitState?.git === false
      ? t('chat.workdir.notGitRepo', 'This local project is not a git repository.')
      : (localGitStateError ?? undefined);

  const topWorktreeNode =
    (contextType === 'github' && selectedRepo) || activeGitLabRepo ? (
      <WorktreeCheckboxPill
        checked
        disabled
        surface="context"
        disabledReason={
          activeGitLabRepo
            ? t(
                'chat.workdir.gitlabRequired',
                'GitLab projects always run in an isolated worktree.'
              )
            : t(
                'chat.workdir.githubRequired',
                'GitHub projects always run in an isolated worktree.'
              )
        }
      />
    ) : contextType === 'local' && selectedLocalProject ? (
      <WorktreeCheckboxPill
        checked={effectiveWorkdirMode === 'worktree'}
        onCheckedChange={(checked) => handleWorkdirModeChange(checked ? 'worktree' : 'local')}
        loading={worktreeLoading}
        disabled={!worktreeAvailable || worktreeLoading}
        disabledReason={
          worktreeLoading || !worktreeAvailable ? worktreeUnavailableReason : undefined
        }
        surface="context"
      />
    ) : null;

  const projectMemberLabel = useCallback(
    (member: ProjectMember) =>
      member.source.kind === 'github'
        ? member.source.repoFullName
        : (visibleLocalProjectMap.get(
            getLocalProjectVisibilityKey(member.source.machineId, member.source.localProjectId)
          )?.project.name ?? member.source.localProjectId),
    [visibleLocalProjectMap]
  );
  const branchWorktreePill = selectedProjectGroup ? (
    <ProjectGroupMemberList
      members={selectedProjectGroup.members}
      missing={projectGroupMissingMemberIds}
      canClone={canCloneProjectRepositories}
      labelOf={projectMemberLabel}
    />
  ) : branchSelectorNode || topWorktreeNode ? (
    <div
      {...stylex.props(composerSurface.contextPill, isEmbedded && composerSurface.contextPillFixed)}
    >
      {branchSelectorNode}
      {branchSelectorNode && topWorktreeNode ? (
        <span aria-hidden="true" {...stylex.props(composerSurface.contextPillDivider)} />
      ) : null}
      {topWorktreeNode}
    </div>
  ) : null;

  const mobileSheetRecency = useMemo(
    () => getChatLandingProjectRecency(visibleSessions),
    [visibleSessions]
  );

  const desktopProjectSelection = useMemo<UnifiedProjectSelection>(() => {
    if (selectedProjectGroupId) return { kind: 'group', projectId: selectedProjectGroupId };
    if (activeGitLabRepo) {
      return { kind: 'gitlab', ...activeGitLabRepo };
    }
    if (contextType === 'local' && selectedLocalProject) {
      return { kind: 'local', ...selectedLocalProject };
    }
    if (contextType === 'github' && selectedRepo) {
      return { kind: 'github', repoFullName: selectedRepo };
    }
    return { kind: 'none' };
  }, [activeGitLabRepo, contextType, selectedLocalProject, selectedProjectGroupId, selectedRepo]);
  const handleDesktopProjectChange = useCallback(
    (selection: UnifiedProjectSelection) => {
      if (selection.kind === 'gitlab') {
        selectProjectGroup(null);
        setContextType('chat');
        if (selection.machineId) {
          setSelectedMachineId(selection.machineId);
        }
        selectGitLabRepo({
          machineId: selection.machineId,
          remoteRepo: selection.remoteRepo,
          defaultBranch: selection.defaultBranch,
        });
        return;
      }
      clearGitLabSelection();
      if (selection.kind === 'group') {
        setContextType('chat');
        selectProjectGroup(selection.projectId);
        return;
      }
      selectProjectGroup(null);
      if (selection.kind === 'none') {
        setContextType('chat');
        return;
      }
      if (selection.kind === 'github') {
        setSelectedRepo(selection.repoFullName);
        setContextType('github');
        return;
      }
      handleSelectedLocalProjectChange({
        machineId: selection.machineId,
        localProjectId: selection.localProjectId,
      });
      setContextType('local');
    },
    [clearGitLabSelection, handleSelectedLocalProjectChange, selectGitLabRepo, selectProjectGroup]
  );
  // The project just created is what the user meant to work in.
  const handleCreateProject = useCallback(
    () =>
      requestProjectEditor({
        kind: 'create',
        onCreated: (projectId) => handleDesktopProjectChange({ kind: 'group', projectId }),
        onFolderReady: (folder) => handleDesktopProjectChange({ kind: 'local', ...folder }),
      }),
    [handleDesktopProjectChange, requestProjectEditor]
  );
  const handleEditProjectGroup = useCallback(
    (projectId: string) => requestProjectEditor({ kind: 'edit', projectId }),
    [requestProjectEditor]
  );
  const desktopProjectGroupOptions = useMemo<UnifiedProjectGroupOption[]>(
    () =>
      workspaceProjects.flatMap((project) => {
        // Machine first, as for single local projects: a group whose folders
        // live on another machine is not offered here.
        const availability = getProjectGroupMachineAvailability(
          project,
          selectedMachineId,
          projectRepositoryCopies
        );
        if (availability.kind === 'elsewhere') return [];
        const missing = availability.kind === 'available' ? availability.missing.size : 0;
        return [
          {
            projectId: project.id,
            name: project.name,
            memberCount: project.members.length,
            lastUsedAt: mobileSheetRecency.byGroup.get(project.id),
            ...(missing > 0 && canCloneProjectRepositories
              ? {
                  availability: t('chat.projectGroup.missingClone', '{{count}} cloned on start', {
                    count: missing,
                  }),
                }
              : {}),
            // The whole group or nothing: a repository this machine lacks
            // and cannot clone makes the group unavailable here.
            disabledReason:
              availability.kind === 'conflict'
                ? t(
                    'chat.projectGroup.machinesConflict',
                    'Its local repositories are on different machines'
                  )
                : missing > 0 && !canCloneProjectRepositories
                  ? t('chat.projectGroup.missingLocal', '{{count}} not on this machine', {
                      count: missing,
                    })
                  : undefined,
          },
        ];
      }),
    [
      canCloneProjectRepositories,
      mobileSheetRecency.byGroup,
      projectRepositoryCopies,
      selectedMachineId,
      t,
      workspaceProjects,
    ]
  );
  const desktopAgentMachineIds = useMemo(
    () => (scopedMachineId ? [scopedMachineId] : []),
    [scopedMachineId]
  );
  /* Roles offered for the machine this chat will start on. Scoped to that one
     machine because a Role binds its execution site exactly — a Role from
     another machine could only move the chat off the selected one. */
  const composerAgentRoleItems = useMemo(
    () =>
      buildComposerAgentRoleItems({
        roles: workspaceAgentRoles,
        machineId: scopedMachineId,
        agentConfigs: executorConfigs,
        resolveAvailability: resolveAgentRoleAvailability,
      }),
    [executorConfigs, resolveAgentRoleAvailability, scopedMachineId, workspaceAgentRoles]
  );
  const handleAgentRoleSelect = useCallback(
    (roleId: AgentRoleId | null) => {
      // Leaving a Role clears the NAME, not the configuration: the values it
      // seeded are now the user's own, and silently rolling them back would
      // undo choices they never asked to undo.
      if (roleId === null) {
        updateLandingRunConfigDraft({ type: 'clear-role', draftKey: chatLandingDraftKey });
        return;
      }
      const item = composerAgentRoleItems.find((entry) => entry.role.id === roleId);
      // An unavailable Role is listed so its owner can see why it cannot run;
      // it is never something the composer quietly starts a chat with.
      if (!item || item.availability.kind !== 'available') return;
      const { role } = item;
      setPendingRecentRunConfig(null);
      // Selecting a Role binds its execution site without altering the user's remembered ordinaryAgentId.
      setOrdinaryAgent({ agentId: role.agentConfigId, machineId: role.machineId });
      updateLandingRunConfigDraft({
        type: 'select-role',
        draftKey: chatLandingDraftKey,
        roleId: role.id,
        targetKey: `${role.machineId}:${role.agentConfigId}`,
      });
    },
    [chatLandingDraftKey, composerAgentRoleItems, updateLandingRunConfigDraft]
  );

  const [intent, setIntent] = useAtom(firstChatIntentAtom);
  useEffect(() => {
    if (
      !intent ||
      embedding ||
      intent.workspaceId !== workspaceId ||
      !defaultsReady ||
      visibleMachinesLoading
    )
      return;
    setIntent(null);
    if (isMobile) setMobileNewChatOpen(true);
    const targetValid =
      machines.has(intent.machineId) &&
      executorConfigs.some((c) => c.id === intent.agentId && c.machineId === intent.machineId);
    if (!targetValid) {
      setComposerStatus({
        tone: 'info',
        message: t(
          'lodyAgentSetting.keptDraft',
          'Chat opened with its existing selection. Check the agent before sending.'
        ),
      });
      return;
    }
    const existingDefaults = readChatLandingDefaults(workspaceId);
    const hasActiveRole = Boolean(
      activeAgentRole ||
      agentRolePreference ||
      (existingDefaults?.agentRoleId && storedAgentRoleDraft?.kind !== 'cleared')
    );
    const hasConflictingScope = Boolean(
      draftSessionId ||
      (pinnedProjectMachineId && pinnedProjectMachineId !== intent.machineId) ||
      (selectedProjectGroupId &&
        projectGroupPinnedMachineId &&
        projectGroupPinnedMachineId !== intent.machineId) ||
      (contextType === 'local' &&
        selectedLocalProject &&
        selectedLocalProject.machineId !== intent.machineId)
    );
    if (hasActiveRole || hasConflictingScope) {
      writeChatLandingDefaults(workspaceId, {
        ...existingDefaults,
        ordinaryAgentId: intent.agentId,
        ordinaryMachineId: intent.machineId,
      });
      setComposerStatus({
        tone: 'info',
        message: t(
          'lodyAgentSetting.keptDraft',
          'Chat opened with its existing selection. Check the agent before sending.'
        ),
      });
      return;
    }
    const nextSelection = {
      machineId: intent.machineId,
      agentId: intent.agentId,
    };
    clearAutomaticFallback(nextSelection);
    setPendingRecentRunConfig(null);
    updateLandingRunConfigDraft({
      type: 'clear-draft',
      draftKey: chatLandingDraftKey,
      preserveRole: true,
    });
    setSelectedMachineId(intent.machineId);
    setOrdinaryAgent(nextSelection);
    writeChatLandingDefaults(workspaceId, {
      ...existingDefaults,
      contextType,
      agentId: intent.agentId,
      machineId: intent.machineId,
      ordinaryAgentId: intent.agentId,
      ordinaryMachineId: intent.machineId,
      agentRoleId: null,
    });
  }, [
    intent,
    visibleMachinesLoading,
    embedding,
    workspaceId,
    defaultsReady,
    setIntent,
    isMobile,
    activeAgentRole,
    agentRolePreference,
    storedAgentRoleDraft,
    draftSessionId,
    pinnedProjectMachineId,
    selectedProjectGroupId,
    projectGroupPinnedMachineId,
    contextType,
    selectedLocalProject,
    machines,
    executorConfigs,
    t,
    chatLandingDraftKey,
    clearAutomaticFallback,
    updateLandingRunConfigDraft,
  ]);
  /* Creating a Role from the composer opens on the configuration already in
     front of the user — "save what I am about to run" is the whole reason the
     entry point is here rather than only in Settings. */
  const [openRequest, setOpenRequest] = useAtom(chatLandingOpenRequestAtom);
  useEffect(() => {
    if (embedding || openRequest !== chatLandingDraftKey) return;
    setOpenRequest(null);
    if (isMobile) setMobileNewChatOpen(true);
  }, [embedding, openRequest, chatLandingDraftKey, setOpenRequest, isMobile]);
  const [pluginDraft, setPluginDraft] = useAtom(pluginLandingDraftAtom);
  useEffect(() => {
    if (embedding || !pluginDraft || pluginDraft.target.workspaceId !== workspaceId) return;
    const { target, draft } = pluginDraft;
    setPluginDraft(null);
    handleDesktopProjectChange(
      'projectId' in target
        ? {
            kind: 'local',
            machineId: target.machineId as MachineId,
            localProjectId: target.projectId as LocalProjectId,
          }
        : { kind: 'none' }
    );
    setSelectedMachineId(target.machineId as MachineId);
    const provider = executorConfigs.find(
      (c) => c.machineId === target.machineId && c.id === draft.providerId
    );
    if (provider) setSelectedAgent({ agentId: provider.id, machineId: provider.machineId });
    handleAgentRoleSelect((draft.roleId as AgentRoleId) ?? null);
    if (draft.attachments?.length) addFileAttachments(draft.attachments.map(pluginAttachmentFile));
    setPrompt(
      [draft.prompt, ...(draft.skillIds ?? []).map((id) => `$${id}`)].filter(Boolean).join(' ')
    );
  }, [
    embedding,
    pluginDraft,
    addFileAttachments,
    setPluginDraft,
    workspaceId,
    executorConfigs,
    handleDesktopProjectChange,
    handleAgentRoleSelect,
    setPrompt,
  ]);
  const getAgentRoleCreateSeed = useCallback(
    () => ({
      machineId: selectedAgent?.machineId ?? scopedMachineId,
      agentConfigId: selectedAgent?.agentId ?? null,
      modeId: selectedModeId,
      modelId: modelOptions.length > 0 ? selectedModelId : null,
      configOptionValues: sanitizeConfigOptionValues(dispatchConfigOptionValues),
    }),
    [
      dispatchConfigOptionValues,
      modelOptions.length,
      scopedMachineId,
      selectedAgent,
      selectedModeId,
      selectedModelId,
    ]
  );
  const {
    openCreate: handleAgentRoleCreate,
    openEdit: handleAgentRoleEdit,
    dialogProps: agentRoleEditorDialogProps,
  } = useComposerAgentRoleEditor({
    roles: workspaceAgentRoles,
    items: composerAgentRoleItems,
    getCreateSeed: getAgentRoleCreateSeed,
    onSelect: handleAgentRoleSelect,
  });

  /* Restore the last-used Role once, and only once the catalog can answer.
     Until the workspace document has synced, "not in the list" means "not
     loaded yet", so giving up then would silently drop the stored Role. */
  useEffect(() => {
    if (agentRoleRestored || !defaultsReady) return;
    if (storedAgentRoleDraft) {
      if (storedAgentRoleDraft.kind === 'cleared') {
        setAgentRoleRestored(true);
        return;
      }
      const present = composerAgentRoleItems.some(
        (entry) => entry.role.id === storedAgentRoleDraft.roleId
      );
      if (present || agentRolesSynced) {
        setAgentRoleRestored(true);
      }
      return;
    }
    const storedRoleId = readChatLandingDefaults(workspaceId)?.agentRoleId as
      | AgentRoleId
      | undefined;
    if (!storedRoleId) {
      setAgentRoleRestored(true);
      return;
    }
    const item = composerAgentRoleItems.find((entry) => entry.role.id === storedRoleId);
    if (!item) {
      if (agentRolesSynced) {
        const stored = readChatLandingDefaults(workspaceId);
        if (stored?.ordinaryAgentId && stored.ordinaryAgentId !== stored.agentId) {
          const fallback = resolvePreferredChatLandingAgentSelection({
            preferredAgentId: stored.ordinaryAgentId,
            preferredMachineId: stored.ordinaryMachineId ?? stored.machineId ?? null,
            requiredMachineId: pinnedProjectMachineId,
            executorConfigs,
            machines,
          });
          if (fallback) {
            setOrdinaryAgent(fallback);
          }
        }
        setAgentRoleRestored(true);
      }
      return;
    }
    setAgentRoleRestored(true);
    handleAgentRoleSelect(storedRoleId);
  }, [
    agentRoleRestored,
    agentRolesSynced,
    composerAgentRoleItems,
    defaultsReady,
    handleAgentRoleSelect,
    storedAgentRoleDraft,
    workspaceId,
  ]);
  const agentRolePinsPermissionMode = useMemo(
    () =>
      isPermissionModePinnedByRole(activeAgentRole, {
        modeOptions,
        selectedModeId,
        configOptionSelectors,
        configOptionValues,
      }),
    [activeAgentRole, configOptionSelectors, configOptionValues, modeOptions, selectedModeId]
  );

  /* Recent entries are offered only for agents the menu itself can select: one
     recorded on another machine must not silently move the chat off the
     selected one. */
  const recentRunConfigAgentConfigs = useMemo(
    () =>
      scopedMachineId
        ? executorConfigs.filter((config) => config.machineId === scopedMachineId)
        : executorConfigs,
    [executorConfigs, scopedMachineId]
  );
  /* Only Roles the composer could pick right now: a recorded Role entry whose
     Role is gone or unavailable must drop out rather than re-running its values
     without it. */
  const selectableAgentRoles = useMemo(
    () =>
      composerAgentRoleItems
        .filter((item) => item.availability.kind === 'available')
        .map((item) => item.role),
    [composerAgentRoleItems]
  );
  const recentRunConfigItems = useMemo(
    () =>
      buildRecentRunConfigItems({
        records: recentRunConfigRecords,
        agentConfigs: recentRunConfigAgentConfigs,
        agentRoles: selectableAgentRoles,
        currentKey: currentRunConfigKey,
      }),
    [currentRunConfigKey, recentRunConfigAgentConfigs, recentRunConfigRecords, selectableAgentRoles]
  );
  const handleRecentRunConfigSelect = useCallback(
    (id: string) => {
      const record = recentRunConfigRecords.find((entry) => getRecentRunConfigKey(entry) === id);
      if (!record) return;
      // Recorded AS a Role: re-apply the Role, not the values it set. Those
      // values are only half of it — the instruction and the provenance ride
      // with the Role, and re-running "the same knobs" would drop both.
      if (record.agentRoleId) {
        handleAgentRoleSelect(record.agentRoleId as AgentRoleId);
        return;
      }
      const config = recentRunConfigAgentConfigs.find(
        (entry) => entry.id === record.agentId && entry.machineId === record.machineId
      );
      if (!config) return;
      // A recent entry and a Role are two whole configurations; the one just
      // picked owns the selection, so the other stops driving it.
      updateLandingRunConfigDraft({
        type: 'clear-role',
        draftKey: chatLandingDraftKey,
        clearTargetKey: `${config.machineId}:${config.id}`,
      });
      setSelectedAgent({ agentId: config.id, machineId: config.machineId });
      setPendingRecentRunConfig(record);
    },
    [
      chatLandingDraftKey,
      handleAgentRoleSelect,
      recentRunConfigAgentConfigs,
      recentRunConfigRecords,
      setSelectedAgent,
      updateLandingRunConfigDraft,
    ]
  );

  const onlineMachineResources = useAtomValue(onlineMachineResourcesAtom);
  const desktopMachineOptions = useMemo(
    () =>
      buildDesktopMachineOptions({
        reachableMachines,
        cloudMachines,
        cloudMachinesById,
        accessByMachineId,
        onlineMachineResources,
        realOnlineMachineIds,
        wakingCloudMachineIds,
        showProjectSharing,
      }),
    [
      accessByMachineId,
      cloudMachines,
      cloudMachinesById,
      onlineMachineResources,
      reachableMachines,
      realOnlineMachineIds,
      showProjectSharing,
      wakingCloudMachineIds,
    ]
  );
  // An offline selection stays visible and marked rather than reading as unset.
  const desktopSelectedMachineId =
    selectedMachineState === 'offline' ? selectedMachineId : scopedMachineId;
  const desktopSelectedMachineLabel = desktopSelectedMachineId
    ? machines.get(desktopSelectedMachineId)?.name
    : null;
  const desktopSelectedCloudMachine = desktopSelectedMachineId
    ? (cloudMachinesById.get(desktopSelectedMachineId) ?? null)
    : null;
  const desktopLocalProjectOptions = useMemo(
    () =>
      buildUnifiedLocalProjectOptions({
        visibleLocalProjects,
        selectedMachineId: desktopSelectedMachineId,
        latestMessageAtByLocalProject: mobileSheetRecency.byProject,
        projectSharing: showProjectSharing
          ? {
              currentUserId: userId ?? null,
              machineAccessByMachineId: accessByMachineId,
            }
          : undefined,
      }),
    [
      accessByMachineId,
      desktopSelectedMachineId,
      mobileSheetRecency.byProject,
      showProjectSharing,
      userId,
      visibleLocalProjects,
    ]
  );

  const topSelectorNode = (
    <ErrorBoundary
      name="ChatLandingTopSelector"
      variant="inline"
      resetKeys={[workspaceId, selectedRepo, selectedLocalProject, selectedMachineId, contextType]}
      fallbackRender={({ resetErrorBoundary }) => (
        <Button
          type="button"
          variant="ghost"
          size="mini"
          onClick={resetErrorBoundary}
          aria-label={t('chat.retryTargetSelector', 'Retry target selector')}
        >
          <RefreshCw {...stylex.props(composerSurface.glyph12)} aria-hidden="true" />
          {t('common.retry', 'Retry')}
        </Button>
      )}
    >
      {/* Embedded, the scope pills are items of the composer's one property row,
          beside the run config, so each pill shrinks by its own rule. */}
      <div
        {...stylex.props(
          isEmbedded ? landingStyles.topSelectorRowEmbedded : landingStyles.topSelectorRow
        )}
      >
        <DesktopMachineMenu
          value={desktopSelectedMachineId}
          visibleLocalMachineId={visibleLocalMachineId}
          selectedLabel={desktopSelectedMachineLabel}
          offline={selectedMachineState === 'offline'}
          options={desktopMachineOptions}
          onChange={handleMachineChange}
          disabled={isInitialDataLoading}
          onOpenCloudMachineSettings={
            desktopSelectedCloudMachine
              ? (machineId) => openSettings('machines', { machineId })
              : undefined
          }
          onAddMachine={
            machinePairingUnavailableReason === 'e2ee_unsupported' ? undefined : handleAddMachine
          }
        />
        {/* Embedded, the project label is the one that gives way first, but
                never below its icon and a few characters. */}
        <div
          {...stylex.props(isEmbedded ? landingStyles.embeddedPinTarget : landingStyles.footerSlot)}
        >
          <UnifiedProjectSelectorView
            value={desktopProjectSelection}
            onChange={handleDesktopProjectChange}
            localProjects={desktopLocalProjectOptions}
            gitlabRepositories={gitlabProjects}
            gitlabMachineId={gitlabSupported ? scopedMachineId : null}
            latestMessageAtByGitLabRepo={mobileSheetRecency.byGitLabRepo}
            onAddGitLabProject={addGitLabProject}
            projectGroups={desktopProjectGroupOptions}
            repositories={repositories}
            latestMessageAtByRepo={mobileSheetRecency.byRepo}
            onConnectGitRepo={handleConnectGitRepo}
            onAddLocalProject={handleAddLocalProject}
            onCreateProject={handleCreateProject}
            onEditProjectGroup={handleEditProjectGroup}
            onShareLocalProjectWithTeam={
              showProjectSharing ? handleShareLocalProjectWithTeam : undefined
            }
            getShareErrorMessage={getProjectShareErrorMessage}
            renderLimit={UNIFIED_PROJECT_OPTION_RENDER_LIMIT}
          />
        </div>
        {localGitStateRetryNode}
        {branchWorktreePill}
        {pinSectionId ? (
          <PinSectionTarget sectionId={pinSectionId} onClear={onClearPinSection} />
        ) : null}
      </div>
    </ErrorBoundary>
  );

  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const allAgentConfigsForSetup = useAtomValue(getAllAgentConfigAtom);
  const allProviderSetups = useAtomValue(getAllProviderSetupsAtom);
  const composerSetupTargetMachineId = useMemo(() => {
    const candidate =
      scopedMachineId ??
      defaultMcpMachineId ??
      [...reachableMachines.keys()].find(isOwnVisibleMachine) ??
      null;
    return candidate && isOwnVisibleMachine(candidate) ? candidate : null;
  }, [defaultMcpMachineId, isOwnVisibleMachine, reachableMachines, scopedMachineId]);
  const canOfferComposerLodyAgentSetup = useMemo(() => {
    if (!lodyAgentEnabled || !composerSetupTargetMachineId) return false;
    const targetMachine = machines.get(composerSetupTargetMachineId);
    if (!machineSupportsProviderSetupProtocol(targetMachine)) return false;
    const hasPublishedSorbet = allAgentConfigsForSetup.some(
      (cfg) =>
        cfg.machineId === composerSetupTargetMachineId &&
        cfg.cliType === 'builtin' &&
        cfg.agentType === 'sorbet'
    );
    if (hasPublishedSorbet) return false;
    const hasPendingSorbet = allProviderSetups.some(
      (setup) =>
        setup.machineId === composerSetupTargetMachineId &&
        setup.config.cliType === 'builtin' &&
        setup.config.agentType === 'sorbet'
    );
    return !hasPendingSorbet;
  }, [
    allAgentConfigsForSetup,
    allProviderSetups,
    composerSetupTargetMachineId,
    lodyAgentEnabled,
    machines,
  ]);

  const footerRunConfigControls = (
    <>
      <DesktopRunConfigMenu
        agentSelection={selectedAgent}
        allowedMachineIds={desktopAgentMachineIds}
        disabledReason={
          scopedMachineId
            ? undefined
            : selectedMachineState === 'offline'
              ? t('chat.machineSelector.offline', 'Offline')
              : t('chat.machineSelector.selectFirst', 'Select a machine first')
        }
        fallbackAgent={{
          cliType: selectedConfig?.cliType,
          agentType: selectedConfig?.agentType,
        }}
        onAgentConfigChange={setSelectedAgent}
        offerAgentRefresh
        onSetupLodyAgent={
          canOfferComposerLodyAgentSetup && composerSetupTargetMachineId
            ? () => openSettings('lody-agent', { machineId: composerSetupTargetMachineId })
            : undefined
        }
        modelOptions={modelOptions}
        selectedModelId={selectedModelId}
        onModelChange={setSelectedModelName}
        configOptionSelectors={configOptionSelectors}
        configOptionValues={configOptionValues}
        onConfigOptionChange={handleConfigOptionChange}
        recentRunConfigs={recentRunConfigItems}
        onRecentRunConfigSelect={handleRecentRunConfigSelect}
        modeOptions={modeOptions}
        selectedModeId={selectedModeId}
        agentRoles={{
          items: composerAgentRoleItems,
          selectedRoleId: activeAgentRole?.id ?? null,
          onSelect: handleAgentRoleSelect,
          onCreate: handleAgentRoleCreate,
          onEdit: handleAgentRoleEdit,
          machine: scopedMachineId ? (machines.get(scopedMachineId) ?? null) : null,
        }}
        menuSide={isEmbedded ? 'top' : undefined}
      />
      {/* Permission is part of what a Role pins, so behind one it stops being
          a separate control and is stated in the Role's own face instead. It
          stays a button when the Role pins nothing there — an agent with no
          permission control leaves a Role nothing to own, and hiding the knob
          then would take away one the Role never had. */}
      {agentRolePinsPermissionMode ? null : (
        <DesktopPermissionModeButton
          modeOptions={modeOptions}
          selectedModeId={selectedModeId}
          onModeChange={setSelectedModeId}
          configOptionSelectors={configOptionSelectors}
          configOptionValues={configOptionValues}
          onConfigOptionChange={handleConfigOptionChange}
          menuSide={isEmbedded ? 'top' : undefined}
          permissionDefault={permissionDefault}
        />
      )}
    </>
  );
  const footerSelectorNode = (
    <ErrorBoundary
      name="ChatLandingFooterSelector"
      variant="inline"
      resetKeys={[workspaceId, selectedAgent?.agentId]}
      fallback={null}
    >
      {isEmbedded ? (
        <div {...stylex.props(landingStyles.footerSlot)}>
          {footerRunConfigControls}
          <SessionUsagePopover
            onRefreshQuota={refreshQuota}
            rateLimits={selectedRateLimits}
            agentType={selectedConfig?.agentType ?? ''}
            agentConfigId={selectedConfig?.id}
            modelId={selectedModelId}
            modelLabel={selectedModelLabel}
            showCodexResetForecast={showCodexResetForecast}
            showRateLimitWithoutContext
            displayMode="compact"
          />
        </div>
      ) : (
        <DesktopComposerFooterStrip
          enabled={!isMobile && !isEmbedded}
          rowStyle={landingStyles.footerDesktopRow}
          controlsStyle={landingStyles.footerDesktopControls}
          controls={footerRunConfigControls}
          renderUsage={(budget) => (
            <SessionUsagePopover
              onRefreshQuota={refreshQuota}
              rateLimits={selectedRateLimits}
              agentType={selectedConfig?.agentType ?? ''}
              agentConfigId={selectedConfig?.id}
              modelId={selectedModelId}
              modelLabel={selectedModelLabel}
              showCodexResetForecast={showCodexResetForecast}
              showRateLimitWithoutContext
              displayMode="desktop-strip"
              stripLayoutBudget={budget}
            />
          )}
        />
      )}
    </ErrorBoundary>
  );

  const cloudMachinePowerActions = useCloudMachinePowerActions();
  const slashHubCloudMachine = useMemo(
    () =>
      buildSlashHubCloudMachinePower({
        machineId: desktopSelectedMachineId,
        machineName: desktopSelectedMachineLabel,
        cloudMachine: desktopSelectedCloudMachine,
        isRealOnline: desktopSelectedMachineId
          ? realOnlineMachineIds.has(desktopSelectedMachineId)
          : false,
        isWaking: desktopSelectedMachineId
          ? wakingCloudMachineIds.has(desktopSelectedMachineId)
          : false,
        workspaceRole,
        powerActions: cloudMachinePowerActions,
      }),
    [
      cloudMachinePowerActions,
      desktopSelectedCloudMachine,
      desktopSelectedMachineId,
      desktopSelectedMachineLabel,
      realOnlineMachineIds,
      wakingCloudMachineIds,
      workspaceRole,
    ]
  );

  const desktopSlashHubController = useMemo<SlashHubController | undefined>(() => {
    if (isMobile) return undefined;

    const runConfigParts = buildSlashHubRunConfigParts({
      modelOptions,
      selectedModelId,
      onModelChange: setSelectedModelName,
      modeOptions,
      selectedModeId,
      onModeChange: setSelectedModeId,
      configOptionSelectors,
      configOptionValues,
      onConfigOptionChange: handleConfigOptionChange,
      permissionLockedByRole: agentRolePinsPermissionMode,
    });

    const machineOptions: SlashHubMachineOption[] = desktopMachineOptions.map((opt) => {
      const meta = machines.get(opt.value);
      return {
        id: opt.value,
        name: opt.label,
        selected: opt.value === desktopSelectedMachineId,
        online: !opt.disabled,
        isLocal: opt.value === visibleLocalMachineId,
        resources: opt.resources ?? null,
        cloud: opt.cloud ?? null,
        agentQuotaSummaryText: buildMachineAgentQuotaSummaryText({
          machine: meta,
          configs: executorConfigs,
        }),
      };
    });

    const scopedConfigs = desktopAgentMachineIds
      ? executorConfigs.filter((cfg) => desktopAgentMachineIds.includes(cfg.machineId))
      : executorConfigs;
    const agentOptions = buildSlashHubAgentOptions({
      agentConfigs: scopedConfigs,
      agentSelection: selectedAgent,
      machineMetaMap: machines,
      onlineMachineResources,
      selectedModelId,
    });

    const roleItems = buildSlashHubRoleItems({
      surface: 'new-chat',
      roles: workspaceAgentRoles,
      currentMachineId: desktopSelectedMachineId ?? null,
      agentConfigs: executorConfigs,
      machineMetaMap: machines,
      onlineMachineResources,
      resolveAvailability: resolveAgentRoleAvailability,
      t,
    });

    // Project options for Slash Hub (No project + local projects + GitHub + GitLab + groups).
    const projectOptions: SlashHubProjectOption[] = [
      {
        id: 'none',
        label: t('slashHub.project.none', 'No project'),
        kind: 'none',
        selected: desktopProjectSelection.kind === 'none',
      },
      ...desktopLocalProjectOptions.map((local) => ({
        id: `local:${local.machineId}:${local.localProjectId}`,
        label: local.name,
        detail: local.rootPath,
        kind: 'local' as const,
        selected:
          desktopProjectSelection.kind === 'local' &&
          desktopProjectSelection.machineId === local.machineId &&
          desktopProjectSelection.localProjectId === local.localProjectId,
      })),
      ...(repositories ?? []).map((repo) => ({
        id: `github:${repo.fullName}`,
        label: repo.fullName,
        detail: repo.description ?? undefined,
        kind: 'github' as const,
        selected:
          desktopProjectSelection.kind === 'github' &&
          desktopProjectSelection.repoFullName === repo.fullName,
      })),
      ...(desktopSelectedMachineId
        ? (gitlabProjects ?? []).map((repo) => ({
            id: `gitlab:${repo.remoteRepo.baseUrl}|${repo.remoteRepo.repoPath}`,
            label: repo.name,
            detail: repo.remoteRepo.repoPath,
            kind: 'gitlab' as const,
            selected:
              desktopProjectSelection.kind === 'gitlab' &&
              desktopProjectSelection.machineId === desktopSelectedMachineId &&
              desktopProjectSelection.remoteRepo.baseUrl === repo.remoteRepo.baseUrl &&
              desktopProjectSelection.remoteRepo.repoPath === repo.remoteRepo.repoPath,
          }))
        : []),
    ];

    const selectedProjectOption = projectOptions.find((p) => p.selected);
    const currentUsageSummary = selectedConfig
      ? resolveAgentQuotaSummary({
          rateLimits: selectedRateLimits,
          agentType: selectedConfig.agentType,
          agentConfigId: selectedConfig.id,
          modelId: selectedModelId,
        })
      : null;

    const handleSlashRoleSelect = (roleItem: SlashHubRoleItem) => {
      if (!roleItem.selectable) return undefined;
      const { role, machineId } = roleItem;
      const isCrossMachine = Boolean(
        desktopSelectedMachineId && machineId !== desktopSelectedMachineId
      );
      if (isCrossMachine) {
        const hadLocalProject =
          (contextType === 'local' && selectedLocalProject != null) ||
          selectedGitLabRepo != null ||
          selectedProjectGroupId != null;
        machineChangedByUserRef.current = true;
        setSelectedMachineId(machineId);
        if (selectedProjectGroupId) selectProjectGroup(null);
        if (selectedGitLabRepo) clearGitLabSelection();
        if (contextType === 'local' && selectedLocalProject) {
          handleSelectedLocalProjectChange(null);
          setContextType('chat');
        }
        setPendingRecentRunConfig(null);
        setSelectedAgent({ agentId: role.agentConfigId, machineId });
        updateLandingRunConfigDraft({
          type: 'select-role',
          draftKey: chatLandingDraftKey,
          roleId: role.id,
          targetKey: `${machineId}:${role.agentConfigId}`,
        });
        return {
          clearedLocalProject: hadLocalProject,
          machineName: roleItem.machineName,
        };
      }
      handleAgentRoleSelect(role.id);
      return undefined;
    };

    const captureUndoSnapshot = () => {
      const prevMachineId = selectedMachineId;
      const prevContextType = contextType;
      const prevLocalProject = selectedLocalProject;
      const prevProjectGroupId = selectedProjectGroupId;
      const prevGitLabSelection = gitLabSelection;
      const prevRepo = selectedRepo;
      const prevBranch = selectedBranch;
      const prevLocalBranch = selectedLocalBranch;
      const prevAgent = selectedAgent;
      const prevModelId = selectedModelId;
      const prevModeId = selectedModeId;
      const prevConfigValues = { ...configOptionValues };
      const prevRoleId = activeAgentRole?.id ?? null;
      const prevMcpIds = mcpSelection.menu ? [...mcpSelection.menu.selectedIds] : null;

      return () => {
        if (prevMachineId) setSelectedMachineId(prevMachineId);
        setContextType(prevContextType);
        handleSelectedLocalProjectChange(prevLocalProject);
        selectProjectGroup(prevProjectGroupId);
        setGitLabSelection(prevGitLabSelection);
        setSelectedRepo(prevRepo);
        setSelectedBranch(prevBranch);
        if (prevLocalBranch) handleSelectedLocalBranchChange(prevLocalBranch);
        setSelectedAgent(prevAgent);
        if (prevRoleId) {
          updateLandingRunConfigDraft({
            type: 'select-role',
            draftKey: chatLandingDraftKey,
            roleId: prevRoleId,
            targetKey: prevAgent ? `${prevAgent.machineId}:${prevAgent.agentId}` : '',
          });
        } else {
          updateLandingRunConfigDraft({ type: 'clear-role', draftKey: chatLandingDraftKey });
          if (prevModelId) setSelectedModelName(prevModelId);
          if (prevModeId) setSelectedModeId(prevModeId);
          for (const [cfgId, cfgVal] of Object.entries(prevConfigValues)) {
            handleConfigOptionChange(cfgId, cfgVal);
          }
        }
        if (prevMcpIds) {
          mcpSelection.menu?.onSelectedIdsChange(prevMcpIds);
        }
      };
    };

    return {
      surface: 'new-chat',
      currentMachineId: desktopSelectedMachineId ?? null,
      currentMachineName: desktopSelectedMachineLabel ?? null,
      currentMachineResources: desktopSelectedMachineId
        ? (onlineMachineResources.get(desktopSelectedMachineId) ?? null)
        : null,
      cloudMachine: slashHubCloudMachine,
      machines: {
        options: machineOptions,
        onSelect: handleMachineChange,
      },
      project: {
        currentLabel:
          selectedProjectOption && selectedProjectOption.kind !== 'none'
            ? selectedProjectOption.label
            : null,
        currentBranchLabel: currentBranch ?? null,
        options: projectOptions,
        onSelect: (optionId) => {
          if (optionId === 'none') {
            handleDesktopProjectChange({ kind: 'none' });
          } else if (optionId.startsWith('local:')) {
            const [, machineId, ...rest] = optionId.split(':');
            const localProjectId = rest.join(':') as LocalProjectId;
            if (machineId && localProjectId) {
              handleDesktopProjectChange({
                kind: 'local',
                machineId: machineId as MachineId,
                localProjectId,
              });
            }
          } else if (optionId.startsWith('github:')) {
            handleDesktopProjectChange({
              kind: 'github',
              repoFullName: optionId.slice('github:'.length),
            });
          } else if (optionId.startsWith('gitlab:') && desktopSelectedMachineId) {
            const rest = optionId.slice('gitlab:'.length);
            const sepIdx = rest.indexOf('|');
            if (sepIdx !== -1) {
              const baseUrl = rest.slice(0, sepIdx);
              const repoPath = rest.slice(sepIdx + 1);
              const matched = (gitlabProjects ?? []).find(
                (repo) =>
                  repo.remoteRepo.baseUrl === baseUrl && repo.remoteRepo.repoPath === repoPath
              );
              if (matched) {
                handleDesktopProjectChange({
                  kind: 'gitlab',
                  machineId: desktopSelectedMachineId,
                  remoteRepo: matched.remoteRepo,
                  defaultBranch: matched.defaultBranch ?? undefined,
                });
              }
            }
          }
        },
      },
      branch:
        branchOptions.length > 0
          ? {
              currentLabel: currentBranch ?? null,
              options: branchOptions.map((opt) => ({
                name: opt.value,
                selected: opt.value === currentBranch,
                detail: opt.label !== opt.value ? opt.label : undefined,
              })),
              onSelect: (branchName) => setCurrentBranch(branchName),
            }
          : undefined,
      agent: {
        currentConfig: selectedConfig ?? null,
        options: agentOptions,
        onSelect: setSelectedAgent,
      },
      ...runConfigParts,
      usage: {
        summary: currentUsageSummary,
        onRefresh: refreshQuota,
      },
      roles: {
        activeRoleId: activeAgentRole?.id ?? null,
        activeRoleName: activeAgentRole?.name ?? null,
        items: roleItems,
        onSelectRole: handleSlashRoleSelect,
      },
      mcp: mcpSelection.menu,
      onAttach:
        submitting || (!canAddMoreImages && !canAddMoreFiles)
          ? undefined
          : handleOpenAttachmentPicker,
      captureUndoSnapshot,
    };
  }, [
    activeAgentRole?.id,
    activeAgentRole?.name,
    agentRolePinsPermissionMode,
    branchOptions,
    canAddMoreFiles,
    canAddMoreImages,
    chatLandingDraftKey,
    clearGitLabSelection,
    configOptionSelectors,
    configOptionValues,
    contextType,
    currentBranch,
    desktopAgentMachineIds,
    desktopLocalProjectOptions,
    desktopMachineOptions,
    desktopProjectSelection,
    desktopSelectedMachineId,
    desktopSelectedMachineLabel,
    executorConfigs,
    gitLabSelection,
    gitlabProjects,
    handleAgentRoleSelect,
    handleConfigOptionChange,
    handleDesktopProjectChange,
    handleMachineChange,
    handleOpenAttachmentPicker,
    handleSelectedLocalBranchChange,
    handleSelectedLocalProjectChange,
    isMobile,
    machines,
    mcpSelection.menu,
    modeOptions,
    modelOptions,
    onlineMachineResources,
    refreshQuota,
    repositories,
    resolveAgentRoleAvailability,
    selectProjectGroup,
    selectedAgent,
    selectedBranch,
    selectedConfig,
    selectedGitLabRepo,
    selectedLocalBranch,
    selectedLocalProject,
    selectedMachineId,
    selectedModeId,
    selectedModelId,
    selectedProjectGroupId,
    selectedRateLimits,
    selectedRepo,
    setCurrentBranch,
    setSelectedAgent,
    setSelectedModeId,
    setSelectedModelName,
    slashHubCloudMachine,
    submitting,
    t,
    updateLandingRunConfigDraft,
    visibleLocalMachineId,
    workspaceAgentRoles,
  ]);

  const bottomBarNode = null;

  /* Mobile target options retain the same machine and project scoping as desktop. */
  const mobileSheetOnlineMachines = useOnlineMachines();
  const mobileProjectSelectedMachineId =
    selectedMachineId && (isSelectedMachineValid || selectedMachineState === 'offline')
      ? selectedMachineId
      : (selectedLocalProject?.machineId ?? null);
  const mobileSheetSelectedMachineLabel = mobileProjectSelectedMachineId
    ? (machines.get(mobileProjectSelectedMachineId)?.name ?? null)
    : null;
  const mobileSheetSelectedCloudMachine = mobileProjectSelectedMachineId
    ? (cloudMachinesById.get(mobileProjectSelectedMachineId) ?? null)
    : null;
  // Warm the SessionDetail chunk as soon as the landing mounts so submitting
  // the first prompt does not hit a blank Suspense boundary.
  useEffect(() => {
    void preloadSessionDetail().catch(() => {});
  }, []);

  const mobileProjectMachines = useMemo(() => {
    if (!viewportIsMobile) return [];
    const onlineIds = new Set(mobileSheetOnlineMachines.map((machine) => machine.id));
    const localMachineIds = new Set(
      [...visibleLocalProjectMap.values()].map((entry) => entry.machineId)
    );
    return buildMobileProjectMachines({
      machines,
      onlineMachineIds: onlineIds,
      localProjectMachineIds: localMachineIds,
      cloudMachines,
      cloudMachinesById,
      realOnlineMachineIds,
      wakingCloudMachineIds,
      onlineMachineResources,
      selectedMachineId: mobileProjectSelectedMachineId,
      activeRoleMachineId: activeAgentRole?.machineId ?? null,
      t,
    });
  }, [
    activeAgentRole?.machineId,
    cloudMachines,
    cloudMachinesById,
    machines,
    mobileProjectSelectedMachineId,
    mobileSheetOnlineMachines,
    onlineMachineResources,
    realOnlineMachineIds,
    t,
    viewportIsMobile,
    visibleLocalProjectMap,
    wakingCloudMachineIds,
  ]);
  const mobileProjectFolders = useMemo(
    () =>
      viewportIsMobile
        ? [...visibleLocalProjectMap.values()].map((entry) => ({
            machineId: entry.machineId,
            localProjectId: entry.project.id,
            name: entry.project.name,
            rootPath: entry.project.rootPath,
            lastUsedAt: mobileSheetRecency.byProject.get(entry.key) ?? entry.project.lastOpenedAtMs,
          }))
        : [],
    [mobileSheetRecency.byProject, viewportIsMobile, visibleLocalProjectMap]
  );
  const mobileProjectRepos = useMemo(
    () =>
      viewportIsMobile
        ? [...(repositories ?? [])].map((repository) => ({
            fullName: repository.fullName,
            description: repository.description ?? undefined,
            lastUsedAt: mobileSheetRecency.byRepo.get(repository.fullName),
          }))
        : [],
    [mobileSheetRecency.byRepo, repositories, viewportIsMobile]
  );
  const mobileProjectGroups = useMemo(
    () =>
      viewportIsMobile
        ? desktopProjectGroupOptions.map((group) => ({
            projectId: group.projectId,
            name: group.name,
            memberCount: group.memberCount,
            availability: group.availability,
            disabledReason: group.disabledReason,
            lastUsedAt: group.lastUsedAt,
          }))
        : [],
    [desktopProjectGroupOptions, viewportIsMobile]
  );

  useLayoutEffect(() => {
    if (!restoreMobileProject || !mobileNewChatOpen || submitting || !workspaceId || !defaultsReady)
      return;
    if (visibleLocalProjectsLoading || visibleMachinesLoading || !docMetaCacheReady) return;
    const remembered = readChatLandingDefaults(workspaceId)?.lastUsedProject;
    if (
      (!remembered || remembered.kind === 'github') &&
      !repositoriesReady &&
      repositories === undefined
    )
      return;
    const options = getMobileProjectOptions({
      folders: mobileProjectFolders,
      repositories: mobileProjectRepos,
      groups: mobileProjectGroups,
      gitlabRepositories: gitlabSupported ? gitlabProjects : [],
      gitlabMachineId:
        gitlabSupported && scopedMachineId === mobileProjectSelectedMachineId
          ? scopedMachineId
          : null,
      latestMessageAtByGitLabRepo: mobileSheetRecency.byGitLabRepo,
      machineId:
        remembered?.kind === 'local'
          ? (remembered.machineId as MachineId)
          : mobileProjectSelectedMachineId,
      query: '',
    });
    setRestoreMobileProject(false);
    const selection = resolveMobileNewChatDefaultProject(remembered, options);
    if (
      (selection.kind === 'local' || selection.kind === 'gitlab') &&
      selection.machineId !== mobileProjectSelectedMachineId
    ) {
      if (activeAgentRole) handleAgentRoleSelect(null);
      handleMachineChange(selection.machineId);
    }
    handleDesktopProjectChange(selection);
  }, [
    restoreMobileProject,
    mobileNewChatOpen,
    submitting,
    workspaceId,
    defaultsReady,
    visibleLocalProjectsLoading,
    visibleMachinesLoading,
    docMetaCacheReady,
    repositoriesReady,
    repositories,
    mobileProjectFolders,
    mobileProjectRepos,
    mobileProjectGroups,
    gitlabSupported,
    scopedMachineId,
    gitlabProjects,
    mobileSheetRecency.byGitLabRepo,
    mobileProjectSelectedMachineId,
    handleDesktopProjectChange,
    activeAgentRole,
    handleAgentRoleSelect,
    handleMachineChange,
  ]);

  const mobileSheetSelectedProjectName = useMemo(() => {
    if (desktopProjectSelection.kind === 'group') {
      return (
        desktopProjectGroupOptions.find(
          (group) => group.projectId === desktopProjectSelection.projectId
        )?.name ?? null
      );
    }
    if (desktopProjectSelection.kind === 'local') {
      const key = buildLocalProjectKey(
        desktopProjectSelection.machineId,
        desktopProjectSelection.localProjectId
      );
      return (
        desktopLocalProjectOptions.find((project) => project.key === key)?.name ??
        visibleLocalProjectMap.get(key)?.project.name ??
        null
      );
    }
    return null;
  }, [
    desktopLocalProjectOptions,
    desktopProjectGroupOptions,
    desktopProjectSelection,
    visibleLocalProjectMap,
  ]);
  const mobileSheetTargetLabel =
    desktopProjectSelection.kind === 'group'
      ? (mobileSheetSelectedProjectName ??
        String(t('chat.validation.missingProject', 'Select a project')))
      : desktopProjectSelection.kind === 'gitlab'
        ? desktopProjectSelection.remoteRepo.repoPath
        : resolveMobileNewChatTargetLabel({
            contextType,
            repoFullName: selectedRepo,
            projectName: mobileSheetSelectedProjectName,
            labels: {
              noProject: String(t('chat.mobileNewChat.noProject', 'No project selected')),
              project: String(t('chat.validation.missingProject', 'Select a project')),
              repository: String(t('chat.repoPlaceholder', 'Repository')),
            },
          });
  /* ── Branch ── */
  const mobileSheetBranchOptions = useMemo<MobileNativeSelectOption<string>[]>(
    () =>
      effectiveBranchOptions.map((opt) => ({
        value: opt.value,
        label: opt.label,
      })),
    [effectiveBranchOptions]
  );
  const mobileSheetFooterSelectorNode = (
    <ErrorBoundary
      name="MobileSheetFooterSelector"
      variant="inline"
      resetKeys={[workspaceId, selectedAgent?.agentId]}
      fallback={null}
    >
      <MobileFooterRail>
        <MobileSessionRunConfig
          disabled={submitting}
          agentSelection={selectedAgent}
          allowedMachineIds={scopedMachineId ? [scopedMachineId] : []}
          agentLockMode="unlocked"
          onAgentConfigChange={setSelectedAgent}
          offerAgentRefresh
          modelOptions={modelOptions}
          selectedModelId={selectedModelId}
          onModelChange={setSelectedModelName}
          modeOptions={modeOptions}
          selectedModeId={selectedModeId}
          onModeChange={setSelectedModeId}
          configOptionSelectors={configOptionSelectors}
          configOptionValues={configOptionValues}
          onConfigOptionChange={handleConfigOptionChange}
          fallbackAgent={{
            cliType: selectedConfig?.cliType,
            agentType: selectedConfig?.agentType,
          }}
          agentRoles={{
            items: composerAgentRoleItems,
            selectedRoleId: activeAgentRole?.id ?? null,
            onSelect: handleAgentRoleSelect,
            onCreate: handleAgentRoleCreate,
          }}
        />
        <SessionUsagePopover
          onRefreshQuota={refreshQuota}
          rateLimits={selectedRateLimits}
          agentType={selectedConfig?.agentType ?? ''}
          agentConfigId={selectedConfig?.id}
          modelId={selectedModelId}
          modelLabel={selectedModelLabel}
          showCodexResetForecast={showCodexResetForecast}
          showRateLimitWithoutContext
          xstyle={landingStyles.usageTrigger}
        />
      </MobileFooterRail>
    </ErrorBoundary>
  );

  const hasNoAgentConfig = executorConfigs.length === 0;
  const hintType: ChatLandingHintType = getChatLandingHintType({
    hasNoMachine,
    hasNoAgentConfig,
    isInitialDataLoading,
  });

  // Web/mobile users without any machine need the desktop client; send them to
  // the download page (localized) in their browser / external shell.
  const handleDownloadClient = () => {
    void openExternalUrl(getDownloadPageUrl(i18n.resolvedLanguage ?? i18n.language));
  };

  // Electron users already bundle the daemon; if it has not come up they can
  // report the problem to us straight from the hint.
  const handleReportBug = () => {
    setBugReportDialogOpen(true);
  };

  const handleGoToAgentSettings = () => {
    const ownMachineId = [...reachableMachines.keys()].find(isOwnVisibleMachine);
    openSettings('agents', { machineId: defaultMcpMachineId ?? ownMachineId });
  };

  const handleSetupLodyAgent = () => {
    const ownMachineId = [...reachableMachines.keys()].find(isOwnVisibleMachine);
    openSettings('lody-agent', { machineId: defaultMcpMachineId ?? ownMachineId });
  };

  const linkedSelectedRepo = useMemo(
    () => resolveLinkedWorkspaceGitHubRepo(selectedRepo, freshRepositories),
    [freshRepositories, selectedRepo]
  );
  const isSelectedRepoPublic = linkedSelectedRepo?.isPublic;
  const selectedLocalProjectGithubRepoFullName = useMemo(() => {
    if (contextType !== 'local') return undefined;
    return (
      resolveLocalProjectGithubRepoFullName(activeLocalGitState, selectedLocalProjectMeta) ??
      undefined
    );
  }, [activeLocalGitState, contextType, selectedLocalProjectMeta]);
  const linkedLocalProjectRepo = useMemo(
    () =>
      resolveLinkedWorkspaceGitHubRepo(selectedLocalProjectGithubRepoFullName, freshRepositories),
    [freshRepositories, selectedLocalProjectGithubRepoFullName]
  );

  const mentionSource = useMemo(() => {
    if (contextType === 'chat') return undefined;
    if (contextType === 'local' && selectedLocalProject && workspaceId) {
      return {
        kind: 'local' as const,
        machineId: selectedLocalProject.machineId,
        workspaceId,
        localProjectId: selectedLocalProject.localProjectId,
        githubRepoFullName: linkedLocalProjectRepo?.fullName,
        isPublic: linkedLocalProjectRepo?.isPublic,
      };
    }
    return {
      kind: 'github' as const,
      repoFullName: selectedRepo,
      isPublic: isSelectedRepoPublic,
      issuePrEnabled: !repositoriesReady || Boolean(linkedSelectedRepo),
    };
  }, [
    contextType,
    isSelectedRepoPublic,
    linkedLocalProjectRepo,
    linkedSelectedRepo,
    repositoriesReady,
    selectedLocalProject,
    selectedRepo,
    workspaceId,
  ]);
  const { expand: expandSkillMentionsForPrompt } = useMentionPromptExpansion({
    source: mentionSource,
    skillAgent,
    botMentionScope: 'direct',
  });
  const promptPlaceholder = t(
    getChatComposerPromptPlaceholderKey({ mentionSource, availableCommands, skillAgent })
  );
  const issuePrRepoFullName =
    contextType === 'local'
      ? linkedLocalProjectRepo?.fullName
      : repositoriesReady
        ? linkedSelectedRepo?.fullName
        : selectedRepo;
  const issuePrRepoIsPublic =
    contextType === 'local'
      ? linkedLocalProjectRepo?.isPublic
      : contextType === 'github'
        ? isSelectedRepoPublic
        : undefined;

  const { knownItems: knownIssuePrItems } = useKnownIssuePrItems(
    issuePrRepoFullName,
    issuePrRepoIsPublic
  );

  const hasSendableContent = prompt.trim().length > 0 || hasUploadedImages || hasUploadedFiles;
  const submitDisabled =
    reservingPrivate ||
    (selectedProjectGroupId !== null &&
      (projectGroupLaunchTarget?.kind !== 'ready' || projectGroupLacksLocalCopies)) ||
    getChatLandingSubmitDisabled({
      submitting,
      hasBlockingImages,
      hasBlockingFiles,
      hasSendableContent,
      contextType,
      workdirMode: selectedWorkdirMode,
      hasSelectedLocalProject: Boolean(selectedLocalProject),
      isRuntimeInitializing: runtimeInitializing,
      isLoadingLocalGitState: loadingLocalGitState && !selectedLocalBranch,
      hasLocalGitStateError: Boolean(localGitStateError) && !selectedLocalBranch,
      mcpDefaultsPending: !mcpSelection.ready && !mcpSelection.defaultsFailed,
    });
  const selectedMachineHasVisibleLocalProject = useMemo(
    () =>
      selectedMachineId ? getFirstVisibleLocalProjectForMachine(selectedMachineId) !== null : false,
    [selectedMachineId, getFirstVisibleLocalProjectForMachine]
  );
  const selectedMachineProjectStatus = getChatLandingSelectedMachineProjectStatus({
    contextType,
    selectedMachineId,
    hasSelectedLocalProject: Boolean(selectedLocalProject),
    hasAnyVisibleLocalProject: visibleLocalProjectMap.size > 0,
    selectedMachineHasVisibleLocalProject,
    isVisibleLocalProjectsLoading: visibleLocalProjectsLoading,
    isDocMetaCacheReady: docMetaCacheReady,
  });
  const selectedMachineProjectStatusMessage =
    selectedMachineProjectStatus === null
      ? null
      : t(
          getEmptyLocalProjectsMessageKey(
            selectedMachineProjectStatus === 'no-projects-on-selected-machine'
          )
        );
  const scopedMachineMeta = selectedMachineId ? machines.get(selectedMachineId) : undefined;
  const projectGroupStatusMessage: string | null = !selectedProjectGroupId
    ? null
    : !selectedProjectGroup
      ? t('chat.projectGroup.missing', 'This project group no longer exists')
      : projectGroupLaunchTarget?.kind === 'machines_conflict'
        ? t(
            'chat.projectGroup.machinesConflictStatus',
            'This group has local repositories on different machines, so they cannot share one conversation.'
          )
        : projectGroupLacksLocalCopies
          ? t(
              'chat.projectGroup.missingLocalStatus',
              'This machine has no copy of {{count}} of this group’s repositories. Add them as local projects here, or start on another machine.',
              { count: projectGroupMissingMemberIds.size }
            )
          : projectGroupLaunchTarget?.kind === 'ready' &&
              projectGroupLaunchTarget.members.length > 1 &&
              scopedMachineMeta &&
              !machineSupportsMultiRepoProject(scopedMachineMeta)
            ? t(
                'chat.projectGroup.unsupportedMachine',
                'Update Lody on this machine to start project group conversations.'
              )
            : projectGroupUsesRepositoryMembers &&
                scopedMachineMeta &&
                !machineSupportsProjectRepositoryMembers(scopedMachineMeta)
              ? t(
                  'chat.projectGroup.unsupportedRepositoryMembers',
                  'Update Lody on this machine to use its copies of these repositories.'
                )
              : null;
  const selectedCloudMachine = selectedMachineId
    ? cloudMachinesById.get(selectedMachineId)
    : undefined;
  const selectedCloudDisplayState =
    selectedMachineId && selectedCloudMachine
      ? resolveCloudMachineDisplayState({
          cloudMachine: selectedCloudMachine,
          isRealOnline: realOnlineMachineIds.has(selectedMachineId),
          isWaking: wakingCloudMachineIds.has(selectedMachineId),
        })
      : null;
  const visibleComposerStatus = projectGroupStatusMessage
    ? { message: projectGroupStatusMessage, tone: 'warning' as const }
    : (getChatLandingVisibleComposerStatus({
        contextType,
        composerStatus,
        localGitStateError,
        selectedMachineProjectStatus: selectedMachineProjectStatusMessage
          ? { message: selectedMachineProjectStatusMessage, tone: 'warning' }
          : null,
      }) ??
      (selectedCloudDisplayState === 'waking'
        ? {
            message: t('cloudMachines.wakingIndicator', 'Waking cloud machine…'),
            tone: 'info' as const,
          }
        : selectedCloudDisplayState === 'updating_spec'
          ? {
              message: t(
                'cloudMachines.updatingSpecIndicator',
                'Updating cloud machine compute size…'
              ),
              tone: 'info' as const,
            }
          : selectedCloudDisplayState === 'asleep' || selectedCloudDisplayState === 'stopping'
            ? {
                message: t(
                  'cloudMachines.sleepingHint',
                  'Cloud machine sleeping · sends will auto-wake it'
                ),
                tone: 'info' as const,
              }
            : null));

  // Rotate the landing heading once per (UTC) day: stable within a day, no
  // flicker across re-renders, no Math.random().
  const headings = [t('chat.heading'), t('chat.heading2')];
  const title = headings[Math.floor(getServerNow() / 86_400_000) % headings.length];
  const mobileHomeMachines = useMemo<MobileHomeMachine[]>(() => {
    if (!isMobile) return [];
    return Array.from(machines.entries())
      .map(([machineId, machine]) => ({
        id: machineId,
        name: machine.name,
        isOnline: onlineMachineIds.has(machineId),
        isPrivate: showProjectSharing && accessByMachineId.get(machineId)?.sharedWithTeam === false,
      }))
      .sort((left, right) => {
        if (left.isOnline !== right.isOnline) {
          return left.isOnline ? -1 : 1;
        }
        return left.name.localeCompare(right.name);
      });
  }, [accessByMachineId, isMobile, onlineMachineIds, machines, showProjectSharing]);
  /* The mobile-home machine pill bar was dropped — rows now group by
     machine via sticky section headings, so we just hand the full list
     of online / known machines straight through. No filter state, no
     `全部` chip. */
  const mobileHomeWorkspace = useMemo(
    () => ({
      id: activeOrganization?.id ?? workspaceId ?? workspaceSlug,
      name: activeOrganization?.name ?? workspaceSlug,
      avatarUrl: resolveWorkspaceIdentityLogo(activeOrganization?.logo, multiWorkspaceAvailable),
    }),
    [
      activeOrganization?.id,
      activeOrganization?.logo,
      activeOrganization?.name,
      multiWorkspaceAvailable,
      workspaceId,
      workspaceSlug,
    ]
  );
  const mobileHomeWorkspaceOptions = useMemo(
    () =>
      (organizations ?? []).map((organization) => ({
        id: organization.id,
        name: organization.name,
        avatarUrl: resolveWorkspaceIdentityLogo(organization.logo, multiWorkspaceAvailable),
        isActive: organization.id === activeOrganization?.id,
        encrypted: isListedEncryptedWorkspace(organization),
      })),
    [activeOrganization?.id, multiWorkspaceAvailable, organizations]
  );
  const localProjectSessionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!isMobile) return counts;
    for (const session of visibleSessions) {
      const key = getSessionLocalProjectKey(session);
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [isMobile, visibleSessions]);
  /* Per-local-project aggregates that drive the trailing slot on the
     mobile home row: the freshest message timestamp across the project's
     sessions (semantic age label) and the count of sessions with
     unread messages (badge). */
  const mobileChildSessionsByParent = useMemo(
    () => (isMobile ? buildChildSessionsByParent(visibleAllActiveSessions) : new Map()),
    [isMobile, visibleAllActiveSessions]
  );
  /** Only standalone conversations roll up unread output from their tabs. */
  const mobileConversationHasUnread = useCallback(
    (session: (typeof visibleSessions)[number]) =>
      !isAttachedConversation(session) &&
      (sessionHasUnreadMessages(session) ||
        (mobileChildSessionsByParent.get(session.id) ?? []).some(
          (child: (typeof visibleAllActiveSessions)[number]) => sessionHasUnreadMessages(child)
        )),
    [mobileChildSessionsByParent]
  );
  const localProjectActivity = useMemo(() => {
    const latest = new Map<string, number>();
    const unread = new Map<string, number>();
    if (!isMobile) return { latest, unread };
    for (const session of visibleSessions) {
      const key = getSessionLocalProjectKey(session);
      if (!key) continue;
      if (typeof session.lastMessageAt === 'number' && Number.isFinite(session.lastMessageAt)) {
        const prev = latest.get(key) ?? 0;
        if (session.lastMessageAt > prev) latest.set(key, session.lastMessageAt);
        const isUnread = mobileConversationHasUnread(session);
        if (isUnread) unread.set(key, (unread.get(key) ?? 0) + 1);
      }
    }
    return { latest, unread };
  }, [isMobile, mobileConversationHasUnread, visibleSessions]);
  const mobileHomeLocalProjects = useMemo<MobileHomeLocalProject[]>(() => {
    if (!isMobile) return [];
    const availableProjects = Array.from(visibleLocalProjectMap.values()).map((entry) => {
      const latestMessageAt = localProjectActivity.latest.get(entry.key) ?? null;
      return { entry, latestMessageAt, removalState: null };
    });
    const pendingProjects = Array.from(pendingLocalProjectRemovals.values()).flatMap((pending) => {
      const machine = machines.get(pending.machineId);
      if (!machine) return [];
      return [
        {
          entry: {
            key: pending.key,
            machineId: pending.machineId,
            machine,
            project: pending.project,
            isMachineRegistered: true,
          },
          latestMessageAt: localProjectActivity.latest.get(pending.key) ?? null,
          removalState: onlineMachineIds.has(pending.machineId)
            ? ('removing' as const)
            : ('waiting_for_device' as const),
        },
      ];
    });
    const projectsByKey = new Map(
      [...availableProjects, ...pendingProjects].map((project) => [project.entry.key, project])
    );
    return Array.from(projectsByKey.values())
      .sort((left, right) =>
        compareChatLandingLocalProjectByRecency(
          left.entry,
          right.entry,
          localProjectActivity.latest
        )
      )
      .map(({ entry, latestMessageAt, removalState }) => ({
        id: entry.key,
        machineId: entry.machineId,
        name: entry.project.name,
        path: entry.project.rootPath,
        conversationCount: localProjectSessionCounts.get(entry.key) ?? 0,
        latestMessageAt,
        unreadCount: localProjectActivity.unread.get(entry.key) ?? 0,
        removalState,
        isPrivate:
          showProjectSharing &&
          (accessByMachineId.get(entry.machineId)?.sharedWithTeam !== true ||
            visibleLocalProjectAccess.get(entry.key)?.sharedWithTeam !== true),
      }));
  }, [
    accessByMachineId,
    isMobile,
    localProjectActivity,
    localProjectSessionCounts,
    machines,
    onlineMachineIds,
    pendingLocalProjectRemovals,
    showProjectSharing,
    visibleLocalProjectAccess,
    visibleLocalProjectMap,
  ]);
  const githubRepositorySessionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    if (!isMobile) return counts;
    for (const session of visibleSessions) {
      const repoFullName = getSessionGitHubRepoFullName(session);
      if (!repoFullName) continue;
      counts.set(repoFullName, (counts.get(repoFullName) ?? 0) + 1);
    }
    return counts;
  }, [isMobile, visibleSessions]);
  const githubRepositoryLatestMessageAt = mobileSheetRecency.byRepo;
  /* Unread-session count per repository drives the row's trailing badge. */
  const githubRepositoryUnreadCount = useMemo(() => {
    const unread = new Map<string, number>();
    if (!isMobile) return unread;
    for (const session of visibleSessions) {
      const repoFullName = getSessionGitHubRepoFullName(session);
      if (!repoFullName) continue;
      if (!mobileConversationHasUnread(session)) continue;
      unread.set(repoFullName, (unread.get(repoFullName) ?? 0) + 1);
    }
    return unread;
  }, [isMobile, mobileConversationHasUnread, visibleSessions]);
  const mobileHomeGitHubRepositories = useMemo<MobileHomeGitHubRepository[]>(() => {
    if (!isMobile) return [];
    /* Flat list sorted newest-first by latest message; repos with no
       chats fall to the end, alphabetical by `owner/name`. Owner
       avatars come from `getGitHubOwnerAvatarUrl` (CORS-fetchable so
       they can be blob-cached for offline). */
    const rows: MobileHomeGitHubRepository[] = [];
    for (const repository of repositories ?? []) {
      const ownerHandle = getGitHubOwnerHandle(repository.fullName);
      const repoDescription =
        'description' in repository && typeof repository.description === 'string'
          ? repository.description
          : null;
      rows.push({
        id: repository.fullName,
        name: getGitHubRepoName(
          repository.fullName,
          'name' in repository && typeof repository.name === 'string' ? repository.name : undefined
        ),
        fullName: repository.fullName,
        ownerHandle,
        ownerAvatarUrl: getGitHubOwnerAvatarUrl(ownerHandle),
        description: repoDescription,
        conversationCount: githubRepositorySessionCounts.get(repository.fullName) ?? 0,
        latestMessageAt: githubRepositoryLatestMessageAt.get(repository.fullName) ?? null,
        unreadCount: githubRepositoryUnreadCount.get(repository.fullName) ?? 0,
      });
    }
    rows.sort((left, right) =>
      compareChatLandingRepositoryByRecency(left, right, githubRepositoryLatestMessageAt)
    );
    return rows;
  }, [
    githubRepositoryLatestMessageAt,
    githubRepositorySessionCounts,
    githubRepositoryUnreadCount,
    isMobile,
    repositories,
  ]);

  const mobileHomeRecentLocalProjects = useMemo<MobileHomeRecentLocalProject[]>(() => {
    if (!isMobile) return [];
    return Array.from(visibleLocalProjectMap.values())
      .filter((entry) => mobileSheetRecency.byProject.has(entry.key))
      .sort((left, right) =>
        compareChatLandingLocalProjectByRecency(left, right, mobileSheetRecency.byProject)
      )
      .slice(0, 5)
      .map((entry) => ({
        id: entry.key,
        name: entry.project.name,
        path: entry.project.rootPath,
        machineName: machines.get(entry.machineId)?.name,
        latestActivityAt: mobileSheetRecency.byProject.get(entry.key) ?? null,
      }));
  }, [isMobile, machines, mobileSheetRecency, visibleLocalProjectMap]);

  /* "最近常用" strip for the GitHub tab — up to 5 repos with the
     freshest chat activity. Sources from the same flat list the tab
     itself renders, so the recents stay consistent with the main
     list's sort. */
  const mobileHomeRecentGitHubRepos = useMemo<MobileHomeRecentRepo[]>(() => {
    return mobileHomeGitHubRepositories
      .filter((repo) => repo.latestMessageAt != null)
      .slice(0, 5)
      .map((repo) => ({
        id: repo.id,
        name: repo.name,
        fullName: repo.fullName,
        ownerHandle: repo.ownerHandle,
        avatarUrl: repo.ownerAvatarUrl ?? null,
        latestActivityAt: repo.latestMessageAt ?? null,
      }));
  }, [mobileHomeGitHubRepositories]);

  /* Chats grouped per machine via sticky section headings on the home
     screen. The Chat tab surfaces ONLY chat-context sessions (no
     local-project, no github-repo association); project-bound chats
     live behind the project rows on the Local + GitHub tabs. Cap at a
     generous 200 — anything older isn't reasonably reachable from the
     home tab. */
  /* Mobile home Chat-tab filter state. Persisted to localStorage via
     atoms so the user's filter / view-mode choices survive navigation
     + refresh + app restart. Stored as EXCLUDED sets (vs the more
     obvious "selected" sets) so a newly-discovered machine or future
     kind/status enum value is included by default — the user has to
     explicitly opt-out. `chatScope` (my / team) is the existing
     cross-surface atom — we reuse it so a scope choice made on
     desktop carries to mobile and vice versa. */
  const [chatScope, setChatScope] = useAtom(chatScopeAtom);
  const [storedChatViewMode, setChatViewMode] = useAtom(mobileHomeChatViewModeAtom);
  /* Coerce stored value into Project | Date. Older builds stored
     'none' / 'type' / 'pr-status' / 'running-status'; anything other
     than 'date' becomes 'project' (No Group is no longer offered). */
  const chatViewMode: MobileChatGroupBy =
    storedChatViewMode === 'date' || storedChatViewMode === 'status'
      ? storedChatViewMode
      : 'project';
  /* Drives the mobile home's connection-status banner. Mirrors the
     desktop sidebar's `ConnectionPill` data source so users see the
     same reconnecting state regardless of platform. */
  const mobileHomeConnectionUiState = useAtomValue(lodyConnectionUiStateAtom);
  const [chatExcludedRepos, setChatExcludedRepos] = useMobileHomeExcludedSetAtom<string>(
    mobileHomeChatExcludedReposAtom
  );
  const [chatExcludedProjects, setChatExcludedProjects] = useMobileHomeExcludedSetAtom<string>(
    mobileHomeChatExcludedProjectsAtom
  );
  const [chatExcludedRunning, setChatExcludedRunning] = useMobileHomeExcludedSetAtom<string>(
    mobileHomeChatExcludedRunningAtom
  );
  const [chatExcludedPr, setChatExcludedPr] = useMobileHomeExcludedSetAtom<string>(
    mobileHomeChatExcludedPrAtom
  );
  const [chatExcludedMachines, setChatExcludedMachines] = useMobileHomeExcludedSetAtom<MachineId>(
    mobileHomeChatExcludedMachinesAtom
  );
  /* Whether any of the chat content filters (the aggregate-pill
     exclusion sets) are active. Scope/view are deliberate view choices,
     not "filters", so they're excluded here — mirrors what the filter
     drawer's "clear all" resets. Drives the empty-state "Clear filters"
     affordance below. */
  const hasActiveChatFilters =
    chatExcludedRepos.size > 0 ||
    chatExcludedProjects.size > 0 ||
    chatExcludedRunning.size > 0 ||
    chatExcludedPr.size > 0 ||
    chatExcludedMachines.size > 0;
  const handleClearChatFilters = useCallback(() => {
    setChatExcludedRepos(new Set());
    setChatExcludedProjects(new Set());
    setChatExcludedRunning(new Set());
    setChatExcludedPr(new Set());
    setChatExcludedMachines(new Set());
  }, [
    setChatExcludedRepos,
    setChatExcludedProjects,
    setChatExcludedRunning,
    setChatExcludedPr,
    setChatExcludedMachines,
  ]);
  /* Per-surface "show archived" toggle. Transient (not persisted): we
     want each fresh visit to default to active conversations, archived
     mode is an explicit user gesture for the current session only. The
     home and project surfaces have independent flags so toggling on
     one doesn't leak into the other. */
  const [mobileHomeShowArchived, setMobileHomeShowArchived] = useState(false);
  const [mobileProjectShowArchived, setMobileProjectShowArchived] = useState(false);

  /* Member lookup table for the conversation row's owner avatar. The
     row only renders the avatar when the chat scope is 'team' (i.e.
     the user is viewing everyone's sessions and needs the "who
     created this" cue); in 'my' scope we return `null` here to skip
     the work + the row's JSX entirely. Mirrors the desktop sidebar's
     pattern (see `session-list-rows.ts`). */
  const teamMembersByUserId = useMemo(() => {
    if (chatScope !== 'team') return null;
    const members = activeOrganization?.members ?? [];
    const map = new Map<string, { id: string; name?: string | null; image?: string | null }>();
    for (const member of members) {
      map.set(member.userId, {
        id: member.userId,
        name: member.user?.name ?? null,
        image: member.user?.image ?? null,
      });
    }
    return map;
  }, [activeOrganization?.members, chatScope]);
  /* Relation records for the LIST ROW a conversation nests under: the same
     active list the desktop sidebar reads (child Tabs included, so a Session a
     Tab opened nests under the Tab's owner) plus the archived records, so an
     archived ancestor is passed over. Same parent rule as every desktop list —
     see `lib/session-opened-by-tree.ts`. */
  const mobileParentLookup = useMemo(
    () =>
      isMobile
        ? buildSidebarParentLookup(visibleAllActiveSessions, visibleArchivedSessions)
        : buildSidebarParentLookup(),
    [isMobile, visibleAllActiveSessions, visibleArchivedSessions]
  );

  /* Mobile home Chat tab — every non-archived conversation across the
     workspace (local + GitHub + chat-only), sorted newest-first, in
     the same `MobileConversationItem` shape used by the in-project
     page. Filters are applied in two phases: scope + machine at the
     session level (before mapping), kind / running / PR at the item
     level (so the predicate reads from the same field accessors the
     grouping logic uses). Cap at 200. */
  const mobileHomeChats = useMemo<MobileConversationItem[]>(() => {
    if (!isMobile) return [];
    /* `sessionListAtom` and `archivedSessionListAtom` live in
       different jotai atoms (see `atoms/doc-meta.ts`) — the active
       list excludes archived items and vice versa. Pick the right
       source based on the toggle; the per-item predicates below stay
       the same so scope / machine / kind filters work in both views. */
    const sourceSessions = mobileHomeShowArchived ? visibleArchivedSessions : visibleSessions;
    const activityCache = new Map<
      SessionId,
      ReturnType<typeof getEffectiveSessionActivitySummary>
    >();
    const getSessionActivity = (session: (typeof sourceSessions)[number]) => {
      const cached = activityCache.get(session.id);
      if (cached) return cached;
      const activity = getEffectiveSessionActivitySummary(
        session,
        mobileChildSessionsByParent,
        liveSessionStatuses
      );
      activityCache.set(session.id, activity);
      return activity;
    };
    const rowCap = mobileHomeShowArchived ? 200 : undefined;
    return sourceSessions
      .filter((session) => {
        if (chatScope === 'my' && !isSessionInMyScope(session, myAccountId)) return false;
        if (chatExcludedMachines.has(session.machineId)) return false;
        return true;
      })
      .sort((left, right) => {
        /* Pinned-first, then most-recent. Mirrors the desktop sidebar's
           sort (see `task-list.tsx` `sortTasks`) so a pinned chat stays
           anchored at the top regardless of when it was last touched. */
        const leftPinned = left.isPinned ? 1 : 0;
        const rightPinned = right.isPinned ? 1 : 0;
        if (leftPinned !== rightPinned) return rightPinned - leftPinned;
        const leftTime = getSessionActivity(left).latestMessageAt;
        const rightTime = getSessionActivity(right).latestMessageAt;
        return rightTime - leftTime;
      })
      .slice(0, rowCap)
      .map<MobileConversationItem>((session) => {
        const prInfo = getLatestPullRequestInfo(session);
        const activity = getSessionActivity(session);
        const latestMessageAt =
          Number.isFinite(activity.latestMessageAt) && activity.latestMessageAt > 0
            ? activity.latestMessageAt
            : null;
        const diffStats = session.diffStats ?? { allChange: { add: 0, del: 0 } };
        const isOnline = onlineMachineIds.has(session.machineId);
        const repoFullName = getSessionGitHubRepoFullName(session);
        const localProjectKey = getSessionLocalProjectKey(session);
        const kind: MobileConversationKind = repoFullName
          ? 'github'
          : localProjectKey
            ? 'local'
            : 'chat';
        /* Project key + label feed both the "filter by project" pill
           AND the "Group: Project" view mode. Use the same field for
           both so the filter selection and bucket key never drift
           apart. Local project label falls back to its row's project
           name from `visibleLocalProjectMap`; repo label is the
           fullName itself ("owner/repo"). */
        let projectKey: string | null = null;
        let projectLabel: string | null = null;
        let projectAvatarUrl: string | null = null;
        if (repoFullName) {
          projectKey = repoFullName;
          projectLabel = repoFullName;
          /* Owner avatar synthesized from the handle (see
             `getGitHubOwnerAvatarUrl`) — saves us from threading the
             workspace repos list through here just to look up a URL. */
          const ownerHandle = repoFullName.split('/')[0];
          if (ownerHandle) {
            projectAvatarUrl = getGitHubOwnerAvatarUrl(ownerHandle);
          }
        } else if (localProjectKey) {
          projectKey = localProjectKey;
          projectLabel =
            visibleLocalProjectMap.get(localProjectKey)?.project.name ?? localProjectKey;
        }
        return {
          id: session.id,
          title: session.title?.trim() || t('sessions.untitled', 'Untitled session'),
          kind,
          branchName: session.branchName?.trim() || null,
          prNumber: prInfo.number,
          prStatus: prInfo.status,
          /* PR url + CI rollup + readiness drive the row's PR status icon and
             its Mergeable pill, exactly as the desktop sidebar row does
             (`getLatestPullRequestInfo` is the shared source for both). */
          prUrl: prInfo.url,
          prCiState: prInfo.ciState,
          prReadiness: prInfo.readiness,
          addedLines: diffStats.allChange.add,
          deletedLines: diffStats.allChange.del,
          latestMessageAt,
          ageLabel: formatMobileAgeLabel(
            latestMessageAt ?? session.lastMessageAt ?? session.createdAt
          ),
          isWorking: activity.isWorking,
          isWaitingPermission: activity.isWaitingPermission,
          hasFailedTurn: activity.hasFailedTurn,
          isOffline: !isOnline,
          hasUnreadMessages: activity.hasUnreadMessages,
          isPinned: Boolean(session.isPinned),
          pinSectionId: session.pinSectionId ?? null,
          orderKey: session.orderKey ?? null,
          ...mobileStatusFieldsOf(session),
          readOnly: activeReadOnlyIds.has(session.id) || archivedReadOnlyIds.has(session.id),
          canPermanentDelete: canDeleteSession(session, null, {
            hasMachineAccess: !(
              activeReadOnlyIds.has(session.id) || archivedReadOnlyIds.has(session.id)
            ),
          }),
          machineId: session.machineId,
          /* Provenance for the list's opened-by tree. TWO fields, never
             merged: the precise opener drives navigation, the row id drives
             nesting. See `lib/session-opened-by-tree.ts`. */
          openedBySessionId: session.openedBySessionId ?? null,
          openedByRowSessionId: resolveSidebarLogicalParentRowId(
            session,
            mobileParentLookup,
            // The archived list's rows are archived; only the active list passes them over.
            mobileHomeShowArchived ? ALL_PARENT_RECORDS_ARE_ROWS : undefined
          ),
          projectKey,
          projectLabel,
          projectAvatarUrl,
          isPrivateProject:
            showProjectSharing && kind === 'local' && localProjectKey
              ? accessByMachineId.get(session.machineId)?.sharedWithTeam !== true ||
                visibleLocalProjectAccess.get(localProjectKey)?.sharedWithTeam !== true
              : false,
          /* Worktree glyph only meaningful for local-project sessions;
             GitHub rows already use the owner avatar as their leading icon. */
          isWorktree: kind === 'local' && session.isWorktree === true,
          /* Owner avatar is populated only in team scope (mirrors the
             desktop sidebar): in 'my' scope every row is the current
             user so the avatar is redundant noise; in 'team' scope
             the avatar tells you who started the session. Falls back
             to a minimal { id } stub when the member isn't in the
             org's members list (handles departed-member sessions
             without breaking the row). */
          owner:
            teamMembersByUserId != null && session.userId
              ? (teamMembersByUserId.get(session.userId) ?? { id: session.userId })
              : undefined,
        };
      })
      .filter((item) => {
        /* Filter by repo OR project depending on what the
           conversation has. Chat-only sessions (no project) always
           pass — neither pill applies to them. */
        if (item.kind === 'github' && item.projectKey && chatExcludedRepos.has(item.projectKey)) {
          return false;
        }
        if (item.kind === 'local' && item.projectKey && chatExcludedProjects.has(item.projectKey)) {
          return false;
        }
        if (chatExcludedRunning.has(runningBucketIdFor(item))) return false;
        if (chatExcludedPr.has(prBucketIdFor(item))) return false;
        return true;
      });
  }, [
    accessByMachineId,
    chatExcludedMachines,
    chatExcludedPr,
    chatExcludedProjects,
    chatExcludedRepos,
    chatExcludedRunning,
    chatScope,
    chatViewMode,
    isMobile,
    myAccountId,
    mobileChildSessionsByParent,
    mobileParentLookup,
    liveSessionStatuses,
    mobileHomeShowArchived,
    activeReadOnlyIds,
    archivedReadOnlyIds,
    onlineMachineIds,
    showProjectSharing,
    t,
    teamMembersByUserId,
    userId,
    visibleArchivedSessions,
    visibleLocalProjectAccess,
    visibleLocalProjectMap,
    visibleSessions,
  ]);

  /** Pinned rows My Tasks hid, by pin section, as the desktop Pinned area counts them. */
  const mobileScopeHiddenCounts = useMemo(() => {
    if (!isMobile || chatScope !== 'my' || mobileHomeShowArchived) return undefined;
    const counts: Record<string, number> = {};
    for (const session of visibleSessions) {
      if (!session.isPinned || isSessionInMyScope(session, myAccountId)) continue;
      const key = session.pinSectionId ?? '';
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return Object.keys(counts).length > 0 ? counts : undefined;
  }, [chatScope, isMobile, mobileHomeShowArchived, myAccountId, visibleSessions]);

  /* Pill bar config for the Chat tab. Multi-select pills model state
     as EXCLUDED sets: `selectedIds = (allOptionIds − excluded)` and
     `defaultIds = allOptionIds`, so the "filter applied" dot appears
     exactly when the user has opted any option out. */
  const chatFilterPills = useMemo<FilterPill[]>(() => {
    if (!isMobile) return [];
    const allRunning = ['working', 'waiting', 'idle', 'offline'] as const;
    const allPr = ['open', 'queued', 'draft', 'merged', 'closed', 'no-pr'] as const;
    const machineOptions = mobileHomeMachines.map((machine) => ({
      id: machine.id,
      label: machine.name,
    }));
    const allMachineIds = machineOptions.map((m) => m.id);

    /* Repo + project options: each available repo / local project
       becomes one row in the multi-select. Sort matches the new-chat
       picker recency (most-recent activity first via
       `mobileSheetRecency`) so the user finds the project they were
       just working in at the top. */
    const repoOptions = [...(repositories ?? [])]
      .sort((a, b) => compareChatLandingRepositoryByRecency(a, b, mobileSheetRecency.byRepo))
      .map((repo) => ({ id: repo.fullName, label: repo.fullName }));
    const allRepoIds = repoOptions.map((r) => r.id);
    /* Local-project filter: group by machine, recency-sort within
       each group, machines themselves ordered by their freshest
       project. Each option carries:
         - `description`: project root path (smaller subtitle)
         - `group`: machine name (renders as a section heading
           above the first project of that machine)
       The pill-bar renderer expects options pre-sorted by group;
       it just inserts the heading the moment `group` changes. */
    const projectEntries = [...visibleLocalProjectMap.values()];
    const projectRecencyOf = (entry: (typeof projectEntries)[number]) =>
      mobileSheetRecency.byProject.get(entry.key);
    const machineRecency = new Map<string, number>();
    for (const entry of projectEntries) {
      const ts = projectRecencyOf(entry);
      if (ts === undefined) continue;
      const prev = machineRecency.get(entry.machineId) ?? 0;
      if (ts > prev) machineRecency.set(entry.machineId, ts);
    }
    const sortedProjectEntries = projectEntries.sort((left, right) => {
      const leftMachineTs = machineRecency.get(left.machineId);
      const rightMachineTs = machineRecency.get(right.machineId);
      if (
        leftMachineTs !== undefined &&
        rightMachineTs !== undefined &&
        leftMachineTs !== rightMachineTs
      ) {
        return rightMachineTs - leftMachineTs;
      }
      if (leftMachineTs !== undefined && rightMachineTs === undefined) return -1;
      if (leftMachineTs === undefined && rightMachineTs !== undefined) return 1;
      if (left.machineId !== right.machineId) {
        return (left.machine.name || left.machineId).localeCompare(
          right.machine.name || right.machineId
        );
      }
      return compareChatLandingLocalProjectByRecency(left, right, mobileSheetRecency.byProject);
    });
    const projectOptions = sortedProjectEntries.map((entry) => ({
      id: entry.key,
      label: entry.project.name,
      description: entry.project.rootPath,
      group: entry.machine.name?.trim() || entry.machineId,
    }));
    const allProjectIds = projectOptions.map((p) => p.id);

    const invertSelection = <T extends string>(
      universe: ReadonlyArray<T>,
      next: ReadonlySet<string>
    ): Set<T> => {
      const excluded = new Set<T>();
      for (const id of universe) if (!next.has(id)) excluded.add(id);
      return excluded;
    };

    /* All multi-select dimensions live inside a single "Filters"
       aggregate pill (drawer) so the chip row stays scannable on
       narrow phones. The "type" filter dropped out in favor of
       narrower repo + project filters — users almost always want
       "show this repo's tasks" rather than "show all GitHub tasks". */
    const multiPills: MultiSelectPill[] = [
      ...(repoOptions.length > 0
        ? ([
            {
              kind: 'multi',
              id: 'repo',
              label: t('chat.mobileHome.filters.repo.label', 'Repository'),
              options: repoOptions,
              defaultIds: new Set<string>(allRepoIds),
              selectedIds: new Set<string>(allRepoIds.filter((id) => !chatExcludedRepos.has(id))),
              onChange: (next) => setChatExcludedRepos(invertSelection(allRepoIds, next)),
            },
          ] satisfies MultiSelectPill[])
        : []),
      ...(projectOptions.length > 0
        ? ([
            {
              kind: 'multi',
              id: 'project',
              label: t('chat.mobileHome.filters.project.label', 'Project'),
              options: projectOptions,
              defaultIds: new Set<string>(allProjectIds),
              selectedIds: new Set<string>(
                allProjectIds.filter((id) => !chatExcludedProjects.has(id))
              ),
              onChange: (next) => setChatExcludedProjects(invertSelection(allProjectIds, next)),
            },
          ] satisfies MultiSelectPill[])
        : []),
      {
        kind: 'multi',
        id: 'running',
        label: t('chat.mobileHome.filters.running.label', '状态'),
        options: [
          { id: 'working', label: t('chat.mobileHome.filters.running.working', '运行中') },
          { id: 'waiting', label: t('chat.mobileHome.filters.running.waiting', '等待权限') },
          { id: 'idle', label: t('chat.mobileHome.filters.running.idle', '空闲') },
          { id: 'offline', label: t('chat.mobileHome.filters.running.offline', '离线') },
        ],
        defaultIds: new Set<string>(allRunning),
        selectedIds: new Set<string>(allRunning.filter((s) => !chatExcludedRunning.has(s))),
        onChange: (next) => setChatExcludedRunning(invertSelection([...allRunning], next)),
      },
      {
        kind: 'multi',
        id: 'pr',
        label: t('chat.mobileHome.filters.pr.label', 'PR'),
        options: [
          { id: 'open', label: t('chat.mobileHome.filters.pr.open', 'Open') },
          { id: 'queued', label: t('chat.mobileHome.filters.pr.queued', 'Queued') },
          { id: 'draft', label: t('chat.mobileHome.filters.pr.draft', 'Draft') },
          { id: 'merged', label: t('chat.mobileHome.filters.pr.merged', 'Merged') },
          { id: 'closed', label: t('chat.mobileHome.filters.pr.closed', 'Closed') },
          { id: 'no-pr', label: t('chat.mobileHome.filters.pr.noPr', '无 PR') },
        ],
        defaultIds: new Set<string>(allPr),
        selectedIds: new Set<string>(allPr.filter((s) => !chatExcludedPr.has(s))),
        onChange: (next) => setChatExcludedPr(invertSelection([...allPr], next)),
      },
      ...(machineOptions.length > 1
        ? ([
            {
              kind: 'multi',
              id: 'machine',
              label: t('chat.mobileHome.filters.machine.label', '机器'),
              options: machineOptions,
              defaultIds: new Set<string>(allMachineIds),
              selectedIds: new Set<string>(
                allMachineIds.filter((id) => !chatExcludedMachines.has(id as MachineId))
              ),
              onChange: (next) =>
                setChatExcludedMachines(
                  invertSelection(allMachineIds as MachineId[], next) as Set<MachineId>
                ),
            },
          ] satisfies MultiSelectPill[])
        : []),
    ];

    return [
      {
        /* `chatScope` is the existing 'my' | 'team' atom — desktop
           and mobile share semantics. Labels read as "Team Tasks" /
           "My Tasks" to make the scope split unambiguous; "All" was
           ambiguous between "all-tasks-visible-to-me" and "across
           the whole team". */
        kind: 'single',
        id: 'scope',
        fallbackLabel: t('chat.mobileHome.filters.scope.all', 'Team Tasks'),
        options: [
          { id: 'team', label: t('chat.mobileHome.filters.scope.all', 'Team Tasks') },
          { id: 'my', label: t('chat.mobileHome.filters.scope.my', 'My Tasks') },
        ],
        selectedId: chatScope === 'my' ? 'my' : 'team',
        onSelect: (id) => setChatScope(id === 'my' ? 'my' : 'team'),
      },
      {
        kind: 'single',
        id: 'view',
        fallbackLabel: t('chat.mobileHome.filters.view.byStatus', 'Group: Status'),
        options: [
          { id: 'status', label: t('chat.mobileHome.filters.view.byStatus', 'Group: Status') },
          { id: 'project', label: t('chat.mobileHome.filters.view.byProject', 'Group: Project') },
          { id: 'date', label: t('chat.mobileHome.filters.view.byDate', 'Group: Date') },
        ],
        selectedId: chatViewMode,
        onSelect: (id) => setChatViewMode(id === 'date' || id === 'status' ? id : 'project'),
      },
      {
        kind: 'aggregate',
        id: 'filters',
        label: t('chat.mobileHome.filters.aggregateLabel', 'Filters'),
        pills: multiPills,
      },
    ];
  }, [
    chatExcludedMachines,
    chatExcludedPr,
    chatExcludedProjects,
    chatExcludedRepos,
    chatExcludedRunning,
    chatScope,
    isMobile,
    myAccountId,
    chatViewMode,
    mobileHomeMachines,
    mobileSheetRecency,
    repositories,
    setChatExcludedMachines,
    setChatExcludedPr,
    setChatExcludedProjects,
    setChatExcludedRepos,
    setChatExcludedRunning,
    setChatScope,
    setChatViewMode,
    t,
    visibleLocalProjectMap,
  ]);
  /* Mobile home tab + projects sub-tab.

     The dock now has THREE tabs: Inbox (leftmost, placeholder), Chat,
     and 项目 (which merges Local + GitHub via an inner sub-tab). The
     Local-vs-GitHub split lives in `mobileHomeProjectsSubTabAtom`
     (persisted to localStorage so a Chat/Inbox ↔ Projects round-trip
     remembers which side the user was on).

     `selectedMobileHomeTab` is decoupled from `contextType` for write
     purposes — the new-chat sheet mutates `contextType` for its own
     selectors and must not flip the home page underneath the user.
     Initial value derives once from URL preselection first; otherwise
     mobile opens on Chat:
       explicit chat context                         → home tab 'chat'
       explicit local/github context or project URL  → home tab 'projects'
       no explicit mobile preselection               → home tab 'chat'
       desktop resize fallback                       → current contextType
     Inbox is never URL-initialized (it's not a context type); the user
     can only land on it by tapping the dock chip. Explicit taps update
     via `handleMobileHomeTabSelect` /
     `handleMobileHomeProjectsSubTabSelect`. */
  const [persistedProjectsSubTab, setPersistedProjectsSubTab] = useAtom(
    mobileHomeProjectsSubTabAtom
  );
  const jotaiStore = useStore();
  const [selectedMobileHomeTab, setSelectedMobileHomeTab] = useState<MobileHomeTab>(() => {
    // Read without clearing. React invokes this initializer twice in dev;
    // the effect below consumes the handoff after the tab is committed.
    if (isMobile && jotaiStore.get(mobileHomeReturnTabAtom) === 'schedules') return 'schedules';
    if (preSelectedContext === 'chat') return 'chat';
    const hasProjectPreselection = Boolean(
      preSelectedRepo || (preSelectedMachine && preSelectedProject)
    );
    if (
      preSelectedContext === 'local' ||
      preSelectedContext === 'github' ||
      hasProjectPreselection
    ) {
      return 'projects';
    }
    if (isMobile) return 'chat';
    return contextType === 'chat' ? 'chat' : 'projects';
  });
  useEffect(() => {
    if (jotaiStore.get(mobileHomeReturnTabAtom) === 'schedules') {
      jotaiStore.set(mobileHomeReturnTabAtom, null);
    }
  }, [jotaiStore]);
  /* A developer beta gate and verified notification admission drive the
     Inbox dock tab on mobile home. When it is off, a stale selection must
     render as Chat — as if the tab were never built. */
  const inboxFeatureEnabled = useAtomValue(inboxFeatureEnabledAtom);
  const showMobileInbox = notificationQueryStatus === 'allowed' && inboxFeatureEnabled;
  const effectiveMobileHomeTab: MobileHomeTab =
    selectedMobileHomeTab === 'inbox' && !showMobileInbox ? 'chat' : selectedMobileHomeTab;
  useEffect(() => {
    if (!showMobileInbox && selectedMobileHomeTab === 'inbox') {
      setSelectedMobileHomeTab('chat');
    }
  }, [selectedMobileHomeTab, showMobileInbox]);
  const mobileInboxItems = useMemo<MobileInboxItem[]>(
    () =>
      !isMobile
        ? []
        : (inboxRows ?? [])
            .filter(
              (item) =>
                item.kind !== 'sharing_review' ||
                (sharingReviewState.ready && sharingReviewState.active)
            )
            .map((item) => {
              if (item.kind === 'sharing_review') {
                const privateCount =
                  sharingReviewState.privateMachineCount + sharingReviewState.privateProjectCount;
                return {
                  id: item._id,
                  kind: item.kind,
                  title: t('inbox.sharingReview.title', 'Review what your team can see'),
                  description:
                    privateCount > 0
                      ? t(
                          'inbox.sharingReview.privateResources',
                          '{{count}} private machine or project resources are only visible to you.',
                          { count: privateCount }
                        )
                      : sharingReviewState.teamLooksEmpty
                        ? t(
                            'inbox.sharingReview.emptyTeam',
                            'Nothing is visible in this team workspace yet. Ask a teammate to share a machine or project if you expected to see their conversations.'
                          )
                        : t(
                            'inbox.sharingReview.noLocalResources',
                            'No team machines or local projects are visible to you. A teammate may need to share them before their local conversations appear.'
                          ),
                  updatedAt: item.updatedAt,
                  unread: item.readAt === undefined,
                  actionLabel:
                    sharingReviewState.actionTarget === 'machines'
                      ? t('inbox.sharingReview.actionDevices', 'Review devices')
                      : sharingReviewState.actionTarget === 'projects'
                        ? t('inbox.sharingReview.action', 'Review projects')
                        : undefined,
                };
              }
              if (item.kind === 'permission_requested') {
                const isQuestion = item.requestKind === 'ask_user_question';
                return {
                  id: item._id,
                  kind: item.kind,
                  title: item.title || t('sessions.untitled', 'Untitled session'),
                  description: isQuestion
                    ? t('inbox.permission.question', 'The agent has a question for you.')
                    : item.toolLabel
                      ? t('inbox.permission.tool', 'Approval needed: {{tool}}', {
                          tool: item.toolLabel,
                        })
                      : t('inbox.permission.default', 'The agent is waiting for your approval.'),
                  updatedAt: item.updatedAt,
                  unread: item.readAt === undefined,
                  actionLabel: t('inbox.openConversation', 'Open conversation'),
                };
              }
              return {
                id: item._id,
                kind: item.kind,
                title: item.title || t('sessions.untitled', 'Untitled session'),
                description: t('inbox.sessionCompleted', 'Session completed.'),
                updatedAt: item.updatedAt,
                unread: item.readAt === undefined,
                actionLabel: t('inbox.openConversation', 'Open conversation'),
              };
            }),
    [
      inboxRows,
      isMobile,
      sharingReviewState.privateMachineCount,
      sharingReviewState.privateProjectCount,
      sharingReviewState.actionTarget,
      sharingReviewState.active,
      sharingReviewState.ready,
      sharingReviewState.teamLooksEmpty,
      t,
    ]
  );
  const handleMobileInboxItemSelect = useCallback(
    (itemId: string) => {
      const item = inboxRows?.find((candidate) => candidate._id === itemId);
      if (!item) return;
      void markInboxItemRead({ itemId: item._id }).catch((error) =>
        console.error('Failed to mark inbox item read', error)
      );
      if (item.kind === 'sharing_review') {
        if (sharingReviewState.actionTarget === 'machines') {
          openSettings('machines');
        } else if (sharingReviewState.actionTarget === 'projects') {
          setSelectedMobileHomeTab('projects');
        }
        return;
      }
      const sessionId = item.route?.split('/sessions/')[1]?.split(/[/?#]/)[0];
      if (!sessionId) return;
      void navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
      });
    },
    [
      inboxRows,
      markInboxItemRead,
      navigate,
      openSettings,
      sharingReviewState.actionTarget,
      workspaceSlug,
    ]
  );
  const handleMobileInboxItemDismiss = useCallback(
    (itemId: string) => {
      const item = inboxRows?.find((candidate) => candidate._id === itemId);
      if (item)
        void dismissInboxItem({ itemId: item._id }).catch((error) =>
          console.error('Failed to dismiss inbox item', error)
        );
    },
    [dismissInboxItem, inboxRows]
  );
  /* Sub-tab display = the persisted atom value, full stop. The atom is
     only written by `handleMobileHomeProjectsSubTabSelect` (i.e. an
     explicit tap on the segmented selector).

     Rejected: writing the atom from `preSelectedContext` changes. The
     URL's `context` param flips to `'local'` / `'github'` every time
     the user navigates into a project of that kind — auto-syncing
     would silently overwrite a user who tapped 'github' as soon as
     they opened a local project, which is exactly the "the default
     value isn't sticky" behavior the user reported. Deep links with
     `?context=github` still land the user on the right home tab via
     the initial `selectedMobileHomeTab` derivation above; they just
     don't *permanently* mutate the persisted preference. */
  const selectedProjectsSubTab: MobileProjectsSubTab = persistedProjectsSubTab;
  const handleMobileHomeWorkspaceSelect = useCallback(
    (nextWorkspaceId: string) => {
      const targetOrganization = organizations?.find(
        (organization) => organization.id === nextWorkspaceId
      );
      if (!targetOrganization) return;
      void switchOrganization(targetOrganization.id);
      if (targetOrganization.slug) {
        void navigate({
          to: '/$workspaceName/chat',
          params: { workspaceName: targetOrganization.slug },
        });
      }
    },
    [navigate, organizations, switchOrganization]
  );
  const handleMobileHomeTabSelect = useCallback(
    (nextTab: MobileHomeTab) => {
      setSelectedMobileHomeTab(nextTab);
      /* Per-tab sync rules:
         - 'inbox' and 'schedules': purely visual. Neither is a
           session-context type, so they must not rewrite the composer
           context or the chat URL.
         - 'chat': mirror to `contextType` + URL so the composer's
           selectors line up with the visible list.
         - 'projects': delegate to whichever sub-tab is remembered
           (`persistedProjectsSubTab`), since 项目 isn't itself a
           contextType. */
      if (nextTab === 'inbox' || nextTab === 'schedules') return;
      const nextContext: SessionContextType = nextTab === 'chat' ? 'chat' : persistedProjectsSubTab;
      setContextType(nextContext);
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search: { context: nextContext },
      });
    },
    [navigate, persistedProjectsSubTab, workspaceSlug]
  );
  const handleMobileHomeProjectsSubTabSelect = useCallback(
    (nextSub: MobileProjectsSubTab) => {
      /* Persist for later restoration AND update `contextType` so the
         composer's selectors track the visible sub-tab. */
      setPersistedProjectsSubTab(nextSub);
      setContextType(nextSub);
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search: { context: nextSub },
      });
    },
    [navigate, setPersistedProjectsSubTab, workspaceSlug]
  );
  const handleMobileHomeLocalProjectSelect = useCallback(
    (projectKey: string) => {
      const entry = visibleLocalProjectMap.get(projectKey);
      if (!entry) return;
      handleMachineChange(entry.machineId);
      handleSelectedLocalProjectChange({
        machineId: entry.machineId,
        localProjectId: entry.project.id,
      });
      setContextType('local');
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search: {
          context: 'local',
          machine: entry.machineId,
          project: entry.project.id,
        },
      });
    },
    [
      handleMachineChange,
      handleSelectedLocalProjectChange,
      navigate,
      visibleLocalProjectMap,
      workspaceSlug,
    ]
  );
  const handleMobileHomeGitHubRepositorySelect = useCallback(
    (repoFullName: string) => {
      setSelectedRepo(repoFullName);
      setContextType('github');
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search: { context: 'github', repo: repoFullName },
      });
    },
    [navigate, workspaceSlug]
  );
  const handleMobileHomeChatSelect = useCallback(
    (chatId: string) => {
      void navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: chatId },
      });
    },
    [navigate, workspaceSlug]
  );
  /* Pull-to-refresh on the mobile home list. Drives a manual catch-up
     via `runtime.repo.sync()` — the same path the SSE reconnect loop
     uses, just user-initiated. Swallow errors here so a flaky network
     doesn't surface a toast on a gesture users do casually; the
     connection banner will already paint the failure state via the
     ambient `lodyConnectionUiStateAtom` if the sync actually fails. */
  const handleMobileHomePullToRefresh = useCallback(async () => {
    if (!runtime) return;
    try {
      await runtime.repo.sync();
    } catch (error) {
      console.error('[chat-landing] pull-to-refresh sync failed', error);
    }
  }, [runtime]);
  /* Pin / archive callbacks for the mobile swipe-to-reveal drawer.
     Cast the id to `SessionId` — the row only knows it as `string`,
     but our session-action helpers want the branded type. */
  const {
    snooze: snoozeMobileStatus,
    settle: settleMobileStatus,
    moveToFocus: focusMobileStatus,
    report: reportMobileStatus,
  } = useMobileStatusActions();
  const mobileStatusCommands = useMemo<MobileStatusCommands>(
    () => ({
      run: async (command, state) => {
        const writes = await runStatusViewCommand(command, state);
        if (command.type === 'move' && writes.length === 0)
          throw new Error(t('sidebar.status.moveRefused'));
      },
      snooze: snoozeMobileStatus,
      settle: settleMobileStatus,
      moveToFocus: focusMobileStatus,
      report: reportMobileStatus,
    }),
    [
      focusMobileStatus,
      reportMobileStatus,
      runStatusViewCommand,
      settleMobileStatus,
      snoozeMobileStatus,
      t,
    ]
  );
  /* Row-menu parent changes (the picker sets through its own host; detach comes here). */
  const handleMobileSetParentConversation = useCallback(
    (chatId: string, parentId: string | null) =>
      setSessionParentConversation(chatId as SessionId, parentId as SessionId | null),
    [setSessionParentConversation]
  );
  const handleMobileChatTogglePin = useCallback(
    (chatId: string, nextPinned: boolean) => {
      void setSessionPinned(chatId as SessionId, nextPinned).catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error))
      );
    },
    [setSessionPinned]
  );
  const archiveSessionWithConfirmation = useArchiveSessionWithConfirmation(archiveSession);
  const mobileSessionById = useMemo(() => {
    if (!isMobile) return new Map<string, (typeof visibleAllActiveSessions)[number]>();
    const map = new Map<string, (typeof visibleAllActiveSessions)[number]>();
    for (const session of visibleAllActiveSessions) {
      map.set(session.id, session);
    }
    return map;
  }, [isMobile, visibleAllActiveSessions]);
  const handleMobileMarkSectionRead = useCallback(
    (sessionIds: readonly string[]) => {
      if (sessionIds.length === 0) return;
      const chains = planSidebarMarkAllRead(
        sessionIds.map((id) => ({ id })),
        mobileSessionById,
        mobileChildSessionsByParent,
        getServerNow()
      );
      if (chains.length === 0) return;
      for (const chain of chains) {
        void (async () => {
          for (const target of chain) {
            try {
              await markSessionRead(target.sessionId, target.lastMessageAt);
            } catch (error: unknown) {
              console.warn('[mobile] Failed to mark session read:', target.sessionId, error);
            }
          }
        })();
      }
    },
    [markSessionRead, mobileChildSessionsByParent, mobileSessionById]
  );
  const handleMobileArchiveSettled = useCallback(
    (targets: { id: string; settledAt: number }[]) => {
      if (targets.length === 0) return;
      void archiveSettledSessions(
        targets.map(({ id, settledAt }) => ({ id: id as SessionId, settledAt }))
      )
        .then(({ firstError }) => {
          if (firstError) {
            toast.error(firstError instanceof Error ? firstError.message : String(firstError));
          }
        })
        .catch((error: unknown) => {
          toast.error(error instanceof Error ? error.message : String(error));
        });
    },
    [archiveSettledSessions]
  );
  const handleMobileArchiveProjectChats = useCallback(
    (sessionIds: readonly string[]) => {
      if (sessionIds.length === 0) return;
      void archiveSessions(sessionIds.map((id) => id as SessionId))
        .then(({ firstError }) => {
          if (firstError) {
            toast.error(firstError instanceof Error ? firstError.message : String(firstError));
          }
        })
        .catch((error: unknown) => {
          toast.error(error instanceof Error ? error.message : String(error));
        });
    },
    [archiveSessions]
  );
  const handleMobileNewChatInProject = useCallback(
    (target: MobileChatSectionProjectTarget) => {
      if (target.kind === 'local') {
        const entry = visibleLocalProjectMap.get(target.projectKey);
        if (!entry) return;
        handleMachineChange(entry.machineId);
        handleDesktopProjectChange({
          kind: 'local',
          machineId: entry.machineId,
          localProjectId: entry.project.id,
        });
      } else if (target.kind === 'github') {
        handleDesktopProjectChange({ kind: 'github', repoFullName: target.repoFullName });
      } else {
        handleDesktopProjectChange({ kind: 'none' });
      }
      setRestoreMobileProject(false);
      setMobileNewChatOpen(true);
    },
    [handleDesktopProjectChange, handleMachineChange, visibleLocalProjectMap]
  );
  const handleMobileChatArchive = useCallback(
    (chatId: string) => {
      void archiveSessionWithConfirmation(chatId as SessionId).catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error))
      );
    },
    [archiveSessionWithConfirmation]
  );
  /* Restore (un-archive) from the mobile archived-list swipe drawer.
     Same `restoreSession` the desktop archive view uses; the row drops
     out of the archived list once `isArchived` flips back to false. */
  const handleMobileChatRestore = useCallback(
    (chatId: string) => {
      void restoreSession(chatId as SessionId).catch((error: unknown) => {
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
      });
    },
    [restoreSession, t]
  );
  /* Permanent delete from the mobile archive view's multi-select
     mode. Caller hands us the full id batch; we delete them in
     parallel via the same `deleteArchivedSession` the desktop archive
     view uses. The list closes its confirmation without waiting, so
     this reports its own failure. */
  const handleMobileChatPermanentDelete = useCallback(
    async (chatIds: string[]) => {
      try {
        await deleteArchivedSessions(chatIds as SessionId[]);
      } catch (error) {
        console.error('Failed to permanently delete session', error);
        toast.error(isSessionDeleteDeniedError(error) ? error.message : t('archive.deleteFailed'));
      }
    },
    [deleteArchivedSessions, t]
  );
  /* --- Mobile project detail screen ------------------------------------
     The page is just a focused single-purpose conversation list now —
     no per-project tab state, no per-project filter state. Filters
     are reused from the Chat-tab pill atoms (so a "exclude open PR"
     choice carries between home and project view), and the in-page
     pill bar surfaces the same set minus pills that are degenerate
     for the page (conversation type is single, machine is single for
     local). */

  /* The project view is entered whenever the URL itself names a concrete
     project (`context=local` + machine/project search params, or
     `context=github` + repo). We deliberately read from the URL props
     (preSelectedMachine/Project/Repo) rather than from
     `selectedLocalProject`/`selectedRepo` state because the latter get
     auto-populated by the default-pickers (lines ~1052 and ~1060) when
     state is cleared — so the back button would otherwise re-enter the
     project view immediately. The URL is the source of truth: when the
     back chip navigates without machine/project params, this returns
     null and the home screen renders again. */
  /* Page-level project context is derived from the URL params alone —
     NOT the `contextType` state. Without this, toggling the
     local/github/chat pill inside the new-chat sheet would swap the
     page behind the sheet (e.g. flipping from a GitHub repo page to
     a local project page) because the mobile project context used
     `contextType` as a tiebreaker. The URL is the source of truth
     for "which project is the user looking at"; the new-chat sheet's
     `contextType` toggling is purely a composer-side concern and
     shouldn't churn the page underneath the sheet.
     Machine + project win over repo when both somehow appear in the
     URL — navigation handlers only ever set one set at a time so
     this priority is effectively never exercised. */
  const projectUrlMachineId = preSelectedMachine ? (preSelectedMachine as MachineId) : null;
  const projectUrlProjectId = preSelectedProject ? (preSelectedProject as LocalProjectId) : null;
  const projectUrlRepoFullName =
    (projectUrlMachineId && projectUrlProjectId) || preSelectedContextProp === 'gitlab'
      ? null
      : (preSelectedRepo ?? null);
  const mobileProjectContext = useMemo<MobileProjectContext | null>(() => {
    if (!isMobile) return null;
    if (projectUrlMachineId && projectUrlProjectId) {
      const key = getLocalProjectVisibilityKey(projectUrlMachineId, projectUrlProjectId);
      const entry = visibleLocalProjectMap.get(key);
      return {
        kind: 'local',
        machineId: projectUrlMachineId,
        projectId: projectUrlProjectId,
        name: entry?.project.name ?? projectUrlProjectId,
        path: entry?.project.rootPath,
      };
    }
    if (projectUrlRepoFullName) {
      const ownerHandle = getGitHubOwnerHandle(projectUrlRepoFullName);
      const repoMeta = repositories?.find((r) => r.fullName === projectUrlRepoFullName);
      const repoName = getGitHubRepoName(
        projectUrlRepoFullName,
        repoMeta && 'name' in repoMeta && typeof repoMeta.name === 'string'
          ? repoMeta.name
          : undefined
      );
      return {
        kind: 'github',
        fullName: projectUrlRepoFullName,
        name: repoName,
        ownerHandle,
        avatarUrl: getGitHubOwnerAvatarUrl(ownerHandle),
      };
    }
    return null;
  }, [
    isMobile,
    projectUrlMachineId,
    projectUrlProjectId,
    projectUrlRepoFullName,
    repositories,
    visibleLocalProjectMap,
  ]);

  /* Prefer the in-process IPC file transport only when this is a local
     project served by the daemon we are co-located with; otherwise fall
     back to machine RPC. Derived once so the provider-key and the provider
     instance below agree on the transport without re-evaluating the check. */
  const mobileProjectUsesLocalIpc =
    mobileProjectContext?.kind === 'local' &&
    typeof window !== 'undefined' &&
    Boolean(getIpcServices()) &&
    visibleLocalMachineId === mobileProjectContext.machineId;

  /* A stable identity key for the file provider. The raw memo inputs
     (`mobileProjectContext` object, `workspaceRuntime`, machine-presence
     id) change identity on benign updates — repositories refresh, local
     project map sync, runtime re-derivation — even when the logical
     target is unchanged. Rebuilding the provider on each of those resets
     the file tree (visible "refresh" a few seconds in) and kicks the
     browser back to the root level. Key off the logical target only and
     reuse the instance across identity churn. */
  const mobileProjectFileProviderKey = useMemo<string | null>(() => {
    if (!mobileProjectContext || !workspaceId) return null;
    if (mobileProjectContext.kind === 'github') {
      return `github:${workspaceId}:${mobileProjectContext.fullName}`;
    }
    return [
      'local',
      workspaceId,
      mobileProjectContext.machineId,
      mobileProjectContext.projectId,
      mobileProjectUsesLocalIpc ? 'ipc' : 'rpc',
      userId ?? '',
    ].join(':');
  }, [mobileProjectContext, mobileProjectUsesLocalIpc, userId, workspaceId]);

  /* The mobile Files tab shares the project header for its breadcrumb +
     back affordance, so the browser's current path is lifted here and
     the browser exposes an imperative `goBack` via this ref. */
  const mobileFileBrowserRef = useRef<MobileProjectFileBrowserHandle>(null);
  const [mobileFileNavSegments, setMobileFileNavSegments] = useState<string[]>([]);

  const mobileProjectFileProviderRef = useRef<{
    key: string | null;
    provider: FileWorkspaceProvider | null;
  }>({ key: null, provider: null });
  const mobileProjectFileProvider = useMemo<FileWorkspaceProvider | null>(() => {
    if (
      mobileProjectFileProviderKey !== null &&
      mobileProjectFileProviderRef.current.key === mobileProjectFileProviderKey
    ) {
      return mobileProjectFileProviderRef.current.provider;
    }

    let provider: FileWorkspaceProvider | null = null;
    if (mobileProjectContext && workspaceId) {
      if (mobileProjectContext.kind === 'github') {
        provider = new GitHubRepoFileProvider({
          workspaceId,
          repoFullName: mobileProjectContext.fullName,
        });
      } else {
        const transport = mobileProjectUsesLocalIpc
          ? createLocalProjectIpcFileTransport({
              workspaceId,
              localProjectId: mobileProjectContext.projectId as LocalProjectId,
              machineId: mobileProjectContext.machineId as MachineId,
            })
          : workspaceRuntime && userId
            ? createLocalProjectRpcFileTransport({
                workspaceId,
                machineId: mobileProjectContext.machineId as MachineId,
                localProjectId: mobileProjectContext.projectId as LocalProjectId,
                requestedByUserId: userId,
                requestLocalProjectControl: workspaceRuntime.requestLocalProjectControl,
              })
            : null;
        provider = transport ? new LocalProjectRpcFileProvider({ transport }) : null;
      }
    }

    mobileProjectFileProviderRef.current = { key: mobileProjectFileProviderKey, provider };
    return provider;
  }, [
    mobileProjectFileProviderKey,
    mobileProjectContext,
    mobileProjectUsesLocalIpc,
    userId,
    workspaceId,
    workspaceRuntime,
  ]);

  /* Conversations for the project. Filtered by chat-scope (my vs team)
     and by the project context. We map each session to a
     MobileConversationItem inline so the screen stays a pure render of
     the list it's given. */
  const mobileProjectConversations = useMemo<MobileConversationItem[]>(() => {
    if (!mobileProjectContext) return [];
    /* See mobileHomeChats: archived sessions live in a separate atom,
       not in `visibleSessions`. Pick the right source so the toggle
       actually surfaces items instead of always rendering empty. */
    const sourceSessions = mobileProjectShowArchived ? visibleArchivedSessions : visibleSessions;
    const activityCache = new Map<
      SessionId,
      ReturnType<typeof getEffectiveSessionActivitySummary>
    >();
    const getSessionActivity = (session: (typeof sourceSessions)[number]) => {
      const cached = activityCache.get(session.id);
      if (cached) return cached;
      const activity = getEffectiveSessionActivitySummary(
        session,
        mobileChildSessionsByParent,
        liveSessionStatuses
      );
      activityCache.set(session.id, activity);
      return activity;
    };
    const projectScopedSessions = sourceSessions.filter((session) => {
      if (chatScope === 'my' && !isSessionInMyScope(session, myAccountId)) return false;
      if (mobileProjectContext.kind === 'local') {
        if (session.machineId !== mobileProjectContext.machineId) return false;
        const key = getSessionLocalProjectKey(session);
        if (key == null) return false;
        return (
          key ===
          getLocalProjectVisibilityKey(
            mobileProjectContext.machineId as MachineId,
            mobileProjectContext.projectId as LocalProjectId
          )
        );
      }
      return getSessionGitHubRepoFullName(session) === mobileProjectContext.fullName;
    });
    return projectScopedSessions
      .sort((left, right) => {
        /* Pinned-first, then most-recent. See the home Chat-tab sort
           above for rationale (matches desktop sidebar's behavior). */
        const leftPinned = left.isPinned ? 1 : 0;
        const rightPinned = right.isPinned ? 1 : 0;
        if (leftPinned !== rightPinned) return rightPinned - leftPinned;
        const leftTime = getSessionActivity(left).latestMessageAt;
        const rightTime = getSessionActivity(right).latestMessageAt;
        return rightTime - leftTime;
      })
      .map((session) => {
        const prInfo = getLatestPullRequestInfo(session);
        const activity = getSessionActivity(session);
        const latestMessageAt =
          Number.isFinite(activity.latestMessageAt) && activity.latestMessageAt > 0
            ? activity.latestMessageAt
            : null;
        const diffStats = session.diffStats ?? { allChange: { add: 0, del: 0 } };
        const isOnline = onlineMachineIds.has(session.machineId);
        const kind: MobileConversationKind =
          mobileProjectContext.kind === 'github'
            ? 'github'
            : mobileProjectContext.kind === 'local'
              ? 'local'
              : 'chat';
        let projectAvatarUrl: string | null = null;
        if (mobileProjectContext.kind === 'github') {
          projectAvatarUrl =
            mobileProjectContext.avatarUrl ??
            (mobileProjectContext.ownerHandle
              ? getGitHubOwnerAvatarUrl(mobileProjectContext.ownerHandle)
              : null);
        }
        return {
          id: session.id,
          title: session.title?.trim() || t('sessions.untitled', 'Untitled session'),
          kind,
          branchName: session.branchName?.trim() || null,
          prNumber: prInfo.number,
          prStatus: prInfo.status,
          /* PR url + CI rollup + readiness drive the row's PR status icon and
             its Mergeable pill, exactly as the desktop sidebar row does
             (`getLatestPullRequestInfo` is the shared source for both). */
          prUrl: prInfo.url,
          prCiState: prInfo.ciState,
          prReadiness: prInfo.readiness,
          addedLines: diffStats.allChange.add,
          deletedLines: diffStats.allChange.del,
          latestMessageAt,
          ageLabel: formatMobileAgeLabel(
            latestMessageAt ?? session.lastMessageAt ?? session.createdAt
          ),
          isWorking: activity.isWorking,
          isWaitingPermission: activity.isWaitingPermission,
          hasFailedTurn: activity.hasFailedTurn,
          isOffline: !isOnline,
          hasUnreadMessages: activity.hasUnreadMessages,
          isPinned: Boolean(session.isPinned),
          pinSectionId: session.pinSectionId ?? null,
          orderKey: session.orderKey ?? null,
          ...mobileStatusFieldsOf(session),
          readOnly: activeReadOnlyIds.has(session.id) || archivedReadOnlyIds.has(session.id),
          canPermanentDelete: canDeleteSession(session, null, {
            hasMachineAccess: !(
              activeReadOnlyIds.has(session.id) || archivedReadOnlyIds.has(session.id)
            ),
          }),
          machineId: session.machineId,
          /* See the home Chat-tab builder: precise opener for navigation, row
             id for nesting. An opener outside this project simply leaves the
             created Session as a top-level row (the tree's orphan fallback). */
          openedBySessionId: session.openedBySessionId ?? null,
          openedByRowSessionId: resolveSidebarLogicalParentRowId(
            session,
            mobileParentLookup,
            mobileProjectShowArchived ? ALL_PARENT_RECORDS_ARE_ROWS : undefined
          ),
          projectAvatarUrl,
          isWorktree: kind === 'local' && session.isWorktree === true,
          /* Owner avatar — see the home Chat-tab builder for rationale.
             Same team-scope-only behavior. */
          owner:
            teamMembersByUserId != null && session.userId
              ? (teamMembersByUserId.get(session.userId) ?? { id: session.userId })
              : undefined,
        };
      });
  }, [
    chatScope,
    myAccountId,
    mobileChildSessionsByParent,
    mobileParentLookup,
    liveSessionStatuses,
    mobileProjectContext,
    mobileProjectShowArchived,
    activeReadOnlyIds,
    archivedReadOnlyIds,
    onlineMachineIds,
    t,
    teamMembersByUserId,
    userId,
    visibleArchivedSessions,
    visibleSessions,
  ]);

  const handleMobileProjectBack = useCallback(() => {
    if (mobileProjectContext?.kind === 'local') {
      handleSelectedLocalProjectChange(null);
      setContextType('local');
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search: { context: 'local' },
      });
    } else {
      setSelectedRepo(undefined);
      setContextType('github');
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search: { context: 'github' },
      });
    }
  }, [handleSelectedLocalProjectChange, mobileProjectContext?.kind, navigate, workspaceSlug]);

  /* In-project filter pills — same shape as the home Chat-tab bar but
     trimmed to the dimensions that matter on this surface:
       - drop "对话类型": every row on this page is one kind already.
       - drop "机器" for local: the page is scoped to one machine.
       - keep "机器" for github: a repo can have sessions on multiple
         machines (different team members), so the filter still helps.
     The pills back onto the same persisted atoms the home uses so
     filter state stays consistent as the user crosses surfaces. */
  const mobileProjectFilterPills = useMemo<FilterPill[]>(() => {
    if (!mobileProjectContext) return [];
    const allRunning = ['working', 'waiting', 'idle', 'offline'] as const;
    const allPr = ['open', 'queued', 'draft', 'merged', 'closed', 'no-pr'] as const;
    const machineOptions = mobileHomeMachines.map((m) => ({ id: m.id, label: m.name }));
    const allMachineIds = machineOptions.map((m) => m.id);

    const invertSelection = <T extends string>(
      universe: ReadonlyArray<T>,
      next: ReadonlySet<string>
    ): Set<T> => {
      const excluded = new Set<T>();
      for (const id of universe) if (!next.has(id)) excluded.add(id);
      return excluded;
    };

    /* Same aggregation rationale as the home chat pills above:
       collapse multi-select dimensions into one "过滤" pill so the
       primary chip row stays scannable on narrow phones. */
    const multiPills: MultiSelectPill[] = [
      {
        kind: 'multi',
        id: 'running',
        label: t('chat.mobileHome.filters.running.label', '状态'),
        options: [
          { id: 'working', label: t('chat.mobileHome.filters.running.working', '运行中') },
          { id: 'waiting', label: t('chat.mobileHome.filters.running.waiting', '等待权限') },
          { id: 'idle', label: t('chat.mobileHome.filters.running.idle', '空闲') },
          { id: 'offline', label: t('chat.mobileHome.filters.running.offline', '离线') },
        ],
        defaultIds: new Set<string>(allRunning),
        selectedIds: new Set<string>(allRunning.filter((s) => !chatExcludedRunning.has(s))),
        onChange: (next) => setChatExcludedRunning(invertSelection([...allRunning], next)),
      },
      {
        kind: 'multi',
        id: 'pr',
        label: t('chat.mobileHome.filters.pr.label', 'PR'),
        options: [
          { id: 'open', label: t('chat.mobileHome.filters.pr.open', 'Open') },
          { id: 'queued', label: t('chat.mobileHome.filters.pr.queued', 'Queued') },
          { id: 'draft', label: t('chat.mobileHome.filters.pr.draft', 'Draft') },
          { id: 'merged', label: t('chat.mobileHome.filters.pr.merged', 'Merged') },
          { id: 'closed', label: t('chat.mobileHome.filters.pr.closed', 'Closed') },
          { id: 'no-pr', label: t('chat.mobileHome.filters.pr.noPr', '无 PR') },
        ],
        defaultIds: new Set<string>(allPr),
        selectedIds: new Set<string>(allPr.filter((s) => !chatExcludedPr.has(s))),
        onChange: (next) => setChatExcludedPr(invertSelection([...allPr], next)),
      },
    ];

    if (mobileProjectContext.kind === 'github' && machineOptions.length > 1) {
      multiPills.push({
        kind: 'multi',
        id: 'machine',
        label: t('chat.mobileHome.filters.machine.label', '机器'),
        options: machineOptions,
        defaultIds: new Set<string>(allMachineIds),
        selectedIds: new Set<string>(
          allMachineIds.filter((id) => !chatExcludedMachines.has(id as MachineId))
        ),
        onChange: (next) =>
          setChatExcludedMachines(
            invertSelection(allMachineIds as MachineId[], next) as Set<MachineId>
          ),
      });
    }

    /* The project page has no Group pill: home uses Project | Date,
       and both are meaningless inside a single project (one project
       bucket / date still useful? — date could apply, but the
       in-project list stays flat for now). */
    const pills: FilterPill[] = [
      {
        kind: 'single',
        id: 'scope',
        fallbackLabel: t('chat.mobileHome.filters.scope.all', 'Team Tasks'),
        options: [
          { id: 'team', label: t('chat.mobileHome.filters.scope.all', 'Team Tasks') },
          { id: 'my', label: t('chat.mobileHome.filters.scope.my', 'My Tasks') },
        ],
        selectedId: chatScope === 'my' ? 'my' : 'team',
        onSelect: (id) => setChatScope(id === 'my' ? 'my' : 'team'),
      },
      {
        kind: 'aggregate',
        id: 'filters',
        label: t('chat.mobileHome.filters.aggregateLabel', 'Filters'),
        pills: multiPills,
      },
    ];

    return pills;
  }, [
    chatExcludedMachines,
    chatExcludedPr,
    chatExcludedRunning,
    chatScope,
    myAccountId,
    mobileHomeMachines,
    mobileProjectContext,
    setChatExcludedMachines,
    setChatExcludedPr,
    setChatExcludedRunning,
    setChatScope,
    t,
  ]);

  /* Apply the pill-bar filters on top of `mobileProjectConversations`
     (which is already scoped to the project + chatScope). Local pages
     skip the machine predicate because their conversations are all
     on one machine already; github pages honor it (multiple machines
     can host sessions for the same repo). The kind predicate is
     skipped on both — every row is the same kind here. */
  const visibleProjectConversations = useMemo(() => {
    if (!mobileProjectContext) return mobileProjectConversations;
    return mobileProjectConversations.filter((item) => {
      if (chatExcludedRunning.has(runningBucketIdFor(item))) return false;
      if (chatExcludedPr.has(prBucketIdFor(item))) return false;
      if (
        mobileProjectContext.kind === 'github' &&
        item.machineId &&
        chatExcludedMachines.has(item.machineId as MachineId)
      ) {
        return false;
      }
      return true;
    });
  }, [
    chatExcludedMachines,
    chatExcludedPr,
    chatExcludedRunning,
    mobileProjectContext,
    mobileProjectConversations,
  ]);

  const handleMobileProjectConversationSelect = useCallback(
    (sessionId: string) => {
      void navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId },
      });
    },
    [navigate, workspaceSlug]
  );

  /* The new-chat sheet is shared between the home and the in-project
     detail page — both branches open it via `setMobileNewChatOpen(true)`.
     Originally it was only mounted in the home branch, so tapping the
     new-chat chip on the project page silently set the open atom
     without anything rendering the sheet; the sheet only showed up
     when the user navigated back to the home (where the home re-
     mounted the sheet with `open=true`). Extracting the JSX here and
     rendering it in both branches makes the sheet available on the
     project page where the chip lives. */
  // Free-tier session cap: surface the paywall ABOVE the composer before the
  // user even tries to send, instead of a rejection toast after the fact.
  // Only the count-based cap gets this notice; a pending checkout is surfaced by
  // its own paywall path and would read wrong under this copy.
  const sessionLimitAdmission = evaluateSessionCreateQuota({
    effectivePlanTier: billingEntitlement?.effectivePlanTier,
    sessionCount: localSessionCount,
  });
  const sessionLimitReached =
    !sessionLimitAdmission.allowed && sessionLimitAdmission.reason === 'limit_reached';
  useEffect(() => {
    if (isEmbedded || !postHog || !workspaceId || !sessionLimitReached) return;
    if (!firePaywallShownOnce(`${workspaceId}:free_session_limit`)) return;
    capturePaywallShown(postHog, 'free_session_limit', !hidesBillingUi);
  }, [firePaywallShownOnce, hidesBillingUi, isEmbedded, postHog, sessionLimitReached, workspaceId]);
  const sessionLimitNoticeNode = sessionLimitReached ? (
    <SessionLimitNotice
      message={t(hidesBillingUi ? 'chat.sessionLimitNoticeMobile' : 'chat.sessionLimitNotice', {
        limit: FREE_SESSION_LIMIT_PER_WORKSPACE,
      })}
      actionLabel={hidesBillingUi ? undefined : t('billing.upgradeTitle')}
      onUpgrade={() => {
        capturePaywallUpgradeClicked(postHog, 'free_session_limit');
        openSettings('billing');
      }}
    />
  ) : null;
  const selectedSharingReviewLocalProjectIds =
    projectGroupLaunchTarget?.kind === 'ready'
      ? projectGroupLaunchTarget.members.flatMap((member) =>
          member.source.kind === 'local' && member.source.machineId === selectedMachineId
            ? [member.source.localProjectId]
            : []
        )
      : contextType === 'local' && selectedLocalProject?.machineId === selectedMachineId
        ? [selectedLocalProject.localProjectId]
        : [];
  const selectedSharingReviewActionTarget = getChatLandingSharingReviewActionTarget({
    currentUserId: userId ?? null,
    machineId: selectedMachineId,
    localProjectIds: selectedSharingReviewLocalProjectIds,
    machineAccessByMachineId: accessByMachineId,
    localProjectAccessByKey: visibleLocalProjectAccess,
  });
  const selectedSharingReviewProjectKey = selectedMachineId
    ? selectedSharingReviewLocalProjectIds
        .map((localProjectId) => getLocalProjectVisibilityKey(selectedMachineId, localProjectId))
        .find((projectKey) => {
          const access = visibleLocalProjectAccess.get(projectKey);
          return access !== undefined && access.ownerUserId === userId && !access.sharedWithTeam;
        })
    : undefined;
  const sharingReviewRow =
    sharingReviewState.ready && sharingReviewState.active && selectedSharingReviewActionTarget
      ? inboxRows?.find((item) => item.kind === 'sharing_review')
      : undefined;
  const sharingReviewNoticeNode = sharingReviewRow ? (
    <div {...stylex.props(landingStyles.sharingReviewNotice)}>
      <LockKeyhole {...stylex.props(landingStyles.sharingReviewGlyph)} aria-hidden="true" />
      <div {...stylex.props(landingStyles.sharingReviewBody)}>
        <div {...stylex.props(landingStyles.sharingReviewTitle)}>
          {t('inbox.sharingReview.title', 'Review what your team can see')}
        </div>
        <p {...stylex.props(landingStyles.sharingReviewText)}>
          {selectedSharingReviewActionTarget === 'machines'
            ? t(
                'inbox.sharingReview.selectedMachine',
                'The selected machine is private. Share it so your teammates can use it.'
              )
            : t(
                'inbox.sharingReview.selectedProject',
                'A selected project is private. Share it so your teammates can use it.'
              )}
        </p>
        <div {...stylex.props(landingStyles.sharingReviewActions)}>
          {selectedSharingReviewActionTarget ? (
            <button
              type="button"
              {...stylex.props(landingStyles.sharingReviewPrimary)}
              onClick={() => {
                void markInboxItemRead({ itemId: sharingReviewRow._id }).catch((error) =>
                  console.error('Failed to mark sharing review read', error)
                );
                openSettings(
                  selectedSharingReviewActionTarget,
                  selectedMachineId
                    ? selectedSharingReviewActionTarget === 'projects' &&
                      selectedSharingReviewProjectKey
                      ? {
                          machineId: selectedMachineId,
                          projectKey: selectedSharingReviewProjectKey,
                        }
                      : { machineId: selectedMachineId }
                    : undefined
                );
              }}
            >
              {selectedSharingReviewActionTarget === 'machines'
                ? t('inbox.sharingReview.actionDevices', 'Review machines')
                : t('inbox.sharingReview.action', 'Review projects')}
            </button>
          ) : null}
          <button
            type="button"
            {...stylex.props(landingStyles.sharingReviewSecondary)}
            onClick={() =>
              void suppressSharingReview({ itemId: sharingReviewRow._id }).catch((error) =>
                console.error('Failed to suppress sharing review', error)
              )
            }
          >
            {t('inbox.sharingReview.neverRemind', "Don't remind me again")}
          </button>
        </div>
      </div>
      <button
        type="button"
        {...stylex.props(landingStyles.sharingReviewDismiss)}
        onClick={() =>
          void dismissInboxItem({ itemId: sharingReviewRow._id }).catch((error) =>
            console.error('Failed to dismiss sharing review', error)
          )
        }
        aria-label={t('common.dismiss', 'Dismiss')}
      >
        <X {...stylex.props(landingStyles.glyph16)} aria-hidden="true" />
      </button>
    </div>
  ) : null;
  const legacyPiProviders = executorConfigs.filter(
    (config) => isLegacyPiProvider(config) && isOwnVisibleMachine(config.machineId)
  );
  const patchAgentConfig = useSetAtom(cmdPatchAgentConfigAtom);
  const [piMigrationBusy, setPiMigrationBusy] = useState(false);
  const [piMigrationError, setPiMigrationError] = useState(false);
  const migratablePiProviders = legacyPiProviders.filter(({ machineId }) => {
    const machine = machines.get(machineId);
    return (
      machineOwnsAgentConfig(machine) &&
      machineSupportsProtocolCapability(machine, MACHINE_PROTOCOL_CAPABILITIES.builtinPi)
    );
  });
  const canMigratePi = migratablePiProviders.length > 0;
  const confirmPiMigration = async () => {
    if (!runtime || piMigrationBusy || !canMigratePi) return;
    setPiMigrationBusy(true);
    setPiMigrationError(false);
    try {
      for (const config of migratablePiProviders) {
        await patchAgentConfig({
          config,
          patch: () => ({ cliType: 'builtin', agentType: 'pi' }),
        });
      }
    } catch {
      setPiMigrationError(true);
    } finally {
      setPiMigrationBusy(false);
    }
  };
  const e2eeLocalAgentNode =
    runtime?.contentMode === 'e2ee' && localAgentEnabled && isElectron ? (
      <E2eeLocalAgentApproval
        key={`${runtime.accountId}:${runtime.workspaceId}`}
        workspaceId={runtime.workspaceId}
        runtime={nativeE2ee}
        enabled
        localAgentRunning={localAgentRunsWorkspace(localCliState, runtime.workspaceId)}
        askNow={isMoveTarget}
      />
    ) : null;
  const e2eeRecoveryNoticeNode =
    !isEmbedded && runtime?.contentMode === 'e2ee' ? (
      <E2eeRecoveryNotice
        key={`recovery:${runtime.accountId}:${runtime.workspaceId}`}
        workspaceId={runtime.workspaceId}
        accountId={runtime.accountId}
        onSetup={() => openSettings('encryption', { encryptionSection: 'recovery' })}
      >
        {runtime.accountId ? (
          <E2eeNewDeviceNotice
            workspaceId={runtime.workspaceId}
            accountId={runtime.accountId}
            runtime={nativeE2ee}
            memberProfiles={e2eeWorkspacesPort?.memberProfiles}
            onReview={() => openSettings('encryption', { encryptionSection: 'devices' })}
          />
        ) : null}
        {runtime.accountId ? (
          <E2eeAddPhoneNotice
            workspaceId={runtime.workspaceId}
            accountId={runtime.accountId}
            runtime={nativeE2ee}
          />
        ) : null}
      </E2eeRecoveryNotice>
    ) : null;
  // Pi migration and the sharing review are page guidance; an embedded
  // landing keeps only the notices that concern the send itself.
  const landingSharingReviewNoticeNode = isEmbedded ? null : sharingReviewNoticeNode;
  const togglePrivate = async () => {
    if (imageItems.length || fileItems.length) {
      setComposerError(
        t(
          'privateChat.attachments',
          'Remove attachments before switching chat privacy. Your draft is saved.'
        )
      );
      return;
    }
    resetDraftSessionId();
    if (privateDraft) {
      setPrivateDraft(null);
      return;
    }
    if (!selectedAgent || !workspaceId || !nativeE2ee?.preparePrivateConversation) return;
    setPrivateDraft(selectedAgent.machineId);
    setReservingPrivate(true);
    try {
      const id = await nativeE2ee.preparePrivateConversation(workspaceId, selectedAgent.machineId);
      if (!reservePrivateId(id as SessionId, selectedAgent.machineId))
        throw new Error('private_route_unavailable');
    } catch {
      setComposerError(
        t(
          'privateChat.pending',
          'Private keys are not ready. Your draft is saved. Retry when connected.'
        )
      );
    } finally {
      setReservingPrivate(false);
    }
  };
  const privateOption =
    privateDraft ||
    (isE2eeWorkspace &&
      nativeE2ee?.preparePrivateConversation &&
      selectedMachine?.protocolCapabilities?.e2eePrivateSessions) ? (
      <Button
        type="button"
        variant={privateDraft ? 'secondary' : 'ghost'}
        size="small"
        disabled={submitting || reservingPrivate}
        aria-pressed={!!privateDraft}
        onClick={() => void togglePrivate()}
      >
        <LockKeyhole {...stylex.props(composerSurface.glyph14)} aria-hidden="true" />
        {privateDraft
          ? t('privateChat.on', 'Private · You and this machine')
          : t('privateChat.start', 'Start a private chat')}
      </Button>
    ) : null;
  const composerNoticeNode =
    privateOption ||
    mcpSelection.defaultsFailed ||
    e2eeLocalAgentNode ||
    e2eeRecoveryNoticeNode ||
    landingSharingReviewNoticeNode ||
    sessionLimitNoticeNode ||
    (!isEmbedded && canMigratePi) ? (
      <>
        {isEmbedded ? null : (
          <PiProviderMigrationCard
            count={migratablePiProviders.length}
            busy={piMigrationBusy}
            error={piMigrationError}
            canMigrate={canMigratePi}
            onConfirm={() => void confirmPiMigration()}
          />
        )}
        {mcpSelection.defaultsFailed ? (
          <McpDefaultsRecovery
            onRetry={mcpSelection.retryDefaults}
            onSendWithoutMcp={() => void handleSubmit(true)}
            disabled={submitting}
          />
        ) : null}
        {privateOption}
        {/* Encrypted-workspace prompts are cards: keep them apart and off the composer's
            selectors. The stack collapses while every prompt is still deciding to show. */}
        {e2eeLocalAgentNode || e2eeRecoveryNoticeNode ? (
          <div {...stylex.props(landingStyles.e2eeNotices)}>
            {e2eeLocalAgentNode}
            {e2eeRecoveryNoticeNode}
          </div>
        ) : null}
        {landingSharingReviewNoticeNode}
        {sessionLimitNoticeNode}
      </>
    ) : null;

  const mcpAttentionDialogNode = mcpSelection.attention ? (
    <McpSendAttentionDialog
      request={mcpAttentionRequest}
      onCancel={() => setMcpAttentionRequest(null)}
      onOpenSettings={(serverId) => {
        setMcpAttentionRequest(null);
        mcpSelection.attention?.openSettings(serverId as McpServerId);
      }}
      onWithout={() => {
        const request = mcpAttentionRequest;
        setMcpAttentionRequest(null);
        if (!request) return;
        const blocked = new Set(request.issues.map((issue) => issue.serverId));
        void handleSubmit(false, {
          acknowledged: true,
          ids: request.ids.filter((id) => !blocked.has(id)),
        });
      }}
      onContinue={() => {
        const request = mcpAttentionRequest;
        setMcpAttentionRequest(null);
        if (request) void handleSubmit(false, { acknowledged: true, ids: request.ids });
      }}
    />
  ) : null;

  const mobileNewChatSheetContentProps: MobileNewChatSheetContentProps | null = viewportIsMobile
    ? (() => {
        const mobileProjectChoices = getMobileProjectOptions({
          folders: mobileProjectFolders,
          repositories: mobileProjectRepos,
          groups: mobileProjectGroups,
          gitlabRepositories: gitlabSupported ? gitlabProjects : [],
          gitlabMachineId:
            gitlabSupported && scopedMachineId === mobileProjectSelectedMachineId
              ? scopedMachineId
              : null,
          latestMessageAtByGitLabRepo: mobileSheetRecency.byGitLabRepo,
          machineId: mobileProjectSelectedMachineId,
          query: '',
        });
        const mobileInlineProjects = [
          {
            value: 'none',
            label: t('chat.mobileNewChat.noProject', 'No project selected'),
            icon: <CircleSlash2 {...stylex.props(landingStyles.glyph16)} />,
            selection: { kind: 'none' } as UnifiedProjectSelection,
          },
          ...mobileProjectChoices.map((option) => ({
            ...option,
            searchText: option.searchText ?? `${option.label} ${option.description ?? ''}`,
            disabled: Boolean(option.disabledReason),
            icon:
              option.selection.kind === 'group' ? (
                <Folders {...stylex.props(landingStyles.glyph16)} />
              ) : option.selection.kind === 'local' ? (
                <FolderOpen {...stylex.props(landingStyles.glyph16)} />
              ) : option.selection.kind === 'gitlab' ? (
                <GitLabIcon {...stylex.props(landingStyles.glyph16)} />
              ) : (
                <GitHubOwnerAvatarIcon repoFullName={option.selection.repoFullName} />
              ),
          })),
          {
            value: '__add_local__',
            icon: <FolderPlus {...stylex.props(landingStyles.glyph16)} />,
            label: t('chat.contextSwitch.addProject', 'Add a folder'),
            selection: null,
          },
          {
            value: '__connect_github__',
            icon: <ArrowUpRight {...stylex.props(landingStyles.glyph16)} />,
            label: t('repos.connectMore', 'Connect more GitHub projects'),
            selection: null,
          },
          {
            value: '__connect_gitlab__',
            icon: <GitLabIcon {...stylex.props(landingStyles.glyph16)} />,
            label: t('settings.gitHosts.addProject', 'Add a GitLab project'),
            selection: null,
          },
        ];
        const mobileInlineProjectValue =
          getUnifiedProjectSelectionValue(desktopProjectSelection) ?? 'none';
        const mobileInlineValue = (icon: ReactNode, value: string) => (
          <span {...stylex.props(landingStyles.inlineValue)}>
            <span {...stylex.props(landingStyles.inlineIcon)}>{icon}</span>
            <span {...stylex.props(landingStyles.inlineValueText)}>{value}</span>
            <ChevronsUpDown {...stylex.props(landingStyles.inlineChevron)} aria-hidden="true" />
          </span>
        );
        const mobileProjectIcon =
          desktopProjectSelection.kind === 'group' ? (
            <Folders {...stylex.props(landingStyles.glyph16)} />
          ) : desktopProjectSelection.kind === 'local' ? (
            <FolderOpen {...stylex.props(landingStyles.glyph16)} />
          ) : desktopProjectSelection.kind === 'gitlab' ? (
            <GitLabIcon {...stylex.props(landingStyles.glyph16)} />
          ) : desktopProjectSelection.kind === 'github' ? (
            <GitHubOwnerAvatarIcon repoFullName={desktopProjectSelection.repoFullName} />
          ) : (
            <CircleSlash2 {...stylex.props(landingStyles.glyph16)} />
          );
        const mobileLocalGitProject =
          contextType === 'local' && !!selectedLocalProject && activeLocalGitState?.git === true;
        const mobileBranchVisible =
          mobileLocalGitProject ||
          (contextType === 'github' && !!selectedRepo) ||
          Boolean(activeGitLabRepo);
        const mobileBranchLabel = isGitLabBranchMode
          ? (effectiveBranchValue ?? t('chat.branchPlaceholder', 'Branch'))
          : resolveMobileNewChatBranchLabel({
              contextType,
              currentBranch: activeLocalGitState?.git ? activeLocalGitState.currentBranch : null,
              selectedBranch: currentBranch,
              useWorktree: effectiveWorkdirMode === 'worktree',
              labels: {
                local: t('chat.branchLocal'),
                remote: t('chat.branchRemote'),
                placeholder: t('chat.branchPlaceholder', 'Branch'),
              },
            });
        const mobileNewChatSheetContentProps: MobileNewChatSheetContentProps = {
          labels: {
            title: t('chat.mobileNewChat.title', '新建对话'),
            backAriaLabel: t('common.back', 'Back'),
          },
          targetNode: t('chat.mobileNewChat.title', 'New chat'),
          coordinator: MobileInlinePickerCoordinator,
          summary: (
            <div {...stylex.props(landingStyles.inlineSummary)}>
              <MobileInlinePicker
                id="new-machine"
                value={mobileProjectSelectedMachineId}
                options={mobileProjectMachines.map((machine) => ({
                  value: machine.id,
                  label: machine.name,
                  disabled: Boolean(machine.disabledReason),
                  description:
                    machine.disabledReason ??
                    (activeAgentRole && machine.id !== mobileProjectSelectedMachineId
                      ? t(
                          'chat.mobileNewChat.switchClearsRole',
                          'Changing machine clears the selected Role'
                        )
                      : machine.cloud
                        ? `${formatCloudMachineShapeCompactLabel(machine.cloud.shape, t)} · ${formatCloudMachineDisplayStateLabel(machine.cloud.displayState, t)}`
                        : machine.resources
                          ? formatMachineResourceText(
                              machine.resources,
                              t('chat.machineSelector.diskFreeSuffix', 'free')
                            )
                          : undefined),
                }))}
                onChange={(id) => {
                  setRestoreMobileProject(false);
                  if (id !== mobileProjectSelectedMachineId) {
                    if (activeAgentRole) handleAgentRoleSelect(null);
                    handleMachineChange(id);
                  }
                }}
                ariaLabel={t('chat.mobileNewChat.machineLabel', 'Machine')}
                triggerXstyle={landingStyles.inlineTrigger}
                expansionPanelXstyle={landingStyles.inlinePanel}
                triggerContent={mobileInlineValue(
                  mobileSheetSelectedCloudMachine ? (
                    <Cloud {...stylex.props(landingStyles.glyph16)} />
                  ) : (
                    <Monitor {...stylex.props(landingStyles.glyph16)} />
                  ),
                  mobileSheetSelectedCloudMachine
                    ? `${mobileSheetSelectedMachineLabel ?? mobileSheetSelectedCloudMachine.displayName} (${formatCloudMachineShapeCompactLabel(mobileSheetSelectedCloudMachine.shape, t)})`
                    : (mobileSheetSelectedMachineLabel ??
                        t('chat.machineSelector.placeholder', 'Machine'))
                )}
              />
              {mobileSheetSelectedCloudMachine && mobileProjectSelectedMachineId ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="mini"
                  onClick={() =>
                    openSettings('machines', { machineId: mobileProjectSelectedMachineId })
                  }
                >
                  <SlidersHorizontal {...stylex.props(landingStyles.glyph16)} aria-hidden="true" />
                  {t('cloudMachines.openSettingsAction', 'Cloud machine settings')}
                </Button>
              ) : null}
              <MobileInlinePicker
                id="new-project"
                preserveOptionOrder
                value={mobileInlineProjectValue}
                options={mobileInlineProjects}
                onChange={(value) => {
                  setRestoreMobileProject(false);
                  const item = mobileInlineProjects.find((entry) => entry.value === value);
                  if (value === '__add_local__') handleAddLocalProject();
                  else if (value === '__connect_github__') handleConnectGitRepo();
                  else if (value === '__connect_gitlab__') addGitLabProject();
                  else if (item?.selection) handleDesktopProjectChange(item.selection);
                }}
                ariaLabel={t('chat.projectPicker.title', 'Project')}
                searchable
                searchPlaceholder={t('chat.projectPicker.searchPlaceholder', 'Search projects')}
                triggerXstyle={landingStyles.inlineTrigger}
                expansionPanelXstyle={landingStyles.inlinePanel}
                triggerContent={mobileInlineValue(mobileProjectIcon, mobileSheetTargetLabel)}
              />
              {mobileBranchVisible ? (
                <div {...stylex.props(landingStyles.inlineBranchRow)}>
                  {mobileLocalGitProject ? (
                    <div {...stylex.props(landingStyles.inlineWorktree)}>
                      <WorktreeCheckboxPill
                        checked={effectiveWorkdirMode === 'worktree'}
                        onCheckedChange={(checked) =>
                          handleWorkdirModeChange(checked ? 'worktree' : 'local')
                        }
                        loading={worktreeLoading}
                        disabled={!worktreeAvailable || worktreeLoading}
                        disabledReason={worktreeUnavailableReason}
                      />
                    </div>
                  ) : null}
                  <div {...stylex.props(landingStyles.inlineBranchBody)}>
                    <MobileInlinePicker
                      id="new-branch"
                      value={effectiveBranchValue}
                      onChange={handleEffectiveBranchChange}
                      options={mobileSheetBranchOptions}
                      disabled={
                        isBranchDisabled ||
                        (mobileLocalGitProject && effectiveWorkdirMode !== 'worktree')
                      }
                      loading={
                        isGitLabBranchMode
                          ? gitlabRepoBranches.isLoading && gitlabRepoBranches.branches.length === 0
                          : contextType === 'local' &&
                            !selectedLocalBranch &&
                            (loadingLocalGitState || runtimeInitializing)
                      }
                      searchable
                      onOpenChange={contextType === 'local' ? setBranchPickerOpen : undefined}
                      onQueryChange={onBranchSearchQueryChange}
                      disableClientFilter={contextType === 'local' && Boolean(activeBranchQuery)}
                      onReachEnd={branchListHasMore ? onBranchListEnd : undefined}
                      footer={branchListFooter}
                      emptyText={
                        (isGitHubBranchList && searchingRepoBranches) ||
                        (isGitLabBranchMode && gitlabRepoBranches.isLoading)
                          ? t('chat.branchSearching', { defaultValue: 'Searching branches...' })
                          : undefined
                      }
                      ariaLabel={t('chat.branchPlaceholder', 'Branch')}
                      triggerXstyle={landingStyles.inlineBranchTrigger}
                      expansionPanelXstyle={landingStyles.inlinePanel}
                      triggerContent={
                        <>
                          <GitBranch {...stylex.props(landingStyles.inlineBranchGlyph)} />
                          <span {...stylex.props(landingStyles.inlineBranchLabel)}>
                            {mobileBranchLabel}
                          </span>
                          <ChevronsUpDown {...stylex.props(landingStyles.inlineBranchChevron)} />
                        </>
                      }
                    />
                  </div>
                </div>
              ) : null}
              {embedding?.accessory}
            </div>
          ),
          composer: (
            <ErrorBoundary
              name="MobileNewChatSheetComposer"
              variant="section"
              resetKeys={[workspaceId, workspaceSlug, contextType, mobileNewChatOpen]}
            >
              <div {...stylex.props(landingStyles.inlineComposer)}>
                <input
                  ref={attachmentInputRef}
                  type="file"
                  multiple
                  {...stylex.props(landingStyles.hidden)}
                  onChange={handleAttachmentInputChange}
                />
                {composerNoticeNode ? (
                  <div {...stylex.props(landingStyles.inlineNotice)}>{composerNoticeNode}</div>
                ) : null}
                <ChatComposer
                  tone={tone}
                  variant="session"
                  autoResize
                  xstyle={landingStyles.minHeightZero}
                  mentionSource={mentionSource}
                  botMentionScope="direct"
                  availableCommands={availableCommands}
                  skillAgent={skillAgent}
                  promptId={embeddedSurface?.promptId ?? MOBILE_NEW_CHAT_PROMPT_ID}
                  promptRef={promptTextareaRef}
                  promptValue={submitting ? '' : prompt}
                  onPromptChange={setPrompt}
                  onPromptKeyDown={handlePromptKeyDown}
                  onPromptPaste={handlePromptPaste}
                  onImageDrop={submitting ? undefined : handleImageDrop}
                  imageDropDisabled={submitting}
                  promptPlaceholder={promptPlaceholder}
                  compactPlaceholderName={activeAgentRole?.name ?? selectedConfig?.name ?? null}
                  promptDisabled={submitting}
                  preservePromptFocus={usesMobileKeyboardAction}
                  promptRows={2}
                  maxRows={11}
                  promptEnterKeyHint={promptEnterKeyHint}
                  focusOnContainerClick
                  pastedTextDrafts={submitting ? [] : pastedTextDrafts}
                  onPastedTextDraftsChange={submitting ? undefined : setPastedTextDrafts}
                  onMentionRangesChange={submitting ? undefined : handleMentionRangesChange}
                  mentionActionsRef={mentionActionsRef}
                  persistedMentions={persistedMentionRanges}
                  draftKey={chatLandingDraftKey}
                  imageItems={submitting ? [] : imageItems}
                  attachmentAddDisabled={submitting || (!canAddMoreImages && !canAddMoreFiles)}
                  onAttachmentAddClick={handleOpenAttachmentPicker}
                  onImageRemove={submitting ? undefined : handleRemoveImage}
                  onImageRetry={submitting ? undefined : handleRetryImage}
                  fileItems={submitting ? [] : fileItems}
                  onFileRemove={submitting ? undefined : handleRemoveFile}
                  onFileRetry={submitting ? undefined : handleRetryFile}
                  mcp={mcpSelection.menu}
                  footerSelector={mobileSheetFooterSelectorNode}
                  statusMessage={visibleComposerStatus?.message}
                  statusTone={visibleComposerStatus?.tone}
                  primaryAction={
                    <Button
                      type="button"
                      icon
                      variant="primary"
                      size="medium"
                      shape="pill"
                      onClick={() => {
                        void handleSubmit();
                      }}
                      onMouseDown={(event) => event.preventDefault()}
                      disabled={submitDisabled}
                      data-testid="composer-send"
                      aria-label={submitDisabled ? t('chat.submitting') : t('chat.send')}
                    >
                      {submitting ? (
                        <Spinner size="small" />
                      ) : (
                        <ArrowUp {...stylex.props(landingStyles.glyph16)} />
                      )}
                    </Button>
                  }
                />
              </div>
            </ErrorBoundary>
          ),
        };

        return mobileNewChatSheetContentProps;
      })()
    : null;

  const mobileNewChatSheetNode =
    isMobile && mobileNewChatSheetContentProps ? (
      <MobileNewChatSheet
        open={mobileNewChatOpen}
        onOpenChange={(open) => {
          setMobileNewChatOpen(open);
          if (!open) {
            setMobileCreatedSessionId(null);
            setRestoreMobileProject(false);
          }
        }}
        {...mobileNewChatSheetContentProps}
      />
    ) : null;

  if (isMobile && mobileProjectContext) {
    return (
      <>
        {mobileNewChatSheetNode}
        <MobileProjectScreen
          project={mobileProjectContext}
          conversations={visibleProjectConversations}
          filterPills={mobileProjectFilterPills}
          /* The project page always renders chats from a single
             project, so grouping is force-pinned to `none` regardless
             of `chatViewMode` (which is the home tab's view-mode atom
             — leaving project grouping on inside a single project
             would render a one-bucket list with a redundant heading). */
          chatGroupBy="none"
          chatGroupLabels={{
            [PINNED_BUCKET_ID]: t('chat.mobileHome.groupLabels.pinned', 'Pinned'),
            [NO_PROJECT_BUCKET_ID]: t('chat.mobileHome.groupLabels.chat', '对话'),
          }}
          labels={{
            backAriaLabel: t('common.back', 'Back'),
            searchAriaLabel: t('common.search', '搜索'),
            archiveToggleLabel: t('chat.mobileHome.archiveToggleLabel', '归档'),
            searchPlaceholder: t('chat.mobileProject.searchPlaceholder', '搜索对话'),
            clearSearchAriaLabel: t('common.clear', '清空'),
            archivedConversationsHeading: t('chat.mobileHome.archivedChatsHeading', '归档对话'),
            archiveSelection: {
              selectedCount: (count) =>
                t('chat.mobileHome.archiveSelection.selectedCount', '已选 {{count}}', {
                  count,
                }),
              cancel: t('common.cancel', '取消'),
              deleteAction: t('common.delete', '删除'),
              confirmTitle: t('chat.mobileHome.archiveSelection.confirmTitle', '彻底删除归档对话'),
              confirmDescription: t(
                'chat.mobileHome.archiveSelection.confirmDescription',
                '将永久删除选中的 {count} 个对话，此操作不可恢复。'
              ),
              confirmDelete: t('chat.mobileHome.archiveSelection.confirmDelete', '彻底删除'),
            },
            emptyConversations: t('chat.mobileProject.emptyConversations', '没有匹配的对话'),
            chatTab: t('chat.mobileProject.chatTab', '对话'),
            filesTab: t('chat.mobileProject.filesTab', '文件'),
            settingsTab: t('chat.mobileProject.settingsTab', '设置'),
            newChatAriaLabel: t('chat.mobileProject.newChatAriaLabel', '新建对话'),
            settingsTabPlaceholderTitle: t('chat.mobileProject.settingsTab', '设置'),
            settingsTabPlaceholderBody: t('chat.mobileProject.settingsComingSoon', '即将上线'),
          }}
          onBack={handleMobileProjectBack}
          onConversationSelect={handleMobileProjectConversationSelect}
          onConversationTogglePin={handleMobileChatTogglePin}
          onConversationArchive={handleMobileChatArchive}
          onConversationRestore={handleMobileChatRestore}
          onConversationPermanentDelete={handleMobileChatPermanentDelete}
          statusCommands={mobileStatusCommands}
          statusWritable={statusViewWritable}
          statusPreferable={statusViewPreferable}
          onMarkSectionRead={handleMobileMarkSectionRead}
          onArchiveSettled={handleMobileArchiveSettled}
          onArchiveProjectChats={handleMobileArchiveProjectChats}
          onNewChatInProject={handleMobileNewChatInProject}
          canCreateChat={statusViewWritable}
          onConversationSetParent={handleMobileSetParentConversation}
          /* New-chat chip uses the same sheet the home page opens. The
             sheet reads the current project context from chat-landing
             state, so it lands preselected without needing extra
             props. */
          onNewChat={() => {
            setRestoreMobileProject(false);
            setMobileNewChatOpen(true);
          }}
          showArchived={mobileProjectShowArchived}
          onShowArchivedToggle={() => setMobileProjectShowArchived((prev) => !prev)}
          /* The Files tab shares the project header: it renders the
             breadcrumb from the browser's current path and pops levels
             through the imperative handle. */
          fileNavSegments={mobileFileNavSegments}
          onFileNavBack={() => mobileFileBrowserRef.current?.goBack()}
          filesTabContent={({ onScrollActivity, bottomTabBarVisible }) => (
            <Suspense fallback={null}>
              <MobileProjectFileBrowser
                key={mobileProjectFileProviderKey ?? 'no-provider'}
                ref={mobileFileBrowserRef}
                provider={mobileProjectFileProvider}
                onPathChange={setMobileFileNavSegments}
                onScrollActivity={onScrollActivity}
                bottomTabBarVisible={bottomTabBarVisible}
                message={
                  mobileProjectFileProvider
                    ? undefined
                    : t('workspace.projects.filesUnavailable', 'Files are unavailable.')
                }
              />
            </Suspense>
          )}
          /* Both project kinds get a real per-project Settings tab. Local
             projects expose team-share + ACP history sync + worktree
             scripts; GitHub repos expose the repo-level worktree setup +
             cleanup scripts. */
          settingsTabContent={
            mobileProjectContext.kind === 'local' ? (
              <MobileLocalProjectSettings
                machineId={mobileProjectContext.machineId}
                projectId={mobileProjectContext.projectId}
                onRemoved={handleMobileProjectBack}
                intro={
                  <MobileProjectEditSection
                    seedSourceKey={`local:${mobileProjectContext.machineId}:${mobileProjectContext.projectId}`}
                    seedName={mobileProjectContext.name}
                  />
                }
              />
            ) : (
              <MobileGithubProjectSettings
                repoFullName={mobileProjectContext.fullName}
                intro={
                  <MobileProjectEditSection
                    seedSourceKey={`github:${mobileProjectContext.fullName.toLowerCase()}`}
                    seedName={mobileProjectContext.name}
                  />
                }
              />
            )
          }
        />
      </>
    );
  }

  const hasE2eeRemoteMachinePairingRuntime =
    isE2eeWorkspace && machinePairingUnavailableReason === null;

  if (isMobile) {
    return (
      <>
        {scanToJoin.dialog}
        <MobileHomeScreen
          workspace={mobileHomeWorkspace}
          workspaceOptions={mobileHomeWorkspaceOptions}
          machines={mobileHomeMachines}
          inboxItems={mobileInboxItems}
          inboxLoading={showMobileInbox && inboxRows === undefined}
          onInboxItemSelect={handleMobileInboxItemSelect}
          onInboxItemDismiss={handleMobileInboxItemDismiss}
          connectionUiState={mobileHomeConnectionUiState}
          isInitialDataLoading={isInitialDataLoading}
          onPullToRefresh={handleMobileHomePullToRefresh}
          selectedTab={effectiveMobileHomeTab}
          showInboxTab={showMobileInbox}
          selectedProjectsSubTab={selectedProjectsSubTab}
          onProjectsSubTabSelect={handleMobileHomeProjectsSubTabSelect}
          onAddLocalProject={() => openAddProjectDialog()}
          onAddGitHubRepository={handleConnectGitRepo}
          localProjects={mobileHomeLocalProjects}
          recentLocalProjects={mobileHomeRecentLocalProjects}
          githubRepositories={mobileHomeGitHubRepositories}
          recentGitHubRepos={mobileHomeRecentGitHubRepos}
          chats={mobileHomeChats}
          chatFilterPills={chatFilterPills}
          chatGroupBy={chatViewMode}
          hasActiveChatFilters={hasActiveChatFilters}
          onClearChatFilters={handleClearChatFilters}
          labels={{
            switchWorkspace: t('organization.switchWorkspace', 'Switch workspace'),
            connectionBanner: {
              loading: t('chat.mobileHome.connectionBanner.loading', '连接中…'),
              reconnecting: t('chat.mobileHome.connectionBanner.reconnecting', '正在重连…'),
              offline: t('chat.mobileHome.connectionBanner.offline', '离线'),
              recovered: t('chat.mobileHome.connectionBanner.recovered', '已连接'),
              refreshing: t('chat.mobileHome.connectionBanner.refreshing', '刷新中…'),
            },
            pullToRefresh: t('chat.mobileHome.pullToRefresh', '下拉刷新'),
            releaseToRefresh: t('chat.mobileHome.releaseToRefresh', '释放刷新'),
            inboxTab: t('chat.contextSwitch.inbox', 'Inbox'),
            inboxPlaceholder: t('chat.mobileHome.inboxPlaceholder', 'No new notifications'),
            inboxLoading: t('common.loading', 'Loading...'),
            inboxDismissAriaLabel: t('common.dismiss', 'Dismiss'),
            privateLabel: t('sharing.private', 'Private'),
            privateHelpAriaLabel: t(
              'sharing.privateHelpAriaLabel',
              'Learn about private resources'
            ),
            privateHelpTitle: t(
              'sharing.privateHelpTitle',
              'Private resources are only visible to you'
            ),
            privateHelpDescription: t(
              'sharing.privateHelpDescription',
              'Private machines, local projects, and their conversations are hidden from teammates. Share a machine in device settings or a project in project settings.'
            ),
            privateHelpClose: t('sharing.privateHelpClose', 'Got it'),
            projectsTab: t('chat.contextSwitch.projects', '项目'),
            localTab: t('chat.contextSwitch.localProjects', 'Local'),
            githubTab: t('chat.contextSwitch.github', 'GitHub'),
            addProjectMenu: t('chat.contextSwitch.addProjectMenu', 'Add project'),
            addLocalProject: t('chat.contextSwitch.addProject', 'Add a folder'),
            addLocalProjectHint: t(
              'chat.contextSwitch.addLocalProjectHint',
              'Browse the machine and pick a folder'
            ),
            addGitHubRepository: t('chat.contextSwitch.addGitHubRepo', 'Add a GitHub repository'),
            addGitHubRepositoryHint: t(
              'chat.contextSwitch.addGitHubRepoHint',
              'Connect a GitHub repository'
            ),
            chatTab: t('chat.contextSwitch.chat', 'Chat'),
            schedulesTab: t('schedules.title', 'Schedules'),
            newSchedule: t('schedules.new', 'New schedule'),
            recentProjectsHeading: t('chat.mobileHome.recentProjectsHeading', '最近常用'),
            todayEntry: t('today.nav', 'Today'),
            settingsTab: t('settings.title', 'Settings'),
            projectRemoving: t('sidebar.localProjects.remove.removing', 'Removing…'),
            projectRemovalWaiting: t(
              'sidebar.localProjects.remove.waitingForDevice',
              'Waiting for device…'
            ),
            archiveToggleLabel: t('chat.mobileHome.archiveToggleLabel', '归档'),
            filterBarToggleLabel: t('chat.mobileHome.filterBarToggleLabel', '过滤器'),
            newChatAriaLabel: t('chat.mobileHome.newChatAriaLabel', '新建对话'),
            searchAriaLabel: t('common.search', '搜索'),
            clearSearchAriaLabel: t('common.clear', '清空'),
            /* The home screen otherwise falls back to hard-coded
               Chinese inside `defaultSearchPlaceholder`. Pick the
               right localized placeholder per tab here so the search
               input copy participates in i18n like everything else. */
            searchPlaceholder:
              selectedMobileHomeTab === 'inbox'
                ? t('chat.mobileHome.searchPlaceholderInbox', 'Search')
                : selectedMobileHomeTab === 'chat'
                  ? t('chat.mobileHome.searchPlaceholderChat', 'Search conversations')
                  : selectedMobileHomeTab === 'schedules'
                    ? t('schedules.search', 'Search schedules')
                    : selectedProjectsSubTab === 'github'
                      ? t('chat.mobileHome.searchPlaceholderGithub', 'Search repositories')
                      : t('chat.mobileHome.searchPlaceholderLocal', 'Search projects'),
            recentReposHeading: t('chat.mobileHome.recentReposHeading', '最近常用'),
            recentLocalProjectsHeading: t('chat.mobileHome.recentLocalProjectsHeading', '最近常用'),
            allLocalProjectsHeading: t('chat.mobileHome.allLocalProjectsHeading', '全部项目'),
            allGitHubReposHeading: t('chat.mobileHome.allGitHubReposHeading', '全部仓库'),
            archivedChatsHeading: t('chat.mobileHome.archivedChatsHeading', '归档对话'),
            archiveSelection: {
              selectedCount: (count) =>
                t('chat.mobileHome.archiveSelection.selectedCount', '已选 {{count}}', {
                  count,
                }),
              cancel: t('common.cancel', '取消'),
              deleteAction: t('common.delete', '删除'),
              confirmTitle: t('chat.mobileHome.archiveSelection.confirmTitle', '彻底删除归档对话'),
              confirmDescription: t(
                'chat.mobileHome.archiveSelection.confirmDescription',
                '将永久删除选中的 {count} 个对话，此操作不可恢复。'
              ),
              confirmDelete: t('chat.mobileHome.archiveSelection.confirmDelete', '彻底删除'),
            },
            /* Project mode: only the no-project catch-all needs a
               label (others use `projectLabel`). Date mode: named
               buckets; older months format via Intl in the list. */
            chatGroupLabels: {
              [PINNED_BUCKET_ID]: t('chat.mobileHome.groupLabels.pinned', 'Pinned'),
              [NO_PROJECT_BUCKET_ID]: t('chat.mobileHome.groupLabels.chat', '对话'),
              [DATE_BUCKET_TODAY]: t('chat.mobileHome.groupLabels.today', 'Today'),
              [DATE_BUCKET_YESTERDAY]: t('chat.mobileHome.groupLabels.yesterday', 'Yesterday'),
              [DATE_BUCKET_THIS_WEEK]: t('chat.mobileHome.groupLabels.thisWeek', 'This Week'),
              [DATE_BUCKET_THIS_MONTH]: t('chat.mobileHome.groupLabels.thisMonth', 'This Month'),
              [DATE_BUCKET_UNKNOWN]: t('chat.mobileHome.groupLabels.older', 'Older'),
            },
            emptyLocalProjects: t(
              'chat.mobileHome.emptyLocalProjectsAllMachines',
              '当前 workspace 还没有任何本地项目'
            ),
            emptyGitHubProjects: t(
              'chat.mobileHome.emptyGitHubProjects',
              '当前 workspace 没有已授权的 GitHub 仓库'
            ),
            emptySearch: t('chat.mobileHome.emptySearch', '没有匹配的结果'),
            emptyChats: t('chat.mobileHome.emptyChatsAllMachines', '当前 workspace 还没有任何对话'),
            emptyFilteredChats: t('chat.mobileHome.emptyFilteredChats', '当前过滤条件下没有对话'),
            clearChatFilters: t('chat.mobileHome.clearFilters', '清除所有过滤'),
            /* First-run guide (no machines + no chats): the user installed
               the mobile app before ever connecting a computer, so walk them
               through the two ways to connect one — the standalone installer
               one-liner on any machine, or the desktop app on their computer.
               The mobile app can't run agents itself — and the phone never
               opens the download page: both CTAs hand the command/link to the
               computer via share sheet or clipboard instead. */
            onboarding: isE2eeWorkspace
              ? {
                  title: t('e2ee.remoteMachine.title', 'Remote machine pairing'),
                  description: t(
                    'e2ee.remoteMachine.description',
                    'Connect a machine to this encrypted workspace. Run the command only on the machine you intend to authorize.'
                  ),
                  commandHeading: t(
                    'e2ee.remoteMachine.disclosure',
                    'Connect a remote server or CLI machine'
                  ),
                  commandHint: t(
                    'e2ee.remoteMachine.commandHelp',
                    'Expires in 30 minutes. You can resume by running the same command. Never send it to an untrusted machine.'
                  ),
                  encryptedActionLabel: hasE2eeRemoteMachinePairingRuntime
                    ? t('e2ee.remoteMachine.create', 'Create connection command')
                    : t('settings.tabs.workspaceGeneral', 'General'),
                  nextStepsHeading: t(
                    'chat.mobileHome.onboarding.nextStepsHeading',
                    'Once a machine is online'
                  ),
                  nextStepMachine: t(
                    'e2ee.remoteMachine.status.ready',
                    'Paired. The machine verified approval and installed the current workspace key.'
                  ),
                  nextStepProject: t(
                    'chat.mobileHome.onboarding.nextStepProject',
                    'Add a project folder on it from Projects → +.'
                  ),
                  nextStepAgent: t(
                    'chat.mobileHome.onboarding.nextStepAgent',
                    'Pick an agent in Settings → AI Providers, then send your first task.'
                  ),
                }
              : {
                  title: t('chat.mobileHome.onboarding.title', 'Connect a machine to start'),
                  description: t(
                    'chat.mobileHome.onboarding.description',
                    'Agents run on a computer you own — this app is mission control.'
                  ),
                  commandHeading: t(
                    'chat.mobileHome.onboarding.commandHeading',
                    'One command — macOS / Linux'
                  ),
                  command: buildDaemonInstallCommands().command,
                  commandHint: t(
                    'chat.mobileHome.onboarding.commandHint',
                    'Run the installer on a macOS/Linux server, VM, or computer. Node.js is included. It prints a sign-in link you can open on this phone.'
                  ),
                  copyCommandLabel: t('chat.mobileHome.onboarding.copyCommand', 'Copy command'),
                  shareCommandLabel: t(
                    'chat.mobileHome.onboarding.shareCommand',
                    'Send to computer'
                  ),
                  desktopHeading: t(
                    'chat.mobileHome.onboarding.desktopHeading',
                    'Or on your computer'
                  ),
                  desktopHint: t(
                    'chat.mobileHome.onboarding.desktopHint',
                    'Install the desktop app and sign in — it starts the agent runtime automatically.'
                  ),
                  shareDownloadLabel: t(
                    'chat.mobileHome.onboarding.shareDownload',
                    'Send to computer'
                  ),
                  copyDownloadLabel: t(
                    'chat.mobileHome.onboarding.copyDownload',
                    'Copy download link'
                  ),
                  nextStepsHeading: t(
                    'chat.mobileHome.onboarding.nextStepsHeading',
                    'Once a machine is online'
                  ),
                  nextStepMachine: t(
                    'chat.mobileHome.onboarding.nextStepMachine',
                    'It shows up in this workspace automatically.'
                  ),
                  nextStepProject: t(
                    'chat.mobileHome.onboarding.nextStepProject',
                    'Add a project folder on it from Projects → +.'
                  ),
                  nextStepAgent: t(
                    'chat.mobileHome.onboarding.nextStepAgent',
                    'Pick an agent in Settings → AI Providers, then send your first task.'
                  ),
                },
          }}
          onWorkspaceMenuOpen={
            multiWorkspaceAvailable ? () => setMobileWorkspaceSheetOpen(true) : undefined
          }
          onTabSelect={handleMobileHomeTabSelect}
          onLocalProjectSelect={handleMobileHomeLocalProjectSelect}
          onGitHubRepositorySelect={handleMobileHomeGitHubRepositorySelect}
          onChatSelect={handleMobileHomeChatSelect}
          onChatTogglePin={handleMobileChatTogglePin}
          chatStatusCommands={mobileStatusCommands}
          chatStatusWritable={statusViewWritable}
          chatStatusPreferable={statusViewPreferable}
          chatScopeHiddenCounts={mobileScopeHiddenCounts}
          onMarkSectionRead={handleMobileMarkSectionRead}
          onArchiveSettled={handleMobileArchiveSettled}
          onArchiveProjectChats={handleMobileArchiveProjectChats}
          onNewChatInProject={handleMobileNewChatInProject}
          canCreateChat={statusViewWritable}
          onChatArchive={handleMobileChatArchive}
          onChatSetParentConversation={handleMobileSetParentConversation}
          onChatAddToToday={
            runtime && currentUser?.id
              ? (chatId) => {
                  const userId = currentUser.id;
                  void appendSessionToToday({
                    todayPages: runtime.todayPages,
                    userId,
                    sessionId: chatId as SessionId,
                  })
                    .then(() => {
                      toast.success(t('today.mobile.addedToToday', 'Added to Today'), {
                        action: {
                          label: t('today.mobile.viewToday', 'View'),
                          onClick: () => openToday({ workspaceSlug, sameWorkspace: true }),
                        },
                      });
                    })
                    .catch((error: unknown) => {
                      toast.error(error instanceof Error ? error.message : String(error));
                    });
                }
              : undefined
          }
          onChatRestore={handleMobileChatRestore}
          onChatPermanentDelete={handleMobileChatPermanentDelete}
          onTodayOpen={() => openToday({ workspaceSlug, sameWorkspace: true })}
          onSettingsOpen={() => {
            void navigate({
              to: '/$workspaceName/settings',
              params: { workspaceName: workspaceSlug },
              search: { from: getAppCurrentPathWithSearch() },
            });
          }}
          /* New-chat chip opens the bottom-sheet composer. Stays on the
             home screen behind the overlay so the user can cancel and
             return to the project / chat list without navigation. */
          onNewChat={() => {
            setRestoreMobileProject(
              !prompt.trim() && imageItems.length === 0 && fileItems.length === 0
            );
            setMobileNewChatOpen(true);
          }}
          showArchived={mobileHomeShowArchived}
          onShowArchivedToggle={() => setMobileHomeShowArchived((prev) => !prev)}
          /* The localized download URL is the payload the guide's share/copy
             actions hand to the user's computer — the phone never opens it. */
          onboardingDownloadUrl={getDownloadPageUrl(i18n.resolvedLanguage ?? i18n.language)}
          onOnboardingConnectMachine={
            isE2eeWorkspace
              ? () => {
                  if (hasE2eeRemoteMachinePairingRuntime) {
                    openMachinePairing();
                  } else {
                    void navigate({
                      to: '/$workspaceName/settings/workspace',
                      params: { workspaceName: workspaceSlug },
                    });
                  }
                }
              : undefined
          }
        />
        {multiWorkspaceAvailable ? (
          <>
            <MobileWorkspaceSwitcherSheet
              open={mobileWorkspaceSheetOpen}
              onOpenChange={setMobileWorkspaceSheetOpen}
              userEmail={currentUser?.email ?? null}
              workspaces={mobileHomeWorkspaceOptions}
              onSelect={handleMobileHomeWorkspaceSelect}
              onScanToJoin={scanToJoin.open}
              /* "Create Workspace" pops the dedicated mobile create sheet
                 below — it's a 2-field form (name + slug), so a focused
                 bottom-sheet beats a full-screen settings detour. The
                 switcher closes first (via its own onOpenChange) so the
                 create sheet appears in a clean stack. "Invite members"
                 still routes to settings since that surface owns the
                 actual invite-link / member-list UI. */
              onCreateWorkspace={() => {
                setMobileCreateWorkspaceOpen(true);
              }}
              onInviteMembers={() => {
                void navigate({
                  to: '/$workspaceName/settings/people',
                  params: { workspaceName: workspaceSlug },
                });
              }}
              labels={{
                title: t('organization.switchWorkspace', '切换工作空间'),
                workspacesHeading: t('organization.workspaces', 'Workspaces'),
                scanToJoin: t('e2ee.scanJoin.action'),
                createWorkspace: t('organization.createNew', 'Create Workspace'),
                inviteMembers: t('organization.inviteMembers', 'Invite members'),
              }}
            />
            <MobileCreateWorkspaceSheet
              open={mobileCreateWorkspaceOpen}
              onOpenChange={setMobileCreateWorkspaceOpen}
              onCreated={(createdSlug) => {
                void navigate({
                  to: '/$workspaceName/chat',
                  params: { workspaceName: createdSlug },
                });
              }}
            />
          </>
        ) : null}
        {mobileNewChatSheetNode}
        {mcpAttentionDialogNode}
        <AddLocalProjectDialogContainer
          open={addProjectOpen}
          onOpenChange={handleAddProjectOpenChange}
          initialMachineId={addProjectInitialMachineId}
          onAdded={handleLocalProjectAdded}
          onLocated={handleLocalProjectAdded}
        />
      </>
    );
  }

  return (
    <>
      {embeddedMobile && mobileNewChatSheetContentProps ? (
        <MobileNewChatSheet
          {...mobileNewChatSheetContentProps}
          open
          onOpenChange={() => embedding?.onCancel?.()}
          labels={{ title: embedding?.title, closeAriaLabel: t('common.close', 'Close') }}
          targetNode={embedding?.title}
          presentation="sheet"
        />
      ) : (
        <>
          <input
            ref={attachmentInputRef}
            type="file"
            multiple
            {...stylex.props(landingStyles.hidden)}
            onChange={handleAttachmentInputChange}
          />
          <ChatLandingView
            tone={tone}
            isMobile={isMobile}
            layout={isEmbedded ? 'dialog' : 'page'}
            promptId={embeddedSurface?.promptId}
            navRootRef={keyboardNavRef}
            botMentionScope="direct"
            mentionSource={mentionSource}
            availableCommands={availableCommands}
            skillAgent={skillAgent}
            title={title}
            topNotice={
              isEmbedded ? null : (
                <ErrorBoundary name="ChatLandingAnnualReviewPill" variant="inline">
                  <AnnualReviewCompactPillHost
                    hasLandingHint={hintType != null}
                    hasComposerNotice={composerNoticeNode != null}
                    hasActiveDraft={
                      prompt.trim().length > 0 || imageItems.length > 0 || fileItems.length > 0
                    }
                  />
                </ErrorBoundary>
              )
            }
            ambient={
              <HomeDashboardHost
                usageOptions={homeWeekUsageOptions}
                composerAgentId={selectedConfig?.id ?? null}
                onOpenSession={handleOpenHomeSession}
              />
            }
            cornerAccessory={
              isEmbedded ? null : (
                <LandingCornerAccessoryHost
                  tone={tone}
                  hasLandingHint={hintType != null}
                  hasComposerNotice={composerNoticeNode != null}
                  hasActiveDraft={
                    prompt.trim().length > 0 || imageItems.length > 0 || fileItems.length > 0
                  }
                />
              )
            }
            promptValue={prompt}
            onPromptChange={setPrompt}
            onPromptKeyDown={handlePromptKeyDown}
            onPromptPaste={handlePromptPaste}
            onImageDrop={handleImageDrop}
            promptPlaceholder={promptPlaceholder}
            compactPlaceholderName={activeAgentRole?.name ?? selectedConfig?.name ?? null}
            promptEnterKeyHint={promptEnterKeyHint}
            promptRef={promptTextareaRef}
            pastedTextDrafts={pastedTextDrafts}
            onPastedTextDraftsChange={setPastedTextDrafts}
            onMentionRangesChange={handleMentionRangesChange}
            mentionActionsRef={mentionActionsRef}
            persistedMentions={persistedMentionRanges}
            draftKey={chatLandingDraftKey}
            imageItems={imageItems}
            attachmentAddDisabled={submitting || (!canAddMoreImages && !canAddMoreFiles)}
            onAttachmentAddClick={handleOpenAttachmentPicker}
            onImageRemove={handleRemoveImage}
            onImageRetry={handleRetryImage}
            fileItems={fileItems}
            onFileRemove={handleRemoveFile}
            onFileRetry={handleRetryFile}
            mcp={mcpSelection.menu}
            slashHub={desktopSlashHubController}
            topSelector={
              isEmbedded ? (
                topSelectorNode
              ) : (
                <div {...stylex.props(landingStyles.topSelector)}>{topSelectorNode}</div>
              )
            }
            footerSelector={footerSelectorNode}
            bottomBar={bottomBarNode}
            composerNotice={composerNoticeNode}
            composerStatusMessage={visibleComposerStatus?.message}
            composerStatusTone={visibleComposerStatus?.tone}
            submitDisabled={submitDisabled}
            submissionPending={submitting}
            onSubmit={() => {
              void handleSubmit();
            }}
            submitLabel={embedding?.submitLabel ?? t('chat.send')}
            submittingLabel={t('chat.submitting')}
            onCancel={embedding?.onCancel}
            cancelLabel={t('common.cancel', 'Cancel')}
            hintType={hintType}
            noMachineVariant={isElectron ? 'daemon-starting' : 'download-client'}
            hintDownloadClientTitle={t('chat.cliHint.downloadClientTitle')}
            hintDownloadClientMessage={t('chat.cliHint.downloadClient')}
            hintDownloadClientLabel={t('chat.cliHint.downloadClientButton')}
            hintDaemonStartingTitle={t('chat.cliHint.daemonStartingTitle')}
            hintDaemonStartingMessage={t('chat.cliHint.daemonStarting')}
            hintReportBugLabel={t('chat.cliHint.reportBug')}
            hintNoAgentConfigMessage={t('chat.cliHint.noAgentConfig')}
            hintSetupLodyAgentLabel={t('chat.cliHint.setupLodyAgent', 'Set up Lody Agent')}
            hintGoToSettingsLabel={t('chat.cliHint.goToSettings')}
            hintDiscordMessage={t(
              'chat.cliHint.discordMessage',
              'Have questions? Join our Discord community for help.'
            )}
            hintDiscordLabel={t('chat.cliHint.discordLink', 'Discord')}
            onDownloadClient={handleDownloadClient}
            onReportBug={handleReportBug}
            onSetupLodyAgent={lodyAgentEnabled ? handleSetupLodyAgent : undefined}
            onGoToAgentSettings={handleGoToAgentSettings}
            onOpenMobileDrawer={() => openMobileDrawer(true)}
            leftSidebarExpandSlot={
              !isMobile ? (
                <CollapsedSidebarHistoryControls
                  className={stylex.props(landingStyles.nonShrinking).className}
                />
              ) : null
            }
            resetKeys={[workspaceId, workspaceSlug, contextType, isMobile]}
            errorLabels={{
              somethingWentWrong: t('common.somethingWentWrong', 'Something went wrong'),
              composerCrashed: t(
                'chat.composerCrashed',
                'The chat composer failed to render. Your draft is preserved below.'
              ),
              tryAgain: t('common.tryAgain', 'Try again'),
              unavailable: t('common.unavailable', 'Unavailable'),
            }}
          />
        </>
      )}
      {mcpAttentionDialogNode}
      <AddLocalProjectDialogContainer
        open={addProjectOpen}
        onOpenChange={handleAddProjectOpenChange}
        initialMachineId={addProjectInitialMachineId}
        onAdded={handleLocalProjectAdded}
        onLocated={handleLocalProjectAdded}
      />
      <AgentRoleEditorDialog {...agentRoleEditorDialogProps} source="chat_landing" />
    </>
  );
}
