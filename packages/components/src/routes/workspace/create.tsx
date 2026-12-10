import { useReferralPolicyRefresh } from '@/hooks/use-referral-policy-refresh';
import {
  clearReferral,
  readReferral,
  attachStoredReferral,
  REFERRAL_ERROR_KEYS,
} from '@/lib/referral-attribution';
import { ConvexError } from 'convex/values';
import { createFileRoute, Navigate, useNavigate } from '@tanstack/react-router';
import { useCallback, useState, useEffect, useRef } from 'react';
import { useCloudAction, usePlatform, usePlatformSession } from '@lody/platform/react';
import { useAtomValue } from 'jotai';
import { e2eeWorkspaceCreationFeatureEnabledAtom } from '@/atoms/settings';
import { E2eeWorkspaceCreationOption } from '@/components/pages/e2ee-workspace-creation-option';
import { isWebAssemblyCryptoAvailable } from '@lody/e2ee-core/protocol';
import { isWasmUnavailableError } from '@/lib/e2ee-control-failure';
import {
  createPreparedE2eeWorkspace,
  e2eeCreateRefusalReasonKey,
  e2eeCreationErrorCode,
  isE2eeCreationNotEnabled,
  reconcilePendingE2eeWorkspaces,
} from '@/lib/create-e2ee-workspace';
import {
  clearPendingE2eeWorkspace,
  listPendingE2eeWorkspaces,
  savePendingE2eeWorkspace,
  type PendingE2eeWorkspace,
} from '@/lib/e2ee-workspace-storage';
import { isE2eeActionTimeoutError } from '../../providers/cloud-e2ee-workspaces';
import { isLocalStorageFailure, localStorageFailureKey } from '../../lib/e2ee-actionable-failure';
import { cloudOperations } from '@/lib/cloud-api-operations';
import { useCloudMutation, useCloudQuery } from '@lody/platform/react';
import { useTranslation } from 'react-i18next';
import { usePostHog } from '@/lib/posthog-context';
import { CreateWorkspacePage } from '@/components/pages/create-workspace-page';
import { useOrganization } from '../../hooks/useOrganization';
import { useWorkspaceSlugField } from '../../hooks/useWorkspaceSlugField';
import {
  getPreferredOrdinaryWorkspaceSlug,
  getPreferredWorkspaceSlug,
  readPreferredWorkspaceSlug,
} from '@/lib/workspace';
import { RouteMessage } from '@/components/route-message';
import { useAuthSignOut } from '../../providers/convex-provider';
import { useAuthenticatedConvex } from '@/hooks/use-authenticated-convex';
import { useStableSession } from '@/hooks/useStableSession';
import { useIsMobile } from '@/hooks/use-mobile';
import { isNativeAppShell } from '@/lib/native-platform';
import { getAppCurrentPathWithSearch, getAppOriginForUrlParsing } from '@/lib/app-location';
import { isSafeAuthRedirect } from '@/lib/auth-redirect';
import { isElectronRenderer } from '@/lib/electron';
import { openExternalUrl } from '@/lib/native-browser';
import {
  capturePostHogEvent,
  capturePostHogSampled,
  getDurationSinceMs,
  getPerformanceNowMs,
} from '@/lib/posthog-analytics';

type WorkspaceCreateFailureReason =
  | 'missing_name'
  | 'slug_invalid'
  | 'slug_checking'
  | 'slug_unavailable'
  | 'create_rejected'
  | 'navigation_missing_slug'
  | 'unknown';

type CreateWorkspaceSearch = {
  redirect?: string;
  allowExisting?: boolean;
};

export const Route = createFileRoute('/workspace/create')({
  component: CreateWorkspace,
  validateSearch: (search: Record<string, unknown>): CreateWorkspaceSearch => {
    // Reuse the auth redirect allowlist: same-origin paths or https://*.lody.ai
    // subdomains. Rejects javascript:/data: schemes and arbitrary external hosts
    // that would otherwise enable open-redirect phishing through window.location.
    const candidate = typeof search.redirect === 'string' ? search.redirect : undefined;
    return {
      redirect:
        isSafeAuthRedirect(candidate, { appOrigin: getAppOriginForUrlParsing() }) ?? undefined,
      allowExisting:
        search.allowExisting === true ||
        (typeof search.allowExisting === 'string' && search.allowExisting === 'true'),
    };
  },
});

/**
 * 创建工作空间页面
 * 用于引导新用户创建他们的第一个工作空间
 * 如果用户已有组织，将自动重定向到主页
 */
function CreateWorkspace() {
  const { t } = useTranslation();
  const { data: session, isPending: sessionLoading, isRetrying, error } = useStableSession();
  const { redirect, allowExisting } = Route.useSearch();
  const sessionReady = !sessionLoading && !isRetrying && !error && Boolean(session?.user);
  /** Stays true: a later session check must not discard what the user entered. */
  const [sessionSettled, setSessionSettled] = useState(sessionReady);

  useEffect(() => {
    if (sessionReady) setSessionSettled(true);
  }, [sessionReady]);

  if (!sessionLoading && !session?.user) {
    const currentPath = getAppCurrentPathWithSearch();
    return <Navigate to="/login" search={{ redirect: currentPath }} replace />;
  }

  if (!sessionSettled && error) {
    return (
      <RouteMessage
        gate="session_load_error"
        title={t('workspace.route.sessionLoadErrorTitle')}
        description={t('workspace.route.sessionLoadErrorDescription')}
      />
    );
  }

  if (!sessionSettled) {
    return null;
  }

  return (
    <CreateWorkspaceAuthed
      redirect={redirect}
      allowExisting={allowExisting}
      sessionCheckFailed={Boolean(error)}
    />
  );
}

function CreateWorkspaceAuthed({
  redirect,
  allowExisting,
  sessionCheckFailed,
}: {
  redirect?: string;
  allowExisting?: boolean;
  sessionCheckFailed: boolean;
}) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  const platform = usePlatform();
  const platformSession = usePlatformSession();
  const { isAuthenticated: isConvexAuthenticated } = useAuthenticatedConvex();
  const accountConfirmed = platformSession.status === 'authenticated';
  /** A session being checked again is still this account, so the encrypted choice stays. */
  const accountRef = useRef<string | null>(null);
  if (platformSession.status !== 'loading')
    accountRef.current = accountConfirmed ? platformSession.user.id : null;
  const accountId = accountRef.current;
  const creationEnabled = useAtomValue(e2eeWorkspaceCreationFeatureEnabledAtom);
  const [encrypted, setEncrypted] = useState(false);
  const submitInFlight = useRef(false);
  const hidesBillingUi = isMobile || isNativeAppShell();
  const postHog = usePostHog();
  const {
    createOrganization,
    organizations,
    loading: organizationsLoading,
    activeOrganization,
  } = useOrganization();
  const hasExistingWorkspaces = Boolean(organizations && organizations.length > 0);
  const willRenderCreateForm = allowExisting === true || !hasExistingWorkspaces;
  /** Stays true: `loading` returns whenever the active workspace changes. */
  const [formReady, setFormReady] = useState(!organizationsLoading && willRenderCreateForm);

  useEffect(() => {
    if (!organizationsLoading && willRenderCreateForm) setFormReady(true);
  }, [organizationsLoading, willRenderCreateForm]);
  const navigate = useNavigate();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const signOut = useAuthSignOut();
  const followRedirect = useCallback(
    async (target: string) => {
      const appOrigin = getAppOriginForUrlParsing();
      const url = new URL(target, appOrigin);
      if (url.origin === appOrigin) {
        await navigate({ href: `${url.pathname}${url.search}${url.hash}`, replace: true });
      } else {
        window.location.assign(target);
      }
    },
    [navigate]
  );
  const [workspaceName, setWorkspaceName] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [billingInterval, setBillingInterval] = useState<'month' | 'year'>('year');
  const creationAvailability = useCloudQuery(
    cloudOperations.billing.getWorkspaceCreationAvailability
  );
  const [promoRefreshKey, refreshPromoPolicy] = useState(0);
  const newWorkspacePricing = useCloudQuery(
    cloudOperations.billing.getMyNewWorkspacePricing,
    promoRefreshKey > 0 ? { policyRefreshKey: promoRefreshKey } : {}
  );
  const [referralCode, setReferralCode] = useState(() => readReferral());
  const createPaidWorkspaceCheckout = useCloudAction(
    cloudOperations.billing.createPaidWorkspaceCheckout
  );
  const {
    slug: workspaceSlug,
    setSlug: setWorkspaceSlug,
    resetSlug: resetWorkspaceSlug,
    canReset: canResetSlug,
    isChecking: slugChecking,
    isAvailable: slugAvailable,
    error: slugErrorType,
  } = useWorkspaceSlugField(workspaceName);
  const useEncryption = creationEnabled && encrypted;

  useEffect(() => {
    setCreating(false);
    setEncrypted(false);
  }, [accountId, platform.e2eeWorkspaces]);

  // A reply that arrives while the account is unconfirmed is refused although the server may
  // have saved the workspace, so run again each time the session check recovers.
  useEffect(() => {
    const port = platform.e2eeWorkspaces;
    if (!accountId || !accountConfirmed || !isConvexAuthenticated || !port?.prepareCreation)
      return undefined;
    let active = true;
    void reconcilePendingE2eeWorkspaces(
      port,
      localStorage,
      accountId,
      () => active && accountRef.current === accountId && !submitInFlight.current
    ).then((result) => {
      if (!result || !active || accountRef.current !== accountId || submitInFlight.current) return;
      setError(null);
      void navigateRef.current({
        to: '/workspace/e2ee/$workspaceId',
        params: { workspaceId: result.workspaceId },
        replace: true,
      });
    });
    return () => {
      active = false;
    };
  }, [
    accountId,
    accountConfirmed,
    sessionCheckFailed,
    isConvexAuthenticated,
    platform.e2eeWorkspaces,
  ]);

  const paidRequired = creationAvailability?.canCreateFree === false;
  const dismissLead = useCloudMutation(cloudOperations.referrals.dismissLead);
  const attachLead = useCloudMutation(cloudOperations.referrals.attachLead);
  // Preview account leads from other devices even without a browser referral code.
  const [policyRefreshKey, refreshPolicy] = useState(0);
  const referralOffer = useCloudQuery(
    cloudOperations.referrals.getCheckoutOffer,
    paidRequired ? { policyRefreshKey, ...(referralCode ? { code: referralCode } : {}) } : 'skip'
  );
  useReferralPolicyRefresh(referralOffer?.policy?.nextChangeAt, refreshPolicy);
  useReferralPolicyRefresh(
    Math.min(
      newWorkspacePricing?.promo?.nextChangeAt ?? Infinity,
      newWorkspacePricing?.promo?.policy?.nextChangeAt ?? Infinity
    ),
    refreshPromoPolicy
  );
  const pageViewedRef = useRef(false);
  // create_page_viewed: fire once the create form is actually rendered (org
  // list settled, not about to auto-redirect). is_first_workspace distinguishes
  // the activation-gate case from the allowExisting "create another" surface.
  useEffect(() => {
    if (pageViewedRef.current || !formReady || !willRenderCreateForm) {
      return;
    }
    pageViewedRef.current = true;
    capturePostHogEvent(postHog, 'workspace/create_page_viewed', {
      is_first_workspace: !hasExistingWorkspaces,
      allow_existing: allowExisting === true,
      has_redirect: Boolean(redirect),
    });
  }, [
    allowExisting,
    hasExistingWorkspaces,
    formReady,
    postHog,
    redirect,
    followRedirect,
    willRenderCreateForm,
  ]);

  // slug_check_result is tier C: it re-evaluates on every keystroke. Only emit
  // once the convex availability check has settled (not while checking), and
  // sample so high-velocity typing does not flood ingestion (spec §2.5).
  const lastSlugCheckRef = useRef<string | null>(null);
  useEffect(() => {
    if (!workspaceSlug || slugChecking) {
      return;
    }
    const checkKey = `${workspaceSlug}:${slugErrorType ?? 'ok'}:${slugAvailable}`;
    if (lastSlugCheckRef.current === checkKey) {
      return;
    }
    lastSlugCheckRef.current = checkKey;
    capturePostHogSampled(
      postHog,
      'workspace/slug_check_result',
      {
        slug_length: workspaceSlug.length,
        is_available: slugAvailable,
        rule_error: slugErrorType ?? null,
      },
      { tier: 'C' }
    );
  }, [postHog, slugAvailable, slugChecking, slugErrorType, workspaceSlug]);
  const missingSlugMessage = t(
    'organization.unableToResolveWorkspace',
    'Unable to find a workspace to open. Please try again or contact support.'
  );
  const workspaceReturnSlug = getPreferredOrdinaryWorkspaceSlug(
    activeOrganization,
    organizations,
    readPreferredWorkspaceSlug()
  );

  // 检查用户是否已有组织，如果有则重定向
  useEffect(() => {
    if (!allowExisting && !organizationsLoading && organizations && organizations.length > 0) {
      if (redirect) {
        void followRedirect(redirect);
      } else {
        const targetSlug = getPreferredWorkspaceSlug(activeOrganization, organizations);
        if (targetSlug) {
          void navigate({
            to: '/$workspaceName/chat',
            params: { workspaceName: targetSlug },
            replace: true,
          });
        } else {
          setError(missingSlugMessage);
        }
      }
    } else if (!organizationsLoading && (!organizations || organizations.length === 0)) {
      // Only the stale "no workspace to open" message; a creation failure stays visible.
      setError((current) => (current === missingSlugMessage ? null : current));
    }
  }, [
    activeOrganization,
    allowExisting,
    organizations,
    organizationsLoading,
    redirect,
    followRedirect,
    navigate,
    missingSlugMessage,
  ]);

  if (!formReady || !willRenderCreateForm) {
    return null;
  }

  // Once saved, the new workspace makes its own slug "taken" until navigation.
  if (creating && organizationsLoading) return null;

  if (hidesBillingUi && paidRequired) {
    // This replaces the whole form, including its way back, so it carries both
    // exits itself: the previous workspace when there is one, and the account.
    return (
      <RouteMessage
        gate={null}
        title={t('organization.mobileWorkspaceLimitReachedTitle')}
        description={t('organization.mobileWorkspaceLimitReachedDescription')}
        actionLabel={t('organization.backToPreviousWorkspace')}
        onRetry={
          workspaceReturnSlug
            ? () => {
                void navigate({
                  to: '/$workspaceName/chat',
                  params: { workspaceName: workspaceReturnSlug },
                  replace: true,
                });
              }
            : undefined
        }
        secondaryAction={{
          label: t('organization.signOut'),
          onClick: () => {
            void signOut();
          },
        }}
      />
    );
  }

  const captureCreateFailed = (reason: WorkspaceCreateFailureReason, startMs: number) => {
    capturePostHogEvent(postHog, 'workspace/create_failed', {
      reason_code: reason,
      is_first_workspace: !hasExistingWorkspaces,
      duration_ms: getDurationSinceMs(startMs),
    });
  };

  const handleCreateWorkspace = async () => {
    if (!accountId || !accountConfirmed || submitInFlight.current || creating) return;
    const startMs = getPerformanceNowMs();
    if (!workspaceName.trim()) {
      setError(t('organization.workspaceNameRequired'));
      captureCreateFailed('missing_name', startMs);
      return;
    }
    if (slugErrorType || slugChecking || !slugAvailable || !workspaceSlug) {
      captureCreateFailed(
        slugChecking ? 'slug_checking' : slugErrorType ? 'slug_invalid' : 'slug_unavailable',
        startMs
      );
      return;
    }
    setCreating(true);
    submitInFlight.current = true;
    setError(null);

    // create_requested -> create_succeeded/create_failed kept as a triplet
    // because workspace creation is an authoritative multi-step async (spec §2.6,
    // §5.2). create_succeeded for the first workspace is the activation gate.
    capturePostHogEvent(postHog, 'workspace/create_requested', {
      slug_length: workspaceSlug.length,
      is_first_workspace: !hasExistingWorkspaces,
      has_redirect: Boolean(redirect),
    });

    let submittedIntent: PendingE2eeWorkspace | null = null;
    let isFreshIntent = false;
    try {
      if (useEncryption) {
        const port = platform.e2eeWorkspaces;
        if (!port?.prepareCreation || !accountId || paidRequired) {
          throw new Error('Encrypted workspace creation unavailable');
        }
        const trimmedName = workspaceName.trim();
        const existingIntent = listPendingE2eeWorkspaces(localStorage, accountId).find(
          (item) => item.name === trimmedName && item.slug === workspaceSlug
        );
        const intent: PendingE2eeWorkspace = existingIntent ?? {
          accountId,
          requestId: crypto.randomUUID(),
          name: trimmedName,
          slug: workspaceSlug,
        };
        submittedIntent = intent;
        isFreshIntent = !existingIntent;
        if (isFreshIntent) savePendingE2eeWorkspace(localStorage, intent);
        const result = await createPreparedE2eeWorkspace(port, localStorage, intent);
        if (accountRef.current !== accountId) return;
        await navigate({
          to: '/workspace/e2ee/$workspaceId',
          params: { workspaceId: result.workspaceId },
          replace: true,
        });
        return;
      }
      if (paidRequired) {
        await attachStoredReferral(attachLead);
        const isDesktop = isElectronRenderer();
        const billingUrl = `${window.location.origin}/${workspaceSlug}/settings/billing`;
        const result = await createPaidWorkspaceCheckout({
          name: workspaceName.trim(),
          slug: workspaceSlug,
          interval: billingInterval,
          ...(referralCode && referralOffer?.sendCode ? { referralCode } : {}),
          ...(isDesktop
            ? { returnTarget: 'desktop' as const }
            : { successUrl: billingUrl, cancelUrl: billingUrl }),
        });
        capturePostHogEvent(postHog, 'workspace/create_succeeded', {
          workspace_id: result.workspaceId,
          slug_length: result.workspaceSlug.length,
          is_first_workspace: false,
          paid_workspace: true,
          checkout_started: Boolean(result.url),
          duration_ms: getDurationSinceMs(startMs),
        });
        if (result.url) {
          // Desktop pays in the system browser; land the app on the new
          // workspace's billing page, which tracks the pending checkout.
          if (isDesktop && (await openExternalUrl(result.url))) {
            void navigate({
              to: '/$workspaceName/settings/billing',
              params: { workspaceName: result.workspaceSlug },
              replace: true,
            });
            return;
          }
          window.location.assign(result.url);
          return;
        }
        void navigate({
          to: '/$workspaceName/settings/billing',
          params: { workspaceName: result.workspaceSlug },
          replace: true,
        });
        return;
      }

      const createdWorkspace = await createOrganization(workspaceName.trim(), workspaceSlug);
      const createdWorkspaceId =
        typeof createdWorkspace?.id === 'string' ? createdWorkspace.id : null;
      capturePostHogEvent(postHog, 'workspace/create_succeeded', {
        workspace_id: createdWorkspaceId,
        slug_length: workspaceSlug.length,
        is_first_workspace: !hasExistingWorkspaces,
        duration_ms: getDurationSinceMs(startMs),
      });
      // `creating` keeps the page blank until the new page opens.
      if (redirect) {
        await followRedirect(redirect);
      } else {
        const existingSlug = getPreferredWorkspaceSlug(activeOrganization, organizations);
        const targetSlug = createdWorkspace?.slug || workspaceSlug || existingSlug;
        if (targetSlug) {
          await navigate({
            to: '/$workspaceName/chat',
            params: { workspaceName: targetSlug },
            replace: true,
          });
        } else {
          setError(missingSlugMessage);
          captureCreateFailed('navigation_missing_slug', startMs);
        }
      }
    } catch (err) {
      if (
        useEncryption &&
        submittedIntent &&
        isFreshIntent &&
        err instanceof Error &&
        err.message === 'e2ee_creation_cancelled'
      ) {
        try {
          clearPendingE2eeWorkspace(localStorage, submittedIntent);
        } catch {
          // Best-effort cleanup on failure.
        }
      }
      if (accountRef.current !== accountId) return;
      if (err instanceof Error && err.message === 'e2ee_creation_cancelled') return;
      console.error('Failed to create workspace:', err);
      const code =
        err instanceof ConvexError && err.data && typeof err.data === 'object'
          ? (err.data as { code?: unknown }).code
          : undefined;
      const refusalReasonKey = e2eeCreateRefusalReasonKey(e2eeCreationErrorCode(err), i18n);
      const refusalReason = refusalReasonKey ? t(refusalReasonKey) : undefined;
      setError(
        !useEncryption
          ? typeof code === 'string' && code in REFERRAL_ERROR_KEYS
            ? t(REFERRAL_ERROR_KEYS[code])
            : t('organization.createFailed')
          : isWasmUnavailableError(err)
            ? t('e2ee.failure.wasmUnavailable.body')
            : isE2eeCreationNotEnabled(err)
              ? t('e2ee.create.notEnabled')
              : isE2eeActionTimeoutError(err)
                ? t('e2ee.create.timeout')
                : isLocalStorageFailure(err)
                  ? t(localStorageFailureKey('create'))
                  : refusalReason
                    ? t('e2ee.create.requestRemoved', { code: refusalReason })
                    : t('e2ee.create.failed')
      );
      captureCreateFailed('create_rejected', startMs);
    } finally {
      submitInFlight.current = false;
      if (accountRef.current === accountId) setCreating(false);
    }
  };

  const handleBackToWorkspace = () => {
    if (!workspaceReturnSlug) return;

    void navigate({
      to: '/$workspaceName/chat',
      params: { workspaceName: workspaceReturnSlug },
      replace: true,
    });
  };

  return (
    <CreateWorkspacePage
      workspaceName={workspaceName}
      workspaceSlug={workspaceSlug}
      error={error}
      creating={creating}
      creatingLabel={useEncryption ? t('e2ee.create.creating') : undefined}
      submitDisabled={
        !accountConfirmed ||
        (useEncryption &&
          (!platform.e2eeWorkspaces?.prepareCreation ||
            paidRequired ||
            (!isElectronRenderer() && !isWebAssemblyCryptoAvailable())))
      }
      hasExistingWorkspaces={hasExistingWorkspaces}
      paidRequired={paidRequired && !useEncryption}
      creationOptions={
        creationEnabled ? (
          <E2eeWorkspaceCreationOption
            selected={useEncryption}
            supported={Boolean(platform.e2eeWorkspaces?.prepareCreation)}
            disabled={creating}
            paidRequired={paidRequired}
            onChange={(next) => {
              setEncrypted(next);
              setError(null);
            }}
          />
        ) : undefined
      }
      billingInterval={billingInterval}
      pricing={newWorkspacePricing}
      referralOffer={
        referralOffer?.discount
          ? {
              policy: referralOffer.policy,
              onRemove: () => {
                clearReferral();
                // Also decline the link remembered on the account.
                void dismissLead({}).catch(() => {});
                setReferralCode(undefined);
              },
            }
          : null
      }
      slugChecking={slugChecking}
      slugAvailable={slugAvailable}
      slugErrorType={slugErrorType}
      canResetSlug={canResetSlug}
      onWorkspaceNameChange={(value) => {
        setWorkspaceName(value);
        setError(null);
      }}
      onWorkspaceSlugChange={setWorkspaceSlug}
      onResetWorkspaceSlug={resetWorkspaceSlug}
      onBackToWorkspace={workspaceReturnSlug ? handleBackToWorkspace : undefined}
      onBillingIntervalChange={setBillingInterval}
      onSubmit={() => {
        void handleCreateWorkspace();
      }}
    />
  );
}
