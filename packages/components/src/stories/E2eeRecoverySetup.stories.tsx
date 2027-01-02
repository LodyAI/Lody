import type { Meta, StoryObj } from '@storybook/react';
import { createStore, Provider } from 'jotai';
import { useState } from 'react';
import { userEvent, within } from 'storybook/test';
import { E2eeRecoverySetup } from '@/components/e2ee-recovery-setup';
import { E2eeStepPage } from '@/components/e2ee/e2ee-step-page';
import {
  E2eeRecoveryHostContext,
  type RecoveryPort,
  type RecoveryUnlockMethod,
} from '@/components/settings/e2ee/recovery-port';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { syntheticDevice } from './synthetic-device';
import { syntheticRecoveryPort } from './synthetic-recovery-port';

const WORKSPACE = 'story-acme';
const cancelled = async () => ({ outcome: 'cancelled' }) as const;
const refuse = (code: string) => async () => {
  throw new Error(`e2ee_recovery_${code}`);
};

type SetupProps = {
  on: 'mac' | 'iphone' | 'windows' | 'browser';
  passkey?: boolean;
  /** How this account opens the recovery it already has. */
  has?: readonly RecoveryUnlockMethod[];
  /** The host does not know the new workspace yet. */
  preparing?: boolean;
  /** What the system answers. Left out, it keeps asking. */
  answers?: Partial<RecoveryPort>;
  name?: string;
};

function Setup({
  on,
  passkey = on !== 'windows',
  has,
  preparing = false,
  answers,
  name = 'Acme',
}: SetupProps) {
  const [store] = useState(createStore);
  const [port] = useState(() =>
    syntheticRecoveryPort({
      plan: async () => ({
        hasVault: has !== undefined,
        replacing: false,
        methods: has && {
          hasFile: has.includes('file'),
          hasPassword: has.includes('password'),
          hasPasskey: has.includes('passkey'),
        },
        covered: preparing ? [] : [{ id: WORKSPACE, name, status: { kind: 'notSet' } }],
        uncovered: [],
      }),
      passkeyAvailable: async () => passkey,
      ...answers,
    })
  );
  const step = (
    <E2eeRecoverySetup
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
          <E2eeStepPage>{step}</E2eeStepPage>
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
    await press('Save and test password');
  },
};
export const PasswordSaving: Story = {
  args: Password.args,
  play: async () => {
    await type('password', 'a long sentence');
    await type('password-again', 'a long sentence');
    await press('Save and test password');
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
export const LongName: Story = {
  args: {
    ...mac,
    name: 'International Research and Development Cooperative of Northern Provinces',
  },
};
export const LongNameWithPassword: Story = {
  args: { ...HasPassword.args, name: LongName.args?.name },
};
