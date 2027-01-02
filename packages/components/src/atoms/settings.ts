import { atom } from 'jotai';
import { atomWithStorage } from 'jotai/utils';

import type { CodeCollabAllChangesScope, MachineId, SupportedLanguage } from '@lody/shared';
import type { AppActionLink } from '@lody/shared/session-link';
import type { MobileKeyboardAction } from '@/lib/mobile-keyboard-action';
import { isSymbolFontFamily } from '@/lib/local-fonts';
import {
  SETTINGS_DEFAULT_TAB,
  SETTINGS_TAB_PARENTS,
  type SettingsTabId,
} from '@/components/settings/settings-tab-ids';
import { workspaceSwitchRevisionAtom } from './workspace-context';

/** Automatically load external HTTPS images in GitHub review content on this device. */
export const prRemoteImagesEnabledAtom = atomWithStorage<boolean>(
  'lody-pr-remote-images-enabled',
  false,
  undefined,
  { getOnInit: true }
);

export const PR_LINK_OPEN_DESTINATION_VALUES = ['built-in', 'browser'] as const;
export type PrLinkOpenDestination = (typeof PR_LINK_OPEN_DESTINATION_VALUES)[number];

export function normalizePrLinkOpenDestination(value: unknown): PrLinkOpenDestination {
  return value === 'browser' ? 'browser' : 'built-in';
}

const prLinkOpenDestinationStorageAtom = atomWithStorage<unknown>(
  'lody-pr-link-open-destination',
  'built-in',
  undefined,
  { getOnInit: true }
);

/** Where pull request / merge request links open by default on this device. */
export const prLinkOpenDestinationAtom = atom(
  (get): PrLinkOpenDestination =>
    normalizePrLinkOpenDestination(get(prLinkOpenDestinationStorageAtom)),
  (_get, set, nextValue: PrLinkOpenDestination) => {
    set(prLinkOpenDestinationStorageAtom, normalizePrLinkOpenDestination(nextValue));
  }
);

export const languageAtom = atomWithStorage<SupportedLanguage>('lody-language', 'en');

export const DEFAULT_CONVERSATION_FONT_SIZE = 14;
/**
 * The sizes settings offers, ascending — five named tiers (smaller, small, default,
 * large, larger). Free-form entry is deliberately gone: a number field silently rewrote
 * whatever the user typed (clamped into a range, rounded), which reads as the app
 * fighting the keystrokes. A short scale has one value per visible step.
 */
export const CONVERSATION_FONT_SIZES = [12, 13, 14, 15, 16] as const;
export type ConversationFontSize = number;

const LEGACY_CONVERSATION_FONT_SIZES: Record<string, ConversationFontSize> = {
  small: 12,
  default: DEFAULT_CONVERSATION_FONT_SIZE,
  large: 16,
};

/**
 * Snaps to the nearest offered size (ties go up) so a value persisted by an older build —
 * a preset name, or any number the old input accepted — keeps the closest size the user
 * chose instead of collapsing to the default.
 */
export function normalizeConversationFontSize(value: unknown): ConversationFontSize {
  const migratedValue = typeof value === 'string' ? LEGACY_CONVERSATION_FONT_SIZES[value] : value;
  if (typeof migratedValue !== 'number' || !Number.isFinite(migratedValue)) {
    return DEFAULT_CONVERSATION_FONT_SIZE;
  }
  return CONVERSATION_FONT_SIZES.reduce((closest, size) =>
    Math.abs(size - migratedValue) <= Math.abs(closest - migratedValue) ? size : closest
  );
}

const conversationFontSizeStorageAtom = atomWithStorage<unknown>(
  'lody-conversation-font-size',
  DEFAULT_CONVERSATION_FONT_SIZE
);

export const conversationFontSizeAtom = atom(
  (get) => normalizeConversationFontSize(get(conversationFontSizeStorageAtom)),
  (_get, set, nextValue: ConversationFontSize) => {
    set(conversationFontSizeStorageAtom, normalizeConversationFontSize(nextValue));
  }
);

/**
 * Full-width conversation column (Notion-style): the session conversation's
 * centered column drops its ~48rem cap and spans the pane, keeping only the
 * shared side gutter. Read through `ConversationColumn` — never restyle one
 * column by hand.
 */
export const conversationWideModeAtom = atomWithStorage<boolean>(
  'lody-conversation-wide-mode',
  false
);

export const INTERFACE_FONT_FAMILY_MAX_LENGTH = 100;

export function normalizeInterfaceFontFamily(value: unknown): string {
  return typeof value === 'string' && !isSymbolFontFamily(value)
    ? value.trim().slice(0, INTERFACE_FONT_FAMILY_MAX_LENGTH)
    : '';
}

const interfaceFontFamilyStorageAtom = atomWithStorage<unknown>('lody-interface-font-family', '');

export const interfaceFontFamilyAtom = atom(
  (get) => normalizeInterfaceFontFamily(get(interfaceFontFamilyStorageAtom)),
  (_get, set, nextValue: string) => {
    set(interfaceFontFamilyStorageAtom, normalizeInterfaceFontFamily(nextValue));
  }
);

export const DEFAULT_TERMINAL_FONT_SIZE = 13;
export const TERMINAL_FONT_SIZE_MIN = 9;
export const TERMINAL_FONT_SIZE_MAX = 24;
export const TERMINAL_FONT_FAMILY_MAX_LENGTH = 100;

export function normalizeTerminalFontFamily(value: unknown): string {
  return typeof value === 'string' && !isSymbolFontFamily(value)
    ? value.trim().slice(0, TERMINAL_FONT_FAMILY_MAX_LENGTH)
    : '';
}

export function normalizeTerminalFontSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_TERMINAL_FONT_SIZE;
  }
  return Math.min(TERMINAL_FONT_SIZE_MAX, Math.max(TERMINAL_FONT_SIZE_MIN, Math.round(value)));
}

const terminalFontFamilyStorageAtom = atomWithStorage<unknown>('lody-terminal-font-family', '');

export const terminalFontFamilyAtom = atom(
  (get) => normalizeTerminalFontFamily(get(terminalFontFamilyStorageAtom)),
  (_get, set, nextValue: string) => {
    set(terminalFontFamilyStorageAtom, normalizeTerminalFontFamily(nextValue));
  }
);

const terminalFontSizeStorageAtom = atomWithStorage<unknown>(
  'lody-terminal-font-size',
  DEFAULT_TERMINAL_FONT_SIZE
);

export const terminalFontSizeAtom = atom(
  (get) => normalizeTerminalFontSize(get(terminalFontSizeStorageAtom)),
  (_get, set, nextValue: number) => {
    set(terminalFontSizeStorageAtom, normalizeTerminalFontSize(nextValue));
  }
);

export const DEFAULT_FONT_LIGATURES_ENABLED = true;

export function normalizeFontLigaturesEnabled(value: unknown): boolean {
  return typeof value === 'boolean' ? value : DEFAULT_FONT_LIGATURES_ENABLED;
}

const fontLigaturesEnabledStorageAtom = atomWithStorage<unknown>(
  'lody-font-ligatures-enabled',
  DEFAULT_FONT_LIGATURES_ENABLED
);

export const fontLigaturesEnabledAtom = atom(
  (get) => normalizeFontLigaturesEnabled(get(fontLigaturesEnabledStorageAtom)),
  (_get, set, nextValue: boolean) => {
    set(fontLigaturesEnabledStorageAtom, nextValue);
  }
);

export const DEFAULT_INLINE_MATH_ENABLED = false;

export function normalizeInlineMathEnabled(value: unknown): boolean {
  return typeof value === 'boolean' ? value : DEFAULT_INLINE_MATH_ENABLED;
}

const inlineMathEnabledStorageAtom = atomWithStorage<unknown>(
  'lody-inline-math-enabled',
  DEFAULT_INLINE_MATH_ENABLED
);

export const inlineMathEnabledAtom = atom(
  (get) => normalizeInlineMathEnabled(get(inlineMathEnabledStorageAtom)),
  (_get, set, nextValue: boolean) => {
    set(inlineMathEnabledStorageAtom, nextValue);
  }
);

/**
 * Optional syntax grammars stay out of the default rendering path. The
 * preference is local because it changes only the languages this client loads.
 */
export const DEFAULT_EXTENDED_CODE_LANGUAGES_ENABLED = false;

export function normalizeExtendedCodeLanguagesEnabled(value: unknown): boolean {
  return typeof value === 'boolean' ? value : DEFAULT_EXTENDED_CODE_LANGUAGES_ENABLED;
}

const extendedCodeLanguagesEnabledStorageAtom = atomWithStorage<unknown>(
  'lody-extended-code-languages-enabled',
  DEFAULT_EXTENDED_CODE_LANGUAGES_ENABLED
);

export const extendedCodeLanguagesEnabledAtom = atom(
  (get) => normalizeExtendedCodeLanguagesEnabled(get(extendedCodeLanguagesEnabledStorageAtom)),
  (_get, set, nextValue: boolean) => {
    set(extendedCodeLanguagesEnabledStorageAtom, nextValue);
  }
);

/** The part of Settings > Encryption to show first. */
export type EncryptionSettingsSection = 'devices' | 'recovery' | 'security';
export const parseEncryptionSettingsSection = (
  value: unknown
): EncryptionSettingsSection | undefined =>
  value === 'devices' || value === 'recovery' || value === 'security' ? value : undefined;

type SettingsContext = {
  machineId?: MachineId | null;
  projectKey?: string | null;
  machineOwnerUserId?: string | null;
  encryptionSection?: EncryptionSettingsSection | null;
};

type SettingsLocation = SettingsContext & {
  tab: SettingsTabId;
  plugin?: { pluginId: string; page?: string } | null;
};

type SettingsNavigation = {
  open: boolean;
  location: SettingsLocation;
  past: SettingsLocation[];
  future: SettingsLocation[];
};

const closedSettings: SettingsNavigation = {
  open: false,
  location: { tab: SETTINGS_DEFAULT_TAB },
  past: [],
  future: [],
};

const storedSettingsNavigationAtom = atom<{
  workspaceRevision: number;
  navigation: SettingsNavigation;
} | null>(null);

const settingsNavigationAtom = atom(
  (get) => {
    const stored = get(storedSettingsNavigationAtom);
    const workspaceRevision = get(workspaceSwitchRevisionAtom);
    return stored?.workspaceRevision === workspaceRevision ? stored.navigation : closedSettings;
  },
  (get, set, navigation: SettingsNavigation) =>
    set(storedSettingsNavigationAtom, {
      workspaceRevision: get(workspaceSwitchRevisionAtom),
      navigation,
    })
);

export const settingsDialogOpenAtom = atom(
  (get) => get(settingsNavigationAtom).open,
  (get, set, open: boolean) => {
    const navigation = get(settingsNavigationAtom);
    set(
      settingsNavigationAtom,
      open
        ? { ...navigation, open }
        : { ...closedSettings, location: { ...navigation.location, plugin: null } }
    );
  }
);

export const settingsLocationAtom = atom((get) => get(settingsNavigationAtom).location);
export const settingsActiveTabAtom = atom((get) => get(settingsLocationAtom).tab);
export const settingsPluginTargetAtom = atom((get) => get(settingsLocationAtom).plugin ?? null);
export const settingsSelectedMachineIdAtom = atom(
  (get) => get(settingsLocationAtom).machineId ?? null
);
export const settingsSelectedProjectKeyAtom = atom(
  (get) => get(settingsLocationAtom).projectKey ?? null
);
export const settingsMachineOwnerFilterAtom = atom(
  (get) => get(settingsLocationAtom).machineOwnerUserId ?? null
);
export const settingsEncryptionSectionAtom = atom(
  (get) => get(settingsLocationAtom).encryptionSection ?? null
);

// Route-based settings can seed resource targets without adding desktop history.
export const settingsContextAtom = atom(null, (get, set, context: SettingsContext) => {
  const navigation = get(settingsNavigationAtom);
  set(settingsNavigationAtom, {
    ...navigation,
    location: {
      tab: navigation.location.tab,
      plugin: navigation.location.plugin,
      ...context,
    },
  });
});

export const navigateDesktopSettingsAtom = atom(null, (get, set, next: SettingsLocation) => {
  if (!get(settingsDialogOpenAtom)) {
    const parent = getSettingsParent(next);
    set(settingsNavigationAtom, {
      open: true,
      location: next,
      past: parent ? [parent] : [],
      future: [],
    });
    return;
  }
  set(changeDesktopSettingsLocationAtom, next, 'push');
});

const changeDesktopSettingsLocationAtom = atom(
  null,
  (get, set, next: SettingsLocation, mode: 'push' | 'replace') => {
    const navigation = get(settingsNavigationAtom);
    const current = navigation.location;
    if (
      current.tab === next.tab &&
      (current.machineId ?? null) === (next.machineId ?? null) &&
      (current.projectKey ?? null) === (next.projectKey ?? null) &&
      (current.machineOwnerUserId ?? null) === (next.machineOwnerUserId ?? null) &&
      (current.encryptionSection ?? null) === (next.encryptionSection ?? null) &&
      current.plugin?.pluginId === next.plugin?.pluginId &&
      current.plugin?.page === next.plugin?.page
    ) {
      return;
    }
    set(
      settingsNavigationAtom,
      mode === 'push'
        ? { ...navigation, location: next, past: [...navigation.past, current], future: [] }
        : { ...navigation, location: next }
    );
  }
);

export const updateDesktopSettingsContextAtom = atom(
  null,
  (
    get,
    set,
    origin: SettingsLocation,
    context: SettingsContext,
    mode: 'push' | 'replace' = 'push'
  ) => {
    if (!get(settingsDialogOpenAtom) || get(settingsLocationAtom) !== origin) return;
    set(changeDesktopSettingsLocationAtom, { ...origin, ...context }, mode);
  }
);

function getSettingsParent(location: SettingsLocation): SettingsLocation | undefined {
  if (location.tab === 'machines' && location.machineId) {
    return { ...location, machineId: null };
  }
  if (location.tab === 'plugins' && location.plugin) return { tab: 'plugins' };
  const parent = SETTINGS_TAB_PARENTS[location.tab];
  return parent ? { tab: parent } : undefined;
}

export const moveDesktopSettingsHistoryAtom = atom(
  null,
  (get, set, direction: 'back' | 'forward') => {
    const { open, past, future, location: current } = get(settingsNavigationAtom);
    if (!open) return;
    const goingBack = direction === 'back';
    const destination = (goingBack ? past : future).at(-1);
    if (!destination) return;

    // A restored destination starts a new visit for pending selection callbacks.
    set(settingsNavigationAtom, {
      open,
      location: { ...destination },
      ...(goingBack
        ? { past: past.slice(0, -1), future: [...future, current] }
        : { past: [...past, current], future: future.slice(0, -1) }),
    });
  }
);

export type SettingsActionIntent = {
  id: number;
  // In-app creation shortcuts are not external deep-link targets.
  action:
    | Extract<AppActionLink, { kind: 'settings' }>
    | { kind: 'add-provider'; tab: 'agents' }
    | { kind: 'invite-member'; tab: 'people' };
};

let nextSettingsActionIntentId = 0;

export function nextSettingsActionIntent(
  action: SettingsActionIntent['action']
): SettingsActionIntent {
  nextSettingsActionIntentId += 1;
  return { id: nextSettingsActionIntentId, action };
}

export const settingsActionIntentAtom = atom<SettingsActionIntent | null>(null);

// Notification prompt dismissed state - persisted to localStorage
// When true, the notification permission prompt will not be shown again
export const notificationPromptDismissedAtom = atomWithStorage<boolean>(
  'lody-notification-prompt-dismissed',
  false
);

// Desktop app: whether to send a native notification when an AI turn completes.
export const electronSessionCompletionNotificationsEnabledAtom = atomWithStorage<boolean>(
  'lody-electron-session-completion-notifications-enabled',
  true
);

// Desktop app, per computer: while the app is open (computer awake and unlocked), Hosts
// skip your mobile pushes (published as `desktop-foreground` presence).
export const electronSuppressMobilePushWhenFocusedAtom = atomWithStorage<boolean>(
  'lody-electron-suppress-mobile-push-when-focused',
  true
);

// File viewer (Monaco) line-wrap toggle. Defaults on so a long single line
// (e.g. an unwrapped Markdown paragraph) stays readable without horizontal
// scrolling — especially on mobile. Shared by every SessionMonacoTextViewer
// mount via the viewer reading this atom directly.
export const fileViewerWordWrapAtom = atomWithStorage<boolean>('lody-file-viewer-word-wrap', true);

// Mobile composer keyboard return key behavior.
export const mobileKeyboardActionAtom = atomWithStorage<MobileKeyboardAction>(
  'lody-mobile-keyboard-action',
  'newline'
);

// iOS app: whether to keep the conversation Live Activity / Dynamic Island enabled.
export const iosLiveActivitiesEnabledAtom = atomWithStorage<boolean>(
  'lody-ios-live-activities-enabled',
  true
);

// Sidebar session rows: show only source-code line changes when enabled.
export const sessionSidebarCodeChangesOnlyAtom = atomWithStorage<boolean>(
  'lody-session-sidebar-code-changes-only',
  false
);

export const CUSTOMIZABLE_SIDEBAR_NAV_ITEMS = ['bot', 'today', 'prs', 'schedules'] as const;
export type CustomizableSidebarNavItem = (typeof CUSTOMIZABLE_SIDEBAR_NAV_ITEMS)[number];

const CUSTOMIZABLE_SIDEBAR_NAV_ITEM_SET: ReadonlySet<string> = new Set(
  CUSTOMIZABLE_SIDEBAR_NAV_ITEMS
);

export const SIDEBAR_HIDDEN_NAV_ITEMS_STORAGE_KEY = 'lody-sidebar-hidden-nav-items';

export function normalizeHiddenSidebarNavItems(value: unknown): CustomizableSidebarNavItem[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<CustomizableSidebarNavItem>();
  const result: CustomizableSidebarNavItem[] = [];
  for (const entry of value) {
    if (
      typeof entry === 'string' &&
      CUSTOMIZABLE_SIDEBAR_NAV_ITEM_SET.has(entry) &&
      !seen.has(entry as CustomizableSidebarNavItem)
    ) {
      const typed = entry as CustomizableSidebarNavItem;
      seen.add(typed);
      result.push(typed);
    }
  }
  return result;
}

export function setSidebarNavItemVisibility(
  hiddenItems: readonly CustomizableSidebarNavItem[],
  item: CustomizableSidebarNavItem,
  visible: boolean
): CustomizableSidebarNavItem[] {
  const normalized = normalizeHiddenSidebarNavItems(hiddenItems);
  if (visible) {
    return normalized.filter((entry) => entry !== item);
  }
  return normalized.includes(item) ? normalized : [...normalized, item];
}

const hiddenSidebarNavItemsStorageAtom = atomWithStorage<unknown>(
  SIDEBAR_HIDDEN_NAV_ITEMS_STORAGE_KEY,
  [],
  undefined,
  { getOnInit: true }
);

/** Optional sidebar navigation entries hidden by the user on this device. */
export const hiddenSidebarNavItemsAtom = atom(
  (get): CustomizableSidebarNavItem[] =>
    normalizeHiddenSidebarNavItems(get(hiddenSidebarNavItemsStorageAtom)),
  (_get, set, nextValue: readonly CustomizableSidebarNavItem[]) => {
    set(hiddenSidebarNavItemsStorageAtom, normalizeHiddenSidebarNavItems(nextValue));
  }
);

// All Changes workspace diff: branch cumulative (merge-base -> disk) vs uncommitted
// (HEAD -> disk). Persisted globally; default preserves the existing branch view.
const allChangesDiffScopeStorageAtom = atomWithStorage<string>(
  'lody-all-changes-diff-scope',
  'branch'
);

export const allChangesDiffScopeAtom = atom(
  (get): CodeCollabAllChangesScope =>
    get(allChangesDiffScopeStorageAtom) === 'uncommitted' ? 'uncommitted' : 'branch',
  (_get, set, nextValue: CodeCollabAllChangesScope) => {
    set(allChangesDiffScopeStorageAtom, nextValue);
  }
);

export const QUEUED_MESSAGE_BEHAVIOR_VALUES = ['queue', 'guide'] as const;
export type QueuedMessageBehavior = (typeof QUEUED_MESSAGE_BEHAVIOR_VALUES)[number];

const queuedMessageBehaviorStorageAtom = atomWithStorage<string>(
  'lody-queued-message-behavior',
  'queue'
);

export const queuedMessageBehaviorAtom = atom(
  (get): QueuedMessageBehavior =>
    get(queuedMessageBehaviorStorageAtom) === 'guide' ? 'guide' : 'queue',
  (_get, set, nextValue: QueuedMessageBehavior) => {
    set(queuedMessageBehaviorStorageAtom, nextValue);
  }
);

export const steerForceInterruptAtom = atomWithStorage<boolean>(
  'lody-steer-force-interrupt',
  false
);

/** localStorage keys for developer-only beta gates — keep in sync with the atoms below. */
export const DEVELOPER_MODE_STORAGE_KEY = 'lody-developer-mode-enabled';
export const INBOX_BETA_STORAGE_KEY = 'lody-inbox-beta-enabled';

// getOnInit samples storage when the atom module loads so a cold SPA boot
// already has the right init value.
export const developerModeEnabledAtom = atomWithStorage<boolean>(
  DEVELOPER_MODE_STORAGE_KEY,
  false,
  undefined,
  { getOnInit: true }
);

// Opt-in for the unfinished mobile Inbox. Reachable only from the beta section
// while Developer mode is on.
export const inboxBetaEnabledAtom = atomWithStorage<boolean>(
  INBOX_BETA_STORAGE_KEY,
  false,
  undefined,
  { getOnInit: true }
);

/** The single gate for showing the unfinished mobile Inbox entry. */
export const inboxFeatureEnabledAtom = atom(
  (get) => get(developerModeEnabledAtom) && get(inboxBetaEnabledAtom)
);

/** Enables creation only. Existing encrypted workspaces retain their immutable mode. */
export const e2eeWorkspaceCreationEnabledAtom = atomWithStorage<boolean>(
  'lody-e2ee-workspace-creation-enabled',
  false,
  undefined,
  { getOnInit: true }
);

export const e2eeWorkspaceCreationFeatureEnabledAtom = atom(
  (get) => get(developerModeEnabledAtom) && get(e2eeWorkspaceCreationEnabledAtom)
);

/** Account recovery vault controls, enabled by default. Main independently honors LODY_E2EE_RECOVERY_VAULT=off as a kill switch. */
export const e2eeRecoveryVaultEnabledAtom = atomWithStorage<boolean>(
  'lody-e2ee-recovery-vault-v2-enabled',
  true,
  undefined,
  { getOnInit: true }
);

export const e2eeRecoveryVaultFeatureEnabledAtom = atom((get) => get(e2eeRecoveryVaultEnabledAtom));

export const semanticShortcutsBetaEnabledAtom = atomWithStorage<boolean>(
  'lody-semantic-shortcuts-beta-enabled',
  false,
  undefined,
  { getOnInit: true }
);

export const semanticShortcutsFeatureEnabledAtom = atom(
  (get) => get(developerModeEnabledAtom) && get(semanticShortcutsBetaEnabledAtom)
);

/** localStorage keys for the experimental features gate. */
export const EXPERIMENTAL_FEATURES_STORAGE_KEY = 'lody-experimental-features-enabled';
export const ROOST_HISTORY_EXPERIMENT_STORAGE_KEY = 'lody-roost-history-enabled';

/**
 * Master switch for user-facing experimental features.
 *
 * Deliberately NOT behind Developer mode. That gate is for internal diagnostics
 * and is reached by a hidden gesture, which is the right shape for a debug
 * surface and the wrong one for a feature people are meant to find and try.
 * Experimental features are opt-in, not hidden.
 */
export const experimentalFeaturesEnabledAtom = atomWithStorage<boolean>(
  EXPERIMENTAL_FEATURES_STORAGE_KEY,
  false,
  undefined,
  { getOnInit: true }
);

/** Opt-in for Roost-backed history on newly created sessions. */
export const roostHistoryExperimentEnabledAtom = atomWithStorage<boolean>(
  ROOST_HISTORY_EXPERIMENT_STORAGE_KEY,
  false,
  undefined,
  { getOnInit: true }
);

/** The single gate for selecting Roost when a new session is accepted. */
export const roostHistoryFeatureEnabledAtom = atom(
  (get) => get(developerModeEnabledAtom) && get(roostHistoryExperimentEnabledAtom)
);

export const lodyAgentBetaEnabledAtom = atomWithStorage<boolean>(
  'lody-agent-beta-enabled',
  false,
  undefined,
  { getOnInit: true }
);

export const lodyAgentFeatureEnabledAtom = atom(
  (get) =>
    get(developerModeEnabledAtom) && (get(lodyAgentBetaEnabledAtom) || get(botModeBetaEnabledAtom))
);

export const BOT_MODE_BETA_STORAGE_KEY = 'lody-bot-mode-beta-enabled';

/**
 * Developer-only opt-in for Bot mode (Bots, connectors, Bot Memory, `@Bot`
 * mentions, and the floating Inbox island). Defaults to off and requires
 * Developer mode + this switch together, matching every other hidden beta.
 */
export const botModeBetaEnabledAtom = atomWithStorage<boolean>(
  BOT_MODE_BETA_STORAGE_KEY,
  false,
  undefined,
  { getOnInit: true }
);

export const botModeFeatureEnabledAtom = atom(
  (get) => get(developerModeEnabledAtom) && get(botModeBetaEnabledAtom)
);

/**
 * The spotlight follows the feature: whoever can use Lody Agent is told about it
 * once. While Lody Agent is a Beta that means its opt-in testers; opening the
 * feature to everyone introduces it to everyone who has not set it up.
 */
export const lodyAgentSpotlightEnabledAtom = atom((get) => get(lodyAgentFeatureEnabledAtom));

export const LODY_AGENT_SPOTLIGHT_SEEN_STORAGE_KEY = 'lody-agent-spotlight-seen-v2';

export const lodyAgentSpotlightSeenAtom = atomWithStorage<boolean>(
  LODY_AGENT_SPOTLIGHT_SEEN_STORAGE_KEY,
  false,
  undefined,
  { getOnInit: true }
);
export const internalExtensionsBetaEnabledAtom = atomWithStorage<boolean>(
  'lody-internal-extensions-beta-enabled',
  false,
  undefined,
  { getOnInit: true }
);

export const internalExtensionsFeatureEnabledAtom = atom(
  (get) => get(developerModeEnabledAtom) && get(internalExtensionsBetaEnabledAtom)
);

export const CLOUD_MACHINES_BETA_STORAGE_KEY = 'lody-cloud-machines-beta-enabled';

export const cloudMachinesBetaEnabledAtom = atomWithStorage<boolean>(
  CLOUD_MACHINES_BETA_STORAGE_KEY,
  false,
  undefined,
  { getOnInit: true }
);

export const cloudMachinesDeveloperGateAtom = atom(
  (get) => get(developerModeEnabledAtom) && get(cloudMachinesBetaEnabledAtom)
);

export const RUST_DAEMON_BETA_STORAGE_KEY = 'lody-rust-daemon-beta-enabled';

/** Install commands for new machines use the experimental Rust daemon while this is on. */
export const rustDaemonBetaEnabledAtom = atomWithStorage<boolean>(
  RUST_DAEMON_BETA_STORAGE_KEY,
  false,
  undefined,
  { getOnInit: true }
);

export const rustDaemonDeveloperGateAtom = atom(
  (get) => get(developerModeEnabledAtom) && get(rustDaemonBetaEnabledAtom)
);

export const BETA_MCP_INTEGRATIONS_STORAGE_KEY = 'lody-beta-mcp-integrations-enabled';

/** Opt-in to show official MCP templates that are still in preview or pending provider review. */
export const betaMcpIntegrationsBetaEnabledAtom = atomWithStorage<boolean>(
  BETA_MCP_INTEGRATIONS_STORAGE_KEY,
  false,
  undefined,
  { getOnInit: true }
);

export const betaMcpIntegrationsFeatureEnabledAtom = atom(
  (get) => get(developerModeEnabledAtom) && get(betaMcpIntegrationsBetaEnabledAtom)
);

export type MachinePairingDialogRequest =
  | boolean
  | {
      defaultTab?: 'cli' | 'desktop' | 'cloud';
    };

export const requestMachinePairingDialogAtom = atom<MachinePairingDialogRequest>(false);
