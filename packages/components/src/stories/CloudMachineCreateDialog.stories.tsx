import type { Meta, StoryObj } from '@storybook/react';
import { userEvent, within } from 'storybook/test';
import type { CloudMachineSummary, CloudMachineWorkspaceAccess } from '@lody/cloud-api';
import { CloudMachineCreateDialog } from '@/components/settings/cloud-machine-create-dialog';

const access: CloudMachineWorkspaceAccess = {
  workspaceId: 'workspace-story',
  supported: true,
  status: 'active',
  maxMachines: 3,
  activeMachineCount: 1,
  defaultShape: 'm-4',
  allowedShapes: ['m-4', 'm-8', 'b-16'],
  region: 'iad',
  activatedAt: 1,
};

const provisionedMachine: CloudMachineSummary = {
  id: 'cm-story',
  workspaceId: 'workspace-story',
  lodyMachineId: 'cloud-machine-story',
  displayName: 'Lody Cloud Machine',
  shape: 'm-4',
  appliedShape: 'm-4',
  lifecycleState: 'ready',
  powerState: 'waking',
  region: 'iad',
  lastWokenAt: null,
  lastError: null,
  createdAt: 1,
  updatedAt: 1,
};

const meta = {
  title: 'Settings/CloudMachineCreateDialog',
  component: CloudMachineCreateDialog,
  args: {
    open: true,
    onOpenChange: () => {},
    access,
    onProvision: async () => provisionedMachine,
    onConfigureAgents: () => {},
    onOpenMachine: () => {},
  },
  parameters: { layout: 'fullscreen' },
  tags: ['autodocs'],
} satisfies Meta<typeof CloudMachineCreateDialog>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Form: Story = {};

export const QuotaFull: Story = {
  args: {
    access: { ...access, activeMachineCount: 3, maxMachines: 3 },
  },
};

export const ProvisionError: Story = {
  args: {
    onProvision: async () => {
      throw new Error('Cloud capacity is temporarily unavailable.');
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Add Lody Machine' }));
    await canvas.findByText('Cloud capacity is temporarily unavailable.');
  },
};

export const Connected: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(await canvas.findByRole('button', { name: 'Add Lody Machine' }));
    await canvas.findByText('Machine connected');
  },
};
