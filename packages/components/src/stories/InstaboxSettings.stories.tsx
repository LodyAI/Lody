import { useEffect, useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider as JotaiProvider } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { developerModeEnabledAtom, internalExtensionsBetaEnabledAtom } from '@/atoms/settings';
import { PluginsSettings } from '@/components/settings/plugin-inspector';
import {
  WorkspaceClientPlugins,
  WorkspaceClientPluginsContext,
  type ClientCatalogInstallation,
} from '@/plugins/client-host-provider';
import { builtinClientCatalog, setBuiltinClientPluginEnabled } from '@/plugins/builtins/catalog';
import { PluginSecretEditorProvider } from '@/plugins/settings-fields';
import { WorkspacePluginReads } from '@/plugins/workspace-client';
import { createWorkspacePluginRegistry } from '@/plugins/workspace-plugin-registry';
import type { InstaboxSandbox } from '@lody/shared/plugins/instabox';

const styles = stylex.create({
  canvas: {
    marginInline: 'auto',
    maxWidth: '48rem',
    padding: '24px',
  },
});

const storyPlatform = createLocalPlatformProvider({
  session: createStaticStore({
    status: 'authenticated',
    user: { id: 'storybook-user', name: 'Storybook user' },
  }),
  workspaces: createStaticStore({
    status: 'ready',
    workspaces: [
      {
        id: 'storybook-ws',
        name: 'Storybook',
        slug: 'storybook',
        role: 'owner',
      },
    ],
    activeWorkspaceId: 'storybook-ws',
  }),
});

type Scenario = 'unconfigured' | 'empty' | 'running' | 'suspended';

function InstaboxSettingsHarness({ scenario }: { scenario: Scenario }) {
  const [state, setState] = useState<{
    owner: WorkspaceClientPlugins;
    store: ReturnType<typeof createStore>;
  } | null>(null);

  useEffect(() => {
    let active = true;
    const workspace = `storybook-instabox-${scenario}`;
    setBuiltinClientPluginEnabled(workspace, 'instabox', true);
    const owner = new WorkspaceClientPlugins(workspace, `sb-${scenario}`);
    const reads = new WorkspacePluginReads(workspace);
    const store = createStore();
    store.set(developerModeEnabledAtom, true);
    store.set(internalExtensionsBetaEnabledAtom, true);

    let sandbox: InstaboxSandbox | null =
      scenario === 'empty' || scenario === 'unconfigured'
        ? null
        : {
            sandboxId: 'm_01j9v7x2k8q3p4r5s6t7u8v9w0',
            name: 'lody-ddd034',
            state: scenario === 'running' ? 'running' : 'suspended',
            ready: scenario === 'running',
            autoSuspendSeconds: 1800,
          };

    const builtins = builtinClientCatalog(workspace, 'm-mac', (entry) =>
      createWorkspacePluginRegistry(entry, reads, owner)
    );
    const instaboxManifest = builtins.find((item) => item.pluginId === 'instabox')!.dev.manifest;

    const machineHalf: ClientCatalogInstallation = {
      workspaceId: workspace,
      sourceKey: 'machine:m-mac',
      machineId: 'm-mac',
      pluginId: 'instabox',
      digest: 'instabox-v0.1.2',
      enabled: true,
      inspection: {
        lifecycle: 'Running',
        phase: 'running',
        registrations: [
          'query: templates',
          'query: status',
          'mutation: provision',
          'mutation: ensureAwake',
          'mutation: adopt',
          'mutation: installDaemon',
          'mutation: sleep',
          'mutation: destroy',
        ],
        diagnostics: [],
        logs: [
          '2026-12-21T09:30:15.343Z [start] Starting generation #1',
          '2026-12-21T09:30:15.343Z [start] Generation #1 running (8 registration(s))',
        ],
        preferences: {
          templateId: 'agent-browser',
          autoSuspendSeconds: 1800,
          deleteAfterHours: 12,
        },
        configured: scenario === 'unconfigured' ? [] : ['apiKey'],
      },
      setSecret: async () => {},
      control: async () => machineHalf.inspection!,
      machinePort: {
        call: async (_method, descriptorId, _target, input) => {
          if (scenario === 'unconfigured') {
            if (descriptorId === 'templates') {
              return { configured: false, templates: [] };
            }
            return { configured: false, sandbox: null };
          }
          if (descriptorId === 'templates') {
            return {
              configured: true,
              configuredTemplateId: 'agent-browser',
              templates: [
                {
                  id: 'agent-browser',
                  version: '2026-12-18.1',
                  description: 'Browser desktop and coding agents',
                  default: true,
                  creatable: true,
                  vcpus: 4,
                  memMib: 8192,
                },
                {
                  id: 'universal',
                  version: '2026-12-15.2',
                  description: 'General Linux development environment',
                  creatable: true,
                  vcpus: 4,
                  memMib: 8192,
                },
                {
                  id: 'android',
                  version: '2026-12-12.1',
                  description: 'Android 14 emulator and adb toolchain',
                  creatable: true,
                  vcpus: 4,
                  memMib: 8192,
                },
                {
                  id: 'minimal',
                  version: '2026-12-10.1',
                  description: 'Minimal Debian base image',
                  creatable: true,
                  vcpus: 2,
                  memMib: 4096,
                },
              ],
            };
          }
          if (descriptorId === 'provision') {
            sandbox = {
              sandboxId: 'm_01j9v7x2k8q3p4r5s6t7u8v9w0',
              name: 'lody-ddd034',
              state: 'running',
              ready: true,
              autoSuspendSeconds: 1800,
            };
            return { configured: true, sandbox };
          }
          if (descriptorId === 'adopt') {
            const payload = input as { sandboxId?: string; name?: string };
            sandbox = {
              sandboxId: payload.sandboxId ?? 'm_01j9v7x2k8q3p4r5s6t7u8v9w0',
              name: payload.name ?? 'lody-ddd034',
              state: 'running',
              ready: true,
              autoSuspendSeconds: 1800,
            };
            return { configured: true, sandbox };
          }
          if (descriptorId === 'sleep') {
            if (sandbox) sandbox = { ...sandbox, state: 'suspended', ready: false };
            return { configured: true, sandbox };
          }
          if (descriptorId === 'ensureAwake') {
            if (sandbox) sandbox = { ...sandbox, state: 'running', ready: true };
            return { sandbox: sandbox!, daemonRestarted: false };
          }
          if (descriptorId === 'installDaemon') {
            return {
              exitCode: 0,
              output:
                'Downloading Lody 0.113.1 for linux-x64...\nInstalled Lody 0.113.1: /data/home/.lody/daemon-managed/service\nDaemon connected to workspace.',
            };
          }
          if (descriptorId === 'destroy') {
            sandbox = null;
            return { configured: true, sandbox: null };
          }
          return { configured: true, sandbox };
        },
      },
      dev: {
        workspaceId: workspace,
        machineId: 'm-mac',
        owner: true,
        manifest: instaboxManifest,
      },
      registry: () => ({}) as never,
    };

    owner.setOnlineMachines(['m-mac']);
    void owner.update([...builtins, machineHalf]).then(() => {
      if (!active) return;
      reads.publish({
        projects: [],
        agentRoles: { items: [], synced: true },
        machines: [
          {
            machine: { workspaceId: workspace, machineId: 'm-mac' } as never,
            name: 'MacBook-Pro',
            presence: 'online',
            agentConfigs: [],
          },
          ...(scenario === 'running'
            ? [
                {
                  machine: { workspaceId: workspace, machineId: 'm-sbx' } as never,
                  name: 'instabox-lody-ddd034',
                  presence: 'online' as const,
                  agentConfigs: [],
                },
              ]
            : []),
        ],
        plugins: [
          {
            pluginId: 'instabox',
            title: 'InstaBox sandboxes',
            version: '0.1.2',
            enabled: true,
            state: 'running',
            clientDigest: 'instabox-v0.1.2',
            machine: { workspaceId: workspace, machineId: 'm-mac' } as never,
          },
        ],
      });
      setState({ owner, store });
    });

    return () => {
      active = false;
      void owner.close();
    };
  }, [scenario]);

  if (!state) return null;

  return (
    <PlatformContext.Provider value={storyPlatform}>
      <JotaiProvider store={state.store}>
        <WorkspaceClientPluginsContext.Provider value={state.owner}>
          <PluginSecretEditorProvider>
            <div {...stylex.props(styles.canvas)}>
              <PluginsSettings />
            </div>
          </PluginSecretEditorProvider>
        </WorkspaceClientPluginsContext.Provider>
      </JotaiProvider>
    </PlatformContext.Provider>
  );
}

const meta = {
  title: 'Settings/InstaboxSettings',
  component: InstaboxSettingsHarness,
  parameters: {
    layout: 'fullscreen',
  },
} satisfies Meta<typeof InstaboxSettingsHarness>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Unconfigured: Story = {
  args: { scenario: 'unconfigured' },
};

export const NoSandbox: Story = {
  args: { scenario: 'empty' },
};

export const RunningSandbox: Story = {
  args: { scenario: 'running' },
};

export const SuspendedSandbox: Story = {
  args: { scenario: 'suspended' },
};
