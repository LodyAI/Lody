export type SettingsTabId =
  | 'account'
  | 'preferences'
  | 'keyboard-shortcuts'
  | 'workspace'
  | 'shares'
  | 'people'
  | 'encryption'
  | 'machines'
  | 'agents'
  | 'lody-agent'
  | 'bot'
  | 'memory'
  | 'agent-roles'
  | 'prompt-shortcuts'
  | 'mcp'
  | 'projects'
  | 'github'
  | 'ai-usage'
  | 'billing'
  | 'data'
  | 'plugins'
  | 'feedback'
  | 'about';

export const SETTINGS_DEFAULT_TAB: SettingsTabId = 'preferences';

export const SETTINGS_TAB_PARENTS: Partial<Record<SettingsTabId, SettingsTabId>> = {
  'keyboard-shortcuts': 'preferences',
  shares: 'workspace',
  data: 'workspace',
};
