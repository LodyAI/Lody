import type { ComponentType } from 'react';
import type { LucideIcon } from 'lucide-react';
import { LodyAgentIcon } from '../icons/lody-agent-icon';
import type { PlatformCapability } from '@lody/platform';
import { useAtomValue } from 'jotai';
import {
  botModeFeatureEnabledAtom,
  internalExtensionsFeatureEnabledAtom,
  lodyAgentFeatureEnabledAtom,
} from '../../atoms/settings';
import { LodyBotIcon } from '@/components/bot/bot-icon-svg';
import { useAppCapabilityCheck } from '../../lib/app-platform';
import { getIpcServices } from '../../lib/electron-ipc-client';
import { useIsEncryptedWorkspace, useWorkspaceFeature } from '../../hooks/use-workspace-feature';
import {
  Brain,
  Bot,
  Building2,
  ChartNoAxesCombined,
  CreditCard,
  DatabaseBackup,
  FolderOpen,
  GitBranch,
  Info,
  Keyboard,
  MessageSquareText,
  Monitor,
  Plug,
  FileText,
  SlidersHorizontal,
  Share2,
  ShieldCheck,
  UserRound,
  UserRoundCog,
  Users,
} from 'lucide-react';

export type SettingsSectionId =
  | 'account'
  | 'personal'
  | 'workspace'
  | 'agent'
  | 'billing'
  | 'other';

/**
 * Nav groups in order. Groups are by purpose and frequency, not by who owns the
 * setting: the headerless top holds the personal pages, the headerless bottom
 * holds About. A group with no visible entry is not drawn.
 */
export const SETTINGS_NAV_SECTIONS: Array<{
  id: Exclude<SettingsSectionId, 'account'>;
  headingKey: string | null;
  defaultHeading: string | null;
}> = [
  { id: 'personal', headingKey: null, defaultHeading: null },
  { id: 'workspace', headingKey: 'settings.sections.workspace', defaultHeading: 'Workspace' },
  { id: 'agent', headingKey: 'settings.sections.agent', defaultHeading: 'Agent' },
  {
    id: 'billing',
    headingKey: 'settings.sections.usageBilling',
    defaultHeading: 'Usage & billing',
  },
  { id: 'other', headingKey: null, defaultHeading: null },
];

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

export type SettingsPath =
  | '/$workspaceName/settings/account'
  | '/$workspaceName/settings/preferences'
  | '/$workspaceName/settings/keyboard-shortcuts'
  | '/$workspaceName/settings/workspace'
  | '/$workspaceName/settings/shares'
  | '/$workspaceName/settings/people'
  | '/$workspaceName/settings/encryption'
  | '/$workspaceName/settings/machines'
  | '/$workspaceName/settings/agents'
  | '/$workspaceName/settings/lody-agent'
  | '/$workspaceName/settings/bot'
  | '/$workspaceName/settings/memory'
  | '/$workspaceName/settings/agent-roles'
  | '/$workspaceName/settings/prompt-shortcuts'
  | '/$workspaceName/settings/mcp'
  | '/$workspaceName/settings/projects'
  | '/$workspaceName/settings/github'
  | '/$workspaceName/settings/ai-usage'
  | '/$workspaceName/settings/billing'
  | '/$workspaceName/settings/data'
  | '/$workspaceName/settings/plugins'
  | '/$workspaceName/settings/feedback'
  | '/$workspaceName/settings/about';

export type SettingsTabIcon =
  | LucideIcon
  | ComponentType<{ className?: string; size?: number; strokeWidth?: number }>;

export type SettingsTabConfig = {
  id: SettingsTabId;
  section: SettingsSectionId;
  labelKey: string;
  descriptionKey: string;
  icon: SettingsTabIcon;
  /** Cloud capability the whole tab depends on; the tab hides when missing. */
  capability?: PlatformCapability;
  /** Keyboard-centric surfaces are hidden from the mobile settings list. */
  desktopOnly?: boolean;
  /** Shown only while Developer mode and the Lody Agent beta are both on. */
  lodyAgent?: boolean;
  /** Shown only while Bot mode (and its Lody Agent prerequisite) is enabled. */
  botMode?: boolean;
  /** Needs the desktop host's workspace bundle service (file dialogs and the local agent). */
  workspaceBundleHost?: boolean;
  /** Shown only in an end-to-end encrypted workspace. */
  encryptedWorkspace?: boolean;
  /**
   * A sub-page reached from a row on its parent page. It keeps its own route and
   * tab id, is not a nav entry, and the nav highlights the parent while it is open.
   */
  parent?: SettingsTabId;
  path: SettingsPath;
};

export const SETTINGS_DEFAULT_TAB: SettingsTabId = 'preferences';

export const SETTINGS_TAB_CONFIGS: SettingsTabConfig[] = [
  {
    id: 'account',
    section: 'account',
    labelKey: 'settings.tabs.account',
    descriptionKey: 'settings.categories.account.description',
    icon: UserRound,
    capability: 'cloudAccount',
    path: '/$workspaceName/settings/account',
  },
  {
    id: 'preferences',
    section: 'personal',
    labelKey: 'settings.tabs.preferences',
    descriptionKey: 'settings.categories.preferences.description',
    icon: SlidersHorizontal,
    path: '/$workspaceName/settings/preferences',
  },

  {
    id: 'keyboard-shortcuts',
    section: 'personal',
    labelKey: 'settings.subpages.keyboardShortcuts',
    descriptionKey: 'settings.categories.keyboardShortcuts.description',
    icon: Keyboard,
    desktopOnly: true,
    parent: 'preferences',
    path: '/$workspaceName/settings/keyboard-shortcuts',
  },
  {
    id: 'workspace',
    section: 'workspace',
    labelKey: 'settings.tabs.workspaceGeneral',
    descriptionKey: 'settings.categories.workspace.description',
    icon: Building2,
    capability: 'cloudAccount',
    path: '/$workspaceName/settings/workspace',
  },
  {
    id: 'people',
    section: 'workspace',
    labelKey: 'settings.tabs.people',
    descriptionKey: 'settings.categories.people.description',
    icon: Users,
    capability: 'cloudAccount',
    path: '/$workspaceName/settings/people',
  },
  {
    id: 'encryption',
    section: 'workspace',
    labelKey: 'settings.tabs.encryption',
    descriptionKey: 'settings.categories.encryption.description',
    icon: ShieldCheck,
    capability: 'cloudAccount',
    encryptedWorkspace: true,
    path: '/$workspaceName/settings/encryption',
  },
  {
    id: 'shares',
    section: 'workspace',
    labelKey: 'settings.subpages.shares',
    descriptionKey: 'settings.shares.description',
    icon: Share2,
    capability: 'teamSharing',
    parent: 'workspace',
    path: '/$workspaceName/settings/shares',
  },
  {
    id: 'data',
    section: 'workspace',
    labelKey: 'settings.subpages.data',
    descriptionKey: 'settings.categories.workspaceData.description',
    icon: DatabaseBackup,
    desktopOnly: true,
    workspaceBundleHost: true,
    parent: 'workspace',
    path: '/$workspaceName/settings/data',
  },
  {
    id: 'machines',
    section: 'workspace',
    labelKey: 'settings.tabs.machines',
    descriptionKey: 'settings.categories.machines.description',
    icon: Monitor,
    path: '/$workspaceName/settings/machines',
  },
  {
    id: 'projects',
    section: 'workspace',
    labelKey: 'settings.tabs.projects',
    descriptionKey: 'settings.categories.projects.description',
    icon: FolderOpen,
    path: '/$workspaceName/settings/projects',
  },
  {
    id: 'github',
    section: 'workspace',
    labelKey: 'settings.subpages.gitIntegrations',
    descriptionKey: 'settings.categories.gitIntegrations.description',
    icon: GitBranch,
    path: '/$workspaceName/settings/github',
  },
  {
    id: 'agents',
    section: 'agent',
    labelKey: 'settings.tabs.aiProviders',
    descriptionKey: 'settings.categories.agents.description',
    icon: Bot,
    path: '/$workspaceName/settings/agents',
  },
  {
    id: 'lody-agent',
    section: 'agent',
    labelKey: 'settings.tabs.lodyAgent',
    descriptionKey: 'settings.categories.lodyAgent.description',
    icon: LodyAgentIcon as LucideIcon,
    lodyAgent: true,
    path: '/$workspaceName/settings/lody-agent',
  },
  {
    id: 'bot',
    section: 'agent',
    labelKey: 'settings.tabs.bot',
    descriptionKey: 'settings.bot.description',
    icon: LodyBotIcon,
    botMode: true,
    path: '/$workspaceName/settings/bot',
  },
  {
    id: 'mcp',
    section: 'agent',
    labelKey: 'settings.tabs.mcp',
    descriptionKey: 'settings.categories.mcp.description',
    icon: Plug,
    path: '/$workspaceName/settings/mcp',
  },
  {
    id: 'agent-roles',
    section: 'agent',
    labelKey: 'settings.tabs.roles',
    descriptionKey: 'settings.categories.agentRoles.description',
    icon: UserRoundCog,
    path: '/$workspaceName/settings/agent-roles',
  },
  {
    id: 'prompt-shortcuts',
    section: 'agent',
    labelKey: 'settings.tabs.promptShortcuts',
    descriptionKey: 'settings.categories.promptShortcuts.description',
    icon: FileText,
    path: '/$workspaceName/settings/prompt-shortcuts',
  },
  {
    id: 'memory',
    section: 'agent',
    labelKey: 'settings.tabs.memory',
    descriptionKey: 'settings.memory.description',
    icon: Brain,
    path: '/$workspaceName/settings/memory',
  },
  {
    id: 'ai-usage',
    section: 'billing',
    labelKey: 'settings.tabs.aiUsage',
    descriptionKey: 'settings.categories.aiUsage.description',
    icon: ChartNoAxesCombined,
    capability: 'usageAnalytics',
    path: '/$workspaceName/settings/ai-usage',
  },
  {
    id: 'billing',
    section: 'billing',
    labelKey: 'settings.tabs.billing',
    descriptionKey: 'settings.categories.billing.description',
    icon: CreditCard,
    capability: 'billing',
    path: '/$workspaceName/settings/billing',
  },
  {
    id: 'plugins',
    section: 'workspace',
    labelKey: 'settings.tabs.plugins',
    descriptionKey: 'settings.categories.plugins.description',
    icon: Plug,
    path: '/$workspaceName/settings/plugins',
  },
  {
    id: 'feedback',
    section: 'other',
    labelKey: 'settings.tabs.feedback',
    descriptionKey: 'settings.categories.feedback.description',
    icon: MessageSquareText,
    capability: 'bugReport',
    path: '/$workspaceName/settings/feedback',
  },
  {
    id: 'about',
    section: 'other',
    labelKey: 'settings.tabs.about',
    descriptionKey: 'settings.categories.about.description',
    icon: Info,
    path: '/$workspaceName/settings/about',
  },
];

export function useVisibleSettingsTabs(): SettingsTabConfig[] {
  const internalExtensions = useAtomValue(internalExtensionsFeatureEnabledAtom);
  const hasCapability = useAppCapabilityCheck();
  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const shortcutsAllowed = useWorkspaceFeature('shortcuts');
  const sharingAllowed = useWorkspaceFeature('sharing');
  const encrypted = useIsEncryptedWorkspace();
  return SETTINGS_TAB_CONFIGS.filter(
    (tab) =>
      (tab.id !== 'plugins' || internalExtensions) &&
      (tab.capability === undefined || hasCapability(tab.capability)) &&
      (!tab.lodyAgent || lodyAgentEnabled) &&
      (!tab.botMode || botModeEnabled) &&
      (!tab.workspaceBundleHost || Boolean(getIpcServices()?.workspaceBundle)) &&
      (!tab.encryptedWorkspace || encrypted) &&
      (tab.id !== 'data' || !encrypted) &&
      (tab.id !== 'prompt-shortcuts' || shortcutsAllowed) &&
      (tab.id !== 'shares' || sharingAllowed)
  );
}

/** The nav entry that stands for a tab: a sub-page's parent, else the tab itself. */
export function getSettingsNavTabId(tab: SettingsTabConfig): SettingsTabId {
  return tab.parent ?? tab.id;
}

export function getActiveSettingsTabId(pathname: string): SettingsTabId | null {
  const suffixes: Array<[string, SettingsTabId]> = [
    ['/settings/account', 'account'],
    ['/settings/data', 'data'],
    ['/settings/preferences', 'preferences'],
    ['/settings/general', 'preferences'],
    ['/settings/appearance', 'preferences'],
    ['/settings/keyboard-shortcuts', 'keyboard-shortcuts'],
    ['/settings/my-machines', 'machines'],
    ['/settings/workspace', 'workspace'],
    ['/settings/shares', 'shares'],
    ['/settings/people', 'people'],
    ['/settings/encryption', 'encryption'],
    ['/settings/machines', 'machines'],
    ['/settings/devices', 'machines'],
    ['/settings/agents', 'agents'],
    ['/settings/agent-config', 'agents'],
    ['/settings/lody-agent', 'lody-agent'],
    ['/settings/bot', 'bot'],
    ['/settings/memory', 'memory'],
    ['/settings/agent-roles', 'agent-roles'],
    ['/settings/prompt-shortcuts', 'prompt-shortcuts'],
    ['/settings/mcp', 'mcp'],
    ['/settings/projects', 'projects'],
    ['/settings/github', 'github'],
    ['/settings/ai-usage', 'ai-usage'],
    ['/settings/stats', 'ai-usage'],
    ['/settings/billing', 'billing'],
    ['/settings/plugins', 'plugins'],
    ['/settings/feedback', 'feedback'],
    ['/settings/about', 'about'],
  ];
  if (/\/settings\/plugins\/[^/]+\/?$/.test(pathname)) return 'plugins';
  return suffixes.find(([suffix]) => pathname.endsWith(suffix))?.[1] ?? null;
}
