import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider } from 'jotai';
import { useState } from 'react';
import { developerModeEnabledAtom, rustDaemonBetaEnabledAtom } from '@/atoms/settings';
import { userEvent, within } from 'storybook/test';
import { E2eeRemoteMachinePairing } from '@/components/pages/e2ee-remote-machine-pairing';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import type { RemoteMachineStatusV2 as RemoteMachineStatus } from '@lody/shared/e2ee-remote-pairing';
const session = '11'.repeat(16);
const summary = Array(8).fill('12345678').join(' ');
function runtime(
  protection: 'file' | 'os-keystore',
  location: RemoteMachineStatus['location'],
  status: 'pending' | 'claimed' | 'expired' = 'claimed'
): Pick<
  E2eeWorkspaceRuntime,
  | 'beginRemoteMachinePairing'
  | 'inspectRemoteMachinePairing'
  | 'approveRemoteMachinePairing'
  | 'cancelRemoteMachinePairing'
> {
  let current: RemoteMachineStatus['status'] = status;
  const expiresAt = status === 'expired' ? Date.now() - 1_000 : Date.now() + 10 * 60_000;
  const view = (): RemoteMachineStatus & { summary: string | null } => ({
    pairingSessionId: session,
    expiresAt,
    status: current,
    summary: current === 'pending' || current === 'expired' ? null : summary,
    location,
    material:
      current === 'pending' || current === 'expired'
        ? null
        : {
            ok: true,
            version: 2,
            type: 'prepare',
            machineId: 'synthetic-build-server',
            pairingSessionId: session,
            deviceId: '11'.repeat(32),
            possessionEvidenceHex: '44'.repeat(7200),
            credentialHash: '55'.repeat(32),
            bindingSignature: '66'.repeat(96),
            protection,
          },
  });
  return {
    beginRemoteMachinePairing: async () => ({
      ...view(),
      // As long as a real offer, so the command's height cap shows.
      command: `lody machine pair --offer ${'c3ludGhldGljLWV4YW1wbGUt'.repeat(60)}`,
      payload: 'c3ludGhldGljLWV4YW1wbGUt'.repeat(60),
    }),
    inspectRemoteMachinePairing: async () => view(),
    approveRemoteMachinePairing: async (_workspace, requested, displayed) => {
      if (requested !== session || displayed !== summary) throw new Error('conflict');
      current = 'admitted';
      return { admitted: true, ready: false };
    },
    cancelRemoteMachinePairing: async () => {
      current = 'cancelled';
      return view();
    },
  };
}
const meta = {
  title: 'Components/E2eeRemoteMachinePairing',
  component: E2eeRemoteMachinePairing,
  args: {
    workspaceId: 'synthetic-workspace',
    runtime: runtime('file', { country: 'CN', city: 'Shanghai' }),
  },
} satisfies Meta<typeof E2eeRemoteMachinePairing>;
export default meta;
type Story = StoryObj<typeof meta>;
const connect = async (canvasElement: HTMLElement) => {
  await userEvent.click(within(canvasElement).getByRole('button'));
};
export const WaitingForMachine: Story = {
  args: { runtime: runtime('file', null, 'pending') },
  play: async ({ canvasElement }) => connect(canvasElement),
};
export const CommandExpired: Story = {
  args: { runtime: runtime('file', null, 'expired') },
  play: async ({ canvasElement }) => connect(canvasElement),
};
export const CompareFileProtectedMachine: Story = {
  play: async ({ canvasElement }) => connect(canvasElement),
};
export const UnknownLocation: Story = {
  args: { runtime: runtime('os-keystore', null) },
  play: CompareFileProtectedMachine.play,
};

export const LegacyEncryptedStorage: Story = {
  render: function LegacyStorage(args) {
    const [store] = useState(() => {
      const next = createStore();
      next.set(developerModeEnabledAtom, true);
      next.set(rustDaemonBetaEnabledAtom, true);
      return next;
    });
    return (
      <Provider store={store}>
        <E2eeRemoteMachinePairing {...args} />
      </Provider>
    );
  },
  args: {
    runtime: {
      ...runtime('file', null, 'pending'),
      contentStreamsToken: async () => ({
        token: 'synthetic',
        bucketId: 'lody-e2ee-content',
        gatewayBaseUrl: 'https://example.invalid',
        expiresAt: Date.now() + 60_000,
        expiresIn: 60,
      }),
    },
  },
  play: WaitingForMachine.play,
};
