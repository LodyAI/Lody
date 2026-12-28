// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BillingInvoiceDetails,
  type BillingInvoiceDetailsProps,
} from '../src/components/settings/billing-invoice-details';
import {
  BillingInvoiceRow,
  BillingSettingsView,
  formatDate,
  invoiceDisplayAmount,
} from '../src/components/settings/billing-setting-pure';
import { initI18n } from '../src/i18n';

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const invoice: BillingInvoiceDetailsProps['invoice'] = {
  id: 'in_example',
  number: 'PLUS-0003',
  status: 'open',
  reason: 'seats_added',
  seatChange: { from: 1, to: 2 },
  amountPaid: 0,
  amountDue: 5741,
  amountRemaining: 5741,
  total: 5741,
  currency: 'USD',
  periodStart: 1791600775000,
  periodEnd: 1821774826000,
  interval: null,
  kind: 'subscription',
  giftDurationMonths: null,
  createdAt: 1791600775000,
  hostedInvoiceUrl: null,
};
describe('invoice details', () => {
  let root: Root;
  let container: HTMLDivElement;
  let cancellations: number;
  let props: BillingInvoiceDetailsProps;
  beforeEach(async () => {
    await initI18n('en');
    cancellations = 0;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    props = {
      invoice,
      detail: { invoice, lines: [], canCancel: true },
      loading: false,
      error: false,
      cancelPending: false,
      cancelError: false,
      onClose: () => {},
      onRetry: () => {},
      onCancel: () => {
        cancellations++;
      },
    };
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  async function render(overrides: Partial<BillingInvoiceDetailsProps> = {}) {
    props = { ...props, ...overrides };
    await act(async () => root.render(createElement(BillingInvoiceDetails, props)));
  }
  function button(text: string) {
    return [...document.querySelectorAll('button')].find((item) => item.textContent === text);
  }
  it('presents recurring gift invoices as service periods, not repeated grants', async () => {
    const giftPeriod = {
      ...invoice,
      id: 'in_gift_period',
      status: 'paid',
      amountPaid: 0,
      amountDue: 0,
      amountRemaining: 0,
      total: 0,
      kind: 'gift_redemption' as const,
      giftDurationMonths: 3,
      periodStart: Date.UTC(2026, 6, 25),
      periodEnd: Date.UTC(2026, 7, 25),
      createdAt: Date.UTC(2026, 6, 25),
    };

    await act(async () => root.render(createElement(BillingInvoiceRow, { invoice: giftPeriod })));

    expect(container.textContent).toContain('Gift Plus period');
    expect(container.textContent).toContain(
      `Access ${formatDate(giftPeriod.periodStart)} – ${formatDate(giftPeriod.periodEnd)}`
    );
    expect(container.textContent).not.toContain('3-month access');
  });
  it('uses the unpaid balance for open invoices, including partial payment and legacy responses', () => {
    expect(invoiceDisplayAmount(invoice)).toBe(5741);
    expect(invoiceDisplayAmount({ ...invoice, amountPaid: 1000, amountRemaining: 4741 })).toBe(
      4741
    );
    expect(invoiceDisplayAmount({ ...invoice, amountRemaining: null, amountDue: null })).toBeNull();
    expect(
      invoiceDisplayAmount({ ...invoice, status: 'paid', amountPaid: 5741, amountRemaining: 0 })
    ).toBe(5741);
  });
  it('shows scheduled charges with their amount, date and no cancellation', async () => {
    const scheduled = { ...invoice, status: 'draft', hostedInvoiceUrl: null };
    await render({
      invoice: scheduled,
      detail: { invoice: scheduled, lines: [], canCancel: false },
    });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Scheduled');
    expect(document.body.textContent).toContain('$57.41');
    expect(button('Cancel order')).toBeUndefined();
    expect(invoiceDisplayAmount(scheduled)).toBe(5741);
  });
  it('requires a second explicit click before canceling the pending expansion and lets the user step back', async () => {
    let closed = false;
    await render({
      onClose: () => {
        closed = true;
      },
    });
    expect(document.body.textContent).toContain('Seats added');
    expect(document.body.textContent).toContain('$57.41');
    await act(async () => button('Cancel order')!.click());
    expect(cancellations).toBe(0);
    expect(document.body.textContent).toContain('Your existing seats');
    expect(button('Back')).toBeDefined();

    await act(async () => button('Back')!.click());
    expect(closed).toBe(false);
    expect(cancellations).toBe(0);
    expect(button('Cancel order')).toBeDefined();
    expect(button('Confirm cancellation')).toBeUndefined();

    await act(async () => button('Cancel order')!.click());
    await act(async () => button('Confirm cancellation')!.click());
    expect(cancellations).toBe(1);
  });
  it('removes cancellation if refreshed payment state makes the invoice ineligible', async () => {
    await render();
    await act(async () => button('Cancel order')!.click());
    await render({
      detail: {
        invoice: { ...invoice, status: 'paid', amountRemaining: 0, amountPaid: 5741 },
        lines: [],
        canCancel: false,
      },
    });
    expect(button('Confirm cancellation')).toBeUndefined();
    expect(cancellations).toBe(0);
  });
  it('offers recovery rather than new cancellation after an interrupted request becomes paid', async () => {
    await render({
      detail: {
        invoice: { ...invoice, status: 'paid', amountPaid: 5741, amountRemaining: 0 },
        lines: [],
        canCancel: false,
        cancellationPending: true,
      },
    });
    expect(button('Cancel order')).toBeUndefined();
    await act(async () => button('Finish cancellation')!.click());
    expect(cancellations).toBe(1);
  });
  it.each([{ loading: true }, { error: true }, { detail: null }])(
    'does not offer cancellation without current authoritative detail %j',
    async (override) => {
      await render(override);
      expect(button('Cancel order')).toBeUndefined();
    }
  );
  it('requires explicit downgrade-to-Free confirmation for past_due_renewal invoices and passes confirmCancelSubscription=true', async () => {
    const cancelArgs: Array<boolean | undefined> = [];
    const pastDueInvoice = {
      ...invoice,
      id: 'in_past_due',
      status: 'uncollectible',
      reason: 'subscription_renewed' as const,
      seatChange: null,
      hostedInvoiceUrl: 'https://invoice.stripe.com/i/past-due',
    };
    await render({
      invoice: pastDueInvoice,
      detail: {
        invoice: pastDueInvoice,
        lines: [],
        canCancel: false,
        cancelKind: 'past_due_renewal',
        canCancelWithSubscriptionTermination: true,
      },
      onCancel: (confirmCancelSubscription) => {
        cancelArgs.push(confirmCancelSubscription);
      },
    });
    expect(document.querySelector<HTMLAnchorElement>('a')?.textContent).toBe('Pay invoice');
    await act(async () => button('Cancel invoice & end Plus')!.click());
    expect(cancelArgs).toEqual([]);
    expect(document.body.textContent).toContain('downgrade to Free');
    await act(async () => button('Confirm & downgrade to Free')!.click());
    expect(cancelArgs).toEqual([true]);
  });

  it('surfaces a pending interval switch banner with review/cancel actions and allows canceling open checkouts', async () => {
    const canceledSwitches: string[] = [];
    const viewedSwitches: string[] = [];
    let checkoutCanceled = 0;
    const baseOverview = {
      billingAccountId: 'acc_1',
      giftStackingSupported: true,
      effectivePlanTier: 'plus' as const,
      entitlementSource: 'stripe' as const,
      offerKey: null,
      promotionalEntitlementEndsAt: null,
      giftStartsAt: null,
      giftEndsAt: null,
      nextBillingAt: null,
      autoRenewAfterGift: false,
      canResumeAfterGift: false,
      scheduledBillingInterval: null,
      scheduleManaged: false,
      subscriptionSetupPending: false,
      checkoutPending: false,
      checkoutInterval: null,
      subscriptionStatus: 'active',
      billingInterval: 'month' as const,
      cancelAtPeriodEnd: false,
      currentPeriodEnd: Date.now() + 15 * 86400_000,
      seatCount: 2,
      canManageBilling: true,
      pendingUpdate: {
        expiresAt: Date.now() + 20 * 3600_000,
        targetInterval: 'year' as const,
        invoiceId: 'in_pend_1',
      },
      pricing: {
        monthlyAmountCents: 1000,
        yearlyAmountCents: 9600,
        monthlyOfferKey: null,
        yearlyOfferKey: null,
      },
    };
    const commonProps = {
      sessionCount: 5,
      interval: 'year' as const,
      pendingAction: null,
      redeemPending: false,
      cancelPending: false,
      invoices: [{ ...invoice, id: 'in_pend_1', status: 'open' }],
      invoicesError: false,
      paymentProcessing: false,
      switchIntervalPending: false,
      onIntervalChange: () => {},
      onUpgrade: () => {},
      onSwitchInterval: () => {},
      onCancelSubscription: () => {},
      onResumeSubscription: () => {},
      onRedeemCode: () => {},
      onRetryInvoices: () => {},
      onCancelPendingSwitch: (id: string) => canceledSwitches.push(id),
      onViewPendingSwitch: (id: string) => viewedSwitches.push(id),
      onCancelCheckout: () => {
        checkoutCanceled += 1;
      },
    };

    await act(async () =>
      root.render(createElement(BillingSettingsView, { ...commonProps, overview: baseOverview }))
    );
    expect(container.textContent).toContain('Switch to yearly awaiting payment');
    expect(container.textContent).not.toContain('Unpaid invoice');
    expect(button('Switch to yearly')).toBeUndefined();
    expect(button('Cancel subscription')?.disabled).toBe(true);
    await act(async () => button('Review & pay')!.click());
    await act(async () => button('Cancel switch')!.click());
    expect(viewedSwitches).toEqual(['in_pend_1']);
    expect(canceledSwitches).toEqual(['in_pend_1']);

    await act(async () =>
      root.render(
        createElement(BillingSettingsView, {
          ...commonProps,
          overview: {
            ...baseOverview,
            effectivePlanTier: 'free',
            entitlementSource: 'free',
            billingInterval: null,
            pendingUpdate: null,
            checkoutPending: true,
            checkoutInterval: 'year',
          },
          invoices: [],
        })
      )
    );
    await act(async () => button('Cancel checkout')!.click());
    expect(checkoutCanceled).toBe(1);
  });
});
