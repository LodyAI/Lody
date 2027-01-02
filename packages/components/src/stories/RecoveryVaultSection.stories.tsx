import { colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { expect, userEvent, within } from 'storybook/test';
import { createStore, Provider } from 'jotai';
import { developerModeEnabledAtom, e2eeRecoveryVaultEnabledAtom } from '@/atoms/settings';
import { RecoveryVaultSection } from '@/components/settings/e2ee/recovery-vault-section';
import {
  E2eeRecoveryHostContext,
  type RecoveryPlan,
  type RecoveryPort,
} from '@/components/settings/e2ee/recovery-port';

type Plan = Record<string, unknown>;
/** `'unreadable'` makes the desktop refuse the plan, as when its journal cannot be read. */
type PlanAnswer = Plan | 'unreadable';

function installIpc(plan: PlanAnswer, events: Plan[]): void {
  if (typeof window === 'undefined') return;
  window.__LODY_ELECTRON__ = true;
  window.ipc = {
    invoke: async (channel) => {
      if (channel === 'e2ee.recoveryReplacementPlan') {
        if (plan === 'unreadable') throw new Error('e2ee_recovery_storage');
        return plan;
      }
      // The theme provider mirrors the committed theme to the desktop.
      if (channel === 'app.setNativeTheme' || channel === 'app.setStartupThemeSource')
        return undefined;
      if (channel === 'e2ee.recentAccountSecurityEvents') return events;
      if (channel === 'e2ee.recoveryPasskeyAvailable') return true;
      if (channel === 'e2ee.recoveryPasskeyDefaultLabel') return 'MacBook Pro';
      throw new Error(`unexpected invoke ${channel}`);
    },
    on: () => () => {},
    send: () => {},
  };
}

/** A browser-shaped host (Web, the mobile webview): no file check or replacement, and
 * creating a file only where the host can save one. Actions it lacks are not shown. */
function browserPort(plan: Plan, canCreate: boolean): RecoveryPort {
  const never = () => new Promise<never>(() => {});
  return {
    plan: async () => plan as RecoveryPlan,
    securityEvents: async () => [],
    passkeyAvailable: async () => true,
    create: canCreate ? never : null,
    restore: never,
    setupWorkspace: never,
    setupWorkspaces: never,
    passkeyDefaultLabel: never,
    addPasskey: never,
    listPasskeys: never,
    removePasskey: never,
    checkFile: null,
    replacement: null,
  };
}

function Harness({
  plan,
  browser,
  events = [],
}: {
  plan: PlanAnswer;
  browser?: { canCreate: boolean };
  events?: Plan[];
}) {
  if (!browser) installIpc(plan, events);
  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(e2eeRecoveryVaultEnabledAtom, true);
  const host =
    browser && plan !== 'unreadable' ? { port: browserPort(plan, browser.canCreate) } : null;
  return (
    <Provider store={store}>
      <E2eeRecoveryHostContext.Provider value={host}>
        {/* Follows the viewport, so narrow viewports show how the rows wrap. */}
        <div {...stylex.props(themeStyles.glyph)}>
          <RecoveryVaultSection />
        </div>
      </E2eeRecoveryHostContext.Provider>
    </Provider>
  );
}

const workspace = (id: string, name: string, status: Plan) => ({ id, name, status });

const meta = {
  title: 'Settings/RecoveryVaultSection',
  component: Harness,
  parameters: { layout: 'padded' },
} satisfies Meta<typeof Harness>;
export default meta;
type Story = StoryObj<typeof meta>;

export const NoVault: Story = {
  args: {
    plan: {
      hasVault: false,
      replaceable: false,
      replacing: false,
      covered: [workspace('a', 'Design', { kind: 'notSet' })],
      uncovered: [],
    },
  },
};

export const Ready: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: false,
      covered: [
        workspace('a', 'Design', { kind: 'notSet' }),
        workspace('b', 'Platform', { kind: 'saved' }),
        workspace('c', 'Research', { kind: 'verified', update: 3 }),
        workspace('e', 'Operations', { kind: 'unknown' }),
      ],
      uncovered: [workspace('d', 'Archive', { kind: 'notSet' })],
    },
  },
};

// One verified, one saved but not verified here: only the verified one reads as backed up.
export const AllCovered: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: false,
      covered: [
        workspace('b', 'Platform', { kind: 'saved' }),
        workspace('c', 'Research', { kind: 'verified', update: 3 }),
      ],
      uncovered: [],
    },
  },
};

export const Replacing: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: true,
      covered: [workspace('c', 'Research', { kind: 'verified', update: 3 })],
      uncovered: [],
    },
  },
};

export const ReplacingWithUncovered: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: true,
      covered: [workspace('c', 'Research', { kind: 'verified', update: 3 })],
      uncovered: [workspace('d', 'Archive', { kind: 'notSet' })],
    },
  },
};

export const StatusUnreadable: Story = {
  args: { plan: 'unreadable' },
};

export const BrowserHostReady: Story = {
  args: { ...Ready.args, browser: { canCreate: true } },
};

export const BrowserHostReplacingElsewhere: Story = {
  args: { ...ReplacingWithUncovered.args, browser: { canCreate: true } },
};

export const MobileHostNoVault: Story = {
  args: { ...NoVault.args, browser: { canCreate: false } },
};

/** The real recovery section: one adopted workspace stays visible while a peer waits. */
export const RestoreInProgress: Story = {
  args: { plan: 'unreadable' },
  render: () => {
    const plan: RecoveryPlan = {
      hasVault: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [],
      uncovered: [
        { id: 'design', name: 'Design' },
        { id: 'platform', name: 'Platform' },
        { id: 'archive', name: 'Archive' },
      ],
    };
    const port: RecoveryPort = {
      ...browserPort(plan as unknown as Plan, false),
      restore: (_method, _options, onResult) => {
        onResult?.({ workspaceId: 'design', name: 'Design', outcome: 'Committed' });
        onResult?.({
          workspaceId: 'archive',
          name: 'Archive',
          outcome: 'Committed',
          partialEpochKey: true,
        });
        return new Promise(() => {});
      },
    };
    const store = createStore();
    store.set(e2eeRecoveryVaultEnabledAtom, true);
    return (
      <Provider store={store}>
        <E2eeRecoveryHostContext.Provider value={{ port }}>
          <div {...stylex.props(themeStyles.glyph)}>
            <RecoveryVaultSection accountId="synthetic-preview" />
          </div>
        </E2eeRecoveryHostContext.Provider>
      </Provider>
    );
  },
};

export const PasswordDialogOpen: Story = {
  args: { plan: 'unreadable' },
  render: () => {
    const plan: RecoveryPlan = {
      hasVault: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [{ id: 'design', name: 'Design', status: { kind: 'saved' } }],
      uncovered: [],
    };
    const port: RecoveryPort = {
      ...browserPort(plan as unknown as Plan, true),
      setPassword: async () => ({ outcome: 'updated' as const }),
    };
    const store = createStore();
    store.set(e2eeRecoveryVaultEnabledAtom, true);
    return (
      <Provider store={store}>
        <E2eeRecoveryHostContext.Provider value={{ port }}>
          <div {...stylex.props(themeStyles.glyph)}>
            <RecoveryVaultSection accountId="synthetic-preview" />
          </div>
        </E2eeRecoveryHostContext.Provider>
      </Provider>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole('button', {
        name: /Set password|设置恢复密码|Set recovery password|^Set$/i,
      })
    );
    const body = within(document.body);
    await expect(await body.findByTestId('e2ee-recovery-new-password')).toBeVisible();
  },
};

export const NoneChooseOne: Story = {
  args: {
    plan: {
      hasVault: false,
      replaceable: false,
      replacing: false,
      covered: [workspace('a', 'Design', { kind: 'notSet' })],
      uncovered: [],
    },
  },
};

export const ReadySingleFile: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [
        workspace('a', 'Design', { kind: 'verified', update: 3 }),
        workspace('b', 'Platform', { kind: 'verified', update: 5 }),
      ],
      uncovered: [],
    },
  },
};

export const ReadySinglePassword: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: false, hasPassword: true, hasPasskey: false },
      covered: [workspace('a', 'Design', { kind: 'verified', update: 3 })],
      uncovered: [],
    },
  },
};

export const ReadySinglePasskey: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: false, hasPassword: false, hasPasskey: true },
      covered: [workspace('a', 'Design', { kind: 'verified', update: 3 })],
      uncovered: [],
    },
  },
};
export const AddAnotherPasskey: Story = {
  args: ReadySinglePasskey.args,
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByTestId('e2ee-recovery-more-passkey'));
    const body = within(document.body);
    await userEvent.click(await body.findByRole('menuitem', { name: /^Add|^添加/ }));
    await expect(await body.findByRole('alertdialog')).toBeVisible();
  },
};

export const ReadyMultiMethod: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: true, hasPasskey: true },
      covered: [workspace('a', 'Design', { kind: 'verified', update: 4 })],
      uncovered: [],
    },
  },
};

export const SwitchToPasswordAllCovered: Story = {
  args: ReadySingleFile.args,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: /^Set$|设置/i }));
    const body = within(document.body);
    await expect(await body.findByTestId('e2ee-recovery-choice-replace')).toBeVisible();
  },
};

export const SwitchToPasswordWithUncovered: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [workspace('a', 'Design', { kind: 'verified', update: 3 })],
      uncovered: [workspace('d', 'Archive', { kind: 'notSet' })],
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: /^Set$|设置/i }));
    const body = within(document.body);
    await expect(await body.findByTestId('e2ee-recovery-replace-uncovered-warning')).toBeVisible();
  },
};

export const AddMethodRequiresFileNotice: Story = {
  args: ReadySingleFile.args,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByRole('button', { name: /^Set$|设置/i }));
    const body = within(document.body);
    await userEvent.click(await body.findByTestId('e2ee-recovery-choice-add'));
    await expect(await body.findByTestId('e2ee-recovery-file-unlock-notice')).toBeVisible();
  },
};

export const SwitchToPasskey: Story = {
  args: ReadySingleFile.args,
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole('button', { name: /^Add$|^添加$/ })
    );
    const body = within(document.body);
    await expect(await body.findByTestId('e2ee-recovery-passkey-label')).toBeVisible();
  },
};

/** Someone else may have the backup: everything is replaced, and the way is still to choose. */
export const ReplaceAfterSecurityEvent: Story = {
  args: {
    ...ReadyMultiMethod.args,
    events: [
      { id: 'event', kind: 'personal_device_recovered', occurredAt: Date.UTC(2026, 9, 12, 9) },
    ],
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole('button', { name: /^Replace backup$|^更换备份$/ })
    );
    const body = within(document.body);
    await expect(await body.findByTestId('e2ee-recovery-replace-method-password')).toBeVisible();
  },
};

export const ReplacingShellVault: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: true,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      replacingMethods: { hasFile: false, hasPassword: false, hasPasskey: false },
      covered: [workspace('a', 'Design', { kind: 'verified', update: 3 })],
      uncovered: [],
    },
  },
};

export const RestoreError: Story = {
  args: { plan: 'unreadable' },
  render: () => {
    const plan: RecoveryPlan = {
      hasVault: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: false, hasPasskey: false },
      covered: [],
      uncovered: [{ id: 'design', name: 'Design' }],
    };
    const port: RecoveryPort = {
      ...browserPort(plan as unknown as Plan, false),
      restore: async () => {
        throw new Error('e2ee_recovery_wrong_file');
      },
    };
    const store = createStore();
    store.set(e2eeRecoveryVaultEnabledAtom, true);
    return (
      <Provider store={store}>
        <E2eeRecoveryHostContext.Provider value={{ port }}>
          <div {...stylex.props(themeStyles.glyph)}>
            <RecoveryVaultSection accountId="synthetic-preview" />
          </div>
        </E2eeRecoveryHostContext.Provider>
      </Provider>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      await canvas.findByRole('button', { name: /Restore from file|从恢复文件恢复|Restore/i })
    );
    await expect(await canvas.findByRole('alert')).toBeVisible();
  },
};

const themeStyles = stylex.create({
  glyph: {
    width: '100%',
    maxWidth: '640px',
    backgroundColor: uiColors.background,
    padding: 'calc(var(--spacing) * 4)',
  },
});

const SYNTHETIC_PASSPHRASE = 'synthetic passphrase only';

/** The confirmation differs, which is said where its hint was. */
export const CreateWithPasswordMismatch: Story = {
  args: NoVault.args,
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole('button', { name: 'Set up with password' })
    );
    const body = within(document.body);
    await userEvent.type(
      await body.findByTestId('e2ee-recovery-new-password'),
      SYNTHETIC_PASSPHRASE
    );
    await userEvent.type(body.getByTestId('e2ee-recovery-confirm-password'), 'synthetic pass');
  },
};

/** Without a passkey, changing asks for the current password or the saved file. */
export const ChangePassword: Story = {
  args: {
    plan: {
      hasVault: true,
      replaceable: true,
      replacing: false,
      methods: { hasFile: true, hasPassword: true, hasPasskey: false },
      covered: [workspace('a', 'Design', { kind: 'verified', update: 3 })],
      uncovered: [],
    },
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByTestId('e2ee-recovery-more-password'));
    const body = within(document.body);
    await userEvent.click(await body.findByRole('menuitem', { name: 'Change' }));
    await expect(await body.findByTestId('e2ee-recovery-current-password')).toBeVisible();
    await expect(body.getByLabelText('New recovery password')).toBeVisible();
  },
};

export const UnlockWithPassword: Story = {
  args: ReadySinglePassword.args,
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByTestId('e2ee-recovery-more-passkey'));
    const body = within(document.body);
    await userEvent.click((await body.findAllByRole('menuitem'))[0]!);
    await expect(await body.findByTestId('e2ee-recovery-unlock-password')).toBeVisible();
  },
};

export const NameFirstPasskey: Story = {
  args: NoVault.args,
  play: async ({ canvasElement }) => {
    await userEvent.click(
      await within(canvasElement).findByRole('button', { name: 'Set up with passkey' })
    );
    await expect(await within(document.body).findByRole('alertdialog')).toBeVisible();
  },
};
