import type { Meta, StoryObj } from '@storybook/react';
import { Provider } from 'jotai';
import { useState } from 'react';
import { userEvent, within } from 'storybook/test';
import type { E2eeMemberOffer, E2eeMemberReplies } from '@lody/cloud-api';
import { computeMemberJoinRequestMac, memberSafetyNumber } from '@lody/e2ee-client/member';
import {
  createLocalPlatformProvider,
  createStaticStore,
  type E2eeMemberKeyDelivery,
  type E2eeWorkspaceRuntime,
} from '@lody/platform';
import { PlatformContext } from '@lody/platform/react';
import { Toast } from '@lody/ui';
import { E2eeJoinRequestNotice } from '@/components/e2ee-join-request-notice';
import { E2eeJoinRequests } from '@/components/e2ee-join-requests';
import { E2eeMemberJoin } from '@/components/pages/e2ee-member-join';
import { E2eeTeamSettings } from '@/components/settings/e2ee-team-settings';
import { WorkspaceAdmissionGate } from '@/components/workspace-admission-gate';
import { saveMemberInviteLink } from '@/lib/e2ee-member-offer';
import { cacheWorkspaceInfo } from '@/lib/local-storage-cache';
import { toastManager } from '@/lib/toast';
import ledgerVector from '../../../e2ee-core/test/ledger-v2-vector.json';
/** Lin's device. Like the workspace, it comes from the independent ledger test vector. */
const joining = ledgerVector.possessions.find(({ kind }) => kind === 'member-join')!;
const offer: E2eeMemberOffer = {
  version: 2,
  workspaceId: 'synthetic-team',
  genesisHash: ledgerVector.genesis.recordHash,
  genesisRecordHex: ledgerVector.records[0],
  endorser: '22'.repeat(32),
  token: '33'.repeat(32),
  mode: 'email',
  expiresAt: Date.now() + 47 * 60 * 60 * 1000,
  checkpointPosition: 0,
  checkpointHash: ledgerVector.genesis.recordHash,
};
const linkOffer = { ...offer, token: '77'.repeat(32), mode: 'link' as const };
const linkSecret = 'c3ludGhldGljLXNlY3JldA';
const request = {
  id: 'synthetic-request',
  workspaceId: offer.workspaceId,
  accountId: 'synthetic-account',
  keyPackageHex: JSON.stringify({
    version: 2,
    evidenceHex: joining.evidenceHex,
    credentialHash: 'cc'.repeat(32),
    bindingSignature: 'dd'.repeat(96),
  }),
  signingPublicKey: '44'.repeat(32),
  requestId: '55'.repeat(16),
  source: 'email' as const,
  state: 'pending' as const,
  expiresAt: offer.expiresAt,
  offer,
};
const preview = {
  status: 'available' as const,
  offer: linkOffer,
  genesisRecordHex: ledgerVector.records[0],
  workspaceName: 'Acme',
  workspaceSlug: 'acme',
  recipientEmailMasked: null,
  matchesRecipient: null,
};
const press = async (name: string) =>
  userEvent.click(await within(document.body).findByRole('button', { name }));

/** Lin, who was invited, in the Lody app. `parameters.host` opens the link elsewhere. */
const meta = {
  title: 'Components/E2eeTeamJoining',
  component: E2eeMemberJoin,
  args: {
    offer: linkOffer,
    linkSecret,
    accountId: 'lin',
    email: 'lin@example.com',
    emailVerified: true,
    preview,
    runtime: {
      prepareMemberJoin: async () => request,
      pendingMemberJoin: async () => null,
      claimMemberJoin: async () => ({ ready: false, state: 'pending' }),
      cancelPendingMemberJoin: async () => ({ state: 'cancelled' }),
    },
    onSignInRequested: () => {},
    onEmailVerificationRequested: () => {},
    onSendEmailVerification: async () => {},
    onCheckEmailVerified: async () => {},
    onSwitchAccountRequested: () => {},
    onWorkspaceRequested: () => {},
    onHomeRequested: () => {},
    onRetryPreview: () => {},
  },
  parameters: { layout: 'fullscreen' },
  decorators: [
    (Story) => (
      <Provider>
        <Story />
        <Toast.Provider manager={toastManager} />
      </Provider>
    ),
  ],
  beforeEach: ({ parameters }) => {
    toastManager.close();
    for (const key of Object.keys(sessionStorage))
      if (key.endsWith(linkOffer.token)) sessionStorage.removeItem(key);
    if (parameters.host === 'android')
      Object.defineProperty(navigator, 'userAgent', {
        configurable: true,
        value: 'Mozilla/5.0 (Linux; Android 16; Pixel 10)',
      });
    else if (parameters.host !== 'browser') {
      window.__LODY_ELECTRON__ = true;
      window.ipc = { invoke: async () => undefined, on: () => () => {}, send: () => {} };
    }
    return () => {
      delete window.__LODY_ELECTRON__;
      delete window.ipc;
      Reflect.deleteProperty(navigator, 'userAgent');
    };
  },
} satisfies Meta<typeof E2eeMemberJoin>;
export default meta;
type Story = StoryObj<typeof meta>;
/** This device asked already; `claim` is what Lody answers about it. */
const asked = (claim: () => Promise<{ ready: boolean; state: string }>) => ({
  ...meta.args.runtime,
  pendingMemberJoin: async () => ({
    offer: linkOffer,
    requestId: request.requestId,
    safetyNumber: memberSafetyNumber(request.keyPackageHex),
  }),
  claimMemberJoin: claim,
});

export const JoinAsk: Story = {};
export const JoinWaiting: Story = { args: { runtime: asked(meta.args.runtime.claimMemberJoin) } };
export const JoinWaitingOffline: Story = {
  args: {
    runtime: asked(async () => {
      throw new Error('Failed to fetch');
    }),
  },
};
/** A host that names no safety number: there is no code to read out. */
export const JoinWaitingWithoutCode: Story = {
  args: {
    runtime: {
      ...meta.args.runtime,
      pendingMemberJoin: async () => ({ offer: linkOffer, requestId: request.requestId }),
    },
  },
};
export const JoinCancelled: Story = {
  args: JoinWaiting.args,
  play: () => press('Cancel my request'),
};
export const JoinCancelFailed: Story = {
  args: {
    runtime: {
      ...asked(meta.args.runtime.claimMemberJoin),
      cancelPendingMemberJoin: async () => {
        throw new Error('Failed to fetch');
      },
    },
  },
  play: () => press('Cancel my request'),
};
let allowed = false;
/** Allowed before the cancellation arrived. */
export const JoinCancelledTooLate: Story = {
  args: {
    runtime: {
      ...asked(async () => ({ ready: false, state: allowed ? 'committed' : 'pending' })),
      cancelPendingMemberJoin: async () => {
        allowed = true;
        return { state: 'committed' };
      },
    },
  },
  play: () => press('Cancel my request'),
};
/** The message comes with the hint after 20 seconds. */
export const JoinKey: Story = {
  args: { runtime: asked(async () => ({ ready: false, state: 'committed' })) },
};
/** Usually passes by itself: something else asked first, or the link was opened again. */
export const JoinReady: Story = {
  args: { runtime: asked(async () => ({ ready: true, state: 'committed' })) },
};
/** After “Don’t allow”. */
export const JoinNewLink: Story = {
  args: { runtime: asked(async () => ({ ready: false, state: 'rejected' })) },
};
/** With the link of a request that was cancelled. */
export const JoinLinkSpent: Story = {
  args: {
    runtime: {
      ...meta.args.runtime,
      prepareMemberJoin: async () => {
        throw Object.assign(new Error('conflict'), { code: 'conflict' });
      },
    },
  },
  play: () => press('Accept invitation'),
};
/** With an old link. */
export const JoinLinkExpired: Story = { args: { preview: { status: 'unavailable' } } };
/** The part of the link that only the inviter's device can check is gone. */
export const JoinLinkIncomplete: Story = { args: { linkSecret: undefined } };
/** The workspace grew past what this link can prove. */
export const JoinNewerLink: Story = {
  args: {
    runtime: asked(async () => {
      throw Object.assign(new Error('snapshot-budget-exceeded'), {
        code: 'snapshot-budget-exceeded',
      });
    }),
  },
};
export const JoinBrowser: Story = { parameters: { host: 'browser' } };
export const JoinBrowserConsent: Story = {
  parameters: { host: 'browser' },
  play: () => press('Use this browser instead'),
};
export const JoinAndroid: Story = { parameters: { host: 'android' } };
export const JoinElsewhere: Story = {
  args: { runtime: undefined },
  parameters: { host: 'android' },
};
export const JoinSignIn: Story = {
  args: { accountId: null, email: undefined, emailVerified: undefined },
};
export const JoinSignInForEmail: Story = {
  args: {
    ...JoinSignIn.args,
    offer,
    linkSecret: undefined,
    preview: { ...preview, offer, recipientEmailMasked: 'l***@example.com' },
  },
};
export const JoinVerifyEmail: Story = { args: { emailVerified: false } };
export const JoinInbox: Story = {
  args: { emailVerified: false },
  play: () => press('Send the email'),
};
export const JoinWrongEmail: Story = {
  args: {
    ...JoinSignInForEmail.args,
    accountId: 'lin',
    email: 'lin.xiao@another-company.example',
    emailVerified: true,
    preview: {
      ...preview,
      offer,
      recipientEmailMasked: 'l***@example.com',
      matchesRecipient: false,
    },
  },
};
/** This device still asks with another invitation. */
export const JoinPrevious: Story = {
  args: {
    runtime: {
      ...meta.args.runtime,
      pendingMemberJoin: async () => ({ offer, requestId: request.requestId }),
    },
  },
};
export const JoinAlreadyMember: Story = {
  args: { alreadyMember: true, alreadyMemberSlug: 'acme' },
};
export const JoinUpdate: Story = { args: { initialUpgradeRequired: true } };
export const JoinUnreachable: Story = {
  args: { preview: undefined, previewError: new Error('Failed to fetch') },
};
/** Names as long as people make them. */
export const JoinLongNames: Story = {
  args: {
    email: 'jordan.with.a.long.address@engineering.example.com',
    preview: { ...preview, workspaceName: 'International Research and Development Collective' },
    runtime: JoinWaiting.args?.runtime,
  },
};

const billedSeat: E2eeMemberReplies['pending']['seatPreview'] = {
  status: 'billed',
  interval: 'month',
  unitAmount: 2000,
  proratedAmount: 973,
  currentPeriodEnd: Date.now() + 14 * 24 * 60 * 60 * 1000,
  invoiceAt: Date.now() + 14 * 24 * 60 * 60 * 1000,
  seatCount: 2,
  nextSeatCount: 3,
  nextRenewalAmount: 6000,
  currency: 'usd',
};
const lin: E2eeMemberReplies['pending']['items'][number] = {
  ...request,
  offer: linkOffer,
  source: 'link',
  applicantName: 'Lin Xiao',
  applicantEmail: 'lin@example.com',
  requestMac: computeMemberJoinRequestMac({
    linkSecret,
    workspaceId: linkOffer.workspaceId,
    genesisHash: linkOffer.genesisHash,
    token: linkOffer.token,
    keyPackageHex: request.keyPackageHex,
  }),
};
const jordan: typeof lin = {
  ...lin,
  requestId: '66'.repeat(16),
  requestMac: undefined,
  applicantName: 'Jordan with a much longer display name than most',
  applicantEmail: 'jordan.with.a.long.address@engineering.example.com',
};
const sam: typeof lin = {
  ...lin,
  requestId: '99'.repeat(16),
  applicantName: 'Sam Rivera',
  applicantEmail: 'sam@example.com',
};
const pending: E2eeMemberReplies['pending'] = {
  items: [lin],
  hasMore: false,
  invitations: [linkOffer],
  seatPreview: { status: 'not_billed', reason: 'free' },
};
const status: Awaited<ReturnType<E2eeWorkspaceRuntime['status']>> = {
  workspaceId: offer.workspaceId,
  genesisHash: offer.genesisHash,
  position: 'p1',
  length: 1,
  headHash: offer.genesisHash,
  stateDigest: offer.genesisHash,
  epoch: 0,
  rotationRequired: false,
  deviceKind: 'personal',
  memberRole: 'owner',
  hasDeviceCredential: true,
  hasCurrentKey: true,
  continuityPending: false,
};
/** `link`: whether this device made the link, and so can check requests and show it. */
function teamRuntime(list: Partial<E2eeMemberReplies['pending']> = {}, link = true) {
  if (link) saveMemberInviteLink(linkOffer, linkSecret);
  else localStorage.removeItem('lody:e2ee:invite-link-secrets:v1');
  let sent = 0;
  return {
    status: async () => status,
    createMemberInvitation: async () => linkOffer,
    memberJoinRequests: async () => ({ ...pending, ...list }),
    approveMemberJoin: async () => ({ admitted: true, keyPending: true }),
    rejectMemberJoin: async (): Promise<{ state: 'rejected' | 'allowed' }> => ({
      state: 'rejected',
    }),
    revokeMemberInvitation: async () => ({ revoked: true as const }),
    memberKeyDeliveries: async (): Promise<{ items: E2eeMemberKeyDelivery[] }> => ({
      items: sent++ > 4 ? [] : [{ requestId: lin.requestId, state: 'delivering' }],
    }),
    retryMemberKeyDelivery: async (_workspace: string, requestId: string) => ({
      requestId,
      state: 'pending' as const,
    }),
  };
}

function Settings({ runtime }: { runtime: ReturnType<typeof teamRuntime> }) {
  return (
    <div style={{ maxWidth: 632, margin: '0 auto', padding: 16 }}>
      <E2eeTeamSettings
        workspaceId={offer.workspaceId}
        workspaceName="Acme"
        runtime={runtime}
        onOpenBilling={() => {}}
        onRefreshBilling={async () => {}}
      />
    </div>
  );
}
const quiet = { memberKeyDeliveries: async () => ({ items: [] }) };

/** Before this device has made a link. */
export const Invite: Story = {
  render: () => (
    <Settings runtime={{ ...teamRuntime({ items: [], invitations: [] }, false), ...quiet }} />
  ),
};
/** With the link to copy. */
export const InviteLink: Story = {
  render: () => <Settings runtime={{ ...teamRuntime({ items: [] }), ...quiet }} />,
};
/** A paid workspace, an email invitation and a link from another device. */
export const InvitePaid: Story = {
  render: () => (
    <Settings
      runtime={{
        ...teamRuntime({
          items: [],
          seatPreview: billedSeat,
          invitations: [
            linkOffer,
            { ...offer, email: 'sam@example.com' },
            { ...linkOffer, token: '88'.repeat(32) },
          ],
        }),
        ...quiet,
      }}
    />
  ),
};
export const WaitingPeople: Story = {
  render: () => <Settings runtime={{ ...teamRuntime({ items: [lin, jordan] }), ...quiet }} />,
};
/** Admitted members stay listed while their key is sent; a failed delivery offers a retry. */
export const KeyDelivery: Story = {
  render: () => {
    let reads = 0;
    return (
      <Settings
        runtime={{
          ...teamRuntime(),
          // The first read names both applicants; afterwards both are committed.
          memberJoinRequests: async () => ({ ...pending, items: reads++ ? [] : [lin, jordan] }),
          memberKeyDeliveries: async () => ({
            items: [
              { requestId: lin.requestId, state: 'pending' },
              { requestId: jordan.requestId, state: 'failed', code: 'e2ee_management_retry' },
            ],
          }),
        }}
      />
    );
  },
};

const account = createLocalPlatformProvider({
  session: createStaticStore({
    status: 'authenticated',
    user: { id: 'chen', name: 'Chen Mo', email: 'chen@example.com', image: null },
  }),
  workspaces: createStaticStore({
    status: 'ready',
    workspaces: [{ id: offer.workspaceId, name: 'Acme', slug: 'acme', role: 'owner' }],
    activeWorkspaceId: offer.workspaceId,
  }),
});
function Home({ runtime }: { runtime: ReturnType<typeof teamRuntime> }) {
  const [platform] = useState(() => ({
    ...account,
    // Partial host: the notice only reads and answers join requests.
    e2eeWorkspaces: { runtime } as never,
  }));
  return (
    <PlatformContext.Provider value={platform}>
      <E2eeJoinRequests workspaceId={offer.workspaceId} accountId="chen" />
      <div style={{ maxWidth: 760, margin: '0 auto', padding: 16 }}>
        <E2eeJoinRequestNotice workspaceId={offer.workspaceId} accountId="chen">
          <p>The next card</p>
        </E2eeJoinRequestNotice>
      </div>
    </PlatformContext.Provider>
  );
}
/** Press Allow to see its toast. */
export const Question: Story = { render: () => <Home runtime={teamRuntime()} /> };
export const QuestionPaid: Story = {
  render: () => <Home runtime={teamRuntime({ seatPreview: billedSeat })} />,
};
/** The code was asked for, though the link already matched. */
export const QuestionPaidCompare: Story = {
  render: QuestionPaid.render,
  play: () => press('Compare safety code'),
};
export const QuestionPaidYearly: Story = {
  render: () => (
    <Home
      runtime={teamRuntime({
        seatPreview: {
          ...billedSeat,
          interval: 'year',
          currentPeriodEnd: Date.now() + 200 * 24 * 60 * 60 * 1000,
          nextRenewalAmount: 57600,
        },
      })}
    />
  ),
};
export const QuestionPrepaidSeat: Story = {
  render: () => (
    <Home
      runtime={teamRuntime({
        seatPreview: { status: 'not_billed', reason: 'covered', availableSeats: 2 },
      })}
    />
  ),
};
export const QuestionPaymentRequired: Story = {
  render: () => (
    <Home
      runtime={teamRuntime({
        seatPreview: { ...billedSeat, paymentAction: 'payment_required' },
      })}
    />
  ),
};
export const QuestionWorkspaceFull: Story = {
  render: () => <Home runtime={teamRuntime({ items: [{ ...lin, memberLimitReached: true }] })} />,
};
/** Nobody could say what the seat costs once Lin was in. */
export const QuestionPriceUnknown: Story = {
  render: () => {
    let reads = 0;
    const runtime = teamRuntime();
    return (
      <Home
        runtime={{
          ...runtime,
          memberJoinRequests: async () => {
            if (reads++) throw new Error('Failed to fetch');
            return { ...pending, items: [lin, sam] };
          },
        }}
      />
    );
  },
  play: async () => {
    await press('Allow');
    await press('Review');
  },
};
/** Lin is let in first: what the next seat costs depends on it. */
export const QuestionAfterAnother: Story = {
  render: () => (
    <Home
      runtime={{
        ...teamRuntime({ items: [lin, sam] }),
        approveMemberJoin: () => new Promise(() => {}),
      }}
    />
  ),
  play: QuestionPriceUnknown.play,
};
/** The link was made on another device. */
export const QuestionCallFirst: Story = { render: () => <Home runtime={teamRuntime({}, false)} /> };
export const QuestionCallFirstLongName: Story = {
  render: () => <Home runtime={teamRuntime({ items: [jordan], seatPreview: billedSeat }, false)} />,
};
export const QuestionEmailInvitation: Story = {
  render: () => (
    <Home
      runtime={teamRuntime({
        items: [{ ...lin, offer, source: 'email', requestMac: undefined }],
      })}
    />
  ),
};
/** The check failed. */
export const QuestionTampered: Story = {
  render: () => <Home runtime={teamRuntime({ items: [jordan] })} />,
};
/** The answer did not go through. Review leads back to the question. */
export const AnswerFailed: Story = {
  render: () => (
    <Home
      runtime={{
        ...teamRuntime(),
        approveMemberJoin: async () => {
          throw new Error('e2ee_member_management_conflict');
        },
      }}
    />
  ),
  play: () => press('Allow'),
};
/** Pressing “Don’t allow” by mistake has no undo. */
export const NotLetIn: Story = {
  render: () => <Home runtime={teamRuntime()} />,
  play: () => press('Don’t allow'),
};
/** Allow was signed here before, but Lody never confirmed it. */
export const AlreadyAllowed: Story = {
  render: () => (
    <Home runtime={{ ...teamRuntime(), rejectMemberJoin: async () => ({ state: 'allowed' }) }} />
  ),
  play: () => press('Don’t allow'),
};
/** Another admin was faster, or Lin cancelled. */
export const NoLongerWaiting: Story = {
  render: () => {
    let gone = false;
    return (
      <Home
        runtime={{
          ...teamRuntime(),
          memberJoinRequests: async () => ({ ...pending, items: gone ? [] : [lin] }),
          rejectMemberJoin: async () => {
            gone = true;
            throw new Error('Failed to fetch');
          },
        }}
      />
    );
  },
  play: () => press('Don’t allow'),
};
/** The question was closed. */
export const HomeCard: Story = {
  render: () => <Home runtime={teamRuntime()} />,
  play: async ({ canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body);
    await userEvent.click(await body.findByRole('button', { name: 'Close' }));
  },
};
/** An owner or admin removed them, while they had Acme open or before they came back to it. */
export const Removed: Story = {
  beforeEach: () => cacheWorkspaceInfo('acme', offer.workspaceId, 'Acme'),
  render: () => (
    <PlatformContext.Provider value={account}>
      <WorkspaceAdmissionGate workspaceName="acme" removed />
    </PlatformContext.Provider>
  ),
};
