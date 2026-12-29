import { buildDaemonInstallCommands } from '@/lib/daemon-installation';
import type { Meta, StoryObj } from '@storybook/react';
import { MachinePairingDialog } from '@/components/chat/machine-pairing-dialog';

const requestId = 'pairing-request-story';
const { command, windowsCommand } = buildDaemonInstallCommands({
  auth: 'lody_pair_example',
});

const meta = {
  title: 'Chat/MachinePairingDialog',
  component: MachinePairingDialog,
  args: {
    open: true,
    onOpenChange: () => {},
    requestId,
    status: 'pending',
    command,
    windowsCommand,
    expiresAt: Date.now() + 30 * 60 * 1000,
    creating: false,
    createError: null,
    onRetry: () => {},
    onCancelRequest: async () => {},
    onConfigureAgents: () => {},
  },
  parameters: { layout: 'fullscreen' },
  tags: ['autodocs'],
} satisfies Meta<typeof MachinePairingDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Pending: Story = {};

const cloudAccess = {
  workspaceId: 'workspace-story',
  supported: true,
  status: 'active' as const,
  maxMachines: 1,
  activeMachineCount: 0,
  defaultShape: 'm-4' as const,
  allowedShapes: ['m-4' as const, 'm-8' as const, 'b-16' as const],
  region: 'iad',
  activatedAt: 1,
};

export const PendingWithCloudMachines: Story = {
  args: {
    cloudMachineProvision: {
      access: cloudAccess,
      onProvision: async () => {
        throw new Error('Storybook does not provision machines');
      },
      onOpenMachineSettings: () => {},
    },
  },
};

export const CloudMachineQuotaFull: Story = {
  args: {
    defaultTab: 'cloud',
    cloudMachineProvision: {
      access: { ...cloudAccess, activeMachineCount: 1, readyMachineCount: 1 },
      cloudMachines: [
        {
          id: 'cm-story-ready',
          workspaceId: 'workspace-story',
          lodyMachineId: 'cloud-story-1',
          displayName: 'Lody Cloud Machine',
          shape: 'm-4',
          appliedShape: 'm-4',
          lifecycleState: 'ready',
          powerState: 'awake',
          provisionStage: null,
          provisionStartedAt: null,
          region: 'iad',
          lastWokenAt: 1,
          lastError: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      onProvision: async () => {
        throw new Error('Storybook does not provision machines');
      },
      onOpenMachineSettings: () => {},
    },
  },
};

export const CloudMachineProvisioning: Story = {
  args: {
    defaultTab: 'cloud',
    cloudMachineProvision: {
      access: {
        ...cloudAccess,
        activeMachineCount: 1,
        readyMachineCount: 0,
        provisioningMachineCount: 1,
      },
      cloudMachines: [
        {
          id: 'cm-story-prov',
          workspaceId: 'workspace-story',
          lodyMachineId: 'cloud-story-prov',
          displayName: 'Lody Cloud Machine',
          shape: 'm-8',
          appliedShape: null,
          lifecycleState: 'provisioning',
          powerState: 'waking',
          provisionStage: 'booting_daemon',
          provisionStartedAt: 1,
          region: 'iad',
          lastWokenAt: null,
          lastError: null,
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      onProvision: async () => {
        throw new Error('Storybook does not provision machines');
      },
      onOpenMachineSettings: () => {},
    },
  },
};

export const CloudMachineCreationFailed: Story = {
  args: {
    defaultTab: 'cloud',
    cloudMachineProvision: {
      access: { ...cloudAccess, activeMachineCount: 0 },
      cloudMachines: [
        {
          id: 'cm-story-err',
          workspaceId: 'workspace-story',
          lodyMachineId: 'cloud-story-err',
          displayName: 'Lody Cloud Machine',
          shape: 'm-4',
          appliedShape: null,
          lifecycleState: 'error',
          powerState: 'unknown',
          provisionStage: null,
          provisionStartedAt: null,
          region: 'iad',
          lastWokenAt: null,
          lastError: 'Cloud machine timed out waiting for daemon startup.',
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      onProvision: async () => {
        throw new Error('Storybook does not provision machines');
      },
      onRemove: async () => {},
      onOpenMachineSettings: () => {},
    },
  },
};

export const Claimed: Story = {
  args: { status: 'claimed', command: null },
};

export const Registered: Story = {
  args: { status: 'registered', command: null },
};

export const Connected: Story = {
  args: {
    status: 'registered',
    command: null,
    machineId: 'machine-story',
    machineName: 'zx-macbook',
  },
};

export const Expired: Story = {
  args: { status: 'expired', command: null },
};

export const Creating: Story = {
  args: { requestId: null, status: null, command: null, creating: true, expiresAt: null },
};

export const CreateFailed: Story = {
  args: {
    requestId: null,
    status: null,
    command: null,
    creating: false,
    createError: 'network_error',
    expiresAt: null,
  },
};
