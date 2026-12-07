import type { Meta, StoryObj } from '@storybook/react';
import { useState } from 'react';
import { Provider, createStore } from 'jotai';
import * as stylex from '@stylexjs/stylex';
import {
  CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
  getMachineRoomId,
  serializeMachineFlockKey,
  type MachineId,
  type WorkspaceId,
  type AgentConfigId,
  type ProviderSetupTask,
  type MachineMeta,
} from '@lody/shared';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom, userAtom } from '@/atoms';
import { workspaceContentModeAtom } from '@/atoms/workspace-content-mode';
import { harness } from '@/components/harness/store';
import { SettingsPaneHeaderProvider } from '@/components/settings/settings-page-header';
import { settingsSurface } from '@/components/settings/surface';
import { Harness } from '@/components/harness';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { localProbeResultAtom } from '@/atoms/local-probe';
import { machineFlockRowsByWorkspaceAtom } from '@/atoms/machine-flock';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { SettingsStoryProviders, RoutedStory } from './settings-story-shell';

const authenticationMethods = [
  {
    id: 'sorbet:anthropic:oauth',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    type: 'oauth',
    name: 'Claude subscription',
    isCustom: false,
  },
  ...[
    ['xiaomi', 'Xiaomi MiMo'],
    ['xiaomi-token-plan-cn', 'Xiaomi Token Plan (China)'],
    ['zai', 'Z.AI'],
    ['new-provider', 'New Runtime Provider'],
  ].map(([providerId, providerName]) => ({
    id: `sorbet:${providerId}:api_key`,
    providerId,
    providerName,
    type: 'api_key' as const,
    name: 'API key',
    isCustom: false,
  })),
];

const machineId = 'bootstrap-preview-machine' as MachineId;
const workspaceId = 'bootstrap-preview-workspace' as WorkspaceId;
const styles = stylex.create({ frame: { maxWidth: 880, margin: '32px auto', padding: 24 } });
type Phase =
  | 'no-config'
  | 'awaiting-auth'
  | 'preparing-runtime'
  | 'failed'
  | 'review'
  | 'custom-endpoint';

function HeaderHarness() {
  const [actions, setActions] = useState<HTMLDivElement | null>(null);
  return (
    <>
      {' '}
      <header
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          marginBottom: 24,
        }}
      >
        <h1 {...stylex.props(settingsSurface.pageTitle)}>Lody Agent</h1>
        <div ref={setActions} />
      </header>
      <SettingsPaneHeaderProvider value={{ actions, lead: null, pane: null }}>
        <Harness />
      </SettingsPaneHeaderProvider>
    </>
  );
}

function Preview({ phase }: { phase: Phase }) {
  const [store] = useState(() => {
    harness.reset();
    if (phase === 'review') harness.step(4);
    const store = createStore();
    store.set(currentWorkspaceIdAtom, workspaceId);
    store.set(currentWorkspaceSlugAtom, 'bootstrap-preview');
    store.set(userAtom, {
      id: 'settings-story-user',
      name: 'Preview',
      email: 'preview@example.com',
    });
    store.set(workspaceContentModeAtom, {
      accountId: 'settings-story-user',
      workspaceId,
      workspaceSlug: 'bootstrap-preview',
      descriptor: { workspaceId, contentMode: 'plaintext', contentModeVersion: 1 },
    });
    const machine = {
      id: machineId,
      name: 'Preview Mac',
      ownerUserId: 'settings-story-user',
      os: 'darwin',
      cliVersion: '0.76.0',
      sessions: [],
      raceLimits: {},
      protocolCapabilities: {
        ...CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
        sorbetCredentials: 2,
        sorbetProviders: 3,
      },
      acpCapabilities: {
        'bootstrap-preview-agent': {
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
            {
              id: 'sorbet:openai:oauth',
              type: 'agent',
              name: 'ChatGPT',
              description: 'Use a ChatGPT plan',
            },
          ],
        },
      },
    } as MachineMeta;
    store.set(machineMetaCacheAtom, { [getMachineRoomId(machineId)]: machine });
    store.set(localProbeResultAtom, { ok: true, machineId });
    const setup: ProviderSetupTask = {
      v: 1,
      id: 'bootstrap-preview-agent' as AgentConfigId,
      machineId,
      config: {
        id: 'bootstrap-preview-agent' as AgentConfigId,
        machineId,
        name: 'Lody Agent',
        description: undefined,
        cliType: 'builtin',
        agentType: 'sorbet',
        env: {},
      },
      status:
        phase === 'custom-endpoint'
          ? 'awaiting-auth'
          : phase === 'no-config' || phase === 'review'
            ? 'queued'
            : phase,
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
      ...(phase === 'failed' ? { failureCode: 'verification-failed' as const } : {}),
    };
    const custom = {
      id: 'first-gateway',
      name: 'First Gateway',
      protocol: 'openai-completions',
      baseUrl: 'https://gateway.example.test/v1',
      models: [],
    };
    const customMethod = {
      id: 'gateway-key-method',
      providerId: custom.id,
      providerName: custom.name,
      type: 'api_key' as const,
      name: 'Gateway key',
      isCustom: true,
    };
    // No live transports: persisted synthetic rows drive the real product surface.
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'bootstrap-preview',
      requestLocalSorbetCredentials: async () => ({
        type: 'sorbet/credentials-list',
        credentials: [],
        authenticationMethods: phase === 'custom-endpoint' ? [customMethod] : authenticationMethods,
      }),
      requestLocalSorbetProviders: async (_machineId: string, request: { method: string }) =>
        request.method === 'sorbet/providers-list'
          ? { type: request.method, providers: phase === 'custom-endpoint' ? [custom] : [] }
          : { type: 'sorbet/models-list', models: [] },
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
    if (phase !== 'no-config' && phase !== 'review')
      store.set(machineFlockRowsByWorkspaceAtom, {
        [workspaceId]: {
          [machineId]: {
            [serializeMachineFlockKey(['providerSetup', setup.id])]: {
              key: ['providerSetup', setup.id],
              value: setup,
            },
          },
        },
      });
    return store;
  });
  return (
    <Provider store={store}>
      <SettingsStoryProviders>
        <RoutedStory>
          <div {...stylex.props(styles.frame)}>
            <HeaderHarness />
          </div>
        </RoutedStory>
      </SettingsStoryProviders>
    </Provider>
  );
}
const meta = {
  title: 'Settings/Harness Onboarding',
  component: Preview,
  parameters: { layout: 'fullscreen' },
  args: { phase: 'no-config' },
} satisfies Meta<typeof Preview>;
export default meta;
type Story = StoryObj<typeof meta>;
export const NoConfig: Story = {};
export const AwaitingAuthentication: Story = { args: { phase: 'awaiting-auth' } };
export const PreparingRuntime: Story = { args: { phase: 'preparing-runtime' } };
export const Failed: Story = { args: { phase: 'failed' } };

export const Review: Story = { args: { phase: 'review' } };

export const CustomEndpoint: Story = { args: { phase: 'custom-endpoint' } };
