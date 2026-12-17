import {
  LODY_MEMORY_PROVIDER_ID,
  getAgentRoleEmoji,
  machineSupportsMemoryRepos,
  type MachineId,
  type MachineMemoryRepoResponse,
  type MemoryRepoDoc,
  type MemoryRepoId,
  type MemoryRepoVisibility,
} from '@lody/shared';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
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
  Cloud,
  FolderOpen,
  HardDrive,
  Pencil,
  Plus,
  Search,
  Users,
  X,
} from 'lucide-react';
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

type CloudStatus = NonNullable<MachineMemoryRepoResponse['cloudStatus']>;
type SearchHit = NonNullable<MachineMemoryRepoResponse['hits']>[number];
type StorageKind = 'local' | 'cloud';

type BrowseState = {
  readonly repoId: MemoryRepoId;
  readonly initialPath?: string;
};

type UsageChip =
  | { readonly key: string; readonly kind: 'bot'; readonly label: string }
  | { readonly key: string; readonly kind: 'role'; readonly label: string; readonly emoji: string };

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
  const { repos, usageByRepoId } = useMemoryRepos();
  const actions = useMemoryRepoActions();
  const cloudMemoryCapability = useAppCapability('cloudMemory');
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
  const [browseState, setBrowseState] = useState<BrowseState | null>(null);
  const [editRepoId, setEditRepoId] = useState<MemoryRepoId | null>(null);
  const [migratingRepoId, setMigratingRepoId] = useState<MemoryRepoId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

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
  const canProbeCloud = cloudMemoryCapability && !isEncryptedWorkspace && canCreate;

  useEffect(() => {
    if (!canProbeCloud || !selectedMachineId) {
      setCloudStatus(null);
      return undefined;
    }
    let cancelled = false;
    setCloudStatus(null);
    void actions
      .getCloudStatus(selectedMachineId)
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
    cloudMemoryCapability && !isEncryptedWorkspace && Boolean(cloudStatus?.available);

  const sortedRepos = useMemo(
    () => repos.slice().sort((left, right) => left.name.localeCompare(right.name)),
    [repos]
  );

  const reposById = useMemo(
    () => new Map<MemoryRepoId, MemoryRepoDoc>(sortedRepos.map((repo) => [repo.id, repo])),
    [sortedRepos]
  );

  const searchMachineId = useMemo(() => {
    if (canCreate && selectedMachineId) return selectedMachineId;
    if (localMachineId && supportedOnlineIds.has(localMachineId)) return localMachineId;
    return null;
  }, [canCreate, localMachineId, selectedMachineId, supportedOnlineIds]);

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
    if (!searchMachineId) {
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
    const online = Boolean(machineId && supportedOnlineIds.has(machineId));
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

      {cloudMemoryCapability && isEncryptedWorkspace ? (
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
              disabled={!searchMachineId || searching}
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
            const usageChips: UsageChip[] = [
              ...(usage?.bots ?? []).map((bot) => ({
                key: `bot:${bot.id}`,
                kind: 'bot' as const,
                label: bot.name,
              })),
              ...(usage?.roles ?? []).map((role) => ({
                key: `role:${role.id}`,
                kind: 'role' as const,
                label: role.name,
                emoji: getAgentRoleEmoji(role),
              })),
            ];
            const visibleChips = usageChips.slice(0, MAX_USAGE_CHIPS);
            const overflowChips = usageChips.slice(MAX_USAGE_CHIPS);

            const targetKind: StorageKind = isCloud ? 'local' : 'cloud';
            const migrateMachineId = isCloud ? selectedMachineId : hostMachineId;
            const migrateMachineReady = Boolean(
              migrateMachineId && supportedOnlineIds.has(migrateMachineId)
            );
            const isMigrating = migratingRepoId === repo.id;
            const showMigrateButton =
              isOwner && cloudMemoryCapability && (isEncryptedWorkspace || cloudAvailable);
            const migrateDisabled =
              isEncryptedWorkspace || !migrateMachineReady || Boolean(migratingRepoId);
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
                        {visibleChips.map((chip) =>
                          chip.kind === 'bot' ? (
                            <Badge
                              key={chip.key}
                              icon={<Bot {...stylex.props(styles.badgeIcon)} />}
                            >
                              {chip.label}
                            </Badge>
                          ) : (
                            <Badge key={chip.key}>{`${chip.emoji} ${chip.label}`}</Badge>
                          )
                        )}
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

      {createOpen ? (
        <CreateLodyMemoryDialog
          selectedMachineId={selectedMachineId}
          selectedMachineOnline={selectedMachineOnline}
          selectedMachineSupported={selectedMachineSupported}
          cloudAvailable={cloudAvailable}
          showEncryptedNotice={cloudMemoryCapability && isEncryptedWorkspace}
          encryptedCloudNotice={encryptedCloudNotice}
          unsupportedNotice={unsupportedNotice}
          onClose={() => setCreateOpen(false)}
          onCreate={actions.createRepo}
        />
      ) : null}

      {activeEditRepo ? (
        <EditLodyMemoryDialog
          key={activeEditRepo.id}
          repo={activeEditRepo}
          controlMachineId={resolveControlMachineId(activeEditRepo)}
          onClose={() => setEditRepoId(null)}
          onUpdate={actions.updateRepo}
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
  disabled,
  onChange,
}: {
  readonly labelId: string;
  readonly value: MemoryRepoVisibility;
  readonly disabled: boolean;
  readonly onChange: (next: MemoryRepoVisibility) => void;
}) {
  const { t } = useTranslation();
  return (
    <Field label={t('settings.memory.lodyMemory.visibility', 'Visibility')} labelId={labelId}>
      <ToggleGroup<MemoryRepoVisibility>
        aria-labelledby={labelId}
        size="small"
        disabled={disabled}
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

function CreateLodyMemoryDialog({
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
  readonly onCreate: ReturnType<typeof useMemoryRepoActions>['createRepo'];
}) {
  const { t } = useTranslation();
  const visibilityLabelId = useId();
  const storageLabelId = useId();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState<MemoryRepoVisibility>('private');
  const [storageKind, setStorageKind] = useState<StorageKind>('local');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveStorageKind: StorageKind = cloudAvailable ? storageKind : 'local';

  const handleSubmit = async () => {
    if (saving) return;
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
    setSaving(true);
    setError(null);
    try {
      const trimmedDescription = description.trim();
      const response = await onCreate(selectedMachineId, {
        name: trimmedName,
        ...(trimmedDescription ? { description: trimmedDescription } : {}),
        visibility,
        storageKind: effectiveStorageKind,
      });
      if (!response.ok) {
        setError(
          response.error || t('memoryPicker.createFailed', 'Could not create memory repository.')
        );
        return;
      }
      onClose();
    } catch (createError) {
      setError(
        createError instanceof Error
          ? createError.message
          : t('memoryPicker.createFailed', 'Could not create memory repository.')
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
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
              'Create a Markdown-backed Lody Memory repository for your Bots and Agent Roles.'
            )}
          </Dialog.Description>
        </Dialog.Header>
        <form
          {...stylex.props(catalog.editorForm)}
          onSubmit={(event) => {
            event.preventDefault();
            void handleSubmit();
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
                disabled={saving}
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
                disabled={saving}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <VisibilityToggle
              labelId={visibilityLabelId}
              value={visibility}
              disabled={saving}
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
                  disabled={saving}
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
            <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={saving || !name.trim()}>
              {saving ? <Spinner size="small" /> : null}
              {t('common.create')}
            </Button>
          </Dialog.Footer>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}

function EditLodyMemoryDialog({
  repo,
  controlMachineId,
  onClose,
  onUpdate,
}: {
  readonly repo: MemoryRepoDoc;
  readonly controlMachineId: MachineId | null;
  readonly onClose: () => void;
  readonly onUpdate: ReturnType<typeof useMemoryRepoActions>['updateRepo'];
}) {
  const { t } = useTranslation();
  const visibilityLabelId = useId();
  const [name, setName] = useState(repo.name);
  const [description, setDescription] = useState(repo.description ?? '');
  const [visibility, setVisibility] = useState<MemoryRepoVisibility>(repo.visibility);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [saving, setSaving] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const busy = saving || archiving;

  const handleSave = async () => {
    if (busy) return;
    const trimmedName = name.trim();
    if (!trimmedName) return;
    if (!controlMachineId) {
      setError(t('settings.memory.offline'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const response = await onUpdate(controlMachineId, {
        memoryId: repo.id,
        name: trimmedName,
        description: description.trim(),
        visibility,
      });
      if (!response.ok) {
        setError(response.error || t('settings.memory.saveError'));
        return;
      }
      onClose();
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : t('settings.memory.saveError'));
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = async () => {
    if (busy) return;
    if (!controlMachineId) {
      setError(t('settings.memory.offline'));
      return;
    }
    setArchiving(true);
    setError(null);
    try {
      const response = await onUpdate(controlMachineId, {
        memoryId: repo.id,
        isArchived: true,
      });
      if (!response.ok) {
        setError(response.error || t('settings.memory.saveError'));
        return;
      }
      onClose();
    } catch (archiveError) {
      setError(
        archiveError instanceof Error ? archiveError.message : t('settings.memory.saveError')
      );
    } finally {
      setArchiving(false);
    }
  };

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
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
            void handleSave();
          }}
        >
          <div {...stylex.props(catalog.editorBody)}>
            <Field label={t('settings.memory.name')}>
              <Input
                autoFocus
                required
                aria-label={t('settings.memory.name')}
                value={name}
                disabled={busy}
                onChange={(event) => setName(event.target.value)}
              />
            </Field>
            <Field label={t('settings.memory.fields.description')}>
              <Textarea
                rows={2}
                aria-label={t('settings.memory.fields.description')}
                value={description}
                disabled={busy}
                onChange={(event) => setDescription(event.target.value)}
              />
            </Field>
            <VisibilityToggle
              labelId={visibilityLabelId}
              value={visibility}
              disabled={busy}
              onChange={setVisibility}
            />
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
                      disabled={busy}
                      onClick={() => void handleArchive()}
                    >
                      {archiving ? <Spinner size="small" /> : null}
                      {t('settings.memory.lodyMemory.confirmArchive', 'Confirm archive')}
                    </Button>
                    <Button
                      type="button"
                      size="small"
                      variant="ghost"
                      disabled={busy}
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
                  disabled={busy}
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
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" disabled={busy || !name.trim()}>
              {saving ? <Spinner size="small" /> : null}
              {t('common.save')}
            </Button>
          </Dialog.Footer>
        </form>
      </Dialog.Content>
    </Dialog.Root>
  );
}
