import type { SettingsTabId } from './settings-tabs';

function settingsCodeLoader<T>(load: () => Promise<T>) {
  let loading: Promise<T> | undefined;
  let resolved: T | undefined;
  return Object.assign(
    () =>
      (loading ??= load()
        .then((value) => {
          resolved = value;
          return value;
        })
        .catch((error: unknown) => {
          loading = undefined;
          throw error;
        })),
    { peek: () => resolved }
  );
}

export const loadWorkspaceSettings = settingsCodeLoader(() =>
  import('./e2ee/workspace-security').then((module) => ({ default: module.WorkspaceSettings }))
);
export const loadMemorySetting = settingsCodeLoader(() =>
  import('./memory-setting').then((module) => ({ default: module.MemorySetting }))
);
export const loadGeneralSettingsComponent = settingsCodeLoader(() =>
  import('./general-setting').then((module) => ({ default: module.GeneralSettingsComponent }))
);
export const loadAccountSettingsComponent = settingsCodeLoader(() =>
  import('@/components/settings/account-setting').then((module) => ({
    default: module.AccountSettingsComponent,
  }))
);
export const loadBillingSettingsComponent = settingsCodeLoader(() =>
  import('./billing-setting').then((module) => ({ default: module.BillingSettingsComponent }))
);
export const loadStatsSettingsComponent = settingsCodeLoader(() =>
  import('./stats-setting').then((module) => ({ default: module.StatsSettingsComponent }))
);
export const loadProjectSettingsComponent = settingsCodeLoader(() =>
  import('./project-settings').then((module) => ({ default: module.ProjectSettingsComponent }))
);
export const loadMachineAgentSettings = settingsCodeLoader(() =>
  import('./machine-agent-settings').then((module) => ({ default: module.MachineAgentSettings }))
);
export const loadHarness = settingsCodeLoader(() =>
  import('@/components/harness/workspace-harness').then((module) => ({
    default: module.WorkspaceHarness,
  }))
);
export const loadBotSetting = settingsCodeLoader(() =>
  import('./bot-setting').then((module) => ({ default: module.BotSetting }))
);
export const loadIntegrationsSettingsComponent = settingsCodeLoader(() =>
  import('./integrations-setting').then((module) => ({
    default: module.IntegrationsSettingsComponent,
  }))
);
export const loadKeyboardShortcutsSetting = settingsCodeLoader(() =>
  import('./keyboard-shortcuts-setting').then((module) => ({
    default: module.KeyboardShortcutsSetting,
  }))
);
export const loadPluginsSettings = settingsCodeLoader(() =>
  import('./plugin-inspector').then((module) => ({ default: module.PluginsSettings }))
);
export const loadFeedbackSettingsComponent = settingsCodeLoader(() =>
  import('./feedback-setting').then((module) => ({ default: module.FeedbackSettingsComponent }))
);
export const loadAboutSettingsComponent = settingsCodeLoader(() =>
  import('./about-setting').then((module) => ({ default: module.AboutSettingsComponent }))
);
export const loadAgentRolesSetting = settingsCodeLoader(() =>
  import('./agent-roles-setting').then((module) => ({ default: module.AgentRolesSetting }))
);
export const loadPromptShortcutsSetting = settingsCodeLoader(() =>
  import('./prompt-shortcuts-setting').then((module) => ({
    default: module.PromptShortcutsSetting,
  }))
);
export const loadMcpSetting = settingsCodeLoader(() =>
  import('./mcp-setting').then((module) => ({ default: module.McpSetting }))
);
export const loadWorkspaceDataSetting = settingsCodeLoader(() =>
  import('./workspace-data-setting').then((module) => ({
    default: module.WorkspaceDataSetting,
  }))
);
export const loadShareManagementSetting = settingsCodeLoader(() =>
  import('./share-management-setting').then((module) => ({
    default: module.ShareManagementSetting,
  }))
);

const panels = {
  preferences: loadGeneralSettingsComponent,
  account: loadAccountSettingsComponent,
  people: loadWorkspaceSettings,
  encryption: loadWorkspaceSettings,
  workspace: loadWorkspaceSettings,
  billing: loadBillingSettingsComponent,
  'ai-usage': loadStatsSettingsComponent,
  projects: loadProjectSettingsComponent,
  agents: loadMachineAgentSettings,
  machines: loadMachineAgentSettings,
  'lody-agent': loadHarness,
  bot: loadBotSetting,
  memory: loadMemorySetting,
  'agent-roles': loadAgentRolesSetting,
  'prompt-shortcuts': loadPromptShortcutsSetting,
  mcp: loadMcpSetting,
  shares: loadShareManagementSetting,
  github: loadIntegrationsSettingsComponent,
  'keyboard-shortcuts': loadKeyboardShortcutsSetting,
  data: loadWorkspaceDataSetting,
  plugins: loadPluginsSettings,
  feedback: loadFeedbackSettingsComponent,
  about: loadAboutSettingsComponent,
} satisfies Record<SettingsTabId, { (): Promise<unknown>; peek: () => unknown }>;
export const loadSettingsModal = settingsCodeLoader(() =>
  import('./desktop-settings-modal').then((module) => ({ default: module.DesktopSettingsModal }))
);
export function peekSettingsPanel<T extends SettingsTabId>(
  tab: T
): Awaited<ReturnType<(typeof panels)[T]>>['default'] | undefined {
  // TypeScript cannot narrow indexed union return types from a generic key `T`.
  return panels[tab].peek()?.default as
    | Awaited<ReturnType<(typeof panels)[T]>>['default']
    | undefined;
}
/** For idle warm-up: `peekSettingsPanel` only sees imports made through these. */
export const settingsPanelLoaders = Object.values(panels);
export function preloadSettingsPanel(tab: SettingsTabId) {
  return panels[tab]();
}
export async function preloadSettings(tab: SettingsTabId, mobile = false) {
  await Promise.all([...(mobile ? [] : [loadSettingsModal()]), preloadSettingsPanel(tab)]);
}
