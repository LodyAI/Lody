import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import {
  getServerNow,
  type AgentConfigId,
  type MachineId,
  type MachineViewMeta,
  type ProviderSetupTask,
} from '@lody/shared';

import { ProviderSetupRow } from '@/components/settings/provider-setup-row';
const storyLayout = stylex.create({
  frame: {
    width: '560px',
    'max-width': 'calc(100vw - 2rem)',
  },
});

const machineId = 'machine-provider-setup' as MachineId;
const now = getServerNow();
const machine: MachineViewMeta = {
  id: machineId,
  name: 'Workstation',
  cliVersion: '0.76.0',
  os: 'linux',
  sessions: [],
  raceLimits: {},
  protocolCapabilities: { providerSetup: 1 },
};

const baseSetup: ProviderSetupTask = {
  v: 1,
  id: 'provider-setup-codex' as AgentConfigId,
  machineId,
  config: {
    id: 'provider-setup-codex' as AgentConfigId,
    machineId,
    name: 'Codex',
    description: undefined,
    cliType: 'builtin',
    agentType: 'codex',
    env: {},
  },
  status: 'queued',
  attempt: 1,
  createdAt: now,
  updatedAt: now,
};

const meta = {
  title: 'Settings/ProviderSetupRow',
  component: ProviderSetupRow,
  decorators: [
    (Story) => (
      <div {...stylex.props(storyLayout.frame)}>
        <Story />
      </div>
    ),
  ],
  parameters: { layout: 'centered' },
  tags: ['autodocs'],
  args: {
    setup: baseSetup,
    machine,
    onRetry: async () => {},
    onDelete: async () => {},
  },
} satisfies Meta<typeof ProviderSetupRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Queued: Story = {};

export const PreparingRuntime: Story = {
  args: {
    setup: { ...baseSetup, status: 'preparing-runtime' },
  },
};

export const Verifying: Story = {
  args: {
    setup: { ...baseSetup, status: 'verifying' },
  },
};

export const AwaitingAuthentication: Story = {
  args: {
    setup: { ...baseSetup, status: 'awaiting-auth' },
  },
};

export const RuntimeDownloadFailed: Story = {
  args: {
    setup: {
      ...baseSetup,
      status: 'failed',
      failureCode: 'runtime-install-failed',
    },
  },
};

export const VerificationFailed: Story = {
  args: {
    setup: {
      ...baseSetup,
      status: 'failed',
      failureCode: 'verification-failed',
    },
  },
};

export const BubNotInstalled: Story = {
  args: {
    setup: {
      ...baseSetup,
      config: { ...baseSetup.config, agentType: 'bub', name: 'Bub' },
      status: 'failed',
      failureCode: 'runtime-unavailable',
    },
  },
};

export const DimcodeNotInstalled: Story = {
  args: {
    setup: {
      ...baseSetup,
      config: { ...baseSetup.config, agentType: 'dimcode', name: 'Dimcode' },
      status: 'failed',
      failureCode: 'runtime-unavailable',
    },
  },
};

const lodySetup: ProviderSetupTask = {
  ...baseSetup,
  config: { ...baseSetup.config, name: 'Lody Agent', agentType: 'sorbet' },
};
export const LodyAwaitingAuthentication: Story = {
  args: { setup: { ...lodySetup, status: 'awaiting-auth' } },
};
export const LodyPreparingRuntime: Story = {
  args: { setup: { ...lodySetup, status: 'preparing-runtime' } },
};
export const LodyVerifying: Story = { args: { setup: { ...lodySetup, status: 'verifying' } } };
export const LodyFailed: Story = {
  args: { setup: { ...lodySetup, status: 'failed', failureCode: 'verification-failed' } },
};
