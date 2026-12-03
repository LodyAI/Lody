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
import { Harness } from '@/components/harness';
import { machineMetaCacheAtom } from '@/atoms/doc-meta';
import { localProbeResultAtom } from '@/atoms/local-probe';
import { machineFlockRowsByWorkspaceAtom } from '@/atoms/machine-flock';
import { runtimeAtom, type WorkspaceRuntime } from '@/atoms/runtime';
import { SettingsStoryProviders, RoutedStory } from './settings-story-shell';

const machineId = 'bootstrap-preview-machine' as MachineId;
const workspaceId = 'bootstrap-preview-workspace' as WorkspaceId;
const styles = stylex.create({ frame: { maxWidth: 880, margin: '32px auto', padding: 24 } });
type Phase = 'no-config' | 'awaiting-auth' | 'preparing-runtime' | 'failed';

function Preview({ phase }: { phase: Phase }) {
  const [store] = useState(() => {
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
      protocolCapabilities: CURRENT_MACHINE_PROTOCOL_CAPABILITIES,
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
      status: phase === 'no-config' ? 'queued' : phase,
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
      ...(phase === 'failed' ? { failureCode: 'verification-failed' as const } : {}),
    };
    // No live transports: persisted synthetic rows drive the real product surface.
    store.set(runtimeAtom, {
      workspaceId,
      workspaceSlug: 'bootstrap-preview',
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
    if (phase !== 'no-config')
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
            <Harness />
          </div>
        </RoutedStory>
      </SettingsStoryProviders>
    </Provider>
  );
}
const meta = {
  title: 'Settings/Harness Bootstrap',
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
