import { preloadSettings as preloadSettingsCode } from '@/components/settings/settings-code';
import { useCallback } from 'react';
import { useRouter } from '@tanstack/react-router';
import { useAtomValue, useSetAtom } from 'jotai';
import type { MachineId } from '@lody/shared';
import type { AppActionLink } from '@lody/shared/session-link';
import {
  botModeFeatureEnabledAtom,
  currentWorkspaceSlugAtom,
  lodyAgentFeatureEnabledAtom,
  navigateDesktopSettingsAtom,
  settingsActionIntentAtom,
  settingsDialogOpenAtom,
  nextSettingsActionIntent,
  settingsContextAtom,
  type EncryptionSettingsSection,
  type SettingsActionIntent,
} from '@/atoms';
import { SETTINGS_DEFAULT_TAB, type SettingsTabId } from '@/components/settings/settings-tabs';
import { useIsMobile } from './use-mobile';

export type SettingsLinkAction = Extract<AppActionLink, { kind: 'settings' }>;

type OpenSettingsOptions<T extends SettingsTabId = SettingsTabId> = {
  machineId?: MachineId;
  projectKey?: T extends 'projects' | 'github' ? string : never;
  machineOwnerUserId?: T extends 'machines' ? string : never;
  encryptionSection?: T extends 'encryption' ? EncryptionSettingsSection : never;
  action?: Extract<SettingsActionIntent['action'], { tab: T }>;
};

/**
 * Single entry point for opening settings from anywhere in the app.
 *
 * Desktop (non-mobile): settings is a modal overlay — open it by flipping the
 * `settingsDialogOpenAtom` and selecting a tab, without navigating away from the
 * current page (so the chat/workspace stays mounted behind the dialog).
 *
 * Mobile: settings stays a full-page route, so we navigate to the matching route,
 * exactly as before.
 */
export function useOpenSettings() {
  const isMobile = useIsMobile();
  const router = useRouter();
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const botModeEnabled = useAtomValue(botModeFeatureEnabledAtom);
  const setOpen = useSetAtom(settingsDialogOpenAtom);
  const navigateDesktopSettings = useSetAtom(navigateDesktopSettingsAtom);
  const setContext = useSetAtom(settingsContextAtom);
  const setActionIntent = useSetAtom(settingsActionIntentAtom);

  const openSettings = useCallback(
    <T extends SettingsTabId>(tab?: T, options?: OpenSettingsOptions<T>) => {
      if (!workspaceSlug) return;

      const requestedTab = tab ?? SETTINGS_DEFAULT_TAB;
      const resolvedTab: SettingsTabId =
        (requestedTab === 'lody-agent' && !lodyAgentEnabled) ||
        (requestedTab === 'bot' && !botModeEnabled)
          ? 'agents'
          : requestedTab;
      // Every call rewrites all settings context; absent values reset to null.
      // The machine defaults to the action's machine so deep links name one target.
      const action = options?.action;
      const machineId =
        options?.machineId ??
        (action && 'machineId' in action ? (action.machineId as MachineId | undefined) : undefined);
      const context = {
        machineId: machineId ?? null,
        projectKey: options?.projectKey ?? null,
        machineOwnerUserId: options?.machineOwnerUserId ?? null,
        encryptionSection: options?.encryptionSection ?? null,
      };
      if (isMobile) setContext(context);
      if (action) {
        setActionIntent(nextSettingsActionIntent(action));
      } else {
        setActionIntent((current) => (current?.action.kind === 'settings' ? current : null));
      }

      if (!isMobile) {
        // Shortcuts and links open without hover intent: fetch the panel alongside the modal.
        void preloadSettingsCode(resolvedTab).catch(() => {});
        navigateDesktopSettings({ tab: resolvedTab, ...context });
        return;
      }

      // Mobile: navigate to the matching full-page route. Each `to` is a literal so
      // the router can type-check params (mirrors the former route-based tab nav).
      const params = { workspaceName: workspaceSlug };
      switch (resolvedTab) {
        case 'account':
          void router.navigate({ to: '/$workspaceName/settings/account', params });
          return;
        case 'preferences':
          void router.navigate({ to: '/$workspaceName/settings/preferences', params });
          return;
        case 'workspace':
          void router.navigate({ to: '/$workspaceName/settings/workspace', params });
          return;
        case 'people':
          void router.navigate({ to: '/$workspaceName/settings/people', params });
          return;
        case 'encryption':
          void router.navigate({
            to: '/$workspaceName/settings/encryption',
            params,
            search: { section: options?.encryptionSection },
          });
          return;
        case 'ai-usage':
          void router.navigate({ to: '/$workspaceName/settings/ai-usage', params });
          return;
        case 'projects':
          void router.navigate({
            to: '/$workspaceName/settings/projects',
            params,
            search: {
              machine: machineId,
              project: options?.projectKey,
            },
          });
          return;
        case 'machines':
          void router.navigate({
            to: '/$workspaceName/settings/machines',
            params,
            search: { machine: machineId, owner: options?.machineOwnerUserId },
          });
          return;
        case 'agents':
          void router.navigate({
            to: '/$workspaceName/settings/agents',
            params,
            search: { machine: machineId },
          });
          return;
        case 'agent-roles':
          void router.navigate({ to: '/$workspaceName/settings/agent-roles', params });
          return;
        case 'lody-agent':
          void router.navigate({
            to: '/$workspaceName/settings/lody-agent',
            params,
            search: { machine: machineId },
          });
          return;
        case 'bot':
          void router.navigate({ to: '/$workspaceName/settings/bot', params });
          return;
        case 'memory':
          void router.navigate({ to: '/$workspaceName/settings/memory', params });
          return;
        case 'mcp':
          void router.navigate({ to: '/$workspaceName/settings/mcp', params });
          return;
        case 'prompt-shortcuts':
          void router.navigate({ to: '/$workspaceName/settings/prompt-shortcuts', params });
          return;
        case 'shares':
          void router.navigate({ to: '/$workspaceName/settings/shares', params });
          return;
        case 'data':
          void router.navigate({ to: '/$workspaceName/settings/data', params });
          return;
        case 'github':
          void router.navigate({ to: '/$workspaceName/settings/github', params });
          return;
        case 'keyboard-shortcuts':
          void router.navigate({ to: '/$workspaceName/settings/keyboard-shortcuts', params });
          return;
        case 'plugins':
          void router.navigate({ to: '/$workspaceName/settings/plugins', params });
          return;
        case 'feedback':
          void router.navigate({ to: '/$workspaceName/settings/feedback', params });
          return;
        case 'about':
          void router.navigate({ to: '/$workspaceName/settings/about', params });
          return;
        case 'billing':
          void router.navigate({ to: '/$workspaceName/settings/billing', params });
          return;
        default:
          void router.navigate({ to: '/$workspaceName/settings', params });
      }
    },
    [
      botModeEnabled,
      isMobile,
      lodyAgentEnabled,
      navigateDesktopSettings,
      router,
      setActionIntent,
      setContext,
      workspaceSlug,
    ]
  );

  const closeSettings = useCallback(() => {
    setOpen(false);
  }, [setOpen]);

  const preloadSettings = useCallback(
    (tab?: SettingsTabId) => {
      if (!workspaceSlug) return;
      void preloadSettingsCode(tab ?? SETTINGS_DEFAULT_TAB, isMobile).catch(() => {});
    },
    [workspaceSlug, isMobile]
  );
  return { openSettings, closeSettings, preloadSettings };
}
