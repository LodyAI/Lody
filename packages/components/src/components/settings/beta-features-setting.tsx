import { useAtom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { usePlatform } from '@lody/platform/react';
import { Switch } from '@lody/ui/switch';
import {
  betaMcpIntegrationsBetaEnabledAtom,
  botModeBetaEnabledAtom,
  cloudMachinesBetaEnabledAtom,
  developerModeEnabledAtom,
  internalExtensionsBetaEnabledAtom,
  e2eeWorkspaceCreationEnabledAtom,
  inboxBetaEnabledAtom,
  lodyAgentBetaEnabledAtom,
  roostHistoryExperimentEnabledAtom,
  rustDaemonBetaEnabledAtom,
  semanticShortcutsBetaEnabledAtom,
} from '@/atoms/settings';
import { CloudMachinesBetaPanel } from './cloud-machines-beta-panel';
import { CompactLinkRow, CompactRow, CompactSection } from './compact-layout';
import { RustEngineSettingRow } from './rust-engine-setting-row';
import { useOpenSettings } from '@/hooks/use-open-settings';
import { useVisibleSettingsTabs } from './settings-tabs';

/**
 * Unfinished features the user can opt into. The whole section is hidden unless
 * Developer mode is on, so a beta is something you have to go looking for twice:
 * once to reveal Developer mode, once to switch the feature on.
 *
 * Turning Developer mode off hides this section but deliberately does NOT clear
 * the switches — each derived feature gate already requires both, so the features
 * disappear immediately either way, and a user toggling Developer mode for an
 * unrelated diagnostic does not silently lose their opt-ins.
 *
 * The Roost history switch lives here with the same pattern: Developer mode and
 * the switch are required together, while the Experimental features master switch
 * is an independent user-facing surface.
 */
export function BetaFeaturesSection() {
  const { t } = useTranslation();
  const platform = usePlatform();
  const cloudAccountAvailable = platform.capabilities.has('cloudAccount');
  const e2eeWorkspacesAvailable = cloudAccountAvailable && Boolean(platform.e2eeWorkspaces);
  const { openSettings } = useOpenSettings();
  const visibleTabs = useVisibleSettingsTabs();
  const [internalExtensions, setInternalExtensions] = useAtom(internalExtensionsBetaEnabledAtom);
  const developerModeEnabled = useAtomValue(developerModeEnabledAtom);
  const [lodyAgentEnabled, setLodyAgentEnabled] = useAtom(lodyAgentBetaEnabledAtom);
  const [botModeEnabled, setBotModeEnabled] = useAtom(botModeBetaEnabledAtom);
  const [inboxBetaEnabled, setInboxBetaEnabled] = useAtom(inboxBetaEnabledAtom);
  const [e2eeCreationEnabled, setE2eeCreationEnabled] = useAtom(e2eeWorkspaceCreationEnabledAtom);

  const [semanticShortcutsEnabled, setSemanticShortcutsEnabled] = useAtom(
    semanticShortcutsBetaEnabledAtom
  );
  const [roostHistoryEnabled, setRoostHistoryEnabled] = useAtom(roostHistoryExperimentEnabledAtom);
  const [cloudMachinesBetaEnabled, setCloudMachinesBetaEnabled] = useAtom(
    cloudMachinesBetaEnabledAtom
  );
  const [rustDaemonEnabled, setRustDaemonEnabled] = useAtom(rustDaemonBetaEnabledAtom);
  const [betaMcpIntegrationsEnabled, setBetaMcpIntegrationsEnabled] = useAtom(
    betaMcpIntegrationsBetaEnabledAtom
  );

  if (!developerModeEnabled) return null;

  return (
    <CompactSection title={t('settings.beta.title', 'Beta features')}>
      <div>
        <CompactRow label={t('settings.beta.internalExtensions', 'Internal extensions')}>
          <Switch
            checked={internalExtensions}
            onCheckedChange={setInternalExtensions}
            aria-label={t('settings.beta.internalExtensions', 'Internal extensions')}
          />
        </CompactRow>
        {internalExtensions && visibleTabs.some((tab) => tab.id === 'plugins') ? (
          <CompactLinkRow
            to="open"
            label={t('settings.beta.openPlugins', 'Open Plugins')}
            onClick={() => openSettings('plugins')}
          />
        ) : null}
      </div>
      <div>
        <CompactRow label={t('settings.beta.lodyAgent', 'Lody Agent')}>
          <Switch
            checked={lodyAgentEnabled}
            onCheckedChange={setLodyAgentEnabled}
            aria-label={t('settings.beta.lodyAgent', 'Lody Agent')}
          />
        </CompactRow>
        {lodyAgentEnabled && visibleTabs.some((tab) => tab.id === 'lody-agent') ? (
          <CompactLinkRow
            to="open"
            label={t('settings.beta.openLodyAgent', 'Open Lody Agent')}
            onClick={() => openSettings('lody-agent')}
          />
        ) : null}
      </div>
      <div>
        <CompactRow
          label={t('settings.beta.bot', 'Bot')}
          info={t(
            'settings.beta.botHelper',
            'Standalone personal assistant, Bot Memory, and floating Inbox across all your machines and projects.'
          )}
        >
          <Switch
            checked={botModeEnabled}
            onCheckedChange={setBotModeEnabled}
            aria-label={t('settings.beta.bot', 'Bot')}
          />
        </CompactRow>
      </div>
      {e2eeWorkspacesAvailable ? (
        <CompactRow
          label={t('settings.beta.e2eeWorkspace', 'Encrypted workspace creation')}
          info={t(
            'settings.beta.e2eeWorkspaceHelper',
            'Create a workspace with a device identity and signed permission history. Existing workspaces are unchanged.'
          )}
        >
          <Switch
            checked={e2eeCreationEnabled}
            onCheckedChange={setE2eeCreationEnabled}
            aria-label={t('settings.beta.e2eeWorkspace', 'Encrypted workspace creation')}
          />
        </CompactRow>
      ) : null}
      <CompactRow
        label={t('settings.beta.inbox', 'Inbox')}
        info={t(
          'settings.beta.inboxHelper',
          'Show the unfinished mobile Inbox tab. In development — expect rough edges.'
        )}
      >
        <Switch
          checked={inboxBetaEnabled}
          onCheckedChange={setInboxBetaEnabled}
          aria-label={t('settings.beta.inbox', 'Inbox')}
        />
      </CompactRow>

      <CompactRow
        label={t('settings.beta.semanticShortcuts', 'Pointer-aware close shortcut')}
        info={t(
          'settings.beta.semanticShortcutsHelper',
          'On desktop, close the tab where you last opened content, clicked, typed, or scrolled. Moving the pointer keeps that target; hover selects a region only before an explicit interaction.'
        )}
      >
        <Switch
          checked={semanticShortcutsEnabled}
          onCheckedChange={setSemanticShortcutsEnabled}
          aria-label={t('settings.beta.semanticShortcuts', 'Pointer-aware close shortcut')}
        />
      </CompactRow>

      <CompactRow
        label={t('settings.experimental.roostHistory', 'Roost history')}
        info={t(
          'settings.experimental.roostHistoryHelper',
          'Use Roost for new conversations. Encrypted workspaces require a machine with encrypted Roost support.'
        )}
      >
        <Switch
          checked={roostHistoryEnabled}
          onCheckedChange={setRoostHistoryEnabled}
          aria-label={t('settings.experimental.roostHistory', 'Roost history')}
        />
      </CompactRow>

      <CompactRow
        label={t(
          'settings.beta.rustDaemon',
          'Install the Rust version of Lody on new machines (experimental)'
        )}
        info={t(
          'settings.beta.rustDaemonHelper',
          'Install commands you copy for macOS and Linux machines install the experimental Rust version from the nightly channel. This does not change this computer, and Windows commands stay the same.'
        )}
      >
        <Switch
          checked={rustDaemonEnabled}
          onCheckedChange={setRustDaemonEnabled}
          aria-label={t(
            'settings.beta.rustDaemon',
            'Install the Rust version of Lody on new machines (experimental)'
          )}
        />
      </CompactRow>

      <CompactRow
        label={t('settings.beta.mcpIntegrations', 'Beta MCP integrations')}
        info={t(
          'settings.beta.mcpIntegrationsHelper',
          'Show official MCP integrations that are still in preview or pending provider review.'
        )}
      >
        <Switch
          checked={betaMcpIntegrationsEnabled}
          onCheckedChange={setBetaMcpIntegrationsEnabled}
          aria-label={t('settings.beta.mcpIntegrations', 'Beta MCP integrations')}
        />
      </CompactRow>

      <RustEngineSettingRow />

      {cloudAccountAvailable ? (
        <div>
          <CompactRow
            label={t('settings.beta.cloudMachines', 'Lody Cloud Machines (Experimental)')}
            info={t(
              'settings.beta.cloudMachinesHelper',
              'Provision and manage cloud sandboxes for this workspace.'
            )}
          >
            <Switch
              checked={cloudMachinesBetaEnabled}
              onCheckedChange={setCloudMachinesBetaEnabled}
              aria-label={t('settings.beta.cloudMachines', 'Lody Cloud Machines (Experimental)')}
            />
          </CompactRow>
          {cloudMachinesBetaEnabled ? <CloudMachinesBetaPanel /> : null}
        </div>
      ) : null}
    </CompactSection>
  );
}
