import ledgerVector from '../../../e2ee-core/test/ledger-v2-vector.json';
import type { Meta, StoryObj } from '@storybook/react';
import { expect, fn, userEvent, within } from 'storybook/test';
import { useState } from 'react';
import { E2eeLedgerAudit } from '@/components/pages/e2ee-ledger-audit';
import { E2eeWorkspaceControlPage } from '@/components/pages/e2ee-workspace-control-page';
import type { E2eeDeviceNote } from '@lody/shared/e2ee-device-notes';
import { ledgerOverview } from '@/lib/e2ee-ledger-overview';
import { appendLedgerHistory, type VerifiedLedgerHistory } from '@/lib/e2ee-ledger-history';

// Synthetic ledger v2 vector signed by fixed test keys. No user history or private device key.
const genesisHash = ledgerVector.genesis.recordHash;
const page = {
  workspaceId: 'synthetic-workspace',
  genesisHash,
  checkpoint: { headHash: genesisHash, length: 1 },
  startIndex: 0,
  position: 'p1:synthetic-workspace:1:offset:0',
  nextCursor: null,
  recordsHex: ledgerVector.records.slice(0, 1),
};
const meta = {
  title: 'Pages/EncryptedWorkspace',
  component: E2eeWorkspaceControlPage,
  parameters: { layout: 'fullscreen' },
  args: {
    workspaceId: page.workspaceId,
    genesisHash,
    history: null,
    loading: false,
    failure: null,
    diagnostics: () => '{}',
    onRepairLocal: () => {},
    onResetProgress: () => {},
    onLoadMore: fn(),
    onRefresh: fn(),
    onBack: fn(),
  },
} satisfies Meta<typeof E2eeWorkspaceControlPage>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Loading: Story = { args: { loading: true } };
export const Failed: Story = {
  args: { failure: { kind: 'server', code: 'bad-signature', position: 1 } },
};
export const DesktopApprovalRequired: Story = {
  args: { failure: { kind: 'approval-required', code: 'approval-required' } },
};
export const ApprovedDevice: Story = { args: { onOpen: fn() } };
export const ProgressConflict: Story = {
  args: { failure: { kind: 'progress-conflict', code: 'rolled-back' } },
};
export const IdentityConflict: Story = {
  args: { failure: { kind: 'identity-conflict', code: 'pin-mismatch' } },
};
export const Unsupported: Story = { args: { unavailable: true } };
export const VerifiedLocalGenesis: Story = {
  args: {
    history: appendLedgerHistory(null, page, {
      workspaceId: page.workspaceId,
      genesisHash,
      localPin: genesisHash,
    }),
  },
};
// Right after creation on the creating device: the getting-started list leads the overview.
export const GettingStarted: Story = {
  args: { ...VerifiedLocalGenesis.args, workspaceName: 'Cipher Lab', recoveryReady: false },
};
export const UnconfirmedGenesis: Story = {
  args: {
    history: appendLedgerHistory(null, page, {
      workspaceId: page.workspaceId,
      genesisHash,
      localPin: null,
    }),
  },
};

// Synthetic multi-operation ledger: the independently generated ledger v2 vector
// (packages/e2ee-core/test/ledger-v2-vector.json), signed by fixed test keys.
const vectorGenesis = ledgerVector.genesis.recordHash;
const vectorRecords: readonly string[] = ledgerVector.records;
const vectorHashes: readonly string[] = ledgerVector.recordHashes;
/** A verified history of the vector's first `count` records. */
const vectorHistory = (count: number, workspaceId = 'synthetic-team-workspace') =>
  appendLedgerHistory(
    null,
    {
      workspaceId,
      genesisHash: vectorGenesis,
      checkpoint: { headHash: vectorHashes[count - 1]!, length: count },
      startIndex: 0,
      position: `p1:${workspaceId}:${count}:offset:0`,
      nextCursor: null,
      recordsHex: vectorRecords.slice(0, count),
    },
    { workspaceId, genesisHash: vectorGenesis, localPin: vectorGenesis }
  );
// Synthetic profile keyed by the vector creator's crypto user ID, never account authority.
const teamProfiles = {
  memberProfiles: new Map([[ledgerVector.genesis.userId, { name: 'Alex Chen' }]]),
};
// Admissions, roles, devices, a machine replacement, a revocation with rotation,
// an abandoned epoch and a readmitted machine (vector positions 0-14).
export const TeamHistory: Story = {
  args: {
    workspaceId: 'synthetic-team-workspace',
    genesisHash: vectorGenesis,
    ...teamProfiles,
    history: vectorHistory(15),
  },
};
// The same history in an open workspace whose devices have notes; some have no time or note.
export const TeamHistoryWithDeviceNotes: Story = {
  args: {
    ...TeamHistory.args,
    workspaceName: 'Cipher Lab',
    initialTab: 'security',
    deviceNotes: new Map(
      ledgerOverview(vectorHistory(15)).events.flatMap(
        (event, index): [string, E2eeDeviceNote][] => {
          if (event.type !== 'admitDevice' && event.type !== 'admitMember') return [];
          const at = Date.UTC(2026, 11, 10, 11, 47 + index);
          if (event.type === 'admitMember')
            return [[event.device, { label: 'Chrome · Windows', approvedAt: at }]];
          return event.kind === 'machine'
            ? [[event.device, { label: 'build-01 · Ubuntu 24.04.1 LTS' }]]
            : event.kind === 'personal'
              ? [[event.device, { label: 'iPhone 16 Pro · iOS 26.1', approvedAt: at }]]
              : [];
        }
      )
    ),
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(await within(canvasElement).findByTestId('e2ee-history-toggle'));
  },
};
// A phone that just received its keys: the full team history, ready to open.
export const TeamHistoryReadyToOpen: Story = {
  args: { ...TeamHistory.args, onOpen: fn() },
};

// Real signed records through the vector's member admissions; the native callbacks
// are synthetic in this preview.
export const OwnerMemberControls: Story = {
  args: {
    workspaceId: 'synthetic-workspace',
    genesisHash: vectorGenesis,
    history: vectorHistory(6, 'synthetic-workspace'),
    ...teamProfiles,
    memberManagement: { actorRole: 'owner', remove: fn(), setRole: fn() },
  },
};

// The first key update after a member change fails and the retry succeeds.
export const RemovalKeyUpdateFailed: Story = {
  args: { ...OwnerMemberControls.args, workspaceName: 'Cipher Lab', initialTab: 'members' },
  render: function Render(args) {
    const [history, setHistory] = useState<VerifiedLedgerHistory>(() =>
      vectorHistory(4, 'synthetic-workspace')
    );
    const [failures, setFailures] = useState(1);
    return (
      <E2eeWorkspaceControlPage
        {...args}
        history={history}
        memberManagement={{
          actorRole: 'owner',
          remove: async () => setHistory(vectorHistory(6, 'synthetic-workspace')),
          setRole: async () => {},
          rotate: async () => {
            if (failures > 0) {
              setFailures(failures - 1);
              throw new Error('e2ee_restart-required');
            }
          },
        }}
      />
    );
  },
};

// The vector after a device revocation: the ledger asks for a new workspace key.
const keyReplacement = (rotate: () => Promise<void>): Story['args'] => ({
  ...TeamHistory.args,
  workspaceName: 'Cipher Lab',
  history: vectorHistory(10),
  memberManagement: { actorRole: 'owner', remove: fn(), setRole: fn(), rotate },
});
const replaceKey: Story['play'] = async ({ canvasElement }) => {
  await userEvent.click(await within(canvasElement).findByTestId('e2ee-rotation-required-rotate'));
};
export const KeyReplacementRequired: Story = { args: keyReplacement(fn()) };
export const KeyReplacementRunning: Story = {
  args: keyReplacement(() => new Promise(() => {})),
  play: replaceKey,
};
export const KeyReplacementFailed: Story = {
  args: keyReplacement(async () => {
    throw Object.assign(new Error('Connection interrupted'), { code: 'network' });
  }),
  play: replaceKey,
};

export const CustodyLocked: Story = {
  args: { failure: { kind: 'custody-locked', code: 'locked' } },
};
export const IdentityLost: Story = {
  args: { failure: { kind: 'local-identity', code: 'missing' } },
};
export const UpdateRequired: Story = {
  args: { failure: { kind: 'upgrade', code: 'capability' }, onCheckForUpdates: fn() },
};
export const CustodyIndeterminate: Story = {
  args: { failure: { kind: 'custody-indeterminate', code: 'indeterminate' } },
};

// The console as Settings opens it: the same frame inside a 1000×760 dialog.
export const ConsoleInSettings: Story = {
  args: { ...TeamHistory.args, workspaceName: 'Cipher Lab', presentation: 'modal' },
  render: (args) => (
    <div style={{ width: 1000, height: 760, margin: 24, borderRadius: 16, overflow: 'hidden' }}>
      <E2eeWorkspaceControlPage {...args} />
    </div>
  ),
};
// A member without administrator permission: same tabs, one sentence instead of controls.
export const MemberView: Story = {
  args: {
    ...TeamHistory.args,
    workspaceName: 'Cipher Lab',
    memberRole: 'member',
    initialTab: 'members',
  },
};
export const OwnerMembersTab: Story = {
  args: { ...OwnerMemberControls.args, workspaceName: 'Cipher Lab', initialTab: 'members' },
};
export const MemberRemoveConfirm: Story = {
  args: { ...OwnerMembersTab.args },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByTestId('e2ee-member-manage'));
    const body = within(document.body);
    await userEvent.click(await body.findByTestId('e2ee-member-remove'));
    await expect(await body.findByTestId('e2ee-member-remove-dialog')).toBeVisible();
  },
};
export const OwnershipTransferConfirm: Story = {
  args: {
    ...OwnerMembersTab.args,
    memberManagement: {
      actorRole: 'owner',
      remove: fn(),
      setRole: fn(),
      transfer: fn(),
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByTestId('e2ee-member-manage'));
    const body = within(document.body);
    await userEvent.click(await body.findByTestId('e2ee-member-transfer'));
    await expect(await body.findByTestId('e2ee-member-transfer-dialog')).toBeVisible();
  },
};
export const LedgerAuditRunning: Story = {
  render: () => (
    <div style={{ padding: 24 }}>
      <E2eeLedgerAudit
        workspaceId={page.workspaceId}
        history={VerifiedLocalGenesis.args!.history!}
        read={() => new Promise(() => {})}
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    await expect(await canvas.findByRole('status')).toBeVisible();
  },
};
export const LedgerAuditFailed: Story = {
  render: () => (
    <div style={{ padding: 24 }}>
      <E2eeLedgerAudit
        workspaceId={page.workspaceId}
        history={VerifiedLocalGenesis.args!.history!}
        read={async () => {
          throw new Error('e2ee_audit_failed');
        }}
      />
    </div>
  ),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(canvas.getByRole('button'));
    await expect(await canvas.findByRole('alert')).toBeVisible();
  },
};
export const SecurityCodeTab: Story = {
  args: { ...TeamHistory.args, workspaceName: 'Cipher Lab', initialTab: 'security' },
};
export const MobileMenu: Story = {
  args: { ...TeamHistory.args, workspaceName: 'Cipher Lab', initialMobileView: 'menu' },
};
