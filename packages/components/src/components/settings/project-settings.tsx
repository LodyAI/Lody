import { getGithubProjectKey } from '@lody/shared/session-visibility';
import { ProjectPluginSettings } from '../../plugins/shell-surfaces';
import {
  control,
  corner,
  duration,
  ease,
  focus,
  radius,
  radius as sharedRadius,
  space,
  text as uiText,
} from '@lody/ui/tokens/scales.stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { useGitLabProjects } from '@/hooks/use-gitlab-machine-repos';
import { useOpenSettings } from '@/hooks/use-open-settings';
import type { TFunction } from 'i18next';
import { formatDistanceToNow, type Locale } from 'date-fns';
import { getDateFnsLocale } from '@/lib/date-fns-locale';
import { getSiteLocalizedUrl } from '@/lib/lody-urls';
import {
  AlertCircle,
  ArrowLeft,
  BrushCleaning,
  ChevronRight,
  Download,
  Ellipsis,
  ExternalLink,
  Folder,
  FolderPlus,
  Folders,
  Github,
  Gitlab,
  Info,
  LockKeyhole,
  Plus,
  RefreshCw,
  Search,
  TerminalSquare,
  Users,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { toast } from '@/lib/toast';
import { Spinner } from '@lody/ui/spinner';
import {
  getLocalProjectHistoryCatalogKey,
  getProjectBoundMachineId,
  type LocalProjectHistoryCatalogItem,
  type LocalProjectHistoryCatalogResult,
  type LocalProjectHistoryProvider,
  type LocalProjectHistoryProviderKey,
  type LocalProjectHistorySyncSummary,
  type LocalProjectMeta,
  type MachineId,
  type McpServerId,
  type WorktreeCleanupScriptConfig,
  type WorktreeSetupScriptConfig,
  type WorktreeSetupShell,
} from '@lody/shared';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import { projectEditorRequestAtom } from '@/atoms/project-editor';
import { canManageWorkspaceProject, useWorkspaceProjects } from '@/hooks/use-workspace-projects';
import {
  currentWorkspaceIdAtom,
  currentWorkspaceSlugAtom,
  settingsActionIntentAtom,
  settingsSelectedMachineIdAtom,
  settingsSelectedProjectKeyAtom,
  userAtom,
} from '@/atoms';
import { useIsMobile } from '@/hooks/use-mobile';
import { useLocalProjectsAdmin } from '@/hooks/use-local-projects-admin';
import { useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import {
  useLocalProjectRemovalResultNotifications,
  usePendingLocalProjectRemovals,
  useRemoveLocalProject,
} from '@/hooks/use-remove-local-project';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { type LocalProjectRemovalState } from '@/components/loro-app-sidebar';
import { getIpcServices } from '@/lib/electron-ipc-client';
import {
  CompactRow,
  CompactSection,
  SettingsEmptyList,
  SettingsEmptyState,
  settingsRecordsCard,
} from './compact-layout';
import { Button, type ButtonProps } from '@lody/ui/button';
import { Checkbox } from '@lody/ui/checkbox';
import { Menu } from '@/ui/menu';
import { Switch } from '@lody/ui/switch';
import { Tabs } from '@lody/ui/tabs';
import { Badge } from '@lody/ui/badge';
import { Textarea } from '@lody/ui/textarea';
import { Input } from '@lody/ui/input';
import { VList } from 'virtua';

import { AlertDialog } from '@/ui/dialog';
import { Tooltip } from '@lody/ui/tooltip';
import { toIntlLocale } from '@/lib/intl-locale';
import { openExternalUrl } from '@/lib/native-browser';
import { withClassName } from '@/lib/stylex';
import { MobileProjectSettings } from '@/components/mobile/mobile-project-settings';
import { settingsFlat, settingsMaterial as material } from './material.stylex';
import {
  SettingsPageActions,
  SettingsPageBreadcrumb,
  SettingsPageLead,
  useInSettingsPane,
} from './settings-page-header';
import { SettingsLineTabs } from './settings-line-tabs';
import { settingsSurface as surface } from './surface';
import { AgentIcon, getAgentDisplayName } from '@/components/icons/agent-icon';
import { useSettingsDataCache } from './settings-data-cache';
import { useGithubProjectWorktreeSaves } from '@/hooks/use-github-project-worktree-admin';
import {
  AddLocalProjectDialogContainer,
  useAddLocalProjectMachines,
} from '@/components/local-projects/add-local-project-dialog-container';
import { canAddProjectsToPickerMachine } from '@/components/local-projects/use-remote-directory-picker';
import { LocalProjectNameField } from '@/components/local-projects/local-project-name-field';
import { ProjectSkillsTab } from './project-skills-tab';
import { ProjectDefaultMcpTab } from './project-default-mcp-tab';
import type {
  ProjectMcpDefaultAccess,
  ProjectMcpDefaultTarget,
} from '@/lib/workspace-catalog-write';
import type { ProjectSkillsSource } from '@/hooks/use-project-skills';
import { useAppCapability } from '@/lib/app-platform';
import { useWorkspaceSecurityContext } from '@/hooks/use-machine-access';
import { getVisibleLocalProjectHistoryFailures } from '@/lib/local-project-history-catalog';
import { settingsType as type } from './type.stylex';
import { copyTextToClipboard } from '@/lib/clipboard';

export type LocalProjectSharingState =
  | { readonly kind: 'workspace_cloud_shared' }
  | {
      readonly kind: 'preparing';
      readonly sharedWithTeam: boolean;
      readonly machineSharedWithTeam: boolean;
    }
  | {
      readonly kind: 'toggleable';
      readonly sharedWithTeam: boolean;
      readonly machineSharedWithTeam: boolean;
      readonly isUpdating: boolean;
    };

export function isLocalProjectSharingEnabled(sharing: LocalProjectSharingState): boolean {
  return sharing.kind === 'workspace_cloud_shared' ? true : sharing.sharedWithTeam;
}

export function CloudMachineSharedBadge() {
  const { t } = useTranslation();
  return (
    <Badge tone="success" icon={<Users {...stylex.props(styles.glyph)} aria-hidden="true" />}>
      {t('workspace.projects.shareState.shared', 'Shared')}
    </Badge>
  );
}

export type ProjectSettingsRow = {
  key: string;
  machineId: MachineId;
  machineName: string;
  /** Owner of the project's machine: who may manage the project's defaults. */
  machineOwnerUserId?: string | null;
  /** Shell this project's machine runs, probed from the machine OS. Local
     projects only edit this shell; the value drives which textarea we show. */
  shell: WorktreeSetupShell;
  project: LocalProjectMeta;
  sharing: LocalProjectSharingState;
  conversationCount: number;
  worktreeSetup: WorktreeSetupScriptConfig;
  isWorktreeSetupLoading: boolean;
  isWorktreeSetupSaving: boolean;
  worktreeSetupError: string | null;
  worktreeCleanup: WorktreeCleanupScriptConfig;
  isWorktreeCleanupLoading: boolean;
  isWorktreeCleanupSaving: boolean;
  worktreeCleanupError: string | null;
  historyImports: ProjectHistoryImportState[];
};

export type ProjectHistoryImportState = {
  providerLabel?: string;
  provider: LocalProjectHistoryProvider;
  providerKey: LocalProjectHistoryProviderKey;
  canSync: boolean;
  isSyncing: boolean;
  isImporting: boolean;
  catalog: LocalProjectHistoryCatalogResult | null;
  syncSummary: LocalProjectHistorySyncSummary | null;
  selectedSessionIds: string[];
  resolvingSessionIds: string[];
  errorMessage: string | null;
};

export type ProjectSettingsSection = {
  machineId: MachineId;
  machineName: string;
  sharedWithTeam: boolean;
  rows: ProjectSettingsRow[];
};

export type GithubProjectSettingsRow = {
  key: string;
  owner: string;
  repoFullName: string;
  name: string;
  private: boolean;
  worktreeSetup: WorktreeSetupScriptConfig;
  isWorktreeSetupSaving: boolean;
  worktreeSetupError: string | null;
  worktreeCleanup: WorktreeCleanupScriptConfig;
  isWorktreeCleanupSaving: boolean;
  worktreeCleanupError: string | null;
};

export type GithubProjectSettingsSection = {
  owner: string;
  rows: GithubProjectSettingsRow[];
};

type ProjectSettingsSelection =
  | { key: string; kind: 'local'; row: ProjectSettingsRow }
  | { key: string; kind: 'github'; row: GithubProjectSettingsRow };

/** A machine the current user is allowed to add folders to. */
export type AddableProjectMachine = {
  machineId: MachineId;
  machineName: string;
  online: boolean;
  sharedWithTeam?: boolean;
};

export type ProjectSettingsViewProps = {
  sections: ProjectSettingsSection[];
  githubSections: GithubProjectSettingsSection[];
  isLoading: boolean;
  githubProjectsLoading: boolean;
  initialMachineId?: MachineId | null;
  initialProjectKey?: string | null;
  initialProjectPage?: ProjectWindowPage;
  onRename?: (row: ProjectSettingsRow, name: string) => Promise<void>;
  onSharedWithTeamChange?: (row: ProjectSettingsRow, sharedWithTeam: boolean) => Promise<void>;
  onSyncHistory?: (row: ProjectSettingsRow, provider: LocalProjectHistoryProvider) => Promise<void>;
  onImportHistory?: (
    row: ProjectSettingsRow,
    provider: LocalProjectHistoryProvider
  ) => Promise<void>;
  onResolveHistoryConflict?: (
    row: ProjectSettingsRow,
    provider: LocalProjectHistoryProvider,
    session: LocalProjectHistoryCatalogItem
  ) => Promise<void>;
  onHistorySelectionChange?: (
    row: ProjectSettingsRow,
    provider: LocalProjectHistoryProvider,
    selectedIds: string[]
  ) => void;
  onWorktreeProjectViewChange?: (projectKey: string | null) => void;
  onWorktreeSetupChange?: (
    row: ProjectSettingsRow,
    config: WorktreeSetupScriptConfig
  ) => Promise<void>;
  onWorktreeCleanupChange?: (
    row: ProjectSettingsRow,
    config: WorktreeCleanupScriptConfig
  ) => Promise<void>;
  onGithubWorktreeSetupChange?: (
    row: GithubProjectSettingsRow,
    config: WorktreeSetupScriptConfig
  ) => Promise<void>;
  onGithubWorktreeCleanupChange?: (
    row: GithubProjectSettingsRow,
    config: WorktreeCleanupScriptConfig
  ) => Promise<void>;
  /** Machines the current user may add folders to, including ones that have no
      project yet — those still get a pill so the folder can be added here. */
  addableMachines?: readonly AddableProjectMachine[];
  /** Opens the folder picker; a machine id pre-selects that machine. */
  onAddLocalProject?: (machineId?: MachineId | null) => void;
  onAddGitHubProject?: () => void;
  onAddGitLabProject?: (machineId?: MachineId, instanceId?: string) => void;
  onOpenGitHubSettings?: (target?: { repoFullName?: string }) => void;
  /** Opens Settings > MCP, where the workspace catalog a project draws on is managed. */
  onOpenMcpSettings?: (target?: { serverId?: McpServerId; machineId?: MachineId }) => void;
  /** Opens Settings > Agents on the owning machine. */
  onOpenAgentSettings?: (machineId: MachineId) => void;
  /** Opens Settings > Machines focused on the owning machine. */
  onOpenMachineSettings?: (machineId: MachineId) => void;
  canRemoveLocalProject?: (row: ProjectSettingsRow) => boolean;
  onRequestRemoveLocalProject?: (row: ProjectSettingsRow) => void;
  localProjectRemovalStateByKey?: ReadonlyMap<string, LocalProjectRemovalState>;
  /** Projects of several repositories or folders, placed by the machine they need. */
  multiRepoProjects?: readonly MultiRepoProjectRow[];
  onCreateMultiRepoProject?: () => void;
  onOpenMultiRepoProject?: (projectId: string) => void;
  onDeleteMultiRepoProject?: (projectId: string) => void;
};

/**
 * A project made of several repositories or folders. One that needs a
 * particular machine (it holds a folder without a GitHub remote) is listed
 * under that machine; one that runs anywhere is listed with GitHub's.
 */
export type MultiRepoProjectRow = {
  id: string;
  name: string;
  memberCount: number;
  boundMachineId: MachineId | null;
  canManage: boolean;
};

/** The global thin scrollbar; a `::-webkit-scrollbar` rule StyleX cannot state. */
const SCROLLBAR_CLASS = 'scrollbar-pro';

const MONO = 'var(--font-mono, ui-monospace, monospace)';

const styles = stylex.create({
  /** A script is code: it reads in the monospace face, a step under the field text. */
  scriptTextarea: {
    fontFamily: MONO,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
  },
  pageHeader: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    // On the edge the section names start from.
    paddingInline: material.headingInset,
  },
  pageHeading: { minWidth: 0 },
  pageSubtitle: {
    margin: 0,
    marginTop: '2px',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  loading: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[2],
    paddingInline: space[3],
    paddingBlock: '40px',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },

  /* The two-pane catalog: sources on the left, the selected source's folders
     on the right, both one sidebar list language; one structural line between. */
  catalog: {
    display: 'flex',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    gap: space[3],
  },
  /** Every source, stacked: one section each. */
  sources: { display: 'flex', flexDirection: 'column', gap: space[6], minWidth: 0 },
  /** One project: a line of its source's card. */
  line: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    paddingInlineEnd: space[2],
  },
  lineButton: {
    display: 'flex',
    flexGrow: 1,
    alignItems: 'center',
    gap: space[3],
    minWidth: 0,
    margin: 0,
    paddingInlineStart: space[4],
    paddingInlineEnd: space[2],
    paddingBlock: '8px',
    borderWidth: 0,
    borderRadius: radius.medium,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: uiText.bodySize,
    lineHeight: uiText.bodyLeading,
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
  },
  lineText: { display: 'flex', flexDirection: 'column', gap: '2px', flexGrow: 1, minWidth: 0 },
  lineTitle: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  lineName: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    lineHeight: uiText.bodyLeading,
    color: colors.label,
  },
  lineCaption: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: MONO,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  lineMeta: {
    flexShrink: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.tertiaryLabel,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  lineChevron: { flexShrink: 0, width: '14px', height: '14px', color: colors.tertiaryLabel },
  sourcePane: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    width: '220px',
    flexShrink: 0,
    overflowY: 'auto',
    paddingBlock: space[1],
  },
  folderPane: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
  },
  folderHeader: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    minHeight: '36px',
    paddingInline: space[2],
    paddingBlock: space[1],
  },
  folderTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    margin: 0,
    fontSize: uiText.footnoteSize,
    fontWeight: 400,
    lineHeight: uiText.footnoteLeading,
    color: colors.label,
  },
  folderList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    paddingBottom: space[2],
  },
  ownerGroup: { display: 'flex', flexDirection: 'column', gap: '2px' },
  ownerGroupSpaced: { marginTop: space[2] },
  ownerLabel: {
    margin: 0,
    paddingInline: space[2],
    paddingTop: space[1],
    paddingBottom: '2px',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 400,
    color: colors.secondaryLabel,
  },
  machineEmpty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[2],
    paddingInline: space[2],
    paddingBlock: space[4],
  },
  note: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },

  /* What a list row holds beyond `surface.listRow*`: a caption under the name. */
  rowText: {
    display: 'flex',
    flexDirection: 'column',
    gap: '1px',
    flexGrow: 1,
    minWidth: 0,
  },
  rowCaption: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  rowCaptionMono: { fontFamily: MONO },
  rowCaptionAside: { color: colors.tertiaryLabel },
  glyphBox: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderRadius: radius.mini,
    cornerShape: corner.shape,
  },
  glyph: { width: '100%', height: '100%' },
  avatar: { display: 'block', width: '100%', height: '100%', objectFit: 'cover' },
  statusDot: {
    width: '6px',
    height: '6px',
    borderRadius: radius.full,
    cornerShape: corner.round,
    backgroundColor: colors.tertiaryLabel,
  },
  statusDotOnline: { backgroundColor: colors.success },
  metaGroup: { display: 'inline-flex', alignItems: 'center', gap: space[2] },
  metaItem: { display: 'inline-flex', alignItems: 'center', gap: space[1] },
  metaIcon: { width: '12px', height: '12px', flexShrink: 0 },
  /* A folder row carries a menu beside its button, so the row is the fill and
     the button inside it spans the row to the menu. */
  folderRow: { paddingBlock: 0, paddingInlineStart: 0, paddingInlineEnd: space[1] },
  folderRowButton: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    alignSelf: 'stretch',
    gap: space[2],
    flexGrow: 1,
    minWidth: 0,
    margin: 0,
    paddingInlineStart: space[2],
    paddingInlineEnd: 0,
    paddingBlock: space[1],
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    fontWeight: 'inherit',
    lineHeight: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
  },
  removalMark: {
    display: 'inline-flex',
    alignItems: 'center',
    flexShrink: 0,
    marginInlineEnd: space[1],
    color: colors.tertiaryLabel,
  },

  /* Menu rows that say what they add under their name. */
  menuText: { display: 'flex', flexDirection: 'column', minWidth: 0, paddingBlock: space[1] },
  menuHint: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  buttonIcon: { width: '14px', height: '14px', flexShrink: 0 },

  /* The project editor: a scroll body of stacked settings sections. */
  editorBody: { flexGrow: 1, minHeight: 0, overflowY: 'auto' },
  detail: { display: 'flex', flexDirection: 'column', gap: space[4], padding: space[4] },
  /* The dialog's cross sits in this corner; the header keeps clear of it. */
  detailHeader: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[2],
    minWidth: 0,
    paddingInlineEnd: '36px',
  },
  detailHeading: { flexGrow: 1, minWidth: 0 },
  detailTitleRow: { display: 'flex', alignItems: 'center', gap: space[2], minWidth: 0 },
  detailTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    margin: 0,
    fontSize: uiText.bodySize,
    fontWeight: 400,
    lineHeight: uiText.bodyLeading,
    color: colors.label,
  },
  pathRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    marginTop: '2px',
  },
  path: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    margin: 0,
    fontFamily: MONO,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  detailNote: {
    margin: 0,
    marginTop: space[1],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  cardLine: { paddingInline: space[4], paddingBlock: space[3] },
  column: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  alignStart: { alignSelf: 'flex-start' },

  /* Worktree script editor. */
  editor: { display: 'flex', flexDirection: 'column', gap: space[3] },
  editorTitle: {
    margin: 0,
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 400,
    color: colors.label,
  },
  editorTitleIcon: { width: '16px', height: '16px', flexShrink: 0, color: colors.tertiaryLabel },
  editorDescription: {
    margin: 0,
    marginTop: space[1],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  /* A link inside prose: the accent, underlined under the pointer. */
  docsLink: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    verticalAlign: 'baseline',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: colors.accent,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    lineHeight: 'inherit',
    textAlign: 'start',
    textDecoration: { default: 'none', ':hover': 'underline' },
    textUnderlineOffset: '4px',
    cursor: 'pointer',
  },
  linkIcon: { width: '12px', height: '12px', flexShrink: 0 },
  editorLoading: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    paddingBlock: space[6],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  stack: { display: 'flex', flexDirection: 'column', gap: space[2] },
  scriptField: { display: 'flex', flexDirection: 'column', gap: space[1.5] },
  envHint: {
    margin: 0,
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[1.5],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  hintIcon: { width: '14px', height: '14px', flexShrink: 0, marginTop: '1px' },
  saving: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[1],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  error: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[2],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.destructive,
  },
  breakWords: { minWidth: 0, overflowWrap: 'anywhere' },

  /* Conversation sync: the providers as lines of the card, then the panel. */
  providerRow: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    width: '100%',
    minWidth: 0,
    margin: 0,
    paddingInline: space[4],
    paddingBlock: space[2],
    borderWidth: 0,
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontFamily: 'inherit',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontWeight: 400,
    textAlign: 'start',
    cursor: 'pointer',
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  providerRowActive: {
    backgroundColor: { default: colors.selectedFill, ':hover': colors.selectedFill },
    color: { default: colors.label, ':hover': colors.label },
  },
  providerIcon: { width: '14px', height: '14px', flexShrink: 0, opacity: 0.7 },
  providerLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    flexGrow: 1,
  },
  panel: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
  },
  panelBar: {
    display: 'flex',
    flexShrink: 0,
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  panelStatus: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.secondaryLabel,
  },
  panelActions: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: space[2] },
  panelError: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'flex-start',
    gap: space[2],
    maxHeight: '112px',
    overflowY: 'auto',
    paddingInline: space[4],
    paddingBlock: space[2],
    color: colors.destructive,
  },
  panelSummary: {
    flexShrink: 0,
    paddingInline: space[4],
    paddingBlock: space[1.5],
    color: colors.secondaryLabel,
  },
  failureList: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    margin: 0,
    marginTop: space[1],
    paddingInlineStart: 0,
    listStyleType: 'none',
    color: colors.destructive,
  },
  panelLine: { flexShrink: 0, paddingInline: space[4], paddingBlock: space[2] },
  selectAll: { display: 'flex', minWidth: 0, alignItems: 'center', gap: space[2] },
  selectAllLabel: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.secondaryLabel,
  },
  historyEmpty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[2],
    paddingInline: space[4],
    paddingBlock: '10px',
  },
  historyEmptyText: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  sessionList: {
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  },
  sessionRow: {
    display: 'flex',
    minWidth: 0,
    alignItems: 'center',
    gap: space[2],
    paddingInline: space[4],
    paddingBlock: space[2],
    cursor: 'pointer',
    backgroundColor: { default: 'transparent', ':hover': colors.hoverFill },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  sessionRowDisabled: {
    cursor: 'default',
    backgroundColor: { default: 'transparent', ':hover': 'transparent' },
  },
  sessionText: { flexGrow: 1, minWidth: 0 },
  sessionTextDisabled: { opacity: control.disabledOpacity },
  sessionTitle: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
  },
  sessionTime: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  conflict: { display: 'flex', flexShrink: 0, alignItems: 'center', gap: space[1] },
});

const EMPTY_WORKTREE_SETUP: WorktreeSetupScriptConfig = {
  scripts: {},
};

export function sortProjectRows(rows: ProjectSettingsRow[]): ProjectSettingsRow[] {
  return [...rows].sort((left, right) => {
    const createdAtDiff = (left.project.createdAtMs ?? 0) - (right.project.createdAtMs ?? 0);
    if (createdAtDiff !== 0) return createdAtDiff;
    return left.project.name.localeCompare(right.project.name);
  });
}

export function sortGithubProjectRows(
  rows: GithubProjectSettingsRow[]
): GithubProjectSettingsRow[] {
  return [...rows].sort((left, right) => left.repoFullName.localeCompare(right.repoFullName));
}

function projectPathTail(path: string): string {
  const parts = path.split(/[/\\]/).filter(Boolean);
  if (parts.length <= 2) return path;
  return parts.slice(-2).join('/');
}

export function getHistoryProviderLabel(provider: LocalProjectHistoryProvider): string {
  return getAgentDisplayName(provider.cliType, provider.agentType) ?? provider.agentType;
}

function getHistoryCatalogFromProject(
  project: LocalProjectMeta,
  provider: LocalProjectHistoryProvider
) {
  return project.history?.[getLocalProjectHistoryCatalogKey(provider)];
}

function sortHistoryCatalogItems(
  sessions: LocalProjectHistoryCatalogItem[]
): LocalProjectHistoryCatalogItem[] {
  return [...sessions].sort((left, right) => {
    const leftUpdatedAt = left.updatedAt ? Date.parse(left.updatedAt) : 0;
    const rightUpdatedAt = right.updatedAt ? Date.parse(right.updatedAt) : 0;
    if (leftUpdatedAt !== rightUpdatedAt) return rightUpdatedAt - leftUpdatedAt;
    return left.title.localeCompare(right.title);
  });
}

export function catalogFromProject(
  project: LocalProjectMeta,
  provider: LocalProjectHistoryProvider
): LocalProjectHistoryCatalogResult | null {
  const catalog = getHistoryCatalogFromProject(project, provider);
  if (!catalog) return null;
  return {
    listed: Object.keys(catalog.sessions).length,
    lastListedAt: catalog.lastListedAt,
    sessions: sortHistoryCatalogItems(Object.values(catalog.sessions)),
  };
}

export function formatHistorySyncSummary(
  summary: LocalProjectHistorySyncSummary,
  t: TFunction
): string {
  return t('workspace.projects.historySyncSummary', {
    defaultValue:
      'Imported {{imported}}, refreshed {{refreshed}}, skipped {{skipped}}, conflicts {{conflicted}}, failed {{failed}}',
    imported: summary.imported,
    refreshed: summary.refreshed,
    skipped: summary.skipped,
    conflicted: summary.conflicted,
    failed: summary.failed,
  });
}

export function parseHistoryUpdatedAt(updatedAt: string | undefined): Date | null {
  if (!updatedAt) return null;
  const parsed = Date.parse(updatedAt);
  return Number.isFinite(parsed) ? new Date(parsed) : null;
}

export function formatHistoryUpdatedAt(
  updatedAt: string | undefined,
  locale: Locale,
  t: TFunction
): string {
  const date = parseHistoryUpdatedAt(updatedAt);
  if (!date) {
    return t('workspace.projects.historyUnknownTime', 'Unknown time');
  }
  return formatDistanceToNow(date, { addSuffix: true, locale });
}

export function historyStateKey(projectKey: string, provider: LocalProjectHistoryProvider): string {
  return `${getLocalProjectHistoryCatalogKey(provider)}:${projectKey}`;
}

export function ProjectSettingsComponent({
  initialMachineId,
  initialProjectKey,
}: {
  initialMachineId?: MachineId | null;
  initialProjectKey?: string | null;
} = {}) {
  const { openSettings } = useOpenSettings();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const modalMachineTarget = useAtomValue(settingsSelectedMachineIdAtom);
  const modalProjectTarget = useAtomValue(settingsSelectedProjectKeyAtom);
  const resolvedInitialMachineId =
    initialMachineId !== undefined ? initialMachineId : modalMachineTarget;
  const resolvedInitialProjectKey =
    initialProjectKey !== undefined ? initialProjectKey : modalProjectTarget;
  const [addLocalProjectDialogOpen, setAddLocalProjectDialogOpen] = useState(false);
  const [requestedProjectPage, setRequestedProjectPage] = useState<ProjectWindowPage | undefined>(
    undefined
  );
  const requestProjectEditor = useSetAtom(projectEditorRequestAtom);
  const currentUserId = useAtomValue(userAtom)?.id ?? null;
  const { projects: workspaceProjects } = useWorkspaceProjects();
  const multiRepoProjects = useMemo<MultiRepoProjectRow[]>(
    () =>
      workspaceProjects.map((project) => {
        const bound = getProjectBoundMachineId(project.members);
        return {
          id: project.id,
          name: project.name,
          memberCount: project.members.length,
          boundMachineId: bound === 'conflict' ? null : bound,
          canManage: canManageWorkspaceProject(project, currentUserId),
        };
      }),
    [currentUserId, workspaceProjects]
  );
  const [addLocalProjectMachineId, setAddLocalProjectMachineId] = useState<MachineId | null>(null);
  /* Same ownership rule the picker itself applies, so a machine the user may
     add to shows up here even before it has a single project. */
  const { machines: pickerMachines } = useAddLocalProjectMachines();
  const addableMachines = useMemo<AddableProjectMachine[]>(
    () =>
      pickerMachines
        .filter((machine) => canAddProjectsToPickerMachine(machine))
        .map((machine) => ({
          machineId: machine.id,
          machineName: machine.name,
          online: machine.online,
        })),
    [pickerMachines]
  );
  const handleAddLocalProject = useCallback((machineId?: MachineId | null) => {
    setAddLocalProjectMachineId(machineId ?? null);
    setAddLocalProjectDialogOpen(true);
  }, []);
  const [worktreeProjectKey, setWorktreeProjectKey] = useState<string | null>(null);
  /* All state + handlers live in `useLocalProjectsAdmin` so the mobile
     per-project surface (`MobileLocalProjectSettings`) can drive the
     same data model without duplicating mutations / catalog state. */
  const {
    sections,
    isLoading,
    onRename,
    onSharedWithTeamChange,
    onSyncHistory,
    onImportHistory,
    onResolveHistoryConflict,
    onHistorySelectionChange,
    onWorktreeSetupChange,
    onWorktreeCleanupChange,
  } = useLocalProjectsAdmin(worktreeProjectKey);
  const { workspaceReposWithStatus, workspaceReposLoading } = useSettingsDataCache();
  const {
    setupSavingByKey: githubSetupSavingByKey,
    setupErrorByKey: githubSetupErrorByKey,
    cleanupSavingByKey: githubCleanupSavingByKey,
    cleanupErrorByKey: githubCleanupErrorByKey,
    onWorktreeSetupChange: saveGithubWorktreeSetup,
    onWorktreeCleanupChange: saveGithubWorktreeCleanup,
  } = useGithubProjectWorktreeSaves();

  const githubSections = useMemo(() => {
    const grouped = new Map<string, GithubProjectSettingsSection>();
    for (const repo of workspaceReposWithStatus ?? []) {
      const [owner] = repo.repoFullName.split('/');
      const ownerName = owner?.trim() || 'GitHub';
      const row: GithubProjectSettingsRow = {
        key: getGithubProjectKey(repo.repoFullName),
        owner: ownerName,
        repoFullName: repo.repoFullName,
        name: repo.name,
        private: repo.private,
        worktreeSetup: repo.worktreeSetup ?? EMPTY_WORKTREE_SETUP,
        isWorktreeSetupSaving: githubSetupSavingByKey[repo.repoFullName] === true,
        worktreeSetupError: githubSetupErrorByKey[repo.repoFullName] ?? null,
        worktreeCleanup: repo.worktreeCleanup ?? EMPTY_WORKTREE_SETUP,
        isWorktreeCleanupSaving: githubCleanupSavingByKey[repo.repoFullName] === true,
        worktreeCleanupError: githubCleanupErrorByKey[repo.repoFullName] ?? null,
      };
      const section = grouped.get(ownerName);
      if (section) {
        section.rows.push(row);
      } else {
        grouped.set(ownerName, { owner: ownerName, rows: [row] });
      }
    }
    return Array.from(grouped.values())
      .map((section) => ({ ...section, rows: sortGithubProjectRows(section.rows) }))
      .sort((left, right) => left.owner.localeCompare(right.owner));
  }, [
    githubCleanupErrorByKey,
    githubCleanupSavingByKey,
    githubSetupErrorByKey,
    githubSetupSavingByKey,
    workspaceReposWithStatus,
  ]);

  const onGithubWorktreeSetupChange = async (
    row: GithubProjectSettingsRow,
    config: WorktreeSetupScriptConfig
  ) => {
    await saveGithubWorktreeSetup(row.repoFullName, config);
  };

  const onGithubWorktreeCleanupChange = async (
    row: GithubProjectSettingsRow,
    config: WorktreeCleanupScriptConfig
  ) => {
    await saveGithubWorktreeCleanup(row.repoFullName, config);
  };

  const handleOpenMcpSettings = useCallback(
    (target?: { serverId?: McpServerId; machineId?: MachineId }) =>
      openSettings('mcp', {
        machineId: target?.machineId,
        ...(target?.serverId
          ? {
              action: { kind: 'settings' as const, tab: 'mcp' as const, serverId: target.serverId },
            }
          : {}),
      }),
    [openSettings]
  );
  const handleOpenMachineSettings = useCallback(
    (machineId: MachineId) => openSettings('machines', { machineId }),
    [openSettings]
  );
  const handleOpenAgentSettings = useCallback(
    (machineId: MachineId) => openSettings('agents', { machineId }),
    [openSettings]
  );

  const handleOpenGitHubSettings = useCallback(
    (target?: { repoFullName?: string }) => {
      if (!workspaceSlug) return;
      openSettings(
        'github',
        target?.repoFullName ? { projectKey: getGithubProjectKey(target.repoFullName) } : undefined
      );
    },
    [openSettings, workspaceSlug]
  );

  const onlineMachineIds = useOnlineMachineIds();
  const visibleMachineIds = useMemo(() => sections.map((section) => section.machineId), [sections]);
  const pendingRemovals = usePendingLocalProjectRemovals(visibleMachineIds);
  useLocalProjectRemovalResultNotifications(visibleMachineIds);
  const { removeLocalProject } = useRemoveLocalProject();
  const canRemoveLocalProject = useCallback((_row: ProjectSettingsRow) => true, []);

  const localProjectRemovalStateByKey = useMemo(() => {
    const next = new Map<string, LocalProjectRemovalState>();
    for (const [key, pending] of pendingRemovals) {
      next.set(key, onlineMachineIds.has(pending.machineId) ? 'removing' : 'waiting_for_device');
    }
    return next;
  }, [onlineMachineIds, pendingRemovals]);

  const handleRequestRemoveLocalProject = useCallback(
    (row: ProjectSettingsRow) => {
      void removeLocalProject({
        machineId: row.machineId,
        localProjectId: row.project.id,
        projectName: row.project.name,
        originalRootPath: row.project.rootPath,
      });
    },
    [removeLocalProject]
  );

  const [actionIntent, setActionIntent] = useAtom(settingsActionIntentAtom);
  useEffect(() => {
    if (!actionIntent || actionIntent.action.tab !== 'projects') return;
    const act = actionIntent.action;
    setActionIntent(null);
    if (act.add === 'local') {
      handleAddLocalProject((act.machineId as MachineId | undefined) ?? null);
      return;
    }
    if (act.add === 'group') {
      requestProjectEditor({ kind: 'create' });
      return;
    }
    setRequestedProjectPage(act.page);
  }, [actionIntent, handleAddLocalProject, requestProjectEditor, setActionIntent]);

  return (
    <>
      <ProjectSettingsView
        sections={sections}
        githubSections={githubSections}
        isLoading={isLoading}
        githubProjectsLoading={workspaceReposLoading}
        initialMachineId={resolvedInitialMachineId}
        initialProjectKey={resolvedInitialProjectKey}
        initialProjectPage={requestedProjectPage}
        onRename={onRename}
        onSharedWithTeamChange={onSharedWithTeamChange}
        onSyncHistory={onSyncHistory}
        onImportHistory={onImportHistory}
        onResolveHistoryConflict={onResolveHistoryConflict}
        onHistorySelectionChange={onHistorySelectionChange}
        onWorktreeProjectViewChange={setWorktreeProjectKey}
        onWorktreeSetupChange={onWorktreeSetupChange}
        onWorktreeCleanupChange={onWorktreeCleanupChange}
        onGithubWorktreeSetupChange={onGithubWorktreeSetupChange}
        onGithubWorktreeCleanupChange={onGithubWorktreeCleanupChange}
        addableMachines={addableMachines}
        onAddLocalProject={handleAddLocalProject}
        onAddGitLabProject={
          workspaceSlug
            ? (machineId, instanceId) =>
                openSettings('github', { machineId, projectKey: 'gitlab:' + (instanceId ?? '') })
            : undefined
        }
        onAddGitHubProject={workspaceSlug ? () => handleOpenGitHubSettings() : undefined}
        onOpenGitHubSettings={workspaceSlug ? handleOpenGitHubSettings : undefined}
        onOpenMcpSettings={handleOpenMcpSettings}
        onOpenAgentSettings={handleOpenAgentSettings}
        onOpenMachineSettings={handleOpenMachineSettings}
        canRemoveLocalProject={canRemoveLocalProject}
        onRequestRemoveLocalProject={handleRequestRemoveLocalProject}
        localProjectRemovalStateByKey={localProjectRemovalStateByKey}
        multiRepoProjects={multiRepoProjects}
        onCreateMultiRepoProject={() => requestProjectEditor({ kind: 'create' })}
        onOpenMultiRepoProject={(projectId) => requestProjectEditor({ kind: 'edit', projectId })}
        onDeleteMultiRepoProject={(projectId) =>
          requestProjectEditor({ kind: 'delete', projectId })
        }
      />
      <AddLocalProjectDialogContainer
        open={addLocalProjectDialogOpen}
        onOpenChange={setAddLocalProjectDialogOpen}
        initialMachineId={addLocalProjectMachineId}
      />
    </>
  );
}

export function ProjectSettingsView(props: ProjectSettingsViewProps) {
  const isMobile = useIsMobile();
  return isMobile ? <MobileProjectSettings {...props} /> : <ProjectSettingsDesktop {...props} />;
}

function ProjectSettingsDesktop({
  sections,
  githubSections,
  isLoading,
  githubProjectsLoading,
  onRename,
  onSharedWithTeamChange,
  onSyncHistory,
  onImportHistory,
  onResolveHistoryConflict,
  onHistorySelectionChange,
  onWorktreeProjectViewChange,
  onWorktreeSetupChange,
  onWorktreeCleanupChange,
  onGithubWorktreeSetupChange,
  onGithubWorktreeCleanupChange,
  addableMachines,
  onAddLocalProject,
  onAddGitHubProject,
  onAddGitLabProject,
  onOpenGitHubSettings,
  onOpenMcpSettings,
  onOpenAgentSettings,
  onOpenMachineSettings,
  canRemoveLocalProject,
  onRequestRemoveLocalProject,
  localProjectRemovalStateByKey,
  initialMachineId,
  initialProjectKey,
  initialProjectPage,
  multiRepoProjects = [],
  onCreateMultiRepoProject,
  onOpenMultiRepoProject,
  onDeleteMultiRepoProject,
}: ProjectSettingsViewProps) {
  const { t } = useTranslation();
  const onlineMachineIds = useOnlineMachineIds();
  const localMachineId = useAtomValue(localMachineIdAtom);

  const { forMachine } = useGitLabProjects();
  const totalProjects = sections.reduce((sum, section) => sum + section.rows.length, 0);
  const totalGithubProjects = githubSections.reduce((sum, section) => sum + section.rows.length, 0);
  const totalCount = totalProjects + totalGithubProjects + multiRepoProjects.length;
  const isAnyLoading = isLoading || githubProjectsLoading;

  /* One entry per machine that has local projects OR that the user may add a
     folder to, so a machine connected but still empty is reachable here
     instead of only from the generic add menu. */
  const machineEntries = useMemo<AddableProjectMachine[]>(() => {
    const byId = new Map<MachineId, AddableProjectMachine>();
    for (const section of sections) {
      byId.set(section.machineId, {
        machineId: section.machineId,
        machineName: section.machineName,
        online: onlineMachineIds.has(section.machineId),
        sharedWithTeam: section.sharedWithTeam,
      });
    }
    for (const machine of addableMachines ?? []) {
      if (byId.has(machine.machineId)) continue;
      byId.set(machine.machineId, {
        ...machine,
        online: machine.online || onlineMachineIds.has(machine.machineId),
      });
    }
    return [...byId.values()];
  }, [sections, addableMachines, onlineMachineIds]);

  const allSelections = useMemo<ProjectSettingsSelection[]>(() => {
    const github = githubSections.flatMap((section) =>
      section.rows.map((row) => ({ key: row.key, kind: 'github' as const, row }))
    );
    const local = sections.flatMap((section) =>
      section.rows.map((row) => ({ key: row.key, kind: 'local' as const, row }))
    );
    return [...github, ...local];
  }, [githubSections, sections]);

  const [editingProjectKey, setEditingProjectKey] = useState<string | null>(
    () => initialProjectKey ?? null
  );
  useEffect(() => {
    if (initialProjectKey !== undefined) {
      setEditingProjectKey(initialProjectKey ?? null);
    }
  }, [initialProjectKey]);
  const editingProject =
    allSelections.find((selection) => selection.key === editingProjectKey) ?? null;

  const inSettingsPane = useInSettingsPane();
  const addProjectActions =
    onAddLocalProject || onAddGitHubProject || onAddGitLabProject ? (
      <ProjectAddMenu
        onAddLocalProject={onAddLocalProject ? () => onAddLocalProject() : undefined}
        onAddGitHubProject={onAddGitHubProject}
        onAddGitLabProject={
          onAddGitLabProject ? () => onAddGitLabProject(initialMachineId ?? undefined) : undefined
        }
        onCreateMultiRepoProject={onCreateMultiRepoProject}
        variant="secondary"
      />
    ) : null;

  /* Arriving for one machine (from its "Add folder" elsewhere) scrolls its
     section into view rather than hiding every other source. */
  const sectionRefs = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    if (!initialMachineId) return;
    sectionRefs.current.get(initialMachineId)?.scrollIntoView({ block: 'start' });
  }, [initialMachineId]);

  const detailHandlers = {
    onRename,
    onSharedWithTeamChange,
    onSyncHistory,
    onImportHistory,
    onResolveHistoryConflict,
    onHistorySelectionChange,
    onWorktreeProjectViewChange,
    onWorktreeSetupChange,
    onWorktreeCleanupChange,
    onGithubWorktreeSetupChange,
    onGithubWorktreeCleanupChange,
    onOpenGitHubSettings: onOpenGitHubSettings
      ? (target?: { repoFullName?: string }) => {
          setEditingProjectKey(null);
          onOpenGitHubSettings(target);
        }
      : undefined,
    onOpenMcpSettings: onOpenMcpSettings
      ? (target?: { serverId?: McpServerId; machineId?: MachineId }) => {
          setEditingProjectKey(null);
          onOpenMcpSettings(target);
        }
      : undefined,
    onOpenAgentSettings: onOpenAgentSettings
      ? (machineId: MachineId) => {
          setEditingProjectKey(null);
          onOpenAgentSettings(machineId);
        }
      : undefined,
    onOpenMachineSettings: onOpenMachineSettings
      ? (machineId: MachineId) => {
          setEditingProjectKey(null);
          onOpenMachineSettings(machineId);
        }
      : undefined,
    canRemoveLocalProject,
    onRequestRemoveLocalProject,
    localProjectRemovalStateByKey,
    localMachineId,
    onlineMachineIds,
  };

  const machineIds = new Set(machineEntries.map((machine) => machine.machineId));
  // A project bound to a machine this page does not list runs nowhere here;
  // it stays reachable with the ones that run anywhere.
  const anyMachineProjects = multiRepoProjects.filter(
    (project) => !project.boundMachineId || !machineIds.has(project.boundMachineId)
  );
  const multiRepoLine = (project: MultiRepoProjectRow) => (
    <ProjectLine
      key={`multi:${project.id}`}
      title={project.name}
      icon={Folders}
      caption={t('workspace.projects.repositoryCount', '{{count}} repositories or folders', {
        count: project.memberCount,
      })}
      canRemove={project.canManage && Boolean(onDeleteMultiRepoProject)}
      onRemove={() => onDeleteMultiRepoProject?.(project.id)}
      onOpen={() => onOpenMultiRepoProject?.(project.id)}
    />
  );

  const isEmpty = !isAnyLoading && totalCount === 0 && machineEntries.length === 0;
  const showEmptyStateActions = isEmpty && addProjectActions !== null;

  if (editingProject) {
    return (
      <div {...stylex.props(surface.container)}>
        <ProjectWindow
          key={editingProject.key}
          selection={editingProject}
          initialPage={initialProjectPage}
          onBack={() => setEditingProjectKey(null)}
          {...detailHandlers}
        />
      </div>
    );
  }

  return (
    <div {...stylex.props(surface.container)}>
      {inSettingsPane ? (
        // The pane names the page; the sources below say what it holds.
        <SettingsPageActions>
          {showEmptyStateActions ? null : addProjectActions}
        </SettingsPageActions>
      ) : (
        <div {...stylex.props(styles.pageHeader)}>
          <div {...stylex.props(styles.pageHeading)}>
            <h2 {...stylex.props(surface.pageTitle)}>{t('settings.tabs.projects', 'Projects')}</h2>
            <p {...stylex.props(styles.pageSubtitle)}>
              {t(
                'workspace.projects.settingsSubtitle',
                'Local folders, GitHub repositories and GitLab projects in this workspace.'
              )}
            </p>
          </div>
          {showEmptyStateActions ? null : addProjectActions}
        </div>
      )}

      {isAnyLoading && totalCount === 0 ? (
        <div {...stylex.props(styles.loading)}>
          <Spinner size="small" />
          {t('workspace.projects.loading', 'Loading local projects')}
        </div>
      ) : isEmpty ? (
        addProjectActions ? (
          <SettingsEmptyState
            title={t('workspace.projects.empty', 'No local projects yet')}
            description={
              inSettingsPane
                ? t(
                    'workspace.projects.settingsSubtitle',
                    'Local folders, GitHub repositories and GitLab projects in this workspace.'
                  )
                : undefined
            }
            action={addProjectActions}
          />
        ) : (
          <SettingsEmptyList>
            {t('workspace.projects.empty', 'No local projects yet')}
          </SettingsEmptyList>
        )
      ) : (
        /* Every source at once, each a section: its name above, its projects
             as the ruled rows of one card. Nothing is hidden behind a picked
             source, and a project opens its editor in place. */
        <div {...stylex.props(styles.sources)}>
          {machineEntries.map((machine) => {
            const rows =
              sections.find((section) => section.machineId === machine.machineId)?.rows ?? [];
            const gitlabProjects = onAddGitLabProject ? forMachine(machine.machineId) : [];
            const boundProjects = multiRepoProjects.filter(
              (project) => project.boundMachineId === machine.machineId
            );
            const isThisMachine = Boolean(localMachineId && machine.machineId === localMachineId);
            const online = machine.online || isThisMachine;
            const status = [
              isThisMachine
                ? t('workspace.projects.thisMachine', 'This machine')
                : online
                  ? t('workspace.machines.online', 'Online')
                  : t('workspace.machines.offline', 'Offline'),
              machine.sharedWithTeam ? t('workspace.projects.sharedBadge', 'Shared') : null,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <div
                key={machine.machineId}
                ref={(node) => {
                  if (node) sectionRefs.current.set(machine.machineId, node);
                  else sectionRefs.current.delete(machine.machineId);
                }}
              >
                <CompactSection
                  title={machine.machineName}
                  description={status}
                  boxed
                  headerRight={
                    <Button
                      type="button"
                      variant="ghost"
                      size="small"
                      onClick={() => onOpenMachineSettings?.(machine.machineId)}
                    >
                      {t('workspace.projects.machineSettings', 'Machine settings')}
                    </Button>
                  }
                >
                  {rows.length === 0 &&
                  boundProjects.length === 0 &&
                  gitlabProjects.length === 0 ? (
                    <p {...stylex.props(surface.cardNote)}>
                      {t(
                        'workspace.projects.machineEmpty',
                        'No folders added on this machine yet.'
                      )}
                    </p>
                  ) : (
                    rows.map((row) => (
                      <ProjectLine
                        key={row.key}
                        title={row.project.name}
                        icon={Folder}
                        caption={projectPathTail(row.project.rootPath)}
                        shared={isLocalProjectSharingEnabled(row.sharing)}
                        conversationCount={row.conversationCount}
                        removalState={localProjectRemovalStateByKey?.get(row.key) ?? null}
                        canRemove={canRemoveLocalProject?.(row) === true}
                        onRemove={() => onRequestRemoveLocalProject?.(row)}
                        onOpen={() => setEditingProjectKey(row.key)}
                      />
                    ))
                  )}
                  {gitlabProjects.map(({ instanceId, remoteRepo }) => (
                    <ProjectLine
                      key={JSON.stringify([instanceId, remoteRepo.repoPath])}
                      title={remoteRepo.repoPath}
                      icon={Gitlab}
                      caption={remoteRepo.baseUrl}
                      onOpen={() => onAddGitLabProject?.(machine.machineId, instanceId)}
                    />
                  ))}
                  {boundProjects.map(multiRepoLine)}
                </CompactSection>
              </div>
            );
          })}
          {anyMachineProjects.length > 0 ? (
            <CompactSection
              title={t('workspace.projects.anyMachineTitle', 'Any machine')}
              description={t(
                'workspace.projects.anyMachineHint',
                'Projects of several repositories; conversations run wherever a copy is available.'
              )}
              boxed
            >
              {anyMachineProjects.map(multiRepoLine)}
            </CompactSection>
          ) : null}
          {githubSections.map((section, index) => (
            <CompactSection
              key={section.owner}
              title={section.owner}
              description={t('chat.contextSwitch.github', 'GitHub')}
              boxed
              headerRight={
                index === 0 && onOpenGitHubSettings ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    onClick={() => onOpenGitHubSettings()}
                  >
                    <Github {...stylex.props(styles.buttonIcon)} />
                    {t('workspace.projects.manageInGithubSettings', 'Manage GitHub connection')}
                  </Button>
                ) : null
              }
            >
              {section.rows.map((row) => (
                <ProjectLine
                  key={row.key}
                  title={row.name}
                  icon={Github}
                  privateRepo={row.private}
                  onOpen={() => setEditingProjectKey(row.key)}
                />
              ))}
            </CompactSection>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A project as one line of its source's card: its name, where it lives, what
 * is true of it, and the way into its editor. The whole line opens it; the
 * trailing menu holds the one destructive action.
 */
function ProjectLine({
  title,
  icon: Icon,
  caption,
  shared = false,
  privateRepo = false,
  conversationCount,
  removalState = null,
  canRemove = false,
  onRemove,
  onOpen,
}: {
  readonly title: string;
  readonly icon: LucideIcon;
  /** Where it lives, when its section does not already say. */
  readonly caption?: string;
  readonly shared?: boolean;
  readonly privateRepo?: boolean;
  readonly conversationCount?: number;
  readonly removalState?: LocalProjectRemovalState | null;
  readonly canRemove?: boolean;
  readonly onRemove?: () => void;
  readonly onOpen: () => void;
}) {
  const { t } = useTranslation();
  const removalLabel =
    removalState === 'waiting_for_device'
      ? t('sidebar.localProjects.remove.waitingForDevice', 'Waiting for device…')
      : removalState === 'removing'
        ? t('sidebar.localProjects.remove.removing', 'Removing…')
        : null;
  const meta = [
    removalLabel,
    shared ? t('workspace.projects.sharedBadge', 'Shared') : null,
    privateRepo ? t('workspace.projects.privateRepo', 'Private') : null,
    conversationCount != null && conversationCount > 0
      ? t('workspace.projects.conversationCount', '{{count}} conversations', {
          count: conversationCount,
        })
      : null,
  ].filter(Boolean);
  return (
    <div {...stylex.props(styles.line, surface.pressableLine)}>
      <button type="button" onClick={onOpen} {...stylex.props(styles.lineButton)}>
        <span {...stylex.props(styles.lineText)}>
          <span {...stylex.props(styles.lineTitle)}>
            <Icon aria-hidden="true" {...stylex.props(styles.editorTitleIcon)} />
            <span {...stylex.props(styles.lineName)}>{title}</span>
          </span>
          {caption ? <span {...stylex.props(styles.lineCaption)}>{caption}</span> : null}
        </span>
        {meta.length > 0 ? (
          <span {...stylex.props(styles.lineMeta)}>{meta.join(' · ')}</span>
        ) : null}
        {removalState === 'removing' ? <Spinner size="small" /> : null}
        <ChevronRight aria-hidden="true" {...stylex.props(styles.lineChevron)} />
      </button>
      {canRemove && onRemove && !removalLabel ? (
        <Menu.Root>
          <Menu.Trigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="small"
                icon
                aria-label={t('sessions.moreActions', 'More actions')}
              />
            }
          >
            <Ellipsis {...stylex.props(styles.glyph)} />
          </Menu.Trigger>
          <Menu.Content align="end">
            <Menu.Item tone="destructive" onClick={() => onRemove()}>
              {t('workspace.projects.delete', 'Delete project')}
            </Menu.Item>
          </Menu.Content>
        </Menu.Root>
      ) : null}
    </div>
  );
}

function ProjectAddMenu({
  onAddLocalProject,
  onAddGitHubProject,
  onAddGitLabProject,
  onCreateMultiRepoProject,
  size,
  variant,
}: {
  readonly onAddLocalProject?: () => void;
  readonly onAddGitHubProject?: () => void;
  readonly onAddGitLabProject?: () => void;
  readonly onCreateMultiRepoProject?: () => void;
  readonly size?: ButtonProps['size'];
  readonly variant?: ButtonProps['variant'];
}) {
  const { t } = useTranslation();
  const label = t('workspace.projects.addProjectMenu', 'Add project');
  // Like every catalog's add action, it names what it adds. With one way in it
  // is that way; a menu of one item would be a second click for nothing. The
  // folder dialog asks which machine, so a source needs no add of its own.
  if (
    onAddLocalProject &&
    !onAddGitHubProject &&
    !onAddGitLabProject &&
    !onCreateMultiRepoProject
  ) {
    return (
      <Button
        type="button"
        variant={variant ?? 'ghost'}
        size={size ?? 'small'}
        onClick={() => onAddLocalProject()}
      >
        <Plus {...stylex.props(styles.buttonIcon)} />
        {label}
      </Button>
    );
  }
  return (
    <Menu.Root>
      <Menu.Trigger
        render={<Button type="button" variant={variant ?? 'ghost'} size={size ?? 'small'} />}
      >
        <Plus {...stylex.props(styles.buttonIcon)} />
        {label}
      </Menu.Trigger>
      <Menu.Content align="end">
        {onAddLocalProject ? (
          <Menu.Item icon={FolderPlus} onClick={() => onAddLocalProject()}>
            <span {...stylex.props(styles.menuText)}>
              <span>{t('chat.contextSwitch.addProject', 'Add a folder')}</span>
              <span {...stylex.props(styles.menuHint)}>
                {t(
                  'chat.contextSwitch.addLocalProjectHint',
                  'Browse the machine and pick a folder'
                )}
              </span>
            </span>
          </Menu.Item>
        ) : null}
        {onAddGitHubProject ? (
          <Menu.Item icon={Github} onClick={() => onAddGitHubProject()}>
            <span {...stylex.props(styles.menuText)}>
              <span>{t('chat.contextSwitch.addGitHubRepo', 'Add a GitHub repository')}</span>
              <span {...stylex.props(styles.menuHint)}>
                {t('chat.contextSwitch.addGitHubRepoHint', 'Connect a GitHub repository')}
              </span>
            </span>
          </Menu.Item>
        ) : null}
        {onAddGitLabProject ? (
          <Menu.Item icon={Gitlab} onClick={onAddGitLabProject}>
            {t('settings.gitHosts.addProject', 'Add a GitLab project')}
          </Menu.Item>
        ) : null}
        {onCreateMultiRepoProject ? (
          <Menu.Item icon={Folders} onClick={() => onCreateMultiRepoProject()}>
            <span {...stylex.props(styles.menuText)}>
              <span>
                {t('workspace.projects.createMultiRepo', 'Several repositories or folders')}
              </span>
              <span {...stylex.props(styles.menuHint)}>
                {t(
                  'workspace.projects.createMultiRepoHint',
                  'One conversation works across all of them'
                )}
              </span>
            </span>
          </Menu.Item>
        ) : null}
      </Menu.Content>
    </Menu.Root>
  );
}

function ProjectWindow({
  selection,
  onBack,
  onRename,
  onSharedWithTeamChange,
  onSyncHistory,
  onImportHistory,
  onResolveHistoryConflict,
  onHistorySelectionChange,
  onWorktreeProjectViewChange,
  onWorktreeSetupChange,
  onWorktreeCleanupChange,
  onGithubWorktreeSetupChange,
  onGithubWorktreeCleanupChange,
  onOpenGitHubSettings,
  onOpenMcpSettings,
  onOpenAgentSettings,
  onOpenMachineSettings,
  canRemoveLocalProject,
  onRequestRemoveLocalProject,
  localProjectRemovalStateByKey,
  localMachineId,
  onlineMachineIds,
  initialPage,
}: {
  readonly selection: ProjectSettingsSelection;
  readonly onBack: () => void;
} & Omit<ProjectRowProps, 'row'> & {
    onGithubWorktreeSetupChange?: (
      row: GithubProjectSettingsRow,
      config: WorktreeSetupScriptConfig
    ) => Promise<void>;
    onGithubWorktreeCleanupChange?: (
      row: GithubProjectSettingsRow,
      config: WorktreeCleanupScriptConfig
    ) => Promise<void>;
    onOpenGitHubSettings?: (target?: { repoFullName?: string }) => void;
    onOpenMcpSettings?: (target?: { serverId?: McpServerId; machineId?: MachineId }) => void;
    onOpenAgentSettings?: (machineId: MachineId) => void;
    onOpenMachineSettings?: (machineId: MachineId) => void;
    canRemoveLocalProject?: (row: ProjectSettingsRow) => boolean;
    onRequestRemoveLocalProject?: (row: ProjectSettingsRow) => void;
    localProjectRemovalStateByKey?: ReadonlyMap<string, LocalProjectRemovalState>;
    localMachineId?: MachineId | null;
    onlineMachineIds?: ReadonlySet<MachineId>;
    initialPage?: ProjectWindowPage;
  }) {
  const { t } = useTranslation();
  const inSettingsPane = useInSettingsPane();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSecurity = useWorkspaceSecurityContext(workspaceId);
  const legacyQueriesEnabled = workspaceSecurity.mode === 'plaintext';
  const currentUserId = useAtomValue(userAtom)?.id ?? null;
  const isLocal = selection.kind === 'local';
  const localRow = selection.kind === 'local' ? selection.row : null;
  const githubRow = selection.kind === 'github' ? selection.row : null;
  const [page, setPage] = useState<ProjectWindowPage>(
    initialPage && (isLocal || initialPage !== 'conversations') ? initialPage : 'general'
  );
  useEffect(() => {
    if (initialPage && (isLocal || initialPage !== 'conversations')) {
      setPage(initialPage);
    }
  }, [initialPage, isLocal]);
  const viewedWorktreeProjectKey = page === 'worktree' ? (localRow?.key ?? null) : null;
  useEffect(() => {
    onWorktreeProjectViewChange?.(viewedWorktreeProjectKey);
    return () => onWorktreeProjectViewChange?.(null);
  }, [onWorktreeProjectViewChange, viewedWorktreeProjectKey]);

  const machineReachable = localRow
    ? (localMachineId != null && localRow.machineId === localMachineId) ||
      Boolean(onlineMachineIds?.has(localRow.machineId))
    : true;
  const removalState = localRow ? (localProjectRemovalStateByKey?.get(localRow.key) ?? null) : null;
  const skillsSource: ProjectSkillsSource | null = workspaceId
    ? localRow
      ? {
          kind: 'local',
          workspaceId,
          machineId: localRow.machineId,
          localProjectId: localRow.project.id,
        }
      : githubRow
        ? { kind: 'github', workspaceId, repoFullName: githubRow.repoFullName }
        : null
    : null;

  const historyCounts = useMemo(() => {
    const sessions = (localRow?.historyImports ?? []).flatMap(
      (state) => state.catalog?.sessions ?? []
    );
    return {
      available: sessions.filter((session) => historyStatusOf(session) === 'available').length,
      conflicts: sessions.filter((session) => historyStatusOf(session) === 'sync_conflict').length,
    };
  }, [localRow?.historyImports]);

  const pages: { id: ProjectWindowPage; label: string; count?: number; warn?: boolean }[] = [
    { id: 'general', label: t('workspace.projects.window.general', 'General') },
    { id: 'worktree', label: t('workspace.projects.window.worktree', 'Worktree') },
    { id: 'skills', label: t('workspace.projects.window.skills', 'Skills') },
    { id: 'defaultMcp', label: t('workspace.projects.window.defaultMcp', 'Default MCP') },
    ...(isLocal
      ? [
          {
            id: 'conversations' as const,
            label: t('workspace.projects.window.conversations', 'Conversations'),
            // What needs the person: conflicts first, else what waits to import.
            count: historyCounts.conflicts || historyCounts.available || undefined,
            warn: historyCounts.conflicts > 0,
          },
        ]
      : []),
  ];

  // Where the project lives, split so its last segment can be the lit part.
  const location = localRow?.project.rootPath ?? githubRow?.repoFullName ?? '';
  const trimmedLocation = location.replace(/[\\/]+$/, '');
  const locationCut = trimmedLocation.search(/[^\\/]+$/);
  const locationHead = locationCut > 0 ? trimmedLocation.slice(0, locationCut) : '';
  const locationTail = locationCut > 0 ? trimmedLocation.slice(locationCut) : trimmedLocation;

  const openMachineSettingsButton =
    localRow && onOpenMachineSettings ? (
      <Button
        type="button"
        variant="secondary"
        size="mini"
        onClick={() => onOpenMachineSettings(localRow.machineId)}
      >
        {t('workspace.projects.openMachineSettings', 'Open {{machine}} settings', {
          machine: localRow.machineName,
        })}
      </Button>
    ) : null;
  const offlineNote =
    localRow && !machineReachable ? (
      <div {...stylex.props(win.note, win.noteWithAction)}>
        <span>
          {t(
            'workspace.projects.selectedMachineOffline',
            '{{name}} is offline. Worktree setup and skills will load when it comes online.',
            { name: localRow.machineName }
          )}
        </span>
        {openMachineSettingsButton}
      </div>
    ) : null;

  // Only Conversations needs a lead: the other pages' tab names and their
  // editors' own descriptions already say what each holds.
  const pageDescription =
    page === 'conversations'
      ? t(
          'workspace.projects.window.conversationsDescription',
          'Bring conversations you had with an agent outside Lody into this workspace.'
        )
      : page === 'defaultMcp'
        ? t(
            'workspace.projects.window.defaultMcpDescription',
            'MCP servers new conversations in this project start with. You can still change them in the composer.'
          )
        : null;

  // Worktrees and branches of a project share one default: the target names
  // the project alone, never a branch or checkout.
  const defaultMcpTarget = useMemo<ProjectMcpDefaultTarget | null>(() => {
    if (!workspaceId) return null;
    if (localRow) {
      return {
        workspaceId,
        project: { kind: 'local', localProjectId: localRow.project.id },
        machineId: localRow.machineId,
      };
    }
    if (githubRow) {
      return {
        workspaceId,
        project: { kind: 'github', repoFullName: githubRow.repoFullName, branch: '' },
      };
    }
    return null;
  }, [githubRow, localRow, workspaceId]);
  const defaultMcpAccess = useMemo<ProjectMcpDefaultAccess>(
    () =>
      localRow
        ? {
            kind: 'local',
            currentUserId,
            machineOwnerUserId: localRow.machineOwnerUserId ?? null,
            workspaceMode: workspaceSecurity.mode,
          }
        : // A GitHub project is listed here only while its repository is
          // connected to the workspace.
          { kind: 'github', currentUserId, repoInWorkspace: githubRow != null },
    [currentUserId, githubRow, localRow, workspaceSecurity.mode]
  );

  const projectName = localRow?.project.name ?? githubRow?.name ?? '';
  const projectMeta = (
    <span {...stylex.props(win.headMeta)}>
      <span {...stylex.props(win.headPath)} title={location}>
        <span {...stylex.props(win.headPathDim)}>{locationHead}</span>
        {locationTail}
      </span>
      {localRow ? (
        <>
          <span aria-hidden="true" {...stylex.props(win.headSep)}>
            ·
          </span>
          <span
            aria-hidden="true"
            {...stylex.props(win.statusDot, machineReachable && win.statusDotOnline)}
          />
          <span {...stylex.props(win.headMachine)}>
            {onOpenMachineSettings ? (
              <Button
                type="button"
                variant="link"
                size="mini"
                onClick={() => onOpenMachineSettings(localRow.machineId)}
              >
                {localRow.machineName}
              </Button>
            ) : (
              localRow.machineName
            )}{' '}
            ·{' '}
            {machineReachable
              ? t('workspace.machines.online', 'Online')
              : t('workspace.machines.offline', 'Offline')}
          </span>
        </>
      ) : (
        <>
          <span aria-hidden="true" {...stylex.props(win.headSep)}>
            ·
          </span>
          <span {...stylex.props(win.headMachine)}>
            {githubRow?.private
              ? t('workspace.projects.privateRepo', 'Private')
              : t('workspace.projects.window.public', 'Public')}
          </span>
        </>
      )}
    </span>
  );

  return (
    <Tooltip.Provider delay={200}>
      <div {...stylex.props(settingsFlat, win.window)}>
        {inSettingsPane ? (
          <>
            <SettingsPageBreadcrumb label={projectName} onBack={onBack} />
            <SettingsPageLead>{projectMeta}</SettingsPageLead>
          </>
        ) : (
          <header {...stylex.props(win.head)}>
            <div {...stylex.props(win.backRow)}>
              <Button
                type="button"
                variant="ghost"
                size="small"
                xstyle={win.backBtn}
                onClick={onBack}
              >
                <ArrowLeft {...stylex.props(styles.buttonIcon)} />
                {t('settings.tabs.projects', 'Projects')}
              </Button>
            </div>
            <h2 {...stylex.props(win.headName)} title={projectName}>
              {projectName}
            </h2>
            {projectMeta}
          </header>
        )}

        <SettingsLineTabs tabs={pages} current={page} onChange={setPage} ruled />

        <section {...stylex.props(win.main)}>
          {pageDescription ? <p {...stylex.props(win.pageDescription)}>{pageDescription}</p> : null}

          {page === 'conversations' && localRow ? (
            <ConversationsPage
              row={localRow}
              onOpenAgentSettings={onOpenAgentSettings}
              onSyncHistory={onSyncHistory}
              onImportHistory={onImportHistory}
              onResolveHistoryConflict={onResolveHistoryConflict}
              onHistorySelectionChange={onHistorySelectionChange}
            />
          ) : (
            <div {...stylex.props(win.pageBody)}>
              {page === 'general' && workspaceId && localRow && (
                <ProjectPluginSettings
                  workspaceId={workspaceId}
                  machineId={localRow.machineId}
                  projectId={localRow.project.id}
                />
              )}
              {page === 'general' && localRow ? (
                <>
                  {offlineNote}
                  <CompactSection>
                    {onRename ? (
                      <CompactRow label={t('workspace.projects.name', 'Name')}>
                        <div {...stylex.props(win.nameInput)}>
                          <LocalProjectNameField
                            project={localRow.project}
                            disabled={removalState != null}
                            onRename={(name) => onRename(localRow, name)}
                          />
                        </div>
                      </CompactRow>
                    ) : null}
                    <CompactRow
                      label={t('workspace.projects.window.folder', 'Folder')}
                      helper={<span {...stylex.props(win.mono)}>{localRow.project.rootPath}</span>}
                    >
                      <Button
                        type="button"
                        variant="secondary"
                        size="small"
                        onClick={() => copyProjectPath(localRow.project.rootPath, t)}
                      >
                        {t('sessions.copyPath', 'Copy path')}
                      </Button>
                      {getIpcServices() ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="small"
                          onClick={() => revealProjectPath(localRow.project.rootPath, t)}
                        >
                          {t('sidebar.localProjects.reveal', 'Reveal in file manager')}
                        </Button>
                      ) : null}
                    </CompactRow>
                  </CompactSection>
                  <ProjectShareControl
                    row={localRow}
                    ordinarySharing={legacyQueriesEnabled}
                    onSharedWithTeamChange={onSharedWithTeamChange}
                    onOpenMachineSettings={onOpenMachineSettings}
                  />
                  {canRemoveLocalProject?.(localRow) && onRequestRemoveLocalProject ? (
                    // The header already names the machine and whether it is
                    // online; a pending removal is said where the removal is.
                    <CompactSection tone="danger">
                      <CompactRow
                        label={t('workspace.projects.delete', 'Delete project')}
                        helper={
                          removalState === 'waiting_for_device'
                            ? t(
                                'sidebar.localProjects.remove.waitingForDevice',
                                'Waiting for device…'
                              )
                            : removalState === 'removing'
                              ? t('sidebar.localProjects.remove.removing', 'Removing…')
                              : t(
                                  'sidebar.localProjects.remove.originalDirectorySafe',
                                  'Lody never deletes the original project folder or its files.'
                                )
                        }
                      >
                        <Button
                          type="button"
                          variant="destructive"
                          size="small"
                          disabled={removalState != null}
                          onClick={() => onRequestRemoveLocalProject(localRow)}
                        >
                          {t('workspace.projects.delete', 'Delete project')}
                        </Button>
                      </CompactRow>
                    </CompactSection>
                  ) : null}
                </>
              ) : null}

              {page === 'general' && githubRow ? (
                <CompactSection>
                  <CompactRow
                    label={t('workspace.projects.window.repository', 'Repository')}
                    helper={<span {...stylex.props(win.mono)}>{githubRow.repoFullName}</span>}
                  >
                    {onOpenGitHubSettings ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="small"
                        onClick={() =>
                          onOpenGitHubSettings({ repoFullName: githubRow.repoFullName })
                        }
                      >
                        {t('workspace.projects.manageInGithubSettings', 'Manage GitHub connection')}
                      </Button>
                    ) : null}
                  </CompactRow>
                </CompactSection>
              ) : null}

              {page === 'worktree' ? (
                <>
                  {offlineNote}
                  <CompactSection>
                    <div {...stylex.props(styles.cardLine)}>
                      {localRow ? (
                        <WorktreeSetupEditor
                          phase="setup"
                          config={localRow.worktreeSetup}
                          shell={localRow.shell}
                          isLoading={machineReachable && localRow.isWorktreeSetupLoading}
                          isSaving={localRow.isWorktreeSetupSaving}
                          errorMessage={
                            machineReachable &&
                            !isUnreachableMachineError(localRow.worktreeSetupError)
                              ? localRow.worktreeSetupError
                              : null
                          }
                          onSave={
                            machineReachable
                              ? (config) => onWorktreeSetupChange?.(localRow, config)
                              : undefined
                          }
                        />
                      ) : githubRow ? (
                        <WorktreeSetupEditor
                          phase="setup"
                          config={githubRow.worktreeSetup}
                          isSaving={githubRow.isWorktreeSetupSaving}
                          errorMessage={githubRow.worktreeSetupError}
                          onSave={(config) => onGithubWorktreeSetupChange?.(githubRow, config)}
                        />
                      ) : null}
                    </div>
                  </CompactSection>
                  <CompactSection>
                    <div {...stylex.props(styles.cardLine)}>
                      {localRow ? (
                        <WorktreeSetupEditor
                          phase="cleanup"
                          config={localRow.worktreeCleanup}
                          shell={localRow.shell}
                          isLoading={machineReachable && localRow.isWorktreeCleanupLoading}
                          isSaving={localRow.isWorktreeCleanupSaving}
                          errorMessage={
                            machineReachable &&
                            !isUnreachableMachineError(localRow.worktreeCleanupError)
                              ? localRow.worktreeCleanupError
                              : null
                          }
                          onSave={
                            machineReachable
                              ? (config) => onWorktreeCleanupChange?.(localRow, config)
                              : undefined
                          }
                        />
                      ) : githubRow ? (
                        <WorktreeSetupEditor
                          phase="cleanup"
                          config={githubRow.worktreeCleanup}
                          isSaving={githubRow.isWorktreeCleanupSaving}
                          errorMessage={githubRow.worktreeCleanupError}
                          onSave={(config) => onGithubWorktreeCleanupChange?.(githubRow, config)}
                        />
                      ) : null}
                    </div>
                  </CompactSection>
                </>
              ) : null}

              {page === 'skills' ? (
                localRow && !machineReachable ? (
                  <CompactSection>
                    <div {...stylex.props(surface.cardNote, win.noteWithAction)}>
                      <span>
                        {t(
                          'workspace.projects.machineUnreachable',
                          'This machine isn’t connected. Worktree setup and skills will load when it comes online.'
                        )}
                      </span>
                      {openMachineSettingsButton}
                    </div>
                  </CompactSection>
                ) : (
                  <CompactSection>
                    <div {...stylex.props(styles.cardLine)}>
                      <ProjectSkillsTab
                        source={skillsSource}
                        machineId={localRow?.machineId}
                        machineName={localRow?.machineName}
                        onOpenMachineSettings={onOpenMachineSettings}
                        onOpenWorktreeSetup={githubRow ? () => setPage('worktree') : undefined}
                      />
                    </div>
                  </CompactSection>
                )
              ) : null}

              {page === 'defaultMcp' && defaultMcpTarget ? (
                <ProjectDefaultMcpTab
                  key={`${defaultMcpTarget.workspaceId}:${localRow?.key ?? githubRow?.key ?? ''}`}
                  target={defaultMcpTarget}
                  access={defaultMcpAccess}
                  onManageMcp={
                    onOpenMcpSettings
                      ? (target) =>
                          onOpenMcpSettings({
                            machineId: localRow?.machineId,
                            serverId: target?.serverId,
                          })
                      : undefined
                  }
                />
              ) : null}
            </div>
          )}
        </section>
      </div>
    </Tooltip.Provider>
  );
}

type ProjectWindowPage = 'general' | 'worktree' | 'skills' | 'defaultMcp' | 'conversations';

/**
 * The window's views: words with a line under the current one that travels to
 * the next. They are the top of the window's hierarchy, so they are not the
 * tray strips the pages use for their own choices (agent, state) — a strip over
 * a strip reads as one level.
 */
type HistoryStatus = 'available' | 'imported' | 'sync_conflict';
type HistoryFilter = 'all' | HistoryStatus;

const historyStatusOf = (session: LocalProjectHistoryCatalogItem): HistoryStatus =>
  session.status === 'imported' || session.status === 'sync_conflict'
    ? session.status
    : 'available';

/**
 * A project's conversations in another agent's history, at any size: one
 * agent at a time, found by search and narrowed by state, the list windowed so
 * five thousand scroll like five. "Select all" means what is shown, and the
 * import states how many it will bring in.
 */
function ConversationsPage({
  row,
  onOpenAgentSettings,
  onSyncHistory,
  onImportHistory,
  onResolveHistoryConflict,
  onHistorySelectionChange,
}: Pick<
  ProjectRowProps,
  | 'row'
  | 'onSyncHistory'
  | 'onImportHistory'
  | 'onResolveHistoryConflict'
  | 'onHistorySelectionChange'
> & { onOpenAgentSettings?: (machineId: MachineId) => void }) {
  const { t, i18n } = useTranslation();
  const localeObj: Locale = getDateFnsLocale(i18n.resolvedLanguage ?? i18n.language);
  const intlLocale = toIntlLocale(i18n.resolvedLanguage ?? i18n.language);
  const states = row.historyImports.filter((state) => state.canSync || state.catalog);
  const [providerKey, setProviderKey] = useState<string | null>(states[0]?.providerKey ?? null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<HistoryFilter>('all');
  const [conflictToResolve, setConflictToResolve] = useState<LocalProjectHistoryCatalogItem | null>(
    null
  );
  const state = states.find((entry) => entry.providerKey === providerKey) ?? states[0] ?? null;

  const catalogSessions = state?.catalog?.sessions;
  const sessions = useMemo(() => catalogSessions ?? [], [catalogSessions]);
  const counts = useMemo(() => {
    const byStatus = { available: 0, imported: 0, sync_conflict: 0 };
    for (const session of sessions) byStatus[historyStatusOf(session)] += 1;
    return byStatus;
  }, [sessions]);
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return sessions.filter(
      (session) =>
        (filter === 'all' || historyStatusOf(session) === filter) &&
        (!needle || session.title.toLowerCase().includes(needle))
    );
  }, [sessions, query, filter]);

  if (!state) {
    return (
      <div {...stylex.props(win.pageBody)}>
        <div {...stylex.props(win.empty)}>
          <p {...stylex.props(win.emptyText)}>
            {t(
              'workspace.projects.historySyncEmptyHint',
              'No agents detected on this machine yet. Conversation sync becomes available once an ACP agent has run here.'
            )}
          </p>
          {onOpenAgentSettings ? (
            <Button
              type="button"
              variant="secondary"
              size="small"
              onClick={() => onOpenAgentSettings(row.machineId)}
            >
              {t('workspace.projects.configureAgents', 'Configure agents')}
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  const providerLabel = state.providerLabel ?? getHistoryProviderLabel(state.provider);
  const selected = new Set(state.selectedSessionIds);
  const canManage = state.canSync && !state.isImporting;
  const shownSelectable = canManage
    ? shown.filter((session) => historyStatusOf(session) === 'available')
    : [];
  const allShownSelected =
    shownSelectable.length > 0 &&
    shownSelectable.every((session) => selected.has(session.acpSessionId));
  const someShownSelected = shownSelectable.some((session) => selected.has(session.acpSessionId));
  const setSelection = (ids: Iterable<string>) =>
    onHistorySelectionChange?.(row, state.provider, [...new Set(ids)]);
  const toggle = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelection(next);
  };
  const toggleShown = () => {
    const next = new Set(selected);
    for (const session of shownSelectable) {
      if (allShownSelected) next.delete(session.acpSessionId);
      else next.add(session.acpSessionId);
    }
    setSelection(next);
  };
  const sync = () => void onSyncHistory?.(row, state.provider);
  const lastListed =
    typeof state.catalog?.lastListedAt === 'number' ? new Date(state.catalog.lastListedAt) : null;
  const failures = state.syncSummary
    ? getVisibleLocalProjectHistoryFailures(state.syncSummary)
    : null;
  const syncButton = state.canSync ? (
    <Button
      type="button"
      variant="secondary"
      size="small"
      disabled={state.isSyncing || state.isImporting || !onSyncHistory}
      onClick={sync}
    >
      {state.isSyncing ? (
        <Spinner size="small" />
      ) : (
        <RefreshCw {...stylex.props(styles.buttonIcon)} />
      )}
      {state.catalog
        ? t('workspace.projects.syncHistoryAgain', 'Sync again')
        : t('workspace.projects.syncHistory', 'Sync')}
    </Button>
  ) : null;

  return (
    <div {...stylex.props(win.conversations)}>
      <div {...stylex.props(win.sourceRow)}>
        {states.length > 1 ? (
          <div {...stylex.props(win.hug)}>
            <Tabs.Root
              value={state.providerKey}
              onValueChange={(value) => setProviderKey(String(value))}
            >
              <Tabs.List size="small">
                {states.map((entry) => (
                  <Tabs.Tab key={entry.providerKey} value={entry.providerKey}>
                    <AgentIcon
                      cliType={entry.provider.cliType}
                      agentType={entry.provider.agentType}
                      className={stylex.props(win.agentGlyph).className}
                    />
                    {entry.providerLabel ?? getHistoryProviderLabel(entry.provider)}
                  </Tabs.Tab>
                ))}
              </Tabs.List>
            </Tabs.Root>
          </div>
        ) : null}
        {sessions.length > 0 ? (
          <div {...stylex.props(win.toolbarEnd)}>
            <span {...stylex.props(win.status)}>
              {lastListed
                ? t('workspace.projects.historyLastSynced', {
                    defaultValue: 'Last synced {{relative}}',
                    relative: formatDistanceToNow(lastListed, {
                      addSuffix: true,
                      locale: localeObj,
                    }),
                  })
                : t('workspace.projects.historyNotSyncedYet', 'Not synced yet')}
            </span>
            {syncButton}
          </div>
        ) : null}
      </div>

      {sessions.length === 0 ? (
        <div {...stylex.props(win.empty)}>
          <p {...stylex.props(win.emptyText)}>
            {state.catalog
              ? t('workspace.projects.historyEmptyHint', {
                  defaultValue:
                    'Start a conversation for this project in {{provider}}, then sync again.',
                  provider: providerLabel,
                })
              : t('workspace.projects.historyInitialSyncHint', {
                  defaultValue:
                    "Find this project's conversations in {{provider}}, then choose which ones to import.",
                  provider: providerLabel,
                })}
          </p>
          {syncButton}
          {state.errorMessage ? <p {...stylex.props(win.error)}>{state.errorMessage}</p> : null}
        </div>
      ) : (
        <>
          <div {...stylex.props(win.toolbar)}>
            <div {...stylex.props(win.search)}>
              <Input
                size="small"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t(
                  'workspace.projects.history.searchPlaceholder',
                  'Search conversations'
                )}
                leading={<Search aria-hidden="true" {...stylex.props(styles.buttonIcon)} />}
              />
            </div>
            <Tabs.Root value={filter} onValueChange={(value) => setFilter(value as HistoryFilter)}>
              <Tabs.List size="small">
                <Tabs.Tab value="all">
                  {t('workspace.projects.history.filterAll', 'All')} {sessions.length}
                </Tabs.Tab>
                <Tabs.Tab value="available">
                  {t('workspace.projects.history.filterAvailable', 'To import')} {counts.available}
                </Tabs.Tab>
                <Tabs.Tab value="imported">
                  {t('workspace.projects.history.filterImported', 'Imported')} {counts.imported}
                </Tabs.Tab>
                {counts.sync_conflict > 0 ? (
                  <Tabs.Tab value="sync_conflict">
                    {t('workspace.projects.history.filterConflicts', 'Conflicts')}{' '}
                    {counts.sync_conflict}
                  </Tabs.Tab>
                ) : null}
              </Tabs.List>
            </Tabs.Root>
          </div>

          {state.errorMessage || state.syncSummary ? (
            <div {...stylex.props(win.report, Boolean(state.errorMessage) && win.reportError)}>
              {state.errorMessage ?? formatHistorySyncSummary(state.syncSummary!, t)}
              {failures && failures.failures.length > 0 ? (
                <ul {...stylex.props(styles.failureList)}>
                  {failures.failures.map((failure) => (
                    <li key={failure.acpSessionId} {...stylex.props(styles.breakWords)}>
                      {failure.acpSessionId}: {failure.message}
                    </li>
                  ))}
                  {failures.remaining > 0 ? (
                    <li>
                      {t('workspace.projects.historySyncMoreFailures', {
                        defaultValue: '{{count}} more failures',
                        count: failures.remaining,
                      })}
                    </li>
                  ) : null}
                </ul>
              ) : null}
            </div>
          ) : null}

          <div {...stylex.props(...settingsRecordsCard, win.listCard)}>
            <div {...stylex.props(win.listHead)}>
              <label {...stylex.props(win.selectShown)}>
                <Checkbox
                  checked={allShownSelected}
                  indeterminate={someShownSelected && !allShownSelected}
                  disabled={shownSelectable.length === 0}
                  onCheckedChange={toggleShown}
                />
                {t('workspace.projects.history.selectShown', 'Select all {{count}} shown', {
                  count: shownSelectable.length,
                })}
              </label>
              <Button
                type="button"
                variant="primary"
                size="small"
                disabled={selected.size === 0 || !canManage || !onImportHistory}
                onClick={() => void onImportHistory?.(row, state.provider)}
              >
                {state.isImporting ? <Spinner size="small" /> : null}
                {selected.size > 0
                  ? t('workspace.projects.history.importCount', 'Import {{count}}', {
                      count: selected.size,
                    })
                  : t('workspace.projects.importSelectedHistory', 'Import')}
              </Button>
            </div>
            {shown.length === 0 ? (
              <p {...stylex.props(surface.cardNote, surface.lineRuled)}>
                {t('workspace.projects.history.noMatches', 'No conversations match.')}
              </p>
            ) : (
              <div
                {...stylex.props(win.listViewport, surface.lineRuled)}
                style={{ height: `min(${Math.max(shown.length, 1) * 60}px, 420px, 50vh)` }}
              >
                <VList {...withClassName(stylex.props(win.list), SCROLLBAR_CLASS)}>
                  {shown.map((session, index) => {
                    const status = historyStatusOf(session);
                    const selectable = status === 'available' && canManage;
                    const isSelected = selected.has(session.acpSessionId);
                    const resolving = state.resolvingSessionIds.includes(session.acpSessionId);
                    const updated = parseHistoryUpdatedAt(session.updatedAt);
                    return (
                      <div
                        key={session.acpSessionId}
                        role="checkbox"
                        aria-checked={status === 'imported' || isSelected}
                        aria-disabled={!selectable}
                        tabIndex={selectable ? 0 : -1}
                        onClick={() => selectable && toggle(session.acpSessionId)}
                        onKeyDown={(event) => {
                          if (!selectable) return;
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            toggle(session.acpSessionId);
                          }
                        }}
                        {...stylex.props(
                          win.session,
                          index > 0 && surface.lineRuled,
                          selectable && surface.pressableLine
                        )}
                      >
                        <Checkbox
                          checked={status === 'imported' || isSelected}
                          disabled={!selectable}
                          tabIndex={-1}
                          onClick={(event) => event.stopPropagation()}
                          onCheckedChange={() => selectable && toggle(session.acpSessionId)}
                        />
                        <span {...stylex.props(win.sessionText)}>
                          <span {...stylex.props(win.sessionTitle)}>{session.title}</span>
                          <span
                            {...stylex.props(win.sessionTime)}
                            title={updated ? updated.toLocaleString(intlLocale) : undefined}
                          >
                            {formatHistoryUpdatedAt(session.updatedAt, localeObj, t)}
                          </span>
                        </span>
                        {status === 'imported' ? (
                          <Badge>{t('workspace.projects.historyImported', 'Imported')}</Badge>
                        ) : null}
                        {status === 'sync_conflict' ? (
                          <span {...stylex.props(win.conflict)}>
                            <Badge tone="danger">
                              {t('workspace.projects.historyConflict', 'Conflict')}
                            </Badge>
                            <Button
                              type="button"
                              variant="ghost"
                              size="small"
                              disabled={
                                resolving ||
                                !state.canSync ||
                                state.isSyncing ||
                                state.isImporting ||
                                !session.importedSessionId ||
                                !onResolveHistoryConflict
                              }
                              onClick={(event) => {
                                event.stopPropagation();
                                setConflictToResolve(session);
                              }}
                            >
                              {resolving ? <Spinner size="small" /> : null}
                              {t('workspace.projects.resolveHistoryConflict', 'Re-import')}
                            </Button>
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </VList>
              </div>
            )}
          </div>
        </>
      )}

      <AlertDialog.Root
        open={conflictToResolve !== null}
        onOpenChange={(open) => {
          if (!open) setConflictToResolve(null);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('workspace.projects.resolveHistoryConflictTitle', 'Re-import conversation?')}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t('workspace.projects.resolveHistoryConflictConfirm', {
                defaultValue:
                  'Re-import this conversation from {{provider}}? This replaces the current imported history with the latest source history and may discard local-only turns.',
                provider: providerLabel,
              })}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel', 'Cancel')}</AlertDialog.Cancel>
            <AlertDialog.Action
              variant="destructive"
              onClick={() => {
                const session = conflictToResolve;
                setConflictToResolve(null);
                if (session) void onResolveHistoryConflict?.(row, state.provider, session);
              }}
            >
              {t('workspace.projects.resolveHistoryConflict', 'Re-import')}
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </div>
  );
}

/** In-pane project detail layout: breadcrumb/header, line tabs, and active page. */
const win = stylex.create({
  nameInput: { width: 'min(280px, 100%)' },
  window: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    width: '100%',
    minWidth: 0,
  },
  backRow: { display: 'flex', alignItems: 'center' },
  backBtn: { marginInlineStart: `calc(-1 * ${space[2]})` },
  head: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    minWidth: 0,
  },
  headName: {
    margin: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.titleSize,
    fontWeight: type.titleWeight,
    lineHeight: uiText.titleLeading,
    letterSpacing: uiText.headingTracking,
    color: colors.label,
  },
  headMeta: {
    display: 'inline-flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: '6px',
    minWidth: 0,
    maxWidth: '100%',
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  headPath: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontFamily: MONO,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.label,
  },
  headPathDim: { color: colors.tertiaryLabel },
  headSep: { flexShrink: 0, color: colors.tertiaryLabel },
  headMachine: { flexShrink: 0, whiteSpace: 'nowrap' },
  statusDot: {
    flexShrink: 0,
    width: '6px',
    height: '6px',
    borderRadius: sharedRadius.full,
    backgroundColor: colors.tertiaryLabel,
  },
  statusDotOnline: { backgroundColor: colors.success },
  main: { display: 'flex', flexDirection: 'column', gap: space[4], minWidth: 0 },
  pageDescription: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  pageBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    minWidth: 0,
  },
  note: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  noteWithAction: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: space[1],
  },
  mono: { fontFamily: MONO, overflowWrap: 'anywhere' },
  shareWarningHelper: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[1.5],
  },

  conversations: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[3],
    minWidth: 0,
  },
  agentGlyph: { width: '14px', height: '14px' },
  /** A strip hugs its tabs instead of taking the column. */
  hug: { display: 'flex', alignSelf: 'flex-start' },
  toolbar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  search: { width: '220px', maxWidth: '100%' },
  /** Which agent's history, and when it was last read, with the way to re-read it. */
  sourceRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  toolbarEnd: { display: 'flex', alignItems: 'center', gap: space[2], marginInlineStart: 'auto' },
  status: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
    whiteSpace: 'nowrap',
  },
  report: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
    paddingInline: space[3],
    paddingBlock: space[2],
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 3%)`,
    borderRadius: radius.medium,
    cornerShape: corner.shape,
  },
  reportError: { color: colors.destructive },
  listCard: { display: 'flex', flexDirection: 'column', minWidth: 0 },
  listHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  selectShown: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
    cursor: 'pointer',
  },
  listViewport: { minWidth: 0, minHeight: '60px' },
  list: { height: '100%' },
  session: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    paddingInline: space[4],
    paddingBlock: '8px',
    cursor: 'default',
    outlineStyle: 'none',
  },
  sessionText: { display: 'flex', flexDirection: 'column', gap: '2px', flexGrow: 1, minWidth: 0 },
  sessionTitle: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    lineHeight: uiText.bodyLeading,
    color: colors.label,
  },
  sessionTime: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.tertiaryLabel,
  },
  conflict: { display: 'inline-flex', alignItems: 'center', gap: space[1], flexShrink: 0 },
  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    justifyContent: 'center',
    gap: space[3],
    flexGrow: 1,
    minHeight: '200px',
    textAlign: 'center',
  },
  emptyText: {
    margin: 0,
    maxWidth: '380px',
    fontSize: uiText.subheadlineSize,
    lineHeight: uiText.subheadlineLeading,
    color: colors.secondaryLabel,
  },
  error: {
    margin: 0,
    maxWidth: '420px',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.destructive,
  },
});

function isUnreachableMachineError(message: string | null | undefined): boolean {
  if (!message) return false;
  return (
    message.includes('machine_rpc_unavailable') || message.includes('CLI is not accepting RPC')
  );
}

function copyProjectPath(path: string, t: TFunction) {
  void copyTextToClipboard(path)
    .then(() => toast.success(t('sessions.pathCopied', 'Path copied to clipboard')))
    .catch(() => toast.error(t('sessions.copyFailed', 'Unable to copy')));
}

function revealProjectPath(path: string, t: TFunction) {
  const services = getIpcServices();
  if (!services) {
    copyProjectPath(path, t);
    return;
  }
  void services.app.revealLocalPath(path).then((result) => {
    if (!result.revealed) {
      toast.error(t('sessions.fileActions.revealFailed', 'Could not reveal that file.'));
    }
  });
}

export function ProjectShareControl({
  row,
  ordinarySharing = true,
  onSharedWithTeamChange,
  onOpenMachineSettings,
}: {
  readonly row: ProjectSettingsRow;
  readonly ordinarySharing?: boolean;
  readonly onSharedWithTeamChange?: (
    row: ProjectSettingsRow,
    sharedWithTeam: boolean
  ) => Promise<void>;
  readonly onOpenMachineSettings?: (machineId: MachineId) => void;
}) {
  const { t } = useTranslation();
  // Sharing is a cloud team surface; hide the control entirely on the local
  // (open-source) platform or encrypted workspaces (which use E2EE machine sharing).
  const teamSharingAvailable = useAppCapability('teamSharing');

  if (!teamSharingAvailable || !ordinarySharing) {
    return null;
  }

  const toggleLabel = t('workspace.projects.shareToggle', 'Share project with team');
  if (row.sharing.kind === 'workspace_cloud_shared') {
    return (
      <CompactSection>
        <CompactRow
          label={toggleLabel}
          helper={t(
            'workspace.projects.shareCloudMachineAlwaysShared',
            'Folders on a workspace cloud machine are open to all workspace members.'
          )}
        >
          <CloudMachineSharedBadge />
        </CompactRow>
      </CompactSection>
    );
  }
  const { sharing } = row;
  const isToggleable = sharing.kind === 'toggleable';
  const isUpdating = isToggleable && sharing.isUpdating;
  const machineName = row.machineName;
  const machinePrivate = !sharing.machineSharedWithTeam;
  const blockedByPrivateMachine = isToggleable && sharing.sharedWithTeam && machinePrivate;

  const statusBadge = !isToggleable ? null : blockedByPrivateMachine ? (
    <Badge tone="warning" icon={<AlertCircle {...stylex.props(styles.glyph)} aria-hidden="true" />}>
      {t('workspace.projects.shareState.machinePrivate', 'Machine private')}
    </Badge>
  ) : sharing.sharedWithTeam ? (
    <Badge tone="success" icon={<Users {...stylex.props(styles.glyph)} aria-hidden="true" />}>
      {t('workspace.projects.shareState.shared', 'Shared')}
    </Badge>
  ) : (
    <Badge tone="neutral" icon={<LockKeyhole {...stylex.props(styles.glyph)} aria-hidden="true" />}>
      {t('workspace.projects.shareState.private', 'Private')}
    </Badge>
  );

  const helper = !isToggleable ? (
    t(
      'workspace.projects.sharePreparing',
      'Sharing will be available when this machine finishes connecting.'
    )
  ) : blockedByPrivateMachine ? (
    <div {...stylex.props(win.shareWarningHelper)}>
      <span>
        {t(
          'workspace.projects.shareMachinePrivateWarning',
          'Project sharing is on, but {{machine}} is private, so teammates cannot access this project yet.',
          { machine: machineName }
        )}
      </span>
      {onOpenMachineSettings ? (
        <Button
          type="button"
          variant="secondary"
          size="mini"
          onClick={() => onOpenMachineSettings(row.machineId)}
        >
          {t('workspace.projects.openMachineSettings', 'Open {{machine}} settings', {
            machine: machineName,
          })}
        </Button>
      ) : null}
    </div>
  ) : sharing.sharedWithTeam ? (
    t(
      'workspace.projects.shareEnabledSummary',
      'Teammates can open and continue conversations in this project.'
    )
  ) : machinePrivate ? (
    t(
      'workspace.projects.shareEnableWithMachineHint',
      'Turning this on also shares {{machine}}, which teammates need to open and continue conversations.',
      { machine: machineName }
    )
  ) : (
    t(
      'workspace.projects.shareEnableHint',
      'Turning this on lets teammates open and continue conversations in this project.'
    )
  );

  const info = t(
    'workspace.projects.shareInfo',
    'Teammates can open and continue conversations in this project only when both the project and {{machine}} are shared. Turning this off keeps {{machine}} shared.',
    { machine: machineName }
  );

  return (
    <CompactSection>
      <CompactRow
        label={toggleLabel}
        info={info}
        helper={helper}
        helperBlock={blockedByPrivateMachine}
        disabled={!isToggleable}
      >
        {isUpdating ? <Spinner size="small" /> : null}
        {statusBadge}
        <Switch
          checked={sharing.sharedWithTeam}
          disabled={isUpdating || !isToggleable || !onSharedWithTeamChange}
          aria-label={toggleLabel}
          onCheckedChange={(checked) => {
            void onSharedWithTeamChange?.(row, checked);
          }}
        />
      </CompactRow>
    </CompactSection>
  );
}

export type ProjectRowProps = {
  row: ProjectSettingsRow;
  onRename?: (row: ProjectSettingsRow, name: string) => Promise<void>;
  onSharedWithTeamChange?: (row: ProjectSettingsRow, sharedWithTeam: boolean) => Promise<void>;
  onSyncHistory?: (row: ProjectSettingsRow, provider: LocalProjectHistoryProvider) => Promise<void>;
  onImportHistory?: (
    row: ProjectSettingsRow,
    provider: LocalProjectHistoryProvider
  ) => Promise<void>;
  onResolveHistoryConflict?: (
    row: ProjectSettingsRow,
    provider: LocalProjectHistoryProvider,
    session: LocalProjectHistoryCatalogItem
  ) => Promise<void>;
  onHistorySelectionChange?: (
    row: ProjectSettingsRow,
    provider: LocalProjectHistoryProvider,
    selectedIds: string[]
  ) => void;
  onWorktreeProjectViewChange?: (projectKey: string | null) => void;
  onWorktreeSetupChange?: (
    row: ProjectSettingsRow,
    config: WorktreeSetupScriptConfig
  ) => Promise<void>;
  onWorktreeCleanupChange?: (
    row: ProjectSettingsRow,
    config: WorktreeCleanupScriptConfig
  ) => Promise<void>;
};

function buildWorktreeSetupConfig(args: {
  bash: string;
  powershell: string;
  timeoutMs?: number;
}): WorktreeSetupScriptConfig {
  const scripts = {
    ...(args.bash.trim() ? { bash: args.bash } : {}),
    ...(args.powershell.trim() ? { powershell: args.powershell } : {}),
  };
  return {
    scripts,
    ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}),
  };
}

function getWorktreeShellLabel(shell: WorktreeSetupShell): string {
  return shell === 'powershell' ? 'PowerShell' : 'Bash';
}

type WorktreeScriptPhase = 'setup' | 'cleanup';

function getWorktreeShellPlaceholder(
  shell: WorktreeSetupShell,
  phase: WorktreeScriptPhase
): string {
  if (phase === 'cleanup') {
    return shell === 'powershell'
      ? 'Remove-Item -Recurse -Force node_modules -ErrorAction SilentlyContinue'
      : 'rm -rf node_modules';
  }
  return shell === 'powershell'
    ? 'Copy-Item .env.example .env\npnpm install'
    : 'cp .env.example .env\npnpm install';
}

/* Each setup/cleanup run owns a child shell session: lines in the same script
   share env/cwd state with each other, but that shell still exits before the
   agent starts. Detect env assignment intent so the UI can explain that the
   value will not reach the agent process. */
function scriptSetsEphemeralEnv(shell: WorktreeSetupShell, script: string): boolean {
  if (shell === 'powershell') {
    return (
      /\$env:[A-Za-z_]\w*\s*=/.test(script) ||
      /\[Environment\]::SetEnvironmentVariable/i.test(script)
    );
  }
  return /(^|[\n;&|])\s*export\s+[A-Za-z_]/.test(script);
}

function getWorktreeScriptEnvDocsUrl(language: string | undefined): string {
  return `${getSiteLocalizedUrl('/docs/worktrees', language, 'https://lody.ai')}#available-environment-variables`;
}

export function WorktreeSetupEditor({
  phase = 'setup',
  config,
  isLoading,
  isSaving,
  errorMessage,
  onSave,
  shell,
}: {
  phase?: WorktreeScriptPhase;
  config: WorktreeSetupScriptConfig;
  isLoading?: boolean;
  isSaving?: boolean;
  errorMessage?: string | null;
  onSave?: (config: WorktreeSetupScriptConfig) => Promise<void> | void;
  /* When set, the project's machine runs exactly this shell (local
     projects, probed from the OS), so we render only that shell's
     textarea and leave the other shell's stored script untouched. When
     omitted (GitHub projects, clonable on either OS) we render Bash /
     PowerShell tabs so both can be edited. */
  shell?: WorktreeSetupShell;
}) {
  const { t, i18n } = useTranslation();
  const [bash, setBash] = useState(config.scripts.bash ?? '');
  const [powershell, setPowershell] = useState(config.scripts.powershell ?? '');
  /* Track the last config we received or wrote so the sync effect can
     tell an external/refetched config (adopt it) apart from the parent
     echoing back our own save (ignore it). Without this, a blur-save on
     one shell would reset an unsaved edit in the other shell's textarea.
     The parent only swaps the config reference on a successful save, so a
     failed save keeps the in-progress edits. */
  const committedRef = useRef(config);

  useEffect(() => {
    if (JSON.stringify(config) === JSON.stringify(committedRef.current)) return;
    committedRef.current = config;
    setBash(config.scripts.bash ?? '');
    setPowershell(config.scripts.powershell ?? '');
  }, [config]);

  const readOnly = isLoading || !onSave;
  /* Distinct glyph per phase so the stacked setup + cleanup editors read as
     two different steps at a glance. Cleanup uses a broom (not a trash can),
     which reads as "tidy up after the run" rather than "delete this section". */
  const PhaseIcon = phase === 'cleanup' ? BrushCleaning : Wrench;
  const title =
    phase === 'cleanup'
      ? t('workspace.projects.worktreeCleanupTitle', 'Worktree cleanup')
      : t('workspace.projects.worktreeSetupTitle', 'Worktree setup');
  const description =
    phase === 'cleanup'
      ? t(
          'workspace.projects.worktreeCleanupDescription',
          'Runs when the conversation is archived, before the worktree is removed from disk.'
        )
      : t(
          'workspace.projects.worktreeSetupDescription',
          'Runs after the git worktree is created and before the agent starts.'
        );
  const loadingLabel =
    phase === 'cleanup'
      ? t('workspace.projects.worktreeCleanupLoading', 'Loading cleanup script')
      : t('workspace.projects.worktreeSetupLoading', 'Loading setup script');
  const savingLabel =
    phase === 'cleanup'
      ? t('workspace.projects.worktreeCleanupSaving', 'Saving…')
      : t('workspace.projects.worktreeSetupSaving', 'Saving…');
  const envDocsUrl = getWorktreeScriptEnvDocsUrl(i18n.resolvedLanguage ?? i18n.language);
  const handleOpenEnvDocs = () => {
    void openExternalUrl(envDocsUrl);
  };

  const persist = (override: Partial<{ bash: string; powershell: string }>) => {
    const nextConfig = buildWorktreeSetupConfig({
      bash: override.bash ?? bash,
      powershell: override.powershell ?? powershell,
      timeoutMs: config.timeoutMs,
    });
    if (JSON.stringify(nextConfig) === JSON.stringify(config)) return;
    committedRef.current = nextConfig;
    void onSave?.(nextConfig);
  };

  const renderShellTextarea = (target: WorktreeSetupShell) => {
    const value = target === 'powershell' ? powershell : bash;
    const setValue = target === 'powershell' ? setPowershell : setBash;
    const showsEphemeralEnvHint = scriptSetsEphemeralEnv(target, value);
    return (
      <div {...stylex.props(styles.scriptField)}>
        <Textarea
          value={value}
          disabled={readOnly}
          rows={8}
          spellCheck={false}
          xstyle={styles.scriptTextarea}
          placeholder={getWorktreeShellPlaceholder(target, phase)}
          onChange={(event) => setValue(event.target.value)}
          onBlur={(event) =>
            persist(
              target === 'powershell'
                ? { powershell: event.target.value }
                : { bash: event.target.value }
            )
          }
        />
        {showsEphemeralEnvHint ? (
          <p {...stylex.props(styles.envHint)}>
            <Info {...stylex.props(styles.hintIcon)} aria-hidden="true" />
            <span {...stylex.props(styles.breakWords)}>
              {t(
                'workspace.projects.worktreeSetupEnvHint',
                "Environment variables set here only live inside this script — the agent process can't read them. Set the agent's environment variables in the agent config."
              )}
            </span>
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <div {...stylex.props(styles.editor)}>
      <div>
        <p {...stylex.props(styles.editorTitle)}>
          <PhaseIcon {...stylex.props(styles.editorTitleIcon)} aria-hidden="true" />
          {title}
        </p>
        <p {...stylex.props(styles.editorDescription)}>
          {description}{' '}
          <button type="button" {...stylex.props(styles.docsLink)} onClick={handleOpenEnvDocs}>
            {t(
              'workspace.projects.worktreeScriptEnvDocsLink',
              'Script environment variables are available'
            )}
            <ExternalLink {...stylex.props(styles.linkIcon)} aria-hidden="true" />
          </button>
        </p>
      </div>

      {isLoading ? (
        <div {...stylex.props(surface.formBlock, styles.editorLoading)}>
          <Spinner size="small" />
          {loadingLabel}
        </div>
      ) : shell ? (
        <div {...stylex.props(styles.stack)}>
          <Badge
            icon={<TerminalSquare {...stylex.props(styles.glyph)} />}
            {...stylex.props(styles.alignStart)}
          >
            {getWorktreeShellLabel(shell)}
          </Badge>
          {renderShellTextarea(shell)}
        </div>
      ) : (
        <Tabs.Root defaultValue="bash" {...stylex.props(styles.stack)}>
          <Tabs.List size="small" {...stylex.props(styles.alignStart)}>
            <Tabs.Tab value="bash">
              <TerminalSquare {...stylex.props(styles.buttonIcon)} aria-hidden="true" />
              Bash
            </Tabs.Tab>
            <Tabs.Tab value="powershell">
              <TerminalSquare {...stylex.props(styles.buttonIcon)} aria-hidden="true" />
              PowerShell
            </Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="bash">{renderShellTextarea('bash')}</Tabs.Panel>
          <Tabs.Panel value="powershell">{renderShellTextarea('powershell')}</Tabs.Panel>
        </Tabs.Root>
      )}

      {isSaving ? (
        <div aria-live="polite" {...stylex.props(styles.saving)}>
          <Spinner size="small" />
          {savingLabel}
        </div>
      ) : null}

      {errorMessage ? (
        <div {...stylex.props(styles.error)}>
          <AlertCircle {...stylex.props(styles.hintIcon)} aria-hidden="true" />
          <span {...stylex.props(styles.breakWords)}>{errorMessage}</span>
        </div>
      ) : null}
    </div>
  );
}

type ProjectHistoryImportPanelProps = {
  row: ProjectSettingsRow;
  state: ProjectHistoryImportState;
  onSyncHistory?: (row: ProjectSettingsRow, provider: LocalProjectHistoryProvider) => Promise<void>;
  onImportHistory?: (
    row: ProjectSettingsRow,
    provider: LocalProjectHistoryProvider
  ) => Promise<void>;
  onResolveHistoryConflict?: (
    row: ProjectSettingsRow,
    provider: LocalProjectHistoryProvider,
    session: LocalProjectHistoryCatalogItem
  ) => Promise<void>;
  onHistorySelectionChange?: (
    row: ProjectSettingsRow,
    provider: LocalProjectHistoryProvider,
    selectedIds: string[]
  ) => void;
};

export function ProjectHistoryImportPanel({
  row,
  state,
  onSyncHistory,
  onImportHistory,
  onResolveHistoryConflict,
  onHistorySelectionChange,
}: ProjectHistoryImportPanelProps) {
  const { t, i18n } = useTranslation();
  const localeObj: Locale = getDateFnsLocale(i18n.resolvedLanguage ?? i18n.language);
  const intlLocale = toIntlLocale(i18n.resolvedLanguage ?? i18n.language);
  const providerLabel = state.providerLabel ?? getHistoryProviderLabel(state.provider);
  const catalogSessions = state.catalog?.sessions ?? [];
  const hasSyncedCatalog = state.catalog !== null;
  const hasCatalogSessions = catalogSessions.length > 0;
  const selectedSet = new Set(state.selectedSessionIds);
  const [conflictSessionToResolve, setConflictSessionToResolve] =
    useState<LocalProjectHistoryCatalogItem | null>(null);
  const canManageCatalog = state.canSync && !state.isImporting;
  const selectableSessions = state.canSync
    ? catalogSessions.filter(
        (session) => session.status !== 'imported' && session.status !== 'sync_conflict'
      )
    : [];
  const allSelectableSelected =
    selectableSessions.length > 0 &&
    selectableSessions.every((session) => selectedSet.has(session.acpSessionId));
  const someSelectableSelected = selectableSessions.some((session) =>
    selectedSet.has(session.acpSessionId)
  );
  const someButNotAllSelected = someSelectableSelected && !allSelectableSelected;
  const lastListedAtDate =
    typeof state.catalog?.lastListedAt === 'number' ? new Date(state.catalog.lastListedAt) : null;
  const statusLabel = lastListedAtDate
    ? t('workspace.projects.historyLastSynced', {
        defaultValue: 'Last synced {{relative}}',
        relative: formatDistanceToNow(lastListedAtDate, { addSuffix: true, locale: localeObj }),
      })
    : t('workspace.projects.historyNotSyncedYet', {
        defaultValue: 'Not synced yet',
      });
  const syncFailures = state.syncSummary
    ? getVisibleLocalProjectHistoryFailures(state.syncSummary)
    : null;

  const updateSelection = (selectedIds: string[]) => {
    onHistorySelectionChange?.(row, state.provider, selectedIds);
  };

  const confirmConflictReplace = () => {
    const session = conflictSessionToResolve;
    if (!session) return;
    setConflictSessionToResolve(null);
    void onResolveHistoryConflict?.(row, state.provider, session);
  };

  const toggleSession = (acpSessionId: string) => {
    const next = new Set(selectedSet);
    if (next.has(acpSessionId)) {
      next.delete(acpSessionId);
    } else {
      next.add(acpSessionId);
    }
    updateSelection([...next]);
  };

  const toggleSelectAll = () => {
    if (allSelectableSelected) {
      updateSelection([]);
      return;
    }
    updateSelection(selectableSessions.map((session) => session.acpSessionId));
  };

  /* The panel's blocks are lines of one surface: each one after the first is
     ruled from the one above it, never underlined. */
  const hasError = state.errorMessage !== null && state.errorMessage.length > 0;
  const hasSummary = state.syncSummary !== null;

  return (
    <>
      <div {...stylex.props(styles.panel)}>
        {hasCatalogSessions ? (
          <div {...stylex.props(styles.panelBar)}>
            <span {...stylex.props(styles.panelStatus)}>{statusLabel}</span>
            <div {...stylex.props(styles.panelActions)}>
              {state.canSync && (
                <Tooltip.Root>
                  <Tooltip.Trigger
                    render={
                      <Button
                        type="button"
                        variant="secondary"
                        size="mini"
                        disabled={state.isSyncing || state.isImporting}
                        onClick={() => {
                          void onSyncHistory?.(row, state.provider);
                        }}
                      >
                        {state.isSyncing ? (
                          <Spinner size="small" />
                        ) : (
                          <RefreshCw {...stylex.props(styles.buttonIcon)} />
                        )}
                        <span>{t('workspace.projects.syncHistory', 'Sync')}</span>
                      </Button>
                    }
                  />
                  <Tooltip.Content side="left">
                    {t('workspace.projects.syncHistoryTooltip', {
                      defaultValue: 'Sync {{provider}} history',
                      provider: providerLabel,
                    })}
                  </Tooltip.Content>
                </Tooltip.Root>
              )}
              <Button
                type="button"
                variant="secondary"
                size="mini"
                disabled={
                  state.selectedSessionIds.length === 0 || !canManageCatalog || !onImportHistory
                }
                onClick={() => {
                  void onImportHistory?.(row, state.provider);
                }}
              >
                {state.isImporting ? (
                  <Spinner size="small" />
                ) : (
                  <Download {...stylex.props(styles.buttonIcon)} />
                )}
                {t('workspace.projects.importSelectedHistory', {
                  defaultValue: 'Import',
                })}
              </Button>
            </div>
          </div>
        ) : null}
        {hasError ? (
          <div
            {...withClassName(
              stylex.props(styles.panelError, hasCatalogSessions && surface.lineRuled),
              SCROLLBAR_CLASS
            )}
          >
            <AlertCircle {...stylex.props(styles.hintIcon)} aria-hidden="true" />
            <span {...stylex.props(styles.breakWords)}>{state.errorMessage}</span>
          </div>
        ) : null}
        {state.syncSummary && (
          <div
            {...stylex.props(
              styles.panelSummary,
              (hasCatalogSessions || hasError) && surface.lineRuled
            )}
          >
            <div>{formatHistorySyncSummary(state.syncSummary, t)}</div>
            {syncFailures && syncFailures.failures.length > 0 ? (
              <ul {...stylex.props(styles.failureList)}>
                {syncFailures.failures.map((failure) => (
                  <li key={failure.acpSessionId} {...stylex.props(styles.breakWords)}>
                    {failure.acpSessionId}: {failure.message}
                  </li>
                ))}
                {syncFailures.remaining > 0 ? (
                  <li>
                    {t('workspace.projects.historySyncMoreFailures', {
                      defaultValue: '{{count}} more failures',
                      count: syncFailures.remaining,
                    })}
                  </li>
                ) : null}
              </ul>
            ) : null}
          </div>
        )}
        {hasCatalogSessions && (
          <div {...stylex.props(styles.panelLine, surface.lineRuled)}>
            <div
              role="button"
              tabIndex={selectableSessions.length === 0 || !canManageCatalog ? -1 : 0}
              aria-disabled={selectableSessions.length === 0 || !canManageCatalog}
              {...stylex.props(styles.selectAll)}
              onClick={() => {
                if (selectableSessions.length > 0 && canManageCatalog) {
                  toggleSelectAll();
                }
              }}
              onKeyDown={(event) => {
                if (selectableSessions.length === 0 || !canManageCatalog) return;
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  toggleSelectAll();
                }
              }}
            >
              <Checkbox
                checked={allSelectableSelected}
                indeterminate={someButNotAllSelected}
                disabled={selectableSessions.length === 0 || !canManageCatalog}
                onCheckedChange={toggleSelectAll}
                onClick={(event) => event.stopPropagation()}
              />
              <span {...stylex.props(styles.selectAllLabel)}>
                {t('workspace.projects.selectAllHistory', {
                  defaultValue: 'Select all available ({{count}})',
                  count: selectableSessions.length,
                })}
              </span>
            </div>
          </div>
        )}
        {!hasCatalogSessions ? (
          <div
            {...stylex.props(styles.historyEmpty, (hasError || hasSummary) && surface.lineRuled)}
          >
            <p {...stylex.props(styles.historyEmptyText)}>
              {hasSyncedCatalog
                ? t('workspace.projects.historyEmptyHint', {
                    defaultValue:
                      'Start a conversation for this project in {{provider}}, then sync again.',
                    provider: providerLabel,
                  })
                : t('workspace.projects.historyInitialSyncHint', {
                    defaultValue:
                      "Find this project's conversations in {{provider}}, then choose which ones to import.",
                    provider: providerLabel,
                  })}
            </p>
            {state.canSync ? (
              <Button
                type="button"
                variant="secondary"
                size="small"
                disabled={state.isSyncing || state.isImporting || !onSyncHistory}
                onClick={() => {
                  void onSyncHistory?.(row, state.provider);
                }}
              >
                {state.isSyncing ? (
                  <Spinner size="small" />
                ) : (
                  <RefreshCw {...stylex.props(styles.buttonIcon)} />
                )}
                <span>
                  {hasSyncedCatalog
                    ? t('workspace.projects.syncHistoryAgain', 'Sync again')
                    : t('workspace.projects.syncHistory', 'Sync')}
                </span>
              </Button>
            ) : null}
          </div>
        ) : (
          <div
            {...withClassName(stylex.props(styles.sessionList, surface.lineRuled), SCROLLBAR_CLASS)}
          >
            {catalogSessions.map((session, index) => {
              const imported = session.status === 'imported';
              const conflict = session.status === 'sync_conflict';
              const selectionDisabled = imported || conflict || !canManageCatalog;
              const resolving = state.resolvingSessionIds.includes(session.acpSessionId);
              const canResolveConflict =
                conflict &&
                state.canSync &&
                !state.isSyncing &&
                !state.isImporting &&
                !resolving &&
                Boolean(session.importedSessionId) &&
                Boolean(onResolveHistoryConflict);
              const selected = selectedSet.has(session.acpSessionId);
              const updatedAtDate = parseHistoryUpdatedAt(session.updatedAt);
              const updatedAtLabel = formatHistoryUpdatedAt(session.updatedAt, localeObj, t);
              const updatedAtTitle = updatedAtDate
                ? updatedAtDate.toLocaleString(intlLocale)
                : session.acpSessionId;
              return (
                <div
                  key={session.acpSessionId}
                  role="button"
                  tabIndex={selectionDisabled ? -1 : 0}
                  aria-disabled={selectionDisabled}
                  {...stylex.props(
                    styles.sessionRow,
                    index > 0 && surface.lineRuled,
                    selectionDisabled && styles.sessionRowDisabled
                  )}
                  onClick={() => {
                    if (!selectionDisabled) {
                      toggleSession(session.acpSessionId);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (selectionDisabled) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      toggleSession(session.acpSessionId);
                    }
                  }}
                >
                  <Checkbox
                    checked={imported || selected}
                    disabled={selectionDisabled}
                    onClick={(event) => event.stopPropagation()}
                    onCheckedChange={() => {
                      if (!selectionDisabled) toggleSession(session.acpSessionId);
                    }}
                  />
                  <div
                    {...stylex.props(
                      styles.sessionText,
                      selectionDisabled && styles.sessionTextDisabled
                    )}
                  >
                    <div {...stylex.props(styles.sessionTitle)}>{session.title}</div>
                    <div {...stylex.props(styles.sessionTime)} title={updatedAtTitle}>
                      {updatedAtLabel}
                    </div>
                  </div>
                  {imported && <Badge>{t('workspace.projects.historyImported', 'Imported')}</Badge>}
                  {conflict && (
                    <div {...stylex.props(styles.conflict)}>
                      <Badge tone="danger">
                        {t('workspace.projects.historyConflict', 'Conflict')}
                      </Badge>
                      <Button
                        type="button"
                        variant="ghost"
                        size="mini"
                        disabled={!canResolveConflict}
                        onClick={(event) => {
                          event.stopPropagation();
                          if (!canResolveConflict) return;
                          setConflictSessionToResolve(session);
                        }}
                      >
                        {resolving ? (
                          <Spinner size="small" />
                        ) : (
                          <RefreshCw {...stylex.props(styles.buttonIcon)} />
                        )}
                        <span>{t('workspace.projects.resolveHistoryConflict', 'Re-import')}</span>
                      </Button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
      <AlertDialog.Root
        open={conflictSessionToResolve !== null}
        onOpenChange={(open) => {
          if (!open) setConflictSessionToResolve(null);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('workspace.projects.resolveHistoryConflictTitle', {
                defaultValue: 'Re-import conversation?',
              })}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t('workspace.projects.resolveHistoryConflictConfirm', {
                defaultValue:
                  'Re-import this conversation from {{provider}}? This replaces the current imported history with the latest source history and may discard local-only turns.',
                provider: providerLabel,
              })}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('common.cancel', 'Cancel')}</AlertDialog.Cancel>
            <AlertDialog.Action variant="destructive" onClick={confirmConflictReplace}>
              {t('workspace.projects.resolveHistoryConflict', 'Re-import')}
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </>
  );
}
