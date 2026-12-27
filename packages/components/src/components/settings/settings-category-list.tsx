import { preloadSettingsPanel } from './settings-code';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useCallback, useId } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { duration, ease, space } from '@lody/ui/tokens/scales.stylex';
import { Card } from '@lody/ui/card';
import { useAtomValue, useSetAtom } from 'jotai';
import { useNavigate } from '@tanstack/react-router';
import {
  createSettingsSearchTarget,
  currentWorkspaceSlugAtom,
  settingsContextAtom,
  userAtom,
} from '@/atoms';
import { isNativeAppShell } from '@/lib/native-platform';
import { useAppCapability } from '@/lib/app-platform';
import { useOrganization } from '@/hooks/useOrganization';
import {
  useVisibleSettingsTabs,
  type SettingsTabConfig,
  SETTINGS_NAV_SECTIONS,
} from './settings-tabs';
import { SettingsAccountEntry } from './settings-account-entry';
import { FocusScope, useListKeyboardNavigation } from '@/ui/focus-scope';
import { settingsSurface as surface } from './surface';
import {
  SettingsSearchInput,
  SettingsSearchResultsList,
  useSettingsSearch,
} from './settings-search';
import type { SettingsSearchEntry } from './settings-search-index';
import { useMobileSettingsFold } from '@/components/mobile/mobile-settings-fold-context';
import { useOptionalSettingsDataCache, useSettingsUsageTimeline } from './settings-data-cache';
import { formatCompactNumber, formatUsdTight } from '@/lib/format-compact-number';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { computeUsageShareModelSlices } from './usage-share-stats';
import { stripRecommended } from '@/components/shared/acp-selector-options';
import { WorkspaceAvatar } from '@/components/workspace-avatar';
import { resolveWorkspaceIdentityLogo } from '@/lib/workspace-identity';

const styles = stylex.create({
  list: {
    display: 'flex',
    flexDirection: 'column',
    minHeight: '100%',
    paddingTop: space[3],
    paddingBottom: space[6],
  },
  groups: { display: 'flex', flexDirection: 'column', gap: '20px' },
  searchWrap: { marginInline: space[3] },
  foldList: { height: '100%', minHeight: 0, paddingTop: 0, paddingBottom: 0 },
  foldPanel: { minHeight: 0, overflowY: 'auto', paddingTop: space[3], paddingBottom: space[3] },
  foldLower: { flex: '1 1 0%' },
  foldAccountPanel: { display: 'flex', flexDirection: 'column', justifyContent: 'center' },
  foldOverview: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(200px, 100%), 1fr))',
    alignItems: 'stretch',
    gap: space[3],
    marginInline: space[3],
  },
  foldAccount: { minWidth: 0, display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' },
  foldAccountSingle: { gridTemplateColumns: 'minmax(0, 1fr)' },
  foldAccountFill: { height: '100%' },
  foldWorkspace: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexDirection: 'column',
    gap: space[3],
    minWidth: 0,
    paddingInline: space[3],
    paddingBlock: space[6],
    borderWidth: 0,
    borderInlineStart: '1px solid hsl(var(--border) / 0.65)',
    backgroundColor: 'transparent',
    color: colors.label,
    fontFamily: 'inherit',
    cursor: 'pointer',
    textAlign: 'center',
  },
  foldWorkspaceText: { width: '100%', minWidth: 0 },
  foldWorkspaceName: {
    display: 'block',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: '1.1em',
  },
  foldWorkspaceLabel: {
    display: 'block',
    marginTop: '2px',
    color: colors.secondaryLabel,
    fontSize: uiText.footnoteSize,
  },
  foldUsage: {
    display: 'flex',
    minWidth: 0,
    flexDirection: 'column',
    justifyContent: 'center',
    gap: space[1],
    padding: space[4],
    color: colors.label,
    fontFamily: 'inherit',
    textAlign: 'start',
    borderWidth: 0,
    cursor: 'pointer',
  },
  foldUsageHeading: { display: 'flex', justifyContent: 'space-between', gap: space[2] },
  foldUsageLabel: {
    color: colors.secondaryLabel,
    fontSize: uiText.footnoteSize,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  foldUsageValue: { fontSize: '1.5em', fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
  foldUsageCost: {
    color: colors.secondaryLabel,
    fontSize: uiText.footnoteSize,
    fontVariantNumeric: 'tabular-nums',
  },
  foldUsageVisuals: { display: 'flex', alignItems: 'end', gap: space[3], marginTop: space[2] },
  foldUsageModel: {
    display: 'flex',
    alignItems: 'center',
    gap: space[1],
    minWidth: 0,
    width: '44%',
    flexShrink: 0,
  },
  foldUsageRing: {
    position: 'relative',
    width: '44px',
    height: '44px',
    borderRadius: '50%',
    flexShrink: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
  },
  foldUsageRingCenter: {
    width: '28px',
    height: '28px',
    borderRadius: '50%',
    backgroundColor: colors.elevatedBackground,
  },
  foldUsageModelText: {
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    fontSize: '10px',
    lineHeight: 1.4,
    fontVariantNumeric: 'tabular-nums',
    color: colors.secondaryLabel,
  },
  foldUsageModelName: {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: colors.label,
  },
  foldUsageChartWrap: { minWidth: 0, flexGrow: 1 },
  foldUsageChart: {
    display: 'flex',
    alignItems: 'end',
    height: '52px',
    gap: '2px',
    borderBottom: '1px solid hsl(var(--border))',
    backgroundImage:
      'repeating-linear-gradient(to bottom, transparent 0, transparent calc(33.333% - 1px), hsl(var(--border) / 0.5) calc(33.333% - 1px), hsl(var(--border) / 0.5) 33.333%)',
  },
  foldUsageChartBar: {
    flex: '1 1 0%',
    minWidth: 0,
    borderTopLeftRadius: '2px',
    borderTopRightRadius: '2px',
    backgroundColor: 'hsl(var(--chart-1))',
  },
  foldUsageAxis: {
    display: 'flex',
    justifyContent: 'space-between',
    color: colors.tertiaryLabel,
    fontSize: '10px',
    lineHeight: 1,
    fontVariantNumeric: 'tabular-nums',
  },
  inset: { marginInline: space[3] },
  heading: {
    margin: 0,
    paddingInline: '20px',
    paddingBottom: space[1.5],
    fontSize: uiText.footnoteSize,
    fontWeight: 400,
    color: colors.secondaryLabel,
  },
  /** A compact single-line category row (46px target) matching Linear iOS Settings. */
  row: {
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'center',
    gap: space[3],
    width: '100%',
    minHeight: '46px',
    margin: 0,
    paddingInline: space[4],
    paddingBlock: '11px',
    borderWidth: 0,
    color: colors.label,
    fontFamily: 'inherit',
    fontSize: '1em',
    textAlign: 'start',
    cursor: 'pointer',
  },
  /** Subtle inset hairline starting under the label's left edge (16 + 24 + 12 = 52px). */
  rowDivider: {
    backgroundImage: `linear-gradient(to right, color-mix(in oklab, transparent, ${colors.label} 5.5%), color-mix(in oklab, transparent, ${colors.label} 5.5%))`,
    backgroundRepeat: 'no-repeat',
    backgroundSize: 'calc(100% - 68px) 1px',
    backgroundPosition: '52px 0',
  },
  /** The whole line answers the pointer, and the finger on a phone. */
  rowPressed: {
    transitionProperty: 'background-color',
    transitionDuration: duration.fast,
    transitionTimingFunction: ease.standard,
    backgroundColor: {
      default: 'transparent',
      ':hover': `color-mix(in oklab, transparent, ${colors.label} 3%)`,
      ':active': `color-mix(in oklab, transparent, ${colors.label} 5%)`,
    },
  },
  /** Fixed 24px icon slot centering an 18px glyph so label x-origin stays locked at 52px. */
  rowIcon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    width: '24px',
    height: '24px',
    color: colors.secondaryLabel,
  },
  glyph: { width: '18px', height: '18px' },
  rowLabel: {
    flexGrow: 1,
    minWidth: 0,
    margin: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: uiText.calloutSize,
    fontWeight: 400,
    lineHeight: uiText.calloutLeading,
    color: colors.label,
  },
  chevron: { flexShrink: 0, width: '16px', height: '16px', color: colors.tertiaryLabel },
  grid: {
    display: 'grid',
    gridTemplateColumns: {
      default: 'minmax(0, 1fr)',
      '@media (min-width: 640px)': 'repeat(2, minmax(0, 1fr))',
    },
    gap: space[4],
    padding: space[6],
  },
  gridButton: {
    display: 'block',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
  },
  gridCard: { height: '100%' },
  gridIcon: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    color: colors.secondaryLabel,
  },
});

type SettingsCategoryListProps = {
  workspaceName?: string;
};

/* iOS-style grouped layout for the mobile settings list: the same nav groups
   as the desktop settings nav (`SETTINGS_NAV_SECTIONS`), each a rounded card
   with inter-row dividers. Sub-pages (`parent`) are reached from their parent
   page, not listed here. */
export function SettingsCategoryList({ workspaceName }: SettingsCategoryListProps) {
  const { t, i18n } = useTranslation();
  const fold = useMobileSettingsFold();
  const usageAvailable = useAppCapability('usageAnalytics');
  const multiWorkspaceAvailable = useAppCapability('multiWorkspace');
  const settingsData = useOptionalSettingsDataCache();
  const weekUsage = useSettingsUsageTimeline(fold && usageAvailable ? 'week' : null);
  const locale = toIntlLocaleOrEn(i18n.resolvedLanguage ?? i18n.language);
  const scopeId = useId();
  const searchListboxId = useId();
  const navigate = useNavigate();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const setSettingsContext = useSetAtom(settingsContextAtom);
  const { activeOrganization } = useOrganization();
  const user = useAtomValue(userAtom);
  const visibleTabs = useVisibleSettingsTabs().filter((tab) => tab.desktopOnly !== true);
  const navTabs = visibleTabs.filter((tab) => tab.parent === undefined);
  const search = useSettingsSearch(visibleTabs, { mobile: true });
  const resolvedWorkspaceName = workspaceName ?? workspaceSlug ?? null;
  const isNativeApp = isNativeAppShell();
  const accountTab = visibleTabs.find((tab) => tab.section === 'account') ?? null;
  const usageTab = visibleTabs.find((tab) => tab.id === 'ai-usage');
  const workspaceTab = visibleTabs.find((tab) => tab.id === 'workspace');
  const usageBuckets = weekUsage?.buckets ?? [];
  const dailyTokens = new Map<number, number>();
  for (const bucket of usageBuckets) {
    const dayStartMs = Math.floor(bucket.bucketStartMs / 86_400_000) * 86_400_000;
    dailyTokens.set(dayStartMs, (dailyTokens.get(dayStartMs) ?? 0) + bucket.tokens);
  }
  const usageDays = [...dailyTokens].sort(([a], [b]) => a - b);
  const dateFormatter = new Intl.DateTimeFormat(locale, {
    month: 'numeric',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const usageDates = usageDays.map(([day]) => dateFormatter.format(new Date(day)));
  const maxBucketTokens = usageDays.reduce((peak, [, tokens]) => Math.max(peak, tokens), 0);
  const modelSlices = usageBuckets.length
    ? computeUsageShareModelSlices(weekUsage, stripRecommended, t('workspace.usage.skyline.other'))
    : [];
  let modelPercent = 0;
  const modelGradient = modelSlices
    .map((slice, index) => {
      const start = modelPercent;
      modelPercent += slice.share * 100;
      return `hsl(var(--chart-${(index % 5) + 1})) ${start}% ${modelPercent}%`;
    })
    .join(', ');

  const openCategory = useCallback(
    (category: SettingsTabConfig) => {
      if (!resolvedWorkspaceName) return;
      setSettingsContext({});
      void navigate({
        to: category.path,
        params: { workspaceName: resolvedWorkspaceName },
        search: (prev) => prev,
      });
    },
    [navigate, resolvedWorkspaceName, setSettingsContext]
  );

  const selectSearchResult = useCallback(
    (entry: SettingsSearchEntry) => {
      if (!resolvedWorkspaceName) return;
      const targetTab = visibleTabs.find((tab) => tab.id === entry.tabId);
      if (!targetTab) return;
      setSettingsContext({
        encryptionSection: entry.encryptionSection ?? null,
        searchTarget:
          entry.anchorId || entry.requiresAdvanced
            ? createSettingsSearchTarget({
                itemId: entry.id,
                anchorId: entry.anchorId,
                expandAdvanced: entry.requiresAdvanced,
              })
            : null,
      });
      void navigate({
        to: targetTab.path,
        params: { workspaceName: resolvedWorkspaceName },
        search: (prev) => prev,
      });
    },
    [navigate, resolvedWorkspaceName, setSettingsContext, visibleTabs]
  );

  const commitActiveSearchResult = useCallback(() => {
    const selected = search.results[search.activeIndex]?.entry;
    if (selected) selectSearchResult(selected);
  }, [search.activeIndex, search.results, selectSearchResult]);

  const handleItemFocus = useCallback(
    (item: HTMLElement) => {
      const tabId = item.dataset.settingsTabId?.trim();
      const category = visibleTabs.find((tab) => tab.id === tabId);
      if (category) openCategory(category);
    },
    [openCategory, visibleTabs]
  );
  useListKeyboardNavigation({ onItemFocus: handleItemFocus, scopeId });

  if (!resolvedWorkspaceName) return null;

  const searchInput = (
    <div {...stylex.props(styles.searchWrap)}>
      <SettingsSearchInput
        value={search.query}
        onChange={search.setQuery}
        onClear={search.clear}
        onMoveSelection={search.moveSelection}
        onCommitSelection={commitActiveSearchResult}
        listboxId={search.hasQuery ? searchListboxId : undefined}
        activeDescendantId={
          search.hasQuery && search.activeIndex >= 0
            ? `${searchListboxId}-option-${search.activeIndex}`
            : undefined
        }
        size="medium"
      />
    </div>
  );

  const searchResults = (
    <div {...stylex.props(surface.card, styles.inset)}>
      <SettingsSearchResultsList
        id={searchListboxId}
        query={search.query}
        results={search.results}
        tabs={visibleTabs}
        activeIndex={search.activeIndex}
        variant="mobile"
        onActiveIndexChange={search.setActiveIndex}
        onSelect={selectSearchResult}
        onClear={search.clear}
      />
    </div>
  );

  const account = accountTab ? (
    <div
      {...stylex.props(fold ? styles.foldAccountFill : styles.inset)}
      data-id="settings:account"
      data-scope-item="row"
      data-settings-tab-id={accountTab.id}
      onPointerEnter={() => void preloadSettingsPanel(accountTab.id).catch(() => {})}
      onFocus={() => void preloadSettingsPanel(accountTab.id).catch(() => {})}
    >
      <SettingsAccountEntry
        user={user}
        mobile
        hero={Boolean(fold)}
        embedded={Boolean(fold)}
        onSelect={() => openCategory(accountTab)}
      />
    </div>
  ) : null;
  const renderSections = () => (
    <>
      {SETTINGS_NAV_SECTIONS.map((section) => {
        const sectionTabs = navTabs.filter(
          (tab) => tab.section === section.id && !(tab.id === 'billing' && isNativeApp)
        );
        if (sectionTabs.length === 0) return null;
        const heading =
          section.headingKey && section.defaultHeading
            ? t(section.headingKey, section.defaultHeading)
            : null;
        return (
          <section key={section.id} aria-label={heading ?? undefined}>
            {heading ? <h2 {...stylex.props(styles.heading)}>{heading}</h2> : null}
            <div {...stylex.props(surface.card, styles.inset)}>
              {sectionTabs.map((tab, index) => (
                <SettingsCategoryRow
                  key={tab.id}
                  tab={tab}
                  label={t(tab.labelKey)}
                  hasDivider={index > 0}
                  onSelect={() => openCategory(tab)}
                />
              ))}
            </div>
          </section>
        );
      })}
    </>
  );

  return (
    <FocusScope id={scopeId} {...stylex.props(styles.list, fold && styles.foldList)}>
      {fold ? (
        <>
          <div
            data-settings-fold-upper
            {...stylex.props(styles.foldPanel, styles.foldAccountPanel)}
            style={{ flex: `0 0 ${fold.messageHeight}px` }}
          >
            <div {...stylex.props(styles.foldOverview)}>
              <div
                {...stylex.props(
                  surface.card,
                  styles.foldAccount,
                  !account && styles.foldAccountSingle
                )}
              >
                {account}
                <button
                  type="button"
                  data-settings-fold-workspace
                  {...stylex.props(styles.foldWorkspace)}
                  disabled={!workspaceTab}
                  onClick={() => workspaceTab && openCategory(workspaceTab)}
                  aria-label={t('settings.tabs.workspaceGeneral')}
                >
                  <WorkspaceAvatar
                    workspace={{
                      name: activeOrganization?.name ?? resolvedWorkspaceName,
                      logo: resolveWorkspaceIdentityLogo(
                        activeOrganization?.logo,
                        multiWorkspaceAvailable
                      ),
                    }}
                    size="xlarge"
                  />
                  <span {...stylex.props(styles.foldWorkspaceText)}>
                    <span {...stylex.props(styles.foldWorkspaceName)}>
                      {activeOrganization?.name ?? resolvedWorkspaceName}
                    </span>
                    <span {...stylex.props(styles.foldWorkspaceLabel)}>
                      {t('settings.sections.workspace', 'Workspace')}
                    </span>
                  </span>
                </button>
              </div>
              <button
                type="button"
                {...stylex.props(surface.card, styles.foldUsage)}
                data-settings-fold-usage
                disabled={!usageTab}
                onClick={() => usageTab && openCategory(usageTab)}
              >
                <div {...stylex.props(styles.foldUsageHeading)}>
                  <span {...stylex.props(styles.foldUsageLabel)}>
                    {t('settings.sections.workspace', 'Workspace')}
                    {activeOrganization?.name ? ` · ${activeOrganization.name}` : null}
                  </span>
                  {usageTab ? (
                    <ChevronRight {...stylex.props(styles.chevron)} aria-hidden="true" />
                  ) : null}
                </div>
                {usageAvailable ? (
                  <>
                    <div {...stylex.props(styles.foldUsageLabel)}>
                      {t('workspace.usage.window.week.long', 'Last 7 days')} ·{' '}
                      {t('workspace.usage.tokens')}
                    </div>
                    <div {...stylex.props(styles.foldUsageValue)}>
                      {weekUsage ? formatCompactNumber(weekUsage.totals.tokens, locale) : '—'}
                    </div>
                    <div {...stylex.props(styles.foldUsageCost)}>
                      {weekUsage
                        ? `${t('workspace.usage.cost')} · ${formatUsdTight(weekUsage.totals.costUSD, locale)}`
                        : (settingsData?.workspaceId ?? activeOrganization?.id)
                          ? t('workspace.usage.loading', 'Loading usage data...')
                          : t('workspace.usage.empty', 'No usage data in this range')}
                    </div>
                    {usageBuckets.length > 0 ? (
                      <>
                        <div {...stylex.props(styles.foldUsageVisuals)}>
                          {modelSlices.length ? (
                            <div {...stylex.props(styles.foldUsageModel)}>
                              <span
                                {...stylex.props(styles.foldUsageRing)}
                                style={{ background: `conic-gradient(${modelGradient})` }}
                                aria-hidden="true"
                              >
                                <span {...stylex.props(styles.foldUsageRingCenter)} />
                              </span>
                              <span {...stylex.props(styles.foldUsageModelText)}>
                                <span>{t('workspace.usage.byModel')}</span>
                                <span {...stylex.props(styles.foldUsageModelName)}>
                                  {modelSlices[0]?.label}
                                </span>
                                <span>{Math.round((modelSlices[0]?.share ?? 0) * 100)}%</span>
                              </span>
                            </div>
                          ) : null}
                          <div {...stylex.props(styles.foldUsageChartWrap)}>
                            <div
                              {...stylex.props(styles.foldUsageChart)}
                              aria-hidden="true"
                              data-settings-usage-chart
                            >
                              {usageDays.map(([dayStartMs, tokens]) => (
                                <span
                                  key={dayStartMs}
                                  {...stylex.props(styles.foldUsageChartBar)}
                                  style={{
                                    height: `${maxBucketTokens > 0 && tokens > 0 ? Math.max(7, (tokens / maxBucketTokens) * 100) : 0}%`,
                                    opacity: tokens > 0 ? 0.8 : 0,
                                  }}
                                />
                              ))}
                            </div>
                            <div {...stylex.props(styles.foldUsageAxis)} aria-hidden="true">
                              <span>{usageDates[0]}</span>
                              <span>{usageDates[Math.floor(usageDates.length / 2)]}</span>
                              <span>{usageDates.at(-1)}</span>
                            </div>
                          </div>
                        </div>
                      </>
                    ) : null}
                  </>
                ) : null}
              </button>
            </div>
          </div>
          <div aria-hidden="true" style={{ flex: `0 0 ${fold.gapHeight}px` }} />
          <div data-settings-fold-lower {...stylex.props(styles.foldPanel, styles.foldLower)}>
            <div {...stylex.props(styles.groups)}>
              {searchInput}
              {search.hasQuery ? searchResults : renderSections()}
            </div>
          </div>
        </>
      ) : (
        <>
          <div {...stylex.props(styles.groups)}>
            {searchInput}
            {search.hasQuery ? (
              searchResults
            ) : (
              <>
                {account}
                {renderSections()}
              </>
            )}
          </div>
        </>
      )}
    </FocusScope>
  );
}

function SettingsCategoryRow({
  tab,
  label,
  hasDivider,
  onSelect,
}: {
  tab: SettingsTabConfig;
  label: string;
  hasDivider: boolean;
  onSelect: () => void;
}) {
  const Icon = tab.icon;
  return (
    <button
      type="button"
      data-id={`settings:${tab.id}`}
      data-scope-item="row"
      data-settings-tab-id={tab.id}
      onPointerEnter={() => void preloadSettingsPanel(tab.id).catch(() => {})}
      onFocus={() => void preloadSettingsPanel(tab.id).catch(() => {})}
      onClick={onSelect}
      {...stylex.props(styles.row, styles.rowPressed, hasDivider && styles.rowDivider)}
    >
      <span {...stylex.props(styles.rowIcon)}>
        <Icon {...stylex.props(styles.glyph)} aria-hidden="true" />
      </span>
      <span {...stylex.props(styles.rowLabel)}>{label}</span>
      <ChevronRight {...stylex.props(styles.chevron)} aria-hidden="true" />
    </button>
  );
}

export function SettingsCategoryGrid() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const visibleTabs = useVisibleSettingsTabs();
  const categories = visibleTabs.map((tab) => ({
    ...tab,
    label: t(tab.labelKey),
    description: t(tab.descriptionKey),
  }));

  const openCategory = (category: SettingsTabConfig) => {
    if (!workspaceSlug) {
      return;
    }
    void navigate({
      to: category.path,
      params: { workspaceName: workspaceSlug },
      search: (prev) => prev,
    });
  };

  return (
    <div {...stylex.props(styles.grid)}>
      {workspaceSlug &&
        categories.map((category) => (
          <button
            key={category.id}
            type="button"
            onClick={() => openCategory(category)}
            {...stylex.props(styles.gridButton)}
          >
            <Card.Root interactive {...stylex.props(styles.gridCard)}>
              <span {...stylex.props(styles.gridIcon)}>
                <category.icon {...stylex.props(styles.glyph)} aria-hidden="true" />
              </span>
              <Card.Header>
                <Card.Title>{category.label}</Card.Title>
                <Card.Description>{category.description}</Card.Description>
              </Card.Header>
            </Card.Root>
          </button>
        ))}
    </div>
  );
}
