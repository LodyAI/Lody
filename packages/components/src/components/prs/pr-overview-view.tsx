import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearch } from '@tanstack/react-router';
import * as stylex from '@stylexjs/stylex';
import {
  AlertCircle,
  Archive,
  ArrowLeft,
  ChevronDown,
  Filter,
  GitPullRequest,
  Info,
  MessageSquare,
  MessageSquarePlus,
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
  groupPrOverviewItemsByRecency,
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
  type PrOverviewRecencyGroupId,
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
import { setMobileDrawerOpenAtom } from '@/atoms';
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
import { formatCompactRelativeTime } from '@/lib/format-relative-time';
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
import { RemoteRepoIcon } from '@/components/sidebar-row-shared';
import { SidebarHistoryControls } from '@/components/sidebar-history-controls';
import { PrTabContainer } from '@/components/sessions/pr-tab-container';
import {
  canMachineHandleGitLabMrRpc,
  prTargetToSearchParams,
  type PrTarget,
} from '@/components/sessions/pr-tab-target';
import {
  SIDE_PANEL_SPLIT_RATIO_VAR,
  SidePanelSplitHandle,
  clampSidePanelSplitRatio,
} from '@/components/sessions/side-panel-split-handle';
import { PrOverviewRow, getPrSessionStateLabel } from './pr-overview-row';
import { prOverviewStyles as styles } from './pr-overview.stylex';

export type PrOverviewTab = 'all' | 'attention' | 'linked';

const PR_OVERVIEW_SPLIT_RATIO_STORAGE_KEY = 'lody-pr-overview-split-ratio';
const PR_OVERVIEW_SPLIT_RATIO_DEFAULT = 0.45;

function readStoredSplitRatio(): number {
  if (typeof window === 'undefined') return PR_OVERVIEW_SPLIT_RATIO_DEFAULT;
  try {
    const raw = window.localStorage.getItem(PR_OVERVIEW_SPLIT_RATIO_STORAGE_KEY);
    if (!raw) return PR_OVERVIEW_SPLIT_RATIO_DEFAULT;
    const parsed = Number.parseFloat(raw);
    return Number.isFinite(parsed)
      ? clampSidePanelSplitRatio(parsed)
      : PR_OVERVIEW_SPLIT_RATIO_DEFAULT;
  } catch {
    return PR_OVERVIEW_SPLIT_RATIO_DEFAULT;
  }
}

function writeStoredSplitRatio(ratio: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      PR_OVERVIEW_SPLIT_RATIO_STORAGE_KEY,
      String(clampSidePanelSplitRatio(ratio))
    );
  } catch {
    // Ignore storage quota / privacy-mode failures.
  }
}

export type PrOverviewSearchParams = {
  repo?: string;
  state?: PrOverviewStateFilter;
  linked?: boolean;
  attention?: PrOverviewAttentionFilter;
  group?: PrOverviewGroupMode;
  sort?: PrOverviewSortMode;
  q?: string;
  selectedPr?: string;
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
  const group =
    search.group === 'time' || search.group === 'repo' || search.group === 'flat'
      ? search.group
      : undefined;
  const sort = search.sort === 'attention' || search.sort === 'updated' ? search.sort : undefined;
  const linked =
    search.linked === true || search.linked === '1' || search.linked === 'true' ? true : undefined;
  const repo =
    typeof search.repo === 'string' && search.repo.trim() ? search.repo.trim() : undefined;
  const q = typeof search.q === 'string' && search.q ? search.q : undefined;
  const selectedPr =
    typeof search.selectedPr === 'string' && search.selectedPr.trim()
      ? search.selectedPr.trim()
      : undefined;
  return {
    ...(repo ? { repo } : {}),
    ...(state ? { state } : {}),
    ...(linked ? { linked } : {}),
    ...(attention ? { attention } : {}),
    ...(group ? { group } : {}),
    ...(sort ? { sort } : {}),
    ...(q ? { q } : {}),
    ...(selectedPr ? { selectedPr } : {}),
  };
}

function resolveActiveTab(filter: PrOverviewFilter): PrOverviewTab {
  if (filter.linkedOnly) return 'linked';
  if (filter.attention === 'needs_action') return 'attention';
  return 'all';
}

function getRecencyGroupLabel(
  id: PrOverviewRecencyGroupId,
  t: (key: string, fallback: string) => string
): string {
  switch (id) {
    case 'today':
      return t('prs.recency.today', 'Today');
    case 'yesterday':
      return t('prs.recency.yesterday', 'Yesterday');
    case 'this_week':
      return t('prs.recency.thisWeek', 'This week');
    case 'earlier':
      return t('prs.recency.earlier', 'Earlier');
  }
}

function getStateFilterLabel(
  state: PrOverviewStateFilter,
  t: (key: string, fallback: string) => string
): string {
  switch (state) {
    case 'open':
      return t('prs.filter.state.open', 'Open');
    case 'merged':
      return t('prs.filter.state.merged', 'Merged');
    case 'closed':
      return t('prs.filter.state.closed', 'Closed');
    case 'all':
      return t('prs.filter.state.all', 'All');
  }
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
  selectedPrKey?: string | null;
  isMobile?: boolean;
  nowMs?: number;
  nonArchivableSessionIds?: ReadonlySet<string>;
  showSidebarToggle?: boolean;
  hasMacOSTitlebarInset?: boolean;
  onShowSidebar?: () => void;
  onFilterChange: (patch: Partial<PrOverviewFilter>) => void;
  onGroupModeChange: (mode: PrOverviewGroupMode) => void;
  onSortModeChange: (mode: PrOverviewSortMode) => void;
  onRefresh: () => void;
  onSelectPr: (item: PrOverviewItem) => void;
  onCloseDetail?: () => void;
  onOpenSession: (session: PrOverviewLinkedSession, item: PrOverviewItem) => void;
  onArchiveActiveSessions?: (sessionIds: string[], item: PrOverviewItem) => void;
  onOpenGitHubSettings?: () => void;
  renderDetailPanel?: (item: PrOverviewItem) => ReactNode;
};

export function PrOverviewContent({
  items,
  repoOptions,
  filter,
  groupMode,
  sortMode,
  remoteStatus,
  selectedPrKey = null,
  isMobile = false,
  nowMs,
  nonArchivableSessionIds,
  showSidebarToggle = false,
  hasMacOSTitlebarInset = false,
  onShowSidebar,
  onFilterChange,
  onGroupModeChange,
  onSortModeChange,
  onRefresh,
  onSelectPr,
  onCloseDetail,
  onOpenSession,
  onArchiveActiveSessions,
  onOpenGitHubSettings,
  renderDetailPanel,
}: PrOverviewContentProps) {
  const { t } = useTranslation();
  const now = useMemo(() => new Date(nowMs ?? Date.now()), [nowMs]);
  const resolvedNowMs = now.getTime();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [splitRatio, setSplitRatio] = useState<number>(readStoredSplitRatio);

  const windowDragStyle = useWindowDragRegionStyle();
  const windowsCaptionPadStyle = useWindowsCaptionPadStyle();
  const macTrafficLightRowPadStyle = useMacTrafficLightRowPadStyle({
    insideWorkspaceFrame: true,
    includeDesktopWeb: true,
  });
  const windowsCaptionRowPadStyle = useWindowsCaptionRowPadStyle();
  const dragExemptClassName = windowDragStyle ? WINDOW_DRAG_EXEMPT_CLASS : undefined;

  const selectedItem = useMemo(
    () => (selectedPrKey ? (items.find((item) => item.key === selectedPrKey) ?? null) : null),
    [items, selectedPrKey]
  );
  const detailOpen = Boolean(selectedItem && renderDetailPanel);
  const splitActive = detailOpen && !isMobile;

  // `/` focuses search when not typing; `Escape` clears/blurs search or closes the detail pane.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const typing =
        target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable;

      if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (event.key === 'Escape') {
        if (document.activeElement === searchInputRef.current) {
          if (filter.query) {
            onFilterChange({ query: '' });
          } else {
            searchInputRef.current?.blur();
          }
          return;
        }
        if (detailOpen && !typing && onCloseDetail) {
          onCloseDetail();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detailOpen, filter.query, onCloseDetail, onFilterChange]);

  const handleSplitRatioChange = useCallback((next: number) => {
    const clamped = clampSidePanelSplitRatio(next);
    setSplitRatio(clamped);
    writeStoredSplitRatio(clamped);
  }, []);

  // Scope items by state + repository so tab counts stay accurate when switching tabs.
  const tabBaseItems = useMemo(
    () =>
      filterPrOverviewItems(items, {
        repoKey: filter.repoKey ?? null,
        state: filter.state,
        linkedOnly: false,
        attention: 'all',
        query: '',
      }),
    [filter.repoKey, filter.state, items]
  );

  // Scope items by repository only so state counts inside the Filter menu stay truthful.
  const repoScopedItems = useMemo(() => {
    if (!filter.repoKey || filter.repoKey === 'all') return items;
    return items.filter((item) => item.repoKey === filter.repoKey);
  }, [items, filter.repoKey]);

  const stateCounts = useMemo(() => {
    let open = 0;
    let merged = 0;
    let closed = 0;
    for (const item of repoScopedItems) {
      if (isPrOverviewOpenDisplayStatus(item.displayStatus)) open += 1;
      else if (item.displayStatus === 'merged') merged += 1;
      else if (item.displayStatus === 'closed') closed += 1;
    }
    return { open, merged, closed, all: repoScopedItems.length };
  }, [repoScopedItems]);

  const tabCounts = useMemo(() => {
    let attention = 0;
    let linked = 0;
    let settledUnmerged = 0;
    for (const item of tabBaseItems) {
      if (item.needsAttention) attention += 1;
      if (item.linkedSessions.length > 0) linked += 1;
      if (item.settledButUnmerged) settledUnmerged += 1;
    }
    return {
      all: tabBaseItems.length,
      attention,
      linked,
      settledUnmerged,
    };
  }, [tabBaseItems]);

  const filteredItems = useMemo(() => filterPrOverviewItems(items, filter), [items, filter]);

  const effectiveGroupMode: PrOverviewGroupMode =
    groupMode === 'repo' && filter.repoKey && filter.repoKey !== 'all' ? 'time' : groupMode;

  const recencyGroups = useMemo(
    () =>
      effectiveGroupMode === 'time'
        ? groupPrOverviewItemsByRecency(filteredItems, resolvedNowMs, sortMode)
        : [],
    [effectiveGroupMode, filteredItems, resolvedNowMs, sortMode]
  );

  const repoGroups = useMemo(
    () =>
      effectiveGroupMode !== 'time'
        ? groupAndSortPrOverviewItems(filteredItems, effectiveGroupMode, sortMode)
        : [],
    [effectiveGroupMode, filteredItems, sortMode]
  );

  const selectedRepoOption = useMemo(
    () =>
      filter.repoKey && filter.repoKey !== 'all'
        ? (repoOptions.find((r) => r.repoKey === filter.repoKey) ?? null)
        : null,
    [filter.repoKey, repoOptions]
  );

  const activeTab = resolveActiveTab(filter);

  const handleSelectTab = useCallback(
    (tab: PrOverviewTab) => {
      if (tab === 'all') {
        onFilterChange({ linkedOnly: false, attention: 'all' });
      } else if (tab === 'attention') {
        onFilterChange({ linkedOnly: false, attention: 'needs_action' });
      } else {
        onFilterChange({ linkedOnly: true, attention: 'all' });
      }
    },
    [onFilterChange]
  );

  const hasMenuFiltering =
    filter.state !== 'open' ||
    Boolean(filter.repoKey && filter.repoKey !== 'all') ||
    filter.attention === 'settled_unmerged';

  const hasActiveNarrowing =
    hasMenuFiltering ||
    filter.linkedOnly ||
    filter.attention !== 'all' ||
    filter.query.trim().length > 0;

  const tabs: Array<{ id: PrOverviewTab; label: string; count: number }> = [
    { id: 'all', label: t('prs.tab.all', 'All'), count: tabCounts.all },
    {
      id: 'attention',
      label: t('prs.tab.attention', 'Needs attention'),
      count: tabCounts.attention,
    },
    { id: 'linked', label: t('prs.tab.linked', 'Linked'), count: tabCounts.linked },
  ];

  const stateOptions: Array<{ value: PrOverviewStateFilter; label: string; count: number }> = [
    { value: 'open', label: t('prs.filter.state.open', 'Open'), count: stateCounts.open },
    { value: 'merged', label: t('prs.filter.state.merged', 'Merged'), count: stateCounts.merged },
    { value: 'closed', label: t('prs.filter.state.closed', 'Closed'), count: stateCounts.closed },
    { value: 'all', label: t('prs.filter.state.all', 'All'), count: stateCounts.all },
  ];

  const headerCountText =
    hasActiveNarrowing && filteredItems.length !== tabBaseItems.length
      ? `${filteredItems.length} / ${tabBaseItems.length}`
      : String(filteredItems.length);

  // Mobile full-bleed detail view when a PR is selected.
  if (detailOpen && isMobile && selectedItem && renderDetailPanel) {
    return (
      <Tooltip.Provider>
        <div {...stylex.props(styles.screen)}>
          <div
            {...stylex.props(styles.detailPane, styles.detailPaneMobile)}
            data-testid="pr-overview-detail-pane"
          >
            {renderDetailPanel(selectedItem)}
          </div>
        </div>
      </Tooltip.Provider>
    );
  }

  return (
    <Tooltip.Provider>
      <div
        {...stylex.props(styles.screen)}
        style={
          splitActive
            ? ({ [SIDE_PANEL_SPLIT_RATIO_VAR]: String(splitRatio) } as CSSProperties)
            : undefined
        }
      >
        <div {...stylex.props(styles.listPane, splitActive && styles.listPaneSplit)}>
          <header
            {...stylex.props(
              styles.header,
              showSidebarToggle && hasMacOSTitlebarInset && styles.headerBesideTrafficLights,
              windowDragStyle,
              !splitActive && windowsCaptionPadStyle,
              !splitActive && windowsCaptionRowPadStyle,
              macTrafficLightRowPadStyle
            )}
          >
            <div {...stylex.props(styles.headerLeft)}>
              {showSidebarToggle && onShowSidebar ? (
                <SidebarHistoryControls
                  onToggleSidebar={onShowSidebar}
                  className={cn(stylex.props(styles.sidebarToggle).className, dragExemptClassName)}
                />
              ) : null}

              <div {...stylex.props(styles.titleGroup)}>
                <h1 {...stylex.props(styles.title)}>{t('prs.title', 'Pull Requests')}</h1>
                <span {...stylex.props(styles.titleCount)}>{headerCountText}</span>
              </div>
            </div>

            <div {...stylex.props(styles.headerRight)}>
              {remoteStatus.lastUpdatedAtMs ? (
                <span {...stylex.props(styles.syncLabel)}>
                  {t('prs.syncedAgo', 'Synced {{time}}', {
                    time: formatCompactRelativeTime(remoteStatus.lastUpdatedAtMs, now),
                  })}
                </span>
              ) : null}

              {remoteStatus.canRefresh !== false ? (
                <Tooltip.Root>
                  <Tooltip.Trigger
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="small"
                        icon
                        className={dragExemptClassName}
                        onClick={onRefresh}
                        disabled={remoteStatus.isFetching}
                        aria-label={t('prs.refresh', 'Refresh')}
                      >
                        <RefreshCw
                          {...stylex.props(styles.glyph14, remoteStatus.isFetching && styles.spin)}
                        />
                      </Button>
                    }
                  />
                  <Tooltip.Content>{t('prs.refresh', 'Refresh')}</Tooltip.Content>
                </Tooltip.Root>
              ) : null}

              <div className={cn(stylex.props(styles.searchWrap).className, dragExemptClassName)}>
                <Input
                  ref={searchInputRef}
                  size="small"
                  value={filter.query}
                  onChange={(event) => onFilterChange({ query: event.target.value })}
                  placeholder={t('prs.filter.searchShortPlaceholder', 'Search pull requests')}
                  aria-label={t('prs.filter.searchShortPlaceholder', 'Search pull requests')}
                  leading={<Search {...stylex.props(styles.glyph14)} />}
                  trailing={
                    filter.query ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="small"
                        icon
                        aria-label={t('prs.filter.clearSearch', 'Clear search')}
                        onClick={() => {
                          onFilterChange({ query: '' });
                          searchInputRef.current?.focus();
                        }}
                      >
                        <X {...stylex.props(styles.glyph12)} />
                      </Button>
                    ) : (
                      <kbd {...stylex.props(styles.searchHintKbd)} aria-hidden="true">
                        /
                      </kbd>
                    )
                  }
                />
              </div>
            </div>
          </header>

          {/* Single-row underline tabs + consolidated Filter dropdown */}
          <div {...stylex.props(styles.subHeader)}>
            <div
              {...stylex.props(styles.tabStrip)}
              role="tablist"
              aria-label={t('prs.tab.label', 'Pull request views')}
            >
              {tabs.map((tab) => {
                const active = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    {...stylex.props(styles.tabButton, active && styles.tabButtonActive)}
                    onClick={() => handleSelectTab(tab.id)}
                  >
                    <span>{tab.label}</span>
                    <span {...stylex.props(styles.tabCount)}>{tab.count}</span>
                    {active ? (
                      <span aria-hidden="true" {...stylex.props(styles.tabIndicator)} />
                    ) : null}
                  </button>
                );
              })}
            </div>

            <div {...stylex.props(styles.subHeaderRight)}>
              <Menu.Root>
                <Menu.Trigger
                  render={
                    <Button
                      type="button"
                      variant="ghost"
                      size="small"
                      aria-label={t('prs.filter.menuLabel', 'Filter')}
                      data-testid="pr-overview-filter-menu"
                    >
                      <span {...stylex.props(styles.filterTriggerInner)}>
                        <Filter {...stylex.props(styles.glyph14)} aria-hidden="true" />
                        <span>
                          {filter.attention === 'settled_unmerged'
                            ? t('prs.filter.settledUnmerged', 'Settled · unmerged')
                            : filter.state === 'open'
                              ? t('prs.filter.menuLabel', 'Filter')
                              : getStateFilterLabel(filter.state, t)}
                        </span>
                        {selectedRepoOption ? (
                          <span {...stylex.props(styles.filterTriggerRepo)}>
                            {selectedRepoOption.repoFullName}
                          </span>
                        ) : null}
                        {hasMenuFiltering ? (
                          <span aria-hidden="true" {...stylex.props(styles.filterActiveDot)} />
                        ) : null}
                      </span>
                    </Button>
                  }
                />
                <Menu.Content align="end" minWidth={240}>
                  <Menu.GroupLabel>{t('prs.filter.stateLabel', 'State')}</Menu.GroupLabel>
                  <Menu.RadioGroup
                    value={filter.state}
                    onValueChange={(value) => {
                      if (
                        value === 'open' ||
                        value === 'merged' ||
                        value === 'closed' ||
                        value === 'all'
                      ) {
                        onFilterChange({ state: value });
                      }
                    }}
                  >
                    {stateOptions.map((option) => (
                      <Menu.RadioItem key={option.value} value={option.value}>
                        <span {...stylex.props(styles.menuItemRow)}>
                          <span {...stylex.props(styles.menuItemLabel)}>{option.label}</span>
                          <span {...stylex.props(styles.menuItemCount)}>{option.count}</span>
                        </span>
                      </Menu.RadioItem>
                    ))}
                  </Menu.RadioGroup>

                  <Menu.Separator />
                  <Menu.CheckboxItem
                    checked={filter.attention === 'settled_unmerged'}
                    onCheckedChange={(checked) =>
                      onFilterChange({
                        linkedOnly: false,
                        attention: checked ? 'settled_unmerged' : 'all',
                      })
                    }
                  >
                    <span {...stylex.props(styles.menuItemRow)}>
                      <span {...stylex.props(styles.menuItemLabel)}>
                        {t('prs.filter.settledUnmerged', 'Settled · unmerged')}
                      </span>
                      {tabCounts.settledUnmerged > 0 ? (
                        <span {...stylex.props(styles.menuItemCount)}>
                          {tabCounts.settledUnmerged}
                        </span>
                      ) : null}
                    </span>
                  </Menu.CheckboxItem>

                  {repoOptions.length > 0 ? (
                    <>
                      <Menu.Separator />
                      <Menu.GroupLabel>
                        {t('prs.filter.repositoryLabel', 'Repository')}
                      </Menu.GroupLabel>
                      <Menu.RadioGroup
                        value={filter.repoKey ?? 'all'}
                        onValueChange={(value) => {
                          onFilterChange({ repoKey: value === 'all' ? null : value });
                        }}
                      >
                        <Menu.RadioItem value="all">
                          <span {...stylex.props(styles.menuItemRow)}>
                            <span {...stylex.props(styles.menuItemLabel)}>
                              {t('prs.filter.allRepos', 'All repositories')}
                            </span>
                            <span {...stylex.props(styles.menuItemCount)}>{items.length}</span>
                          </span>
                        </Menu.RadioItem>
                        {repoOptions.map((repo) => (
                          <Menu.RadioItem key={repo.repoKey} value={repo.repoKey}>
                            <span {...stylex.props(styles.menuItemRow)}>
                              <span {...stylex.props(styles.menuItemLabel)}>
                                <RemoteRepoIcon
                                  repoFullName={repo.repoFullName}
                                  provider={repo.provider}
                                  className={stylex.props(styles.rowRepoAvatar).className}
                                />
                                <span>{repo.repoFullName}</span>
                              </span>
                              {repo.openCount > 0 ? (
                                <span {...stylex.props(styles.menuItemCount)}>
                                  {repo.openCount}
                                </span>
                              ) : null}
                            </span>
                          </Menu.RadioItem>
                        ))}
                      </Menu.RadioGroup>
                    </>
                  ) : null}

                  <Menu.Separator />
                  <Menu.GroupLabel>{t('prs.group.label', 'Group by')}</Menu.GroupLabel>
                  <Menu.RadioGroup
                    value={groupMode === 'repo' ? 'repo' : 'time'}
                    onValueChange={(value) => {
                      if (value === 'time' || value === 'repo') {
                        onGroupModeChange(value);
                      }
                    }}
                  >
                    <Menu.RadioItem value="time">
                      {t('prs.group.byTime', 'Recent activity')}
                    </Menu.RadioItem>
                    <Menu.RadioItem value="repo">
                      {t('prs.group.byRepo', 'Repository')}
                    </Menu.RadioItem>
                  </Menu.RadioGroup>

                  <Menu.Separator />
                  <Menu.GroupLabel>{t('prs.sort.label', 'Sort by')}</Menu.GroupLabel>
                  <Menu.RadioGroup
                    value={sortMode}
                    onValueChange={(value) => {
                      if (value === 'updated' || value === 'attention') {
                        onSortModeChange(value);
                      }
                    }}
                  >
                    <Menu.RadioItem value="updated">
                      {t('prs.sort.updated', 'Recently updated')}
                    </Menu.RadioItem>
                    <Menu.RadioItem value="attention">
                      {t('prs.sort.attention', 'Attention first')}
                    </Menu.RadioItem>
                  </Menu.RadioGroup>
                </Menu.Content>
              </Menu.Root>
            </div>
          </div>

          <div {...stylex.props(styles.scrollBody)}>
            <div {...stylex.props(styles.listContainer, splitActive && styles.listContainerSplit)}>
              {/* Quiet Layer 1 fallback notice */}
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

              {/* PR list grouped by recency (default) or repository */}
              {filteredItems.length > 0 ? (
                effectiveGroupMode === 'time' ? (
                  <div {...stylex.props(styles.groupsStack)}>
                    {recencyGroups.map((group) => (
                      <section
                        key={group.id}
                        {...stylex.props(styles.groupSection)}
                        data-testid={`pr-recency-group-${group.id}`}
                      >
                        <div {...stylex.props(styles.groupHeader)}>
                          <span {...stylex.props(styles.groupHeadingText)}>
                            {getRecencyGroupLabel(group.id, t)}
                          </span>
                        </div>
                        <ul role="list" {...stylex.props(styles.rowsList)}>
                          {group.items.map((item) => (
                            <li key={item.key}>
                              <PrOverviewRow
                                item={item}
                                selected={item.key === selectedPrKey}
                                showRepoName={!selectedRepoOption}
                                now={now}
                                nonArchivableSessionIds={nonArchivableSessionIds}
                                onSelectPr={onSelectPr}
                                onOpenSession={onOpenSession}
                                onArchiveActiveSessions={onArchiveActiveSessions}
                              />
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))}
                  </div>
                ) : (
                  <div {...stylex.props(styles.groupsStack)}>
                    {repoGroups.map((group) => (
                      <section key={group.repoKey} {...stylex.props(styles.groupSection)}>
                        {effectiveGroupMode === 'repo' ? (
                          <div {...stylex.props(styles.groupHeader)}>
                            <button
                              type="button"
                              {...stylex.props(styles.groupRepoButton)}
                              onClick={() => onFilterChange({ repoKey: group.repoKey })}
                            >
                              <RemoteRepoIcon
                                repoFullName={group.repoFullName}
                                provider={group.provider}
                                className={stylex.props(styles.rowRepoAvatar).className}
                              />
                              <span {...stylex.props(styles.groupRepoName)}>
                                {group.repoFullName}
                              </span>
                            </button>
                            <span {...stylex.props(styles.groupCount)}>{group.items.length}</span>
                          </div>
                        ) : null}
                        <ul role="list" {...stylex.props(styles.rowsList)}>
                          {group.items.map((item) => (
                            <li key={item.key}>
                              <PrOverviewRow
                                item={item}
                                selected={item.key === selectedPrKey}
                                showRepoName={effectiveGroupMode === 'flat' && !selectedRepoOption}
                                now={now}
                                nonArchivableSessionIds={nonArchivableSessionIds}
                                onSelectPr={onSelectPr}
                                onOpenSession={onOpenSession}
                                onArchiveActiveSessions={onArchiveActiveSessions}
                              />
                            </li>
                          ))}
                        </ul>
                      </section>
                    ))}
                  </div>
                )
              ) : (
                <div {...stylex.props(styles.emptyState)} data-testid="pr-overview-empty">
                  <div {...stylex.props(styles.emptyIconBox)}>
                    <GitPullRequest {...stylex.props(styles.glyph16)} />
                  </div>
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

        {splitActive && selectedItem && renderDetailPanel ? (
          <>
            <SidePanelSplitHandle
              ratio={splitRatio}
              label={t('prs.detail.resize', 'Resize pull request detail panel')}
              onRatioChange={handleSplitRatioChange}
            />
            <div {...stylex.props(styles.detailPane)} data-testid="pr-overview-detail-pane">
              {renderDetailPanel(selectedItem)}
            </div>
          </>
        ) : null}
      </div>
    </Tooltip.Provider>
  );
}

function PrOverviewDetailHeaderActions({
  item,
  now,
  nonArchivableSessionIds,
  onOpenSession,
  onStartConversation,
  onArchiveActiveSessions,
}: {
  item: PrOverviewItem;
  now: Date;
  nonArchivableSessionIds?: ReadonlySet<string>;
  onOpenSession: (session: PrOverviewLinkedSession, item: PrOverviewItem) => void;
  onStartConversation: (item: PrOverviewItem) => void;
  onArchiveActiveSessions?: (sessionIds: string[], item: PrOverviewItem) => void;
}) {
  const { t } = useTranslation();
  const primarySession = item.primarySession;
  const activeLinkedSessionIds = useMemo(
    () =>
      item.linkedSessions
        .filter(
          (session) => !session.isArchived && !nonArchivableSessionIds?.has(session.sessionId)
        )
        .map((s) => s.sessionId),
    [item.linkedSessions, nonArchivableSessionIds]
  );

  return (
    <div {...stylex.props(styles.detailActionsCluster)}>
      {item.mergedWithActiveSessions &&
      onArchiveActiveSessions &&
      activeLinkedSessionIds.length > 0 ? (
        <Button
          type="button"
          variant="ghost"
          size="small"
          onClick={() => onArchiveActiveSessions(activeLinkedSessionIds, item)}
        >
          <Archive {...stylex.props(styles.glyph14)} />
          {t('prs.row.archiveChats', 'Archive chats')}
        </Button>
      ) : null}

      {primarySession ? (
        item.linkedSessions.length === 1 ? (
          <Button
            type="button"
            variant="secondary"
            size="small"
            onClick={() => onOpenSession(primarySession, item)}
          >
            <MessageSquare {...stylex.props(styles.glyph14)} />
            {t('prs.row.openLinkedSession', 'Open conversation')}
          </Button>
        ) : (
          <Menu.Root>
            <Menu.Trigger
              render={
                <Button type="button" variant="secondary" size="small">
                  <MessageSquare {...stylex.props(styles.glyph14)} />
                  {t('prs.detail.conversationsCount', 'Conversations ({{count}})', {
                    count: item.linkedSessions.length,
                  })}
                  <ChevronDown {...stylex.props(styles.glyph12)} />
                </Button>
              }
            />
            <Menu.Content align="end" minWidth={260} maxWidth={340}>
              <Menu.GroupLabel>
                {t('prs.row.linkedSessionsTitle', 'Linked conversations ({{count}})', {
                  count: item.linkedSessions.length,
                })}
              </Menu.GroupLabel>
              {item.linkedSessions.map((session) => (
                <Menu.Item key={session.sessionId} onClick={() => onOpenSession(session, item)}>
                  <span {...stylex.props(styles.menuItemRow)}>
                    <span {...stylex.props(styles.menuItemLabel)}>{session.title}</span>
                    <span {...stylex.props(styles.menuItemCount)}>
                      {getPrSessionStateLabel(session.state, t)} ·{' '}
                      {formatCompactRelativeTime(session.lastActivityAtMs, now)}
                    </span>
                  </span>
                </Menu.Item>
              ))}
            </Menu.Content>
          </Menu.Root>
        )
      ) : (
        <Button
          type="button"
          variant="secondary"
          size="small"
          onClick={() => onStartConversation(item)}
        >
          <MessageSquarePlus {...stylex.props(styles.glyph14)} />
          {t('prs.row.startConversation', 'Start conversation')}
        </Button>
      )}
    </div>
  );
}

/**
 * Connected workspace Pull Requests overview page.
 * Layer 1 reads visible active + archived Session metadata immediately (zero auth required).
 * Layer 2 enriches GitHub/GitLab repositories via hosted GraphQL, machine-local RPC, or public REST.
 * Selecting any PR opens its detail panel inline in a resizable split pane.
 */
export function PrOverviewView() {
  const { t } = useTranslation();
  const platform = usePlatform();
  const navigate = useNavigate();
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const parsedSearch = useMemo(() => parsePrOverviewSearch(rawSearch), [rawSearch]);

  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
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
  const groupMode: PrOverviewGroupMode = parsedSearch.group ?? 'time';
  const sortMode: PrOverviewSortMode = parsedSearch.sort ?? 'updated';
  const selectedPrKey = parsedSearch.selectedPr ?? null;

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
            ...(next.group && next.group !== 'time' ? { group: next.group } : {}),
            ...(next.sort && next.sort !== 'updated' ? { sort: next.sort } : {}),
            ...(next.q ? { q: next.q } : {}),
            ...(next.selectedPr ? { selectedPr: next.selectedPr } : {}),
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

  const handleSelectPr = useCallback(
    (item: PrOverviewItem) => {
      updateSearch({ selectedPr: item.key });
    },
    [updateSearch]
  );

  const handleCloseDetail = useCallback(() => {
    updateSearch({ selectedPr: undefined });
  }, [updateSearch]);

  const handleOpenSession = useCallback(
    (session: PrOverviewLinkedSession, item: PrOverviewItem) => {
      if (!workspaceSlug) return;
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
      void navigate({
        to: '/$workspaceName/sessions/$sessionId',
        params: { workspaceName: workspaceSlug, sessionId: session.sessionId },
        search: prTargetToSearchParams(target),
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

  const resolveDetailMachineId = useCallback(
    (item: PrOverviewItem): MachineId | null => {
      const fromSession = item.primarySession?.machineId as MachineId | undefined;
      if (fromSession) return fromSession;
      const preferred = preferredMachineByRepoKey.get(item.repoKey);
      if (preferred) return preferred;
      if (item.provider === 'gitlab') {
        const gitlabMachine = [...visibleMachines.entries()].find(([id, machine]) =>
          canMachineHandleGitLabMrRpc(
            id,
            id === localMachineId || onlineMachineIds.has(id) ? 'online' : 'offline',
            machine
          )
        )?.[0];
        if (gitlabMachine) return gitlabMachine;
      }
      return localMachineId ?? null;
    },
    [localMachineId, onlineMachineIds, preferredMachineByRepoKey, visibleMachines]
  );

  const renderDetailPanel = useCallback(
    (item: PrOverviewItem) => {
      const machineId = resolveDetailMachineId(item);
      return (
        <PrTabContainer
          key={item.key}
          provider={item.provider}
          baseUrl={item.provider === 'gitlab' ? item.baseUrl : undefined}
          machineId={machineId}
          repoFullName={item.repoFullName}
          prNumber={item.number}
          sessionId={item.primarySession?.sessionId ?? null}
          actionSessionId={null}
          visible
          leadingSlot={
            <Button
              type="button"
              variant="ghost"
              size="small"
              icon
              aria-label={
                isMobile
                  ? t('prs.detail.backToList', 'Back to pull requests')
                  : t('prs.detail.close', 'Close pull request details')
              }
              title={
                isMobile
                  ? t('prs.detail.backToList', 'Back to pull requests')
                  : t('prs.detail.close', 'Close pull request details')
              }
              onClick={handleCloseDetail}
            >
              {isMobile ? (
                <ArrowLeft {...stylex.props(styles.glyph16)} />
              ) : (
                <X {...stylex.props(styles.glyph16)} />
              )}
            </Button>
          }
          headerActionsSlot={
            <PrOverviewDetailHeaderActions
              item={item}
              now={stableNow}
              nonArchivableSessionIds={historyOnlySessionIds}
              onOpenSession={handleOpenSession}
              onStartConversation={handleStartConversation}
              onArchiveActiveSessions={handleArchiveActiveSessions}
            />
          }
        />
      );
    },
    [
      handleArchiveActiveSessions,
      handleCloseDetail,
      handleOpenSession,
      handleStartConversation,
      historyOnlySessionIds,
      isMobile,
      resolveDetailMachineId,
      stableNow,
      t,
    ]
  );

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
      selectedPrKey={selectedPrKey}
      isMobile={isMobile}
      nowMs={nowMs}
      nonArchivableSessionIds={historyOnlySessionIds}
      showSidebarToggle={isMobile || isLeftSidebarHidden}
      hasMacOSTitlebarInset={hasMacOSTitlebarInset}
      onShowSidebar={() => (isMobile ? setMobileDrawerOpen(true) : showNavigationSidebar())}
      onFilterChange={handleFilterChange}
      onGroupModeChange={(mode) => updateSearch({ group: mode })}
      onSortModeChange={(mode) => updateSearch({ sort: mode })}
      onRefresh={remote.refetch}
      onSelectPr={handleSelectPr}
      onCloseDetail={handleCloseDetail}
      onOpenSession={handleOpenSession}
      onArchiveActiveSessions={handleArchiveActiveSessions}
      onOpenGitHubSettings={handleOpenGitHubSettings}
      renderDetailPanel={renderDetailPanel}
    />
  );
}
