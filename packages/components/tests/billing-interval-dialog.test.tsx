// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { BillingIntervalDialog } from '../src/components/settings/billing-interval-dialog';
import { initI18n } from '../src/i18n';
let root: Root;
let host: HTMLDivElement;
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(async () => {
  await initI18n('en');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
const props = {
  open: true,
  onOpenChange: () => {},
  interval: 'month' as const,
  pending: false,
  preview: null,
  onConfirm: () => {},
  onRetry: () => {},
  onPaymentMethod: () => {},
  onViewInvoices: () => {},
};
it('keeps confirmation disabled when quoting failed and offers recalculation', async () => {
  const retry = vi.fn();
  await act(async () =>
    root.render(createElement(BillingIntervalDialog, { ...props, onRetry: retry }))
  );
  const buttons = [...document.querySelectorAll('button')];
  expect(buttons.find((b) => b.textContent?.includes('Confirm switch'))?.disabled).toBe(true);
  await act(async () => buttons.find((b) => b.textContent?.includes('Recalculate'))!.click());
  expect(retry).toHaveBeenCalledOnce();
});
it('separates a completed switch from an unpaid invoice and links to payment', async () => {
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        result: {
          billingInterval: 'month',
          effectiveAt: null,
          payment: {
            status: 'required',
            amountRemaining: 1969,
            currency: 'usd',
            invoiceUrl: 'https://invoice.stripe.com/i/example',
          },
        },
      })
    )
  );
  expect(document.body.textContent).toContain('Billing interval updated');
  expect(document.body.textContent).toContain('19.69');
  expect(document.querySelector('a')?.href).toBe('https://invoice.stripe.com/i/example');
  expect(
    [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Confirm switch'))
  ).toBe(false);
});

it.each([
  ['billing_payment_required', 'View outstanding invoice', 'onViewInvoices'],
  ['billing_payment_method_required', 'Update payment method', 'onPaymentMethod'],
] as const)(
  'blocks switching until %s is resolved and exposes the required action',
  async (errorCode, label, action) => {
    const resolve = vi.fn();
    const confirm = vi.fn();
    await act(async () =>
      root.render(
        createElement(BillingIntervalDialog, {
          ...props,
          errorCode,
          onConfirm: confirm,
          [action]: resolve,
        })
      )
    );
    const buttons = [...document.querySelectorAll('button')];
    const switchButton = buttons.find((button) => button.textContent?.includes('Confirm switch'))!;
    expect(switchButton.disabled).toBe(true);
    await act(async () => switchButton.click());
    expect(confirm).not.toHaveBeenCalled();
    await act(async () => buttons.find((button) => button.textContent === label)!.click());
    expect(resolve).toHaveBeenCalledOnce();
  }
);

it('lets a completed switch refresh payment without offering another switch', async () => {
  const refresh = vi.fn();
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        onRetry: refresh,
        result: { billingInterval: 'month', effectiveAt: null, payment: { status: 'checking' } },
      })
    )
  );
  const buttons = [...document.querySelectorAll('button')];
  expect(buttons.some((button) => button.textContent?.includes('Confirm switch'))).toBe(false);
  await act(async () =>
    buttons.find((button) => button.textContent === 'Check payment status')!.click()
  );
  expect(refresh).toHaveBeenCalledOnce();
});

it('offers a direct payment link when several outstanding invoices require settlement', async () => {
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        result: {
          billingInterval: 'month',
          effectiveAt: null,
          payment: {
            status: 'required',
            amountRemaining: 300,
            currency: 'usd',
            invoiceUrl: null,
            outstandingInvoices: [
              {
                id: 'in_1',
                amountRemaining: 100,
                currency: 'usd',
                invoiceUrl: 'https://invoice.stripe.com/i/1',
              },
              {
                id: 'in_2',
                amountRemaining: 200,
                currency: 'usd',
                invoiceUrl: 'https://invoice.stripe.com/i/2',
              },
            ],
          },
        },
      })
    )
  );
  expect(document.querySelector<HTMLAnchorElement>('a')?.href).toBe(
    'https://invoice.stripe.com/i/1'
  );
  expect(document.body.textContent).toContain('2 outstanding invoices');
});

it('shows a failed payment refresh even after the interval has changed', async () => {
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        errorCode: 'payment_status_unavailable',
        result: { billingInterval: 'month', effectiveAt: null, payment: { status: 'checking' } },
      })
    )
  );
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Unable to refresh');
});

it('does not suggest recalculating a managed subscription that cannot switch', async () => {
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, { ...props, errorCode: 'managed_subscription_interval' })
    )
  );
  expect(
    [...document.querySelectorAll('button')].some((b) => b.textContent === 'Recalculate')
  ).toBe(false);
});

it('keeps payment links for partial mixed-currency invoices without showing a false zero total', async () => {
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        result: {
          billingInterval: 'month',
          effectiveAt: null,
          payment: {
            status: 'required',
            hasMore: true,
            outstandingInvoices: [
              {
                id: 'in_usd',
                amountRemaining: 100,
                currency: 'usd',
                invoiceUrl: 'https://invoice.stripe.com/i/usd',
              },
              {
                id: 'in_eur',
                amountRemaining: 200,
                currency: 'eur',
                invoiceUrl: 'https://invoice.stripe.com/i/eur',
              },
            ],
          },
        },
      })
    )
  );
  expect(document.body.textContent).toContain('own currency');
  expect(document.body.textContent).toContain('remaining invoices');
  expect(document.body.textContent).not.toContain('$0.00');
  expect(document.querySelector<HTMLAnchorElement>('a')?.href).toBe(
    'https://invoice.stripe.com/i/usd'
  );
});

it('discloses one-time upgrade discount on the net upgrade amount and standard renewal rate', async () => {
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        interval: 'year',
        preview: {
          quoteId: 'q_promo',
          currency: 'usd',
          interval: 'year',
          quantity: 1,
          unitAmount: 9600,
          subtotalAmount: 9600,
          promoDiscountAmount: -1820,
          creditAmount: -500,
          deferredToBalanceAmount: 0,
          amountDueNow: 7280,
          remainingCredit: 0,
          nextRenewalAt: Date.UTC(2027, 10, 26),
          promoApplied: true,
          promoKind: 'campaign_once',
          promoDiscountPercent: 20,
        },
      })
    )
  );
  expect(document.body.textContent).toContain('Promotional discount (extra 20% off yearly)');
  expect(document.body.textContent).toContain('-$18.20');
  expect(document.body.textContent).toContain('$72.80');
  expect(document.body.textContent).toContain('at the standard rate ($96.00/year)');

  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        interval: 'year',
        preview: {
          quoteId: 'q_promo_named',
          currency: 'usd',
          interval: 'year',
          quantity: 1,
          unitAmount: 9600,
          subtotalAmount: 9600,
          promoDiscountAmount: -1820,
          creditAmount: -500,
          deferredToBalanceAmount: 0,
          amountDueNow: 7280,
          remainingCredit: 0,
          nextRenewalAt: Date.UTC(2027, 10, 26),
          promoApplied: true,
          promoKind: 'campaign_once',
          promoDiscountPercent: 20,
          promoName: { zh: '感恩节特惠', en: 'Thanksgiving Special' },
        },
      })
    )
  );
  expect(document.body.textContent).toContain('Thanksgiving Special (Extra 20% off yearly)');
});

it('shows pending-payment state instead of completed switch on pending_if_incomplete and lets the user cancel the switch', async () => {
  const onCancelSwitch = vi.fn();
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        interval: 'year',
        onCancelSwitch,
        result: {
          billingInterval: 'month',
          effectiveAt: null,
          pending: true,
          pendingTargetInterval: 'year',
          pendingInvoiceId: 'in_pending_switch',
          pendingExpiresAt: Date.UTC(2026, 11, 25),
          payment: {
            status: 'required',
            amountRemaining: 9084,
            currency: 'usd',
            invoiceUrl: 'https://invoice.stripe.com/i/pending-switch',
          },
        },
      })
    )
  );
  expect(document.body.textContent).toContain('Complete payment to switch');
  expect(document.body.textContent).not.toContain('Billing interval updated');
  expect(document.body.textContent).toContain('$90.84');
  // Keep pending-switch dialog focused on two actions (Cancel switch + Pay invoice).
  expect(document.body.textContent).not.toContain('View invoices');
  expect(document.body.textContent).not.toContain('Update payment method');
  expect(document.body.textContent).not.toContain('Refresh payment status');
  const cancelBtn = [...document.querySelectorAll('button')].find(
    (b) => b.textContent === 'Cancel switch'
  );
  expect(cancelBtn).toBeDefined();
  await act(async () => cancelBtn!.click());
  expect(onCancelSwitch).toHaveBeenCalledOnce();
});

it('targets only pendingInvoiceId amount and link when multiple open invoices exist during a pending switch', async () => {
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        interval: 'year',
        onCancelSwitch: vi.fn(),
        result: {
          billingInterval: 'month',
          effectiveAt: null,
          pending: true,
          pendingTargetInterval: 'year',
          pendingInvoiceId: 'in_switch_70',
          payment: {
            status: 'required',
            amountRemaining: 9000,
            currency: 'usd',
            invoiceUrl: null,
            outstandingInvoices: [
              {
                id: 'in_old_20',
                amountRemaining: 2000,
                currency: 'usd',
                invoiceUrl: 'https://invoice.stripe.com/i/old-20',
              },
              {
                id: 'in_switch_70',
                amountRemaining: 7000,
                currency: 'usd',
                invoiceUrl: 'https://invoice.stripe.com/i/switch-70',
              },
            ],
          },
        },
      })
    )
  );
  expect(document.body.textContent).toContain('$70.00');
  expect(document.body.textContent).not.toContain('$90.00');
  expect(document.body.textContent).not.toContain('$20.00');
  expect(document.querySelector<HTMLAnchorElement>('a')?.href).toBe(
    'https://invoice.stripe.com/i/switch-70'
  );
});

it('never falls back to an unrelated open invoice when pendingInvoiceId is missing from outstandingInvoices', async () => {
  await act(async () =>
    root.render(
      createElement(BillingIntervalDialog, {
        ...props,
        interval: 'year',
        onCancelSwitch: vi.fn(),
        result: {
          billingInterval: 'month',
          effectiveAt: null,
          pending: true,
          pendingTargetInterval: 'year',
          pendingInvoiceId: 'in_switch_missing',
          payment: {
            status: 'required',
            amountRemaining: 2000,
            currency: 'usd',
            invoiceUrl: 'https://invoice.stripe.com/i/old-20',
            outstandingInvoices: [
              {
                id: 'in_old_20',
                amountRemaining: 2000,
                currency: 'usd',
                invoiceUrl: 'https://invoice.stripe.com/i/old-20',
              },
            ],
          },
        },
      })
    )
  );
  expect(document.body.textContent).not.toContain('$20.00');
  expect(document.querySelector<HTMLAnchorElement>('a')).toBeNull();
});

it('uses narrow currency symbols in zh_CN and distinguishes the due-now row', async () => {
  await initI18n('zh_CN');
  try {
    await act(async () =>
      root.render(
        createElement(BillingIntervalDialog, {
          ...props,
          interval: 'month',
          preview: {
            quoteId: 'q_zh',
            currency: 'usd',
            interval: 'month',
            quantity: 20,
            unitAmount: 1000,
            subtotalAmount: 20000,
            promoDiscountAmount: 0,
            creditAmount: -10594,
            deferredToBalanceAmount: 0,
            amountDueNow: 9406,
            remainingCredit: 0,
            nextRenewalAt: Date.UTC(2026, 11, 6),
            promoApplied: false,
          },
        })
      )
    );
    expect(document.body.textContent).toContain('$200.00');
    expect(document.body.textContent).not.toContain('US$');
    const dueNowRow = document.querySelector('[data-billing-line="due-now"]');
    expect(dueNowRow?.textContent).toContain('$94.06');
  } finally {
    await initI18n('en');
  }
});
