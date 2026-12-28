import type { BillingPendingUpdate, MonthlyDiscount, PromoCheckoutOffer } from '@lody/cloud-api';
import { control, focus, radius, space, text as uiText } from '@lody/ui/tokens/scales.stylex';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as stylex from '@stylexjs/stylex';
import { FREE_SESSION_LIMIT_PER_WORKSPACE, FREE_WORKSPACE_MEMBER_LIMIT } from '@lody/shared';
import { AlertCircle, ArrowLeftRight, Check } from 'lucide-react';
import { Badge } from '@lody/ui/badge';
import { Button } from '@lody/ui/button';
import { Input } from '@lody/ui/input';
import { Progress } from '@lody/ui/progress';
import { Skeleton } from '@lody/ui/skeleton';
import { Spinner } from '@lody/ui/spinner';
import { Tabs } from '@lody/ui/tabs';
import { colors } from '@lody/ui/tokens/colors.stylex';
import { toIntlLocaleOrEn } from '@/lib/intl-locale';
import { withClassName } from '@/lib/stylex';
import { PricingPageLink } from '../shared/pricing-page-link';
import { FounderCallLink } from '../shared/founder-call-link';
import { SubscribeConsentNotice } from '../shared/subscribe-consent-notice';
import { CompactLinkRow, CompactRow, CompactSection } from './compact-layout';
import { resolveCheckoutOffer, type CheckoutReferralOffer } from './checkout-offer';
import { discountBadgeValues, resolvePromoCampaignName } from './discount-badge-values';
import { CheckoutOfferNotice, ReferralCreditNotice } from './referral-settings-pure';
import { settingsSurface as surface } from './surface';
import { settingContainerClass } from '.';

const WIDE = '@media (min-width: 640px)';

/**
 * Billing is settings cards like every other page: one card rung, one 16px
 * inset shared by every line, a group's name above its card rather than in a
 * band inside it, and records as ruled rows.
 */
const styles = stylex.create({
  /** A line of a card that is not a `CompactRow`: the row's own inset. */
  block: { paddingInline: space[4], paddingBlock: space[3], minWidth: 0 },
  banner: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space[3],
    paddingInline: space[4],
    paddingBlock: space[3],
  },
  bannerMark: { marginTop: '2px', color: colors.accent },
  bannerMarkDanger: {
    width: '16px',
    height: '16px',
    flexShrink: 0,
    marginTop: '2px',
    color: colors.destructive,
  },
  bannerText: { flexGrow: 1, minWidth: 0 },
  bannerActions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space[2],
    flexShrink: 0,
  },

  planHeading: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  planName: {
    margin: 0,
    fontSize: uiText.headlineSize,
    lineHeight: uiText.headlineLeading,
    letterSpacing: uiText.headingTracking,
    color: colors.label,
  },
  /**
   * One plan card for every tier: the plan's identity and narrative on the
   * left, the one dated fact a subscriber acts on on the right — the same
   * label-over-value column the upcoming-charge summary below draws.
   */
  planStripe: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: space[3],
  },
  planIdentity: { minWidth: 0, flexGrow: 1 },
  planAction: { flexShrink: 0 },
  planFocus: {
    flexShrink: 0,
    textAlign: { default: 'start', [WIDE]: 'end' },
  },
  planFocusLabel: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
  },
  planFocusDate: {
    margin: 0,
    marginTop: '2px',
    fontSize: uiText.headlineSize,
    lineHeight: uiText.headlineLeading,
    letterSpacing: uiText.headingTracking,
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
  },
  statusLine: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[2],
    rowGap: '2px',
    marginTop: space[1],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  statusInterval: { display: 'inline-flex', alignItems: 'center', gap: space[1.5] },
  statusDot: { color: colors.tertiaryLabel },
  inlineAction: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1],
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: 'transparent',
    color: colors.accent,
    fontFamily: 'inherit',
    fontSize: 'inherit',
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    cursor: { default: 'pointer', ':disabled': 'default' },
    opacity: { default: 1, ':hover': 0.8, ':disabled': control.disabledOpacity },
  },
  metricLink: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[2],
    width: '100%',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    textAlign: 'start',
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    cursor: 'pointer',
  },
  glyphSmall: { width: '12px', height: '12px', flexShrink: 0 },
  danger: { color: colors.destructive },

  metric: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[2],
  },
  metricValue: { color: colors.secondaryLabel, fontVariantNumeric: 'tabular-nums' },
  metricStrong: { color: colors.label },
  meter: { marginTop: space[3] },
  helper: {
    margin: 0,
    marginTop: space[2],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  helperFlush: {
    margin: 0,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },

  /** The offer: its heading, the strip, the price and the action, one column. */
  offer: { display: 'flex', flexDirection: 'column', gap: space[4], paddingBlock: space[4] },
  offerTitle: {
    margin: 0,
    fontSize: uiText.bodySize,
    lineHeight: uiText.bodyLeading,
    color: colors.label,
  },
  strip: { display: 'flex' },
  checkoutInterval: { display: 'flex', alignItems: 'center', gap: space[1] },
  pricePanel: { display: 'flex', flexDirection: 'column', paddingTop: space[2] },
  price: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: space[2] },
  priceValue: {
    fontSize: 'calc(var(--ui-font-size, 14px) * 2)',
    lineHeight: 1.15,
    letterSpacing: uiText.headingTracking,
    color: colors.label,
    fontVariantNumeric: 'tabular-nums',
  },
  priceStrike: {
    fontSize: uiText.headlineSize,
    lineHeight: uiText.headlineLeading,
    color: colors.secondaryLabel,
    fontVariantNumeric: 'tabular-nums',
  },
  tabSaveTag: {
    marginLeft: space[1.5],
    fontSize: uiText.captionSize,
    lineHeight: uiText.captionLeading,
    fontVariantNumeric: 'tabular-nums',
    color: colors.accent,
  },
  priceUnit: {
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  action: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: space[2] },
  actionRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[2] },
  perks: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1fr)', [WIDE]: 'repeat(2, minmax(0, 1fr))' },
    columnGap: space[4],
    rowGap: space[1.5],
    margin: 0,
    padding: 0,
    listStyleType: 'none',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  perk: { display: 'flex', alignItems: 'center', gap: space[1.5], minWidth: 0 },
  perkMark: { width: '14px', height: '14px', flexShrink: 0, color: colors.accent },
  links: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space[4],
    rowGap: space[1],
  },

  redeemField: { width: '220px', maxWidth: '100%' },
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    margin: '-1px',
    padding: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
    borderWidth: 0,
  },

  chargeSummary: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: space[3],
    paddingBlock: space[4],
  },
  chargeDate: {
    margin: 0,
    marginTop: space[1],
    color: colors.label,
    fontSize: uiText.headlineSize,
    lineHeight: uiText.headlineLeading,
    letterSpacing: uiText.headingTracking,
    fontVariantNumeric: 'tabular-nums',
  },
  chargeAmount: {
    color: colors.label,
    fontSize: 'calc(var(--ui-font-size, 14px) * 2)',
    fontVariantNumeric: 'tabular-nums',
    letterSpacing: uiText.headingTracking,
    lineHeight: 1.15,
  },
  chargeLabel: {
    margin: 0,
    color: colors.secondaryLabel,
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
  },
  chargeValue: { display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: space[1] },
  chargeBreakdown: {
    paddingBlock: space[3],
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: colors.separator,
  },
  breakdown: {
    display: 'flex',
    flexDirection: 'column',
    gap: space[1],
    margin: 0,
    listStyleType: 'none',
  },
  breakdownLine: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: space[4],
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    color: colors.secondaryLabel,
  },
  truncate: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  tabular: { flexShrink: 0, fontVariantNumeric: 'tabular-nums', color: colors.label },

  inlineRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space[3] },
  history: { maxHeight: '320px', overflowY: 'auto', margin: 0, padding: 0, listStyleType: 'none' },

  trailing: { display: 'flex', justifyContent: 'flex-end', paddingInline: space[4] },
  quietAction: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space[1.5],
    margin: 0,
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.small,
    backgroundColor: 'transparent',
    color: { default: colors.secondaryLabel, ':hover': colors.label },
    fontFamily: 'inherit',
    fontSize: uiText.footnoteSize,
    lineHeight: uiText.footnoteLeading,
    letterSpacing: uiText.controlTracking,
    outline: 'none',
    boxShadow: {
      default: 'none',
      ':focus-visible': `0 0 0 ${focus.ringWidth} ${colors.accent}`,
    },
    cursor: { default: 'pointer', ':disabled': 'default' },
    opacity: { default: 1, ':disabled': control.disabledOpacity },
  },
  quietActionDanger: { color: { default: colors.secondaryLabel, ':hover': colors.destructive } },
});

export type BillingInterval = 'month' | 'year';
export type BillingPendingAction = 'checkout' | 'portal' | 'billing_details' | null;

export interface BillingOverviewData {
  monthlyDiscount?: MonthlyDiscount;
  billingAccountId: string | null;
  /** Backend capability fence for rolling frontend/backend deployments. */
  giftStackingSupported: boolean;
  seatBilling?: {
    policy: 'deferred';
    capacity: number;
    available: number;
    renewalQuantity: number;
    periodEnd: number | null;
  } | null;
  effectivePlanTier: 'free' | 'plus' | 'enterprise';
  entitlementSource: 'free' | 'stripe' | 'stripe_gift' | 'enterprise';
  offerKey: string | null;
  promotionalEntitlementEndsAt: number | null;
  /** Entire granted gift window, including a gift phase that starts later. */
  giftStartsAt: number | null;
  giftEndsAt: number | null;
  /** First charge after the gift window, when automatic billing is configured. */
  nextBillingAt: number | null;
  autoRenewAfterGift: boolean;
  /** A prior paid phase can be restored without collecting payment again. */
  canResumeAfterGift: boolean;
  scheduledBillingInterval: BillingInterval | null;
  /** True only for the Lody-owned gift Subscription Schedule shape. */
  scheduleManaged: boolean;
  /** A setup Checkout is collecting a payment method for post-gift billing. */
  subscriptionSetupPending: boolean;
  checkoutPending: boolean;
  /** True when Stripe has an open unpaid Checkout Session that can be canceled. */
  hasOpenCheckout?: boolean;
  /** Interval chosen when the pending paid-workspace checkout was created. */
  checkoutInterval: BillingInterval | null;
  subscriptionStatus: string | null;
  /** Active subscription's billing interval; null while free. */
  billingInterval: BillingInterval | null;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: number | null;
  seatCount: number;
  canManageBilling: boolean;
  /** Backend has a dedicated billing-details-only Stripe Billing Portal configuration enabled. */
  billingDetailsPortalSupported?: boolean;
  referralRewardsSupported?: boolean;
  pendingUpdate?: BillingPendingUpdate | null;
  pricing: {
    monthlyAmountCents: number;
    yearlyAmountCents: number;
    monthlyOfferKey: string | null;
    yearlyOfferKey: string | null;
    promo?: PromoCheckoutOffer | null;
  };
}

export interface BillingInvoice {
  id: string;
  number: string | null;
  status: string;
  amountPaid: number;
  /** Optional for clients connected to an older billing backend. */
  amountDue?: number | null;
  amountRemaining?: number | null;
  total?: number | null;
  reason?:
    | 'subscription_started'
    | 'subscription_renewed'
    | 'seats_added'
    | 'seats_removed'
    | 'plan_changed'
    | 'subscription_changed'
    | 'gift_redemption'
    | 'other';
  seatChange?: { from: number; to: number } | null;
  currency: string;
  periodStart: number | null;
  periodEnd: number | null;
  interval: BillingInterval | null;
  kind: 'subscription' | 'gift_redemption';
  giftDurationMonths: number | null;
  createdAt: number;
  hostedInvoiceUrl: string | null;
}

/** Semantic preview of the next invoice: renewal + net seat adjustment. */
export interface BillingUpcomingInvoice {
  amountDue: number;
  currency: string;
  expectedAt: number | null;
  renewal: { amount: number; quantity: number | null } | null;
  discount: { amount: number } | null;
  adjustment: { amount: number } | null;
  creditApplied: { amount: number } | null;
}

export interface BillingSettingsViewProps {
  /** `null` = unavailable; the container supplies cached or optimistic data while refreshing. */
  overview: BillingOverviewData | null;
  /**
   * Sessions counted client-side from Flock metadata (the server keeps no
   * session counter), so it is not part of the cached server overview. `null`
   * while that metadata has not hydrated. The cap it is measured against
   * follows `overview.effectivePlanTier`.
   */
  sessionCount: number | null;
  interval: BillingInterval;
  pendingAction: BillingPendingAction;
  redeemPending: boolean;
  /** Cancel/resume subscription request in flight. */
  cancelPending: boolean;
  /** `undefined` = loading; array (possibly empty) = loaded. */
  invoices: BillingInvoice[] | undefined;
  /** Next-invoice preview (renewal + prorations); null when none. */
  upcomingInvoice?: BillingUpcomingInvoice | null;
  /** Invoice history failed to load; takes precedence over `invoices`. */
  invoicesError: boolean;
  /**
   * `false` while the viewer's billing role is still unconfirmed (the
   * optimistic first-visit overview reports no permission). The upgrade action
   * then stays disabled instead of claiming the viewer lacks permission.
   */
  canManageBillingKnown?: boolean;
  /**
   * Workspace owner's display name, shown to a viewer who cannot manage
   * billing so they know who to ask. `null` when unknown.
   */
  workspaceOwnerName?: string | null;
  /** Checkout completed but the subscription is still being activated. */
  paymentProcessing: boolean;
  /** Desktop only: checkout opened in the system browser; waiting for payment. */
  externalCheckoutPending?: boolean;
  onIntervalChange: (interval: BillingInterval) => void;
  onUpgrade: () => void;
  /** Opens the switch-interval confirmation dialog (container-owned). */
  onSwitchInterval: () => void;
  /** Interval switch request in flight. */
  switchIntervalPending: boolean;
  /** Opens the Stripe payment-method-only Portal. */
  onPaymentMethod?: () => void;
  onOpenPeopleSettings?: () => void;
  onOpenUsageSettings?: () => void;
  /** Opens the restricted Stripe billing-details-only Portal (`flow: "billing_details"`). */
  onBillingDetails?: () => void;
  /** Opens the cancel-at-period-end confirmation dialog (container-owned). */
  onCancelSubscription: () => void;
  /** Undoes a scheduled cancel-at-period-end. */
  onResumeSubscription: () => void;
  onRedeemCode: (code: string) => void;
  onExchangeCampaign?: () => void;
  onRetryInvoices: () => void;
  onViewInvoice?: (invoice: BillingInvoice) => void;
  onCancelExternalCheckout?: () => void;
  cancelCheckoutPending?: boolean;
  onCancelCheckout?: () => void;
  cancelPendingSwitchPending?: boolean;
  onCancelPendingSwitch?: (invoiceId: string) => void;
  onViewPendingSwitch?: (invoiceId: string) => void;
  /**
   * Normalized referral state for checkout confirmation (see `checkout-offer.ts`).
   * Only `'eligible'` and `'bound'` variants grant a discount; bound variants never carry `onRemove`.
   */
  referralOffer?: CheckoutReferralOffer | null;
  /** The workspace's referral card, placed right under the plan. */
  referral?: ReactNode;
  /** Available referral credit (cents), spent on the first subscription payment. */
  referralCreditCents?: number;
}

export function invoiceDisplayAmount(invoice: BillingInvoice): number | null {
  if (invoice.status === 'open' || invoice.status === 'uncollectible') {
    return invoice.amountRemaining ?? invoice.amountDue ?? null;
  }
  return invoice.status === 'paid'
    ? invoice.amountPaid
    : (invoice.total ?? invoice.amountDue ?? null);
}

export function invoiceReasonKey(invoice: BillingInvoice) {
  if (invoice.kind === 'gift_redemption') return 'billing.historyGiftPlus' as const;
  switch (invoice.reason) {
    case 'subscription_started':
      return 'billing.invoiceReasonStarted';
    case 'subscription_renewed':
      return 'billing.invoiceReasonRenewed';
    case 'seats_added':
      return 'billing.invoiceReasonSeatsAdded';
    case 'seats_removed':
      return 'billing.invoiceReasonSeatsRemoved';
    case 'plan_changed':
      return 'billing.invoiceReasonPlanChanged';
    case 'subscription_changed':
      return 'billing.invoiceReasonAdjusted';
    default:
      return 'billing.invoiceReasonOther';
  }
}

export function invoiceStatusKey(status: string) {
  switch (status) {
    case 'open':
      return 'billing.invoiceStatusOpen';
    case 'paid':
      return 'billing.invoiceStatusPaid';
    case 'void':
      return 'billing.invoiceStatusVoid';
    case 'draft':
      return 'billing.invoiceStatusDraft';
    case 'uncollectible':
      return 'billing.invoiceStatusUncollectible';
    default:
      return 'billing.invoiceStatusUnknown';
  }
}

/** One invoice as a settings line: why it exists, when, and what it costs. */
export function BillingInvoiceRow({
  invoice,
  onOpen,
}: {
  invoice: BillingInvoice;
  /** Opens the invoice's details; without it the row leads to Stripe's page. */
  onOpen?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  // Gift schedules create one $0 invoice per covered service period while
  // repeating the total gift duration in each record. Show the period here so
  // one three-month gift cannot read as three separate three-month grants.
  const isGiftPeriod = invoice.kind === 'gift_redemption';
  const label = t(invoiceReasonKey(invoice));
  const giftPeriod =
    isGiftPeriod && invoice.periodStart != null && invoice.periodEnd != null
      ? t('billing.historyGiftPeriod', {
          start: formatDate(invoice.periodStart, locale),
          end: formatDate(invoice.periodEnd, locale),
        })
      : null;
  const helper = [
    giftPeriod ?? formatDate(invoice.createdAt, locale),
    invoice.seatChange ? t('billing.invoiceSeatChange', invoice.seatChange) : null,
    invoice.status === 'paid' ? null : t(invoiceStatusKey(invoice.status)),
  ]
    .filter(Boolean)
    .join(' · ');
  const value = formatInvoiceAmount(invoiceDisplayAmount(invoice), invoice.currency);
  const url = invoice.hostedInvoiceUrl;
  if (onOpen) {
    return (
      <CompactLinkRow to="open" label={label} helper={helper} detail={value} onClick={onOpen} />
    );
  }
  if (url?.startsWith('https://')) {
    return (
      <CompactLinkRow
        label={label}
        helper={helper}
        detail={value}
        onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}
      />
    );
  }
  return (
    <CompactRow label={label} helper={helper}>
      <span {...stylex.props(styles.tabular)}>{value}</span>
    </CompactRow>
  );
}

/** An amount the backend could not report reads as a dash, not a sentence. */
export function formatInvoiceAmount(cents: number | null | undefined, currency: string): string {
  return cents == null ? '—' : formatMoney(cents, currency);
}

export function formatUsd(cents: number): string {
  return formatMoney(cents, 'USD');
}

export function formatDate(timestamp: number | null | undefined, locale?: string): string {
  if (!timestamp) return '';
  return new Intl.DateTimeFormat(locale ? toIntlLocaleOrEn(locale) : undefined, {
    dateStyle: 'medium',
  }).format(new Date(timestamp));
}

export function formatMoney(cents: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      maximumFractionDigits: cents % 100 === 0 ? 0 : 2,
    }).format(cents / 100);
  } catch {
    return `${(cents / 100).toFixed(2)} ${currency}`;
  }
}

export function BillingSettingsView({
  overview,
  sessionCount,
  interval,
  pendingAction,
  redeemPending,
  cancelPending,
  invoices,
  upcomingInvoice = null,
  invoicesError,
  canManageBillingKnown = true,
  workspaceOwnerName = null,
  paymentProcessing,
  externalCheckoutPending = false,
  onIntervalChange,
  onUpgrade,
  onSwitchInterval,
  switchIntervalPending,
  onPaymentMethod,
  onOpenPeopleSettings,
  onOpenUsageSettings,
  onBillingDetails,
  onCancelSubscription,
  onResumeSubscription,
  onRedeemCode,
  onExchangeCampaign,
  onRetryInvoices,
  onViewInvoice,
  onCancelExternalCheckout,
  cancelCheckoutPending = false,
  onCancelCheckout,
  cancelPendingSwitchPending = false,
  onCancelPendingSwitch,
  onViewPendingSwitch,
  referralOffer = null,
  referral = null,
  referralCreditCents = 0,
}: BillingSettingsViewProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [code, setCode] = useState('');

  if (overview === null) {
    return (
      <div className={settingContainerClass}>
        <CompactSection>
          <p {...stylex.props(surface.cardNote)}>{t('billing.unavailable')}</p>
        </CompactSection>
      </div>
    );
  }

  const isPaid =
    overview.effectivePlanTier === 'plus' || overview.effectivePlanTier === 'enterprise';
  const checkoutInProgress = overview.checkoutPending || overview.subscriptionSetupPending;
  const hasCancelableCheckout = overview.hasOpenCheckout ?? checkoutInProgress;
  const paidCheckoutPending = overview.checkoutPending && !overview.subscriptionSetupPending;
  // A successful web checkout keeps the page on the pre-payment free overview
  // until the webhook/reconcile lands. Treat that window as the Plus plan being
  // activated instead of rendering "Free" over the payment-received banner.
  const activationPending = paymentProcessing && !isPaid;
  const entitled = isPaid || activationPending;
  const planName =
    paidCheckoutPending || overview.effectivePlanTier === 'plus' || activationPending
      ? t('billing.plan.plus')
      : overview.effectivePlanTier === 'enterprise'
        ? t('billing.plan.enterprise')
        : t('billing.plan.free');
  const canManage = overview.canManageBilling;
  // Only claim the viewer lacks permission once the server has confirmed the
  // role; until then the upgrade action stays visible but disabled, so an
  // owner never briefly reads "you can't upgrade this workspace".
  const permissionBlocked = !canManage && canManageBillingKnown;
  const isPastDue = overview.subscriptionStatus === 'past_due';
  const livePendingUpdate =
    overview.pendingUpdate && overview.pendingUpdate.expiresAt > Date.now()
      ? overview.pendingUpdate
      : null;
  const showPendingSwitchBanner =
    canManage && livePendingUpdate !== null && !externalCheckoutPending && !paymentProcessing;
  const openInvoices = (invoices ?? []).filter(
    (invoice) =>
      (invoice.status === 'open' || invoice.status === 'uncollectible') &&
      (invoiceDisplayAmount(invoice) ?? 0) > 0 &&
      !(showPendingSwitchBanner && livePendingUpdate?.invoiceId === invoice.id)
  );
  const primaryOpenInvoice = openInvoices[0] ?? null;
  const primaryOpenInvoicePayUrl = primaryOpenInvoice?.hostedInvoiceUrl?.startsWith('https://')
    ? primaryOpenInvoice.hostedInvoiceUrl
    : null;
  const showOpenInvoiceBanner =
    canManage && openInvoices.length > 0 && !externalCheckoutPending && !paymentProcessing;
  const isPromotional = overview.entitlementSource === 'stripe_gift';
  const giftEnd = overview.giftEndsAt ?? overview.promotionalEntitlementEndsAt;
  const hasGiftTimeline = giftEnd !== null && giftEnd > Date.now();
  const canScheduleAfterGift =
    overview.giftStackingSupported &&
    overview.scheduleManaged &&
    isPromotional &&
    !overview.autoRenewAfterGift &&
    !overview.canResumeAfterGift &&
    overview.effectivePlanTier === 'plus';
  const showSubscriptionOffer = !entitled || canScheduleAfterGift;
  const showGiftFocus = isPromotional && hasGiftTimeline && !checkoutInProgress && !isPastDue;
  const paidFocusAt = hasGiftTimeline
    ? overview.autoRenewAfterGift
      ? (overview.nextBillingAt ?? giftEnd)
      : giftEnd
    : overview.currentPeriodEnd;
  const showPaidFocus =
    overview.entitlementSource === 'stripe' &&
    isPaid &&
    paidFocusAt !== null &&
    !checkoutInProgress &&
    !isPastDue;
  const planFocusAt = showGiftFocus ? giftEnd : showPaidFocus ? paidFocusAt : null;

  // `null` = unlimited.
  const sessionLimit = entitled ? null : FREE_SESSION_LIMIT_PER_WORKSPACE;
  const nearLimit =
    sessionCount !== null &&
    sessionLimit !== null &&
    sessionLimit > 0 &&
    sessionCount / sessionLimit >= 0.8;

  const monthly = overview.monthlyDiscount;
  const exchangePercent =
    interval === 'month' ? monthly?.exchangeOffer?.monthly : monthly?.exchangeOffer?.yearly;
  const monthlyPrice = formatUsd(overview.pricing.monthlyAmountCents);
  const selectedOfferLabel =
    interval === 'month' && overview.pricing.monthlyOfferKey ? t('billing.founderPrice') : null;
  const selectedOfferKey =
    interval === 'year' ? overview.pricing.yearlyOfferKey : overview.pricing.monthlyOfferKey;
  const promoOffer = overview.pricing.promo ?? null;
  const checkoutOffer = resolveCheckoutOffer({
    interval,
    pricing: overview.pricing,
    referralOffer,
    blocksReferralDiscount: Boolean(monthly || canScheduleAfterGift),
    blocksReferralNotice: canScheduleAfterGift,
  });
  const regularPerSeatMonthPrice = formatUsd(checkoutOffer.regularPerSeatMonthCents ?? 0);
  const discountedPerSeatMonthPrice =
    checkoutOffer.discountedPerSeatMonthCents !== null
      ? formatUsd(checkoutOffer.discountedPerSeatMonthCents)
      : null;
  // Checkout takes one discount: credit pays toward a first payment with no other offer.
  // An open Checkout already holds its credit, so the notice is only for a new one.
  const firstPaymentCents = checkoutOffer.regularCents * Math.max(1, overview.seatCount);
  const creditCents = Math.min(referralCreditCents, firstPaymentCents);
  const showReferralCredit =
    !monthly &&
    creditCents > 0 &&
    checkoutOffer.discountPercent === 0 &&
    !selectedOfferKey &&
    !canScheduleAfterGift &&
    !checkoutInProgress;

  // Plan status line: the interval label carries the inline switch link right
  // beside it, and the status detail (renewal/cancel date, past-due, pending)
  // follows after a separator.
  const planIntervalLabel =
    isPaid && !checkoutInProgress && overview.billingInterval
      ? isPromotional
        ? showGiftFocus
          ? null
          : t('billing.promotionalBadge')
        : overview.billingInterval === 'year'
          ? t('billing.yearly')
          : t('billing.monthly')
      : null;
  const showIntervalSwitch =
    isPaid &&
    overview.entitlementSource === 'stripe' &&
    !overview.scheduleManaged &&
    overview.offerKey !== 'founder_monthly_500_forever' &&
    canManage &&
    !isPastDue &&
    !overview.cancelAtPeriodEnd &&
    !checkoutInProgress &&
    livePendingUpdate === null &&
    !!overview.billingInterval;
  const planStatusDetail = overview.subscriptionSetupPending
    ? t('billing.subscriptionSetupPendingDescription')
    : overview.checkoutPending
      ? t('billing.checkoutPendingDescription')
      : isPastDue
        ? t('billing.pastDue')
        : hasGiftTimeline && overview.autoRenewAfterGift && overview.nextBillingAt
          ? t('billing.giftThenBillingOn', {
              date: formatDate(overview.nextBillingAt, locale),
              interval:
                overview.scheduledBillingInterval === 'year'
                  ? t('billing.yearly').toLocaleLowerCase()
                  : t('billing.monthly').toLocaleLowerCase(),
            })
          : hasGiftTimeline && giftEnd
            ? t('billing.promotionalEndsOn', {
                date: formatDate(giftEnd, locale),
              })
            : activationPending
              ? t('billing.paymentProcessingTitle')
              : isPaid && overview.currentPeriodEnd
                ? overview.cancelAtPeriodEnd
                  ? t('billing.cancelsOn', { date: formatDate(overview.currentPeriodEnd, locale) })
                  : t('billing.renewsOn', { date: formatDate(overview.currentPeriodEnd, locale) })
                : !isPaid
                  ? t('billing.freeTagline')
                  : null;

  const showInlinePlanStatusDetail =
    Boolean(planStatusDetail) && (planFocusAt === null || (showPaidFocus && hasGiftTimeline));

  const offerTitle = checkoutInProgress
    ? overview.subscriptionSetupPending
      ? t('billing.completeSubscriptionSetupTitle')
      : t('billing.completeCheckoutTitle')
    : canScheduleAfterGift
      ? t('billing.subscribeAfterGiftTitle')
      : t('billing.upgradeTitle');
  const offerSubtitle = checkoutInProgress
    ? overview.subscriptionSetupPending
      ? t('billing.subscriptionSetupPendingDescription')
      : t('billing.checkoutPendingDescription')
    : canScheduleAfterGift
      ? t('billing.subscribeAfterGiftSubtitle', { date: formatDate(giftEnd, locale) })
      : t('billing.upgradeSubtitle');
  const hasPreGiftAdjustmentCharge =
    !isPromotional &&
    hasGiftTimeline &&
    upcomingInvoice !== null &&
    (overview.nextBillingAt === null ||
      (upcomingInvoice.expectedAt != null &&
        upcomingInvoice.expectedAt < overview.nextBillingAt)) &&
    (upcomingInvoice.amountDue > 0 ||
      upcomingInvoice.adjustment !== null ||
      upcomingInvoice.creditApplied !== null);
  const postGiftBillingScheduled =
    hasGiftTimeline &&
    !hasPreGiftAdjustmentCharge &&
    overview.autoRenewAfterGift &&
    overview.nextBillingAt !== null;
  // Ignore $0 gift-phase invoice previews unless a pre-gift seat fee is due.
  const chargePreview = hasGiftTimeline
    ? hasPreGiftAdjustmentCharge
      ? upcomingInvoice
      : postGiftBillingScheduled &&
          upcomingInvoice?.expectedAt != null &&
          overview.nextBillingAt !== null &&
          upcomingInvoice.expectedAt >= overview.nextBillingAt
        ? upcomingInvoice
        : null
    : upcomingInvoice;
  const breakdown = chargePreview
    ? [
        chargePreview.renewal
          ? {
              key: 'renewal',
              label:
                chargePreview.renewal.quantity != null
                  ? postGiftBillingScheduled
                    ? t('billing.upcomingPostGiftRenewalWithSeats', {
                        count: chargePreview.renewal.quantity,
                        interval:
                          overview.scheduledBillingInterval === 'year'
                            ? t('billing.yearly').toLocaleLowerCase()
                            : t('billing.monthly').toLocaleLowerCase(),
                      })
                    : t('billing.upcomingRenewalWithSeats', {
                        count: chargePreview.renewal.quantity,
                      })
                  : t('billing.upcomingRenewal'),
              amount: chargePreview.renewal.amount,
            }
          : null,
        chargePreview.discount
          ? {
              key: 'discount',
              label: t('billing.upcomingDiscount'),
              amount: chargePreview.discount.amount,
            }
          : null,
        chargePreview.adjustment
          ? {
              key: 'adjustment',
              label: t('billing.upcomingAdjustment'),
              amount: chargePreview.adjustment.amount,
            }
          : null,
        chargePreview.creditApplied
          ? {
              key: 'credit',
              label: t('billing.upcomingCreditApplied'),
              amount: chargePreview.creditApplied.amount,
            }
          : null,
      ].filter((line) => line !== null)
    : [];
  const upcomingChargeAt = chargePreview?.expectedAt ?? overview.nextBillingAt;
  const showUpcomingCharge =
    canManage &&
    ((overview.entitlementSource === 'stripe' && chargePreview !== null) ||
      postGiftBillingScheduled);

  return (
    <div className={settingContainerClass} data-text-selectable>
      {/* Desktop: checkout opened in the system browser, awaiting payment */}
      {externalCheckoutPending ? (
        <CompactSection>
          <div {...stylex.props(styles.banner)}>
            <Spinner size="small" {...stylex.props(styles.bannerMark)} />
            <div {...stylex.props(styles.bannerText)}>
              <p {...stylex.props(surface.rowLabel)}>
                {canScheduleAfterGift || overview.subscriptionSetupPending
                  ? t('billing.externalSetupTitle')
                  : t('billing.externalCheckoutTitle')}
              </p>
              <p {...stylex.props(surface.rowHelper)}>
                {canScheduleAfterGift || overview.subscriptionSetupPending
                  ? t('billing.externalSetupDescription')
                  : t('billing.externalCheckoutDescription')}
              </p>
            </div>
            {onCancelExternalCheckout ? (
              <Button variant="ghost" size="small" onClick={onCancelExternalCheckout}>
                {t('billing.externalCheckoutDismiss')}
              </Button>
            ) : null}
          </div>
        </CompactSection>
      ) : null}

      {/* Payment received, activation in flight */}
      {paymentProcessing && !externalCheckoutPending ? (
        <CompactSection>
          <div {...stylex.props(styles.banner)}>
            <Spinner size="small" {...stylex.props(styles.bannerMark)} />
            <div {...stylex.props(styles.bannerText)}>
              <p {...stylex.props(surface.rowLabel)}>
                {overview.subscriptionSetupPending
                  ? t('billing.subscriptionSetupProcessingTitle')
                  : t('billing.paymentProcessingTitle')}
              </p>
              <p {...stylex.props(surface.rowHelper)}>
                {overview.subscriptionSetupPending
                  ? t('billing.subscriptionSetupProcessingDescription')
                  : t('billing.paymentProcessingDescription')}
              </p>
            </div>
          </div>
        </CompactSection>
      ) : null}

      {/* Pending interval switch (pending_if_incomplete): active plan stays
          unchanged until paid; users can pay or cancel directly from here. */}
      {showPendingSwitchBanner && livePendingUpdate ? (
        <CompactSection>
          <div role="status" {...stylex.props(styles.banner)}>
            <AlertCircle aria-hidden="true" {...stylex.props(styles.bannerMark)} />
            <div {...stylex.props(styles.bannerText)}>
              <p {...stylex.props(surface.rowLabel)}>
                {livePendingUpdate.targetInterval === 'year'
                  ? t('billing.pendingSwitchBannerTitleYear')
                  : livePendingUpdate.targetInterval === 'month'
                    ? t('billing.pendingSwitchBannerTitleMonth')
                    : t('billing.pendingSwitchBannerTitle')}
              </p>
              <p {...stylex.props(surface.rowHelper)}>
                {t('billing.pendingSwitchBannerDescription', {
                  date: formatDate(livePendingUpdate.expiresAt, locale),
                })}
              </p>
            </div>
            <div {...stylex.props(styles.bannerActions)}>
              {livePendingUpdate.invoiceId && onCancelPendingSwitch ? (
                <Button
                  variant="secondary"
                  size="small"
                  disabled={cancelPendingSwitchPending}
                  onClick={() => onCancelPendingSwitch(livePendingUpdate.invoiceId!)}
                >
                  {cancelPendingSwitchPending ? <Spinner size="small" /> : null}
                  {t('billing.switchCancelPending')}
                </Button>
              ) : null}
              {livePendingUpdate.invoiceId && onViewPendingSwitch ? (
                <Button
                  variant="primary"
                  size="small"
                  disabled={cancelPendingSwitchPending}
                  onClick={() => onViewPendingSwitch(livePendingUpdate.invoiceId!)}
                >
                  {t('billing.pendingSwitchReviewPay')}
                </Button>
              ) : null}
            </div>
          </div>
        </CompactSection>
      ) : null}

      {/* Open / unpaid invoices — surface a direct pay action even when the
          subscription itself is active (e.g. standalone seat or settled mixed invoices). */}
      {showOpenInvoiceBanner && primaryOpenInvoice ? (
        <CompactSection>
          <div role="status" {...stylex.props(styles.banner)}>
            <AlertCircle aria-hidden="true" {...stylex.props(styles.bannerMarkDanger)} />
            <div {...stylex.props(styles.bannerText)}>
              <p {...stylex.props(surface.rowLabel)}>
                {openInvoices.length === 1
                  ? t('billing.openInvoiceBannerTitle')
                  : t('billing.openInvoicesBannerTitle', { count: openInvoices.length })}
              </p>
              <p {...stylex.props(surface.rowHelper)}>
                {openInvoices.length === 1
                  ? t('billing.openInvoiceBannerDescription', {
                      amount: formatInvoiceAmount(
                        invoiceDisplayAmount(primaryOpenInvoice),
                        primaryOpenInvoice.currency
                      ),
                    })
                  : t('billing.openInvoicesBannerDescription', { count: openInvoices.length })}
              </p>
            </div>
            <div {...stylex.props(styles.bannerActions)}>
              {onViewInvoice ? (
                <Button
                  variant={
                    primaryOpenInvoicePayUrl && openInvoices.length === 1 ? 'secondary' : 'primary'
                  }
                  size="small"
                  onClick={() => onViewInvoice(primaryOpenInvoice)}
                >
                  {t('billing.openInvoiceView')}
                </Button>
              ) : null}
              {openInvoices.length === 1 && primaryOpenInvoicePayUrl ? (
                <Button
                  variant="primary"
                  size="small"
                  nativeButton={false}
                  render={
                    <a href={primaryOpenInvoicePayUrl} target="_blank" rel="noopener noreferrer" />
                  }
                >
                  {t('billing.invoicePay')}
                </Button>
              ) : null}
            </div>
          </div>
        </CompactSection>
      ) : null}

      {/* One plan card for gift, paid and free states: identity and narrative
          on the left, the one dated fact a subscriber acts on on the right.
          Pending and past-due states keep their status copy in the narrative. */}
      <CompactSection>
        <div {...stylex.props(styles.block, styles.planStripe)}>
          <div {...stylex.props(styles.planIdentity)}>
            <div {...stylex.props(styles.planHeading)}>
              <p {...stylex.props(styles.planName)}>{planName}</p>
              {showGiftFocus ? <Badge>{t('billing.promotionalBadge')}</Badge> : null}
              {overview.cancelAtPeriodEnd && !isPromotional ? (
                <Badge>{t('billing.cancelAtPeriodEnd')}</Badge>
              ) : null}
              {checkoutInProgress ? <Badge>{t('billing.checkoutPending')}</Badge> : null}
            </div>
            <div {...stylex.props(styles.statusLine)}>
              {planIntervalLabel ? (
                <span {...stylex.props(styles.statusInterval)}>
                  {planIntervalLabel}
                  {showIntervalSwitch ? (
                    <button
                      type="button"
                      disabled={switchIntervalPending || !overview.billingAccountId}
                      onClick={onSwitchInterval}
                      {...stylex.props(styles.inlineAction)}
                    >
                      {switchIntervalPending ? (
                        <Spinner size="small" />
                      ) : (
                        <ArrowLeftRight aria-hidden="true" {...stylex.props(styles.glyphSmall)} />
                      )}
                      {overview.billingInterval === 'month'
                        ? t('billing.switchToYearly')
                        : t('billing.switchToMonthly')}
                    </button>
                  ) : null}
                  {showIntervalSwitch &&
                  overview.billingInterval === 'month' &&
                  (promoOffer?.upgradeToYearlyDiscountPercent ?? 0) > 0 ? (
                    <Badge tone="success">
                      {(() => {
                        const customUpgradeName = resolvePromoCampaignName(
                          promoOffer?.policy?.name,
                          i18n.language
                        );
                        const offerText = t(
                          'billing.promoYearlyOfferBadge',
                          discountBadgeValues(promoOffer!.upgradeToYearlyDiscountPercent!)
                        );
                        return customUpgradeName
                          ? `${customUpgradeName} · ${offerText}`
                          : offerText;
                      })()}
                    </Badge>
                  ) : null}
                </span>
              ) : null}
              {planIntervalLabel && showInlinePlanStatusDetail ? (
                <span aria-hidden="true" {...stylex.props(styles.statusDot)}>
                  ·
                </span>
              ) : null}
              {showInlinePlanStatusDetail ? (
                <span {...stylex.props(isPastDue && styles.danger)}>{planStatusDetail}</span>
              ) : showGiftFocus ? (
                <span>
                  {overview.autoRenewAfterGift
                    ? t('billing.giftHeroScheduled', {
                        interval:
                          overview.scheduledBillingInterval === 'year'
                            ? t('billing.yearly').toLocaleLowerCase()
                            : t('billing.monthly').toLocaleLowerCase(),
                      })
                    : t('billing.giftHeroEnds')}
                </span>
              ) : null}
            </div>
          </div>
          {isPastDue && canManage && onPaymentMethod ? (
            <div {...stylex.props(styles.planAction)}>
              <Button
                variant="secondary"
                size="small"
                onClick={onPaymentMethod}
                disabled={
                  pendingAction !== null ||
                  cancelPending ||
                  switchIntervalPending ||
                  redeemPending ||
                  checkoutInProgress
                }
              >
                {pendingAction === 'portal' ? <Spinner size="small" /> : null}
                {t(
                  pendingAction === 'portal'
                    ? 'billing.paymentMethodOpening'
                    : 'billing.switchUpdatePaymentMethod'
                )}
              </Button>
            </div>
          ) : planFocusAt !== null ? (
            <div {...stylex.props(styles.planFocus)}>
              <p {...stylex.props(styles.planFocusLabel)}>
                {showGiftFocus
                  ? t('billing.giftHeroTitle')
                  : overview.cancelAtPeriodEnd
                    ? t('billing.planEndsAt')
                    : t('billing.planRenewsAt')}
              </p>
              <p {...stylex.props(styles.planFocusDate)}>{formatDate(planFocusAt, locale)}</p>
            </div>
          ) : null}
        </div>
      </CompactSection>

      {referral}

      {/* Session usage */}
      {!paidCheckoutPending ? (
        <CompactSection>
          <div {...stylex.props(styles.block)}>
            <div {...stylex.props(styles.metric)}>
              <p {...stylex.props(surface.rowLabel)}>{t('billing.sessions')}</p>
              <div {...stylex.props(styles.metricValue)}>
                {sessionLimit === null ? (
                  t('billing.unlimited')
                ) : sessionCount === null ? (
                  <Skeleton width="56px" height="16px" />
                ) : (
                  <>
                    <span {...stylex.props(styles.metricStrong, nearLimit && styles.danger)}>
                      {sessionCount}
                    </span>
                    {' / '}
                    {sessionLimit}
                  </>
                )}
              </div>
            </div>
            {sessionLimit !== null ? (
              <div {...stylex.props(styles.meter)}>
                {sessionCount === null ? (
                  <Skeleton width="100%" height="8px" />
                ) : (
                  <Progress
                    value={sessionCount}
                    max={sessionLimit}
                    tone={nearLimit ? 'danger' : 'running'}
                  />
                )}
              </div>
            ) : null}
            {sessionLimit !== null ? (
              <p {...stylex.props(styles.helper)}>{t('billing.sessionsHelp')}</p>
            ) : null}
            {onOpenUsageSettings ? (
              <Button type="button" size="mini" variant="link" onClick={onOpenUsageSettings}>
                {t('billing.viewUsage', 'View usage')}
              </Button>
            ) : null}
          </div>
          <div {...stylex.props(styles.block)}>
            <div {...stylex.props(styles.metric)}>
              {(() => {
                const membersValue = (
                  <span {...stylex.props(styles.metricValue)}>
                    <span {...stylex.props(styles.metricStrong)}>{overview.seatCount}</span>
                    {overview.seatBilling
                      ? ` / ${overview.seatBilling.capacity}`
                      : !entitled
                        ? ` / ${FREE_WORKSPACE_MEMBER_LIMIT}`
                        : null}
                  </span>
                );
                return onOpenPeopleSettings ? (
                  <button
                    type="button"
                    onClick={onOpenPeopleSettings}
                    {...stylex.props(styles.metricLink)}
                  >
                    <span {...stylex.props(surface.rowLabel)}>{t('billing.members')}</span>
                    {membersValue}
                  </button>
                ) : (
                  <>
                    <p {...stylex.props(surface.rowLabel)}>{t('billing.members')}</p>
                    {membersValue}
                  </>
                );
              })()}
            </div>
            {overview.seatBilling ? (
              <p {...stylex.props(styles.helper)}>
                {t(
                  overview.billingInterval === 'year'
                    ? 'billing.deferredSeatsYearly'
                    : 'billing.deferredSeatsMonthly',
                  { count: overview.seatBilling.available }
                )}
              </p>
            ) : null}
          </div>
        </CompactSection>
      ) : null}

      {/* Upgrade */}
      {showSubscriptionOffer ? (
        <CompactSection>
          <div {...stylex.props(styles.block, styles.offer)}>
            <div>
              <p {...stylex.props(styles.offerTitle)}>{offerTitle}</p>
              <p {...stylex.props(surface.rowHelper)}>{offerSubtitle}</p>
            </div>

            <Tabs.Root
              value={interval}
              onValueChange={(value) => onIntervalChange(value as BillingInterval)}
            >
              {checkoutInProgress ? (
                /* Awaiting payment: present the plan the checkout was created
                   for instead of the two-option strip. The small toggle still
                   lets the user switch (which supersedes the stored Stripe
                   session server-side on continue). */
                <div {...stylex.props(styles.checkoutInterval)}>
                  <span {...stylex.props(surface.rowLabel)}>
                    {interval === 'year' ? t('billing.yearly') : t('billing.monthly')}
                  </span>
                  <Button
                    variant="ghost"
                    aria-label={t('billing.switchBillingInterval')}
                    title={t('billing.switchBillingInterval')}
                    size="small"
                    icon
                    onClick={() => onIntervalChange(interval === 'year' ? 'month' : 'year')}
                  >
                    <ArrowLeftRight aria-hidden="true" />
                  </Button>
                </div>
              ) : (
                <div {...stylex.props(styles.strip)}>
                  <Tabs.List>
                    <Tabs.Tab value="year">
                      {t('billing.yearly')}
                      {!monthly && (
                        <span {...stylex.props(styles.tabSaveTag)}>
                          {t('billing.yearlySaveBadge')}
                        </span>
                      )}
                    </Tabs.Tab>
                    <Tabs.Tab value="month">{t('billing.monthly')}</Tabs.Tab>
                  </Tabs.List>
                </div>
              )}
              <Tabs.Panel value={interval} className={stylex.props(styles.pricePanel).className}>
                <div {...stylex.props(styles.price)}>
                  <span {...stylex.props(styles.priceValue)}>
                    {discountedPerSeatMonthPrice ?? regularPerSeatMonthPrice}
                  </span>
                  {discountedPerSeatMonthPrice ? (
                    <s {...stylex.props(styles.priceStrike)}>{regularPerSeatMonthPrice}</s>
                  ) : null}
                  <span {...stylex.props(styles.priceUnit)}>{t('billing.perSeatMonth')}</span>
                  {selectedOfferLabel ? <Badge>{selectedOfferLabel}</Badge> : null}
                </div>
                <p {...stylex.props(styles.helper)}>
                  {interval === 'year' ? t('billing.billedYearly') : t('billing.billedMonthly')}
                </p>
              </Tabs.Panel>
            </Tabs.Root>

            <CheckoutOfferNotice notice={checkoutOffer.notice} disabled={pendingAction !== null} />

            {showReferralCredit ? (
              <ReferralCreditNotice
                creditCents={creditCents}
                firstPaymentCents={firstPaymentCents}
              />
            ) : null}

            {permissionBlocked ? (
              /* The button is gone for members, so its slot has to say why —
                 and who to ask — instead of leaving a silent gap. */
              <div {...stylex.props(surface.formBlock)}>
                <p {...stylex.props(surface.rowLabel)}>{t('billing.permissionBlockedTitle')}</p>
                <p {...stylex.props(surface.rowHelper)}>
                  {workspaceOwnerName
                    ? t('billing.permissionAskOwner', { owner: workspaceOwnerName })
                    : t('billing.permissionDescription')}
                </p>
              </div>
            ) : (
              <div {...stylex.props(styles.action)}>
                <div {...stylex.props(styles.actionRow)}>
                  <Button
                    disabled={
                      !canManage ||
                      pendingAction !== null ||
                      cancelCheckoutPending ||
                      paymentProcessing ||
                      externalCheckoutPending
                    }
                    onClick={onUpgrade}
                  >
                    {pendingAction === 'checkout' ? <Spinner size="small" /> : null}
                    {checkoutInProgress
                      ? t('billing.continueCheckout')
                      : canScheduleAfterGift
                        ? t('billing.subscribeAfterGift')
                        : t('billing.upgrade')}
                  </Button>
                  {hasCancelableCheckout && canManage && onCancelCheckout ? (
                    <Button
                      variant="secondary"
                      disabled={
                        pendingAction !== null || cancelCheckoutPending || paymentProcessing
                      }
                      onClick={onCancelCheckout}
                    >
                      {cancelCheckoutPending ? <Spinner size="small" /> : null}
                      {t('billing.cancelCheckout')}
                    </Button>
                  ) : null}
                </div>
                <SubscribeConsentNotice />
              </div>
            )}

            <ul {...stylex.props(styles.perks)}>
              {[
                t('billing.perkUnlimitedSessions'),
                t('billing.perkUnlimitedMembers'),
                t('billing.perkSeatBilling'),
              ].map((perk) => (
                <li key={perk} {...stylex.props(styles.perk)}>
                  <Check aria-hidden="true" {...stylex.props(styles.perkMark)} />
                  <span>{perk}</span>
                </li>
              ))}
            </ul>

            <div {...stylex.props(styles.links)}>
              <PricingPageLink />
              <FounderCallLink />
            </div>
          </div>
        </CompactSection>
      ) : null}

      {/* The date and amount lead the next charge; the breakdown below
          explains the bill. A gift schedule may have a reliable date before
          Stripe can estimate the amount. */}
      {showUpcomingCharge ? (
        <CompactSection title={t('billing.upcomingTitle')}>
          <div {...stylex.props(styles.block, styles.chargeSummary)}>
            <div>
              <p {...stylex.props(styles.chargeLabel)}>
                {postGiftBillingScheduled
                  ? t('billing.upcomingAfterGift')
                  : t('billing.upcomingChargeDate')}
              </p>
              {upcomingChargeAt ? (
                <p {...stylex.props(styles.chargeDate)}>{formatDate(upcomingChargeAt, locale)}</p>
              ) : null}
            </div>
            <div {...stylex.props(styles.chargeValue)}>
              <span {...stylex.props(styles.chargeAmount)}>
                {chargePreview ? formatMoney(chargePreview.amountDue, chargePreview.currency) : '—'}
              </span>
              <span {...stylex.props(styles.chargeLabel)}>
                {chargePreview
                  ? t('billing.upcomingAmountEstimate')
                  : t('billing.upcomingAmountPending')}
              </span>
            </div>
          </div>
          {chargePreview && breakdown.length > 0 ? (
            <ul {...stylex.props(styles.block, styles.breakdown, styles.chargeBreakdown)}>
              {breakdown.map((line) => (
                <li key={line.key} {...stylex.props(styles.breakdownLine)}>
                  <span {...stylex.props(styles.truncate)}>{line.label}</span>
                  <span {...stylex.props(styles.tabular)}>
                    {formatMoney(line.amount, chargePreview.currency)}
                  </span>
                </li>
              ))}
            </ul>
          ) : !chargePreview && postGiftBillingScheduled ? (
            <p {...stylex.props(styles.block, styles.helperFlush, styles.chargeBreakdown)}>
              {t('billing.upcomingPostGiftPending', {
                interval:
                  overview.scheduledBillingInterval === 'year'
                    ? t('billing.yearly').toLocaleLowerCase()
                    : t('billing.monthly').toLocaleLowerCase(),
              })}
            </p>
          ) : null}
        </CompactSection>
      ) : null}

      {/* Billing history */}
      {canManage && overview.billingAccountId ? (
        <CompactSection title={t('billing.historyTitle')}>
          {invoicesError ? (
            <div {...stylex.props(styles.block, styles.inlineRow)}>
              <p {...stylex.props(styles.helperFlush)}>{t('billing.historyError')}</p>
              <Button variant="secondary" size="small" onClick={onRetryInvoices}>
                {t('billing.historyRetry')}
              </Button>
            </div>
          ) : invoices === undefined ? (
            <div {...stylex.props(styles.block, styles.inlineRow)}>
              <Spinner size="small" />
              <p {...stylex.props(styles.helperFlush)}>{t('billing.historyLoading')}</p>
            </div>
          ) : invoices.length === 0 ? (
            <p {...stylex.props(surface.cardNote)}>{t('billing.historyEmpty')}</p>
          ) : (
            // Cap at roughly 6 rows; older invoices scroll.
            <ul {...withClassName(stylex.props(styles.history), 'input-scrollbar')}>
              {invoices.map((invoice, index) => (
                <li key={invoice.id} {...stylex.props(index > 0 && surface.lineRuled)}>
                  <BillingInvoiceRow
                    invoice={invoice}
                    onOpen={onViewInvoice ? () => onViewInvoice(invoice) : undefined}
                  />
                </li>
              ))}
            </ul>
          )}
        </CompactSection>
      ) : null}

      {/* Gift codes extend both free and paid Plus timelines. Keep redemption
          independent from the upgrade card so paid subscribers can use it. */}
      {canManage &&
      overview.effectivePlanTier !== 'enterprise' &&
      (!isPaid || overview.giftStackingSupported) ? (
        <CompactSection>
          {monthly && (
            <CompactRow
              label={t('billing.monthly70')}
              info={
                monthly.pending
                  ? t('billing.monthlyProcessing')
                  : t('billing.monthlyTerms', {
                      price: monthlyPrice,
                      date: formatDate(monthly.startsAt, locale),
                    })
              }
            >
              {exchangePercent &&
              onExchangeCampaign &&
              !checkoutInProgress &&
              monthly.exchangeOffer &&
              monthly.exchangeOffer.endsAt > Date.now() ? (
                <Button
                  variant="ghost"
                  size="small"
                  disabled={redeemPending || pendingAction !== null}
                  onClick={onExchangeCampaign}
                >
                  {t('billing.compareOffer', {
                    interval: t(interval === 'month' ? 'billing.monthly' : 'billing.yearly'),
                  })}
                </Button>
              ) : null}
            </CompactRow>
          )}
          <CompactRow label={t('billing.redeemTitle')} info={t('billing.redeemSubtitle')}>
            <label htmlFor="billing-redemption-code" {...stylex.props(styles.srOnly)}>
              {t('billing.redeemLabel')}
            </label>
            <div {...stylex.props(styles.redeemField)}>
              <Input
                id="billing-redemption-code"
                size="small"
                value={code}
                onChange={(event) => setCode(event.target.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    code.trim() &&
                    !redeemPending &&
                    !overview.subscriptionSetupPending &&
                    !paymentProcessing &&
                    !externalCheckoutPending
                  ) {
                    onRedeemCode(code.trim());
                  }
                }}
                placeholder={t('billing.redeemPlaceholder')}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <Button
              variant="secondary"
              size="small"
              disabled={
                redeemPending ||
                overview.subscriptionSetupPending ||
                paymentProcessing ||
                externalCheckoutPending ||
                !code.trim()
              }
              onClick={() => onRedeemCode(code.trim())}
            >
              {redeemPending ? <Spinner size="small" /> : null}
              {t('billing.redeemApply')}
            </Button>
          </CompactRow>
        </CompactSection>
      ) : null}

      {canManage &&
      overview.billingAccountId &&
      ['stripe', 'stripe_gift'].includes(overview.entitlementSource) &&
      (onPaymentMethod || (overview.billingDetailsPortalSupported && onBillingDetails)) ? (
        <CompactSection>
          {onPaymentMethod ? (
            <CompactRow label={t('billing.paymentMethod')}>
              <Button
                variant="secondary"
                size="small"
                onClick={onPaymentMethod}
                disabled={
                  pendingAction !== null ||
                  cancelPending ||
                  switchIntervalPending ||
                  redeemPending ||
                  checkoutInProgress
                }
              >
                {pendingAction === 'portal' ? <Spinner size="small" /> : null}
                {t(
                  pendingAction === 'portal'
                    ? 'billing.paymentMethodOpening'
                    : 'billing.changePaymentMethod'
                )}
              </Button>
            </CompactRow>
          ) : null}
          {overview.billingDetailsPortalSupported && onBillingDetails ? (
            <CompactRow
              label={t('billing.billingDetails')}
              helper={t('billing.billingDetailsHelp')}
            >
              <Button
                variant="secondary"
                size="small"
                onClick={onBillingDetails}
                disabled={
                  pendingAction !== null ||
                  cancelPending ||
                  switchIntervalPending ||
                  redeemPending ||
                  checkoutInProgress
                }
              >
                {pendingAction === 'billing_details' ? <Spinner size="small" /> : null}
                {t(
                  pendingAction === 'billing_details'
                    ? 'billing.paymentMethodOpening'
                    : 'billing.updateBillingDetails'
                )}
              </Button>
            </CompactRow>
          ) : null}
        </CompactSection>
      ) : null}

      {/* Cancel / resume subscription: deliberately low-emphasis, tucked at the
          very bottom of the billing page rather than beside the plan. */}
      {isPaid &&
      canManage &&
      ((overview.entitlementSource === 'stripe' &&
        (!overview.scheduleManaged || overview.autoRenewAfterGift || overview.cancelAtPeriodEnd)) ||
        (isPromotional && (overview.autoRenewAfterGift || overview.canResumeAfterGift))) ? (
        <div {...stylex.props(styles.trailing)}>
          {overview.cancelAtPeriodEnd ? (
            <button
              type="button"
              disabled={cancelPending}
              onClick={onResumeSubscription}
              {...stylex.props(styles.quietAction)}
            >
              {cancelPending ? <Spinner size="small" /> : null}
              {t('billing.resumeSubscription')}
            </button>
          ) : (
            <button
              type="button"
              disabled={cancelPending || livePendingUpdate !== null}
              onClick={onCancelSubscription}
              {...stylex.props(styles.quietAction, styles.quietActionDanger)}
            >
              {cancelPending ? <Spinner size="small" /> : null}
              {t('billing.cancelSubscription')}
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}
