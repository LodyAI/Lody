// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useReferralPolicyRefresh } from '../src/hooks/use-referral-policy-refresh';
import {
  normalizeCheckoutReferralOffer,
  resolveCheckoutOffer,
  type ReferralNonDiscountStatus,
} from '../src/components/settings/checkout-offer';
import {
  ReferralOfferNotice,
  ReferralSettingsView,
} from '../src/components/settings/referral-settings-pure';
import { BillingSettingsView } from '../src/components/settings/billing-setting-pure';
import { OPTIMISTIC_BILLING_OVERVIEW } from '../src/components/settings/billing-overview-cache';
import {
  DISMISSED_PROMO_CAMPAIGNS_STORAGE_KEY,
  SidebarPromoBanner,
  resolveSidebarPromoOffer,
  useDismissedPromoCampaigns,
} from '../src/components/sidebar-promo-banner';
import { initI18n } from '../src/i18n';

const clock = vi.hoisted(() => ({ now: 1000 }));
vi.mock('@lody/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@lody/shared')>()),
  getServerNow: () => clock.now,
}));
let root: Root, container: HTMLDivElement;
beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await initI18n('en');
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  clock.now = 1000;
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('campaign checkout display', () => {
  it('compares improved campaign terms with struck-through standard terms and clears them afterward', async () => {
    await initI18n('zh_CN');
    const overview = {
      eligible: true,
      code: null,
      url: null,
      issued: 0,
      spent: 0,
      available: 0,
      frozen: 0,
      adjustment: 0,
      newcomerDiscount: false,
    };
    const render = async (discountPercent: number, rewardPercent: number) => {
      await act(async () =>
        root.render(
          <ReferralSettingsView
            overview={{
              ...overview,
              policy: { campaignId: 'example', discountPercent, rewardPercent },
            }}
            canManage={false}
            onCopy={() => {}}
            onOpenDetails={() => {}}
          />
        )
      );
    };
    await render(20, 25);
    expect(Array.from(container.querySelectorAll('s'), (el) => el.textContent)).toEqual([
      '9 折',
      '20%',
    ]);
    expect(Array.from(container.querySelectorAll('strong'), (el) => el.textContent)).toEqual([
      '8 折',
      '25%',
    ]);
    await render(10, 25);
    expect(Array.from(container.querySelectorAll('s'), (el) => el.textContent)).toEqual(['20%']);
    await render(10, 20);
    expect(container.querySelector('s')).toBeNull();
    expect(container.textContent).toContain('对方首单 9 折，你获得该笔实付的 20% 作为奖励金。');
  });
  it('shows the first annual payment at $76.80 and keeps the regular renewal at $96', async () => {
    await act(async () =>
      root.render(
        <ReferralOfferNotice
          interval="year"
          regularCents={9600}
          offer={{
            kind: 'bound',
            policy: {
              campaignId: 'autumn',
              discountPercent: 20,
              rewardPercent: 25,
              startsAt: Date.UTC(2026, 9, 23, 16),
              endsAt: Date.UTC(2026, 9, 28, 16),
            },
          }}
        />
      )
    );
    expect(container.textContent).toContain('20% off');
    expect(container.textContent).toContain('$76.80');
    expect(container.textContent).toContain('then $96/year');
    expect(container.textContent).toContain('Campaign: 10/24/2026–10/28/2026');
    await act(async () => {
      await initI18n('zh_CN');
    });
    expect(container.textContent).toContain('活动时间：2026/10/24 至 2026/10/28');
  });
  it('distinguishes retained checkout pricing from a new order after the campaign', async () => {
    await act(async () =>
      root.render(
        <ReferralOfferNotice
          interval="year"
          regularCents={9600}
          offer={{
            kind: 'bound',
            retained: {
              policy: { campaignId: 'autumn', discountPercent: 20, rewardPercent: 25 },
              expiresAt: 10000,
            },
          }}
        />
      )
    );
    expect(container.textContent).toContain('existing checkout keeps 20% off');
    expect(container.textContent).toContain('$86.40');
  });
  it('picks max(promotional, referral) discount on the upgrade card and badges monthly-to-yearly upgrades', async () => {
    const baseProps = {
      sessionCount: 5,
      interval: 'year' as const,
      pendingAction: null,
      redeemPending: false,
      cancelPending: false,
      invoices: [],
      invoicesError: false,
      paymentProcessing: false,
      onIntervalChange: () => {},
      onUpgrade: () => {},
      onSwitchInterval: () => {},
      switchIntervalPending: false,
      onCancelSubscription: () => {},
      onResumeSubscription: () => {},
      onRedeemCode: () => {},
      onRetryInvoices: () => {},
      referralCreditCents: 2000,
    };
    const promoPolicy = {
      campaignId: 'bf-2026',
      startsAt: Date.UTC(2026, 10, 25, 16),
      endsAt: Date.UTC(2026, 10, 30, 16),
      monthly: { discountPercent: 20 },
      yearly: { discountPercent: 20 },
      upgradeToYearly: true,
      seatExpansion: true,
    };

    await act(async () =>
      root.render(
        <BillingSettingsView
          {...baseProps}
          overview={{
            ...OPTIMISTIC_BILLING_OVERVIEW,
            canManageBilling: true,
            pricing: {
              ...OPTIMISTIC_BILLING_OVERVIEW.pricing,
              promo: {
                policy: promoPolicy,
                yearlyDiscountPercent: 20,
                monthlyDiscountPercent: 20,
              },
            },
          }}
          referralOffer={{
            kind: 'eligible',
            policy: { campaignId: 'standard', discountPercent: 10, rewardPercent: 20 },
            onRemove: () => {},
          }}
        />
      )
    );
    expect(container.textContent).toContain('Promotional discount');
    expect(container.textContent).toContain('$76.80');
    expect(container.textContent).not.toContain('Referral credit applied');

    await act(async () =>
      root.render(
        <BillingSettingsView
          {...baseProps}
          overview={{
            ...OPTIMISTIC_BILLING_OVERVIEW,
            canManageBilling: true,
            pricing: {
              ...OPTIMISTIC_BILLING_OVERVIEW.pricing,
              promo: {
                policy: promoPolicy,
                yearlyDiscountPercent: 20,
                monthlyDiscountPercent: 20,
              },
            },
          }}
          referralOffer={{
            kind: 'eligible',
            policy: { campaignId: 'ref-25', discountPercent: 25, rewardPercent: 25 },
            onRemove: () => {},
          }}
        />
      )
    );
    expect(container.textContent).toContain('Referral discount');
    expect(container.textContent).toContain('$72');

    await act(async () =>
      root.render(
        <BillingSettingsView
          {...baseProps}
          overview={{
            ...OPTIMISTIC_BILLING_OVERVIEW,
            billingAccountId: 'ba_1',
            canManageBilling: true,
            effectivePlanTier: 'plus',
            entitlementSource: 'stripe',
            subscriptionStatus: 'active',
            billingInterval: 'month',
            currentPeriodEnd: Date.UTC(2026, 11, 15),
            pricing: {
              ...OPTIMISTIC_BILLING_OVERVIEW.pricing,
              promo: {
                policy: promoPolicy,
                upgradeToYearlyDiscountPercent: 20,
              },
            },
          }}
        />
      )
    );
    expect(container.textContent).toContain('Switch to yearly');
    expect(container.textContent).toContain('20% off');

    await act(async () =>
      root.render(
        <BillingSettingsView
          {...baseProps}
          overview={{
            ...OPTIMISTIC_BILLING_OVERVIEW,
            billingAccountId: 'ba_gift',
            canManageBilling: true,
            giftStackingSupported: true,
            scheduleManaged: true,
            effectivePlanTier: 'plus',
            entitlementSource: 'stripe_gift',
            subscriptionStatus: 'active',
            billingInterval: 'month',
            giftEndsAt: Date.now() + 30 * 86_400_000,
            autoRenewAfterGift: false,
            canResumeAfterGift: false,
            pricing: {
              ...OPTIMISTIC_BILLING_OVERVIEW.pricing,
              promo: {
                policy: promoPolicy,
                monthlyDiscountPercent: 20,
                yearlyDiscountPercent: 25,
              },
            },
          }}
          referralOffer={{
            kind: 'eligible',
            policy: { campaignId: 'ref-25', discountPercent: 25, rewardPercent: 25 },
            onRemove: () => {},
          }}
        />
      )
    );
    expect(container.textContent).toContain('Subscribe after gift');
    expect(container.textContent).toContain('Promotional discount');
    expect(container.textContent).toContain('$72');
    expect(container.textContent).not.toContain('Referral discount');

    await initI18n('zh_CN');
    await act(async () =>
      root.render(
        <BillingSettingsView
          {...baseProps}
          overview={{
            ...OPTIMISTIC_BILLING_OVERVIEW,
            canManageBilling: true,
            pricing: {
              ...OPTIMISTIC_BILLING_OVERVIEW.pricing,
              promo: {
                policy: {
                  ...promoPolicy,
                  name: { zh: '黑五特惠', en: 'Black Friday' },
                },
                yearlyDiscountPercent: 20,
                monthlyDiscountPercent: 20,
              },
            },
          }}
        />
      )
    );
    expect(container.textContent).toContain('黑五特惠');
    expect(container.textContent).toContain('年付折上 8 折');
    expect(container.textContent).toContain('相当于月付 6.4 折');
    expect(container.textContent).toContain('$6.40');

    await initI18n('en');
    await act(async () =>
      root.render(
        <BillingSettingsView
          {...baseProps}
          overview={{
            ...OPTIMISTIC_BILLING_OVERVIEW,
            billingAccountId: 'ba_1',
            canManageBilling: true,
            effectivePlanTier: 'plus',
            entitlementSource: 'stripe',
            subscriptionStatus: 'active',
            billingInterval: 'month',
            currentPeriodEnd: Date.UTC(2026, 11, 15),
            pricing: {
              ...OPTIMISTIC_BILLING_OVERVIEW.pricing,
              promo: {
                policy: {
                  ...promoPolicy,
                  name: { zh: '黑五特惠', en: 'Black Friday' },
                },
                upgradeToYearlyDiscountPercent: 20,
              },
            },
          }}
        />
      )
    );
    expect(container.textContent).toContain('Black Friday · Extra 20% off yearly');
  });
});

describe('policy boundary refresh', () => {
  function Probe({ next }: { next?: number }) {
    const [generation, refresh] = useState(0);
    useReferralPolicyRefresh(next, refresh);
    return <span>{generation}</span>;
  }
  it('retries when the client clock reached a boundary before the server, and stops after the server changes it', async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Probe next={2000} />));
    clock.now = 2000;
    await act(async () => vi.advanceTimersByTime(1000));
    expect(container.textContent).toBe('1');
    // Server response still has the same deadline; its next clock tick must retry.
    await act(async () => root.render(<Probe next={2000} />));
    await act(async () => vi.advanceTimersByTime(1000));
    expect(container.textContent).toBe('2');
    await act(async () => root.render(<Probe />));
    await act(async () => vi.advanceTimersByTime(5000));
    expect(container.textContent).toBe('2');
  });
  it('revalidates a retained session deadline on focus after suspension and cleans listeners on unmount', async () => {
    vi.useFakeTimers();
    await act(async () => root.render(<Probe next={3000} />));
    clock.now = 4000;
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(container.textContent).toBe('1');
    await act(async () => root.render(<Probe next={Infinity} />));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(container.textContent).toBe('1');
  });
});

describe('sidebar promotional popup banner', () => {
  function BannerHarness({
    campaignId,
    onOpenBilling,
  }: {
    campaignId: string;
    onOpenBilling: () => void;
  }) {
    const { dismissedIds, dismissCampaign } = useDismissedPromoCampaigns();
    const offer = resolveSidebarPromoOffer(
      {
        ...OPTIMISTIC_BILLING_OVERVIEW,
        canManageBilling: true,
        pricing: {
          ...OPTIMISTIC_BILLING_OVERVIEW.pricing,
          promo: {
            policy: {
              campaignId,
              name: { zh: '黑五特惠', en: 'Black Friday' },
              startsAt: 500,
              endsAt: 5000,
              monthly: { discountPercent: 20 },
              yearly: { discountPercent: 20 },
              upgradeToYearly: true,
              seatExpansion: true,
            },
            monthlyDiscountPercent: 20,
            yearlyDiscountPercent: 20,
          },
        },
      },
      1000
    );
    if (!offer || dismissedIds.includes(offer.campaignId)) return null;
    return (
      <SidebarPromoBanner
        offer={offer}
        onDismiss={() => dismissCampaign(offer.campaignId)}
        onViewOffer={() => {
          dismissCampaign(offer.campaignId);
          onOpenBilling();
        }}
      />
    );
  }

  beforeEach(() => {
    window.localStorage.removeItem(DISMISSED_PROMO_CAMPAIGNS_STORAGE_KEY);
  });

  it('dismisses permanently when clicking X or View offer and skips annual paid workspaces', async () => {
    await initI18n('zh_CN');
    const onOpenBilling = vi.fn();
    await act(async () =>
      root.render(<BannerHarness campaignId="bf-2026" onOpenBilling={onOpenBilling} />)
    );
    expect(container.textContent).toContain('黑五特惠');
    expect(container.textContent).toContain('折上 8 折');
    expect(container.textContent).toContain('相当于月付 6.4 折');
    expect(container.textContent).toContain('查看优惠');

    const closeBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="关闭优惠提示"]'
    );
    expect(closeBtn).not.toBeNull();
    await act(async () => closeBtn!.click());
    expect(container.textContent).toBe('');
    expect(window.localStorage.getItem(DISMISSED_PROMO_CAMPAIGNS_STORAGE_KEY)).toBe(
      JSON.stringify(['bf-2026'])
    );
    expect(onOpenBilling).not.toHaveBeenCalled();

    await act(async () =>
      root.render(<BannerHarness campaignId="bf-2026" onOpenBilling={onOpenBilling} />)
    );
    expect(container.textContent).toBe('');

    await act(async () =>
      root.render(<BannerHarness campaignId="ny-2027" onOpenBilling={onOpenBilling} />)
    );
    expect(container.textContent).toContain('查看优惠');
    const buttons = [...container.querySelectorAll('button')];
    const viewBtn = buttons.find((b) => b.textContent?.includes('查看优惠'));
    expect(viewBtn).toBeDefined();
    await act(async () => viewBtn!.click());
    expect(onOpenBilling).toHaveBeenCalledOnce();
    expect(container.textContent).toBe('');
    expect(window.localStorage.getItem(DISMISSED_PROMO_CAMPAIGNS_STORAGE_KEY)).toBe(
      JSON.stringify(['bf-2026', 'ny-2027'])
    );

    const annualPaid = resolveSidebarPromoOffer(
      {
        ...OPTIMISTIC_BILLING_OVERVIEW,
        effectivePlanTier: 'plus',
        entitlementSource: 'stripe',
        subscriptionStatus: 'active',
        billingInterval: 'year',
        pricing: {
          ...OPTIMISTIC_BILLING_OVERVIEW.pricing,
          promo: {
            policy: {
              campaignId: 'bf-2026',
              startsAt: 500,
              endsAt: 5000,
              yearly: { discountPercent: 20 },
              upgradeToYearly: true,
              seatExpansion: true,
            },
            yearlyDiscountPercent: 20,
          },
        },
      },
      1000
    );
    expect(annualPaid).toBeNull();
  });
});

describe('checkout offer normalization, precedence, and referrer boundaries', () => {
  it('parses legacy and current getCheckoutOffer payloads without disturbing unreferred users', () => {
    const onRemove = vi.fn();

    // Legacy backend (omits status/referrer/ignoredDifferentCode)
    expect(
      normalizeCheckoutReferralOffer(
        { discount: false, sendCode: false, bound: false },
        { onRemove }
      )
    ).toBeNull();
    expect(
      normalizeCheckoutReferralOffer({ discount: true, sendCode: true, bound: false }, { onRemove })
    ).toEqual({
      kind: 'eligible',
      referrer: undefined,
      policy: undefined,
      onRemove,
    });
    expect(
      normalizeCheckoutReferralOffer({ discount: true, sendCode: false, bound: true }, { onRemove })
    ).toEqual({
      kind: 'bound',
      referrer: undefined,
      policy: undefined,
      retained: undefined,
      ignoredDifferentCode: undefined,
    });

    // Silent states & bound removal stripping
    expect(
      normalizeCheckoutReferralOffer(
        { discount: false, sendCode: false, bound: false, status: 'none' },
        { hasReferralHint: false, onRemove }
      )
    ).toBeNull();
    expect(
      normalizeCheckoutReferralOffer(
        { discount: false, sendCode: false, bound: false, status: 'unavailable' },
        { hasReferralHint: false, onRemove }
      )
    ).toBeNull();
    expect(
      normalizeCheckoutReferralOffer(
        { discount: false, sendCode: false, bound: false, status: 'unavailable' },
        { hasReferralHint: true, onRemove }
      )
    ).toEqual({
      kind: 'status',
      status: 'unavailable',
      bound: false,
      referrer: undefined,
      onRemove,
    });
    expect(
      normalizeCheckoutReferralOffer(
        {
          discount: false,
          sendCode: false,
          bound: true,
          status: 'expired',
          referrer: { avatarUrl: null, maskedEmail: 'r***@lody.ai' },
        },
        { onRemove }
      )
    ).toEqual({
      kind: 'status',
      status: 'expired',
      bound: true,
      referrer: { avatarUrl: null, maskedEmail: 'r***@lody.ai' },
    });
  });

  it('enforces promo-vs-referral precedence and never discounts prices for non-discount statuses', () => {
    const pricing = { monthlyAmountCents: 1000, yearlyAmountCents: 9600 };
    const nonDiscountStatuses: ReferralNonDiscountStatus[] = [
      'already_paid',
      'ineligible',
      'expired',
      'self',
      'invalid',
      'unavailable',
      'checkout_in_progress',
    ];

    for (const status of nonDiscountStatuses) {
      const resolved = resolveCheckoutOffer({
        interval: 'year',
        pricing,
        referralOffer: { kind: 'status', status, bound: false },
      });
      expect(resolved.discountPercent).toBe(0);
      expect(resolved.discountedPerSeatMonthCents).toBeNull();
      expect(resolved.notice).toEqual({
        kind: 'referral',
        interval: 'year',
        regularCents: 9600,
        offer: { kind: 'status', status, bound: false },
      });
    }

    // While pricing is still loading, show status notices without fabricating discount math.
    expect(
      resolveCheckoutOffer({
        interval: 'year',
        pricing: null,
        referralOffer: { kind: 'status', status: 'self', bound: false },
      })
    ).toEqual({
      regularCents: 0,
      regularPerSeatMonthCents: null,
      discountedPerSeatMonthCents: null,
      discountPercent: 0,
      notice: {
        kind: 'referral',
        interval: 'year',
        regularCents: 0,
        offer: { kind: 'status', status: 'self', bound: false },
      },
    });
    expect(
      resolveCheckoutOffer({
        interval: 'year',
        pricing: null,
        referralOffer: { kind: 'eligible' },
      }).notice
    ).toBeNull();

    // Promo wins only when strictly larger; equal promo yields to referral discount.
    const equalPromo = resolveCheckoutOffer({
      interval: 'year',
      pricing: { ...pricing, promo: { yearlyDiscountPercent: 10 } },
      referralOffer: { kind: 'eligible' },
    });
    expect(equalPromo.notice?.kind).toBe('referral');
    expect(equalPromo.discountedPerSeatMonthCents).toBe(720);

    const largerPromo = resolveCheckoutOffer({
      interval: 'year',
      pricing: { ...pricing, promo: { yearlyDiscountPercent: 20 } },
      referralOffer: { kind: 'eligible' },
    });
    expect(largerPromo.notice?.kind).toBe('promo');
    expect(largerPromo.discountedPerSeatMonthCents).toBe(640);

    // Non-discount status never blocks a valid promotional discount.
    const promoWithStatus = resolveCheckoutOffer({
      interval: 'year',
      pricing: { ...pricing, promo: { yearlyDiscountPercent: 20 } },
      referralOffer: { kind: 'status', status: 'expired', bound: true },
    });
    expect(promoWithStatus.notice?.kind).toBe('promo');
    expect(promoWithStatus.discountPercent).toBe(20);
  });

  it('sanitizes avatar URLs, falls back cleanly, and distinguishes removable intention from locked claims', async () => {
    const onRemove = vi.fn();
    await act(async () =>
      root.render(
        <ReferralOfferNotice
          interval="year"
          regularCents={9600}
          offer={{
            kind: 'eligible',
            referrer: { avatarUrl: null, maskedEmail: 'a***@lody.ai' },
            onRemove,
          }}
        />
      )
    );
    expect(container.textContent).toContain('a***@lody.ai');
    expect(container.textContent).toContain('Binds at checkout');
    expect(container.textContent).toContain('A');
    const removeBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes("Don't use")
    );
    expect(removeBtn).toBeDefined();
    await act(async () => removeBtn!.click());
    expect(onRemove).toHaveBeenCalledOnce();

    // Unsafe scheme is stripped; bound claim with ignoredDifferentCode hides removal.
    await act(async () =>
      root.render(
        <ReferralOfferNotice
          interval="month"
          regularCents={1000}
          offer={{
            kind: 'bound',
            ignoredDifferentCode: true,
            referrer: { avatarUrl: 'javascript:alert(1)', maskedEmail: 'l***@example.com' },
          }}
        />
      )
    );
    expect(container.textContent).toContain('Locked to original referrer');
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('button')).toBeNull();

    // Missing masked email falls back to generic icon and never promises a discount.
    await act(async () =>
      root.render(
        <ReferralOfferNotice
          interval="year"
          regularCents={9600}
          offer={{
            kind: 'status',
            bound: true,
            status: 'expired',
            referrer: { avatarUrl: null, maskedEmail: null },
          }}
        />
      )
    );
    expect(container.textContent).toContain('Lody referrer');
    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.textContent).not.toContain('% off');
  });

  it('keeps referral credit visible and avoids struck-through prices on BillingSettingsView for non-discount status', async () => {
    await act(async () =>
      root.render(
        <BillingSettingsView
          overview={{ ...OPTIMISTIC_BILLING_OVERVIEW, canManageBilling: true }}
          sessionCount={5}
          interval="year"
          pendingAction={null}
          redeemPending={false}
          cancelPending={false}
          invoices={[]}
          invoicesError={false}
          paymentProcessing={false}
          onIntervalChange={() => {}}
          onUpgrade={() => {}}
          onSwitchInterval={() => {}}
          switchIntervalPending={false}
          onCancelSubscription={() => {}}
          onResumeSubscription={() => {}}
          onRedeemCode={() => {}}
          onRetryInvoices={() => {}}
          referralCreditCents={2000}
          referralOffer={{
            kind: 'status',
            bound: true,
            status: 'expired',
            referrer: { avatarUrl: null, maskedEmail: 'r***@example.com' },
          }}
        />
      )
    );
    expect(container.textContent).toContain('r***@example.com');
    expect(container.textContent).toContain('Referral expired');
    expect(container.textContent).toContain('Referral credit applied');
    expect(container.querySelector('s')).toBeNull();
  });
});
