import { readGitHubInstallError } from '@/lib/github-installation-recovery';
import { useCallback, useEffect, useMemo } from 'react';
import { Outlet, createFileRoute, useLocation, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { useAtomValue, useSetAtom } from 'jotai';
import {
  botModeFeatureEnabledAtom,
  lodyAgentFeatureEnabledAtom,
  settingsPluginTargetAtom,
  settingsActiveTabAtom,
  settingsDialogOpenAtom,
  settingsContextAtom,
  parseEncryptionSettingsSection,
} from '@/atoms';
import type { MachineId } from '@lody/shared';
import { AppThemeShell } from '@/components/app-theme-shell';
import { isNativeAppShell } from '@/lib/native-platform';
import {
  getSettingsBackDestination,
  resolveSettingsCloseTo,
  isSettingsPath,
} from '@/lib/settings-navigation';
import { useIsMobile } from '@/hooks/use-mobile';
import { SettingsDataCacheProvider } from '@/components/settings/settings-data-cache';
import {
  getActiveSettingsTabId,
  SETTINGS_DEFAULT_TAB,
  SETTINGS_TAB_CONFIGS,
} from '@/components/settings/settings-tabs';
import { MobileSettingsLayout } from '@/components/mobile/mobile-settings-layout';
import type { MobileWorkspaceTab } from '@/components/mobile/mobile-workspace-tabbar';

type SettingsSearch = {
  page?: string;
  from?: string;
  github_install_error?: string;
};

export const Route = createFileRoute('/$workspaceName/_auth/settings')({
  component: SettingsLayoutComponent,
  validateSearch: (search: Record<string, unknown>): SettingsSearch => ({
    page: typeof search.page === 'string' ? search.page : undefined,
    from: typeof search.from === 'string' ? search.from : undefined,
    github_install_error:
      typeof search.github_install_error === 'string' ? search.github_install_error : undefined,
  }),
});

function isSettingsListPath(pathname: string, workspaceName: string): boolean {
  return pathname === `/${workspaceName}/settings` || pathname === `/${workspaceName}/settings/`;
}

export function SettingsLayoutComponent() {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const isNativeApp = isNativeAppShell();
  const { workspaceName } = Route.useParams();

  const settingsListPage = isSettingsListPath(location.pathname, workspaceName);
  const activeTabId = getActiveSettingsTabId(location.pathname);
  const activeTab = useMemo(
    () => SETTINGS_TAB_CONFIGS.find((tab) => tab.id === activeTabId) ?? null,
    [activeTabId]
  );

  // The mobile Machines detail view (URL has ?machine=<id>) swaps the settings
  // header for a back-only bar that returns to the machine list. Agents uses
  // the same query parameter as an inline selector and remains a single page.
  const locationSearch = location.search as Record<string, unknown>;
  const hasAgentConfigMachineParam =
    typeof locationSearch.machine === 'string' && locationSearch.machine.length > 0;
  const isMobileMachineDetail =
    isMobile && activeTabId === 'machines' && hasAgentConfigMachineParam;
  const settingsFrom = (location.search as { from?: string }).from;

  const handleBack = useCallback(() => {
    if (isMobileMachineDetail) {
      void navigate({
        to: '/$workspaceName/settings/machines',
        params: { workspaceName },
        search: (prev) => ({ ...prev, machine: undefined }),
        replace: true,
      });
      return;
    }

    const parentPath = activeTab?.parent
      ? SETTINGS_TAB_CONFIGS.find((tab) => tab.id === activeTab.parent)?.path
      : undefined;
    const destination = getSettingsBackDestination({
      isMobile,
      settingsListPage,
      parentPath,
      from: settingsFrom,
    });

    if (destination.kind === 'settings-page') {
      void navigate({
        to: destination.to,
        params: { workspaceName },
        search: (prev) => prev,
        replace: true,
      });
      return;
    }

    if (destination.kind === 'settings-list') {
      void navigate({
        to: '/$workspaceName/settings',
        params: { workspaceName },
        search: (prev) => prev,
        replace: true,
      });
      return;
    }

    if (destination.kind === 'source') {
      void navigate({ to: destination.to });
      return;
    }

    // A direct settings entry has no source to restore.
    void navigate({
      to: '/$workspaceName/chat',
      params: { workspaceName },
    });
  }, [
    activeTab,
    isMobile,
    isMobileMachineDetail,
    navigate,
    settingsFrom,
    settingsListPage,
    workspaceName,
  ]);

  // Close (exit) settings entirely — back to where it was opened from (the `from` search
  // param, preserved across tabs) or the chat landing. Used by ⌘, (toggle) and Esc.
  const handleCloseSettings = useCallback(() => {
    const closeTo = resolveSettingsCloseTo(settingsFrom);
    if (closeTo) {
      void navigate({ to: closeTo });
      return;
    }
    void navigate({ to: '/$workspaceName/chat', params: { workspaceName } });
  }, [navigate, settingsFrom, workspaceName]);

  // Desktop: settings is a modal overlay, not a page. If we land on a settings route
  // anyway (deep link, Electron "About" menu, an old bookmark), open the modal at the
  // URL's tab and redirect the URL back to where settings was opened from (or chat) so
  // the workspace stays visible behind the dialog instead of a blank settings page.
  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const setSettingsModalOpen = useSetAtom(settingsDialogOpenAtom);
  const setPluginTarget = useSetAtom(settingsPluginTargetAtom);
  const setSettingsModalTab = useSetAtom(settingsActiveTabAtom);
  const setSettingsContext = useSetAtom(settingsContextAtom);
  useEffect(() => {
    if (isMobile || !isSettingsPath(location.pathname, workspaceName)) return;
    const plugin = location.pathname.match(/\/settings\/plugins\/([^/]+)\/?$/)?.[1];
    setPluginTarget(
      plugin
        ? {
            pluginId: decodeURIComponent(plugin),
            page: new URLSearchParams(location.searchStr).get('page') ?? undefined,
          }
        : null
    );
    const resolvedTabId =
      (activeTabId === 'lody-agent' && !lodyAgentEnabled) ||
      (activeTabId === 'bot' && !botModeEnabled)
        ? 'agents'
        : (activeTabId ?? SETTINGS_DEFAULT_TAB);
    setSettingsModalTab(resolvedTabId);
    setSettingsContext({
      machineId:
        typeof locationSearch.machine === 'string' ? (locationSearch.machine as MachineId) : null,
      projectKey: typeof locationSearch.project === 'string' ? locationSearch.project : null,
      machineOwnerUserId: typeof locationSearch.owner === 'string' ? locationSearch.owner : null,
      encryptionSection: parseEncryptionSettingsSection(locationSearch.section),
    });
    setSettingsModalOpen(true);
    // OAuth returns through this route before the desktop GitHub settings modal mounts.
    const hash =
      location.hash?.startsWith('github-personal=') ||
      location.hash?.startsWith('github-install-retry=')
        ? location.hash
        : undefined;
    const githubInstallError = readGitHubInstallError(location.searchStr ?? '') ?? undefined;
    const search = (prev: Record<string, unknown>) => {
      const safe = { ...prev };
      delete safe.state;
      delete safe.page;
      delete safe.section;
      delete safe['github-install-retry'];
      delete safe.github_install_retry;
      return { ...safe, github_install_error: githubInstallError };
    };
    const closeTo = resolveSettingsCloseTo(settingsFrom);
    if (closeTo) {
      void navigate({ to: closeTo, replace: true, hash, search });
    } else {
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName },
        replace: true,
        hash,
        search,
      });
    }
  }, [
    isMobile,
    activeTabId,
    lodyAgentEnabled,
    botModeEnabled,
    settingsFrom,
    navigate,
    workspaceName,
    setPluginTarget,
    setSettingsModalOpen,
    setSettingsModalTab,
    setSettingsContext,
    locationSearch.machine,
    locationSearch.project,
    locationSearch.owner,
    locationSearch.section,
    location.hash,
    location.searchStr,
    location.pathname,
  ]);

  // Esc closes the settings page — unless a modal/menu/popover (incl. shortcut recording,
  // which stops the event in the capture phase) owns Esc, or an input handler already
  // consumed it (defaultPrevented). Mobile-only: desktop uses the modal's own Esc and
  // redirects away from this route anyway.
  useEffect(() => {
    if (!isMobile) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (typeof document === 'undefined') return;
      if (
        document.querySelector(
          '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"], [role="listbox"][data-state="open"]'
        )
      ) {
        return;
      }
      handleCloseSettings();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleCloseSettings, isMobile]);

  const mobileTitle = settingsListPage
    ? t('settings.title')
    : activeTab
      ? t(activeTab.labelKey)
      : t('settings.title');

  /* Workspace tabbar (本地 / GitHub / Chat / 设置) navigates back to the
     chat landing for the first three tabs; the 设置 tab is a no-op
     since we're already on settings (could collapse to the settings
     list, but staying-put feels closer to iOS behavior). Only rendered
     at the top-level settings list — sub-settings views like
     `/settings/general` have their own deep navigation and a tabbar at
     the bottom would compete with that. */
  const showWorkspaceTabBar = settingsListPage && !isMobileMachineDetail;
  const handleWorkspaceTabSelect = useCallback(
    (tab: MobileWorkspaceTab) => {
      void navigate({
        to: '/$workspaceName/chat',
        params: { workspaceName },
        search: { context: tab },
      });
    },
    [navigate, workspaceName]
  );

  // Desktop renders nothing here — the effect above opens the modal and redirects away.
  if (!isMobile) {
    return null;
  }

  return (
    <AppThemeShell>
      <SettingsDataCacheProvider>
        <MobileSettingsLayout
          title={mobileTitle}
          isNativeApp={isNativeApp}
          isMachineDetail={isMobileMachineDetail}
          isAgentConfigTab={activeTab?.id === 'agents'}
          onBack={handleBack}
          onWorkspaceTabSelect={showWorkspaceTabBar ? handleWorkspaceTabSelect : undefined}
          workspaceTabLabels={{
            localTab: t('chat.contextSwitch.localProjects', 'Local'),
            githubTab: t('chat.contextSwitch.github', 'GitHub'),
            chatTab: t('chat.contextSwitch.chat', 'Chat'),
          }}
        >
          <Outlet />
        </MobileSettingsLayout>
      </SettingsDataCacheProvider>
    </AppThemeShell>
  );
}
