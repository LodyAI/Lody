import type { Meta, StoryObj } from '@storybook/react';
import { fn } from 'storybook/test';
import { E2eeAccountPairingKeyRetry } from '@/components/pages/e2ee-account-pairing-key-retry';

const meta = {
  title: 'Pages/EncryptedWorkspace/AccountPairing',
  component: E2eeAccountPairingKeyRetry,
  parameters: { layout: 'padded' },
  args: { onRetry: fn() },
} satisfies Meta<typeof E2eeAccountPairingKeyRetry>;
export default meta;
type Story = StoryObj<typeof meta>;

export const KeyRetryBanner: Story = {};
