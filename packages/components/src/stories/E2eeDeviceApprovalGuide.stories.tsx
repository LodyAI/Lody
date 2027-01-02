import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import { E2eeDeviceApprovalGuide } from '@/components/pages/e2ee-device-approval-guide';

const lostAccess = {
  workspaceId: 'synthetic',
  workspaceName: 'Acme',
  accountRole: 'member',
  onRemoved: fn(),
};

/** What a host shows that can approve other devices, but not ask to be let in. */
const meta = {
  title: 'Pages/EncryptedWorkspace/DeviceApprovalGuide',
  component: E2eeDeviceApprovalGuide,
  parameters: { layout: 'fullscreen' },
  args: {
    workspaceName: 'Acme',
    lostAccess,
    onRefresh: fn(),
    onShowDetails: fn(),
    onBack: fn(),
  },
} satisfies Meta<typeof E2eeDeviceApprovalGuide>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Waiting: Story = {};
export const Refreshing: Story = { args: { refreshing: true } };
export const Revoked: Story = { args: { reason: 'revoked' } };
export const BrowserAsksFirst: Story = { args: { asksFirst: true } };
