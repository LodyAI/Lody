import { tooltip } from '@lody/ui/tooltip/tooltip.tokens.stylex';
import { PluginProjectMenu, NativePluginRow } from '../plugins/shell-surfaces';
import {
  isSidebarBucketCollapsed,
  sidebarIdleSessionIds,
  sidebarWokenSessionIds,
} from '@/lib/sidebar-status-group';
import { isListedEncryptedWorkspace } from '@/components/e2ee/encrypted-workspace-mark';
import { useWorkspaceMembers } from '@/hooks/use-workspace-members';
import { E2eeMachineWindowPill, E2eeOfflineSummary } from '@/components/e2ee-offline-window';
import { useMySessionScope } from '@/hooks/use-visible-session-metas';
import {
  isSessionInTaskMachineFilter,
  isSessionInTaskOwnerFilter,
  resolveSessionVisibilityState,
  resolveTaskMachineFilter,
  resolveTaskOwnerFilter,
  selectSidebarFilterMachines,
  toggleTaskMachineSelection,
  toggleTaskOwnerSelection,
} from '@/lib/session-visibility';
import { E2eeDeviceRequestsButton } from '@/components/pages/e2ee-automatic-pairing';
import { E2eeSettingsIcon } from './settings/e2ee/security-state';
import { openSessionOnModifiedClick } from '@/lib/desktop-window';
import { buildSessionLink } from '@lody/shared/session-link';
import { jsonValueEqual } from '@/lib/json-value-equal';
import { useLatestRef } from '@/hooks/use-latest-ref';
import {
  sidebarRowValueEqual,
  toSidebarRowSharing,
  useStableSidebarEntries,
  useStableSidebarRows,
  useStableValue,
} from '@/lib/sidebar-row-identity';
import { usePostHog } from '@/lib/posthog-context';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { SessionWindowMenuItem } from './session-window-menu-item';
import { SIDEBAR_ROW_LINE_CLASS, sidebarSurface } from './sidebar-surface';
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { startSessionMentionDrag } from '@/lib/session-mention-drag';
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useSidebarKeyboardNav } from '@/hooks/use-sidebar-keyboard-nav';
import { useLocation, useRouter } from '@tanstack/react-router';
import { useAtom, useAtomValue, useSetAtom, useStore } from 'jotai';
import { useOpenToday } from '@/components/today/use-open-today';
import { getCommandKeybindings, useCommand } from '@/lib/commands';
import {
  DEFAULT_GITHUB_BASE_URL,
  getSessionRoomId,
  isAttachedConversation,
  isBotSession,
  machineSupportsLocalProjectRemovalProtocol,
  remoteRepoKey,
  resolveSessionHistoryBackendKind,
  type LocalProjectId,
  type LocalProjectMeta,
  type MachineId,
  type PrDisplayStatus,
  type SessionId,
  type SessionMeta,
  type SessionStatus,
  buildStatusViewLayout,
  flattenStatusViewRows,
  getServerNow,
  normalizeUnreadMessageAt,
  statusViewFollowers,
  statusViewPinnedIds,
  type StatusViewCommand,
  type StatusViewLayoutInput,
  type StatusViewSession,
} from '@lody/shared';
import { resolveSessionRepoIdentity, type SessionRepoNavigationTarget } from '@/lib/session-repo';
import { useWorkspaceCatalog } from '@/hooks/use-workspace-catalog';
import { useStatusViewWritable } from '@/hooks/use-status-view-writable';
import {
  focusDropBeforeId,
  pinnedDropBeforeId,
  sectionDropBeforeId,
  statusViewSessionsFromMetas,
} from '@/lib/status-view-state';
import type { SidebarPinSectionActions, SidebarPinnedSection } from './sidebar-pinned-sections';
import { useTranslation } from 'react-i18next';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useAppCapability } from '@/lib/app-platform';
import { useCloudQuery } from '@lody/platform/react';
import { resolveWorkspaceIdentityLogo } from '@/lib/workspace-identity';
import {
  SIDEBAR_MACHINE_MENU_BOUNDS,
  SidebarMachineMenuContent,
  SidebarMachineOfflinePill,
  type SidebarMachineInfo,
} from '@/components/sidebar-machine-card';
import { cn } from '@lody/views/lib/cn';
import * as stylex from '@stylexjs/stylex';
import { themeColors } from '../style/theme-colors.stylex';
import {
  themeSpace,
  themeRadius,
  themeFontWeight,
  themeDuration,
  themeEasing,
} from '../style/theme-scale.stylex';
/**
 * The parts of the app sidebar that were Tailwind. The rows' own box, ink and
 * fills come from sidebarSurface; these are the pieces around it.
 */
const GROUP_HOVER = ':is(:where(.group):hover *)';
const appStyles = stylex.create({
  swipeRoot: { borderRadius: 'var(--radius-md)' },
  swipeContent: { backgroundColor: 'hsl(var(--sidebar) / 1)' },
  folderDesktop: {
    opacity: { default: 1, '@media (hover: hover)': { [GROUP_HOVER]: 0 } },
  },
  folderHoverInk: {
    color: {
      default: themeColors.sidebarForegroundMuted,
      '@media (hover: hover)': { [GROUP_HOVER]: 'currentColor' },
    },
  },
  chevronDesktop: {
    opacity: { default: 0, '@media (hover: hover)': { [GROUP_HOVER]: 1 } },
  },
  projectTooltip: { [tooltip.maxWidth]: '420px', wordBreak: 'break-all' },
  rowBox: {
    width: '100%',
    borderRadius: themeRadius.md,
    paddingInline: themeSpace[2],
    textAlign: 'left',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    backgroundColor: 'transparent',
  },
  rowNormalPadding: { paddingBlock: themeSpace[1] },
  rowInk: { color: themeColors.sidebarRowForeground },
  rowHover: {
    backgroundColor: {
      default: 'transparent',
      ':hover': themeColors.sidebarHover,
      ':is([data-menu-open])': themeColors.sidebarHover,
    },
  },
  projectHover: {
    color: {
      default: themeColors.sidebarRowForeground,
      ':hover': themeColors.sidebarHoverForeground,
      ':is([data-menu-open])': themeColors.sidebarHoverForeground,
    },
  },
  rowSelected: {
    backgroundColor: {
      default: themeColors.sidebarSelection,
      ':hover': themeColors.sidebarSelection,
    },
    color: themeColors.sidebarSelectionForeground,
  },
  projectSelected: { borderColor: 'hsl(var(--sidebar-ring) / 0.3)' },
  projectRow: {
    position: 'relative',
    display: 'flex',
    minWidth: 0,
    flex: '1 1 0%',
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[2],
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionDuration: themeDuration[150],
    transitionTimingFunction: themeEasing['in-out'],
  },
  navigable: { cursor: 'pointer' },
  inert: { cursor: 'default' },
  muted: { color: themeColors.mutedForeground },
  flexRow: { display: 'flex', alignItems: 'center' },
  rowLayout: { display: 'flex' },
  rowTop: { alignItems: 'flex-start' },
  rowCenter: { alignItems: 'center' },
  gapMobile: { gap: themeSpace[1.5] },
  gapDesktop: { gap: themeSpace[2] },
  lineBox: { display: 'flex', flexShrink: 0, alignItems: 'center' },
  contents: { display: 'contents' },
  titleColumn: {
    display: 'flex',
    minWidth: 0,
    flex: '1 1 0%',
    flexDirection: 'column',
    gap: themeSpace[1],
  },
  titleContent: {
    minWidth: 0,
    flex: '1 1 0%',
    display: 'flex',
    alignItems: 'center',
    gap: themeSpace[1],
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'currentColor',
  },
  projectTitle: {
    minWidth: 0,
    flex: '1 1 0%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    textAlign: 'left',
  },
  mobileTime: {
    marginLeft: 'auto',
    display: 'flex',
    flexShrink: 0,
    userSelect: 'none',
    alignItems: 'center',
    gap: themeSpace[1],
    fontVariantNumeric: 'tabular-nums',
    color: themeColors.mutedForeground,
  },
  restMarks: { display: 'flex', alignItems: 'center', gap: themeSpace[1.5] },
  folderGlyph: {
    position: 'absolute',
    left: 0,
    top: '50%',
    height: themeSpace[4],
    width: themeSpace[4],
    translate: '0 -50%',
    transitionProperty: 'opacity,color',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: themeEasing['in-out'],
  },
  chevronGlyph: {
    position: 'absolute',
    left: 0,
    top: '50%',
    height: themeSpace[4],
    width: themeSpace[4],
    translate: '0 -50%',
    color: 'currentColor',
    transitionProperty: 'opacity,translate,scale,rotate',
    transitionDuration: themeDuration[100],
    transitionTimingFunction: themeEasing['in-out'],
  },
  currentInk: { color: 'currentColor' },
  folderIdle: { color: themeColors.sidebarForegroundMuted },
  hidden: { opacity: 0 },
  shown: { opacity: 1 },
  collapsedChevron: { rotate: '-90deg' },
  expandedChevron: { rotate: '0deg' },
  removalStatus: {
    display: 'inline-flex',
    minWidth: 0,
    flexShrink: 0,
    alignItems: 'center',
    gap: themeSpace[1],
    fontWeight: themeFontWeight.medium,
    color: themeColors.mutedForeground,
  },
  projectListSpacing: { marginBottom: { default: themeSpace[0.5], ':last-child': 0 } },
  groupCollapsedSpacing: { marginBottom: themeSpace[1] },
  groupOpenSpacing: { marginBottom: themeSpace[4] },
  chatsOpenSpacing: { marginBottom: themeSpace[3] },
  tooltipLines: { display: 'flex', flexDirection: 'column', gap: themeSpace[0.5] },
  mono: {
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'var(--lody-font-ligatures, contextual)',
  },
  sortable: { width: '100%', marginBottom: { default: themeSpace[0.5], ':last-child': 0 } },
  headerActions: { display: 'flex', alignItems: 'center', gap: themeSpace[1] },
  sectionLabel: { display: 'inline-flex', minWidth: 0, alignItems: 'center', gap: themeSpace[1.5] },
  focusScope: {
    position: 'relative',
    display: 'flow-root',
    backgroundColor: themeColors.background,
    boxShadow: {
      default: null,
      ':is([data-scope-active])':
        'inset 0 0 0 2px color-mix(in oklab, hsl(var(--ring) / 1) 30%, transparent)',
    },
  },
  shellFill: { width: '100%', height: '100%' },
  desktopFill: { backgroundColor: themeColors.sidebar },
  electronShell: { zIndex: 20 },
  glyph16: { width: themeSpace[4], height: themeSpace[4] },
  /** A title the row owns: one clipped line, regular weight. */
  titleText: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontWeight: 400,
  },
  glyph12: { width: themeSpace[3], height: themeSpace[3] },
  waitingGlyph: { flexShrink: 0 },
  glyph14: { width: themeSpace[3.5], height: themeSpace[3.5] },
  /** A muted glyph that never changes colour. */
  mutedGlyph12: {
    width: themeSpace[3],
    height: themeSpace[3],
    flexShrink: 0,
    color: 'hsl(var(--sidebar-foreground-muted) / 0.8)',
  },
  /** A row's leading slot. */
  leadingSlot: {
    position: 'relative',
    marginRight: '-0.375rem',
    display: 'flex',
    height: themeSpace[5],
    width: themeSpace[5],
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  /** A row's trailing cluster. */
  trailing: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: themeSpace[0.5] },
  /** A row's own title. */
  titleRow: { minWidth: 0, flexGrow: 1, flexShrink: 1, flexBasis: '0%', textAlign: 'left' },
  /** A clipped label. */
  clipped: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  /** A capped label: a long name gives up its tail. */
  clippedCapped: {
    maxWidth: '6rem',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  /** The archive action's own fill. */
  archiveAction: {
    backgroundColor: themeColors.sidebarHover,
    color: themeColors.sidebarHoverForeground,
  },
  /** A drag handle's own box. */
  dragHandle: {
    cursor: { default: 'grab', ':active': 'grabbing' },
    touchAction: 'none',
  },
  /** A row being dragged. */
  dragging: { zIndex: 10, opacity: 0.6 },
});
import {
  SIDEBAR_ROW_TEXT_CLASS,
  SIDEBAR_CAPTION_TEXT_CLASS,
  SIDEBAR_HELPER_TEXT_CLASS,
} from './sidebar-row-shared';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { isElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { WindowDragStrip } from '@/ui/window-drag-region';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { formatSessionTabSearch } from '@/lib/session-tab-url';
import { openExternalUrl } from '@/lib/native-browser';
import { parsePrLinkTarget } from '@/components/ai-gui/pr-link-context';
import { prTargetToSearchParams } from '@/components/sessions/pr-tab-target';
import { getSiteLocalizedUrl } from '@/lib/lody-urls';
import { getCachedWorkspaceName } from '@/lib/local-storage-cache';
import {
  hiddenSidebarNavItemsAtom,
  languageAtom,
  ONLY_CHATS_KEY,
  sessionSidebarCodeChangesOnlyAtom,
  setSidebarNavItemVisibility,
  sidebarCollapsedOpenedBySessionsAtom,
  toggleSidebarCollapsedOpenedBySessionAtom,
  sidebarRevealedRowsAtom,
  setMobileDrawerOpenAtom,
  userAtom,
  WORKSPACE_FOCUS_SCOPES,
  botModeFeatureEnabledAtom,
  type CustomizableSidebarNavItem,
} from '@/atoms';
import {
  activeWorkspaceRuntimeAtom,
  workspaceRuntimeInitFailureAtom,
  bugReportDialogOpenAtom,
  joinCommunityDialogOpenAtom,
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  setWorkspaceContextAtom,
} from '@/atoms';
import { openAnnualReviewAtom } from '@/atoms/annual-review';
import { isAnnualReviewSeason } from '@/lib/annual-review';
import {
  archivedSessionListAtom,
  docMetaCacheScopeAtom,
  sessionMetaCacheAtom,
} from '@/atoms/doc-meta';
import { SidebarSpecialistBotsSection } from '@/components/bot/sidebar-specialist-bots-section';
import { BotNavigationList } from '@/components/bot/bot-navigation-list';
import { useOpenBotConversation } from '@/components/bot/bot-hosted-session';
import { useWorkspaceBots } from '@/components/bot/use-workspace-bots';
import { useBotHostedSessions } from '@/hooks/use-bot-hosted-sessions';
import {
  navigationPlacesAtom,
  navigationSectionAtom,
  resolveNavigationSection,
  type NavigationSection,
} from '@/atoms/navigation-section';
import { navigationSidebarVisibleAtom, showNavigationSidebarAtom } from '@/atoms/layout-state';
import { sessionHasUnreadMessages } from '@/lib/session-read-receipt';
import { useWorkspaceRouteTargetSlug } from '../providers/workspace-route-target';
import { resolveWorkspaceDataScope } from '@/lib/workspace-data-scope';

import { lodyConnectionUiStateAtom } from '@/atoms/control-connection';
import { lastKnownLocalMachineIdAtom, localMachineIdAtom } from '@/atoms/local-probe';
import { compareSidebarMachineOrder } from './sidebar-machine-order';
import { useWorkspaceSecurityContext } from '@/hooks/use-machine-access';
import { resolveMachineAccess } from '@/lib/machine-access';
import { getLocalProjectVisibilityKey } from '@/lib/visible-local-project-index';
import {
  LocalAgentDisabledError,
  selectAndWriteLocalProject,
  writeSelectedLocalProject,
} from '@/lib/local-project-import';
import { useEnableLocalAgent } from '@/hooks/use-enable-local-agent';
import { importSidebarLocalProject } from '@/components/sidebar-local-project-import';
import { sessionLiveStatusesAtom } from '@/atoms/presence';
import { registerActiveStatusViewStateSource } from '@/atoms/status-view-state';
import { runArchiveActionWithUndo, runStatusActionWithUndo } from '@/lib/session-action-undo';
import {
  useArchiveSessionWithConfirmation,
  useMoveToFocusWithConfirmation,
  useSettleSessionWithConfirmation,
  useSnoozeSessionWithConfirmation,
} from '@/components/sessions/session-sub-conversation-confirmation';
import {
  taskMachineSelectionAtom,
  taskOwnerSelectionAtom,
  chatsCollapsedAtom,
  githubWorktreesSectionCollapsedAtom,
  projectGroupOrderAtom,
  localProjectCollapseStateAtom,
  localProjectOrderAtom,
  moveLocalProjectOrder,
  localProjectsSectionCollapseStateAtom,
  pinnedSectionCollapsedAtom,
  pinSectionsCollapsedAtom,
  pinSectionsHiddenAtom,
  repoCollapseStateAtom,
  repoOrderAtom,
  sidebarCollapsedAtom,
  sidebarLastWidthAtom,
  sidebarOrganizeModeAtom,
  sidebarHideEmptyProjectsAtom,
  sidebarShowBranchNamesAtom,
  sidebarUpdatedShowProjectNamesAtom,
  sidebarUpdatedBucketCollapseStateAtom,
  sidebarUpdatedBucketRevealedRowsAtom,
  todayPinnedAtom,
  type SidebarOrganizeMode,
} from '@/atoms/sidebar-state';
import {
  UPDATED_BUCKET_PREVIEW_MAX,
  sortUpdatedItems,
  toStatusViewSession,
  type SidebarStatusTiers,
  type SidebarUpdatedBucketKey,
  type SidebarUpdatedItem,
} from '@/components/sidebar-updated-session-list';
import { SidebarPromoBannerHost } from '@/components/sidebar-promo-banner';
import { useSidebarDesktopUpdate } from '@/components/sidebar-update-banner';
import { useIsMobile } from '@/hooks/use-mobile';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { canManageWorkspaceProject, useWorkspaceProjects } from '@/hooks/use-workspace-projects';
import { useOrganization } from '@/hooks/useOrganization';
import { useLocalWorkspaceMenu } from './local-workspaces/use-local-workspace-menu';
import { useVisibleSessionMetas } from '@/hooks/use-visible-session-metas';
import { useReportVisibleSessionsForEagerSync } from '@/hooks/use-report-visible-sessions-for-eager-sync';
import { SidebarVisibilityGate } from './sidebar-visibility-gate';
import {
  SidebarSectionMenu,
  SidebarSectionReadItem,
  type MarkSectionRead,
  type ArchiveSettled,
} from './sidebar-section-menu';
import {
  LoroSidebar,
  type LoroSidebarLabels,
  type LoroSidebarWorkspace,
} from '@/components/loro-sidebar';
import {
  SidebarFilterMenu,
  type SidebarFilterMachine,
  type SidebarFilterMember,
} from '@/components/sidebar-filter-menu';
import { SidebarOwnerFilterBar } from '@/components/sidebar-owner-filter';
import { SidebarMachineFilterBar } from '@/components/sidebar-machine-filter';
import { filterChipStyles } from '@/components/sidebar-filter-option-styles';
import { Button } from '@lody/ui/button';
import { ContextMenu, Tooltip } from '@/ui/armed-overlays';
import { FocusScope, useListKeyboardNavigation } from '@/ui/focus-scope';
import { SwipeActionRow } from '@/components/shared/swipe-action-row';
import {
  MAX_VISIBLE_SESSIONS,
  SessionList,
  unreadSessionRowIds,
  shallowEqualExceptKeys,
  type SessionListPullRequestOpen,
  getProjectGroupSessionGroupKey,
  type SessionListProjectGroupState,
  type SessionListRepoMove,
  type SessionListRepoState,
  type SessionListRow,
} from '@/components/session-list';
import { projectEditorRequestAtom } from '@/atoms/project-editor';
import {
  placeProjectGroups,
  selectVisibleLocalProjectSections,
} from '@/lib/project-group-placement';
import {
  buildChildSessionsByParent,
  buildSessionListRows,
  selectSidebarTaskSessions,
  buildSidebarOpenerRowResolver,
  getEffectiveSessionActivitySummary,
  getEffectiveLatestMessageAt,
  getLatestPullRequestInfo,
  partitionRepoSessionsByMachine,
  placeWorkspaceSessionsWithOpeners,
  planSidebarMarkAllRead,
  resolveSidebarLogicalParentRowId,
  resolveSidebarOpenerProvenanceRootId,
  type EffectiveSessionActivitySummary,
  type SessionListScope,
} from './sessions/session-list-rows';
import {
  getSelectedLocalProjectKey,
  parseChatLandingSearch,
  pickChatLandingSelectionParams,
  type ChatLandingSearch,
} from './chat/chat-landing-derived';
import { useSessionActions } from '@/hooks/use-session-actions';
import {
  useLocalProjectRemovalResultNotifications,
  usePendingLocalProjectRemovals,
  useRemoveLocalProject,
} from '@/hooks/use-remove-local-project';
import {
  CustomSnoozeDialog,
  SessionRowSnoozeSubmenu,
  type CustomSnoozeDialogTarget,
} from './sidebar-status-snooze-dialog';
import {
  Archive,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Folder,
  FolderPlus,
  Link2,
  LockKeyhole,
  MailOpen,
  FolderOpen,
  GripVertical,
  MoreHorizontal,
  Settings2,
  Folders,
  Pencil,
  Pin,
  PinOff,
  SquarePen,
  Trash2,
  Users,
} from 'lucide-react';
import { Spinner } from '@lody/ui/spinner';
import { runConfirmedAction } from '@/lib/run-confirmed-action';
import { toast } from '@/lib/toast';
import { useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import { useStableNow } from '@/hooks/use-stable-now';
import { useSidebarWorkspaceNavigation } from './sidebar-workspaces';
import {
  SessionOpenedByTreeRow,
  SessionPrIcon,
  SessionRowAuthorAvatar,
  SessionRowLeadingSlot,
  SessionRowMenuButton,
  SessionRowWorktreeIndicator,
  SidebarRowActionButton,
  SidebarRowArchiveButton,
  SidebarRowEndSlot,
  SidebarSectionHeader,
  SidebarShowMoreButton,
  SIDEBAR_STICKY_SECTION_HEADER_CLASS,
  SIDEBAR_STICKY_SUBSECTION_HEADER_CLASS,
  SidebarGroupActivityMark,
  SidebarSessionMetaLine,
  SessionRowOpenedByMenuItems,
  SessionRowParentMenuItems,
  buildFoldedChildrenActivityMap,
  buildSessionRowOpenedByTreeSlot,
  mergeSidebarGroupActivities,
  summarizeSidebarGroupActivity,
  useSessionUnsentNewConversation,
  useSidebarGroupActivityDescription,
  type SessionRowOpenedByTreeSlot,
  type SidebarGroupActivity,
  SIDEBAR_HOVER_ACTION_CLASS,
  SIDEBAR_MENU_TRIGGER_OPEN_CLASS,
  SIDEBAR_ROW_LIST_CLASS,
  SIDEBAR_UNSENT_TITLE_CLASS,
  SidebarIdleSessionsSync,
  SidebarWokenSessionsSync,
} from '@/components/sidebar-row-shared';
import { sessionSendStatesAtom } from '@/atoms/session-send-status';
import type { SessionSendState } from '@/lib/session-send-status';
import {
  buildOpenedBySessionTree,
  countOpenedByTreeRoots,
  buildSidebarParentLookup,
  hasOpenedByTreeNesting,
  normalizeSessionRowId,
  type SidebarParentLookup,
  type SidebarParentRecord,
} from '@/lib/session-opened-by-tree';
import { pinSectionKey } from '@/components/pinned-rows-dnd';
import {
  PinSectionNameDialog,
  SessionRowPinSectionSubmenu,
  type SidebarPinSectionMenu,
} from '@/components/pin-section-menu';
import { SessionInfoHoverCard } from '@/components/session-info-hover-card';
import { SessionShareDialog } from '@/components/session-sharing';
import type { SessionSharingState } from '@/lib/session-sharing';
import { useSessionSharing } from '@/hooks/use-session-sharing';
import {
  applyCanonicalSidebarSharing,
  buildCanonicalSidebarProjection,
  buildCanonicalStatusViewInput,
  buildSidebarNavigationItems,
  buildSidebarNavigationItemsFromNavigation,
  getLocalProjectSessionGroupKey,
  navSessionRowToSharingMeta,
  type SidebarNavigationLocalSection,
} from '@/components/sidebar-navigation-model';
import {
  useNavigationView,
  type NavigationGroupBy,
  type NavigationList,
  type NavSessionRow,
} from '@/hooks/use-navigation-view';
import {
  getCanonicalWorkspaceTransportProvider,
  isCanonicalUnsupportedError,
} from '../providers/canonical-app-server-registry';
import {
  RenameSessionDialog,
  type RenameSessionDialogTarget,
} from '@/components/sessions/rename-session-dialog';
import {
  detachSessionParentWithToast,
  useOpenParentConversationPicker,
} from '@/components/sessions/parent-conversation-picker-dialog';
import { copyTextToClipboard } from '@/lib/clipboard';

const LazySpecialistBotDialog = lazy(() =>
  import('@/components/bot/specialist-bot-dialog').then((m) => ({ default: m.SpecialistBotDialog }))
);

/**
 * Executes a sidebar pin/section reorder through the canonical navigation
 * transport when active, falling back to the legacy status-view command only
 * when the server explicitly reports `Unsupported`. Non-unsupported errors
 * propagate to the caller.
 */
export async function runSidebarPinActionWithFallback(args: {
  readonly useCanonical: boolean;
  readonly runCanonical: () => Promise<void>;
  readonly runFallback: () => Promise<unknown>;
}): Promise<void> {
  if (args.useCanonical) {
    try {
      await args.runCanonical();
      return;
    } catch (error) {
      if (!isCanonicalUnsupportedError(error)) {
        throw error;
      }
    }
  }
  await args.runFallback();
}

/** A machine's sidebar label: its name without the mDNS `.local` suffix. */
const sidebarMachineLabel = (name: string): string => name.trim().replace(/\.local$/i, '');

/**
 * Space below a top-level group (a machine, Repositories): 16px when open,
 * wider than the 12px between repo groups inside a section and far wider than
 * the 2px from a header to its first row, so each header binds to its rows.
 */
// No `last:mb-0`: the last machine group is followed by Repositories and
// Chats, which need the same gap as between machines.
const SIDEBAR_TOP_GROUP_SPACING = (collapsed: boolean) =>
  stylex.props(collapsed ? appStyles.groupCollapsedSpacing : appStyles.groupOpenSpacing).className;

export type LoroAppSidebarProps = {
  className?: string;
  xstyle?: stylex.StyleXStyles;
  /** Desktop retained sidebar pauses sidebar-only sources while hidden. */
  pauseSidebarSourcesWhenHidden?: boolean;
  /**
   * Overlay presentation for the compact desktop layout: the sidebar is a
   * floating sheet whose width the caller's wrapper owns, so it drops its
   * resizable inline width and the resize sash. Desktop chrome (header,
   * shortcuts, context menus) is unchanged — this is NOT the mobile drawer.
   */
  overlay?: boolean;
  /** Where the first navigation level mounts; without it every entry stays in this column. */
  railContainer?: HTMLElement | null;
};

type LocalProjectRemovalRequest = {
  machineId: MachineId;
  localProjectId: LocalProjectId;
  name: string;
  originalRootPath?: string | null;
};

export type LocalProjectRemovalState = 'removing' | 'waiting_for_device';

type PendingSessionShare = {
  sessionId: string;
  title: string;
  sharing: SessionSharingState;
};

const DOCS_LINK_FALLBACK_ORIGIN = 'https://lody.ai';
const SIDEBAR_RELATIVE_TIME_REFRESH_MS = 30_000;
// A deleted section or a previously settled pin can leave a legacy flag in
// metadata. Rows that the layout placed elsewhere must not offer Unpin.
function withoutSectionFlag<T extends { isPinned?: boolean }>(row: T): T {
  return row.isPinned ? { ...row, isPinned: false } : row;
}

const followingRows = new WeakMap<object, object>();
/**
 * A row as its parent places it: without the pin and Later its own metadata may
 * still hold. One object per source row, so memoized rows keep their identity.
 */
function followingRow<T extends { isPinned?: boolean; followsParent?: boolean }>(row: T): T {
  const known = followingRows.get(row);
  if (known) return known as T;
  const following: T = { ...row, isPinned: false, followsParent: true };
  if ('snoozedUntil' in following) Object.assign(following, { snoozedUntil: null });
  followingRows.set(row, following);
  return following;
}

const getSessionListRowId = (row: SessionListRow) => row.sessionId;
const EMPTY_SESSION_SHARING_BY_ID: ReadonlyMap<string, SessionSharingState> = new Map();

function getDocsLinkOrigin(): string {
  const configuredSiteUrl = import.meta.env.VITE_SITE_URL?.trim();
  if (configuredSiteUrl) {
    try {
      return new URL(configuredSiteUrl).origin;
    } catch {
      // Ignore malformed env value and fall back to default site origin.
    }
  }
  return DOCS_LINK_FALLBACK_ORIGIN;
}

function getStableRepoFullNames(tasks: { repoFullName?: string | null }[]): string[] {
  const seenLower = new Set<string>();
  const ordered: string[] = [];

  for (const task of tasks) {
    const repoFullName = typeof task.repoFullName === 'string' ? task.repoFullName.trim() : '';
    if (!repoFullName) continue;
    const lower = repoFullName.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    ordered.push(repoFullName);
  }

  return ordered;
}

function getSelectedSessionId(pathname: string, workspaceSlug: string | null): string | null {
  const workspacePrefix = workspaceSlug ? `/${workspaceSlug}` : '';
  const normalizedPath =
    workspaceSlug && pathname.startsWith(workspacePrefix)
      ? pathname.slice(workspacePrefix.length) || '/'
      : pathname;

  const segments = normalizedPath.split('/').filter(Boolean);
  if (segments[0] !== 'sessions') return null;

  const sessionId = segments[1];
  return sessionId ? sessionId : null;
}

function isHomeRoute(pathname: string, workspaceSlug: string | null): boolean {
  const workspacePrefix = workspaceSlug ? `/${workspaceSlug}` : '';
  const normalizedPath =
    workspaceSlug && pathname.startsWith(workspacePrefix)
      ? pathname.slice(workspacePrefix.length) || '/'
      : pathname;

  return normalizedPath.startsWith('/chat');
}

function isArchiveRoute(pathname: string, workspaceSlug: string | null): boolean {
  const workspacePrefix = workspaceSlug ? `/${workspaceSlug}` : '';
  const normalizedPath =
    workspaceSlug && pathname.startsWith(workspacePrefix)
      ? pathname.slice(workspacePrefix.length) || '/'
      : pathname;

  return normalizedPath.startsWith('/archive');
}

const isElectronMacOS =
  typeof window !== 'undefined' &&
  window.__LODY_ELECTRON__ === true &&
  window.__LODY_PLATFORM__?.os === 'darwin';

const isElectron = typeof window !== 'undefined' && window.__LODY_ELECTRON__ === true;

type LocalProjectSessionItemProps = {
  session: SessionMeta;
  isWorking: boolean;
  isWaitingPermission: boolean;
  hasFailedTurn?: boolean;
  hasUnreadMessages: boolean;
  /**
   * Effective "last activity" timestamp rolled up across the session and its
   * sub-sessions. Owned by the sidebar so each row stays a pure renderer.
   */
  effectiveLatestMessageAt: number;
  defaultSessionTitle: string;
  /**
   * Local project folder name, shown in the desktop hover info card. Null for a
   * Session that joined this group under its opener from another context.
   */
  projectName: string | null;
  /** Name of the machine hosting the project, shown in the hover info card. */
  machineName?: string | null;
  /** Conversation creator, shown as the card's Author row (team scope only). */
  author?: { name?: string | null; image?: string | null } | null;
  /** Whether this row is the currently-open session (drives selected styling). */
  isSelected: boolean;
  workspaceSlug: string | null;
  onNavigate: (sessionId: string, tabSessionId?: string) => void;
  onArchive: (sessionId: string) => void;
  onSnooze?: (sessionId: string, snoozedUntil: number) => void;
  onSettle?: (sessionId: string) => void;
  onMarkUnread?: (sessionId: string) => void;
  onRename?: (sessionId: string, nextTitle: string) => void | Promise<void>;
  onSetParentConversation?: (
    sessionId: string,
    parentConversationId: string | null
  ) => void | Promise<void>;
  currentParentId?: string | null;
  foldedChildrenActivity?: SidebarGroupActivity | null;
  onTogglePinned?: (sessionId: string, nextPinned: boolean) => void;
  pinSectionMenu?: SidebarPinSectionMenu;
  /** Its parent places it: no Pin of its own. */
  followsParent?: boolean;
  onCopyUrl?: (sessionId: string) => void;
  onShareWithTeam?: (sessionId: string) => void;
  /**
   * Session that opened this one (`SessionMeta.openedBySessionId`). Present on
   * MCP-created independent Sessions; drives the row's "go back to the opener"
   * menu action even when the opener is not visible in this project list.
   */
  openerSessionId?: string | null;
  /** Root route that owns `openerSessionId` when it is a child Tab. */
  openerRootSessionId?: string | null;
  openedByTree?: SessionRowOpenedByTreeSlot;
  /** The previous visible row is a top-level one, so this is its first child. */
  followsOpener?: boolean;
  /** The first child follows a local worktree opener, which has the taller metadata line. */
  followsTallOpener?: boolean;
  sharing?: SessionSharingState;
  archiveTooltipLabel: string;
  archiveActionLabel: string;
  archiveConfirmLabel: string;
  isMobile: boolean;
};

const LocalProjectSessionItem = memo(function LocalProjectSessionItem({
  session,
  isWorking,
  isWaitingPermission,
  hasFailedTurn,
  hasUnreadMessages,
  effectiveLatestMessageAt,
  defaultSessionTitle,
  projectName,
  machineName,
  author,
  isSelected,
  onNavigate,
  onArchive,
  onSnooze,
  onSettle,
  onMarkUnread,
  onRename,
  onSetParentConversation,
  currentParentId = null,
  foldedChildrenActivity,
  onTogglePinned,
  pinSectionMenu,
  followsParent = false,
  onCopyUrl,
  onShareWithTeam,
  openerSessionId,
  openerRootSessionId,
  openedByTree: baseOpenedByTree,
  followsOpener = false,
  followsTallOpener = false,
  sharing,
  archiveTooltipLabel,
  archiveActionLabel,
  archiveConfirmLabel,
  isMobile,
}: LocalProjectSessionItemProps) {
  const { t } = useTranslation();
  const moreActionsLabel = t('sessions.moreActions', 'More actions');
  const title = (session.title ?? '').trim() || defaultSessionTitle;
  // Self-ticking on the shared sidebar timer: a tick re-renders only this row's
  // time label, not every row in the project section.
  const now = useStableNow(SIDEBAR_RELATIVE_TIME_REFRESH_MS);
  const relativeTime = formatCompactRelativeTime(effectiveLatestMessageAt, now);
  const showSelectedState = isSelected && !isMobile;
  const showBranchNames = useAtomValue(sidebarShowBranchNamesAtom);
  // A local project row only carries branch/time on the second line when its
  // session has its own worktree. A repo association alone does not make this a
  // worktree. The Details turn-off collapses the line entirely (the first
  // child's tall connector follows via `followsTallOpener`).
  const showMetaLine =
    showBranchNames &&
    !isMobile &&
    session.isWorktree === true &&
    baseOpenedByTree?.kind !== 'child';
  const openedByTree =
    baseOpenedByTree?.kind === 'child' && !isMobile
      ? {
          ...baseOpenedByTree,
          isFirstChild: followsOpener,
          tallOpener: followsOpener && followsTallOpener,
        }
      : baseOpenedByTree;
  const lineBoxClassName = cn(stylex.props(appStyles.lineBox).className, SIDEBAR_ROW_LINE_CLASS);
  const readOnly = sharing?.access === 'read';
  const showInlineArchive = !isMobile && !readOnly;
  const showWorktreeIcon = session.isWorktree === true;
  const isPinned = Boolean(session.isPinned);
  // Local-project sessions linked to a GitHub repo can carry a PR — the repo
  // identity lives on `session.project`, resolved the same way as the info
  // bar's `getSessionGitHubState`. Surface it like the GitHub rows do.
  const prInfo = getLatestPullRequestInfo(session);
  const prStatus: PrDisplayStatus = prInfo.status ?? 'open';
  const showPr = Boolean(prInfo.url);
  const prRepo = resolveSessionRepoIdentity(session.project);
  const [renameTarget, setRenameTarget] = useState<RenameSessionDialogTarget | null>(null);
  const [customSnoozeTarget, setCustomSnoozeTarget] = useState<CustomSnoozeDialogTarget | null>(
    null
  );
  const openParentPicker = useOpenParentConversationPicker();
  const canRename = !readOnly && typeof onRename === 'function';
  const canSnooze = !readOnly && !followsParent && typeof onSnooze === 'function';
  const canSettle = !readOnly && typeof onSettle === 'function';
  const canSetParent = !readOnly && typeof onSetParentConversation === 'function';
  const canTogglePinned = !followsParent && typeof onTogglePinned === 'function';
  const canMoveToSection =
    !followsParent &&
    Boolean(pinSectionMenu) &&
    (!readOnly || (session.snoozedUntil == null && session.settledAt == null));
  const canCopyUrl = typeof onCopyUrl === 'function';
  const canMarkUnread =
    !currentParentId && typeof onMarkUnread === 'function' && !hasUnreadMessages;
  const hasContextMenuActions = !isMobile;
  const openedByOpener = openedByTree?.kind === 'opener' ? openedByTree : null;
  const contextMenuLabels = useMemo(
    () => ({
      rename: t('sessions.contextMenu.rename', 'Rename'),
      pin: t('sessions.contextMenu.pin', 'Pin Session'),
      unpin: t('sessions.contextMenu.unpin', 'Unpin Session'),
      archive: t('sessions.contextMenu.archive', 'Archive Session'),
      settle: t('sessions.contextMenu.settle', 'Settle'),
      markUnread: t('sessions.contextMenu.markUnread', 'Mark as unread'),
      copyUrl: t('sessions.contextMenu.copyUrl', 'Copy Session URL'),
      goToOpenerSession: t('sessions.contextMenu.goToOpenerSession', 'Go to Opener Session'),
      shareWithTeam: t('sessions.sharing.shareWithTeam', 'Share with team…'),
      onlyOwnerCanShare: t('sessions.sharing.onlyOwnerCanShare', 'Only the device owner can share'),
      registerDeviceToShare: t(
        'sessions.sharing.registerDeviceToShare',
        'Register this device before sharing'
      ),
      loadingSharing: t('sessions.sharing.loadingAction', 'Checking sharing…'),
    }),
    [t]
  );
  const beginRename = useCallback(() => {
    if (!canRename) return;
    setRenameTarget({ sessionId: session.id, initialTitle: title });
  }, [canRename, session.id, title]);
  const isUnsent = useSessionUnsentNewConversation(session.id);
  const titleContent = (
    <span
      className={cn(
        stylex.props(appStyles.titleText).className,
        isUnsent && !showSelectedState && SIDEBAR_UNSENT_TITLE_CLASS
      )}
    >
      {title}
    </span>
  );
  // Copy URL is always available (a private link still works for the owner);
  // sharing is a separate menu item that only appears when the conversation
  // isn't already team-visible.
  const shareMenuState = !sharing
    ? null
    : sharing.visibility === 'unknown'
      ? 'loading'
      : sharing.visibility === 'team'
        ? null
        : sharing.privateReason === 'machine-not-registered'
          ? 'unregistered'
          : sharing.canManage
            ? 'share'
            : 'owner-only';

  const [rowMenuOpen, setRowMenuOpen] = useState(false);

  const row = (
    <div
      key={session.id}
      role="button"
      tabIndex={0}
      aria-label={title}
      aria-current={isSelected ? 'page' : undefined}
      data-id={`session:${session.id}`}
      data-scope-item="row"
      data-sidebar-session-id={session.id}
      data-menu-open={rowMenuOpen ? '' : undefined}
      // Drag a conversation onto a chat surface to mention it there.
      draggable
      onDragStart={(event) =>
        startSessionMentionDrag(event, { sessionId: session.id, title, placeable: !followsParent })
      }
      className={cn(
        'group',
        stylex.props(
          appStyles.rowBox,
          sidebarSurface.row,
          showMetaLine ? sidebarSurface.tall : sidebarSurface.snug,
          !showSelectedState && !isMobile && appStyles.rowHover,
          showSelectedState && sidebarSurface.selected
        ).className
      )}
      onClick={(event) => {
        if (openSessionOnModifiedClick(event, session.id)) return;
        onNavigate(session.id);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onNavigate(session.id);
      }}
    >
      <div
        {...stylex.props(
          appStyles.rowLayout,
          showMetaLine ? appStyles.rowTop : appStyles.rowCenter,
          isMobile ? appStyles.gapMobile : appStyles.gapDesktop
        )}
      >
        {/* On a two-line row the leading and end slots sit in a box one title line
            tall, so they stay on the title line; otherwise the box disappears. */}
        <div className={lineBoxClassName}>
          <SessionRowLeadingSlot openedByTree={openedByTree} />
        </div>
        <div {...stylex.props(showMetaLine ? appStyles.titleColumn : appStyles.contents)}>
          <div
            className={cn(
              SIDEBAR_ROW_LINE_CLASS,
              SIDEBAR_ROW_TEXT_CLASS,
              stylex.props(appStyles.titleContent).className
            )}
            // Double-click to rename is scoped to the title only, so it can't be
            // triggered by double-clicking the Archive confirm button.
            onDoubleClick={(event) => {
              if (!canRename) return;
              event.preventDefault();
              event.stopPropagation();
              beginRename();
            }}
          >
            <SessionRowAuthorAvatar author={author} />
            {isPinned ? <Pin aria-hidden="true" {...stylex.props(appStyles.mutedGlyph12)} /> : null}
            {titleContent}
          </div>
          {showMetaLine ? (
            <SidebarSessionMetaLine
              branchName={session.branchName}
              latestMessageAt={effectiveLatestMessageAt}
            />
          ) : null}
        </div>
        {/* ③ A relative time on mobile only (no hover info card on touch); on desktop
            the time / branch live in the hover info card, so nothing sits here. */}
        {isMobile ? (
          <span
            className={cn(SIDEBAR_CAPTION_TEXT_CLASS, stylex.props(appStyles.mobileTime).className)}
          >
            {relativeTime}
          </span>
        ) : null}
        {/* ④ Fixed end slot: the PR status sits here at rest when the session
            has one, with a faint worktree glyph just to its left; the ⋯ menu and
            Archive buttons replace it on desktop hover. */}
        <div className={lineBoxClassName}>
          <NativePluginRow kind="trailing" sessionId={session.id} active={showSelectedState} />
          <SidebarRowEndSlot
            sessionId={session.id}
            selected={showSelectedState}
            isWaitingPermission={isWaitingPermission}
            isWorking={isWorking}
            hasFailedTurn={hasFailedTurn}
            hasUnreadMessages={hasUnreadMessages}
            foldedChildrenActivity={foldedChildrenActivity}
            prStatus={showPr ? prStatus : null}
            restIcon={
              showPr || showWorktreeIcon ? (
                <span {...stylex.props(appStyles.restMarks)}>
                  <SessionRowWorktreeIndicator isWorktree={showWorktreeIcon} atEnd={!showPr} />
                  {showPr ? (
                    <SessionPrIcon
                      compact
                      prStatus={prStatus}
                      prCiState={prInfo.ciState}
                      prUrl={prInfo.url}
                    />
                  ) : null}
                </span>
              ) : undefined
            }
            menu={
              hasContextMenuActions ? <SessionRowMenuButton label={moreActionsLabel} /> : undefined
            }
            archive={
              showInlineArchive && onSettle ? (
                <SidebarRowActionButton
                  label={t('sessions.contextMenu.settle', 'Settle')}
                  icon={<CheckCircle2 size={14} aria-hidden="true" />}
                  onConfirm={() => onSettle(session.id)}
                />
              ) : showInlineArchive ? (
                <SidebarRowArchiveButton
                  label={archiveTooltipLabel}
                  confirmLabel={archiveConfirmLabel}
                  onConfirm={() => onArchive(session.id)}
                />
              ) : undefined
            }
          />
        </div>
      </div>
    </div>
  );

  const menuRow = hasContextMenuActions ? (
    <ContextMenu.Root onOpenChange={setRowMenuOpen}>
      <ContextMenu.Trigger>{row}</ContextMenu.Trigger>
      <ContextMenu.Content minWidth={180}>
        <SessionRowOpenedByMenuItems
          opener={openedByOpener}
          goToOpenerLabel={contextMenuLabels.goToOpenerSession}
        />
        {canTogglePinned ? (
          <ContextMenu.Item
            icon={isPinned ? PinOff : Pin}
            onClick={() => {
              onTogglePinned?.(session.id, !isPinned);
            }}
          >
            {isPinned ? contextMenuLabels.unpin : contextMenuLabels.pin}
          </ContextMenu.Item>
        ) : null}
        {canMoveToSection && pinSectionMenu ? (
          <SessionRowPinSectionSubmenu
            itemId={session.id}
            menu={pinSectionMenu}
            currentSectionId={isPinned ? pinSectionMenu.currentSectionId : undefined}
          />
        ) : null}
        {canSnooze && onSnooze ? (
          <SessionRowSnoozeSubmenu
            sessionId={session.id}
            title={title}
            onSnooze={onSnooze}
            onBeginCustomSnooze={(sessionId, targetTitle) =>
              setCustomSnoozeTarget({ sessionId, title: targetTitle })
            }
          />
        ) : null}
        {canSettle && onSettle ? (
          <ContextMenu.Item icon={CheckCircle2} onClick={() => onSettle(session.id)}>
            {contextMenuLabels.settle}
          </ContextMenu.Item>
        ) : null}
        {canMarkUnread ? (
          <ContextMenu.Item
            icon={MailOpen}
            onClick={() => {
              onMarkUnread?.(session.id);
            }}
          >
            {contextMenuLabels.markUnread}
          </ContextMenu.Item>
        ) : null}
        {canRename ? (
          <ContextMenu.Item icon={Pencil} onClick={beginRename}>
            {contextMenuLabels.rename}
          </ContextMenu.Item>
        ) : null}
        {canSetParent ? (
          <SessionRowParentMenuItems
            hasParent={Boolean(currentParentId)}
            onSetParent={() =>
              openParentPicker({
                sessionId: session.id,
                sessionTitle: title,
                onSelectParent: onSetParentConversation
                  ? async (id, parentId) => {
                      await onSetParentConversation(id, parentId);
                    }
                  : undefined,
              })
            }
            onDetachParent={() =>
              detachSessionParentWithToast(
                onSetParentConversation
                  ? () => onSetParentConversation(session.id, null)
                  : undefined
              )
            }
          />
        ) : null}
        {(openedByOpener ||
          canTogglePinned ||
          canMoveToSection ||
          canMarkUnread ||
          canRename ||
          canSetParent) &&
        (canCopyUrl || shareMenuState) ? (
          <ContextMenu.Separator />
        ) : null}
        {canCopyUrl ? (
          <ContextMenu.Item
            icon={Link2}
            onClick={() => {
              onCopyUrl?.(session.id);
            }}
          >
            {contextMenuLabels.copyUrl}
          </ContextMenu.Item>
        ) : null}

        {shareMenuState ? (
          <ContextMenu.Item
            disabled={shareMenuState !== 'share'}
            icon={
              shareMenuState === 'share' ? (
                Users
              ) : shareMenuState === 'loading' ? (
                <Spinner size="small" label={null} />
              ) : (
                LockKeyhole
              )
            }
            onClick={() => {
              onShareWithTeam?.(session.id);
            }}
          >
            {shareMenuState === 'share'
              ? contextMenuLabels.shareWithTeam
              : shareMenuState === 'unregistered'
                ? contextMenuLabels.registerDeviceToShare
                : shareMenuState === 'owner-only'
                  ? contextMenuLabels.onlyOwnerCanShare
                  : contextMenuLabels.loadingSharing}
          </ContextMenu.Item>
        ) : null}
        {(openedByOpener ||
          canTogglePinned ||
          canMoveToSection ||
          canMarkUnread ||
          canRename ||
          canSetParent ||
          canCopyUrl ||
          shareMenuState) &&
        (openerSessionId || isElectronRenderer()) ? (
          <ContextMenu.Separator />
        ) : null}

        <SessionRowOpenedByMenuItems
          goToOpener={
            openerSessionId
              ? () => onNavigate(openerRootSessionId ?? openerSessionId, openerSessionId)
              : undefined
          }
          goToOpenerLabel={contextMenuLabels.goToOpenerSession}
        />
        <SessionWindowMenuItem sessionId={session.id} />
        {(openedByOpener ||
          canTogglePinned ||
          canMoveToSection ||
          canMarkUnread ||
          canRename ||
          canSetParent ||
          canCopyUrl ||
          shareMenuState ||
          openerSessionId ||
          isElectronRenderer()) &&
        !readOnly ? (
          <ContextMenu.Separator />
        ) : null}
        {!readOnly ? (
          <ContextMenu.Item
            icon={Archive}
            onClick={() => {
              onArchive(session.id);
            }}
          >
            {contextMenuLabels.archive}
          </ContextMenu.Item>
        ) : null}
      </ContextMenu.Content>
    </ContextMenu.Root>
  ) : (
    row
  );

  const renameDialog = (
    <>
      <RenameSessionDialog
        target={renameTarget}
        onClose={() => setRenameTarget(null)}
        onRename={(sessionId, nextTitle) => onRename?.(sessionId, nextTitle)}
      />
      <CustomSnoozeDialog
        target={customSnoozeTarget}
        now={new Date()}
        onClose={() => setCustomSnoozeTarget(null)}
        onConfirm={(sessionId, snoozedUntil) => onSnooze?.(sessionId, snoozedUntil)}
      />
    </>
  );

  if (!isMobile) {
    // Desktop hover info card (right side) carries the time / branch pulled out of
    // the single-line row. Mobile has no hover, so it keeps the inline time instead.
    return (
      <>
        <SessionInfoHoverCard
          menuOpen={rowMenuOpen}
          extraContent={
            <NativePluginRow kind="hover" sessionId={session.id} active={showSelectedState} />
          }
          kind="local"
          author={author ?? undefined}
          title={title}
          isWorktree={showWorktreeIcon}
          latestMessageAt={effectiveLatestMessageAt}
          snoozedUntil={session.snoozedUntil ?? null}
          settledAt={session.settledAt ?? null}
          lastReadAt={typeof session.lastReadAt === 'number' ? session.lastReadAt : null}
          focusRestoredAt={
            typeof session.focusRestoredAt === 'number' ? session.focusRestoredAt : null
          }
          isWaitingPermission={isWaitingPermission}
          repo={prRepo}
          folderName={projectName}
          machineName={machineName}
          historyBackend={resolveSessionHistoryBackendKind(session)}
          branchName={session.branchName}
          prStatus={showPr ? prStatus : undefined}
          prCiState={prInfo.ciState}
          prNumber={prInfo.number}
          prUrl={prInfo.url}
          sharing={sharing}
        >
          {menuRow}
        </SessionInfoHoverCard>
        {renameDialog}
      </>
    );
  }

  return (
    <>
      <SwipeActionRow
        enabled={isMobile}
        rootXstyle={appStyles.swipeRoot}
        contentXstyle={appStyles.swipeContent}
        actions={[
          {
            key: 'archive',
            label: archiveActionLabel,
            ariaLabel: archiveTooltipLabel,
            icon: <Archive className={stylex.props(appStyles.glyph16).className} />,
            hideLabel: true,
            xstyle: appStyles.archiveAction,
            onClick: () => onArchive(session.id),
          },
        ]}
        onCommit={() => onArchive(session.id)}
      >
        {row}
      </SwipeActionRow>
      {renameDialog}
    </>
  );
});

export type LocalProjectItemProps = {
  machineId: MachineId;
  machineName?: string | null;
  project: LocalProjectMeta;
  /**
   * Whether the current user may remove this project. True for the current
   * device, and for remote devices the user owns (remote deletions are
   * dispatched to the owning machine via the local-project control channel).
   */
  canRemoveProject: boolean;
  removalState?: LocalProjectRemovalState | null;
  collapsed: boolean;
  /** Extra top-level rows revealed beyond {@link MAX_VISIBLE_SESSIONS}. */
  revealedRows: number;
  /** True when the canonical server reports additional pages beyond loaded rows. */
  remoteHasMore?: boolean;
  isSelected: boolean;
  sessionsForProject: SessionMeta[];
  /**
   * Map of parent session id -> non-archived child sessions. Used to roll up
   * sub-session activity time into the parent row's displayed timestamp.
   */
  childSessionsByParent: Map<string, SessionMeta[]>;
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>;
  /** Resolve a session's author (team scope only); null in solo / My-Tasks view. */
  resolveSessionAuthor?: (
    session: SessionMeta
  ) => { name?: string | null; image?: string | null } | null;
  formattedPath: string | null;
  defaultSessionTitle: string;
  selectedSessionId: string | null;
  removeProjectLabel: string;
  newChatLabel?: string;
  archiveTooltipLabel: string;
  archiveActionLabel: string;
  archiveConfirmLabel: string;
  isMobile: boolean;
  toggleLabel: string;
  onNavigateProject: (machineId: MachineId, localProjectId: string) => void;
  onNewChatInProject?: (machineId: MachineId, localProjectId: string) => void;
  onOpenProjectSettings?: (machineId: MachineId, localProjectId: string) => void;
  /** Opens the project editor seeded with this folder, to add more repositories. */
  onEditProject?: (machineId: MachineId, localProjectId: string, name: string) => void;
  onRevealProject?: (rootPath: string) => void;
  onArchiveProjectChats?: (sessionIds: string[]) => void;
  onMarkSectionRead?: MarkSectionRead;
  onNavigateSession: (sessionId: string, tabSessionId?: string) => void;
  onArchive: (sessionId: string) => void;
  onSnooze?: (sessionId: string, snoozedUntil: number) => void;
  onSettle?: (sessionId: string) => void;
  onMarkSessionUnread?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, nextTitle: string) => void | Promise<void>;
  onSetSessionParentConversation?: (
    sessionId: string,
    parentConversationId: string | null
  ) => void | Promise<void>;
  onToggleSessionPinned?: (sessionId: string, nextPinned: boolean) => void;
  pinSectionMenu?: SidebarPinSectionMenu;
  /** Conversations their parent places; they offer no Pin of their own. */
  followingSessionIds?: ReadonlySet<string>;
  onCopySessionUrl?: (sessionId: string) => void;
  onShareSessionWithTeam?: (sessionId: string) => void;
  sessionSharingById?: ReadonlyMap<string, SessionSharingState>;
  /** Opener session ids whose MCP-opened Sessions are collapsed in this list. */
  collapsedOpenedBySessionIds: Record<string, boolean>;
  onToggleOpenedBySessions: (openerSessionId: string) => void;
  /**
   * Maps a precise opener to the sidebar row that hosts the nesting. A Session
   * opened from a child Tab resolves to that Tab's root Session, which is the
   * one this list actually renders. Optional: a caller without a session cache
   * degrades to nesting on the precise opener (identity), which is correct
   * whenever that opener is already a root.
   */
  resolveOpenerRowId?: (openerSessionId: string | null | undefined) => string | null;
  /** Relation records for the shared parent rule (Tabs to owners, archived passed over). */
  parentLookup?: SidebarParentLookup;
  /** Names the Machine of a Session that joined this group under its opener. */
  resolveMachineName?: (machineId: MachineId) => string | null;
  onToggleCollapsed: (machineId: MachineId, localProjectId: LocalProjectId) => void;
  onShowMore: (groupKey: string) => void;
  onShowLess: (groupKey: string) => void;
  onRequestRemoval: (info: LocalProjectRemovalRequest) => void;
  dragHandle?: ReactNode;
};

const hoverActionClassName = SIDEBAR_HOVER_ACTION_CLASS;
const menuTriggerOpenClassName = SIDEBAR_MENU_TRIGGER_OPEN_CLASS;

/**
 * Folded-group status for local-project Sessions: each one counted by the mark
 * its row would draw, child Tabs rolled up exactly as the row rolls them up.
 */
function summarizeLocalSessionsActivity(
  sessions: Iterable<SessionMeta>,
  childSessionsByParent: Map<string, SessionMeta[]>,
  liveSessionStatuses: ReadonlyMap<string, SessionStatus>,
  sendStates: Readonly<Record<string, SessionSendState>>
): SidebarGroupActivity {
  const rows: (EffectiveSessionActivitySummary & { sendState?: SessionSendState })[] = [];
  for (const session of sessions) {
    rows.push({
      ...getEffectiveSessionActivitySummary(session, childSessionsByParent, liveSessionStatuses),
      sendState: sendStates[session.id],
    });
  }
  return summarizeSidebarGroupActivity(rows);
}

const LOCAL_PROJECT_SELECTION_PROP_KEYS: ReadonlySet<string> = new Set(['selectedSessionId']);

/**
 * `memo` equality for local-project sections: a `selectedSessionId` change only
 * re-renders the project(s) containing the previously or newly selected row,
 * instead of every project section in the sidebar. All other props fall back
 * to identity comparison.
 */
function localProjectItemPropsEqual(prev: LocalProjectItemProps, next: LocalProjectItemProps) {
  if (!shallowEqualExceptKeys(prev, next, LOCAL_PROJECT_SELECTION_PROP_KEYS)) return false;
  if (prev.selectedSessionId === next.selectedSessionId) return true;
  const contains = (id: string | null | undefined) =>
    id != null && next.sessionsForProject.some((session) => session.id === id);
  return !contains(prev.selectedSessionId) && !contains(next.selectedSessionId);
}

export const LocalProjectItem = memo(function LocalProjectItem({
  machineId,
  machineName,
  project,
  canRemoveProject,
  removalState = null,
  collapsed,
  revealedRows,
  remoteHasMore = false,
  isSelected,
  sessionsForProject,
  childSessionsByParent,
  liveSessionStatuses,
  resolveSessionAuthor,
  formattedPath,
  defaultSessionTitle,
  selectedSessionId,
  removeProjectLabel,
  newChatLabel,
  archiveTooltipLabel,
  archiveActionLabel,
  archiveConfirmLabel,
  isMobile,
  toggleLabel,
  onNavigateProject,
  onNewChatInProject,
  onOpenProjectSettings,
  onEditProject,
  onRevealProject,
  onArchiveProjectChats,
  onMarkSectionRead,
  onNavigateSession,
  onArchive,
  onSnooze,
  onSettle,
  onMarkSessionUnread,
  onRenameSession,
  onSetSessionParentConversation,
  onToggleSessionPinned,
  pinSectionMenu,
  followingSessionIds,
  onCopySessionUrl,
  onShareSessionWithTeam,
  sessionSharingById = EMPTY_SESSION_SHARING_BY_ID,
  collapsedOpenedBySessionIds,
  onToggleOpenedBySessions,
  // Default: nest on the precise opener, which is correct whenever it is a root.
  resolveOpenerRowId = normalizeSessionRowId,
  parentLookup,
  resolveMachineName,
  onToggleCollapsed,
  onShowMore,
  onShowLess,
  onRequestRemoval,
  dragHandle,
}: LocalProjectItemProps) {
  const { t } = useTranslation();
  // Whether the branch/time detail line is shown at all — a child's tall
  // connector must match whether its opener actually renders that line.
  const showBranchNames = useAtomValue(sidebarShowBranchNamesAtom);
  const groupKey = getLocalProjectSessionGroupKey(machineId, project.id);
  // Same opened-by presentation the GitHub/Chats groups use: MCP-opened
  // independent Sessions indent under the Session that created them, and a
  // list with no such relationship keeps its previous flat geometry.
  const { canRevealRows, hasMoreRows, sessionNodes } = useMemo(() => {
    const accessors = {
      getId: (session: SessionMeta) => session.id,
      // Nest under the opener's sidebar ROW, not necessarily the precise
      // opener: a Session created from a child Tab belongs under that Tab's
      // root Session, because child Tabs have no row here.
      getOpenedBySessionId: (session: SessionMeta) =>
        resolveSidebarLogicalParentRowId(session, parentLookup),
      isCollapsed: (openerId: string) => collapsedOpenedBySessionIds[openerId] === true,
      // Same contract as the other lists: this section is sorted by latest
      // activity, so an opener is ranked by its freshest opened Session.
      rootRank: (session: SessionMeta) =>
        getEffectiveLatestMessageAt(session, childSessionsByParent),
    } as const;
    const rootCount = countOpenedByTreeRoots(sessionsForProject, accessors);
    return {
      canRevealRows: rootCount > MAX_VISIBLE_SESSIONS || remoteHasMore,
      hasMoreRows: rootCount > MAX_VISIBLE_SESSIONS + revealedRows || remoteHasMore,
      sessionNodes: buildOpenedBySessionTree(sessionsForProject, {
        ...accessors,
        maxRoots: MAX_VISIBLE_SESSIONS + revealedRows,
      }),
    };
  }, [
    childSessionsByParent,
    collapsedOpenedBySessionIds,
    parentLookup,
    remoteHasMore,
    sessionsForProject,
    revealedRows,
  ]);
  const showTreeGutter = hasOpenedByTreeNesting(sessionNodes);
  const showMoreLabel = t('sessions.showMore', 'Show more');
  const showLessLabel = t('sessions.showLess', 'Show less');
  const trimmedMachineName =
    typeof machineName === 'string' && machineName.trim() ? machineName.trim() : null;
  const baseAriaLabel = formattedPath
    ? trimmedMachineName
      ? `${project.name} · ${trimmedMachineName} · ${formattedPath}`
      : `${project.name} · ${formattedPath}`
    : project.name;
  const removalStateLabel =
    removalState === 'waiting_for_device'
      ? t('sidebar.localProjects.remove.waitingForDevice', 'Waiting for device…')
      : removalState === 'removing'
        ? t('sidebar.localProjects.remove.removing', 'Removing…')
        : null;
  // A folded project still says whether anything inside it needs the user: the
  // mark each hidden row would draw, rolled up. Pinned Sessions are not here —
  // they stay visible in Pinned, so folding the project does not hide them.
  const sendStates = useAtomValue(sessionSendStatesAtom);
  const foldedChildrenActivityById = useMemo(
    () =>
      buildFoldedChildrenActivityMap(sessionNodes, (session) => ({
        ...getEffectiveSessionActivitySummary(session, childSessionsByParent, liveSessionStatuses),
        sendState: sendStates[session.id] ?? null,
      })),
    [childSessionsByParent, liveSessionStatuses, sendStates, sessionNodes]
  );
  const collapsedActivity = useMemo(
    () =>
      collapsed && !removalState
        ? summarizeLocalSessionsActivity(
            sessionsForProject,
            childSessionsByParent,
            liveSessionStatuses,
            sendStates
          )
        : null,
    [
      childSessionsByParent,
      collapsed,
      liveSessionStatuses,
      removalState,
      sendStates,
      sessionsForProject,
    ]
  );
  const collapsedActivityDescription = useSidebarGroupActivityDescription(collapsedActivity);
  const ariaLabel = [baseAriaLabel, removalStateLabel, collapsedActivityDescription]
    .filter(Boolean)
    .join(' · ');
  const showSelectedState = isSelected && !isMobile;
  const handleNavigate = useCallback(() => {
    if (removalState) return;
    onNavigateProject(machineId, project.id);
  }, [machineId, onNavigateProject, project.id, removalState]);
  // A project being removed is inert; every other project row navigates,
  // including projects on a teammate's shared machine.
  const projectCanNavigate = removalState === null;
  // Mobile has no hover, so both row controls stay desktop-only, exactly like
  // the ⋯ on session rows.
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const projectMenuLabel = t('sessions.moreActions', 'More actions');
  const projectSettingsLabel = t('sidebar.localProjects.settings', 'Project settings');
  const revealProjectLabel = t('sidebar.localProjects.reveal', 'Reveal in file manager');
  const archiveProjectChatsLabel = t('sidebar.localProjects.archiveChats', 'Archive chats');
  const archivableSessionIds = useMemo(
    () => sessionsForProject.map((session) => session.id),
    [sessionsForProject]
  );
  const revealPath = onRevealProject && formattedPath ? formattedPath : null;
  const editProjectLabel = t(
    'sidebar.localProjects.editProject',
    'Combine with other folders or repositories…'
  );
  const showProjectMenu =
    !isMobile &&
    (canRemoveProject ||
      Boolean(onOpenProjectSettings) ||
      Boolean(onEditProject) ||
      Boolean(revealPath) ||
      Boolean(onMarkSectionRead) ||
      Boolean(onArchiveProjectChats));
  const showNewChatButton = Boolean(onNewChatInProject) && projectCanNavigate && !isMobile;
  const ProjectFolderIcon = collapsed ? Folder : FolderOpen;

  const projectRow = (
    <div
      role={projectCanNavigate ? 'button' : undefined}
      tabIndex={projectCanNavigate ? 0 : -1}
      aria-label={ariaLabel}
      aria-current={isSelected ? 'page' : undefined}
      aria-disabled={!projectCanNavigate ? true : undefined}
      data-id={`project:${machineId}:${project.id}`}
      data-scope-item="row"
      data-sidebar-project-key={`${machineId}:${project.id}`}
      // Own attribute rather than Radix's `data-state`: TooltipTrigger
      // and ContextMenuTrigger both target this element through
      // `asChild`, so their `data-state` values collide here.
      data-menu-open={projectMenuOpen ? '' : undefined}
      className={cn(
        'group',
        stylex.props(
          appStyles.rowBox,
          appStyles.rowNormalPadding,
          appStyles.projectRow,
          sidebarSurface.heading,
          appStyles.rowInk,
          !showSelectedState && !isMobile && appStyles.rowHover,
          !showSelectedState && !isMobile && appStyles.projectHover,
          showSelectedState && appStyles.rowSelected,
          showSelectedState && appStyles.projectSelected,
          projectCanNavigate ? appStyles.navigable : appStyles.inert
        ).className,
        SIDEBAR_ROW_TEXT_CLASS
      )}
      onClick={handleNavigate}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        handleNavigate();
      }}
    >
      <button
        type="button"
        {...stylex.props(appStyles.leadingSlot)}
        aria-label={toggleLabel}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          onToggleCollapsed(machineId, project.id);
        }}
      >
        {/* Open folder while expanded, closed while collapsed. Same stroke and
            resting ink as the navigation icons above, coming up to the row's
            ink with the hover or selected fill. */}
        <ProjectFolderIcon
          strokeWidth={1.5}
          className={cn(
            stylex.props(
              appStyles.folderGlyph,
              showSelectedState ? appStyles.currentInk : appStyles.folderHoverInk,
              // Mobile: chevron is always visible so the folder icon must hide
              // permanently to avoid stacking. Desktop keeps the hover swap.
              isMobile ? appStyles.hidden : appStyles.folderDesktop
            ).className
          )}
        />
        <ChevronDown
          strokeWidth={1.5}
          className={cn(
            stylex.props(
              appStyles.chevronGlyph,
              isMobile ? appStyles.shown : appStyles.chevronDesktop,
              collapsed ? appStyles.collapsedChevron : appStyles.expandedChevron
            ).className
          )}
        />
      </button>
      <span {...stylex.props(appStyles.projectTitle)}>{project.name}</span>

      {removalStateLabel ? (
        <Tooltip.Root>
          <Tooltip.Trigger
            delay={300}
            render={
              <span
                className={cn(
                  SIDEBAR_CAPTION_TEXT_CLASS,
                  stylex.props(appStyles.removalStatus).className
                )}
              >
                {removalState === 'waiting_for_device' ? (
                  <Clock3
                    {...stylex.props(appStyles.glyph12, appStyles.waitingGlyph)}
                    aria-hidden="true"
                  />
                ) : (
                  <Spinner {...stylex.props(appStyles.glyph12)} aria-hidden="true" />
                )}
                <span {...stylex.props(appStyles.clippedCapped)}>{removalStateLabel}</span>
              </span>
            }
          />
          <Tooltip.Content side="right">{removalStateLabel}</Tooltip.Content>
        </Tooltip.Root>
      ) : showProjectMenu || showNewChatButton || dragHandle ? (
        <div {...stylex.props(appStyles.trailing)}>
          {showProjectMenu ? (
            <button
              type="button"
              className={cn(hoverActionClassName, menuTriggerOpenClassName)}
              aria-label={projectMenuLabel}
              onClick={(event) => {
                // Open the row's own right-click menu from a left click.
                event.preventDefault();
                event.stopPropagation();
                const rect = event.currentTarget.getBoundingClientRect();
                event.currentTarget.dispatchEvent(
                  new MouseEvent('contextmenu', {
                    bubbles: true,
                    cancelable: true,
                    clientX: Math.round(rect.left),
                    clientY: Math.round(rect.bottom),
                  })
                );
              }}
            >
              <MoreHorizontal {...stylex.props(appStyles.glyph14)} />
            </button>
          ) : null}
          {showNewChatButton ? (
            <button
              type="button"
              className={hoverActionClassName}
              aria-label={newChatLabel}
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onNewChatInProject?.(machineId, project.id);
              }}
            >
              <SquarePen {...stylex.props(appStyles.glyph14)} />
            </button>
          ) : null}
          {dragHandle}
        </div>
      ) : null}
      {collapsedActivity ? (
        // The row's path tooltip carries the description; a second hover
        // surface on the mark would open alongside it.
        <SidebarGroupActivityMark activity={collapsedActivity} describe={false} />
      ) : null}
    </div>
  );

  return (
    <div>
      <div
        className={cn(
          'group',
          stylex.props(appStyles.flexRow, appStyles.projectListSpacing).className,
          SIDEBAR_STICKY_SUBSECTION_HEADER_CLASS
        )}
      >
        <ContextMenu.Root onOpenChange={setProjectMenuOpen}>
          <Tooltip.Root>
            <Tooltip.Trigger
              delay={500}
              render={showProjectMenu ? <ContextMenu.Trigger render={projectRow} /> : projectRow}
            />
            {formattedPath || trimmedMachineName || collapsedActivityDescription ? (
              <Tooltip.Content
                side="right"
                align="start"
                className={stylex.props(appStyles.projectTooltip).className}
              >
                <div
                  className={cn(
                    SIDEBAR_HELPER_TEXT_CLASS,
                    stylex.props(appStyles.tooltipLines).className
                  )}
                >
                  {trimmedMachineName ? (
                    <span {...stylex.props(appStyles.muted)}>{trimmedMachineName}</span>
                  ) : null}
                  {formattedPath ? (
                    <span
                      className={cn(
                        SIDEBAR_CAPTION_TEXT_CLASS,
                        stylex.props(appStyles.mono).className
                      )}
                    >
                      {formattedPath}
                    </span>
                  ) : null}
                  {collapsedActivityDescription ? (
                    <span data-sidebar-group-activity-description="">
                      {collapsedActivityDescription}
                    </span>
                  ) : null}
                </div>
              </Tooltip.Content>
            ) : null}
          </Tooltip.Root>
          {showProjectMenu ? (
            <ContextMenu.Content minWidth={180}>
              <PluginProjectMenu machineId={machineId} projectId={project.id} />
              {onMarkSectionRead ? (
                <SidebarSectionReadItem
                  contextMenu
                  onMarkSectionRead={onMarkSectionRead}
                  getUnreadIds={() =>
                    sessionsForProject.flatMap((session) =>
                      getEffectiveSessionActivitySummary(session, childSessionsByParent)
                        .hasUnreadMessages
                        ? [session.id]
                        : []
                    )
                  }
                />
              ) : null}
              {onEditProject && projectCanNavigate ? (
                <ContextMenu.Item
                  icon={Folders}
                  onClick={() => {
                    onEditProject(machineId, project.id, project.name);
                  }}
                >
                  {editProjectLabel}
                </ContextMenu.Item>
              ) : null}
              {onOpenProjectSettings ? (
                <ContextMenu.Item
                  icon={Settings2}
                  onClick={() => {
                    onOpenProjectSettings(machineId, project.id);
                  }}
                >
                  {projectSettingsLabel}
                </ContextMenu.Item>
              ) : null}
              {revealPath ? (
                <ContextMenu.Item
                  icon={FolderOpen}
                  onClick={() => {
                    onRevealProject?.(revealPath);
                  }}
                >
                  {revealProjectLabel}
                </ContextMenu.Item>
              ) : null}
              {onArchiveProjectChats ? (
                <ContextMenu.Item
                  disabled={archivableSessionIds.length === 0}
                  icon={Archive}
                  onClick={() => {
                    onArchiveProjectChats(archivableSessionIds);
                  }}
                >
                  {archiveProjectChatsLabel}
                </ContextMenu.Item>
              ) : null}
              {canRemoveProject &&
              (onOpenProjectSettings || revealPath || onArchiveProjectChats) ? (
                <ContextMenu.Separator />
              ) : null}
              {canRemoveProject ? (
                <ContextMenu.Item
                  icon={Trash2}
                  onClick={() => {
                    onRequestRemoval({
                      machineId,
                      localProjectId: project.id,
                      name: project.name,
                      originalRootPath: project.rootPath,
                    });
                  }}
                >
                  {removeProjectLabel}
                </ContextMenu.Item>
              ) : null}
            </ContextMenu.Content>
          ) : null}
        </ContextMenu.Root>
      </div>

      {/* An expanded project with nothing to list renders no container: an empty
          child of the space-y parent would still add its gap, so expanding an
          empty folder would nudge everything below it. */}
      {!collapsed && sessionNodes.length > 0 ? (
        <div className={SIDEBAR_ROW_LIST_CLASS}>
          {sessionNodes.map((node, nodeIndex) => {
            const session = node.item;
            const activity = getEffectiveSessionActivitySummary(
              session,
              childSessionsByParent,
              liveSessionStatuses
            );
            const openedByTree = buildSessionRowOpenedByTreeSlot(node, t, () =>
              onToggleOpenedBySessions(session.id)
            );
            // A Session nested here from another work context describes its
            // own location, never this project's.
            const inProject =
              session.machineId === machineId &&
              session.project?.kind === 'local' &&
              session.project.localProjectId === project.id;
            const foldedChildrenActivity = foldedChildrenActivityById.get(node.id) ?? null;
            return (
              <SessionOpenedByTreeRow key={session.id} depth={node.depth} gutter={showTreeGutter}>
                <LocalProjectSessionItem
                  session={session}
                  isWorking={activity.isWorking}
                  isWaitingPermission={activity.isWaitingPermission}
                  hasFailedTurn={activity.hasFailedTurn}
                  hasUnreadMessages={activity.hasUnreadMessages}
                  foldedChildrenActivity={foldedChildrenActivity}
                  effectiveLatestMessageAt={activity.latestMessageAt}
                  defaultSessionTitle={defaultSessionTitle}
                  projectName={inProject ? project.name : null}
                  machineName={
                    inProject
                      ? trimmedMachineName
                      : (resolveMachineName?.(session.machineId) ?? null)
                  }
                  author={resolveSessionAuthor?.(session) ?? null}
                  isSelected={session.id === selectedSessionId}
                  workspaceSlug={null}
                  onNavigate={onNavigateSession}
                  onArchive={onArchive}
                  onSnooze={onSnooze}
                  onSettle={onSettle}
                  onMarkUnread={onMarkSessionUnread}
                  onRename={onRenameSession}
                  onSetParentConversation={onSetSessionParentConversation}
                  currentParentId={resolveSidebarLogicalParentRowId(session, parentLookup)}
                  followsParent={followingSessionIds?.has(session.id) === true}
                  onTogglePinned={onToggleSessionPinned}
                  pinSectionMenu={pinSectionMenu}
                  onCopyUrl={onCopySessionUrl}
                  onShareWithTeam={onShareSessionWithTeam}
                  openerSessionId={session.openedBySessionId ?? null}
                  openerRootSessionId={resolveSidebarOpenerProvenanceRootId(
                    session,
                    resolveOpenerRowId
                  )}
                  openedByTree={openedByTree}
                  followsOpener={sessionNodes[nodeIndex - 1]?.depth === 0}
                  followsTallOpener={
                    sessionNodes[nodeIndex - 1]?.depth === 0 &&
                    sessionNodes[nodeIndex - 1]?.item.isWorktree === true &&
                    showBranchNames
                  }
                  sharing={sessionSharingById.get(session.id)}
                  archiveTooltipLabel={archiveTooltipLabel}
                  archiveActionLabel={archiveActionLabel}
                  archiveConfirmLabel={archiveConfirmLabel}
                  isMobile={isMobile}
                />
              </SessionOpenedByTreeRow>
            );
          })}
          {canRevealRows && hasMoreRows ? (
            <SidebarShowMoreButton
              data-id={`show-more:${groupKey}`}
              data-scope-item="row"
              data-sidebar-show-more={groupKey}
              label={showMoreLabel}
              isMobile={isMobile}
              onClick={() => onShowMore(groupKey)}
            />
          ) : null}
          {canRevealRows && revealedRows > 0 ? (
            <SidebarShowMoreButton
              data-id={`show-less:${groupKey}`}
              data-scope-item="row"
              data-sidebar-show-less={groupKey}
              label={showLessLabel}
              isMobile={isMobile}
              onClick={() => onShowLess(groupKey)}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}, localProjectItemPropsEqual);

const SortableLocalProjectItem = memo(
  function SortableLocalProjectItem({
    sortableId,
    canReorder,
    ...props
  }: LocalProjectItemProps & { sortableId: string; canReorder: boolean }) {
    const { t } = useTranslation();
    const {
      attributes,
      listeners,
      setNodeRef,
      setActivatorNodeRef,
      transform,
      transition,
      isDragging,
    } = useSortable({ id: sortableId, disabled: !canReorder });
    const constrainedTransform = transform ? { ...transform, x: 0, scaleX: 1, scaleY: 1 } : null;
    const dragHandle = canReorder ? (
      <button
        type="button"
        ref={setActivatorNodeRef}
        className={cn(hoverActionClassName, stylex.props(appStyles.dragHandle).className)}
        aria-label={t('sidebar.localProjects.reorder', 'Reorder project')}
        {...attributes}
        {...listeners}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <GripVertical {...stylex.props(appStyles.glyph14)} />
      </button>
    ) : undefined;

    return (
      <div
        ref={setNodeRef}
        style={{
          transform: CSS.Transform.toString(constrainedTransform),
          transition,
        }}
        className={stylex.props(appStyles.sortable, isDragging && appStyles.dragging).className}
        data-local-project-sortable-id={sortableId}
      >
        <LocalProjectItem {...props} dragHandle={dragHandle} />
      </div>
    );
  },
  (prev, next) =>
    prev.sortableId === next.sortableId &&
    prev.canReorder === next.canReorder &&
    localProjectItemPropsEqual(prev, next)
);

const EMPTY_REPO_STATES: SessionListRepoState[] = [];

function VisibleSidebarEagerSync({
  sessions,
  allActiveSessions,
}: {
  sessions: readonly SessionMeta[];
  allActiveSessions: readonly SessionMeta[];
}) {
  useReportVisibleSessionsForEagerSync('loro-app-sidebar', sessions, allActiveSessions);
  return null;
}

function SidebarKeyboardNavReporter(opts: Parameters<typeof useSidebarKeyboardNav>[0]) {
  useSidebarKeyboardNav(opts);
  return null;
}

function sameParentRecords(
  prev: readonly SidebarParentRecord[] | undefined,
  next: readonly SidebarParentRecord[] | undefined
): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (
      a.id !== b.id ||
      (a.parentSessionId ?? null) !== (b.parentSessionId ?? null) ||
      a.parentConversationId !== b.parentConversationId ||
      (a.openedBySessionId ?? null) !== (b.openedBySessionId ?? null) ||
      (a.openedByRootSessionId ?? null) !== (b.openedByRootSessionId ?? null) ||
      (a.isArchived === true) !== (b.isArchived === true)
    ) {
      return false;
    }
  }
  return true;
}

function sameSessionList(prev: readonly SessionMeta[], next: readonly SessionMeta[]): boolean {
  return (
    prev === next ||
    (prev.length === next.length && prev.every((session, index) => session === next[index]))
  );
}

const NO_NAVIGATION_ITEMS: ReturnType<typeof buildSidebarNavigationItems> = [];

export function LoroAppSidebar({
  className,
  xstyle,
  overlay = false,
  pauseSidebarSourcesWhenHidden = false,
  railContainer = null,
}: LoroAppSidebarProps) {
  const { t } = useTranslation();
  const router = useRouter();
  // Narrow subscription: the sidebar only derives state from pathname + search,
  // so hash/history-state-only navigations no longer re-render the whole tree.
  const location = useLocation({
    select: (l) => ({ pathname: l.pathname, search: l.search }),
  });
  const isMobile = useIsMobile();
  const multiWorkspaceAvailable = useAppCapability('multiWorkspace');
  const githubAvailable = useAppCapability('githubIntegration');
  const { openSettings, preloadSettings } = useOpenSettings();

  const user = useAtomValue(userAtom);
  const userId = user?.id ?? null;
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const atomWorkspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const routeTargetSlug = useWorkspaceRouteTargetSlug();
  const workspaceSlug = routeTargetSlug ?? atomWorkspaceSlug;
  const setWorkspaceContext = useSetAtom(setWorkspaceContextAtom);
  const connectionUiState = useAtomValue(lodyConnectionUiStateAtom);
  const setMobileDrawerOpen = useSetAtom(setMobileDrawerOpenAtom);
  const language = useAtomValue(languageAtom);
  const desktopUpdate = useSidebarDesktopUpdate();
  const isElectronFullscreen = useElectronFullscreen();

  const defaultSessionTitle = t('sessions.untitled', 'Untitled session');

  const closeMobileDrawer = useCallback(() => {
    if (!isMobile) return;
    setMobileDrawerOpen(false);
  }, [isMobile, setMobileDrawerOpen]);

  const {
    organizations,
    activeOrganization,
    switchOrganization,
    role: workspaceRole,
  } = useOrganization();
  const runtime = useAtomValue(activeWorkspaceRuntimeAtom);
  const navigateWorkspace = useCallback(
    (slug: string) => {
      void router.navigate({ to: '/$workspaceName/chat', params: { workspaceName: slug } });
    },
    [router]
  );
  const workspaceNavigation = useSidebarWorkspaceNavigation({
    encryptedAccountId: runtime?.contentMode === 'e2ee' ? runtime.accountId : null,
    organizations,
    switchOrganization,
    setContext: setWorkspaceContext,
    navigate: navigateWorkspace,
    close: closeMobileDrawer,
  });

  const runtimeInitFailure = useAtomValue(workspaceRuntimeInitFailureAtom);
  const docMetaScope = useAtomValue(docMetaCacheScopeAtom);
  const organizationsReady = Array.isArray(organizations);
  const expectedWorkspace = useMemo(() => {
    if (!organizationsReady) {
      return null;
    }
    const slug = workspaceSlug;
    if (!slug) {
      return null;
    }
    return organizations.find((org) => org.slug === slug) ?? null;
  }, [organizations, organizationsReady, workspaceSlug]);
  const expectedWorkspaceId = expectedWorkspace?.id ?? null;
  const expectedWorkspaceName = expectedWorkspace?.name ?? null;
  const workspaceDataScope = useMemo(
    () =>
      workspaceSlug
        ? resolveWorkspaceDataScope({
            targetSlug: workspaceSlug,
            runtime,
            runtimeInitFailure,
            docMetaScope,
            organizationsReady,
            expectedWorkspaceId,
          })
        : null,
    [
      docMetaScope,
      expectedWorkspaceId,
      organizationsReady,
      runtime,
      runtimeInitFailure,
      workspaceSlug,
    ]
  );
  const workspaceDataReady = workspaceDataScope?.status === 'ready';
  const scopedWorkspaceId = workspaceDataReady ? workspaceDataScope.workspaceId : null;
  const workspaceSecurity = useWorkspaceSecurityContext(scopedWorkspaceId ?? workspaceId);
  const [navUnsupportedWorkspaceId, setNavUnsupportedWorkspaceId] = useState<string | null>(null);
  const navTransport = useMemo(
    () =>
      scopedWorkspaceId &&
      scopedWorkspaceId !== navUnsupportedWorkspaceId &&
      workspaceSecurity.mode !== 'e2ee' &&
      runtime?.contentMode !== 'e2ee'
        ? (getCanonicalWorkspaceTransportProvider()?.createNavigationTransport?.(
            scopedWorkspaceId
          ) ?? null)
        : null,
    [navUnsupportedWorkspaceId, runtime?.contentMode, scopedWorkspaceId, workspaceSecurity.mode]
  );
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const {
    sessions: visibleSessions,
    allActiveSessions,
    workspaceHistoryReadable,
    historyOnlySessionIds,
  } = useVisibleSessionMetas({
    workspaceId: scopedWorkspaceId,
    enabled: workspaceDataReady && (!navTransport || botModeEnabled),
  });
  // A Bot's conversations live on its page. Only the rail layout has the list that
  // leads there, so every other layout keeps them among the Sessions.
  const showsRail = railContainer !== null && !isMobile;
  const todayPinned = useAtomValue(todayPinnedAtom);
  const botHostedSessions = useBotHostedSessions();
  const sessions = useMemo(
    () =>
      showsRail && botHostedSessions.size > 0
        ? visibleSessions.filter((session) => !botHostedSessions.has(session.id))
        : visibleSessions,
    [botHostedSessions, showsRail, visibleSessions]
  );
  const {
    members: sharingMembers,
    isLoading: sharingMembersLoading,
    error: sharingMembersError,
    retry: retrySharingMembers,
  } = useWorkspaceMembers();
  const sessionsListLoading = Boolean(workspaceSlug) && !workspaceDataReady;
  const {
    machines: machineMetaMap,
    accessByMachineId: machineAccessByMachineId,
    sessionAccessViews,
    projects: visibleLocalProjectMap,
    showSessionSharing,
    resolve: resolveSessionSharing,
    shareWithTeam: shareSessionWithTeam,
  } = useSessionSharing({
    includeLocalProjectDetails: true,
    members: sharingMembers,
    membersLoading: sharingMembersLoading,
    membersError: sharingMembersError,
    retryMembers: retrySharingMembers,
    workspaceId: scopedWorkspaceId,
    enabled: workspaceDataReady,
  });
  const localMachineId = useAtomValue(localMachineIdAtom);
  const lastKnownLocalMachineId = useAtomValue(lastKnownLocalMachineIdAtom);
  const onlineMachineIds = useOnlineMachineIds();
  const visibleMachineIds = useMemo(() => Array.from(machineMetaMap.keys()), [machineMetaMap]);
  const pendingLocalProjectRemovals = usePendingLocalProjectRemovals(visibleMachineIds);
  useLocalProjectRemovalResultNotifications(visibleMachineIds);

  const selectedSessionId = useMemo(() => {
    return getSelectedSessionId(location.pathname, workspaceSlug);
  }, [location.pathname, workspaceSlug]);
  const selectedBotId = useMemo(() => {
    const match = location.pathname.match(/\/bots\/([^/?#]+)/);
    if (!match?.[1] || match[1] === 'new') return null;
    return decodeURIComponent(match[1]);
  }, [location.pathname]);
  const isNewBotRoute = Boolean(
    workspaceSlug && location.pathname === `/${workspaceSlug}/bots/new`
  );
  // Row handlers read the selection at call time: depending on it would hand
  // every sidebar row a new callback on each switch and re-render all of them.
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;
  const selectedLocalProjectKey = useMemo(() => {
    return getSelectedLocalProjectKey(
      location.pathname,
      workspaceSlug,
      location.search as Record<string, unknown>
    );
  }, [location.pathname, location.search, workspaceSlug]);
  // Detect if the user navigated to new session with a specific context/repo from sidebar
  const activeNewSessionGroup = useMemo(() => {
    if (!isHomeRoute(location.pathname, workspaceSlug) || selectedSessionId) return null;
    const search = location.search as Record<string, unknown>;
    const context = search?.context;
    if (context === 'chat') return ONLY_CHATS_KEY;
    if ((context === 'github' || context === 'gitlab') && typeof search?.repo === 'string')
      return search.repo;
    // Local project selection is handled by selectedLocalProjectKey, but we still need
    // to suppress the "home" nav highlight when a local project is selected via search params.
    if (context === 'local') return '__local_project__';
    return null;
  }, [location.pathname, location.search, selectedSessionId, workspaceSlug]);

  const openToday = useOpenToday();
  // Open Today from anywhere; rebindable in Settings > Keyboard shortcuts.
  useCommand({
    id: 'today.open',
    title: t('commands.today.open', 'Open Today'),
    titleKey: 'commands.today.open',
    category: 'Navigation',
    keybindings: getCommandKeybindings('today.open'),
    when: () => Boolean(workspaceSlug),
    run: () => {
      if (workspaceSlug) openToday({ workspaceSlug, sameWorkspace: true });
    },
  });
  useCommand({
    id: 'prs.open',
    title: t('commands.prs.open', 'Open Pull Requests'),
    titleKey: 'commands.prs.open',
    category: 'Navigation',
    keybindings: getCommandKeybindings('prs.open'),
    when: () => Boolean(workspaceSlug),
    run: () => {
      if (!workspaceSlug) return;
      closeMobileDrawer();
      void router.navigate({
        to: '/$workspaceName/prs',
        params: { workspaceName: workspaceSlug },
      });
    },
  });
  const activeNav = useMemo(() => {
    if (isArchiveRoute(location.pathname, workspaceSlug)) return 'archive';
    if (workspaceSlug && location.pathname.startsWith(`/${workspaceSlug}/schedules`))
      return 'schedules';
    if (workspaceSlug && location.pathname.startsWith(`/${workspaceSlug}/today`)) return 'today';
    if (isNewBotRoute) return 'bot';
    if (workspaceSlug && location.pathname.startsWith(`/${workspaceSlug}/prs`)) return 'prs';
    if (
      isHomeRoute(location.pathname, workspaceSlug) &&
      !selectedSessionId &&
      !activeNewSessionGroup
    )
      return 'home';
    return null;
  }, [activeNewSessionGroup, isNewBotRoute, location.pathname, selectedSessionId, workspaceSlug]);

  const [taskOwnerSelection, setTaskOwnerSelection] = useAtom(taskOwnerSelectionAtom);
  const [taskMachineSelection, setTaskMachineSelection] = useAtom(taskMachineSelectionAtom);
  const chatScope = taskOwnerSelection.scope;
  const scope: SessionListScope = chatScope;
  const { currentUserId: myAccountId } = useMySessionScope();

  // Local-project sessions bypass buildSessionListRows, so resolve their author
  // (creator) here from org members — only in team scope, mirroring the mapping's own
  // gate so a solo / My-Tasks view never shows a redundant "always you" author.
  const sidebarMembers = useMemo(
    () =>
      sharingMembers.length > 0
        ? sharingMembers.map((member) => ({
            userId: member.userId,
            user: {
              name: member.displayName ?? member.name,
              image: member.image ?? null,
            },
          }))
        : activeOrganization?.members,
    [activeOrganization?.members, sharingMembers]
  );
  const membersByUserId = useMemo(() => {
    const map = new Map<string, { name?: string | null; image?: string | null }>();
    for (const member of sidebarMembers ?? []) {
      if (member.user) map.set(member.userId, { name: member.user.name, image: member.user.image });
    }
    return map;
  }, [sidebarMembers]);
  // Only attribute an owner on a multi-member workspace: a solo workspace's tasks
  // are "always you", so an author avatar there would be redundant. Mirrors the
  // same gate in `buildSessionListRows` so both row paths agree.
  const isMultiMemberWorkspace = membersByUserId.size > 1;
  const workspaceMemberIds = useMemo(() => [...membersByUserId.keys()], [membersByUserId]);
  // `null` lists every owner: All Tasks with nobody chosen.
  const taskOwnerFilter = useMemo(
    () => resolveTaskOwnerFilter(taskOwnerSelection, myAccountId, workspaceMemberIds),
    [taskOwnerSelection, myAccountId, workspaceMemberIds]
  );
  // The people still in effect, so a departed member never marks the filter as narrowed.
  const selectedTaskOwnerIds = useMemo<readonly string[]>(
    () => (chatScope === 'team' && taskOwnerFilter ? [...taskOwnerFilter] : []),
    [chatScope, taskOwnerFilter]
  );
  const filterMembers = useMemo<SidebarFilterMember[]>(() => {
    const listed: SidebarFilterMember[] = [];
    for (const [userId, member] of membersByUserId) {
      listed.push({
        userId,
        name: member.name?.trim() || userId,
        image: member.image,
        isCurrentUser: userId === myAccountId,
      });
    }
    // You first, then teammates by name.
    return listed.sort(
      (a, b) =>
        Number(!!b.isCurrentUser) - Number(!!a.isCurrentUser) || a.name.localeCompare(b.name)
    );
  }, [membersByUserId, myAccountId]);
  const [canonicalMachineIdsState, setCanonicalMachineIdsState] = useState<{
    workspaceId: string | null;
    ids: readonly string[];
  }>({ workspaceId: null, ids: [] });
  const filterMachines = useMemo<SidebarFilterMachine[]>(() => {
    const baseSessions = sessionsListLoading ? [] : sessions;
    const canonicalSessions =
      !sessionsListLoading && canonicalMachineIdsState.workspaceId === scopedWorkspaceId
        ? canonicalMachineIdsState.ids.map((machineId) => ({ machineId }))
        : [];
    return selectSidebarFilterMachines({
      machines: machineMetaMap,
      onlineMachineIds,
      sessions:
        canonicalSessions.length > 0 ? [...baseSessions, ...canonicalSessions] : baseSessions,
      localMachineId: localMachineId ?? lastKnownLocalMachineId,
    });
  }, [
    canonicalMachineIdsState,
    machineMetaMap,
    onlineMachineIds,
    scopedWorkspaceId,
    sessionsListLoading,
    sessions,
    localMachineId,
    lastKnownLocalMachineId,
  ]);
  const canFilterByMachine = filterMachines.length > 1;
  const knownFilterMachineIds = useMemo(
    () => (sessionsListLoading ? [] : filterMachines.map((machine) => machine.machineId)),
    [sessionsListLoading, filterMachines]
  );
  // `null` lists every machine: either nothing chosen or workspace has at most one candidate.
  const taskMachineFilter = useMemo(() => {
    if (!sessionsListLoading && !canFilterByMachine) return null;
    return resolveTaskMachineFilter(taskMachineSelection, knownFilterMachineIds);
  }, [sessionsListLoading, canFilterByMachine, taskMachineSelection, knownFilterMachineIds]);
  const selectedTaskMachineIds = useMemo<readonly string[]>(
    () => (canFilterByMachine && taskMachineFilter ? [...taskMachineFilter] : []),
    [canFilterByMachine, taskMachineFilter]
  );
  const resolveSessionAuthor = useCallback(
    (session: SessionMeta) =>
      scope === 'team' && isMultiMemberWorkspace
        ? (membersByUserId.get(session.userId) ?? null)
        : null,
    [scope, isMultiMemberWorkspace, membersByUserId]
  );
  const [organizeMode, setOrganizeMode] = useAtom(sidebarOrganizeModeAtom);
  const navigationZone = useMemo(() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  }, []);
  const navigationGroupBy: NavigationGroupBy =
    organizeMode === 'status' ? 'status' : organizeMode === 'updated' ? 'recent' : 'project';
  const navigationList = useMemo<NavigationList>(
    () => ({
      kind: 'active',
      scope: chatScope === 'my' ? 'mine' : 'team',
      ...(chatScope === 'team' && taskOwnerFilter !== null
        ? { owners: Array.from(taskOwnerFilter) }
        : {}),
      ...(taskMachineFilter !== null ? { machines: Array.from(taskMachineFilter) } : {}),
      groupBy: navigationGroupBy,
      zone: navigationZone,
    }),
    [chatScope, taskOwnerFilter, taskMachineFilter, navigationGroupBy, navigationZone]
  );
  const navigationView = useNavigationView({
    transport: navTransport,
    list: navigationList,
    enabled: Boolean(navTransport) && workspaceDataReady,
  });
  useEffect(() => {
    if (
      scopedWorkspaceId &&
      navigationView.error &&
      isCanonicalUnsupportedError(navigationView.error)
    ) {
      setNavUnsupportedWorkspaceId(scopedWorkspaceId);
    }
  }, [navigationView.error, scopedWorkspaceId]);
  const canonicalProjection = useMemo(
    () =>
      navTransport
        ? buildCanonicalSidebarProjection(
            navigationView,
            showsRail && botHostedSessions.size > 0 ? botHostedSessions : undefined
          )
        : null,
    [botHostedSessions, navTransport, navigationView, showsRail]
  );
  const canonicalProjectionRef = useLatestRef(canonicalProjection);
  const navigationViewRef = useLatestRef(navigationView);
  useEffect(() => {
    if (!navTransport) {
      setCanonicalMachineIdsState((prev) =>
        prev.workspaceId === null && prev.ids.length === 0 ? prev : { workspaceId: null, ids: [] }
      );
      return;
    }
    setCanonicalMachineIdsState((prev) => {
      const next = prev.workspaceId === scopedWorkspaceId ? new Set(prev.ids) : new Set<string>();
      const beforeSize = next.size;
      if (canonicalProjection) {
        for (const row of canonicalProjection.navRowById.values()) {
          if (row.machineId) next.add(row.machineId);
        }
        for (const group of canonicalProjection.localProjectGroups) {
          if (group.machineId) next.add(group.machineId);
        }
      }
      if (prev.workspaceId === scopedWorkspaceId && next.size === beforeSize) return prev;
      return { workspaceId: scopedWorkspaceId, ids: [...next] };
    });
  }, [canonicalProjection, navTransport, scopedWorkspaceId]);
  const [showUpdatedProjectNames, setShowUpdatedProjectNames] = useAtom(
    sidebarUpdatedShowProjectNamesAtom
  );
  const [showBranchNames, setShowBranchNames] = useAtom(sidebarShowBranchNamesAtom);
  const [hideEmptyProjects, setHideEmptyProjects] = useAtom(sidebarHideEmptyProjectsAtom);
  const setSidebarCollapsed = useSetAtom(sidebarCollapsedAtom);
  const [sidebarLastWidth, setSidebarLastWidth] = useAtom(sidebarLastWidthAtom);
  const handleChatScopeChanged = useCallback(
    (nextScope: SessionListScope) => {
      setTaskOwnerSelection({ scope: nextScope, memberIds: [] });
    },
    [setTaskOwnerSelection]
  );
  const handleToggleTaskOwner = useCallback(
    (userId: string) => {
      setTaskOwnerSelection(toggleTaskOwnerSelection(taskOwnerSelection, userId, myAccountId));
    },
    [setTaskOwnerSelection, taskOwnerSelection, myAccountId]
  );
  const handleToggleTaskMachine = useCallback(
    (machineId: string) => {
      setTaskMachineSelection(toggleTaskMachineSelection(taskMachineSelection, machineId));
    },
    [setTaskMachineSelection, taskMachineSelection]
  );
  const handleClearTaskMachines = useCallback(
    () => setTaskMachineSelection([]),
    [setTaskMachineSelection]
  );
  const handleOrganizeModeChange = useCallback(
    (nextMode: SidebarOrganizeMode) => {
      setOrganizeMode(nextMode);
    },
    [setOrganizeMode]
  );
  const postHog = usePostHog();
  const handleShowUpdatedProjectNamesChange = useCallback(
    (next: boolean) => {
      capturePostHogEvent(postHog, 'settings/changed', {
        key: 'sidebar_updated_show_project_names',
        value: next,
      });
      setShowUpdatedProjectNames(next);
    },
    [postHog, setShowUpdatedProjectNames]
  );
  const handleShowBranchNamesChange = useCallback(
    (next: boolean) => {
      capturePostHogEvent(postHog, 'settings/changed', {
        key: 'sidebar_show_branch_names',
        value: next,
      });
      setShowBranchNames(next);
    },
    [postHog, setShowBranchNames]
  );
  const handleHideEmptyProjectsChange = useCallback(
    (next: boolean) => {
      capturePostHogEvent(postHog, 'settings/changed', {
        key: 'sidebar_hide_empty_projects',
        value: next,
      });
      setHideEmptyProjects(next);
    },
    [postHog, setHideEmptyProjects]
  );
  const store = useStore();
  const sessionSidebarCodeChangesOnly = useAtomValue(sessionSidebarCodeChangesOnlyAtom);
  const {
    archiveSession,
    archiveSessions,
    archiveSettledSessions,
    restoreSession,
    markSessionRead,
    markSessionUnread,
    runStatusViewCommand,
    snoozeSession,
    settleSession,
    moveSessionToFocus,
    setSessionParentConversation,
    updateSessionMetadata,
    updateSessionTitle,
  } = useSessionActions();
  const {
    pinSections,
    loaded: pinSectionsRead,
    failed: pinSectionsUnreadable,
  } = useWorkspaceCatalog();
  // A failed read cannot hold rows back forever: they fall back to the default section.
  const pinSectionsLoaded = pinSectionsRead || pinSectionsUnreadable;
  const { removeLocalProject } = useRemoveLocalProject();
  const liveSessionStatuses = useAtomValue(sessionLiveStatusesAtom);

  const archiveSessionWithConfirmation = useArchiveSessionWithConfirmation((sessionId, options) =>
    runArchiveActionWithUndo({
      store,
      sessionId,
      options,
      archiveSession,
      restoreSession,
      notice: t('sessions.status.archivedToast', 'Session archived'),
      undoLabel: t('common.undo', 'Undo'),
    })
  );
  const settleSessionWithConfirmation = useSettleSessionWithConfirmation((sessionId, options) =>
    runStatusActionWithUndo({
      store,
      sessionId,
      includeOpenedSessions: options?.includeOpenedSessions === true,
      run: () => settleSession(sessionId, options),
      updateSessionMetadata,
      notice: t('sessions.status.settledToast', 'Session settled'),
      undoLabel: t('common.undo', 'Undo'),
    })
  );
  const snoozeSessionWithConfirmation = useSnoozeSessionWithConfirmation(snoozeSession);
  const moveToFocusWithConfirmation = useMoveToFocusWithConfirmation(moveSessionToFocus);
  const rejectHistoryWrite = useCallback(
    (ids: string[]) => {
      if (!ids.some((id) => historyOnlySessionIds.has(id))) return false;
      toast.info(t('sessions.historyMachineUnavailable'));
      return true;
    },
    [historyOnlySessionIds, workspaceHistoryReadable, t]
  );
  const handleArchiveSession = useCallback(
    (sessionId: string) => {
      if (rejectHistoryWrite([sessionId])) return;
      void archiveSessionWithConfirmation(sessionId as SessionId)
        .then(async (archived) => {
          if (!archived || !workspaceSlug || selectedSessionIdRef.current !== sessionId) return;
          await router.navigate({
            to: '/$workspaceName/chat',
            params: { workspaceName: workspaceSlug },
          });
        })
        .catch((error: unknown) => {
          toast.error(error instanceof Error ? error.message : String(error));
        });
    },
    [archiveSessionWithConfirmation, rejectHistoryWrite, router, workspaceSlug]
  );

  const handleTogglePinSession = useCallback(
    (sessionId: string, nextPinned: boolean) => {
      void runStatusViewCommand(
        { type: 'setPinned', sessionId, pinned: nextPinned },
        effectiveStatusViewInputRef.current
      ).catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error))
      );
    },
    [runStatusViewCommand]
  );

  const handleMarkSessionUnread = useCallback(
    (sessionId: string) => {
      void markSessionUnread(sessionId as SessionId).catch((error: unknown) =>
        toast.error(error instanceof Error ? error.message : String(error))
      );
    },
    [markSessionUnread]
  );

  const handleSetSessionParentConversation = useCallback(
    async (sessionId: string, parentConversationId: string | null) => {
      if (rejectHistoryWrite([sessionId])) return;
      await setSessionParentConversation(
        sessionId as SessionId,
        parentConversationId as SessionId | null
      );
    },
    [rejectHistoryWrite, setSessionParentConversation]
  );

  const sessionById = useMemo(() => {
    const map = new Map<string, SessionMeta>();
    for (const session of [...allActiveSessions, ...sessions]) {
      map.set(session.id, session);
    }
    return map;
  }, [allActiveSessions, sessions]);
  const sessionSharingById = useMemo(() => {
    const map = new Map<string, SessionSharingState>();
    for (const [sessionId, session] of sessionById) {
      if (showSessionSharing || historyOnlySessionIds.has(sessionId))
        map.set(sessionId, resolveSessionSharing(session));
    }
    if (canonicalProjection && showSessionSharing) {
      for (const [sessionId, row] of canonicalProjection.navRowById) {
        if (!map.has(sessionId)) {
          map.set(sessionId, resolveSessionSharing(navSessionRowToSharingMeta(row)));
        }
      }
    }
    return map;
  }, [
    canonicalProjection,
    resolveSessionSharing,
    sessionById,
    showSessionSharing,
    historyOnlySessionIds,
  ]);
  // Rows display sharing but never act on it, so they get the action-free view,
  // and an unchanged session keeps its previous object (see sidebar-row-identity).
  const sidebarRowSharingById = useStableSidebarEntries(
    useMemo(() => {
      const map = new Map<string, SessionSharingState>();
      for (const [sessionId, sharing] of sessionSharingById) {
        map.set(sessionId, toSidebarRowSharing(sharing)!);
      }
      return map;
    }, [sessionSharingById])
  );
  const canonicalRowVisibilityPredicate = useMemo(() => {
    if (!showSessionSharing || machineAccessByMachineId.size === 0) return undefined;
    const visibleMachineIdSet = new Set<MachineId>(machineAccessByMachineId.keys());
    const ownedMachineIdSet = new Set<MachineId>();
    const openLocalProjectMachineIdSet = new Set<MachineId>();
    for (const [id, access] of machineAccessByMachineId) {
      if (myAccountId && access.ownerUserId === myAccountId) {
        ownedMachineIdSet.add(id);
      }
      if (myAccountId) {
        const resolved = resolveMachineAccess({
          machineId: id,
          machineOwnerUserId: access.ownerUserId,
          currentUserId: myAccountId,
          security: workspaceSecurity,
          shareEvidence: {
            kind: 'visibility_row',
            access,
            requireRegistered: true,
          },
        });
        if (resolved.kind === 'workspace_cloud_shared') {
          openLocalProjectMachineIdSet.add(id);
        }
      }
    }
    const visibleLocalProjectKeySet = new Set<string>(visibleLocalProjectMap.keys());
    return (row: NavSessionRow) =>
      resolveSessionVisibilityState(
        navSessionRowToSharingMeta(row),
        visibleMachineIdSet,
        visibleLocalProjectKeySet,
        {
          currentUserId: myAccountId,
          workspaceHistoryReadable,
          ownedMachineIds: ownedMachineIdSet,
          openLocalProjectMachineIds: openLocalProjectMachineIdSet,
          readSharedSessions: sessionAccessViews,
          workspaceId: scopedWorkspaceId,
        }
      ) === 'visible';
  }, [
    machineAccessByMachineId,
    myAccountId,
    scopedWorkspaceId,
    sessionAccessViews,
    showSessionSharing,
    visibleLocalProjectMap,
    workspaceHistoryReadable,
    workspaceSecurity,
  ]);
  const renderedCanonicalProjection = useMemo(
    () =>
      canonicalProjection
        ? applyCanonicalSidebarSharing(canonicalProjection, sidebarRowSharingById, {
            onlineMachineIds,
            liveSessionStatuses,
            isRowVisible: canonicalRowVisibilityPredicate,
          })
        : null,
    [
      canonicalProjection,
      canonicalRowVisibilityPredicate,
      liveSessionStatuses,
      onlineMachineIds,
      sidebarRowSharingById,
    ]
  );
  const sessionByIdRef = useLatestRef(sessionById);
  const sessionSharingByIdRef = useLatestRef(sessionSharingById);

  const copySessionUrl = useCallback(
    async (sessionId: string, successMessage: string) => {
      if (!workspaceId) return;
      if (typeof window === 'undefined') return;
      const url = buildSessionLink({ sessionId, workspaceId });
      await copyTextToClipboard(url);
      toast.success(successMessage);
    },
    [workspaceId]
  );

  const [pendingSessionShare, setPendingSessionShare] = useState<PendingSessionShare | null>(null);

  useEffect(() => {
    if (!showSessionSharing) setPendingSessionShare(null);
  }, [showSessionSharing]);

  const handleCopySessionUrl = useCallback(
    (sessionId: string) => {
      void copySessionUrl(
        sessionId,
        t('sessions.urlCopied', 'Session URL copied to clipboard')
      ).catch(() => toast.error(t('sessions.copyFailed', 'Unable to copy')));
    },
    [copySessionUrl, t]
  );

  const handleRequestShareSession = useCallback(
    (sessionId: string) => {
      const sharing = sessionSharingByIdRef.current.get(sessionId);
      const session = sessionByIdRef.current.get(sessionId);
      if (!sharing || sharing.visibility !== 'private') return;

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
      const canonicalTitle = canonicalProjectionRef.current?.navRowById.get(sessionId)?.title;
      setPendingSessionShare({
        sessionId: sessionId,
        title: session?.title?.trim() || canonicalTitle?.trim() || defaultSessionTitle,
        sharing,
      });
    },
    [defaultSessionTitle, sessionByIdRef, sessionSharingByIdRef, t]
  );

  const handleConfirmSessionShare = useCallback(() => {
    const pending = pendingSessionShare;
    if (!showSessionSharing || !pending) return;
    setPendingSessionShare(null);
    void runConfirmedAction(
      t,
      async () => {
        await shareSessionWithTeam(pending.sharing);
        await copySessionUrl(
          pending.sessionId,
          t('sessions.sharing.sharedAndCopied', 'Shared with team and copied link')
        ).catch(() =>
          toast.warning(
            t('sessions.sharing.sharedCopyFailed', "Shared with team, but couldn't copy the link")
          )
        );
      },
      { failureTitle: t('sessions.sharing.shareFailed', "Couldn't share this conversation") }
    );
  }, [copySessionUrl, pendingSessionShare, shareSessionWithTeam, showSessionSharing, t]);

  // `allActiveSessions` is the only view that still contains child Tabs, so it
  // is the only place an opener→sidebar-row mapping can be resolved. Shared by
  // every list plus the keyboard nav model so they agree on where a Session
  // opened from a child Tab lands.
  // The parent rule walks Tabs to their owners and passes over archived
  // ancestors, so it reads the archived records too; the Status view write
  // planner applies the same rule to the metadata it reads.
  const archivedSessionRecords = useAtomValue(archivedSessionListAtom);
  const stableParentActiveSessions = useStableValue(allActiveSessions, sameParentRecords);
  const stableParentArchivedRecords = useStableValue(archivedSessionRecords, sameParentRecords);
  const resolveOpenerRowId = useMemo(
    () => buildSidebarOpenerRowResolver(stableParentActiveSessions),
    [stableParentActiveSessions]
  );
  const parentLookup = useMemo(
    () => buildSidebarParentLookup(stableParentActiveSessions, stableParentArchivedRecords),
    [stableParentActiveSessions, stableParentArchivedRecords]
  );
  const resolveMachineName = useCallback(
    (machineId: MachineId) => machineMetaMap.get(machineId)?.name?.trim() || null,
    [machineMetaMap]
  );

  const statusTick = useStableNow(SIDEBAR_RELATIVE_TIME_REFRESH_MS);
  // Re-laid out at the layout's own next change, not only on the relative-time tick.
  const [statusWake, setStatusWake] = useState(0);
  // The layout clock advances on the refresh tick and at each scheduled tier
  // change, not on every session update: every row reads it as `now`, so a
  // fresh clock per message would re-render the whole Status view. Commands
  // still plan against the live server time.
  const statusClockMs = useMemo(() => {
    void statusTick;
    void statusWake;
    return getServerNow();
  }, [statusTick, statusWake]);

  // Shared by the task lists and the Workspace groups, which also render a
  // Local Project Session as a task row when it moves under its opener.
  const buildSidebarTaskRows = useCallback(
    (sourceSessions: SessionMeta[]) =>
      buildSessionListRows(
        sourceSessions,
        {
          scope,
          ownerIds: taskOwnerFilter,
          machineIds: taskMachineFilter,
          currentUserId: myAccountId,
          defaultTitle: defaultSessionTitle,
          onlineMachineIds,
          members: sidebarMembers,
          lineChangeScope: sessionSidebarCodeChangesOnly ? 'code' : 'all',
          liveSessionStatuses,
          nowMs: statusClockMs,
          resolveOpenerRowId,
          parentLookup,
        },
        allActiveSessions
      ).map((task) => ({
        ...task,
        machineName: task.machineId
          ? machineMetaMap.get(task.machineId)?.name?.trim() || null
          : null,
        sharing: sidebarRowSharingById.get(task.sessionId),
      })),
    [
      sidebarMembers,
      myAccountId,
      allActiveSessions,
      onlineMachineIds,
      liveSessionStatuses,
      statusClockMs,
      machineMetaMap,
      resolveOpenerRowId,
      parentLookup,
      scope,
      taskOwnerFilter,
      taskMachineFilter,
      sessionSidebarCodeChangesOnly,
      sidebarRowSharingById,
      defaultSessionTitle,
      userId,
    ]
  );
  const builtTasks = useMemo(() => {
    const sourceSessions = sessionsListLoading ? [] : sessions;
    return buildSidebarTaskRows(
      selectSidebarTaskSessions(sourceSessions, visibleLocalProjectMap, workspaceHistoryReadable)
    );
  }, [
    buildSidebarTaskRows,
    sessions,
    sessionsListLoading,
    visibleLocalProjectMap,
    workspaceHistoryReadable,
  ]);
  // Rows are rebuilt from every session or presence change; an unchanged row
  // keeps its object so its memoized sidebar row does not re-render.
  const tasks = useStableSidebarRows(builtTasks, getSessionListRowId);

  const chatSessions = useMemo(
    () => tasks.filter((task) => !task.repoFullName && !task.projectGroup),
    [tasks]
  );
  const repoSessions = useMemo(
    () => tasks.filter((task) => Boolean(task.repoFullName) && !task.projectGroup),
    [tasks]
  );
  const { projects: workspaceProjects } = useWorkspaceProjects();
  const projectGroupTasks = useMemo(() => tasks.filter((task) => task.projectGroup), [tasks]);
  // Progress-free: changes only when a local send starts, fails or finishes.
  const sendStates = useAtomValue(sessionSendStatesAtom);
  const handleRenameSession = useCallback(
    (sessionId: string, nextTitle: string) => {
      if (rejectHistoryWrite([sessionId])) return Promise.resolve();
      return updateSessionTitle(sessionId as SessionId, nextTitle);
    },
    [rejectHistoryWrite, updateSessionTitle]
  );
  const [repoCollapseState, setRepoCollapseState] = useAtom(repoCollapseStateAtom);
  const [repoOrder, setRepoOrder] = useAtom(repoOrderAtom);
  const [localProjectCollapseState, setLocalProjectCollapseState] = useAtom(
    localProjectCollapseStateAtom
  );
  const [localProjectOrder, setLocalProjectOrder] = useAtom(localProjectOrderAtom);
  const localProjectOrderRef = useRef(localProjectOrder);
  localProjectOrderRef.current = localProjectOrder;
  const localProjectSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  const [revealedRowsByGroup, setRevealedRowsByGroup] = useAtom(sidebarRevealedRowsAtom);
  // Shared with SessionList (same atom) so an opener collapsed in one sidebar
  // surface stays collapsed in the other, and with the keyboard nav model so
  // arrow keys never visit a hidden row.
  const collapsedOpenedBySessionIds = useAtomValue(sidebarCollapsedOpenedBySessionsAtom);
  const handleToggleOpenedBySessions = useSetAtom(toggleSidebarCollapsedOpenedBySessionAtom);

  const toggleLocalProjectCollapsed = useCallback(
    (machineId: MachineId, localProjectId: LocalProjectId) => {
      const key = `${machineId}:${localProjectId}`;
      const groupKey = getLocalProjectSessionGroupKey(machineId, localProjectId);
      setLocalProjectCollapseState((prev) => ({
        ...prev,
        [key]: !(prev[key] ?? false),
      }));
      if (!(localProjectCollapseState[key] ?? false)) {
        setRevealedRowsByGroup((prev) => ({ ...prev, [groupKey]: 0 }));
      }
    },
    [localProjectCollapseState, setLocalProjectCollapseState, setRevealedRowsByGroup]
  );

  const handleShowMoreLocalProjectRows = useCallback(
    (groupKey: string) => {
      const currentRevealed = revealedRowsByGroup[groupKey] ?? 0;
      const nextRevealed = currentRevealed + MAX_VISIBLE_SESSIONS;
      setRevealedRowsByGroup((prev) => ({
        ...prev,
        [groupKey]: (prev[groupKey] ?? 0) + MAX_VISIBLE_SESSIONS,
      }));
      const projection = canonicalProjectionRef.current;
      if (projection && groupKey.startsWith('local-project:')) {
        const projectKey = groupKey.slice('local-project:'.length);
        const navGroupKey = projection.localProjectGroupKeyByProjectKey[projectKey];
        const hasMore = projection.localProjectHasMoreByKey[projectKey] === true;
        const loadedCount =
          projection.workspaceLocalProjectSessionsByKey.get(projectKey)?.length ?? 0;
        if (hasMore && navGroupKey && MAX_VISIBLE_SESSIONS + nextRevealed >= loadedCount) {
          void navigationViewRef.current.loadMoreRoots(navGroupKey);
        }
      }
    },
    [canonicalProjectionRef, navigationViewRef, revealedRowsByGroup, setRevealedRowsByGroup]
  );
  const handleShowLessLocalProjectRows = useCallback(
    (groupKey: string) => {
      setRevealedRowsByGroup((prev) => ({ ...prev, [groupKey]: 0 }));
    },
    [setRevealedRowsByGroup]
  );
  const pinnedRevealedRows = useMemo(() => {
    const prefix = 'pin-section:';
    const next: Record<string, number> = {};
    for (const [key, value] of Object.entries(revealedRowsByGroup)) {
      if (key.startsWith(prefix) && value > 0) next[key.slice(prefix.length)] = value;
    }
    return next;
  }, [revealedRowsByGroup]);
  const handleShowMorePinSectionRows = useCallback(
    (sectionKey: string) => {
      const projection = canonicalProjectionRef.current;
      if (projection) {
        const groupKey = projection.groupKeyByPinSectionKey[sectionKey];
        if (groupKey) {
          void navigationViewRef.current.loadMoreRoots(groupKey);
        }
        return;
      }
      const groupKey = `pin-section:${sectionKey}`;
      setRevealedRowsByGroup((prev) => ({
        ...prev,
        [groupKey]: (prev[groupKey] ?? 0) + MAX_VISIBLE_SESSIONS,
      }));
    },
    [canonicalProjectionRef, navigationViewRef, setRevealedRowsByGroup]
  );
  const handleShowLessPinSectionRows = useCallback(
    (sectionKey: string) => {
      const groupKey = `pin-section:${sectionKey}`;
      setRevealedRowsByGroup((prev) => ({ ...prev, [groupKey]: 0 }));
    },
    [setRevealedRowsByGroup]
  );

  const handleNavigateToProject = useCallback(
    (machineId: MachineId, localProjectId: string) => {
      if (!workspaceSlug) return;
      closeMobileDrawer();
      // The landing mirrors composer steering back into the URL, so the URL
      // names the live selection: a click on an already-selected project is an
      // identical-URL no-op, and any other click is an ordinary search change
      // the landing's pre-selection effect applies.
      void router.navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search: { context: 'local' as const, machine: machineId, project: localProjectId },
      });
    },
    [closeMobileDrawer, router, workspaceSlug]
  );

  const [hiddenSidebarNavItems, setHiddenSidebarNavItems] = useAtom(hiddenSidebarNavItemsAtom);

  const handleHideSidebarNavItem = useCallback(
    (item: CustomizableSidebarNavItem) => {
      setHiddenSidebarNavItems(
        setSidebarNavItemVisibility(store.get(hiddenSidebarNavItemsAtom), item, false)
      );
      const label =
        item === 'bot'
          ? t('bot.nav', 'Bot')
          : item === 'today'
            ? t('today.nav', 'Today')
            : item === 'prs'
              ? t('prs.nav', 'Pull Requests')
              : t('schedules.title', 'Schedules');
      toast(t('sidebar.nav.hiddenToast', '{{label}} hidden from sidebar', { label }), {
        id: `sidebar-nav-hide:${item}`,
        action: {
          label: t('common.undo', 'Undo'),
          onClick: () => {
            setHiddenSidebarNavItems(
              setSidebarNavItemVisibility(store.get(hiddenSidebarNavItemsAtom), item, true)
            );
          },
        },
      });
    },
    [setHiddenSidebarNavItems, store, t]
  );

  const handleCustomizeSidebarNav = useCallback(() => {
    closeMobileDrawer();
    openSettings('preferences');
  }, [closeMobileDrawer, openSettings]);

  const handleOpenProjectSettings = useCallback(
    (machineId: MachineId, localProjectId: string) => {
      closeMobileDrawer();
      openSettings('projects', {
        machineId,
        projectKey: getLocalProjectVisibilityKey(machineId, localProjectId),
      });
    },
    [closeMobileDrawer, openSettings]
  );

  const handleArchiveProjectChats = useCallback(
    (sessionIds: string[]) => {
      if (rejectHistoryWrite(sessionIds) || !runtime) return;
      void (async () => {
        let navigatedAway = false;
        const navigateIfSelectedArchived = (batchIds: readonly SessionId[]) => {
          if (navigatedAway || !workspaceSlug) return;
          if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
          const currentSelected = selectedSessionIdRef.current;
          if (!currentSelected || !batchIds.includes(currentSelected as SessionId)) return;
          navigatedAway = true;
          void router.navigate({
            to: '/$workspaceName/chat',
            params: { workspaceName: workspaceSlug },
          });
        };
        const { firstError } = await archiveSessions(sessionIds as SessionId[], {
          onBatchArchived: navigateIfSelectedArchived,
        });
        if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
        if (firstError) {
          toast.error(firstError instanceof Error ? firstError.message : String(firstError));
        }
      })().catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
    },
    [archiveSessions, rejectHistoryWrite, router, runtime, store, workspaceSlug]
  );

  const handleRevealProject = useCallback(
    (rootPath: string) => {
      void (async () => {
        const result = await getIpcServices()?.app.revealLocalPath(rootPath);
        if (result && !result.revealed) {
          toast.error(
            result.error === 'not_found'
              ? t('sidebar.localProjects.revealMissing', 'That folder no longer exists.')
              : t('sidebar.localProjects.revealFailed', 'Could not open that folder.')
          );
        }
      })();
    },
    [t]
  );

  const { offer: offerLocalAgent } = useEnableLocalAgent();
  const handleImportLocalProject = useCallback(async () => {
    if (!isElectron || !runtime) return;
    const selectDirectory = getIpcServices()?.localProjects.selectDirectory.bind(
      getIpcServices()!.localProjects
    );
    if (!selectDirectory) return;

    const timeoutMessage = t('localProjects.add.timeout', 'The machine did not respond in time.');
    try {
      await importSidebarLocalProject({
        importProject: () =>
          selectAndWriteLocalProject({ runtime, selectDirectory, timeoutMessage }),
        navigateToProject: handleNavigateToProject,
      });
    } catch (error) {
      if (error instanceof LocalAgentDisabledError) {
        const { rootPath } = error;
        offerLocalAgent({
          title: t('localAgent.disabled.addFolderTitle', "Couldn't add the folder"),
          retry: (machineId) =>
            importSidebarLocalProject({
              importProject: () =>
                writeSelectedLocalProject({ runtime, machineId, rootPath, timeoutMessage }),
              navigateToProject: handleNavigateToProject,
            }),
        });
        return;
      }
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }, [handleNavigateToProject, offerLocalAgent, runtime, t]);

  const handleRequestRemoval = useCallback(
    async (pending: LocalProjectRemovalRequest) => {
      const removed = await removeLocalProject({
        machineId: pending.machineId,
        localProjectId: pending.localProjectId,
        projectName: pending.name,
        originalRootPath: pending.originalRootPath ?? undefined,
      });
      if (!removed) return;

      setLocalProjectCollapseState((prev) => {
        const key = `${pending.machineId}:${pending.localProjectId}`;
        const { [key]: _, ...rest } = prev;
        return rest;
      });

      if (
        selectedLocalProjectKey === `${pending.machineId}:${pending.localProjectId}` &&
        workspaceSlug
      ) {
        void router.navigate({
          to: '/$workspaceName/chat',
          params: { workspaceName: workspaceSlug },
        });
      }
    },
    [
      removeLocalProject,
      router,
      selectedLocalProjectKey,
      setLocalProjectCollapseState,
      workspaceSlug,
    ]
  );

  const handleRequestRemovalCallback = useCallback(
    (request: Parameters<typeof handleRequestRemoval>[0]) => {
      void handleRequestRemoval(request);
    },
    [handleRequestRemoval]
  );

  // Sub-session times roll up into the parent — opening or messaging in a child
  // tab keeps the parent fresh in the sidebar order.
  const childSessionsByParent = useMemo(
    () => buildChildSessionsByParent(allActiveSessions),
    [allActiveSessions]
  );
  const localProjectSessionsByKey = useMemo(() => {
    const map = new Map<string, SessionMeta[]>();
    const sourceSessions = sessionsListLoading ? [] : sessions;

    for (const session of sourceSessions) {
      if (isBotSession(session)) continue;
      const project = session.project;
      if (!project || project.kind !== 'local') continue;
      // A multi-repository Session belongs to its Project group, even though
      // its legacy `project` projection names the first member's folder.
      if (session.projectRun) continue;
      if (!isSessionInTaskOwnerFilter(session, taskOwnerFilter)) continue;
      if (!isSessionInTaskMachineFilter(session, taskMachineFilter)) continue;

      const key = `${session.machineId}:${project.localProjectId}`;
      const existing = map.get(key);
      if (existing) {
        existing.push(session);
      } else {
        map.set(key, [session]);
      }
    }

    for (const sessionsForProject of map.values()) {
      sessionsForProject.sort((a, b) => {
        const aTime = getEffectiveLatestMessageAt(a, childSessionsByParent, statusClockMs);
        const bTime = getEffectiveLatestMessageAt(b, childSessionsByParent, statusClockMs);
        return bTime - aTime;
      });
    }

    return map;
  }, [
    childSessionsByParent,
    statusClockMs,
    taskOwnerFilter,
    taskMachineFilter,
    sessions,
    sessionsListLoading,
  ]);
  // The ONE session-navigation callback for every sidebar surface (rows,
  // Updated items, keyboard nav). `tabSessionId` restores the precise child Tab
  // that "Go to Opener Session" points at.
  const handleNavigateToSession = useCallback(
    (sessionId: string, tabSessionId?: string) => {
      if (!workspaceSlug) return;
      closeMobileDrawer();
      if (selectedSessionIdRef.current === sessionId && tabSessionId === undefined) return;
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: sessionId as SessionId },
        ...(tabSessionId
          ? {
              search: {
                tab: formatSessionTabSearch(tabSessionId, sessionId),
              },
            }
          : {}),
      });
    },
    [closeMobileDrawer, router, workspaceSlug]
  );

  const handleNavigateToNewSession = useCallback(
    (target?: SessionRepoNavigationTarget) => {
      if (!workspaceSlug) return;
      closeMobileDrawer();
      const search: ChatLandingSearch = !target
        ? { context: 'chat' }
        : target.provider === 'gitlab'
          ? {
              context: 'gitlab',
              repo: target.remoteRepo.repoPath,
              baseUrl: target.remoteRepo.baseUrl,
              ...(target.machineId ? { machine: target.machineId } : {}),
            }
          : { context: 'github', repo: target.repoFullName };
      void router.navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search,
      });
    },
    [closeMobileDrawer, router, workspaceSlug]
  );

  const handleNewInProjectGroup = useCallback(
    (projectId: string) => {
      if (!workspaceSlug) return;
      closeMobileDrawer();
      void router.navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search: { context: 'group' as const, group: projectId },
      });
    },
    [closeMobileDrawer, router, workspaceSlug]
  );

  const catalogLocalProjectSections = useMemo(() => {
    if (sessionsListLoading) return [];

    const localMachineMeta = localMachineId ? machineMetaMap.get(localMachineId) : undefined;
    const projectEntries = Array.from(visibleLocalProjectMap.values());
    for (const pending of pendingLocalProjectRemovals.values()) {
      if (visibleLocalProjectMap.has(pending.key)) continue;
      const machine = machineMetaMap.get(pending.machineId);
      if (!machine) continue;
      projectEntries.push({
        key: pending.key,
        machineId: pending.machineId,
        machine,
        project: pending.project,
        isMachineRegistered: true,
      });
    }
    const localProjects = localMachineId
      ? projectEntries.filter((entry) => entry.machineId === localMachineId)
      : [];

    const remoteProjectsByMachineId = new Map<MachineId, Array<(typeof localProjects)[number]>>();
    for (const entry of projectEntries) {
      if (localMachineId && entry.machineId === localMachineId) continue;
      const existing = remoteProjectsByMachineId.get(entry.machineId);
      if (existing) {
        existing.push(entry);
      } else {
        remoteProjectsByMachineId.set(entry.machineId, [entry]);
      }
    }

    const localSection =
      isElectron || localMachineId
        ? {
            kind: 'local' as const,
            sectionKey: localMachineId ?? 'local',
            machineId: localMachineId,
            // This device, by name like every other machine group (marked
            // current by a dot in the header).
            sectionLabel:
              typeof localMachineMeta?.name === 'string' && localMachineMeta.name.trim()
                ? sidebarMachineLabel(localMachineMeta.name)
                : t('sidebar.localProjects', 'Local Projects'),
            machineDisplayName:
              typeof localMachineMeta?.name === 'string' && localMachineMeta.name.trim()
                ? localMachineMeta.name.trim()
                : null,
            canImport: isElectron,
            canRemoveProject: machineSupportsLocalProjectRemovalProtocol(localMachineMeta),
            defaultCollapsed: false,
            projects: localProjects.map((entry) => entry.project),
          }
        : null;

    // The user's own machines and shared workspace cloud machines come first;
    // a teammate's personal machine follows, folded by default, so the first
    // screen shows the user's own projects.
    const resolveSidebarMachineAccess = (machine: { id: MachineId; ownerUserId?: string | null }) =>
      resolveMachineAccess({
        machineId: machine.id,
        machineOwnerUserId: machine.ownerUserId,
        currentUserId: userId,
        localMachineId,
        security: workspaceSecurity,
        shareEvidence: {
          kind: 'visibility_row',
          access: machineAccessByMachineId.get(machine.id),
        },
      });
    const remoteSections = Array.from(remoteProjectsByMachineId.entries())
      .sort((left, right) => {
        const leftMachine = left[1][0]!.machine;
        const rightMachine = right[1][0]!.machine;
        // A missing CLI snapshot changes available actions, not the machine's
        // position. The live identity still owns localSection above.
        return compareSidebarMachineOrder(
          leftMachine,
          rightMachine,
          lastKnownLocalMachineId,
          userId,
          { security: workspaceSecurity, accessByMachineId: machineAccessByMachineId }
        );
      })
      .map(([machineId, entries]) => {
        const machine = entries[0]!.machine;
        const access = resolveSidebarMachineAccess(machine);
        return {
          kind: 'remote' as const,
          sectionKey: machineId,
          machineId,
          // A machine grouping is labelled by the machine name alone — the leading
          // machine icon already conveys "these projects live on a machine", so we
          // drop the "projects"/"的项目" suffix the label used to carry.
          sectionLabel: sidebarMachineLabel(machine.name),
          machineDisplayName:
            typeof machine.name === 'string' && machine.name.trim() ? machine.name.trim() : null,
          canImport: false,
          // The machine owner or any workspace member on a shared workspace cloud
          // machine can remove a project; the request is queued on its machine Flock doc.
          canRemoveProject:
            access.canManageResources && machineSupportsLocalProjectRemovalProtocol(machine),
          defaultCollapsed: access.isTeammateForGrouping,
          projects: entries.map((entry) => entry.project),
        };
      });

    // Hide any section that has no projects — empty placeholders/section labels
    // should not appear in the sidebar.
    const showLocalSection = localSection && localSection.projects.length > 0;

    const savedRank = new Map(localProjectOrder.map((key, index) => [key, index]));
    return [...(showLocalSection ? [localSection] : []), ...remoteSections].map((section) => ({
      ...section,
      projects: [...section.projects].sort((a, b) => {
        const machineId = section.machineId;
        const aRank = machineId ? savedRank.get(`${machineId}:${a.id}`) : undefined;
        const bRank = machineId ? savedRank.get(`${machineId}:${b.id}`) : undefined;
        if (aRank !== undefined || bRank !== undefined) {
          if (aRank === undefined) return 1;
          if (bRank === undefined) return -1;
          if (aRank !== bRank) return aRank - bRank;
        }
        const aTime = typeof a.createdAtMs === 'number' ? a.createdAtMs : 0;
        const bTime = typeof b.createdAtMs === 'number' ? b.createdAtMs : 0;
        if (aTime !== bTime) return aTime - bTime;
        return a.name.localeCompare(b.name);
      }),
    }));
  }, [
    lastKnownLocalMachineId,
    localMachineId,
    localProjectOrder,
    machineAccessByMachineId,
    machineMetaMap,
    pendingLocalProjectRemovals,
    sessionsListLoading,
    t,
    userId,
    visibleLocalProjectMap,
    workspaceSecurity,
  ]);

  // Register newly visible projects without deleting saved entries. A project
  // may disappear briefly while its machine reconnects; retaining the key
  // keeps its chosen position when the catalog returns.
  useEffect(() => {
    if (sessionsListLoading) return;
    const prevOrder = localProjectOrderRef.current;
    const known = new Set(prevOrder);
    const discovered: string[] = [];
    for (const section of catalogLocalProjectSections) {
      if (!section.machineId) continue;
      for (const project of section.projects) {
        const key = `${section.machineId}:${project.id}`;
        if (known.has(key)) continue;
        known.add(key);
        discovered.push(key);
      }
    }
    if (discovered.length > 0) setLocalProjectOrder([...prevOrder, ...discovered]);
  }, [catalogLocalProjectSections, sessionsListLoading, setLocalProjectOrder]);

  const handleMoveLocalProject = useCallback(
    (sectionProjectKeys: readonly string[], event: DragEndEvent) => {
      const overId = event.over?.id;
      if (!overId) return;
      const activeKey = String(event.active.id);
      const overKey = String(overId);
      const nextOrder = moveLocalProjectOrder(
        localProjectOrderRef.current,
        sectionProjectKeys,
        activeKey,
        overKey
      );
      if (nextOrder) setLocalProjectOrder(nextOrder);
    },
    [setLocalProjectOrder]
  );

  // Build one complete, mode-independent row model first. Pinned sessions are
  // split from this model below so Workspace and Updated cannot accidentally
  // disagree about which sessions belong in the dedicated top section.
  // Items are rebuilt whenever any session changes (opening one marks it read).
  // Rows are memoized, so an unchanged item keeps its previous object and only
  // the rows whose data changed re-render.
  const previousSidebarItemsRef = useRef<readonly SidebarUpdatedItem[]>([]);
  const allSidebarItems = useMemo<SidebarUpdatedItem[]>(() => {
    if (sessionsListLoading) return [];

    const chatsLabel = t('sessions.sidebar.chats', 'Chats');
    const localSectionLabel = t('sidebar.localProjects', 'Local Projects');
    const items: SidebarUpdatedItem[] = [];

    for (const task of chatSessions) {
      items.push({
        id: task.sessionId,
        kind: 'chat',
        title: task.title,
        sectionLabel: chatsLabel,
        subtitle: null,
        machineName: task.machineName ?? null,
        historyBackend: task.historyBackend,
        latestMessageAt: task.latestMessageAt,
        isPinned: task.isPinned,
        isWorking: task.isWorking,
        isWorktree: task.isWorktree,
        hasUnreadMessages: task.hasUnreadMessages,
        isOffline: task.isOffline,
        isWaitingPermission: task.isWaitingPermission,
        hasFailedTurn: task.hasFailedTurn,
        deliveryStalled: task.deliveryStalled,
        prStatus: task.prStatus,
        prCiState: task.prCiState,
        prReadiness: task.prReadiness,
        prNumber: task.prNumber,
        prUrl: task.prUrl ?? null,
        externalHistoryProvider: task.externalHistoryProvider ?? null,
        owner: task.owner ?? null,
        openedBySessionId: task.openedBySessionId ?? null,
        openerRootSessionId: task.openerRootSessionId ?? null,
        openedByRowSessionId: task.openedByRowSessionId ?? null,
        sharing: task.sharing,
      });
    }

    for (const task of repoSessions) {
      const repoName = (task.repoFullName ?? '').trim();
      const repoProvider = task.repoProvider ?? null;
      const isGitlab = repoProvider === 'gitlab';
      items.push({
        id: task.sessionId,
        kind: isGitlab ? 'gitlab' : 'github',
        title: task.title,
        sectionLabel: repoName || (isGitlab ? 'GitLab' : 'GitHub'),
        subtitle: repoName || null,
        repoFullName: repoName || null,
        repoProvider,
        branchName: task.branchName,
        machineName: task.machineName ?? null,
        historyBackend: task.historyBackend,
        latestMessageAt: task.latestMessageAt,
        isPinned: task.isPinned,
        isWorking: task.isWorking,
        isWorktree: task.isWorktree,
        hasUnreadMessages: task.hasUnreadMessages,
        isOffline: task.isOffline,
        isWaitingPermission: task.isWaitingPermission,
        hasFailedTurn: task.hasFailedTurn,
        deliveryStalled: task.deliveryStalled,
        prStatus: task.prStatus,
        prCiState: task.prCiState,
        prReadiness: task.prReadiness,
        prNumber: task.prNumber,
        prUrl: task.prUrl ?? null,
        externalHistoryProvider: task.externalHistoryProvider ?? null,
        owner: task.owner ?? null,
        openedBySessionId: task.openedBySessionId ?? null,
        openerRootSessionId: task.openerRootSessionId ?? null,
        openedByRowSessionId: task.openedByRowSessionId ?? null,
        addedLines: task.addedLines,
        deletedLines: task.deletedLines,
        sharing: task.sharing,
      });
    }

    // A Project group conversation belongs to its group, not to the
    // repository of its first member, so it is neither a chat nor a GitHub row.
    const projectGroupsLabel = t('sidebar.projectGroups', 'Project groups');
    for (const task of projectGroupTasks) {
      const groupName = task.projectGroup?.name ?? '';
      items.push({
        id: task.sessionId,
        kind: 'local',
        projectGroup: true,
        title: task.title,
        sectionLabel: `${projectGroupsLabel} · ${groupName}`,
        subtitle: groupName || null,
        repoFullName: task.repoFullName ?? null,
        repoProvider: task.repoProvider ?? null,
        branchName: task.branchName,
        machineName: task.machineName ?? null,
        historyBackend: task.historyBackend,
        latestMessageAt: task.latestMessageAt,
        isPinned: task.isPinned,
        isWorking: task.isWorking,
        isWorktree: task.isWorktree,
        hasUnreadMessages: task.hasUnreadMessages,
        isOffline: task.isOffline,
        isWaitingPermission: task.isWaitingPermission,
        hasFailedTurn: task.hasFailedTurn,
        deliveryStalled: task.deliveryStalled,
        prStatus: task.prStatus,
        prCiState: task.prCiState,
        prReadiness: task.prReadiness,
        prNumber: task.prNumber,
        prUrl: task.prUrl ?? null,
        externalHistoryProvider: task.externalHistoryProvider ?? null,
        owner: task.owner ?? null,
        openedBySessionId: task.openedBySessionId ?? null,
        openerRootSessionId: task.openerRootSessionId ?? null,
        openedByRowSessionId: task.openedByRowSessionId ?? null,
        sharing: task.sharing,
      });
    }

    for (const section of catalogLocalProjectSections) {
      const machineId = section.machineId;
      if (!machineId) continue;
      for (const project of section.projects) {
        const projectKey = `${machineId}:${project.id}`;
        const sessionsForProject = localProjectSessionsByKey.get(projectKey) ?? [];
        const sectionLabel = `${localSectionLabel} · ${project.name}`;
        for (const session of sessionsForProject) {
          const title = (session.title ?? '').trim() || defaultSessionTitle;
          const activity = getEffectiveSessionActivitySummary(
            session,
            childSessionsByParent,
            liveSessionStatuses
          );
          const isOffline = !onlineMachineIds.has(session.machineId);
          // Local projects linked to a GitHub repo can have a PR; carry it so the
          // row shows the same PR icon / hover info as GitHub rows.
          const prInfo = getLatestPullRequestInfo(session);
          const repo = resolveSessionRepoIdentity(session.project);
          items.push({
            id: session.id,
            kind: 'local',
            title,
            sectionLabel,
            subtitle: project.name,
            repoFullName: repo?.fullName ?? null,
            repoProvider: repo?.provider ?? null,
            branchName: session.branchName,
            machineName: section.machineDisplayName,
            historyBackend: resolveSessionHistoryBackendKind(session),
            owner: resolveSessionAuthor(session),
            latestMessageAt: activity.latestMessageAt,
            isPinned: Boolean(session.isPinned),
            isWorking: activity.isWorking,
            isWorktree: Boolean(session.isWorktree),
            externalHistoryProvider:
              session.origin === 'external-acp'
                ? (session.externalHistory?.provider ?? null)
                : null,
            hasUnreadMessages: activity.hasUnreadMessages,
            isOffline,
            isWaitingPermission: activity.isWaitingPermission,
            hasFailedTurn: activity.hasFailedTurn,
            deliveryStalled: session.autoDelivery?.state === 'stalled',
            prStatus: prInfo.status,
            prCiState: prInfo.ciState,
            prReadiness: prInfo.readiness,
            prNumber: prInfo.number,
            prUrl: prInfo.url,
            openedBySessionId: session.openedBySessionId ?? null,
            openerRootSessionId: resolveSidebarOpenerProvenanceRootId(session, resolveOpenerRowId),
            openedByRowSessionId: resolveSidebarLogicalParentRowId(session, parentLookup),
            sharing: sidebarRowSharingById.get(session.id),
          });
        }
      }
    }

    void statusTick;
    void statusWake;
    const nowMs = getServerNow();
    const previousById = new Map(previousSidebarItemsRef.current.map((item) => [item.id, item]));
    return items.map((item) => {
      const meta = sessionById.get(item.id);
      if (!meta) {
        const previous = previousById.get(item.id);
        return previous && sidebarRowValueEqual(previous, item) ? previous : item;
      }
      const hasUnreadChild =
        childSessionsByParent
          .get(item.id)
          ?.some((child) => sessionHasUnreadMessages(child, nowMs)) ?? false;
      const enriched: SidebarUpdatedItem = {
        ...item,
        hasUnreadMessages:
          !isAttachedConversation(meta) &&
          (sessionHasUnreadMessages(meta, nowMs) || hasUnreadChild),
        orderKey: meta.orderKey ?? null,
        snoozedUntil: typeof meta.snoozedUntil === 'number' ? meta.snoozedUntil : null,
        settledAt: typeof meta.settledAt === 'number' ? meta.settledAt : null,
        lastReadAt: typeof meta.lastReadAt === 'number' ? meta.lastReadAt : null,
        focusRestoredAt: typeof meta.focusRestoredAt === 'number' ? meta.focusRestoredAt : null,
      };
      const previous = previousById.get(enriched.id);
      return previous && sidebarRowValueEqual(previous, enriched) ? previous : enriched;
    });
  }, [
    chatSessions,
    childSessionsByParent,
    defaultSessionTitle,
    catalogLocalProjectSections,
    localProjectSessionsByKey,
    liveSessionStatuses,
    onlineMachineIds,
    projectGroupTasks,
    repoSessions,
    resolveOpenerRowId,
    parentLookup,
    resolveSessionAuthor,
    sessionsListLoading,
    sessionById,
    sidebarRowSharingById,
    statusTick,
    statusWake,
    t,
  ]);
  previousSidebarItemsRef.current = allSidebarItems;
  // `allSidebarItems` covers Chats, Repositories, Project groups, and Local
  // Projects in the active task-owner scope, matching every organize mode.
  const unreadSidebarItems = useMemo(
    () => allSidebarItems.filter((item) => item.hasUnreadMessages),
    [allSidebarItems]
  );
  const readCanonicalBulkSnapshot = useCallback(() => {
    const allActive = Object.values(store.get(sessionMetaCacheAtom)).filter(
      (meta): meta is SessionMeta => Boolean(meta?.id) && meta.isArchived !== true
    );
    if (allActive.length === 0) return null;
    const sessionMap = new Map<string, SessionMeta>();
    const scopedRoots: SessionMeta[] = [];
    for (const meta of allActive) {
      sessionMap.set(meta.id, meta);
      if (meta.parentSessionId) continue;
      if (showsRail && botHostedSessions.has(meta.id)) continue;
      if (scope === 'my') {
        if (myAccountId && meta.userId !== myAccountId) continue;
      } else {
        if (taskOwnerFilter !== null && !taskOwnerFilter.has(meta.userId)) continue;
        if (taskMachineFilter !== null && !taskMachineFilter.has(meta.machineId)) continue;
      }
      scopedRoots.push(meta);
    }
    return {
      allActive,
      scopedRoots,
      sessionById: sessionMap,
      childSessionsByParent: buildChildSessionsByParent(allActive),
    };
  }, [botHostedSessions, myAccountId, scope, showsRail, store, taskMachineFilter, taskOwnerFilter]);
  const readCanonicalBulkSnapshotRef = useLatestRef(readCanonicalBulkSnapshot);
  const hasUnreadSidebarItems = canonicalProjection
    ? canonicalProjection.hasUnread
    : unreadSidebarItems.length > 0;
  const markAllReadStateRef = useRef({
    unreadItems: canonicalProjection ? canonicalProjection.unreadItems : unreadSidebarItems,
    sessionById,
    childSessionsByParent,
    hasCanonicalProjection: Boolean(canonicalProjection),
  });
  markAllReadStateRef.current = {
    unreadItems: canonicalProjection ? canonicalProjection.unreadItems : unreadSidebarItems,
    sessionById,
    childSessionsByParent,
    hasCanonicalProjection: Boolean(canonicalProjection),
  };
  const handleMarkRead = useCallback(
    (sessionIds?: readonly string[]) => {
      const {
        unreadItems,
        sessionById: currentSessionById,
        childSessionsByParent: currentChildrenByParent,
        hasCanonicalProjection,
      } = markAllReadStateRef.current;
      const nowMs = getServerNow();
      const canonicalBulk = hasCanonicalProjection ? readCanonicalBulkSnapshotRef.current() : null;
      const effectiveSessionById = canonicalBulk ? canonicalBulk.sessionById : currentSessionById;
      const effectiveChildrenByParent = canonicalBulk
        ? canonicalBulk.childSessionsByParent
        : currentChildrenByParent;
      const sectionIds = sessionIds && new Set(sessionIds);
      let effectiveUnreadItems: ReadonlyArray<{
        id: string;
        latestMessageAt?: number | string | Date | null;
      }> = unreadItems;
      if (hasCanonicalProjection && canonicalBulk) {
        const merged = new Map<
          string,
          { id: string; latestMessageAt?: number | string | Date | null }
        >();
        for (const item of unreadItems) {
          merged.set(item.id, item);
        }
        for (const meta of canonicalBulk.scopedRoots) {
          if (isAttachedConversation(meta)) continue;
          const hasUnreadChild =
            canonicalBulk.childSessionsByParent
              .get(meta.id)
              ?.some((child) => sessionHasUnreadMessages(child, nowMs)) ?? false;
          if (!sessionHasUnreadMessages(meta, nowMs) && !hasUnreadChild) continue;
          if (!merged.has(meta.id)) {
            merged.set(meta.id, {
              id: meta.id,
              latestMessageAt: meta.lastMessageAt ?? null,
            });
          }
        }
        effectiveUnreadItems = [...merged.values()];
      }
      const chains = planSidebarMarkAllRead(
        sectionIds
          ? effectiveUnreadItems.filter((item) => sectionIds.has(item.id))
          : effectiveUnreadItems,
        effectiveSessionById,
        effectiveChildrenByParent,
        nowMs
      );
      if (chains.length === 0) return;
      capturePostHogEvent(postHog, 'settings/changed', {
        key: 'sidebar_mark_all_read',
        value: chains.length,
      });
      for (const chain of chains) {
        void (async () => {
          for (const target of chain) {
            try {
              await markSessionRead(target.sessionId, target.lastMessageAt);
            } catch (error: unknown) {
              console.warn('[sidebar] Failed to mark session read:', target.sessionId, error);
            }
          }
        })();
      }
    },
    [markSessionRead, postHog, readCanonicalBulkSnapshotRef]
  );
  const handleMarkAllRead = useCallback(() => handleMarkRead(), [handleMarkRead]);
  const handleSettleSession = useCallback(
    (sessionId: string) => {
      void settleSessionWithConfirmation(sessionId as SessionId).catch((error) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
    },
    [settleSessionWithConfirmation]
  );
  const handleSnoozeSession = useCallback(
    (sessionId: string, snoozedUntil: number) => {
      void snoozeSessionWithConfirmation(sessionId as SessionId, snoozedUntil).catch((error) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
    },
    [snoozeSessionWithConfirmation]
  );

  const statusViewWritable = useStatusViewWritable(workspaceRole);
  // The shared Status view's input: presence, permissions and activity come from
  // the sidebar's rows, placement from each conversation's own metadata.
  const statusViewSessions = useMemo<StatusViewSession[]>(
    () =>
      allSidebarItems.map((item) => {
        const meta = sessionById.get(item.id);
        const unreadMessageAt =
          meta && isAttachedConversation(meta)
            ? null
            : normalizeUnreadMessageAt(meta?.unreadMessageAt);
        return {
          ...toStatusViewSession(item),
          lastMessageAt: typeof meta?.lastMessageAt === 'number' ? meta.lastMessageAt : null,
          ...(unreadMessageAt !== undefined ? { unreadMessageAt } : {}),
          lastReadAt: typeof meta?.lastReadAt === 'number' ? meta.lastReadAt : null,
          isPinned: Boolean(item.isPinned),
          pinSectionId: meta?.pinSectionId ?? null,
          orderKey: meta?.orderKey ?? null,
          canManage: statusViewWritable && !historyOnlySessionIds.has(item.id),
          canPrefer: true,
        };
      }),
    [allSidebarItems, sessionById, statusViewWritable, historyOnlySessionIds]
  );
  // The My-Tasks scope drops teammates' conversations before the pinned area
  // is built, so a section holding only them would render as a bare header.
  // Count what the scope hides by each conversation’s section.
  const scopeHiddenCounts = useMemo(() => {
    if ((taskOwnerFilter === null && taskMachineFilter === null) || sessionsListLoading) {
      return undefined;
    }
    const listed = new Map<string, SessionMeta>();
    for (const session of selectSidebarTaskSessions(
      sessions,
      visibleLocalProjectMap,
      workspaceHistoryReadable
    )) {
      listed.set(session.id, session);
    }
    for (const session of sessions) {
      const project = session.project;
      if (project?.kind !== 'local' || session.projectRun) continue;
      if (!visibleLocalProjectMap.has(`${session.machineId}:${project.localProjectId}`)) continue;
      listed.set(session.id, session);
    }
    const shown = new Set(statusViewSessions.map((session) => session.id));
    const counts: Record<string, number> = {};
    for (const session of listed.values()) {
      if (!session.isPinned || shown.has(session.id)) continue;
      const key = session.pinSectionId ?? '';
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return Object.keys(counts).length > 0 ? counts : undefined;
  }, [
    taskOwnerFilter,
    taskMachineFilter,
    sessionsListLoading,
    sessions,
    visibleLocalProjectMap,
    workspaceHistoryReadable,
    statusViewSessions,
  ]);
  // The layout clock is derived above so Workspace rows and the Status view
  // advance on the same tick without re-rendering on every message update.
  const statusViewInput = useMemo<StatusViewLayoutInput>(
    () => ({
      sessions: statusViewSessions,
      sections: pinSections,
      sectionsLoaded: pinSectionsLoaded,
      canManageSections: statusViewWritable,
      ...(scopeHiddenCounts ? { scopeHiddenCounts } : {}),
      nowMs: statusClockMs,
    }),
    [
      statusViewSessions,
      pinSections,
      pinSectionsLoaded,
      statusViewWritable,
      scopeHiddenCounts,
      statusClockMs,
    ]
  );
  const pinnedSessionIds = useMemo(
    () => statusViewPinnedIds(statusViewSessions, statusViewInput),
    [statusViewSessions, statusViewInput]
  );
  // Keyed by content: the input is rebuilt on every row update.
  const followingKey = useMemo(
    () =>
      JSON.stringify([...statusViewFollowers(statusViewSessions, statusClockMs).following].sort()),
    [statusViewSessions, statusClockMs]
  );
  const followingSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(JSON.parse(followingKey) as string[]),
    [followingKey]
  );
  const pinnedItems = useMemo(
    () =>
      sortUpdatedItems(allSidebarItems.filter((item) => pinnedSessionIds.has(item.id))).map(
        (item) => (followingSessionIds.has(item.id) ? followingRow(item) : item)
      ),
    [allSidebarItems, followingSessionIds, pinnedSessionIds]
  );
  const statusLayout = useMemo(() => buildStatusViewLayout(statusViewInput), [statusViewInput]);
  const statusNextChangeAt = statusLayout.nextChangeAt;
  useEffect(() => {
    if (statusNextChangeAt === null) return undefined;
    const wait = Math.min(2_147_483_647, Math.max(0, statusNextChangeAt - getServerNow()));
    const timer = setTimeout(() => setStatusWake((count) => count + 1), wait);
    return () => clearTimeout(timer);
  }, [statusNextChangeAt]);
  const statusNow = useMemo(() => new Date(statusViewInput.nowMs), [statusViewInput.nowMs]);
  const sidebarItemById = useMemo(
    () => new Map(allSidebarItems.map((item) => [item.id, item])),
    [allSidebarItems]
  );
  const pinnedSections = useMemo<SidebarPinnedSection[]>(
    () =>
      statusLayout.pinned.map((entry) => ({
        id: entry.sectionId,
        name: entry.name ?? '',
        items: flattenStatusViewRows(entry.rows).flatMap((row) => {
          const item = sidebarItemById.get(row.id);
          return item ? [row.followsParent ? followingRow(item) : item] : [];
        }),
      })),
    [statusLayout, sidebarItemById]
  );
  const previousPinnedHiddenCountsRef = useRef<Record<string, number> | undefined>(undefined);
  const pinnedHiddenCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const entry of statusLayout.pinned) {
      if (entry.hiddenCount > 0) counts[pinSectionKey(entry.sectionId)] = entry.hiddenCount;
    }
    const next = Object.keys(counts).length > 0 ? counts : undefined;
    const previous = previousPinnedHiddenCountsRef.current;
    return previous && next && jsonValueEqual(previous, next) ? previous : next;
  }, [statusLayout]);
  previousPinnedHiddenCountsRef.current = pinnedHiddenCounts;
  const effectiveStatusViewInput = useMemo<StatusViewLayoutInput>(
    () =>
      canonicalProjection
        ? buildCanonicalStatusViewInput(canonicalProjection, {
            sections: pinSections,
            sectionsLoaded: pinSectionsLoaded,
            canManageSections: statusViewWritable,
            nowMs: statusClockMs,
          })
        : statusViewInput,
    [
      canonicalProjection,
      pinSections,
      pinSectionsLoaded,
      statusClockMs,
      statusViewInput,
      statusViewWritable,
    ]
  );
  const effectiveStatusLayout = useMemo(
    () => (canonicalProjection ? buildStatusViewLayout(effectiveStatusViewInput) : statusLayout),
    [canonicalProjection, effectiveStatusViewInput, statusLayout]
  );
  const effectiveStatusViewInputRef = useRef(effectiveStatusViewInput);
  effectiveStatusViewInputRef.current = effectiveStatusViewInput;
  useEffect(() => {
    if (!runtime) return undefined;
    return registerActiveStatusViewStateSource(store, {
      workspaceId: runtime.workspaceId,
      getState: () => effectiveStatusViewInputRef.current,
    });
  }, [runtime, store]);
  const effectiveStatusLayoutRef = useRef(effectiveStatusLayout);
  effectiveStatusLayoutRef.current = effectiveStatusLayout;
  const reportStatusViewError = useCallback((error: unknown) => {
    toast.error(error instanceof Error ? error.message : String(error));
  }, []);
  /**
   * Plans against what the sidebar shows. A drop the planner refuses (it would
   * reorder conversations this member cannot manage) says so instead of
   * snapping back silently.
   */
  const runSidebarStatusViewCommand = useCallback(
    async (command: StatusViewCommand) => {
      const writes = await runStatusViewCommand(command, effectiveStatusViewInputRef.current);
      if (command.type === 'move' && writes.length === 0) {
        throw new Error(t('sidebar.status.moveRefused'));
      }
      return writes;
    },
    [runStatusViewCommand, t]
  );
  const pinSectionActions = useMemo<SidebarPinSectionActions | undefined>(() => {
    if (!runtime || !statusViewWritable) return undefined;
    return {
      onDropItem: (itemId, sectionId, toIndex) => {
        const beforeId = pinnedDropBeforeId(
          effectiveStatusLayoutRef.current,
          sectionId,
          itemId,
          toIndex
        );
        const itemMeta = store.get(sessionMetaCacheAtom)[getSessionRoomId(itemId as SessionId)];
        const backend =
          itemMeta?.historyBackend ??
          canonicalProjectionRef.current?.navRowById.get(itemId)?.historyBackend;
        const isRoostItem = backend === 'roost';
        void runSidebarPinActionWithFallback({
          useCanonical: Boolean(navTransport) && isRoostItem,
          runCanonical: () =>
            navigationViewRef.current.moveSession(itemId, { area: 'pinned', sectionId }, beforeId),
          runFallback: () =>
            runSidebarStatusViewCommand({
              type: 'move',
              sessionId: itemId,
              to: { area: 'pinned', sectionId },
              beforeId,
            }),
        }).catch(reportStatusViewError);
      },
      onMoveSection: (sectionId, toIndex) => {
        const beforeId = sectionDropBeforeId(effectiveStatusLayoutRef.current, sectionId, toIndex);
        void runSidebarPinActionWithFallback({
          useCanonical: Boolean(navTransport),
          runCanonical: () => navigationViewRef.current.moveSection(sectionId, beforeId),
          runFallback: () =>
            runSidebarStatusViewCommand({
              type: 'moveSection',
              sectionId,
              beforeId,
            }),
        }).catch(reportStatusViewError);
      },
      onCreateSection: async (name, moveItemId) => {
        const writes = await runSidebarStatusViewCommand({
          type: 'createSection',
          sectionId: crypto.randomUUID(),
          name,
        });
        const created = writes.find((write) => write.type === 'putSection')?.section;
        if (!moveItemId || !created) return;
        // The written row may not have been read back yet.
        const base = effectiveStatusViewInputRef.current;
        const moveWrites = await runStatusViewCommand(
          {
            type: 'move',
            sessionId: moveItemId,
            to: { area: 'pinned', sectionId: created.id },
            beforeId: null,
          },
          {
            ...base,
            sections: [...base.sections.filter((section) => section.id !== created.id), created],
          }
        );
        if (moveWrites.length === 0) {
          throw new Error(t('sidebar.status.moveRefused'));
        }
      },
      onRenameSection: async (sectionId, name) => {
        await runSidebarStatusViewCommand({ type: 'renameSection', sectionId, name });
      },
      onDeleteSection: (sectionId) => {
        void runSidebarStatusViewCommand({ type: 'deleteSection', sectionId }).catch(
          reportStatusViewError
        );
      },
      onNewChat: (sectionId) => {
        if (!workspaceSlug) return;
        const { pathname, search } = router.state.location;
        const selection =
          pathname === `/${workspaceSlug}/chat`
            ? pickChatLandingSelectionParams(parseChatLandingSearch(search))
            : {};
        void router.navigate({
          to: '/$workspaceName/chat',
          params: { workspaceName: workspaceSlug },
          search: { ...selection, pinSection: sectionId },
        });
      },
    };
  }, [
    navTransport,
    navigationViewRef,
    reportStatusViewError,
    router,
    workspaceSlug,
    runSidebarStatusViewCommand,
    runStatusViewCommand,
    runtime,
    statusViewWritable,
    store,
  ]);
  const [pinSectionsCollapsed, setPinSectionsCollapsed] = useAtom(pinSectionsCollapsedAtom);
  const handleTogglePinSection = useCallback(
    (sectionId: string) => {
      setPinSectionsCollapsed((prev) => ({ ...prev, [sectionId]: !prev[sectionId] }));
    },
    [setPinSectionsCollapsed]
  );
  const [pinSectionsHidden, setPinSectionsHidden] = useAtom(pinSectionsHiddenAtom);
  const handleSetPinSectionHidden = useCallback(
    (sectionKey: string, hidden: boolean) => {
      setPinSectionsHidden((prev) => {
        const { [sectionKey]: _, ...rest } = prev;
        return hidden ? { ...rest, [sectionKey]: true } : rest;
      });
    },
    [setPinSectionsHidden]
  );
  const [createSectionMoveItemId, setCreateSectionMoveItemId] = useState<string | null>(null);
  const pinSectionsHiddenRef = useLatestRef(pinSectionsHidden);
  const workspacePinSectionHeadsKey = pinSections
    .map((section) => `${section.id}\u0000${section.name}`)
    .join('\u0001');
  const workspacePinSectionHeads = useMemo(
    () =>
      workspacePinSectionHeadsKey
        ? workspacePinSectionHeadsKey.split('\u0001').map((entry) => {
            const sep = entry.indexOf('\u0000');
            return { id: entry.slice(0, sep), name: entry.slice(sep + 1) };
          })
        : [],
    [workspacePinSectionHeadsKey]
  );
  const onDropWorkspacePinItem = pinSectionActions?.onDropItem;
  const moveWorkspaceItemToSection = useCallback(
    (itemId: string, sectionId: string | null) => {
      const key = pinSectionKey(sectionId);
      if (pinSectionsHiddenRef.current[key]) handleSetPinSectionHidden(key, false);
      onDropWorkspacePinItem?.(itemId, sectionId, 0);
    },
    [handleSetPinSectionHidden, onDropWorkspacePinItem, pinSectionsHiddenRef]
  );
  const openCreateWorkspaceSectionForRow = useCallback((itemId: string) => {
    setCreateSectionMoveItemId(itemId);
  }, []);
  const workspacePinSectionMenu = useMemo<SidebarPinSectionMenu | undefined>(() => {
    if (!onDropWorkspacePinItem) return undefined;
    return {
      sections: [{ id: null, name: t('sidebar.pinned', 'Pinned') }, ...workspacePinSectionHeads],
      currentSectionId: undefined,
      onMove: moveWorkspaceItemToSection,
      onCreate: openCreateWorkspaceSectionForRow,
      labels: {
        moveToSection: t('sidebar.pinSections.moveToSection', 'Move to Section'),
        newSection: t('sidebar.pinSections.newSection', 'New Section…'),
      },
    };
  }, [
    moveWorkspaceItemToSection,
    onDropWorkspacePinItem,
    openCreateWorkspaceSectionForRow,
    t,
    workspacePinSectionHeads,
  ]);

  const updatedItems = useMemo(
    () =>
      allSidebarItems
        .filter((item) => !pinnedSessionIds.has(item.id))
        .map((item) =>
          followingSessionIds.has(item.id) ? followingRow(item) : withoutSectionFlag(item)
        ),
    [allSidebarItems, followingSessionIds, pinnedSessionIds]
  );

  // Every organize mode renders the layout's tiers: the Status view as is, the
  // others end with its Later and Settled sections.
  const statusTiers = useMemo<SidebarStatusTiers>(
    () => ({
      focus: statusLayout.focus,
      later: statusLayout.later,
      settled: statusLayout.settled,
      placeholderParents: new Map(
        statusLayout.settled.flatMap(({ placeholderParentId }) => {
          const parent = placeholderParentId ? sidebarItemById.get(placeholderParentId) : undefined;
          return parent ? [[parent.id, parent] as const] : [];
        })
      ),
    }),
    [statusLayout, sidebarItemById]
  );
  const laterRows = useMemo(() => flattenStatusViewRows(statusLayout.later), [statusLayout]);
  const settledRows = useMemo(() => flattenStatusViewRows(statusLayout.settled), [statusLayout]);
  const archivableSettledIds = useLatestRef(
    useMemo(() => {
      const rows = canonicalProjection
        ? flattenStatusViewRows(canonicalProjection.statusTiers.settled)
        : settledRows;
      return new Set(rows.filter((row) => row.canManage).map((row) => row.id));
    }, [canonicalProjection, settledRows])
  );
  const readCanonicalSettledRows = useCallback(
    (nowMs: number) => {
      const snapshot = readCanonicalBulkSnapshotRef.current();
      if (snapshot) {
        const layout = buildStatusViewLayout({
          sessions: statusViewSessionsFromMetas(snapshot.scopedRoots).map((session) => ({
            ...session,
            canManage:
              sidebarRowSharingById.get(session.id)?.access !== 'read' &&
              canonicalProjectionRef.current?.navRowById.get(session.id)?.canManage !== false,
          })),
          sections: [...pinSections],
          sectionsLoaded: pinSectionsLoaded,
          canManageSections: statusViewWritable,
          nowMs,
        });
        return flattenStatusViewRows(layout.settled).map((row) => ({
          id: row.id,
          settledAt:
            typeof snapshot.sessionById.get(row.id)?.settledAt === 'number'
              ? (snapshot.sessionById.get(row.id)!.settledAt as number)
              : null,
          canManage: row.canManage,
        }));
      }
      const projection = canonicalProjectionRef.current;
      return projection
        ? flattenStatusViewRows(projection.statusTiers.settled).map((row) => ({
            id: row.id,
            settledAt:
              typeof projection.navRowById.get(row.id)?.settledAt === 'number'
                ? (projection.navRowById.get(row.id)!.settledAt as number)
                : null,
            canManage: row.canManage,
          }))
        : [];
    },
    [
      canonicalProjectionRef,
      pinSections,
      pinSectionsLoaded,
      readCanonicalBulkSnapshotRef,
      sidebarRowSharingById,
      statusViewWritable,
    ]
  );
  const getCanonicalSettledItems = useCallback(() => {
    const rows = readCanonicalSettledRows(getServerNow());
    return rows.map((row) => ({
      id: row.id,
      settledAt: row.settledAt,
      sharing: row.canManage ? undefined : ({ access: 'read' } as const),
    }));
  }, [readCanonicalSettledRows]);
  const handleArchiveSettled = useCallback<ArchiveSettled>(
    (targets) => {
      if (!runtime) return;
      void (async () => {
        let navigatedAway = false;
        const navigateIfSelectedArchived = (batchIds: readonly SessionId[]) => {
          if (navigatedAway || !workspaceSlug) return;
          if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
          const selected = selectedSessionIdRef.current;
          if (!selected || !batchIds.includes(selected as SessionId)) return;
          navigatedAway = true;
          void router.navigate({
            to: '/$workspaceName/chat',
            params: { workspaceName: workspaceSlug },
          });
        };
        const archivableIds = canonicalProjectionRef.current
          ? new Set(
              readCanonicalSettledRows(getServerNow())
                .filter((row) => row.canManage)
                .map((row) => row.id)
            )
          : archivableSettledIds.current;
        const { firstError } = await archiveSettledSessions(
          targets.map(({ id, settledAt }) => ({ id: id as SessionId, settledAt })),
          {
            // A pin or filter change can move even an unpinned descendant out of this group.
            canArchive: (id) => archivableIds.has(id),
            onBatchArchived: navigateIfSelectedArchived,
          }
        );
        if (store.get(activeWorkspaceRuntimeAtom) !== runtime) return;
        if (firstError) reportStatusViewError(firstError);
      })().catch(reportStatusViewError);
    },
    [
      archivableSettledIds,
      archiveSettledSessions,
      canonicalProjectionRef,
      readCanonicalSettledRows,
      reportStatusViewError,
      router,
      runtime,
      store,
      workspaceSlug,
    ]
  );
  // Workspace groups leave out the Pinned area and the Later and Settled
  // sections. Keyed by content: the layout is rebuilt on every row update.
  const workspaceExcludedKey = useMemo(
    () =>
      JSON.stringify([
        [...pinnedSessionIds].sort(),
        laterRows.map((row) => row.id).sort(),
        settledRows.map((row) => row.id).sort(),
      ]),
    [pinnedSessionIds, laterRows, settledRows]
  );
  const workspaceExcludedIds = useMemo(() => {
    const [pinned, later, settled] = JSON.parse(workspaceExcludedKey) as [
      string[],
      string[],
      string[],
    ];
    return new Set([...pinned, ...later, ...settled]);
  }, [workspaceExcludedKey]);
  const idleKey = useMemo(
    () =>
      [
        ...sidebarIdleSessionIds(
          effectiveStatusLayout,
          effectiveStatusViewInput.sessions,
          organizeMode === 'status' ? 'status' : 'workspace',
          statusClockMs
        ),
      ]
        .sort()
        .join('\n'),
    [effectiveStatusLayout, effectiveStatusViewInput.sessions, organizeMode, statusClockMs]
  );
  const idleSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(idleKey ? idleKey.split('\n') : []),
    [idleKey]
  );
  const wokenKey = useMemo(
    () => [...sidebarWokenSessionIds(effectiveStatusLayout)].sort().join('\n'),
    [effectiveStatusLayout]
  );
  const wokenSessionIds = useMemo<ReadonlySet<string>>(
    () => new Set(wokenKey ? wokenKey.split('\n') : []),
    [wokenKey]
  );

  const naturalProjectGroupSessions = useMemo(
    () =>
      projectGroupTasks
        .filter((task) => !workspaceExcludedIds.has(task.sessionId))
        .map((task) =>
          followingSessionIds.has(task.sessionId) ? followingRow(task) : withoutSectionFlag(task)
        ),
    [projectGroupTasks, followingSessionIds, workspaceExcludedIds]
  );
  const naturalWorkspaceChatSessions = useMemo(
    () =>
      chatSessions
        .filter((task) => !workspaceExcludedIds.has(task.sessionId))
        .map((task) =>
          followingSessionIds.has(task.sessionId) ? followingRow(task) : withoutSectionFlag(task)
        ),
    [chatSessions, followingSessionIds, workspaceExcludedIds]
  );
  const naturalWorkspaceRepoSessions = useMemo(
    () =>
      repoSessions
        .filter((task) => !workspaceExcludedIds.has(task.sessionId))
        .map((task) =>
          followingSessionIds.has(task.sessionId) ? followingRow(task) : withoutSectionFlag(task)
        ),
    [repoSessions, followingSessionIds, workspaceExcludedIds]
  );
  const naturalWorkspaceLocalProjectSessionsByKey = useMemo(() => {
    const map = new Map<string, SessionMeta[]>();
    for (const [projectKey, sessionsForProject] of localProjectSessionsByKey) {
      map.set(
        projectKey,
        sessionsForProject
          .filter((session) => !workspaceExcludedIds.has(session.id))
          .map((session) =>
            followingSessionIds.has(session.id)
              ? followingRow(session)
              : withoutSectionFlag(session)
          )
      );
    }
    return map;
  }, [followingSessionIds, localProjectSessionsByKey, workspaceExcludedIds]);

  // Workspace groups only: an opened Session joins its opener's group so the
  // tree there can indent it, even across Machines and work contexts.
  const workspaceGroups = useMemo(
    () =>
      placeWorkspaceSessionsWithOpeners(
        {
          chatSessions: naturalWorkspaceChatSessions,
          repoSessions: naturalWorkspaceRepoSessions,
          projectGroupSessions: naturalProjectGroupSessions,
          localProjectSessionsByKey: naturalWorkspaceLocalProjectSessionsByKey,
        },
        {
          sessions: sessionsListLoading ? [] : sessions,
          // A project the sidebar does not render cannot host anything.
          isRenderedLocalProject: (projectKey) =>
            visibleLocalProjectMap.has(projectKey) || pendingLocalProjectRemovals.has(projectKey),
          parentLookup,
          toTaskRows: buildSidebarTaskRows,
          latestMessageAt: (session) =>
            getEffectiveLatestMessageAt(session, childSessionsByParent, statusClockMs),
        }
      ),
    [
      buildSidebarTaskRows,
      childSessionsByParent,
      statusClockMs,
      naturalProjectGroupSessions,
      naturalWorkspaceChatSessions,
      naturalWorkspaceLocalProjectSessionsByKey,
      naturalWorkspaceRepoSessions,
      pendingLocalProjectRemovals,
      parentLookup,
      sessions,
      sessionsListLoading,
      visibleLocalProjectMap,
    ]
  );
  const {
    chatSessions: workspaceChatSessions,
    repoSessions: workspaceRepoSessions,
    projectGroupSessions,
    localProjectSessionsByKey: rawWorkspaceLocalProjectSessionsByKey,
  } = workspaceGroups;
  const workspaceLocalProjectSessionsByKey = useStableSidebarEntries(
    rawWorkspaceLocalProjectSessionsByKey,
    sameSessionList
  );
  const effectiveWorkspaceLocalProjectSessionsByKey = canonicalProjection
    ? canonicalProjection.workspaceLocalProjectSessionsByKey
    : workspaceLocalProjectSessionsByKey;
  const effectiveWorkspaceChatSessions = renderedCanonicalProjection
    ? renderedCanonicalProjection.workspaceChatSessions
    : workspaceChatSessions;
  const effectiveWorkspaceRepoSessions = renderedCanonicalProjection
    ? renderedCanonicalProjection.workspaceRepoSessions
    : workspaceRepoSessions;
  const repoFullNames = useMemo(
    () => getStableRepoFullNames(workspaceRepoSessions),
    [workspaceRepoSessions]
  );

  const archiveTooltipLabel = useMemo(() => t('sessions.archive', 'Archive session'), [t]);
  const archiveActionLabel = useMemo(() => t('archive.title', 'Archive'), [t]);
  const archiveConfirmLabel = useMemo(() => t('common.confirm', 'Confirm'), [t]);
  const removeProjectLabel = useMemo(
    () => t('sidebar.localProjects.remove', 'Remove project'),
    [t]
  );
  const newChatLabel = useMemo(
    () => t('sidebar.localProjects.newChat', 'New chat in this project'),
    [t]
  );
  const toggleLabel = useMemo(() => t('common.toggle', 'Toggle'), [t]);
  const importProjectLabel = useMemo(
    () => t('sidebar.localProjects.import', 'Import local project folder'),
    [t]
  );
  const [localProjectsSectionCollapseState, setLocalProjectsSectionCollapseState] = useAtom(
    localProjectsSectionCollapseStateAtom
  );
  const handleToggleLocalProjectsSection = useCallback(
    (sectionKey: string, defaultCollapsed: boolean) => {
      setLocalProjectsSectionCollapseState((prev) => ({
        ...prev,
        [sectionKey]: !(prev[sectionKey] ?? defaultCollapsed),
      }));
    },
    [setLocalProjectsSectionCollapseState]
  );

  const showChats =
    (navTransport ? navigationView.isLoading : sessionsListLoading) ||
    effectiveWorkspaceChatSessions.length > 0;
  const filterLabels = useMemo(
    () => ({
      triggerAriaLabel: t('sidebar.filter.trigger', 'Filter sidebar'),
      groupLabel: t('sidebar.filter.groupLabel', 'View'),
      tasksLabel: t('sidebar.filter.tasksLabel', 'Tasks'),
      organizeProject: t('sidebar.filter.organizeProject', 'Project'),
      organizeUpdated: t('sidebar.filter.organizeUpdated', 'Updated'),
      organizeStatus: t('sidebar.filter.organizeStatus', 'Status'),
      updatedProjectNames: t('sidebar.filter.updatedProjectNames', 'Show Project'),
      showBranchNames: t('sidebar.filter.showBranchNames', 'Show Branch'),
      hideEmptyProjects: t('sidebar.filter.hideEmptyProjects', 'Hide Empty Projects'),
      showMyTasks: t('sessions.sidebar.my', 'My Tasks'),
      showAllTasks: t('sessions.sidebar.team', 'All Tasks'),
      memberYou: t('sidebar.filter.memberYou', 'You'),
      machinesLabel: t('sidebar.filter.machine', 'Machine'),
      allMachines: t('sidebar.filter.allMachines', 'All Machines'),
      machineOffline: t('sidebar.filter.machineOffline', 'Offline'),
      machineThisDevice: t('sidebar.filter.machineThisDevice', 'This device'),
      emptyMyTasks: t('sidebar.filter.emptyMyTasks', 'No tasks match this view'),
      emptyMyTasksHint: t(
        'sidebar.filter.emptyMyTasksHint',
        'Try showing every task in this workspace.'
      ),
      emptyAllTasks: t('sidebar.filter.emptyAllTasks', 'No tasks yet'),
      emptyAllTasksHint: t(
        'sidebar.filter.emptyAllTasksHint',
        'Tasks in this workspace will appear here.'
      ),
      showAllTasksAction: t('sidebar.filter.showAllTasks', 'Show all tasks'),
      actionsHeading: t('sidebar.filter.actionsHeading', 'Actions'),
      markAllRead: t('sidebar.filter.markAllRead', 'Mark all as read'),
    }),
    [t]
  );
  const ownerFilterLabels = useMemo(
    () => ({
      owner: t('sidebar.filter.owner', 'Owner'),
      is: t('sidebar.filter.ownerIs', 'is'),
      isAnyOf: t('sidebar.filter.ownerIsAnyOf', 'is any of'),
      searchPlaceholder: t('sidebar.filter.ownerSearch', 'Search people…'),
      empty: t('sidebar.filter.ownerEmpty', 'No matching people'),
      clear: t('sidebar.filter.ownerClear', 'Clear owner filter'),
      you: t('sidebar.filter.memberYou', 'You'),
      tooltipTitle: t('sidebar.filter.ownerTooltipTitle', 'Only showing tasks by owner'),
      tooltipEditHint: t('sidebar.filter.tooltipEditHint', 'Click to edit filter'),
      formatTooltipMore: (count: number) =>
        t('sidebar.filter.tooltipMore', '+{{count}} more', { count }),
    }),
    [t]
  );
  const machineFilterLabels = useMemo(
    () => ({
      machine: t('sidebar.filter.machine', 'Machine'),
      is: t('sidebar.filter.ownerIs', 'is'),
      isAnyOf: t('sidebar.filter.ownerIsAnyOf', 'is any of'),
      searchPlaceholder: t('sidebar.filter.machineSearch', 'Search machines…'),
      empty: t('sidebar.filter.machineEmpty', 'No matching machines'),
      clear: t('sidebar.filter.machineClear', 'Clear machine filter'),
      offline: t('sidebar.filter.machineOffline', 'Offline'),
      thisDevice: t('sidebar.filter.machineThisDevice', 'This device'),
      tooltipTitle: t('sidebar.filter.machineTooltipTitle', 'Only showing tasks by machine'),
      tooltipEditHint: t('sidebar.filter.tooltipEditHint', 'Click to edit filter'),
      formatTooltipMore: (count: number) =>
        t('sidebar.filter.tooltipMore', '+{{count}} more', { count }),
    }),
    [t]
  );
  // `open` is owned here, the common ancestor of every candidate slot, so
  // remounting the one trigger instance at a new slot does not close the menu.
  const [sidebarFilterOpen, setSidebarFilterOpen] = useState(false);
  const closeFilterOnHide = useCallback(() => setSidebarFilterOpen(false), []);
  const [ownerBarOpen, setOwnerBarOpen] = useState(false);
  const [machineBarOpen, setMachineBarOpen] = useState(false);
  const handleSidebarFilterOpenChange = useCallback((next: boolean) => {
    setSidebarFilterOpen(next);
  }, []);
  const handleClearTaskOwners = useCallback(
    () => setTaskOwnerSelection({ scope: 'team', memberIds: [] }),
    [setTaskOwnerSelection]
  );
  const handleClearAllSidebarFilters = useCallback(() => {
    setTaskOwnerSelection({ scope: 'team', memberIds: [] });
    setTaskMachineSelection([]);
  }, [setTaskOwnerSelection, setTaskMachineSelection]);
  // `F`, as in Linear: reopen an applied filter's bar, or open the menu.
  const canFilterByOwner = filterMembers.length > 1;
  const handleFilterShortcut = useCallback(() => {
    if (!canFilterByOwner && !canFilterByMachine) return;
    if (selectedTaskOwnerIds.length > 0) {
      setOwnerBarOpen(true);
      return;
    }
    if (selectedTaskMachineIds.length > 0) {
      setMachineBarOpen(true);
      return;
    }
    setSidebarFilterOpen(true);
  }, [
    canFilterByOwner,
    canFilterByMachine,
    selectedTaskOwnerIds.length,
    selectedTaskMachineIds.length,
  ]);
  const hasOwnerFilterBar = !isMobile && canFilterByOwner && selectedTaskOwnerIds.length > 0;
  const hasMachineFilterBar = !isMobile && canFilterByMachine && selectedTaskMachineIds.length > 0;
  const compactFilterChips = hasOwnerFilterBar && hasMachineFilterBar;
  const sidebarFilterBars =
    hasOwnerFilterBar || hasMachineFilterBar ? (
      <Tooltip.Provider delay={300}>
        <div {...stylex.props(filterChipStyles.row)}>
          {hasOwnerFilterBar ? (
            <SidebarOwnerFilterBar
              members={filterMembers}
              selectedMemberIds={selectedTaskOwnerIds}
              onToggleMember={handleToggleTaskOwner}
              onClear={handleClearTaskOwners}
              labels={ownerFilterLabels}
              open={ownerBarOpen}
              onOpenChange={setOwnerBarOpen}
              inline
              compact={compactFilterChips}
            />
          ) : null}
          {hasMachineFilterBar ? (
            <SidebarMachineFilterBar
              machines={filterMachines}
              selectedMachineIds={selectedTaskMachineIds}
              onToggleMachine={handleToggleTaskMachine}
              onClear={handleClearTaskMachines}
              labels={machineFilterLabels}
              open={machineBarOpen}
              onOpenChange={setMachineBarOpen}
              inline
              compact={compactFilterChips}
            />
          ) : null}
        </div>
      </Tooltip.Provider>
    ) : null;
  const sidebarFilterMenu = !isMobile ? (
    <SidebarFilterMenu
      organize={organizeMode}
      scope={chatScope}
      onOrganizeChange={handleOrganizeModeChange}
      onScopeChange={handleChatScopeChanged}
      members={filterMembers}
      selectedMemberIds={selectedTaskOwnerIds}
      onToggleMember={handleToggleTaskOwner}
      machines={filterMachines}
      selectedMachineIds={selectedTaskMachineIds}
      onToggleMachine={handleToggleTaskMachine}
      onClearMachines={handleClearTaskMachines}
      showUpdatedProjectNames={showUpdatedProjectNames}
      onShowUpdatedProjectNamesChange={handleShowUpdatedProjectNamesChange}
      showBranchNames={showBranchNames}
      onShowBranchNamesChange={handleShowBranchNamesChange}
      hideEmptyProjects={hideEmptyProjects}
      onHideEmptyProjectsChange={handleHideEmptyProjectsChange}
      onMarkAllRead={handleMarkAllRead}
      hasUnreadItems={hasUnreadSidebarItems}
      labels={filterLabels}
      open={sidebarFilterOpen}
      onOpenChange={handleSidebarFilterOpenChange}
      side="right"
      align="start"
      triggerSize="mini"
    />
  ) : null;
  // Sidebar task rows render as real anchors on web so middle/Cmd-click open the
  // session in a new browser tab. Electron deliberately returns undefined here:
  // its main process installs `setWindowOpenHandler` returning `{ action: 'deny' }`
  // (apps/electron/src/main/window.ts), so any anchor-driven `window.open` in
  // Electron either no-ops or escapes to `shell.openExternal` — which would push
  // the user out to the system browser instead of opening a second app window.
  // Until Electron grows multi-window + an internal-route IPC, keep rows as the
  // plain `<div role="button">` they were before this PR. See task-list.tsx anchor
  // overlay comment for the row-level rationale.
  const getSessionHref = useMemo(() => {
    if (!workspaceSlug || isElectronRenderer()) return undefined;
    return (sessionId: string) => `/${workspaceSlug}/sessions/${sessionId}`;
  }, [workspaceSlug]);

  const handleOpenTaskPullRequest = useCallback(
    (request: SessionListPullRequestOpen) => {
      if (!workspaceSlug) return;
      closeMobileDrawer();
      const parsedPr = parsePrLinkTarget(request.prUrl);
      const search = parsedPr
        ? prTargetToSearchParams(
            typeof request.prNumber === 'number' && Number.isFinite(request.prNumber)
              ? { ...parsedPr, prNumber: request.prNumber }
              : parsedPr
          )
        : typeof request.prNumber === 'number' && Number.isFinite(request.prNumber)
          ? { pr: request.prNumber }
          : {};
      void router.navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: request.sessionId as SessionId },
        search,
      });
    },
    [closeMobileDrawer, router, workspaceSlug]
  );

  // Multi-repository projects are projects: one that needs a machine (it holds
  // a folder without a GitHub remote) sits under that machine with its
  // folders; one that runs anywhere sits with the GitHub repositories.
  // Collapse state shares the repo-group store, keyed by group key, so the
  // keyboard model's group-header toggle needs no second path.
  const [projectGroupOrder, setProjectGroupOrder] = useAtom(projectGroupOrderAtom);
  const projectGroupStates = useMemo<SessionListProjectGroupState[]>(() => {
    const rank = new Map(projectGroupOrder.map((id, index) => [id, index]));
    const collapsedOf = (projectId: string) =>
      repoCollapseState[getProjectGroupSessionGroupKey(projectId)] ?? false;
    const activeProjectIds = new Set(
      projectGroupSessions.map((session) => session.projectGroup?.id)
    );
    const defined = workspaceProjects
      .filter((project) => !hideEmptyProjects || activeProjectIds.has(project.id))
      .map((project, index) => ({ project, index }))
      .sort(
        (left, right) =>
          (rank.get(left.project.id) ?? projectGroupOrder.length + left.index) -
          (rank.get(right.project.id) ?? projectGroupOrder.length + right.index)
      )
      .map(({ project }) => ({
        projectId: project.id,
        name: project.name,
        collapsed: collapsedOf(project.id),
        canDelete: canManageWorkspaceProject(project, userId),
      }));
    // A deleted project's conversations keep its name; it folds like any group.
    const definedIds = new Set<string>(workspaceProjects.map((project) => project.id));
    const removed = new Map<string, SessionListProjectGroupState>();
    for (const session of projectGroupSessions) {
      const group = session.projectGroup;
      if (!group || definedIds.has(group.id) || removed.has(group.id)) continue;
      removed.set(group.id, {
        projectId: group.id,
        name: group.name,
        collapsed: collapsedOf(group.id),
        removed: true,
      });
    }
    return [
      ...defined,
      ...[...removed.values()].sort((left, right) => left.name.localeCompare(right.name)),
    ];
  }, [
    hideEmptyProjects,
    projectGroupOrder,
    projectGroupSessions,
    repoCollapseState,
    userId,
    workspaceProjects,
  ]);
  const projectGroupPlacement = useMemo(
    () =>
      placeProjectGroups({
        projects: workspaceProjects,
        states: projectGroupStates,
        sessions: projectGroupSessions,
        listedMachineIds: new Set(
          catalogLocalProjectSections.flatMap((section) =>
            section.machineId ? [section.machineId] : []
          )
        ),
      }),
    [catalogLocalProjectSections, projectGroupSessions, projectGroupStates, workspaceProjects]
  );
  const {
    primaryBot,
    primaryBotAvatarUrl,
    primaryBotBadgeCount: botBadgeCount,
    specialistBots,
    specialistBotItems,
    sharedBotItems,
    colleagueBotItems,
    navigation: botNavigation,
  } = useWorkspaceBots({
    enabled: botModeEnabled,
    allActiveSessions,
    childSessionsByParent,
    currentUserId: myAccountId,
    liveSessionStatuses,
    sendStates,
    hostedSessions: showsRail ? botHostedSessions : null,
    untitledSession: defaultSessionTitle,
  });
  const [specialistBotDialog, setSpecialistBotDialog] = useState<
    | { open: false }
    | { open: true; mode: 'create'; visibility?: 'private' | 'workspace' }
    | { open: true; mode: 'edit'; botId: string }
  >({ open: false });
  const editingSpecialistBot = useMemo(
    () =>
      specialistBotDialog.open && specialistBotDialog.mode === 'edit'
        ? (specialistBots.find((b) => b.id === specialistBotDialog.botId) ?? null)
        : null,
    [specialistBotDialog, specialistBots]
  );
  const handleBotClicked = useCallback(() => {
    if (!workspaceSlug) return;
    closeMobileDrawer();
    if (primaryBot) {
      void router.navigate({
        to: '/$workspaceName/bots/$botId',
        params: { workspaceName: workspaceSlug, botId: primaryBot.id },
      });
      return;
    }
    void router.navigate({
      to: '/$workspaceName/bots/new',
      params: { workspaceName: workspaceSlug },
    });
  }, [closeMobileDrawer, primaryBot, router, workspaceSlug]);

  const navigateToBot = useCallback(
    (botId: string) => {
      if (!workspaceSlug) return;
      closeMobileDrawer();
      void router.navigate({
        to: '/$workspaceName/bots/$botId',
        params: { workspaceName: workspaceSlug, botId },
      });
    },
    [closeMobileDrawer, router, workspaceSlug]
  );
  const openBotConversation = useOpenBotConversation();

  const [navigationSection, setNavigationSection] = useAtom(navigationSectionAtom);
  const setNavigationPlaces = useSetAtom(navigationPlacesAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);
  const pageSection = resolveNavigationSection({
    pathname: location.pathname,
    workspaceSlug,
    selectedSessionId,
    botHostedSessions,
  });
  const shownSection = pageSection ?? navigationSection;
  const currentPlace = isNewBotRoute
    ? null
    : pageSection === 'bot' && selectedSessionId
      ? `${location.pathname}?full=true`
      : location.pathname;
  useEffect(() => {
    if (!showsRail || !pageSection || !workspaceSlug) return;
    setNavigationSection(pageSection);
    if (!currentPlace) return;
    setNavigationPlaces((places) =>
      places[workspaceSlug]?.[pageSection] === currentPlace
        ? places
        : {
            ...places,
            [workspaceSlug]: { ...places[workspaceSlug], [pageSection]: currentPlace },
          }
    );
  }, [
    currentPlace,
    pageSection,
    setNavigationPlaces,
    setNavigationSection,
    showsRail,
    workspaceSlug,
  ]);
  const handleSectionClicked = (section: NavigationSection) => {
    if (!workspaceSlug) return;
    if (!store.get(navigationSidebarVisibleAtom)) showNavigationSidebar();
    if (section === pageSection) return;
    const place = store.get(navigationPlacesAtom)[workspaceSlug]?.[section];
    if (place) {
      router.history.push(place);
      return;
    }
    const firstBot = botNavigation?.primary ?? botNavigation?.personal[0] ?? botNavigation?.team[0];
    if (section === 'bot' && firstBot) navigateToBot(firstBot.id);
    else if (section === 'bot') handleBotClicked();
    else handleHomeClicked();
  };
  const allBotsBadge = botNavigation
    ? [botNavigation.primary, ...botNavigation.personal, ...botNavigation.team].reduce(
        (total, item) => total + (item?.badgeCount ?? 0),
        0
      )
    : 0;

  // Filter after pinned trees and opened-by placement have assigned each row
  // its final group. Keep the catalog above for Updated/Pinned and saved order.
  // With "Hide Empty Projects" off, every catalog project stays listed.
  const registeredMachineSections = useMemo(
    () =>
      selectVisibleLocalProjectSections({
        sections: catalogLocalProjectSections,
        hideEmptyProjects,
        machineIds: taskMachineFilter,
        sessionCountOf: (machineId, projectId) =>
          canonicalProjection
            ? (canonicalProjection.localProjectGroupsByKey[`${machineId}:${projectId}`]?.count ??
              effectiveWorkspaceLocalProjectSessionsByKey.get(`${machineId}:${projectId}`)
                ?.length ??
              0)
            : (workspaceLocalProjectSessionsByKey.get(`${machineId}:${projectId}`)?.length ?? 0),
        projectGroupSessionCountOf: (machineId) =>
          projectGroupPlacement.byMachine.get(machineId)?.sessions.length ?? 0,
      }),
    [
      canonicalProjection,
      catalogLocalProjectSections,
      effectiveWorkspaceLocalProjectSessionsByKey,
      hideEmptyProjects,
      taskMachineFilter,
      projectGroupPlacement,
      workspaceLocalProjectSessionsByKey,
    ]
  );
  // Compute repos array from persisted state
  const repos = useMemo<SessionListRepoState[]>(() => {
    const canonicalByLower = new Map<string, string>();
    for (const repoFullName of repoFullNames) {
      canonicalByLower.set(repoFullName.toLowerCase(), repoFullName);
    }
    const collapsedByLower = new Map<string, boolean>();
    for (const [key, collapsed] of Object.entries(repoCollapseState)) {
      if (collapsed) {
        collapsedByLower.set(key.toLowerCase(), true);
      }
    }
    const result: SessionListRepoState[] = [];
    const seenLower = new Set<string>();

    // First, add repos in persisted order (if they still exist)
    for (const orderedName of repoOrder) {
      const lower = orderedName.trim().toLowerCase();
      const canonical = canonicalByLower.get(lower);
      if (canonical && !seenLower.has(lower)) {
        seenLower.add(lower);
        result.push({
          repoFullName: canonical,
          collapsed:
            repoCollapseState[canonical] ??
            repoCollapseState[orderedName] ??
            collapsedByLower.get(lower) ??
            false,
        });
      }
    }

    // Then, add any new repos not in the persisted order
    for (const repoFullName of repoFullNames) {
      const lower = repoFullName.toLowerCase();
      if (!seenLower.has(lower)) {
        seenLower.add(lower);
        result.push({
          repoFullName,
          collapsed: repoCollapseState[repoFullName] ?? collapsedByLower.get(lower) ?? false,
        });
      }
    }

    return result;
  }, [repoFullNames, repoOrder, repoCollapseState]);

  // A machine with no registered folder still gets a group when conversations
  // run there from a repository, so a Cloud Machine is listed by name. Registered
  // folders, not "Hide Empty Projects", decide which machines already have a
  // group, so flipping the filter never moves a conversation.
  const repoSessionPlacement = useMemo(() => {
    const registered = new Set(
      catalogLocalProjectSections.flatMap((section) =>
        section.machineId ? [section.machineId] : []
      )
    );
    return partitionRepoSessionsByMachine(
      effectiveWorkspaceRepoSessions,
      (machineId) => !registered.has(machineId) && machineMetaMap.has(machineId)
    );
  }, [catalogLocalProjectSections, effectiveWorkspaceRepoSessions, machineMetaMap]);
  const reposByMachine = useMemo(() => {
    const byMachine = new Map<MachineId, SessionListRepoState[]>();
    for (const [machineId, rows] of repoSessionPlacement.byMachine) {
      if (!rows.length) continue;
      const names = new Set(rows.map((row) => (row.repoFullName ?? '').trim().toLowerCase()));
      byMachine.set(
        machineId,
        repos.filter((repo) => names.has(repo.repoFullName.toLowerCase()))
      );
    }
    return byMachine;
  }, [repoSessionPlacement, repos]);
  const repositoriesSectionRepos = useMemo(() => {
    const names = new Set(repoSessionPlacement.rest.map((row) => (row.repoFullName ?? '').trim()));
    return repos.filter((repo) => names.has(repo.repoFullName));
  }, [repoSessionPlacement, repos]);
  type MachineSection = (typeof registeredMachineSections)[number];
  const localProjectSections = useMemo<MachineSection[]>(() => {
    const merged: MachineSection[] = registeredMachineSections.map((section) => ({
      ...section,
      projects: [...section.projects],
    }));

    if (repoSessionPlacement.byMachine.size > 0) {
      for (const machineId of repoSessionPlacement.byMachine.keys()) {
        if (merged.some((section) => section.machineId === machineId)) continue;
        const machine = machineMetaMap.get(machineId);
        if (!machine) continue;
        const isLocal = machineId === localMachineId;
        const access = resolveMachineAccess({
          machineId,
          machineOwnerUserId: machine.ownerUserId,
          currentUserId: userId,
          localMachineId,
          security: workspaceSecurity,
          shareEvidence: {
            kind: 'visibility_row',
            access: machineAccessByMachineId.get(machineId),
          },
        });
        const name = typeof machine.name === 'string' ? machine.name.trim() : '';
        merged.push({
          kind: isLocal ? 'local' : 'remote',
          sectionKey: machineId,
          machineId,
          sectionLabel: name ? sidebarMachineLabel(name) : machineId,
          machineDisplayName: name || null,
          canImport: isLocal && isElectron,
          canRemoveProject: false,
          defaultCollapsed: !isLocal && access.isTeammateForGrouping,
          projects: [],
        });
      }
    }

    if (canonicalProjection && canonicalProjection.localProjectGroups.length > 0) {
      const seenKeys = new Set<string>();
      for (const section of merged) {
        if (!section.machineId) continue;
        for (const project of section.projects) {
          seenKeys.add(`${section.machineId}:${project.id}`);
        }
      }
      for (const group of canonicalProjection.localProjectGroups) {
        if (!group.machineId || !group.localProjectId) continue;
        const machineId = group.machineId as MachineId;
        const localProjectId = group.localProjectId as LocalProjectId;
        if (taskMachineFilter !== null && !taskMachineFilter.has(machineId)) continue;
        if (hideEmptyProjects && group.count === 0) continue;
        const projectKey = `${machineId}:${localProjectId}`;
        if (seenKeys.has(projectKey)) continue;
        seenKeys.add(projectKey);

        const syntheticProject: LocalProjectMeta = {
          id: localProjectId,
          name: group.label,
          rootPath: '',
          createdAtMs: 0,
        };
        const existing = merged.find((section) => section.machineId === machineId);
        if (existing) {
          existing.projects.push(syntheticProject);
        } else {
          const machine = machineMetaMap.get(machineId);
          const isLocal = machineId === localMachineId;
          const name = typeof machine?.name === 'string' ? machine.name.trim() : '';
          merged.push({
            kind: isLocal ? 'local' : 'remote',
            sectionKey: machineId,
            machineId,
            sectionLabel: name ? sidebarMachineLabel(name) : machineId,
            machineDisplayName: name || null,
            canImport: isLocal && isElectron,
            canRemoveProject: false,
            defaultCollapsed: false,
            projects: [syntheticProject],
          });
        }
      }
    }

    if (merged.length <= 1) return merged;
    const machineOf = (section: MachineSection) =>
      section.machineId ? machineMetaMap.get(section.machineId) : undefined;
    return merged.sort((left, right) => {
      if (left.kind !== right.kind) return left.kind === 'local' ? -1 : 1;
      const leftMachine = machineOf(left);
      const rightMachine = machineOf(right);
      if (!leftMachine || !rightMachine) return 0;
      return compareSidebarMachineOrder(
        leftMachine,
        rightMachine,
        lastKnownLocalMachineId,
        userId,
        {
          security: workspaceSecurity,
          accessByMachineId: machineAccessByMachineId,
        }
      );
    });
  }, [
    canonicalProjection,
    hideEmptyProjects,
    lastKnownLocalMachineId,
    localMachineId,
    machineAccessByMachineId,
    machineMetaMap,
    registeredMachineSections,
    repoSessionPlacement,
    taskMachineFilter,
    userId,
    workspaceSecurity,
  ]);
  const showGithubWorktrees =
    (navTransport ? navigationView.isLoading : sessionsListLoading) ||
    repoSessionPlacement.rest.length > 0 ||
    projectGroupPlacement.anywhere.states.length > 0 ||
    projectGroupPlacement.anywhere.sessions.length > 0 ||
    Boolean(
      canonicalProjection &&
      (canonicalProjection.workspaceRepos.length > 0 ||
        canonicalProjection.workspaceProjectGroups.length > 0 ||
        canonicalProjection.workspaceRepoSessions.length > 0)
    );
  const requestProjectEditor = useSetAtom(projectEditorRequestAtom);
  const handleMoveProjectGroup = useCallback(
    (projectIds: string[]) => {
      const listed = new Set(projectIds);
      setProjectGroupOrder([...projectIds, ...projectGroupOrder.filter((id) => !listed.has(id))]);
    },
    [projectGroupOrder, setProjectGroupOrder]
  );
  const handleOpenProjectGroupSettings = useCallback(
    (projectId: string) => requestProjectEditor({ kind: 'edit', projectId }),
    [requestProjectEditor]
  );
  const handleDeleteProjectGroup = useCallback(
    (projectId: string) => requestProjectEditor({ kind: 'delete', projectId }),
    [requestProjectEditor]
  );
  const handleFolderReady = useCallback(
    (folder: { machineId: MachineId; localProjectId: string }) =>
      handleNavigateToProject(folder.machineId, folder.localProjectId),
    [handleNavigateToProject]
  );
  const handleEditLocalProject = useCallback(
    (machineId: MachineId, localProjectId: string, name: string) =>
      requestProjectEditor({
        kind: 'create',
        seedSourceKey: `local:${machineId}:${localProjectId}`,
        seedName: name,
        onFolderReady: handleFolderReady,
      }),
    [handleFolderReady, requestProjectEditor]
  );
  const handleEditRepoProject = useCallback(
    (repoFullName: string) =>
      requestProjectEditor({
        kind: 'create',
        seedSourceKey: `github:${repoFullName.toLowerCase()}`,
        seedName: repoFullName.split('/').pop() ?? repoFullName,
        onFolderReady: handleFolderReady,
      }),
    [handleFolderReady, requestProjectEditor]
  );
  const handleViewRepoPullRequests = useCallback(
    (repoFullName: string) => {
      if (!workspaceSlug) return;
      closeMobileDrawer();
      const repoKey = remoteRepoKey({
        provider: 'github',
        baseUrl: DEFAULT_GITHUB_BASE_URL,
        repoPath: repoFullName,
      });
      void router.navigate({
        to: '/$workspaceName/prs',
        params: { workspaceName: workspaceSlug },
        search: { repo: repoKey },
      });
    },
    [closeMobileDrawer, router, workspaceSlug]
  );
  const handleToggleProjectGroupCollapsed = useCallback(
    (groupKey: string) => {
      setRepoCollapseState((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
    },
    [setRepoCollapseState]
  );
  const handleToggleRepoCollapsed = useCallback(
    (repoFullName: string) => {
      setRepoCollapseState((prev) => ({
        ...prev,
        [repoFullName]: !prev[repoFullName],
      }));
    },
    [setRepoCollapseState]
  );
  const renderProjectGroupList = (
    bucket: { states: SessionListProjectGroupState[]; sessions: SessionListRow[] } | undefined
  ) =>
    bucket && (bucket.states.length > 0 || bucket.sessions.length > 0) ? (
      <SessionList
        sessions={bucket.sessions}
        repos={EMPTY_REPO_STATES}
        projectGroups={bucket.states}
        isLoading={false}
        selectedSessionId={selectedSessionId}
        activeGroupKey={activeNewSessionGroup}
        onSelectSession={handleNavigateToSession}
        onNavigateSessionTab={handleNavigateToSession}
        onArchiveSession={handleArchiveSession}
        onSnoozeSession={statusViewWritable ? handleSnoozeSession : undefined}
        onSettleSession={statusViewWritable ? handleSettleSession : undefined}
        onMarkSessionUnread={handleMarkSessionUnread}
        onRenameSession={handleRenameSession}
        onSetSessionParentConversation={handleSetSessionParentConversation}
        onTogglePinSession={handleTogglePinSession}
        pinSectionMenu={workspacePinSectionMenu}
        onCopySessionUrl={handleCopySessionUrl}
        onShareSessionWithTeam={handleRequestShareSession}
        onToggleProjectGroupCollapsed={handleToggleProjectGroupCollapsed}
        onNewInProjectGroup={handleNewInProjectGroup}
        onOpenProjectGroupSettings={handleOpenProjectGroupSettings}
        onDeleteProjectGroup={handleDeleteProjectGroup}
        onArchiveProjectGroupChats={handleArchiveProjectChats}
        onMarkSectionRead={handleMarkRead}
        onMoveProjectGroup={isMobile ? undefined : handleMoveProjectGroup}
        onOpenPullRequest={handleOpenTaskPullRequest}
        getSessionHref={getSessionHref}
      />
    ) : null;
  const renderMachineRepoList = (machineId: MachineId | null | undefined) => {
    const rows = machineId ? repoSessionPlacement.byMachine.get(machineId) : undefined;
    return rows?.length ? (
      <SessionList
        sessions={rows}
        repos={(machineId ? reposByMachine.get(machineId) : undefined) ?? EMPTY_REPO_STATES}
        isLoading={false}
        selectedSessionId={selectedSessionId}
        activeGroupKey={activeNewSessionGroup}
        onSelectSession={handleNavigateToSession}
        onNavigateSessionTab={handleNavigateToSession}
        onArchiveSession={handleArchiveSession}
        onSnoozeSession={statusViewWritable ? handleSnoozeSession : undefined}
        onSettleSession={statusViewWritable ? handleSettleSession : undefined}
        onMarkSessionUnread={handleMarkSessionUnread}
        onRenameSession={handleRenameSession}
        onSetSessionParentConversation={handleSetSessionParentConversation}
        onTogglePinSession={handleTogglePinSession}
        pinSectionMenu={workspacePinSectionMenu}
        onCopySessionUrl={handleCopySessionUrl}
        onShareSessionWithTeam={handleRequestShareSession}
        onToggleRepoCollapsed={handleToggleRepoCollapsed}
        onEditRepoProject={handleEditRepoProject}
        onViewRepoPullRequests={handleViewRepoPullRequests}
        onArchiveRepoChats={handleArchiveProjectChats}
        onMarkSectionRead={handleMarkRead}
        onOpenPullRequest={handleOpenTaskPullRequest}
        onNavigateToNewSession={handleNavigateToNewSession}
        getSessionHref={getSessionHref}
      />
    ) : null;
  };
  // The pinned area takes the filter whenever it renders, including when it only
  // holds empty pin sections.
  const firstSectionFilterAction =
    pinnedItems.length === 0 && pinSections.length === 0 ? sidebarFilterMenu : null;
  const localProjectsTopContent =
    localProjectSections.length === 0 ? null : (
      // Sections carry their own bottom margin: 12px expanded (wider than the
      // 10px between repo groups and the 2-4px between a section header and its
      // content, so headers bind to the list below them), 4px collapsed so a
      // stack of folded sections reads as one compact block.
      <div>
        {localProjectSections.map((section, sectionIndex) => {
          const sectionCollapsed =
            localProjectsSectionCollapseState[section.sectionKey] ?? section.defaultCollapsed;
          const sectionProjectKeys = section.machineId
            ? section.projects.map((project) => `${section.machineId}:${project.id}`)
            : [];
          const canReorderProjects = !isMobile && sectionProjectKeys.length > 1;
          const headerFilter = sectionIndex === 0 ? firstSectionFilterAction : null;
          const machineGroups = section.machineId
            ? projectGroupPlacement.byMachine.get(section.machineId)
            : undefined;
          const projectSessions = () =>
            sectionProjectKeys.flatMap(
              (key) => effectiveWorkspaceLocalProjectSessionsByKey.get(key) ?? []
            );
          const machineRepoRows = section.machineId
            ? (repoSessionPlacement.byMachine.get(section.machineId) ?? [])
            : [];
          const machineRepoCount = section.machineId
            ? (reposByMachine.get(section.machineId)?.length ?? 0)
            : 0;
          const machineProjectCount =
            section.projects.length + (machineGroups?.states.length ?? 0) + machineRepoCount;
          const machineMeta = section.machineId ? machineMetaMap.get(section.machineId) : undefined;
          // A folded machine says whether anything in its projects needs the
          // user; the mark sits where a row's would, and its tooltip / menu
          // say how many. Its multi-repository projects fold with it, so they count too.
          const sectionActivity =
            sectionCollapsed && section.machineId
              ? mergeSidebarGroupActivities(
                  summarizeLocalSessionsActivity(
                    projectSessions(),
                    childSessionsByParent,
                    liveSessionStatuses,
                    sendStates
                  ),
                  summarizeSidebarGroupActivity(
                    [...(machineGroups?.sessions ?? []), ...machineRepoRows],
                    sendStates,
                    (row) => row.sessionId
                  )
                )
              : null;
          const sectionMachineInfo: SidebarMachineInfo | null =
            section.machineId && machineMeta
              ? {
                  machineId: section.machineId,
                  needsSharingReview: sessionAccessViews?.get(section.machineId)?.needsResign,
                  onReviewSharing: sessionAccessViews?.get(section.machineId)?.canManage
                    ? () => openSettings('machines', { machineId: section.machineId! })
                    : undefined,
                  name: machineMeta.name,
                  owner: machineMeta.ownerUserId
                    ? (membersByUserId.get(machineMeta.ownerUserId) ?? null)
                    : null,
                  isOwn:
                    section.kind === 'local' ||
                    (Boolean(userId) && machineMeta.ownerUserId === userId),
                  isCurrent: section.kind === 'local',
                  os: machineMeta.os,
                  projectCount: machineProjectCount,
                  activity: sectionActivity,
                }
              : null;
          const getSectionUnreadIds = () => [
            ...projectSessions().flatMap(({ id }) =>
              sidebarItemById.get(id)?.hasUnreadMessages ? [id] : []
            ),
            ...unreadSessionRowIds(machineGroups?.sessions ?? []),
            ...unreadSessionRowIds(machineRepoRows),
          ];
          const dividerRight =
            section.canImport && isElectron ? (
              <Button
                type="button"
                variant="ghost"
                size="mini"
                icon
                aria-label={importProjectLabel}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleImportLocalProject();
                }}
              >
                <FolderPlus {...stylex.props(appStyles.glyph16)} strokeWidth={1.5} />
              </Button>
            ) : undefined;
          const headerAction =
            dividerRight || headerFilter ? (
              <div {...stylex.props(appStyles.headerActions)}>
                {dividerRight}
                {headerFilter}
              </div>
            ) : undefined;
          const sectionHeader = (
            <SidebarSectionHeader
              label={
                <span {...stylex.props(appStyles.sectionLabel)}>
                  <span {...stylex.props(appStyles.clipped)}>{section.sectionLabel}</span>
                  {section.machineId && section.kind === 'remote' ? (
                    <SidebarMachineOfflinePill machineId={section.machineId} />
                  ) : null}
                  {/* Only an encrypted workspace's outage window has an entry, so this
                      renders nothing for ordinary workspaces. */}
                  {section.kind === 'local' ? (
                    <E2eeMachineWindowPill workspaceId={scopedWorkspaceId} />
                  ) : null}
                </span>
              }
              collapsed={sectionCollapsed}
              activity={sectionActivity}
              menu={
                !isMobile ? (
                  <SidebarSectionMenu
                    onMarkSectionRead={handleMarkRead}
                    getUnreadIds={getSectionUnreadIds}
                    leading={
                      sectionMachineInfo ? (
                        <SidebarMachineMenuContent machine={sectionMachineInfo} />
                      ) : undefined
                    }
                    {...(sectionMachineInfo ? SIDEBAR_MACHINE_MENU_BOUNDS : undefined)}
                  />
                ) : null
              }
              action={headerAction}
              isMobile={isMobile}
              toggleLabel={toggleLabel}
              onToggleCollapsed={() =>
                handleToggleLocalProjectsSection(section.sectionKey, section.defaultCollapsed)
              }
            />
          );

          return (
            <div key={section.sectionKey} className={SIDEBAR_TOP_GROUP_SPACING(sectionCollapsed)}>
              <div
                className={cn(
                  stylex.props(appStyles.projectListSpacing).className,
                  SIDEBAR_STICKY_SECTION_HEADER_CLASS
                )}
              >
                {/* No icon: a machine group reads like Repositories and
                    Chats. "Offline" marks the exception, and the section menu
                    (or right-clicking the header) holds the machine summary and
                    settings link. */}
                {!isMobile && sectionMachineInfo ? (
                  <ContextMenu.Root>
                    <ContextMenu.Trigger>{sectionHeader}</ContextMenu.Trigger>
                    <ContextMenu.Content {...SIDEBAR_MACHINE_MENU_BOUNDS}>
                      <SidebarMachineMenuContent machine={sectionMachineInfo} contextMenu />
                      <SidebarSectionReadItem
                        onMarkSectionRead={handleMarkRead}
                        getUnreadIds={getSectionUnreadIds}
                        contextMenu
                      />
                    </ContextMenu.Content>
                  </ContextMenu.Root>
                ) : (
                  sectionHeader
                )}
              </div>

              {sectionCollapsed ? null : (
                <>
                  <DndContext
                    sensors={localProjectSensors}
                    collisionDetection={closestCenter}
                    onDragEnd={(event) => handleMoveLocalProject(sectionProjectKeys, event)}
                  >
                    <SortableContext
                      items={sectionProjectKeys}
                      strategy={verticalListSortingStrategy}
                    >
                      <div>
                        {section.projects.map((project) => {
                          const machineId = section.machineId;
                          if (!machineId) return null;
                          const projectKey = `${machineId}:${project.id}`;
                          const collapsed = localProjectCollapseState[projectKey] ?? false;
                          const sessionGroupKey = getLocalProjectSessionGroupKey(
                            machineId,
                            project.id
                          );
                          const sessionsForProject =
                            effectiveWorkspaceLocalProjectSessionsByKey.get(projectKey) ?? [];
                          const isSelected = projectKey === selectedLocalProjectKey;
                          const rootPath =
                            typeof project.rootPath === 'string' ? project.rootPath.trim() : '';
                          const formattedPath = rootPath ? rootPath : null;

                          return (
                            <SortableLocalProjectItem
                              key={project.id}
                              sortableId={projectKey}
                              canReorder={canReorderProjects}
                              machineId={machineId}
                              machineName={section.machineDisplayName}
                              project={project}
                              canRemoveProject={section.canRemoveProject}
                              removalState={
                                pendingLocalProjectRemovals.has(projectKey)
                                  ? onlineMachineIds.has(machineId)
                                    ? 'removing'
                                    : 'waiting_for_device'
                                  : null
                              }
                              collapsed={collapsed}
                              revealedRows={revealedRowsByGroup[sessionGroupKey] ?? 0}
                              remoteHasMore={
                                canonicalProjection?.localProjectHasMoreByKey[projectKey] === true
                              }
                              isSelected={isSelected}
                              sessionsForProject={sessionsForProject}
                              childSessionsByParent={childSessionsByParent}
                              liveSessionStatuses={liveSessionStatuses}
                              resolveSessionAuthor={resolveSessionAuthor}
                              formattedPath={formattedPath}
                              defaultSessionTitle={defaultSessionTitle}
                              selectedSessionId={selectedSessionId}
                              removeProjectLabel={removeProjectLabel}
                              newChatLabel={newChatLabel}
                              archiveTooltipLabel={archiveTooltipLabel}
                              archiveActionLabel={archiveActionLabel}
                              archiveConfirmLabel={archiveConfirmLabel}
                              isMobile={isMobile}
                              toggleLabel={toggleLabel}
                              onNavigateProject={handleNavigateToProject}
                              // New Chat selects a target; it must not fork or clear
                              // the workspace-owned Chat Landing draft.
                              onNewChatInProject={handleNavigateToProject}
                              onOpenProjectSettings={handleOpenProjectSettings}
                              onEditProject={handleEditLocalProject}
                              onRevealProject={
                                isElectron && machineId === localMachineId
                                  ? handleRevealProject
                                  : undefined
                              }
                              onArchiveProjectChats={handleArchiveProjectChats}
                              onMarkSectionRead={handleMarkRead}
                              onNavigateSession={handleNavigateToSession}
                              onArchive={handleArchiveSession}
                              onSnooze={statusViewWritable ? handleSnoozeSession : undefined}
                              onSettle={statusViewWritable ? handleSettleSession : undefined}
                              onMarkSessionUnread={handleMarkSessionUnread}
                              onRenameSession={handleRenameSession}
                              onSetSessionParentConversation={handleSetSessionParentConversation}
                              onToggleSessionPinned={handleTogglePinSession}
                              pinSectionMenu={workspacePinSectionMenu}
                              followingSessionIds={followingSessionIds}
                              onCopySessionUrl={handleCopySessionUrl}
                              onShareSessionWithTeam={handleRequestShareSession}
                              sessionSharingById={sidebarRowSharingById}
                              collapsedOpenedBySessionIds={collapsedOpenedBySessionIds}
                              onToggleOpenedBySessions={handleToggleOpenedBySessions}
                              resolveOpenerRowId={resolveOpenerRowId}
                              parentLookup={parentLookup}
                              resolveMachineName={resolveMachineName}
                              onToggleCollapsed={toggleLocalProjectCollapsed}
                              onShowMore={handleShowMoreLocalProjectRows}
                              onShowLess={handleShowLessLocalProjectRows}
                              onRequestRemoval={handleRequestRemovalCallback}
                            />
                          );
                        })}
                      </div>
                    </SortableContext>
                  </DndContext>
                  {renderProjectGroupList(machineGroups)}
                  {renderMachineRepoList(section.machineId)}
                </>
              )}
            </div>
          );
        })}
      </div>
    );

  // Append-only sync: register newly discovered repos into `repoOrder`, but
  // never remove. Removing on transient disappearance (scope/visibility/sync
  // races) would corrupt persisted positions and could ping-pong adjacent
  // repos every time they flicker in and out.
  const repoOrderRef = useRef(repoOrder);
  repoOrderRef.current = repoOrder;
  useEffect(() => {
    if (sessionsListLoading) return;
    if (repoFullNames.length === 0) return;
    const prevOrder = repoOrderRef.current;
    const knownLower = new Set(prevOrder.map((entry) => entry.trim().toLowerCase()));
    const newRepos: string[] = [];
    for (const repoFullName of repoFullNames) {
      const lower = repoFullName.toLowerCase();
      if (!knownLower.has(lower)) {
        knownLower.add(lower);
        newRepos.push(repoFullName);
      }
    }
    if (newRepos.length === 0) return;
    setRepoOrder([...prevOrder, ...newRepos]);
  }, [repoFullNames, sessionsListLoading, setRepoOrder]);

  const [chatsCollapsed, setChatsCollapsed] = useAtom(chatsCollapsedAtom);
  const handleToggleChatsCollapsed = useCallback(() => {
    setChatsCollapsed((prev) => !prev);
  }, [setChatsCollapsed]);
  const [pinnedSectionCollapsed, setPinnedSectionCollapsed] = useAtom(pinnedSectionCollapsedAtom);
  const handleTogglePinnedSection = useCallback(() => {
    setPinnedSectionCollapsed((prev) => !prev);
  }, [setPinnedSectionCollapsed]);
  const [githubWorktreesSectionCollapsed, setGithubWorktreesSectionCollapsed] = useAtom(
    githubWorktreesSectionCollapsedAtom
  );
  const handleToggleGithubWorktreesSection = useCallback(() => {
    setGithubWorktreesSectionCollapsed((prev) => !prev);
  }, [setGithubWorktreesSectionCollapsed]);
  const paidPlanTiers = useCloudQuery(cloudOperations.billing.getMyPaidWorkspacePlanTiers, {});
  const planTierByWorkspaceId = useMemo(
    () => new Map((paidPlanTiers ?? []).map((entry) => [entry.workspaceId, entry.planTier])),
    [paidPlanTiers]
  );
  const resolvedWorkspaceId = expectedWorkspaceId ?? workspaceId ?? '';
  const memberCount =
    (resolvedWorkspaceId === activeOrganization?.id
      ? activeOrganization.members?.length
      : undefined) ??
    (sharingMembers.length || null);
  const listedWorkspaces = useMemo<LoroSidebarWorkspace[]>(() => {
    return workspaceNavigation.workspaces
      .filter((org) => Boolean(org))
      .map((org) => ({
        id: org.id,
        slug: org.slug,
        name: org.name,
        logo: resolveWorkspaceIdentityLogo(org.logo, multiWorkspaceAvailable),
        planTier: planTierByWorkspaceId.get(org.id) ?? null,
        memberCount: org.id === resolvedWorkspaceId ? memberCount : null,
        encrypted: isListedEncryptedWorkspace(org),
      }));
  }, [
    memberCount,
    resolvedWorkspaceId,
    multiWorkspaceAvailable,
    workspaceNavigation.workspaces,
    planTierByWorkspaceId,
  ]);
  const localWorkspaceMenu = useLocalWorkspaceMenu({
    currentWorkspaceId: resolvedWorkspaceId || null,
    cloudWorkspaces: multiWorkspaceAvailable ? listedWorkspaces : null,
  });
  const workspaces = localWorkspaceMenu.enabled ? localWorkspaceMenu.workspaces : listedWorkspaces;

  const handleHomeClicked = useCallback(() => {
    if (!workspaceSlug) return;
    closeMobileDrawer();
    void router.navigate({ to: '/$workspaceName/chat', params: { workspaceName: workspaceSlug } });
  }, [closeMobileDrawer, router, workspaceSlug]);

  const openAnnualReview = useSetAtom(openAnnualReviewAtom);
  const handleAnnualReviewClicked = useCallback(
    (from: Element | undefined) => {
      openAnnualReview(from);
      closeMobileDrawer();
    },
    [closeMobileDrawer, openAnnualReview]
  );

  const handleArchiveClicked = useCallback(() => {
    if (!workspaceSlug) return;
    closeMobileDrawer();
    if (activeNav === 'archive') {
      if (typeof window !== 'undefined' && window.history.length > 1) {
        window.history.back();
        return;
      }
      void router.navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
      });
      return;
    }
    void router.navigate({
      to: '/$workspaceName/archive',
      params: { workspaceName: workspaceSlug },
    });
  }, [activeNav, closeMobileDrawer, router, workspaceSlug]);

  const handleDocsClicked = useCallback(() => {
    closeMobileDrawer();
    if (typeof window === 'undefined') return;

    // Always build an absolute URL so Electron's shell.openExternal (and
    // Capacitor's Browser plugin) receive a usable href. A relative path like
    // "/docs" resolves to the renderer's own origin (file:// or localhost in
    // dev), so `window.open` would be silently denied by Electron's window
    // open handler without ever reaching the docs site.
    const targetUrl = getSiteLocalizedUrl('/docs', language, getDocsLinkOrigin());
    void openExternalUrl(targetUrl);
  }, [closeMobileDrawer, language]);

  const handleGithubClicked = useCallback(() => {
    closeMobileDrawer();
    void openExternalUrl('https://github.com/LodyAI/Lody');
  }, [closeMobileDrawer]);

  const setJoinCommunityDialogOpen = useSetAtom(joinCommunityDialogOpenAtom);
  const handleJoinCommunityClicked = useCallback(() => {
    closeMobileDrawer();
    setJoinCommunityDialogOpen(true);
  }, [closeMobileDrawer, setJoinCommunityDialogOpen]);

  const handleFeedbackClicked = useCallback(() => {
    closeMobileDrawer();
    void openExternalUrl('https://github.com/LodyAI/Lody/issues');
  }, [closeMobileDrawer]);

  const setBugReportDialogOpen = useSetAtom(bugReportDialogOpenAtom);
  const handleBugReportClicked = useCallback(() => {
    closeMobileDrawer();
    setBugReportDialogOpen(true);
  }, [closeMobileDrawer, setBugReportDialogOpen]);

  const { open: openOtherKindOfWorkspace } = localWorkspaceMenu;
  const { select: selectWorkspace } = workspaceNavigation;
  const handleWorkspaceSelected = useCallback(
    (id: string) => {
      if (openOtherKindOfWorkspace(id)) closeMobileDrawer();
      else selectWorkspace(id);
    },
    [closeMobileDrawer, openOtherKindOfWorkspace, selectWorkspace]
  );

  const labels: Partial<LoroSidebarLabels> = useMemo(() => {
    return {
      schedules: t('schedules.title', 'Schedules'),
      home: t('sidebar.home', 'Home'),
      docs: t('sidebar.docs', 'Docs'),
      joinCommunity: t('sidebar.joinCommunity', 'Join community'),
      feedback: t('sidebar.feedback', 'Feedback'),
      bugReport: t('sidebar.bugReport', 'Report bug'),
      myChats: t('sessions.sidebar.my', 'My Tasks'),
      teamChats: t('sessions.sidebar.team', 'All Tasks'),
      onlyChats: t('sessions.sidebar.noRepo', 'No Repo'),
      switchWorkspace: t('organization.workspaces', 'Switch workspace'),
      createWorkspace: t('organization.createWorkspace', 'Create workspace'),
      inviteMembers: t('organization.inviteMembers', 'Invite members'),
      connectGithubRepo: t('sidebar.connectGithubRepo', 'Connect GitHub repo'),
      planPlus: t('billing.plan.plus', 'Plus'),
      planEnterprise: t('billing.plan.enterprise', 'Enterprise'),
      planFree: t('billing.plan.free', 'Free'),
      pinned: t('sidebar.pinned', 'Pinned'),
      connectionLoading: t('chat.mobileHome.connectionBanner.loading', 'Connecting…'),
      connectionReconnecting: t('chat.mobileHome.connectionBanner.reconnecting', 'Reconnecting…'),
      connectionOffline: t('chat.mobileHome.connectionBanner.offline', 'Offline'),
      workspaceSyncing: t('sidebar.workspace.syncing', 'Syncing workspace…'),
      filter: filterLabels,
      updated: {
        heading: t('sidebar.updated.heading', 'Chats'),
        emptyTitle: t('sidebar.updated.empty.title', 'Nothing yet'),
        emptyDescription: t(
          'sidebar.updated.empty.description',
          'Start a chat or open a worktree to see it here.'
        ),
      },
    };
  }, [t, filterLabels]);

  const githubWorktreesLabel = useMemo(() => t('sidebar.repositories', 'Repositories'), [t]);
  const githubWorktreesSessions = useMemo(
    () => [...repoSessionPlacement.rest, ...projectGroupPlacement.anywhere.sessions],
    [repoSessionPlacement, projectGroupPlacement.anywhere.sessions]
  );
  const githubWorktreesCollapsedActivity = useMemo(
    () =>
      githubWorktreesSectionCollapsed
        ? summarizeSidebarGroupActivity(githubWorktreesSessions, sendStates, (row) => row.sessionId)
        : null,
    [githubWorktreesSectionCollapsed, sendStates, githubWorktreesSessions]
  );
  // The repo list renders this header itself, so it pins while the repos scroll.
  // Memoized: it rides in `sidebarSessionListProps`, whose identity keeps the list memoized.
  const githubWorktreesHeaderAction =
    localProjectSections.length === 0 ? (firstSectionFilterAction ?? undefined) : undefined;
  const githubWorktreesHeader = useMemo(
    () =>
      showGithubWorktrees ? (
        <SidebarSectionHeader
          label={githubWorktreesLabel}
          collapsed={githubWorktreesSectionCollapsed}
          activity={githubWorktreesCollapsedActivity}
          isMobile={isMobile}
          toggleLabel={toggleLabel}
          onToggleCollapsed={handleToggleGithubWorktreesSection}
          menu={
            !isMobile ? (
              <SidebarSectionMenu
                onMarkSectionRead={handleMarkRead}
                getUnreadIds={() => unreadSessionRowIds(githubWorktreesSessions)}
              />
            ) : null
          }
          action={githubWorktreesHeaderAction}
        />
      ) : null,
    [
      githubWorktreesCollapsedActivity,
      githubWorktreesHeaderAction,
      githubWorktreesLabel,
      githubWorktreesSessions,
      handleMarkRead,
      githubWorktreesSectionCollapsed,
      handleToggleGithubWorktreesSection,
      isMobile,
      showGithubWorktrees,
      toggleLabel,
    ]
  );

  // Chats renders after the Repositories list so it reads as the last
  // section in Workspace mode.
  const sidebarChatsContent = showChats ? (
    <SessionList
      className={
        stylex.props(chatsCollapsed ? appStyles.groupCollapsedSpacing : appStyles.chatsOpenSpacing)
          .className
      }
      sessions={effectiveWorkspaceChatSessions}
      repos={[]}
      isLoading={navTransport ? navigationView.isLoading : sessionsListLoading}
      chatsCollapsed={chatsCollapsed}
      onMarkSectionRead={handleMarkRead}
      headerAction={
        localProjectSections.length === 0 && !showGithubWorktrees
          ? (firstSectionFilterAction ?? undefined)
          : undefined
      }
      selectedSessionId={selectedSessionId}
      activeGroupKey={activeNewSessionGroup}
      onSelectSession={handleNavigateToSession}
      onNavigateSessionTab={handleNavigateToSession}
      onArchiveSession={handleArchiveSession}
      onSnoozeSession={statusViewWritable ? handleSnoozeSession : undefined}
      onSettleSession={statusViewWritable ? handleSettleSession : undefined}
      onMarkSessionUnread={handleMarkSessionUnread}
      onRenameSession={handleRenameSession}
      onSetSessionParentConversation={handleSetSessionParentConversation}
      onTogglePinSession={handleTogglePinSession}
      pinSectionMenu={workspacePinSectionMenu}
      onCopySessionUrl={handleCopySessionUrl}
      onShareSessionWithTeam={handleRequestShareSession}
      onToggleChatsCollapsed={handleToggleChatsCollapsed}
      getSessionHref={getSessionHref}
    />
  ) : null;

  const handleMoveRepo = useCallback(
    (move: SessionListRepoMove) => {
      // Drag reorders only currently-visible repos. Preserve repos that exist
      // in the persisted order but aren't visible right now (e.g. no active
      // session) by keeping them after the visible ones so their positions
      // aren't lost when they reappear.
      const visibleOrder = move.nextRepos.map((r) => r.repoFullName);
      const visibleSet = new Set(visibleOrder);
      const hiddenRepos = repoOrderRef.current.filter((r) => !visibleSet.has(r));
      setRepoOrder([...visibleOrder, ...hiddenRepos]);
    },
    [setRepoOrder]
  );

  const sidebarSessionListProps = useMemo(
    () => ({
      sessions: githubWorktreesSectionCollapsed
        ? []
        : renderedCanonicalProjection
          ? renderedCanonicalProjection.workspaceRepoSessions
          : githubWorktreesSessions,
      repos: githubWorktreesSectionCollapsed
        ? []
        : canonicalProjection
          ? canonicalProjection.workspaceRepos
          : repositoriesSectionRepos,
      projectGroups: githubWorktreesSectionCollapsed
        ? []
        : canonicalProjection
          ? canonicalProjection.workspaceProjectGroups
          : projectGroupPlacement.anywhere.states,
      onToggleProjectGroupCollapsed: handleToggleProjectGroupCollapsed,
      onNewInProjectGroup: handleNewInProjectGroup,
      onOpenProjectGroupSettings: handleOpenProjectGroupSettings,
      onDeleteProjectGroup: handleDeleteProjectGroup,
      onArchiveProjectGroupChats: handleArchiveProjectChats,
      onMoveProjectGroup: isMobile ? undefined : handleMoveProjectGroup,
      onEditRepoProject: handleEditRepoProject,
      onViewRepoPullRequests: handleViewRepoPullRequests,
      onArchiveRepoChats: handleArchiveProjectChats,
      isLoading: githubWorktreesSectionCollapsed
        ? false
        : navTransport
          ? navigationView.isLoading
          : sessionsListLoading,
      selectedSessionId: selectedSessionId,
      activeGroupKey: activeNewSessionGroup,
      onSelectSession: handleNavigateToSession,
      onNavigateSessionTab: handleNavigateToSession,
      onArchiveSession: handleArchiveSession,
      onSnoozeSession: statusViewWritable ? handleSnoozeSession : undefined,
      onSettleSession: statusViewWritable ? handleSettleSession : undefined,
      onMarkSessionUnread: handleMarkSessionUnread,
      onRenameSession: handleRenameSession,
      onSetSessionParentConversation: handleSetSessionParentConversation,
      onTogglePinSession: handleTogglePinSession,
      pinSectionMenu: workspacePinSectionMenu,
      onCopySessionUrl: handleCopySessionUrl,
      onShareSessionWithTeam: handleRequestShareSession,
      onToggleRepoCollapsed: handleToggleRepoCollapsed,
      onMoveRepo: handleMoveRepo,
      onOpenPullRequest: handleOpenTaskPullRequest,
      onNavigateToNewSession: handleNavigateToNewSession,
      getSessionHref,
      sectionHeader: githubWorktreesHeader,
    }),
    [
      activeNewSessionGroup,
      getSessionHref,
      githubWorktreesHeader,
      githubWorktreesSectionCollapsed,
      handleArchiveSession,
      statusViewWritable,
      handleSnoozeSession,
      handleSettleSession,
      handleMarkSessionUnread,
      handleCopySessionUrl,
      handleRenameSession,
      handleSetSessionParentConversation,
      handleRequestShareSession,
      handleTogglePinSession,
      workspacePinSectionMenu,
      handleMoveRepo,
      handleNavigateToNewSession,
      handleOpenTaskPullRequest,
      handleNavigateToSession,
      handleToggleRepoCollapsed,
      handleArchiveProjectChats,
      handleEditRepoProject,
      handleViewRepoPullRequests,
      handleMoveProjectGroup,
      handleNewInProjectGroup,
      handleOpenProjectGroupSettings,
      handleDeleteProjectGroup,
      handleToggleProjectGroupCollapsed,
      canonicalProjection,
      navTransport,
      navigationView.isLoading,
      isMobile,
      projectGroupPlacement.anywhere.states,
      githubWorktreesSessions,
      repositoriesSectionRepos,
      selectedSessionId,
      sessionsListLoading,
    ]
  );

  const updatedSelectedItemId = selectedSessionId ?? null;
  const handleSelectUpdatedItem = handleNavigateToSession;

  const [updatedBucketCollapseState, setUpdatedBucketCollapseState] = useAtom(
    sidebarUpdatedBucketCollapseStateAtom
  );
  const handleToggleUpdatedBucket = useCallback(
    (key: SidebarUpdatedBucketKey) => {
      setUpdatedBucketCollapseState((prev) => ({
        ...prev,
        [key]: !isSidebarBucketCollapsed(key, prev),
      }));
    },
    [setUpdatedBucketCollapseState]
  );

  const handleMoveSessionToFocus = useCallback(
    (sessionId: string) => {
      void moveToFocusWithConfirmation(sessionId as SessionId).catch((error) => {
        toast.error(error instanceof Error ? error.message : String(error));
      });
    },
    [moveToFocusWithConfirmation]
  );

  const handleDropFocusItem = useCallback(
    (sessionId: string, toIndex: number) => {
      const beforeId = focusDropBeforeId(effectiveStatusLayoutRef.current, sessionId, toIndex);
      const itemMeta = store.get(sessionMetaCacheAtom)[getSessionRoomId(sessionId as SessionId)];
      const backend =
        itemMeta?.historyBackend ??
        canonicalProjectionRef.current?.navRowById.get(sessionId)?.historyBackend;
      const isRoostItem = backend === 'roost';
      void runSidebarPinActionWithFallback({
        useCanonical: Boolean(navTransport) && isRoostItem,
        runCanonical: () =>
          navigationViewRef.current.moveSession(sessionId, { area: 'focus' }, beforeId),
        runFallback: () =>
          runSidebarStatusViewCommand({
            type: 'move',
            sessionId,
            to: { area: 'focus' },
            beforeId,
          }),
      }).catch(reportStatusViewError);
    },
    [
      canonicalProjectionRef,
      navTransport,
      navigationViewRef,
      reportStatusViewError,
      runSidebarStatusViewCommand,
      store,
    ]
  );
  const [updatedBucketRevealedRows, setUpdatedBucketRevealedRows] = useAtom(
    sidebarUpdatedBucketRevealedRowsAtom
  );
  const handleShowMoreUpdatedRows = useCallback(
    (key: SidebarUpdatedBucketKey) => {
      const projection = canonicalProjectionRef.current;
      if (projection) {
        const groupKey = projection.groupKeyByBucket[key];
        if (groupKey) {
          void navigationViewRef.current.loadMoreRoots(groupKey);
        }
        return;
      }
      setUpdatedBucketRevealedRows((prev) => ({
        ...prev,
        [key]: (prev[key] ?? 0) + UPDATED_BUCKET_PREVIEW_MAX,
      }));
    },
    [canonicalProjectionRef, navigationViewRef, setUpdatedBucketRevealedRows]
  );
  const handleShowLessUpdatedRows = useCallback(
    (key: SidebarUpdatedBucketKey) => {
      setUpdatedBucketRevealedRows((prev) => ({ ...prev, [key]: 0 }));
    },
    [setUpdatedBucketRevealedRows]
  );
  const handleOpenUpdatedItemPullRequest = handleOpenTaskPullRequest;

  const handleCreateWorkspaceClicked = useCallback(() => {
    closeMobileDrawer();
    void router.navigate({ to: '/workspace/create', search: { allowExisting: true } });
  }, [closeMobileDrawer, router]);

  const handleSettingsClicked = useCallback(() => {
    if (!workspaceSlug) return;
    closeMobileDrawer();
    openSettings();
  }, [closeMobileDrawer, openSettings, workspaceSlug]);

  const handleInviteClicked = useCallback(() => {
    if (!workspaceSlug) return;
    closeMobileDrawer();
    openSettings(
      'people',
      showsRail ? { action: { kind: 'invite-member', tab: 'people' } } : undefined
    );
  }, [closeMobileDrawer, openSettings, showsRail, workspaceSlug]);

  const handleLinkRepoClicked = useCallback(() => {
    if (!workspaceSlug) return;
    closeMobileDrawer();
    openSettings('github');
  }, [closeMobileDrawer, openSettings, workspaceSlug]);

  // --- Keyboard navigation integration ---
  const keyboardNavLocalSections = useMemo<SidebarNavigationLocalSection[]>(() => {
    const result: SidebarNavigationLocalSection[] = [];
    for (const section of localProjectSections) {
      const machineId = section.machineId;
      if (!machineId) continue;
      const projects: SidebarNavigationLocalSection['projects'] = [];
      for (const project of section.projects) {
        const projectKey = `${machineId}:${project.id}`;
        const collapsed = localProjectCollapseState[projectKey] ?? false;
        const sessionsForProject =
          effectiveWorkspaceLocalProjectSessionsByKey.get(projectKey) ?? [];
        projects.push({
          machineId,
          localProjectId: project.id,
          collapsed,
          revealedRows:
            revealedRowsByGroup[getLocalProjectSessionGroupKey(machineId, project.id)] ?? 0,
          // Mirror exactly what LocalProjectItem renders: same nesting target and
          // the same group ranking, or arrow keys drift from the visible order.
          sessions: sessionsForProject.map((s) => ({
            id: s.id,
            openedByRowSessionId: resolveSidebarLogicalParentRowId(s, parentLookup),
            rootRankMs: getEffectiveLatestMessageAt(s, childSessionsByParent, statusClockMs),
          })),
        });
      }
      const groups = projectGroupPlacement.byMachine.get(machineId);
      result.push({
        collapsed:
          localProjectsSectionCollapseState[section.sectionKey] ?? section.defaultCollapsed,
        projects,
        projectGroups: groups?.states,
        projectGroupSessions: groups?.sessions,
        repos: reposByMachine.get(machineId) ?? EMPTY_REPO_STATES,
        repoSessions: repoSessionPlacement.byMachine.get(machineId),
      });
    }
    return result;
  }, [
    childSessionsByParent,
    localProjectSections,
    localProjectCollapseState,
    localProjectsSectionCollapseState,
    projectGroupPlacement,
    parentLookup,
    reposByMachine,
    repoSessionPlacement,
    revealedRowsByGroup,
    statusClockMs,
    effectiveWorkspaceLocalProjectSessionsByKey,
  ]);

  const activeNavRef = useRef(activeNav);
  activeNavRef.current = activeNav;
  const activeNewSessionGroupRef = useRef(activeNewSessionGroup);
  activeNewSessionGroupRef.current = activeNewSessionGroup;
  // Workspace groups first: a Session that joined its opener's group is found
  // where it renders, not where its own work context would place it.
  const navigationTasks = useMemo(
    () => [...workspaceChatSessions, ...workspaceRepoSessions, ...projectGroupSessions, ...tasks],
    [projectGroupSessions, tasks, workspaceChatSessions, workspaceRepoSessions]
  );
  const tasksRef = useRef(navigationTasks);
  tasksRef.current = navigationTasks;
  const pinnedItemsRef = useRef(pinnedItems);
  pinnedItemsRef.current = pinnedItems;
  const localSectionsRef = useRef(keyboardNavLocalSections);
  localSectionsRef.current = keyboardNavLocalSections;

  const keyboardNavCallbacks = useMemo<import('@/atoms/focus-layer').SidebarNavCallbacks>(
    () => ({
      onNavigateToSession: handleNavigateToSession,
      onNavigateToNewSession: handleNavigateToNewSession,
      onToggleRepoCollapsed: handleToggleRepoCollapsed,
      onToggleChatsCollapsed: handleToggleChatsCollapsed,
      onToggleLocalProjectCollapsed: (machineId: string, localProjectId: string) =>
        toggleLocalProjectCollapsed(machineId as MachineId, localProjectId as LocalProjectId),
      getSelectedSessionId: () => selectedSessionIdRef.current,
      getSessionGroupKey: (sessionId: string) => {
        if (pinnedItemsRef.current.some((item) => item.id === sessionId)) {
          return '__pinned__';
        }
        // Check local project sessions
        for (const section of localSectionsRef.current) {
          for (const project of section.projects) {
            for (const session of project.sessions) {
              if (session.id === sessionId) {
                return getLocalProjectSessionGroupKey(project.machineId, project.localProjectId);
              }
            }
          }
        }
        // Check cloud tasks
        const task = tasksRef.current.find((taskItem) => taskItem.sessionId === sessionId);
        if (task) {
          if (task.projectGroup) return getProjectGroupSessionGroupKey(task.projectGroup.id);
          const repo = task.repoFullName?.trim();
          return repo || ONLY_CHATS_KEY;
        }
        return null;
      },
      isChatLanding: () => {
        // A "chat landing" is any /chat route without an active session (i.e. the composer
        // is shown but there's no session to browse). activeNav === 'home' only covers
        // /chat without query params; activeNewSessionGroup covers /chat?context=... routes.
        return activeNavRef.current === 'home' || activeNewSessionGroupRef.current !== null;
      },
    }),
    [
      handleNavigateToSession,
      handleNavigateToNewSession,
      handleToggleRepoCollapsed,
      handleToggleChatsCollapsed,
      toggleLocalProjectCollapsed,
    ]
  );

  const initializedNavGroupKeysRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    initializedNavGroupKeysRef.current.clear();
  }, [scopedWorkspaceId, navigationGroupBy]);
  useEffect(() => {
    if (!navTransport || !navigationView.groups) return;
    for (const group of navigationView.groups.items) {
      if (group.kind === 'pinned') {
        navigationView.setGroupExpanded(
          group.key,
          !pinnedSectionCollapsed && pinSectionsHidden[pinSectionKey(null)] !== true
        );
      } else if (group.kind === 'pinSection' && group.pinSectionId) {
        navigationView.setGroupExpanded(
          group.key,
          pinSectionsCollapsed[group.pinSectionId] !== true &&
            pinSectionsHidden[pinSectionKey(group.pinSectionId)] !== true
        );
      } else if (group.kind === 'focus') {
        navigationView.setGroupExpanded(
          group.key,
          !isSidebarBucketCollapsed('focus', updatedBucketCollapseState)
        );
      } else if (group.kind === 'later') {
        navigationView.setGroupExpanded(
          group.key,
          !isSidebarBucketCollapsed('later', updatedBucketCollapseState)
        );
      } else if (group.kind === 'settled') {
        navigationView.setGroupExpanded(
          group.key,
          !isSidebarBucketCollapsed('settled', updatedBucketCollapseState)
        );
      } else if (group.kind === 'recent') {
        navigationView.setGroupExpanded(
          group.key,
          !isSidebarBucketCollapsed('all', updatedBucketCollapseState)
        );
      } else if (group.kind === 'localProject' && group.machineId && group.localProjectId) {
        const projectKey = `${group.machineId}:${group.localProjectId}`;
        const machineCollapsed = localProjectsSectionCollapseState[group.machineId] ?? false;
        const projectCollapsed = localProjectCollapseState[projectKey] ?? false;
        navigationView.setGroupExpanded(group.key, !machineCollapsed && !projectCollapsed);
      } else if (group.kind === 'repo' || group.kind === 'projectGroup') {
        navigationView.setGroupExpanded(group.key, !githubWorktreesSectionCollapsed);
      } else if (group.kind === 'chats') {
        navigationView.setGroupExpanded(group.key, !chatsCollapsed);
      } else if (!initializedNavGroupKeysRef.current.has(group.key)) {
        initializedNavGroupKeysRef.current.add(group.key);
        if (group.collapsedByDefault !== true) {
          navigationView.setGroupExpanded(group.key, true);
        }
      }
    }
  }, [
    navTransport,
    navigationView.groups,
    navigationView.setGroupExpanded,
    pinnedSectionCollapsed,
    pinSectionsCollapsed,
    pinSectionsHidden,
    updatedBucketCollapseState,
    localProjectCollapseState,
    localProjectsSectionCollapseState,
    githubWorktreesSectionCollapsed,
    chatsCollapsed,
  ]);

  const locatedNavSessionKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!navTransport || !selectedSessionId || navigationView.layoutRevision === null) return;
    const locateKey = `${scopedWorkspaceId ?? ''}:${navigationView.layoutRevision}:${selectedSessionId}`;
    if (locatedNavSessionKeyRef.current === locateKey) return;
    locatedNavSessionKeyRef.current = locateKey;
    let cancelled = false;
    void navigationView
      .locate(selectedSessionId)
      .then((hit) => {
        if (cancelled || !hit) return;
        navigationView.setGroupExpanded(hit.groupKey, true);
        if (hit.parentId) {
          navigationView.setParentExpanded(hit.parentId, true);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [
    navTransport,
    scopedWorkspaceId,
    selectedSessionId,
    navigationView.layoutRevision,
    navigationView.locate,
    navigationView.setGroupExpanded,
    navigationView.setParentExpanded,
  ]);

  const sidebarNavigationItems = useMemo(
    () =>
      navTransport
        ? buildSidebarNavigationItemsFromNavigation({
            navigation: navigationView,
            organizeMode,
            collapsedBuckets: updatedBucketCollapseState,
            collapsedParents: collapsedOpenedBySessionIds,
            revealedRowsByGroup,
            hiddenPinSections: pinSectionsHidden,
            githubWorktreesCollapsed: githubWorktreesSectionCollapsed,
          })
        : buildSidebarNavigationItems({
            organizeMode,
            revealedRowsByGroup,
            collapsedOpenedBySessions: collapsedOpenedBySessionIds,
            pinnedSections: pinnedSections.map((section) => ({
              id: section.id,
              items: section.items,
              collapsed:
                pinSectionsHidden[pinSectionKey(section.id)] === true ||
                (section.id === null
                  ? pinnedSectionCollapsed
                  : pinSectionsCollapsed[section.id] === true),
              revealedRows: pinnedRevealedRows[pinSectionKey(section.id)] ?? 0,
            })),
            workspace: {
              localSections: keyboardNavLocalSections,
              githubSectionCollapsed: githubWorktreesSectionCollapsed,
              repoSessions: githubWorktreesSessions,
              projectGroups: projectGroupPlacement.anywhere.states,
              repos: repositoriesSectionRepos,
              chatSessions: workspaceChatSessions,
              chatsCollapsed,
            },
            updated: {
              items: updatedItems,
              statusTiers,
              collapsedBuckets: updatedBucketCollapseState,
              revealedRowsByBucket: updatedBucketRevealedRows,
            },
          }),
    [
      navTransport,
      navigationView,
      chatsCollapsed,
      collapsedOpenedBySessionIds,
      githubWorktreesSectionCollapsed,
      githubWorktreesSessions,
      projectGroupPlacement,
      keyboardNavLocalSections,
      organizeMode,
      pinnedSections,
      pinnedSectionCollapsed,
      pinSectionsCollapsed,
      pinSectionsHidden,
      pinnedRevealedRows,
      repositoriesSectionRepos,
      revealedRowsByGroup,
      statusTiers,
      updatedBucketCollapseState,
      updatedBucketRevealedRows,
      updatedItems,
      workspaceChatSessions,
    ]
  );

  const handleSidebarItemFocus = useCallback(
    (item: HTMLElement) => {
      const sessionId = item.dataset.sidebarSessionId?.trim();
      if (sessionId) handleNavigateToSession(sessionId);
    },
    [handleNavigateToSession]
  );
  useListKeyboardNavigation({
    enabled: !isMobile,
    onItemFocus: handleSidebarItemFocus,
    scopeId: WORKSPACE_FOCUS_SCOPES.sidebar,
  });

  // Use cached workspace name for offline-first display, fallback to slug
  const cachedName = workspaceSlug ? getCachedWorkspaceName(workspaceSlug) : null;
  const resolvedWorkspaceName =
    expectedWorkspaceName ??
    cachedName ??
    workspaceSlug ??
    activeOrganization?.name ??
    t('organization.workspace', 'Workspace');
  const handleOpenBillingFromPromo = useCallback(() => {
    closeMobileDrawer();
    openSettings('billing');
  }, [closeMobileDrawer, openSettings]);

  const scopeProps = stylex.props(appStyles.focusScope, xstyle);
  return (
    <FocusScope
      id={WORKSPACE_FOCUS_SCOPES.sidebar}
      {...scopeProps}
      className={cn(scopeProps.className, className)}
    >
      <SidebarVisibilityGate
        disableWhenHidden={pauseSidebarSourcesWhenHidden}
        onHidden={closeFilterOnHide}
      >
        <VisibleSidebarEagerSync sessions={sessions} allActiveSessions={allActiveSessions} />
        <SidebarKeyboardNavReporter
          items={showsRail && shownSection === 'bot' ? NO_NAVIGATION_ITEMS : sidebarNavigationItems}
          callbacks={keyboardNavCallbacks}
        />
      </SidebarVisibilityGate>
      {!isMobile ? <WindowDragStrip /> : null}
      <SidebarIdleSessionsSync idleSessionIds={idleSessionIds} />
      <SidebarWokenSessionsSync wokenSessionIds={wokenSessionIds} />
      <LoroSidebar
        className={cn(
          stylex.props(
            appStyles.shellFill,
            !isMobile && appStyles.desktopFill,
            isElectron && !isElectronFullscreen && appStyles.electronShell
          ).className
        )}
        workspaceName={resolvedWorkspaceName}
        userEmail={localWorkspaceMenu.account ?? user?.email ?? ''}
        workspaces={workspaces}
        currentWorkspaceId={resolvedWorkspaceId}
        scrollStateKey={workspaceSlug}
        workspaceSwitcherEnabled={multiWorkspaceAvailable || localWorkspaceMenu.enabled}
        workspaceMenuItems={localWorkspaceMenu.menuItems}
        workspaceCloudActionsEnabled={multiWorkspaceAvailable}
        connectionUiState={connectionUiState}
        offlineDetail={<E2eeOfflineSummary workspaceId={resolvedWorkspaceId} />}
        workspaceSyncing={
          navTransport
            ? Boolean(workspaceSlug) && (!workspaceDataReady || navigationView.isLoading)
            : sessionsListLoading
        }
        isElectron={isElectron}
        // Traffic lights auto-hide in native fullscreen — drop the reserved
        // header inset so the sidebar's first row aligns with the top bar.
        isElectronMacOS={isElectronMacOS && !isElectronFullscreen}
        activeNav={
          activeNav === 'bot' ||
          (selectedBotId !== null &&
            primaryBot !== null &&
            (selectedBotId === primaryBot.id || selectedBotId === primaryBot.activeSessionId))
            ? 'bot'
            : activeNav
        }
        botBadge={botBadgeCount}
        botName={primaryBot?.name ?? null}
        botAvatarUrl={primaryBotAvatarUrl}
        hasBot={Boolean(primaryBot)}
        specialistBotsSlot={
          botModeEnabled ? (
            <SidebarSpecialistBotsSection
              items={specialistBotItems}
              sharedItems={sharedBotItems}
              colleagueItems={colleagueBotItems}
              selectedSessionId={selectedBotId}
              onSelectBot={(botId) => {
                if (!workspaceSlug) return;
                closeMobileDrawer();
                void router.navigate({
                  to: '/$workspaceName/bots/$botId',
                  params: { workspaceName: workspaceSlug, botId },
                });
              }}
              onCreateBot={() => setSpecialistBotDialog({ open: true, mode: 'create' })}
              onEditBot={(botId) => setSpecialistBotDialog({ open: true, mode: 'edit', botId })}
            />
          ) : undefined
        }
        deviceRequestsBanner={<E2eeDeviceRequestsButton {...stylex.props(themeStyles.glyph)} />}
        topContent={localProjectsTopContent ?? undefined}
        desktopFilterAction={sidebarFilterMenu ?? undefined}
        afterSessionListContent={sidebarChatsContent ?? undefined}
        bottomFloatingContent={
          desktopUpdate.bottomFloatingBanner ??
          localWorkspaceMenu.card ??
          (!isMobile && resolvedWorkspaceId ? (
            <SidebarPromoBannerHost
              workspaceId={resolvedWorkspaceId}
              onOpenBilling={handleOpenBillingFromPromo}
            />
          ) : undefined)
        }
        footerLeadingAction={desktopUpdate.footerAction}
        labels={labels}
        sessionListProps={sidebarSessionListProps}
        organizeMode={organizeMode}
        chatScope={chatScope}
        chatScopeNarrowed={selectedTaskOwnerIds.length > 0 || selectedTaskMachineIds.length > 0}
        onClearNarrowedFilters={handleClearAllSidebarFilters}
        desktopFilterBar={sidebarFilterBars}
        onFilterShortcut={handleFilterShortcut}
        pinnedItems={
          renderedCanonicalProjection ? renderedCanonicalProjection.pinnedItems : pinnedItems
        }
        pinnedSectionCollapsed={pinnedSectionCollapsed}
        pinnedSections={
          renderedCanonicalProjection ? renderedCanonicalProjection.pinnedSections : pinnedSections
        }
        collapsedPinSectionIds={pinSectionsCollapsed}
        pinnedHiddenCounts={pinnedHiddenCounts}
        onTogglePinSection={handleTogglePinSection}
        hiddenPinSectionKeys={pinSectionsHidden}
        onSetPinSectionHidden={handleSetPinSectionHidden}
        pinnedRevealedRows={
          canonicalProjection ? canonicalProjection.pinnedRevealedRowsOverride : pinnedRevealedRows
        }
        pinnedHasMore={canonicalProjection?.pinnedHasMore}
        onShowMorePinSection={handleShowMorePinSectionRows}
        onShowLessPinSection={handleShowLessPinSectionRows}
        pinSectionActions={pinSectionActions}
        updatedItems={
          renderedCanonicalProjection ? renderedCanonicalProjection.updatedItems : updatedItems
        }
        statusTiers={canonicalProjection ? canonicalProjection.statusTiers : statusTiers}
        updatedSelectedItemId={updatedSelectedItemId}
        updatedBucketsCollapsed={updatedBucketCollapseState}
        updatedRevealedRows={
          canonicalProjection
            ? canonicalProjection.updatedRevealedRowsOverride
            : updatedBucketRevealedRows
        }
        updatedHasMoreByBucket={canonicalProjection?.updatedHasMoreByBucket}
        updatedBucketCounts={canonicalProjection?.bucketCountByKey}
        hasCanonicalSidebarContent={canonicalProjection?.hasAnyGroups}
        updatedIsLoading={
          organizeMode !== 'workspace' &&
          (navTransport ? navigationView.isLoading : sessionsListLoading)
        }
        onOrganizeModeChange={handleOrganizeModeChange}
        showUpdatedProjectNames={showUpdatedProjectNames}
        onShowUpdatedProjectNamesChange={handleShowUpdatedProjectNamesChange}
        showBranchNames={showBranchNames}
        onShowBranchNamesChange={handleShowBranchNamesChange}
        hideEmptyProjects={hideEmptyProjects}
        onHideEmptyProjectsChange={handleHideEmptyProjectsChange}
        onMarkAllRead={handleMarkAllRead}
        onMarkSectionRead={handleMarkRead}
        onArchiveSettled={statusViewWritable ? handleArchiveSettled : undefined}
        getSettledItems={canonicalProjection ? getCanonicalSettledItems : undefined}
        hasUnreadItems={hasUnreadSidebarItems}
        onChatScopeChange={handleChatScopeChanged}
        onSelectUpdatedItem={handleSelectUpdatedItem}
        onTogglePinnedSection={handleTogglePinnedSection}
        onToggleUpdatedBucket={handleToggleUpdatedBucket}
        onShowMoreUpdatedRows={handleShowMoreUpdatedRows}
        onShowLessUpdatedRows={handleShowLessUpdatedRows}
        onArchiveUpdatedItem={handleArchiveSession}
        onMarkUpdatedItemUnread={handleMarkSessionUnread}
        onRenameUpdatedItem={handleRenameSession}
        onSetUpdatedItemParentConversation={handleSetSessionParentConversation}
        onToggleUpdatedItemPinned={handleTogglePinSession}
        onSnoozeUpdatedItem={statusViewWritable ? handleSnoozeSession : undefined}
        onSettleUpdatedItem={statusViewWritable ? handleSettleSession : undefined}
        onMoveUpdatedItemToFocus={statusViewWritable ? handleMoveSessionToFocus : undefined}
        onDropFocusItem={statusViewWritable ? handleDropFocusItem : undefined}
        statusNow={statusNow}
        onCopyUpdatedItemUrl={handleCopySessionUrl}
        onShareUpdatedItemWithTeam={handleRequestShareSession}
        onOpenUpdatedItemPullRequest={handleOpenUpdatedItemPullRequest}
        getUpdatedItemHref={getSessionHref}
        defaultWidth={sidebarLastWidth > 0 ? sidebarLastWidth : undefined}
        onWidthChange={setSidebarLastWidth}
        onRequestCollapse={() => setSidebarCollapsed(true)}
        onWorkspaceSelected={handleWorkspaceSelected}
        onCreateWorkspaceClicked={handleCreateWorkspaceClicked}
        onHomeClicked={handleHomeClicked}
        onBotClicked={botModeEnabled ? handleBotClicked : undefined}
        onArchiveClicked={handleArchiveClicked}
        onAnnualReviewClicked={isAnnualReviewSeason() ? handleAnnualReviewClicked : undefined}
        onSchedulesClicked={() => {
          if (workspaceSlug) {
            closeMobileDrawer();
            void router.navigate({
              to: '/$workspaceName/schedules',
              params: { workspaceName: workspaceSlug },
            });
          }
        }}
        onTodayClicked={() => {
          if (workspaceSlug) openToday({ workspaceSlug, sameWorkspace: true });
        }}
        onPullRequestsClicked={() => {
          if (!workspaceSlug) return;
          closeMobileDrawer();
          void router.navigate({
            to: '/$workspaceName/prs',
            params: { workspaceName: workspaceSlug },
          });
        }}
        hiddenNavItems={hiddenSidebarNavItems}
        onHideNavItem={handleHideSidebarNavItem}
        onCustomizeSidebarNav={handleCustomizeSidebarNav}
        onDocsClicked={handleDocsClicked}
        onGithubClicked={handleGithubClicked}
        onJoinCommunityClicked={handleJoinCommunityClicked}
        onFeedbackClicked={handleFeedbackClicked}
        onBugReportClicked={handleBugReportClicked}
        onSettingsClicked={handleSettingsClicked}
        onSettingsIntent={() => preloadSettings()}
        settingsIcon={<E2eeSettingsIcon />}
        onInviteClicked={handleInviteClicked}
        onLinkRepoClicked={handleLinkRepoClicked}
        overlay={overlay}
        rail={
          showsRail && botNavigation
            ? {
                container: railContainer,
                section: shownSection,
                sectionIsCurrent: pageSection !== null,
                onSectionClicked: handleSectionClicked,
                botBadge: allBotsBadge,
                onCreateBot: () => setSpecialistBotDialog({ open: true, mode: 'create' }),
                onAddProvider: () =>
                  openSettings('agents', { action: { kind: 'add-provider', tab: 'agents' } }),
                onConnectFolder: isElectron && runtime ? handleImportLocalProject : undefined,
                onConnectGithub: githubAvailable ? handleLinkRepoClicked : undefined,
                botList: (
                  <BotNavigationList
                    {...botNavigation}
                    selectedBotId={
                      selectedBotId ??
                      (selectedSessionId
                        ? (botHostedSessions.get(selectedSessionId) ?? null)
                        : null)
                    }
                    showConversations={overlay ? activeNav === 'today' : todayPinned}
                    onSelectBot={navigateToBot}
                    onEditBot={(botId) =>
                      setSpecialistBotDialog({ open: true, mode: 'edit', botId })
                    }
                    onOpenConversation={openBotConversation}
                    onCreatePrimary={handleBotClicked}
                    onCreateBot={(visibility) =>
                      setSpecialistBotDialog({ open: true, mode: 'create', visibility })
                    }
                  />
                ),
              }
            : undefined
        }
      />
      {localWorkspaceMenu.dialog}

      <SessionShareDialog
        open={showSessionSharing && pendingSessionShare != null}
        sessionTitle={pendingSessionShare?.title ?? defaultSessionTitle}
        state={showSessionSharing ? (pendingSessionShare?.sharing ?? null) : null}
        onOpenChange={(open) => {
          if (!open) setPendingSessionShare(null);
        }}
        onConfirm={handleConfirmSessionShare}
      />

      {pinSectionActions ? (
        <PinSectionNameDialog
          target={
            createSectionMoveItemId !== null
              ? { kind: 'create', moveItemId: createSectionMoveItemId }
              : null
          }
          onClose={() => setCreateSectionMoveItemId(null)}
          onSubmit={async (name) => {
            if (createSectionMoveItemId === null) return;
            await pinSectionActions.onCreateSection(name, createSectionMoveItemId);
          }}
        />
      ) : null}

      {botModeEnabled && specialistBotDialog.open ? (
        <Suspense fallback={null}>
          <LazySpecialistBotDialog
            open
            onOpenChange={(nextOpen) => {
              if (!nextOpen) setSpecialistBotDialog({ open: false });
            }}
            mode={specialistBotDialog.mode}
            editBot={editingSpecialistBot}
            preferredMachineId={primaryBot?.machineId ?? null}
            initialVisibility={
              specialistBotDialog.mode === 'create' ? specialistBotDialog.visibility : undefined
            }
            onCreated={(newBotId) => {
              if (!workspaceSlug) return;
              closeMobileDrawer();
              void router.navigate({
                to: '/$workspaceName/bots/$botId',
                params: { workspaceName: workspaceSlug, botId: newBotId },
              });
            }}
            onArchived={(archivedBotId) => {
              if (selectedBotId === archivedBotId && workspaceSlug) {
                void router.navigate({
                  to: '/$workspaceName/chat',
                  params: { workspaceName: workspaceSlug },
                });
              }
            }}
          />
        </Suspense>
      ) : null}

      {desktopUpdate.changelogDialog}
    </FocusScope>
  );
}

const themeStyles = stylex.create({
  glyph: { marginBottom: themeSpace[2], width: '100%', justifyContent: 'flex-start' },
});
