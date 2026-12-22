import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import { Provider, createStore } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getMachineRoomId,
  type AgentConfigId,
  type MachineId,
  type MachineMeta,
  type WorkspaceId,
} from '@lody/shared';
import { Button } from '@lody/ui/button';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom, userAtom } from '@/atoms';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { localProbeResultAtom } from '@/atoms/local-probe';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { LodyAgentSpotlightDialog } from '@/components/feature-spotlight';
import { Harness } from '@/components/harness';
import { harness } from '@/components/harness/store';
import { SettingsPaneHeaderProvider } from '@/components/settings/settings-page-header';
import { settingsSurface } from '@/components/settings/surface';
import { RoutedStory, SettingsStoryProviders } from './settings-story-shell';

const machineId = 'spotlight-preview-machine' as MachineId;
const workspaceId = 'spotlight-preview-workspace' as WorkspaceId;
const agentConfigId = 'spotlight-preview-agent' as AgentConfigId;

const AUTH_METHODS = [
  {
    id: 'sorbet:anthropic:oauth',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    type: 'oauth' as const,
    name: 'Claude subscription',
    isCustom: false,
  },
  {
    id: 'sorbet:openai:oauth',
    providerId: 'openai',
    providerName: 'OpenAI',
    type: 'oauth' as const,
    name: 'ChatGPT Plus / Pro',
    isCustom: false,
  },
  {
    id: 'sorbet:deepseek:api_key',
    providerId: 'deepseek',
    providerName: 'DeepSeek',
    type: 'api_key' as const,
    name: 'API key',
    isCustom: false,
  },
];

const styles = stylex.create({
  viewport: {
    minHeight: '100vh',
    boxSizing: 'border-box',
    backgroundColor: 'hsl(var(--background))',
    color: 'hsl(var(--foreground))',
  },
  frame: {
    maxWidth: '880px',
    margin: '0 auto',
    padding: '28px 32px 48px',
  },
  header: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '12px',
    marginBottom: '20px',
  },
  headerRight: {
    display: 'flex',
    alignItems: 'center',
    gap: '8px',
  },
});

function SpotlightOnboardingPreview({ defaultOpen = true }: { defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [actions, setActions] = useState<HTMLDivElement | null>(null);

  const [store] = useState(() => {
    harness.reset();
    const jotaiStore = createStore();
    jotaiStore.set(currentWorkspaceIdAtom, workspaceId);
    jotaiStore.set(currentWorkspaceSlugAtom, 'lody');
    jotaiStore.set(userAtom, {
      id: 'settings-story-user',
      name: 'Preview',
      email: 'preview@example.com',
    });
    jotaiStore.set(workspaceContentModeAtom, {
      accountId: 'settings-story-user',
      workspaceId,
      workspaceSlug: 'lody',
      descriptor: { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 },
    });

    const primaryMachine = {
      id: machineId,
      name: 'MyMac',
      ownerUserId: 'settings-story-user',
      os: 'darwin',
      cliVersion: '0.113.1',
      sessions: [],
      raceLimits: {},
      protocolCapabilities: {
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        sorbetCredentials: 2,
        sorbetProviders: 3,
        sorbetHostSettings: 5,
      },
      acpCapabilities: {
        [agentConfigId]: {
          cacheVersion: 12,
          cliType: 'builtin',
          agentType: 'sorbet',
          sourceVersion: 'preview',
          modes: [],
          models: [],
          authMethods: [
            {
              id: 'sorbet:anthropic:oauth',
              type: 'agent',
              name: 'Anthropic',
              description: 'Sign in with a Claude subscription',
            },
          ],
        },
      },
    } as MachineMeta;

    jotaiStore.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: primaryMachine,
    });
    jotaiStore.set(localProbeResultAtom, { ok: true, machineId });

    jotaiStore.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'lody',
      requestLocalSorbetCredentials: async () => ({
        type: 'sorbet/credentials-list',
        credentials: [],
        authenticationMethods: AUTH_METHODS,
      }),
      requestLocalSorbetProviders: async (_targetMachineId: string, request: { method: string }) =>
        request.method === 'sorbet/providers-list'
          ? { type: request.method, providers: [] }
          : { type: 'sorbet/models-list', models: [] },
      requestLocalSorbetHostSettings: async () => ({
        type: 'sorbet/host-settings-get',
        settings: {
          sandboxMode: 'workspace-write',
          network: { mode: 'allowlist', allowLocalBinding: true },
          harnessFeedback: { enabled: false },
          tools: {
            read: { summarize: { enabled: true } },
            search: { backend: 'auto' },
            edit: { mode: 'exact' },
          },
        },
      }),
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => {},
      subscribeMachineAcpAuthenticationProgress: () => () => {},
      sendControl: () => {},
      waitForMachineAcpAuthenticateResponse: () => new Promise(() => {}),
      repo: {
        openFlockDoc: async () => {
          throw new Error('Preview has no machine transport');
        },
      },
    } as unknown as WorkspaceRuntime);

    return jotaiStore;
  });

  return (
    <Provider store={store}>
      <SettingsStoryProviders>
        <RoutedStory>
          <div {...stylex.props(styles.viewport)}>
            <div {...stylex.props(styles.frame)}>
              <header {...stylex.props(styles.header)}>
                <h1 {...stylex.props(settingsSurface.pageTitle)}>Lody Agent</h1>
                <div {...stylex.props(styles.headerRight)}>
                  {!open ? (
                    <Button variant="secondary" size="small" onClick={() => setOpen(true)}>
                      Replay spotlight
                    </Button>
                  ) : null}
                  <div ref={setActions} />
                </div>
              </header>
              <SettingsPaneHeaderProvider value={{ actions, lead: null, pane: null }}>
                <Harness />
              </SettingsPaneHeaderProvider>
            </div>

            <LodyAgentSpotlightDialog
              open={open}
              onOpenChange={setOpen}
              onConfigure={() => setOpen(false)}
            />
          </div>
        </RoutedStory>
      </SettingsStoryProviders>
    </Provider>
  );
}

const meta = {
  title: 'Settings/Lody Agent Spotlight Dialog',
  component: SpotlightOnboardingPreview,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof SpotlightOnboardingPreview>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  globals: { theme: 'system', locale: 'zh_CN' },
};

export const DarkChinese: Story = {
  globals: { theme: 'dark', locale: 'zh_CN' },
};

export const LightChinese: Story = {
  globals: { theme: 'light', locale: 'zh_CN' },
};
