import { useMemo } from 'react';
import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import { Provider, createStore } from 'jotai';
import { QueryClientProvider } from '@tanstack/react-query';
import { createLocalPlatformProvider, createStaticStore } from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import {
  getMachineRoomId,
  machineFlockKeys,
  serializeMachineFlockKey,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineId,
  type WorkspaceId,
} from '@lody/shared';
import { machineMetaCacheAtom, userAtom } from '@/atoms';
import { localProbeAttemptedAtom, localProbeResultAtom } from '@/atoms/local-probe';
import { machineFlockRowsByWorkspaceAtom } from '@/atoms/machine-flock';
import { runtimeAtom } from '@/atoms/runtime';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms/workspace-context';
import {
  LodyAgentOnboardingScreen,
  OnboardingShellHost,
  type OnboardingAgentSetupMode,
} from '@/components/onboarding';
import { createTestQueryClient } from '@/lib/query-client';

const workspaceId = 'workspace-onboarding-lody-agent' as WorkspaceId;
const machineId = 'machine-onboarding-lody-agent' as MachineId;
const sorbetConfigId = 'cfg-sorbet-story' as AgentConfigId;

const storyPlatform = createLocalPlatformProvider({
  session: createStaticStore({
    status: 'authenticated',
    user: { id: 'user-onboarding-lody-agent', name: 'Wibus' },
  }),
  workspaces: createStaticStore({
    status: 'ready',
    workspaces: [{ id: workspaceId, name: 'Lody', slug: 'lody', role: 'owner' }],
    activeWorkspaceId: workspaceId,
  }),
});

const SAMPLE_AUTH_METHODS = [
  {
    id: 'sorbet:anthropic:oauth',
    providerId: 'anthropic',
    providerName: 'Anthropic',
    type: 'oauth' as const,
    name: 'Signed in',
    isCustom: false,
  },
  {
    id: 'sorbet:openai-codex:oauth',
    providerId: 'openai-codex',
    providerName: 'OpenAI Codex',
    type: 'oauth' as const,
    name: 'Signed in',
    isCustom: false,
  },
  {
    id: 'sorbet:openai:api_key',
    providerId: 'openai',
    providerName: 'OpenAI',
    type: 'api_key' as const,
    name: 'API key',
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

const SAMPLE_MODELS = [
  {
    selector: 'anthropic/claude-sonnet-4-6',
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-6',
    displayName: 'Claude Sonnet 4.6',
  },
  {
    selector: 'anthropic/claude-opus-4-6',
    providerId: 'anthropic',
    modelId: 'claude-opus-4-6',
    displayName: 'Claude Opus 4.6',
  },
];

function LodyAgentOnboardingStory({
  connected = false,
  initialMode = 'lody-agent',
}: {
  connected?: boolean;
  initialMode?: OnboardingAgentSetupMode;
}) {
  const queryClient = useMemo(() => createTestQueryClient(), []);
  const store = useMemo(() => {
    const next = createStore();
    next.set(userAtom, {
      id: 'user-onboarding-lody-agent',
      name: 'Wibus',
      email: 'wibus@example.com',
    });
    next.set(currentWorkspaceIdAtom, workspaceId);
    next.set(currentWorkspaceSlugAtom, 'lody');
    next.set(localProbeAttemptedAtom, true);
    next.set(localProbeResultAtom, { ok: true, machineId });
    next.set(machineMetaCacheAtom, {
      [getMachineRoomId(machineId)]: {
        id: machineId,
        name: 'MacBook Pro',
        os: 'darwin',
        hostType: 'local',
        ownerUserId: 'user-onboarding-lody-agent',
        cliVersion: '0.113.1',
        protocolCapabilities: {
          sorbetCredentials: 2,
          sorbetProviders: 3,
          sorbetHostSettings: 5,
          providerSetup: 1,
        },
      } as never,
    });
    if (connected) {
      const sorbetConfig: AgentConfigMeta = {
        id: sorbetConfigId,
        machineId,
        name: 'Lody Agent',
        description: undefined,
        cliType: 'builtin',
        agentType: 'sorbet',
        env: {},
      };
      const rowKey = machineFlockKeys.agentConfig(sorbetConfigId);
      next.set(machineFlockRowsByWorkspaceAtom, {
        [String(workspaceId)]: {
          [String(machineId)]: {
            [serializeMachineFlockKey(rowKey)]: {
              key: rowKey,
              value: sorbetConfig,
            },
          },
        },
      });
    }
    next.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'lody',
      getMachineAcpBinaryProgress: () => null,
      subscribeMachineAcpBinaryProgress: () => () => undefined,
      requestLocalSorbetCredentials: async () => ({
        type: 'sorbet/credentials-list',
        credentials: connected
          ? [{ providerId: 'anthropic', type: 'oauth', account: 'wibus@example.com' }]
          : [],
        authenticationMethods: SAMPLE_AUTH_METHODS,
      }),
      requestLocalSorbetProviders: async (_machine: MachineId, req: { method: string }) => {
        if (req.method === 'sorbet/models-list') {
          return {
            type: 'sorbet/models-list',
            models: connected ? SAMPLE_MODELS : [],
          };
        }
        return { type: 'sorbet/providers-list', providers: [] };
      },
    } as never);
    return next;
  }, [connected]);

  return (
    <PlatformContext.Provider value={storyPlatform}>
      <QueryClientProvider client={queryClient}>
        <Provider store={store}>
          <div style={{ position: 'relative', height: '100vh', width: '100%' }}>
            <OnboardingShellHost>
              <LodyAgentOnboardingScreen
                initialMode={initialMode}
                onBack={fn()}
                onSkip={fn()}
                onNext={fn()}
              />
            </OnboardingShellHost>
          </div>
        </Provider>
      </QueryClientProvider>
    </PlatformContext.Provider>
  );
}

const meta = {
  title: 'Onboarding/LodyAgentScreen',
  component: LodyAgentOnboardingStory,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof LodyAgentOnboardingStory>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Unconnected: Story = {
  args: { connected: false, initialMode: 'lody-agent' },
};

export const ConnectedWithDefaultModel: Story = {
  args: { connected: true, initialMode: 'lody-agent' },
};

export const OtherCodingAgents: Story = {
  args: { connected: false, initialMode: 'other-agents' },
};
