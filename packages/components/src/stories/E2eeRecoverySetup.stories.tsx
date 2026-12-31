import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider } from 'jotai';
import { useState } from 'react';
import { userEvent, within } from 'storybook/test';
import { E2eeRecoverySetup } from '@/components/e2ee-recovery-setup';
import { E2eePairingPage } from '@/components/e2ee/e2ee-pairing-page';
import {
  E2eeRecoveryHostContext,
  type RecoveryPort,
  type RecoveryUnlockMethod,
} from '@/components/settings/e2ee/recovery-port';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { useSmoothPanelHeight } from '@/hooks/use-smooth-panel-height';
import { Dialog } from '@/ui/dialog';
import { syntheticDevice } from './synthetic-device';
import { syntheticRecoveryPort } from './synthetic-recovery-port';

const WORKSPACE = 'story-acme';
const never = () => new Promise<never>(() => {});
const cancelled = async () => ({ outcome: 'cancelled' }) as const;
const refuse = (code: string) => async () => {
  throw new Error(`e2ee_recovery_${code}`);
};

type SetupProps = {
  on: 'mac' | 'iphone' | 'windows' | 'browser';
  passkey?: boolean;
  /** How this account opens the recovery it already has. */
  has?: readonly RecoveryUnlockMethod[];
  replacing?: boolean;
  /** Workspaces that open only on another device. */
  elsewhere?: readonly string[];
  /** The host does not know the new workspace yet. */
  preparing?: boolean;
  /** What the system answers. Left out, it keeps asking. */
  answers?: Partial<RecoveryPort>;
  name?: string;
  /** From Home instead of right after creating. */
  later?: boolean;
};

function Setup({
  on,
  passkey = on !== 'windows',
  has,
  replacing = false,
  elsewhere = [],
  preparing = false,
  answers,
  name = 'Acme',
  later = false,
}: SetupProps) {
  const [store] = useState(createStore);
  const smoothPanel = useSmoothPanelHeight();
  const [port] = useState(() =>
    syntheticRecoveryPort({
      plan: async () => ({
        hasVault: has !== undefined,
        replacing,
        methods: has && {
          hasFile: has.includes('file'),
          hasPassword: has.includes('password'),
          hasPasskey: has.includes('passkey'),
        },
        covered: preparing ? [] : [{ id: WORKSPACE, name, status: { kind: 'notSet' } }],
        uncovered: elsewhere.map((other) => ({ id: other, name: other })),
      }),
      passkeyAvailable: async () => passkey,
      replacement: { begin: never, finish: never, replace: never, continue: never, abandon: never },
      ...answers,
    })
  );
  const step = (
    <E2eeRecoverySetup
      dialog={later}
      justCreated={!later}
      workspaceId={WORKSPACE}
      workspaceName={name}
      onDone={() => {}}
      onSkip={() => {}}
    />
  );
  const Layout = on === 'iphone' ? ForceMobileLayoutProvider : ForceDesktopLayoutProvider;
  return (
    <Provider store={store}>
      <E2eeRecoveryHostContext.Provider value={{ port }}>
        <Layout force>
          {later ? (
            <Dialog.Root open>
              <Dialog.Content ref={smoothPanel} width={440}>
                {step}
              </Dialog.Content>
            </Dialog.Root>
          ) : (
            <E2eePairingPage private={false}>{step}</E2eePairingPage>
          )}
        </Layout>
      </E2eeRecoveryHostContext.Provider>
    </Provider>
  );
}

const meta = {
  title: 'Pages/EncryptedWorkspace/RecoverySetup',
  component: Setup,
  parameters: { layout: 'fullscreen' },
  beforeEach: ({ args }) => syntheticDevice(args.on === 'iphone' ? 'iphone-browser' : args.on),
} satisfies Meta<typeof Setup>;
export default meta;
type Story = StoryObj<typeof meta>;
const mac = { on: 'mac' } as const;
const press = async (name: string) =>
  userEvent.click(await within(document.body).findByRole('button', { name }));
const type = async (id: string, text: string) =>
  userEvent.type(await within(document.body).findByTestId(`e2ee-recovery-setup-${id}`), text);

export const OnPhone: Story = { args: { on: 'iphone' } };
export const Passkey: Story = { args: { on: 'mac' } };
export const PasskeyInBrowser: Story = { args: { on: 'browser' } };
export const Password: Story = { args: { on: 'windows' } };
export const PasswordMistyped: Story = {
  args: Password.args,
  play: async () => {
    await type('password', 'a long sentence');
    await type('password-again', 'a long');
    await press('Save and test it');
  },
};
export const PasswordSaving: Story = {
  args: Password.args,
  play: async () => {
    await type('password', 'a long sentence');
    await type('password-again', 'a long sentence');
    await press('Save and test it');
  },
};
export const File: Story = { args: Password.args, play: () => press('Save a file instead') };
/** The file is saved; choosing it again proves it works. */
export const FileSaved: Story = {
  args: {
    ...Password.args,
    answers: { create: async () => ({ outcome: 'created', vaultId: 'story-vault' }) },
  },
  play: async (context) => {
    await File.play?.(context);
    await press('Choose where to save');
  },
};
export const Stopped: Story = {
  args: { ...mac, answers: { createWithPasskey: cancelled } },
  play: () => press('Set up with a passkey'),
};
export const Asking: Story = { args: mac, play: Stopped.play };
export const Failed: Story = {
  args: { ...mac, answers: { createWithPasskey: refuse('storage') } },
  play: Stopped.play,
};
/** Both prompts were confirmed and the recovery exists, but the host could not add Acme. */
export const BackupFailed: Story = {
  args: {
    ...mac,
    answers: {
      createWithPasskey: async () => ({
        outcome: 'created',
        vaultId: 'story-vault',
        backup: { outcome: 'Failed', recoverable: false },
      }),
    },
  },
  play: Stopped.play,
};
/** macOS cannot save passkeys here yet. */
export const PasskeyNotConfigured: Story = {
  args: { ...mac, answers: { createWithPasskey: refuse('passkey-not-configured') } },
  play: Stopped.play,
};
export const Preparing: Story = { args: { ...mac, preparing: true } };
/** The account already has recovery, so one confirmation adds the workspace. */
export const HasPasskey: Story = { args: { ...mac, has: ['passkey'] } };
export const HasPassword: Story = { args: { on: 'windows', has: ['password'] } };
export const HasFile: Story = { args: { on: 'windows', has: ['file'] } };
export const WrongPassword: Story = {
  args: { ...HasPassword.args, answers: { setupWorkspace: refuse('authentication') } },
  play: async () => {
    await type('password', 'not the right one');
    await press('Add Acme');
  },
};
/** The old file is gone, so a new recovery takes its place. */
export const LostFile: Story = {
  args: { on: 'windows', has: ['file'] },
  play: () => press('I lost it'),
};
export const LostPasskey: Story = {
  args: { ...mac, has: ['passkey'] },
  play: () => press('I lost it'),
};
/** Two workspaces open only on another device, so the new recovery leaves them out. */
export const LostWithOthersElsewhere: Story = {
  args: { ...LostPasskey.args, on: 'mac', elsewhere: ['Studio', 'Lab'] },
  play: LostPasskey.play,
};
export const LostSavingFile: Story = {
  args: { ...LostFile.args, on: 'windows', elsewhere: ['Studio', 'Lab'] },
  play: async () => {
    await press('I lost it');
    await press('Save a file instead');
  },
};
/** The new recovery is in place, but the host did not prove that it opens Acme. */
export const LostLeftOut: Story = {
  args: {
    ...LostFile.args,
    on: 'windows',
    answers: {
      replacement: {
        begin: never,
        finish: never,
        replace: async () => ({ outcome: 'Committed', proven: [] }),
        continue: never,
        abandon: never,
      },
    },
  },
  play: async (context) => {
    await LostSavingFile.play?.(context);
    await press('Replace with a file');
  },
};
export const Later: Story = { args: { ...mac, later: true } };
export const LaterOnPhone: Story = { args: { on: 'iphone', later: true } };
export const LaterWithPassword: Story = { args: { ...Password.args, later: true } };
export const LaterSavingPassword: Story = {
  args: LaterWithPassword.args,
  play: PasswordSaving.play,
};
export const LaterAddingPassword: Story = {
  args: { ...HasPassword.args, later: true },
  play: WrongPassword.play,
};
export const LaterPreparing: Story = { args: { ...mac, preparing: true, later: true } };
export const LaterLostWithOthersElsewhere: Story = {
  args: { ...LostWithOthersElsewhere.args, on: 'mac', later: true },
  play: LostPasskey.play,
};
export const LaterReplacingWithPasskey: Story = {
  args: LaterLostWithOthersElsewhere.args,
  play: async (context) => {
    await LaterLostWithOthersElsewhere.play?.(context);
    await press('Use a new passkey');
  },
};
export const LaterLostPassword: Story = {
  args: { on: 'windows', has: ['password'], elsewhere: ['Studio', 'Lab'], later: true },
  play: async () => {
    await press('I forgot it');
    await press('Use a new password');
  },
};
export const LaterLostLeftOut: Story = {
  args: { ...LostLeftOut.args, on: 'windows', later: true },
  play: LostLeftOut.play,
};
export const LostOnPhone: Story = {
  args: { on: 'iphone', has: ['passkey'], elsewhere: ['Studio', 'Lab'], later: true },
  play: LostPasskey.play,
};
export const LaterWithEveryWay: Story = {
  args: { on: 'mac', has: ['passkey', 'password', 'file'], later: true },
};
/** The account is replacing its recovery, which only Settings can finish. */
export const LaterWhileReplacing: Story = {
  args: { ...mac, has: ['file'], replacing: true, later: true },
};
/** Its recovery opens only with a passkey, which this computer cannot use. */
export const LaterWithoutPasskeys: Story = {
  args: { on: 'windows', has: ['passkey'], later: true },
};
export const LongName: Story = {
  args: {
    ...mac,
    name: 'International Research and Development Cooperative of Northern Provinces',
  },
};
export const LongNameWithPassword: Story = {
  args: { ...HasPassword.args, name: LongName.args?.name },
};
