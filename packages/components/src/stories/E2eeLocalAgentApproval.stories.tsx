import type { Meta, StoryObj } from '@storybook/react';
import { userEvent, within } from 'storybook/test';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { E2eeLocalAgentApproval } from '@/components/e2ee-local-agent-approval';
import { E2eeSetupList } from '@/components/e2ee/e2ee-setup-list';

const native: Pick<E2eeWorkspaceRuntime, 'prepareLocalAgent' | 'admitLocalAgent' | 'status'> = {
  status: async () => ({
    workspaceId: 'synthetic-workspace',
    genesisHash: '00'.repeat(32),
    length: 1,
    headHash: '00'.repeat(32),
    stateDigest: '00'.repeat(32),
    position: null,
    epoch: 0,
    rotationRequired: false,
    deviceKind: 'personal',
    hasCurrentKey: true,
    hasDeviceCredential: true,
    continuityPending: false,
  }),
  prepareLocalAgent: async () => ({
    pairingSessionId: 'synthetic-local-pairing',
    protection: 'os-keystore',
    admitted: false,
  }),
  admitLocalAgent: async () => ({ admitted: true, ready: true }),
};
const meta = {
  title: 'Components/E2eeLocalAgentApproval',
  component: E2eeLocalAgentApproval,
  args: {
    workspaceId: 'synthetic-workspace',
    workspaceName: 'Acme',
    enabled: true,
    localAgentRunning: false,
    runtime: native,
    children: (row) => row && <E2eeSetupList testId="story">{row}</E2eeSetupList>,
  },
  parameters: { layout: 'padded' },
} satisfies Meta<typeof E2eeLocalAgentApproval>;
export default meta;
type Story = StoryObj<typeof meta>;
export const OsProtectionConfirmation: Story = {
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByRole('button'));
  },
};
/** The keys of the agents here are damaged: the way out sits in the same line. */
export const LostIdentity: Story = {
  args: {
    runtime: {
      ...native,
      prepareLocalAgent: async () => {
        throw new Error('e2ee_machine_corrupt');
      },
      resetLocalAgent: async () => {},
    },
  },
  play: OsProtectionConfirmation.play,
};
