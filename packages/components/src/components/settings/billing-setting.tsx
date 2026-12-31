import { BillingIntervalDialog, type IntervalResult } from './billing-interval-dialog';
import { useReferralPolicyRefresh } from '@/hooks/use-referral-policy-refresh';
import { REFERRAL_ERROR_KEYS } from '@/lib/referral-attribution';
import { ReferralSettings } from './referral-settings';
import { useCheckoutReferralOffer } from './use-checkout-referral-offer';
import type { BillingInvoiceDetail } from '@lody/cloud-api';
import { BillingInvoiceDetails } from './billing-invoice-details';
import { useEffect, useMemo, useRef, useState } from 'react';
import { usePostHog } from '@/lib/posthog-context';
import { capturePostHogEvent } from '@/lib/posthog-analytics';
import { consumeBillingEntrySource } from '@/lib/billing-funnel-analytics';
import { useCloudAction } from '@lody/platform/react';
import { getBillingErrorCode } from './billing-errors';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { currentWorkspaceIdAtom, currentWorkspaceSlugAtom } from '@/atoms';
import { sessionMetaCountAtom } from '@/atoms/doc-meta';
import { useAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useCloudQuery, useCloudQueryState } from '@lody/platform/react';
import { Button } from '@lody/ui/button';
import { isElectronRenderer } from '@/lib/electron';
import { useAppCapability } from '@/lib/app-platform';
import { openExternalUrl } from '@/lib/native-browser';
import { AlertDialog } from '@/ui/dialog';
import { useVisibleSettingsTabs } from './settings-tabs';
import { useOpenSettings } from '@/hooks/use-open-settings';
// Relative: the consuming apps only alias a curated set of `@/` prefixes
// (ui, components, lib, hooks, atoms), and `providers` is not one of them.
import { useAuthClient } from '../../providers/convex-provider';
import {
  OPTIMISTIC_BILLING_OVERVIEW,
  areBillingOverviewsEqual,
  clearBillingOverviewCache,
  readBillingOverviewCache,
  reconcileBillingOverview,
  writeBillingOverviewCache,
} from './billing-overview-cache';
import {
  clearBillingCheckoutReturn,
  isBillingActivationSettled,
  markBillingCheckoutReturn,
  readBillingCheckoutReturn,
} from './billing-checkout-return';
import {
  BillingSettingsView,
  formatDate,
  formatInvoiceAmount,
  formatUsd,
  type BillingOverviewData,
  type BillingInterval,
  type BillingInvoice,
  type BillingPendingAction,
  type BillingUpcomingInvoice,
} from './billing-setting-pure';

function captureBillingEvent(...args: Parameters<typeof capturePostHogEvent>) {
  try {
    capturePostHogEvent(...args);
  } catch {
    // Analytics must not interrupt checkout navigation or return reconciliation.
  }
}

const BILLING_ERROR_TOAST_KEYS: Record<string, string> = {
  ...REFERRAL_ERROR_KEYS,
  workspace_already_paid: 'billing.alreadyPaidError',
  checkout_processing: 'billing.checkoutProcessingError',
  checkout_already_completed: 'billing.checkoutProcessingError',
  checkout_superseded: 'billing.checkoutSupersededError',
  // A live gift redemption blocks starting a checkout (and vice versa).
  redemption_in_progress: 'billing.redeemInProgress',
};

/** How long a just-finished checkout may keep polling Stripe for confirmation. */
const CHECKOUT_CONFIRMATION_WINDOW_MS = 2 * 60 * 1000;
const CHECKOUT_CONFIRMATION_INTERVAL_MS = 3_000;

export function BillingSettingsComponent() {
  // Registry-level gating already hides the billing tab without the 'billing'
  // capability (open-source local build); this is a safety net for deep links.
  const billingAvailable = useAppCapability('billing');
  if (!billingAvailable) {
    return null;
  }
  return <BillingSettingsScope />;
}

// Dialogs and async continuations belong to one account/workspace, never the next one.
function BillingSettingsScope() {
  const { authSessionId } = useAuthenticatedConvex();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  return <CloudBillingSettings key={`${authSessionId ?? ''}:${workspaceId ?? ''}`} />;
}

function CloudBillingSettings() {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const { openSettings } = useOpenSettings();
  const visibleSettingsTabs = useVisibleSettingsTabs();
  const postHog = usePostHog();
  const { authSessionId } = useAuthenticatedConvex();
  const workspaceId = useAtomValue(currentWorkspaceIdAtom);
  const workspaceSlug = useAtomValue(currentWorkspaceSlugAtom);
  const localSessionCount = useAtomValue(sessionMetaCountAtom);
  const [promoRefreshKey, refreshPromoPolicy] = useState(0);
  const {
    data: fetchedOverview,
    error: overviewError,
    retry: retryOverview,
  } = useCloudQueryState(
    cloudOperations.billing.getBillingOverview,
    workspaceId
      ? { workspaceId, ...(promoRefreshKey > 0 ? { policyRefreshKey: promoRefreshKey } : {}) }
      : 'skip'
  );
  const overviewScope = workspaceId && authSessionId ? `${authSessionId}:${workspaceId}` : null;
  // Count visits, not reactive overview refreshes or StrictMode effect replay.
  const viewedScope = useRef<string | null>(null);

  const trackBilling = (event: string, properties?: Record<string, unknown>) => {
    captureBillingEvent(postHog, event, { workspace_id: workspaceId, ...properties });
  };

  const persistedOverview = useMemo(
    () => (workspaceId ? readBillingOverviewCache(workspaceId, authSessionId) : null),
    [authSessionId, workspaceId]
  );
  const cachedOverview = workspaceId ? (persistedOverview ?? OPTIMISTIC_BILLING_OVERVIEW) : null;
  const [resolvedOverview, setResolvedOverview] = useState<{
    scope: string;
    value: BillingOverviewData | null;
  } | null>(null);
  const overviewResolved = overviewScope !== null && resolvedOverview?.scope === overviewScope;
  const overview = overviewResolved ? resolvedOverview.value : cachedOverview;
  const referral = useCheckoutReferralOffer({
    enabled: Boolean(
      workspaceId &&
      overview?.referralRewardsSupported &&
      overview.canManageBilling &&
      overview.effectivePlanTier === 'free'
    ),
    workspaceId: workspaceId ?? undefined,
  });
  // The optimistic fallback reports no permission; only a server-confirmed
  // overview (live or persisted from an earlier confirmed one) may be shown as
  // "you cannot manage billing".
  const canManageBillingKnown = overviewResolved || persistedOverview !== null;
  useEffect(() => {
    if (
      !overviewScope ||
      !postHog ||
      !canManageBillingKnown ||
      !overview ||
      viewedScope.current === overviewScope
    ) {
      return;
    }
    viewedScope.current = overviewScope;
    captureBillingEvent(postHog, 'billing/page_viewed', {
      workspace_id: workspaceId,
      can_manage_billing: overview.canManageBilling,
      current_tier: overview.effectivePlanTier,
      entry_source: consumeBillingEntrySource(referral.hasHint),
    });
  }, [canManageBillingKnown, overview, overviewScope, postHog, referral.hasHint, workspaceId]);

  useEffect(() => {
    if (!workspaceId || !authSessionId || !overviewScope || fetchedOverview === undefined) return;

    const storedOverview = readBillingOverviewCache(workspaceId, authSessionId);
    if (fetchedOverview === null) {
      if (storedOverview) clearBillingOverviewCache(workspaceId);
    } else if (!areBillingOverviewsEqual(storedOverview, fetchedOverview)) {
      writeBillingOverviewCache(workspaceId, authSessionId, fetchedOverview);
    }

    setResolvedOverview((previous) => {
      const current = previous?.scope === overviewScope ? previous.value : cachedOverview;
      const next = reconcileBillingOverview(current, fetchedOverview);
      return next === current ? previous : { scope: overviewScope, value: next };
    });
  }, [authSessionId, cachedOverview, fetchedOverview, overviewScope, workspaceId]);
  // Who a member without billing permission has to ask. The active
  // organization already carries its member list, so this costs no extra read.
  const authClient = useAuthClient();
  const { data: activeOrganization } = authClient.useActiveOrganization();
  const workspaceOwnerName = useMemo(() => {
    if (!workspaceId || activeOrganization?.id !== workspaceId) return null;
    const owner = activeOrganization.members?.find((member) => member.role === 'owner');
    return owner?.user?.name?.trim() || owner?.user?.email?.trim() || null;
  }, [activeOrganization, workspaceId]);
  const createBillingPortalSession = useCloudAction(
    cloudOperations.billing.createBillingPortalSession
  );
  const portalInFlight = useRef(false);
  const createCheckoutSession = useCloudAction(cloudOperations.billing.createCheckoutSession);
  const reconcileWorkspaceCheckout = useCloudAction(
    cloudOperations.billing.reconcileWorkspaceCheckout
  );
  // `useCloudAction` can hand back a new function identity every render; the
  // confirmation loop must survive those renders instead of restarting.
  const reconcileWorkspaceCheckoutRef = useRef(reconcileWorkspaceCheckout);
  reconcileWorkspaceCheckoutRef.current = reconcileWorkspaceCheckout;
  const redeemCode = useCloudAction(cloudOperations.billing.redeemStripePromotionCode);
  const listBillingInvoices = useCloudAction(cloudOperations.billing.listBillingInvoices);
  const setSubscriptionCancelAtPeriodEnd = useCloudAction(
    cloudOperations.billing.setSubscriptionCancelAtPeriodEnd
  );
  const setSubscriptionInterval = useCloudAction(cloudOperations.billing.setSubscriptionInterval);
  const getPaymentStatus = useCloudAction(cloudOperations.billing.getSubscriptionPaymentStatus);
  const getOutstandingInvoice = useCloudAction(cloudOperations.billing.getBillingInvoice);
  const cancelBillingInvoice = useCloudAction(cloudOperations.billing.cancelBillingInvoice);
  const cancelOpenCheckoutSession = useCloudAction(
    cloudOperations.billing.cancelOpenCheckoutSession
  );
  const getPaymentStatusRef = useRef(getPaymentStatus);
  getPaymentStatusRef.current = getPaymentStatus;
  const previewSubscriptionIntervalChange = useCloudAction(
    cloudOperations.billing.previewSubscriptionIntervalChange
  );

  const [pendingAction, setPendingAction] = useState<BillingPendingAction>(null);
  const [cancelCheckoutPending, setCancelCheckoutPending] = useState(false);
  const [cancelPendingSwitchPending, setCancelPendingSwitchPending] = useState(false);
  const [pendingExchange, setExchange] = useState<{
    scope: string;
    text: string;
    confirm: () => void;
  } | null>(null);
  // Never show another workspace's confirmation, even if the response arrives after navigation.
  const exchange =
    pendingExchange?.scope === overviewScope &&
    overview?.canManageBilling &&
    overview.monthlyDiscount
      ? pendingExchange
      : null;
  useEffect(() => setExchange(null), [overviewScope]);
  const [redeemPending, setRedeemPending] = useState(false);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [cancelPending, setCancelPending] = useState(false);
  const [switchIntervalDialogOpen, setSwitchIntervalDialogOpen] = useState(false);
  const switchIntervalDialogOpenRef = useRef(switchIntervalDialogOpen);
  switchIntervalDialogOpenRef.current = switchIntervalDialogOpen;
  const [switchIntervalPending, setSwitchIntervalPending] = useState(false);
  const [targetInterval, setTargetInterval] = useState<BillingInterval>('month');
  const intervalPreviewAction = useRef(previewSubscriptionIntervalChange);
  intervalPreviewAction.current = previewSubscriptionIntervalChange;
  const [intervalResult, setIntervalResult] = useState<IntervalResult | null>(null);
  const [intervalError, setIntervalError] = useState<string | null>(null);
  const [intervalReloadKey, setIntervalReloadKey] = useState(0);
  // undefined = previewing, null = preview failed, object = ready.
  const [intervalPreview, setIntervalPreview] = useState<
    Awaited<ReturnType<typeof previewSubscriptionIntervalChange>> | undefined
  >(undefined);
  const [interval, setInterval] = useState<BillingInterval>('year');
  const [invoices, setInvoices] = useState<BillingInvoice[] | undefined>(undefined);
  const [upcomingInvoice, setUpcomingInvoice] = useState<BillingUpcomingInvoice | null>(null);
  const [invoicesError, setInvoicesError] = useState(false);
  const [invoicesReloadKey, setInvoicesReloadKey] = useState(0);
  const [selectedInvoice, setSelectedInvoice] = useState<{
    scope: string;
    invoice: BillingInvoice;
  } | null>(null);
  const [checkoutSuccessReturn, setCheckoutSuccessReturn] = useState(false);
  // Anchor the confirmation window to when the return was first seen, so a
  // reload inside an already-slow confirmation does not restart the wait.
  const checkoutReturnStartedAtRef = useRef<number | null>(null);
  // Persisted/preloaded data can describe the state before Checkout. Only the
  // live query may prove that the returned payment or gift setup has landed.
  const activationSettled = isBillingActivationSettled(fetchedOverview);
  // Desktop: checkout/portal opened in the system browser; poll until Stripe
  // confirms so the app updates even if the user never clicks "back to Lody".
  const [externalCheckoutPending, setExternalCheckoutPending] = useState(false);
  const [externalCheckoutKind, setExternalCheckoutKind] = useState<'subscription' | 'gift_setup'>(
    'subscription'
  );

  // A pending checkout already picked an interval (e.g. paid-workspace
  // creation): present that plan directly. Keyed on the value so it syncs
  // once per change and the user can still toggle afterwards.
  const checkoutInterval =
    overview?.checkoutPending || overview?.subscriptionSetupPending
      ? (overview.checkoutInterval ?? null)
      : null;
  useEffect(() => {
    if (checkoutInterval) setInterval(checkoutInterval);
    else if (overview?.monthlyDiscount) setInterval('month');
  }, [checkoutInterval, overview?.monthlyDiscount?.startsAt]);

  // Load Stripe invoice history once the workspace has a billing account and the
  // viewer can manage billing (the query itself also enforces admin access).
  const canLoadInvoices =
    !!workspaceId && !!overview && overview.canManageBilling && !!overview.billingAccountId;
  useEffect(() => {
    if (!canLoadInvoices || !workspaceId) return undefined;
    let cancelled = false;
    setInvoices(undefined);
    setInvoicesError(false);
    listBillingInvoices({ workspaceId })
      .then((result) => {
        if (cancelled) return;
        setInvoices(result.invoices);
        setUpcomingInvoice(result.upcoming);
      })
      .catch((error) => {
        console.error('Failed to load billing invoices:', error);
        if (!cancelled) setInvoicesError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [canLoadInvoices, workspaceId, listBillingInvoices, invoicesReloadKey]);

  // Stripe sends the user back to this route with ?checkout=success|canceled
  // (+ session_id on success). Capture the success return, then strip the
  // params so a refresh doesn't re-trigger the flow. The marker can also arrive
  // without the query (desktop deep-link hand-off, reload after the first
  // parse), so a per-tab intent is what actually drives the confirmation below.
  useEffect(() => {
    if (!workspaceId || typeof window === 'undefined') return;
    const clearReturn = () => {
      clearBillingCheckoutReturn(workspaceId);
      checkoutReturnStartedAtRef.current = null;
      setCheckoutSuccessReturn(false);
    };
    const url = new URL(window.location.href);
    const checkout = url.searchParams.get('checkout');
    if (checkout === 'success' || checkout === 'canceled') {
      captureBillingEvent(postHog, 'billing/checkout_returned', {
        workspace_id: workspaceId,
        return_status: checkout,
      });
    }
    if (checkout === 'success') {
      const now = Date.now();
      markBillingCheckoutReturn(workspaceId, now);
      checkoutReturnStartedAtRef.current = now;
      setCheckoutSuccessReturn(true);
    } else if (checkout === 'canceled') {
      clearReturn();
    } else if (checkout === null) {
      // No marker: this is a reload, remount, or desktop hand-off after the
      // first parse, so the per-tab intent is the remaining signal.
      const pendingSince = readBillingCheckoutReturn(workspaceId);
      if (pendingSince !== null) {
        checkoutReturnStartedAtRef.current = pendingSince;
        setCheckoutSuccessReturn(true);
      }
    } else {
      // Unknown marker value: never trust a stale intent.
      clearReturn();
    }
    if (checkout !== null) {
      url.searchParams.delete('checkout');
      url.searchParams.delete('session_id');
      window.history.replaceState(window.history.state, '', url);
    }
  }, [workspaceId, postHog]);

  // An ordinary pending checkout gets one background check and keeps its payment
  // entry available. Only a successful return retries transient misses while
  // waiting for the webhook/reconcile write to reach the live overview.
  const shouldReconcile =
    checkoutSuccessReturn ||
    overview?.checkoutPending === true ||
    overview?.subscriptionSetupPending === true;
  useEffect(() => {
    if (!workspaceId || !shouldReconcile || activationSettled) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline =
      (checkoutReturnStartedAtRef.current ?? Date.now()) + CHECKOUT_CONFIRMATION_WINDOW_MS;
    const finish = () => {
      clearBillingCheckoutReturn(workspaceId);
      checkoutReturnStartedAtRef.current = null;
      setCheckoutSuccessReturn(false);
    };
    const tick = async () => {
      try {
        const result = await reconcileWorkspaceCheckoutRef.current({ workspaceId });
        if (cancelled) return;
        if (result.status === 'expired') {
          finish();
          return;
        }
        if (result.status === 'paid') {
          // Keep the return marker and activation banner until the live overview
          // lands, including across a reload between the write and query update.
          if (!checkoutSuccessReturn) {
            const startedAt = Date.now();
            markBillingCheckoutReturn(workspaceId, startedAt);
            checkoutReturnStartedAtRef.current = startedAt;
            setCheckoutSuccessReturn(true);
          }
          return;
        }
      } catch (error) {
        console.error('Failed to reconcile Stripe checkout:', error);
      }
      if (cancelled || !checkoutSuccessReturn) return;
      if (Date.now() >= deadline) {
        finish();
        return;
      }
      timer = setTimeout(() => void tick(), CHECKOUT_CONFIRMATION_INTERVAL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [workspaceId, shouldReconcile, checkoutSuccessReturn, activationSettled]);

  // bfcache: navigating to Stripe and back can restore this page from the
  // back/forward cache with the pending spinner still set. Reset it.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setPendingAction(null);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  // Desktop external checkout: the payment happens in the system browser, so
  // poll the Stripe-backed reconcile until it settles. The deep-link return
  // only focuses the app; this loop is what actually flips the plan (and it
  // works even when the webhook is delayed or the user closes the browser).
  useEffect(() => {
    if (!externalCheckoutPending || !workspaceId) return undefined;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const startedAt = Date.now();
    const tick = async () => {
      if (cancelled) return;
      try {
        const result = await reconcileWorkspaceCheckout({ workspaceId });
        if (cancelled) return;
        if (result.status === 'paid' || result.status === 'expired') {
          setExternalCheckoutPending(false);
          return;
        }
      } catch (error) {
        console.warn('External checkout reconcile poll failed:', error);
      }
      // Stripe checkout sessions live up to 24h, but nobody stares at this
      // banner that long; the cron/webhook take over after we stop.
      if (Date.now() - startedAt > 15 * 60 * 1000) {
        setExternalCheckoutPending(false);
        return;
      }
      timer = setTimeout(() => void tick(), 5000);
    };
    timer = setTimeout(() => void tick(), 5000);
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [externalCheckoutPending, workspaceId, reconcileWorkspaceCheckout]);

  // Stop waiting the moment the reactive overview proves the operation
  // completed. A gift member is already Plus before setup starts, so plan tier
  // alone cannot distinguish a stale pre-Checkout overview from completion.
  useEffect(() => {
    const completed =
      externalCheckoutKind === 'gift_setup'
        ? overview?.autoRenewAfterGift === true && overview.checkoutPending === false
        : overview != null && overview.effectivePlanTier !== 'free';
    if (externalCheckoutPending && completed) {
      setExternalCheckoutPending(false);
    }
    // Drop the per-tab return intent once the entitlement lands, so a later
    // remount does not reconcile an already-consumed checkout session.
    if (checkoutSuccessReturn && activationSettled) {
      checkoutReturnStartedAtRef.current = null;
      setCheckoutSuccessReturn(false);
      if (workspaceId) clearBillingCheckoutReturn(workspaceId);
    }
  }, [
    activationSettled,
    checkoutSuccessReturn,
    externalCheckoutKind,
    externalCheckoutPending,
    overview,
    workspaceId,
  ]);

  const returnUrl = (() => {
    if (typeof window === 'undefined') return undefined;
    if (!workspaceSlug) return window.location.href;
    return `${window.location.origin}/${workspaceSlug}/settings/billing`;
  })();

  // In the desktop app, payment must happen in the system browser: the user's
  // password manager and wallet live there, and the embedded window has no
  // browser chrome to judge the Stripe page by. The browser lands on
  // /desktop/checkout-return, which deep-links back to the app.
  const isDesktop = isElectronRenderer();

  const openCheckoutUrl = async (url: string): Promise<'external' | 'in-app'> => {
    if (isDesktop && (await openExternalUrl(url))) {
      return 'external';
    }
    window.location.assign(url);
    return 'in-app';
  };

  const openBillingPortal = async (flow: 'payment_method_update' | 'billing_details') => {
    if (!workspaceId || !overview?.canManageBilling || portalInFlight.current) return;
    if (flow === 'billing_details' && !overview.billingDetailsPortalSupported) return;
    portalInFlight.current = true;
    setPendingAction(flow === 'billing_details' ? 'billing_details' : 'portal');
    try {
      const result = await createBillingPortalSession({
        workspaceId,
        ...(flow === 'billing_details' ? { flow: 'billing_details' as const } : {}),
        ...(isDesktop ? { returnTarget: 'desktop' as const } : { returnUrl }),
      });
      trackBilling('billing/portal_opened', { flow });
      await openCheckoutUrl(result.url);
    } catch (error) {
      const code = getBillingErrorCode(error);
      trackBilling('billing/portal_failed', { reason_code: 'portal_open_failed', flow });
      const fallbackErrorKey =
        flow === 'billing_details' ? 'billing.billingDetailsError' : 'billing.paymentMethodError';
      toast.error(t((code && BILLING_ERROR_TOAST_KEYS[code]) || fallbackErrorKey));
    } finally {
      portalInFlight.current = false;
      setPendingAction(null);
    }
  };

  const handlePaymentMethod = () => openBillingPortal('payment_method_update');
  const handleBillingDetails = () => openBillingPortal('billing_details');

  useReferralPolicyRefresh(
    Math.min(
      overview?.pricing.promo?.nextChangeAt ?? Infinity,
      overview?.pricing.promo?.policy?.nextChangeAt ?? Infinity,
      overview?.pricing.promo?.retained?.expiresAt ?? Infinity
    ),
    refreshPromoPolicy
  );

  // Credit pays toward the first subscription; members never see the Checkout.
  const referralWallet = useCloudQuery(
    cloudOperations.referrals.getOverview,
    workspaceId &&
      overview?.referralRewardsSupported &&
      overview.canManageBilling &&
      overview.effectivePlanTier === 'free'
      ? { workspaceId }
      : 'skip'
  );

  const handleUpgrade = async (exchangeCampaign?: string) => {
    if (!workspaceId) return;
    setPendingAction('checkout');
    trackBilling('billing/checkout_started', { billing_interval: interval, source: 'upgrade' });
    try {
      const checkoutReferralCode = await referral.prepareCheckout(
        Boolean(overview?.referralRewardsSupported)
      );
      const result = await createCheckoutSession({
        ...(exchangeCampaign ? { exchangeCampaign } : {}),
        workspaceId,
        interval,
        ...(checkoutReferralCode ? { referralCode: checkoutReferralCode } : {}),
        ...(isDesktop
          ? { returnTarget: 'desktop' as const }
          : returnUrl
            ? { successUrl: returnUrl, cancelUrl: returnUrl }
            : {}),
      });
      trackBilling('billing/checkout_redirected', {
        billing_interval: interval,
        source: 'upgrade',
        checkout_kind: result.checkoutKind ?? 'subscription',
      });
      if ((await openCheckoutUrl(result.url)) === 'external') {
        setPendingAction(null);
        // The server decides whether Checkout charges now or only stores a
        // payment method. Using its response avoids stale overview state
        // making desktop polling reconcile the wrong lifecycle.
        setExternalCheckoutKind(
          result.checkoutKind ??
            (overview?.entitlementSource === 'stripe_gift' && !overview.autoRenewAfterGift
              ? 'gift_setup'
              : 'subscription')
        );
        setExternalCheckoutPending(true);
      }
    } catch (error) {
      console.error('Failed to start Stripe checkout:', error);
      const code = getBillingErrorCode(error);
      trackBilling('billing/checkout_failed', {
        billing_interval: interval,
        source: 'upgrade',
        reason_code:
          code && Object.hasOwn(BILLING_ERROR_TOAST_KEYS, code) ? code : 'checkout_open_failed',
      });
      const toastKey = (code && BILLING_ERROR_TOAST_KEYS[code]) || 'billing.checkoutError';
      toast.error(t(toastKey));
      setPendingAction(null);
    }
  };

  // Switch monthly <-> yearly. Server-side this switches immediately with
  // proration: the new interval's period starts today, the unused portion of
  // the current period is credited, and the net is charged now. The confirm
  // dialog previews that breakdown before the user commits.

  // Load the proration preview whenever the dialog opens.
  useEffect(() => {
    if (!switchIntervalDialogOpen || !workspaceId || intervalResult) return undefined;
    let cancelled = false;
    setIntervalPreview(undefined);
    setIntervalError(null);
    intervalPreviewAction
      .current({ workspaceId, interval: targetInterval })
      .then((result) => {
        if (!cancelled) {
          setIntervalPreview(result);
          if (result?.continuation) setTargetInterval(result.interval);
        }
      })
      .catch(async (error) => {
        if (getBillingErrorCode(error) === 'interval_already_current') {
          try {
            const status = await getPaymentStatusRef.current({ workspaceId });
            if (!cancelled) {
              setIntervalResult(status);
              setIntervalError(null);
            }
          } catch {
            if (!cancelled) {
              setIntervalPreview(null);
              setIntervalError('payment_status_unavailable');
            }
          }
          return;
        }
        console.error('Failed to preview interval switch:', error);
        if (!cancelled) {
          setIntervalPreview(null);
          setIntervalError(getBillingErrorCode(error));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [switchIntervalDialogOpen, workspaceId, targetInterval, intervalReloadKey, intervalResult]);

  // The invoice history + next-charge preview come from an action (not a
  // reactive query), so subscription changes must trigger a reload explicitly.
  const reloadInvoices = () => setInvoicesReloadKey((key) => key + 1);

  const handleSwitchInterval = async () => {
    if (!workspaceId || !intervalPreview) return;
    setSwitchIntervalPending(true);
    setIntervalError(null);
    try {
      const result = await setSubscriptionInterval({
        workspaceId,
        interval: targetInterval,
        quoteId: intervalPreview.quoteId,
        supportsPendingUpdate: true,
      });
      setIntervalResult(result);
      trackBilling('billing/interval_change_result', {
        billing_interval: targetInterval,
        outcome: result.pending ? 'pending_payment' : 'success',
      });
      if (!result.pending) {
        toast.success(t('billing.switchIntervalSuccess'));
      }
      reloadInvoices();
    } catch (error) {
      console.error('Failed to switch billing interval:', error);
      trackBilling('billing/interval_change_result', {
        outcome: 'failed',
        billing_interval: targetInterval,
        reason_code: 'interval_change_failed',
      });
      setIntervalError(getBillingErrorCode(error) ?? 'unknown');
      if (!switchIntervalDialogOpenRef.current) toast.error(t('billing.switchIntervalError'));
      reloadInvoices();
    } finally {
      setSwitchIntervalPending(false);
    }
  };

  const refreshPaymentStatus = async () => {
    if (!workspaceId || switchIntervalPending) return;
    setSwitchIntervalPending(true);
    setIntervalError(null);
    try {
      setIntervalResult(await getPaymentStatus({ workspaceId }));
      reloadInvoices();
    } catch {
      setIntervalError('payment_status_unavailable');
    } finally {
      setSwitchIntervalPending(false);
    }
  };

  const viewOutstandingInvoice = async () => {
    if (!workspaceId || !overviewScope || switchIntervalPending) return;
    setSwitchIntervalPending(true);
    setIntervalError(null);
    try {
      const status = await getPaymentStatus({ workspaceId });
      setIntervalResult(status);
      const outstanding = status.payment?.outstandingInvoices ?? [];
      const targetInvoiceId = status.pending ? status.pendingInvoiceId : outstanding[0]?.id;
      if (targetInvoiceId) {
        const detail = await getOutstandingInvoice({ workspaceId, invoiceId: targetInvoiceId });
        setSelectedInvoice({ scope: overviewScope, invoice: detail.invoice });
        setSwitchIntervalDialogOpen(false);
      } else if (status.payment?.status === 'settled') {
        setIntervalResult(status);
      } else {
        setIntervalError('payment_status_unavailable');
      }
    } catch {
      setIntervalError('payment_status_unavailable');
    } finally {
      setSwitchIntervalPending(false);
    }
  };

  const handleCancelPendingSwitch = async (invoiceId: string) => {
    if (!workspaceId || cancelPendingSwitchPending) return;
    setCancelPendingSwitchPending(true);
    try {
      await cancelBillingInvoice({ workspaceId, invoiceId });
      toast.success(t('billing.pendingSwitchCanceled'));
      setSwitchIntervalDialogOpen(false);
      setIntervalResult(null);
      setIntervalError(null);
      reloadInvoices();
    } catch (error) {
      console.error('Failed to cancel pending interval switch:', error);
      toast.error(t('billing.invoiceCancelError'));
      reloadInvoices();
    } finally {
      setCancelPendingSwitchPending(false);
    }
  };

  const handleViewPendingSwitch = async (invoiceId: string) => {
    if (!workspaceId || !overviewScope) return;
    const existing = invoices?.find((inv) => inv.id === invoiceId);
    if (existing) {
      setSelectedInvoice({ scope: overviewScope, invoice: existing });
      return;
    }
    try {
      const detail = await getOutstandingInvoice({ workspaceId, invoiceId });
      setSelectedInvoice({ scope: overviewScope, invoice: detail.invoice });
    } catch {
      toast.error(t('billing.invoiceDetailsError'));
    }
  };

  const handleCancelCheckout = async () => {
    if (!workspaceId || cancelCheckoutPending) return;
    setCancelCheckoutPending(true);
    try {
      const result = await cancelOpenCheckoutSession({ workspaceId });
      setExternalCheckoutPending(false);
      if (result.status === 'already_completed') {
        toast.info(t('billing.checkoutProcessingError'));
      } else if (result.status === 'canceled') {
        toast.success(t('billing.checkoutCanceled'));
      }
      reloadInvoices();
    } catch (error) {
      console.error('Failed to cancel open checkout session:', error);
      toast.error(t('billing.checkoutCancelError'));
    } finally {
      setCancelCheckoutPending(false);
    }
  };

  // Schedule (cancel: true) or undo (cancel: false) a cancel-at-period-end.
  // The reactive overview query picks up the new state from the snapshot the
  // action writes, so no local overview patching is needed.
  const handleSetCancelAtPeriodEnd = async (cancel: boolean) => {
    if (!workspaceId) return;
    setCancelPending(true);
    try {
      await setSubscriptionCancelAtPeriodEnd({ workspaceId, cancel });
      toast.success(
        t(
          cancel && overview?.scheduleManaged
            ? 'billing.cancelGiftTimelineSuccess'
            : cancel
              ? 'billing.cancelSuccess'
              : 'billing.resumeSuccess'
        )
      );
      // Canceling clears the upcoming invoice; resuming restores it.
      reloadInvoices();
    } catch (error) {
      console.error('Failed to update subscription cancellation:', error);
      const code = getBillingErrorCode(error);
      toast.error(
        t(
          code === 'billing_pending_update_exists'
            ? 'billing.switchPendingExists'
            : 'billing.cancelError'
        )
      );
    } finally {
      setCancelPending(false);
    }
  };

  const compareCampaign = () => {
    const monthly = overview?.monthlyDiscount;
    const sale = monthly?.exchangeOffer;
    const pct = interval === 'month' ? sale?.monthly : sale?.yearly;
    if (!overviewScope || !overview || !sale || !monthly || !pct) return;
    const standard =
      interval === 'month' ? monthly.standardMonthly : overview.pricing.yearlyAmountCents;
    const campaign = [sale.id, interval, pct].join(':');
    setExchange({
      scope: overviewScope,
      text: t('billing.exchangeCampaign', {
        interval: t(interval === 'month' ? 'billing.monthly' : 'billing.yearly'),
        first: formatUsd(Math.round((standard * (100 - pct)) / 100)),
        regular: formatUsd(standard),
      }),
      confirm: () => void handleUpgrade(campaign),
    });
  };

  const handleRedeemCode = async (code: string, confirmExchange?: string): Promise<void> => {
    if (!workspaceId) return;
    setRedeemPending(true);
    let checkoutRequired = false;
    try {
      const result = await redeemCode({
        ...(confirmExchange ? { confirmExchange } : {}),
        code,
        workspaceId,
        ...(isDesktop
          ? { returnTarget: 'desktop' as const }
          : returnUrl
            ? { successUrl: returnUrl, cancelUrl: returnUrl }
            : {}),
      });
      if (result.status === 'confirm_exchange') {
        if (!overviewScope) return;
        setExchange({
          scope: overviewScope,
          text: result.durationMonths
            ? t('billing.exchangeGift', { months: result.durationMonths })
            : t('billing.exchangeRecurring', {
                interval: t(result.interval === 'month' ? 'billing.monthly' : 'billing.yearly'),
                price: formatUsd(result.amount),
              }),
          confirm: () => void handleRedeemCode(code, result.confirmation),
        });
        return;
      }
      trackBilling('billing/code_redemption_result', {
        redemption_status: result.status,
        outcome:
          result.status === 'monthly_redeemed' ||
          result.status === 'gift_redeemed' ||
          result.status === 'checkout_required'
            ? 'success'
            : 'failed',
      });
      if (result.status === 'monthly_redeemed') {
        toast.success(t('billing.monthly70'));
        setInterval('month');
        reloadInvoices();
      } else if (result.status === 'gift_redeemed') {
        toast.success(t('billing.redeemPlusSuccess', { date: formatDate(result.endsAt, locale) }));
        reloadInvoices();
      } else if (result.status === 'checkout_required') {
        checkoutRequired = true;
        trackBilling('billing/checkout_started', { source: 'promotion_code' });
        toast.success(t('billing.redeemFounderSuccess'));
        trackBilling('billing/checkout_redirected', { source: 'promotion_code' });
        if ((await openCheckoutUrl(result.url)) === 'external') {
          setExternalCheckoutPending(true);
        }
      } else if (result.status === 'rate_limited') {
        toast.error(t('billing.redeemRateLimited'));
      } else if (result.status === 'workspace_already_plus') {
        toast.info(t('billing.redeemWorkspaceAlreadyPlus'));
      } else if (result.status === 'subscription_not_eligible') {
        const notEligibleKeys = {
          yearly_early_bird: 'billing.redeemConflictYearlyEarlyBird',
          founder_offer: 'billing.redeemConflictFounder',
          monthly_discount_active: 'billing.redeemConflictMonthlyActive',
          gift_subscription: 'billing.redeemConflictGift',
          existing_discount: 'billing.redeemConflictExistingDiscount',
        } as const;
        toast.error(
          t(
            (result.reason && notEligibleKeys[result.reason]) ||
              'billing.redeemSubscriptionNotEligible'
          )
        );
      } else if (result.status === 'checkout_in_progress') {
        toast.error(t('billing.redeemCheckoutInProgress'));
      } else if (result.status === 'redemption_in_progress') {
        toast.error(t('billing.redeemInProgress'));
      } else {
        toast.error(t('billing.redeemInvalid'));
      }
    } catch (error) {
      if (checkoutRequired) {
        trackBilling('billing/checkout_failed', {
          source: 'promotion_code',
          reason_code: 'checkout_open_failed',
        });
      } else {
        trackBilling('billing/code_redemption_result', {
          outcome: 'failed',
          reason_code: 'redemption_failed',
        });
      }
      console.error('Failed to redeem billing code:', error);
      toast.error(t('billing.redeemInvalid'));
    } finally {
      setRedeemPending(false);
    }
  };

  // Checking an unpaid checkout does not imply that payment was received.
  const paymentProcessing = checkoutSuccessReturn && !activationSettled && overview != null;

  return (
    <>
      {overviewError && fetchedOverview === undefined && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            marginBottom: 12,
            padding: '8px 12px',
            borderRadius: 8,
            border: '1px solid var(--border, rgba(128, 128, 128, 0.25))',
          }}
        >
          <span>{t('common.tryAgain')}</span>
          <Button size="small" variant="ghost" onClick={retryOverview}>
            {t('common.retry', 'Retry')}
          </Button>
        </div>
      )}
      <BillingSettingsView
        overview={overview}
        sessionCount={localSessionCount}
        interval={interval}
        pendingAction={pendingAction}
        redeemPending={redeemPending}
        cancelPending={cancelPending}
        invoices={invoices}
        upcomingInvoice={upcomingInvoice}
        invoicesError={invoicesError}
        canManageBillingKnown={canManageBillingKnown}
        workspaceOwnerName={workspaceOwnerName}
        paymentProcessing={paymentProcessing}
        externalCheckoutPending={externalCheckoutPending}
        onIntervalChange={setInterval}
        onPaymentMethod={() => void handlePaymentMethod()}
        onOpenPeopleSettings={
          visibleSettingsTabs.some((tab) => tab.id === 'people')
            ? () => openSettings('people')
            : undefined
        }
        onOpenUsageSettings={
          visibleSettingsTabs.some((tab) => tab.id === 'ai-usage')
            ? () => openSettings('ai-usage')
            : undefined
        }
        onBillingDetails={() => void handleBillingDetails()}
        onUpgrade={() => void handleUpgrade()}
        onExchangeCampaign={compareCampaign}
        onSwitchInterval={() => {
          setTargetInterval(overview?.billingInterval === 'month' ? 'year' : 'month');
          setIntervalResult(null);
          setIntervalError(null);
          setSwitchIntervalDialogOpen(true);
        }}
        switchIntervalPending={switchIntervalPending}
        onCancelSubscription={() => setCancelDialogOpen(true)}
        onResumeSubscription={() => void handleSetCancelAtPeriodEnd(false)}
        onRedeemCode={(code) => void handleRedeemCode(code)}
        onRetryInvoices={() => setInvoicesReloadKey((key) => key + 1)}
        onViewInvoice={(invoice) => {
          if (overviewScope) setSelectedInvoice({ scope: overviewScope, invoice });
        }}
        onCancelExternalCheckout={() => setExternalCheckoutPending(false)}
        cancelCheckoutPending={cancelCheckoutPending}
        onCancelCheckout={() => void handleCancelCheckout()}
        cancelPendingSwitchPending={cancelPendingSwitchPending}
        onCancelPendingSwitch={(invoiceId) => void handleCancelPendingSwitch(invoiceId)}
        onViewPendingSwitch={(invoiceId) => void handleViewPendingSwitch(invoiceId)}
        referralOffer={referral.offer}
        referralCreditCents={referralWallet?.available ?? 0}
        referral={
          workspaceId && overview?.referralRewardsSupported ? (
            <ReferralSettings
              key={overviewScope ?? workspaceId}
              workspaceId={workspaceId}
              canManage={overview.canManageBilling}
            />
          ) : null
        }
      />
      {selectedInvoice &&
      selectedInvoice.scope === overviewScope &&
      workspaceId &&
      canLoadInvoices ? (
        <ManagedBillingInvoiceDetails
          key={`${overviewScope}:${selectedInvoice.invoice.id}`}
          workspaceId={workspaceId}
          invoice={selectedInvoice.invoice}
          onClose={() => setSelectedInvoice(null)}
          onCanceled={reloadInvoices}
        />
      ) : null}
      <BillingIntervalDialog
        open={switchIntervalDialogOpen}
        onOpenChange={setSwitchIntervalDialogOpen}
        interval={targetInterval}
        preview={intervalPreview}
        pending={switchIntervalPending || cancelPendingSwitchPending}
        result={intervalResult}
        errorCode={intervalError}
        onConfirm={() => void handleSwitchInterval()}
        onRetry={() => {
          if (intervalResult) void refreshPaymentStatus();
          else setIntervalReloadKey((key) => key + 1);
        }}
        onPaymentMethod={() => void handlePaymentMethod()}
        onViewInvoices={() => void viewOutstandingInvoice()}
        onCancelSwitch={
          intervalResult?.pendingInvoiceId
            ? () => void handleCancelPendingSwitch(intervalResult.pendingInvoiceId!)
            : undefined
        }
      />
      <AlertDialog.Root
        open={exchange !== null}
        onOpenChange={(open) => {
          if (!open) setExchange(null);
        }}
      >
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>
              {t('billing.exchangeTitle', {
                workspace:
                  activeOrganization?.id === workspaceId ? activeOrganization?.name : workspaceSlug,
              })}
            </AlertDialog.Title>
            <AlertDialog.Description>
              {t('billing.exchangeWarning', {
                current: formatUsd(overview?.pricing.monthlyAmountCents ?? 0),
                offer: exchange?.text,
              })}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('billing.keepMonthly')}</AlertDialog.Cancel>
            <AlertDialog.Action variant="destructive" onClick={() => exchange?.confirm()}>
              {t('billing.exchangeConfirm')}
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
      <AlertDialog.Root open={cancelDialogOpen} onOpenChange={setCancelDialogOpen}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>{t('billing.cancelDialogTitle')}</AlertDialog.Title>
            <AlertDialog.Description>
              {t('billing.cancelDialogDescription', {
                date: formatDate(
                  overview?.giftEndsAt && overview.giftEndsAt > Date.now()
                    ? overview.giftEndsAt
                    : overview?.currentPeriodEnd,
                  locale
                ),
              })}
            </AlertDialog.Description>
          </AlertDialog.Header>
          <AlertDialog.Footer>
            <AlertDialog.Cancel>{t('billing.cancelDialogKeep')}</AlertDialog.Cancel>
            <AlertDialog.Action
              variant="destructive"
              onClick={() => void handleSetCancelAtPeriodEnd(true)}
            >
              {t('billing.cancelDialogConfirm')}
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog.Root>
    </>
  );
}

function ManagedBillingInvoiceDetails({
  workspaceId,
  invoice,
  onClose,
  onCanceled,
}: {
  workspaceId: string;
  invoice: BillingInvoice;
  onClose: () => void;
  onCanceled: () => void;
}) {
  const { t } = useTranslation();
  const getDetail = useCloudAction(cloudOperations.billing.getBillingInvoice);
  const cancelInvoice = useCloudAction(cloudOperations.billing.cancelBillingInvoice);
  const [detail, setDetail] = useState<BillingInvoiceDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [cancelPending, setCancelPending] = useState(false);
  const [cancelError, setCancelError] = useState(false);
  const [reload, setReload] = useState(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError(false);
    getDetail({ workspaceId, invoiceId: invoice.id })
      .then((value) => {
        if (current) setDetail(value);
      })
      .catch(() => {
        if (current) setError(true);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [workspaceId, invoice.id, getDetail, reload]);
  const cancel = async (confirmCancelSubscription?: boolean) => {
    if (cancelPending) return;
    setCancelPending(true);
    setCancelError(false);
    try {
      const result = await cancelInvoice({
        workspaceId,
        invoiceId: invoice.id,
        ...(confirmCancelSubscription ? { confirmCancelSubscription: true } : {}),
      });
      if (result.remainingAmountCents && result.remainingAmountCents > 0) {
        toast.info(
          t('billing.invoiceCanceledWithRemaining', {
            amount: formatInvoiceAmount(result.remainingAmountCents, invoice.currency),
          })
        );
      }
      onCanceled();
      if (alive.current) setReload((value) => value + 1);
    } catch {
      if (alive.current) {
        setCancelError(true);
        setReload((value) => value + 1);
      } else toast.error(t('billing.invoiceCancelError'));
    } finally {
      if (alive.current) setCancelPending(false);
    }
  };
  return (
    <BillingInvoiceDetails
      invoice={invoice}
      detail={detail}
      loading={loading}
      error={error}
      cancelPending={cancelPending}
      cancelError={cancelError}
      onClose={onClose}
      onRetry={() => setReload((value) => value + 1)}
      onCancel={(confirmCancelSubscription) => void cancel(confirmCancelSubscription)}
    />
  );
}
