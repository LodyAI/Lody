import { WorkspaceOwnershipTransfer } from '@/components/settings/workspace-ownership-transfer';
import { E2eeSecurityPanel } from '@/components/settings/e2ee/security-panel';
import { SettingsStoryProviders } from './settings-story-shell';
import type { Meta, StoryObj } from '@storybook/react';
import { Button } from '@lody/ui/button';
import { CompactRow } from '@/components/settings/compact-layout';
import * as stylex from '@stylexjs/stylex';
import type { ComponentProps } from 'react';
import type { AgentConfigMeta, MachineId } from '@lody/shared';
import { settingsFlat } from '@/components/settings/material.stylex';
import { productDarkPalette, productLightPalette } from '@/lib/vscode-theme/lody-ui-palette.stylex';
import { useResolvedTheme } from '@/theme-provider';
import { settingsSurface } from '@/components/settings/surface';
import {
  AccountMachinesOverviewView,
  type AccountMachineOverviewItem,
} from '@/components/settings/account-machines-overview';
import { AccountSettingsPure } from '@/components/settings';
import type { AccountSettingsPureProps } from '@/components/settings';
import type { Invitation } from 'better-auth/plugins';
import { userEvent, within } from 'storybook/test';

const mockMemberAvatar = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80" viewBox="0 0 80 80"><rect width="80" height="80" fill="#b5caf4"/><path d="M12 80a28 28 0 0 1 56 0" fill="#7268ba"/><circle cx="40" cy="34" r="20" fill="#ffe0bf"/><path d="M20 31a20 20 0 0 1 40 0q-12-3-19-13-8 10-21 13" fill="#473c55"/><circle cx="33" cy="34" r="2"/><circle cx="47" cy="34" r="2"/><path d="M34 43q6 5 12 0" fill="none" stroke="#a85863" stroke-width="2"/></svg>'
)}`;

const mockCurrentUser = {
  id: 'user-1',
  name: 'Alice Chen',
  email: 'alice@example.com',
  image: mockMemberAvatar,
};

const mockOrganization = {
  id: 'org-1',
  name: 'Acme Corp',
  slug: 'acme-corp',
  logo: null,
};

const mockLinkedAccounts = [
  { id: 'acc-1', providerId: 'github', accountId: 'gh-1', createdAt: new Date('2025-01-15') },
  { id: 'acc-2', providerId: 'google', accountId: 'g-1', createdAt: new Date('2025-02-20') },
  { id: 'acc-3', providerId: 'credential', accountId: 'cred-1', createdAt: new Date('2024-12-01') },
];

const mockMembers = [
  {
    id: 'member-1',
    userId: 'user-1',
    role: 'owner',
    user: mockCurrentUser,
  },
  {
    id: 'member-2',
    userId: 'user-2',
    role: 'admin',
    user: {
      id: 'user-2',
      name: 'Bob Smith',
      email: 'bob@example.com',
      image: null,
    },
  },
  {
    id: 'member-3',
    userId: 'user-3',
    role: 'member',
    user: {
      id: 'user-3',
      name: 'Carol Wang',
      email: 'carol@example.com',
      image: null,
    },
  },
];

const mockPendingInvitations: Invitation[] = [
  {
    id: 'inv-1',
    email: 'dave@example.com',
    role: 'member',
    status: 'pending',
    organizationId: 'org-1',
    inviterId: 'user-1',
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    teamId: null,
  },
  {
    id: 'inv-2',
    email: 'eve@example.com',
    role: 'admin',
    status: 'pending',
    organizationId: 'org-1',
    inviterId: 'user-1',
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    teamId: null,
  },
];

const noop = async () => {};
const noopInvite = async () => null;

const defaultProps: AccountSettingsPureProps = {
  currentUser: mockCurrentUser,
  organization: mockOrganization,
  role: 'owner',
  hasAdminPermission: true,
  members: mockMembers,
  pendingInvitations: [],
  onSignOut: () => {},
  onInviteMember: noopInvite,
  onRemoveMember: noop,
  onUpdateRole: noop,
  onCopyInviteLink: noop,
  onCancelInvitation: noop,
  onLeaveOrganization: noop,
  onDeleteOrganization: noop,
  onDeleteAccount: noop,
  onRenameOrganization: noop,
  getInviteLink: (inv) => `https://app.example.com/invite/${inv.id}`,
  onUpdateUserName: noop,
  onUploadAvatar: async () => 'https://example.com/avatar.png',
  linkedAccounts: mockLinkedAccounts,
  isLoadingLinkedAccounts: false,
  hasPasswordCredential: true,
  onChangePassword: noop,
  onVerifyCurrentPassword: async () => true,
  onSetupPassword: noop,
};

const meta = {
  title: 'Settings/AccountSettings',
  component: AccountSettingsPure,
  decorators: [
    (Story) => (
      <SettingsStoryProviders capabilities={['cloudAccount', 'teamSharing']}>
        <Story />
      </SettingsStoryProviders>
    ),
  ],
  parameters: {
    layout: 'fullscreen',
  },
  tags: ['autodocs'],
  args: defaultProps,
} satisfies Meta<typeof AccountSettingsPure>;

export default meta;
type Story = StoryObj<typeof meta>;

export const OwnerView: Story = {};

export const WorkspaceGeneralMerged: Story = {
  args: {
    surface: 'workspace',
    pendingInvitations: mockPendingInvitations,
  },
};

export const MemberView: Story = {
  args: {
    role: 'member',
    hasAdminPermission: false,
  },
};

export const AdminView: Story = {
  args: {
    role: 'admin',
    hasAdminPermission: true,
  },
};

export const WithPendingInvitations: Story = {
  args: {
    pendingInvitations: mockPendingInvitations,
  },
};

export const FreeMemberLimitReached: Story = {
  args: {
    surface: 'members',
    memberLimit: 3,
    memberLimitReached: true,
    onOpenBilling: () => {},
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button', { name: /invite member/i }));
  },
};

export const WithCliAuthKey: Story = {
  args: {
    canGenerateCliApiKey: true,
    cliApiKeys: [
      {
        id: 'key-1',
        name: 'Lody CLI Token',
        keyStart: 'lody_cli_',
        keyPreview: 'lody_cli_abc******123456',
        note: 'CI runner',
        source: 'manual',
        createdAt: Date.UTC(2026, 9, 1, 9, 0),
        lastRequest: Date.UTC(2026, 10, 12, 8, 0),
        expiresAt: null,
        enabled: true,
        machineIds: [],
      },
      {
        id: 'key-2',
        name: 'Lody CLI Token',
        keyStart: 'lody_cli_',
        keyPreview: 'lody_cli_xyz******654321',
        note: null,
        source: 'auto',
        createdAt: Date.UTC(2026, 9, 20, 10, 0),
        lastRequest: Date.UTC(2026, 10, 12, 7, 30),
        expiresAt: Date.UTC(2027, 1, 10, 7, 30),
        enabled: true,
        machineIds: ['machine-office-mac'],
      },
      {
        id: 'key-3',
        name: 'Lody CLI Token',
        keyStart: 'lody_cli_',
        keyPreview: 'lody_cli_pqr******987654',
        note: null,
        source: 'pairing',
        createdAt: Date.UTC(2026, 7, 2, 21, 0),
        lastRequest: Date.UTC(2026, 10, 10, 23, 0),
        expiresAt: null,
        enabled: true,
        machineIds: ['machine-home-server'],
      },
      {
        id: 'key-4',
        name: 'Lody CLI Token',
        keyStart: 'lody_cli_',
        keyPreview: 'lody_cli_def******246810',
        note: null,
        source: 'auto',
        createdAt: Date.UTC(2026, 5, 3, 12, 0),
        lastRequest: null,
        expiresAt: Date.UTC(2027, 1, 10, 0, 0),
        enabled: true,
        machineIds: ['machine-in-another-workspace'],
      },
    ],
    cliApiKeyMachineNames: new Map([
      ['machine-office-mac', 'Office MacBook'],
      ['machine-home-server', 'Home server'],
    ]),
    currentMachineId: 'machine-office-mac',
    isCreatingCliApiKey: false,
    onGenerateCliApiKey: noop,
    onCopyGeneratedCliApiKey: noop,
    onRevokeCliApiKey: noop,
  },
};

export const Loading: Story = {
  args: {
    surface: 'workspace',
    loading: true,
  },
};

export const MembersLoading: Story = {
  args: {
    surface: 'members',
    loading: true,
  },
};

export const DarkMode: Story = {
  globals: {
    theme: 'dark',
  },
};

export const DarkModeWithInvitations: Story = {
  globals: {
    theme: 'dark',
  },
  args: {
    pendingInvitations: mockPendingInvitations,
  },
};

export const OwnershipTransfer: Story = {
  args: {
    surface: 'workspace',
    workspaceOwnershipSlot: (
      <WorkspaceOwnershipTransfer
        workspaceName={mockOrganization.name}
        currentUserId={mockCurrentUser.id}
        members={mockMembers}
        onTransfer={noop}
      />
    ),
  },
};

/** An encrypted workspace owner: transfer opens the member settings; delete states
 * that encrypted content cannot be recovered. Open "删除工作区" for the confirmation. */
export const EncryptedWorkspaceDangerZone: Story = {
  args: {
    surface: 'workspace',
    encryptedWorkspace: true,
    workspaceOwnershipSlot: (
      <CompactRow
        label="转移所有权"
        helper="在「成员」页选择新所有者。转出后你会变成管理员，这次变更会记入变更记录。"
      >
        <Button variant="secondary" size="small" tone="destructive">
          转移…
        </Button>
      </CompactRow>
    ),
  },
};

/** An encrypted workspace member: leaving says what it means for this device's access. */
export const EncryptedWorkspaceMemberLeave: Story = {
  args: {
    surface: 'workspace',
    encryptedWorkspace: true,
    role: 'member',
    hasAdminPermission: false,
  },
};

export const AfterOwnershipTransfer: Story = {
  args: {
    surface: 'workspace',
    role: 'member',
    hasAdminPermission: false,
    members: mockMembers.map((member) => ({
      ...member,
      role: member.userId === 'user-2' ? 'owner' : 'member',
    })),
  },
};

const studioId = 'machine-studio' as MachineId;
const airId = 'machine-air' as MachineId;

const paneAgents = (machineId: MachineId, count: number): AgentConfigMeta[] =>
  Array.from(
    { length: count },
    (_, index) =>
      ({
        id: `${machineId}-agent-${index}`,
        machineId,
        name: index % 2 ? 'Codex' : 'Claude Code',
        cliType: 'builtin',
        agentType: index % 2 ? 'codex' : 'claude',
        env: {},
      }) as AgentConfigMeta
  );

const paneMachines: AccountMachineOverviewItem[] = [
  {
    id: studioId,
    name: 'alice-mac-studio.local',
    os: 'darwin',
    isOnline: true,
    sharedWithTeam: false,
    agents: paneAgents(studioId, 6),
    directories: Array.from({ length: 10 }, (_, index) => ({
      key: `${studioId}:dir-${index}`,
      name: `project-${index}`,
      rootPath: `/Users/alice/Code/project-${index}`,
      sharedWithTeam: false,
    })),
  },
  {
    id: airId,
    name: 'alice-macbook-air.local',
    os: 'darwin',
    isOnline: false,
    sharedWithTeam: false,
    agents: paneAgents(airId, 3),
    directories: [],
  },
];

/** A settings page as the desktop pane draws it: its scope, material and canvas. */
function DesktopPane(args: ComponentProps<typeof AccountSettingsPure>) {
  const palette = useResolvedTheme() === 'dark' ? productDarkPalette : productLightPalette;
  return (
    <div
      data-settings-surface=""
      data-testid="settings-pane"
      {...stylex.props(palette, settingsFlat, settingsSurface.canvas)}
      style={{ width: 860, minHeight: '100vh', paddingInline: 32, paddingBlock: 24 }}
    >
      <AccountSettingsPure {...args} />
    </div>
  );
}

/** Settings > Account in the desktop pane: profile, connected accounts, machines, tokens. */
export const DesktopPaneAccount: Story = {
  args: {
    onConnectAccount: noop,
    canGenerateCliApiKey: true,
    cliApiKeys: [
      {
        id: 'key-1',
        name: 'Lody CLI Token',
        keyStart: 'lody_cli_',
        keyPreview: 'lody_cli_abc******123456',
        note: 'CI runner',
        source: 'manual',
        createdAt: Date.UTC(2026, 8, 20, 9, 30),
        lastRequest: Date.UTC(2026, 8, 25, 18, 5),
        expiresAt: null,
        enabled: true,
      },
    ],
    onGenerateCliApiKey: noop,
    onRevokeCliApiKey: noop,
    accountMachinesSlot: (
      <AccountMachinesOverviewView
        items={paneMachines}
        currentMachineId={studioId}
        onManageMachine={() => {}}
      />
    ),
  },
  render: (args) => <DesktopPane {...args} />,
};

/** Settings > General (the workspace) in the desktop pane, with a pending invitation. */
export const DesktopPaneWorkspace: Story = {
  args: {
    surface: 'workspace',
    pendingInvitations: mockPendingInvitations,
  },
  render: (args) => <DesktopPane {...args} />,
};

/** Settings > General for a solo encrypted workspace in the desktop pane: the security
 * entry is the page's first section, on the same column as Workspace and Members. */
export const DesktopPaneEncryptedWorkspace: Story = {
  args: {
    surface: 'workspace',
    encryptedWorkspace: true,
    hasAdminPermission: false,
    members: mockMembers.slice(0, 1),
    workspaceSecuritySlot: (
      <E2eeSecurityPanel
        state={{
          epoch: 1,
          rotationRequired: false,
          updatePending: false,
          mayRotate: true,
          devices: [],
        }}
        onUpdate={() => {}}
        onRetry={() => {}}
        onOpen={() => {}}
      />
    ),
    workspaceOwnershipSlot: (
      <CompactRow
        label="转移所有权"
        helper="在「成员」页选择新所有者。转出后你会变成管理员，这次变更会记入变更记录。"
      >
        <Button variant="secondary" size="small" tone="destructive">
          转移…
        </Button>
      </CompactRow>
    ),
  },
  render: (args) => <DesktopPane {...args} />,
};
