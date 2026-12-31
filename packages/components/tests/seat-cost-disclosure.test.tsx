// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PlatformContext } from '@lody/platform/react';
import type { SeatInvitePreview } from '@lody/cloud-api';
import {
  InviteMemberDialog,
  SeatCostNotice,
} from '../src/components/settings/invite-member-dialog';
import { useSeatInvitePreviewRefresh } from '../src/hooks/use-seat-invite-preview-refresh';
import { TEST_CLOUD_PLATFORM } from './test-platform';
import { InviteScreenView } from '../src/components/onboarding/screens/invite-screen';
import { AcceptInvitationPage } from '../src/components/pages/accept-invitation-page';
import { initI18n } from '../src/i18n';

let root: Root;
let container: HTMLDivElement;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;
beforeEach(async () => {
  await initI18n('en');
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it('discloses seat fees on native shells even when purchase navigation is unavailable', async () => {
  await act(async () =>
    root.render(
      createElement(InviteMemberDialog, {
        open: true,
        onOpenChange: () => {},
        workspaceName: 'Example',
        onInvite: () => {},
        billingUiAvailable: false,
        seatPreview: {
          status: 'billed',
          interval: 'year',
          unitAmount: 9600,
          proratedAmount: 3120,
          currentPeriodEnd: Date.UTC(2027, 1, 14),
          seatCount: 5,
          nextSeatCount: 6,
          nextRenewalAmount: 57600,
        },
      })
    )
  );
  expect(document.body.textContent).toContain('31.20');
});

it('shows unavailable pricing instead of silently hiding the fee disclosure', async () => {
  await act(async () => root.render(createElement(SeatCostNotice, { preview: null })));
  expect(container.textContent).toContain('Unable to calculate');
});

it('does not send an invitation before a priced admission estimate is available', async () => {
  const onInvite = vi.fn();
  await act(async () =>
    root.render(
      createElement(InviteMemberDialog, {
        open: true,
        onOpenChange: () => {},
        workspaceName: 'Example',
        onInvite,
        seatPreview: {
          status: 'billed',
          interval: 'month',
          unitAmount: 1000,
          proratedAmount: null,
          currentPeriodEnd: null,
          seatCount: 1,
          nextSeatCount: 2,
          nextRenewalAmount: null,
        },
      })
    )
  );
  const email = document.querySelector<HTMLInputElement>('#invite-email')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      email,
      'member@example.com'
    );
    email.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const button = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Invite')!;
  expect(button.disabled).toBe(true);
  await act(async () =>
    email.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  );
  expect(onInvite).not.toHaveBeenCalled();
});

it('shows the batch fee before onboarding can send invitations', async () => {
  await act(async () =>
    root.render(
      createElement(InviteScreenView, {
        email: '',
        onEmailChange: () => {},
        onAdd: () => {},
        onRemove: () => {},
        invites: [{ id: 'i1', email: 'member@example.com', status: 'pending' }],
        sending: false,
        inputError: null,
        onSkip: () => {},
        onBack: () => {},
        onSendAndContinue: () => {},
        seatPreview: {
          status: 'billed',
          interval: 'month',
          unitAmount: 1000,
          proratedAmount: 581,
          currentPeriodEnd: Date.UTC(2026, 10, 24),
          seatCount: 1,
          nextSeatCount: 2,
          nextRenewalAmount: 2000,
        },
      })
    )
  );
  expect(container.textContent).toContain('5.81');
});

it('lets an invited member retry after the administrator resolves billing', async () => {
  const retry = vi.fn();
  await act(async () =>
    root.render(
      createElement(AcceptInvitationPage, {
        state: 'billing_blocked',
        errorMessage: 'Ask your administrator to resolve billing.',
        onAccept: retry,
      })
    )
  );
  const button = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Try joining again')
  );
  expect(button).toBeDefined();
  await act(async () => button!.click());
  expect(retry).toHaveBeenCalledOnce();
});

it.each(['method_required', 'payment_required', 'refresh'] as const)(
  'requires payment recovery before approving a billed seat: %s',
  async (paymentAction) => {
    const { SeatAdmissionActions, isSeatAdmissionReady } =
      await import('../src/components/settings/invite-member-dialog');
    const preview = {
      status: 'billed' as const,
      interval: 'month' as const,
      unitAmount: 1000,
      proratedAmount: 500,
      currentPeriodEnd: 10000,
      seatCount: 1,
      nextSeatCount: 2,
      nextRenewalAmount: 2000,
      paymentAction,
    };
    expect(isSeatAdmissionReady(preview)).toBe(false);
    const resolve = vi.fn();
    await act(async () =>
      root.render(
        createElement(SeatAdmissionActions, {
          preview,
          pending: false,
          onRefresh: resolve,
          onOpenBilling: resolve,
        })
      )
    );
    const buttons = [...container.querySelectorAll('button')];
    expect(buttons.length).toBeGreaterThan(0);
    await act(async () => buttons[0]!.click());
    expect(resolve).toHaveBeenCalledOnce();
  }
);

it('discloses promotional seat-expansion discount before deadline and reverts immediately at expiry', async () => {
  vi.useFakeTimers();
  try {
    const startNow = Date.UTC(2026, 10, 27, 0, 0, 0);
    const promoEndsAt = Date.UTC(2026, 10, 27, 0, 1, 0);
    vi.setSystemTime(startNow);

    const { SeatInvitePreviewSchema } = await import('@lody/cloud-api/seat-invite-preview');
    const preview = SeatInvitePreviewSchema.parse({
      status: 'billed',
      interval: 'year',
      unitAmount: 7680,
      proratedAmount: 2496,
      regularProratedAmount: 3120,
      promoDiscountPercent: 20,
      promoName: { zh: '黑五扩席优惠', en: 'Black Friday' },
      promoEndsAt,
      policyNextChangeAt: promoEndsAt,
      currentPeriodEnd: Date.UTC(2027, 1, 14),
      seatCount: 5,
      nextSeatCount: 6,
      nextRenewalAmount: 57600,
    });

    await act(async () => root.render(createElement(SeatCostNotice, { preview })));
    expect(container.textContent).toContain('Black Friday · Extra 20% off');
    expect(container.textContent).toContain('extra 20% off the annual rate');
    expect(container.querySelector('s')?.textContent).toContain('31.20');
    expect(container.textContent).toContain('24.96');
    expect(container.textContent).toContain('Renews at standard rate');
    expect(container.textContent).toContain('576.00');

    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(container.textContent).not.toContain('Black Friday');
    expect(container.textContent).not.toContain('20% off');
    expect(container.querySelector('s')).toBeNull();
    expect(container.textContent).toContain('31.20');
    expect(container.textContent).not.toContain('24.96');
  } finally {
    vi.useRealTimers();
  }
});

it('shows only the concise blocker while seat admission is blocked, and restores full cost disclosure once ready', async () => {
  const basePreview = {
    status: 'billed' as const,
    interval: 'month' as const,
    unitAmount: 1000,
    proratedAmount: 567,
    currentPeriodEnd: new Date(2026, 11, 24).getTime(),
    invoiceAt: new Date(2026, 11, 24, 12).getTime(),
    seatCount: 28,
    nextSeatCount: 29,
    nextRenewalAmount: 29000,
  };

  await act(async () =>
    root.render(
      createElement(SeatCostNotice, {
        preview: { ...basePreview, paymentAction: 'payment_required' },
        mode: 'approve',
      })
    )
  );
  expect(container.textContent).toContain('You have an unpaid invoice.');
  expect(container.textContent).not.toContain('Invites are free');
  expect(container.textContent).not.toContain('Nothing is charged now');
  expect(container.textContent).not.toContain('Covers service through');
  expect(container.textContent).not.toContain('Scheduled collection');

  await act(async () =>
    root.render(createElement(SeatCostNotice, { preview: basePreview, mode: 'approve' }))
  );
  expect(container.textContent).toContain('Prorated through');
  expect(container.textContent).toContain('added to your next renewal');
  expect(container.textContent).not.toContain('Sending an invitation is free');
  expect(container.textContent?.split('Dec 24, 2026')).toHaveLength(2);
  expect(container.textContent).toContain('$5.67');
  expect(container.textContent).toContain('$290.00 per month for 29 members');

  await act(async () =>
    root.render(
      createElement(SeatCostNotice, {
        preview: { ...basePreview, invoiceAt: new Date(2026, 11, 26).getTime() },
        mode: 'approve',
      })
    )
  );
  expect(container.textContent).toContain('Prorated through Dec 24, 2026');
  expect(container.textContent).toContain('next renewal on Dec 26, 2026');
});

it('distinguishes the deferred seat fee from the recurring team price on encrypted approvals', async () => {
  const preview = {
    status: 'billed' as const,
    interval: 'month' as const,
    unitAmount: 2000,
    proratedAmount: 973,
    currentPeriodEnd: new Date(2027, 0, 13).getTime(),
    invoiceAt: new Date(2027, 0, 13, 12).getTime(),
    seatCount: 2,
    nextSeatCount: 3,
    nextRenewalAmount: 6000,
  };
  await act(async () => root.render(<SeatCostNotice mode="approve-compact" preview={preview} />));
  expect(container.textContent).toContain('1 new paid seat');
  expect(container.textContent).toContain('≈ $9.73');
  expect(container.textContent).toContain('Due Jan 13, 2027 · Prorated');
  expect(container.textContent).toContain('New monthly total3 members');
  expect(container.textContent).toContain('$60.00');

  await act(async () =>
    root.render(
      <SeatCostNotice mode="approve-compact" preview={{ ...preview, currentPeriodEnd: null }} />
    )
  );
  expect(container.textContent).toContain('Due Jan 13, 2027 · Prorated');
  expect(container.textContent).toContain('New monthly total3 members');
  expect(container.textContent).toContain('$60.00');

  const yearly = {
    ...preview,
    interval: 'year' as const,
    unitAmount: 9600,
    currentPeriodEnd: new Date(2027, 10, 13).getTime(),
    nextRenewalAmount: 28800,
  };
  await act(async () => root.render(<SeatCostNotice mode="approve-compact" preview={yearly} />));
  expect(container.textContent).toContain('Prorated through Nov 13, 2027');
  expect(container.textContent).toContain('Due Jan 13, 2027');
  expect(container.textContent).toContain('New annual total3 members');
  expect(container.textContent).toContain('$288.00');

  await act(async () =>
    root.render(<SeatCostNotice mode="approve-compact" preview={{ ...yearly, invoiceAt: null }} />)
  );
  expect(container.textContent).toContain('Due on your next monthly billing date');
  expect(container.textContent).toContain('Nov 13, 2027');
  expect(container.textContent).not.toContain('Jan 13, 2027');
});

it('opens a failed invitation again with the address and role that were sent', async () => {
  const sent: string[][] = [];
  await act(async () =>
    root.render(
      createElement(InviteMemberDialog, {
        open: true,
        onOpenChange: () => {},
        workspaceName: 'Example',
        initial: { email: 'teammate@example.test', role: 'admin' },
        onInvite: (email, role) => void sent.push([email, role]),
        seatPreview: { status: 'not_billed', reason: 'free' },
      })
    )
  );
  const invite = [...document.querySelectorAll('button')].find(
    (button) => button.textContent === 'Invite'
  )!;
  await act(async () => invite.click());
  expect(sent).toEqual([['teammate@example.test', 'admin']]);
});

it('auto-refreshes stale billed seat previews once per workspace and exposes a working manual Refresh button', async () => {
  const refreshedWorkspaces: string[] = [];
  const afterRefresh = vi.fn();
  const actionSpy = vi.fn(async (args: { workspaceId: string }) => {
    refreshedWorkspaces.push(args.workspaceId);
    return { refreshed: true };
  });
  const platform = {
    ...TEST_CLOUD_PLATFORM,
    cloudApi: {
      ...TEST_CLOUD_PLATFORM.cloudApi!,
      useAction: (operation: { name: string }) => {
        expect(operation.name).toBe('billing:refreshWorkspaceSeatInvitePreview');
        return actionSpy;
      },
    },
  };
  const unavailablePreview: SeatInvitePreview = {
    status: 'billed',
    interval: 'year',
    unitAmount: null,
    proratedAmount: null,
    currentPeriodEnd: Date.UTC(2027, 6, 22),
    seatCount: 1,
    nextSeatCount: 2,
    nextRenewalAmount: null,
  };

  function Harness({
    workspaceId,
    preview,
  }: {
    workspaceId: string;
    preview: SeatInvitePreview | null;
  }) {
    const { refreshSeatPreview, refreshingSeatPreview } = useSeatInvitePreviewRefresh({
      workspaceId,
      preview,
      onAfterRefresh: afterRefresh,
    });
    return createElement(SeatCostNotice, {
      preview,
      onRefresh: refreshSeatPreview,
      refreshing: refreshingSeatPreview,
    });
  }

  // First mount auto-refreshes once for ws_legacy.
  await act(async () =>
    root.render(
      createElement(
        PlatformContext.Provider,
        { value: platform },
        createElement(Harness, { workspaceId: 'ws_legacy', preview: unavailablePreview })
      )
    )
  );
  expect(refreshedWorkspaces).toEqual(['ws_legacy']);
  expect(afterRefresh).toHaveBeenCalledTimes(1);

  // Re-rendering the same workspace while preview stays unavailable must not auto-loop.
  await act(async () =>
    root.render(
      createElement(
        PlatformContext.Provider,
        { value: platform },
        createElement(Harness, { workspaceId: 'ws_legacy', preview: { ...unavailablePreview } })
      )
    )
  );
  expect(refreshedWorkspaces).toEqual(['ws_legacy']);

  // Clicking the manual Refresh button triggers another refresh attempt on demand.
  const refreshButton = [...container.querySelectorAll('button')].find(
    (button) => button.textContent === 'Refresh'
  );
  expect(refreshButton).toBeDefined();
  await act(async () => refreshButton!.click());
  expect(refreshedWorkspaces).toEqual(['ws_legacy', 'ws_legacy']);
  expect(afterRefresh).toHaveBeenCalledTimes(2);
});
