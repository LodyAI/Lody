import type { Meta, StoryObj } from '@storybook/react';
import { useMemo } from 'react';
import { expect, userEvent, within } from 'storybook/test';
import type { E2eeAccountPairingRequestState, E2eeWorkspaceRuntime } from '@lody/platform';
import { E2eeAddPhoneNotice } from '@/components/e2ee-add-phone-notice';
import { E2eeAddPhoneDialog } from '@/components/pages/e2ee-add-phone';
import { E2eeAutomaticPairingInbox } from '@/components/pages/e2ee-automatic-pairing';
import { E2eeScanToJoinDialog } from '@/components/pages/e2ee-scan-to-join';
import { ForceDesktopLayoutProvider } from '@/hooks/use-mobile';
import { offerAddPhonePrompt } from '@/lib/e2ee-add-phone-prompt';

/** Synthetic one-time code; this preview never signs a request under it. */
const CODE = '50M6-HA79-55MT-KTHA-DANE-PAVB-NF38';
const WORKSPACES = [
  { workspaceId: 'design', name: 'Lody Design' },
  { workspaceId: 'platform', name: 'Platform' },
];

type View =
  | 'computer-preparing'
  | 'computer-code'
  | 'computer-request'
  | 'computer-expired'
  | 'computer-asked-by-phone'
  | 'notice'
  | 'phone-scan'
  | 'phone-waiting'
  | 'phone-joined'
  | 'phone-unfinished'
  | 'phone-declined'
  | 'phone-expired';

/** Production dialogs over a synthetic host; nothing is paired or signed. */
function Preview({ view }: { view: View }) {
  const runtime = useMemo(() => {
    const expiresAt = Date.now() + 600_000;
    const request: E2eeAccountPairingRequestState = {
      direction: 'approver-shows',
      pairingString: null,
      expiresAt,
      status:
        view === 'phone-joined'
          ? 'joined'
          : view === 'phone-declined'
            ? 'declined'
            : view === 'phone-expired' || view === 'phone-unfinished'
              ? 'expired'
              : 'waiting',
      workspaces: WORKSPACES.map((workspace, index) => ({
        ...workspace,
        state:
          view === 'phone-joined' || (view === 'phone-unfinished' && index === 0)
            ? ('joined' as const)
            : ('pending' as const),
        ...(view === 'phone-unfinished' ? { approval: 'approved' as const } : {}),
      })),
    };
    return {
      accountPairingCode: async () => {
        if (view === 'computer-preparing') return new Promise(() => {});
        if (view === 'computer-expired')
          throw Object.assign(new Error('e2ee_pairing-expired'), { code: 'pairing-expired' });
        return { pairingString: CODE, expiresAt };
      },
      inspectAccountPairing: async () =>
        view === 'computer-code' || view === 'computer-asked-by-phone'
          ? null
          : {
              requestId: 'synthetic',
              deviceName: 'iPhone 17 · iOS 26.1',
              approximateLocation: null,
              requestedAt: Date.now(),
              expiresAt,
              workspaces: WORKSPACES,
              unavailable: [],
            },
      approveAccountPairing: async (input: { workspaceIds: string[] }) => ({
        workspaces: input.workspaceIds.map((workspaceId) => ({
          workspaceId,
          outcome: 'admitted' as const,
        })),
      }),
      declineAccountPairing: async () => {},
      pendingAutomaticPairing: async () => [
        {
          id: 'synthetic',
          workspaceId: 'design',
          workspaceName: 'Lody Design',
          deviceName: 'iPhone 17 · iOS 26.1',
          expiresAt,
          phase: 'waiting' as const,
        },
      ],
      declineAutomaticPairing: async () => {},
      requestAccountPairing: async () => request,
      accountPairingRequest: async () => null,
      cancelAccountPairing: async () => {},
    } as unknown as E2eeWorkspaceRuntime;
  }, [view]);
  if (view === 'notice') {
    offerAddPhonePrompt(localStorage, 'story', 'story');
    return (
      <ForceDesktopLayoutProvider>
        <E2eeAddPhoneNotice workspaceId="story" accountId="story" runtime={runtime} />
      </ForceDesktopLayoutProvider>
    );
  }
  if (view === 'computer-asked-by-phone')
    return (
      <ForceDesktopLayoutProvider>
        <E2eeAutomaticPairingInbox runtime={runtime}>{null}</E2eeAutomaticPairingInbox>
      </ForceDesktopLayoutProvider>
    );
  return view.startsWith('computer') ? (
    <E2eeAddPhoneDialog open onOpenChange={() => {}} runtime={runtime} />
  ) : (
    <E2eeScanToJoinDialog open onOpenChange={() => {}} runtime={runtime} workspaceIds={[]} />
  );
}

const meta = {
  title: 'Pages/E2eeAddPhone',
  component: Preview,
} satisfies Meta<typeof Preview>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Types the synthetic code, as a phone without a usable camera does. */
const enterCode: Story['play'] = async () => {
  const body = within(document.body);
  await userEvent.click(await body.findByTestId('e2ee-scan-join-type'));
  await userEvent.type(await body.findByRole('textbox'), CODE);
  await userEvent.click(await body.findByTestId('e2ee-scan-join-submit'));
  await expect(await body.findByTestId('e2ee-scan-join-dialog')).not.toHaveAttribute(
    'data-phase',
    'scan'
  );
};

export const ComputerShowsCode: Story = { args: { view: 'computer-code' } };
/** The same code as text, for a phone that cannot scan. */
export const ComputerShowsTextCode: Story = {
  args: { view: 'computer-code' },
  play: async () => {
    const body = within(document.body);
    await userEvent.click(await body.findByRole('button', { name: 'Show text code' }));
    await expect(await body.findByTestId('e2ee-add-phone-code')).toBeVisible();
  },
};
/** The code is still being made. */
export const ComputerPreparesCode: Story = { args: { view: 'computer-preparing' } };
/** The request arrives about three seconds after the code. */
export const ComputerAsksToAllow: Story = { args: { view: 'computer-request' } };
/** The phone opened the workspace first; the code to scan leads, typing is the fallback. */
export const ComputerAskedByPhone: Story = { args: { view: 'computer-asked-by-phone' } };
export const ComputerCodeEnded: Story = { args: { view: 'computer-expired' } };
export const WorkspacePrompt: Story = { args: { view: 'notice' } };
export const PhoneScans: Story = { args: { view: 'phone-scan' } };
export const PhoneWaitsForAllow: Story = { args: { view: 'phone-waiting' }, play: enterCode };
export const PhoneJoined: Story = { args: { view: 'phone-joined' }, play: enterCode };
export const PhonePartlyJoined: Story = { args: { view: 'phone-unfinished' }, play: enterCode };
export const PhoneRefused: Story = { args: { view: 'phone-declined' }, play: enterCode };
export const PhoneCodeExpired: Story = { args: { view: 'phone-expired' }, play: enterCode };
