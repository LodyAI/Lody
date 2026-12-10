import { useAtomValue } from 'jotai';
import {
  internalExtensionsFeatureEnabledAtom,
  lodyAgentFeatureEnabledAtom,
} from '@/atoms/settings';
import { useWorkspaceFeature } from '@/hooks/use-workspace-feature';
import { useAppCapabilityCheck } from '@/lib/app-platform';
import { getIpcServices } from '@/lib/electron-ipc-client';
import { SETTINGS_TAB_CONFIGS, type SettingsTabConfig } from './settings-tabs';

export function useVisibleSettingsTabs(): SettingsTabConfig[] {
  const internalExtensions = useAtomValue(internalExtensionsFeatureEnabledAtom);
  const hasCapability = useAppCapabilityCheck();
  const lodyAgentEnabled = useAtomValue(lodyAgentFeatureEnabledAtom);
  const shortcutsAllowed = useWorkspaceFeature('shortcuts');
  const sharingAllowed = useWorkspaceFeature('sharing');
  return SETTINGS_TAB_CONFIGS.filter(
    (tab) =>
      (tab.id !== 'plugins' || internalExtensions) &&
      (tab.capability === undefined || hasCapability(tab.capability)) &&
      (!tab.lodyAgent || lodyAgentEnabled) &&
      (!tab.workspaceBundleHost || Boolean(getIpcServices()?.workspaceBundle)) &&
      (tab.id !== 'prompt-shortcuts' || shortcutsAllowed) &&
      (tab.id !== 'shares' || sharingAllowed)
  );
}
