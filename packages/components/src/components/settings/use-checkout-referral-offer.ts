import { useCallback, useMemo, useState } from 'react';
import { useCloudMutation, useCloudQuery } from '@lody/platform/react';
import { useReferralPolicyRefresh } from '@/hooks/use-referral-policy-refresh';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { attachStoredReferral, clearReferral, readReferral } from '@/lib/referral-attribution';
import { normalizeCheckoutReferralOffer, type CheckoutReferralOffer } from './checkout-offer';

/**
 * Consolidates checkout referral subscription, campaign/retained deadline
 * refresh, local+account dismissal, and pre-checkout lead attachment for both
 * workspace upgrade and paid workspace creation.
 *
 * Invariant: local referral storage is only a hint; `prepareCheckout` forwards
 * `referralCode` to Checkout solely when the server sets `sendCode: true`.
 */
export function useCheckoutReferralOffer({
  enabled,
  workspaceId,
}: {
  enabled: boolean;
  workspaceId?: string;
}): {
  offer: CheckoutReferralOffer | null;
  hasHint: boolean;
  prepareCheckout: (shouldAttach?: boolean) => Promise<string | undefined>;
} {
  const [referralCode, setReferralCode] = useState(() => readReferral());
  const [policyRefreshKey, refreshPolicy] = useState(0);

  const rawOffer = useCloudQuery(
    cloudOperations.referrals.getCheckoutOffer,
    enabled
      ? {
          ...(workspaceId ? { workspaceId } : {}),
          policyRefreshKey,
          ...(referralCode ? { code: referralCode } : {}),
        }
      : 'skip'
  );

  useReferralPolicyRefresh(
    Math.min(
      rawOffer?.policy?.nextChangeAt ?? Infinity,
      rawOffer?.retained?.expiresAt ?? Infinity
    ),
    refreshPolicy
  );

  const dismissLead = useCloudMutation(cloudOperations.referrals.dismissLead);
  const attachLead = useCloudMutation(cloudOperations.referrals.attachLead);

  const onRemove = useCallback(() => {
    clearReferral();
    // Also decline the link remembered on the account.
    void dismissLead({}).catch(() => {});
    setReferralCode(undefined);
  }, [dismissLead]);

  const offer = useMemo(
    () =>
      normalizeCheckoutReferralOffer(rawOffer, {
        hasReferralHint: Boolean(referralCode),
        onRemove,
      }),
    [onRemove, rawOffer, referralCode]
  );

  const prepareCheckout = useCallback(
    async (shouldAttach = enabled): Promise<string | undefined> => {
      if (shouldAttach) await attachStoredReferral(attachLead);
      return referralCode && rawOffer?.sendCode ? referralCode : undefined;
    },
    [attachLead, enabled, rawOffer?.sendCode, referralCode]
  );

  return { offer, hasHint: Boolean(referralCode), prepareCheckout };
}
