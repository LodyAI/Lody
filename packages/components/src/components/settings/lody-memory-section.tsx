import {
  LODY_MEMORY_PROVIDER_ID,
  machineSupportsMemoryRepos,
  type MachineId,
  type MemoryRepoDoc,
  type MemoryRepoId,
  type MemoryRepoSearchHit,
  type MemoryRepoStatus,
  type MemoryRepoVisibility,
} from '@lody/shared';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Checkbox } from '@lody/ui/checkbox';
import { Input } from '@lody/ui/input';
import { Spinner } from '@lody/ui/spinner';
import { Textarea } from '@lody/ui/textarea';
import { Toggle } from '@lody/ui/toggle';
import { ToggleGroup } from '@lody/ui/toggle-group';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { corner, duration, ease, focus, radius, space, text } from '@lody/ui/tokens/scales.stylex';
import * as stylex from '@stylexjs/stylex';
import { useAtomValue } from 'jotai';
import {
  Archive,
  Bot,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  FolderOpen,
  HardDrive,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { useConfirmedForm } from '@/hooks/use-confirmed-form';
import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { localMachineIdAtom } from '@/atoms/local-probe';
import { MemoryRepoBrowser } from '@/components/memory/memory-repo-browser';
import { useOnlineMachineIds } from '@/hooks/use-machine-online-status';
import {
  resolveMemoryRepoTargetMachineId,
  useMemoryRepoActions,
  useMemoryRepos,
} from '@/hooks/use-memory-catalog';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useIsEncryptedWorkspace } from '@/hooks/use-workspace-feature';
import { useAppCapability } from '@/lib/app-platform';
import { useWorkspaceLocalAccountId } from '@/lib/e2ee-account';
import { isElectronRenderer } from '@/lib/electron';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { useWindowClipboard } from '@/lib/popup-window-context';
import {
  normalizeSessionFileActionPlatform,
  resolveOpenFolderInFileManagerLabel,
  resolveSessionFileActionAvailability,
} from '@/lib/session-file-actions';
import { toast } from '@/lib/toast';
import { withoutEncryptedSharedMachines } from '@/lib/visible-machine-index';
import { Dialog } from '@/ui/dialog';
import { SettingsEmptyList, settingsRecordsCard } from './compact-layout';
import { Field, FormMessage } from './form-primitives';
import { MemoryProviderLogo } from './memory-provider-logo';
import {
  SETTINGS_EDITOR_DIALOG_WIDTH,
  settingsCatalog as catalog,
  settingsEditorDialogStyles,
  settingsSurface as surface,
} from './surface';
import { settingsType as type } from './type.stylex';

type CloudStatus = MemoryRepoStatus;
type SearchHit = MemoryRepoSearchHit;
type StorageKind = 'local' | 'cloud';

type BrowseState = {
  readonly repoId: MemoryRepoId;
  readonly initialPath?: string;
};

type UsageChip = { readonly key: string; readonly label: string };

export interface LodyMemorySectionProps {
  readonly selectedMachineId: MachineId | null;
  readonly selectedMachineOnline: boolean;
  readonly selectedMachineSupported: boolean;
  readonly refreshToken: number;
  readonly openCreateTrigger?: number;
}

const MAX_USAGE_CHIPS = 4;
const RING = `inset 0 0 0 ${focus.ringWidth} ${colors.accent}`;
const MONO = 'var(--font-mono, ui-monospace, monospace)';

const BROWSER_DIALOG_STYLE: CSSProperties = {
  width: 'min(960px, 96dvw)',
  maxWidth: 'none',
  height: 'min(680px, 92dvh)',
  padding: 0,
  gap: 0,
  overflow: 'hidden',
  display: 'flex',
  flexDirection: 'column',
};

const styles = stylex.create({
  headerTitleRow: {
    display: 'flex',
    flexGrow: 1,
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  badgeIcon: {
    width: '100%',
    height: '100%',
  },
  searchRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
  },
  searchInput: {
    flexGrow: 1,
    minWidth: 0,
  },
  searchHit: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    width: '100%',
    minWidth: 0,
    margin: 0,
    paddingInline: space[4],
    paddingBlock: space[2],
    borderWidth: 0,
    borderStyle: 'none',
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
      ':disabled': 'transparent',
    },
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: { default: 'pointer', ':disabled': 'default' },
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': RING },
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  searchHitLocation: {
    fontFamily: MONO,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    color: colors.label,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  searchHitSnippet: {
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.secondaryLabel,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  row: {
    boxSizing: 'border-box',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: space[3],
    rowGap: space[2],
    minHeight: '56px',
    minWidth: 0,
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  rowMain: {
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    flexGrow: 1,
    flexBasis: '260px',
    minWidth: 0,
  },
  logoBox: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: `color-mix(in oklab, transparent, ${colors.label} 4%)`,
  },
  repoName: {
    fontWeight: type.headingWeight,
  },
  description: {
    display: '-webkit-box',
    WebkitBoxOrient: 'vertical',
    WebkitLineClamp: 1,
    overflow: 'hidden',
    fontSize: text.footnoteSize,
    color: colors.secondaryLabel,
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap',
  },
  usageRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[1],
    marginTop: '2px',
    minWidth: 0,
  },
  rowActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'flex-end',
    gap: space[1],
    flexShrink: 0,
    marginInlineStart: 'auto',
  },
  browserHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[2],
    flexShrink: 0,
    paddingInline: space[4],
    paddingBlock: space[2],
    boxShadow: `inset 0 -1px 0 ${colors.separator}`,
  },
  browserHeaderTitle: {
    display: 'flex',
    alignItems: 'center',
    gap: space[2],
    minWidth: 0,
    flexGrow: 1,
  },
  browserFrame: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
    minWidth: 0,
    overflow: 'hidden',
  },
  archiveBlock: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[2],
  },
  archiveActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
  },
  archiveMessage: {
    margin: 0,
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.secondaryLabel,
  },
  localPathRow: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    paddingInlineStart: space[3],
    paddingInlineEnd: space[1.5],
    paddingBlock: space[1.5],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
  },
  localPathCode: {
    flexGrow: 1,
    minWidth: 0,
    fontFamily: MONO,
    fontSize: text.captionSize,
    lineHeight: text.captionLeading,
    color: colors.label,
    overflowWrap: 'anywhere',
  },
  localPathActions: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    flexShrink: 0,
  },
  archivedSection: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    marginTop: space[1],
    minWidth: 0,
  },
  archivedToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    alignSelf: 'flex-start',
    margin: 0,
    paddingInline: space[1.5],
    paddingBlock: space[1],
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: radius.small,
    cornerShape: corner.shape,
    backgroundColor: {
      default: 'transparent',
      ':hover': colors.hoverFill,
    },
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
    },
    fontFamily: 'inherit',
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    fontWeight: 500,
    cursor: 'pointer',
    outlineStyle: 'none',
    boxShadow: { default: 'none', ':focus-visible': RING },
    transitionProperty: 'background-color, color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
  },
  archivedRow: {
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: space[2],
    minWidth: 0,
    paddingInline: space[4],
    paddingBlock: space[2],
  },
  archivedRowTop: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    columnGap: space[3],
    rowGap: space[2],
    minWidth: 0,
  },
  archivedRowBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: '2px',
    flexGrow: 1,
    flexBasis: '220px',
    minWidth: 0,
  },
  archivedConfirm: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: space[2],
    padding: space[3],
    borderRadius: radius.medium,
    cornerShape: corner.shape,
    backgroundColor: colors.wellBackground,
  },
  checkboxLabel: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[2],
    fontSize: text.footnoteSize,
    lineHeight: text.footnoteLeading,
    color: colors.label,
    cursor: 'pointer',
  },
});

function pickFirstSetValue<T>(set: ReadonlySet<T>): T | null {
  for (const value of set) return value;
  return null;
}

/** First-party Lody Memory repository catalog, search, browser, and storage controls. */
export function LodyMemorySection({
  selectedMachineId,
  selectedMachineOnline,
  selectedMachineSupported,
  refreshToken,
  openCreateTrigger = 0,
}: LodyMemorySectionProps) {
  const { t } = useTranslation();
  const deleteFilesIdPrefix = useId();
  const { repos, archivedRepos, usageByRepoId } = useMemoryRepos();
  const actions = useMemoryRepoActions();
  const cloudMemoryCapability = useAppCapability('cloudMemory');
  const remoteMachines = useAppCapability('remoteMachines');
  const isEncryptedWorkspace = useIsEncryptedWorkspace();
  const visibleMachineIndex = useVisibleMachineMetas();
  const rpcMachines = useMemo(
    () => withoutEncryptedSharedMachines(visibleMachineIndex.machines, visibleMachineIndex),
    [visibleMachineIndex]
  );
  const onlineIds = useOnlineMachineIds();
  const localMachineId = useAtomValue(localMachineIdAtom);
  const currentUserId = useWorkspaceLocalAccountId();

  const [cloudStatus, setCloudStatus] = useState<CloudStatus | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const saveForm = useConfirmedForm();
  /** What was typed before a save that failed, to show in the form it came from. */
  const [failedCreate, setFailedCreate] = useState<FailedForm<MemoryCreateDraft> | null>(null);
  const [failedEdit, setFailedEdit] = useState<FailedForm<MemoryEditDraft> | null>(null);
  const [browseState, setBrowseState] = useState<BrowseState | null>(null);
  const [editRepoId, setEditRepoId] = useState<MemoryRepoId | null>(null);
  const formOpenRef = useRef(false);
  formOpenRef.current = createOpen || editRepoId !== null;
  const [migratingRepoId, setMigratingRepoId] = useState<MemoryRepoId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [restoringRepoId, setRestoringRepoId] = useState<MemoryRepoId | null>(null);
  const [confirmDeleteRepoId, setConfirmDeleteRepoId] = useState<MemoryRepoId | null>(null);
  const [deleteLocalFiles, setDeleteLocalFiles] = useState(false);
  const [deletingRepoId, setDeletingRepoId] = useState<MemoryRepoId | null>(null);
  const [archivedError, setArchivedError] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchHits, setSearchHits] = useState<readonly SearchHit[] | null>(null);
  const searchGenRef = useRef(0);
  const lastCreateTriggerRef = useRef(0);

  useEffect(() => {
    if (openCreateTrigger !== 0 && openCreateTrigger !== lastCreateTriggerRef.current) {
      lastCreateTriggerRef.current = openCreateTrigger;
      setCreateOpen(true);
    }
  }, [openCreateTrigger]);

  const supportedOnlineIds = useMemo(() => {
    const next = new Set<MachineId>();
    for (const id of onlineIds) {
      const meta = rpcMachines.get(id);
      if (meta && machineSupportsMemoryRepos(meta)) {
        next.add(id);
      }
    }
    return next;
  }, [onlineIds, rpcMachines]);

  const canCreate = Boolean(selectedMachineId && selectedMachineOnline && selectedMachineSupported);
  const cloudAdmissionAllowed = actions.cloudAdmission === 'allowed';
  const cloudAdmissionBlocked = actions.cloudAdmission === 'blocked_e2ee' || isEncryptedWorkspace;
  const canProbeCloud =
    cloudMemoryCapability && cloudAdmissionAllowed && (actions.canUseDirectCloud || canCreate);

  useEffect(() => {
    if (!canProbeCloud || (!actions.canUseDirectCloud && !selectedMachineId)) {
      setCloudStatus(null);
      return undefined;
    }
    let cancelled = false;
    setCloudStatus(null);
    void actions
      .getCloudStatus(actions.canUseDirectCloud ? null : selectedMachineId)
      .then((response) => {
        if (cancelled) return;
        setCloudStatus(response.ok && response.cloudStatus ? response.cloudStatus : null);
      })
      .catch(() => {
        if (!cancelled) setCloudStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [actions, canProbeCloud, refreshToken, selectedMachineId]);

  const cloudAvailable =
    cloudMemoryCapability && cloudAdmissionAllowed && Boolean(cloudStatus?.available);

  const sortedRepos = useMemo(
    () => repos.slice().sort((left, right) => left.name.localeCompare(right.name)),
    [repos]
  );

  const sortedArchivedRepos = useMemo(
    () => archivedRepos.slice().sort((left, right) => left.name.localeCompare(right.name)),
    [archivedRepos]
  );

  const reposById = useMemo(
    () => new Map<MemoryRepoId, MemoryRepoDoc>(sortedRepos.map((repo) => [repo.id, repo])),
    [sortedRepos]
  );

  const hasCloudRepos = useMemo(
    () => sortedRepos.some((repo) => repo.storage.kind === 'cloud'),
    [sortedRepos]
  );

  const searchMachineId = useMemo(() => {
    if (canCreate && selectedMachineId) return selectedMachineId;
    if (localMachineId && supportedOnlineIds.has(localMachineId)) return localMachineId;
    return null;
  }, [canCreate, localMachineId, selectedMachineId, supportedOnlineIds]);

  const canSearchAll = Boolean(searchMachineId) || (actions.canUseDirectCloud && hasCloudRepos);

  const clearSearch = () => {
    searchGenRef.current += 1;
    setSearchQuery('');
    setSearchHits(null);
    setSearchError(null);
    setSearching(false);
  };

  const runSearchAll = async () => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      clearSearch();
      return;
    }
    if (!canSearchAll) {
      setSearchError(t('settings.memory.offline'));
      return;
    }
    const gen = ++searchGenRef.current;
    setSearching(true);
    setSearchError(null);
    try {
      const response = await actions.searchAll(searchMachineId, { query: trimmed });
      if (searchGenRef.current !== gen) return;
      if (!response.ok) {
        setSearchHits(null);
        setSearchError(
          response.error || t('memoryBrowser.searchFailed', 'Could not search memory.')
        );
        return;
      }
      setSearchHits(response.hits ?? []);
    } catch (error) {
      if (searchGenRef.current !== gen) return;
      setSearchHits(null);
      setSearchError(
        error instanceof Error
          ? error.message
          : t('memoryBrowser.searchFailed', 'Could not search memory.')
      );
    } finally {
      if (searchGenRef.current === gen) {
        setSearching(false);
      }
    }
  };

  const resolveMachineLabel = (machineId: MachineId | null): string | undefined => {
    if (!machineId) return undefined;
    return visibleMachineIndex.machines.get(machineId)?.name || machineId;
  };

  const resolveBrowseTarget = (repo: MemoryRepoDoc) => {
    const machineId = resolveMemoryRepoTargetMachineId(repo, {
      localMachineId,
      preferredMachineId: selectedMachineId,
      onlineMachineIds: supportedOnlineIds,
    });
    const online =
      (repo.storage.kind === 'cloud' && actions.canUseDirectCloud) ||
      Boolean(machineId && supportedOnlineIds.has(machineId));
    return { machineId, online, label: resolveMachineLabel(machineId) };
  };

  const resolveControlMachineId = (repo: MemoryRepoDoc): MachineId | null => {
    const target = resolveBrowseTarget(repo);
    if (target.machineId && target.online) return target.machineId;
    if (canCreate && selectedMachineId) return selectedMachineId;
    return pickFirstSetValue(supportedOnlineIds);
  };

  const handleMigrate = async (
    repo: MemoryRepoDoc,
    targetKind: StorageKind,
    targetMachineId: MachineId | null
  ) => {
    if (!cloudAvailable || !targetMachineId || migratingRepoId) return;
    setActionError(null);
    setMigratingRepoId(repo.id);
    try {
      const response = await actions.migrateStorage(targetMachineId, {
        memoryId: repo.id,
        targetKind,
      });
      if (!response.ok) {
        setActionError(
          response.error ||
            t('settings.memory.lodyMemory.migrateFailed', 'Could not change memory storage.')
        );
      }
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : t('settings.memory.lodyMemory.migrateFailed', 'Could not change memory storage.')
      );
    } finally {
      setMigratingRepoId((current) => (current === repo.id ? null : current));
    }
  };

  const handleRestoreArchived = async (repo: MemoryRepoDoc) => {
    if (restoringRepoId || deletingRepoId) return;
    const actionMachineId = resolveControlMachineId(repo);
    if (!actionMachineId) {
      setArchivedError(t('settings.memory.offline'));
      return;
    }
    setArchivedError(null);
    setRestoringRepoId(repo.id);
    try {
      const response = await actions.updateRepo(actionMachineId, {
        memoryId: repo.id,
        isArchived: false,
      });
      if (!response.ok) {
        setArchivedError(
          response.error ||
            t('settings.memory.lodyMemory.restoreFailed', 'Could not restore repository.')
        );
        return;
      }
      if (confirmDeleteRepoId === repo.id) {
        setConfirmDeleteRepoId(null);
        setDeleteLocalFiles(false);
      }
    } catch (error) {
      setArchivedError(
        error instanceof Error
          ? error.message
          : t('settings.memory.lodyMemory.restoreFailed', 'Could not restore repository.')
      );
    } finally {
      setRestoringRepoId((current) => (current === repo.id ? null : current));
    }
  };

  const handleDeleteArchived = async (repo: MemoryRepoDoc) => {
    if (restoringRepoId || deletingRepoId) return;
    const canDeleteFiles =
      repo.storage.kind === 'local' && supportedOnlineIds.has(repo.storage.machineId);
    if (deleteLocalFiles && !canDeleteFiles) {
      setArchivedError(t('settings.memory.offline'));
      return;
    }
    const shouldDeleteLocalFiles = canDeleteFiles && deleteLocalFiles;
    const targetMachineId =
      shouldDeleteLocalFiles && repo.storage.kind === 'local'
        ? repo.storage.machineId
        : resolveControlMachineId(repo);
    if (!targetMachineId) {
      setArchivedError(t('settings.memory.offline'));
      return;
    }
    setArchivedError(null);
    setDeletingRepoId(repo.id);
    try {
      const response = await actions.deleteRepo(targetMachineId, {
        memoryId: repo.id,
        deleteLocalFiles: shouldDeleteLocalFiles,
      });
      if (!response.ok) {
        setArchivedError(
          response.error ||
            t('settings.memory.lodyMemory.deleteFailed', 'Could not delete repository.')
        );
        return;
      }
      setConfirmDeleteRepoId((current) => (current === repo.id ? null : current));
      setDeleteLocalFiles(false);
    } catch (error) {
      setArchivedError(
        error instanceof Error
          ? error.message
          : t('settings.memory.lodyMemory.deleteFailed', 'Could not delete repository.')
      );
    } finally {
      setDeletingRepoId((current) => (current === repo.id ? null : current));
    }
  };

  const encryptedCloudNotice = t(
    'settings.memory.lodyMemory.encryptedCloudNotice',
    'Cloud sync is unavailable in end-to-end encrypted workspaces. Memory stays stored locally on this machine.'
  );
  const unsupportedNotice = t(
    'settings.memory.lodyMemory.unsupported',
    'Update this machine’s Lody agent to create or browse Lody Memory repositories.'
  );

  const activeBrowseRepo = browseState ? (reposById.get(browseState.repoId) ?? null) : null;
  const activeBrowseTarget = activeBrowseRepo ? resolveBrowseTarget(activeBrowseRepo) : null;
  const activeBrowseIsOwner = Boolean(
    activeBrowseRepo && currentUserId && activeBrowseRepo.ownerUserId === currentUserId
  );
  const activeEditRepo = editRepoId ? (reposById.get(editRepoId) ?? null) : null;

  return (
    <section
      data-lody-memory-section=""
      {...stylex.props(surface.section, surface.sectionTitled, surface.sectionBoxed)}
    >
      <header {...stylex.props(surface.sectionHeader)}>
        <div {...stylex.props(styles.headerTitleRow)}>
          <MemoryProviderLogo providerId={LODY_MEMORY_PROVIDER_ID} brandColor decorative />
          <p {...stylex.props(surface.sectionTitle)}>
            {t('settings.memory.lodyMemory.title', 'Lody Memory')}
          </p>
          {cloudAvailable ? (
            <Badge icon={<Cloud {...stylex.props(styles.badgeIcon)} />}>
              {t('memoryPicker.storageCloud', 'Cloud')}
            </Badge>
          ) : null}
        </div>
        <div {...stylex.props(surface.sectionActions)}>
          <Button
            type="button"
            size="small"
            variant="secondary"
            data-lody-memory-create=""
            disabled={!canCreate}
            onClick={() => setCreateOpen(true)}
          >
            <Plus {...stylex.props(catalog.icon)} />
            {t('memoryPicker.newMemory', 'New memory')}
          </Button>
        </div>
      </header>

      {selectedMachineId && selectedMachineOnline && !selectedMachineSupported ? (
        <span {...stylex.props(catalog.meta)}>{unsupportedNotice}</span>
      ) : null}

      {cloudMemoryCapability && cloudAdmissionBlocked ? (
        <FormMessage tone="warning">{encryptedCloudNotice}</FormMessage>
      ) : null}

      {actionError ? <FormMessage tone="error">{actionError}</FormMessage> : null}

      {sortedRepos.length > 0 ? (
        <>
          <div {...stylex.props(styles.searchRow)}>
            <Input
              size="small"
              type="search"
              data-lody-memory-search-all=""
              xstyle={styles.searchInput}
              leading={<Search size={14} aria-hidden="true" />}
              trailing={searching ? <Spinner size="small" label={null} /> : undefined}
              aria-label={t(
                'settings.memory.lodyMemory.searchPlaceholder',
                'Search across Lody Memory'
              )}
              placeholder={t(
                'settings.memory.lodyMemory.searchPlaceholder',
                'Search across Lody Memory'
              )}
              value={searchQuery}
              disabled={!canSearchAll || searching}
              onChange={(event) => {
                const next = event.target.value;
                setSearchQuery(next);
                if (!next.trim()) {
                  searchGenRef.current += 1;
                  setSearchHits(null);
                  setSearchError(null);
                  setSearching(false);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void runSearchAll();
                } else if (event.key === 'Escape' && (searchQuery || searchHits !== null)) {
                  event.preventDefault();
                  clearSearch();
                }
              }}
            />
            {searchQuery || searchHits !== null ? (
              <Button type="button" size="small" variant="ghost" onClick={clearSearch}>
                {t('common.clear', 'Clear')}
              </Button>
            ) : null}
          </div>

          {searchError ? <FormMessage tone="error">{searchError}</FormMessage> : null}

          {searchHits !== null ? (
            <div data-lody-memory-search-results="" {...stylex.props(settingsRecordsCard)}>
              {searchHits.length === 0 ? (
                <p {...stylex.props(surface.cardNote)}>
                  {t('memoryBrowser.noSearchResults', 'No matching results.')}
                </p>
              ) : (
                searchHits.map((hit, index) => {
                  const repo = hit.memoryId ? reposById.get(hit.memoryId) : undefined;
                  const repoName = repo?.name ?? hit.memoryId ?? '';
                  const location = hit.line !== undefined ? `${hit.path}:${hit.line}` : hit.path;
                  return (
                    <button
                      key={`${hit.memoryId ?? ''}:${hit.path}:${hit.line ?? index}`}
                      type="button"
                      disabled={!repo}
                      onClick={() => {
                        if (repo) setBrowseState({ repoId: repo.id, initialPath: hit.path });
                      }}
                      {...stylex.props(
                        styles.searchHit,
                        surface.line,
                        index > 0 && surface.lineRuled
                      )}
                    >
                      <span {...stylex.props(styles.searchHitLocation)}>
                        {repoName ? `${repoName} · ${location}` : location}
                      </span>
                      {hit.snippet ? (
                        <span {...stylex.props(styles.searchHitSnippet)}>{hit.snippet}</span>
                      ) : null}
                    </button>
                  );
                })
              )}
            </div>
          ) : null}
        </>
      ) : null}

      {sortedRepos.length === 0 ? (
        <SettingsEmptyList>
          {t('memoryPicker.empty', 'No Lody Memory repositories yet.')}
        </SettingsEmptyList>
      ) : (
        <div data-lody-memory-list="" {...stylex.props(settingsRecordsCard)}>
          {sortedRepos.map((repo, index) => {
            const isOwner = Boolean(currentUserId && repo.ownerUserId === currentUserId);
            const isCloud = repo.storage.kind === 'cloud';
            const hostMachineId = repo.storage.kind === 'local' ? repo.storage.machineId : null;
            const hostMachineLabel = resolveMachineLabel(hostMachineId);
            const usage = usageByRepoId.get(repo.id);
            const usageChips: UsageChip[] = (usage?.bots ?? []).map((bot) => ({
              key: `bot:${bot.id}`,
              label: bot.name,
            }));
            const visibleChips = usageChips.slice(0, MAX_USAGE_CHIPS);
            const overflowChips = usageChips.slice(MAX_USAGE_CHIPS);

            const targetKind: StorageKind = isCloud ? 'local' : 'cloud';
            const migrateMachineId = isCloud ? selectedMachineId : hostMachineId;
            const migrateMachineReady = Boolean(
              migrateMachineId && supportedOnlineIds.has(migrateMachineId)
            );
            const isMigrating = migratingRepoId === repo.id;
            const showMigrateButton =
              isOwner && cloudMemoryCapability && (cloudAdmissionBlocked || cloudAvailable);
            const migrateDisabled =
              !cloudAdmissionAllowed || !migrateMachineReady || Boolean(migratingRepoId);
            const migrateLabel = isCloud
              ? t('settings.memory.lodyMemory.moveToLocal', 'Move to local')
              : t('settings.memory.lodyMemory.moveToCloud', 'Move to cloud');

            return (
              <div
                key={repo.id}
                data-lody-memory-row={repo.id}
                {...stylex.props(styles.row, surface.line, index > 0 && surface.lineRuled)}
              >
                <div {...stylex.props(styles.rowMain)}>
                  <span {...stylex.props(styles.logoBox)} aria-hidden="true">
                    <MemoryProviderLogo
                      providerId={LODY_MEMORY_PROVIDER_ID}
                      brandColor
                      decorative
                    />
                  </span>
                  <div {...stylex.props(catalog.body)}>
                    <div {...stylex.props(catalog.titleLine)}>
                      <span {...stylex.props(catalog.name, styles.repoName)}>{repo.name}</span>
                      {cloudMemoryCapability || isCloud ? (
                        <Badge
                          icon={
                            isCloud ? (
                              <Cloud {...stylex.props(styles.badgeIcon)} />
                            ) : (
                              <HardDrive {...stylex.props(styles.badgeIcon)} />
                            )
                          }
                        >
                          {isCloud
                            ? t('memoryPicker.storageCloud', 'Cloud')
                            : hostMachineLabel
                              ? t(
                                  'settings.memory.lodyMemory.storageLocalOn',
                                  'Local · {{machine}}',
                                  {
                                    machine: hostMachineLabel,
                                  }
                                )
                              : t('memoryPicker.storageLocal', 'Local')}
                        </Badge>
                      ) : remoteMachines && hostMachineLabel ? (
                        <Badge icon={<HardDrive {...stylex.props(styles.badgeIcon)} />}>
                          {hostMachineLabel}
                        </Badge>
                      ) : null}
                      {repo.visibility === 'workspace' ? (
                        <Badge icon={<Users {...stylex.props(styles.badgeIcon)} />}>
                          {t('settings.memory.lodyMemory.shared', 'Shared')}
                        </Badge>
                      ) : null}
                    </div>
                    {repo.description ? (
                      <span {...stylex.props(styles.description)} title={repo.description}>
                        {repo.description}
                      </span>
                    ) : null}
                    {visibleChips.length > 0 ? (
                      <div {...stylex.props(styles.usageRow)}>
                        {visibleChips.map((chip) => (
                          <Badge key={chip.key} icon={<Bot {...stylex.props(styles.badgeIcon)} />}>
                            {chip.label}
                          </Badge>
                        ))}
                        {overflowChips.length > 0 ? (
                          <Badge
                            title={overflowChips
                              .map((chip) => chip.label)
                              .join(t('settings.memory.assignedSeparator'))}
                          >
                            {t('settings.memory.assignedMore', { count: overflowChips.length })}
                          </Badge>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div {...stylex.props(styles.rowActions)}>
                  <Button
                    type="button"
                    size="small"
                    variant="secondary"
                    data-lody-memory-browse={repo.id}
                    onClick={() => setBrowseState({ repoId: repo.id })}
                  >
                    <FolderOpen {...stylex.props(catalog.icon)} />
                    {t('settings.memory.lodyMemory.browse', 'Browse')}
                  </Button>
                  {showMigrateButton ? (
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      data-lody-memory-migrate={repo.id}
                      disabled={migrateDisabled}
                      title={isEncryptedWorkspace ? encryptedCloudNotice : undefined}
                      onClick={() => void handleMigrate(repo, targetKind, migrateMachineId)}
                    >
                      {isMigrating ? (
                        <Spinner size="small" label={null} />
                      ) : isCloud ? (
                        <HardDrive {...stylex.props(catalog.icon)} />
                      ) : (
                        <Cloud {...stylex.props(catalog.icon)} />
                      )}
                      {migrateLabel}
                    </Button>
                  ) : null}
                  {isOwner ? (
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      icon
                      data-lody-memory-edit={repo.id}
                      aria-label={t('settings.memory.editName', { name: repo.name })}
                      onClick={() => setEditRepoId(repo.id)}
                    >
                      <Pencil size={14} />
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {sortedArchivedRepos.length > 0 ? (
        <div data-lody-memory-archived-section="" {...stylex.props(styles.archivedSection)}>
          <button
            type="button"
            data-lody-memory-archived-toggle=""
            aria-expanded={archivedOpen}
            onClick={() => setArchivedOpen((open) => !open)}
            {...stylex.props(styles.archivedToggle)}
          >
            {archivedOpen ? (
              <ChevronDown size={14} aria-hidden="true" />
            ) : (
              <ChevronRight size={14} aria-hidden="true" />
            )}
            <span>
              {t('settings.memory.lodyMemory.archivedCount', 'Archived ({{count}})', {
                count: sortedArchivedRepos.length,
              })}
            </span>
          </button>
          {archivedOpen ? (
            <>
              {archivedError ? <FormMessage tone="error">{archivedError}</FormMessage> : null}
              <div {...stylex.props(settingsRecordsCard)}>
                {sortedArchivedRepos.map((repo, index) => {
                  const isRestoring = restoringRepoId === repo.id;
                  const isDeleting = deletingRepoId === repo.id;
                  const archivedBusy = Boolean(restoringRepoId || deletingRepoId);
                  const confirmingDelete = confirmDeleteRepoId === repo.id;
                  const canDeleteFiles =
                    repo.storage.kind === 'local' && supportedOnlineIds.has(repo.storage.machineId);
                  const deleteTargetMachineId =
                    deleteLocalFiles && repo.storage.kind === 'local'
                      ? canDeleteFiles
                        ? repo.storage.machineId
                        : null
                      : resolveControlMachineId(repo);
                  const checkboxId = `${deleteFilesIdPrefix}-${repo.id}`;
                  return (
                    <div
                      key={repo.id}
                      data-lody-memory-archived-row={repo.id}
                      {...stylex.props(
                        styles.archivedRow,
                        surface.line,
                        index > 0 && surface.lineRuled
                      )}
                    >
                      <div {...stylex.props(styles.archivedRowTop)}>
                        <div {...stylex.props(styles.archivedRowBody)}>
                          <span {...stylex.props(catalog.name, styles.repoName)}>{repo.name}</span>
                          {repo.description ? (
                            <span {...stylex.props(styles.description)} title={repo.description}>
                              {repo.description}
                            </span>
                          ) : null}
                        </div>
                        <div {...stylex.props(styles.rowActions)}>
                          <Button
                            type="button"
                            size="small"
                            variant="secondary"
                            data-lody-memory-restore={repo.id}
                            disabled={archivedBusy}
                            onClick={() => void handleRestoreArchived(repo)}
                          >
                            {isRestoring ? (
                              <Spinner size="small" label={null} />
                            ) : (
                              <RotateCcw {...stylex.props(catalog.icon)} />
                            )}
                            {t('settings.memory.lodyMemory.restore', 'Restore')}
                          </Button>
                          {confirmingDelete ? null : (
                            <Button
                              type="button"
                              size="small"
                              variant="ghost"
                              tone="destructive"
                              data-lody-memory-delete={repo.id}
                              disabled={archivedBusy}
                              onClick={() => {
                                setConfirmDeleteRepoId(repo.id);
                                setDeleteLocalFiles(false);
                                setArchivedError(null);
                              }}
                            >
                              <Trash2 {...stylex.props(catalog.icon)} />
                              {t('common.delete', 'Delete')}
                            </Button>
                          )}
                        </div>
                      </div>
                      {confirmingDelete ? (
                        <div {...stylex.props(styles.archivedConfirm)}>
                          <p {...stylex.props(styles.archiveMessage)}>
                            {t(
                              'settings.memory.lodyMemory.deleteConfirmMessage',
                              'Permanently delete this repository from the workspace catalog? This cannot be undone.'
                            )}
                          </p>
                          {canDeleteFiles ? (
                            <label htmlFor={checkboxId} {...stylex.props(styles.checkboxLabel)}>
                              <Checkbox
                                id={checkboxId}
                                data-lody-memory-delete-files=""
                                checked={deleteLocalFiles}
                                disabled={archivedBusy}
                                onCheckedChange={(checked) => setDeleteLocalFiles(Boolean(checked))}
                              />
                              <span>
                                {t(
                                  'settings.memory.lodyMemory.deleteLocalFiles',
                                  'Also delete local files on this machine'
                                )}
                              </span>
                            </label>
                          ) : null}
                          <div {...stylex.props(styles.archiveActions)}>
                            <Button
                              type="button"
                              size="small"
                              variant="destructive"
                              data-lody-memory-delete-confirm=""
                              disabled={archivedBusy || !deleteTargetMachineId}
                              onClick={() => void handleDeleteArchived(repo)}
                            >
                              {isDeleting ? <Spinner size="small" label={null} /> : null}
                              {t(
                                'settings.memory.lodyMemory.deletePermanently',
                                'Delete permanently'
                              )}
                            </Button>
                            <Button
                              type="button"
                              size="small"
                              variant="ghost"
                              disabled={archivedBusy}
                              onClick={() => {
                                setConfirmDeleteRepoId(null);
                                setDeleteLocalFiles(false);
                                setArchivedError(null);
                              }}
                            >
                              {t('common.cancel', 'Cancel')}
                            </Button>
                          </div>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {createOpen ? (
        <CreateLodyMemoryDialog
          selectedMachineId={selectedMachineId}
          selectedMachineOnline={selectedMachineOnline}
          selectedMachineSupported={selectedMachineSupported}
          cloudAvailable={cloudAvailable}
          showEncryptedNotice={cloudMemoryCapability && isEncryptedWorkspace}
          encryptedCloudNotice={encryptedCloudNotice}
          unsupportedNotice={unsupportedNotice}
          failed={failedCreate}
          onClose={() => {
            setCreateOpen(false);
            setFailedCreate(null);
          }}
          onCreate={(machineId, draft) => {
            setCreateOpen(false);
            setFailedCreate(null);
            void saveForm(
              async () => {
                const { description, ...rest } = draft;
                const response = await actions.createRepo(machineId, {
                  ...rest,
                  ...(description ? { description } : {}),
                });
                if (!response.ok) {
                  throw new Error(
                    response.error ||
                      t('memoryPicker.createFailed', 'Could not create memory repository.')
                  );
                }
              },
              {
                pendingTitle: t('common.saving'),
                failureTitle: t('common.saveNamedFailed', { name: draft.name }),
                reopen: (message) => {
                  if (formOpenRef.current) return false;
                  setFailedCreate({ draft, message });
                  setCreateOpen(true);
                  return true;
                },
              }
            );
          }}
        />
      ) : null}

      {activeEditRepo ? (
        <EditLodyMemoryDialog
          key={activeEditRepo.id}
          repo={activeEditRepo}
          controlMachineId={resolveControlMachineId(activeEditRepo)}
          hostMachineOnline={
            activeEditRepo.storage.kind === 'local' &&
            supportedOnlineIds.has(activeEditRepo.storage.machineId)
          }
          isLocalMachine={
            activeEditRepo.storage.kind === 'local' &&
            Boolean(localMachineId && activeEditRepo.storage.machineId === localMachineId)
          }
          failed={failedEdit}
          onClose={() => {
            setEditRepoId(null);
            setFailedEdit(null);
          }}
          onGetRepoInfo={actions.getRepoInfo}
          onUpdate={(machineId, draft) => {
            const repo = activeEditRepo;
            setEditRepoId(null);
            setFailedEdit(null);
            void saveForm(
              async () => {
                const response = await actions.updateRepo(machineId, {
                  memoryId: repo.id,
                  ...draft,
                });
                if (!response.ok) {
                  throw new Error(response.error || t('settings.memory.saveError'));
                }
              },
              {
                pendingTitle: t('common.saving'),
                failureTitle: t('common.saveNamedFailed', { name: repo.name }),
                reopen:
                  'isArchived' in draft
                    ? undefined
                    : (message) => {
                        if (formOpenRef.current) return false;
                        setFailedEdit({ draft, message });
                        setEditRepoId(repo.id);
                        return true;
                      },
              }
            );
          }}
        />
      ) : null}

      {activeBrowseRepo && activeBrowseTarget && browseState ? (
        <Dialog.Root
          open
          onOpenChange={(open) => {
            if (!open) setBrowseState(null);
          }}
        >
          <Dialog.Content closeButton={false} style={BROWSER_DIALOG_STYLE}>
            <div {...stylex.props(styles.browserHeader)}>
              <div {...stylex.props(styles.browserHeaderTitle)}>
                <MemoryProviderLogo
                  providerId={LODY_MEMORY_PROVIDER_ID}
                  brandColor
                  decorative
                  size="small"
                />
                <Dialog.Title>{activeBrowseRepo.name}</Dialog.Title>
              </div>
              <Button
                type="button"
                size="small"
                variant="ghost"
                icon
                aria-label={t('common.close')}
                onClick={() => setBrowseState(null)}
              >
                <X size={16} />
              </Button>
            </div>
            <Dialog.Description className={stylex.props(catalog.srOnly).className}>
              {t(
                'settings.memory.lodyMemory.browseDescription',
                'Browse and edit Markdown files in this Lody Memory repository.'
              )}
            </Dialog.Description>
            <div {...stylex.props(styles.browserFrame)}>
              <MemoryRepoBrowser
                repo={activeBrowseRepo}
                machineId={activeBrowseTarget.machineId}
                machineOnline={activeBrowseTarget.online}
                machineLabel={activeBrowseTarget.label}
                initialPath={browseState.initialPath}
                onOpenRepoSettings={
                  activeBrowseIsOwner
                    ? () => {
                        const id = activeBrowseRepo.id;
                        setBrowseState(null);
                        setEditRepoId(id);
                      }
                    : undefined
                }
              />
            </div>
          </Dialog.Content>
        </Dialog.Root>
      ) : null}
    </section>
  );
}

function VisibilityToggle({
  labelId,
  value,
  onChange,
}: {
  readonly labelId: string;
  readonly value: MemoryRepoVisibility;
  readonly onChange: (next: MemoryRepoVisibility) => void;
}) {
  const { t } = useTranslation();
  return (
    <Field label={t('settings.memory.lodyMemory.visibility', 'Visibility')} labelId={labelId}>
      <ToggleGroup<MemoryRepoVisibility>
        aria-labelledby={labelId}
        size="small"
        value={[value]}
        onValueChange={(next) => {
          const picked = next[0];
          if (picked) onChange(picked);
        }}
      >
        <Toggle value="private">
          {t('settings.memory.lodyMemory.visibilityPrivate', 'Private')}
        </Toggle>
        <Toggle value="workspace">
          {t('settings.memory.lodyMemory.visibilityWorkspace', 'Workspace shared')}
        </Toggle>
      </ToggleGroup>
    </Field>
  );
}

type FailedForm<Draft> = { readonly draft: Draft; readonly message: string };
type MemoryEditDraft = {
  readonly name: string;
  readonly description: string;
  readonly visibility: MemoryRepoVisibility;
};
type MemoryCreateDraft = MemoryEditDraft & { readonly storageKind: StorageKind };

function CreateLodyMemoryDialog({
  failed,
  selectedMachineId,
  selectedMachineOnline,
  selectedMachineSupported,
  cloudAvailable,
  showEncryptedNotice,
  encryptedCloudNotice,
  unsupportedNotice,
  onClose,
  onCreate,
}: {
  readonly selectedMachineId: MachineId | null;
  readonly selectedMachineOnline: boolean;
  readonly selectedMachineSupported: boolean;
  readonly cloudAvailable: boolean;
  readonly showEncryptedNotice: boolean;
  readonly encryptedCloudNotice: string;
  readonly unsupportedNotice: string;
  readonly onClose: () => void;
  readonly failed: FailedForm<MemoryCreateDraft> | null;
  /** Creates in the background; the owner has already closed the dialog. */
  readonly onCreate: (machineId: MachineId, draft: MemoryCreateDraft) => void;
}) {
  const { t } = useTranslation();
  const visibilityLabelId = useId();
  const storageLabelId = useId();
  const [name, setName] = useState(failed?.draft.name ?? '');
  const [description, setDescription] = useState(failed?.draft.description ?? '');
  const [visibility, setVisibility] = useState<MemoryRepoVisibility>(
    failed?.draft.visibility ?? 'private'
  );
  const [storageKind, setStorageKind] = useState<StorageKind>(failed?.draft.storageKind ?? 'local');
  const [error, setError] = useState<string | null>(failed?.message ?? null);

  const effectiveStorageKind: StorageKind = cloudAvailable ? storageKind : 'local';

  const handleSubmit = () => {
    const trimmedName = name.trim();
    if (!trimmedName) return;
    if (!selectedMachineId) {
      setError(t('settings.memory.noMachine'));
      return;
    }
    if (!selectedMachineOnline) {
      setError(t('settings.memory.offline'));
      return;
    }
    if (!selectedMachineSupported) {
      setError(unsupportedNotice);
      return;
    }
    onCreate(selectedMachineId, {
      name: trimmedName,
      description: description.trim(),
      visibility,
      storageKind: effectiveStorageKind,
    });
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Content
        data-lody-memory-create-dialog=""
        width={SETTINGS_EDITOR_DIALOG_WIDTH}
        xstyle={settingsEditorDialogStyles.panel}
      >
        <Dialog.Header>
          <Dialog.Title>
            {t('settings.memory.lodyMemory.createTitle', 'New memory repository')}
          </Dialog.Title>
          <Dialog.Description>
            {t(
              'settings.memory.lodyMemory.createDescription',
              'Create a Markdown-backed Lody Memory repository for your Bots.'
            )}
          </Dialog.Description>
        </Dialog.Header>
        <form
          {...stylex.props(catalog.editorForm)}
          onSubmit={(event) => {
            event.preventDefault();
            handleSubmit();
          }}
        >
          <div {...stylex.props(catalog.editorBody)}>
            <Field label={t('settings.memory.name')}>
              <Input
                autoFocus
                required
                aria-label={t('settings.memory.name')}
                placeholder={t('memoryPicker.newMemoryPlaceholder', 'Memory name')}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label={t('settings.memory.fields.description')}>
              <Textarea
                rows={2}
                aria-label={t('settings.memory.fields.description')}
                placeholder={t(
                  'settings.memory.lodyMemory.descriptionPlaceholder',
                  'What this memory stores'
                )}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <VisibilityToggle
              labelId={visibilityLabelId}
              value={visibility}
              onChange={setVisibility}
            />
            {cloudAvailable ? (
              <Field
                label={t('settings.memory.lodyMemory.storage', 'Storage')}
                labelId={storageLabelId}
              >
                <ToggleGroup<StorageKind>
                  aria-labelledby={storageLabelId}
                  size="small"
                  value={[effectiveStorageKind]}
                  onValueChange={(next) => {
                    const picked = next[0];
                    if (picked) setStorageKind(picked);
                  }}
                >
                  <Toggle value="local">
                    <HardDrive size={14} aria-hidden="true" />
                    {t('memoryPicker.storageLocal', 'Local')}
                  </Toggle>
                  <Toggle value="cloud">
                    <Cloud size={14} aria-hidden="true" />
                    {t('settings.memory.lodyMemory.storageCloudSync', 'Cloud sync')}
                  </Toggle>
                </ToggleGroup>
              </Field>
            ) : null}
            {showEncryptedNotice ? (
              <FormMessage tone="warning">{encryptedCloudNotice}</FormMessage>
            ) : null}
            {error ? <FormMessage tone="error">{error}</FormMessage> : null}
          </div>
          <Dialog.Footer>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={!name.trim()}>
              {t('common.create')}
            </Button>
          </Dialog.Footer>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function EditLodyMemoryDialog({
  failed,
  repo,
  controlMachineId,
  hostMachineOnline,
  isLocalMachine,
  onClose,
  onGetRepoInfo,
  onUpdate,
}: {
  readonly repo: MemoryRepoDoc;
  readonly controlMachineId: MachineId | null;
  readonly hostMachineOnline: boolean;
  readonly isLocalMachine: boolean;
  readonly onClose: () => void;
  readonly onGetRepoInfo: ReturnType<typeof useMemoryRepoActions>['getRepoInfo'];
  readonly failed: FailedForm<MemoryEditDraft> | null;
  /** Saves in the background; the owner has already closed the dialog. */
  readonly onUpdate: (machineId: MachineId, draft: MemoryEditDraft | { isArchived: true }) => void;
}) {
  const { t } = useTranslation();
  const { copyTextToClipboard } = useWindowClipboard();
  const visibilityLabelId = useId();
  const [name, setName] = useState(failed?.draft.name ?? repo.name);
  const [description, setDescription] = useState(
    failed?.draft.description ?? repo.description ?? ''
  );
  const [visibility, setVisibility] = useState<MemoryRepoVisibility>(
    failed?.draft.visibility ?? repo.visibility
  );
  const [localPath, setLocalPath] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [error, setError] = useState<string | null>(failed?.message ?? null);

  const hostMachineId = repo.storage.kind === 'local' ? repo.storage.machineId : null;

  useEffect(() => {
    setLocalPath(null);
    if (!hostMachineId || !hostMachineOnline) {
      return undefined;
    }
    let cancelled = false;
    void onGetRepoInfo(hostMachineId, { memoryId: repo.id })
      .then((response) => {
        if (!cancelled) {
          setLocalPath(response.ok && response.localPath ? response.localPath : null);
        }
      })
      .catch(() => {
        if (!cancelled) setLocalPath(null);
      });
    return () => {
      cancelled = true;
    };
  }, [hostMachineId, hostMachineOnline, onGetRepoInfo, repo.id]);

  const isElectron = isElectronRenderer();
  const fileActionPlatform = normalizeSessionFileActionPlatform(
    typeof window === 'undefined' ? undefined : window.__LODY_PLATFORM__?.os
  );
  const openFolderLabel = resolveOpenFolderInFileManagerLabel(fileActionPlatform, t);
  const copyPathLabel = t('sessions.copyPath', 'Copy path');
  const { localHost: canOpenLocalFolder } = resolveSessionFileActionAvailability({
    isElectronRenderer: isElectron,
    isLocalMachine,
    hasHostPath: Boolean(localPath),
    hasFileProvider: false,
  });

  const handleCopyPath = async () => {
    if (!localPath) return;
    try {
      await copyTextToClipboard(localPath);
      toast.success(t('memoryBrowser.pathCopied', 'Path copied'));
    } catch {
      toast.error(t('sessions.pathCopyFailed', 'Failed to copy path'));
    }
  };

  const handleOpenLocalFolder = async () => {
    if (!localPath || !canOpenLocalFolder) return;
    const services = getIpcServices();
    if (!services) {
      toast.error(t('sessions.openFolder.failed', 'Could not open that folder'));
      return;
    }
    try {
      const result = await services.app.openLocalPath(localPath);
      if (!result.opened) {
        toast.error(t('sessions.openFolder.failed', 'Could not open that folder'));
      }
    } catch {
      toast.error(t('sessions.openFolder.failed', 'Could not open that folder'));
    }
  };

  const handleSave = () => {
    const trimmedName = name.trim();
    if (!trimmedName) return;
    if (!controlMachineId) {
      setError(t('settings.memory.offline'));
      return;
    }
    onUpdate(controlMachineId, {
      name: trimmedName,
      description: description.trim(),
      visibility,
    });
  };

  const handleArchive = () => {
    if (!controlMachineId) {
      setError(t('settings.memory.offline'));
      return;
    }
    onUpdate(controlMachineId, { isArchived: true });
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Content
        data-lody-memory-edit-dialog={repo.id}
        width={SETTINGS_EDITOR_DIALOG_WIDTH}
        xstyle={settingsEditorDialogStyles.panel}
      >
        <Dialog.Header>
          <Dialog.Title>
            {t('settings.memory.lodyMemory.editTitle', 'Edit memory repository')}
          </Dialog.Title>
          <Dialog.Description>
            {t(
              'settings.memory.lodyMemory.editDescription',
              'Update metadata and sharing visibility for this repository.'
            )}
          </Dialog.Description>
        </Dialog.Header>
        <form
          {...stylex.props(catalog.editorForm)}
          onSubmit={(event) => {
            event.preventDefault();
            handleSave();
          }}
        >
          <div {...stylex.props(catalog.editorBody)}>
            <Field label={t('settings.memory.name')}>
              <Input
                autoFocus
                required
                aria-label={t('settings.memory.name')}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label={t('settings.memory.fields.description')}>
              <Textarea
                rows={2}
                aria-label={t('settings.memory.fields.description')}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <VisibilityToggle
              labelId={visibilityLabelId}
              value={visibility}
              onChange={setVisibility}
            />
            {localPath ? (
              <Field label={t('settings.memory.lodyMemory.localPath', 'Local path')}>
                <div {...stylex.props(styles.localPathRow)}>
                  <code
                    data-lody-memory-local-path=""
                    data-text-selectable=""
                    title={localPath}
                    {...stylex.props(styles.localPathCode)}
                  >
                    {localPath}
                  </code>
                  <div {...stylex.props(styles.localPathActions)}>
                    <Button
                      type="button"
                      size="mini"
                      variant="ghost"
                      icon
                      data-lody-memory-copy-path=""
                      aria-label={copyPathLabel}
                      title={copyPathLabel}
                      onClick={() => void handleCopyPath()}
                    >
                      <Copy size={13} />
                    </Button>
                    {canOpenLocalFolder ? (
                      <Button
                        type="button"
                        size="mini"
                        variant="ghost"
                        icon
                        data-lody-memory-open-folder=""
                        aria-label={openFolderLabel}
                        title={openFolderLabel}
                        onClick={() => void handleOpenLocalFolder()}
                      >
                        <FolderOpen size={13} />
                      </Button>
                    ) : null}
                  </div>
                </div>
              </Field>
            ) : null}
            <div {...stylex.props(surface.formBlock, styles.archiveBlock)}>
              {confirmArchive ? (
                <>
                  <p {...stylex.props(styles.archiveMessage)}>
                    {t(
                      'settings.memory.lodyMemory.archiveConfirmMessage',
                      'Archive this repository? It will be hidden from the workspace catalog.'
                    )}
                  </p>
                  <div {...stylex.props(styles.archiveActions)}>
                    <Button
                      type="button"
                      size="small"
                      variant="destructive"
                      onClick={handleArchive}
                    >
                      {t('settings.memory.lodyMemory.confirmArchive', 'Confirm archive')}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      onClick={() => setConfirmArchive(false)}
                    >
                      {t('common.cancel')}
                    </Button>
                  </div>
                </>
              ) : (
                <Button
                  type="button"
                  size="small"
                  variant="ghost"
                  tone="destructive"
                  onClick={() => {
                    setConfirmArchive(true);
                    setError(null);
                  }}
                >
                  <Archive size={14} aria-hidden="true" />
                  {t('settings.memory.lodyMemory.archive', 'Archive repository')}
                </Button>
              )}
            </div>
            {error ? <FormMessage tone="error">{error}</FormMessage> : null}
          </div>
          <Dialog.Footer>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={!name.trim()}>
              {t('common.save')}
            </Button>
          </Dialog.Footer>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
