import type { Meta, StoryObj } from '@storybook/react';
import { userEvent, within } from 'storybook/test';
import { E2eeRemoteMachinePairing } from '@/components/pages/e2ee-remote-machine-pairing';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import type { RemoteMachineStatusV2 as RemoteMachineStatus } from '@lody/shared/e2ee-remote-pairing';
const session = '11'.repeat(16);
const summary = Array(8).fill('12345678').join(' ');
function runtime(
  protection: 'file' | 'os-keystore',
  location: RemoteMachineStatus['location'],
  status: 'pending' | 'claimed' | 'expired' = 'claimed',
  reported: RemoteMachineStatus['reported'] = null,
  createdMinutesAgo = 2
): Pick<
  E2eeWorkspaceRuntime,
  | 'beginRemoteMachinePairing'
  | 'inspectRemoteMachinePairing'
  | 'approveRemoteMachinePairing'
  | 'cancelRemoteMachinePairing'
> {
  let current: RemoteMachineStatus['status'] = status;
  const expiresAt = status === 'expired' ? Date.now() - 1_000 : Date.now() + 10 * 60_000;
  const view = (): RemoteMachineStatus & { summary: string | null; macVerified?: boolean } => ({
    pairingSessionId: session,
    expiresAt,
    status: current,
    summary: current === 'pending' || current === 'expired' ? null : summary,
    macVerified: current === 'claimed',
    location,
    reported: current === 'pending' || current === 'expired' ? null : reported,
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
      createdAt: Date.now() - createdMinutesAgo * 60_000,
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
/** Hostname and OS come from the machine itself and are shown as unverified. */
export const ReportedMachineDetails: Story = {
  args: {
    runtime: runtime(
      'os-keystore',
      { country: 'DE', region: 'Hesse', city: 'Frankfurt' },
      'claimed',
      { hostname: 'build-01', os: 'Ubuntu 24.04.1 LTS' }
    ),
  },
  play: CompareFileProtectedMachine.play,
};
/** A command created long ago: the elapsed time and warning ask whether this machine is yours. */
export const ClaimedLongAfterCreation: Story = {
  args: {
    runtime: runtime(
      'os-keystore',
      { country: 'NL', region: 'North Holland', city: 'Amsterdam' },
      'claimed',
      { hostname: 'unknown-vps', os: 'Debian GNU/Linux 12 (bookworm)' },
      27
    ),
  },
  play: CompareFileProtectedMachine.play,
};
/** A field the machine did not report reads as unknown; the longest allowed name wraps. */
export const ReportedHostnameOnly: Story = {
  args: {
    runtime: runtime('file', { country: 'SG', region: 'Singapore', city: 'Singapore' }, 'claimed', {
      hostname: `ci-runner-${'x'.repeat(54)}`,
      os: null,
    }),
  },
  play: CompareFileProtectedMachine.play,
};
export const UnknownLocation: Story = {
  args: { runtime: runtime('os-keystore', null) },
  play: CompareFileProtectedMachine.play,
};
