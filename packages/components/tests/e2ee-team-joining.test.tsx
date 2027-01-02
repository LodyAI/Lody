// @vitest-environment jsdom
import { shortE2eeDeviceId } from '@lody/shared/e2ee-device-notes';
import rawLedgerVector from '../../e2ee-core/test/ledger-v2-vector.json';
import { readE2eeSetup } from '../src/lib/e2ee-setup-state';
import React, { act } from 'react';
import { ledgerVector } from './e2ee-ledger-vector';
import { keyPackage, otherKeyPackage } from './fixtures/member-key-package';
import { join } from 'node:path';
import { Result } from 'effect';
import { exportVerifiedState } from '@lody/e2ee-core/protocol';
import { setXWingHpkeWasmEnabled } from '@lody/e2ee-core/internal';
import { appendLedgerHistory, bytesToHex } from '../src/lib/e2ee-ledger-history';
import { createRoot, type Root } from 'react-dom/client';
import { createStore as createAtomStore, Provider as AtomProvider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { E2eeMemberOffer, E2eeMemberReplies } from '@lody/cloud-api';
import { SeatInvitePreviewSchema } from '@lody/cloud-api/seat-invite-preview';
import {
  createStore,
  type E2eeWorkspaceRuntime,
  type PlatformProvider,
  type WorkspacesState,
} from '@lody/platform';
import type { AuthenticatedConvexContextValue } from '../src/hooks/use-authenticated-convex';
import {
  StableSessionSupervisorContext,
  type StableSessionValue,
} from '../src/hooks/useStableSession';
import { E2eeMemberJoin, E2eeMemberJoinSurface } from '../src/components/pages/e2ee-member-join';
import { useMemberJoinAttention } from '../src/components/settings/e2ee/security-state';
import {
  E2eeTeamSettings,
  E2eeTeamSettingsHost,
} from '../src/components/settings/e2ee-team-settings';
import { PersonalHostError } from '@lody/e2ee-client/errors';
import {
  computeMemberJoinRequestMac,
  generateMemberLinkSecret,
  memberSafetyNumber,
} from '@lody/e2ee-client/member';
import {
  chooseBrowserForJoin,
  desktopMemberJoinLink,
  memberJoinPath,
  parseMemberOffer,
  readMemberInviteLink,
  readMemberInviteLinkSecret,
  readMemberOfferWithSecret,
  sameMemberOffer,
  saveMemberInviteLink,
} from '../src/lib/e2ee-member-offer';
import { resolveDesktopInviteDeepLinkPath } from '../src/lib/desktop-invite-deep-link';
import { memberInvitationUrl } from '../src/lib/member-invitation-url';
import { clearLocalAuthState, dropReplacedAuthState, type LodyAuthClient } from '../src/lib/auth';
import { toastManager } from '../src/lib/toast';
vi.mock('react-i18next', () => {
  const t = (key: string, params?: { code?: string }) =>
    params?.code ? `${key}:${params.code}` : key;
  return { useTranslation: () => ({ t, i18n: { language: 'en', resolvedLanguage: 'en' } }) };
});
vi.mock('../src/components/settings/invite-member-dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/components/settings/invite-member-dialog')>()),
  SeatCostNotice: ({ preview }: { preview: unknown }) => (
    <p>{preview ? 'seat quote' : 'quote loading'}</p>
  ),
}));
const joining = rawLedgerVector.possessions.find((item) => item.kind === 'member-join')!;
/** Signed by keys that the person who asks does not have. */
const swappedKeyPackageHex = await otherKeyPackage(7);
const offer: E2eeMemberOffer = {
  version: 2,
  workspaceId: 'team',
  genesisHash: '11'.repeat(32),
  endorser: '22'.repeat(32),
  token: '33'.repeat(32),
  mode: 'link',
  expiresAt: 2000,
  checkpointPosition: 258,
  checkpointHash: '44'.repeat(32),
};
/** The part of a link that only the device that made it, and whoever got it, know. */
const linkSecret = 'c3ludGhldGljLXNlY3JldA';
const application = (
  id: string,
  source: 'email' | 'link'
): E2eeMemberReplies['pending']['items'][number] => ({
  id,
  workspaceId: 'team',
  accountId: id,
  keyPackageHex: keyPackage.keyPackageHex,
  signingPublicKey: '44'.repeat(32),
  requestId: id,
  source,
  state: 'pending',
  expiresAt: 2000,
  offer,
  applicantName: id,
  applicantEmail: `${id}@synthetic.test`,
});
const empty: E2eeMemberReplies['pending'] = {
  items: [],
  invitations: [],
  hasMore: false,
  seatPreview: { status: 'not_billed', reason: 'free' },
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const settle = () =>
  act(async () => {
    await Promise.resolve();
  });
const status = { deviceKind: 'personal', memberRole: 'admin' } as Awaited<
  ReturnType<E2eeWorkspaceRuntime['status']>
>;
describe('encrypted team joining', () => {
  let root: Root, container: HTMLDivElement, atoms: ReturnType<typeof createAtomStore>;
  /** What the toasts on screen say. Their provider is not mounted here. */
  const toasts = new Map<string, Parameters<typeof toastManager.add>[0]>();
  const said = () =>
    [...toasts.values()].map(({ title, description }) =>
      [title, description].filter(Boolean).join(': ')
    );
  /** What the one toast on screen offers to press. */
  const offered = () => {
    expect(toasts.size).toBe(1);
    const { actionProps } = [...toasts.values()][0]!;
    return actionProps as { children: string; onClick: () => void } | undefined;
  };
  const pressToast = () => act(async () => offered()!.onClick());
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    window.localStorage.clear();
    window.sessionStorage.clear();
    // The browser's own first question has its own tests.
    chooseBrowserForJoin(offer.token);
    atoms = createAtomStore();
    toasts.clear();
    vi.spyOn(toastManager, 'add').mockImplementation((toast) => {
      const id = toast.id ?? String(toasts.size);
      toasts.set(id, toast);
      return id;
    });
    vi.spyOn(toastManager, 'close').mockImplementation((id) => {
      if (id) toasts.delete(id);
      else toasts.clear();
    });
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    clearLocalAuthState();
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const render = async (node: React.ReactNode) => {
    await act(async () => root.render(<AtomProvider store={atoms}>{node}</AtomProvider>));
  };
  const button = (key: string) =>
    [...container.querySelectorAll('button')].find(
      (item) => (item.getAttribute('aria-label') ?? item.textContent) === key
    )!;
  const press = (testId: string) =>
    act(async () =>
      document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!.click()
    );
  /** The one thing the invitation page asks for now. */
  const step = () =>
    container.querySelector('[data-testid="e2ee-invitation"]')?.getAttribute('data-step');
  it('rechecks an approval hint immediately and waits for the verified key before opening', async () => {
    const { PlatformContext } = await import('@lody/platform/react');
    const { TEST_CLOUD_PLATFORM } = await import('./test-platform');
    let hint: ReturnType<typeof application> | undefined;
    let state = 'pending';
    let ready = false;
    const platform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQueryState: <Args, Value>(operation: { name: string }, args: Args | 'skip') => ({
          data: (operation.name === 'e2eeMembers:claim' && args !== 'skip' ? hint : undefined) as
            | Value
            | undefined,
          error: null,
          retry: () => {},
        }),
      },
    };
    const props = {
      offer,
      runtime: {
        pendingMemberJoin: async () => ({ offer, requestId: 'original' }),
        prepareMemberJoin: async () => {
          throw new Error('The saved request should be resumed');
        },
        claimMemberJoin: async () => ({ state, ready }),
      },
      accountId: 'account',
      emailVerified: true,
      watchClaim: true,
      onSignInRequested: () => {},
      onEmailVerificationRequested: () => {},
      onWorkspaceRequested: () => {},
      onHomeRequested: () => {},
    };
    const showJoin = () =>
      render(
        <PlatformContext.Provider value={platform}>
          <E2eeMemberJoin {...props} />
        </PlatformContext.Provider>
      );
    await showJoin();
    expect(container.textContent).toContain('e2ee.team.waitingApproval');
    state = 'committed';
    hint = { ...application('original', 'link'), state: 'committed' };
    await showJoin();
    expect(container.textContent).toContain('e2ee.team.waitingKey');
    expect(button('e2ee.team.openWorkspace')).toBeUndefined();
    ready = true;
    await act(async () => vi.advanceTimersByTime(500));
    expect(button('e2ee.team.openWorkspace')).toBeDefined();
  });

  it('recovers the saved original after expiry and separates membership from key readiness', async () => {
    let installed = false;
    let unexpectedSubmission = false;
    const runtime = {
      pendingMemberJoin: async () => ({ offer, requestId: 'original' }),
      prepareMemberJoin: async () => {
        unexpectedSubmission = true;
        throw new Error('must not replace saved request');
      },
      claimMemberJoin: async () => {
        claims++;
        return { state: 'committed', ready: installed };
      },
    };
    let claims = 0;
    vi.setSystemTime(3000);
    const props = {
      offer,
      runtime,
      accountId: 'account',
      email: 'a@synthetic.test',
      emailVerified: true,
      preview: { status: 'unavailable' as const },
      onSignInRequested: () => {},
      onEmailVerificationRequested: () => {},
      onWorkspaceRequested: () => {},
      onHomeRequested: () => {},
    };
    await render(<E2eeMemberJoin {...props} />);
    await settle();
    expect(container.textContent).toContain('e2ee.team.waitingKey');
    // Membership is approved; the page now waits on key delivery, which usually takes seconds.
    expect(step()).toBe('key');
    expect(container.textContent).not.toContain('e2ee.team.waitingKeySlow');
    expect(button('e2ee.team.submit')).toBeUndefined();
    // Once approved, the first key recheck starts at 500 ms and backs off.
    expect(claims).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(499));
    expect(claims).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(claims).toBe(2);
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(claims).toBe(3);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(claims).toBe(4);
    // The fast cadence is bounded; after two minutes it returns to 5 s.
    await act(async () => vi.advanceTimersByTimeAsync(120_500 - 3500));
    const slow = claims;
    await act(async () => vi.advanceTimersByTimeAsync(4999));
    expect(claims).toBe(slow);
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(claims).toBe(slow + 1);
    // Once it takes longer, the member is told whom to ask, with a message to send.
    expect(container.textContent).toContain('e2ee.team.waitingKeySlow');
    expect(container.querySelector('blockquote')?.textContent).toBe('e2ee.memberJoin.keyMessage');
    // A new connection starts the fast cadence again.
    await act(async () => window.dispatchEvent(new Event('online')));
    await settle();
    expect(unexpectedSubmission).toBe(false);
    expect(claims).toBe(slow + 2);
    expect(container.textContent).not.toContain('e2ee.team.waitingKeySlow');
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(claims).toBe(slow + 3);
    installed = true;
    await act(async () => window.dispatchEvent(new Event('online')));
    await settle();
    expect(container.textContent).toContain('e2ee.memberJoin.welcome');
    expect(button('e2ee.team.openWorkspace')).toBeDefined();
  });
  it.each([
    ['confirmed', true],
    ['still waiting for its key', false],
  ] as const)(
    'shows a reopened join the host reports as joined at once, then follows its one claim (%s)',
    async (_label, installed) => {
      let claims = 0;
      let answer!: (result: { state: string; ready: boolean }) => void;
      const opened: (string | null)[] = [];
      const runtime = {
        pendingMemberJoin: async () => ({ offer, requestId: 'original', joined: true }),
        prepareMemberJoin: async () => {
          throw new Error('must not submit another request');
        },
        claimMemberJoin: () => {
          claims++;
          return new Promise<{ state: string; ready: boolean }>((resolve) => {
            answer = resolve;
          });
        },
      };
      await render(
        <E2eeMemberJoin
          offer={offer}
          runtime={runtime}
          accountId="account"
          emailVerified
          alreadyMember
          alreadyMemberSlug="team"
          preview={{ status: 'unavailable' }}
          onSignInRequested={() => {}}
          onEmailVerificationRequested={() => {}}
          onWorkspaceRequested={(slug) => opened.push(slug)}
          onHomeRequested={() => {}}
        />
      );
      await settle();
      // Joined before the confirming claim answers: no approval wait, no new request.
      expect(container.textContent).toContain('e2ee.memberJoin.welcome');
      expect(container.textContent).not.toContain('e2ee.team.waitingApproval');
      expect(button('e2ee.team.openWorkspace')).toBeDefined();
      expect(button('e2ee.team.submit')).toBeUndefined();
      expect(claims).toBe(1);
      await act(async () => answer({ state: 'committed', ready: installed }));
      await settle();
      if (installed) {
        expect(container.textContent).toContain('e2ee.memberJoin.welcome');
        await act(async () => vi.advanceTimersByTime(30_000));
        await settle();
        expect(claims).toBe(1);
        // They joined earlier, so where to go now is theirs to say.
        expect(opened).toEqual([]);
      } else {
        // The claim's answer replaces the hint: the page waits for the key as usual.
        expect(container.textContent).toContain('e2ee.team.waitingKey');
        expect(button('e2ee.team.openWorkspace')).toBeUndefined();
        await act(async () => vi.advanceTimersByTime(500));
        await act(async () => answer({ state: 'committed', ready: true }));
        expect(opened).toEqual(['team']);
      }
    }
  );
  it('keeps Check status steady while it polls in the background and shows progress only for a click', async () => {
    const answers: {
      resolve: (result: { state: string; ready: boolean }) => void;
      reject: (error: Error) => void;
    }[] = [];
    const runtime = {
      pendingMemberJoin: async () => ({ offer, requestId: 'original' }),
      prepareMemberJoin: async () => {
        throw new Error('must not submit another request');
      },
      claimMemberJoin: () =>
        new Promise<{ state: string; ready: boolean }>((resolve, reject) => {
          answers.push({ resolve, reject });
        }),
    };
    await render(
      <E2eeMemberJoin
        offer={offer}
        runtime={runtime}
        accountId="account"
        emailVerified
        preview={{ status: 'unavailable' }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    const check = () => button('e2ee.team.checkStatus');
    // The page checks by itself, so there is nothing to press until a check fails.
    expect(answers).toHaveLength(1);
    expect(check()).toBeUndefined();
    await act(async () => answers[0]!.reject(new Error('Failed to fetch')));
    await settle();
    expect(step()).toBe('waiting');
    expect(container.textContent).toContain('e2ee.team.error.network');
    expect(check().disabled).toBe(false);
    // The next automatic check starts on its own and leaves the button alone.
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(answers.length).toBeGreaterThan(1);
    expect(check().disabled).toBe(false);
    // A click waits for the check in flight, and only then shows its own progress.
    await act(async () => check().click());
    expect(check().disabled).toBe(true);
    await act(async () => answers.at(-1)!.reject(new Error('Failed to fetch')));
    await settle();
    expect(check().disabled).toBe(true);
    await act(async () => answers.at(-1)!.resolve({ state: 'pending', ready: false }));
    await settle();
    expect(check()).toBeUndefined();
    expect(container.textContent).not.toContain('e2ee.team.error.network');
  });
  it('shows saved request progress after a lost submit response without another consent request', async () => {
    let saved = false;
    // The link carries only the genesis hash; the join uses the preview's verified record.
    const link = { ...offer, genesisHash: ledgerVector.anchor };
    const joined: unknown[] = [];
    const runtime = {
      pendingMemberJoin: async () => (saved ? { offer: link, requestId: 'original' } : null),
      prepareMemberJoin: async (value: unknown) => {
        joined.push(value);
        saved = true;
        throw new Error('lost acknowledgement');
      },
      claimMemberJoin: async () => ({ state: 'pending', ready: false }),
    };
    await render(
      <E2eeMemberJoin
        offer={link}
        linkSecret={linkSecret}
        runtime={runtime}
        accountId="account"
        emailVerified
        preview={{
          status: 'available',
          offer: link,
          genesisRecordHex: ledgerVector.records[0]!.hex,
          workspaceName: 'Team',
          workspaceSlug: 'team',
          recipientEmailMasked: null,
          matchesRecipient: null,
        }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await act(async () => button('e2ee.team.submit').click());
    await settle();
    expect(saved).toBe(true);
    expect(joined).toEqual([{ ...link, genesisRecordHex: ledgerVector.records[0]!.hex }]);
    expect(container.textContent).toContain('e2ee.team.waitingApproval');
    expect(step()).toBe('waiting');
    expect(button('e2ee.team.submit')).toBeUndefined();
  });
  it.each(['method_required', 'payment_required', 'refresh'] as const)(
    'blocks encrypted approval for %s and resumes after payment recovery refresh',
    async (paymentAction) => {
      let ready = false,
        admitted = false,
        billingOpened = false;
      const refreshed = deferred<void>();
      const seatPreview = () =>
        SeatInvitePreviewSchema.parse({
          status: 'billed',
          interval: 'month',
          unitAmount: 1000,
          proratedAmount: 500,
          currentPeriodEnd: null,
          seatCount: 1,
          nextSeatCount: 2,
          nextRenewalAmount: 2000,
          paymentAction: ready ? undefined : paymentAction,
          addedSeats: 1,
          invoiceAt: null,
        });
      await render(
        <E2eeTeamSettings
          workspaceId="team"
          runtime={{
            createMemberInvitation: async () => offer,
            memberJoinRequests: async () => ({
              ...empty,
              seatPreview: seatPreview(),
              items: admitted ? [] : [application('applicant', 'link')],
            }),
            approveMemberJoin: async () => {
              admitted = true;
              return { admitted: true, keyPending: false };
            },
            rejectMemberJoin: async () => ({ state: 'rejected' }),
            revokeMemberInvitation: async () => ({ revoked: true }),
          }}
          onOpenBilling={() => {
            billingOpened = true;
          }}
          onRefreshBilling={async () => {
            await refreshed.promise;
            ready = true;
          }}
        />
      );
      await settle();
      expect(
        container.querySelector<HTMLButtonElement>('[data-testid="e2ee-join-approve"]')?.disabled
      ).toBe(true);
      expect(admitted).toBe(false);
      if (paymentAction !== 'refresh') {
        await act(async () =>
          button(
            paymentAction === 'method_required'
              ? 'billing.seatResolveMethod'
              : 'billing.seatResolvePayment'
          ).click()
        );
        expect(billingOpened).toBe(true);
      }
      const refresh = button('billing.seatRefreshPayment');
      expect(refresh).toBeDefined();
      await act(async () => refresh.click());
      expect(
        container.querySelector<HTMLButtonElement>('[data-testid="e2ee-join-approve"]')?.disabled
      ).toBe(true);
      await act(async () => refreshed.resolve());
      await settle();
      expect(button('billing.seatRefreshPayment')).toBeUndefined();
      const approve = container.querySelector<HTMLButtonElement>(
        '[data-testid="e2ee-join-approve"]'
      )!;
      expect(approve.disabled).toBe(false);
      await act(async () => approve.click());
      expect(admitted).toBe(true);
      expect(container.querySelector('[data-testid="e2ee-join-approve"]')).toBeNull();
    }
  );

  it.each(['method_required', 'payment_required'] as const)(
    'explains native-shell %s without adding a payment destination',
    async (paymentAction) => {
      await render(
        <E2eeTeamSettings
          workspaceId="team"
          runtime={{
            createMemberInvitation: async () => offer,
            memberJoinRequests: async () => ({
              ...empty,
              items: [application('applicant', 'link')],
              seatPreview: SeatInvitePreviewSchema.parse({
                status: 'billed',
                interval: 'month',
                unitAmount: 1000,
                proratedAmount: 500,
                currentPeriodEnd: null,
                seatCount: 1,
                nextSeatCount: 2,
                nextRenewalAmount: 2000,
                paymentAction,
              }),
            }),
            approveMemberJoin: async () => {
              throw new Error('payment must be resolved first');
            },
            rejectMemberJoin: async () => ({ state: 'rejected' }),
            revokeMemberInvitation: async () => ({ revoked: true }),
          }}
          onRefreshBilling={async () => {}}
        />
      );
      await settle();
      expect(
        container.querySelector<HTMLButtonElement>('[data-testid="e2ee-join-approve"]')?.disabled
      ).toBe(true);
      expect(container.textContent).toContain('billing.seatResolveOnWeb');
      expect(button('billing.seatRefreshPayment')).toBeDefined();
      expect(button('billing.seatResolveMethod')).toBeUndefined();
      expect(button('billing.seatResolvePayment')).toBeUndefined();
      expect(container.querySelector('a[href*="billing"]')).toBeNull();
    }
  );

  it('states the added seat cost beside approve when the workspace is billed', async () => {
    await render(
      <E2eeTeamSettings
        workspaceId="team"
        runtime={{
          createMemberInvitation: async () => offer,
          memberJoinRequests: async () => ({
            ...empty,
            items: [application('applicant', 'link')],
            seatPreview: {
              status: 'billed',
              interval: 'month',
              unitAmount: 1000,
              proratedAmount: 973,
              currentPeriodEnd: null,
              seatCount: 2,
              nextSeatCount: 3,
              nextRenewalAmount: 3000,
            },
          }),
          approveMemberJoin: async () => ({ admitted: true, keyPending: false }),
          memberKeyDeliveries: async () => ({ items: [] }),
          retryMemberKeyDelivery: async () => ({ requestId: 'applicant', state: 'pending' }),
          rejectMemberJoin: async () => ({ state: 'rejected' }),
          revokeMemberInvitation: async () => ({ revoked: true }),
        }}
      />
    );
    await settle();
    const cost = container.querySelector('[data-testid="e2ee-join-approve-cost"]');
    expect(cost?.textContent).toBe('e2ee.team.approveCost');
  });
  it('requires explicit manual approval for both email and link join requests and keeps invitation warnings', async () => {
    const emailOffer = { ...offer, mode: 'email' as const };
    const approvals: Array<[string, string, 'automatic' | 'explicit']> = [];
    let created: Promise<unknown> = Promise.resolve();
    await render(
      <E2eeTeamSettings
        workspaceId="refused-team"
        runtime={{
          createMemberInvitation: async () => {
            created = Promise.reject(
              new Error(
                "Error invoking remote method 'e2ee:createMemberInvitation': Error: e2ee_member_invitation_request_pending"
              )
            );
            return created as never;
          },
          memberJoinRequests: async () => ({
            ...empty,
            items: [application('email-req', 'email'), application('link-req', 'link')],
            invitations: [
              { ...offer, mode: 'email', needsReissue: true, email: 'legacy@synthetic.test' },
            ],
          }),
          approveMemberJoin: async (workspace, id, mode, keyPackageHex) => {
            approvals.push([workspace, id, mode, keyPackageHex]);
            return { admitted: true, keyPending: true };
          },
          rejectMemberJoin: async () => ({ state: 'rejected' }),
          revokeMemberInvitation: async () => ({ revoked: true }),
        }}
      />
    );
    await settle();
    const mode = (id: string) =>
      container.querySelector(`[data-request-id="${id}"] [data-testid="e2ee-join-admission-mode"]`)
        ?.textContent;
    const action = (id: string) =>
      container.querySelector<HTMLButtonElement>(
        `[data-testid="e2ee-join-approve"][data-request-id="${id}"]`
      )!;
    expect(mode('email-req')).toBe('e2ee.team.approvalRequired');
    expect(mode('link-req')).toBe('e2ee.team.approvalRequired');
    expect(action('email-req').textContent).toBe('e2ee.team.approve');
    expect(action('link-req').textContent).toBe('e2ee.team.approve');
    // Unsigned email invitation shows its address, is marked for re-sending and stays revocable.
    expect(container.textContent).toContain('legacy@synthetic.test');
    expect(container.textContent).toContain('e2ee.team.invitationNeedsReissue');
    expect(button('e2ee.team.revoke')).toBeTruthy();
    // Clicking approve on the email request sends explicit mode.
    await act(async () => action('email-req').click());
    await settle();
    expect(approvals).toEqual([
      ['refused-team', 'email-req', 'explicit', application('email-req', 'email').keyPackageHex],
    ]);
    // Inviting while that email's earlier applicant is still waiting says what to do.
    const input = container.querySelector('input[type="email"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'legacy@synthetic.test'
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('e2ee.team.invite').click());
    await settle();
    await created.catch(() => {});
    expect(container.textContent).toContain('e2ee.team.invitationRequestPending');
    // Invitee waiting on an email invitation sees the explicit approval wait copy.
    await render(
      <E2eeMemberJoin
        offer={emailOffer}
        runtime={{
          pendingMemberJoin: async () => ({ offer: emailOffer, requestId: 'email-req' }),
          prepareMemberJoin: async () => ({
            offer: emailOffer,
            requestId: 'email-req',
            state: 'pending',
          }),
          claimMemberJoin: async () => ({ state: 'pending', ready: false }),
        }}
        accountId="account"
        emailVerified
        preview={{ status: 'unavailable' }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(container.textContent).toContain('e2ee.team.waitingApproval');
    expect(container.textContent).not.toContain('e2ee.team.waitingAdminDevice');
  });
  it('says a full free workspace cannot admit more members instead of signing a refused approval', async () => {
    const approved: string[] = [];
    // The list knew: approve stays off and the row says why.
    let full = true;
    const runtime = {
      createMemberInvitation: async () => offer,
      memberJoinRequests: async () => ({
        ...empty,
        items: [{ ...application('applicant', 'link'), memberLimitReached: full }],
      }),
      approveMemberJoin: async (_workspace: string, id: string) => {
        approved.push(id);
        // The workspace filled after the list was read: the relay refuses the admission.
        full = true;
        throw new Error('e2ee_runtime_failed');
      },
      memberKeyDeliveries: async () => ({ items: [] }),
      retryMemberKeyDelivery: async () => ({ requestId: 'applicant', state: 'pending' as const }),
      rejectMemberJoin: async () => ({ state: 'rejected' as const }),
      revokeMemberInvitation: async () => ({ revoked: true as const }),
    };
    await render(<E2eeTeamSettings workspaceId="team" runtime={runtime} />);
    await settle();
    expect(container.querySelector('[data-testid="e2ee-join-member-limit"]')?.textContent).toBe(
      'e2ee.team.memberLimit'
    );
    const approve = container.querySelector<HTMLButtonElement>(
      '[data-testid="e2ee-join-approve"]'
    )!;
    expect(approve.disabled).toBe(true);

    full = false;
    await render(<E2eeTeamSettings key="later" workspaceId="team" runtime={runtime} />);
    await settle();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="e2ee-join-approve"]')!.click()
    );
    await settle();
    await settle();
    expect(approved).toEqual(['applicant']);
    expect(container.querySelector('[role="status"]')?.textContent).toBe('e2ee.team.memberLimit');
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="e2ee-join-approve"]')!.disabled
    ).toBe(true);
  });
  it('keeps a link request pending until the administrator approves the displayed request', async () => {
    const request = application('applicant', 'link');
    let state = 'pending';
    let delivery: {
      requestId: string;
      state: 'pending' | 'delivering' | 'delivered' | 'failed';
      code?: string;
    }[] = [];
    const retryResponse = deferred<'network'>();
    let retryFailed = false;
    const confirmation = deferred<{
      admitted: boolean;
      keyPending: boolean;
      keyDelivery?: 'pending' | 'delivered' | 'failed';
    }>();
    await render(
      <E2eeTeamSettings
        workspaceId="team"
        runtime={{
          createMemberInvitation: async () => offer,
          memberJoinRequests: async () => ({
            ...empty,
            items: state === 'pending' ? [request] : [],
          }),
          approveMemberJoin: async (_workspace, id, mode) => {
            expect(id).toBe(request.requestId);
            expect(mode).toBe('explicit');
            const result = await confirmation.promise;
            state = 'committed';
            return result;
          },
          memberKeyDeliveries: async () => ({ items: delivery }),
          retryMemberKeyDelivery: async (_workspace, id) => {
            if (!retryFailed) {
              const code = await retryResponse.promise;
              retryFailed = true;
              throw Object.assign(new Error('Connection interrupted'), { code });
            }
            delivery = [{ requestId: id, state: 'pending' }];
            return delivery[0]!;
          },
          rejectMemberJoin: async () => ({ state: 'rejected' }),
          revokeMemberInvitation: async () => ({ revoked: true }),
        }}
      />
    );
    expect(container.textContent).toContain('seat quote');
    expect(state).toBe('pending');
    await act(async () => button('e2ee.team.approve').click());
    expect(state).toBe('pending');
    // The submitting admin sees progress on the request itself, not a silent disabled card.
    const submitting = button('e2ee.team.submitting');
    expect(submitting.disabled).toBe(true);
    expect(submitting.getAttribute('aria-busy')).toBe('true');
    delivery = [{ requestId: request.requestId, state: 'pending' }];
    confirmation.resolve({ admitted: true, keyPending: true, keyDelivery: 'pending' });
    await settle();
    expect(state).toBe('committed');
    expect(container.textContent).toContain('e2ee.team.admitted');
    expect(container.textContent).toContain('e2ee.team.noRequests');
    // Admission and key delivery are separate: the admitted applicant stays visible.
    const row = () => container.querySelector(`[data-key-delivery-id="${request.requestId}"]`);
    expect(row()?.textContent).toContain(request.applicantName);
    expect(row()?.textContent).toContain('e2ee.team.keySending');
    // A round in flight is still shown as sending.
    delivery = [{ requestId: request.requestId, state: 'delivering' }];
    await act(async () => vi.advanceTimersByTime(10_000));
    await settle();
    expect(row()?.textContent).toContain('e2ee.team.keySending');
    delivery = [{ requestId: request.requestId, state: 'failed', code: 'e2ee_management_retry' }];
    await act(async () => vi.advanceTimersByTime(10_000));
    await settle();
    expect(row()?.textContent).toContain('e2ee.team.keyFailed');
    await act(async () => button('e2ee.team.keyRetry').click());
    expect(button('e2ee.team.keyRetry').disabled).toBe(true);
    expect(row()?.textContent).toContain('e2ee.team.keyRetrying');
    await act(async () => retryResponse.resolve('network'));
    expect(row()?.textContent).toContain('e2ee.team.keyRetryError.network');
    expect(button('e2ee.team.keyRetry').disabled).toBe(false);
    await act(async () => button('e2ee.team.keyRetry').click());
    expect(row()?.textContent).toContain('e2ee.team.keySending');
    delivery = [{ requestId: request.requestId, state: 'delivered' }];
    await act(async () => vi.advanceTimersByTime(10_000));
    await settle();
    expect(row()).toBeNull();
  });
  it('clears a recovered delivery row promptly after manual retry succeeds without waiting 10s', async () => {
    const recoveredId = 'recovered-member-1';
    let deliveries: {
      requestId: string;
      state: 'pending' | 'delivering' | 'delivered' | 'failed';
      code?: string;
    }[] = [{ requestId: recoveredId, state: 'failed', code: 'e2ee_key_not_sent' }];
    await render(
      <E2eeTeamSettings
        workspaceId="team"
        runtime={{
          createMemberInvitation: async () => offer,
          memberJoinRequests: async () => empty,
          approveMemberJoin: async () => ({ admitted: true, keyPending: false }),
          memberKeyDeliveries: async () => ({ items: deliveries }),
          retryMemberKeyDelivery: async (_workspace, id) => {
            deliveries = [{ requestId: id, state: 'delivered' }];
            return { requestId: id, state: 'delivering' as const };
          },
          rejectMemberJoin: async () => ({ state: 'rejected' }),
          revokeMemberInvitation: async () => ({ revoked: true }),
        }}
      />
    );
    const row = () => container.querySelector(`[data-key-delivery-id="${recoveredId}"]`);
    expect(row()?.textContent).toContain('e2ee.team.keyFailed');
    await act(async () => button('e2ee.team.keyRetry').click());
    expect(row()?.textContent).toContain('e2ee.team.keySending');
    await act(async () => vi.advanceTimersByTime(500));
    await settle();
    expect(row()).toBeNull();
  });
  it.each([
    ['personal', 'owner', true, true],
    ['personal', 'admin', true, true],
    ['personal', 'member', true, false],
    ['personal', 'guest', true, false],
    ['recovery', 'owner', true, false],
    ['machine', 'owner', true, false],
    ['personal', 'owner', false, false],
  ] as const)(
    'uses verified personal management facts without a local agent: %s / %s / credential %s',
    async (deviceKind, memberRole, hasDeviceCredential, allowed) => {
      const vector = ledgerVector;
      const history = appendLedgerHistory(
        null,
        {
          workspaceId: 'team',
          genesisHash: vector.anchor,
          checkpoint: { length: 1, headHash: vector.anchor },
          startIndex: 0,
          nextCursor: null,
          recordsHex: [vector.records[0]!.hex],
        },
        { workspaceId: 'team', genesisHash: vector.anchor, localPin: vector.anchor }
      );
      const snapshot = Result.getOrThrow(exportVerifiedState(history.view));
      const ledger = {
        stateHex: bytesToHex(snapshot.bytes),
        recordsHex: [vector.records[0]!.hex],
        status: {
          workspaceId: 'team',
          genesisHash: vector.anchor,
          length: 1,
          headHash: vector.anchor,
          stateDigest: bytesToHex(snapshot.stateDigest.toBytes()),
          epoch: 0,
          rotationRequired: false,
          deviceKind,
          memberRole,
          hasDeviceCredential,
          hasCurrentKey: true,
          continuityPending: false,
        },
      };
      const invitations: unknown[] = [];
      const runtime = {
        ledgerView: async () => ledger,
        createMemberInvitation: async (input: unknown) => {
          invitations.push(input);
          return offer;
        },
        memberJoinRequests: async () => empty,
        approveMemberJoin: async () => ({ admitted: true, keyPending: false }),
        rejectMemberJoin: async () => ({ state: 'rejected' }),
        revokeMemberInvitation: async () => ({ revoked: true }),
      } as unknown as E2eeWorkspaceRuntime;
      await render(
        <E2eeTeamSettingsHost runtime={runtime} workspaceId="team" accountId="account" />
      );
      const create = () =>
        [...container.querySelectorAll('button')].find(
          (node) => node.textContent === 'e2ee.team.createLink'
        );
      if (!allowed) {
        expect(create()).toBeUndefined();
        expect(invitations).toEqual([]);
        return;
      }
      expect(create()).toBeDefined();
      await act(async () => create()!.click());
      expect(invitations).toEqual([{ workspaceId: 'team', mode: 'link' }]);
      expect(container.querySelector<HTMLInputElement>('input[readonly]')?.value).toContain(
        offer.token
      );
      const pending = deferred<typeof ledger>();
      await render(
        <E2eeTeamSettingsHost
          runtime={{ ...runtime, ledgerView: () => pending.promise }}
          workspaceId="team"
          accountId="account"
        />
      );
      expect(create()).toBeUndefined();
      pending.resolve({
        ...ledger,
        status: { ...ledger.status, memberRole: 'guest' },
      } as typeof ledger);
      await settle();
      expect(create()).toBeUndefined();
    }
  );
  it('matches signed pending offers with unsigned link pins in either order', () => {
    const signed = { ...offer, signature: 'aa'.repeat(64) };
    const parsed = parseMemberOffer(JSON.stringify(signed))!;
    expect(parsed).toEqual(offer);
    expect(sameMemberOffer(signed, parsed)).toBe(true);
    expect(sameMemberOffer(parsed, signed)).toBe(true);
    expect(sameMemberOffer(signed, { ...offer, signature: 'bb'.repeat(64) })).toBe(true);
  });
  it.each([
    ['version', 1],
    ['workspaceId', 'other'],
    ['genesisHash', '99'.repeat(32)],
    ['endorser', '99'.repeat(32)],
    ['token', '99'.repeat(32)],
    ['mode', 'email'],
    ['expiresAt', 3000],
    ['checkpointPosition', 129],
    ['checkpointHash', '99'.repeat(32)],
  ])('rejects a different %s when matching invitation pins', (key, value) => {
    const changed = { ...offer, [key]: value } as E2eeMemberOffer;
    expect(sameMemberOffer(offer, changed)).toBe(false);
    expect(sameMemberOffer(changed, offer)).toBe(false);
  });
  it('refuses to join with a preview genesis record that does not hash to the link pin', async () => {
    const link = { ...offer, genesisHash: ledgerVector.anchor };
    let prepared = false;
    const runtime = {
      pendingMemberJoin: async () => null,
      prepareMemberJoin: async () => {
        prepared = true;
        return { requestId: 'request', state: 'pending' as const };
      },
      claimMemberJoin: async () => ({ state: 'pending', ready: false }),
    };
    const genesis = ledgerVector.records[0]!.hex;
    for (const tampered of [
      ledgerVector.records[1]!.hex,
      genesis.slice(0, 200) + (genesis[200] === '0' ? '1' : '0') + genesis.slice(201),
      undefined,
    ]) {
      await render(
        <E2eeMemberJoin
          offer={link}
          linkSecret={linkSecret}
          runtime={runtime}
          accountId="account"
          emailVerified
          preview={{
            status: 'available',
            offer: link,
            ...(tampered === undefined ? {} : { genesisRecordHex: tampered }),
            workspaceName: 'Team',
            workspaceSlug: 'team',
            recipientEmailMasked: null,
            matchesRecipient: null,
          }}
          onSignInRequested={() => {}}
          onEmailVerificationRequested={() => {}}
          onWorkspaceRequested={() => {}}
          onHomeRequested={() => {}}
        />
      );
      await act(async () => button('e2ee.team.submit').click());
      await settle();
      expect(prepared).toBe(false);
      expect(container.textContent).toContain('e2ee.team.retryOriginal');
    }
  });
  it('keeps links compact: no genesis record or endorsement even for the largest invitation', () => {
    const large = {
      ...offer,
      genesisRecordHex: 'ab'.repeat(8192),
      signature: 'cd'.repeat(3405),
      workspaceId: 'a'.repeat(128),
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
    const { genesisRecordHex: _record, signature: _signature, ...pins } = large;
    const path = memberJoinPath(large);
    expect(path.length).toBeLessThan(1024);
    expect(parseMemberOffer(decodeURIComponent(path.slice(path.indexOf('=') + 1)))).toEqual(pins);
    expect(resolveDesktopInviteDeepLinkPath(desktopMemberJoinLink(large))).toBe(
      memberJoinPath(pins)
    );
  });
  it.each([
    { genesisRecordHex: 'ab'.repeat(8193) },
    { genesisRecordHex: '' },
    { genesisRecordHex: 'abc' },
    { genesisRecordHex: 'AB' },
    { version: 1 },
    { workspaceId: '' },
    { workspaceId: 'a'.repeat(129) },
    { workspaceId: 'team/name' },
    { workspaceId: 'team name' },
    { expiresAt: 0 },
    { expiresAt: -1 },
    { expiresAt: 1.5 },
    { expiresAt: Number.MAX_SAFE_INTEGER + 1 },
    { checkpointPosition: 130 },
    { checkpointPosition: -129 },
    { checkpointPosition: undefined },
    { checkpointHash: 'AB'.repeat(32) },
    { checkpointHash: undefined },
  ])('rejects invitation pins outside the protocol bounds (case %#)', (invalid) => {
    expect(parseMemberOffer(JSON.stringify({ ...offer, ...invalid }))).toBeNull();
  });
  it('accepts a relay preview without the genesis record and matches it to the link offer', () => {
    const { genesisRecordHex: _record, ...preview } = offer;
    expect(parseMemberOffer(JSON.stringify(preview))).toEqual(preview);
    expect(sameMemberOffer(preview, offer)).toBe(true);
  });
  it('accepts the minimum expiry and workspace identifier alphabet, but bounds total input', () => {
    const minimum = { ...offer, workspaceId: 'Team_123-abc', expiresAt: 1 };
    expect(parseMemberOffer(JSON.stringify(minimum))).toEqual(minimum);
    expect(parseMemberOffer(JSON.stringify(offer).padEnd(20481, ' '))).toBeNull();
  });
  it('publishes only unsigned pins in browser, settings and desktop invitation links', () => {
    const signed = { ...offer, signature: 'aa'.repeat(64), needsReissue: true };
    for (const link of [memberJoinPath(signed), memberInvitationUrl(signed)]) {
      const url = new URL(link, 'https://synthetic.test');
      expect(JSON.parse(new URLSearchParams(url.hash.slice(1)).get('e2ee')!)).toEqual(offer);
    }
    const desktop = new URL(desktopMemberJoinLink(signed));
    expect(JSON.parse(desktop.searchParams.get('memberOffer')!)).toEqual(offer);
    expect(signed.signature).toBe('aa'.repeat(64));
  });
  it('preserves independent genesis pins through desktop handoff and rejects a different token', () => {
    const path = resolveDesktopInviteDeepLinkPath(desktopMemberJoinLink(offer));
    expect(path).toBe(memberJoinPath(offer));
    const data = new URLSearchParams(path!.slice(path!.indexOf('#') + 1)).get('e2ee')!;
    expect(parseMemberOffer(data, offer.token)).toEqual(offer);
    expect(parseMemberOffer(data, '99'.repeat(32))).toBeNull();
  });
  it('hides sign-out verification and switch-account actions while session hydration is loading', async () => {
    vi.useFakeTimers();
    const onEmailVerificationRequested = vi.fn();
    const onHomeRequested = vi.fn();
    await render(
      <E2eeMemberJoin
        offer={offer}
        accountId="account"
        email="a@synthetic.test"
        emailVerified={undefined}
        loading={true}
        preview={{
          status: 'available',
          offer,
          workspaceName: 'Team',
          workspaceSlug: 'team',
          recipientEmailMasked: 'b***@synthetic.test',
          matchesRecipient: false,
        }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={onEmailVerificationRequested}
        onWorkspaceRequested={() => {}}
        onHomeRequested={onHomeRequested}
      />
    );
    await settle();
    expect(container.textContent).toContain('e2ee.team.loading');
    expect(button('e2ee.team.verify')).toBeUndefined();
    expect(button('e2ee.team.switchAccount')).toBeUndefined();
    expect(button('e2ee.team.signIn')).toBeUndefined();
    expect(onEmailVerificationRequested).not.toHaveBeenCalled();
    // A wait that does not end offers a way out.
    expect(button('e2ee.team.home')).toBeUndefined();
    await act(async () => vi.advanceTimersByTime(8_000));
    await act(async () => button('e2ee.team.home').click());
    expect(onHomeRequested).toHaveBeenCalledOnce();
  });
  it('wakes immediately on subscribePendingMemberRequests, orders pending requests above billing, copies links, and clears email/loadFailed', async () => {
    const clipboard = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboard },
    });
    let onHint: (() => void) | undefined;
    let unsubscribed = false;
    let shouldFail = true;
    let items: E2eeMemberReplies['pending']['items'] = [];
    const emailOffer = { ...offer, mode: 'email' as const, email: 'member@synthetic.test' };
    let pendingCalls = 0;
    const runtime = {
      createMemberInvitation: async () => emailOffer,
      memberJoinRequests: async () => {
        pendingCalls++;
        if (shouldFail) throw new Error('offline');
        return {
          ...empty,
          items,
          invitations: [emailOffer],
        };
      },
      subscribePendingMemberRequests: (_workspaceId: string, changed: () => void) => {
        onHint = changed;
        return () => {
          unsubscribed = true;
        };
      },
      approveMemberJoin: async () => ({ admitted: true, keyPending: true }),
      rejectMemberJoin: async () => ({ state: 'rejected' as const }),
      revokeMemberInvitation: async () => ({ revoked: true as const }),
    };
    await render(<E2eeTeamSettings workspaceId="team" runtime={runtime} />);
    await settle();
    expect(container.textContent).toContain('e2ee.team.loadFailed');
    expect(pendingCalls).toBe(1);

    // Push hint wakes read immediately without waiting 10s, clears loadFailed, and renders requests above billing.
    shouldFail = false;
    items = [application('req-1', 'link')];
    await act(async () => onHint?.());
    await settle();
    expect(pendingCalls).toBe(2);
    expect(container.textContent).not.toContain('e2ee.team.loadFailed');
    expect(container.textContent).toContain('member@synthetic.test');
    const html = container.innerHTML;
    expect(html.indexOf('e2ee-join-request')).toBeLessThan(html.indexOf('seat quote'));

    // One-click Copy link on active invitation row copies and shows Copied feedback.
    const copyRow = container.querySelector<HTMLButtonElement>(
      '[data-testid="e2ee-invitation-copy"]'
    )!;
    await act(async () => copyRow.click());
    await settle();
    expect(clipboard).toHaveBeenCalledWith(memberInvitationUrl(emailOffer));
    expect(copyRow.textContent).toBe('e2ee.team.copied');

    // Sending an email invitation clears the input field.
    const input = container.querySelector('input[type="email"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        'new@synthetic.test'
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('e2ee.team.invite').click());
    await settle();
    expect(input.value).toBe('');

    await act(async () => root.unmount());
    expect(unsubscribed).toBe(true);
    root = createRoot(container);
  });
  it('renders loading, error-retry, and desktop-required states in E2eeTeamSettingsHost instead of null', async () => {
    // Missing runtime shows desktop-required notice.
    await render(<E2eeTeamSettingsHost workspaceId="team" accountId="account" />);
    expect(
      container.querySelector('[data-testid="e2ee-team-host-desktop-required"]')
    ).not.toBeNull();

    // Pending ledgerView shows loading card, then failure shows retry card.
    let failNext = true;
    let calls = 0;
    const pending = deferred<Awaited<ReturnType<E2eeWorkspaceRuntime['ledgerView']>>>();
    const runtime = {
      ledgerView: () => {
        calls++;
        if (calls === 1) return pending.promise;
        if (failNext) return Promise.reject(new Error('unavailable'));
        return Promise.resolve({
          stateHex: '',
          recordsHex: [],
          status: {
            workspaceId: 'team',
            genesisHash: '11'.repeat(32),
            length: 1,
            headHash: '11'.repeat(32),
            stateDigest: '22'.repeat(32),
            epoch: 0,
            rotationRequired: false,
            deviceKind: 'recovery',
            memberRole: 'owner',
            hasDeviceCredential: true,
            hasCurrentKey: true,
            continuityPending: false,
          },
        });
      },
    } as unknown as E2eeWorkspaceRuntime;
    await render(<E2eeTeamSettingsHost runtime={runtime} workspaceId="team" accountId="account" />);
    expect(container.querySelector('[data-testid="e2ee-team-host-loading"]')).not.toBeNull();

    // Error state exposes retry button.
    await render(
      <E2eeTeamSettingsHost
        runtime={{ ...runtime, ledgerView: runtime.ledgerView }}
        workspaceId="team"
        accountId="account"
      />
    );
    await settle();
    expect(container.querySelector('[data-testid="e2ee-team-host-error"]')).not.toBeNull();
    failNext = false;
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="e2ee-team-host-retry"]')!.click()
    );
    await settle();
    expect(
      container.querySelector('[data-testid="e2ee-team-host-desktop-required"]')
    ).not.toBeNull();
  });

  it('surfaces unauthorized and conflict on member approval instead of retryOriginal', async () => {
    for (const code of ['e2ee_member_management_unauthorized', 'e2ee_member_management_conflict']) {
      await render(
        <E2eeTeamSettings
          workspaceId="team"
          runtime={{
            createMemberInvitation: async () => offer,
            memberJoinRequests: async () => ({
              ...empty,
              items: [application('applicant', 'link')],
            }),
            approveMemberJoin: async () => {
              throw Object.assign(new Error(code), { code });
            },
            rejectMemberJoin: async () => ({ state: 'rejected' }),
            revokeMemberInvitation: async () => ({ revoked: true }),
          }}
        />
      );
      await settle();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-testid="e2ee-join-approve"]')!.click()
      );
      await settle();
      const expected = code.endsWith('unauthorized')
        ? 'e2ee.team.error.unauthorized'
        : 'e2ee.team.error.conflict';
      expect(container.textContent).toContain(expected);
      expect(container.textContent).not.toContain('e2ee.team.retryOriginal');
    }
  });

  it('offers direct open for existing members and separates expired links from pin mismatch', async () => {
    const opened: Array<{ slug: string | null; id?: string }> = [];
    const baseRuntime = {
      prepareMemberJoin: async () => ({ requestId: 'r1', state: 'pending' as const }),
      pendingMemberJoin: async () => null,
      claimMemberJoin: async () => ({ state: 'pending' as const, ready: false }),
    };
    await render(
      <E2eeMemberJoin
        offer={offer}
        runtime={baseRuntime}
        accountId="u1"
        emailVerified
        alreadyMember
        alreadyMemberSlug="team-slug"
        preview={{ status: 'unavailable' }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={(slug, id) => opened.push({ slug, id })}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(container.textContent).toContain('e2ee.team.alreadyMember');
    await act(async () => button('e2ee.team.openWorkspace').click());
    expect(opened).toEqual([{ slug: 'team-slug', id: offer.workspaceId }]);

    await render(
      <E2eeMemberJoin
        offer={offer}
        runtime={baseRuntime}
        accountId="u1"
        emailVerified
        preview={{ status: 'unavailable' }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(container.textContent).toContain('e2ee.team.inviteExpired');

    await render(
      <E2eeMemberJoin
        offer={offer}
        runtime={baseRuntime}
        accountId="u1"
        emailVerified
        preview={{
          status: 'available',
          workspaceName: 'Team',
          workspaceSlug: 'team-slug',
          offer: { ...offer, genesisHash: 'ff'.repeat(32) },
          recipientEmailMasked: null,
          matchesRecipient: true,
        }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(container.textContent).toContain('e2ee.team.pinMismatch');
  });

  it('keeps an earlier request until the email invitation matches this login', async () => {
    const email = { ...link, mode: 'email' as const };
    let pending = 'earlier';
    const runtime = {
      ...joinRuntime,
      pendingMemberJoin: async () => ({
        offer: { ...link, token: '55'.repeat(32) },
        requestId: pending,
      }),
      cancelPendingMemberJoin: async () => {
        pending = 'cancelled';
        return { state: 'cancelled' };
      },
      prepareMemberJoin: async () => {
        pending = 'new';
        return { requestId: pending, state: 'pending' as const };
      },
    };
    const show = (
      matchesRecipient: boolean | null,
      genesisRecordHex = askable.preview.genesisRecordHex
    ) =>
      render(
        <E2eeMemberJoin
          {...askable}
          offer={email}
          linkSecret={undefined}
          preview={{ ...askable.preview, offer: email, matchesRecipient, genesisRecordHex }}
          accountId="lin"
          emailVerified
          runtime={runtime}
        />
      );
    await show(false);
    expect(step()).toBe('wrongEmail');
    expect(button('e2ee.team.switchAccount')).toBeDefined();
    expect(button('e2ee.team.cancelPreviousJoin')).toBeUndefined();
    await show(null); // A public preview from before sign-in.
    expect(button('e2ee.team.cancelPreviousJoin')).toBeUndefined();
    expect(pending).toBe('earlier');
    await show(true, '00'); // This preview does not carry the record the invitation pins.
    await press('e2ee-invitation-cancel-previous');
    expect(pending).toBe('earlier');
    await show(true);
    expect(step()).toBe('previous');
    // The invitation expired while the question was open.
    vi.setSystemTime(email.expiresAt);
    await press('e2ee-invitation-cancel-previous');
    expect(pending).toBe('earlier');
    expect(step()).toBe('newLink');
  });

  it('cancels an earlier pending request from another invitation before submitting this one', async () => {
    const link = { ...offer, genesisHash: ledgerVector.anchor };
    const previousOffer: E2eeMemberOffer = { ...link, token: '55'.repeat(32) };
    const available = {
      status: 'available' as const,
      offer: link,
      genesisRecordHex: ledgerVector.records[0]!.hex,
      workspaceName: 'Team',
      workspaceSlug: 'team',
      recipientEmailMasked: null,
      matchesRecipient: null,
    };
    const calls: string[] = [];
    let previous: { offer: E2eeMemberOffer; requestId: string } | null = {
      offer: previousOffer,
      requestId: 'prev-req',
    };
    const runtime = {
      pendingMemberJoin: async () => previous,
      cancelPendingMemberJoin: async (workspaceId: string, expectedRequestId?: string) => {
        calls.push(`cancel:${workspaceId}:${expectedRequestId}`);
        previous = null;
        return { state: 'cancelled' };
      },
      prepareMemberJoin: async (target: E2eeMemberOffer) => {
        calls.push(`prepare:${target.token}`);
        return { requestId: 'new-req', state: 'pending' as const };
      },
      claimMemberJoin: async () => ({ state: 'pending' as const, ready: false }),
    };
    await render(
      <E2eeMemberJoin
        offer={link}
        linkSecret={linkSecret}
        runtime={runtime}
        accountId="account"
        emailVerified
        preview={available}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(container.textContent).toContain('e2ee.team.previousJoinPending');
    expect(button('e2ee.team.submit')).toBeUndefined();
    await act(async () => button('e2ee.team.cancelPreviousJoin').click());
    await settle();
    expect(calls).toEqual([`cancel:${link.workspaceId}:prev-req`, `prepare:${link.token}`]);
    expect(container.textContent).toContain('e2ee.team.waitingApproval');

    // An earlier request already being admitted is resumed, never replaced.
    calls.length = 0;
    previous = { offer: previousOffer, requestId: 'prev-req' };
    await act(async () => root.unmount());
    root = createRoot(container);
    await render(
      <E2eeMemberJoin
        offer={link}
        linkSecret={linkSecret}
        runtime={{
          ...runtime,
          cancelPendingMemberJoin: async () => ({ state: 'admitting' }),
        }}
        accountId="account"
        emailVerified
        preview={available}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    await act(async () => button('e2ee.team.cancelPreviousJoin').click());
    await settle();
    expect(calls).toEqual([]);
    expect(container.textContent).toContain('e2ee.team.waitingApproval');
  });

  it.each([
    ['nobody answered', { state: 'pending' }, 'previous'],
    ['was refused', { state: 'rejected' }, 'ask'],
    ['was taken back', { state: 'cancelled' }, 'ask'],
    ['was allowed', { state: 'committed' }, 'key'],
    // Asking about it would send it after all.
    ['never left', { state: 'pending', submitted: false }, 'previous'],
  ])(
    'asks about an earlier request only while it waits: one that %s',
    async (_label, { state, submitted }, next) => {
      const claim = vi.fn(async (_workspace: string, requestId: string) => ({
        state: requestId === 'earlier' ? state : 'pending',
        ready: false,
      }));
      await render(
        <E2eeMemberJoin
          {...askable}
          runtime={{
            ...joinRuntime,
            pendingMemberJoin: async () => ({
              offer: { ...link, token: '55'.repeat(32) },
              requestId: 'earlier',
              submitted,
            }),
            claimMemberJoin: claim,
          }}
          accountId="lin"
          emailVerified
        />
      );
      await settle();
      expect(step()).toBe(next);
      expect(claim.mock.calls.length > 0).toBe(submitted === undefined);
      if (next !== 'ask') return;
      await press('e2ee-invitation-submit');
      await settle();
      expect(step()).toBe('waiting');
    }
  );

  it('offers to open the workspace when submission reports an existing membership', async () => {
    const opened: Array<[string | null, string | undefined]> = [];
    const link = { ...offer, genesisHash: ledgerVector.anchor };
    await render(
      <E2eeMemberJoin
        offer={link}
        linkSecret={linkSecret}
        runtime={{
          pendingMemberJoin: async () => null,
          prepareMemberJoin: async () => {
            throw new Error('already_member');
          },
          claimMemberJoin: async () => ({ state: 'pending' as const, ready: false }),
        }}
        accountId="account"
        emailVerified
        preview={{
          status: 'available',
          offer: link,
          genesisRecordHex: ledgerVector.records[0]!.hex,
          workspaceName: 'Team',
          workspaceSlug: 'team',
          recipientEmailMasked: null,
          matchesRecipient: null,
        }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={(slug, id) => opened.push([slug, id])}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    await act(async () => button('e2ee.team.submit').click());
    await settle();
    expect(container.textContent).toContain('e2ee.team.alreadyMember');
    expect(container.textContent).not.toContain('e2ee.team.retryOriginal');
    expect(button('e2ee.team.submit')).toBeUndefined();
    await act(async () => button('e2ee.team.openWorkspace').click());
    expect(opened).toEqual([['team', link.workspaceId]]);
  });

  it('shows WebAssembly guidance card and blocks joining when WebAssembly is unavailable', async () => {
    setXWingHpkeWasmEnabled(false);
    try {
      const runtime = {
        ...joinRuntime,
        prepareMemberJoin: async () => {
          throw new Error('must not prepare join without WebAssembly');
        },
      };
      await render(
        <E2eeMemberJoin
          offer={offer}
          linkSecret={linkSecret}
          runtime={runtime}
          accountId="u1"
          emailVerified
          preview={{
            status: 'available',
            workspaceName: 'Team',
            workspaceSlug: 'team-slug',
            offer,
            recipientEmailMasked: null,
            matchesRecipient: true,
          }}
          onSignInRequested={() => {}}
          onEmailVerificationRequested={() => {}}
          onWorkspaceRequested={() => {}}
          onHomeRequested={() => {}}
        />
      );
      await settle();
      const card = container.querySelector('[data-testid="e2ee-wasm-unavailable-card"]');
      expect(card).not.toBeNull();
      expect(card!.textContent).toContain('e2ee.failure.wasmUnavailable.title');
      expect(card!.textContent).toContain('e2ee.failure.wasmUnavailable.body');
      expect(container.querySelector('[data-testid="e2ee-invitation-submit"]')).toBeNull();
    } finally {
      setXWingHpkeWasmEnabled(true);
    }
  });

  it('stops first-use polling on snapshot-budget-exceeded and retries with an admin checkpoint anchor', async () => {
    vi.useFakeTimers();
    try {
      const claims: Array<{
        workspaceId: string;
        requestId: string;
        recoveryAnchor?: { checkpointPosition: number; checkpointHash: string };
      }> = [];
      const emailOffer = { ...offer, mode: 'email' as const };
      const runtime = {
        prepareMemberJoin: async () => ({ requestId: 'r-budget', state: 'pending' as const }),
        pendingMemberJoin: async () => ({
          offer: emailOffer,
          requestId: 'r-budget',
          joined: false,
        }),
        claimMemberJoin: async (
          workspaceId: string,
          requestId: string,
          recoveryAnchor?: { checkpointPosition: number; checkpointHash: string }
        ) => {
          claims.push({ workspaceId, requestId, recoveryAnchor });
          if (!recoveryAnchor) throw new Error('e2ee_snapshot-budget-exceeded');
          return { state: 'committed' as const, ready: true };
        },
      };
      await render(
        <E2eeMemberJoin
          offer={emailOffer}
          runtime={runtime}
          accountId="u1"
          emailVerified
          preview={{
            status: 'available',
            workspaceName: 'Team',
            workspaceSlug: 'team-slug',
            offer: emailOffer,
            recipientEmailMasked: null,
            matchesRecipient: true,
          }}
          onSignInRequested={() => {}}
          onEmailVerificationRequested={() => {}}
          onWorkspaceRequested={() => {}}
          onHomeRequested={() => {}}
        />
      );
      await settle();
      expect(claims).toHaveLength(1);
      expect(claims[0]!.recoveryAnchor).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(claims).toHaveLength(1);
      const panel = container.querySelector('[data-testid="e2ee-recovery-anchor-panel"]');
      expect(panel).not.toBeNull();
      const input = container.querySelector(
        '[data-testid="e2ee-recovery-anchor-input"]'
      ) as HTMLInputElement;
      const hash = 'ab'.repeat(32);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(input, `129:${hash}`);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const submitBtn = container.querySelector(
        '[data-testid="e2ee-recovery-anchor-submit"]'
      ) as HTMLButtonElement;
      await act(async () => {
        submitBtn.click();
      });
      await settle();
      expect(claims).toHaveLength(2);
      expect(claims[1]).toEqual({
        workspaceId: emailOffer.workspaceId,
        requestId: 'r-budget',
        recoveryAnchor: { checkpointPosition: 129, checkpointHash: hash },
      });
      expect(readE2eeSetup(localStorage, 'u1', emailOffer.workspaceId).arrival).toBe('joined');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling and shows upgrade guidance on e2ee_upgrade-required', async () => {
    vi.useFakeTimers();
    try {
      let claimCalls = 0;
      const runtime = {
        prepareMemberJoin: async () => ({ requestId: 'r-upgrade', state: 'pending' as const }),
        pendingMemberJoin: async () => ({
          offer,
          requestId: 'r-upgrade',
          joined: false,
        }),
        claimMemberJoin: async () => {
          claimCalls++;
          throw new Error('e2ee_upgrade-required');
        },
      };
      await render(
        <E2eeMemberJoin
          offer={offer}
          runtime={runtime}
          accountId="u1"
          emailVerified
          preview={{
            status: 'available',
            workspaceName: 'Team',
            workspaceSlug: 'team-slug',
            offer,
            recipientEmailMasked: null,
            matchesRecipient: true,
          }}
          onSignInRequested={() => {}}
          onEmailVerificationRequested={() => {}}
          onWorkspaceRequested={() => {}}
          onHomeRequested={() => {}}
        />
      );
      await settle();
      expect(claimCalls).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(claimCalls).toBe(1);
      const upgradePanel = container.querySelector('[data-testid="e2ee-upgrade-required-panel"]');
      expect(upgradePanel).not.toBeNull();
      expect(upgradePanel?.textContent).toContain('e2ee.web.joinUpgrade');
      expect(upgradePanel?.textContent).toContain('common.refresh');
      expect(upgradePanel?.textContent).not.toContain('e2ee.team.downloadDesktop');
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-shows recovery anchor input and stops polling when submitted recovery anchor is rejected', async () => {
    vi.useFakeTimers();
    try {
      const emailOffer = {
        version: 2 as const,
        workspaceId: 'ws-email-bad-anchor',
        token: '33'.repeat(32),
        genesisHash: '11'.repeat(32),
        expiresAt: Date.now() + 60_000,
        mode: 'email' as const,
      };
      let claimCalls = 0;
      const runtime = {
        prepareMemberJoin: async () => ({ requestId: 'r-bad-anchor', state: 'pending' as const }),
        pendingMemberJoin: async () => ({
          offer: emailOffer,
          requestId: 'r-bad-anchor',
          joined: false,
        }),
        claimMemberJoin: async (
          _ws: string,
          _req: string,
          recoveryAnchor?: { checkpointPosition: number; checkpointHash: string }
        ) => {
          claimCalls++;
          if (!recoveryAnchor) throw new Error('e2ee_snapshot-budget-exceeded');
          throw new Error('e2ee_conflict');
        },
      };
      await render(
        <E2eeMemberJoin
          offer={emailOffer}
          runtime={runtime}
          accountId="u1"
          emailVerified
          preview={{
            status: 'available',
            workspaceName: 'Team',
            workspaceSlug: 'team-slug',
            offer: emailOffer,
            recipientEmailMasked: null,
            matchesRecipient: true,
          }}
          onSignInRequested={() => {}}
          onEmailVerificationRequested={() => {}}
          onWorkspaceRequested={() => {}}
          onHomeRequested={() => {}}
        />
      );
      await settle();
      expect(claimCalls).toBe(1);
      const input = container.querySelector(
        '[data-testid="e2ee-recovery-anchor-input"]'
      ) as HTMLInputElement;
      expect(input).not.toBeNull();
      const badAnchor = `129:${'ab'.repeat(32)}`;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, badAnchor);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        (
          container.querySelector(
            '[data-testid="e2ee-recovery-anchor-submit"]'
          ) as HTMLButtonElement
        ).click();
      });
      await settle();
      expect(claimCalls).toBe(2);
      const reopenedInput = container.querySelector(
        '[data-testid="e2ee-recovery-anchor-input"]'
      ) as HTMLInputElement;
      expect(reopenedInput).not.toBeNull();
      expect(reopenedInput.value).toBe(badAnchor);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(claimCalls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('immediately halts reopened upgrade-required joins', async () => {
    const emailOffer = {
      version: 2 as const,
      workspaceId: 'ws-email-pos0',
      token: '44'.repeat(32),
      genesisHash: '11'.repeat(32),
      expiresAt: Date.now() + 60_000,
      mode: 'email' as const,
    };
    let claimCalls = 0;
    await render(
      <E2eeMemberJoin
        offer={emailOffer}
        runtime={{
          prepareMemberJoin: async () => ({ requestId: 'r-pos0', state: 'pending' as const }),
          pendingMemberJoin: async () => ({
            offer: emailOffer,
            requestId: 'r-pos0',
            upgradeRequired: true,
          }),
          claimMemberJoin: async () => {
            claimCalls++;
            return { ready: false, state: 'pending' as const };
          },
        }}
        accountId="u1"
        emailVerified
        preview={undefined}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(claimCalls).toBe(0);
    expect(container.querySelector('[data-testid="e2ee-upgrade-required-panel"]')).not.toBeNull();
  });

  it('accountPairingHints preserves valid membershipId for non-owner members', async () => {
    const { accountPairingHints } = await import('@/lib/e2ee-account-pairing-ipc');
    const membershipId = '22'.repeat(16);
    const genesisHash = '11'.repeat(32);
    expect(
      accountPairingHints({
        status: 'ready',
        workspaces: [
          {
            id: 'ws-member',
            name: 'Team',
            slug: 'team',
            role: 'member',
            contentMode: 'e2ee',
            genesisHash,
            membershipId,
          },
        ],
      })
    ).toEqual([{ workspaceId: 'ws-member', name: 'Team', genesisHash, membershipId }]);
  });

  it('attaches #fragment linkSecret on self-shared link creation, scrubs hash on invitee open, verifies requestMac and approves cleanly', async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    const createInputs: unknown[] = [];
    const linkOffer: E2eeMemberOffer = {
      ...offer,
      token: '77'.repeat(32),
      mode: 'link',
      expiresAt: Date.now() + 60_000,
    };
    const keyPackageHex = JSON.stringify({
      version: 2,
      evidenceHex: joining.evidenceHex,
      credentialHash: 'cc'.repeat(32),
      bindingSignature: 'dd'.repeat(96),
    });
    let currentItems: E2eeMemberReplies['pending']['items'] = [];
    const approvedIds: string[] = [];
    const teamRuntime = {
      createMemberInvitation: async (input: unknown) => {
        createInputs.push(input);
        return linkOffer;
      },
      memberJoinRequests: async () => ({
        // The relay names another workspace under the same token.
        invitations: [{ ...linkOffer, genesisHash: 'f0'.repeat(32) }],
        items: currentItems,
        hasMore: false,
        seatPreview: { status: 'not_billed' as const, reason: 'free' as const },
      }),
      approveMemberJoin: async (_ws: string, requestId: string) => {
        approvedIds.push(requestId);
        return { admitted: true, keyPending: false, keyDelivery: 'delivered' as const };
      },
      rejectMemberJoin: async () => ({ state: 'rejected' as const }),
      revokeMemberInvitation: async () => ({ revoked: true as const }),
      setMemberRole: async () => {},
    };

    await render(
      <E2eeTeamSettings
        runtime={teamRuntime}
        workspaceId={linkOffer.workspaceId}
        role="owner"
        members={[]}
      />
    );
    await settle();

    // Admin creates a self-shared link: linkSecret stays local + #fragment, never sent to server.
    const createLinkButton = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'e2ee.team.createLink'
    );
    expect(createLinkButton).toBeTruthy();
    await act(async () => {
      createLinkButton!.click();
    });
    await settle();

    expect(createInputs).toEqual([{ workspaceId: linkOffer.workspaceId, mode: 'link' }]);
    const savedSecret = readMemberInviteLinkSecret(linkOffer.workspaceId, linkOffer.token);
    expect(savedSecret).toMatch(/^[A-Za-z0-9_-]{22}$/);

    // Generated URL includes #fragment secret and round-trips through desktop deep link.
    const sharePath = memberJoinPath(linkOffer, savedSecret!);
    expect(sharePath).toContain(`&s=${savedSecret}`);
    expect(resolveDesktopInviteDeepLinkPath(desktopMemberJoinLink(linkOffer, savedSecret!))).toBe(
      sharePath
    );

    // Invitee opens the link: #fragment secret is extracted and scrubbed from window.location.hash.
    window.history.replaceState(null, '', sharePath);
    const parsed = readMemberOfferWithSecret(linkOffer.token);
    expect(parsed?.offer.token).toBe(linkOffer.token);
    expect(parsed?.linkSecret).toBe(savedSecret);
    expect(window.location.hash).not.toContain('s=');

    // Invitee submits join request with linkSecret -> computes requestMac.
    const submittedMac = computeMemberJoinRequestMac({
      linkSecret: parsed!.linkSecret!,
      workspaceId: linkOffer.workspaceId,
      genesisHash: linkOffer.genesisHash,
      token: linkOffer.token,
      keyPackageHex,
    });
    currentItems = [
      {
        id: 'req-verified',
        workspaceId: linkOffer.workspaceId,
        accountId: 'acct-invitee',
        keyPackageHex,
        signingPublicKey: 'ee'.repeat(32),
        requestId: '11'.repeat(16),
        source: 'link',
        state: 'pending',
        expiresAt: linkOffer.expiresAt,
        offer: linkOffer,
        requestMac: submittedMac,
        applicantName: 'Alice',
        applicantEmail: 'alice@example.com',
      },
    ];

    // Creating admin device refreshes and sees Verified via link, approves, and keeps the secret
    // so the reusable link still verifies subsequent joiners until revoked or expired.
    await render(
      <E2eeTeamSettings
        key="after-submit"
        runtime={teamRuntime}
        workspaceId={linkOffer.workspaceId}
        role="owner"
        members={[]}
      />
    );
    await settle();

    const trustBadge = container.querySelector('[data-testid="e2ee-join-trust-status"]');
    expect(trustBadge?.getAttribute('data-trust')).toBe('verified');
    expect(trustBadge?.textContent).toBe('e2ee.team.requestTrustVerified');
    const shownId = container.querySelector('[data-testid="e2ee-join-device-id"]');
    expect(shownId?.textContent).toBe(shortE2eeDeviceId(joining.subjectDeviceId));
    expect(shownId?.getAttribute('title')).toBe(joining.subjectDeviceId);
    const approveBtn = container.querySelector(
      '[data-testid="e2ee-join-approve"]'
    ) as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(false);
    await act(async () => {
      approveBtn.click();
    });
    await settle();
    expect(approvedIds).toEqual(['11'.repeat(16)]);
    expect(readMemberInviteLinkSecret(linkOffer.workspaceId, linkOffer.token)).toBe(savedSecret);

    // Copying from the list hands out what this device signed, not the relay's entry.
    const clipboard = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboard },
    });
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="e2ee-invitation-copy"]')!.click()
    );
    await settle();
    expect(clipboard).toHaveBeenCalledWith(memberInvitationUrl(linkOffer, savedSecret!));

    // A revoked link is handed out no more, but its secret still checks requests from it.
    const revokeBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'e2ee.team.revoke'
    );
    expect(revokeBtn).toBeTruthy();
    await act(async () => {
      revokeBtn!.click();
    });
    await settle();
    expect(readMemberInviteLink(linkOffer.workspaceId, linkOffer.token)).toBeNull();
    expect(readMemberInviteLinkSecret(linkOffer.workspaceId, linkOffer.token)).toBe(savedSecret);
  });

  it('blocks approval with tamper warning when server omits or forges requestMac or swaps keyPackageHex', async () => {
    window.localStorage.clear();
    const linkSecret = generateMemberLinkSecret();
    const linkOffer: E2eeMemberOffer = {
      ...offer,
      token: '88'.repeat(32),
      mode: 'link',
      expiresAt: Date.now() + 60_000,
    };
    saveMemberInviteLink(linkOffer, linkSecret);
    const genuineKeyPackage = JSON.stringify({ version: 2, evidenceHex: 'aa'.repeat(32) });
    const swappedKeyPackage = JSON.stringify({ version: 2, evidenceHex: 'ff'.repeat(32) });
    const genuineMac = computeMemberJoinRequestMac({
      linkSecret,
      workspaceId: linkOffer.workspaceId,
      genesisHash: linkOffer.genesisHash,
      token: linkOffer.token,
      keyPackageHex: genuineKeyPackage,
    });
    const approvedIds: string[] = [];
    const teamRuntime = {
      createMemberInvitation: async () => linkOffer,
      memberJoinRequests: async () => ({
        invitations: [linkOffer],
        items: [
          {
            id: 'req-missing-mac',
            workspaceId: linkOffer.workspaceId,
            accountId: 'acct-evil-1',
            keyPackageHex: swappedKeyPackage,
            signingPublicKey: 'aa'.repeat(32),
            requestId: 'aa'.repeat(16),
            source: 'link' as const,
            state: 'pending' as const,
            expiresAt: linkOffer.expiresAt,
            offer: linkOffer,
            applicantName: 'Missing MAC',
            applicantEmail: 'evil1@example.com',
          },
          {
            id: 'req-swapped-key',
            workspaceId: linkOffer.workspaceId,
            accountId: 'acct-evil-2',
            keyPackageHex: swappedKeyPackage,
            signingPublicKey: 'bb'.repeat(32),
            requestId: 'bb'.repeat(16),
            source: 'link' as const,
            state: 'pending' as const,
            expiresAt: linkOffer.expiresAt,
            offer: linkOffer,
            requestMac: genuineMac,
            applicantName: 'Swapped Key',
            applicantEmail: 'evil2@example.com',
          },
        ],
        hasMore: false,
        seatPreview: { status: 'not_billed' as const, reason: 'free' as const },
      }),
      approveMemberJoin: async (_ws: string, requestId: string) => {
        approvedIds.push(requestId);
        return { admitted: true, keyPending: false };
      },
      rejectMemberJoin: async () => ({ state: 'rejected' as const }),
      revokeMemberInvitation: async () => ({ revoked: true as const }),
      setMemberRole: async () => {},
    };

    await render(
      <E2eeTeamSettings
        runtime={teamRuntime}
        workspaceId={linkOffer.workspaceId}
        role="owner"
        members={[]}
      />
    );
    await settle();

    for (const reqId of ['aa'.repeat(16), 'bb'.repeat(16)]) {
      const card = container.querySelector(`[data-request-id="${reqId}"]`);
      expect(
        card?.querySelector('[data-testid="e2ee-join-trust-status"]')?.getAttribute('data-trust')
      ).toBe('tampered');
      expect(card?.querySelector('[data-testid="e2ee-join-tamper-warning"]')?.textContent).toBe(
        'e2ee.team.requestTrustTamperedDetail'
      );
      const approveBtn = card?.querySelector(
        '[data-testid="e2ee-join-approve"]'
      ) as HTMLButtonElement;
      expect(approveBtn.disabled).toBe(true);
      await act(async () => {
        approveBtn.click();
      });
    }
    expect(approvedIds).toEqual([]);
  });

  it('marks email invitations and other-device links as unverified with safety-code guidance and keeps explicit manual approval', async () => {
    window.localStorage.clear();
    const emailOffer: E2eeMemberOffer = {
      ...offer,
      token: '99'.repeat(32),
      mode: 'email',
      expiresAt: Date.now() + 60_000,
    };
    const otherDeviceLinkOffer: E2eeMemberOffer = {
      ...offer,
      token: '66'.repeat(32),
      mode: 'link',
      expiresAt: Date.now() + 60_000,
    };
    const approvedIds: string[] = [];
    const teamRuntime = {
      createMemberInvitation: async () => emailOffer,
      memberJoinRequests: async () => ({
        invitations: [emailOffer, otherDeviceLinkOffer],
        items: [
          {
            id: 'req-email',
            workspaceId: emailOffer.workspaceId,
            accountId: 'acct-email',
            keyPackageHex: JSON.stringify({ version: 2, evidenceHex: '11'.repeat(32) }),
            signingPublicKey: '11'.repeat(32),
            requestId: 'cc'.repeat(16),
            source: 'email' as const,
            state: 'pending' as const,
            expiresAt: emailOffer.expiresAt,
            offer: emailOffer,
            applicantName: 'Email User',
            applicantEmail: 'email@example.com',
          },
          {
            id: 'req-other-device',
            workspaceId: otherDeviceLinkOffer.workspaceId,
            accountId: 'acct-other',
            keyPackageHex: JSON.stringify({ version: 2, evidenceHex: '22'.repeat(32) }),
            signingPublicKey: '22'.repeat(32),
            requestId: 'dd'.repeat(16),
            source: 'link' as const,
            state: 'pending' as const,
            expiresAt: otherDeviceLinkOffer.expiresAt,
            offer: otherDeviceLinkOffer,
            applicantName: 'Other Device Link',
            applicantEmail: 'other@example.com',
          },
        ],
        hasMore: false,
        seatPreview: { status: 'not_billed' as const, reason: 'free' as const },
      }),
      approveMemberJoin: async (_ws: string, requestId: string) => {
        approvedIds.push(requestId);
        return { admitted: true, keyPending: false };
      },
      rejectMemberJoin: async () => ({ state: 'rejected' as const }),
      revokeMemberInvitation: async () => ({ revoked: true as const }),
      setMemberRole: async () => {},
    };

    await render(
      <E2eeTeamSettings
        runtime={teamRuntime}
        workspaceId={emailOffer.workspaceId}
        role="owner"
        members={[]}
      />
    );
    await settle();

    const emailCard = container.querySelector(`[data-request-id="${'cc'.repeat(16)}"]`);
    expect(
      emailCard?.querySelector('[data-testid="e2ee-join-trust-status"]')?.getAttribute('data-trust')
    ).toBe('unverified');
    expect(emailCard?.querySelector('[data-testid="e2ee-join-unverified-hint"]')?.textContent).toBe(
      'e2ee.team.requestTrustEmailDetail'
    );
    const emailApprove = emailCard?.querySelector(
      '[data-testid="e2ee-join-approve"]'
    ) as HTMLButtonElement;
    expect(emailApprove.disabled).toBe(false);

    const otherCard = container.querySelector(`[data-request-id="${'dd'.repeat(16)}"]`);
    expect(
      otherCard?.querySelector('[data-testid="e2ee-join-trust-status"]')?.getAttribute('data-trust')
    ).toBe('unverified');
    expect(otherCard?.querySelector('[data-testid="e2ee-join-unverified-hint"]')?.textContent).toBe(
      'e2ee.team.requestTrustUnverifiedDetail'
    );

    await act(async () => {
      emailApprove.click();
    });
    await settle();
    expect(approvedIds).toEqual(['cc'.repeat(16)]);
  });

  it('blocks copying or showing an active link invitation whose local #s= secret is missing', async () => {
    window.localStorage.clear();
    const clipboard = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboard },
    });
    const linkOffer: E2eeMemberOffer = {
      ...offer,
      token: '77'.repeat(32),
      mode: 'link',
      expiresAt: Date.now() + 60_000,
    };
    const teamRuntime = {
      createMemberInvitation: async () => linkOffer,
      memberJoinRequests: async () => ({
        invitations: [linkOffer],
        items: [],
        hasMore: false,
        seatPreview: { status: 'not_billed' as const, reason: 'free' as const },
      }),
      approveMemberJoin: async () => ({ admitted: true, keyPending: false }),
      rejectMemberJoin: async () => ({ state: 'rejected' as const }),
      revokeMemberInvitation: async () => ({ revoked: true as const }),
      setMemberRole: async () => {},
    };
    await render(<E2eeTeamSettings runtime={teamRuntime} workspaceId={linkOffer.workspaceId} />);
    await settle();

    expect(
      container.querySelector('[data-testid="e2ee-invitation-secret-missing"]')?.textContent
    ).toBe('e2ee.team.linkSecretMissing');
    const copyBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="e2ee-invitation-copy"]'
    )!;
    const showBtn = button('e2ee.team.showLink');
    const revokeBtn = button('e2ee.team.revoke');
    expect(copyBtn.disabled).toBe(true);
    expect(showBtn.disabled).toBe(true);
    expect(revokeBtn.disabled).toBe(false);
    await act(async () => {
      copyBtn.click();
      showBtn.click();
    });
    expect(clipboard).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="e2ee-invitation-link"]')).toBeNull();
  });

  it('reports attention for pending email join requests in useMemberJoinAttention', async () => {
    const runtime = {
      memberJoinRequests: async () => ({
        ...empty,
        items: [application('email-req', 'email')],
      }),
    } as unknown as E2eeWorkspaceRuntime;
    function Probe() {
      const attention = useMemberJoinAttention(runtime, 'team', 'account', true);
      return <span data-testid="attention">{String(attention)}</span>;
    }
    await render(<Probe />);
    await settle();
    expect(container.querySelector('[data-testid="attention"]')?.textContent).toBe('true');
  });

  /** An invitation that this visitor can use, wherever it is open. */
  const invited = {
    offer,
    linkSecret,
    preview: {
      status: 'available' as const,
      offer,
      workspaceName: 'Team',
      workspaceSlug: 'team',
      recipientEmailMasked: null,
      matchesRecipient: null,
    },
    onSignInRequested: () => {},
    onEmailVerificationRequested: () => {},
    onWorkspaceRequested: () => {},
    onHomeRequested: () => {},
  };
  /** The same, with the genesis record that asking to join needs. */
  const link = { ...offer, genesisHash: ledgerVector.anchor };
  const askable = {
    ...invited,
    offer: link,
    preview: {
      ...invited.preview,
      offer: link,
      genesisRecordHex: ledgerVector.records[0]!.hex,
    },
  };
  const joinRuntime = {
    prepareMemberJoin: async () => ({ requestId: 'r1', state: 'pending' as const }),
    pendingMemberJoin: async () => null,
    claimMemberJoin: async () => ({ state: 'pending' as const, ready: false }),
  };
  it('has whoever calls the applicant compare the key that would be let in', async () => {
    const code = () => document.querySelector('[data-testid="e2ee-code-to-compare"]')?.textContent;
    const own = memberSafetyNumber(keyPackage.keyPackageHex);
    // Lin reads out what her own device retained, whatever the server answers or lists.
    let retained: { offer: E2eeMemberOffer; requestId: string; safetyNumber: string } | null = null;
    await render(
      <E2eeMemberJoin
        {...askable}
        runtime={{
          ...joinRuntime,
          pendingMemberJoin: async () => retained,
          prepareMemberJoin: async () => {
            retained = { offer: link, requestId: 'lin', safetyNumber: own };
            return { ...application('lin', 'link'), keyPackageHex: swappedKeyPackageHex };
          },
        }}
        accountId="lin"
        emailVerified
      />
    );
    await settle();
    await press('e2ee-invitation-submit');
    await settle();
    expect(step()).toBe('waiting');
    expect(code()).toBe(own);

    const ask = async (request: ReturnType<typeof application>) => {
      await render(
        <E2eeTeamSettings
          key={request.requestId}
          workspaceId="team"
          runtime={{
            createMemberInvitation: async () => offer,
            memberJoinRequests: async () => ({ ...empty, items: [request] }),
            approveMemberJoin: async () => ({ admitted: true, keyPending: false }),
            rejectMemberJoin: async () => ({ state: 'rejected' }),
            revokeMemberInvitation: async () => ({ revoked: true }),
          }}
        />
      );
      await settle();
    };
    await ask(application('link', 'link'));
    expect(code()).toBe(own);
    await ask(application('email', 'email'));
    expect(code()).toBe(own);
    // The server lists Lin with a key of its own: the code she reads out is another.
    await ask({ ...application('swapped', 'link'), keyPackageHex: swappedKeyPackageHex });
    expect(code()).toBe(memberSafetyNumber(swappedKeyPackageHex));
    expect(code()).not.toBe(own);
  });

  it.each([
    ['allowed', 'e2ee.team.alreadyAllowed'],
    ['rejected', undefined],
  ] as const)('tells what became of a rejection: %s', async (state, message) => {
    await render(
      <E2eeTeamSettings
        workspaceId="team"
        runtime={{
          createMemberInvitation: async () => offer,
          memberJoinRequests: async () => ({ ...empty, items: [application('lin', 'link')] }),
          approveMemberJoin: async () => ({ admitted: true, keyPending: false }),
          rejectMemberJoin: async () => ({ state }),
          revokeMemberInvitation: async () => ({ revoked: true }),
        }}
      />
    );
    await settle();
    await act(async () => button('e2ee.team.reject').click());
    await settle();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
  });

  it('offers the app before anything else in a browser, and asks whose browser it is before it may join', async () => {
    window.sessionStorage.clear();
    // The app needs no web sign-in. The browser's own runtime may only come with one.
    for (const runtime of [undefined, joinRuntime]) {
      await render(
        <E2eeMemberJoin
          key={String(Boolean(runtime))}
          {...invited}
          runtime={runtime}
          accountId={null}
        />
      );
      await settle();
      expect(step()).toBe('app');
      expect(container.querySelector('a')?.textContent).toBe('e2ee.team.downloadDesktop');
      expect(button('e2ee.team.openDesktop')).toBeDefined();
      expect(button('e2ee.team.signIn')).toBeUndefined();
    }
    await act(async () => button('e2ee.memberJoin.useBrowser').click());
    expect(step()).toBe('consent');
    await act(async () => button('e2ee.browserConsent.getApp').click());
    expect(step()).toBe('app');
    await act(async () => button('e2ee.memberJoin.useBrowser').click());
    await press('e2ee-browser-consent-confirm');
    expect(step()).toBe('signIn');
    // Signing in leaves the page and comes back to it. The answer is still there.
    await act(async () => root.unmount());
    root = createRoot(container);
    await render(
      <E2eeMemberJoin {...invited} runtime={joinRuntime} accountId="u1" emailVerified />
    );
    await settle();
    expect(step()).toBe('ask');
  });
  it('opens the workspace by itself, once, as soon as this account lists it', async () => {
    const opened: unknown[][] = [];
    let claim = { state: 'pending', ready: false };
    const runtime = { ...joinRuntime, claimMemberJoin: async () => claim };
    const show = (slug: string | null) =>
      render(
        <E2eeMemberJoin
          {...askable}
          runtime={runtime}
          accountId="u1"
          emailVerified
          alreadyMember={slug !== null}
          alreadyMemberSlug={slug}
          onWorkspaceRequested={(...target) => opened.push(target)}
        />
      );
    await show(null);
    await settle();
    await press('e2ee-invitation-submit');
    expect(step()).toBe('waiting');
    claim = { state: 'committed', ready: true };
    await act(async () => vi.advanceTimersByTimeAsync(1_500));
    // Until the account lists it, the workspace's own page would send them elsewhere.
    expect(step()).toBe('ready');
    expect(opened).toEqual([]);
    await show('team');
    await show('team');
    expect(opened).toEqual([['team', 'team']]);
  });
  it('asks for a new link once this one has carried a request that is over', async () => {
    let retained: { offer: E2eeMemberOffer; requestId: string; submitted?: false } | null;
    const show = (key: string) =>
      render(
        <E2eeMemberJoin
          key={key}
          {...askable}
          runtime={{
            ...joinRuntime,
            pendingMemberJoin: async () => retained,
            prepareMemberJoin: async () => {
              throw new PersonalHostError({ code: 'conflict' });
            },
            cancelPendingMemberJoin: async () => {
              retained = null;
              return { state: 'cancelled' };
            },
          }}
          accountId="u1"
          emailVerified
        />
      ).then(settle);
    retained = { offer: link, requestId: 'r1' };
    await show('first visit');
    await act(async () => button('e2ee.memberJoin.cancel').click());
    await settle();
    expect(step()).toBe('cancelled');
    expect(container.querySelector('blockquote')?.textContent).toBe(
      'e2ee.memberJoin.cancelledMessage'
    );
    await show('the same link again');
    await press('e2ee-invitation-submit');
    expect(step()).toBe('newLink');
    expect(container.textContent).toContain('e2ee.memberJoin.linkSpent');
    expect(container.querySelector('blockquote')?.textContent).toBe(
      'e2ee.memberJoin.newLinkMessage'
    );
    // Asked for on another device, and kept here without ever being sent.
    retained = { offer: link, requestId: 'r1', submitted: false };
    await show('another device');
    await press('e2ee-invitation-submit');
    expect(step()).toBe('newLink');
    // An earlier request with another invitation comes first: it can be taken back here.
    retained = null;
    await show('another invitation');
    retained = { offer: { ...link, token: '55'.repeat(32) }, requestId: 'r2' };
    await press('e2ee-invitation-submit');
    expect(step()).toBe('previous');
  });
  describe('taking the request back', () => {
    let claim: { state: string; ready: boolean };
    let claims: number;
    let cancelling: PromiseWithResolvers<{ state: string }>;
    const opened = vi.fn();
    const cancel = async () => {
      cancelling = Promise.withResolvers();
      await act(async () => button('e2ee.memberJoin.cancel').click());
    };
    const waitForAnswer = async () => {
      claim = { state: 'pending', ready: false };
      claims = 0;
      opened.mockClear();
      await render(
        <E2eeMemberJoin
          {...invited}
          runtime={{
            ...joinRuntime,
            pendingMemberJoin: async () => ({ offer, requestId: 'r1' }),
            cancelPendingMemberJoin: () => cancelling.promise,
            claimMemberJoin: async () => {
              claims++;
              return claim;
            },
          }}
          accountId="u1"
          emailVerified
          alreadyMember
          alreadyMemberSlug="team"
          onWorkspaceRequested={opened}
        />
      );
      await settle();
      expect(step()).toBe('waiting');
    };
    const failure = ['e2ee.memberJoin.cancelFailed: e2ee.memberJoin.cancelFailedHelp'];

    it('offers to retry inline on the waiting request when cancellation did not reach Lody', async () => {
      await waitForAnswer();
      await cancel();
      expect(step()).toBe('cancelled');
      await act(async () => cancelling.reject(new TypeError('Failed to fetch')));
      expect(step()).toBe('waiting');
      expect(container.textContent).toContain('e2ee.memberJoin.cancelFailed');
      expect(container.textContent).toContain('e2ee.memberJoin.cancelFailedHelp');
      expect(container.textContent).not.toContain('e2ee.memberJoin.waitingMessage');
      expect(said()).toEqual([]);
      cancelling = Promise.withResolvers();
      await act(async () => button('e2ee.team.checkStatus').click());
      expect(step()).toBe('cancelled');
      expect(container.textContent).not.toContain('e2ee.memberJoin.cancelFailed');
      await act(async () => cancelling.resolve({ state: 'cancelled' }));
      expect(step()).toBe('cancelled');
      const before = claims;
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(claims).toBe(before);
    });

    it('tells whoever has left the page that it failed, and can try again from there', async () => {
      await waitForAnswer();
      await cancel();
      await render(null);
      await act(async () => cancelling.reject(new TypeError('Failed to fetch')));
      expect(said()).toEqual(failure);
      cancelling = Promise.withResolvers();
      await pressToast();
      expect(said()).toEqual([]);
      // Let in meanwhile: that stands, and only an owner or admin can undo it.
      await act(async () => cancelling.resolve({ state: 'committed' }));
      expect(said()).toEqual(['e2ee.memberJoin.cancelLate']);
    });

    it('ignores a late withdrawal after sign-out and a return to the same account', async () => {
      await waitForAnswer();
      await cancel();
      await render(null);
      await act(async () => clearLocalAuthState());
      await waitForAnswer();
      await act(async () => cancelling.resolve({ state: 'committed' }));
      expect(said()).toEqual([]);
      expect(step()).toBe('waiting');
    });

    it('removes a failed withdrawal and makes its retry inert on cross-tab replacement', async () => {
      await waitForAnswer();
      await cancel();
      await render(null);
      await act(async () => cancelling.reject(new TypeError('Failed to fetch')));
      const retry = offered()!.onClick;
      await act(async () => dropReplacedAuthState({} as LodyAuthClient));
      expect(said()).toEqual([]);
      cancelling = Promise.withResolvers();
      await act(async () => retry());
      await act(async () => cancelling.resolve({ state: 'admitting' }));
      expect(said()).toEqual([]);
      await waitForAnswer();
    });

    it.each(['cancelled', 'rejected'])(
      'never puts it down to the inviter when only the reply was lost (%s)',
      async (state) => {
        await waitForAnswer();
        await cancel();
        claim = { state, ready: false };
        await act(async () => cancelling.reject(new TypeError('Failed to fetch')));
        await settle();
        expect(step()).toBe('cancelled');
        expect(container.textContent).not.toContain('e2ee.team.rejected');
        // It did arrive, so nothing says any longer that it failed.
        expect(said()).toEqual([]);
      }
    );

    it('leaves opening the workspace to someone whose cancel failed, also on their next visit', async () => {
      await waitForAnswer();
      await cancel();
      await render(null);
      await act(async () => cancelling.reject(new TypeError('Failed to fetch')));
      expect(said()).toEqual(failure);
      await waitForAnswer();
      expect(said()).toEqual([]);
      expect(container.textContent).toContain('e2ee.memberJoin.cancelFailedHelp');
      expect(container.textContent).not.toContain('e2ee.memberJoin.waitingReturn');
      claim = { state: 'committed', ready: true };
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(step()).toBe('ready');
      expect(opened).not.toHaveBeenCalled();
      await act(async () => button('e2ee.team.openWorkspace').click());
      expect(opened).toHaveBeenCalledOnce();
    });

    it('says when they were let in first, and leaves opening the workspace to them', async () => {
      await waitForAnswer();
      await cancel();
      claim = { state: 'committed', ready: false };
      await act(async () => cancelling.resolve({ state: 'admitting' }));
      expect(step()).toBe('key');
      expect(container.textContent).toContain('e2ee.memberJoin.cancelLate');
      claim = { state: 'committed', ready: true };
      await act(async () => vi.advanceTimersByTimeAsync(5_000));
      expect(step()).toBe('ready');
      expect(container.textContent).toContain('e2ee.memberJoin.cancelLate');
      expect(opened).not.toHaveBeenCalled();
      await act(async () => button('e2ee.team.openWorkspace').click());
      expect(opened).toHaveBeenCalledOnce();
    });

    it('stays cancelled without claiming admission when the request was already rejected', async () => {
      await waitForAnswer();
      await cancel();
      await act(async () => cancelling.resolve({ state: 'rejected' }));
      expect(step()).toBe('cancelled');
      expect(container.textContent).not.toContain('e2ee.memberJoin.cancelLate');
      expect(said()).toEqual([]);
    });
  });
  it('joins in the browser on Android, whose app cannot open the workspace', async () => {
    window.sessionStorage.clear();
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Linux; Android 16)');
    await render(
      <E2eeMemberJoin {...invited} runtime={joinRuntime} accountId="u1" emailVerified />
    );
    await settle();
    expect(step()).toBe('android');
    expect(button('e2ee.team.openDesktop')).toBeUndefined();
    await press('e2ee-invitation-browser');
    expect(step()).toBe('ask');
    // Without the means to join, it leads to a device that has them.
    await render(<E2eeMemberJoin key="cannot" {...invited} accountId="u1" emailVerified />);
    await settle();
    expect(step()).toBe('elsewhere');
    expect(button('e2ee.team.copyLink')).toBeDefined();
  });

  it('sends the verification email without signing out, and checks the address when asked', async () => {
    const onEmailVerificationRequested = vi.fn();
    const onSendEmailVerification = vi.fn().mockResolvedValue(undefined);
    const onSwitchAccountRequested = vi.fn();
    const show = (emailVerified: boolean) =>
      render(
        <E2eeMemberJoin
          {...invited}
          runtime={joinRuntime}
          accountId="u1"
          email="alice@synthetic.test"
          emailVerified={emailVerified}
          onEmailVerificationRequested={onEmailVerificationRequested}
          onSendEmailVerification={onSendEmailVerification}
          onCheckEmailVerified={async () => {}}
          onSwitchAccountRequested={onSwitchAccountRequested}
        />
      );
    await show(false);
    await settle();
    await act(async () => button('e2ee.team.verify').click());
    await settle();
    expect(onSendEmailVerification).toHaveBeenCalledOnce();
    expect(onEmailVerificationRequested).not.toHaveBeenCalled();
    expect(step()).toBe('inbox');
    // Asked too early, the page says so and stays.
    await act(async () => button('e2ee.memberJoin.openedEmail').click());
    await settle();
    expect(step()).toBe('inbox');
    expect(container.textContent).toContain('e2ee.memberJoin.notVerifiedYet');
    await show(true);
    expect(step()).toBe('ask');
    expect(onSwitchAccountRequested).not.toHaveBeenCalled();
    await act(async () => button('e2ee.step.switchAccount').click());
    expect(onSwitchAccountRequested).toHaveBeenCalledOnce();
  });

  it('says that Lody was out of reach, not that the address is unconfirmed, when the check fails', async () => {
    const { PlatformContext } = await import('@lody/platform/react');
    const { StableSessionContext } = await import('../src/hooks/useStableSession');
    const { TEST_CLOUD_PLATFORM } = await import('./test-platform');
    const signedIn = (emailVerified: boolean, isRetrying = false) =>
      ({
        data: {
          user: { id: 'account', email: 'lin@synthetic.test', emailVerified },
          session: { id: 's1' },
        },
        hasRawUser: true,
        isRetrying,
        error: null,
        // The auth client keeps a failure in the session and resolves all the same.
        refetch: async () => login.set(signedIn(emailVerified, true)),
      }) as unknown as StableSessionValue;
    const login = createStore(signedIn(false));
    const supervisor = {
      getSnapshot: login.get,
      subscribe: login.subscribe,
      start: () => {},
      stop: () => {},
      refetch: async () => {},
    };
    const platform = {
      ...TEST_CLOUD_PLATFORM,
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQueryState: <Args, Value>(operation: { name: string }, _args: Args | 'skip') => ({
          data: (operation.name === 'e2eeMembers:preview' ? invited.preview : undefined) as
            | Value
            | undefined,
          error: null,
          retry: () => {},
        }),
      },
      e2eeWorkspaces: { runtime: joinRuntime } as unknown as PlatformProvider['e2eeWorkspaces'],
    };
    const Page = () => (
      <StableSessionContext.Provider value={React.useSyncExternalStore(login.subscribe, login.get)}>
        <E2eeMemberJoinSurface {...invited} onSendEmailVerification={async () => {}} />
      </StableSessionContext.Provider>
    );
    await render(
      <PlatformContext.Provider value={platform}>
        <StableSessionSupervisorContext.Provider value={supervisor}>
          <Page />
        </StableSessionSupervisorContext.Provider>
      </PlatformContext.Provider>
    );
    await settle();
    await act(async () => button('e2ee.team.verify').click());
    expect(step()).toBe('inbox');
    await act(async () => button('e2ee.memberJoin.openedEmail').click());
    await settle();
    expect(step()).toBe('inbox');
    expect(container.textContent).toContain('e2ee.team.error.network');
    expect(container.textContent).not.toContain('e2ee.memberJoin.notVerifiedYet');
    // The session comes back by itself, with the address confirmed.
    await act(async () => login.set(signedIn(true)));
    expect(step()).toBe('ask');
  });

  it('maps hyphenated, underscored, revoked, and unauthorized join error codes instead of retryOriginal', async () => {
    const cases: Array<[string, string]> = [
      ['invitation-expired', 'e2ee.team.inviteExpired'],
      ['invitation_expired', 'e2ee.team.inviteExpired'],
      ['e2ee_invitation-used', 'e2ee.team.inviteExpired'],
      ['e2ee_invitation-mismatch', 'e2ee.team.inviteExpired'],
      ['e2ee_member_invitation_used', 'e2ee.team.inviteExpired'],
      ['revoked', 'e2ee.team.inviteRevoked'],
      ['e2ee_invitation_revoked', 'e2ee.team.inviteRevoked'],
      ['invitation-revoked', 'e2ee.team.inviteRevoked'],
      ['unauthorized', 'e2ee.memberJoin.refused'],
      ['e2ee_member_join_unauthorized', 'e2ee.memberJoin.refused'],
    ];
    for (const [code, expected] of cases) {
      await render(
        <E2eeMemberJoin
          key={code}
          offer={offer}
          accountId="u1"
          emailVerified
          previewError={Object.assign(new Error(code), { code })}
          onSignInRequested={() => {}}
          onEmailVerificationRequested={() => {}}
          onWorkspaceRequested={() => {}}
          onHomeRequested={() => {}}
        />
      );
      await settle();
      expect(container.textContent).toContain(expected);
      expect(container.textContent).not.toContain('e2ee.team.retryOriginal');
    }
  });

  it('fails fast on expired and pin-mismatched links before sign-in/verification and suppresses loading on upgrade-required', async () => {
    await render(
      <E2eeMemberJoin
        offer={offer}
        accountId={null}
        preview={{ status: 'unavailable' }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(container.textContent).toContain('e2ee.team.inviteExpired');
    expect(button('e2ee.team.signIn')).toBeUndefined();

    await render(
      <E2eeMemberJoin
        offer={offer}
        accountId="u1"
        emailVerified={false}
        preview={{
          status: 'available',
          workspaceName: 'Team',
          workspaceSlug: 'team-slug',
          offer: { ...offer, genesisHash: 'ff'.repeat(32) },
          recipientEmailMasked: null,
          matchesRecipient: true,
        }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(container.textContent).toContain('e2ee.team.pinMismatch');
    expect(button('e2ee.team.verify')).toBeUndefined();

    await render(
      <E2eeMemberJoin
        offer={offer}
        accountId="u1"
        emailVerified
        initialUpgradeRequired
        preview={undefined}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(container.querySelector('[data-testid="e2ee-upgrade-required-panel"]')).not.toBeNull();
    expect(container.textContent).not.toContain('e2ee.team.loading');
  });

  it('uses common.retry for retryable preview failures and hides retry on terminal preview failures', async () => {
    const onRetry = vi.fn();
    await render(
      <E2eeMemberJoin
        offer={offer}
        accountId="u1"
        emailVerified
        previewError={Object.assign(new Error('network'), { code: 'network' })}
        onRetryPreview={onRetry}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(button('common.retry')).toBeDefined();
    expect(button('e2ee.team.retry')).toBeUndefined();
    await act(async () => button('common.retry').click());
    expect(onRetry).toHaveBeenCalledTimes(1);

    for (const code of ['invitation-expired', 'invitation-revoked', 'already_member']) {
      await render(
        <E2eeMemberJoin
          key={code}
          offer={offer}
          accountId="u1"
          emailVerified
          previewError={Object.assign(new Error(code), { code })}
          onRetryPreview={onRetry}
          onSignInRequested={() => {}}
          onEmailVerificationRequested={() => {}}
          onWorkspaceRequested={() => {}}
          onHomeRequested={() => {}}
        />
      );
      await settle();
      expect(button('common.retry')).toBeUndefined();
      expect(button('e2ee.team.retry')).toBeUndefined();
    }
  });

  it('explains snapshot-budget-exceeded with a labeled anchor input and validates bad anchors', async () => {
    const emailOffer = { ...offer, mode: 'email' as const };
    let claims = 0;
    const runtime = {
      prepareMemberJoin: async () => ({ requestId: 'r-budget-copy', state: 'pending' as const }),
      pendingMemberJoin: async () => ({
        offer: emailOffer,
        requestId: 'r-budget-copy',
        joined: false,
      }),
      claimMemberJoin: async () => {
        claims++;
        throw new Error('e2ee_snapshot-budget-exceeded');
      },
    };
    await render(
      <E2eeMemberJoin
        offer={emailOffer}
        runtime={runtime}
        accountId="u1"
        emailVerified
        preview={{
          status: 'available',
          workspaceName: 'Team',
          workspaceSlug: 'team-slug',
          offer: emailOffer,
          recipientEmailMasked: null,
          matchesRecipient: true,
        }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(container.textContent).toContain('e2ee.team.snapshotBudgetExceeded');
    const input = container.querySelector<HTMLInputElement>(
      '[data-testid="e2ee-recovery-anchor-input"]'
    )!;
    const label = container.querySelector<HTMLLabelElement>(
      'label[for="e2ee-recovery-anchor-input"]'
    );
    expect(label?.textContent).toBe('e2ee.team.recoveryAnchorLabel');
    expect(input.placeholder).toBe('e2ee.team.recoveryAnchorPlaceholder');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    // The second one names the first position, but not the genesis that this link pins.
    for (const bad of ['not-an-anchor', `0:${'ab'.repeat(32)}`]) {
      await act(async () => {
        setter.call(input, bad);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await press('e2ee-recovery-anchor-submit');
      expect(container.textContent).toContain('e2ee.team.recoveryAnchorInvalid');
      expect(input.getAttribute('aria-invalid')).toBe('true');
    }
    expect(claims).toBe(1);
  });

  it('clears the displayed invitation link on revoke or refresh removal and offers retry on loadFailed', async () => {
    const createdOffer = { ...offer, mode: 'email' as const, email: 'invitee@synthetic.test' };
    let invitations = [createdOffer];
    let failPoll = false;
    let pollCalls = 0;
    let onHint: (() => void) | undefined;
    const runtime = {
      createMemberInvitation: async () => {
        invitations = [createdOffer];
        return createdOffer;
      },
      memberJoinRequests: async () => {
        pollCalls++;
        if (failPoll) throw new Error('offline');
        return { ...empty, items: [], invitations };
      },
      subscribePendingMemberRequests: (_workspaceId: string, changed: () => void) => {
        onHint = changed;
        return () => {};
      },
      approveMemberJoin: async () => ({ admitted: true, keyPending: false }),
      rejectMemberJoin: async () => ({ state: 'rejected' as const }),
      revokeMemberInvitation: async () => {
        invitations = [];
        return { revoked: true as const };
      },
    };
    await render(
      <E2eeTeamSettings workspaceId="team" runtime={runtime} onOpenBilling={() => {}} />
    );
    await settle();
    const fillEmail = async () => {
      const input = container.querySelector('input[type="email"]') as HTMLInputElement;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input,
          'invitee@synthetic.test'
        );
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await fillEmail();
    await act(async () => button('e2ee.team.invite').click());
    await settle();
    expect(container.querySelector('[data-testid="e2ee-invitation-link"]')).not.toBeNull();

    // Revoking clears the displayed link immediately.
    await act(async () => button('e2ee.team.revoke').click());
    await settle();
    expect(container.querySelector('[data-testid="e2ee-invitation-link"]')).toBeNull();

    // Re-create link, then disappear from refreshed invitations -> clears link.
    invitations = [createdOffer];
    await fillEmail();
    await act(async () => button('e2ee.team.invite').click());
    await settle();
    expect(container.querySelector('[data-testid="e2ee-invitation-link"]')).not.toBeNull();
    invitations = [];
    await act(async () => onHint?.());
    await settle();
    expect(container.querySelector('[data-testid="e2ee-invitation-link"]')).toBeNull();

    // Poll loadFailed clears billing action and renders a retry button that re-reads.
    failPoll = true;
    const callsBefore = pollCalls;
    await act(async () => onHint?.());
    await settle();
    expect(container.textContent).toContain('e2ee.team.loadFailed');
    expect(button('workspace.invite.seat.manageBilling')).toBeUndefined();
    const retryBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="e2ee-team-load-retry"]'
    );
    expect(retryBtn?.textContent).toBe('common.retry');
    failPoll = false;
    await act(async () => retryBtn!.click());
    await settle();
    expect(pollCalls).toBeGreaterThan(callsBefore);
    expect(container.textContent).not.toContain('e2ee.team.loadFailed');
  });

  it('keeps submit available after a network drop on first submit and idempotently resubmits the saved request', async () => {
    const link = { ...offer, genesisHash: ledgerVector.anchor };
    const available = {
      status: 'available' as const,
      offer: link,
      genesisRecordHex: ledgerVector.records[0]!.hex,
      workspaceName: 'Team',
      workspaceSlug: 'team',
      recipientEmailMasked: null,
      matchesRecipient: null,
    };
    const savedRequestId = 'a1'.repeat(16);
    let persisted: { offer: E2eeMemberOffer; requestId: string; submitted?: boolean } | null = null;
    let serverSubmittedRequestId: string | null = null;
    let failSubmit = true;
    const submittedIds: string[] = [];
    let claimCalls = 0;

    const runtime = {
      pendingMemberJoin: async () => persisted,
      prepareMemberJoin: async () => {
        // Host persists the request locally before touching the network.
        if (!persisted) {
          persisted = { offer: link, requestId: savedRequestId, submitted: false };
        }
        submittedIds.push(persisted.requestId);
        if (failSubmit) {
          throw new TypeError('Failed to fetch');
        }
        serverSubmittedRequestId = persisted.requestId;
        persisted = { ...persisted, submitted: true };
        return { requestId: persisted.requestId, state: 'pending' as const };
      },
      claimMemberJoin: async (_workspaceId: string, requestId: string) => {
        claimCalls++;
        if (serverSubmittedRequestId !== requestId) {
          throw new Error('e2ee_member_join_not_found');
        }
        return { state: 'committed' as const, ready: true };
      },
    };

    await render(
      <E2eeMemberJoin
        offer={link}
        linkSecret={linkSecret}
        runtime={runtime}
        accountId="account"
        emailVerified
        preview={available}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();

    // First submit persists locally, then fails over the network before reaching the server.
    await act(async () => button('e2ee.team.submit').click());
    await settle();
    expect(persisted?.requestId).toBe(savedRequestId);
    expect(serverSubmittedRequestId).toBeNull();
    expect(claimCalls).toBe(0);
    expect(container.textContent).toContain('e2ee.team.error.network');
    // Submit button must remain visible (never dead-end in waitingApproval).
    expect(button('e2ee.team.submit')).toBeDefined();
    expect(container.textContent).not.toContain('e2ee.team.waitingApproval');

    // Simulate page reload while the locally persisted request is still unsubmitted.
    await act(async () => root.unmount());
    root = createRoot(container);
    await render(
      <E2eeMemberJoin
        offer={link}
        linkSecret={linkSecret}
        runtime={runtime}
        accountId="account"
        emailVerified
        preview={available}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();
    expect(button('e2ee.team.submit')).toBeDefined();
    expect(claimCalls).toBe(0);

    // Network recovers: retrying submits the exact saved request id and completes.
    failSubmit = false;
    await act(async () => button('e2ee.team.submit').click());
    await settle();
    expect(submittedIds).toEqual([savedRequestId, savedRequestId]);
    expect(serverSubmittedRequestId).toBe(savedRequestId);
    expect(claimCalls).toBeGreaterThanOrEqual(1);
    expect(button('e2ee.team.openWorkspace')).toBeDefined();
  });

  it('recovers an unsubmitted persisted join even when a consumed email invite preview returns unavailable', async () => {
    const emailOffer: E2eeMemberOffer = {
      ...offer,
      mode: 'email',
      genesisHash: ledgerVector.anchor,
    };
    const persistedOffer: E2eeMemberOffer = {
      ...emailOffer,
      genesisRecordHex: ledgerVector.records[0]!.hex,
    };
    const savedRequestId = 'b2'.repeat(16);
    const preparedOffers: E2eeMemberOffer[] = [];
    let claimCalls = 0;

    const runtime = {
      pendingMemberJoin: async () => ({
        offer: persistedOffer,
        requestId: savedRequestId,
        submitted: false,
      }),
      prepareMemberJoin: async (target: E2eeMemberOffer) => {
        preparedOffers.push(target);
        return { requestId: savedRequestId, state: 'committed' as const };
      },
      claimMemberJoin: async (_workspaceId: string, requestId: string) => {
        claimCalls++;
        expect(requestId).toBe(savedRequestId);
        return { state: 'committed' as const, ready: true };
      },
    };

    await render(
      <E2eeMemberJoin
        offer={emailOffer}
        runtime={runtime}
        accountId="account"
        emailVerified
        alreadyMember
        alreadyMemberSlug="team"
        preview={{ status: 'unavailable' }}
        onSignInRequested={() => {}}
        onEmailVerificationRequested={() => {}}
        onWorkspaceRequested={() => {}}
        onHomeRequested={() => {}}
      />
    );
    await settle();

    // Must NOT show expired dead-end or premature openWorkspace; accept button must remain available.
    expect(container.textContent).not.toContain('e2ee.team.inviteExpired');
    expect(container.textContent).not.toContain('e2ee.team.alreadyMember');
    expect(button('e2ee.team.openWorkspace')).toBeUndefined();
    expect(button('e2ee.team.submit')).toBeDefined();

    // Clicking accept idempotently resubmits using the persisted genesisRecordHex and completes join.
    await act(async () => button('e2ee.team.submit').click());
    await settle();
    expect(preparedOffers).toHaveLength(1);
    expect(preparedOffers[0]!.genesisRecordHex).toBe(ledgerVector.records[0]!.hex);
    expect(claimCalls).toBeGreaterThanOrEqual(1);
    expect(button('e2ee.team.openWorkspace')).toBeDefined();
  });

  it('does not flash inviteExpired while prepareMemberJoin is in flight and preview flips to unavailable', async () => {
    const emailOffer: E2eeMemberOffer = {
      ...offer,
      mode: 'email',
      genesisHash: ledgerVector.anchor,
    };
    const available: E2eeMemberReplies['preview'] = {
      status: 'available',
      offer: emailOffer,
      genesisRecordHex: ledgerVector.records[0]!.hex,
      workspaceName: 'Acme Vault',
      workspaceSlug: 'acme-vault',
      recipientEmailMasked: 'a***@synthetic.test',
      matchesRecipient: true,
    };
    const submitGate = deferred<{ requestId: string; state: 'committed' }>();
    const opened: Array<[string | null, string | undefined]> = [];

    const runtime = {
      pendingMemberJoin: async () => null,
      prepareMemberJoin: async () => submitGate.promise,
      claimMemberJoin: async () => ({ state: 'committed' as const, ready: true }),
    };

    const renderWithState = (preview: E2eeMemberReplies['preview'], alreadyMember = false) =>
      render(
        <E2eeMemberJoin
          offer={emailOffer}
          runtime={runtime}
          accountId="account"
          emailVerified
          alreadyMember={alreadyMember}
          preview={preview}
          onSignInRequested={() => {}}
          onEmailVerificationRequested={() => {}}
          onWorkspaceRequested={(slug, id) => opened.push([slug, id])}
          onHomeRequested={() => {}}
        />
      );

    await renderWithState(available);
    await settle();

    const acceptBtn = button('e2ee.team.submit');
    expect(acceptBtn).toBeDefined();
    await act(async () => acceptBtn.click());

    // Server consumes the email invite and may also push membership before prepareMemberJoin returns.
    // Neither unavailable nor alreadyMember may flash or expose Open workspace before claim finishes.
    await renderWithState({ status: 'unavailable' }, true);
    expect(container.textContent).not.toContain('e2ee.team.inviteExpired');
    expect(container.textContent).not.toContain('e2ee.team.alreadyMember');
    expect(container.textContent).toContain('e2ee.team.joinTitle');
    expect(step()).toBe('ask');
    expect(button('e2ee.team.submit')?.disabled).toBe(true);
    expect(button('e2ee.team.openWorkspace')).toBeUndefined();

    submitGate.resolve({ requestId: 'c3'.repeat(16), state: 'committed' });
    await settle();
    await settle();

    expect(container.textContent).toContain('e2ee.memberJoin.welcome');
    expect(container.textContent).not.toContain('e2ee.team.inviteExpired');
    const openBtn = button('e2ee.team.openWorkspace');
    expect(openBtn.textContent).toBe('common.open');
    await act(async () => openBtn.click());
    expect(opened).toEqual([['acme-vault', emailOffer.workspaceId]]);
  });

  it('waits for initial workspace membership on unavailable preview, preserves previewError, and does not hang without a workspace bridge', async () => {
    const { PlatformContext } = await import('@lody/platform/react');
    const { StableSessionContext } = await import('../src/hooks/useStableSession');
    const { AuthenticatedConvexContext } = await import('../src/hooks/use-authenticated-convex');
    const { TEST_CLOUD_PLATFORM } = await import('./test-platform');

    const workspacesStore = createStore<WorkspacesState>({ status: 'loading' });
    let previewData: E2eeMemberReplies['preview'] | undefined = { status: 'unavailable' };
    let previewError: Error | null = null;
    const retryPreview = vi.fn();
    let savedRequest = async (): Promise<null> => null;

    const platform: PlatformProvider = {
      ...TEST_CLOUD_PLATFORM,
      workspaces: {
        ...TEST_CLOUD_PLATFORM.workspaces,
        state: workspacesStore,
      },
      cloudApi: {
        ...TEST_CLOUD_PLATFORM.cloudApi!,
        useQueryState: <Args, Value>(operation: { name: string }, _args: Args | 'skip') => ({
          data: (operation.name === 'e2eeMembers:preview' ? previewData : undefined) as
            | Value
            | undefined,
          error: operation.name === 'e2eeMembers:preview' ? previewError : null,
          retry: retryPreview,
        }),
      },
      // Partial test stub: E2eeMemberJoinSurface only invokes member-join methods on runtime.
      e2eeWorkspaces: {
        runtime: {
          pendingMemberJoin: () => savedRequest(),
          prepareMemberJoin: async () => {
            throw new Error('unexpected prepareMemberJoin');
          },
          claimMemberJoin: async () => ({ state: 'pending' as const, ready: false }),
        },
      } as unknown as PlatformProvider['e2eeWorkspaces'],
    };

    const sessionValue: StableSessionValue = {
      // Partial Better Auth session fixture: omits unrelated timestamp/metadata fields.
      data: {
        user: { id: 'account', email: 'member@synthetic.test', emailVerified: true },
        session: { id: 's1', userId: 'account', token: 'tok' },
      } as StableSessionValue['data'],
      rawData: null,
      bootstrapSnapshot: null,
      hasLocalToken: true,
      hasRawUser: true,
      isOptimistic: false,
      isPending: false,
      isRetrying: false,
      error: null,
      confirmedUnauthenticated: false,
      refetch: vi.fn(async () => undefined),
    };

    const convexAuth: AuthenticatedConvexContextValue = {
      isAuthenticated: true,
      isLoading: false,
      authSessionId: 's1',
      confirmedUnauthenticated: false,
      isRecovering: false,
      claimAutomaticCommand: () => true,
      requestAuthRecovery: () => {},
    };

    const renderSurface = (withConvexBridge: boolean) => {
      const surface = (
        <PlatformContext.Provider value={platform}>
          <StableSessionContext.Provider value={sessionValue}>
            <E2eeMemberJoinSurface
              offer={offer}
              onSignInRequested={() => {}}
              onEmailVerificationRequested={() => {}}
              onWorkspaceRequested={() => {}}
              onHomeRequested={() => {}}
            />
          </StableSessionContext.Provider>
        </PlatformContext.Provider>
      );
      return render(
        withConvexBridge ? (
          <AuthenticatedConvexContext.Provider value={convexAuth}>
            {surface}
          </AuthenticatedConvexContext.Provider>
        ) : (
          surface
        )
      );
    };

    // 1. Bridged host: unavailable preview stays in loading until workspaces resolves.
    await renderSurface(true);
    await settle();
    expect(container.textContent).toContain('e2ee.team.loading');
    expect(container.textContent).not.toContain('e2ee.team.inviteExpired');

    // 2. Preview query error while workspaces is still loading shows error + Retry, not loading.
    previewData = undefined;
    previewError = new TypeError('Failed to fetch');
    await renderSurface(true);
    await settle();
    expect(container.textContent).toContain('e2ee.team.error.network');
    expect(container.textContent).not.toContain('e2ee.team.loading');
    expect(button('common.retry')).toBeDefined();

    // 3. Back to unavailable preview: resolves to alreadyMember once workspaces loads the team.
    previewData = { status: 'unavailable' };
    previewError = null;
    await renderSurface(true);
    await act(async () => {
      workspacesStore.set({
        status: 'ready',
        workspaces: [{ id: offer.workspaceId, name: 'Team', slug: 'team', role: 'member' }],
        activeWorkspaceId: offer.workspaceId,
      });
    });
    await settle();
    expect(container.textContent).toContain('e2ee.team.alreadyMember');
    expect(container.textContent).not.toContain('e2ee.team.inviteExpired');
    expect(button('e2ee.team.openWorkspace')).toBeDefined();

    // 4. Standalone cloud host without AuthenticatedConvexProvider does not hang on loading.
    workspacesStore.set({ status: 'loading' });
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderSurface(false);
    await settle();
    expect(container.textContent).toContain('e2ee.team.inviteExpired');
    expect(container.textContent).not.toContain('e2ee.team.loading');

    // 5. An earlier request that could not be looked up is looked up again on Retry.
    savedRequest = async () => {
      throw new TypeError('Failed to fetch');
    };
    await act(async () => root.unmount());
    root = createRoot(container);
    await renderSurface(false);
    await settle();
    expect(container.textContent).toContain('e2ee.team.error.network');
    savedRequest = async () => null;
    await act(async () => button('common.retry').click());
    await settle();
    expect(container.textContent).toContain('e2ee.team.inviteExpired');
  });
});
