import { text as uiText } from '@lody/ui/tokens/scales.stylex';
import { colors as uiColors } from '@lody/ui/tokens/colors.stylex';
import * as stylex from '@stylexjs/stylex';
import type { Meta, StoryObj } from '@storybook/react';
import { expect, userEvent, within } from 'storybook/test';
import { useMemo, type ReactNode } from 'react';
import type { E2eeAutomaticPairingState, E2eeWorkspaceRuntime } from '@lody/platform';
import {
  E2eeAutomaticPairingInbox,
  E2eeAutomaticPairingPage,
  E2eeDeviceRequestsButton,
} from '@/components/pages/e2ee-automatic-pairing';
import { E2eeAddDeviceCard } from '@/components/pages/e2ee-instant-qr';
import { ForceDesktopLayoutProvider, ForceMobileLayoutProvider } from '@/hooks/use-mobile';

/** Synthetic one-time code; this preview never signs a request under it. */
const SYNTHETIC_PAIRING = '50M6-HA79-55MT-KTHA-DANE-PAVB-NF38';

function Layout({ form, children }: { form: 'phone' | 'desktop'; children: ReactNode }) {
  return form === 'phone' ? (
    <ForceMobileLayoutProvider force>{children}</ForceMobileLayoutProvider>
  ) : (
    <ForceDesktopLayoutProvider>{children}</ForceDesktopLayoutProvider>
  );
}

/** Production components over a synthetic capability; never performs cryptographic approval. */
function Preview({
  mode,
  backup = false,
  access,
  removal = 'removed',
  form = 'phone',
  browser = false,
  severalWorkspaces = false,
}: {
  mode:
    | 'awaiting'
    | 'waiting'
    | 'expired'
    | 'syncing'
    | 'revoked'
    | 'removed'
    | 'approval'
    | 'previous'
    | 'addDevice';
  /** This host can restore from a backup: "Can't approve on another device?" offers it first. */
  backup?: boolean;
  /** The account role the lost-access steps read; absent hides the way out. */
  access?: 'owner' | 'member';
  /** How the synthetic server answers a deletion or leave. */
  removal?: 'removed' | 'pending' | 'not-owner' | 'billing';
  /** Phones scan codes; computers show them and take typed codes. */
  form?: 'phone' | 'desktop';
  /** A browser host: the person confirms this is their own device before anything starts. */
  browser?: boolean;
  /** The request names several workspaces this device can approve. */
  severalWorkspaces?: boolean;
}) {
  const runtime = useMemo(() => {
    const state: E2eeAutomaticPairingState & { requestId: string } = {
      id: 'synthetic-only',
      workspaceId: 'preview',
      workspaceName: 'Lody Design',
      deviceName: 'iPhone 16 Pro · iOS 26.1',
      requestId: 'synthetic-request',
      pairingString: mode === 'awaiting' ? null : SYNTHETIC_PAIRING,
      phase:
        mode === 'approval' || mode === 'previous' || mode === 'addDevice'
          ? 'waiting'
          : mode === 'awaiting'
            ? 'preparing'
            : mode,
      expiresAt: Date.now() + 600_000,
    };
    let terminal = false;
    let verified = false;
    let previous = mode === 'previous';
    return {
      automaticPairingState: async () => {
        if (previous)
          throw Object.assign(new Error('e2ee_pairing-elsewhere'), { code: 'pairing-elsewhere' });
        return { ...state };
      },
      accountPairingRequest: async () => ({
        lookupId: 'a1'.repeat(16),
        direction: 'approver-shows',
        pairingString: null,
        status: previous ? 'waiting' : 'expired',
        expiresAt: state.expiresAt,
        workspaces: [{ workspaceId: 'preview', name: 'Lody Design', state: 'pending' }],
      }),
      restartAutomaticPairing: async () => {
        previous = false;
        return { ...state };
      },
      startAutomaticPairing: async () => {
        state.phase = 'waiting';
        return { ...state };
      },
      cancelAutomaticPairing: async () => {
        terminal = true;
        state.phase = 'cancelled';
      },
      pendingAutomaticPairing: async () => {
        if (terminal) return [];
        return [review()];
      },
      // Enter SYNTHETIC_PAIRING (the code the new device shows) to see the workspaces;
      // any other well-formed code belongs to no request.
      verifyAutomaticPairingCode: async (_id: string, code: string) => {
        if (code.replace(/[\s-]/g, '') !== SYNTHETIC_PAIRING.replace(/-/g, ''))
          throw Object.assign(new Error('e2ee_pairing-code-mismatch'), {
            code: 'pairing-code-mismatch',
          });
        verified = true;
        return review();
      },
      approveAutomaticPairing: async () => {
        terminal = true;
      },
      declineAutomaticPairing: async () => {
        terminal = true;
      },
      requestAccountPairing: async () => ({
        direction: 'approver-shows',
        pairingString: null,
        status: 'waiting',
        expiresAt: state.expiresAt,
        workspaces: [{ workspaceId: 'preview', name: 'Lody Design', state: 'pending' }],
      }),
      accountPairingCode: async () => ({
        pairingString: SYNTHETIC_PAIRING,
        expiresAt: Date.now() + 600_000,
      }),
      // No request ever arrives under the synthetic code, so nothing is signed.
      inspectAccountPairing: async () => null,
      approveAccountPairing: async () => ({ workspaces: [] }),
      ...(browser ? { requirePersonalComputer: true } : {}),
    } as unknown as E2eeWorkspaceRuntime;
    function review() {
      const { pairingString: _approverNeverSeesIt, ...announced } = state;
      return {
        ...announced,
        deviceName: verified ? 'iPhone 16 Pro · iOS 26.1' : 'Lody iOS',
        ...(verified
          ? {
              workspaces: severalWorkspaces
                ? [
                    { workspaceId: 'preview', name: 'Lody Design' },
                    { workspaceId: 'platform', name: 'Platform' },
                    { workspaceId: 'archive', name: 'Archive' },
                  ]
                : [{ workspaceId: 'preview', name: 'Lody Design' }],
            }
          : {}),
      };
    }
  }, [mode, browser, severalWorkspaces]);
  if (mode === 'addDevice')
    return (
      <Layout form={form}>
        <div {...stylex.props(previewStyles.glyph)}>
          <E2eeAddDeviceCard runtime={runtime} />
        </div>
      </Layout>
    );
  return <Layout form={form}>{body(mode, runtime, backup, access, removal)}</Layout>;
}
function body(
  mode: string,
  runtime: E2eeWorkspaceRuntime,
  backup: boolean,
  access: 'owner' | 'member' | undefined,
  removal: 'removed' | 'pending' | 'not-owner' | 'billing'
) {
  return mode === 'approval' ? (
    <E2eeAutomaticPairingInbox runtime={runtime}>
      <div {...stylex.props(themeStyles.copy)}>
        <header {...stylex.props(themeStyles.row)}>
          <span {...stylex.props(themeStyles.layout)}>Lody Design</span>
          <E2eeDeviceRequestsButton />
        </header>
        <main {...stylex.props(previewStyles.glyph2)}>
          <h1 {...stylex.props(previewStyles.copy)}>设备授权预览</h1>
          <p {...stylex.props(themeStyles.hint)}>
            此处为合成数据；审批不会连接账号或授予真实权限。
          </p>
        </main>
      </div>
    </E2eeAutomaticPairingInbox>
  ) : (
    <E2eeAutomaticPairingPage
      runtime={runtime}
      workspaceId="preview"
      onJoined={() => {}}
      onBack={() => {}}
      onManual={() => {}}
      {...(access
        ? {
            lostAccess: {
              workspaceName: 'Lody Design',
              accountRole: access,
              ...(backup
                ? {
                    recovery: {
                      passkeyAvailable: true,
                      restore: async () => ({
                        outcome: 'restored' as const,
                        results: [
                          { workspaceId: 'preview', name: 'Lody Design', outcome: 'Committed' },
                          { workspaceId: 'platform', name: 'Platform', outcome: 'Committed' },
                          { workspaceId: 'archive', name: 'Archive', outcome: 'Failed' },
                        ],
                      }),
                      onRecovered: () => {},
                    },
                  }
                : {}),
              removal: {
                submit: () =>
                  removal === 'removed'
                    ? Promise.resolve()
                    : removal === 'pending'
                      ? new Promise<void>(() => {})
                      : Promise.reject(
                          removal === 'billing'
                            ? { status: 500, message: 'Workspace has an active subscription.' }
                            : { status: 403, message: 'Forbidden' }
                        ),
                listed: async () => removal !== 'removed',
                refresh: () => {},
              },
              onBackToWorkspaces: () => {},
              onRemoved: () => {},
            },
          }
        : {})}
    />
  );
}
const meta = {
  title: 'Pages/E2eeAutomaticPairing',
  component: Preview,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Preview>;
export default meta;
type Story = StoryObj<typeof meta>;
/** The request is being prepared; its pairing code appears in a moment. */
export const PhoneAwaitingDevice: Story = { args: { mode: 'awaiting' } };
export const PhoneWaiting: Story = { args: { mode: 'waiting' } };
/** A new computer shows its pairing code, and the same code as a QR a phone can scan. */
export const DesktopNewDevice: Story = { args: { mode: 'waiting', form: 'desktop' } };
/** Open "无法在其他设备上批准？": restore first, then "我没有设置过备份" → owner deletion. */
export const PhoneWaitingWithBackup: Story = {
  args: { mode: 'waiting', backup: true, access: 'owner' },
};
/** Desktop owner without a backup host: the steps start at deletion; type the name to submit. */
export const DesktopOwnerLostAccess: Story = {
  args: { mode: 'waiting', form: 'desktop', access: 'owner' },
};
/** Expanded owner workspace deletion confirmation dialog when all devices are lost. */
export const LostAccessDeleteConfirm: Story = {
  args: { mode: 'waiting', form: 'desktop', access: 'owner' },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(await canvas.findByTestId('e2ee-lost-access-entry'));
    const body = within(document.body);
    await userEvent.click(await body.findByTestId('e2ee-lost-access-delete'));
    await expect(await body.findByTestId('e2ee-lost-access-confirm')).toBeVisible();
  },
};
/** A non-owner sees leave instead of delete. */
export const DesktopMemberLostAccess: Story = {
  args: { mode: 'waiting', form: 'desktop', access: 'member' },
};
/** A deletion the server never answers: slow notice at 10 s, unknown at 30 s. */
export const DesktopOwnerDeletionUnanswered: Story = {
  args: { mode: 'waiting', form: 'desktop', access: 'owner', removal: 'pending' },
};
/** The server refuses on billing grounds; nothing changed. */
export const DesktopOwnerDeletionBillingRefused: Story = {
  args: { mode: 'waiting', form: 'desktop', access: 'owner', removal: 'billing' },
};
export const PhoneExpired: Story = { args: { mode: 'expired' } };
export const PhoneSyncing: Story = { args: { mode: 'syncing' } };
/** Another device revoked this one: it offers pairing again, never "approved". */
export const PhoneRevoked: Story = { args: { mode: 'revoked' } };
/** The member was removed: only a new invitation helps. */
export const PhoneRemoved: Story = { args: { mode: 'removed' } };
/** Open “Restart this device’s previous pairing” to inspect its confirmation. */
export const PhonePreviousRequest: Story = { args: { mode: 'previous' } };
/** A computer approving: type or paste the new device's pairing code. */
export const DeviceApproval: Story = { args: { mode: 'approval', form: 'desktop' } };
/** A phone approving: type the code, or scan the new screen instead of typing. */
export const DeviceApprovalOnPhone: Story = { args: { mode: 'approval' } };
/** Once the code is checked, the request names three workspaces: all are ticked, and the
 * requested one stays ticked. Enter the synthetic code to see them. */
export const DeviceApprovalSeveralWorkspaces: Story = {
  args: { mode: 'approval', form: 'desktop', severalWorkspaces: true },
};
/** The same choice on a phone. */
export const DeviceApprovalSeveralWorkspacesOnPhone: Story = {
  args: { mode: 'approval', severalWorkspaces: true },
};
/** The code of the new device is checked, so its workspaces can be chosen. */
export const DeviceApprovalCodeChecked: Story = {
  ...DeviceApprovalSeveralWorkspaces,
  play: async () => {
    const body = within(document.body);
    await userEvent.type(await body.findByTestId('e2ee-approval-code'), SYNTHETIC_PAIRING);
    await userEvent.click(body.getByTestId('e2ee-approval-check'));
    await expect(await body.findByTestId('e2ee-approval-authorize')).toBeVisible();
  },
};
/** A phone browser: confirm this is your own device, then request access. */
export const PhoneBrowserConsent: Story = { args: { mode: 'awaiting', browser: true } };
/** The add-device card of Settings > Encryption. */
export const AddDeviceCard: Story = { args: { mode: 'addDevice', form: 'desktop' } };

const themeStyles = stylex.create({
  copy: { minHeight: '100dvh', backgroundColor: uiColors.background, color: uiColors.label },
  row: {
    display: 'flex',
    height: 'calc(var(--spacing) * 16)',
    alignItems: 'center',
    gap: 'calc(var(--spacing) * 6)',
    paddingInline: 'calc(var(--spacing) * 6)',
  },
  layout: { fontWeight: 600 },
  hint: { marginTop: 'calc(var(--spacing) * 3)', color: uiColors.secondaryLabel },
});

const previewStyles = stylex.create({
  glyph: { marginInline: 'auto', maxWidth: '36rem', padding: 'calc(var(--spacing) * 8)' },
  glyph2: { marginInline: 'auto', maxWidth: '42rem', padding: 'calc(var(--spacing) * 8)' },
  copy: { fontSize: uiText.headlineSize, lineHeight: uiText.headlineLeading, fontWeight: 500 },
});
