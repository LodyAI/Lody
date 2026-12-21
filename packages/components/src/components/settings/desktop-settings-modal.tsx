import {
  loadWorkspaceSettings,
  loadMemorySetting,
  loadGeneralSettingsComponent,
  loadAccountSettingsComponent,
  loadBillingSettingsComponent,
  loadStatsSettingsComponent,
  loadProjectSettingsComponent,
  loadMachineAgentSettings,
  loadHarness,
  loadBotSetting,
  loadIntegrationsSettingsComponent,
  loadKeyboardShortcutsSetting,
  loadPluginsSettings,
  loadAboutSettingsComponent,
  loadAgentRolesSetting,
  loadPromptShortcutsSetting,
  loadMcpSetting,
  loadShareManagementSetting,
  loadWorkspaceDataSetting,
  preloadSettingsPanel,
} from './settings-code';
import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
  type ComponentProps,
  type CSSProperties,
} from 'react';
import { Bug, ChevronRight, X } from 'lucide-react';
import * as stylex from '@stylexjs/stylex';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { space } from '@lody/ui/tokens/scales.stylex';
import { Button } from '@lody/ui/button';
import { Tabs } from '@lody/ui/tabs';
import { Tooltip } from '@lody/ui/tooltip';
import { useTranslation } from 'react-i18next';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import {
  bugReportDialogOpenAtom,
  settingsActiveTabAtom,
  settingsPluginTargetAtom,
  settingsContextAtom,
  settingsDialogOpenAtom,
  settingsSelectedMachineIdAtom,
  settingsMachineOwnerFilterAtom,
  settingsEncryptionSectionAtom,
} from '@/atoms';
import { ScrollArea } from '@lody/ui/scroll-area';
import { Dialog } from '@/ui/dialog';
import { useIsMobile } from '@/hooks/use-mobile';
import { isNativeAppShell } from '@/lib/native-platform';
import { useAppCapability } from '@/lib/app-platform';
import { useStableSession } from '@/hooks/useStableSession';
import { SettingsDataCacheProvider } from './settings-data-cache';
import {
  getSettingsNavTabId,
  SETTINGS_NAV_SECTIONS,
  useVisibleSettingsTabs,
  type SettingsTabConfig,
  type SettingsTabId,
} from './settings-tabs';
import { SettingsAccountEntry } from './settings-account-entry';
const WorkspaceSettings = lazy(loadWorkspaceSettings);
const MemorySetting = lazy(loadMemorySetting);
const GeneralSettingsComponent = lazy(loadGeneralSettingsComponent);
const AccountSettingsComponent = lazy(loadAccountSettingsComponent);
const BillingSettingsComponent = lazy(loadBillingSettingsComponent);
const StatsSettingsComponent = lazy(loadStatsSettingsComponent);
const ProjectSettingsComponent = lazy(loadProjectSettingsComponent);
const MachineAgentSettings = lazy(loadMachineAgentSettings);
const Harness = lazy(loadHarness);
const BotSetting = lazy(loadBotSetting);
const IntegrationsSettingsComponent = lazy(loadIntegrationsSettingsComponent);
const KeyboardShortcutsSetting = lazy(loadKeyboardShortcutsSetting);
const PluginsSettings = lazy(loadPluginsSettings);
const AboutSettingsComponent = lazy(loadAboutSettingsComponent);
const AgentRolesSetting = lazy(loadAgentRolesSetting);
const PromptShortcutsSetting = lazy(loadPromptShortcutsSetting);
const McpSetting = lazy(loadMcpSetting);
const ShareManagementSetting = lazy(loadShareManagementSetting);
const WorkspaceDataSetting = lazy(loadWorkspaceDataSetting);
import { FocusScope, useListKeyboardNavigation } from '@/ui/focus-scope';
import { productDarkPalette, productLightPalette } from '@/lib/vscode-theme/lody-ui-palette.stylex';
import { useResolvedTheme } from '@/theme-provider';
import { settingsFlat } from './material.stylex';
import { SettingsPaneHeaderProvider } from './settings-page-header';
import { settingsSurface as surface } from './surface';
import { settingsType as type } from './type.stylex';

/**
 * The overlay's own size. The dialog panel sets its width, padding and gap
 * itself, so a class could not reliably win over them; `style` is the panel's
 * documented way to take a surface's layout.
 */
const PANEL_STYLE: CSSProperties = {
  width: '84vw',
  maxWidth: '1100px',
  height: 'min(90vh, 950px)',
  padding: 0,
  gap: 0,
  overflow: 'hidden',
  containerType: 'inline-size',
  containerName: 'desktop-settings',
};

// Below this the nav column answers as its icon rail; the panel is narrower than the window.
const NARROW = '@container desktop-settings (max-width: 720px)';

/** The close button's inset, equal from the top and the end of the right pane. */
const CLOSE_INSET = space[2];

const styles = stylex.create({
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    padding: 0,
    margin: '-1px',
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },
  breadcrumbRow: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    minWidth: 0,
    maxWidth: '100%',
  },
  breadcrumbParent: {
    margin: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    color: {
      default: colors.secondaryLabel,
      ':hover': colors.label,
    },
    cursor: 'pointer',
    flexShrink: 0,
  },
  breadcrumbSep: {
    flexShrink: 0,
    width: '15px',
    height: '15px',
    color: colors.tertiaryLabel,
  },
  breadcrumbCurrent: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  body: {
    display: 'flex',
    flexDirection: 'row',
    flexGrow: 1,
    minHeight: 0,
    overflow: 'hidden',
  },
  /**
   * The nav stays the nav at every width — the rail keeps its fill
   * (`surface.nav`), its grouping and its selection. What collapses is its
   * width: below the panel's narrow breakpoint it is the rows' icon column
   * only, the same sidebar answering with less room.
   */
  nav: {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    width: { default: '240px', [NARROW]: '48px' },
  },
  navScroll: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[4],
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    padding: space[3],
    paddingInline: { default: space[3], [NARROW]: space[1.5] },
  },
  navGroupHeading: {
    display: { default: 'block', [NARROW]: 'none' },
    margin: 0,
    paddingInline: space[2],
    paddingBottom: space[1],
    fontSize: uiText.footnoteSize,
    fontWeight: 400,
    lineHeight: type.leading,
    color: colors.tertiaryLabel,
  },
  navGroupRows: { display: 'flex', flexDirection: 'column', gap: '2px' },
  /** On the rail a row is its icon, centred in the icon column. */
  navRowRail: { justifyContent: { default: null, [NARROW]: 'center' } },
  /** A rail row's words leave the rail; its name still reaches the a11y tree. */
  navRowLabelRail: { display: { default: null, [NARROW]: 'none' } },
  navFooter: {
    marginTop: 'auto',
    padding: space[3],
    paddingInline: { default: space[3], [NARROW]: space[1.5] },
  },
  content: {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
    minWidth: 0,
  },
  close: {
    position: 'absolute',
    insetBlockStart: CLOSE_INSET,
    insetInlineEnd: CLOSE_INSET,
    zIndex: 10,
  },
  closeGlyph: { width: '100%', height: '100%' },
  surface: {
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
    minWidth: 0,
    paddingTop: '20px',
  },
  header: { flexShrink: 0 },
  /** Page actions wrap below the title when the pane cannot fit both. */
  headerRow: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space[3],
    minHeight: '40px',
  },
  headerTitle: { minWidth: 0, overflowWrap: 'anywhere' },
  headerActions: {
    display: 'flex',
    flexWrap: 'wrap',
    maxWidth: '100%',
    alignItems: 'center',
    gap: space[2],
  },
  /** The page's lead, under its name; empty on a page without one. */
  headerLead: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: type.leading,
    color: colors.secondaryLabel,
    ':empty': { display: 'none' },
  },
  /**
   * The title sits in the same centred column as the page under it, at the
   * edge its section trays start from, at any pane width.
   */
  headerFlush: { paddingBottom: 0 },
  headerColumn: {
    boxSizing: 'border-box',
    width: '100%',
    maxWidth: '760px',
    marginInline: 'auto',
    paddingInline: { default: space[4], [NARROW]: 0 },
  },
  paneBody: { flexGrow: 1, minHeight: 0 },
  fill: { height: '100%' },
  /**
   * `padding-inline-end` keeps every right-pane control off the close button's
   * column (inset + button). It sits inside the scroll area so the scrollbar
   * stays flush with the pane edge.
   */
  paneInset: {
    paddingInlineStart: { default: space[6], [NARROW]: space[4] },
    paddingInlineEnd: '40px',
    paddingBottom: space[6],
  },
  paneColumn: { marginInline: 'auto', maxWidth: '1024px' },
});
/**
 * Desktop-only settings overlay. Mounted once at the app level (like the bug-report
 * dialog) and shown whenever `settingsDialogOpenAtom` is set on a non-mobile viewport.
 * It renders the same per-tab setting components that the route-based settings page
 * uses, so behavior stays in sync; mobile keeps the full-page route instead.
 */
export function DesktopSettingsModal() {
  const isMobile = useIsMobile();
  const resetTarget = useSetAtom(settingsPluginTargetAtom);
  const [open, setOpen] = useAtom(settingsDialogOpenAtom);

  // Close the overlay on real browser back/forward (`popstate`) so it never
  // stays stranded over the newly navigated page. Programmatic `navigate` /
  // `replaceState` (such as `settings.tsx`'s deep-link redirect) does not
  // dispatch `popstate`, so deep-link handoff stays intact.
  useEffect(() => {
    if (isMobile || !open) return;
    const handlePopState = () => {
      resetTarget(null);
      setOpen(false);
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [isMobile, open, resetTarget, setOpen]);

  // Never mount the modal tree on mobile — that path uses the route-based page.
  if (isMobile) {
    return null;
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          resetTarget(null);
          setOpen(false);
        }
      }}
    >
      <Dialog.Content noAnimation closeButton={false} style={PANEL_STYLE}>
        <SettingsModalBody />
      </Dialog.Content>
    </Dialog.Root>
  );
}

function SettingsModalBody() {
  const { t } = useTranslation();
  const navigationScopeId = useId();
  const contentScopeId = useId();
  const [activeTab, setActiveTab] = useAtom(settingsActiveTabAtom);
  const resetPlugin = useSetAtom(settingsPluginTargetAtom);
  const setSettingsContext = useSetAtom(settingsContextAtom);
  const setBugReportDialogOpen = useSetAtom(bugReportDialogOpenAtom);
  const canReportBug = useAppCapability('bugReport');
  const { data: session } = useStableSession();
  const resolvedTheme = useResolvedTheme();
  const platformTabs = useVisibleSettingsTabs();
  const visibleTabs = isNativeAppShell()
    ? platformTabs.filter((tab) => tab.id !== 'billing')
    : platformTabs;

  const handleReportBug = useCallback(() => {
    setBugReportDialogOpen(true);
  }, [setBugReportDialogOpen]);

  const activeTabConfig = visibleTabs.find((tab) => tab.id === activeTab) ?? visibleTabs[0];
  const resolvedActiveTab = activeTabConfig.id;
  const selectTab = useCallback(
    (tabId: SettingsTabId) => {
      resetPlugin(null);
      setSettingsContext({});
      setActiveTab(tabId);
    },
    [resetPlugin, setActiveTab, setSettingsContext]
  );
  const handleNavigationItemFocus = useCallback(
    (item: HTMLElement) => {
      const tabId = item.dataset.settingsTabId?.trim();
      if (tabId) selectTab(tabId as SettingsTabId);
    },
    [selectTab]
  );
  useListKeyboardNavigation({
    onItemFocus: handleNavigationItemFocus,
    scopeId: navigationScopeId,
  });
  const usesInternalScrolling = resolvedActiveTab === 'projects';
  // Every page's actions and lead are drawn in this one header.
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  const [leadSlot, setLeadSlot] = useState<HTMLElement | null>(null);
  const [pane, setPane] = useState<HTMLElement | null>(null);
  const [breadcrumbSlot, setBreadcrumbSlot] = useState<HTMLElement | null>(null);
  const [breadcrumbActive, setBreadcrumbActive] = useState(false);
  const activeTabLabel = t(activeTabConfig.labelKey);
  const headerSlots = useMemo(
    () => ({
      actions: actionsSlot,
      lead: leadSlot,
      pane,
      breadcrumb: breadcrumbSlot,
      parentLabel: activeTabLabel,
      setBreadcrumbActive,
    }),
    [actionsSlot, activeTabLabel, breadcrumbSlot, leadSlot, pane]
  );

  return (
    <SettingsDataCacheProvider>
      <Dialog.Description {...stylex.props(styles.srOnly)}>
        {t('settings.title')}
      </Dialog.Description>
      <Tabs.Root
        value={resolvedActiveTab}
        onValueChange={(value) => {
          if (value !== null) selectTab(value as SettingsTabId);
        }}
        render={<div style={{ display: 'contents' }} />}
      >
        <div {...stylex.props(styles.body)}>
          <FocusScope
            id={navigationScopeId}
            role="navigation"
            aria-label={t('settings.title')}
            {...stylex.props(styles.nav, surface.nav)}
          >
            <SettingsModalNav
              tabs={visibleTabs}
              activeTab={resolvedActiveTab}
              onSelect={selectTab}
              user={session?.user}
              onReportBug={canReportBug ? handleReportBug : undefined}
            />
          </FocusScope>

          {/* Tabs.Panel owns its DOM id; FocusScope consumes id as a keyboard-scope key. */}
          <Tabs.Panel
            value={resolvedActiveTab}
            keepMounted
            render={<div {...stylex.props(styles.content)} />}
          >
            <FocusScope id={contentScopeId} {...stylex.props(styles.content)}>
              <Dialog.Close
                render={
                  <Button
                    variant="ghost"
                    size="mini"
                    icon
                    aria-label={t('common.close', 'Close')}
                    {...stylex.props(styles.close)}
                  />
                }
              >
                <X {...stylex.props(styles.closeGlyph)} aria-hidden="true" />
              </Dialog.Close>
              <div
                ref={setPane}
                {...stylex.props(
                  // Declared again here so the tokens resolve against the pane's own
                  // `--card` (white in light mode); see `lody-ui-palette.stylex.ts`.
                  resolvedTheme === 'dark' ? productDarkPalette : productLightPalette,
                  settingsFlat,
                  styles.surface,
                  surface.canvas
                )}
                data-settings-surface=""
              >
                <header {...stylex.props(styles.header, styles.paneInset, styles.headerFlush)}>
                  <div {...stylex.props(styles.headerColumn)}>
                    <div {...stylex.props(styles.headerRow)}>
                      {/* The inner box keeps page-title sizing from competing with dialog styles. */}
                      <Dialog.Title {...stylex.props(styles.headerTitle)}>
                        <span
                          ref={setBreadcrumbSlot}
                          style={breadcrumbActive ? undefined : { display: 'none' }}
                        />
                        {!breadcrumbActive ? (
                          <SettingsPaneTitle
                            tab={activeTabConfig}
                            tabs={visibleTabs}
                            onSelect={selectTab}
                          />
                        ) : null}
                      </Dialog.Title>
                      <div ref={setActionsSlot} {...stylex.props(styles.headerActions)} />
                    </div>
                    <p ref={setLeadSlot} {...stylex.props(styles.headerLead)} />
                  </div>
                </header>
                <SettingsPaneHeaderProvider value={headerSlots}>
                  <div {...stylex.props(styles.paneBody)}>
                    {usesInternalScrolling ? (
                      <div {...stylex.props(styles.fill, styles.paneInset)}>
                        <div {...stylex.props(styles.fill, styles.paneColumn)}>
                          <Suspense fallback={null}>
                            <SettingsTabContent tabId={resolvedActiveTab} />
                          </Suspense>
                        </div>
                      </div>
                    ) : (
                      <ScrollArea {...stylex.props(styles.fill)}>
                        <div {...stylex.props(styles.paneInset)}>
                          <div {...stylex.props(styles.paneColumn)}>
                            <Suspense fallback={null}>
                              <SettingsTabContent tabId={resolvedActiveTab} />
                            </Suspense>
                          </div>
                        </div>
                      </ScrollArea>
                    )}
                  </div>
                </SettingsPaneHeaderProvider>
              </div>
            </FocusScope>
          </Tabs.Panel>
        </div>
      </Tabs.Root>
    </SettingsDataCacheProvider>
  );
}

/**
 * The pane title: a nav page's name, or for a sub-page its parent (which goes
 * back to the parent page) and then its own name.
 */
export function SettingsPaneTitle({
  tab,
  tabs,
  onSelect,
}: {
  tab: SettingsTabConfig;
  tabs: SettingsTabConfig[];
  onSelect: (tabId: SettingsTabId) => void;
}) {
  const { t } = useTranslation();
  const parent = tab.parent ? tabs.find((candidate) => candidate.id === tab.parent) : undefined;
  if (!parent) return <span {...stylex.props(surface.pageTitle)}>{t(tab.labelKey)}</span>;
  return (
    <span {...stylex.props(styles.breadcrumbRow)}>
      <button
        type="button"
        onClick={() => onSelect(parent.id)}
        {...stylex.props(surface.pageTitle, styles.breadcrumbParent)}
      >
        {t(parent.labelKey)}
      </button>
      <ChevronRight aria-hidden="true" {...stylex.props(styles.breadcrumbSep)} />
      <span {...stylex.props(surface.pageTitle, styles.breadcrumbCurrent)}>{t(tab.labelKey)}</span>
    </span>
  );
}

/**
 * The settings nav: the account entry, then the nav groups of
 * `SETTINGS_NAV_SECTIONS`. Sub-pages (`parent`) are not entries; while one is
 * open its parent is the current entry.
 */
export function SettingsModalNav({
  tabs,
  activeTab,
  onSelect,
  user,
  onReportBug,
}: {
  tabs: SettingsTabConfig[];
  activeTab: SettingsTabId;
  onSelect: (tabId: SettingsTabId) => void;
  user: ComponentProps<typeof SettingsAccountEntry>['user'];
  onReportBug?: () => void;
}) {
  const { t } = useTranslation();
  const activeConfig = tabs.find((tab) => tab.id === activeTab);
  const currentNavTab = activeConfig ? getSettingsNavTabId(activeConfig) : activeTab;
  const accountTab = tabs.find((tab) => tab.section === 'account') ?? null;
  const navTabs = tabs.filter((tab) => tab.parent === undefined);
  const [navScroller, setNavScroller] = useState<HTMLElement | null>(null);
  /** Below the rail threshold the nav answers with icons; labels hide in CSS. */
  const [navIsRail, setNavIsRail] = useState(false);
  useLayoutEffect(() => {
    if (!navScroller) return undefined;
    const updateRail = () => {
      const rail = navScroller.parentElement;
      const next = rail ? rail.getBoundingClientRect().width <= 56 : false;
      setNavIsRail((previous) => (previous === next ? previous : next));
    };
    const revealSelected = () => {
      const selected = navScroller.querySelector<HTMLElement>('[aria-current="page"]');
      if (!selected || navScroller.clientHeight === 0) return;
      const railBox = navScroller.getBoundingClientRect();
      const selectedBox = selected.getBoundingClientRect();
      if (selectedBox.top >= railBox.top && selectedBox.bottom <= railBox.bottom) return;
      // Scroll only this column: scrollIntoView can also move the dialog's page.
      navScroller.scrollTo({
        top:
          navScroller.scrollTop +
          selectedBox.top -
          railBox.top -
          (railBox.height - selectedBox.height) / 2,
      });
    };
    const observe = () => {
      updateRail();
      revealSelected();
    };
    if (typeof ResizeObserver === 'undefined') {
      observe();
      return undefined;
    }
    const observer = new ResizeObserver(observe);
    observer.observe(navScroller);
    if (navScroller.parentElement) observer.observe(navScroller.parentElement);
    observe();
    return () => observer.disconnect();
  }, [navScroller, currentNavTab]);

  return (
    <Tooltip.Provider delay={250}>
      <nav ref={setNavScroller} data-settings-nav-viewport="" {...stylex.props(styles.navScroll)}>
        {SETTINGS_NAV_SECTIONS.map((section) => {
          const sectionTabs = navTabs.filter((tab) => tab.section === section.id);
          const showsAccountEntry = section.id === 'personal' && accountTab;
          if (sectionTabs.length === 0 && !showsAccountEntry) return null;
          const heading =
            section.headingKey && section.defaultHeading
              ? t(section.headingKey, section.defaultHeading)
              : null;
          return (
            <section key={section.id} aria-label={heading ?? undefined}>
              {heading ? <h2 {...stylex.props(styles.navGroupHeading)}>{heading}</h2> : null}
              <div {...stylex.props(styles.navGroupRows)}>
                {showsAccountEntry ? (
                  <div
                    data-id="settings:account"
                    data-scope-item="row"
                    data-settings-tab-id="account"
                    onPointerEnter={() => void preloadSettingsPanel('account').catch(() => {})}
                    onFocus={() => void preloadSettingsPanel('account').catch(() => {})}
                  >
                    <SettingsAccountEntry
                      user={user}
                      active={currentNavTab === 'account'}
                      onSelect={() => onSelect('account')}
                    />
                  </div>
                ) : null}
                {sectionTabs.map((tab) => {
                  const Icon = tab.icon;
                  const active = currentNavTab === tab.id;
                  const label = t(tab.labelKey);
                  return (
                    <Tooltip.Root key={tab.id}>
                      <Tooltip.Trigger
                        render={
                          <button
                            type="button"
                            aria-label={label}
                            aria-current={active ? 'page' : undefined}
                            data-id={`settings:${tab.id}`}
                            data-scope-item="row"
                            data-settings-tab-id={tab.id}
                            onPointerEnter={() => void preloadSettingsPanel(tab.id).catch(() => {})}
                            onFocus={() => void preloadSettingsPanel(tab.id).catch(() => {})}
                            {...stylex.props(
                              surface.listRow,
                              styles.navRowRail,
                              active && surface.listRowSelected
                            )}
                            onClick={() => onSelect(tab.id)}
                          >
                            <Icon
                              {...stylex.props(
                                surface.listRowIcon,
                                active && surface.listRowIconSelected
                              )}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                            <span {...stylex.props(surface.listRowLabel, styles.navRowLabelRail)}>
                              {label}
                            </span>
                          </button>
                        }
                      />
                      {navIsRail ? <Tooltip.Content side="right">{label}</Tooltip.Content> : null}
                    </Tooltip.Root>
                  );
                })}
              </div>
            </section>
          );
        })}
      </nav>
      {onReportBug ? (
        <div {...stylex.props(styles.navFooter)}>
          <Tooltip.Root>
            <Tooltip.Trigger
              render={
                <button
                  type="button"
                  aria-label={t('bugReport.title', 'Report a bug')}
                  data-id="settings:report-bug"
                  data-scope-item="row"
                  {...stylex.props(surface.listRow, styles.navRowRail)}
                  onClick={onReportBug}
                >
                  <Bug {...stylex.props(surface.listRowIcon)} strokeWidth={1.75} />
                  <span {...stylex.props(surface.listRowLabel, styles.navRowLabelRail)}>
                    {t('bugReport.title', 'Report a bug')}
                  </span>
                </button>
              }
            />
            {navIsRail ? (
              <Tooltip.Content side="right">{t('bugReport.title', 'Report a bug')}</Tooltip.Content>
            ) : null}
          </Tooltip.Root>
        </div>
      ) : null}
    </Tooltip.Provider>
  );
}

function SettingsTabContent({ tabId }: { tabId: SettingsTabId }) {
  // Mobile routes keep the machine in URL search. The modal uses a shared atom
  // so Account shortcuts can select a machine before switching tabs.
  const [selectedMachineId, setSelectedMachineId] = useAtom(settingsSelectedMachineIdAtom);
  const [machineOwnerFilter, setMachineOwnerFilter] = useAtom(settingsMachineOwnerFilterAtom);
  const encryptionSection = useAtomValue(settingsEncryptionSectionAtom);

  switch (tabId) {
    case 'preferences':
      return <GeneralSettingsComponent />;
    case 'account':
      return <AccountSettingsComponent surface="account" />;
    case 'workspace':
      return <WorkspaceSettings />;
    case 'people':
      return <WorkspaceSettings surface="members" />;
    case 'encryption':
      return <WorkspaceSettings surface="encryption" section={encryptionSection} />;
    case 'billing':
      return <BillingSettingsComponent />;
    case 'ai-usage':
      return <StatsSettingsComponent />;
    case 'projects':
      return <ProjectSettingsComponent />;
    case 'agents':
      return (
        <MachineAgentSettings
          mode="agents"
          selectedMachineId={selectedMachineId}
          onSelectedMachineChange={setSelectedMachineId}
        />
      );
    case 'lody-agent':
      return <Harness />;
    case 'bot':
      return <BotSetting />;
    case 'memory':
      return <MemorySetting />;
    case 'agent-roles':
      return <AgentRolesSetting />;
    case 'prompt-shortcuts':
      return <PromptShortcutsSetting />;
    case 'mcp':
      return <McpSetting />;
    case 'shares':
      return <ShareManagementSetting />;
    case 'data':
      return <WorkspaceDataSetting />;
    case 'machines':
      return (
        <MachineAgentSettings
          mode="machines"
          selectedMachineId={selectedMachineId}
          onSelectedMachineChange={setSelectedMachineId}
          ownerFilterUserId={machineOwnerFilter}
          onOwnerFilterClear={() => setMachineOwnerFilter(null)}
        />
      );
    case 'github':
      return <IntegrationsSettingsComponent />;
    case 'keyboard-shortcuts':
      return <KeyboardShortcutsSetting />;
    case 'plugins':
      return <PluginsSettings />;
    case 'about':
      return <AboutSettingsComponent />;
  }

  const exhaustive: never = tabId;
  return exhaustive;
}
