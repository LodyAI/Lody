import { useCallback, useMemo } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as stylex from '@stylexjs/stylex';
import {
  AlertCircle,
  ArrowUpDown,
  ChevronDown,
  FolderGit2,
  Github,
  GitPullRequest,
  Info,
  Layers,
  List,
  RefreshCw,
  Search,
  Settings,
  X,
} from 'lucide-react';
import {
  DEFAULT_GITHUB_BASE_URL,
  buildPrOverviewRepoOptions,
  buildSessionPullRequestIndex,
  filterPrOverviewItems,
  groupAndSortPrOverviewItems,
  isPrOverviewOpenDisplayStatus,
  mergeRemotePullRequests,
  remoteRepoKey,
  resolveProjectGitHubRepo,
  resolveProjectRemoteRepo,
  type MachineId,
  type PrOverviewAttentionFilter,
  type PrOverviewFilter,
  type PrOverviewGroupMode,
  type PrOverviewItem,
  type PrOverviewKnownRepo,
  type PrOverviewLinkedSession,
  type PrOverviewRepoOption,
  type PrOverviewSortMode,
  type PrOverviewStateFilter,
  type SessionId,
  type SessionMeta,
} from '@lody/shared';
import { usePlatform } from '@lody/platform/react';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Tooltip } from '@lody/ui/tooltip';
import { cn } from '@lody/views/lib/cn';
import { Menu } from '@/ui/menu';
import {
  WINDOW_DRAG_EXEMPT_CLASS,
  useMacTrafficLightRowPadStyle,
  useWindowDragRegionStyle,
  useWindowsCaptionPadStyle,
  useWindowsCaptionRowPadStyle,
} from '@/ui/window-drag-region';
import { prLinkOpenDestinationAtom, setMobileDrawerOpenAtom } from '@/atoms';
import { mainPageAtWindowEdgeAtom, showNavigationSidebarAtom } from '@/atoms/layout-state';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import { localMachineIdAtom } from '@/atoms/local-probe';
import {
  onlineMachineIdsAtom,
  realOnlineMachineIdsAtom,
  sessionLiveStatusesAtom,
} from '@/atoms/presence';
import { isMacOSElectronRenderer, useElectronFullscreen } from '@/lib/electron';
import { isNativeAppShell } from '@/lib/native-platform';
import { openExternalUrl } from '@/lib/native-browser';
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
import { GitLabIcon } from '@/lib/git-host-presentation';
import { toast } from '@/lib/toast';
import {
  useVisibleArchivedSessionMetas,
  useVisibleSessionMetas,
} from '@/hooks/use-visible-session-metas';
import { useIsMobile } from '@/hooks/use-mobile';
import { useVisibleLocalProjects } from '@/hooks/use-visible-local-projects';
import { useVisibleMachineMetas } from '@/hooks/use-visible-machine-metas';
import { useSessionActions } from '@/hooks/use-session-actions';
import { useRepoPullRequests } from '@/hooks/use-repo-pull-requests';
import { useStableNow } from '@/hooks/use-stable-now';
import { SidebarHistoryControls } from '@/components/sidebar-history-controls';
import {
  canMachineHandleGitLabMrRpc,
  canOpenPrTargetInApp,
  prTargetToSearchParams,
  type PrTarget,
} from '@/components/sessions/pr-tab-target';
import { PrOverviewRow } from './pr-overview-row';
import { prOverviewStyles as styles } from './pr-overview.stylex';

export type PrOverviewSearchParams = {
  repo?: string;
  state?: PrOverviewStateFilter;
  linked?: boolean;
  attention?: PrOverviewAttentionFilter;
  group?: PrOverviewGroupMode;
  sort?: PrOverviewSortMode;
  q?: string;
};

export function parsePrOverviewSearch(search: Record<string, unknown>): PrOverviewSearchParams {
  const state =
    search.state === 'open' ||
    search.state === 'merged' ||
    search.state === 'closed' ||
    search.state === 'all'
      ? search.state
      : undefined;
  const attention =
    search.attention === 'all' ||
    search.attention === 'settled_unmerged' ||
    search.attention === 'needs_action'
      ? search.attention
      : undefined;
  const group = search.group === 'repo' || search.group === 'flat' ? search.group : undefined;
  const sort = search.sort === 'attention' || search.sort === 'updated' ? search.sort : undefined;
  const linked =
    search.linked === true || search.linked === '1' || search.linked === 'true' ? true : undefined;
  const repo =
    typeof search.repo === 'string' && search.repo.trim() ? search.repo.trim() : undefined;
  const q = typeof search.q === 'string' && search.q ? search.q : undefined;
  return {
    ...(repo ? { repo } : {}),
    ...(state ? { state } : {}),
    ...(linked ? { linked } : {}),
    ...(attention ? { attention } : {}),
    ...(group ? { group } : {}),
    ...(sort ? { sort } : {}),
    ...(q ? { q } : {}),
  };
}

export type PrOverviewRemoteStatus = {
  hasHostedGitHub: boolean;
  hasAnyRemoteAccess: boolean;
  canRefresh?: boolean;
  isLocalPlatform?: boolean;
  isFetching: boolean;
  lastUpdatedAtMs: number | null;
  error: string | null;
};

export type PrOverviewContentProps = {
  items: readonly PrOverviewItem[];
  repoOptions: readonly PrOverviewRepoOption[];
  filter: PrOverviewFilter;
  groupMode: PrOverviewGroupMode;
  sortMode: PrOverviewSortMode;
  remoteStatus: PrOverviewRemoteStatus;
  nowMs?: number;
  nonArchivableSessionIds?: ReadonlySet<string>;
  showSidebarToggle?: boolean;
  hasMacOSTitlebarInset?: boolean;
  onShowSidebar?: () => void;
  onFilterChange: (patch: Partial<PrOverviewFilter>) => void;
  onGroupModeChange: (mode: PrOverviewGroupMode) => void;
  onSortModeChange: (mode: PrOverviewSortMode) => void;
  onRefresh: () => void;
  onOpenPr: (item: PrOverviewItem) => void;
  onOpenPrExternal: (item: PrOverviewItem) => void;
  onOpenSession: (session: PrOverviewLinkedSession, item: PrOverviewItem) => void;
  onStartConversation: (item: PrOverviewItem) => void;
  onArchiveActiveSessions?: (sessionIds: string[], item: PrOverviewItem) => void;
  onOpenGitHubSettings?: () => void;
};

export function PrOverviewContent({
  items,
  repoOptions,
  filter,
  groupMode,
  sortMode,
  remoteStatus,
  nowMs,
  nonArchivableSessionIds,
  showSidebarToggle = false,
  hasMacOSTitlebarInset = false,
  onShowSidebar,
  onFilterChange,
  onGroupModeChange,
  onSortModeChange,
  onRefresh,
  onOpenPr,
  onOpenPrExternal,
  onOpenSession,
  onStartConversation,
  onArchiveActiveSessions,
  onOpenGitHubSettings,
}: PrOverviewContentProps) {
  const { t } = useTranslation();
  const now = useMemo(() => new Date(nowMs ?? Date.now()), [nowMs]);
  const windowDragStyle = useWindowDragRegionStyle();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const macTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();
  const dragExemptClassName = windowDragStyle ? WINDOW_DRAG_EXEMPT_CLASS : undefined;

  const filteredItems = useMemo(() => filterPrOverviewItems(items, filter), [items, filter]);

  const effectiveGroupMode: PrOverviewGroupMode =
    filter.repoKey && filter.repoKey !== 'all' ? 'flat' : groupMode;

  const groups = useMemo(
    () => groupAndSortPrOverviewItems(filteredItems, effectiveGroupMode, sortMode),
    [filteredItems, effectiveGroupMode, sortMode]
  );

  // Compute scope-wide summary counts (respecting repo selection only so filter badges stay truthful).
  const repoScopedItems = useMemo(() => {
    if (!filter.repoKey || filter.repoKey === 'all') return items;
    return items.filter((item) => item.repoKey === filter.repoKey);
  }, [items, filter.repoKey]);

  const stats = useMemo(() => {
    let open = 0;
    let settledUnmerged = 0;
    let needsAction = 0;
    for (const item of repoScopedItems) {
      if (isPrOverviewOpenDisplayStatus(item.displayStatus)) open += 1;
      if (item.settledButUnmerged) settledUnmerged += 1;
      if (item.needsAttention) needsAction += 1;
    }
    return { open, settledUnmerged, needsAction, total: repoScopedItems.length };
  }, [repoScopedItems]);

  const selectedRepoOption = useMemo(
    () =>
      filter.repoKey && filter.repoKey !== 'all'
        ? (repoOptions.find((r) => r.repoKey === filter.repoKey) ?? null)
        : null,
    [filter.repoKey, repoOptions]
  );

  const hasActiveNarrowing =
    Boolean(filter.repoKey && filter.repoKey !== 'all') ||
    filter.state !== 'open' ||
    filter.linkedOnly ||
    filter.attention !== 'all' ||
    filter.query.trim().length > 0;

  const stateTabs: Array<{ value: PrOverviewStateFilter; label: string }> = [
    { value: 'open', label: t('prs.filter.state.open', 'Open') },
    { value: 'merged', label: t('prs.filter.state.merged', 'Merged') },
    { value: 'closed', label: t('prs.filter.state.closed', 'Closed') },
    { value: 'all', label: t('prs.filter.state.all', 'All') },
  ];

  return (
    <Tooltip.Provider>
      <div {...stylex.props(styles.screen)}>
        <header
          {...stylex.props(
            styles.header,
            showSidebarToggle && hasMacOSTitlebarInset && styles.headerBesideTrafficLights,
            windowDragStyle,
            windowsCaptionPadStyle,
            windowsCaptionRowPadStyle,
            macTrafficLightRowPadStyle
          )}
        >
          {showSidebarToggle && onShowSidebar ? (
            <SidebarHistoryControls
              onToggleSidebar={onShowSidebar}
              className={cn(stylex.props(styles.sidebarToggle).className, dragExemptClassName)}
            />
          ) : null}

          <div {...stylex.props(styles.titleGroup)}>
            <GitPullRequest {...stylex.props(styles.titleGlyph)} />
            <h1 {...stylex.props(styles.title)}>{t('prs.title', 'Pull Requests')}</h1>
          </div>

          <div {...stylex.props(styles.headerSpacer)} />

          <div {...stylex.props(styles.headerMeta)}>
            {remoteStatus.lastUpdatedAtMs ? (
              <span {...stylex.props(styles.syncLabel)}>
                {t('prs.syncedAgo', 'Synced {{time}}', {
                  time: formatCompactRelativeTime(remoteStatus.lastUpdatedAtMs, now),
                })}
              </span>
            ) : null}
            {remoteStatus.canRefresh !== false ? (
              <Button
                type="button"
                variant="ghost"
                size="small"
                className={dragExemptClassName}
                onClick={onRefresh}
                disabled={remoteStatus.isFetching}
                aria-label={t('prs.refresh', 'Refresh')}
              >
                <RefreshCw
                  {...stylex.props(styles.glyph14, remoteStatus.isFetching && styles.spin)}
                />
                {t('prs.refresh', 'Refresh')}
              </Button>
            ) : null}
          </div>
        </header>

        <div {...stylex.props(styles.scrollBody)}>
          <div {...stylex.props(styles.container)}>
            {/* Toolbar */}
            <div {...stylex.props(styles.toolbar)}>
              <div {...stylex.props(styles.toolbarRow)}>
                {/* Repository Selector */}
                <Menu.Root>
                  <Menu.Trigger
                    render={
                      <Button type="button" variant="secondary" size="small">
                        <FolderGit2 {...stylex.props(styles.glyph14)} />
                        <span {...stylex.props(styles.repoTriggerLabel)}>
                          {selectedRepoOption
                            ? selectedRepoOption.repoFullName
                            : t('prs.filter.allRepos', 'All repositories')}
                        </span>
                        <ChevronDown {...stylex.props(styles.glyph14)} />
                      </Button>
                    }
                  />
                  <Menu.Content align="start" minWidth={240}>
                    <Menu.RadioGroup
                      value={filter.repoKey ?? 'all'}
                      onValueChange={(value) => {
                        onFilterChange({ repoKey: value === 'all' ? null : value });
                      }}
                    >
                      <Menu.RadioItem value="all">
                        {t('prs.filter.allRepos', 'All repositories')}
                      </Menu.RadioItem>
                      {repoOptions.map((repo) => (
                        <Menu.RadioItem key={repo.repoKey} value={repo.repoKey}>
                          {repo.repoFullName}
                          {repo.openCount > 0 ? ` (${repo.openCount})` : ''}
                        </Menu.RadioItem>
                      ))}
                    </Menu.RadioGroup>
                  </Menu.Content>
                </Menu.Root>

                {/* State segmented control */}
                <div
                  {...stylex.props(styles.segmentedTray)}
                  role="tablist"
                  aria-label={t('prs.filter.stateLabel', 'Pull request state')}
                >
                  {stateTabs.map((tab) => {
                    const active = filter.state === tab.value;
                    return (
                      <button
                        key={tab.value}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        {...stylex.props(
                          styles.segmentedButton,
                          active && styles.segmentedButtonActive
                        )}
                        onClick={() => onFilterChange({ state: tab.value })}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                {/* Search input */}
                <div {...stylex.props(styles.searchWrap)}>
                  <Input
                    size="small"
                    value={filter.query}
                    onChange={(event) => onFilterChange({ query: event.target.value })}
                    placeholder={t(
                      'prs.filter.searchPlaceholder',
                      'Filter by title, #number, branch, author, or chat…'
                    )}
                    leading={<Search {...stylex.props(styles.glyph14)} />}
                    trailing={
                      filter.query ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="small"
                          icon
                          aria-label={t('prs.filter.clearSearch', 'Clear search')}
                          onClick={() => onFilterChange({ query: '' })}
                        >
                          <X {...stylex.props(styles.glyph12)} />
                        </Button>
                      ) : undefined
                    }
                  />
                </div>
              </div>

              <div {...stylex.props(styles.toolbarRow)}>
                {/* Quick attention toggles */}
                <button
                  type="button"
                  aria-pressed={filter.attention === 'settled_unmerged'}
                  {...stylex.props(
                    styles.filterPill,
                    filter.attention === 'settled_unmerged' && styles.filterPillWarningActive
                  )}
                  onClick={() =>
                    onFilterChange({
                      attention:
                        filter.attention === 'settled_unmerged' ? 'all' : 'settled_unmerged',
                    })
                  }
                >
                  <AlertCircle {...stylex.props(styles.glyph12)} />
                  <span>{t('prs.filter.settledUnmerged', 'Settled · unmerged')}</span>
                  {stats.settledUnmerged > 0 ? (
                    <span {...stylex.props(styles.pillCount, styles.pillCountWarning)}>
                      {stats.settledUnmerged}
                    </span>
                  ) : null}
                </button>

                <button
                  type="button"
                  aria-pressed={filter.attention === 'needs_action'}
                  {...stylex.props(
                    styles.filterPill,
                    filter.attention === 'needs_action' && styles.filterPillActive
                  )}
                  onClick={() =>
                    onFilterChange({
                      attention: filter.attention === 'needs_action' ? 'all' : 'needs_action',
                    })
                  }
                >
                  <span>{t('prs.filter.needsAction', 'Needs attention')}</span>
                  {stats.needsAction > 0 ? (
                    <span {...stylex.props(styles.pillCount)}>{stats.needsAction}</span>
                  ) : null}
                </button>

                <button
                  type="button"
                  aria-pressed={filter.linkedOnly}
                  {...stylex.props(styles.filterPill, filter.linkedOnly && styles.filterPillActive)}
                  onClick={() => onFilterChange({ linkedOnly: !filter.linkedOnly })}
                >
                  <span>{t('prs.filter.linkedOnly', 'Linked conversations')}</span>
                </button>

                <div {...stylex.props(styles.toolbarRight)}>
                  {/* Group mode toggle (only relevant when viewing all repos) */}
                  {!selectedRepoOption ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="small"
                      onClick={() => onGroupModeChange(groupMode === 'repo' ? 'flat' : 'repo')}
                    >
                      {groupMode === 'repo' ? (
                        <Layers {...stylex.props(styles.glyph14)} />
                      ) : (
                        <List {...stylex.props(styles.glyph14)} />
                      )}
                      {groupMode === 'repo'
                        ? t('prs.group.byRepo', 'By repo')
                        : t('prs.group.flat', 'Flat list')}
                    </Button>
                  ) : null}

                  {/* Sort mode toggle */}
                  <Button
                    type="button"
                    variant="ghost"
                    size="small"
                    onClick={() =>
                      onSortModeChange(sortMode === 'attention' ? 'updated' : 'attention')
                    }
                  >
                    <ArrowUpDown {...stylex.props(styles.glyph14)} />
                    {sortMode === 'attention'
                      ? t('prs.sort.attention', 'Attention first')
                      : t('prs.sort.updated', 'Recently updated')}
                  </Button>
                </div>
              </div>
            </div>

            {/* Zero-auth / Layer 1 fallback notice */}
            {!remoteStatus.hasAnyRemoteAccess ? (
              <div {...stylex.props(styles.noticeBanner)} data-testid="pr-overview-local-notice">
                <div {...stylex.props(styles.noticeTextGroup)}>
                  <Info {...stylex.props(styles.glyph14)} />
                  <p {...stylex.props(styles.noticeText)}>
                    {remoteStatus.isLocalPlatform
                      ? t(
                          'prs.notice.localSessionDerivedOnly',
                          'Showing pull requests observed from your conversations. Sign in with GitHub CLI (gh) or configure GitLab on this machine to include all repository pull requests.'
                        )
                      : t(
                          'prs.notice.sessionDerivedOnly',
                          'Showing pull requests observed from your conversations. Connect GitHub in Settings to include all repository pull requests and live review status.'
                        )}
                  </p>
                </div>
                {onOpenGitHubSettings ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="small"
                    onClick={onOpenGitHubSettings}
                  >
                    <Settings {...stylex.props(styles.glyph14)} />
                    {t('prs.notice.connectGitHub', 'Connect GitHub')}
                  </Button>
                ) : null}
              </div>
            ) : null}

            {/* Remote fetch warning if an unexpected error occurred */}
            {remoteStatus.error ? (
              <div {...stylex.props(styles.noticeBanner)}>
                <div {...stylex.props(styles.noticeTextGroup)}>
                  <AlertCircle {...stylex.props(styles.glyph14)} />
                  <p {...stylex.props(styles.noticeText)}>
                    {t(
                      'prs.notice.remoteError',
                      'Some remote pull requests could not be refreshed: {{message}}',
                      { message: remoteStatus.error }
                    )}
                  </p>
                </div>
              </div>
            ) : null}

            {/* Compact summary line */}
            {stats.total > 0 ? (
              <div {...stylex.props(styles.summaryStrip)}>
                <span {...stylex.props(styles.summaryItem)}>
                  <span {...stylex.props(styles.summaryStrong)}>{filteredItems.length}</span>
                  <span>{t('prs.summary.shown', 'shown')}</span>
                </span>
                <span aria-hidden="true">·</span>
                <span {...stylex.props(styles.summaryItem)}>
                  <span {...stylex.props(styles.summaryStrong)}>{stats.open}</span>
                  <span>{t('prs.summary.open', 'open')}</span>
                </span>
                {stats.settledUnmerged > 0 ? (
                  <>
                    <span aria-hidden="true">·</span>
                    <span {...stylex.props(styles.summaryItem)}>
                      <span {...stylex.props(styles.summaryWarning)}>{stats.settledUnmerged}</span>
                      <span>{t('prs.summary.settledUnmerged', 'settled but unmerged')}</span>
                    </span>
                  </>
                ) : null}
              </div>
            ) : null}

            {/* PR list grouped by repo or flat */}
            {groups.length > 0 ? (
              <div {...stylex.props(styles.groupsStack)}>
                {groups.map((group) => (
                  <section key={group.repoKey} {...stylex.props(styles.groupSection)}>
                    {effectiveGroupMode === 'repo' ? (
                      <div {...stylex.props(styles.groupHeader)}>
                        <div {...stylex.props(styles.groupHeaderLeft)}>
                          <button
                            type="button"
                            {...stylex.props(styles.groupTitleButton)}
                            onClick={() => onFilterChange({ repoKey: group.repoKey })}
                          >
                            {group.provider === 'gitlab' ? (
                              <GitLabIcon {...stylex.props(styles.glyph14)} />
                            ) : (
                              <Github {...stylex.props(styles.glyph14)} />
                            )}
                            <span {...stylex.props(styles.groupRepoName)}>
                              {group.repoFullName}
                            </span>
                          </button>
                          <span {...stylex.props(styles.groupCount)}>{group.items.length}</span>
                        </div>
                      </div>
                    ) : null}

                    <div {...stylex.props(styles.card)}>
                      {group.items.map((item, index) => (
                        <PrOverviewRow
                          key={item.key}
                          item={item}
                          ruled={index > 0}
                          showRepoName={effectiveGroupMode === 'flat' && !selectedRepoOption}
                          now={now}
                          nonArchivableSessionIds={nonArchivableSessionIds}
                          onOpenPr={onOpenPr}
                          onOpenPrExternal={onOpenPrExternal}
                          onOpenSession={onOpenSession}
                          onStartConversation={onStartConversation}
                          onArchiveActiveSessions={onArchiveActiveSessions}
                        />
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            ) : (
              <div {...stylex.props(styles.emptyState)} data-testid="pr-overview-empty">
                <GitPullRequest {...stylex.props(styles.emptyGlyph)} />
                <p {...stylex.props(styles.emptyTitle)}>
                  {hasActiveNarrowing
                    ? t('prs.empty.filteredTitle', 'No pull requests match these filters')
                    : t('prs.empty.title', 'No pull requests yet')}
                </p>
                <p {...stylex.props(styles.emptyDescription)}>
                  {hasActiveNarrowing
                    ? t(
                        'prs.empty.filteredDescription',
                        'Try switching state to All, clearing search, or selecting another repository.'
                      )
                    : t(
                        'prs.empty.description',
                        'Pull requests linked to your conversations or tracked repositories will appear here.'
                      )}
                </p>
                {hasActiveNarrowing ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="small"
                    onClick={() =>
                      onFilterChange({
                        repoKey: null,
                        state: 'all',
                        linkedOnly: false,
                        attention: 'all',
                        query: '',
                      })
                    }
                  >
                    {t('prs.empty.resetFilters', 'Reset filters')}
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        </div>
      </div>
    </Tooltip.Provider>
  );
}

/**
 * Connected workspace Pull Requests overview page.
 * Layer 1 reads visible active + archived Session metadata immediately (zero auth required).
 * Layer 2 enriches GitHub repositories via hosted GraphQL or public REST when allowed.
 */
export function PrOverviewView() {
  const { t } = useTranslation();
  const platform = usePlatform();
  const navigate = useNavigate();
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const parsedSearch = useMemo(() => parsePrOverviewSearch(rawSearch), [rawSearch]);

  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const prLinkOpenDestination = useAtomValue(prLinkOpenDestinationAtom);
  const isMobile = useIsMobile();
  const isLeftSidebarHidden = useAtomValue(mainPageAtWindowEdgeAtom);
  const showNavigationSidebar = useSetAtom(showNavigationSidebarAtom);
  const setMobileDrawerOpen = useSetAtom(setMobileDrawerOpenAtom);
  const liveSessionStatuses = useAtomValue(sessionLiveStatusesAtom);
  const onlineMachineIds = useAtomValue(onlineMachineIdsAtom);
  const realOnlineMachineIds = useAtomValue(realOnlineMachineIdsAtom);
  const localMachineId = useAtomValue(localMachineIdAtom);
  const isElectronFullscreen = useElectronFullscreen();
  const hasMacOSTitlebarInset =
    !isMobile && !isNativeAppShell() && isMacOSElectronRenderer() && !isElectronFullscreen;

  const stableNow = useStableNow();
  const nowMs = stableNow.getTime();

  const { allActiveSessions, historyOnlySessionIds } = useVisibleSessionMetas();
  const { archivedSessions } = useVisibleArchivedSessionMetas();
  const { machines: visibleMachines } = useVisibleMachineMetas({ includeMachineFlock: false });
  const localProjectIndex = useVisibleLocalProjects({ includeMachineFlock: true });
  const { archiveSessions } = useSessionActions();

  const allSessions = useMemo<SessionMeta[]>(() => {
    const byId = new Map<string, SessionMeta>();
    for (const session of allActiveSessions) byId.set(session.id, session);
    for (const session of archivedSessions) {
      if (!byId.has(session.id)) byId.set(session.id, session);
    }
    return [...byId.values()];
  }, [allActiveSessions, archivedSessions]);

  const defaultSessionTitle = t('sessions.untitled', 'Untitled');
  const sessionItems = useMemo(
    () =>
      buildSessionPullRequestIndex({
        sessions: allSessions,
        nowMs,
        liveSessionStatuses,
        defaultSessionTitle,
      }),
    [allSessions, defaultSessionTitle, liveSessionStatuses, nowMs]
  );

  // Collect known repos from sessions + local projects so Layer 2 knows which repos to query.
  const localAndSessionKnownRepos = useMemo<PrOverviewKnownRepo[]>(() => {
    const byKey = new Map<string, PrOverviewKnownRepo>();
    const add = (repo: PrOverviewKnownRepo) => {
      const key = remoteRepoKey({
        provider: repo.provider,
        baseUrl: repo.baseUrl,
        repoPath: repo.repoFullName,
      });
      if (!byKey.has(key)) byKey.set(key, repo);
    };

    const recentSessionItems = [...sessionItems].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    for (const item of recentSessionItems) {
      add({
        provider: item.provider,
        baseUrl: item.baseUrl,
        repoFullName: item.repoFullName,
      });
    }
    for (const session of allSessions) {
      const remote = resolveProjectRemoteRepo(session.project);
      if (remote) {
        add({
          provider: remote.provider,
          baseUrl: remote.baseUrl,
          repoFullName: remote.repoPath,
        });
        continue;
      }
      const gh = resolveProjectGitHubRepo(session.project) ?? session.repoFullName?.trim();
      if (gh) {
        add({
          provider: 'github',
          baseUrl: DEFAULT_GITHUB_BASE_URL,
          repoFullName: gh,
        });
      }
    }
    for (const entry of localProjectIndex.projects.values()) {
      const remote = entry.project.remoteRepo;
      if (remote) {
        add({
          provider: remote.provider,
          baseUrl: remote.baseUrl,
          repoFullName: remote.repoPath,
        });
        continue;
      }
      const gh = entry.project.githubRepoFullName;
      if (gh) {
        add({
          provider: 'github',
          baseUrl: DEFAULT_GITHUB_BASE_URL,
          repoFullName: gh,
        });
      }
    }
    return [...byKey.values()];
  }, [allSessions, localProjectIndex.projects, sessionItems]);

  const filter: PrOverviewFilter = useMemo(
    () => ({
      repoKey: parsedSearch.repo ?? null,
      state: parsedSearch.state ?? 'open',
      linkedOnly: parsedSearch.linked ?? false,
      attention: parsedSearch.attention ?? 'all',
      query: parsedSearch.q ?? '',
    }),
    [parsedSearch]
  );
  const groupMode: PrOverviewGroupMode = parsedSearch.group ?? 'repo';
  const sortMode: PrOverviewSortMode = parsedSearch.sort ?? 'attention';

  const preferredMachineByRepoKey = useMemo(() => {
    const map = new Map<string, MachineId>();
    const recentSessionItems = [...sessionItems].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    for (const item of recentSessionItems) {
      const machineId = item.primarySession?.machineId as MachineId | undefined;
      if (machineId && !map.has(item.repoKey)) {
        map.set(item.repoKey, machineId);
      }
    }
    return map;
  }, [sessionItems]);

  const remote = useRepoPullRequests({
    workspaceId,
    candidateRepos: localAndSessionKnownRepos,
    preferredMachineByRepoKey,
    selectedRepoKey: filter.repoKey,
    stateFilter: filter.state,
  });

  const mergedItems = useMemo(
    () => mergeRemotePullRequests(sessionItems, remote.remotePrs),
    [sessionItems, remote.remotePrs]
  );

  const repoOptions = useMemo(
    () =>
      buildPrOverviewRepoOptions(mergedItems, [
        ...localAndSessionKnownRepos,
        ...remote.hostedRepos,
      ]),
    [localAndSessionKnownRepos, mergedItems, remote.hostedRepos]
  );

  const updateSearch = useCallback(
    (patch: Partial<PrOverviewSearchParams>) => {
      if (!workspaceSlug) return;
      void navigate({
        to: '/$workspaceName/prs',
        params: { workspaceName: workspaceSlug },
        search: (previous: Record<string, unknown>) => {
          const current = parsePrOverviewSearch(previous);
          const next: PrOverviewSearchParams = { ...current, ...patch };
          return {
            ...(next.repo ? { repo: next.repo } : {}),
            ...(next.state && next.state !== 'open' ? { state: next.state } : {}),
            ...(next.linked ? { linked: true } : {}),
            ...(next.attention && next.attention !== 'all' ? { attention: next.attention } : {}),
            ...(next.group && next.group !== 'repo' ? { group: next.group } : {}),
            ...(next.sort && next.sort !== 'attention' ? { sort: next.sort } : {}),
            ...(next.q ? { q: next.q } : {}),
          };
        },
        replace: true,
      });
    },
    [navigate, workspaceSlug]
  );

  const handleFilterChange = useCallback(
    (patch: Partial<PrOverviewFilter>) => {
      const searchPatch: Partial<PrOverviewSearchParams> = {};
      if ('repoKey' in patch) searchPatch.repo = patch.repoKey ?? undefined;
      if ('state' in patch) searchPatch.state = patch.state;
      if ('linkedOnly' in patch) searchPatch.linked = patch.linkedOnly || undefined;
      if ('attention' in patch) searchPatch.attention = patch.attention;
      if ('query' in patch) searchPatch.q = patch.query || undefined;
      updateSearch(searchPatch);
    },
    [updateSearch]
  );

  const handleOpenPr = useCallback(
    (item: PrOverviewItem) => {
      const primarySession = item.primarySession;
      const target: PrTarget =
        item.provider === 'gitlab'
          ? {
              provider: 'gitlab',
              baseUrl: item.baseUrl,
              repoFullName: item.repoFullName,
              prNumber: item.number,
            }
          : {
              provider: 'github',
              repoFullName: item.repoFullName,
              prNumber: item.number,
            };

      const repoHasGitHubAccess =
        remote.hostedRepoKeys.has(item.repoKey) ||
        remote.publicReadableRepoKeys.has(item.repoKey) ||
        remote.machineAccessibleRepoKeys.has(item.repoKey);
      const primaryMachineId = primarySession?.machineId as MachineId | undefined;
      const primaryMachine = primaryMachineId ? visibleMachines.get(primaryMachineId) : undefined;
      const canUseGitLabMrRpc = canMachineHandleGitLabMrRpc(
        primaryMachineId,
        primaryMachineId &&
          (primaryMachineId === localMachineId || onlineMachineIds.has(primaryMachineId))
          ? 'online'
          : 'offline',
        primaryMachine
      );

      const canOpenInApp =
        Boolean(workspaceSlug && primarySession) &&
        canOpenPrTargetInApp(target, {
          hasHostedGitHub: repoHasGitHubAccess,
          canUseGitLabMrRpc,
          prLinkOpenDestination,
        });

      if (canOpenInApp && workspaceSlug && primarySession) {
        void navigate({
          to: '/$workspaceName/sessions/$sessionId',
          params: { workspaceName: workspaceSlug, sessionId: primarySession.sessionId },
          search: prTargetToSearchParams(target),
        });
        return;
      }
      void openExternalUrl(item.url);
    },
    [
      localMachineId,
      navigate,
      onlineMachineIds,
      prLinkOpenDestination,
      remote.hostedRepoKeys,
      remote.machineAccessibleRepoKeys,
      remote.publicReadableRepoKeys,
      visibleMachines,
      workspaceSlug,
    ]
  );

  const handleOpenPrExternal = useCallback((item: PrOverviewItem) => {
    void openExternalUrl(item.url);
  }, []);

  const handleOpenSession = useCallback(
    (session: PrOverviewLinkedSession) => {
      if (!workspaceSlug) return;
      void navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: session.sessionId },
      });
    },
    [navigate, workspaceSlug]
  );

  const handleStartConversation = useCallback(
    (item: PrOverviewItem) => {
      if (!workspaceSlug) return;
      let matchingLocal: { machineId: MachineId; projectId: string; rank: number } | undefined;
      for (const entry of localProjectIndex.projects.values()) {
        // Skip read-only Flock-only mirrors that are not in the store-backed visible machine set.
        if (!visibleMachines.has(entry.machineId)) continue;
        let entryRepoKey: string | null = null;
        if (entry.project.remoteRepo) {
          entryRepoKey = remoteRepoKey(entry.project.remoteRepo);
        } else if (entry.project.githubRepoFullName) {
          entryRepoKey = remoteRepoKey({
            provider: 'github',
            baseUrl: DEFAULT_GITHUB_BASE_URL,
            repoPath: entry.project.githubRepoFullName,
          });
        }
        if (entryRepoKey !== item.repoKey) continue;
        const rank =
          entry.machineId === localMachineId
            ? 0
            : realOnlineMachineIds.has(entry.machineId)
              ? 1
              : onlineMachineIds.has(entry.machineId)
                ? 2
                : 3;
        if (!matchingLocal || rank < matchingLocal.rank) {
          matchingLocal = { machineId: entry.machineId, projectId: entry.project.id, rank };
          if (rank === 0) break;
        }
      }
      if (matchingLocal) {
        void navigate({
          to: '/$workspaceName/chat',
          params: { workspaceName: workspaceSlug },
          search: {
            context: 'local',
            machine: matchingLocal.machineId,
            project: matchingLocal.projectId,
          },
        });
        return;
      }
      if (item.provider === 'gitlab') {
        const machineId =
          item.primarySession?.machineId ??
          [...visibleMachines.entries()].find(([id, machine]) =>
            canMachineHandleGitLabMrRpc(
              id,
              id === localMachineId || onlineMachineIds.has(id) ? 'online' : 'offline',
              machine
            )
          )?.[0];
        void navigate({
          to: '/$workspaceName/chat',
          params: { workspaceName: workspaceSlug },
          search: {
            context: 'gitlab',
            repo: item.repoFullName,
            baseUrl: item.baseUrl,
            ...(machineId ? { machine: machineId } : {}),
          },
        });
        return;
      }
      if (platform.kind === 'local') {
        void navigate({
          to: '/$workspaceName/chat',
          params: { workspaceName: workspaceSlug },
        });
        return;
      }
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName: workspaceSlug },
        search: {
          context: 'github',
          repo: item.repoFullName,
        },
      });
    },
    [
      localMachineId,
      localProjectIndex.projects,
      navigate,
      onlineMachineIds,
      platform.kind,
      realOnlineMachineIds,
      visibleMachines,
      workspaceSlug,
    ]
  );

  const handleArchiveActiveSessions = useCallback(
    async (sessionIds: string[]) => {
      if (sessionIds.length === 0) return;
      try {
        await archiveSessions(sessionIds as SessionId[]);
        toast.success(
          t('prs.toast.archivedSessions', 'Archived {{count}} linked conversation(s)', {
            count: sessionIds.length,
          })
        );
      } catch (err) {
        toast.error(
          err instanceof Error
            ? err.message
            : t('prs.toast.archiveFailed', 'Failed to archive conversations')
        );
      }
    },
    [archiveSessions, t]
  );

  const handleOpenGitHubSettings = useMemo(() => {
    if (!workspaceSlug || platform.kind === 'local') return undefined;
    return () => {
      void navigate({
        to: '/$workspaceName/settings/github',
        params: { workspaceName: workspaceSlug },
      });
    };
  }, [navigate, platform.kind, workspaceSlug]);

  return (
    <PrOverviewContent
      items={mergedItems}
      repoOptions={repoOptions}
      filter={filter}
      groupMode={groupMode}
      sortMode={sortMode}
      remoteStatus={{
        hasHostedGitHub: remote.hasHostedGitHub,
        hasAnyRemoteAccess: remote.hasAnyRemoteAccess,
        canRefresh: remote.canRefresh,
        isLocalPlatform: platform.kind === 'local',
        isFetching: remote.isFetching,
        lastUpdatedAtMs: remote.lastUpdatedAtMs,
        error: remote.error,
      }}
      nowMs={nowMs}
      nonArchivableSessionIds={historyOnlySessionIds}
      showSidebarToggle={isMobile || isLeftSidebarHidden}
      hasMacOSTitlebarInset={hasMacOSTitlebarInset}
      onShowSidebar={() => (isMobile ? setMobileDrawerOpen(true) : showNavigationSidebar())}
      onFilterChange={handleFilterChange}
      onGroupModeChange={(mode) => updateSearch({ group: mode })}
      onSortModeChange={(mode) => updateSearch({ sort: mode })}
      onRefresh={remote.refetch}
      onOpenPr={handleOpenPr}
      onOpenPrExternal={handleOpenPrExternal}
      onOpenSession={handleOpenSession}
      onStartConversation={handleStartConversation}
      onArchiveActiveSessions={handleArchiveActiveSessions}
      onOpenGitHubSettings={handleOpenGitHubSettings}
    />
  );
}
