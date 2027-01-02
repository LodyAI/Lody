import type { Meta, StoryObj } from '@storybook/react';
import type { ComponentProps } from 'react';
import { userEvent, within } from 'storybook/test';
import { E2eePairingCode } from '@/components/e2ee/e2ee-pairing-code';
import { E2eeLostAccess } from '@/components/pages/e2ee-lost-access';
import type { E2eeDeviceRecovery } from '@/components/pages/e2ee-device-recovery';
import type { E2eeWorkspaceRemoval } from '@/components/pages/e2ee-workspace-removal';
import type { RecoveryRestoreResult } from '@/components/settings/e2ee/recovery-port';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { isSyntheticPhone, syntheticDevice, type SyntheticDevice } from './synthetic-device';

/** Synthetic one-time code (packages/e2ee-core/test/pairing-vector.json), never a secret. */
const CODE = '50M6-HA79-55MT-KTHA-DANE-PAVB-NF38';
const ACME = 'story-acme';
const never = () => new Promise<never>(() => {});

const PEOPLE = [
  { userId: 'story-chen', role: 'owner', name: 'Chen Mo', email: 'chen@example.com' },
  { userId: 'story-zhou', role: 'admin', name: 'Zhou Yuan', email: 'zhou@example.com' },
  { userId: 'story-lin', role: 'member', name: 'Lin Xiao', email: 'lin@example.com' },
];
const removal: E2eeWorkspaceRemoval = {
  submit: async () => {},
  listed: async () => true,
  refresh: () => {},
  people: () => PEOPLE,
};
const recovery: E2eeDeviceRecovery = {
  passkeyAvailable: true,
  plan: { hasVault: true, methods: { hasFile: true, hasPassword: true, hasPasskey: null } },
  restore: never,
  onRecovered: () => {},
  onCheck: () => {},
};
const committed = (id: string, name: string): RecoveryRestoreResult => ({
  workspaceId: id,
  name,
  outcome: 'Committed',
});
const LAB: RecoveryRestoreResult = {
  workspaceId: 'story-lab',
  name: 'Lab',
  outcome: 'not-backed-up',
};
/** What the recovery brings back, all at once or, without an end, one by one. */
const restores = (
  results: readonly RecoveryRestoreResult[],
  { ends = true } = {}
): E2eeDeviceRecovery => ({
  ...recovery,
  restore: async (_method, _options, onResult) => {
    for (const result of results) onResult?.(result);
    return ends ? { outcome: 'restored', results } : never();
  },
});
const fails = (code: string): E2eeDeviceRecovery => ({
  ...recovery,
  restore: async () => {
    throw new Error(`e2ee_recovery_${code}`);
  },
});

/** The way out without another device, over a synthetic host: nothing is restored or deleted. */
function NoDeviceHere({
  on,
  ...props
}: ComponentProps<typeof E2eeLostAccess> & { on: SyntheticDevice }) {
  const Layout = isSyntheticPhone(on) ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
  return (
    <Layout force>
      <E2eeLostAccess
        {...props}
        code={<E2eePairingCode testId="story-code" code={CODE} onNewCode={() => {}} busy={false} />}
      />
    </Layout>
  );
}

const meta = {
  title: 'Pages/EncryptedWorkspace/NoDeviceHere',
  component: NoDeviceHere,
  parameters: { layout: 'fullscreen' },
  args: {
    on: 'iphone',
    workspaceId: ACME,
    workspaceName: 'Acme',
    accountRole: 'member',
    me: { id: 'story-lin', name: 'Lin Xiao', email: 'lin@example.com' },
    recovery,
    removal,
    onBack: () => {},
    onBackToWorkspaces: () => {},
    onOpenWorkspace: () => {},
    onCreateWorkspace: () => {},
    onRemoved: () => {},
  },
  beforeEach: ({ args }) => syntheticDevice(args.on),
} satisfies Meta<typeof NoDeviceHere>;
export default meta;
type Story = StoryObj<typeof meta>;
type Play = NonNullable<Story['play']>;

const body = () => within(document.body);
const press = (name: string) => async () =>
  userEvent.click(await body().findByRole('button', { name }));
const steps =
  (...all: (() => Promise<unknown>)[]): Play =>
  async () => {
    for (const step of all) await step();
  };
const usePasskey = press('Passkey');
const whoCanHelp = press('None of these');
/** A host that cannot use a passkey here. */
const withoutPasskey = { ...recovery, passkeyAvailable: false };
const typePassword = async () => {
  await press('Recovery password')();
  await userEvent.type(await body().findByTestId('e2ee-lost-all-password'), 'a synthetic password');
};
const owner = {
  accountRole: 'owner',
  me: { id: 'story-chen', name: 'Chen Mo', email: 'chen@example.com' },
};
const nobodyElse = press('Nobody else opens Acme');
const deleteIt = press('Delete workspace…');
const confirmDeletion = async () => {
  await userEvent.type(await body().findByRole('textbox'), 'Acme');
  await press('Delete Permanently')();
};

export const Phone: Story = {};
export const Computer: Story = { args: { on: 'mac' } };
/** The account never set up recovery, so that row cannot work. */
export const WithoutRecovery: Story = {
  args: { recovery: { ...recovery, plan: { hasVault: false } } },
};
/** Its only method is a passkey, which this browser cannot use. */
export const PasskeyElsewhere: Story = {
  args: {
    recovery: {
      ...withoutPasskey,
      plan: { hasVault: true, methods: { hasFile: false, hasPassword: false, hasPasskey: true } },
    },
  },
};
/** The system asks for the passkey. */
export const Unlocking: Story = { args: { on: 'mac' }, play: steps(usePasskey) };

/** The passkey did not open anything. */
export const PhonePasskeyFails: Story = {
  args: { recovery: fails('authentication') },
  play: steps(usePasskey),
};
export const WindowsWays: Story = {
  args: { on: 'windows', recovery: withoutPasskey },
};
export const WindowsOpenBrowser: Story = {
  args: { on: 'windows', recovery: withoutPasskey },
  play: steps(press('Passkey')),
};
export const PhonePassword: Story = {
  args: { recovery: withoutPasskey },
  play: steps(press('Recovery password')),
};
export const PhonePasswordWrong: Story = {
  args: { recovery: { ...fails('authentication'), passkeyAvailable: false } },
  play: steps(typePassword, press('Open Acme')),
};

export const PhoneRestored: Story = {
  args: { recovery: restores([committed(ACME, 'Acme'), committed('story-studio', 'Studio'), LAB]) },
  play: steps(usePasskey),
};
export const ComputerRestored: Story = {
  args: { ...PhoneRestored.args, on: 'mac' },
  play: steps(usePasskey),
};
/** Only an older key arrived. */
export const PhoneRestoredOlderKey: Story = {
  args: { recovery: restores([{ ...committed(ACME, 'Acme'), partialEpochKey: true }]) },
  play: steps(usePasskey),
};
/** The host is not done yet, and shows what it has. */
export const PhoneRestoring: Story = {
  args: { recovery: restores([committed('story-studio', 'Studio')], { ends: false }) },
  play: steps(usePasskey),
};
export const ComputerInterrupted: Story = {
  args: {
    on: 'mac',
    restored: { results: [committed('story-studio', 'Studio')], progress: 'interrupted' },
  },
};
/** The key hasn't arrived. */
export const PhoneRestoredWithoutKey: Story = {
  args: {
    recovery: restores([
      { ...committed(ACME, 'Acme'), outcome: 'Unconfirmed' },
      committed('story-studio', 'Studio'),
    ]),
  },
  play: steps(usePasskey),
};
/** The recovery opens other workspaces, but not the one the person came for. */
export const PhoneNotInRecovery: Story = {
  args: {
    recovery: restores([
      { ...committed(ACME, 'Acme'), outcome: 'not-backed-up' },
      committed('story-studio', 'Studio'),
    ]),
  },
  play: steps(usePasskey),
};
export const PhoneRestoreFailed: Story = {
  args: {
    recovery: restores([
      { ...committed(ACME, 'Acme'), outcome: 'Failed' },
      committed('story-studio', 'Studio'),
    ]),
  },
  play: steps(usePasskey),
};

export const PhoneMember: Story = { play: steps(whoCanHelp) };
export const ComputerMember: Story = { args: { on: 'mac' }, play: steps(whoCanHelp) };
/** An admin needs an owner, and comes back as a member. */
export const PhoneAdmin: Story = {
  args: {
    accountRole: 'admin',
    me: { id: 'story-zhou', name: 'Zhou Yuan', email: 'zhou@example.com' },
  },
  play: steps(whoCanHelp),
};
/** The account's list names nobody. */
export const PhoneNobodyNamed: Story = {
  args: { removal: { ...removal, people: () => [] } },
  play: steps(whoCanHelp),
};
/** The role could not be read. */
export const PhoneRoleUnknown: Story = {
  args: { accountRole: undefined },
  play: steps(whoCanHelp),
};
export const PhoneOwner: Story = { args: owner, play: steps(whoCanHelp) };
export const ComputerOwner: Story = { args: { ...owner, on: 'mac' }, play: steps(whoCanHelp) };
export const PhoneLocked: Story = { args: owner, play: steps(whoCanHelp, nobodyElse) };
export const ComputerLocked: Story = {
  args: { ...owner, on: 'mac' },
  play: steps(whoCanHelp, nobodyElse),
};
/** Behind the quiet link of the locked step. */
export const PhoneDelete: Story = { args: owner, play: steps(whoCanHelp, nobodyElse, deleteIt) };
export const ComputerDelete: Story = {
  args: { ...owner, on: 'mac' },
  play: steps(whoCanHelp, nobodyElse, deleteIt),
};
/** After 10 s it says that the server still works on it, after 30 s that nobody knows. */
export const DeleteUnanswered: Story = {
  args: { ...owner, removal: { ...removal, submit: never } },
  play: steps(whoCanHelp, nobodyElse, deleteIt, confirmDeletion),
};
export const DeleteRefused: Story = {
  args: {
    ...owner,
    removal: {
      ...removal,
      submit: () =>
        Promise.reject({ status: 500, message: 'Workspace has an active subscription.' }),
    },
  },
  play: steps(whoCanHelp, nobodyElse, deleteIt, confirmDeletion),
};
export const Deleted: Story = {
  args: owner,
  play: steps(whoCanHelp, nobodyElse, deleteIt, confirmDeletion),
};
