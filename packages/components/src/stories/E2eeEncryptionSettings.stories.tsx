import ledgerVector from '../../../e2ee-core/test/ledger-v2-vector.json';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import type { E2eeWorkspaceRuntime } from '@lody/platform';
import { createStore, Provider } from 'jotai';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fn, userEvent, within } from 'storybook/test';
import { developerModeEnabledAtom, e2eeRecoveryVaultEnabledAtom } from '@/atoms/settings';
import { MobileSettingsLayout } from '@/components/mobile/mobile-settings-layout';
import { E2eeConsoleSection } from '@/components/pages/e2ee-console-section';
import { E2eeDeviceRequestsContext } from '@/components/pages/e2ee-device-requests';
import { E2eeAddDeviceCard } from '@/components/pages/e2ee-add-device-card';
import { E2eeRemoteMachineDisclosure } from '@/components/pages/e2ee-remote-machine-pairing';
import { E2eeWorkspaceControlPage } from '@/components/pages/e2ee-workspace-control-page';
import { E2eeTeamSettings } from '@/components/settings/e2ee-team-settings';
import {
  E2eeRecoveryHostContext,
  type RecoveryPlan,
  type RecoveryPort,
  RecoverySectionPlacementContext,
} from '@/components/settings/e2ee/recovery-port';
import { RecoveryVaultSection } from '@/components/settings/e2ee/recovery-vault-section';
import { E2eeDevicesPanel, E2eeEncryptionStatus } from '@/components/settings/e2ee/security-panel';
import { AccountSettingsPure } from '@/components/settings';
import { SettingsPaneHeaderProvider } from '@/components/settings/settings-page-header';
import { settingsFlat } from '@/components/settings/material.stylex';
import { settingsSurface } from '@/components/settings/surface';
import { ForceMobileLayoutProvider } from '@/hooks/use-mobile';
import { appendLedgerHistory } from '@/lib/e2ee-ledger-history';
import { productDarkPalette, productLightPalette } from '@/lib/vscode-theme/lody-ui-palette.stylex';
import { useResolvedTheme } from '@/theme-provider';
import accountSettings from './AccountSettings.stories';
import { RoutedStory, SettingsStoryProviders } from './settings-story-shell';

// Synthetic: the ledger v2 test vector, invented names and a recovery port without a vault.
const workspaceId = 'synthetic-team-workspace';
const genesisHash = ledgerVector.genesis.recordHash;
const history = (count: number) =>
  appendLedgerHistory(
    null,
    {
      workspaceId,
      genesisHash,
      checkpoint: { headHash: ledgerVector.recordHashes[count - 1]!, length: count },
      startIndex: 0,
      position: `p1:${workspaceId}:${count}:offset:0`,
      nextCursor: null,
      recordsHex: ledgerVector.records.slice(0, count),
    },
    { workspaceId, genesisHash, localPin: genesisHash }
  );
const memberProfiles = new Map([[ledgerVector.genesis.userId, { name: 'Alex Chen' }]]);

const security = {
  epoch: 3,
  rotationRequired: false,
  updatePending: false,
  mayRotate: true,
  devices: [
    { key: 'a1', kind: 'personal' as const, machineId: null, self: true, mayRevoke: true },
    { key: 'b2', kind: 'personal' as const, machineId: null, self: false, mayRevoke: true },
    { key: 'c3', kind: 'machine' as const, machineId: 'build', self: false, mayRevoke: true },
    { key: 'd4', kind: 'recovery' as const, machineId: null, self: false, mayRevoke: true },
  ].map((device) => ({
    ...device,
    deviceId: device.key.repeat(32),
    key: device.key.repeat(32),
    cryptoUserId: 'alex',
  })),
};
const directory = {
  workspaceId,
  profiles: [{ cryptoUserId: 'alex', name: 'Alex Chen', image: null }],
};
const notes = new Map([
  [
    'b2'.repeat(32),
    { label: 'iPhone 17 Pro · iOS 26.0', approvedAt: Date.UTC(2026, 11, 10, 11, 47) },
  ],
]);

const here = (kind: 'notSet' | 'saved' | 'verified' | 'revoked' | 'unknown') => ({
  id: workspaceId,
  name: 'Cipher Lab',
  status: kind === 'verified' ? { kind, update: 3 } : { kind },
});
const others = [
  { id: 'a', name: 'Design', status: { kind: 'notSet' } },
  { id: 'b', name: 'Platform', status: { kind: 'verified', update: 2 } },
  { id: 'c', name: 'Research', status: { kind: 'verified', update: 5 } },
  { id: 'd', name: 'Operations', status: { kind: 'unknown' } },
];
const vault = (status: Parameters<typeof here>[0]) => ({
  hasVault: true,
  replaceable: true,
  replacing: false,
  methods: { hasFile: true, hasPassword: false, hasPasskey: true },
  covered: [here(status), ...others],
  uncovered: [],
});
const never = () => new Promise<never>(() => {});
const port = (
  plan: object | null,
  { passkey = true, replaceable = false }: { passkey?: boolean; replaceable?: boolean } = {}
): RecoveryPort => ({
  plan: async () => {
    if (!plan) throw new Error('offline');
    return plan as RecoveryPlan;
  },
  securityEvents: async () => [],
  passkeyAvailable: async () => passkey,
  create: never,
  createWithPasskey: never,
  createWithPassword: never,
  setPassword: never,
  restore: never,
  setupWorkspace: never,
  setupWorkspaces: never,
  passkeyDefaultLabel: async () => 'MacBook Pro',
  addPasskey: never,
  listPasskeys: never,
  removePasskey: never,
  checkFile: null,
  replacement: replaceable
    ? { begin: never, finish: never, replace: never, continue: never, abandon: never }
    : null,
});

const teamRuntime = {
  createMemberInvitation: never,
  memberJoinRequests: async () => ({ items: [], hasMore: false, invitations: [] }),
  rejectMemberJoin: never,
  revokeMemberInvitation: never,
  approveMemberJoin: never,
} as unknown as E2eeWorkspaceRuntime;

interface HarnessProps {
  page: 'encryption' | 'members' | 'blocked';
  phone?: boolean;
  /** Null when the backup status cannot be read. */
  plan: object | null;
  /** No device of this person has set recovery up in this workspace. */
  noRecoveryDevice?: boolean;
  rotationRequired?: boolean;
  passkey?: boolean;
  replaceable?: boolean;
}

function Frame({ page, phone, children }: Omit<HarnessProps, 'plan'> & { children: ReactNode }) {
  const { t } = useTranslation();
  const palette = useResolvedTheme() === 'dark' ? productDarkPalette : productLightPalette;
  const [actions, setActions] = useState<HTMLElement | null>(null);
  const title = t(page === 'members' ? 'settings.tabs.people' : 'settings.tabs.encryption');
  if (page === 'blocked') return children;
  if (phone)
    return (
      <ForceMobileLayoutProvider force>
        <MobileSettingsLayout
          title={title}
          isNativeApp={false}
          isMachineDetail={false}
          isAgentConfigTab={false}
          onBack={fn()}
        >
          {children}
        </MobileSettingsLayout>
      </ForceMobileLayoutProvider>
    );
  return (
    <div
      data-settings-surface=""
      {...stylex.props(palette, settingsFlat, settingsSurface.canvas, styles.pane)}
    >
      <header {...stylex.props(styles.header)}>
        <h1 {...stylex.props(settingsSurface.pageTitle)}>{title}</h1>
        <div ref={setActions} />
      </header>
      <SettingsPaneHeaderProvider value={{ actions, lead: null, pane: null }}>
        {children}
      </SettingsPaneHeaderProvider>
    </div>
  );
}

/** The sections `E2eeWorkspaceConsole` composes, over synthetic ports. */
function Harness(props: HarnessProps) {
  const store = createStore();
  store.set(developerModeEnabledAtom, true);
  store.set(e2eeRecoveryVaultEnabledAtom, true);
  const state = {
    ...security,
    devices: security.devices.filter(({ kind }) => !props.noRecoveryDevice || kind !== 'recovery'),
    rotationRequired: props.rotationRequired ?? false,
  };
  const management = { actorRole: 'owner' as const, remove: fn(), setRole: fn(), rotate: never };
  const ledger = (
    <E2eeWorkspaceControlPage
      workspaceId={workspaceId}
      genesisHash={genesisHash}
      workspaceName="Cipher Lab"
      presentation={props.page === 'blocked' ? 'page' : props.page}
      history={props.page === 'blocked' ? null : history(props.page === 'members' ? 9 : 15)}
      loading={false}
      failure={
        props.page === 'blocked' ? { kind: 'approval-required', code: 'approval-required' } : null
      }
      diagnostics={() => '{}'}
      memberProfiles={memberProfiles}
      memberManagement={management}
      openSection={() => fn()}
      onRepairLocal={fn()}
      onResetProgress={fn()}
      onLoadMore={fn()}
      onRefresh={fn()}
      onBack={fn()}
    >
      <E2eeConsoleSection tab="overview">
        <E2eeEncryptionStatus state={state} onRetry={fn()} onUpdate={fn()} onReview={fn()} />
      </E2eeConsoleSection>
      <E2eeConsoleSection tab="devices">
        <E2eeDevicesPanel
          state={state}
          directory={directory}
          notes={notes}
          localLabel="MacBook Pro · macOS 26.1"
          machines={new Map([['build', { name: 'Build server', os: 'linux' }]])}
          onRetry={fn()}
          onRevoke={fn()}
        />
      </E2eeConsoleSection>
      <E2eeConsoleSection tab="devices">
        <E2eeDeviceRequestsContext
          value={{ count: 0, review: fn(), addPhone: fn(), addComputer: fn() }}
        >
          <E2eeAddDeviceCard />
        </E2eeDeviceRequestsContext>
      </E2eeConsoleSection>
      <E2eeConsoleSection tab="recovery">
        <RecoverySectionPlacementContext
          value={
            props.page === 'blocked'
              ? { restoreOnly: true }
              : { workspaceId, ledgerDevices: state.devices, onOpenOtherWorkspace: fn() }
          }
        >
          <RecoveryVaultSection />
        </RecoverySectionPlacementContext>
      </E2eeConsoleSection>
      <E2eeConsoleSection tab="devices">
        <E2eeRemoteMachineDisclosure>{() => null}</E2eeRemoteMachineDisclosure>
      </E2eeConsoleSection>
      <E2eeConsoleSection tab="members">
        <E2eeTeamSettings workspaceId={workspaceId} runtime={teamRuntime} />
      </E2eeConsoleSection>
    </E2eeWorkspaceControlPage>
  );
  return (
    <Provider store={store}>
      <E2eeRecoveryHostContext.Provider
        value={{
          port: port(props.plan, {
            ...(props.passkey === undefined ? {} : { passkey: props.passkey }),
            ...(props.replaceable === undefined ? {} : { replaceable: props.replaceable }),
          }),
        }}
      >
        <SettingsStoryProviders>
          <RoutedStory initialPath="/">
            <Frame {...props}>
              {props.page === 'members' ? (
                <AccountSettingsPure
                  {...accountSettings.args}
                  surface="members"
                  encryptedWorkspace
                  encryptedMembersSlot={() => ledger}
                />
              ) : (
                ledger
              )}
            </Frame>
          </RoutedStory>
        </SettingsStoryProviders>
      </E2eeRecoveryHostContext.Provider>
    </Provider>
  );
}

const meta = {
  title: 'Settings/Encryption',
  component: Harness,
  parameters: { layout: 'fullscreen' },
  args: { page: 'encryption', plan: vault('verified') },
} satisfies Meta<typeof Harness>;
export default meta;
type Story = StoryObj<typeof meta>;

export const BackedUp: Story = {};
/** This device has no record of the backup, but its recovery device is in the ledger. */
export const BackedUpOnAnotherDevice: Story = { args: { plan: vault('notSet') } };
const notBackedUp = { plan: vault('notSet'), noRecoveryDevice: true };
export const NotBackedUp: Story = { args: notBackedUp };
/** Another device saved it, but this one has not verified it: never shown as backed up. */
export const NotConfirmedOnThisDevice: Story = { args: { plan: vault('saved') } };
export const NoBackupYet: Story = {
  args: {
    plan: {
      hasVault: false,
      replaceable: false,
      replacing: false,
      covered: [],
      uncovered: [here('notSet'), ...others.slice(0, 1)],
    },
  },
};
export const KeyReplacementNeeded: Story = { args: { rotationRequired: true } };
export const OtherWorkspacesOpen: Story = {
  args: notBackedUp,
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByTestId('e2ee-recovery-others'));
  },
};
export const Phone: Story = { args: { phone: true, ...notBackedUp } };
export const Members: Story = { args: { page: 'members' } };
export const MembersPhone: Story = { args: { page: 'members', phone: true } };
/** The full-screen page, for a device that cannot open the workspace. */
export const CannotOpen: Story = {
  args: {
    page: 'blocked',
    plan: { ...vault('verified'), covered: others, uncovered: [here('verified')] },
  },
};
export const CannotOpenBackupUnreadable: Story = { args: { page: 'blocked', plan: null } };
export const CannotOpenPasskeyElsewhere: Story = {
  args: {
    page: 'blocked',
    passkey: false,
    plan: {
      ...vault('verified'),
      methods: { hasFile: false, hasPassword: false, hasPasskey: true },
      covered: others,
      uncovered: [here('verified')],
    },
  },
};
export const RecoveryDeviceRevoked: Story = {
  args: { plan: vault('revoked'), replaceable: true },
};
export const RecoveryDeviceRevokedReplaceElsewhere: Story = { args: { plan: vault('revoked') } };

const styles = stylex.create({
  pane: {
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '100vh',
    paddingInline: 32,
    paddingBlock: 24,
  },
  header: {
    boxSizing: 'border-box',
    display: 'flex',
    justifyContent: 'space-between',
    maxWidth: 760,
    marginInline: 'auto',
    paddingInline: 16,
    marginBottom: 12,
  },
});
