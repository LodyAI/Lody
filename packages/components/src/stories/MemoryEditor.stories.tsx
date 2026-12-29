import type { Meta, StoryObj } from '@storybook/react';
import {
  MEMORY_PROVIDERS,
  type MachineId,
  type MemoryProviderDescriptor,
  type MemoryProviderResponse,
} from '@lody/shared';
import { MemoryProviderDialog } from '@/components/settings/memory-provider-dialog';
import {
  resolveMemoryProviderStage,
  type MemoryProviderController,
} from '@/components/settings/memory-provider-model';
import { memoryProviderStoryState } from './memory-provider-story-state';

const readyNowledge: MemoryProviderResponse = {
  type: 'machine/memory',
  status: 'ready',
  memories: [
    {
      id: 'reviewer',
      name: 'Code reviewer',
      description: 'Architecture decisions and lessons from code reviews.',
    },
    {
      id: 'designer',
      name: 'Product designer',
      description: 'Product language and interaction patterns.',
    },
  ],
};

const readyEverMe: MemoryProviderResponse = {
  type: 'machine/memory',
  status: 'ready',
  memories: [],
  account: 'person@example.com',
  agents: [
    {
      id: 'claude',
      displayName: 'Claude Code',
      integration: 'hook',
      supported: true,
      connectable: true,
      connected: true,
    },
    {
      id: 'codex',
      displayName: 'Codex',
      integration: 'hook',
      supported: true,
      connectable: true,
      connected: false,
    },
  ],
};

const notInstalledPowerContext: MemoryProviderResponse = {
  type: 'machine/memory',
  status: 'not_installed',
  memories: [],
};

function makeController(
  provider: MemoryProviderDescriptor,
  result: MemoryProviderResponse
): MemoryProviderController {
  const stage = resolveMemoryProviderStage({
    provider,
    online: true,
    supported: true,
    accountSupported: true,
    isLocalMachine: true,
    result,
    failures: 0,
    signInPending: false,
  });
  return {
    provider,
    state: memoryProviderStoryState(result),
    stage,
    ready: stage.kind === 'ready',
    agents: result.agents ?? [],
    account: result.account,
    uninstallable: provider.installs && (stage.kind === 'ready' || stage.kind === 'sign_in'),
    justInstalled: false,
    signInPending: false,
    markInstalled: () => {},
    clearInstalled: () => {},
    setSignInPending: () => {},
  };
}

const defaultControllers: MemoryProviderController[] = [
  makeController(MEMORY_PROVIDERS[0], readyNowledge),
  makeController(MEMORY_PROVIDERS[1], readyEverMe),
  makeController(MEMORY_PROVIDERS[2], notInstalledPowerContext),
];

const meta = {
  title: 'Settings/MemoryProviderDialog',
  component: MemoryProviderDialog,
  args: {
    machineId: 'machine' as MachineId,
    controllers: defaultControllers,
    associations: [],
    agentConfigs: [
      { agentType: 'claude', cliType: 'builtin', name: 'Claude Code' },
      { agentType: 'codex', cliType: 'builtin', name: 'Codex' },
      { agentType: 'kimi', cliType: 'builtin', name: 'Kimi Code' },
    ],
    onClose: () => {},
    onRefresh: () => {},
    onSaveRole: () => {},
    save: async () => {},
  },
} satisfies Meta<typeof MemoryProviderDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const RoleProviderCreate: Story = {
  args: { initialProviderId: 'nowledge-mem' },
};

export const GlobalProviderConnect: Story = {
  args: { initialProviderId: 'everme' },
};

export const NotInstalled: Story = {
  args: {
    initialProviderId: 'powercontext',
  },
};

export const EditRoleMemory: Story = {
  args: {
    entry: {
      machineId: 'machine',
      providerId: 'nowledge-mem',
      memoryId: 'reviewer',
      name: 'Code reviewer',
      description: 'Architecture decisions and lessons from code reviews.',
    },
  },
};
