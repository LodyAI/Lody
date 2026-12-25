import type {
  BillingInterval,
  PromoCheckoutOffer,
  PromoPolicy,
  ReferralCheckoutOffer,
  ReferralCheckoutOfferStatus,
  ReferralPolicy,
  ReferrerIdentity,
} from '@lody/cloud-api';

export type ReferralNonDiscountStatus = Exclude<
  ReferralCheckoutOfferStatus,
  'eligible' | 'bound' | 'none'
>;

/**
 * Validated, render-ready referral state for checkout confirmation surfaces.
 *
 * Compile-time invariants:
 * - Only `'eligible'` and `'bound'` grant a first-payment discount.
 * - `retained` and `ignoredDifferentCode` exist only on `'bound'` discounts.
 * - `onRemove` is forbidden (`never`) whenever the workspace is already bound.
 * - `'status'` carries only non-discount statuses (never `'eligible'`, `'bound'`, or `'none'`).
 *
 * Non-type invariants (enforced at the wire boundary in `normalizeCheckoutReferralOffer`
 * and across surfaces in `resolveCheckoutOffer`):
 * - Server `discount === true` is the sole authority for applying a referral discount;
 *   local referral codes are hints only and older backends may omit `status`/`referrer`.
 * - `'unavailable'` stays silent unless the caller has a referral hint, bound claim, or
 *   referrer identity, because the server returns it even for non-referred users when
 *   the coupon is unconfigured or the account is transferring/deleting.
 * - Promo beats referral only when strictly larger (`effectivePromoPercent > referralPercent`)
 *   or when referral discounts are blocked (`monthlyDiscount`, `selectedOfferKey`, or
 *   `canScheduleAfterGift`). Non-discount statuses never discount prices or hide credits.
 */
export type CheckoutReferralOffer =
  | {
      kind: 'eligible';
      referrer?: ReferrerIdentity;
      policy?: ReferralPolicy;
      onRemove?: () => void;
    }
  | {
      kind: 'bound';
      referrer?: ReferrerIdentity;
      policy?: ReferralPolicy;
      retained?: ReferralCheckoutOffer['retained'];
      ignoredDifferentCode?: boolean;
      onRemove?: never;
    }
  | {
      kind: 'status';
      status: ReferralNonDiscountStatus;
      bound: true;
      referrer?: ReferrerIdentity;
      onRemove?: never;
    }
  | {
      kind: 'status';
      status: ReferralNonDiscountStatus;
      bound: false;
      referrer?: ReferrerIdentity;
      onRemove?: () => void;
    };

export interface CheckoutPricingInput {
  monthlyAmountCents: number;
  yearlyAmountCents: number;
  monthlyOfferKey?: string | null;
  yearlyOfferKey?: string | null;
  promo?: PromoCheckoutOffer | null;
}

export type CheckoutOfferNoticeModel =
  | {
      kind: 'promo';
      interval: BillingInterval;
      regularCents: number;
      /** Active campaign discount percent (0 when only a retained checkout applies). */
      discountPercent: number;
      policy?: PromoPolicy | null;
      retained?: PromoCheckoutOffer['retained'];
    }
  | {
      kind: 'referral';
      interval: BillingInterval;
      regularCents: number;
      offer: CheckoutReferralOffer;
    };

export interface ResolvedCheckoutOffer {
  regularCents: number;
  regularPerSeatMonthCents: number | null;
  discountedPerSeatMonthCents: number | null;
  discountPercent: number;
  notice: CheckoutOfferNoticeModel | null;
}

function isNonDiscountStatus(
  status: ReferralCheckoutOfferStatus | undefined
): status is ReferralNonDiscountStatus {
  switch (status) {
    case 'already_paid':
    case 'ineligible':
    case 'expired':
    case 'self':
    case 'invalid':
    case 'unavailable':
    case 'checkout_in_progress':
      return true;
    case 'eligible':
    case 'bound':
    case 'none':
    case undefined:
      return false;
  }
}

/**
 * Trust-boundary parser from wire `ReferralCheckoutOffer` (supporting both legacy
 * backends without `status`/`referrer` and current backends) to `CheckoutReferralOffer`.
 */
export function normalizeCheckoutReferralOffer(
  offer: ReferralCheckoutOffer | null | undefined,
  options: { hasReferralHint?: boolean; onRemove?: () => void } = {}
): CheckoutReferralOffer | null {
  if (!offer) return null;

  if (offer.discount) {
    if (offer.bound || offer.status === 'bound') {
      return {
        kind: 'bound',
        referrer: offer.referrer,
        policy: offer.policy,
        retained: offer.retained,
        ignoredDifferentCode: offer.ignoredDifferentCode,
      };
    }
    return {
      kind: 'eligible',
      referrer: offer.referrer,
      policy: offer.policy,
      onRemove: options.onRemove,
    };
  }

  if (!isNonDiscountStatus(offer.status)) return null;
  if (
    offer.status === 'unavailable' &&
    !options.hasReferralHint &&
    !offer.bound &&
    !offer.referrer
  ) {
    return null;
  }

  if (offer.bound) {
    return {
      kind: 'status',
      status: offer.status,
      bound: true,
      referrer: offer.referrer,
    };
  }
  return {
    kind: 'status',
    status: offer.status,
    bound: false,
    referrer: offer.referrer,
    onRemove: options.onRemove,
  };
}

/**
 * Single source of truth for checkout pricing and promo-vs-referral notice selection,
 * shared by both workspace upgrade (`BillingSettingsView`) and paid workspace creation
 * (`CreateWorkspacePage`).
 */
export function resolveCheckoutOffer({
  interval,
  pricing,
  referralOffer = null,
  blocksReferralDiscount = false,
  blocksReferralNotice = false,
}: {
  interval: BillingInterval;
  pricing: CheckoutPricingInput | null;
  referralOffer?: CheckoutReferralOffer | null;
  blocksReferralDiscount?: boolean;
  blocksReferralNotice?: boolean;
}): ResolvedCheckoutOffer {
  if (!pricing) {
    return {
      regularCents: 0,
      regularPerSeatMonthCents: null,
      discountedPerSeatMonthCents: null,
      discountPercent: 0,
      notice:
        referralOffer?.kind === 'status' && !blocksReferralNotice
          ? { kind: 'referral', interval, regularCents: 0, offer: referralOffer }
          : null,
    };
  }

  const regularCents = interval === 'year' ? pricing.yearlyAmountCents : pricing.monthlyAmountCents;
  const regularPerSeatMonthCents =
    interval === 'year' ? Math.round(pricing.yearlyAmountCents / 12) : pricing.monthlyAmountCents;
  const selectedOfferKey = interval === 'year' ? pricing.yearlyOfferKey : pricing.monthlyOfferKey;

  const promoOffer = pricing.promo ?? null;
  const promoPercent = !selectedOfferKey
    ? interval === 'year'
      ? (promoOffer?.yearlyDiscountPercent ?? 0)
      : (promoOffer?.monthlyDiscountPercent ?? 0)
    : 0;
  const retainedPromoPercent =
    !selectedOfferKey && promoOffer?.retained?.interval === interval
      ? promoOffer.retained.discountPercent
      : 0;
  const effectivePromoPercent = promoPercent > 0 ? promoPercent : retainedPromoPercent;

  const referralDiscountOffer =
    referralOffer && referralOffer.kind !== 'status' ? referralOffer : null;
  const referralDiscountEligible =
    referralDiscountOffer !== null && !selectedOfferKey && !blocksReferralDiscount;
  const referralPercent = referralDiscountEligible
    ? (referralDiscountOffer.policy?.discountPercent ?? 10)
    : 0;

  let discountPercent = 0;
  let notice: CheckoutOfferNoticeModel | null = null;

  if (
    effectivePromoPercent > 0 &&
    (blocksReferralDiscount || !referralDiscountEligible || effectivePromoPercent > referralPercent)
  ) {
    discountPercent = effectivePromoPercent;
    notice = {
      kind: 'promo',
      interval,
      regularCents,
      discountPercent: promoPercent,
      policy: promoOffer?.policy,
      retained: promoOffer?.retained,
    };
  } else if (referralDiscountEligible && referralDiscountOffer) {
    discountPercent = referralPercent;
    notice = {
      kind: 'referral',
      interval,
      regularCents,
      offer: referralDiscountOffer,
    };
  } else if (referralOffer?.kind === 'status' && !blocksReferralNotice) {
    notice = {
      kind: 'referral',
      interval,
      regularCents,
      offer: referralOffer,
    };
  }

  const discountedPerSeatMonthCents =
    discountPercent > 0
      ? interval === 'year'
        ? Math.round(Math.round((pricing.yearlyAmountCents * (100 - discountPercent)) / 100) / 12)
        : Math.round((pricing.monthlyAmountCents * (100 - discountPercent)) / 100)
      : null;

  return {
    regularCents,
    regularPerSeatMonthCents,
    discountedPerSeatMonthCents,
    discountPercent,
    notice,
  };
}
